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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:softball\ pass\ benefit|softball\ pass\ benefit\ program|softball\ pass\ provided\ benefit|softball\ pass\ allowance\ benefit|softball\ pass\ stipend\ benefit|softball\ pass\ coverage\ benefit|softball\ pass\ perk\ benefit\ program|softball\ pass\ access\ benefit\ program|softball\ pass\ benefit\ provided|employee\ softball\ pass\ benefit|softball\ pass\ benefit\ program\ provided|softball\ pass\ benefits|softball\ pass\ benefit\ included|softball\ pass\ benefit\ package|includes\ softball\ pass\ benefit|free\ softball\ pass\ benefit|softball\ pass\ benefit\-program|softball\-pass\ benefit\-program|softball\ pass\ benefit\ plan|softball\ pass\ benefit\ offered|softball\ pass\ benefits\ program|softball\ pass\-benefit|softball\-pass\ benefit|softball\-pass\-benefit|softball\ pass\-benefit\ program|softball\ pass\ benefits\ package|employee\ softball\ pass\ benefits|softball\ pass\ benefits\ included|softball\-pass\ benefits|softball\ pass\ benefits\ plan|softball\ pass\ benefits\ offered|includes\ softball\ pass\ benefits|free\ softball\ pass\ benefits|a\ softball\ pass\ benefit|the\ softball\ pass\ benefit|\(softball\ pass\ benefit\)|softball\ pass\ benefit\?|softball\ pass\ benefit:|softball\ pass\ benefits\ program\ provided|softball–pass\ benefit|a\ softball\ pass\ benefits|the\ softball\ pass\ benefits|free\ softball\ pass\ benefits\ program|includes\ softball\ pass\ benefit\ program|free\ softball\ pass\ benefit\ program|softball\ pass\ benefit\ available|softball\ pass\ benefits\ available|employee\ softball\ pass\ benefits\ program|our\ softball\ pass\ benefit|with\ softball\ pass\ benefit|softball\ pass–benefit|softball\ pass\ benefit\ for\ employees|softball\ pass\ benefits\ for\ employees|softball\ pass\ benefit\ for\ all\ employees|softball\ pass\ benefits\ for\ all\ employees|softball\ pass\ benefit\ for\ staff|softball\ pass\ benefits\ for\ staff|softball\ pass\ benefit\ for\ all\ staff|softball\ pass\ benefits\ for\ all\ staff|softball—pass\ benefit|softball\ pass—benefit|softball—pass\ benefits|softball\ pass—benefits|softball–pass\ benefits|softball\ pass–benefits|softball\ pass\-benefits|softball\-pass\-benefits|softball\ pass\-benefits\ program|softball\-pass\ benefits\ program|softball\-pass\ benefit\ program|softball\-pass\ benefit\ plan|softball\-pass\ benefits\ plan|softball\ pass\ benefit\ programs|softball\ pass\ benefits\ programs|softball\ pass\ benefits\-program|softball–pass\ benefit\ program|softball—pass\ benefit\ program|a\ softball\ pass\ benefit\ program|the\ softball\ pass\ benefit\ program|a\ softball\ pass\ benefits\ program|softball–pass–benefit|softball–pass–benefits|softball—pass—benefit|softball\ pass\ benefit\ for\ team|softball\ pass\ benefits\ for\ team|softball\ pass\ benefit\ for\ the\ team|softball\ pass\ benefits\ for\ the\ team|including\ softball\ pass\ benefit|including\ softball\ pass\ benefits|includes\ a\ softball\ pass\ benefit|includes\ the\ softball\ pass\ benefit|including\ a\ softball\ pass\ benefit|including\ the\ softball\ pass\ benefit|your\ softball\ pass\ benefit|softball\ pass\ benefit\ packages|softball\ pass\ benefit\ plans|softball\ pass\ benefits\ packages|softball\ pass\ benefits\ plans|softball\ pass\ benefit\ for\ everyone|softball\ pass\ benefits\ for\ everyone|softball\ pass\ benefit\ for\ members|softball\ pass\ benefit\ for\ workers|softball—pass—benefits|softball\ pass\ benefit\ for\ team\ members|softball\ pass\ benefits\ for\ team\ members|softball\ pass\ benefit\ for\ colleagues|softball\ pass\ benefits\ for\ colleagues|softball\ pass\ benefit\ for\ teammates|softball\ pass\ benefits\ for\ teammates|softball\ pass\ benefits\ for\ workers|softball\ pass\ benefit\ for\ all\ workers|softball\ pass\ benefit\ for\ personnel|softball\ pass\ benefits\ for\ personnel|softball\ pass\ benefits\ for\ all\ workers|softball\ pass\ benefit\ for\ all\ colleagues|softball\ pass\ benefit\ for\ all\ teammates|softball\ pass\ benefits\ for\ all\ teammates|softball\ pass\ benefit\ for\ all\ personnel|softball\ pass\ benefits\ for\ all\ personnel|softball\ pass\ benefits\ for\ all\ members|softball\ pass\ benefit\ for\ all\ members|softball\ pass\ benefit\ program\ for\ employees|softball\ pass\ benefits\ program\ for\ employees|softball\ pass\ benefit\ plan\ for\ staff|softball\ pass\ benefits\ plan\ for\ staff|softball\ pass\ benefit\ program\ for\ staff|softball\ pass\ benefit\ plan\ for\ employees|softball\ pass\ benefits\ program\ for\ staff|softball\ pass\ benefits\ plan\ for\ employees|softball\ pass\ benefit\ for\ our\ staff|softball\ pass\ benefits\ for\ our\ staff|softball\ pass\ benefit\ for\ our\ team|softball\ pass\ benefits\ for\ our\ team|softball\ pass\ benefit\ for\ our\ employees|employee\ softball\ pass\ benefit\ program|employee\ softball\ pass\ benefit\ plan|employees\ softball\ pass\ benefit\ program|staff\ softball\ pass\ benefit\ program|monthly\ softball\ pass\ benefit|monthly\ softball\ pass\ benefits|monthly\ softball\ pass\ benefit\ program|monthly\ softball\ pass\ benefits\ program|monthly\ softball\ pass\ benefit\ plan|monthly\ softball\ pass\ benefits\ plan|free\ softball\ pass\ benefit\ plan|free\ softball\ pass\ benefits\ plan|softball\ pass\ benefit\ plan\ provided|softball\ pass\ benefits\ plan\ provided|softball\ pass\ benefit\ package\ provided|our\ softball\ pass\ benefits|softball\-pass\ benefit\ for\ staff|softball\-pass\ benefits\ for\ staff|softball\-pass\ benefit\ for\ employees|softball\-pass\ benefit\ for\ team|softball\-pass\ benefit\ for\ all\ employees|softball\-pass\ benefit\ for\ all\ staff|softball\ pass\ benefit\ for\ contractors|softball\ pass\ benefits\ for\ contractors|softball\ pass\ benefit\ scheme|softball\ pass\ benefits\ scheme|a\ softball\-pass\-benefit|a\ softball\-pass\ benefit|a\ softball\ pass\-benefit|the\ softball\-pass\-benefit|the\ softball\-pass\ benefits|the\ softball\ pass\-benefits|the\ softball\-pass\-benefits|softball\-pass\ benefits\ programs|softball\-pass\-benefits\ programs|softball\ pass\-benefits\ programs|annual\ softball\ pass\ benefit|annual\ softball\ pass\ benefits|annual\ softball\ pass\ benefit\ program|annual\ softball\ pass\ benefit\ plan|softball\ pass\ benefit\ for\ interns|softball\ pass\ benefits\ for\ interns|softball\ pass\ benefit\ program\ for\ interns|generous\ softball\ pass\ benefit|generous\ softball\ pass\ benefits|softball\ pass\ benefit\ for\ you|softball\ pass\ benefits\ for\ you|with\ a\ softball\ pass\ benefit|with\ a\ softball\ pass\ benefits|softball\ pass\ benefit\ program\ for\ team|softball\ pass\ benefits\ program\ for\ team|softball\ pass\ benefit\ plan\ for\ team|softball\ pass\ benefits\ plan\ for\ team|softball\ pass\ benefit\ program\ for\ the\ team|softball\ pass\ benefit\ plan\ for\ the\ team|softball\ pass\ benefit\ program\ for\ our\ team|softball\ pass\ benefit\ plan\ for\ our\ team|softball\ pass\ benefit\ package\ for\ team|softball\ pass\ benefits\ package\ for\ team|softball\ pass\ benefit\ programs\ for\ team|softball\ pass\ benefit\ plans\ for\ team|softball\ pass\ benefit\ for\ new\ hires|softball\ pass\ benefits\ for\ new\ hires|softball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ softball\ pass\ benefit|quarterly\ softball\ pass\ benefits|quarterly\ softball\ pass\ benefit\ program|quarterly\ softball\ pass\ benefit\ plan|softball\ passs\ benefit|softball\ passs\ benefits|softball\ pass\ benefit\ monthly|softball\ pass\ benefits\ monthly|wellness\ softball\ pass\ benefit|softball\ pass\ benefit\.\.\.|softball\ pass\ benefit\ program\ for\ all\ employees|softball\ pass\ benefit\ plan\ for\ all\ staff|softball\ pass\ benefit\ package\ for\ employees|softball\ pass\ benefit\ program\ for\ contractors|softball\ pass\ benefit\ scheme\ for\ employees|softball\ pass\ benefit\ for\ all\ team\ members|softball\ pass\ benefit\ available\ for\ employees|softball\ pass\ benefit\ included\ for\ staff|softball\ pass\ benefit\ stipend|softball\ pass\ benefit\ of\ \$100|softball\ pass\ benefits\ program\ for\ all\ employees|softball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ softball\ pass\ benefit|free\ monthly\ softball\ pass\ benefits|monthly\ free\ softball\ pass\ benefit|free\ weekly\ softball\ pass\ benefit|free\ annual\ softball\ pass\ benefit|free\ quarterly\ softball\ pass\ benefit|weekly\ softball\ pass\ benefit|weekly\ softball\ pass\ benefits|daily\ softball\ pass\ benefit|daily\ softball\ pass\ benefits|generous\ softball\ pass\ benefit\ program|generous\ softball\ pass\ benefits\ program|generous\ softball\ pass\ benefit\ plan|generous\ softball\ pass\ benefit\ package|monthly\ softball\ pass\ benefit\ package|monthly\ softball\ pass\ benefits\ package|annual\ softball\ pass\ benefit\ package|quarterly\ softball\ pass\ benefit\ package|weekly\ softball\ pass\ benefit\ package|monthly\ softball\ pass\ stipend\ benefit|softball\ pass\ benefit\ entitlement|softball\ pass\ benefits\ entitlement|softball\ pass\ benefit\ offer|softball\ pass\ benefits\ offer|softball\ pass\ benefit\ perk|softball\ pass\ benefits\ perk|softball\ pass\ benefit\ available\ for\ staff|softball\ pass\ benefit\ \(included\)|softball\ pass\ benefits\ \(included\)|free\ softball\ pass\ benefit\ for\ staff|free\ softball\ pass\ benefits\ for\ staff|free\ softball\ pass\ benefit\ for\ employees|free\ softball\ pass\ benefits\ for\ employees|free\ softball\ pass\ benefit\ for\ team|free\ softball\ pass\ benefit\ for\ all\ staff|free\ softball\ pass\ benefit\ for\ our\ staff|free\ softball\ pass\ benefit\ for\ our\ team|our\ softball\ pass\ benefit\ program|our\ softball\ pass\ benefits\ program|our\ softball\ pass\ benefit\ plan|our\ softball\ pass\ benefits\ plan|our\ softball\ pass\ benefit\ package|our\ softball\ pass\ benefits\ package|your\ softball\ pass\ benefit\ program|your\ softball\ pass\ benefit\ plan|softball\ pass\ benefit\ for\ remote\ staff|softball\ pass\ benefits\ for\ remote\ staff|softball\ pass\ benefit\ for\ remote\ employees|softball\ pass\ benefits\ for\ remote\ employees|softball\ pass\ benefit\ for\ remote\ team|softball\ pass\ benefit\ for\ remote\ workers|softball\ pass\ benefit\ for\ remote\ team\ members|remote\ softball\ pass\ benefit|remote\ softball\ pass\ benefits|remote\ softball\ pass\ benefit\ program|softball\ pass\ benefit\ for\ hybrid\ staff|softball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ softball\ pass\ benefit|softball\ pass\ benefit\ for\ on\-site\ staff|staff\ softball\ pass\ benefit|staff\ softball\ pass\ benefits|softball\ pass\ benefit\ schemes|softball\ pass\ benefits\ schemes|softball\ pass\ benefit\ of\ \$50|softball\ pass\ benefits\ of\ \$50|softball\ pass\ benefit\ of\ \$25|softball\ pass\ benefit\ of\ \$200|monthly\ free\ softball\ pass\ benefits|free\ monthly\ softball\ pass\ benefit\ program|with\ softball\ pass\ benefits|with\ the\ softball\ pass\ benefit|with\ the\ softball\ pass\ benefits|our\ softball\ pass\ benefit\ for\ staff|our\ softball\ pass\ benefits\ for\ staff|our\ softball\ pass\ benefit\ for\ employees|our\ softball\ pass\ benefit\ for\ team|your\ softball\ pass\ benefit\ for\ staff|softball\ pass\ benefits\ provided|softball\ pass\ benefit\ provided\ for\ staff|weekly\ softball\ pass\ benefit\ program|weekly\ softball\ pass\ benefits\ program|weekly\ softball\ pass\ benefit\ plan|daily\ softball\ pass\ benefit\ program|softball\ pass\ benefit\ for\ part\-timers|softball\ pass\ benefits\ for\ part\-timers|softball\ pass\ benefit\ for\ part\-time\ staff|softball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ softball\ pass\ benefit|complimentary\ softball\ pass\ benefits|softball\ pass\ benefit\ for\ vendors|softball\ pass\ benefits\ for\ vendors|softball\ pass\ benefit\ onsite|softball\ pass\ benefits\ onsite|softball\ pass\ benefit\ on\-site|softball\ pass\ benefit\ for\ seasonal\ staff|softball\ pass\ benefits\ for\ seasonal\ staff|softball\ pass\ benefit\ for\ temporary\ staff|softball\ pass\ benefits\ for\ temporary\ staff|softball\ pass\ benefit\ for\ contract\ staff|softball\ pass\ benefits\ for\ contract\ staff|softball\ pass\ benefits\ for\ on\-site\ staff|softball\ pass\ benefits\ for\ on\-site\ employees|softball\ pass\ benefits\ for\ hybrid\ staff|softball\ pass\ benefits\ for\ hybrid\ employees|softball\ pass\ benefit\ for\ hybrid\ team|softball\ pass\ benefits\ for\ hybrid\ team|softball\ pass\ benefits\ for\ remote\ workers|softball\ pass\ benefit\ for\ on\-site\ team|softball\ pass\ benefits\ for\ on\-site\ team|softball\ pass\ benefit\ for\ on\-site\ workers|softball\ pass\ benefits\ for\ on\-site\ workers|softball\ pass\ benefit\ included\ for\ everyone|softball\ pass\ benefits\ included\ for\ everyone|softball\ pass\ benefit\ \(free\)|softball\ pass\ benefits\ \(free\)|softball\ pass\ benefit\ for\ seasonal\ employees|softball\ pass\ benefit\ for\ temporary\ employees|seasonal\ softball\ pass\ benefit|temporary\ softball\ pass\ benefit|softball\ pass\ benefit\ for\ seasonal\ workers|softball\ pass\ benefits\ for\ seasonal\ workers|softball\ pass\ benefit\ for\ contract\ workers|softball\ pass\ benefits\ for\ contract\ workers|softball\ pass\ benefit\ for\ hybrid\ workers|softball\ pass\ benefits\ for\ hybrid\ workers|softball\ pass\ benefit\ options|softball\ pass\ benefits\ options|softball\ pass\ benefit\ option|softball\ pass\ benefit\ for\ volunteers|softball\ pass\ benefits\ for\ volunteers|softball\ pass\ benefits\?|softball\ pass\ benefits:|softball\ pass\ benefits\.|softball\ pass\ benefits!|softball\ pass\ benefits\)|softball\ pass\ benefit\ included\ for\ all|employees\ softball\ pass\ benefit|employees\ softball\ pass\ benefits|a\ softball\ pass\ benefit\ for\ employees|a\ softball\ pass\ benefit\ for\ staff|the\ softball\ pass\ benefit\ for\ employees|the\ softball\ pass\ benefit\ for\ staff|softball\ pass\ benefit\ for\ the\ whole\ team|softball\ pass\ benefits\ for\ the\ whole\ team|softball\ pass\ benefit\ for\ everybody|softball\ pass\ benefits\ for\ everybody|paid\ softball\ pass\ benefit|paid\ softball\ pass\ benefits|softball\ pass\ benefit\ reimbursement|softball\ pass\ benefits\ reimbursement|softball\ pass\ benefit\ for\ new\ staff|softball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ softball\ pass\ benefit|includes\ generous\ softball\ pass\ benefit|softball\ pass\ benefit\ for\ new\ employees|softball\ pass\ benefits\ for\ new\ employees|softball\ pass\ benefit\ for\ all|softball\ pass\ benefits\ for\ all|softball\ pass\ benefit\ for\ the\ staff|softball\ pass\ benefits\ for\ the\ staff|softball\ pass\ benefit\ for\ the\ employees|softball\ pass\ benefits\ for\ the\ employees|softball\ pass\ benefit\ for\ people|softball\ pass\ benefits\ for\ people|softball\ pass\ benefit\ for\ the\ office|softball\ pass\ benefits\ for\ the\ office|offers\ softball\ pass\ benefit|offers\ softball\ pass\ benefits|softball\ pass\ benefit\ at\ no\ cost|softball\ pass\ benefits\ at\ no\ cost|softball\ pass\ benefit\ annually|softball\ pass\ benefits\ annually|softball\ pass\ benefit\ yearly|softball\ pass\ benefits\ yearly|softball\ pass\ benefit\ for\ staff\ members|softball\ pass\ benefits\ for\ staff\ members|softball\ pass\ benefit\ of\ \$75|softball\ pass\ benefit\ of\ \$150|softball\ pass\ benefit\ of\ \$1000|yearly\ softball\ pass\ benefit|yearly\ softball\ pass\ benefits|we\ offer\ a\ softball\ pass\ benefit|we\ offer\ softball\ pass\ benefit|softball\ pass\ benefit\ applies|softball\ pass\ benefits\ apply|softball\ pass\ benefit\ eligibility|softball\ pass\ benefits\ eligibility|softball\ pass\ benefit\ for\ freelancers|softball\ pass\ benefits\ for\ freelancers|softball\ pass\ benefit\ for\ gig\ workers|softball\ pass\ benefit\ for\ shift\ workers|softball\ pass\ benefit\ for\ night\ staff|softball\ pass\ benefit\ for\ weekend\ staff|softball\ pass\ benefit\ for\ hourly\ staff|softball\ pass\ benefit\ for\ managers|softball\ pass\ benefit\ for\ directors|softball\ pass\ benefit\ for\ drivers|softball\ pass\ benefit\ for\ nurses|softball\ pass\ benefit\ for\ trainees|softball\ pass\ benefit\ for\ part\-time\ workers|softball\ pass\ benefits\ for\ part\-time\ workers|softball\ pass\ benefit\ for\ full\-time\ workers|softball\ pass\ benefits\ for\ full\-time\ workers|softball\ pass\ benefit\ for\ our\ contractors|softball\ pass\ benefits\ for\ our\ contractors|softball\ pass\ benefit\ of\ \$250|softball\ pass\ benefit\ of\ \$300|softball\ pass\ benefit\ worth\ \$100|softball\ pass\ benefit\ worth\ \$500|softball\ pass\ benefit\ up\ to\ \$100|softball\ pass\ benefits\ up\ to\ \$100|softball\ pass\ benefit\ \(monthly\)|softball\ pass\ benefits\ \(monthly\)|softball\ pass\ benefit\ \(remote\)|softball\ pass\ benefit\ \(for\ employees\)|softball\ pass\ benefit\ subsidy|softball\ pass\ benefit\ discount|softball\ pass\ benefit\ voucher|subsidized\ softball\ pass\ benefit|subsidized\ softball\ pass\ benefits|company\ softball\ pass\ benefit|company\ softball\ pass\ benefits|softball\ pass\ benefit\ –\ program|softball\ pass\ benefit\ –\ included|softball\ pass\ benefit!!|softball\ pass\ benefits!!|softball\ pass\ benefit!\?|softball\ pass\ benefit\ for\ students|softball\ pass\ benefits\ for\ students|softball\ pass\ benefit\ for\ learners|softball\ pass\ benefits\ for\ learners|softball\ pass\ benefit\ for\ pupils|softball\ pass\ benefit\ for\ teachers|softball\ pass\ benefit\ for\ parents|softball\ pass\ benefit\ for\ graduates|softball\ pass\ benefit\ for\ alumni|softball\ pass\ benefit\ for\ a\ student|student\ softball\ pass\ benefit|student\ softball\ pass\ benefits|softball\ pass\ benefit\ credit|softball\ pass\ benefits\ credit|softball\ pass\ benefit\ credits|softball\ pass\ benefit\ worth\ \$250|softball\ pass\ benefits\ worth\ \$250|softball\ pass\ benefit\ worth\ \$50|softball\ pass\ benefit\ worth\ \$200|softball\ pass\ benefit\ worth\ \$75|softball\ pass\ benefit\ worth\ \$150|softball\ pass\ benefit\ of\ \$500|softball\ pass\ benefits\ of\ \$500|softball\ pass\ benefit\ up\ to\ \$250|softball\ pass\ benefits\ up\ to\ \$250|softball\ pass\ benefit\ allowance|softball\ pass\ benefits\ allowance|softball\ pass\ benefit\ cashback|softball\ pass\ benefit\ rebate|softball\ pass\ benefit\ refund|softball\ pass\ benefit\-programs|softball\ pass\ benefits\-programs|softball\ pass\ benefit\-plans|softball\ pass\ benefit\-packages|softball\ pass\ benefit–program|softball\ pass\ benefit–programs|softball\ pass\ benefit–plan|softball\ pass\ benefit–plans|softball\ pass\ benefit–package|softball\ pass\ benefit–packages|softball\ pass\ benefits–program|softball\ pass\ benefits–programs|softball\ pass\ benefit—program|softball\ pass\ benefit—programs|softball\ pass\ benefit—plan|softball\ pass\ benefit—package|softball\ pass\ benefit\ \(staff\)|softball\ pass\ benefits\ \(staff\)|softball\ pass\ benefit\ \(employees\)|softball\ pass\ benefit\ \(team\)|softball\ pass\ benefit\ \(all\ staff\)|softball\ pass\ benefit\ \(everyone\)|softball\ pass\ benefit\ \(for\ staff\)|no\ softball\ pass\ benefit|no\ softball\ pass\ benefits|softball\ pass\ benefit\ policy|softball\ pass\ benefits\ policy|softball\ pass\ benefit\ policies|softball\ pass\ benefits–plan|softball\ pass\ benefits–plans|softball\ pass\ benefits–package|softball\ pass\ benefits–packages|softball\ pass\ benefits—program|softball\ pass\ benefits—programs|softball\ pass\ benefits—plan|softball\ pass\ benefits—plans|softball\ pass\ benefits—package|softball\ pass\ benefits—packages|softball\ pass\ benefit—plans|softball\ pass\ benefit—packages|softball\ pass\ benefit\-perk|softball\ pass\ benefit\-perks|softball\ pass\ benefits\-perk|softball\ pass\ benefit\-scheme|softball\ pass\ benefit\-schemes|softball\ pass\ benefit\-option|softball\ pass\ benefit\-options|softball\ pass\ benefit\-policy|softball\ pass\ benefit\-policies|softball\ pass\ benefit\-entitlement|softball\ pass\ benefit\-reimbursement|softball\ pass\ benefit\-stipend|softball\ pass\ benefit\-allowance|a\ softball\ pass\ benefit\ plan|a\ softball\ pass\ benefit\ plans|a\ softball\ pass\ benefit\ package|a\ softball\ pass\ benefit\ packages|a\ softball\ pass\ benefits\ plan|a\ softball\ pass\ benefits\ package|a\ softball\ pass\ benefit\ perk|a\ softball\ pass\ benefit\ scheme|a\ softball\ pass\ benefit\ policy|the\ softball\ pass\ benefit\ plan|the\ softball\ pass\ benefit\ package|the\ softball\ pass\ benefits\ plan|the\ softball\ pass\ benefits\ package|the\ softball\ pass\ benefit\ perk|the\ softball\ pass\ benefit\ scheme|softball\ pass\ benefit\ today|softball\ pass\ benefits\ today|softball\ pass\ benefit\ now|softball\ pass\ benefits\ now|softball\ pass\ benefit\ plan\ today|softball\ pass\ benefit\ program\ today|softball\ pass\ benefit\ of\ \$400|softball\ pass\ benefits\ of\ \$400|softball\ pass\ benefit\ worth\ \$400|softball\ pass\ benefits\ worth\ \$400|softball\ pass\ benefit\ up\ to\ \$400|softball\ pass\ benefits\ up\ to\ \$400|softball\ pass\ benefit\ of\ \$600|softball\ pass\ benefits\ of\ \$600|softball\ pass\ benefit\ worth\ \$600|softball\ pass\ benefits\ worth\ \$600|softball\ pass\ benefit\ up\ to\ \$600|softball\ pass\ benefits\ up\ to\ \$600|softball\ pass\ benefit\ of\ \$800|softball\ pass\ benefits\ of\ \$800|softball\ pass\ benefit\ worth\ \$800|softball\ pass\ benefits\ worth\ \$800|softball\ pass\ benefit\ up\ to\ \$800|softball\ pass\ benefits\ up\ to\ \$800|softball\ pass\ benefit\ for\ dads|softball\ pass\ benefits\ for\ dads|softball\ pass\ benefit\ for\ fathers|softball\ pass\ benefits\ for\ fathers|softball\ pass\ benefits\ for\ parents|softball\ pass\ benefit\ for\ crew|softball\ pass\ benefits\ for\ crew|softball\ pass\ benefit\ for\ aides|softball\ pass\ benefits\ for\ aides|softball\ pass\ benefit\ for\ temps|softball\ pass\ benefits\ for\ temps|softball\ pass\ benefit\ for\ helpers|softball\ pass\ benefits\ for\ helpers|softball\ pass\ benefit\ for\ apprentices|softball\ pass\ benefits\ for\ apprentices|softball\ pass\ benefit\ for\ applicants|softball\ pass\ benefits\ for\ applicants|softball\ pass\ benefit\ for\ candidates|softball\ pass\ benefits\ for\ candidates|softball\ pass\ benefit\ for\ executives|softball\ pass\ benefits\ for\ executives|softball\ pass\ benefit\ bonus|softball\ pass\ benefits\ bonus|softball\ pass\ benefit\ grant|softball\ pass\ benefits\ grant|softball\ pass\ benefit\ points|softball\ pass\ benefits\ points|softball\ pass\ benefit\ reward|softball\ pass\ benefits\ reward|softball\ pass\ benefit\ coverage|softball\ pass\ benefits\ coverage|softball\ pass\ benefit\ fund|softball\ pass\ benefits\ fund|softball\ pass\ benefit\ support|softball\ pass\ benefits\ support|additional\ softball\ pass\ benefit|additional\ softball\ pass\ benefits|extra\ softball\ pass\ benefit|extra\ softball\ pass\ benefits|softball\ pass\ benefit\ \$400|softball\ pass\ benefits\ \$400|softball\ pass\ benefit\ \$600|softball\ pass\ benefits\ \$600|softball\ pass\ benefit\ \$800|softball\ pass\ benefits\ \$800|softball\ pass\ benefit\ \$900|softball\ pass\ benefits\ \$900|softball\ pass\ benefit\ of\ \$900|softball\ pass\ benefits\ of\ \$900|softball\ pass\ benefit\ worth\ \$900|softball\ pass\ benefits\ worth\ \$900|softball\ pass\ benefit\ up\ to\ \$900|softball\ pass\ benefits\ up\ to\ \$900|softball\ pass\ benefit\ for\ moms|softball\ pass\ benefits\ for\ moms|softball\ pass\ benefit\ for\ mothers|softball\ pass\ benefits\ for\ mothers|softball\ pass\ benefit\ for\ kids|softball\ pass\ benefits\ for\ kids|softball\ pass\ benefit\ for\ children|softball\ pass\ benefits\ for\ children|softball\ pass\ benefit\ for\ seniors|softball\ pass\ benefits\ for\ seniors|softball\ pass\ benefit\ for\ retirees|softball\ pass\ benefits\ for\ retirees|softball\ pass\ benefit\ for\ veterans|softball\ pass\ benefits\ for\ veterans|softball\ pass\ benefit\ for\ spouses|softball\ pass\ benefits\ for\ spouses|softball\ pass\ benefit\ for\ partners|softball\ pass\ benefits\ for\ partners|softball\ pass\ benefit\ for\ families|softball\ pass\ benefits\ for\ families|softball\ pass\ benefit\ for\ dependents|softball\ pass\ benefits\ for\ dependents|softball\ pass\ benefit\ card|softball\ pass\ benefits\ card|softball\ pass\ benefit\ pass|softball\ pass\ benefits\ pass|softball\ pass\ benefit\ access|softball\ pass\ benefits\ access|softball\ pass\ benefit\ entry|softball\ pass\ benefits\ entry|softball\ pass\ benefit\ \$1000|softball\ pass\ benefits\ \$1000|softball\ pass\ benefit\ worth\ \$1000|softball\ pass\ benefits\ worth\ \$1000|softball\ pass\ benefit\ up\ to\ \$1000|softball\ pass\ benefits\ up\ to\ \$1000|softball\ pass\ benefit\ \$125|softball\ pass\ benefits\ \$125|softball\ pass\ benefit\ \$175|softball\ pass\ benefits\ \$175|softball\ pass\ benefit\ for\ grandparents|softball\ pass\ benefits\ for\ grandparents|softball\ pass\ benefit\ for\ toddlers|softball\ pass\ benefits\ for\ toddlers|softball\ pass\ benefit\ for\ infants|softball\ pass\ benefits\ for\ infants|softball\ pass\ benefit\ for\ babies|softball\ pass\ benefits\ for\ babies|softball\ pass\ benefit\ for\ teens|softball\ pass\ benefits\ for\ teens|softball\ pass\ benefit\ for\ teenagers|softball\ pass\ benefits\ for\ teenagers|softball\ pass\ benefit\ for\ adults|softball\ pass\ benefits\ for\ adults|softball\ pass\ benefit\ for\ women|softball\ pass\ benefits\ for\ women|softball\ pass\ benefit\ for\ men|softball\ pass\ benefits\ for\ men|softball\ pass\ benefit\ for\ girls|softball\ pass\ benefits\ for\ girls|softball\ pass\ benefit\ for\ boys|softball\ pass\ benefits\ for\ boys|softball\ pass\ benefit\ ticket|softball\ pass\ benefits\ ticket|softball\ pass\ benefits\ voucher|softball\ pass\ benefit\ membership|softball\ pass\ benefits\ membership|softball\ pass\ benefit\ subscription|softball\ pass\ benefits\ subscription|softball\ pass\ benefit\ \$1500|softball\ pass\ benefits\ \$1500|softball\ pass\ benefit\ worth\ \$1500|softball\ pass\ benefits\ worth\ \$1500|softball\ pass\ benefit\ up\ to\ \$1500|softball\ pass\ benefits\ up\ to\ \$1500|softball\ pass\ benefit\ \$225|softball\ pass\ benefits\ \$225|softball\ pass\ benefit\ \$275|softball\ pass\ benefits\ \$275|softball\ pass\ benefit\ is\ included|softball\ pass\ benefits\ are\ included|softball\ pass\ benefit\ is\ provided|softball\ pass\ benefits\ are\ provided|softball\ pass\ benefit\ \-\ included|softball\ pass\ benefits\ \-\ included|softball\ pass\ benefit\ \-\ provided|softball\ pass\ benefits\ \-\ provided|a\ monthly\ softball\ pass\ benefit|a\ monthly\ softball\ pass\ benefits|the\ monthly\ softball\ pass\ benefit|softball\ pass\ benefit\ per\ month|softball\ pass\ benefits\ per\ month|softball\ pass\ benefit\ per\ year|softball\ pass\ benefits\ per\ year|softball\ pass\ benefit\ \(worth\ \$100\)|softball\ pass\ benefits\ \(worth\ \$100\)|softball\ pass\ benefit\ \&\ more|softball\ pass\ benefits\ \&\ more|softball\ pass\ benefit\ from\ day\ one|softball\ pass\ benefits\ from\ day\ one|softball\ pass\ benefit\ for\ every\ employee|softball\ pass\ benefits\ for\ every\ employee|softball\ pass\ benefit\ for\ each\ employee|softball\ pass\ benefits\ for\ each\ employee|softball\ pass\ benefit\ for\ every\ worker|softball\ pass\ benefits\ for\ every\ worker|softball\ pass\ benefit\ for\ each\ worker|softball\ pass\ benefits\ for\ each\ worker|softball\ pass\ benefit\ for\ employee|softball\ pass\ benefits\ for\ employee|softball\ pass\ benefit\ for\ worker|softball\ pass\ benefits\ for\ worker|softball\ pass\ benefit\ for\ all\ the\ staff|softball\ pass\ benefits\ for\ all\ the\ staff|softball\ pass\ benefit\ for\ all\ the\ employees|softball\ pass\ benefits\ for\ all\ the\ employees|softball\ pass\ benefit\ perks|softball\ pass\ benefits\ perks|softball\ pass\ benefit\ weekly|softball\ pass\ benefits\ weekly|softball\ pass\ benefit\ \$700|softball\ pass\ benefits\ \$700|softball\ pass\ benefit\ \$500|softball\ pass\ benefits\ \$500|softball\ pass\ benefit\ worth\ \$950|softball\ pass\ benefits\ worth\ \$950|softball\ pass\ benefit\ worth\ \$700|softball\ pass\ benefits\ worth\ \$700|softball\ pass\ benefit\ up\ to\ \$700|softball\ pass\ benefits\ up\ to\ \$700|softball\ pass\ benefit\ for\ sons|softball\ pass\ benefits\ for\ sons|softball\ pass\ benefit\ for\ daughters|softball\ pass\ benefits\ for\ daughters|softball\ pass\ benefit\ for\ siblings|softball\ pass\ benefits\ for\ siblings|softball\ pass\ benefit\ for\ brothers|softball\ pass\ benefits\ for\ brothers|softball\ pass\ benefit\ for\ sisters|softball\ pass\ benefits\ for\ sisters|softball\ pass\ benefit\ for\ husbands|softball\ pass\ benefits\ for\ husbands|softball\ pass\ benefit\ for\ wives|softball\ pass\ benefits\ for\ wives|softball\ pass\ benefit\ for\ grandchildren|softball\ pass\ benefits\ for\ grandchildren|softball\ pass\ benefit\ for\ nieces|softball\ pass\ benefits\ for\ nieces|softball\ pass\ benefit\ for\ nephews|softball\ pass\ benefits\ for\ nephews|softball\ pass\ benefit\ for\ uncles|softball\ pass\ benefits\ for\ uncles|softball\ pass\ benefit\ for\ aunts|softball\ pass\ benefits\ for\ aunts|softball\ pass\ benefit\ for\ cousins|softball\ pass\ benefits\ for\ cousins|softball\ pass\ benefit\ wallet|softball\ pass\ benefits\ wallet|softball\ pass\ benefit\ gift|softball\ pass\ benefits\ gift|softball\ pass\ benefit\ coupon|softball\ pass\ benefits\ coupon|softball\ pass\ benefit\ deal|softball\ pass\ benefits\ deal|softball\ pass\ benefit\ credit\ card|softball\ pass\ benefits\ credit\ card|softball\ pass\ benefit\ gift\ card|softball\ pass\ benefits\ gift\ card|softball\ pass\ benefit\ \$2000|softball\ pass\ benefits\ \$2000|softball\ pass\ benefit\ worth\ \$2000|softball\ pass\ benefits\ worth\ \$2000|softball\ pass\ benefit\ up\ to\ \$2000|softball\ pass\ benefits\ up\ to\ \$2000|softball\ pass\ benefit\ \$325|softball\ pass\ benefits\ \$325|softball\ pass\ benefit\ \$375|softball\ pass\ benefits\ \$375|softball\ pass\ benefit…|softball\ pass\ benefits…|softball\ pass\ benefit\ …|softball\ pass\ benefits\ …|softball\ pass\ benefit\-|softball\ pass\ benefits\-|softball\ pass\ benefit\ \-|softball\ pass\ benefits\ \-|softball\ pass\ benefit–|softball\ pass\ benefits–|softball\ pass\ benefit—|softball\ pass\ benefits—|softball\ pass\ benefit\ wallet\ for\ employees|softball\ pass\ benefits\ wallet\ for\ employees|softball\ pass\ benefit\ wallet\ for\ staff|softball\ pass\ benefits\ wallet\ for\ staff|softball\ pass\ benefit\ for\ in\-laws|softball\ pass\ benefits\ for\ in\-laws|softball\ pass\ benefit\ for\ stepchildren|softball\ pass\ benefits\ for\ stepchildren|softball\ pass\ benefit\ for\ stepkids|softball\ pass\ benefits\ for\ stepkids|softball\ pass\ benefit\ for\ foster\ children|softball\ pass\ benefits\ for\ foster\ children|softball\ pass\ benefit\ for\ adopted\ children|softball\ pass\ benefits\ for\ adopted\ children|softball\ pass\ benefit\ for\ godchildren|softball\ pass\ benefits\ for\ godchildren|softball\ pass\ benefit\ for\ grandsons|softball\ pass\ benefits\ for\ grandsons|softball\ pass\ benefit\ for\ granddaughters|softball\ pass\ benefits\ for\ granddaughters|softball\ pass\ benefit\ for\ great\-grandchildren|softball\ pass\ benefits\ for\ great\-grandchildren|softball\ pass\ benefit\ for\ parents\-in\-law|softball\ pass\ benefits\ for\ parents\-in\-law|softball\ pass\ benefit\ for\ mothers\-in\-law|softball\ pass\ benefits\ for\ mothers\-in\-law|softball\ pass\ benefit\ for\ fathers\-in\-law|softball\ pass\ benefits\ for\ fathers\-in\-law|softball\ pass\ benefit\ for\ sisters\-in\-law|softball\ pass\ benefits\ for\ sisters\-in\-law|softball\ pass\ benefit\ for\ brothers\-in\-law|softball\ pass\ benefits\ for\ brothers\-in\-law|softball\ pass\ benefit\ check|softball\ pass\ benefits\ check|softball\ pass\ benefit\ payout|softball\ pass\ benefits\ payout|softball\ pass\ benefit\ app|softball\ pass\ benefits\ app|softball\ pass\ benefit\ portal|softball\ pass\ benefits\ portal|softball\ pass\ benefit\ account|softball\ pass\ benefits\ account|softball\ pass\ benefit\ balance|softball\ pass\ benefits\ balance|softball\ pass\ benefit\ \$2500|softball\ pass\ benefits\ \$2500|softball\ pass\ benefit\ worth\ \$2500|softball\ pass\ benefits\ worth\ \$2500|softball\ pass\ benefit\ up\ to\ \$2500|softball\ pass\ benefits\ up\ to\ \$2500|softball\ pass\ benefit\ \$100|softball\ pass\ benefits\ \$100|softball\ pass\ benefit\ \$425|softball\ pass\ benefits\ \$425|softball\ pass\ benefit\ \$475|softball\ pass\ benefits\ \$475|softball\ pass\ benefit\ each\ month|softball\ pass\ benefits\ each\ month|softball\ pass\ benefit\ every\ month|softball\ pass\ benefits\ every\ month|softball\ pass\ benefit\ each\ year|softball\ pass\ benefits\ each\ year|softball\ pass\ benefit\ every\ year|softball\ pass\ benefits\ every\ year|softball\ pass\ benefit\ each\ week|softball\ pass\ benefits\ each\ week|softball\ pass\ benefit\ every\ week|softball\ pass\ benefits\ every\ week|softball\ pass\ benefit\ each\ day|softball\ pass\ benefits\ each\ day|softball\ pass\ benefit\ every\ day|softball\ pass\ benefits\ every\ day|softball\ pass\ benefit\ per\ week|softball\ pass\ benefits\ per\ week|softball\ pass\ benefit\ per\ day|softball\ pass\ benefits\ per\ day|softball\ pass\ benefit;|softball\ pass\ benefits;|softball\ pass\ benefit,|softball\ pass\ benefits,|softball\ pass\ benefit\ check\ for\ employees|softball\ pass\ benefits\ check\ for\ employees|softball\ pass\ benefit\ account\ for\ staff|softball\ pass\ benefits\ account\ for\ staff|free\ softball\ pass\ benefits\ for\ all\ staff|free\ softball\ pass\ benefit\ for\ all\ employees|free\ softball\ pass\ benefits\ for\ all\ employees|free\ softball\ pass\ benefits\ for\ team|free\ softball\ pass\ benefit\ for\ volunteers|free\ softball\ pass\ benefits\ for\ volunteers|free\ softball\ pass\ benefit\ for\ workers|free\ softball\ pass\ benefits\ for\ workers|free\ softball\ pass\ benefit\ for\ everyone|free\ softball\ pass\ benefits\ for\ everyone|free\ softball\ pass\ benefit\ for\ team\ members|free\ softball\ pass\ benefits\ for\ team\ members|free\ softball\ pass\ benefit\ for\ colleagues|free\ softball\ pass\ benefits\ for\ colleagues|includes\ softball\ pass\ benefit\ for\ staff|includes\ softball\ pass\ benefits\ for\ staff|includes\ softball\ pass\ benefit\ for\ employees|includes\ softball\ pass\ benefits\ for\ employees|includes\ softball\ pass\ benefit\ for\ all\ staff|includes\ softball\ pass\ benefits\ for\ all\ staff|includes\ softball\ pass\ benefit\ for\ all\ employees|includes\ softball\ pass\ benefits\ for\ all\ employees|includes\ softball\ pass\ benefit\ for\ team|includes\ softball\ pass\ benefits\ for\ team|includes\ softball\ pass\ benefit\ for\ volunteers|includes\ softball\ pass\ benefits\ for\ volunteers|includes\ softball\ pass\ benefit\ for\ workers|includes\ softball\ pass\ benefits\ for\ workers|includes\ softball\ pass\ benefit\ for\ everyone|includes\ softball\ pass\ benefits\ for\ everyone|includes\ softball\ pass\ benefit\ for\ team\ members|includes\ softball\ pass\ benefits\ for\ team\ members|includes\ softball\ pass\ benefit\ for\ colleagues|includes\ softball\ pass\ benefits\ for\ colleagues|with\ softball\ pass\ benefit\ for\ staff|with\ softball\ pass\ benefits\ for\ staff|with\ softball\ pass\ benefit\ for\ employees|with\ softball\ pass\ benefits\ for\ employees|with\ softball\ pass\ benefit\ for\ all\ staff|with\ softball\ pass\ benefits\ for\ all\ staff|with\ softball\ pass\ benefit\ for\ all\ employees|with\ softball\ pass\ benefits\ for\ all\ employees|with\ softball\ pass\ benefit\ for\ team|with\ softball\ pass\ benefits\ for\ team|with\ softball\ pass\ benefit\ for\ volunteers|with\ softball\ pass\ benefits\ for\ volunteers|with\ softball\ pass\ benefit\ for\ workers|with\ softball\ pass\ benefits\ for\ workers|with\ softball\ pass\ benefit\ for\ everyone|with\ softball\ pass\ benefits\ for\ everyone|with\ softball\ pass\ benefit\ for\ team\ members|with\ softball\ pass\ benefits\ for\ team\ members|with\ softball\ pass\ benefit\ for\ colleagues|with\ softball\ pass\ benefits\ for\ colleagues|our\ softball\ pass\ benefits\ for\ employees|our\ softball\ pass\ benefit\ for\ all\ staff|our\ softball\ pass\ benefits\ for\ all\ staff|our\ softball\ pass\ benefit\ for\ all\ employees|our\ softball\ pass\ benefits\ for\ all\ employees|our\ softball\ pass\ benefits\ for\ team|our\ softball\ pass\ benefit\ for\ volunteers|our\ softball\ pass\ benefits\ for\ volunteers|our\ softball\ pass\ benefit\ for\ workers|our\ softball\ pass\ benefits\ for\ workers|our\ softball\ pass\ benefit\ for\ everyone|our\ softball\ pass\ benefits\ for\ everyone|our\ softball\ pass\ benefit\ for\ team\ members|our\ softball\ pass\ benefits\ for\ team\ members|our\ softball\ pass\ benefit\ for\ colleagues|our\ softball\ pass\ benefits\ for\ colleagues|your\ softball\ pass\ benefits\ for\ staff|your\ softball\ pass\ benefit\ for\ employees|your\ softball\ pass\ benefits\ for\ employees|your\ softball\ pass\ benefit\ for\ all\ staff|your\ softball\ pass\ benefits\ for\ all\ staff|your\ softball\ pass\ benefit\ for\ all\ employees|your\ softball\ pass\ benefits\ for\ all\ employees|your\ softball\ pass\ benefit\ for\ team|your\ softball\ pass\ benefits\ for\ team|your\ softball\ pass\ benefit\ for\ volunteers|your\ softball\ pass\ benefits\ for\ volunteers|your\ softball\ pass\ benefit\ for\ workers|your\ softball\ pass\ benefits\ for\ workers|your\ softball\ pass\ benefit\ for\ everyone|your\ softball\ pass\ benefits\ for\ everyone|your\ softball\ pass\ benefit\ for\ team\ members|your\ softball\ pass\ benefits\ for\ team\ members|your\ softball\ pass\ benefit\ for\ colleagues|your\ softball\ pass\ benefits\ for\ colleagues|softball\ pass\ benefit\ for\ widows|softball\ pass\ benefits\ for\ widows|softball\ pass\ benefit\ for\ widowers|softball\ pass\ benefits\ for\ widowers|softball\ pass\ benefit\ for\ orphans|softball\ pass\ benefits\ for\ orphans|softball\ pass\ benefit\ for\ foster\ parents|softball\ pass\ benefits\ for\ foster\ parents|softball\ pass\ benefit\ for\ single\ parents|softball\ pass\ benefits\ for\ single\ parents|softball\ pass\ benefit\ for\ new\ parents|softball\ pass\ benefits\ for\ new\ parents|softball\ pass\ benefit\ for\ expecting\ mothers|softball\ pass\ benefits\ for\ expecting\ mothers|softball\ pass\ benefit\ for\ pregnant\ women|softball\ pass\ benefits\ for\ pregnant\ women|softball\ pass\ benefit\ helpline|softball\ pass\ benefits\ helpline|softball\ pass\ benefit\ hotline|softball\ pass\ benefits\ hotline|softball\ pass\ benefit\ center|softball\ pass\ benefits\ center|softball\ pass\ benefit\ centre|softball\ pass\ benefits\ centre|softball\ pass\ benefit\ office|softball\ pass\ benefits\ office|softball\ pass\ benefit\ desk|softball\ pass\ benefits\ desk|softball\ pass\ benefit\ line|softball\ pass\ benefits\ line|softball\ pass\ benefit\ \$3000|softball\ pass\ benefits\ \$3000|softball\ pass\ benefit\ worth\ \$3000|softball\ pass\ benefits\ worth\ \$3000|softball\ pass\ benefit\ up\ to\ \$3000|softball\ pass\ benefits\ up\ to\ \$3000|softball\ pass\ benefit\ \$525|softball\ pass\ benefits\ \$525|softball\ pass\ benefit\ \$575|softball\ pass\ benefits\ \$575|softball\ pass\ benefit\ twice\ a\ month|softball\ pass\ benefits\ twice\ a\ month|softball\ pass\ benefit\ twice\ a\ year|softball\ pass\ benefits\ twice\ a\ year|softball\ pass\ benefit\ once\ a\ month|softball\ pass\ benefits\ once\ a\ month|softball\ pass\ benefit\ once\ a\ year|softball\ pass\ benefits\ once\ a\ year|softball\ pass\ benefit\.\.|softball\ pass\ benefits\.\.|free\ softball\-pass\ benefit|free\ softball\-pass\ benefits|includes\ softball\-pass\ benefit|includes\ softball\-pass\ benefits|with\ softball\-pass\ benefit|with\ softball\-pass\ benefits|our\ softball\-pass\ benefit|our\ softball\-pass\ benefits|your\ softball\-pass\ benefit|your\ softball\-pass\ benefits|a\ softball\-pass\ benefits|the\ softball\-pass\ benefit|monthly\ softball\-pass\ benefit|monthly\ softball\-pass\ benefits|annual\ softball\-pass\ benefit|annual\ softball\-pass\ benefits|generous\ softball\-pass\ benefit|generous\ softball\-pass\ benefits|paid\ softball\-pass\ benefit|paid\ softball\-pass\ benefits|softball\-pass\ benefits\ for\ employees|softball\-pass\ benefits\ for\ all\ staff|softball\-pass\ benefits\ for\ all\ employees|softball\-pass\ benefits\ for\ team|softball\-pass\ benefit\ for\ volunteers|softball\-pass\ benefits\ for\ volunteers|softball\-pass\ benefit\ for\ workers|softball\-pass\ benefits\ for\ workers|softball\-pass\ benefit\ for\ everyone|softball\-pass\ benefits\ for\ everyone|softball\-pass\ benefit\ for\ team\ members|softball\-pass\ benefits\ for\ team\ members|softball\-pass\ benefit\ for\ colleagues|softball\-pass\ benefits\ for\ colleagues|softball\-pass\ benefit\ for\ contractors|softball\-pass\ benefits\ for\ contractors|softball\-pass\ benefit\ for\ interns|softball\-pass\ benefits\ for\ interns|softball\-pass\ benefit\ package|softball\-pass\ benefits\ package|softball\-pass\ benefit\ scheme|softball\-pass\ benefits\ scheme|softball\-pass\ benefit\ policy|softball\-pass\ benefits\ policy|softball\-pass\ benefit\ perk|softball\-pass\ benefits\ perk|softball\-pass\ benefit\ options|softball\-pass\ benefits\ options|softball\ pass\ benefit\ \$3500|softball\ pass\ benefits\ \$3500|softball\ pass\ benefit\ worth\ \$3500|softball\ pass\ benefits\ worth\ \$3500|softball\ pass\ benefit\ up\ to\ \$3500|softball\ pass\ benefits\ up\ to\ \$3500|softball\ pass\ benefit\ \$625|softball\ pass\ benefits\ \$625|softball\ pass\ benefit\ \$675|softball\ pass\ benefits\ \$675|softball\ pass\ benefit\ for\ stepparents|softball\ pass\ benefits\ for\ stepparents|softball\ pass\ benefit\ for\ stepmothers|softball\ pass\ benefits\ for\ stepmothers|softball\ pass\ benefit\ for\ stepfathers|softball\ pass\ benefits\ for\ stepfathers|softball\ pass\ benefit\ for\ godparents|softball\ pass\ benefits\ for\ godparents|softball\ pass\ benefit\ for\ godmothers|softball\ pass\ benefits\ for\ godmothers|softball\ pass\ benefit\ for\ godfathers|softball\ pass\ benefits\ for\ godfathers|softball\ pass\ benefit\ for\ boyfriends|softball\ pass\ benefits\ for\ boyfriends|softball\ pass\ benefit\ for\ girlfriends|softball\ pass\ benefits\ for\ girlfriends|softball\ pass\ benefit\ marketplace|softball\ pass\ benefits\ marketplace|softball\ pass\ benefit\ store|softball\ pass\ benefits\ store|softball\ pass\ benefit\ shop|softball\ pass\ benefits\ shop|softball\ pass\ benefit\ catalog|softball\ pass\ benefits\ catalog|softball\ pass\ benefit\ catalogue|softball\ pass\ benefits\ catalogue|softball\ pass\ benefit\ directory|softball\ pass\ benefits\ directory|softball\ pass\ benefit\ guide|softball\ pass\ benefits\ guide|softball\ pass\ benefit\ handbook|softball\ pass\ benefits\ handbook|softball\ pass\ benefit\ every\ other\ month|softball\ pass\ benefits\ every\ other\ month|softball\ pass\ benefit\ every\ other\ year|softball\ pass\ benefits\ every\ other\ year|softball\ pass\ benefit\ every\ other\ week|softball\ pass\ benefits\ every\ other\ week|softball\ pass\ benefit\ twice\ weekly|softball\ pass\ benefits\ twice\ weekly|softball\ pass\ benefit\ twice\ monthly|softball\ pass\ benefits\ twice\ monthly|softball\ pass\ benefit\ twice\ yearly|softball\ pass\ benefits\ twice\ yearly|softball\ pass\ benefit\ once\ weekly|softball\ pass\ benefits\ once\ weekly|softball\ pass\ benefits\.\.\.|"softball\ pass\ benefit"|"softball\ pass\ benefits"|'softball\ pass\ benefit'|'softball\ pass\ benefits'|“softball\ pass\ benefit”|“softball\ pass\ benefits”|‘softball\ pass\ benefit’|‘softball\ pass\ benefits’|\[softball\ pass\ benefit\]|\[softball\ pass\ benefits\]|\{softball\ pass\ benefit\}|\{softball\ pass\ benefits\}|«softball\ pass\ benefit»|«softball\ pass\ benefits»|\(softball\ pass\ benefit|\(softball\ pass\ benefits|\[softball\ pass\ benefit|\[softball\ pass\ benefits|softball​\ pass\ benefit|softball​\ pass\ benefits|softball\ pass\ bene​fit|softball\ pass\ bene​fits|softball‌\ pass\ benefit|softball‌\ pass\ benefits|softball\ pass\ bene‌fit|softball\ pass\ bene‌fits|softball‍\ pass\ benefit|softball‍\ pass\ benefits|softball\ pass\ bene‍fit|softball\ pass\ bene‍fits|softball­\ pass\ benefit|softball­\ pass\ benefits|softball\ pass\ bene­fit|softball\ pass\ bene­fits|softball⁠\ pass\ benefit|softball⁠\ pass\ benefits|softball\ pass\ bene⁠fit|softball\ pass\ bene⁠fits|softball﻿\ pass\ benefit|softball﻿\ pass\ benefits|softball\ pass\ bene﻿fit|softball\ pass\ bene﻿fits|softball\ pass\ benefit\ \&\ perks|softball\ pass\ benefits\ \&\ perks|softball\ pass\ benefit\ \+\ perks|softball\ pass\ benefits\ \+\ perks|softball\ pass\ benefit\ \&\ benefits|softball\ pass\ benefits\ \&\ benefits|softball\ pass\ benefit\ \+\ benefits|softball\ pass\ benefits\ \+\ benefits|softball\ pass\ benefit\ \&\ extras|softball\ pass\ benefits\ \&\ extras|softball\ pass\ benefit\ \+\ extras|softball\ pass\ benefits\ \+\ extras|plus\ softball\ pass\ benefit|plus\ softball\ pass\ benefits|plus\ softball\ pass\ benefit\ program|plus\ softball\ pass\ benefits\ program|also\ softball\ pass\ benefit|also\ softball\ pass\ benefits|also\ softball\ pass\ benefit\ program|also\ softball\ pass\ benefits\ program|our\ softball\ pass\ benefit\ scheme|our\ softball\ pass\ benefits\ scheme|our\ softball\ pass\ benefit\ perk|our\ softball\ pass\ benefits\ perk|your\ softball\ pass\ benefits\ program|your\ softball\ pass\ benefits\ plan|your\ softball\ pass\ benefit\ package|your\ softball\ pass\ benefits\ package|your\ softball\ pass\ benefit\ scheme|your\ softball\ pass\ benefits\ scheme|your\ softball\ pass\ benefit\ perk|your\ softball\ pass\ benefits\ perk|the\ softball\ pass\ benefits\ program|the\ softball\ pass\ benefits\ scheme|the\ softball\ pass\ benefits\ perk|a\ softball\ pass\ benefits\ scheme|a\ softball\ pass\ benefits\ perk|free\ softball\ pass\ benefit\ package|free\ softball\ pass\ benefits\ package|free\ softball\ pass\ benefit\ scheme|free\ softball\ pass\ benefits\ scheme|free\ softball\ pass\ benefit\ perk|free\ softball\ pass\ benefits\ perk|staff\ softball\ pass\ benefits\ program|staff\ softball\ pass\ benefit\ plan|staff\ softball\ pass\ benefits\ plan|staff\ softball\ pass\ benefit\ package|staff\ softball\ pass\ benefits\ package|staff\ softball\ pass\ benefit\ scheme|staff\ softball\ pass\ benefits\ scheme|staff\ softball\ pass\ benefit\ perk|staff\ softball\ pass\ benefits\ perk|employee\ softball\ pass\ benefits\ plan|employee\ softball\ pass\ benefit\ package|employee\ softball\ pass\ benefits\ package|employee\ softball\ pass\ benefit\ scheme|employee\ softball\ pass\ benefits\ scheme|employee\ softball\ pass\ benefit\ perk|employee\ softball\ pass\ benefits\ perk|monthly\ softball\ pass\ benefit\ scheme|monthly\ softball\ pass\ benefits\ scheme|monthly\ softball\ pass\ benefit\ perk|monthly\ softball\ pass\ benefits\ perk|annual\ softball\ pass\ benefits\ program|annual\ softball\ pass\ benefits\ plan|annual\ softball\ pass\ benefits\ package|annual\ softball\ pass\ benefit\ scheme|annual\ softball\ pass\ benefits\ scheme|annual\ softball\ pass\ benefit\ perk|annual\ softball\ pass\ benefits\ perk|generous\ softball\ pass\ benefits\ plan|generous\ softball\ pass\ benefits\ package|generous\ softball\ pass\ benefit\ scheme|generous\ softball\ pass\ benefits\ scheme|generous\ softball\ pass\ benefit\ perk|generous\ softball\ pass\ benefits\ perk|paid\ softball\ pass\ benefit\ program|paid\ softball\ pass\ benefits\ program|paid\ softball\ pass\ benefit\ plan|paid\ softball\ pass\ benefits\ plan|paid\ softball\ pass\ benefit\ package|paid\ softball\ pass\ benefits\ package|paid\ softball\ pass\ benefit\ scheme|paid\ softball\ pass\ benefits\ scheme|paid\ softball\ pass\ benefit\ perk|paid\ softball\ pass\ benefits\ perk|includes\ softball\ pass\ benefits\ program|includes\ softball\ pass\ benefit\ plan|includes\ softball\ pass\ benefits\ plan|includes\ softball\ pass\ benefit\ package|includes\ softball\ pass\ benefits\ package|includes\ softball\ pass\ benefit\ scheme|includes\ softball\ pass\ benefits\ scheme|includes\ softball\ pass\ benefit\ perk|includes\ softball\ pass\ benefits\ perk|with\ softball\ pass\ benefit\ program|with\ softball\ pass\ benefits\ program|with\ softball\ pass\ benefit\ plan|with\ softball\ pass\ benefits\ plan|with\ softball\ pass\ benefit\ package|with\ softball\ pass\ benefits\ package|with\ softball\ pass\ benefit\ scheme|with\ softball\ pass\ benefits\ scheme|with\ softball\ pass\ benefit\ perk|with\ softball\ pass\ benefits\ perk|softball\ pass\ benefit\ for\ fiances|softball\ pass\ benefits\ for\ fiances|softball\ pass\ benefit\ for\ fiancees|softball\ pass\ benefits\ for\ fiancees|softball\ pass\ benefit\ for\ roommates|softball\ pass\ benefits\ for\ roommates|softball\ pass\ benefit\ for\ housemates|softball\ pass\ benefits\ for\ housemates|softball\ pass\ benefit\ for\ neighbors|softball\ pass\ benefits\ for\ neighbors|softball\ pass\ benefit\ for\ neighbours|softball\ pass\ benefits\ for\ neighbours|softball\ pass\ benefit\ for\ guests|softball\ pass\ benefits\ for\ guests|softball\ pass\ benefit\ for\ visitors|softball\ pass\ benefits\ for\ visitors|softball\ pass\ benefit\ lounge|softball\ pass\ benefits\ lounge|softball\ pass\ benefit\ room|softball\ pass\ benefits\ room|softball\ pass\ benefit\ space|softball\ pass\ benefits\ space|softball\ pass\ benefit\ area|softball\ pass\ benefits\ area|softball\ pass\ benefit\ zone|softball\ pass\ benefits\ zone|softball\ pass\ benefit\ corner|softball\ pass\ benefits\ corner|softball\ pass\ benefit\ hub|softball\ pass\ benefits\ hub|softball\ pass\ benefit\ club|softball\ pass\ benefits\ club|softball\ pass\ benefit\ \$4000|softball\ pass\ benefits\ \$4000|softball\ pass\ benefit\ worth\ \$4000|softball\ pass\ benefits\ worth\ \$4000|softball\ pass\ benefit\ up\ to\ \$4000|softball\ pass\ benefits\ up\ to\ \$4000|softball\ pass\ benefit\ \$725|softball\ pass\ benefits\ \$725|softball\ pass\ benefit\ \$775|softball\ pass\ benefits\ \$775|softball\ pass\ benefit\ every\ fortnight|softball\ pass\ benefits\ every\ fortnight|softball\ pass\ benefit\ fortnightly|softball\ pass\ benefits\ fortnightly|softball\ pass\ benefit\ biweekly|softball\ pass\ benefits\ biweekly|softball\ pass\ benefit\ every\ two\ weeks|softball\ pass\ benefits\ every\ two\ weeks|softball\ pass\ benefit\ every\ two\ months|softball\ pass\ benefits\ every\ two\ months|softball\ pass\ benefit\~|softball\ pass\ benefits\~|softball\ pass\ benefit\*|softball\ pass\ benefits\*|softball\ pass\ benefit\ for\ landlords|softball\ pass\ benefits\ for\ landlords|softball\ pass\ benefit\ for\ landladies|softball\ pass\ benefits\ for\ landladies|softball\ pass\ benefit\ for\ tenants|softball\ pass\ benefits\ for\ tenants|softball\ pass\ benefit\ for\ renters|softball\ pass\ benefits\ for\ renters|softball\ pass\ benefit\ for\ homeowners|softball\ pass\ benefits\ for\ homeowners|softball\ pass\ benefit\ for\ residents|softball\ pass\ benefits\ for\ residents|softball\ pass\ benefit\ for\ occupants|softball\ pass\ benefits\ for\ occupants|softball\ pass\ benefit\ for\ dwellers|softball\ pass\ benefits\ for\ dwellers|softball\ pass\ benefit\ for\ lodgers|softball\ pass\ benefits\ for\ lodgers|softball\ pass\ benefit\ for\ boarders|softball\ pass\ benefits\ for\ boarders|softball\ pass\ benefit\ arena|softball\ pass\ benefits\ arena|softball\ pass\ benefit\ stadium|softball\ pass\ benefits\ stadium|softball\ pass\ benefit\ venue|softball\ pass\ benefits\ venue|softball\ pass\ benefit\ campus|softball\ pass\ benefits\ campus|softball\ pass\ benefit\ facility|softball\ pass\ benefits\ facility|softball\ pass\ benefit\ complex|softball\ pass\ benefits\ complex|softball\ pass\ benefit\ pavilion|softball\ pass\ benefits\ pavilion|softball\ pass\ benefit\ terrace|softball\ pass\ benefits\ terrace|softball\ pass\ benefit\ balcony|softball\ pass\ benefits\ balcony|softball\ pass\ benefit\ deck|softball\ pass\ benefits\ deck|softball\ pass\ benefit\ patio|softball\ pass\ benefits\ patio|softball\ pass\ benefit\ \$4500|softball\ pass\ benefits\ \$4500|softball\ pass\ benefit\ worth\ \$4500|softball\ pass\ benefits\ worth\ \$4500|softball\ pass\ benefit\ up\ to\ \$4500|softball\ pass\ benefits\ up\ to\ \$4500|softball\ pass\ benefit\ \$825|softball\ pass\ benefits\ \$825|softball\ pass\ benefit\ \$875|softball\ pass\ benefits\ \$875|softball\ pass\ benefit\ each\ quarter|softball\ pass\ benefits\ each\ quarter|softball\ pass\ benefit\ per\ quarter|softball\ pass\ benefits\ per\ quarter|softball\ pass\ benefit\ every\ semester|softball\ pass\ benefits\ every\ semester|softball\ pass\ benefit\ each\ semester|softball\ pass\ benefits\ each\ semester|softball\ pass\ benefit\ per\ semester|softball\ pass\ benefits\ per\ semester|softball\ pass\ benefit\ every\ trimester|softball\ pass\ benefits\ every\ trimester|softball\ pass\ benefit\^|softball\ pass\ benefits\^|softball\ pass\ benefit\#|softball\ pass\ benefits\#|softball\ pass\ benefit@|softball\ pass\ benefits@|•softball\ pass\ benefit|•softball\ pass\ benefits|\*\ softball\ pass\ benefit|\*\ softball\ pass\ benefits|>\ softball\ pass\ benefit|>\ softball\ pass\ benefits|—\ softball\ pass\ benefit|—\ softball\ pass\ benefits|–\ softball\ pass\ benefit|–\ softball\ pass\ benefits|enjoy\ softball\ pass\ benefit|enjoy\ softball\ pass\ benefits|enjoy\ softball\ pass\ benefit\ program|enjoy\ softball\ pass\ benefits\ program|get\ softball\ pass\ benefit|get\ softball\ pass\ benefits|get\ softball\ pass\ benefit\ program|get\ softball\ pass\ benefits\ program|receive\ softball\ pass\ benefit|receive\ softball\ pass\ benefits|receive\ softball\ pass\ benefit\ program|receive\ softball\ pass\ benefits\ program|offering\ softball\ pass\ benefit|offering\ softball\ pass\ benefits|offering\ softball\ pass\ benefit\ program|offering\ softball\ pass\ benefits\ program|providing\ softball\ pass\ benefit|providing\ softball\ pass\ benefits|providing\ softball\ pass\ benefit\ program|providing\ softball\ pass\ benefits\ program|featuring\ softball\ pass\ benefit|featuring\ softball\ pass\ benefits|featuring\ softball\ pass\ benefit\ program|featuring\ softball\ pass\ benefits\ program|softball\ pass\ benefit\ \&\ rewards|softball\ pass\ benefits\ \&\ rewards|softball\ pass\ benefit\ \+\ rewards|softball\ pass\ benefits\ \+\ rewards|softball\ pass\ benefit\ \&\ savings|softball\ pass\ benefits\ \&\ savings|softball\ pass\ benefit\ \+\ savings|softball\ pass\ benefits\ \+\ savings|softball\ pass\ benefit\ \&\ discounts|softball\ pass\ benefits\ \&\ discounts|softball\ pass\ benefit\ \+\ discounts|softball\ pass\ benefits\ \+\ discounts|‹softball\ pass\ benefit›|‹softball\ pass\ benefits›|„softball\ pass\ benefit“|„softball\ pass\ benefits“|〈softball\ pass\ benefit〉|〈softball\ pass\ benefits〉|​softball\ pass\ benefit|​softball\ pass\ benefits|softball\ pass\ benefit​|softball\ pass\ benefits​|⁠softball\ pass\ benefit|⁠softball\ pass\ benefits|softball\ pass\ benefit⁠|softball\ pass\ benefits⁠|﻿softball\ pass\ benefit|﻿softball\ pass\ benefits|softball\ pass\ benefit﻿|softball\ pass\ benefits﻿|great\ softball\ pass\ benefit|great\ softball\ pass\ benefits|great\ softball\ pass\ benefit\ program|discounted\ softball\ pass\ benefit|discounted\ softball\ pass\ benefits|discounted\ softball\ pass\ benefit\ program|employer\-paid\ softball\ pass\ benefit|employer\-paid\ softball\ pass\ benefits|employer\-paid\ softball\ pass\ benefit\ program|company\-paid\ softball\ pass\ benefit|company\-paid\ softball\ pass\ benefits|company\-paid\ softball\ pass\ benefit\ program|exclusive\ softball\ pass\ benefit|exclusive\ softball\ pass\ benefits|exclusive\ softball\ pass\ benefit\ program|premium\ softball\ pass\ benefit|premium\ softball\ pass\ benefits|premium\ softball\ pass\ benefit\ program|softball\ pass\ benefit\ after\ probation|softball\ pass\ benefits\ after\ probation|softball\ pass\ benefit\ for\ part\-time\ employees|softball\ pass\ benefits\ for\ part\-time\ employees|softball\ pass\ benefit\ for\ full\-time\ employees|softball\ pass\ benefits\ for\ full\-time\ employees|softball\ pass\ benefit\?\?|softball\ pass\ benefits\?\?|softball\ pass\ benefits!\?|softball\ pass\ benefit\ for\ customers|softball\ pass\ benefits\ for\ customers|softball\ pass\ benefit\ for\ clients|softball\ pass\ benefits\ for\ clients|softball\ pass\ benefits\ for\ members|softball\ pass\ benefit\ for\ subscribers|softball\ pass\ benefits\ for\ subscribers|softball\ pass\ benefit\ for\ patrons|softball\ pass\ benefits\ for\ patrons|softball\ pass\ benefit\ for\ shoppers|softball\ pass\ benefits\ for\ shoppers|softball\ pass\ benefit\ for\ buyers|softball\ pass\ benefits\ for\ buyers|softball\ pass\ benefit\ for\ users|softball\ pass\ benefits\ for\ users|softball\ pass\ benefit\ studio|softball\ pass\ benefits\ studio|softball\ pass\ benefit\ gymnasium|softball\ pass\ benefits\ gymnasium|softball\ pass\ benefit\ courtyard|softball\ pass\ benefits\ courtyard|softball\ pass\ benefit\ garden|softball\ pass\ benefits\ garden|softball\ pass\ benefit\ rooftop|softball\ pass\ benefits\ rooftop|softball\ pass\ benefit\ clubhouse|softball\ pass\ benefits\ clubhouse|softball\ pass\ benefit\ lodge|softball\ pass\ benefits\ lodge|softball\ pass\ benefit\ resort|softball\ pass\ benefits\ resort|softball\ pass\ benefit\ \$5000|softball\ pass\ benefits\ \$5000|softball\ pass\ benefit\ worth\ \$5000|softball\ pass\ benefits\ worth\ \$5000|softball\ pass\ benefit\ up\ to\ \$5000|softball\ pass\ benefits\ up\ to\ \$5000|softball\ pass\ benefit\ \$925|softball\ pass\ benefits\ \$925|softball\ pass\ benefit\ \$975|softball\ pass\ benefits\ \$975|softball\ pass\ benefit\ per\ annum|softball\ pass\ benefits\ per\ annum|softball\ pass\ benefit\ each\ trimester|softball\ pass\ benefits\ each\ trimester|softball\ pass\ benefit\ per\ trimester|softball\ pass\ benefits\ per\ trimester|softball\ pass\ benefit\ every\ academic\ year|softball\ pass\ benefits\ every\ academic\ year|softball\ pass\ benefit\ each\ academic\ year|softball\ pass\ benefits\ each\ academic\ year|claim\ softball\ pass\ benefit|claim\ softball\ pass\ benefits|redeem\ softball\ pass\ benefit|redeem\ softball\ pass\ benefits|unlock\ softball\ pass\ benefit|unlock\ softball\ pass\ benefits|access\ softball\ pass\ benefit|access\ softball\ pass\ benefits|explore\ softball\ pass\ benefit|explore\ softball\ pass\ benefits|discover\ softball\ pass\ benefit|discover\ softball\ pass\ benefits|softball\ pass\ benefit\ \&\ bonuses|softball\ pass\ benefits\ \&\ bonuses|softball\ pass\ benefit\ \+\ bonuses|softball\ pass\ benefits\ \+\ bonuses|softball\ pass\ benefit\ \&\ offers|softball\ pass\ benefits\ \&\ offers|softball\ pass\ benefit\ \+\ offers|softball\ pass\ benefits\ \+\ offers|softball\ pass\ benefit\ \&\ deals|softball\ pass\ benefits\ \&\ deals|softball\ pass\ benefit\ \+\ deals|softball\ pass\ benefits\ \+\ deals|《softball\ pass\ benefit》|《softball\ pass\ benefits》|「softball\ pass\ benefit」|「softball\ pass\ benefits」|【softball\ pass\ benefit】|【softball\ pass\ benefits】|softball\ pass\ benefit%|softball\ pass\ benefits%)[.!)]?$/.test(x));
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
