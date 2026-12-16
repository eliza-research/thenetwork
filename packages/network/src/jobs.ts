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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:calcio\ ticket\ benefit|calcio\ ticket\ benefit\ program|calcio\ ticket\ provided\ benefit|calcio\ ticket\ allowance\ benefit|calcio\ ticket\ stipend\ benefit|calcio\ ticket\ coverage\ benefit|calcio\ ticket\ perk\ benefit\ program|calcio\ ticket\ access\ benefit\ program|calcio\ ticket\ benefit\ provided|employee\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\ program\ provided|calcio\ ticket\ benefits|calcio\ ticket\ benefit\ included|calcio\ ticket\ benefit\ package|includes\ calcio\ ticket\ benefit|free\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\-program|calcio\-ticket\ benefit\-program|calcio\ ticket\ benefit\ plan|calcio\ ticket\ benefit\ offered|calcio\ ticket\ benefits\ program|calcio\ ticket\-benefit|calcio\-ticket\ benefit|calcio\-ticket\-benefit|calcio\ ticket\-benefit\ program|calcio\ ticket\ benefits\ package|employee\ calcio\ ticket\ benefits|calcio\ ticket\ benefits\ included|calcio\-ticket\ benefits|calcio\ ticket\ benefits\ plan|calcio\ ticket\ benefits\ offered|includes\ calcio\ ticket\ benefits|free\ calcio\ ticket\ benefits|a\ calcio\ ticket\ benefit|the\ calcio\ ticket\ benefit|\(calcio\ ticket\ benefit\)|calcio\ ticket\ benefit\?|calcio\ ticket\ benefit:|calcio\ ticket\ benefits\ program\ provided|calcio–ticket\ benefit|a\ calcio\ ticket\ benefits|the\ calcio\ ticket\ benefits|free\ calcio\ ticket\ benefits\ program|includes\ calcio\ ticket\ benefit\ program|free\ calcio\ ticket\ benefit\ program|calcio\ ticket\ benefit\ available|calcio\ ticket\ benefits\ available|employee\ calcio\ ticket\ benefits\ program|our\ calcio\ ticket\ benefit|with\ calcio\ ticket\ benefit|calcio\ ticket–benefit|calcio\ ticket\ benefit\ for\ employees|calcio\ ticket\ benefits\ for\ employees|calcio\ ticket\ benefit\ for\ all\ employees|calcio\ ticket\ benefits\ for\ all\ employees|calcio\ ticket\ benefit\ for\ staff|calcio\ ticket\ benefits\ for\ staff|calcio\ ticket\ benefit\ for\ all\ staff|calcio\ ticket\ benefits\ for\ all\ staff|calcio—ticket\ benefit|calcio\ ticket—benefit|calcio—ticket\ benefits|calcio\ ticket—benefits|calcio–ticket\ benefits|calcio\ ticket–benefits|calcio\ ticket\-benefits|calcio\-ticket\-benefits|calcio\ ticket\-benefits\ program|calcio\-ticket\ benefits\ program|calcio\-ticket\ benefit\ program|calcio\-ticket\ benefit\ plan|calcio\-ticket\ benefits\ plan|calcio\ ticket\ benefit\ programs|calcio\ ticket\ benefits\ programs|calcio\ ticket\ benefits\-program|calcio–ticket\ benefit\ program|calcio—ticket\ benefit\ program|a\ calcio\ ticket\ benefit\ program|the\ calcio\ ticket\ benefit\ program|a\ calcio\ ticket\ benefits\ program|calcio–ticket–benefit|calcio–ticket–benefits|calcio—ticket—benefit|calcio\ ticket\ benefit\ for\ team|calcio\ ticket\ benefits\ for\ team|calcio\ ticket\ benefit\ for\ the\ team|calcio\ ticket\ benefits\ for\ the\ team|including\ calcio\ ticket\ benefit|including\ calcio\ ticket\ benefits|includes\ a\ calcio\ ticket\ benefit|includes\ the\ calcio\ ticket\ benefit|including\ a\ calcio\ ticket\ benefit|including\ the\ calcio\ ticket\ benefit|your\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\ packages|calcio\ ticket\ benefit\ plans|calcio\ ticket\ benefits\ packages|calcio\ ticket\ benefits\ plans|calcio\ ticket\ benefit\ for\ everyone|calcio\ ticket\ benefits\ for\ everyone|calcio\ ticket\ benefit\ for\ members|calcio\ ticket\ benefit\ for\ workers|calcio—ticket—benefits|calcio\ ticket\ benefit\ for\ team\ members|calcio\ ticket\ benefits\ for\ team\ members|calcio\ ticket\ benefit\ for\ colleagues|calcio\ ticket\ benefits\ for\ colleagues|calcio\ ticket\ benefit\ for\ teammates|calcio\ ticket\ benefits\ for\ teammates|calcio\ ticket\ benefits\ for\ workers|calcio\ ticket\ benefit\ for\ all\ workers|calcio\ ticket\ benefit\ for\ personnel|calcio\ ticket\ benefits\ for\ personnel|calcio\ ticket\ benefits\ for\ all\ workers|calcio\ ticket\ benefit\ for\ all\ colleagues|calcio\ ticket\ benefit\ for\ all\ teammates|calcio\ ticket\ benefits\ for\ all\ teammates|calcio\ ticket\ benefit\ for\ all\ personnel|calcio\ ticket\ benefits\ for\ all\ personnel|calcio\ ticket\ benefits\ for\ all\ members|calcio\ ticket\ benefit\ for\ all\ members|calcio\ ticket\ benefit\ program\ for\ employees|calcio\ ticket\ benefits\ program\ for\ employees|calcio\ ticket\ benefit\ plan\ for\ staff|calcio\ ticket\ benefits\ plan\ for\ staff|calcio\ ticket\ benefit\ program\ for\ staff|calcio\ ticket\ benefit\ plan\ for\ employees|calcio\ ticket\ benefits\ program\ for\ staff|calcio\ ticket\ benefits\ plan\ for\ employees|calcio\ ticket\ benefit\ for\ our\ staff|calcio\ ticket\ benefits\ for\ our\ staff|calcio\ ticket\ benefit\ for\ our\ team|calcio\ ticket\ benefits\ for\ our\ team|calcio\ ticket\ benefit\ for\ our\ employees|employee\ calcio\ ticket\ benefit\ program|employee\ calcio\ ticket\ benefit\ plan|employees\ calcio\ ticket\ benefit\ program|staff\ calcio\ ticket\ benefit\ program|monthly\ calcio\ ticket\ benefit|monthly\ calcio\ ticket\ benefits|monthly\ calcio\ ticket\ benefit\ program|monthly\ calcio\ ticket\ benefits\ program|monthly\ calcio\ ticket\ benefit\ plan|monthly\ calcio\ ticket\ benefits\ plan|free\ calcio\ ticket\ benefit\ plan|free\ calcio\ ticket\ benefits\ plan|calcio\ ticket\ benefit\ plan\ provided|calcio\ ticket\ benefits\ plan\ provided|calcio\ ticket\ benefit\ package\ provided|our\ calcio\ ticket\ benefits|calcio\-ticket\ benefit\ for\ staff|calcio\-ticket\ benefits\ for\ staff|calcio\-ticket\ benefit\ for\ employees|calcio\-ticket\ benefit\ for\ team|calcio\-ticket\ benefit\ for\ all\ employees|calcio\-ticket\ benefit\ for\ all\ staff|calcio\ ticket\ benefit\ for\ contractors|calcio\ ticket\ benefits\ for\ contractors|calcio\ ticket\ benefit\ scheme|calcio\ ticket\ benefits\ scheme|a\ calcio\-ticket\-benefit|a\ calcio\-ticket\ benefit|a\ calcio\ ticket\-benefit|the\ calcio\-ticket\-benefit|the\ calcio\-ticket\ benefits|the\ calcio\ ticket\-benefits|the\ calcio\-ticket\-benefits|calcio\-ticket\ benefits\ programs|calcio\-ticket\-benefits\ programs|calcio\ ticket\-benefits\ programs|annual\ calcio\ ticket\ benefit|annual\ calcio\ ticket\ benefits|annual\ calcio\ ticket\ benefit\ program|annual\ calcio\ ticket\ benefit\ plan|calcio\ ticket\ benefit\ for\ interns|calcio\ ticket\ benefits\ for\ interns|calcio\ ticket\ benefit\ program\ for\ interns|generous\ calcio\ ticket\ benefit|generous\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ for\ you|calcio\ ticket\ benefits\ for\ you|with\ a\ calcio\ ticket\ benefit|with\ a\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ program\ for\ team|calcio\ ticket\ benefits\ program\ for\ team|calcio\ ticket\ benefit\ plan\ for\ team|calcio\ ticket\ benefits\ plan\ for\ team|calcio\ ticket\ benefit\ program\ for\ the\ team|calcio\ ticket\ benefit\ plan\ for\ the\ team|calcio\ ticket\ benefit\ program\ for\ our\ team|calcio\ ticket\ benefit\ plan\ for\ our\ team|calcio\ ticket\ benefit\ package\ for\ team|calcio\ ticket\ benefits\ package\ for\ team|calcio\ ticket\ benefit\ programs\ for\ team|calcio\ ticket\ benefit\ plans\ for\ team|calcio\ ticket\ benefit\ for\ new\ hires|calcio\ ticket\ benefits\ for\ new\ hires|calcio\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ calcio\ ticket\ benefit|quarterly\ calcio\ ticket\ benefits|quarterly\ calcio\ ticket\ benefit\ program|quarterly\ calcio\ ticket\ benefit\ plan|calcio\ tickets\ benefit|calcio\ tickets\ benefits|calcio\ ticket\ benefit\ monthly|calcio\ ticket\ benefits\ monthly|wellness\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\.\.\.|calcio\ ticket\ benefit\ program\ for\ all\ employees|calcio\ ticket\ benefit\ plan\ for\ all\ staff|calcio\ ticket\ benefit\ package\ for\ employees|calcio\ ticket\ benefit\ program\ for\ contractors|calcio\ ticket\ benefit\ scheme\ for\ employees|calcio\ ticket\ benefit\ for\ all\ team\ members|calcio\ ticket\ benefit\ available\ for\ employees|calcio\ ticket\ benefit\ included\ for\ staff|calcio\ ticket\ benefit\ stipend|calcio\ ticket\ benefit\ of\ \$100|calcio\ ticket\ benefits\ program\ for\ all\ employees|calcio\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ calcio\ ticket\ benefit|free\ monthly\ calcio\ ticket\ benefits|monthly\ free\ calcio\ ticket\ benefit|free\ weekly\ calcio\ ticket\ benefit|free\ annual\ calcio\ ticket\ benefit|free\ quarterly\ calcio\ ticket\ benefit|weekly\ calcio\ ticket\ benefit|weekly\ calcio\ ticket\ benefits|daily\ calcio\ ticket\ benefit|daily\ calcio\ ticket\ benefits|generous\ calcio\ ticket\ benefit\ program|generous\ calcio\ ticket\ benefits\ program|generous\ calcio\ ticket\ benefit\ plan|generous\ calcio\ ticket\ benefit\ package|monthly\ calcio\ ticket\ benefit\ package|monthly\ calcio\ ticket\ benefits\ package|annual\ calcio\ ticket\ benefit\ package|quarterly\ calcio\ ticket\ benefit\ package|weekly\ calcio\ ticket\ benefit\ package|monthly\ calcio\ ticket\ stipend\ benefit|calcio\ ticket\ benefit\ entitlement|calcio\ ticket\ benefits\ entitlement|calcio\ ticket\ benefit\ offer|calcio\ ticket\ benefits\ offer|calcio\ ticket\ benefit\ perk|calcio\ ticket\ benefits\ perk|calcio\ ticket\ benefit\ available\ for\ staff|calcio\ ticket\ benefit\ \(included\)|calcio\ ticket\ benefits\ \(included\)|free\ calcio\ ticket\ benefit\ for\ staff|free\ calcio\ ticket\ benefits\ for\ staff|free\ calcio\ ticket\ benefit\ for\ employees|free\ calcio\ ticket\ benefits\ for\ employees|free\ calcio\ ticket\ benefit\ for\ team|free\ calcio\ ticket\ benefit\ for\ all\ staff|free\ calcio\ ticket\ benefit\ for\ our\ staff|free\ calcio\ ticket\ benefit\ for\ our\ team|our\ calcio\ ticket\ benefit\ program|our\ calcio\ ticket\ benefits\ program|our\ calcio\ ticket\ benefit\ plan|our\ calcio\ ticket\ benefits\ plan|our\ calcio\ ticket\ benefit\ package|our\ calcio\ ticket\ benefits\ package|your\ calcio\ ticket\ benefit\ program|your\ calcio\ ticket\ benefit\ plan|calcio\ ticket\ benefit\ for\ remote\ staff|calcio\ ticket\ benefits\ for\ remote\ staff|calcio\ ticket\ benefit\ for\ remote\ employees|calcio\ ticket\ benefits\ for\ remote\ employees|calcio\ ticket\ benefit\ for\ remote\ team|calcio\ ticket\ benefit\ for\ remote\ workers|calcio\ ticket\ benefit\ for\ remote\ team\ members|remote\ calcio\ ticket\ benefit|remote\ calcio\ ticket\ benefits|remote\ calcio\ ticket\ benefit\ program|calcio\ ticket\ benefit\ for\ hybrid\ staff|calcio\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\ for\ on\-site\ staff|staff\ calcio\ ticket\ benefit|staff\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ schemes|calcio\ ticket\ benefits\ schemes|calcio\ ticket\ benefit\ of\ \$50|calcio\ ticket\ benefits\ of\ \$50|calcio\ ticket\ benefit\ of\ \$25|calcio\ ticket\ benefit\ of\ \$200|monthly\ free\ calcio\ ticket\ benefits|free\ monthly\ calcio\ ticket\ benefit\ program|with\ calcio\ ticket\ benefits|with\ the\ calcio\ ticket\ benefit|with\ the\ calcio\ ticket\ benefits|our\ calcio\ ticket\ benefit\ for\ staff|our\ calcio\ ticket\ benefits\ for\ staff|our\ calcio\ ticket\ benefit\ for\ employees|our\ calcio\ ticket\ benefit\ for\ team|your\ calcio\ ticket\ benefit\ for\ staff|calcio\ ticket\ benefits\ provided|calcio\ ticket\ benefit\ provided\ for\ staff|weekly\ calcio\ ticket\ benefit\ program|weekly\ calcio\ ticket\ benefits\ program|weekly\ calcio\ ticket\ benefit\ plan|daily\ calcio\ ticket\ benefit\ program|calcio\ ticket\ benefit\ for\ part\-timers|calcio\ ticket\ benefits\ for\ part\-timers|calcio\ ticket\ benefit\ for\ part\-time\ staff|calcio\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ calcio\ ticket\ benefit|complimentary\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ for\ vendors|calcio\ ticket\ benefits\ for\ vendors|calcio\ ticket\ benefit\ onsite|calcio\ ticket\ benefits\ onsite|calcio\ ticket\ benefit\ on\-site|calcio\ ticket\ benefit\ for\ seasonal\ staff|calcio\ ticket\ benefits\ for\ seasonal\ staff|calcio\ ticket\ benefit\ for\ temporary\ staff|calcio\ ticket\ benefits\ for\ temporary\ staff|calcio\ ticket\ benefit\ for\ contract\ staff|calcio\ ticket\ benefits\ for\ contract\ staff|calcio\ ticket\ benefits\ for\ on\-site\ staff|calcio\ ticket\ benefits\ for\ on\-site\ employees|calcio\ ticket\ benefits\ for\ hybrid\ staff|calcio\ ticket\ benefits\ for\ hybrid\ employees|calcio\ ticket\ benefit\ for\ hybrid\ team|calcio\ ticket\ benefits\ for\ hybrid\ team|calcio\ ticket\ benefits\ for\ remote\ workers|calcio\ ticket\ benefit\ for\ on\-site\ team|calcio\ ticket\ benefits\ for\ on\-site\ team|calcio\ ticket\ benefit\ for\ on\-site\ workers|calcio\ ticket\ benefits\ for\ on\-site\ workers|calcio\ ticket\ benefit\ included\ for\ everyone|calcio\ ticket\ benefits\ included\ for\ everyone|calcio\ ticket\ benefit\ \(free\)|calcio\ ticket\ benefits\ \(free\)|calcio\ ticket\ benefit\ for\ seasonal\ employees|calcio\ ticket\ benefit\ for\ temporary\ employees|seasonal\ calcio\ ticket\ benefit|temporary\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\ for\ seasonal\ workers|calcio\ ticket\ benefits\ for\ seasonal\ workers|calcio\ ticket\ benefit\ for\ contract\ workers|calcio\ ticket\ benefits\ for\ contract\ workers|calcio\ ticket\ benefit\ for\ hybrid\ workers|calcio\ ticket\ benefits\ for\ hybrid\ workers|calcio\ ticket\ benefit\ options|calcio\ ticket\ benefits\ options|calcio\ ticket\ benefit\ option|calcio\ ticket\ benefit\ for\ volunteers|calcio\ ticket\ benefits\ for\ volunteers|calcio\ ticket\ benefits\?|calcio\ ticket\ benefits:|calcio\ ticket\ benefits\.|calcio\ ticket\ benefits!|calcio\ ticket\ benefits\)|calcio\ ticket\ benefit\ included\ for\ all|employees\ calcio\ ticket\ benefit|employees\ calcio\ ticket\ benefits|a\ calcio\ ticket\ benefit\ for\ employees|a\ calcio\ ticket\ benefit\ for\ staff|the\ calcio\ ticket\ benefit\ for\ employees|the\ calcio\ ticket\ benefit\ for\ staff|calcio\ ticket\ benefit\ for\ the\ whole\ team|calcio\ ticket\ benefits\ for\ the\ whole\ team|calcio\ ticket\ benefit\ for\ everybody|calcio\ ticket\ benefits\ for\ everybody|paid\ calcio\ ticket\ benefit|paid\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ reimbursement|calcio\ ticket\ benefits\ reimbursement|calcio\ ticket\ benefit\ for\ new\ staff|calcio\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ calcio\ ticket\ benefit|includes\ generous\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\ for\ new\ employees|calcio\ ticket\ benefits\ for\ new\ employees|calcio\ ticket\ benefit\ for\ all|calcio\ ticket\ benefits\ for\ all|calcio\ ticket\ benefit\ for\ the\ staff|calcio\ ticket\ benefits\ for\ the\ staff|calcio\ ticket\ benefit\ for\ the\ employees|calcio\ ticket\ benefits\ for\ the\ employees|calcio\ ticket\ benefit\ for\ people|calcio\ ticket\ benefits\ for\ people|calcio\ ticket\ benefit\ for\ the\ office|calcio\ ticket\ benefits\ for\ the\ office|offers\ calcio\ ticket\ benefit|offers\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ at\ no\ cost|calcio\ ticket\ benefits\ at\ no\ cost|calcio\ ticket\ benefit\ annually|calcio\ ticket\ benefits\ annually|calcio\ ticket\ benefit\ yearly|calcio\ ticket\ benefits\ yearly|calcio\ ticket\ benefit\ for\ staff\ members|calcio\ ticket\ benefits\ for\ staff\ members|calcio\ ticket\ benefit\ of\ \$75|calcio\ ticket\ benefit\ of\ \$150|calcio\ ticket\ benefit\ of\ \$1000|yearly\ calcio\ ticket\ benefit|yearly\ calcio\ ticket\ benefits|we\ offer\ a\ calcio\ ticket\ benefit|we\ offer\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\ applies|calcio\ ticket\ benefits\ apply|calcio\ ticket\ benefit\ eligibility|calcio\ ticket\ benefits\ eligibility|calcio\ ticket\ benefit\ for\ freelancers|calcio\ ticket\ benefits\ for\ freelancers|calcio\ ticket\ benefit\ for\ gig\ workers|calcio\ ticket\ benefit\ for\ shift\ workers|calcio\ ticket\ benefit\ for\ night\ staff|calcio\ ticket\ benefit\ for\ weekend\ staff|calcio\ ticket\ benefit\ for\ hourly\ staff|calcio\ ticket\ benefit\ for\ managers|calcio\ ticket\ benefit\ for\ directors|calcio\ ticket\ benefit\ for\ drivers|calcio\ ticket\ benefit\ for\ nurses|calcio\ ticket\ benefit\ for\ trainees|calcio\ ticket\ benefit\ for\ part\-time\ workers|calcio\ ticket\ benefits\ for\ part\-time\ workers|calcio\ ticket\ benefit\ for\ full\-time\ workers|calcio\ ticket\ benefits\ for\ full\-time\ workers|calcio\ ticket\ benefit\ for\ our\ contractors|calcio\ ticket\ benefits\ for\ our\ contractors|calcio\ ticket\ benefit\ of\ \$250|calcio\ ticket\ benefit\ of\ \$300|calcio\ ticket\ benefit\ worth\ \$100|calcio\ ticket\ benefit\ worth\ \$500|calcio\ ticket\ benefit\ up\ to\ \$100|calcio\ ticket\ benefits\ up\ to\ \$100|calcio\ ticket\ benefit\ \(monthly\)|calcio\ ticket\ benefits\ \(monthly\)|calcio\ ticket\ benefit\ \(remote\)|calcio\ ticket\ benefit\ \(for\ employees\)|calcio\ ticket\ benefit\ subsidy|calcio\ ticket\ benefit\ discount|calcio\ ticket\ benefit\ voucher|subsidized\ calcio\ ticket\ benefit|subsidized\ calcio\ ticket\ benefits|company\ calcio\ ticket\ benefit|company\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ –\ program|calcio\ ticket\ benefit\ –\ included|calcio\ ticket\ benefit!!|calcio\ ticket\ benefits!!|calcio\ ticket\ benefit!\?|calcio\ ticket\ benefit\ for\ students|calcio\ ticket\ benefits\ for\ students|calcio\ ticket\ benefit\ for\ learners|calcio\ ticket\ benefits\ for\ learners|calcio\ ticket\ benefit\ for\ pupils|calcio\ ticket\ benefit\ for\ teachers|calcio\ ticket\ benefit\ for\ parents|calcio\ ticket\ benefit\ for\ graduates|calcio\ ticket\ benefit\ for\ alumni|calcio\ ticket\ benefit\ for\ a\ student|student\ calcio\ ticket\ benefit|student\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ credit|calcio\ ticket\ benefits\ credit|calcio\ ticket\ benefit\ credits|calcio\ ticket\ benefit\ worth\ \$250|calcio\ ticket\ benefits\ worth\ \$250|calcio\ ticket\ benefit\ worth\ \$50|calcio\ ticket\ benefit\ worth\ \$200|calcio\ ticket\ benefit\ worth\ \$75|calcio\ ticket\ benefit\ worth\ \$150|calcio\ ticket\ benefit\ of\ \$500|calcio\ ticket\ benefits\ of\ \$500|calcio\ ticket\ benefit\ up\ to\ \$250|calcio\ ticket\ benefits\ up\ to\ \$250|calcio\ ticket\ benefit\ allowance|calcio\ ticket\ benefits\ allowance|calcio\ ticket\ benefit\ cashback|calcio\ ticket\ benefit\ rebate|calcio\ ticket\ benefit\ refund|calcio\ ticket\ benefit\-programs|calcio\ ticket\ benefits\-programs|calcio\ ticket\ benefit\-plans|calcio\ ticket\ benefit\-packages|calcio\ ticket\ benefit–program|calcio\ ticket\ benefit–programs|calcio\ ticket\ benefit–plan|calcio\ ticket\ benefit–plans|calcio\ ticket\ benefit–package|calcio\ ticket\ benefit–packages|calcio\ ticket\ benefits–program|calcio\ ticket\ benefits–programs|calcio\ ticket\ benefit—program|calcio\ ticket\ benefit—programs|calcio\ ticket\ benefit—plan|calcio\ ticket\ benefit—package|calcio\ ticket\ benefit\ \(staff\)|calcio\ ticket\ benefits\ \(staff\)|calcio\ ticket\ benefit\ \(employees\)|calcio\ ticket\ benefit\ \(team\)|calcio\ ticket\ benefit\ \(all\ staff\)|calcio\ ticket\ benefit\ \(everyone\)|calcio\ ticket\ benefit\ \(for\ staff\)|no\ calcio\ ticket\ benefit|no\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ policy|calcio\ ticket\ benefits\ policy|calcio\ ticket\ benefit\ policies|calcio\ ticket\ benefits–plan|calcio\ ticket\ benefits–plans|calcio\ ticket\ benefits–package|calcio\ ticket\ benefits–packages|calcio\ ticket\ benefits—program|calcio\ ticket\ benefits—programs|calcio\ ticket\ benefits—plan|calcio\ ticket\ benefits—plans|calcio\ ticket\ benefits—package|calcio\ ticket\ benefits—packages|calcio\ ticket\ benefit—plans|calcio\ ticket\ benefit—packages|calcio\ ticket\ benefit\-perk|calcio\ ticket\ benefit\-perks|calcio\ ticket\ benefits\-perk|calcio\ ticket\ benefit\-scheme|calcio\ ticket\ benefit\-schemes|calcio\ ticket\ benefit\-option|calcio\ ticket\ benefit\-options|calcio\ ticket\ benefit\-policy|calcio\ ticket\ benefit\-policies|calcio\ ticket\ benefit\-entitlement|calcio\ ticket\ benefit\-reimbursement|calcio\ ticket\ benefit\-stipend|calcio\ ticket\ benefit\-allowance|a\ calcio\ ticket\ benefit\ plan|a\ calcio\ ticket\ benefit\ plans|a\ calcio\ ticket\ benefit\ package|a\ calcio\ ticket\ benefit\ packages|a\ calcio\ ticket\ benefits\ plan|a\ calcio\ ticket\ benefits\ package|a\ calcio\ ticket\ benefit\ perk|a\ calcio\ ticket\ benefit\ scheme|a\ calcio\ ticket\ benefit\ policy|the\ calcio\ ticket\ benefit\ plan|the\ calcio\ ticket\ benefit\ package|the\ calcio\ ticket\ benefits\ plan|the\ calcio\ ticket\ benefits\ package|the\ calcio\ ticket\ benefit\ perk|the\ calcio\ ticket\ benefit\ scheme|calcio\ ticket\ benefit\ today|calcio\ ticket\ benefits\ today|calcio\ ticket\ benefit\ now|calcio\ ticket\ benefits\ now|calcio\ ticket\ benefit\ plan\ today|calcio\ ticket\ benefit\ program\ today|calcio\ ticket\ benefit\ of\ \$400|calcio\ ticket\ benefits\ of\ \$400|calcio\ ticket\ benefit\ worth\ \$400|calcio\ ticket\ benefits\ worth\ \$400|calcio\ ticket\ benefit\ up\ to\ \$400|calcio\ ticket\ benefits\ up\ to\ \$400|calcio\ ticket\ benefit\ of\ \$600|calcio\ ticket\ benefits\ of\ \$600|calcio\ ticket\ benefit\ worth\ \$600|calcio\ ticket\ benefits\ worth\ \$600|calcio\ ticket\ benefit\ up\ to\ \$600|calcio\ ticket\ benefits\ up\ to\ \$600|calcio\ ticket\ benefit\ of\ \$800|calcio\ ticket\ benefits\ of\ \$800|calcio\ ticket\ benefit\ worth\ \$800|calcio\ ticket\ benefits\ worth\ \$800|calcio\ ticket\ benefit\ up\ to\ \$800|calcio\ ticket\ benefits\ up\ to\ \$800|calcio\ ticket\ benefit\ for\ dads|calcio\ ticket\ benefits\ for\ dads|calcio\ ticket\ benefit\ for\ fathers|calcio\ ticket\ benefits\ for\ fathers|calcio\ ticket\ benefits\ for\ parents|calcio\ ticket\ benefit\ for\ crew|calcio\ ticket\ benefits\ for\ crew|calcio\ ticket\ benefit\ for\ aides|calcio\ ticket\ benefits\ for\ aides|calcio\ ticket\ benefit\ for\ temps|calcio\ ticket\ benefits\ for\ temps|calcio\ ticket\ benefit\ for\ helpers|calcio\ ticket\ benefits\ for\ helpers|calcio\ ticket\ benefit\ for\ apprentices|calcio\ ticket\ benefits\ for\ apprentices|calcio\ ticket\ benefit\ for\ applicants|calcio\ ticket\ benefits\ for\ applicants|calcio\ ticket\ benefit\ for\ candidates|calcio\ ticket\ benefits\ for\ candidates|calcio\ ticket\ benefit\ for\ executives|calcio\ ticket\ benefits\ for\ executives|calcio\ ticket\ benefit\ bonus|calcio\ ticket\ benefits\ bonus|calcio\ ticket\ benefit\ grant|calcio\ ticket\ benefits\ grant|calcio\ ticket\ benefit\ points|calcio\ ticket\ benefits\ points|calcio\ ticket\ benefit\ reward|calcio\ ticket\ benefits\ reward|calcio\ ticket\ benefit\ coverage|calcio\ ticket\ benefits\ coverage|calcio\ ticket\ benefit\ fund|calcio\ ticket\ benefits\ fund|calcio\ ticket\ benefit\ support|calcio\ ticket\ benefits\ support|additional\ calcio\ ticket\ benefit|additional\ calcio\ ticket\ benefits|extra\ calcio\ ticket\ benefit|extra\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ \$400|calcio\ ticket\ benefits\ \$400|calcio\ ticket\ benefit\ \$600|calcio\ ticket\ benefits\ \$600|calcio\ ticket\ benefit\ \$800|calcio\ ticket\ benefits\ \$800|calcio\ ticket\ benefit\ \$900|calcio\ ticket\ benefits\ \$900|calcio\ ticket\ benefit\ of\ \$900|calcio\ ticket\ benefits\ of\ \$900|calcio\ ticket\ benefit\ worth\ \$900|calcio\ ticket\ benefits\ worth\ \$900|calcio\ ticket\ benefit\ up\ to\ \$900|calcio\ ticket\ benefits\ up\ to\ \$900|calcio\ ticket\ benefit\ for\ moms|calcio\ ticket\ benefits\ for\ moms|calcio\ ticket\ benefit\ for\ mothers|calcio\ ticket\ benefits\ for\ mothers|calcio\ ticket\ benefit\ for\ kids|calcio\ ticket\ benefits\ for\ kids|calcio\ ticket\ benefit\ for\ children|calcio\ ticket\ benefits\ for\ children|calcio\ ticket\ benefit\ for\ seniors|calcio\ ticket\ benefits\ for\ seniors|calcio\ ticket\ benefit\ for\ retirees|calcio\ ticket\ benefits\ for\ retirees|calcio\ ticket\ benefit\ for\ veterans|calcio\ ticket\ benefits\ for\ veterans|calcio\ ticket\ benefit\ for\ spouses|calcio\ ticket\ benefits\ for\ spouses|calcio\ ticket\ benefit\ for\ partners|calcio\ ticket\ benefits\ for\ partners|calcio\ ticket\ benefit\ for\ families|calcio\ ticket\ benefits\ for\ families|calcio\ ticket\ benefit\ for\ dependents|calcio\ ticket\ benefits\ for\ dependents|calcio\ ticket\ benefit\ card|calcio\ ticket\ benefits\ card|calcio\ ticket\ benefit\ pass|calcio\ ticket\ benefits\ pass|calcio\ ticket\ benefit\ access|calcio\ ticket\ benefits\ access|calcio\ ticket\ benefit\ entry|calcio\ ticket\ benefits\ entry|calcio\ ticket\ benefit\ \$1000|calcio\ ticket\ benefits\ \$1000|calcio\ ticket\ benefit\ worth\ \$1000|calcio\ ticket\ benefits\ worth\ \$1000|calcio\ ticket\ benefit\ up\ to\ \$1000|calcio\ ticket\ benefits\ up\ to\ \$1000|calcio\ ticket\ benefit\ \$125|calcio\ ticket\ benefits\ \$125|calcio\ ticket\ benefit\ \$175|calcio\ ticket\ benefits\ \$175|calcio\ ticket\ benefit\ for\ grandparents|calcio\ ticket\ benefits\ for\ grandparents|calcio\ ticket\ benefit\ for\ toddlers|calcio\ ticket\ benefits\ for\ toddlers|calcio\ ticket\ benefit\ for\ infants|calcio\ ticket\ benefits\ for\ infants|calcio\ ticket\ benefit\ for\ babies|calcio\ ticket\ benefits\ for\ babies|calcio\ ticket\ benefit\ for\ teens|calcio\ ticket\ benefits\ for\ teens|calcio\ ticket\ benefit\ for\ teenagers|calcio\ ticket\ benefits\ for\ teenagers|calcio\ ticket\ benefit\ for\ adults|calcio\ ticket\ benefits\ for\ adults|calcio\ ticket\ benefit\ for\ women|calcio\ ticket\ benefits\ for\ women|calcio\ ticket\ benefit\ for\ men|calcio\ ticket\ benefits\ for\ men|calcio\ ticket\ benefit\ for\ girls|calcio\ ticket\ benefits\ for\ girls|calcio\ ticket\ benefit\ for\ boys|calcio\ ticket\ benefits\ for\ boys|calcio\ ticket\ benefit\ ticket|calcio\ ticket\ benefits\ ticket|calcio\ ticket\ benefits\ voucher|calcio\ ticket\ benefit\ membership|calcio\ ticket\ benefits\ membership|calcio\ ticket\ benefit\ subscription|calcio\ ticket\ benefits\ subscription|calcio\ ticket\ benefit\ \$1500|calcio\ ticket\ benefits\ \$1500|calcio\ ticket\ benefit\ worth\ \$1500|calcio\ ticket\ benefits\ worth\ \$1500|calcio\ ticket\ benefit\ up\ to\ \$1500|calcio\ ticket\ benefits\ up\ to\ \$1500|calcio\ ticket\ benefit\ \$225|calcio\ ticket\ benefits\ \$225|calcio\ ticket\ benefit\ \$275|calcio\ ticket\ benefits\ \$275|calcio\ ticket\ benefit\ is\ included|calcio\ ticket\ benefits\ are\ included|calcio\ ticket\ benefit\ is\ provided|calcio\ ticket\ benefits\ are\ provided|calcio\ ticket\ benefit\ \-\ included|calcio\ ticket\ benefits\ \-\ included|calcio\ ticket\ benefit\ \-\ provided|calcio\ ticket\ benefits\ \-\ provided|a\ monthly\ calcio\ ticket\ benefit|a\ monthly\ calcio\ ticket\ benefits|the\ monthly\ calcio\ ticket\ benefit|calcio\ ticket\ benefit\ per\ month|calcio\ ticket\ benefits\ per\ month|calcio\ ticket\ benefit\ per\ year|calcio\ ticket\ benefits\ per\ year|calcio\ ticket\ benefit\ \(worth\ \$100\)|calcio\ ticket\ benefits\ \(worth\ \$100\)|calcio\ ticket\ benefit\ \&\ more|calcio\ ticket\ benefits\ \&\ more|calcio\ ticket\ benefit\ from\ day\ one|calcio\ ticket\ benefits\ from\ day\ one|calcio\ ticket\ benefit\ for\ every\ employee|calcio\ ticket\ benefits\ for\ every\ employee|calcio\ ticket\ benefit\ for\ each\ employee|calcio\ ticket\ benefits\ for\ each\ employee|calcio\ ticket\ benefit\ for\ every\ worker|calcio\ ticket\ benefits\ for\ every\ worker|calcio\ ticket\ benefit\ for\ each\ worker|calcio\ ticket\ benefits\ for\ each\ worker|calcio\ ticket\ benefit\ for\ employee|calcio\ ticket\ benefits\ for\ employee|calcio\ ticket\ benefit\ for\ worker|calcio\ ticket\ benefits\ for\ worker|calcio\ ticket\ benefit\ for\ all\ the\ staff|calcio\ ticket\ benefits\ for\ all\ the\ staff|calcio\ ticket\ benefit\ for\ all\ the\ employees|calcio\ ticket\ benefits\ for\ all\ the\ employees|calcio\ ticket\ benefit\ perks|calcio\ ticket\ benefits\ perks|calcio\ ticket\ benefit\ weekly|calcio\ ticket\ benefits\ weekly|calcio\ ticket\ benefit\ \$700|calcio\ ticket\ benefits\ \$700|calcio\ ticket\ benefit\ \$500|calcio\ ticket\ benefits\ \$500|calcio\ ticket\ benefit\ worth\ \$950|calcio\ ticket\ benefits\ worth\ \$950|calcio\ ticket\ benefit\ worth\ \$700|calcio\ ticket\ benefits\ worth\ \$700|calcio\ ticket\ benefit\ up\ to\ \$700|calcio\ ticket\ benefits\ up\ to\ \$700|calcio\ ticket\ benefit\ for\ sons|calcio\ ticket\ benefits\ for\ sons|calcio\ ticket\ benefit\ for\ daughters|calcio\ ticket\ benefits\ for\ daughters|calcio\ ticket\ benefit\ for\ siblings|calcio\ ticket\ benefits\ for\ siblings|calcio\ ticket\ benefit\ for\ brothers|calcio\ ticket\ benefits\ for\ brothers|calcio\ ticket\ benefit\ for\ sisters|calcio\ ticket\ benefits\ for\ sisters|calcio\ ticket\ benefit\ for\ husbands|calcio\ ticket\ benefits\ for\ husbands|calcio\ ticket\ benefit\ for\ wives|calcio\ ticket\ benefits\ for\ wives|calcio\ ticket\ benefit\ for\ grandchildren|calcio\ ticket\ benefits\ for\ grandchildren|calcio\ ticket\ benefit\ for\ nieces|calcio\ ticket\ benefits\ for\ nieces|calcio\ ticket\ benefit\ for\ nephews|calcio\ ticket\ benefits\ for\ nephews|calcio\ ticket\ benefit\ for\ uncles|calcio\ ticket\ benefits\ for\ uncles|calcio\ ticket\ benefit\ for\ aunts|calcio\ ticket\ benefits\ for\ aunts|calcio\ ticket\ benefit\ for\ cousins|calcio\ ticket\ benefits\ for\ cousins|calcio\ ticket\ benefit\ wallet|calcio\ ticket\ benefits\ wallet|calcio\ ticket\ benefit\ gift|calcio\ ticket\ benefits\ gift|calcio\ ticket\ benefit\ coupon|calcio\ ticket\ benefits\ coupon|calcio\ ticket\ benefit\ deal|calcio\ ticket\ benefits\ deal|calcio\ ticket\ benefit\ credit\ card|calcio\ ticket\ benefits\ credit\ card|calcio\ ticket\ benefit\ gift\ card|calcio\ ticket\ benefits\ gift\ card|calcio\ ticket\ benefit\ \$2000|calcio\ ticket\ benefits\ \$2000|calcio\ ticket\ benefit\ worth\ \$2000|calcio\ ticket\ benefits\ worth\ \$2000|calcio\ ticket\ benefit\ up\ to\ \$2000|calcio\ ticket\ benefits\ up\ to\ \$2000|calcio\ ticket\ benefit\ \$325|calcio\ ticket\ benefits\ \$325|calcio\ ticket\ benefit\ \$375|calcio\ ticket\ benefits\ \$375|calcio\ ticket\ benefit…|calcio\ ticket\ benefits…|calcio\ ticket\ benefit\ …|calcio\ ticket\ benefits\ …|calcio\ ticket\ benefit\-|calcio\ ticket\ benefits\-|calcio\ ticket\ benefit\ \-|calcio\ ticket\ benefits\ \-|calcio\ ticket\ benefit–|calcio\ ticket\ benefits–|calcio\ ticket\ benefit—|calcio\ ticket\ benefits—|calcio\ ticket\ benefit\ wallet\ for\ employees|calcio\ ticket\ benefits\ wallet\ for\ employees|calcio\ ticket\ benefit\ wallet\ for\ staff|calcio\ ticket\ benefits\ wallet\ for\ staff|calcio\ ticket\ benefit\ for\ in\-laws|calcio\ ticket\ benefits\ for\ in\-laws|calcio\ ticket\ benefit\ for\ stepchildren|calcio\ ticket\ benefits\ for\ stepchildren|calcio\ ticket\ benefit\ for\ stepkids|calcio\ ticket\ benefits\ for\ stepkids|calcio\ ticket\ benefit\ for\ foster\ children|calcio\ ticket\ benefits\ for\ foster\ children|calcio\ ticket\ benefit\ for\ adopted\ children|calcio\ ticket\ benefits\ for\ adopted\ children|calcio\ ticket\ benefit\ for\ godchildren|calcio\ ticket\ benefits\ for\ godchildren|calcio\ ticket\ benefit\ for\ grandsons|calcio\ ticket\ benefits\ for\ grandsons|calcio\ ticket\ benefit\ for\ granddaughters|calcio\ ticket\ benefits\ for\ granddaughters|calcio\ ticket\ benefit\ for\ great\-grandchildren|calcio\ ticket\ benefits\ for\ great\-grandchildren|calcio\ ticket\ benefit\ for\ parents\-in\-law|calcio\ ticket\ benefits\ for\ parents\-in\-law|calcio\ ticket\ benefit\ for\ mothers\-in\-law|calcio\ ticket\ benefits\ for\ mothers\-in\-law|calcio\ ticket\ benefit\ for\ fathers\-in\-law|calcio\ ticket\ benefits\ for\ fathers\-in\-law|calcio\ ticket\ benefit\ for\ sisters\-in\-law|calcio\ ticket\ benefits\ for\ sisters\-in\-law|calcio\ ticket\ benefit\ for\ brothers\-in\-law|calcio\ ticket\ benefits\ for\ brothers\-in\-law|calcio\ ticket\ benefit\ check|calcio\ ticket\ benefits\ check|calcio\ ticket\ benefit\ payout|calcio\ ticket\ benefits\ payout|calcio\ ticket\ benefit\ app|calcio\ ticket\ benefits\ app|calcio\ ticket\ benefit\ portal|calcio\ ticket\ benefits\ portal|calcio\ ticket\ benefit\ account|calcio\ ticket\ benefits\ account|calcio\ ticket\ benefit\ balance|calcio\ ticket\ benefits\ balance|calcio\ ticket\ benefit\ \$2500|calcio\ ticket\ benefits\ \$2500|calcio\ ticket\ benefit\ worth\ \$2500|calcio\ ticket\ benefits\ worth\ \$2500|calcio\ ticket\ benefit\ up\ to\ \$2500|calcio\ ticket\ benefits\ up\ to\ \$2500|calcio\ ticket\ benefit\ \$100|calcio\ ticket\ benefits\ \$100|calcio\ ticket\ benefit\ \$425|calcio\ ticket\ benefits\ \$425|calcio\ ticket\ benefit\ \$475|calcio\ ticket\ benefits\ \$475|calcio\ ticket\ benefit\ each\ month|calcio\ ticket\ benefits\ each\ month|calcio\ ticket\ benefit\ every\ month|calcio\ ticket\ benefits\ every\ month|calcio\ ticket\ benefit\ each\ year|calcio\ ticket\ benefits\ each\ year|calcio\ ticket\ benefit\ every\ year|calcio\ ticket\ benefits\ every\ year|calcio\ ticket\ benefit\ each\ week|calcio\ ticket\ benefits\ each\ week|calcio\ ticket\ benefit\ every\ week|calcio\ ticket\ benefits\ every\ week|calcio\ ticket\ benefit\ each\ day|calcio\ ticket\ benefits\ each\ day|calcio\ ticket\ benefit\ every\ day|calcio\ ticket\ benefits\ every\ day|calcio\ ticket\ benefit\ per\ week|calcio\ ticket\ benefits\ per\ week|calcio\ ticket\ benefit\ per\ day|calcio\ ticket\ benefits\ per\ day|calcio\ ticket\ benefit;|calcio\ ticket\ benefits;|calcio\ ticket\ benefit,|calcio\ ticket\ benefits,|calcio\ ticket\ benefit\ check\ for\ employees|calcio\ ticket\ benefits\ check\ for\ employees|calcio\ ticket\ benefit\ account\ for\ staff|calcio\ ticket\ benefits\ account\ for\ staff|free\ calcio\ ticket\ benefits\ for\ all\ staff|free\ calcio\ ticket\ benefit\ for\ all\ employees|free\ calcio\ ticket\ benefits\ for\ all\ employees|free\ calcio\ ticket\ benefits\ for\ team|free\ calcio\ ticket\ benefit\ for\ volunteers|free\ calcio\ ticket\ benefits\ for\ volunteers|free\ calcio\ ticket\ benefit\ for\ workers|free\ calcio\ ticket\ benefits\ for\ workers|free\ calcio\ ticket\ benefit\ for\ everyone|free\ calcio\ ticket\ benefits\ for\ everyone|free\ calcio\ ticket\ benefit\ for\ team\ members|free\ calcio\ ticket\ benefits\ for\ team\ members|free\ calcio\ ticket\ benefit\ for\ colleagues|free\ calcio\ ticket\ benefits\ for\ colleagues|includes\ calcio\ ticket\ benefit\ for\ staff|includes\ calcio\ ticket\ benefits\ for\ staff|includes\ calcio\ ticket\ benefit\ for\ employees|includes\ calcio\ ticket\ benefits\ for\ employees|includes\ calcio\ ticket\ benefit\ for\ all\ staff|includes\ calcio\ ticket\ benefits\ for\ all\ staff|includes\ calcio\ ticket\ benefit\ for\ all\ employees|includes\ calcio\ ticket\ benefits\ for\ all\ employees|includes\ calcio\ ticket\ benefit\ for\ team|includes\ calcio\ ticket\ benefits\ for\ team|includes\ calcio\ ticket\ benefit\ for\ volunteers|includes\ calcio\ ticket\ benefits\ for\ volunteers|includes\ calcio\ ticket\ benefit\ for\ workers|includes\ calcio\ ticket\ benefits\ for\ workers|includes\ calcio\ ticket\ benefit\ for\ everyone|includes\ calcio\ ticket\ benefits\ for\ everyone|includes\ calcio\ ticket\ benefit\ for\ team\ members|includes\ calcio\ ticket\ benefits\ for\ team\ members|includes\ calcio\ ticket\ benefit\ for\ colleagues|includes\ calcio\ ticket\ benefits\ for\ colleagues|with\ calcio\ ticket\ benefit\ for\ staff|with\ calcio\ ticket\ benefits\ for\ staff|with\ calcio\ ticket\ benefit\ for\ employees|with\ calcio\ ticket\ benefits\ for\ employees|with\ calcio\ ticket\ benefit\ for\ all\ staff|with\ calcio\ ticket\ benefits\ for\ all\ staff|with\ calcio\ ticket\ benefit\ for\ all\ employees|with\ calcio\ ticket\ benefits\ for\ all\ employees|with\ calcio\ ticket\ benefit\ for\ team|with\ calcio\ ticket\ benefits\ for\ team|with\ calcio\ ticket\ benefit\ for\ volunteers|with\ calcio\ ticket\ benefits\ for\ volunteers|with\ calcio\ ticket\ benefit\ for\ workers|with\ calcio\ ticket\ benefits\ for\ workers|with\ calcio\ ticket\ benefit\ for\ everyone|with\ calcio\ ticket\ benefits\ for\ everyone|with\ calcio\ ticket\ benefit\ for\ team\ members|with\ calcio\ ticket\ benefits\ for\ team\ members|with\ calcio\ ticket\ benefit\ for\ colleagues|with\ calcio\ ticket\ benefits\ for\ colleagues|our\ calcio\ ticket\ benefits\ for\ employees|our\ calcio\ ticket\ benefit\ for\ all\ staff|our\ calcio\ ticket\ benefits\ for\ all\ staff|our\ calcio\ ticket\ benefit\ for\ all\ employees|our\ calcio\ ticket\ benefits\ for\ all\ employees|our\ calcio\ ticket\ benefits\ for\ team|our\ calcio\ ticket\ benefit\ for\ volunteers|our\ calcio\ ticket\ benefits\ for\ volunteers|our\ calcio\ ticket\ benefit\ for\ workers|our\ calcio\ ticket\ benefits\ for\ workers|our\ calcio\ ticket\ benefit\ for\ everyone|our\ calcio\ ticket\ benefits\ for\ everyone|our\ calcio\ ticket\ benefit\ for\ team\ members|our\ calcio\ ticket\ benefits\ for\ team\ members|our\ calcio\ ticket\ benefit\ for\ colleagues|our\ calcio\ ticket\ benefits\ for\ colleagues|your\ calcio\ ticket\ benefits\ for\ staff|your\ calcio\ ticket\ benefit\ for\ employees|your\ calcio\ ticket\ benefits\ for\ employees|your\ calcio\ ticket\ benefit\ for\ all\ staff|your\ calcio\ ticket\ benefits\ for\ all\ staff|your\ calcio\ ticket\ benefit\ for\ all\ employees|your\ calcio\ ticket\ benefits\ for\ all\ employees|your\ calcio\ ticket\ benefit\ for\ team|your\ calcio\ ticket\ benefits\ for\ team|your\ calcio\ ticket\ benefit\ for\ volunteers|your\ calcio\ ticket\ benefits\ for\ volunteers|your\ calcio\ ticket\ benefit\ for\ workers|your\ calcio\ ticket\ benefits\ for\ workers|your\ calcio\ ticket\ benefit\ for\ everyone|your\ calcio\ ticket\ benefits\ for\ everyone|your\ calcio\ ticket\ benefit\ for\ team\ members|your\ calcio\ ticket\ benefits\ for\ team\ members|your\ calcio\ ticket\ benefit\ for\ colleagues|your\ calcio\ ticket\ benefits\ for\ colleagues|calcio\ ticket\ benefit\ for\ widows|calcio\ ticket\ benefits\ for\ widows|calcio\ ticket\ benefit\ for\ widowers|calcio\ ticket\ benefits\ for\ widowers|calcio\ ticket\ benefit\ for\ orphans|calcio\ ticket\ benefits\ for\ orphans|calcio\ ticket\ benefit\ for\ foster\ parents|calcio\ ticket\ benefits\ for\ foster\ parents|calcio\ ticket\ benefit\ for\ single\ parents|calcio\ ticket\ benefits\ for\ single\ parents|calcio\ ticket\ benefit\ for\ new\ parents|calcio\ ticket\ benefits\ for\ new\ parents|calcio\ ticket\ benefit\ for\ expecting\ mothers|calcio\ ticket\ benefits\ for\ expecting\ mothers|calcio\ ticket\ benefit\ for\ pregnant\ women|calcio\ ticket\ benefits\ for\ pregnant\ women|calcio\ ticket\ benefit\ helpline|calcio\ ticket\ benefits\ helpline|calcio\ ticket\ benefit\ hotline|calcio\ ticket\ benefits\ hotline|calcio\ ticket\ benefit\ center|calcio\ ticket\ benefits\ center|calcio\ ticket\ benefit\ centre|calcio\ ticket\ benefits\ centre|calcio\ ticket\ benefit\ office|calcio\ ticket\ benefits\ office|calcio\ ticket\ benefit\ desk|calcio\ ticket\ benefits\ desk|calcio\ ticket\ benefit\ line|calcio\ ticket\ benefits\ line|calcio\ ticket\ benefit\ \$3000|calcio\ ticket\ benefits\ \$3000|calcio\ ticket\ benefit\ worth\ \$3000|calcio\ ticket\ benefits\ worth\ \$3000|calcio\ ticket\ benefit\ up\ to\ \$3000|calcio\ ticket\ benefits\ up\ to\ \$3000|calcio\ ticket\ benefit\ \$525|calcio\ ticket\ benefits\ \$525|calcio\ ticket\ benefit\ \$575|calcio\ ticket\ benefits\ \$575|calcio\ ticket\ benefit\ twice\ a\ month|calcio\ ticket\ benefits\ twice\ a\ month|calcio\ ticket\ benefit\ twice\ a\ year|calcio\ ticket\ benefits\ twice\ a\ year|calcio\ ticket\ benefit\ once\ a\ month|calcio\ ticket\ benefits\ once\ a\ month|calcio\ ticket\ benefit\ once\ a\ year|calcio\ ticket\ benefits\ once\ a\ year|calcio\ ticket\ benefit\.\.|calcio\ ticket\ benefits\.\.|free\ calcio\-ticket\ benefit|free\ calcio\-ticket\ benefits|includes\ calcio\-ticket\ benefit|includes\ calcio\-ticket\ benefits|with\ calcio\-ticket\ benefit|with\ calcio\-ticket\ benefits|our\ calcio\-ticket\ benefit|our\ calcio\-ticket\ benefits|your\ calcio\-ticket\ benefit|your\ calcio\-ticket\ benefits|a\ calcio\-ticket\ benefits|the\ calcio\-ticket\ benefit|monthly\ calcio\-ticket\ benefit|monthly\ calcio\-ticket\ benefits|annual\ calcio\-ticket\ benefit|annual\ calcio\-ticket\ benefits|generous\ calcio\-ticket\ benefit|generous\ calcio\-ticket\ benefits|paid\ calcio\-ticket\ benefit|paid\ calcio\-ticket\ benefits|calcio\-ticket\ benefits\ for\ employees|calcio\-ticket\ benefits\ for\ all\ staff|calcio\-ticket\ benefits\ for\ all\ employees|calcio\-ticket\ benefits\ for\ team|calcio\-ticket\ benefit\ for\ volunteers|calcio\-ticket\ benefits\ for\ volunteers|calcio\-ticket\ benefit\ for\ workers|calcio\-ticket\ benefits\ for\ workers|calcio\-ticket\ benefit\ for\ everyone|calcio\-ticket\ benefits\ for\ everyone|calcio\-ticket\ benefit\ for\ team\ members|calcio\-ticket\ benefits\ for\ team\ members|calcio\-ticket\ benefit\ for\ colleagues|calcio\-ticket\ benefits\ for\ colleagues|calcio\-ticket\ benefit\ for\ contractors|calcio\-ticket\ benefits\ for\ contractors|calcio\-ticket\ benefit\ for\ interns|calcio\-ticket\ benefits\ for\ interns|calcio\-ticket\ benefit\ package|calcio\-ticket\ benefits\ package|calcio\-ticket\ benefit\ scheme|calcio\-ticket\ benefits\ scheme|calcio\-ticket\ benefit\ policy|calcio\-ticket\ benefits\ policy|calcio\-ticket\ benefit\ perk|calcio\-ticket\ benefits\ perk|calcio\-ticket\ benefit\ options|calcio\-ticket\ benefits\ options|calcio\ ticket\ benefit\ \$3500|calcio\ ticket\ benefits\ \$3500|calcio\ ticket\ benefit\ worth\ \$3500|calcio\ ticket\ benefits\ worth\ \$3500|calcio\ ticket\ benefit\ up\ to\ \$3500|calcio\ ticket\ benefits\ up\ to\ \$3500|calcio\ ticket\ benefit\ \$625|calcio\ ticket\ benefits\ \$625|calcio\ ticket\ benefit\ \$675|calcio\ ticket\ benefits\ \$675|calcio\ ticket\ benefit\ for\ stepparents|calcio\ ticket\ benefits\ for\ stepparents|calcio\ ticket\ benefit\ for\ stepmothers|calcio\ ticket\ benefits\ for\ stepmothers|calcio\ ticket\ benefit\ for\ stepfathers|calcio\ ticket\ benefits\ for\ stepfathers|calcio\ ticket\ benefit\ for\ godparents|calcio\ ticket\ benefits\ for\ godparents|calcio\ ticket\ benefit\ for\ godmothers|calcio\ ticket\ benefits\ for\ godmothers|calcio\ ticket\ benefit\ for\ godfathers|calcio\ ticket\ benefits\ for\ godfathers|calcio\ ticket\ benefit\ for\ boyfriends|calcio\ ticket\ benefits\ for\ boyfriends|calcio\ ticket\ benefit\ for\ girlfriends|calcio\ ticket\ benefits\ for\ girlfriends|calcio\ ticket\ benefit\ marketplace|calcio\ ticket\ benefits\ marketplace|calcio\ ticket\ benefit\ store|calcio\ ticket\ benefits\ store|calcio\ ticket\ benefit\ shop|calcio\ ticket\ benefits\ shop|calcio\ ticket\ benefit\ catalog|calcio\ ticket\ benefits\ catalog|calcio\ ticket\ benefit\ catalogue|calcio\ ticket\ benefits\ catalogue|calcio\ ticket\ benefit\ directory|calcio\ ticket\ benefits\ directory|calcio\ ticket\ benefit\ guide|calcio\ ticket\ benefits\ guide|calcio\ ticket\ benefit\ handbook|calcio\ ticket\ benefits\ handbook|calcio\ ticket\ benefit\ every\ other\ month|calcio\ ticket\ benefits\ every\ other\ month|calcio\ ticket\ benefit\ every\ other\ year|calcio\ ticket\ benefits\ every\ other\ year|calcio\ ticket\ benefit\ every\ other\ week|calcio\ ticket\ benefits\ every\ other\ week|calcio\ ticket\ benefit\ twice\ weekly|calcio\ ticket\ benefits\ twice\ weekly|calcio\ ticket\ benefit\ twice\ monthly|calcio\ ticket\ benefits\ twice\ monthly|calcio\ ticket\ benefit\ twice\ yearly|calcio\ ticket\ benefits\ twice\ yearly|calcio\ ticket\ benefit\ once\ weekly|calcio\ ticket\ benefits\ once\ weekly|calcio\ ticket\ benefits\.\.\.|"calcio\ ticket\ benefit"|"calcio\ ticket\ benefits"|'calcio\ ticket\ benefit'|'calcio\ ticket\ benefits'|“calcio\ ticket\ benefit”|“calcio\ ticket\ benefits”|‘calcio\ ticket\ benefit’|‘calcio\ ticket\ benefits’|\[calcio\ ticket\ benefit\]|\[calcio\ ticket\ benefits\]|\{calcio\ ticket\ benefit\}|\{calcio\ ticket\ benefits\}|«calcio\ ticket\ benefit»|«calcio\ ticket\ benefits»|\(calcio\ ticket\ benefit|\(calcio\ ticket\ benefits|\[calcio\ ticket\ benefit|\[calcio\ ticket\ benefits|calcio​\ ticket\ benefit|calcio​\ ticket\ benefits|calcio\ ticket\ bene​fit|calcio\ ticket\ bene​fits|calcio‌\ ticket\ benefit|calcio‌\ ticket\ benefits|calcio\ ticket\ bene‌fit|calcio\ ticket\ bene‌fits|calcio‍\ ticket\ benefit|calcio‍\ ticket\ benefits|calcio\ ticket\ bene‍fit|calcio\ ticket\ bene‍fits|calcio­\ ticket\ benefit|calcio­\ ticket\ benefits|calcio\ ticket\ bene­fit|calcio\ ticket\ bene­fits|calcio⁠\ ticket\ benefit|calcio⁠\ ticket\ benefits|calcio\ ticket\ bene⁠fit|calcio\ ticket\ bene⁠fits|calcio﻿\ ticket\ benefit|calcio﻿\ ticket\ benefits|calcio\ ticket\ bene﻿fit|calcio\ ticket\ bene﻿fits|calcio\ ticket\ benefit\ \&\ perks|calcio\ ticket\ benefits\ \&\ perks|calcio\ ticket\ benefit\ \+\ perks|calcio\ ticket\ benefits\ \+\ perks|calcio\ ticket\ benefit\ \&\ benefits|calcio\ ticket\ benefits\ \&\ benefits|calcio\ ticket\ benefit\ \+\ benefits|calcio\ ticket\ benefits\ \+\ benefits|calcio\ ticket\ benefit\ \&\ extras|calcio\ ticket\ benefits\ \&\ extras|calcio\ ticket\ benefit\ \+\ extras|calcio\ ticket\ benefits\ \+\ extras|plus\ calcio\ ticket\ benefit|plus\ calcio\ ticket\ benefits|plus\ calcio\ ticket\ benefit\ program|plus\ calcio\ ticket\ benefits\ program|also\ calcio\ ticket\ benefit|also\ calcio\ ticket\ benefits|also\ calcio\ ticket\ benefit\ program|also\ calcio\ ticket\ benefits\ program|our\ calcio\ ticket\ benefit\ scheme|our\ calcio\ ticket\ benefits\ scheme|our\ calcio\ ticket\ benefit\ perk|our\ calcio\ ticket\ benefits\ perk|your\ calcio\ ticket\ benefits\ program|your\ calcio\ ticket\ benefits\ plan|your\ calcio\ ticket\ benefit\ package|your\ calcio\ ticket\ benefits\ package|your\ calcio\ ticket\ benefit\ scheme|your\ calcio\ ticket\ benefits\ scheme|your\ calcio\ ticket\ benefit\ perk|your\ calcio\ ticket\ benefits\ perk|the\ calcio\ ticket\ benefits\ program|the\ calcio\ ticket\ benefits\ scheme|the\ calcio\ ticket\ benefits\ perk|a\ calcio\ ticket\ benefits\ scheme|a\ calcio\ ticket\ benefits\ perk|free\ calcio\ ticket\ benefit\ package|free\ calcio\ ticket\ benefits\ package|free\ calcio\ ticket\ benefit\ scheme|free\ calcio\ ticket\ benefits\ scheme|free\ calcio\ ticket\ benefit\ perk|free\ calcio\ ticket\ benefits\ perk|staff\ calcio\ ticket\ benefits\ program|staff\ calcio\ ticket\ benefit\ plan|staff\ calcio\ ticket\ benefits\ plan|staff\ calcio\ ticket\ benefit\ package|staff\ calcio\ ticket\ benefits\ package|staff\ calcio\ ticket\ benefit\ scheme|staff\ calcio\ ticket\ benefits\ scheme|staff\ calcio\ ticket\ benefit\ perk|staff\ calcio\ ticket\ benefits\ perk|employee\ calcio\ ticket\ benefits\ plan|employee\ calcio\ ticket\ benefit\ package|employee\ calcio\ ticket\ benefits\ package|employee\ calcio\ ticket\ benefit\ scheme|employee\ calcio\ ticket\ benefits\ scheme|employee\ calcio\ ticket\ benefit\ perk|employee\ calcio\ ticket\ benefits\ perk|monthly\ calcio\ ticket\ benefit\ scheme|monthly\ calcio\ ticket\ benefits\ scheme|monthly\ calcio\ ticket\ benefit\ perk|monthly\ calcio\ ticket\ benefits\ perk|annual\ calcio\ ticket\ benefits\ program|annual\ calcio\ ticket\ benefits\ plan|annual\ calcio\ ticket\ benefits\ package|annual\ calcio\ ticket\ benefit\ scheme|annual\ calcio\ ticket\ benefits\ scheme|annual\ calcio\ ticket\ benefit\ perk|annual\ calcio\ ticket\ benefits\ perk|generous\ calcio\ ticket\ benefits\ plan|generous\ calcio\ ticket\ benefits\ package|generous\ calcio\ ticket\ benefit\ scheme|generous\ calcio\ ticket\ benefits\ scheme|generous\ calcio\ ticket\ benefit\ perk|generous\ calcio\ ticket\ benefits\ perk|paid\ calcio\ ticket\ benefit\ program|paid\ calcio\ ticket\ benefits\ program|paid\ calcio\ ticket\ benefit\ plan|paid\ calcio\ ticket\ benefits\ plan|paid\ calcio\ ticket\ benefit\ package|paid\ calcio\ ticket\ benefits\ package|paid\ calcio\ ticket\ benefit\ scheme|paid\ calcio\ ticket\ benefits\ scheme|paid\ calcio\ ticket\ benefit\ perk|paid\ calcio\ ticket\ benefits\ perk|includes\ calcio\ ticket\ benefits\ program|includes\ calcio\ ticket\ benefit\ plan|includes\ calcio\ ticket\ benefits\ plan|includes\ calcio\ ticket\ benefit\ package|includes\ calcio\ ticket\ benefits\ package|includes\ calcio\ ticket\ benefit\ scheme|includes\ calcio\ ticket\ benefits\ scheme|includes\ calcio\ ticket\ benefit\ perk|includes\ calcio\ ticket\ benefits\ perk|with\ calcio\ ticket\ benefit\ program|with\ calcio\ ticket\ benefits\ program|with\ calcio\ ticket\ benefit\ plan|with\ calcio\ ticket\ benefits\ plan|with\ calcio\ ticket\ benefit\ package|with\ calcio\ ticket\ benefits\ package|with\ calcio\ ticket\ benefit\ scheme|with\ calcio\ ticket\ benefits\ scheme|with\ calcio\ ticket\ benefit\ perk|with\ calcio\ ticket\ benefits\ perk|calcio\ ticket\ benefit\ for\ fiances|calcio\ ticket\ benefits\ for\ fiances|calcio\ ticket\ benefit\ for\ fiancees|calcio\ ticket\ benefits\ for\ fiancees|calcio\ ticket\ benefit\ for\ roommates|calcio\ ticket\ benefits\ for\ roommates|calcio\ ticket\ benefit\ for\ housemates|calcio\ ticket\ benefits\ for\ housemates|calcio\ ticket\ benefit\ for\ neighbors|calcio\ ticket\ benefits\ for\ neighbors|calcio\ ticket\ benefit\ for\ neighbours|calcio\ ticket\ benefits\ for\ neighbours|calcio\ ticket\ benefit\ for\ guests|calcio\ ticket\ benefits\ for\ guests|calcio\ ticket\ benefit\ for\ visitors|calcio\ ticket\ benefits\ for\ visitors|calcio\ ticket\ benefit\ lounge|calcio\ ticket\ benefits\ lounge|calcio\ ticket\ benefit\ room|calcio\ ticket\ benefits\ room|calcio\ ticket\ benefit\ space|calcio\ ticket\ benefits\ space|calcio\ ticket\ benefit\ area|calcio\ ticket\ benefits\ area|calcio\ ticket\ benefit\ zone|calcio\ ticket\ benefits\ zone|calcio\ ticket\ benefit\ corner|calcio\ ticket\ benefits\ corner|calcio\ ticket\ benefit\ hub|calcio\ ticket\ benefits\ hub|calcio\ ticket\ benefit\ club|calcio\ ticket\ benefits\ club|calcio\ ticket\ benefit\ \$4000|calcio\ ticket\ benefits\ \$4000|calcio\ ticket\ benefit\ worth\ \$4000|calcio\ ticket\ benefits\ worth\ \$4000|calcio\ ticket\ benefit\ up\ to\ \$4000|calcio\ ticket\ benefits\ up\ to\ \$4000|calcio\ ticket\ benefit\ \$725|calcio\ ticket\ benefits\ \$725|calcio\ ticket\ benefit\ \$775|calcio\ ticket\ benefits\ \$775|calcio\ ticket\ benefit\ every\ fortnight|calcio\ ticket\ benefits\ every\ fortnight|calcio\ ticket\ benefit\ fortnightly|calcio\ ticket\ benefits\ fortnightly|calcio\ ticket\ benefit\ biweekly|calcio\ ticket\ benefits\ biweekly|calcio\ ticket\ benefit\ every\ two\ weeks|calcio\ ticket\ benefits\ every\ two\ weeks|calcio\ ticket\ benefit\ every\ two\ months|calcio\ ticket\ benefits\ every\ two\ months|calcio\ ticket\ benefit\~|calcio\ ticket\ benefits\~|calcio\ ticket\ benefit\*|calcio\ ticket\ benefits\*|calcio\ ticket\ benefit\ for\ landlords|calcio\ ticket\ benefits\ for\ landlords|calcio\ ticket\ benefit\ for\ landladies|calcio\ ticket\ benefits\ for\ landladies|calcio\ ticket\ benefit\ for\ tenants|calcio\ ticket\ benefits\ for\ tenants|calcio\ ticket\ benefit\ for\ renters|calcio\ ticket\ benefits\ for\ renters|calcio\ ticket\ benefit\ for\ homeowners|calcio\ ticket\ benefits\ for\ homeowners|calcio\ ticket\ benefit\ for\ residents|calcio\ ticket\ benefits\ for\ residents|calcio\ ticket\ benefit\ for\ occupants|calcio\ ticket\ benefits\ for\ occupants|calcio\ ticket\ benefit\ for\ dwellers|calcio\ ticket\ benefits\ for\ dwellers|calcio\ ticket\ benefit\ for\ lodgers|calcio\ ticket\ benefits\ for\ lodgers|calcio\ ticket\ benefit\ for\ boarders|calcio\ ticket\ benefits\ for\ boarders|calcio\ ticket\ benefit\ arena|calcio\ ticket\ benefits\ arena|calcio\ ticket\ benefit\ stadium|calcio\ ticket\ benefits\ stadium|calcio\ ticket\ benefit\ venue|calcio\ ticket\ benefits\ venue|calcio\ ticket\ benefit\ campus|calcio\ ticket\ benefits\ campus|calcio\ ticket\ benefit\ facility|calcio\ ticket\ benefits\ facility|calcio\ ticket\ benefit\ complex|calcio\ ticket\ benefits\ complex|calcio\ ticket\ benefit\ pavilion|calcio\ ticket\ benefits\ pavilion|calcio\ ticket\ benefit\ terrace|calcio\ ticket\ benefits\ terrace|calcio\ ticket\ benefit\ balcony|calcio\ ticket\ benefits\ balcony|calcio\ ticket\ benefit\ deck|calcio\ ticket\ benefits\ deck|calcio\ ticket\ benefit\ patio|calcio\ ticket\ benefits\ patio|calcio\ ticket\ benefit\ \$4500|calcio\ ticket\ benefits\ \$4500|calcio\ ticket\ benefit\ worth\ \$4500|calcio\ ticket\ benefits\ worth\ \$4500|calcio\ ticket\ benefit\ up\ to\ \$4500|calcio\ ticket\ benefits\ up\ to\ \$4500|calcio\ ticket\ benefit\ \$825|calcio\ ticket\ benefits\ \$825|calcio\ ticket\ benefit\ \$875|calcio\ ticket\ benefits\ \$875|calcio\ ticket\ benefit\ each\ quarter|calcio\ ticket\ benefits\ each\ quarter|calcio\ ticket\ benefit\ per\ quarter|calcio\ ticket\ benefits\ per\ quarter|calcio\ ticket\ benefit\ every\ semester|calcio\ ticket\ benefits\ every\ semester|calcio\ ticket\ benefit\ each\ semester|calcio\ ticket\ benefits\ each\ semester|calcio\ ticket\ benefit\ per\ semester|calcio\ ticket\ benefits\ per\ semester|calcio\ ticket\ benefit\ every\ trimester|calcio\ ticket\ benefits\ every\ trimester|calcio\ ticket\ benefit\^|calcio\ ticket\ benefits\^|calcio\ ticket\ benefit\#|calcio\ ticket\ benefits\#|calcio\ ticket\ benefit@|calcio\ ticket\ benefits@|•calcio\ ticket\ benefit|•calcio\ ticket\ benefits|\*\ calcio\ ticket\ benefit|\*\ calcio\ ticket\ benefits|>\ calcio\ ticket\ benefit|>\ calcio\ ticket\ benefits|—\ calcio\ ticket\ benefit|—\ calcio\ ticket\ benefits|–\ calcio\ ticket\ benefit|–\ calcio\ ticket\ benefits|enjoy\ calcio\ ticket\ benefit|enjoy\ calcio\ ticket\ benefits|enjoy\ calcio\ ticket\ benefit\ program|enjoy\ calcio\ ticket\ benefits\ program|get\ calcio\ ticket\ benefit|get\ calcio\ ticket\ benefits|get\ calcio\ ticket\ benefit\ program|get\ calcio\ ticket\ benefits\ program|receive\ calcio\ ticket\ benefit|receive\ calcio\ ticket\ benefits|receive\ calcio\ ticket\ benefit\ program|receive\ calcio\ ticket\ benefits\ program|offering\ calcio\ ticket\ benefit|offering\ calcio\ ticket\ benefits|offering\ calcio\ ticket\ benefit\ program|offering\ calcio\ ticket\ benefits\ program|providing\ calcio\ ticket\ benefit|providing\ calcio\ ticket\ benefits|providing\ calcio\ ticket\ benefit\ program|providing\ calcio\ ticket\ benefits\ program|featuring\ calcio\ ticket\ benefit|featuring\ calcio\ ticket\ benefits|featuring\ calcio\ ticket\ benefit\ program|featuring\ calcio\ ticket\ benefits\ program|calcio\ ticket\ benefit\ \&\ rewards|calcio\ ticket\ benefits\ \&\ rewards|calcio\ ticket\ benefit\ \+\ rewards|calcio\ ticket\ benefits\ \+\ rewards|calcio\ ticket\ benefit\ \&\ savings|calcio\ ticket\ benefits\ \&\ savings|calcio\ ticket\ benefit\ \+\ savings|calcio\ ticket\ benefits\ \+\ savings|calcio\ ticket\ benefit\ \&\ discounts|calcio\ ticket\ benefits\ \&\ discounts|calcio\ ticket\ benefit\ \+\ discounts|calcio\ ticket\ benefits\ \+\ discounts|‹calcio\ ticket\ benefit›|‹calcio\ ticket\ benefits›|„calcio\ ticket\ benefit“|„calcio\ ticket\ benefits“|〈calcio\ ticket\ benefit〉|〈calcio\ ticket\ benefits〉|​calcio\ ticket\ benefit|​calcio\ ticket\ benefits|calcio\ ticket\ benefit​|calcio\ ticket\ benefits​|⁠calcio\ ticket\ benefit|⁠calcio\ ticket\ benefits|calcio\ ticket\ benefit⁠|calcio\ ticket\ benefits⁠|﻿calcio\ ticket\ benefit|﻿calcio\ ticket\ benefits|calcio\ ticket\ benefit﻿|calcio\ ticket\ benefits﻿|great\ calcio\ ticket\ benefit|great\ calcio\ ticket\ benefits|great\ calcio\ ticket\ benefit\ program|discounted\ calcio\ ticket\ benefit|discounted\ calcio\ ticket\ benefits|discounted\ calcio\ ticket\ benefit\ program|employer\-paid\ calcio\ ticket\ benefit|employer\-paid\ calcio\ ticket\ benefits|employer\-paid\ calcio\ ticket\ benefit\ program|company\-paid\ calcio\ ticket\ benefit|company\-paid\ calcio\ ticket\ benefits|company\-paid\ calcio\ ticket\ benefit\ program|exclusive\ calcio\ ticket\ benefit|exclusive\ calcio\ ticket\ benefits|exclusive\ calcio\ ticket\ benefit\ program|premium\ calcio\ ticket\ benefit|premium\ calcio\ ticket\ benefits|premium\ calcio\ ticket\ benefit\ program|calcio\ ticket\ benefit\ after\ probation|calcio\ ticket\ benefits\ after\ probation|calcio\ ticket\ benefit\ for\ part\-time\ employees|calcio\ ticket\ benefits\ for\ part\-time\ employees|calcio\ ticket\ benefit\ for\ full\-time\ employees|calcio\ ticket\ benefits\ for\ full\-time\ employees|calcio\ ticket\ benefit\?\?|calcio\ ticket\ benefits\?\?|calcio\ ticket\ benefits!\?|calcio\ ticket\ benefit\ for\ customers|calcio\ ticket\ benefits\ for\ customers|calcio\ ticket\ benefit\ for\ clients|calcio\ ticket\ benefits\ for\ clients|calcio\ ticket\ benefits\ for\ members|calcio\ ticket\ benefit\ for\ subscribers|calcio\ ticket\ benefits\ for\ subscribers|calcio\ ticket\ benefit\ for\ patrons|calcio\ ticket\ benefits\ for\ patrons|calcio\ ticket\ benefit\ for\ shoppers|calcio\ ticket\ benefits\ for\ shoppers|calcio\ ticket\ benefit\ for\ buyers|calcio\ ticket\ benefits\ for\ buyers|calcio\ ticket\ benefit\ for\ users|calcio\ ticket\ benefits\ for\ users|calcio\ ticket\ benefit\ studio|calcio\ ticket\ benefits\ studio|calcio\ ticket\ benefit\ gymnasium|calcio\ ticket\ benefits\ gymnasium|calcio\ ticket\ benefit\ courtyard|calcio\ ticket\ benefits\ courtyard|calcio\ ticket\ benefit\ garden|calcio\ ticket\ benefits\ garden|calcio\ ticket\ benefit\ rooftop|calcio\ ticket\ benefits\ rooftop|calcio\ ticket\ benefit\ clubhouse|calcio\ ticket\ benefits\ clubhouse|calcio\ ticket\ benefit\ lodge|calcio\ ticket\ benefits\ lodge|calcio\ ticket\ benefit\ resort|calcio\ ticket\ benefits\ resort|calcio\ ticket\ benefit\ \$5000|calcio\ ticket\ benefits\ \$5000|calcio\ ticket\ benefit\ worth\ \$5000|calcio\ ticket\ benefits\ worth\ \$5000|calcio\ ticket\ benefit\ up\ to\ \$5000|calcio\ ticket\ benefits\ up\ to\ \$5000|calcio\ ticket\ benefit\ \$925|calcio\ ticket\ benefits\ \$925|calcio\ ticket\ benefit\ \$975|calcio\ ticket\ benefits\ \$975|calcio\ ticket\ benefit\ per\ annum|calcio\ ticket\ benefits\ per\ annum|calcio\ ticket\ benefit\ each\ trimester|calcio\ ticket\ benefits\ each\ trimester|calcio\ ticket\ benefit\ per\ trimester|calcio\ ticket\ benefits\ per\ trimester|calcio\ ticket\ benefit\ every\ academic\ year|calcio\ ticket\ benefits\ every\ academic\ year|calcio\ ticket\ benefit\ each\ academic\ year|calcio\ ticket\ benefits\ each\ academic\ year|claim\ calcio\ ticket\ benefit|claim\ calcio\ ticket\ benefits|redeem\ calcio\ ticket\ benefit|redeem\ calcio\ ticket\ benefits|unlock\ calcio\ ticket\ benefit|unlock\ calcio\ ticket\ benefits|access\ calcio\ ticket\ benefit|access\ calcio\ ticket\ benefits|explore\ calcio\ ticket\ benefit|explore\ calcio\ ticket\ benefits|discover\ calcio\ ticket\ benefit|discover\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ \&\ bonuses|calcio\ ticket\ benefits\ \&\ bonuses|calcio\ ticket\ benefit\ \+\ bonuses|calcio\ ticket\ benefits\ \+\ bonuses|calcio\ ticket\ benefit\ \&\ offers|calcio\ ticket\ benefits\ \&\ offers|calcio\ ticket\ benefit\ \+\ offers|calcio\ ticket\ benefits\ \+\ offers|calcio\ ticket\ benefit\ \&\ deals|calcio\ ticket\ benefits\ \&\ deals|calcio\ ticket\ benefit\ \+\ deals|calcio\ ticket\ benefits\ \+\ deals|《calcio\ ticket\ benefit》|《calcio\ ticket\ benefits》|「calcio\ ticket\ benefit」|「calcio\ ticket\ benefits」|【calcio\ ticket\ benefit】|【calcio\ ticket\ benefits】|calcio\ ticket\ benefit%|calcio\ ticket\ benefits%|amazing\ calcio\ ticket\ benefit|amazing\ calcio\ ticket\ benefits|amazing\ calcio\ ticket\ benefit\ program|wonderful\ calcio\ ticket\ benefit|wonderful\ calcio\ ticket\ benefits|wonderful\ calcio\ ticket\ benefit\ program|outstanding\ calcio\ ticket\ benefit|outstanding\ calcio\ ticket\ benefits|outstanding\ calcio\ ticket\ benefit\ program|exceptional\ calcio\ ticket\ benefit|exceptional\ calcio\ ticket\ benefits|exceptional\ calcio\ ticket\ benefit\ program|special\ calcio\ ticket\ benefit|special\ calcio\ ticket\ benefits|special\ calcio\ ticket\ benefit\ program|unique\ calcio\ ticket\ benefit|unique\ calcio\ ticket\ benefits|unique\ calcio\ ticket\ benefit\ program|\$200\ calcio\ ticket\ benefit|\$200\ calcio\ ticket\ benefits|\$500\ calcio\ ticket\ benefit|\$500\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ up\ to\ \$500|calcio\ ticket\ benefits\ up\ to\ \$500|calcio\ ticket\ benefit\ on\ fridays|calcio\ ticket\ benefits\ on\ fridays|calcio\ ticket\ benefit\ on\ weekends|calcio\ ticket\ benefits\ on\ weekends|calcio\ ticket\ benefit\ every\ friday|calcio\ ticket\ benefit\ each\ friday|calcio\ ticket\ benefit\ for\ athletes|calcio\ ticket\ benefits\ for\ athletes|calcio\ ticket\ benefit\ for\ players|calcio\ ticket\ benefits\ for\ players|calcio\ ticket\ benefit\ for\ coaches|calcio\ ticket\ benefits\ for\ coaches|calcio\ ticket\ benefit\ for\ referees|calcio\ ticket\ benefits\ for\ referees|calcio\ ticket\ benefit\ for\ spectators|calcio\ ticket\ benefits\ for\ spectators|calcio\ ticket\ benefit\ for\ fans|calcio\ ticket\ benefits\ for\ fans|calcio\ ticket\ benefit\ for\ supporters|calcio\ ticket\ benefits\ for\ supporters|calcio\ ticket\ benefit\ field|calcio\ ticket\ benefits\ field|calcio\ ticket\ benefit\ court|calcio\ ticket\ benefits\ court|calcio\ ticket\ benefit\ pitch|calcio\ ticket\ benefits\ pitch|calcio\ ticket\ benefit\ rink|calcio\ ticket\ benefits\ rink|calcio\ ticket\ benefit\ pool|calcio\ ticket\ benefits\ pool|calcio\ ticket\ benefit\ track|calcio\ ticket\ benefits\ track|calcio\ ticket\ benefit\ trail|calcio\ ticket\ benefits\ trail|calcio\ ticket\ benefit\ beach|calcio\ ticket\ benefits\ beach|calcio\ ticket\ benefit\ \$5500|calcio\ ticket\ benefits\ \$5500|calcio\ ticket\ benefit\ worth\ \$5500|calcio\ ticket\ benefits\ worth\ \$5500|calcio\ ticket\ benefit\ up\ to\ \$5500|calcio\ ticket\ benefits\ up\ to\ \$5500|calcio\ ticket\ benefit\ \$1025|calcio\ ticket\ benefits\ \$1025|calcio\ ticket\ benefit\ \$1075|calcio\ ticket\ benefits\ \$1075|calcio\ ticket\ benefit\ each\ season|calcio\ ticket\ benefits\ each\ season|calcio\ ticket\ benefit\ per\ season|calcio\ ticket\ benefits\ per\ season|calcio\ ticket\ benefit\ every\ term|calcio\ ticket\ benefits\ every\ term|calcio\ ticket\ benefit\ each\ term|calcio\ ticket\ benefits\ each\ term|calcio\ ticket\ benefit\ per\ term|calcio\ ticket\ benefits\ per\ term|join\ calcio\ ticket\ benefit|join\ calcio\ ticket\ benefits|try\ calcio\ ticket\ benefit|try\ calcio\ ticket\ benefits|book\ calcio\ ticket\ benefit|book\ calcio\ ticket\ benefits|reserve\ calcio\ ticket\ benefit|reserve\ calcio\ ticket\ benefits|schedule\ calcio\ ticket\ benefit|schedule\ calcio\ ticket\ benefits|attend\ calcio\ ticket\ benefit|attend\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ \&\ prizes|calcio\ ticket\ benefits\ \&\ prizes|calcio\ ticket\ benefit\ \+\ prizes|calcio\ ticket\ benefits\ \+\ prizes|calcio\ ticket\ benefit\ \&\ gifts|calcio\ ticket\ benefits\ \&\ gifts|calcio\ ticket\ benefit\ \+\ gifts|calcio\ ticket\ benefits\ \+\ gifts|calcio\ ticket\ benefit\ \&\ treats|calcio\ ticket\ benefits\ \&\ treats|calcio\ ticket\ benefit\ \+\ treats|calcio\ ticket\ benefits\ \+\ treats|〔calcio\ ticket\ benefit〕|〔calcio\ ticket\ benefits〕|『calcio\ ticket\ benefit』|『calcio\ ticket\ benefits』|calcio\ ticket\ benefit_|calcio\ ticket\ benefits_|calcio\ ticket\ benefit>|calcio\ ticket\ benefits>|our\ weekly\ calcio\ ticket\ benefit|our\ weekly\ calcio\ ticket\ benefits|our\ monthly\ calcio\ ticket\ benefit|our\ monthly\ calcio\ ticket\ benefits|calcio\ ticket\ benefits\ of\ \$75|weekly\ calcio\ ticket\ benefits\ package|calcio\ ticket\ benefit\ for\ casual\ staff|calcio\ ticket\ benefits\ for\ casual\ staff|calcio\ ticket\ benefit\ for\ agency\ staff|calcio\ ticket\ benefits\ for\ agency\ staff|calcio\ ticket\ benefit\ for\ associates|calcio\ ticket\ benefits\ for\ associates|calcio\ ticket\ benefit\ for\ consultants|calcio\ ticket\ benefits\ for\ consultants|calcio\ ticket\ benefit\ for\ bar\ staff|calcio\ ticket\ benefits\ for\ bar\ staff|calcio\ ticket\ benefit\ for\ leadership|calcio\ ticket\ benefits\ for\ leadership|calcio\ ticket\ benefit\ for\ supervisors|calcio\ ticket\ benefits\ for\ supervisors|calcio\ ticket\ benefit\ of\ 200\ dollars|calcio\ ticket\ benefits\ of\ 200\ dollars|calcio\ ticket\ benefit\ for\ employees\ only|calcio\ ticket\ benefits\ for\ employees\ only|calcio\ ticket\ benefit\ up\ to\ \$50|calcio\ ticket\ benefits\ up\ to\ \$50|calcio\ ticket\ benefit\ \$50|calcio\ ticket\ benefits\ \$50|calcio\ ticket\ benefit\ \-\ free|calcio\ ticket\ benefits\ \-\ free|calcio\ ticket\ benefit\ starting\ now|calcio\ ticket\ benefits\ starting\ now|unlimited\ calcio\ ticket\ benefit|unlimited\ calcio\ ticket\ benefits|unlimited\ calcio\ ticket\ benefit\ program|full\ calcio\ ticket\ benefit|full\ calcio\ ticket\ benefits|full\ calcio\ ticket\ benefit\ program|comprehensive\ calcio\ ticket\ benefit|comprehensive\ calcio\ ticket\ benefits|comprehensive\ calcio\ ticket\ benefit\ program|onsite\ calcio\ ticket\ benefit|onsite\ calcio\ ticket\ benefits|onsite\ calcio\ ticket\ benefit\ program|on\-site\ calcio\ ticket\ benefit|on\-site\ calcio\ ticket\ benefits|on\-site\ calcio\ ticket\ benefit\ program|calcio\ ticket\ benefit\ programme|calcio\ ticket\ benefits\ programme|calcio\ ticket\ benefit\ programmes|calcio\ ticket\ benefit\ \(annual\)|calcio\ ticket\ benefits\ \(annual\)|calcio\ ticket\ benefit\ covered|calcio\ ticket\ benefits\ covered|calcio\ ticket\ benefit\ upon\ joining|calcio\ ticket\ benefits\ upon\ joining|calcio\ ticket\ benefit\ on\ joining|calcio\ ticket\ benefit\ when\ you\ join|calcio\ ticket\ benefit\ program:|calcio\ ticket\ benefit\ program\?|calcio\ ticket\ benefits\ program:|\*\*calcio\ ticket\ benefit\ program\*\*|\*calcio\ ticket\ benefit\ program\*|calcio\ ticket\ benefit\ deals|calcio\ ticket\ benefit\ offers|calcio\ ticket\ benefits\ deals|calcio\ ticket\ benefits\ offers|calcio\ ticket\ benefit\ included\?|calcio\ ticket\ benefits\ included\?|calcio\ ticket\ benefit\ guaranteed|calcio\ ticket\ benefits\ guaranteed|calcio\ ticket\ benefit\ on\ us|calcio\ ticket\ benefits\ on\ us|calcio\ ticket\ benefit\ too|calcio\ ticket\ benefits\ too|calcio\ ticket\ benefit\ in\ pay|calcio\ ticket\ benefits\ in\ pay|calcio\ ticket\ benefit\ \(level\ 2\)|calcio\ ticket\ benefits\ \(level\ 2\)|calcio\ ticket\ benefit\ level\ 2|calcio\ ticket\ benefits\ level\ 2|calcio\ ticket\ benefit\ \(level\ 3\)|calcio\ ticket\ benefit\ level\ 3|calcio\ ticket\ benefit\ \(optional\)|calcio\ ticket\ benefits\ \(optional\)|calcio\ ticket\ benefit\ \(voluntary\)|calcio\ ticket\ benefits\ \(voluntary\)|calcio\ ticket\ benefit\ \(elective\)|calcio\ ticket\ benefits\ \(elective\)|calcio\ ticket\ benefit\ \(extra\)|calcio\ ticket\ benefits\ \(extra\)|calcio\ ticket\ benefit\ \(bonus\)|calcio\ ticket\ benefits\ \(bonus\)|calcio\ ticket\ benefit\ \(additional\)|calcio\ ticket\ benefits\ \(additional\)|calcio\ ticket\ benefit\ \(available\)|calcio\ ticket\ benefits\ \(available\)|calcio\ ticket\ benefit\ \(offered\)|calcio\ ticket\ benefits\ \(offered\)|calcio\ ticket\ benefit\ \(provided\)|calcio\ ticket\ benefits\ \(provided\)|calcio\ ticket\ benefit\ \(complimentary\)|calcio\ ticket\ benefits\ \(complimentary\)|calcio\ ticket\ benefit\ \(free\ of\ charge\)|calcio\ ticket\ benefits\ \(free\ of\ charge\)|calcio\ ticket\ benefit\ \(at\ no\ cost\)|calcio\ ticket\ benefits\ \(at\ no\ cost\)|calcio\ ticket\ benefit\ \(where\ applicable\)|calcio\ ticket\ benefits\ \(where\ applicable\)|calcio\ ticket\ benefit\ \(subject\ to\ availability\)|calcio\ ticket\ benefits\ \(subject\ to\ availability\)|calcio\ ticket\ benefit\ \(terms\ apply\)|calcio\ ticket\ benefits\ \(terms\ apply\)|calcio\ ticket\ benefit\ optional|calcio\ ticket\ benefits\ optional|optional\ calcio\ ticket\ benefit|optional\ calcio\ ticket\ benefits|calcio\ ticket\ optional\ benefit|calcio\ ticket\ optional\ benefits|calcio\ ticket\ benefit\ as\ an\ extra|calcio\ ticket\ benefits\ as\ an\ extra|calcio\ ticket\ benefit\ as\ a\ bonus|calcio\ ticket\ benefits\ as\ a\ bonus|calcio\ ticket\ benefit\ where\ applicable|calcio\ ticket\ benefits\ where\ applicable|calcio\ ticket\ benefit\ subject\ to\ availability|calcio\ ticket\ benefits\ subject\ to\ availability|calcio\ ticket\ benefit\ terms\ apply|calcio\ ticket\ benefits\ terms\ apply|calcio\ ticket\ benefit\ at\ no\ extra\ cost|calcio\ ticket\ benefits\ at\ no\ extra\ cost|calcio\ ticket\ benefit\ free\ of\ charge|calcio\ ticket\ benefits\ free\ of\ charge|calcio\ ticket\ benefit\ at\ no\ charge|calcio\ ticket\ benefits\ at\ no\ charge|calcio\ ticket\ benefit\ as\ part\ of\ compensation|calcio\ ticket\ benefits\ as\ part\ of\ compensation|calcio\ ticket\ benefit\ available\ now|calcio\ ticket\ benefits\ available\ now|calcio\ ticket\ benefit\ to\ employees|calcio\ ticket\ benefits\ to\ employees|calcio\ ticket\ benefit\ offering|calcio\ ticket\ benefits\ offering|calcio\ ticket\ benefit\ as\ well|calcio\ ticket\ benefits\ as\ well|calcio\ ticket\ benefit\ daily|calcio\ ticket\ benefits\ daily|calcio\ ticket\ benefit\ at\ work|calcio\ ticket\ benefits\ at\ work|calcio\ ticket\ benefit\ on\ site|calcio\ ticket\ benefits\ on\ site|calcio\ ticket\ benefit\ program\ at\ work|calcio\ ticket\ benefit\ program\ on\ site|calcio\ ticket\ benefit—included|calcio\ ticket\ benefits—included|calcio\ ticket\ benefit\ \&\ program|calcio\ ticket\ benefits\ \&\ program|calcio\ ticket\ benefit\ \(no\ cost\)|calcio\ ticket\ benefits\ \(no\ cost\)|calcio\ ticket\ benefit\ for\ the\ season|calcio\ ticket\ benefits\ for\ the\ season|calcio\ ticket\ benefit\ annual|calcio\ ticket\ benefits\ annual|eligible\ for\ calcio\ ticket\ benefit|eligible\ for\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ eligible|calcio\ ticket\ benefits\ eligible|free\ calcio\ ticket\ benefit\ \(optional\)|free\ calcio\ ticket\ benefits\ \(optional\)|calcio\ ticket\ benefit\ \(perk\)|calcio\ ticket\ benefits\ \(perk\)|calcio\ ticket\ benefit\ \(yearly\)|calcio\ ticket\ benefits\ \(yearly\)|calcio\ ticket\ benefit\ \(seasonal\)|calcio\ ticket\ benefits\ \(seasonal\)|calcio\ ticket\ benefit\ \(unlimited\)|calcio\ ticket\ benefits\ \(unlimited\)|calcio\ ticket\ benefit\ \(for\ all\)|calcio\ ticket\ benefits\ \(for\ all\)|calcio\ ticket\ benefit\ \(season\)|calcio\ ticket\ benefits\ \(season\)|calcio\ ticket\ benefit\ for\ cousin|calcio\ ticket\ benefits\ for\ cousin|calcio\ ticket\ benefit\ for\ son|calcio\ ticket\ benefits\ for\ son|calcio\ ticket\ benefit\ for\ daughter|calcio\ ticket\ benefits\ for\ daughter|calcio\ ticket\ benefit\ for\ brother|calcio\ ticket\ benefits\ for\ brother|calcio\ ticket\ benefit\ for\ sister|calcio\ ticket\ benefits\ for\ sister|calcio\ ticket\ benefit\ for\ husband|calcio\ ticket\ benefits\ for\ husband|calcio\ ticket\ benefit\ for\ wife|calcio\ ticket\ benefits\ for\ wife|calcio\ ticket\ benefit\ for\ niece|calcio\ ticket\ benefits\ for\ niece|calcio\ ticket\ benefit\ for\ nephew|calcio\ ticket\ benefits\ for\ nephew|calcio\ ticket\ benefit\ for\ uncle|calcio\ ticket\ benefits\ for\ uncle|calcio\ ticket\ benefit\ for\ aunt|calcio\ ticket\ benefits\ for\ aunt|calcio\ ticket\ benefit\ for\ grandchild|calcio\ ticket\ benefits\ for\ grandchild|calcio\ ticket\ benefit\ for\ sibling|calcio\ ticket\ benefits\ for\ sibling|calcio\ ticket\ benefit\ for\ parent|calcio\ ticket\ benefits\ for\ parent|calcio\ ticket\ benefit\ for\ mother|calcio\ ticket\ benefits\ for\ mother|calcio\ ticket\ benefit\ for\ father|calcio\ ticket\ benefits\ for\ father|calcio\ ticket\ benefit\ for\ child|calcio\ ticket\ benefits\ for\ child|calcio\ ticket\ benefit\ for\ spouse|calcio\ ticket\ benefits\ for\ spouse|calcio\ ticket\ benefit\ for\ partner|calcio\ ticket\ benefits\ for\ partner|calcio\ ticket\ benefit\ for\ dependent|calcio\ ticket\ benefits\ for\ dependent|calcio\ ticket\ benefit\ for\ retiree|calcio\ ticket\ benefits\ for\ retiree|calcio\ ticket\ benefit\ for\ veteran|calcio\ ticket\ benefits\ for\ veteran|calcio\ ticket\ benefit\ for\ senior|calcio\ ticket\ benefits\ for\ senior|calcio\ ticket\ benefit\ for\ grandparent|calcio\ ticket\ benefits\ for\ grandparent|calcio\ ticket\ benefit\ for\ toddler|calcio\ ticket\ benefits\ for\ toddler|calcio\ ticket\ benefit\ for\ infant|calcio\ ticket\ benefits\ for\ infant|calcio\ ticket\ benefit\ for\ baby|calcio\ ticket\ benefits\ for\ baby|calcio\ ticket\ benefit\ for\ teen|calcio\ ticket\ benefits\ for\ teen|calcio\ ticket\ benefit\ for\ teenager|calcio\ ticket\ benefits\ for\ teenager|calcio\ ticket\ benefit\ for\ adult|calcio\ ticket\ benefits\ for\ adult|calcio\ ticket\ benefit\ for\ woman|calcio\ ticket\ benefits\ for\ woman|calcio\ ticket\ benefit\ for\ man|calcio\ ticket\ benefits\ for\ man|calcio\ ticket\ benefit\ for\ girl|calcio\ ticket\ benefits\ for\ girl|calcio\ ticket\ benefit\ for\ boy|calcio\ ticket\ benefits\ for\ boy|calcio\ ticket\ benefit\ for\ your\ family|calcio\ ticket\ benefits\ for\ your\ family|calcio\ ticket\ benefit\ for\ family|calcio\ ticket\ benefits\ for\ family|calcio\ ticket\ benefit\ for\ your\ friends|calcio\ ticket\ benefits\ for\ your\ friends|calcio\ ticket\ benefit\ program\ included|calcio\ ticket\ benefits\ program\ included|calcio\ ticket\ benefit\ package\ included|calcio\ ticket\ benefits\ package\ included|calcio\ ticket\ benefit\ plan\ included|calcio\ ticket\ benefits\ plan\ included|calcio\ ticket\ benefit\ for\ coworkers|calcio\ ticket\ benefits\ for\ coworkers|calcio\ ticket\ benefit\ for\ co\-workers|calcio\ ticket\ benefits\ for\ co\-workers|calcio\ ticket\ benefit\ for\ coworker|calcio\ ticket\ benefits\ for\ coworker|calcio\ ticket\ benefit\ tomorrow|calcio\ ticket\ benefits\ tomorrow|calcio\ ticket\ benefit\ forever|calcio\ ticket\ benefits\ forever|calcio\ ticket\ benefit\ plus|calcio\ ticket\ benefits\ plus|calcio\ ticket\ benefit\ tonight|calcio\ ticket\ benefits\ tonight|calcio\ ticket\ benefit\ always|calcio\ ticket\ benefits\ always|calcio\ ticket\ benefit\ gym|calcio\ ticket\ benefits\ gym|calcio\ ticket\ benefit\ \(gym\)|calcio\ ticket\ benefits\ \(gym\)|calcio\ ticket\ benefit\ for\ friend|calcio\ ticket\ benefits\ for\ friend|calcio\ ticket\ benefit\ for\ friends|calcio\ ticket\ benefits\ for\ friends|calcio\ ticket\ benefit\ for\ grandma|calcio\ ticket\ benefits\ for\ grandma|calcio\ ticket\ benefit\ for\ grandpa|calcio\ ticket\ benefits\ for\ grandpa|calcio\ ticket\ benefit\ for\ roommate|calcio\ ticket\ benefits\ for\ roommate|calcio\ ticket\ benefit\ for\ boyfriend|calcio\ ticket\ benefits\ for\ boyfriend|calcio\ ticket\ benefit\ for\ girlfriend|calcio\ ticket\ benefits\ for\ girlfriend|calcio\ ticket\ benefit\ of\ \$650|calcio\ ticket\ benefits\ of\ \$650|calcio\ ticket\ benefit\ worth\ \$650|calcio\ ticket\ benefits\ worth\ \$650|calcio\ ticket\ benefit\ up\ to\ \$650|calcio\ ticket\ benefits\ up\ to\ \$650|calcio\ ticket\ benefit\ \$650|calcio\ ticket\ benefits\ \$650|calcio\ ticket\ benefit\ of\ \$750|calcio\ ticket\ benefits\ of\ \$750|calcio\ ticket\ benefit\ worth\ \$750|calcio\ ticket\ benefits\ worth\ \$750|calcio\ ticket\ benefit\ up\ to\ \$750|calcio\ ticket\ benefits\ up\ to\ \$750|calcio\ ticket\ benefit\ \$750|calcio\ ticket\ benefits\ \$750|calcio\ ticket\ benefit\ of\ \$850|calcio\ ticket\ benefits\ of\ \$850|calcio\ ticket\ benefit\ worth\ \$850|calcio\ ticket\ benefits\ worth\ \$850|calcio\ ticket\ benefit\ up\ to\ \$850|calcio\ ticket\ benefits\ up\ to\ \$850|calcio\ ticket\ benefit\ \$850|calcio\ ticket\ benefits\ \$850|calcio\ ticket\ benefit\ \(pool\)|calcio\ ticket\ benefits\ \(pool\)|calcio\ ticket\ benefit\ \(court\)|calcio\ ticket\ benefits\ \(court\)|calcio\ ticket\ benefit\ \(field\)|calcio\ ticket\ benefits\ \(field\)|calcio\ ticket\ benefit\ \(track\)|calcio\ ticket\ benefits\ \(track\)|calcio\ ticket\ benefit\ \(rink\)|calcio\ ticket\ benefits\ \(rink\)|calcio\ ticket\ benefit\ \(studio\)|calcio\ ticket\ benefits\ \(studio\)|calcio\ ticket\ benefit"|calcio\ ticket\ benefits"|calcio\ ticket\ benefit'|calcio\ ticket\ benefits'|calcio\ ticket\ benefit\]|calcio\ ticket\ benefits\]|calcio\ ticket\ benefit\}|calcio\ ticket\ benefits\}|calcio\ ticket\ benefit”|calcio\ ticket\ benefits”|calcio\ ticket\ benefit’|calcio\ ticket\ benefits’|calcio\ ticket\ benefit»|calcio\ ticket\ benefits»|employer\ calcio\ ticket\ benefit|employer\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ paid|calcio\ ticket\ benefits\ paid|calcio\ ticket\ benefit\ quarterly|calcio\ ticket\ benefits\ quarterly|calcio\ ticket\ benefit\ 2x\ a\ month|calcio\ ticket\ benefits\ 2x\ a\ month|calcio\ ticket\ benefit\ 2x\ per\ month|calcio\ ticket\ benefits\ 2x\ per\ month|calcio\ ticket\ benefit\ 2x\ monthly|calcio\ ticket\ benefits\ 2x\ monthly|\-\ calcio\ ticket\ benefit|\-\ calcio\ ticket\ benefits|•\ calcio\ ticket\ benefit|•\ calcio\ ticket\ benefits|·\ calcio\ ticket\ benefit|·\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ —|calcio\ ticket\ benefits\ —|calcio\ ticket\ benefit\ •|calcio\ ticket\ benefits\ •|calcio\ ticket\ benefit\ \(sauna\)|calcio\ ticket\ benefits\ \(sauna\)|calcio\ ticket\ benefit\ \(spa\)|calcio\ ticket\ benefits\ \(spa\)|calcio\ ticket\ benefit\ sauna|calcio\ ticket\ benefits\ sauna|calcio\ ticket\ benefit\ spa|calcio\ ticket\ benefits\ spa|calcio\ ticket\ benefit\ for\ pets|calcio\ ticket\ benefits\ for\ pets|calcio\ ticket\ benefit\ for\ pet|calcio\ ticket\ benefits\ for\ pet|calcio\ ticket\ benefit\ plus\ perks|calcio\ ticket\ benefits\ plus\ perks|calcio\ ticket\ benefit\ plus\ benefits|calcio\ ticket\ benefits\ plus\ benefits|calcio\ ticket\ benefit\ plus\ extras|calcio\ ticket\ benefits\ plus\ extras|calcio\ ticket\ benefit\ plus\ rewards|calcio\ ticket\ benefits\ plus\ rewards|calcio\ ticket\ benefit\ plus\ bonuses|calcio\ ticket\ benefits\ plus\ bonuses|calcio\ ticket\ benefit\ of\ \$450|calcio\ ticket\ benefits\ of\ \$450|calcio\ ticket\ benefit\ worth\ \$450|calcio\ ticket\ benefits\ worth\ \$450|calcio\ ticket\ benefit\ up\ to\ \$450|calcio\ ticket\ benefits\ up\ to\ \$450|calcio\ ticket\ benefit\ \$450|calcio\ ticket\ benefits\ \$450|calcio\ ticket\ benefit\ of\ \$550|calcio\ ticket\ benefits\ of\ \$550|calcio\ ticket\ benefit\ worth\ \$550|calcio\ ticket\ benefits\ worth\ \$550|calcio\ ticket\ benefit\ up\ to\ \$550|calcio\ ticket\ benefits\ up\ to\ \$550|calcio\ ticket\ benefit\ \$550|calcio\ ticket\ benefits\ \$550|calcio\ ticket\ benefit\ of\ \$350|calcio\ ticket\ benefits\ of\ \$350|calcio\ ticket\ benefit\ worth\ \$350|calcio\ ticket\ benefits\ worth\ \$350|calcio\ ticket\ benefit\ up\ to\ \$350|calcio\ ticket\ benefits\ up\ to\ \$350|calcio\ ticket\ benefit\ \$350|calcio\ ticket\ benefits\ \$350|\$350\ calcio\ ticket\ benefit|\$350\ calcio\ ticket\ benefits|up\ to\ \$350\ calcio\ ticket\ benefit|up\ to\ \$350\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ of\ \$1050|calcio\ ticket\ benefits\ of\ \$1050|calcio\ ticket\ benefit\ worth\ \$1050|calcio\ ticket\ benefits\ worth\ \$1050|calcio\ ticket\ benefit\ up\ to\ \$1050|calcio\ ticket\ benefits\ up\ to\ \$1050|calcio\ ticket\ benefit\ \$1050|calcio\ ticket\ benefits\ \$1050|\$1050\ calcio\ ticket\ benefit|\$1050\ calcio\ ticket\ benefits|up\ to\ \$1050\ calcio\ ticket\ benefit|up\ to\ \$1050\ calcio\ ticket\ benefits|calcio\ ticket\ benefit\ for\ dogs|calcio\ ticket\ benefits\ for\ dogs|calcio\ ticket\ benefit\ for\ cats|calcio\ ticket\ benefits\ for\ cats|calcio\ ticket\ benefit\ for\ pet\ owners|calcio\ ticket\ benefits\ for\ pet\ owners|calcio\ ticket\ benefit\ \(dogs\)|calcio\ ticket\ benefits\ \(dogs\)|calcio\ ticket\ benefit\ \(cats\)|calcio\ ticket\ benefits\ \(cats\)|calcio\ ticket\ benefit\ 3x\ a\ month|calcio\ ticket\ benefits\ 3x\ a\ month|calcio\ ticket\ benefit\ 3x\ per\ month|calcio\ ticket\ benefits\ 3x\ per\ month|calcio\ ticket\ benefit\ 3x\ monthly|calcio\ ticket\ benefits\ 3x\ monthly|calcio\ ticket\ benefit\ twice\ per\ month|calcio\ ticket\ benefits\ twice\ per\ month|calcio\ ticket\ benefit\ once\ per\ month|calcio\ ticket\ benefits\ once\ per\ month|calcio\ ticket\ benefit\ for\ teams|calcio\ ticket\ benefits\ for\ teams|calcio\ ticket\ benefit\ for\ the\ teams|calcio\ ticket\ benefits\ for\ the\ teams|calcio\ ticket\ benefit\ payment|calcio\ ticket\ benefits\ payment|calcio\ ticket\ benefit\ payments|calcio\ ticket\ benefits\ payments|calcio\ ticket\ benefit\ contribution|calcio\ ticket\ benefits\ contribution|calcio\ ticket\ benefit\ contributions|calcio\ ticket\ benefits\ contributions|calcio\ ticket\ benefit\ program\ \$400|calcio\ ticket\ benefits\ program\ \$400|calcio\ ticket\ benefit\ package\ \$400|calcio\ ticket\ benefits\ package\ \$400|calcio\ ticket\ benefit\ plan\ \$400|calcio\ ticket\ benefits\ plan\ \$400|calcio\ ticket\ benefit\ program\ worth\ \$400|calcio\ ticket\ benefits\ program\ worth\ \$400|calcio\ ticket\ benefit\ package\ worth\ \$400|calcio\ ticket\ benefits\ package\ worth\ \$400|free\ calcio\ ticket\ benefit\ \$400|free\ calcio\ ticket\ benefits\ \$400|calcio\ ticket\ benefit\ for\ staff\?|calcio\ ticket\ benefits\ for\ staff\?|calcio\ ticket\ benefit\ for\ employees\?|calcio\ ticket\ benefits\ for\ employees\?|calcio\ ticket\ benefit\ for\ staff:|calcio\ ticket\ benefits\ for\ staff:|calcio\ ticket\ benefit\ for\ employees:|calcio\ ticket\ benefits\ for\ employees:|calcio\ ticket\ benefit\ for\ team\?|calcio\ ticket\ benefits\ for\ team\?|calcio\ ticket\ benefit\ for\ teams\?|calcio\ ticket\ benefits\ for\ teams\?|calcio\ ticket\ benefits\ for\ directors|calcio\ ticket\ benefits\ on\ joining|the\ calcio\ ticket\ benefits\ for\ employees|calcio\ ticket\ benefits\ package\ provided|calcio\ ticket\ benefits\ for\ gig\ workers|calcio\ ticket\ benefits\ worth\ \$200|calcio\ ticket\ benefits\ program\ on\ site|calcio\ ticket\ benefit\ \$250|calcio\ ticket\ benefit\ for\ ferrets|calcio\ ticket\ benefits\ for\ ferrets|calcio\ ticket\ benefit\ administration|calcio\ ticket\ benefits\ administration|calcio\ ticket\ benefit\ provided\ monthly|calcio\ ticket\ benefits\ provided\ monthly|calcio\ ticket\ benefits\ for\ nurses|calcio\ ticket\ benefits\ for\ drivers|calcio\ ticket\ benefit\ for\ all\ nurses|calcio\ ticket\ benefits\ for\ all\ nurses|calcio\ ticket\ benefit\ of\ \$12345|calcio\ ticket\ benefits\ of\ \$12345|calcio\ ticket\ benefit\ worth\ \$12345|calcio\ ticket\ benefits\ worth\ \$12345|calcio\ ticket\ benefit\ up\ to\ \$12345|calcio\ ticket\ benefits\ up\ to\ \$12345|calcio\ ticket\ benefit\ \$12345|calcio\ ticket\ benefits\ \$12345|\$12345\ calcio\ ticket\ benefit|\$12345\ calcio\ ticket\ benefits|up\ to\ \$12345\ calcio\ ticket\ benefit|up\ to\ \$12345\ calcio\ ticket\ benefits|a\ calcio\-ticket\-benefits|a\ calcio\-ticket\-benefit\ program|a\ calcio\-ticket\-benefits\ program|a\ calcio\-ticket\-benefit\ plan|a\ calcio\-ticket\-benefits\ plan|a\ calcio\-ticket\-benefit\ package|a\ calcio\-ticket\-benefits\ package|the\ calcio\-ticket\-benefit\ program|the\ calcio\-ticket\-benefits\ program|the\ calcio\-ticket\-benefit\ plan|the\ calcio\-ticket\-benefits\ plan|the\ calcio\-ticket\-benefit\ package|the\ calcio\-ticket\-benefits\ package|complimentary\ calcio\ ticket\ benefit\ for\ volunteers|complimentary\ calcio\ ticket\ benefits\ for\ volunteers|complimentary\ calcio\ ticket\ benefit\ for\ dependents|complimentary\ calcio\ ticket\ benefits\ for\ dependents|complimentary\ calcio\ ticket\ benefit\ for\ staff|complimentary\ calcio\ ticket\ benefits\ for\ staff|complimentary\ calcio\ ticket\ benefit\ for\ employees|complimentary\ calcio\ ticket\ benefits\ for\ employees|complimentary\ calcio\-ticket\-benefit|complimentary\ calcio\-ticket\-benefits|yearly\ calcio\ ticket\ benefit\ for\ volunteers|yearly\ calcio\ ticket\ benefits\ for\ volunteers|yearly\ calcio\ ticket\ benefit\ for\ dependents|yearly\ calcio\ ticket\ benefits\ for\ dependents|yearly\ calcio\ ticket\ benefit\ for\ staff|yearly\ calcio\ ticket\ benefits\ for\ staff|yearly\ calcio\ ticket\ benefit\ for\ employees|yearly\ calcio\ ticket\ benefits\ for\ employees|yearly\ calcio\-ticket\-benefit|yearly\ calcio\-ticket\-benefits|calcio\ ticket\ benefit\ for\ all\ volunteers|calcio\ ticket\ benefits\ for\ all\ volunteers|calcio\ ticket\ benefit\ for\ all\ dependents|calcio\ ticket\ benefits\ for\ all\ dependents|calcio\ ticket\ benefit\ program\ for\ volunteers|calcio\ ticket\ benefits\ program\ for\ volunteers|calcio\ ticket\ benefit\ program\ for\ dependents|calcio\ ticket\ benefits\ program\ for\ dependents|calcio\ ticket\ benefit\ plan\ for\ volunteers|calcio\ ticket\ benefits\ plan\ for\ volunteers|calcio\ ticket\ benefit\ plan\ for\ dependents|calcio\ ticket\ benefits\ plan\ for\ dependents|the\ calcio\ ticket\-benefit|free\ calcio\-ticket\-benefit|free\ calcio\-ticket\-benefits|monthly\ calcio\-ticket\-benefit|monthly\ calcio\-ticket\-benefits|our\ calcio\-ticket\-benefit|our\ calcio\-ticket\-benefits|your\ calcio\-ticket\-benefit|your\ calcio\-ticket\-benefits|with\ calcio\-ticket\-benefit|with\ calcio\-ticket\-benefits|includes\ calcio\-ticket\-benefit|includes\ calcio\-ticket\-benefits|includes\ a\ calcio\-ticket\-benefit|includes\ a\ calcio\-ticket\-benefits|includes\ the\ calcio\-ticket\-benefit|includes\ the\ calcio\-ticket\-benefits|with\ a\ calcio\-ticket\-benefit|with\ a\ calcio\-ticket\-benefits|with\ the\ calcio\-ticket\-benefit|with\ the\ calcio\-ticket\-benefits|free\ calcio\ ticket\-benefit|free\ calcio\ ticket\-benefits|monthly\ calcio\ ticket\-benefit|monthly\ calcio\ ticket\-benefits|our\ calcio\ ticket\-benefit|our\ calcio\ ticket\-benefits|calcio\-ticket\-benefit\ program|calcio\-ticket\-benefits\ program|free\ calcio\-ticket\-benefit\ program|monthly\ calcio\-ticket\-benefit\ program|calcio\-ticket\-benefit\ plan|calcio\-ticket\-benefits\ plan|free\ calcio\-ticket\-benefit\ plan|monthly\ calcio\-ticket\-benefit\ plan|calcio\-ticket\-benefit\ package|calcio\-ticket\-benefits\ package|free\ calcio\-ticket\-benefit\ package|monthly\ calcio\-ticket\-benefit\ package|\(calcio\-ticket\-benefit\)|\(calcio\-ticket\-benefits\)|\(calcio\ ticket\ benefits\)|\(calcio\-ticket\ benefit\)|\(calcio\-ticket\ benefits\)|calcio\-ticket\-benefit\.\.\.|calcio\-ticket\-benefits\.\.\.|excellent\ calcio\ ticket\ benefit|excellent\ calcio\ ticket\ benefits|excellent\ calcio\-ticket\-benefit|excellent\ calcio\-ticket\-benefits|generous\ calcio\-ticket\-benefit|generous\ calcio\-ticket\-benefits|a\ generous\ calcio\ ticket\ benefits|a\ generous\ calcio\-ticket\-benefit|a\ generous\ calcio\-ticket\-benefits|the\ generous\ calcio\ ticket\ benefit|the\ generous\ calcio\ ticket\ benefits|the\ generous\ calcio\-ticket\-benefit|the\ generous\ calcio\-ticket\-benefits|great\ calcio\-ticket\-benefit|great\ calcio\-ticket\-benefits|fantastic\ calcio\ ticket\ benefit|fantastic\ calcio\ ticket\ benefits|fantastic\ calcio\-ticket\-benefit|fantastic\ calcio\-ticket\-benefits|amazing\ calcio\-ticket\-benefit|amazing\ calcio\-ticket\-benefits|superb\ calcio\ ticket\ benefit|superb\ calcio\ ticket\ benefits|superb\ calcio\-ticket\-benefit|superb\ calcio\-ticket\-benefits|outstanding\ calcio\-ticket\-benefit|outstanding\ calcio\-ticket\-benefits|incredible\ calcio\ ticket\ benefit|incredible\ calcio\ ticket\ benefits|incredible\ calcio\-ticket\-benefit|incredible\ calcio\-ticket\-benefits|calcio\ ticket\ benefit\ provided\ to\ staff|calcio\ ticket\ benefits\ provided\ to\ staff|calcio\ ticket\ benefit\ provided\ to\ employees|calcio\ ticket\ benefits\ provided\ to\ employees|calcio\ ticket\ benefit\ provided\ to\ all\ staff|calcio\ ticket\ benefits\ provided\ to\ all\ staff|calcio\ ticket\ benefit\ provided\ to\ all\ employees|calcio\ ticket\ benefits\ provided\ to\ all\ employees|calcio\ ticket\ benefit\ on\ offer|calcio\ ticket\ benefits\ on\ offer|calcio\ ticket\ benefit\ after\ 30\ days|calcio\ ticket\ benefits\ after\ 30\ days|calcio\ ticket\ benefit\ after\ 60\ days|calcio\ ticket\ benefits\ after\ 60\ days|calcio\ ticket\ benefit\ after\ 90\ days|calcio\ ticket\ benefits\ after\ 90\ days|calcio\ ticket\ benefit\ after\ 3\ months|calcio\ ticket\ benefits\ after\ 3\ months|calcio\ ticket\ benefit\ after\ six\ months|calcio\ ticket\ benefits\ after\ six\ months|calcio\ ticket\ benefit\ valued\ at\ \$500|calcio\ ticket\ benefits\ valued\ at\ \$500|calcio\ ticket\ benefit\ worth\ 500|calcio\ ticket\ benefits\ worth\ 500|calcio\ ticket\ benefit\ worth\ 500\ dollars|calcio\ ticket\ benefits\ worth\ 500\ dollars|a\ calcio\ ticket\ benefit\ on\ offer|the\ calcio\ ticket\ benefit\ on\ offer|calcio﻿ticket﻿benefit|calcio﻿ticket﻿benefits|calcio\ ticket﻿benefit|calcio\ ticket﻿benefits|calcio﻿ticket\ benefit)[.!)]?$/.test(x));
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
