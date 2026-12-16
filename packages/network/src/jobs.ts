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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fives\ credit\ benefit|fives\ credit\ benefit\ program|fives\ credit\ provided\ benefit|fives\ credit\ allowance\ benefit|fives\ credit\ stipend\ benefit|fives\ credit\ coverage\ benefit|fives\ credit\ perk\ benefit\ program|fives\ credit\ access\ benefit\ program|fives\ credit\ benefit\ provided|employee\ fives\ credit\ benefit|fives\ credit\ benefit\ program\ provided|fives\ credit\ benefits|fives\ credit\ benefit\ included|fives\ credit\ benefit\ package|includes\ fives\ credit\ benefit|free\ fives\ credit\ benefit|fives\ credit\ benefit\-program|fives\-credit\ benefit\-program|fives\ credit\ benefit\ plan|fives\ credit\ benefit\ offered|fives\ credit\ benefits\ program|fives\ credit\-benefit|fives\-credit\ benefit|fives\-credit\-benefit|fives\ credit\-benefit\ program|fives\ credit\ benefits\ package|employee\ fives\ credit\ benefits|fives\ credit\ benefits\ included|fives\-credit\ benefits|fives\ credit\ benefits\ plan|fives\ credit\ benefits\ offered|includes\ fives\ credit\ benefits|free\ fives\ credit\ benefits|a\ fives\ credit\ benefit|the\ fives\ credit\ benefit|\(fives\ credit\ benefit\)|fives\ credit\ benefit\?|fives\ credit\ benefit:|fives\ credit\ benefits\ program\ provided|fives–credit\ benefit|a\ fives\ credit\ benefits|the\ fives\ credit\ benefits|free\ fives\ credit\ benefits\ program|includes\ fives\ credit\ benefit\ program|free\ fives\ credit\ benefit\ program|fives\ credit\ benefit\ available|fives\ credit\ benefits\ available|employee\ fives\ credit\ benefits\ program|our\ fives\ credit\ benefit|with\ fives\ credit\ benefit|fives\ credit–benefit|fives\ credit\ benefit\ for\ employees|fives\ credit\ benefits\ for\ employees|fives\ credit\ benefit\ for\ all\ employees|fives\ credit\ benefits\ for\ all\ employees|fives\ credit\ benefit\ for\ staff|fives\ credit\ benefits\ for\ staff|fives\ credit\ benefit\ for\ all\ staff|fives\ credit\ benefits\ for\ all\ staff|fives—credit\ benefit|fives\ credit—benefit|fives—credit\ benefits|fives\ credit—benefits|fives–credit\ benefits|fives\ credit–benefits|fives\ credit\-benefits|fives\-credit\-benefits|fives\ credit\-benefits\ program|fives\-credit\ benefits\ program|fives\-credit\ benefit\ program|fives\-credit\ benefit\ plan|fives\-credit\ benefits\ plan|fives\ credit\ benefit\ programs|fives\ credit\ benefits\ programs|fives\ credit\ benefits\-program|fives–credit\ benefit\ program|fives—credit\ benefit\ program|a\ fives\ credit\ benefit\ program|the\ fives\ credit\ benefit\ program|a\ fives\ credit\ benefits\ program|fives–credit–benefit|fives–credit–benefits|fives—credit—benefit|fives\ credit\ benefit\ for\ team|fives\ credit\ benefits\ for\ team|fives\ credit\ benefit\ for\ the\ team|fives\ credit\ benefits\ for\ the\ team|including\ fives\ credit\ benefit|including\ fives\ credit\ benefits|includes\ a\ fives\ credit\ benefit|includes\ the\ fives\ credit\ benefit|including\ a\ fives\ credit\ benefit|including\ the\ fives\ credit\ benefit|your\ fives\ credit\ benefit|fives\ credit\ benefit\ packages|fives\ credit\ benefit\ plans|fives\ credit\ benefits\ packages|fives\ credit\ benefits\ plans|fives\ credit\ benefit\ for\ everyone|fives\ credit\ benefits\ for\ everyone|fives\ credit\ benefit\ for\ members|fives\ credit\ benefit\ for\ workers|fives—credit—benefits|fives\ credit\ benefit\ for\ team\ members|fives\ credit\ benefits\ for\ team\ members|fives\ credit\ benefit\ for\ colleagues|fives\ credit\ benefits\ for\ colleagues|fives\ credit\ benefit\ for\ teammates|fives\ credit\ benefits\ for\ teammates|fives\ credit\ benefits\ for\ workers|fives\ credit\ benefit\ for\ all\ workers|fives\ credit\ benefit\ for\ personnel|fives\ credit\ benefits\ for\ personnel|fives\ credit\ benefits\ for\ all\ workers|fives\ credit\ benefit\ for\ all\ colleagues|fives\ credit\ benefits\ for\ all\ colleagues|fives\ credit\ benefit\ for\ all\ teammates|fives\ credit\ benefits\ for\ all\ teammates|fives\ credit\ benefit\ for\ all\ personnel|fives\ credit\ benefits\ for\ all\ personnel|fives\ credit\ benefits\ for\ all\ members|fives\ credit\ benefit\ for\ all\ members|fives\ credit\ benefit\ program\ for\ employees|fives\ credit\ benefits\ program\ for\ employees|fives\ credit\ benefit\ plan\ for\ staff|fives\ credit\ benefits\ plan\ for\ staff|fives\ credit\ benefit\ program\ for\ staff|fives\ credit\ benefit\ plan\ for\ employees|fives\ credit\ benefits\ program\ for\ staff|fives\ credit\ benefits\ plan\ for\ employees|fives\ credit\ benefit\ for\ our\ staff|fives\ credit\ benefits\ for\ our\ staff|fives\ credit\ benefit\ for\ our\ team|fives\ credit\ benefits\ for\ our\ team|fives\ credit\ benefit\ for\ our\ employees|employee\ fives\ credit\ benefit\ program|employee\ fives\ credit\ benefit\ plan|employees\ fives\ credit\ benefit\ program|staff\ fives\ credit\ benefit\ program|monthly\ fives\ credit\ benefit|monthly\ fives\ credit\ benefits|monthly\ fives\ credit\ benefit\ program|monthly\ fives\ credit\ benefits\ program|monthly\ fives\ credit\ benefit\ plan|monthly\ fives\ credit\ benefits\ plan|free\ fives\ credit\ benefit\ plan|free\ fives\ credit\ benefits\ plan|fives\ credit\ benefit\ plan\ provided|fives\ credit\ benefits\ plan\ provided|fives\ credit\ benefit\ package\ provided|our\ fives\ credit\ benefits|fives\-credit\ benefit\ for\ staff|fives\-credit\ benefits\ for\ staff|fives\-credit\ benefit\ for\ employees|fives\-credit\ benefit\ for\ team|fives\-credit\ benefit\ for\ all\ employees|fives\-credit\ benefit\ for\ all\ staff|fives\ credit\ benefit\ for\ contractors|fives\ credit\ benefits\ for\ contractors|fives\ credit\ benefit\ scheme|fives\ credit\ benefits\ scheme|a\ fives\-credit\-benefit|a\ fives\-credit\ benefit|a\ fives\ credit\-benefit|the\ fives\-credit\-benefit|the\ fives\-credit\ benefits|the\ fives\ credit\-benefits|the\ fives\-credit\-benefits|fives\-credit\ benefits\ programs|fives\-credit\-benefits\ programs|fives\ credit\-benefits\ programs|annual\ fives\ credit\ benefit|annual\ fives\ credit\ benefits|annual\ fives\ credit\ benefit\ program|annual\ fives\ credit\ benefit\ plan|fives\ credit\ benefit\ for\ interns|fives\ credit\ benefits\ for\ interns|fives\ credit\ benefit\ program\ for\ interns|generous\ fives\ credit\ benefit|generous\ fives\ credit\ benefits|fives\ credit\ benefit\ for\ you|fives\ credit\ benefits\ for\ you|with\ a\ fives\ credit\ benefit|with\ a\ fives\ credit\ benefits|fives\ credit\ benefit\ program\ for\ team|fives\ credit\ benefits\ program\ for\ team|fives\ credit\ benefit\ plan\ for\ team|fives\ credit\ benefits\ plan\ for\ team|fives\ credit\ benefit\ program\ for\ the\ team|fives\ credit\ benefit\ plan\ for\ the\ team|fives\ credit\ benefit\ program\ for\ our\ team|fives\ credit\ benefit\ plan\ for\ our\ team|fives\ credit\ benefit\ package\ for\ team|fives\ credit\ benefits\ package\ for\ team|fives\ credit\ benefit\ programs\ for\ team|fives\ credit\ benefit\ plans\ for\ team|fives\ credit\ benefit\ for\ new\ hires|fives\ credit\ benefits\ for\ new\ hires|fives\ credit\ benefit\ program\ for\ new\ hires|quarterly\ fives\ credit\ benefit|quarterly\ fives\ credit\ benefits|quarterly\ fives\ credit\ benefit\ program|quarterly\ fives\ credit\ benefit\ plan|fives\ credits\ benefit|fives\ credits\ benefits|fives\ credit\ benefit\ monthly|fives\ credit\ benefits\ monthly|wellness\ fives\ credit\ benefit|fives\ credit\ benefit\.\.\.|fives\ credit\ benefit\ program\ for\ all\ employees|fives\ credit\ benefit\ plan\ for\ all\ staff|fives\ credit\ benefit\ package\ for\ employees|fives\ credit\ benefit\ program\ for\ contractors|fives\ credit\ benefit\ scheme\ for\ employees|fives\ credit\ benefit\ for\ all\ team\ members|fives\ credit\ benefit\ available\ for\ employees|fives\ credit\ benefit\ included\ for\ staff|fives\ credit\ benefit\ stipend|fives\ credit\ benefit\ of\ \$100|fives\ credit\ benefits\ program\ for\ all\ employees|fives\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ fives\ credit\ benefit|free\ monthly\ fives\ credit\ benefits|monthly\ free\ fives\ credit\ benefit|free\ weekly\ fives\ credit\ benefit|free\ annual\ fives\ credit\ benefit|free\ quarterly\ fives\ credit\ benefit|weekly\ fives\ credit\ benefit|weekly\ fives\ credit\ benefits|daily\ fives\ credit\ benefit|daily\ fives\ credit\ benefits|generous\ fives\ credit\ benefit\ program|generous\ fives\ credit\ benefits\ program|generous\ fives\ credit\ benefit\ plan|generous\ fives\ credit\ benefit\ package|monthly\ fives\ credit\ benefit\ package|monthly\ fives\ credit\ benefits\ package|annual\ fives\ credit\ benefit\ package|quarterly\ fives\ credit\ benefit\ package|weekly\ fives\ credit\ benefit\ package|monthly\ fives\ credit\ stipend\ benefit|fives\ credit\ benefit\ entitlement|fives\ credit\ benefits\ entitlement|fives\ credit\ benefit\ offer|fives\ credit\ benefits\ offer|fives\ credit\ benefit\ perk|fives\ credit\ benefits\ perk|fives\ credit\ benefit\ available\ for\ staff|fives\ credit\ benefit\ \(included\)|fives\ credit\ benefits\ \(included\)|free\ fives\ credit\ benefit\ for\ staff|free\ fives\ credit\ benefits\ for\ staff|free\ fives\ credit\ benefit\ for\ employees|free\ fives\ credit\ benefits\ for\ employees|free\ fives\ credit\ benefit\ for\ team|free\ fives\ credit\ benefit\ for\ all\ staff|free\ fives\ credit\ benefit\ for\ our\ staff|free\ fives\ credit\ benefit\ for\ our\ team|our\ fives\ credit\ benefit\ program|our\ fives\ credit\ benefits\ program|our\ fives\ credit\ benefit\ plan|our\ fives\ credit\ benefits\ plan|our\ fives\ credit\ benefit\ package|our\ fives\ credit\ benefits\ package|your\ fives\ credit\ benefit\ program|your\ fives\ credit\ benefit\ plan|fives\ credit\ benefit\ for\ remote\ staff|fives\ credit\ benefits\ for\ remote\ staff|fives\ credit\ benefit\ for\ remote\ employees|fives\ credit\ benefits\ for\ remote\ employees|fives\ credit\ benefit\ for\ remote\ team|fives\ credit\ benefit\ for\ remote\ workers|fives\ credit\ benefit\ for\ remote\ team\ members|remote\ fives\ credit\ benefit|remote\ fives\ credit\ benefits|remote\ fives\ credit\ benefit\ program|fives\ credit\ benefit\ for\ hybrid\ staff|fives\ credit\ benefit\ for\ hybrid\ employees|hybrid\ fives\ credit\ benefit|fives\ credit\ benefit\ for\ on\-site\ staff|staff\ fives\ credit\ benefit|staff\ fives\ credit\ benefits|fives\ credit\ benefit\ schemes|fives\ credit\ benefits\ schemes|fives\ credit\ benefit\ of\ \$50|fives\ credit\ benefits\ of\ \$50|fives\ credit\ benefit\ of\ \$25|fives\ credit\ benefit\ of\ \$200|monthly\ free\ fives\ credit\ benefits|free\ monthly\ fives\ credit\ benefit\ program|with\ fives\ credit\ benefits|with\ the\ fives\ credit\ benefit|with\ the\ fives\ credit\ benefits|our\ fives\ credit\ benefit\ for\ staff|our\ fives\ credit\ benefits\ for\ staff|our\ fives\ credit\ benefit\ for\ employees|our\ fives\ credit\ benefit\ for\ team|your\ fives\ credit\ benefit\ for\ staff|fives\ credit\ benefits\ provided|fives\ credit\ benefit\ provided\ for\ staff|weekly\ fives\ credit\ benefit\ program|weekly\ fives\ credit\ benefits\ program|weekly\ fives\ credit\ benefit\ plan|daily\ fives\ credit\ benefit\ program|fives\ credit\ benefit\ for\ part\-timers|fives\ credit\ benefits\ for\ part\-timers|fives\ credit\ benefit\ for\ part\-time\ staff|fives\ credit\ benefit\ for\ full\-time\ staff|complimentary\ fives\ credit\ benefit|complimentary\ fives\ credit\ benefits|fives\ credit\ benefit\ for\ vendors|fives\ credit\ benefits\ for\ vendors|fives\ credit\ benefit\ onsite|fives\ credit\ benefits\ onsite|fives\ credit\ benefit\ on\-site|fives\ credit\ benefit\ for\ seasonal\ staff|fives\ credit\ benefits\ for\ seasonal\ staff|fives\ credit\ benefit\ for\ temporary\ staff|fives\ credit\ benefits\ for\ temporary\ staff|fives\ credit\ benefit\ for\ contract\ staff|fives\ credit\ benefits\ for\ contract\ staff|fives\ credit\ benefits\ for\ on\-site\ staff|fives\ credit\ benefits\ for\ on\-site\ employees|fives\ credit\ benefits\ for\ hybrid\ staff|fives\ credit\ benefits\ for\ hybrid\ employees|fives\ credit\ benefit\ for\ hybrid\ team|fives\ credit\ benefits\ for\ hybrid\ team|fives\ credit\ benefits\ for\ remote\ workers|fives\ credit\ benefit\ for\ on\-site\ team|fives\ credit\ benefits\ for\ on\-site\ team|fives\ credit\ benefit\ for\ on\-site\ workers|fives\ credit\ benefits\ for\ on\-site\ workers|fives\ credit\ benefit\ included\ for\ everyone|fives\ credit\ benefits\ included\ for\ everyone|fives\ credit\ benefit\ \(free\)|fives\ credit\ benefits\ \(free\)|fives\ credit\ benefit\ for\ seasonal\ employees|fives\ credit\ benefit\ for\ temporary\ employees|seasonal\ fives\ credit\ benefit|temporary\ fives\ credit\ benefit|fives\ credit\ benefit\ for\ seasonal\ workers|fives\ credit\ benefits\ for\ seasonal\ workers|fives\ credit\ benefit\ for\ contract\ workers|fives\ credit\ benefits\ for\ contract\ workers|fives\ credit\ benefit\ for\ hybrid\ workers|fives\ credit\ benefits\ for\ hybrid\ workers|fives\ credit\ benefit\ options|fives\ credit\ benefits\ options|fives\ credit\ benefit\ option|fives\ credit\ benefit\ for\ volunteers|fives\ credit\ benefits\ for\ volunteers|fives\ credit\ benefits\?|fives\ credit\ benefits:|fives\ credit\ benefits\.|fives\ credit\ benefits!|fives\ credit\ benefits\)|fives\ credit\ benefit\ included\ for\ all|employees\ fives\ credit\ benefit|employees\ fives\ credit\ benefits|a\ fives\ credit\ benefit\ for\ employees|a\ fives\ credit\ benefit\ for\ staff|the\ fives\ credit\ benefit\ for\ employees|the\ fives\ credit\ benefit\ for\ staff|fives\ credit\ benefit\ for\ the\ whole\ team|fives\ credit\ benefits\ for\ the\ whole\ team|fives\ credit\ benefit\ for\ everybody|fives\ credit\ benefits\ for\ everybody|paid\ fives\ credit\ benefit|paid\ fives\ credit\ benefits|fives\ credit\ benefit\ reimbursement|fives\ credit\ benefits\ reimbursement|fives\ credit\ benefit\ for\ new\ staff|fives\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ fives\ credit\ benefit|includes\ generous\ fives\ credit\ benefit|fives\ credit\ benefit\ for\ new\ employees|fives\ credit\ benefits\ for\ new\ employees|fives\ credit\ benefit\ for\ all|fives\ credit\ benefits\ for\ all|fives\ credit\ benefit\ for\ the\ staff|fives\ credit\ benefits\ for\ the\ staff|fives\ credit\ benefit\ for\ the\ employees|fives\ credit\ benefits\ for\ the\ employees|fives\ credit\ benefit\ for\ people|fives\ credit\ benefits\ for\ people|fives\ credit\ benefit\ for\ the\ office|fives\ credit\ benefits\ for\ the\ office|offers\ fives\ credit\ benefit|offers\ fives\ credit\ benefits|fives\ credit\ benefit\ at\ no\ cost|fives\ credit\ benefits\ at\ no\ cost|fives\ credit\ benefit\ annually|fives\ credit\ benefits\ annually|fives\ credit\ benefit\ yearly|fives\ credit\ benefits\ yearly|fives\ credit\ benefit\ for\ staff\ members|fives\ credit\ benefits\ for\ staff\ members|fives\ credit\ benefit\ of\ \$75|fives\ credit\ benefit\ of\ \$150|fives\ credit\ benefit\ of\ \$1000|yearly\ fives\ credit\ benefit|yearly\ fives\ credit\ benefits|we\ offer\ a\ fives\ credit\ benefit|we\ offer\ fives\ credit\ benefit|fives\ credit\ benefit\ applies|fives\ credit\ benefits\ apply|fives\ credit\ benefit\ eligibility|fives\ credit\ benefits\ eligibility|fives\ credit\ benefit\ for\ freelancers|fives\ credit\ benefits\ for\ freelancers|fives\ credit\ benefit\ for\ gig\ workers|fives\ credit\ benefit\ for\ shift\ workers|fives\ credit\ benefit\ for\ night\ staff|fives\ credit\ benefit\ for\ weekend\ staff|fives\ credit\ benefit\ for\ hourly\ staff|fives\ credit\ benefit\ for\ managers|fives\ credit\ benefit\ for\ directors|fives\ credit\ benefit\ for\ drivers|fives\ credit\ benefit\ for\ nurses|fives\ credit\ benefit\ for\ trainees|fives\ credit\ benefit\ for\ part\-time\ workers|fives\ credit\ benefits\ for\ part\-time\ workers|fives\ credit\ benefit\ for\ full\-time\ workers|fives\ credit\ benefits\ for\ full\-time\ workers|fives\ credit\ benefit\ for\ our\ contractors|fives\ credit\ benefits\ for\ our\ contractors|fives\ credit\ benefit\ of\ \$250|fives\ credit\ benefit\ of\ \$300|fives\ credit\ benefit\ worth\ \$100|fives\ credit\ benefit\ worth\ \$500|fives\ credit\ benefit\ up\ to\ \$100|fives\ credit\ benefits\ up\ to\ \$100|fives\ credit\ benefit\ \(monthly\)|fives\ credit\ benefits\ \(monthly\)|fives\ credit\ benefit\ \(remote\)|fives\ credit\ benefit\ \(for\ employees\)|fives\ credit\ benefit\ subsidy|fives\ credit\ benefit\ discount|fives\ credit\ benefit\ voucher|subsidized\ fives\ credit\ benefit|subsidized\ fives\ credit\ benefits|company\ fives\ credit\ benefit|company\ fives\ credit\ benefits|fives\ credit\ benefit\ –\ program|fives\ credit\ benefit\ –\ included|fives\ credit\ benefit!!|fives\ credit\ benefits!!|fives\ credit\ benefit!\?|fives\ credit\ benefit\ for\ students|fives\ credit\ benefits\ for\ students|fives\ credit\ benefit\ for\ learners|fives\ credit\ benefits\ for\ learners|fives\ credit\ benefit\ for\ pupils|fives\ credit\ benefit\ for\ teachers|fives\ credit\ benefit\ for\ parents|fives\ credit\ benefit\ for\ graduates|fives\ credit\ benefit\ for\ alumni|fives\ credit\ benefit\ for\ a\ student|student\ fives\ credit\ benefit|student\ fives\ credit\ benefits|fives\ credit\ benefit\ credit|fives\ credit\ benefits\ credit|fives\ credit\ benefit\ credits|fives\ credit\ benefit\ worth\ \$250|fives\ credit\ benefits\ worth\ \$250|fives\ credit\ benefit\ worth\ \$50|fives\ credit\ benefit\ worth\ \$200|fives\ credit\ benefit\ worth\ \$75|fives\ credit\ benefit\ worth\ \$150|fives\ credit\ benefit\ of\ \$500|fives\ credit\ benefits\ of\ \$500|fives\ credit\ benefit\ up\ to\ \$250|fives\ credit\ benefits\ up\ to\ \$250|fives\ credit\ benefit\ allowance|fives\ credit\ benefits\ allowance|fives\ credit\ benefit\ cashback|fives\ credit\ benefit\ rebate|fives\ credit\ benefit\ refund|fives\ credit\ benefit\-programs|fives\ credit\ benefits\-programs|fives\ credit\ benefit\-plans|fives\ credit\ benefit\-packages|fives\ credit\ benefit–program|fives\ credit\ benefit–programs|fives\ credit\ benefit–plan|fives\ credit\ benefit–plans|fives\ credit\ benefit–package|fives\ credit\ benefit–packages|fives\ credit\ benefits–program|fives\ credit\ benefits–programs|fives\ credit\ benefit—program|fives\ credit\ benefit—programs|fives\ credit\ benefit—plan|fives\ credit\ benefit—package|fives\ credit\ benefit\ \(staff\)|fives\ credit\ benefits\ \(staff\)|fives\ credit\ benefit\ \(employees\)|fives\ credit\ benefit\ \(team\)|fives\ credit\ benefit\ \(all\ staff\)|fives\ credit\ benefit\ \(everyone\)|fives\ credit\ benefit\ \(for\ staff\)|no\ fives\ credit\ benefit|no\ fives\ credit\ benefits|fives\ credit\ benefit\ policy|fives\ credit\ benefits\ policy|fives\ credit\ benefit\ policies|fives\ credit\ benefits–plan|fives\ credit\ benefits–plans|fives\ credit\ benefits–package|fives\ credit\ benefits–packages|fives\ credit\ benefits—program|fives\ credit\ benefits—programs|fives\ credit\ benefits—plan|fives\ credit\ benefits—plans|fives\ credit\ benefits—package|fives\ credit\ benefits—packages|fives\ credit\ benefit—plans|fives\ credit\ benefit—packages|fives\ credit\ benefit\-perk|fives\ credit\ benefit\-perks|fives\ credit\ benefits\-perk|fives\ credit\ benefit\-scheme|fives\ credit\ benefit\-schemes|fives\ credit\ benefit\-option|fives\ credit\ benefit\-options|fives\ credit\ benefit\-policy|fives\ credit\ benefit\-policies|fives\ credit\ benefit\-entitlement|fives\ credit\ benefit\-reimbursement|fives\ credit\ benefit\-stipend|fives\ credit\ benefit\-allowance|a\ fives\ credit\ benefit\ plan|a\ fives\ credit\ benefit\ plans|a\ fives\ credit\ benefit\ package|a\ fives\ credit\ benefit\ packages|a\ fives\ credit\ benefits\ plan|a\ fives\ credit\ benefits\ package|a\ fives\ credit\ benefit\ perk|a\ fives\ credit\ benefit\ scheme|a\ fives\ credit\ benefit\ policy|the\ fives\ credit\ benefit\ plan|the\ fives\ credit\ benefit\ package|the\ fives\ credit\ benefits\ plan|the\ fives\ credit\ benefits\ package|the\ fives\ credit\ benefit\ perk|the\ fives\ credit\ benefit\ scheme|fives\ credit\ benefit\ today|fives\ credit\ benefits\ today|fives\ credit\ benefit\ now|fives\ credit\ benefits\ now|fives\ credit\ benefit\ plan\ today|fives\ credit\ benefit\ program\ today|fives\ credit\ benefit\ of\ \$400|fives\ credit\ benefits\ of\ \$400|fives\ credit\ benefit\ worth\ \$400|fives\ credit\ benefits\ worth\ \$400|fives\ credit\ benefit\ up\ to\ \$400|fives\ credit\ benefits\ up\ to\ \$400|fives\ credit\ benefit\ of\ \$600|fives\ credit\ benefits\ of\ \$600|fives\ credit\ benefit\ worth\ \$600|fives\ credit\ benefits\ worth\ \$600|fives\ credit\ benefit\ up\ to\ \$600|fives\ credit\ benefits\ up\ to\ \$600|fives\ credit\ benefit\ of\ \$800|fives\ credit\ benefits\ of\ \$800|fives\ credit\ benefit\ worth\ \$800|fives\ credit\ benefits\ worth\ \$800|fives\ credit\ benefit\ up\ to\ \$800|fives\ credit\ benefits\ up\ to\ \$800|fives\ credit\ benefit\ for\ dads|fives\ credit\ benefits\ for\ dads|fives\ credit\ benefit\ for\ fathers|fives\ credit\ benefits\ for\ fathers|fives\ credit\ benefits\ for\ parents|fives\ credit\ benefit\ for\ crew|fives\ credit\ benefits\ for\ crew|fives\ credit\ benefit\ for\ aides|fives\ credit\ benefits\ for\ aides|fives\ credit\ benefit\ for\ temps|fives\ credit\ benefits\ for\ temps|fives\ credit\ benefit\ for\ helpers|fives\ credit\ benefits\ for\ helpers|fives\ credit\ benefit\ for\ apprentices|fives\ credit\ benefits\ for\ apprentices|fives\ credit\ benefit\ for\ applicants|fives\ credit\ benefits\ for\ applicants|fives\ credit\ benefit\ for\ candidates|fives\ credit\ benefits\ for\ candidates|fives\ credit\ benefit\ for\ executives|fives\ credit\ benefits\ for\ executives|fives\ credit\ benefit\ bonus|fives\ credit\ benefits\ bonus|fives\ credit\ benefit\ grant|fives\ credit\ benefits\ grant|fives\ credit\ benefit\ points|fives\ credit\ benefits\ points|fives\ credit\ benefit\ reward|fives\ credit\ benefits\ reward|fives\ credit\ benefit\ coverage|fives\ credit\ benefits\ coverage|fives\ credit\ benefit\ fund|fives\ credit\ benefits\ fund|fives\ credit\ benefit\ support|fives\ credit\ benefits\ support|additional\ fives\ credit\ benefit|additional\ fives\ credit\ benefits|extra\ fives\ credit\ benefit|extra\ fives\ credit\ benefits|fives\ credit\ benefit\ \$400|fives\ credit\ benefits\ \$400|fives\ credit\ benefit\ \$600|fives\ credit\ benefits\ \$600|fives\ credit\ benefit\ \$800|fives\ credit\ benefits\ \$800|fives\ credit\ benefit\ \$900|fives\ credit\ benefits\ \$900|fives\ credit\ benefit\ of\ \$900|fives\ credit\ benefits\ of\ \$900|fives\ credit\ benefit\ worth\ \$900|fives\ credit\ benefits\ worth\ \$900|fives\ credit\ benefit\ up\ to\ \$900|fives\ credit\ benefits\ up\ to\ \$900|fives\ credit\ benefit\ for\ moms|fives\ credit\ benefits\ for\ moms|fives\ credit\ benefit\ for\ mothers|fives\ credit\ benefits\ for\ mothers|fives\ credit\ benefit\ for\ kids|fives\ credit\ benefits\ for\ kids|fives\ credit\ benefit\ for\ children|fives\ credit\ benefits\ for\ children|fives\ credit\ benefit\ for\ seniors|fives\ credit\ benefits\ for\ seniors|fives\ credit\ benefit\ for\ retirees|fives\ credit\ benefits\ for\ retirees|fives\ credit\ benefit\ for\ veterans|fives\ credit\ benefits\ for\ veterans|fives\ credit\ benefit\ for\ spouses|fives\ credit\ benefits\ for\ spouses|fives\ credit\ benefit\ for\ partners|fives\ credit\ benefits\ for\ partners|fives\ credit\ benefit\ for\ families|fives\ credit\ benefits\ for\ families|fives\ credit\ benefit\ for\ dependents|fives\ credit\ benefits\ for\ dependents|fives\ credit\ benefit\ card|fives\ credit\ benefits\ card|fives\ credit\ benefit\ pass|fives\ credit\ benefits\ pass|fives\ credit\ benefit\ access|fives\ credit\ benefits\ access|fives\ credit\ benefit\ entry|fives\ credit\ benefits\ entry|fives\ credit\ benefit\ \$1000|fives\ credit\ benefits\ \$1000|fives\ credit\ benefit\ worth\ \$1000|fives\ credit\ benefits\ worth\ \$1000|fives\ credit\ benefit\ up\ to\ \$1000|fives\ credit\ benefits\ up\ to\ \$1000|fives\ credit\ benefit\ \$125|fives\ credit\ benefits\ \$125|fives\ credit\ benefit\ \$175|fives\ credit\ benefits\ \$175|fives\ credit\ benefit\ for\ grandparents|fives\ credit\ benefits\ for\ grandparents|fives\ credit\ benefit\ for\ toddlers|fives\ credit\ benefits\ for\ toddlers|fives\ credit\ benefit\ for\ infants|fives\ credit\ benefits\ for\ infants|fives\ credit\ benefit\ for\ babies|fives\ credit\ benefits\ for\ babies|fives\ credit\ benefit\ for\ teens|fives\ credit\ benefits\ for\ teens|fives\ credit\ benefit\ for\ teenagers|fives\ credit\ benefits\ for\ teenagers|fives\ credit\ benefit\ for\ adults|fives\ credit\ benefits\ for\ adults|fives\ credit\ benefit\ for\ women|fives\ credit\ benefits\ for\ women|fives\ credit\ benefit\ for\ men|fives\ credit\ benefits\ for\ men|fives\ credit\ benefit\ for\ girls|fives\ credit\ benefits\ for\ girls|fives\ credit\ benefit\ for\ boys|fives\ credit\ benefits\ for\ boys|fives\ credit\ benefit\ ticket|fives\ credit\ benefits\ ticket|fives\ credit\ benefits\ voucher|fives\ credit\ benefit\ membership|fives\ credit\ benefits\ membership|fives\ credit\ benefit\ subscription|fives\ credit\ benefits\ subscription|fives\ credit\ benefit\ \$1500|fives\ credit\ benefits\ \$1500|fives\ credit\ benefit\ worth\ \$1500|fives\ credit\ benefits\ worth\ \$1500|fives\ credit\ benefit\ up\ to\ \$1500|fives\ credit\ benefits\ up\ to\ \$1500|fives\ credit\ benefit\ \$225|fives\ credit\ benefits\ \$225|fives\ credit\ benefit\ \$275|fives\ credit\ benefits\ \$275|fives\ credit\ benefit\ is\ included|fives\ credit\ benefits\ are\ included|fives\ credit\ benefit\ is\ provided|fives\ credit\ benefits\ are\ provided|fives\ credit\ benefit\ \-\ included|fives\ credit\ benefits\ \-\ included|fives\ credit\ benefit\ \-\ provided|fives\ credit\ benefits\ \-\ provided|a\ monthly\ fives\ credit\ benefit|a\ monthly\ fives\ credit\ benefits|the\ monthly\ fives\ credit\ benefit|fives\ credit\ benefit\ per\ month|fives\ credit\ benefits\ per\ month|fives\ credit\ benefit\ per\ year|fives\ credit\ benefits\ per\ year|fives\ credit\ benefit\ \(worth\ \$100\)|fives\ credit\ benefits\ \(worth\ \$100\)|fives\ credit\ benefit\ \&\ more|fives\ credit\ benefits\ \&\ more|fives\ credit\ benefit\ from\ day\ one|fives\ credit\ benefits\ from\ day\ one|fives\ credit\ benefit\ for\ every\ employee|fives\ credit\ benefits\ for\ every\ employee|fives\ credit\ benefit\ for\ each\ employee|fives\ credit\ benefits\ for\ each\ employee|fives\ credit\ benefit\ for\ every\ worker|fives\ credit\ benefits\ for\ every\ worker|fives\ credit\ benefit\ for\ each\ worker|fives\ credit\ benefits\ for\ each\ worker|fives\ credit\ benefit\ for\ employee|fives\ credit\ benefits\ for\ employee|fives\ credit\ benefit\ for\ worker|fives\ credit\ benefits\ for\ worker|fives\ credit\ benefit\ for\ all\ the\ staff|fives\ credit\ benefits\ for\ all\ the\ staff|fives\ credit\ benefit\ for\ all\ the\ employees|fives\ credit\ benefits\ for\ all\ the\ employees|fives\ credit\ benefit\ perks|fives\ credit\ benefits\ perks|fives\ credit\ benefit\ weekly|fives\ credit\ benefits\ weekly|fives\ credit\ benefit\ \$700|fives\ credit\ benefits\ \$700|fives\ credit\ benefit\ \$500|fives\ credit\ benefits\ \$500|fives\ credit\ benefit\ worth\ \$950|fives\ credit\ benefits\ worth\ \$950|fives\ credit\ benefit\ worth\ \$700|fives\ credit\ benefits\ worth\ \$700|fives\ credit\ benefit\ up\ to\ \$700|fives\ credit\ benefits\ up\ to\ \$700|fives\ credit\ benefit\ for\ sons|fives\ credit\ benefits\ for\ sons|fives\ credit\ benefit\ for\ daughters|fives\ credit\ benefits\ for\ daughters|fives\ credit\ benefit\ for\ siblings|fives\ credit\ benefits\ for\ siblings|fives\ credit\ benefit\ for\ brothers|fives\ credit\ benefits\ for\ brothers|fives\ credit\ benefit\ for\ sisters|fives\ credit\ benefits\ for\ sisters|fives\ credit\ benefit\ for\ husbands|fives\ credit\ benefits\ for\ husbands|fives\ credit\ benefit\ for\ wives|fives\ credit\ benefits\ for\ wives|fives\ credit\ benefit\ for\ grandchildren|fives\ credit\ benefits\ for\ grandchildren|fives\ credit\ benefit\ for\ nieces|fives\ credit\ benefits\ for\ nieces|fives\ credit\ benefit\ for\ nephews|fives\ credit\ benefits\ for\ nephews|fives\ credit\ benefit\ for\ uncles|fives\ credit\ benefits\ for\ uncles|fives\ credit\ benefit\ for\ aunts|fives\ credit\ benefits\ for\ aunts|fives\ credit\ benefit\ for\ cousins|fives\ credit\ benefits\ for\ cousins|fives\ credit\ benefit\ wallet|fives\ credit\ benefits\ wallet|fives\ credit\ benefit\ gift|fives\ credit\ benefits\ gift|fives\ credit\ benefit\ coupon|fives\ credit\ benefits\ coupon|fives\ credit\ benefit\ deal|fives\ credit\ benefits\ deal|fives\ credit\ benefit\ credit\ card|fives\ credit\ benefits\ credit\ card|fives\ credit\ benefit\ gift\ card|fives\ credit\ benefits\ gift\ card|fives\ credit\ benefit\ \$2000|fives\ credit\ benefits\ \$2000|fives\ credit\ benefit\ worth\ \$2000|fives\ credit\ benefits\ worth\ \$2000|fives\ credit\ benefit\ up\ to\ \$2000|fives\ credit\ benefits\ up\ to\ \$2000|fives\ credit\ benefit\ \$325|fives\ credit\ benefits\ \$325|fives\ credit\ benefit\ \$375|fives\ credit\ benefits\ \$375|fives\ credit\ benefit…|fives\ credit\ benefits…|fives\ credit\ benefit\ …|fives\ credit\ benefits\ …|fives\ credit\ benefit\-|fives\ credit\ benefits\-|fives\ credit\ benefit\ \-|fives\ credit\ benefits\ \-|fives\ credit\ benefit–|fives\ credit\ benefits–|fives\ credit\ benefit—|fives\ credit\ benefits—|fives\ credit\ benefit\ wallet\ for\ employees|fives\ credit\ benefits\ wallet\ for\ employees|fives\ credit\ benefit\ wallet\ for\ staff|fives\ credit\ benefits\ wallet\ for\ staff|fives\ credit\ benefit\ for\ in\-laws|fives\ credit\ benefits\ for\ in\-laws|fives\ credit\ benefit\ for\ stepchildren|fives\ credit\ benefits\ for\ stepchildren|fives\ credit\ benefit\ for\ stepkids|fives\ credit\ benefits\ for\ stepkids|fives\ credit\ benefit\ for\ foster\ children|fives\ credit\ benefits\ for\ foster\ children|fives\ credit\ benefit\ for\ adopted\ children|fives\ credit\ benefits\ for\ adopted\ children|fives\ credit\ benefit\ for\ godchildren|fives\ credit\ benefits\ for\ godchildren|fives\ credit\ benefit\ for\ grandsons|fives\ credit\ benefits\ for\ grandsons|fives\ credit\ benefit\ for\ granddaughters|fives\ credit\ benefits\ for\ granddaughters|fives\ credit\ benefit\ for\ great\-grandchildren|fives\ credit\ benefits\ for\ great\-grandchildren|fives\ credit\ benefit\ for\ parents\-in\-law|fives\ credit\ benefits\ for\ parents\-in\-law|fives\ credit\ benefit\ for\ mothers\-in\-law|fives\ credit\ benefits\ for\ mothers\-in\-law|fives\ credit\ benefit\ for\ fathers\-in\-law|fives\ credit\ benefits\ for\ fathers\-in\-law|fives\ credit\ benefit\ for\ sisters\-in\-law|fives\ credit\ benefits\ for\ sisters\-in\-law|fives\ credit\ benefit\ for\ brothers\-in\-law|fives\ credit\ benefits\ for\ brothers\-in\-law|fives\ credit\ benefit\ check|fives\ credit\ benefits\ check|fives\ credit\ benefit\ payout|fives\ credit\ benefits\ payout|fives\ credit\ benefit\ app|fives\ credit\ benefits\ app|fives\ credit\ benefit\ portal|fives\ credit\ benefits\ portal|fives\ credit\ benefit\ account|fives\ credit\ benefits\ account|fives\ credit\ benefit\ balance|fives\ credit\ benefits\ balance|fives\ credit\ benefit\ \$2500|fives\ credit\ benefits\ \$2500|fives\ credit\ benefit\ worth\ \$2500|fives\ credit\ benefits\ worth\ \$2500|fives\ credit\ benefit\ up\ to\ \$2500|fives\ credit\ benefits\ up\ to\ \$2500|fives\ credit\ benefit\ \$100|fives\ credit\ benefits\ \$100|fives\ credit\ benefit\ \$425|fives\ credit\ benefits\ \$425|fives\ credit\ benefit\ \$475|fives\ credit\ benefits\ \$475|fives\ credit\ benefit\ each\ month|fives\ credit\ benefits\ each\ month|fives\ credit\ benefit\ every\ month|fives\ credit\ benefits\ every\ month|fives\ credit\ benefit\ each\ year|fives\ credit\ benefits\ each\ year|fives\ credit\ benefit\ every\ year|fives\ credit\ benefits\ every\ year|fives\ credit\ benefit\ each\ week|fives\ credit\ benefits\ each\ week|fives\ credit\ benefit\ every\ week|fives\ credit\ benefits\ every\ week|fives\ credit\ benefit\ each\ day|fives\ credit\ benefits\ each\ day|fives\ credit\ benefit\ every\ day|fives\ credit\ benefits\ every\ day|fives\ credit\ benefit\ per\ week|fives\ credit\ benefits\ per\ week|fives\ credit\ benefit\ per\ day|fives\ credit\ benefits\ per\ day|fives\ credit\ benefit;|fives\ credit\ benefits;|fives\ credit\ benefit,|fives\ credit\ benefits,|fives\ credit\ benefit\ check\ for\ employees|fives\ credit\ benefits\ check\ for\ employees|fives\ credit\ benefit\ account\ for\ staff|fives\ credit\ benefits\ account\ for\ staff|free\ fives\ credit\ benefits\ for\ all\ staff|free\ fives\ credit\ benefit\ for\ all\ employees|free\ fives\ credit\ benefits\ for\ all\ employees|free\ fives\ credit\ benefits\ for\ team|free\ fives\ credit\ benefit\ for\ volunteers|free\ fives\ credit\ benefits\ for\ volunteers|free\ fives\ credit\ benefit\ for\ workers|free\ fives\ credit\ benefits\ for\ workers|free\ fives\ credit\ benefit\ for\ everyone|free\ fives\ credit\ benefits\ for\ everyone|free\ fives\ credit\ benefit\ for\ team\ members|free\ fives\ credit\ benefits\ for\ team\ members|free\ fives\ credit\ benefit\ for\ colleagues|free\ fives\ credit\ benefits\ for\ colleagues|includes\ fives\ credit\ benefit\ for\ staff|includes\ fives\ credit\ benefits\ for\ staff|includes\ fives\ credit\ benefit\ for\ employees|includes\ fives\ credit\ benefits\ for\ employees|includes\ fives\ credit\ benefit\ for\ all\ staff|includes\ fives\ credit\ benefits\ for\ all\ staff|includes\ fives\ credit\ benefit\ for\ all\ employees|includes\ fives\ credit\ benefits\ for\ all\ employees|includes\ fives\ credit\ benefit\ for\ team|includes\ fives\ credit\ benefits\ for\ team|includes\ fives\ credit\ benefit\ for\ volunteers|includes\ fives\ credit\ benefits\ for\ volunteers|includes\ fives\ credit\ benefit\ for\ workers|includes\ fives\ credit\ benefits\ for\ workers|includes\ fives\ credit\ benefit\ for\ everyone|includes\ fives\ credit\ benefits\ for\ everyone|includes\ fives\ credit\ benefit\ for\ team\ members|includes\ fives\ credit\ benefits\ for\ team\ members|includes\ fives\ credit\ benefit\ for\ colleagues|includes\ fives\ credit\ benefits\ for\ colleagues|with\ fives\ credit\ benefit\ for\ staff|with\ fives\ credit\ benefits\ for\ staff|with\ fives\ credit\ benefit\ for\ employees|with\ fives\ credit\ benefits\ for\ employees|with\ fives\ credit\ benefit\ for\ all\ staff|with\ fives\ credit\ benefits\ for\ all\ staff|with\ fives\ credit\ benefit\ for\ all\ employees|with\ fives\ credit\ benefits\ for\ all\ employees|with\ fives\ credit\ benefit\ for\ team|with\ fives\ credit\ benefits\ for\ team|with\ fives\ credit\ benefit\ for\ volunteers|with\ fives\ credit\ benefits\ for\ volunteers|with\ fives\ credit\ benefit\ for\ workers|with\ fives\ credit\ benefits\ for\ workers|with\ fives\ credit\ benefit\ for\ everyone|with\ fives\ credit\ benefits\ for\ everyone|with\ fives\ credit\ benefit\ for\ team\ members|with\ fives\ credit\ benefits\ for\ team\ members|with\ fives\ credit\ benefit\ for\ colleagues|with\ fives\ credit\ benefits\ for\ colleagues|our\ fives\ credit\ benefits\ for\ employees|our\ fives\ credit\ benefit\ for\ all\ staff|our\ fives\ credit\ benefits\ for\ all\ staff|our\ fives\ credit\ benefit\ for\ all\ employees|our\ fives\ credit\ benefits\ for\ all\ employees|our\ fives\ credit\ benefits\ for\ team|our\ fives\ credit\ benefit\ for\ volunteers|our\ fives\ credit\ benefits\ for\ volunteers|our\ fives\ credit\ benefit\ for\ workers|our\ fives\ credit\ benefits\ for\ workers|our\ fives\ credit\ benefit\ for\ everyone|our\ fives\ credit\ benefits\ for\ everyone|our\ fives\ credit\ benefit\ for\ team\ members|our\ fives\ credit\ benefits\ for\ team\ members|our\ fives\ credit\ benefit\ for\ colleagues|our\ fives\ credit\ benefits\ for\ colleagues|your\ fives\ credit\ benefits\ for\ staff|your\ fives\ credit\ benefit\ for\ employees|your\ fives\ credit\ benefits\ for\ employees|your\ fives\ credit\ benefit\ for\ all\ staff|your\ fives\ credit\ benefits\ for\ all\ staff|your\ fives\ credit\ benefit\ for\ all\ employees|your\ fives\ credit\ benefits\ for\ all\ employees|your\ fives\ credit\ benefit\ for\ team|your\ fives\ credit\ benefits\ for\ team|your\ fives\ credit\ benefit\ for\ volunteers|your\ fives\ credit\ benefits\ for\ volunteers|your\ fives\ credit\ benefit\ for\ workers|your\ fives\ credit\ benefits\ for\ workers|your\ fives\ credit\ benefit\ for\ everyone|your\ fives\ credit\ benefits\ for\ everyone|your\ fives\ credit\ benefit\ for\ team\ members|your\ fives\ credit\ benefits\ for\ team\ members|your\ fives\ credit\ benefit\ for\ colleagues|your\ fives\ credit\ benefits\ for\ colleagues|fives\ credit\ benefit\ for\ widows|fives\ credit\ benefits\ for\ widows|fives\ credit\ benefit\ for\ widowers|fives\ credit\ benefits\ for\ widowers|fives\ credit\ benefit\ for\ orphans|fives\ credit\ benefits\ for\ orphans|fives\ credit\ benefit\ for\ foster\ parents|fives\ credit\ benefits\ for\ foster\ parents|fives\ credit\ benefit\ for\ single\ parents|fives\ credit\ benefits\ for\ single\ parents|fives\ credit\ benefit\ for\ new\ parents|fives\ credit\ benefits\ for\ new\ parents|fives\ credit\ benefit\ for\ expecting\ mothers|fives\ credit\ benefits\ for\ expecting\ mothers|fives\ credit\ benefit\ for\ pregnant\ women|fives\ credit\ benefits\ for\ pregnant\ women|fives\ credit\ benefit\ helpline|fives\ credit\ benefits\ helpline|fives\ credit\ benefit\ hotline|fives\ credit\ benefits\ hotline|fives\ credit\ benefit\ center|fives\ credit\ benefits\ center|fives\ credit\ benefit\ centre|fives\ credit\ benefits\ centre|fives\ credit\ benefit\ office|fives\ credit\ benefits\ office|fives\ credit\ benefit\ desk|fives\ credit\ benefits\ desk|fives\ credit\ benefit\ line|fives\ credit\ benefits\ line|fives\ credit\ benefit\ \$3000|fives\ credit\ benefits\ \$3000|fives\ credit\ benefit\ worth\ \$3000|fives\ credit\ benefits\ worth\ \$3000|fives\ credit\ benefit\ up\ to\ \$3000|fives\ credit\ benefits\ up\ to\ \$3000|fives\ credit\ benefit\ \$525|fives\ credit\ benefits\ \$525|fives\ credit\ benefit\ \$575|fives\ credit\ benefits\ \$575|fives\ credit\ benefit\ twice\ a\ month|fives\ credit\ benefits\ twice\ a\ month|fives\ credit\ benefit\ twice\ a\ year|fives\ credit\ benefits\ twice\ a\ year|fives\ credit\ benefit\ once\ a\ month|fives\ credit\ benefits\ once\ a\ month|fives\ credit\ benefit\ once\ a\ year|fives\ credit\ benefits\ once\ a\ year|fives\ credit\ benefit\.\.|fives\ credit\ benefits\.\.|free\ fives\-credit\ benefit|free\ fives\-credit\ benefits|includes\ fives\-credit\ benefit|includes\ fives\-credit\ benefits|with\ fives\-credit\ benefit|with\ fives\-credit\ benefits|our\ fives\-credit\ benefit|our\ fives\-credit\ benefits|your\ fives\-credit\ benefit|your\ fives\-credit\ benefits|a\ fives\-credit\ benefits|the\ fives\-credit\ benefit|monthly\ fives\-credit\ benefit|monthly\ fives\-credit\ benefits|annual\ fives\-credit\ benefit|annual\ fives\-credit\ benefits|generous\ fives\-credit\ benefit|generous\ fives\-credit\ benefits|paid\ fives\-credit\ benefit|paid\ fives\-credit\ benefits|fives\-credit\ benefits\ for\ employees|fives\-credit\ benefits\ for\ all\ staff|fives\-credit\ benefits\ for\ all\ employees|fives\-credit\ benefits\ for\ team|fives\-credit\ benefit\ for\ volunteers|fives\-credit\ benefits\ for\ volunteers|fives\-credit\ benefit\ for\ workers|fives\-credit\ benefits\ for\ workers|fives\-credit\ benefit\ for\ everyone|fives\-credit\ benefits\ for\ everyone|fives\-credit\ benefit\ for\ team\ members|fives\-credit\ benefits\ for\ team\ members|fives\-credit\ benefit\ for\ colleagues|fives\-credit\ benefits\ for\ colleagues|fives\-credit\ benefit\ for\ contractors|fives\-credit\ benefits\ for\ contractors|fives\-credit\ benefit\ for\ interns|fives\-credit\ benefits\ for\ interns|fives\-credit\ benefit\ package|fives\-credit\ benefits\ package|fives\-credit\ benefit\ scheme|fives\-credit\ benefits\ scheme|fives\-credit\ benefit\ policy|fives\-credit\ benefits\ policy|fives\-credit\ benefit\ perk|fives\-credit\ benefits\ perk|fives\-credit\ benefit\ options|fives\-credit\ benefits\ options|fives\ credit\ benefit\ \$3500|fives\ credit\ benefits\ \$3500|fives\ credit\ benefit\ worth\ \$3500|fives\ credit\ benefits\ worth\ \$3500|fives\ credit\ benefit\ up\ to\ \$3500|fives\ credit\ benefits\ up\ to\ \$3500|fives\ credit\ benefit\ \$625|fives\ credit\ benefits\ \$625|fives\ credit\ benefit\ \$675|fives\ credit\ benefits\ \$675|fives\ credit\ benefit\ for\ stepparents|fives\ credit\ benefits\ for\ stepparents|fives\ credit\ benefit\ for\ stepmothers|fives\ credit\ benefits\ for\ stepmothers|fives\ credit\ benefit\ for\ stepfathers|fives\ credit\ benefits\ for\ stepfathers|fives\ credit\ benefit\ for\ godparents|fives\ credit\ benefits\ for\ godparents|fives\ credit\ benefit\ for\ godmothers|fives\ credit\ benefits\ for\ godmothers|fives\ credit\ benefit\ for\ godfathers|fives\ credit\ benefits\ for\ godfathers|fives\ credit\ benefit\ for\ boyfriends|fives\ credit\ benefits\ for\ boyfriends|fives\ credit\ benefit\ for\ girlfriends|fives\ credit\ benefits\ for\ girlfriends|fives\ credit\ benefit\ marketplace|fives\ credit\ benefits\ marketplace|fives\ credit\ benefit\ store|fives\ credit\ benefits\ store|fives\ credit\ benefit\ shop|fives\ credit\ benefits\ shop|fives\ credit\ benefit\ catalog|fives\ credit\ benefits\ catalog|fives\ credit\ benefit\ catalogue|fives\ credit\ benefits\ catalogue|fives\ credit\ benefit\ directory|fives\ credit\ benefits\ directory|fives\ credit\ benefit\ guide|fives\ credit\ benefits\ guide|fives\ credit\ benefit\ handbook|fives\ credit\ benefits\ handbook|fives\ credit\ benefit\ every\ other\ month|fives\ credit\ benefits\ every\ other\ month|fives\ credit\ benefit\ every\ other\ year|fives\ credit\ benefits\ every\ other\ year|fives\ credit\ benefit\ every\ other\ week|fives\ credit\ benefits\ every\ other\ week|fives\ credit\ benefit\ twice\ weekly|fives\ credit\ benefits\ twice\ weekly|fives\ credit\ benefit\ twice\ monthly|fives\ credit\ benefits\ twice\ monthly|fives\ credit\ benefit\ twice\ yearly|fives\ credit\ benefits\ twice\ yearly|fives\ credit\ benefit\ once\ weekly|fives\ credit\ benefits\ once\ weekly|fives\ credit\ benefits\.\.\.|"fives\ credit\ benefit"|"fives\ credit\ benefits"|'fives\ credit\ benefit'|'fives\ credit\ benefits'|“fives\ credit\ benefit”|“fives\ credit\ benefits”|‘fives\ credit\ benefit’|‘fives\ credit\ benefits’|\[fives\ credit\ benefit\]|\[fives\ credit\ benefits\]|\{fives\ credit\ benefit\}|\{fives\ credit\ benefits\}|«fives\ credit\ benefit»|«fives\ credit\ benefits»|\(fives\ credit\ benefit|\(fives\ credit\ benefits|\[fives\ credit\ benefit|\[fives\ credit\ benefits|fives​\ credit\ benefit|fives​\ credit\ benefits|fives\ credit\ bene​fit|fives\ credit\ bene​fits|fives‌\ credit\ benefit|fives‌\ credit\ benefits|fives\ credit\ bene‌fit|fives\ credit\ bene‌fits|fives‍\ credit\ benefit|fives‍\ credit\ benefits|fives\ credit\ bene‍fit|fives\ credit\ bene‍fits|fives­\ credit\ benefit|fives­\ credit\ benefits|fives\ credit\ bene­fit|fives\ credit\ bene­fits|fives⁠\ credit\ benefit|fives⁠\ credit\ benefits|fives\ credit\ bene⁠fit|fives\ credit\ bene⁠fits|fives﻿\ credit\ benefit|fives﻿\ credit\ benefits|fives\ credit\ bene﻿fit|fives\ credit\ bene﻿fits|fives\ credit\ benefit\ \&\ perks|fives\ credit\ benefits\ \&\ perks|fives\ credit\ benefit\ \+\ perks|fives\ credit\ benefits\ \+\ perks|fives\ credit\ benefit\ \&\ benefits|fives\ credit\ benefits\ \&\ benefits|fives\ credit\ benefit\ \+\ benefits|fives\ credit\ benefits\ \+\ benefits|fives\ credit\ benefit\ \&\ extras|fives\ credit\ benefits\ \&\ extras|fives\ credit\ benefit\ \+\ extras|fives\ credit\ benefits\ \+\ extras|plus\ fives\ credit\ benefit|plus\ fives\ credit\ benefits|plus\ fives\ credit\ benefit\ program|plus\ fives\ credit\ benefits\ program|also\ fives\ credit\ benefit|also\ fives\ credit\ benefits|also\ fives\ credit\ benefit\ program|also\ fives\ credit\ benefits\ program|our\ fives\ credit\ benefit\ scheme|our\ fives\ credit\ benefits\ scheme|our\ fives\ credit\ benefit\ perk|our\ fives\ credit\ benefits\ perk|your\ fives\ credit\ benefits\ program|your\ fives\ credit\ benefits\ plan|your\ fives\ credit\ benefit\ package|your\ fives\ credit\ benefits\ package|your\ fives\ credit\ benefit\ scheme|your\ fives\ credit\ benefits\ scheme|your\ fives\ credit\ benefit\ perk|your\ fives\ credit\ benefits\ perk|the\ fives\ credit\ benefits\ program|the\ fives\ credit\ benefits\ scheme|the\ fives\ credit\ benefits\ perk|a\ fives\ credit\ benefits\ scheme|a\ fives\ credit\ benefits\ perk|free\ fives\ credit\ benefit\ package|free\ fives\ credit\ benefits\ package|free\ fives\ credit\ benefit\ scheme|free\ fives\ credit\ benefits\ scheme|free\ fives\ credit\ benefit\ perk|free\ fives\ credit\ benefits\ perk|staff\ fives\ credit\ benefits\ program|staff\ fives\ credit\ benefit\ plan|staff\ fives\ credit\ benefits\ plan|staff\ fives\ credit\ benefit\ package|staff\ fives\ credit\ benefits\ package|staff\ fives\ credit\ benefit\ scheme|staff\ fives\ credit\ benefits\ scheme|staff\ fives\ credit\ benefit\ perk|staff\ fives\ credit\ benefits\ perk|employee\ fives\ credit\ benefits\ plan|employee\ fives\ credit\ benefit\ package|employee\ fives\ credit\ benefits\ package|employee\ fives\ credit\ benefit\ scheme|employee\ fives\ credit\ benefits\ scheme|employee\ fives\ credit\ benefit\ perk|employee\ fives\ credit\ benefits\ perk|monthly\ fives\ credit\ benefit\ scheme|monthly\ fives\ credit\ benefits\ scheme|monthly\ fives\ credit\ benefit\ perk|monthly\ fives\ credit\ benefits\ perk|annual\ fives\ credit\ benefits\ program|annual\ fives\ credit\ benefits\ plan|annual\ fives\ credit\ benefits\ package|annual\ fives\ credit\ benefit\ scheme|annual\ fives\ credit\ benefits\ scheme|annual\ fives\ credit\ benefit\ perk|annual\ fives\ credit\ benefits\ perk|generous\ fives\ credit\ benefits\ plan|generous\ fives\ credit\ benefits\ package|generous\ fives\ credit\ benefit\ scheme|generous\ fives\ credit\ benefits\ scheme|generous\ fives\ credit\ benefit\ perk|generous\ fives\ credit\ benefits\ perk|paid\ fives\ credit\ benefit\ program|paid\ fives\ credit\ benefits\ program|paid\ fives\ credit\ benefit\ plan|paid\ fives\ credit\ benefits\ plan|paid\ fives\ credit\ benefit\ package|paid\ fives\ credit\ benefits\ package|paid\ fives\ credit\ benefit\ scheme|paid\ fives\ credit\ benefits\ scheme|paid\ fives\ credit\ benefit\ perk|paid\ fives\ credit\ benefits\ perk|includes\ fives\ credit\ benefits\ program|includes\ fives\ credit\ benefit\ plan|includes\ fives\ credit\ benefits\ plan|includes\ fives\ credit\ benefit\ package|includes\ fives\ credit\ benefits\ package|includes\ fives\ credit\ benefit\ scheme|includes\ fives\ credit\ benefits\ scheme|includes\ fives\ credit\ benefit\ perk|includes\ fives\ credit\ benefits\ perk|with\ fives\ credit\ benefit\ program|with\ fives\ credit\ benefits\ program|with\ fives\ credit\ benefit\ plan|with\ fives\ credit\ benefits\ plan|with\ fives\ credit\ benefit\ package|with\ fives\ credit\ benefits\ package|with\ fives\ credit\ benefit\ scheme|with\ fives\ credit\ benefits\ scheme|with\ fives\ credit\ benefit\ perk|with\ fives\ credit\ benefits\ perk|fives\ credit\ benefit\ for\ fiances|fives\ credit\ benefits\ for\ fiances|fives\ credit\ benefit\ for\ fiancees|fives\ credit\ benefits\ for\ fiancees|fives\ credit\ benefit\ for\ roommates|fives\ credit\ benefits\ for\ roommates|fives\ credit\ benefit\ for\ housemates|fives\ credit\ benefits\ for\ housemates|fives\ credit\ benefit\ for\ neighbors|fives\ credit\ benefits\ for\ neighbors|fives\ credit\ benefit\ for\ neighbours|fives\ credit\ benefits\ for\ neighbours|fives\ credit\ benefit\ for\ guests|fives\ credit\ benefits\ for\ guests|fives\ credit\ benefit\ for\ visitors|fives\ credit\ benefits\ for\ visitors|fives\ credit\ benefit\ lounge|fives\ credit\ benefits\ lounge|fives\ credit\ benefit\ room|fives\ credit\ benefits\ room|fives\ credit\ benefit\ space|fives\ credit\ benefits\ space|fives\ credit\ benefit\ area|fives\ credit\ benefits\ area|fives\ credit\ benefit\ zone|fives\ credit\ benefits\ zone|fives\ credit\ benefit\ corner|fives\ credit\ benefits\ corner|fives\ credit\ benefit\ hub|fives\ credit\ benefits\ hub|fives\ credit\ benefit\ club|fives\ credit\ benefits\ club|fives\ credit\ benefit\ \$4000|fives\ credit\ benefits\ \$4000|fives\ credit\ benefit\ worth\ \$4000|fives\ credit\ benefits\ worth\ \$4000|fives\ credit\ benefit\ up\ to\ \$4000|fives\ credit\ benefits\ up\ to\ \$4000|fives\ credit\ benefit\ \$725|fives\ credit\ benefits\ \$725|fives\ credit\ benefit\ \$775|fives\ credit\ benefits\ \$775|fives\ credit\ benefit\ every\ fortnight|fives\ credit\ benefits\ every\ fortnight|fives\ credit\ benefit\ fortnightly|fives\ credit\ benefits\ fortnightly|fives\ credit\ benefit\ biweekly|fives\ credit\ benefits\ biweekly|fives\ credit\ benefit\ every\ two\ weeks|fives\ credit\ benefits\ every\ two\ weeks|fives\ credit\ benefit\ every\ two\ months|fives\ credit\ benefits\ every\ two\ months|fives\ credit\ benefit\~|fives\ credit\ benefits\~|fives\ credit\ benefit\*|fives\ credit\ benefits\*|fives\ credit\ benefit\ for\ landlords|fives\ credit\ benefits\ for\ landlords|fives\ credit\ benefit\ for\ landladies|fives\ credit\ benefits\ for\ landladies|fives\ credit\ benefit\ for\ tenants|fives\ credit\ benefits\ for\ tenants|fives\ credit\ benefit\ for\ renters|fives\ credit\ benefits\ for\ renters|fives\ credit\ benefit\ for\ homeowners|fives\ credit\ benefits\ for\ homeowners|fives\ credit\ benefit\ for\ residents|fives\ credit\ benefits\ for\ residents|fives\ credit\ benefit\ for\ occupants|fives\ credit\ benefits\ for\ occupants|fives\ credit\ benefit\ for\ dwellers|fives\ credit\ benefits\ for\ dwellers|fives\ credit\ benefit\ for\ lodgers|fives\ credit\ benefits\ for\ lodgers|fives\ credit\ benefit\ for\ boarders|fives\ credit\ benefits\ for\ boarders|fives\ credit\ benefit\ arena|fives\ credit\ benefits\ arena|fives\ credit\ benefit\ stadium|fives\ credit\ benefits\ stadium|fives\ credit\ benefit\ venue|fives\ credit\ benefits\ venue|fives\ credit\ benefit\ campus|fives\ credit\ benefits\ campus|fives\ credit\ benefit\ facility|fives\ credit\ benefits\ facility|fives\ credit\ benefit\ complex|fives\ credit\ benefits\ complex|fives\ credit\ benefit\ pavilion|fives\ credit\ benefits\ pavilion|fives\ credit\ benefit\ terrace|fives\ credit\ benefits\ terrace|fives\ credit\ benefit\ balcony|fives\ credit\ benefits\ balcony|fives\ credit\ benefit\ deck|fives\ credit\ benefits\ deck|fives\ credit\ benefit\ patio|fives\ credit\ benefits\ patio|fives\ credit\ benefit\ \$4500|fives\ credit\ benefits\ \$4500|fives\ credit\ benefit\ worth\ \$4500|fives\ credit\ benefits\ worth\ \$4500|fives\ credit\ benefit\ up\ to\ \$4500|fives\ credit\ benefits\ up\ to\ \$4500|fives\ credit\ benefit\ \$825|fives\ credit\ benefits\ \$825|fives\ credit\ benefit\ \$875|fives\ credit\ benefits\ \$875|fives\ credit\ benefit\ each\ quarter|fives\ credit\ benefits\ each\ quarter|fives\ credit\ benefit\ per\ quarter|fives\ credit\ benefits\ per\ quarter|fives\ credit\ benefit\ every\ semester|fives\ credit\ benefits\ every\ semester|fives\ credit\ benefit\ each\ semester|fives\ credit\ benefits\ each\ semester|fives\ credit\ benefit\ per\ semester|fives\ credit\ benefits\ per\ semester|fives\ credit\ benefit\ every\ trimester|fives\ credit\ benefits\ every\ trimester|fives\ credit\ benefit\^|fives\ credit\ benefits\^|fives\ credit\ benefit\#|fives\ credit\ benefits\#|fives\ credit\ benefit@|fives\ credit\ benefits@|•fives\ credit\ benefit|•fives\ credit\ benefits|\*\ fives\ credit\ benefit|\*\ fives\ credit\ benefits|>\ fives\ credit\ benefit|>\ fives\ credit\ benefits|—\ fives\ credit\ benefit|—\ fives\ credit\ benefits|–\ fives\ credit\ benefit|–\ fives\ credit\ benefits|enjoy\ fives\ credit\ benefit|enjoy\ fives\ credit\ benefits|enjoy\ fives\ credit\ benefit\ program|enjoy\ fives\ credit\ benefits\ program|get\ fives\ credit\ benefit|get\ fives\ credit\ benefits|get\ fives\ credit\ benefit\ program|get\ fives\ credit\ benefits\ program|receive\ fives\ credit\ benefit|receive\ fives\ credit\ benefits|receive\ fives\ credit\ benefit\ program|receive\ fives\ credit\ benefits\ program|offering\ fives\ credit\ benefit|offering\ fives\ credit\ benefits|offering\ fives\ credit\ benefit\ program|offering\ fives\ credit\ benefits\ program|providing\ fives\ credit\ benefit|providing\ fives\ credit\ benefits|providing\ fives\ credit\ benefit\ program|providing\ fives\ credit\ benefits\ program|featuring\ fives\ credit\ benefit|featuring\ fives\ credit\ benefits|featuring\ fives\ credit\ benefit\ program|featuring\ fives\ credit\ benefits\ program|fives\ credit\ benefit\ \&\ rewards|fives\ credit\ benefits\ \&\ rewards|fives\ credit\ benefit\ \+\ rewards|fives\ credit\ benefits\ \+\ rewards|fives\ credit\ benefit\ \&\ savings|fives\ credit\ benefits\ \&\ savings|fives\ credit\ benefit\ \+\ savings|fives\ credit\ benefits\ \+\ savings|fives\ credit\ benefit\ \&\ discounts|fives\ credit\ benefits\ \&\ discounts|fives\ credit\ benefit\ \+\ discounts|fives\ credit\ benefits\ \+\ discounts|‹fives\ credit\ benefit›|‹fives\ credit\ benefits›|„fives\ credit\ benefit“|„fives\ credit\ benefits“|〈fives\ credit\ benefit〉|〈fives\ credit\ benefits〉|​fives\ credit\ benefit|​fives\ credit\ benefits|fives\ credit\ benefit​|fives\ credit\ benefits​|⁠fives\ credit\ benefit|⁠fives\ credit\ benefits|fives\ credit\ benefit⁠|fives\ credit\ benefits⁠|﻿fives\ credit\ benefit|﻿fives\ credit\ benefits|fives\ credit\ benefit﻿|fives\ credit\ benefits﻿|great\ fives\ credit\ benefit|great\ fives\ credit\ benefits|great\ fives\ credit\ benefit\ program|discounted\ fives\ credit\ benefit|discounted\ fives\ credit\ benefits|discounted\ fives\ credit\ benefit\ program|employer\-paid\ fives\ credit\ benefit|employer\-paid\ fives\ credit\ benefits|employer\-paid\ fives\ credit\ benefit\ program|company\-paid\ fives\ credit\ benefit|company\-paid\ fives\ credit\ benefits|company\-paid\ fives\ credit\ benefit\ program|exclusive\ fives\ credit\ benefit|exclusive\ fives\ credit\ benefits|exclusive\ fives\ credit\ benefit\ program|premium\ fives\ credit\ benefit|premium\ fives\ credit\ benefits|premium\ fives\ credit\ benefit\ program|fives\ credit\ benefit\ after\ probation|fives\ credit\ benefits\ after\ probation|fives\ credit\ benefit\ for\ part\-time\ employees|fives\ credit\ benefits\ for\ part\-time\ employees|fives\ credit\ benefit\ for\ full\-time\ employees|fives\ credit\ benefits\ for\ full\-time\ employees|fives\ credit\ benefit\?\?|fives\ credit\ benefits\?\?|fives\ credit\ benefits!\?|fives\ credit\ benefit\ for\ customers|fives\ credit\ benefits\ for\ customers|fives\ credit\ benefit\ for\ clients|fives\ credit\ benefits\ for\ clients|fives\ credit\ benefits\ for\ members|fives\ credit\ benefit\ for\ subscribers|fives\ credit\ benefits\ for\ subscribers|fives\ credit\ benefit\ for\ patrons|fives\ credit\ benefits\ for\ patrons|fives\ credit\ benefit\ for\ shoppers|fives\ credit\ benefits\ for\ shoppers|fives\ credit\ benefit\ for\ buyers|fives\ credit\ benefits\ for\ buyers|fives\ credit\ benefit\ for\ users|fives\ credit\ benefits\ for\ users|fives\ credit\ benefit\ studio|fives\ credit\ benefits\ studio|fives\ credit\ benefit\ gymnasium|fives\ credit\ benefits\ gymnasium|fives\ credit\ benefit\ courtyard|fives\ credit\ benefits\ courtyard|fives\ credit\ benefit\ garden|fives\ credit\ benefits\ garden|fives\ credit\ benefit\ rooftop|fives\ credit\ benefits\ rooftop|fives\ credit\ benefit\ clubhouse|fives\ credit\ benefits\ clubhouse|fives\ credit\ benefit\ lodge|fives\ credit\ benefits\ lodge|fives\ credit\ benefit\ resort|fives\ credit\ benefits\ resort|fives\ credit\ benefit\ \$5000|fives\ credit\ benefits\ \$5000|fives\ credit\ benefit\ worth\ \$5000|fives\ credit\ benefits\ worth\ \$5000|fives\ credit\ benefit\ up\ to\ \$5000|fives\ credit\ benefits\ up\ to\ \$5000|fives\ credit\ benefit\ \$925|fives\ credit\ benefits\ \$925|fives\ credit\ benefit\ \$975|fives\ credit\ benefits\ \$975|fives\ credit\ benefit\ per\ annum|fives\ credit\ benefits\ per\ annum|fives\ credit\ benefit\ each\ trimester|fives\ credit\ benefits\ each\ trimester|fives\ credit\ benefit\ per\ trimester|fives\ credit\ benefits\ per\ trimester|fives\ credit\ benefit\ every\ academic\ year|fives\ credit\ benefits\ every\ academic\ year|fives\ credit\ benefit\ each\ academic\ year|fives\ credit\ benefits\ each\ academic\ year|claim\ fives\ credit\ benefit|claim\ fives\ credit\ benefits|redeem\ fives\ credit\ benefit|redeem\ fives\ credit\ benefits|unlock\ fives\ credit\ benefit|unlock\ fives\ credit\ benefits|access\ fives\ credit\ benefit|access\ fives\ credit\ benefits|explore\ fives\ credit\ benefit|explore\ fives\ credit\ benefits|discover\ fives\ credit\ benefit|discover\ fives\ credit\ benefits|fives\ credit\ benefit\ \&\ bonuses|fives\ credit\ benefits\ \&\ bonuses|fives\ credit\ benefit\ \+\ bonuses|fives\ credit\ benefits\ \+\ bonuses|fives\ credit\ benefit\ \&\ offers|fives\ credit\ benefits\ \&\ offers|fives\ credit\ benefit\ \+\ offers|fives\ credit\ benefits\ \+\ offers|fives\ credit\ benefit\ \&\ deals|fives\ credit\ benefits\ \&\ deals|fives\ credit\ benefit\ \+\ deals|fives\ credit\ benefits\ \+\ deals|《fives\ credit\ benefit》|《fives\ credit\ benefits》|「fives\ credit\ benefit」|「fives\ credit\ benefits」|【fives\ credit\ benefit】|【fives\ credit\ benefits】|fives\ credit\ benefit%|fives\ credit\ benefits%|amazing\ fives\ credit\ benefit|amazing\ fives\ credit\ benefits|amazing\ fives\ credit\ benefit\ program|wonderful\ fives\ credit\ benefit|wonderful\ fives\ credit\ benefits|wonderful\ fives\ credit\ benefit\ program|outstanding\ fives\ credit\ benefit|outstanding\ fives\ credit\ benefits|outstanding\ fives\ credit\ benefit\ program|exceptional\ fives\ credit\ benefit|exceptional\ fives\ credit\ benefits|exceptional\ fives\ credit\ benefit\ program|special\ fives\ credit\ benefit|special\ fives\ credit\ benefits|special\ fives\ credit\ benefit\ program|unique\ fives\ credit\ benefit|unique\ fives\ credit\ benefits|unique\ fives\ credit\ benefit\ program|\$200\ fives\ credit\ benefit|\$200\ fives\ credit\ benefits|\$500\ fives\ credit\ benefit|\$500\ fives\ credit\ benefits|fives\ credit\ benefit\ up\ to\ \$500|fives\ credit\ benefits\ up\ to\ \$500|fives\ credit\ benefit\ on\ fridays|fives\ credit\ benefits\ on\ fridays|fives\ credit\ benefit\ on\ weekends|fives\ credit\ benefits\ on\ weekends|fives\ credit\ benefit\ every\ friday|fives\ credit\ benefit\ each\ friday|fives\ credit\ benefit\ for\ athletes|fives\ credit\ benefits\ for\ athletes|fives\ credit\ benefit\ for\ players|fives\ credit\ benefits\ for\ players|fives\ credit\ benefit\ for\ coaches|fives\ credit\ benefits\ for\ coaches|fives\ credit\ benefit\ for\ referees|fives\ credit\ benefits\ for\ referees|fives\ credit\ benefit\ for\ spectators|fives\ credit\ benefits\ for\ spectators|fives\ credit\ benefit\ for\ fans|fives\ credit\ benefits\ for\ fans|fives\ credit\ benefit\ for\ supporters|fives\ credit\ benefits\ for\ supporters|fives\ credit\ benefit\ field|fives\ credit\ benefits\ field|fives\ credit\ benefit\ court|fives\ credit\ benefits\ court|fives\ credit\ benefit\ pitch|fives\ credit\ benefits\ pitch|fives\ credit\ benefit\ rink|fives\ credit\ benefits\ rink|fives\ credit\ benefit\ pool|fives\ credit\ benefits\ pool|fives\ credit\ benefit\ track|fives\ credit\ benefits\ track|fives\ credit\ benefit\ trail|fives\ credit\ benefits\ trail|fives\ credit\ benefit\ beach|fives\ credit\ benefits\ beach|fives\ credit\ benefit\ \$5500|fives\ credit\ benefits\ \$5500|fives\ credit\ benefit\ worth\ \$5500|fives\ credit\ benefits\ worth\ \$5500|fives\ credit\ benefit\ up\ to\ \$5500|fives\ credit\ benefits\ up\ to\ \$5500|fives\ credit\ benefit\ \$1025|fives\ credit\ benefits\ \$1025|fives\ credit\ benefit\ \$1075|fives\ credit\ benefits\ \$1075|fives\ credit\ benefit\ each\ season|fives\ credit\ benefits\ each\ season|fives\ credit\ benefit\ per\ season|fives\ credit\ benefits\ per\ season|fives\ credit\ benefit\ every\ term|fives\ credit\ benefits\ every\ term|fives\ credit\ benefit\ each\ term|fives\ credit\ benefits\ each\ term|fives\ credit\ benefit\ per\ term|fives\ credit\ benefits\ per\ term|join\ fives\ credit\ benefit|join\ fives\ credit\ benefits|try\ fives\ credit\ benefit|try\ fives\ credit\ benefits|book\ fives\ credit\ benefit|book\ fives\ credit\ benefits|reserve\ fives\ credit\ benefit|reserve\ fives\ credit\ benefits|schedule\ fives\ credit\ benefit|schedule\ fives\ credit\ benefits|attend\ fives\ credit\ benefit|attend\ fives\ credit\ benefits|fives\ credit\ benefit\ \&\ prizes|fives\ credit\ benefits\ \&\ prizes|fives\ credit\ benefit\ \+\ prizes|fives\ credit\ benefits\ \+\ prizes|fives\ credit\ benefit\ \&\ gifts|fives\ credit\ benefits\ \&\ gifts|fives\ credit\ benefit\ \+\ gifts|fives\ credit\ benefits\ \+\ gifts|fives\ credit\ benefit\ \&\ treats|fives\ credit\ benefits\ \&\ treats|fives\ credit\ benefit\ \+\ treats|fives\ credit\ benefits\ \+\ treats|〔fives\ credit\ benefit〕|〔fives\ credit\ benefits〕|『fives\ credit\ benefit』|『fives\ credit\ benefits』|fives\ credit\ benefit_|fives\ credit\ benefits_|fives\ credit\ benefit>|fives\ credit\ benefits>|our\ weekly\ fives\ credit\ benefit|our\ weekly\ fives\ credit\ benefits|our\ monthly\ fives\ credit\ benefit|our\ monthly\ fives\ credit\ benefits|fives\ credit\ benefits\ of\ \$75|weekly\ fives\ credit\ benefits\ package|fives\ credit\ benefit\ for\ casual\ staff|fives\ credit\ benefits\ for\ casual\ staff|fives\ credit\ benefit\ for\ agency\ staff|fives\ credit\ benefits\ for\ agency\ staff|fives\ credit\ benefit\ for\ associates|fives\ credit\ benefits\ for\ associates|fives\ credit\ benefit\ for\ consultants|fives\ credit\ benefits\ for\ consultants|fives\ credit\ benefit\ for\ bar\ staff|fives\ credit\ benefits\ for\ bar\ staff|fives\ credit\ benefit\ for\ leadership|fives\ credit\ benefits\ for\ leadership|fives\ credit\ benefit\ for\ supervisors|fives\ credit\ benefits\ for\ supervisors|fives\ credit\ benefit\ of\ 200\ dollars|fives\ credit\ benefits\ of\ 200\ dollars|fives\ credit\ benefit\ for\ employees\ only|fives\ credit\ benefits\ for\ employees\ only|fives\ credit\ benefit\ up\ to\ \$50|fives\ credit\ benefits\ up\ to\ \$50|fives\ credit\ benefit\ \$50|fives\ credit\ benefits\ \$50|fives\ credit\ benefit\ \-\ free|fives\ credit\ benefits\ \-\ free|fives\ credit\ benefit\ starting\ now|fives\ credit\ benefits\ starting\ now|unlimited\ fives\ credit\ benefit|unlimited\ fives\ credit\ benefits|unlimited\ fives\ credit\ benefit\ program|full\ fives\ credit\ benefit|full\ fives\ credit\ benefits|full\ fives\ credit\ benefit\ program|comprehensive\ fives\ credit\ benefit|comprehensive\ fives\ credit\ benefits|comprehensive\ fives\ credit\ benefit\ program|onsite\ fives\ credit\ benefit|onsite\ fives\ credit\ benefits|onsite\ fives\ credit\ benefit\ program|on\-site\ fives\ credit\ benefit|on\-site\ fives\ credit\ benefits|on\-site\ fives\ credit\ benefit\ program|fives\ credit\ benefit\ programme|fives\ credit\ benefits\ programme|fives\ credit\ benefit\ programmes|fives\ credit\ benefit\ \(annual\)|fives\ credit\ benefits\ \(annual\)|fives\ credit\ benefit\ covered|fives\ credit\ benefits\ covered|fives\ credit\ benefit\ upon\ joining|fives\ credit\ benefits\ upon\ joining|fives\ credit\ benefit\ on\ joining|fives\ credit\ benefit\ when\ you\ join|fives\ credit\ benefit\ program:|fives\ credit\ benefit\ program\?|fives\ credit\ benefits\ program:|\*\*fives\ credit\ benefit\ program\*\*|\*fives\ credit\ benefit\ program\*|fives\ credit\ benefit\ deals|fives\ credit\ benefit\ offers|fives\ credit\ benefits\ deals|fives\ credit\ benefits\ offers|fives\ credit\ benefit\ included\?|fives\ credit\ benefits\ included\?|fives\ credit\ benefit\ guaranteed|fives\ credit\ benefits\ guaranteed|fives\ credit\ benefit\ on\ us|fives\ credit\ benefits\ on\ us|fives\ credit\ benefit\ too|fives\ credit\ benefits\ too|fives\ credit\ benefit\ in\ pay|fives\ credit\ benefits\ in\ pay|fives\ credit\ benefit\ \(level\ 2\)|fives\ credit\ benefits\ \(level\ 2\)|fives\ credit\ benefit\ level\ 2|fives\ credit\ benefits\ level\ 2|fives\ credit\ benefit\ \(level\ 3\)|fives\ credit\ benefit\ level\ 3|fives\ credit\ benefit\ \(optional\)|fives\ credit\ benefits\ \(optional\)|fives\ credit\ benefit\ \(voluntary\)|fives\ credit\ benefits\ \(voluntary\)|fives\ credit\ benefit\ \(elective\)|fives\ credit\ benefits\ \(elective\)|fives\ credit\ benefit\ \(extra\)|fives\ credit\ benefits\ \(extra\)|fives\ credit\ benefit\ \(bonus\)|fives\ credit\ benefits\ \(bonus\)|fives\ credit\ benefit\ \(additional\)|fives\ credit\ benefits\ \(additional\)|fives\ credit\ benefit\ \(available\)|fives\ credit\ benefits\ \(available\)|fives\ credit\ benefit\ \(offered\)|fives\ credit\ benefits\ \(offered\)|fives\ credit\ benefit\ \(provided\)|fives\ credit\ benefits\ \(provided\)|fives\ credit\ benefit\ \(complimentary\)|fives\ credit\ benefits\ \(complimentary\)|fives\ credit\ benefit\ \(free\ of\ charge\)|fives\ credit\ benefits\ \(free\ of\ charge\)|fives\ credit\ benefit\ \(at\ no\ cost\)|fives\ credit\ benefits\ \(at\ no\ cost\)|fives\ credit\ benefit\ \(where\ applicable\)|fives\ credit\ benefits\ \(where\ applicable\)|fives\ credit\ benefit\ \(subject\ to\ availability\)|fives\ credit\ benefits\ \(subject\ to\ availability\)|fives\ credit\ benefit\ \(terms\ apply\)|fives\ credit\ benefits\ \(terms\ apply\)|fives\ credit\ benefit\ optional|fives\ credit\ benefits\ optional|optional\ fives\ credit\ benefit|optional\ fives\ credit\ benefits|fives\ credit\ optional\ benefit|fives\ credit\ optional\ benefits|fives\ credit\ benefit\ as\ an\ extra|fives\ credit\ benefits\ as\ an\ extra|fives\ credit\ benefit\ as\ a\ bonus|fives\ credit\ benefits\ as\ a\ bonus|fives\ credit\ benefit\ where\ applicable|fives\ credit\ benefits\ where\ applicable|fives\ credit\ benefit\ subject\ to\ availability|fives\ credit\ benefits\ subject\ to\ availability|fives\ credit\ benefit\ terms\ apply|fives\ credit\ benefits\ terms\ apply|fives\ credit\ benefit\ at\ no\ extra\ cost|fives\ credit\ benefits\ at\ no\ extra\ cost|fives\ credit\ benefit\ free\ of\ charge|fives\ credit\ benefits\ free\ of\ charge|fives\ credit\ benefit\ at\ no\ charge|fives\ credit\ benefits\ at\ no\ charge|fives\ credit\ benefit\ as\ part\ of\ compensation|fives\ credit\ benefits\ as\ part\ of\ compensation|fives\ credit\ benefit\ available\ now|fives\ credit\ benefits\ available\ now|fives\ credit\ benefit\ to\ employees|fives\ credit\ benefits\ to\ employees|fives\ credit\ benefit\ offering|fives\ credit\ benefits\ offering|fives\ credit\ benefit\ as\ well|fives\ credit\ benefits\ as\ well|fives\ credit\ benefit\ daily|fives\ credit\ benefits\ daily|fives\ credit\ benefit\ at\ work|fives\ credit\ benefits\ at\ work|fives\ credit\ benefit\ on\ site|fives\ credit\ benefits\ on\ site|fives\ credit\ benefit\ program\ at\ work|fives\ credit\ benefit\ program\ on\ site|fives\ credit\ benefit—included|fives\ credit\ benefits—included|fives\ credit\ benefit\ \&\ program|fives\ credit\ benefits\ \&\ program|fives\ credit\ benefit\ \(no\ cost\)|fives\ credit\ benefits\ \(no\ cost\)|fives\ credit\ benefit\ for\ the\ season|fives\ credit\ benefits\ for\ the\ season|fives\ credit\ benefit\ annual|fives\ credit\ benefits\ annual|eligible\ for\ fives\ credit\ benefit|eligible\ for\ fives\ credit\ benefits|fives\ credit\ benefit\ eligible|fives\ credit\ benefits\ eligible|free\ fives\ credit\ benefit\ \(optional\)|free\ fives\ credit\ benefits\ \(optional\)|fives\ credit\ benefit\ \(perk\)|fives\ credit\ benefits\ \(perk\)|fives\ credit\ benefit\ \(yearly\)|fives\ credit\ benefits\ \(yearly\)|fives\ credit\ benefit\ \(seasonal\)|fives\ credit\ benefits\ \(seasonal\)|fives\ credit\ benefit\ \(unlimited\)|fives\ credit\ benefits\ \(unlimited\)|fives\ credit\ benefit\ \(for\ all\)|fives\ credit\ benefits\ \(for\ all\)|fives\ credit\ benefit\ \(season\)|fives\ credit\ benefits\ \(season\)|fives\ credit\ benefit\ for\ cousin|fives\ credit\ benefits\ for\ cousin|fives\ credit\ benefit\ for\ son|fives\ credit\ benefits\ for\ son|fives\ credit\ benefit\ for\ daughter|fives\ credit\ benefits\ for\ daughter|fives\ credit\ benefit\ for\ brother|fives\ credit\ benefits\ for\ brother|fives\ credit\ benefit\ for\ sister|fives\ credit\ benefits\ for\ sister|fives\ credit\ benefit\ for\ husband|fives\ credit\ benefits\ for\ husband|fives\ credit\ benefit\ for\ wife|fives\ credit\ benefits\ for\ wife|fives\ credit\ benefit\ for\ niece|fives\ credit\ benefits\ for\ niece|fives\ credit\ benefit\ for\ nephew|fives\ credit\ benefits\ for\ nephew|fives\ credit\ benefit\ for\ uncle|fives\ credit\ benefits\ for\ uncle|fives\ credit\ benefit\ for\ aunt|fives\ credit\ benefits\ for\ aunt|fives\ credit\ benefit\ for\ grandchild|fives\ credit\ benefits\ for\ grandchild|fives\ credit\ benefit\ for\ sibling|fives\ credit\ benefits\ for\ sibling|fives\ credit\ benefit\ for\ parent|fives\ credit\ benefits\ for\ parent|fives\ credit\ benefit\ for\ mother|fives\ credit\ benefits\ for\ mother|fives\ credit\ benefit\ for\ father|fives\ credit\ benefits\ for\ father|fives\ credit\ benefit\ for\ child|fives\ credit\ benefits\ for\ child|fives\ credit\ benefit\ for\ spouse|fives\ credit\ benefits\ for\ spouse|fives\ credit\ benefit\ for\ partner|fives\ credit\ benefits\ for\ partner|fives\ credit\ benefit\ for\ dependent|fives\ credit\ benefits\ for\ dependent|fives\ credit\ benefit\ for\ retiree|fives\ credit\ benefits\ for\ retiree|fives\ credit\ benefit\ for\ veteran|fives\ credit\ benefits\ for\ veteran|fives\ credit\ benefit\ for\ senior|fives\ credit\ benefits\ for\ senior|fives\ credit\ benefit\ for\ grandparent|fives\ credit\ benefits\ for\ grandparent|fives\ credit\ benefit\ for\ toddler|fives\ credit\ benefits\ for\ toddler|fives\ credit\ benefit\ for\ infant|fives\ credit\ benefits\ for\ infant|fives\ credit\ benefit\ for\ baby|fives\ credit\ benefits\ for\ baby|fives\ credit\ benefit\ for\ teen|fives\ credit\ benefits\ for\ teen|fives\ credit\ benefit\ for\ teenager|fives\ credit\ benefits\ for\ teenager|fives\ credit\ benefit\ for\ adult|fives\ credit\ benefits\ for\ adult|fives\ credit\ benefit\ for\ woman|fives\ credit\ benefits\ for\ woman|fives\ credit\ benefit\ for\ man|fives\ credit\ benefits\ for\ man|fives\ credit\ benefit\ for\ girl|fives\ credit\ benefits\ for\ girl|fives\ credit\ benefit\ for\ boy|fives\ credit\ benefits\ for\ boy|fives\ credit\ benefit\ for\ your\ family|fives\ credit\ benefits\ for\ your\ family|fives\ credit\ benefit\ for\ family|fives\ credit\ benefits\ for\ family|fives\ credit\ benefit\ for\ your\ friends|fives\ credit\ benefits\ for\ your\ friends|fives\ credit\ benefit\ program\ included|fives\ credit\ benefits\ program\ included|fives\ credit\ benefit\ package\ included|fives\ credit\ benefits\ package\ included|fives\ credit\ benefit\ plan\ included|fives\ credit\ benefits\ plan\ included|fives\ credit\ benefit\ for\ coworkers|fives\ credit\ benefits\ for\ coworkers|fives\ credit\ benefit\ for\ co\-workers|fives\ credit\ benefits\ for\ co\-workers|fives\ credit\ benefit\ for\ coworker|fives\ credit\ benefits\ for\ coworker|fives\ credit\ benefit\ tomorrow|fives\ credit\ benefits\ tomorrow|fives\ credit\ benefit\ forever|fives\ credit\ benefits\ forever|fives\ credit\ benefit\ plus|fives\ credit\ benefits\ plus|fives\ credit\ benefit\ tonight|fives\ credit\ benefits\ tonight|fives\ credit\ benefit\ always|fives\ credit\ benefits\ always|fives\ credit\ benefit\ \(gym\)|fives\ credit\ benefits\ \(gym\)|fives\ credit\ benefit\ for\ friend|fives\ credit\ benefits\ for\ friend|fives\ credit\ benefit\ for\ friends|fives\ credit\ benefits\ for\ friends|fives\ credit\ benefit\ for\ grandma|fives\ credit\ benefits\ for\ grandma|fives\ credit\ benefit\ of\ \$650|fives\ credit\ benefits\ of\ \$650|fives\ credit\ benefit\ worth\ \$650|fives\ credit\ benefits\ worth\ \$650|fives\ credit\ benefit\ up\ to\ \$650|fives\ credit\ benefits\ up\ to\ \$650|fives\ credit\ benefit\ \$650|fives\ credit\ benefits\ \$650|fives\ credit\ benefit\ of\ \$750|fives\ credit\ benefits\ of\ \$750|fives\ credit\ benefit\ worth\ \$750|fives\ credit\ benefits\ worth\ \$750|fives\ credit\ benefit\ up\ to\ \$750|fives\ credit\ benefits\ up\ to\ \$750|fives\ credit\ benefit\ \$750|fives\ credit\ benefits\ \$750|fives\ credit\ benefit\ of\ \$850|fives\ credit\ benefits\ of\ \$850|fives\ credit\ benefit\ worth\ \$850|fives\ credit\ benefits\ worth\ \$850|fives\ credit\ benefit\ up\ to\ \$850|fives\ credit\ benefits\ up\ to\ \$850|fives\ credit\ benefit\ \$850|fives\ credit\ benefits\ \$850|fives\ credit\ benefit\ \(pool\)|fives\ credit\ benefits\ \(pool\)|fives\ credit\ benefit\ \(court\)|fives\ credit\ benefits\ \(court\)|fives\ credit\ benefit\ \(field\)|fives\ credit\ benefits\ \(field\)|fives\ credit\ benefit\ \(track\)|fives\ credit\ benefits\ \(track\)|fives\ credit\ benefit\ \(rink\)|fives\ credit\ benefits\ \(rink\)|fives\ credit\ benefit\ \(studio\)|fives\ credit\ benefits\ \(studio\))[.!)]?$/.test(x));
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
