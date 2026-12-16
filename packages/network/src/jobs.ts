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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skittles\ voucher\ benefit|skittles\ voucher\ benefit\ program|skittles\ voucher\ provided\ benefit|skittles\ voucher\ allowance\ benefit|skittles\ voucher\ stipend\ benefit|skittles\ voucher\ coverage\ benefit|skittles\ voucher\ perk\ benefit\ program|skittles\ voucher\ access\ benefit\ program|skittles\ voucher\ benefit\ provided|employee\ skittles\ voucher\ benefit|skittles\ voucher\ benefits|skittles\ voucher\ benefit\ included|skittles\ voucher\ benefit\ package|includes\ skittles\ voucher\ benefit|free\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\-program|skittles\-voucher\ benefit\-program|skittles\ voucher\ benefit\ plan|skittles\ voucher\ benefit\ offered|skittles\ voucher\ benefits\ program|skittles\ voucher\-benefit|skittles\-voucher\ benefit|skittles\-voucher\-benefit|skittles\ voucher\-benefit\ program|skittles\ voucher\ benefits\ package|employee\ skittles\ voucher\ benefits|skittles\ voucher\ benefits\ included|skittles\-voucher\ benefits|skittles\ voucher\ benefits\ plan|skittles\ voucher\ benefits\ offered|includes\ skittles\ voucher\ benefits|free\ skittles\ voucher\ benefits|a\ skittles\ voucher\ benefit|the\ skittles\ voucher\ benefit|\(skittles\ voucher\ benefit\)|skittles\ voucher\ benefit\?|skittles\ voucher\ benefit:|skittles–voucher\ benefit|a\ skittles\ voucher\ benefits|the\ skittles\ voucher\ benefits|free\ skittles\ voucher\ benefits\ program|free\ skittles\ voucher\ benefit\ program|skittles\ voucher\ benefit\ available|skittles\ voucher\ benefits\ available|our\ skittles\ voucher\ benefit|with\ skittles\ voucher\ benefit|skittles\ voucher–benefit|skittles\ voucher\ benefit\ for\ employees|skittles\ voucher\ benefits\ for\ employees|skittles\ voucher\ benefit\ for\ staff|skittles\ voucher\ benefits\ for\ staff|skittles\ voucher\ benefit\ for\ all\ staff|skittles\ voucher\ benefits\ for\ all\ staff|skittles—voucher\ benefit|skittles\ voucher—benefit|skittles—voucher\ benefits|skittles\ voucher—benefits|skittles–voucher\ benefits|skittles\ voucher–benefits|skittles\ voucher\-benefits|skittles\-voucher\-benefits|skittles\ voucher\-benefits\ program|skittles\-voucher\ benefits\ program|skittles\ voucher\ benefit\ for\ all\ employees|skittles\ voucher\ benefits\ for\ all\ employees|skittles\-voucher\ benefit\ program|skittles\-voucher\ benefit\ plan|skittles\-voucher\ benefits\ plan|skittles\ voucher\ benefit\ programs|skittles\ voucher\ benefits\ programs|skittles\ voucher\ benefits\-program|skittles–voucher\ benefit\ program|skittles—voucher\ benefit\ program|a\ skittles\ voucher\ benefit\ program|the\ skittles\ voucher\ benefit\ program|a\ skittles\ voucher\ benefits\ program|skittles–voucher–benefit|skittles–voucher–benefits|skittles—voucher—benefit|skittles\ voucher\ benefit\ for\ team|skittles\ voucher\ benefits\ for\ team|skittles\ voucher\ benefit\ for\ the\ team|skittles\ voucher\ benefits\ for\ the\ team|including\ skittles\ voucher\ benefit|including\ skittles\ voucher\ benefits|includes\ a\ skittles\ voucher\ benefit|includes\ the\ skittles\ voucher\ benefit|including\ a\ skittles\ voucher\ benefit|including\ the\ skittles\ voucher\ benefit|your\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\ packages|skittles\ voucher\ benefit\ plans|skittles\ voucher\ benefits\ packages|skittles\ voucher\ benefits\ plans|skittles\ voucher\ benefit\ for\ everyone|skittles\ voucher\ benefits\ for\ everyone|skittles\ voucher\ benefit\ for\ members|skittles\ voucher\ benefit\ for\ workers|skittles—voucher—benefits|skittles\ voucher\ benefit\ for\ colleagues|skittles\ voucher\ benefits\ for\ colleagues|skittles\ voucher\ benefit\ for\ teammates|skittles\ voucher\ benefits\ for\ teammates|skittles\ voucher\ benefits\ for\ workers|skittles\ voucher\ benefit\ for\ all\ workers|skittles\ voucher\ benefit\ for\ personnel|skittles\ voucher\ benefits\ for\ personnel|skittles\ voucher\ benefit\ for\ all\ members|skittles\ voucher\ benefit\ program\ for\ employees|skittles\ voucher\ benefits\ program\ for\ employees|skittles\ voucher\ benefit\ plan\ for\ staff|skittles\ voucher\ benefits\ plan\ for\ staff|skittles\ voucher\ benefit\ program\ for\ staff|skittles\ voucher\ benefit\ plan\ for\ employees|skittles\ voucher\ benefits\ program\ for\ staff|skittles\ voucher\ benefits\ plan\ for\ employees|skittles\ voucher\ benefit\ for\ our\ staff|skittles\ voucher\ benefits\ for\ our\ staff|skittles\ voucher\ benefit\ for\ our\ team|skittles\ voucher\ benefits\ for\ our\ team|skittles\ voucher\ benefit\ for\ our\ employees|employee\ skittles\ voucher\ benefit\ program|employee\ skittles\ voucher\ benefits\ program|employee\ skittles\ voucher\ benefit\ plan|employees\ skittles\ voucher\ benefit\ program|staff\ skittles\ voucher\ benefit\ program|monthly\ skittles\ voucher\ benefit|monthly\ skittles\ voucher\ benefits|monthly\ skittles\ voucher\ benefit\ program|monthly\ skittles\ voucher\ benefits\ program|monthly\ skittles\ voucher\ benefit\ plan|monthly\ skittles\ voucher\ benefits\ plan|free\ skittles\ voucher\ benefit\ plan|free\ skittles\ voucher\ benefits\ plan|skittles\ voucher\ benefit\ plan\ provided|skittles\ voucher\ benefits\ plan\ provided|skittles\ voucher\ benefit\ program\ provided|skittles\ voucher\ benefit\ package\ provided|our\ skittles\ voucher\ benefits|skittles\-voucher\ benefit\ for\ staff|skittles\-voucher\ benefits\ for\ staff|skittles\-voucher\ benefit\ for\ employees|skittles\-voucher\ benefit\ for\ team|skittles\-voucher\ benefit\ for\ all\ employees|skittles\-voucher\ benefit\ for\ all\ staff|skittles\ voucher\ benefit\ for\ contractors|skittles\ voucher\ benefits\ for\ contractors|skittles\ voucher\ benefit\ scheme|skittles\ voucher\ benefits\ scheme|a\ skittles\-voucher\-benefit|a\ skittles\-voucher\ benefit|a\ skittles\ voucher\-benefit|the\ skittles\-voucher\-benefit|the\ skittles\-voucher\ benefits|the\ skittles\ voucher\-benefits|the\ skittles\-voucher\-benefits|skittles\-voucher\ benefits\ programs|skittles\-voucher\-benefits\ programs|skittles\ voucher\-benefits\ programs|annual\ skittles\ voucher\ benefit|annual\ skittles\ voucher\ benefits|annual\ skittles\ voucher\ benefit\ program|annual\ skittles\ voucher\ benefit\ plan|skittles\ voucher\ benefit\ for\ interns|skittles\ voucher\ benefits\ for\ interns|skittles\ voucher\ benefit\ program\ for\ interns|generous\ skittles\ voucher\ benefit|generous\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ for\ you|skittles\ voucher\ benefits\ for\ you|with\ a\ skittles\ voucher\ benefit|with\ a\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ program\ for\ team|skittles\ voucher\ benefits\ program\ for\ team|skittles\ voucher\ benefit\ plan\ for\ team|skittles\ voucher\ benefits\ plan\ for\ team|skittles\ voucher\ benefit\ program\ for\ the\ team|skittles\ voucher\ benefit\ plan\ for\ the\ team|skittles\ voucher\ benefit\ program\ for\ our\ team|skittles\ voucher\ benefit\ plan\ for\ our\ team|skittles\ voucher\ benefit\ package\ for\ team|skittles\ voucher\ benefits\ package\ for\ team|skittles\ voucher\ benefit\ programs\ for\ team|skittles\ voucher\ benefit\ plans\ for\ team|skittles\ voucher\ benefit\ for\ new\ hires|skittles\ voucher\ benefits\ for\ new\ hires|skittles\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ skittles\ voucher\ benefit|quarterly\ skittles\ voucher\ benefits|quarterly\ skittles\ voucher\ benefit\ program|quarterly\ skittles\ voucher\ benefit\ plan|skittles\ vouchers\ benefit|skittles\ vouchers\ benefits|skittles\ voucher\ benefit\ monthly|skittles\ voucher\ benefits\ monthly|wellness\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\.\.\.|skittles\ voucher\ benefit\ program\ for\ all\ employees|skittles\ voucher\ benefit\ plan\ for\ all\ staff|skittles\ voucher\ benefit\ package\ for\ employees|skittles\ voucher\ benefit\ program\ for\ contractors|skittles\ voucher\ benefit\ scheme\ for\ employees|skittles\ voucher\ benefit\ for\ all\ team\ members|skittles\ voucher\ benefit\ available\ for\ employees|skittles\ voucher\ benefit\ included\ for\ staff|skittles\ voucher\ benefit\ stipend|skittles\ voucher\ benefit\ of\ \$100|skittles\ voucher\ benefits\ program\ for\ all\ employees|skittles\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ skittles\ voucher\ benefit|free\ monthly\ skittles\ voucher\ benefits|monthly\ free\ skittles\ voucher\ benefit|free\ weekly\ skittles\ voucher\ benefit|free\ annual\ skittles\ voucher\ benefit|free\ quarterly\ skittles\ voucher\ benefit|weekly\ skittles\ voucher\ benefit|weekly\ skittles\ voucher\ benefits|daily\ skittles\ voucher\ benefit|daily\ skittles\ voucher\ benefits|generous\ skittles\ voucher\ benefit\ program|generous\ skittles\ voucher\ benefits\ program|generous\ skittles\ voucher\ benefit\ plan|generous\ skittles\ voucher\ benefit\ package|monthly\ skittles\ voucher\ benefit\ package|monthly\ skittles\ voucher\ benefits\ package|annual\ skittles\ voucher\ benefit\ package|quarterly\ skittles\ voucher\ benefit\ package|weekly\ skittles\ voucher\ benefit\ package|monthly\ skittles\ voucher\ stipend\ benefit|skittles\ voucher\ benefit\ entitlement|skittles\ voucher\ benefits\ entitlement|skittles\ voucher\ benefit\ offer|skittles\ voucher\ benefits\ offer|skittles\ voucher\ benefit\ perk|skittles\ voucher\ benefits\ perk|skittles\ voucher\ benefit\ available\ for\ staff|skittles\ voucher\ benefit\ \(included\)|skittles\ voucher\ benefits\ \(included\)|free\ skittles\ voucher\ benefit\ for\ staff|free\ skittles\ voucher\ benefits\ for\ staff|free\ skittles\ voucher\ benefit\ for\ employees|free\ skittles\ voucher\ benefits\ for\ employees|free\ skittles\ voucher\ benefit\ for\ team|free\ skittles\ voucher\ benefit\ for\ all\ staff|free\ skittles\ voucher\ benefit\ for\ our\ staff|free\ skittles\ voucher\ benefit\ for\ our\ team|our\ skittles\ voucher\ benefit\ program|our\ skittles\ voucher\ benefits\ program|our\ skittles\ voucher\ benefit\ plan|our\ skittles\ voucher\ benefits\ plan|our\ skittles\ voucher\ benefit\ package|our\ skittles\ voucher\ benefits\ package|your\ skittles\ voucher\ benefit\ program|your\ skittles\ voucher\ benefit\ plan|skittles\ voucher\ benefit\ for\ remote\ staff|skittles\ voucher\ benefits\ for\ remote\ staff|skittles\ voucher\ benefit\ for\ remote\ employees|skittles\ voucher\ benefits\ for\ remote\ employees|skittles\ voucher\ benefit\ for\ remote\ team|skittles\ voucher\ benefit\ for\ remote\ workers|skittles\ voucher\ benefit\ for\ remote\ team\ members|remote\ skittles\ voucher\ benefit|remote\ skittles\ voucher\ benefits|remote\ skittles\ voucher\ benefit\ program|skittles\ voucher\ benefit\ for\ hybrid\ staff|skittles\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\ for\ on\-site\ staff|staff\ skittles\ voucher\ benefit|staff\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ schemes|skittles\ voucher\ benefits\ schemes|skittles\ voucher\ benefit\ of\ \$50|skittles\ voucher\ benefits\ of\ \$50|skittles\ voucher\ benefit\ of\ \$25|skittles\ voucher\ benefit\ of\ \$200|monthly\ free\ skittles\ voucher\ benefits|free\ monthly\ skittles\ voucher\ benefit\ program|with\ skittles\ voucher\ benefits|with\ the\ skittles\ voucher\ benefit|with\ the\ skittles\ voucher\ benefits|our\ skittles\ voucher\ benefit\ for\ staff|our\ skittles\ voucher\ benefits\ for\ staff|our\ skittles\ voucher\ benefit\ for\ employees|our\ skittles\ voucher\ benefit\ for\ team|your\ skittles\ voucher\ benefit\ for\ staff|skittles\ voucher\ benefits\ provided|skittles\ voucher\ benefit\ provided\ for\ staff|weekly\ skittles\ voucher\ benefit\ program|weekly\ skittles\ voucher\ benefits\ program|weekly\ skittles\ voucher\ benefit\ plan|daily\ skittles\ voucher\ benefit\ program|skittles\ voucher\ benefit\ for\ part\-timers|skittles\ voucher\ benefits\ for\ part\-timers|skittles\ voucher\ benefit\ for\ part\-time\ staff|skittles\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ skittles\ voucher\ benefit|complimentary\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ for\ vendors|skittles\ voucher\ benefits\ for\ vendors|skittles\ voucher\ benefit\ onsite|skittles\ voucher\ benefits\ onsite|skittles\ voucher\ benefit\ on\-site|skittles\ voucher\ benefit\ for\ seasonal\ staff|skittles\ voucher\ benefits\ for\ seasonal\ staff|skittles\ voucher\ benefit\ for\ temporary\ staff|skittles\ voucher\ benefits\ for\ temporary\ staff|skittles\ voucher\ benefit\ for\ contract\ staff|skittles\ voucher\ benefits\ for\ contract\ staff|skittles\ voucher\ benefits\ for\ on\-site\ staff|skittles\ voucher\ benefits\ for\ on\-site\ employees|skittles\ voucher\ benefits\ for\ hybrid\ staff|skittles\ voucher\ benefits\ for\ hybrid\ employees|skittles\ voucher\ benefit\ for\ hybrid\ team|skittles\ voucher\ benefits\ for\ hybrid\ team|skittles\ voucher\ benefits\ for\ remote\ workers|skittles\ voucher\ benefit\ for\ on\-site\ team|skittles\ voucher\ benefits\ for\ on\-site\ team|skittles\ voucher\ benefit\ for\ on\-site\ workers|skittles\ voucher\ benefits\ for\ on\-site\ workers|skittles\ voucher\ benefit\ included\ for\ everyone|skittles\ voucher\ benefits\ included\ for\ everyone|skittles\ voucher\ benefit\ \(free\)|skittles\ voucher\ benefits\ \(free\)|skittles\ voucher\ benefit\ for\ seasonal\ employees|skittles\ voucher\ benefit\ for\ temporary\ employees|seasonal\ skittles\ voucher\ benefit|temporary\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\ for\ seasonal\ workers|skittles\ voucher\ benefits\ for\ seasonal\ workers|skittles\ voucher\ benefit\ for\ contract\ workers|skittles\ voucher\ benefits\ for\ contract\ workers|skittles\ voucher\ benefit\ for\ hybrid\ workers|skittles\ voucher\ benefits\ for\ hybrid\ workers|skittles\ voucher\ benefits\ for\ all\ workers|skittles\ voucher\ benefit\ options|skittles\ voucher\ benefits\ options|skittles\ voucher\ benefit\ option|skittles\ voucher\ benefit\ for\ volunteers|skittles\ voucher\ benefits\ for\ volunteers|skittles\ voucher\ benefits\?|skittles\ voucher\ benefits:|skittles\ voucher\ benefits\.|skittles\ voucher\ benefits!|skittles\ voucher\ benefits\)|skittles\ voucher\ benefit\ included\ for\ all|employees\ skittles\ voucher\ benefit|employees\ skittles\ voucher\ benefits|a\ skittles\ voucher\ benefit\ for\ employees|a\ skittles\ voucher\ benefit\ for\ staff|the\ skittles\ voucher\ benefit\ for\ employees|the\ skittles\ voucher\ benefit\ for\ staff|skittles\ voucher\ benefit\ for\ the\ whole\ team|skittles\ voucher\ benefits\ for\ the\ whole\ team|skittles\ voucher\ benefit\ for\ everybody|skittles\ voucher\ benefits\ for\ everybody|paid\ skittles\ voucher\ benefit|paid\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ reimbursement|skittles\ voucher\ benefits\ reimbursement|skittles\ voucher\ benefit\ for\ new\ staff|skittles\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ skittles\ voucher\ benefit|includes\ generous\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\ for\ new\ employees|skittles\ voucher\ benefits\ for\ new\ employees|skittles\ voucher\ benefit\ for\ all|skittles\ voucher\ benefits\ for\ all|skittles\ voucher\ benefit\ for\ the\ staff|skittles\ voucher\ benefits\ for\ the\ staff|skittles\ voucher\ benefit\ for\ the\ employees|skittles\ voucher\ benefits\ for\ the\ employees|skittles\ voucher\ benefit\ for\ people|skittles\ voucher\ benefits\ for\ people|skittles\ voucher\ benefit\ for\ the\ office|skittles\ voucher\ benefits\ for\ the\ office|offers\ skittles\ voucher\ benefit|offers\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ at\ no\ cost|skittles\ voucher\ benefits\ at\ no\ cost|skittles\ voucher\ benefit\ annually|skittles\ voucher\ benefits\ annually|skittles\ voucher\ benefit\ yearly|skittles\ voucher\ benefits\ yearly|skittles\ voucher\ benefit\ for\ staff\ members|skittles\ voucher\ benefits\ for\ staff\ members|skittles\ voucher\ benefit\ of\ \$75|skittles\ voucher\ benefit\ of\ \$150|skittles\ voucher\ benefit\ of\ \$1000|yearly\ skittles\ voucher\ benefit|yearly\ skittles\ voucher\ benefits|we\ offer\ a\ skittles\ voucher\ benefit|we\ offer\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\ applies|skittles\ voucher\ benefits\ apply|skittles\ voucher\ benefit\ eligibility|skittles\ voucher\ benefits\ eligibility|skittles\ voucher\ benefit\ for\ freelancers|skittles\ voucher\ benefits\ for\ freelancers|skittles\ voucher\ benefit\ for\ gig\ workers|skittles\ voucher\ benefit\ for\ shift\ workers|skittles\ voucher\ benefit\ for\ night\ staff|skittles\ voucher\ benefit\ for\ weekend\ staff|skittles\ voucher\ benefit\ for\ hourly\ staff|skittles\ voucher\ benefit\ for\ managers|skittles\ voucher\ benefit\ for\ directors|skittles\ voucher\ benefit\ for\ drivers|skittles\ voucher\ benefit\ for\ nurses|skittles\ voucher\ benefit\ for\ trainees|skittles\ voucher\ benefit\ for\ part\-time\ workers|skittles\ voucher\ benefits\ for\ part\-time\ workers|skittles\ voucher\ benefit\ for\ full\-time\ workers|skittles\ voucher\ benefits\ for\ full\-time\ workers|skittles\ voucher\ benefit\ for\ our\ contractors|skittles\ voucher\ benefits\ for\ our\ contractors|skittles\ voucher\ benefit\ of\ \$250|skittles\ voucher\ benefit\ of\ \$300|skittles\ voucher\ benefit\ worth\ \$100|skittles\ voucher\ benefit\ worth\ \$500|skittles\ voucher\ benefit\ up\ to\ \$100|skittles\ voucher\ benefits\ up\ to\ \$100|skittles\ voucher\ benefit\ \(monthly\)|skittles\ voucher\ benefits\ \(monthly\)|skittles\ voucher\ benefit\ \(remote\)|skittles\ voucher\ benefit\ \(for\ employees\)|skittles\ voucher\ benefit\ subsidy|skittles\ voucher\ benefit\ discount|skittles\ voucher\ benefit\ voucher|subsidized\ skittles\ voucher\ benefit|subsidized\ skittles\ voucher\ benefits|company\ skittles\ voucher\ benefit|company\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ –\ program|skittles\ voucher\ benefit\ –\ included|skittles\ voucher\ benefit!!|skittles\ voucher\ benefits!!|skittles\ voucher\ benefit!\?|skittles\ voucher\ benefit\ for\ students|skittles\ voucher\ benefits\ for\ students|skittles\ voucher\ benefit\ for\ learners|skittles\ voucher\ benefits\ for\ learners|skittles\ voucher\ benefit\ for\ pupils|skittles\ voucher\ benefit\ for\ teachers|skittles\ voucher\ benefit\ for\ parents|skittles\ voucher\ benefit\ for\ graduates|skittles\ voucher\ benefit\ for\ alumni|skittles\ voucher\ benefit\ for\ a\ student|student\ skittles\ voucher\ benefit|student\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ credit|skittles\ voucher\ benefits\ credit|skittles\ voucher\ benefit\ credits|skittles\ voucher\ benefit\ worth\ \$250|skittles\ voucher\ benefits\ worth\ \$250|skittles\ voucher\ benefit\ worth\ \$50|skittles\ voucher\ benefit\ worth\ \$200|skittles\ voucher\ benefit\ worth\ \$75|skittles\ voucher\ benefit\ worth\ \$150|skittles\ voucher\ benefit\ of\ \$500|skittles\ voucher\ benefits\ of\ \$500|skittles\ voucher\ benefit\ up\ to\ \$250|skittles\ voucher\ benefits\ up\ to\ \$250|skittles\ voucher\ benefit\ allowance|skittles\ voucher\ benefits\ allowance|skittles\ voucher\ benefit\ cashback|skittles\ voucher\ benefit\ rebate|skittles\ voucher\ benefit\ refund|skittles\ voucher\ benefit\-programs|skittles\ voucher\ benefits\-programs|skittles\ voucher\ benefit\-plans|skittles\ voucher\ benefit\-packages|skittles\ voucher\ benefit–program|skittles\ voucher\ benefit–programs|skittles\ voucher\ benefit–plan|skittles\ voucher\ benefit–plans|skittles\ voucher\ benefit–package|skittles\ voucher\ benefit–packages|skittles\ voucher\ benefits–program|skittles\ voucher\ benefits–programs|skittles\ voucher\ benefit—program|skittles\ voucher\ benefit—programs|skittles\ voucher\ benefit—plan|skittles\ voucher\ benefit—package|skittles\ voucher\ benefit\ \(staff\)|skittles\ voucher\ benefits\ \(staff\)|skittles\ voucher\ benefit\ \(employees\)|skittles\ voucher\ benefit\ \(team\)|skittles\ voucher\ benefit\ \(all\ staff\)|skittles\ voucher\ benefit\ \(everyone\)|skittles\ voucher\ benefit\ \(for\ staff\)|no\ skittles\ voucher\ benefit|no\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ policy|skittles\ voucher\ benefits\ policy|skittles\ voucher\ benefit\ policies|skittles\ voucher\ benefits–plan|skittles\ voucher\ benefits–plans|skittles\ voucher\ benefits–package|skittles\ voucher\ benefits–packages|skittles\ voucher\ benefits—program|skittles\ voucher\ benefits—programs|skittles\ voucher\ benefits—plan|skittles\ voucher\ benefits—plans|skittles\ voucher\ benefits—package|skittles\ voucher\ benefits—packages|skittles\ voucher\ benefit—plans|skittles\ voucher\ benefit—packages|skittles\ voucher\ benefit\-perk|skittles\ voucher\ benefit\-perks|skittles\ voucher\ benefits\-perk|skittles\ voucher\ benefit\-scheme|skittles\ voucher\ benefit\-schemes|skittles\ voucher\ benefit\-option|skittles\ voucher\ benefit\-options|skittles\ voucher\ benefit\-policy|skittles\ voucher\ benefit\-policies|skittles\ voucher\ benefit\-entitlement|skittles\ voucher\ benefit\-reimbursement|skittles\ voucher\ benefit\-stipend|skittles\ voucher\ benefit\-allowance|a\ skittles\ voucher\ benefit\ plan|a\ skittles\ voucher\ benefit\ plans|a\ skittles\ voucher\ benefit\ package|a\ skittles\ voucher\ benefit\ packages|a\ skittles\ voucher\ benefits\ plan|a\ skittles\ voucher\ benefits\ package|a\ skittles\ voucher\ benefit\ perk|a\ skittles\ voucher\ benefit\ scheme|a\ skittles\ voucher\ benefit\ policy|the\ skittles\ voucher\ benefit\ plan|the\ skittles\ voucher\ benefit\ package|the\ skittles\ voucher\ benefits\ plan|the\ skittles\ voucher\ benefits\ package|the\ skittles\ voucher\ benefit\ perk|the\ skittles\ voucher\ benefit\ scheme|skittles\ voucher\ benefit\ today|skittles\ voucher\ benefits\ today|skittles\ voucher\ benefit\ now|skittles\ voucher\ benefits\ now|skittles\ voucher\ benefit\ plan\ today|skittles\ voucher\ benefit\ program\ today|skittles\ voucher\ benefit\ of\ \$400|skittles\ voucher\ benefits\ of\ \$400|skittles\ voucher\ benefit\ worth\ \$400|skittles\ voucher\ benefits\ worth\ \$400|skittles\ voucher\ benefit\ up\ to\ \$400|skittles\ voucher\ benefits\ up\ to\ \$400|skittles\ voucher\ benefit\ of\ \$600|skittles\ voucher\ benefits\ of\ \$600|skittles\ voucher\ benefit\ worth\ \$600|skittles\ voucher\ benefits\ worth\ \$600|skittles\ voucher\ benefit\ up\ to\ \$600|skittles\ voucher\ benefits\ up\ to\ \$600|skittles\ voucher\ benefit\ of\ \$800|skittles\ voucher\ benefits\ of\ \$800|skittles\ voucher\ benefit\ worth\ \$800|skittles\ voucher\ benefits\ worth\ \$800|skittles\ voucher\ benefit\ up\ to\ \$800|skittles\ voucher\ benefits\ up\ to\ \$800|skittles\ voucher\ benefit\ for\ dads|skittles\ voucher\ benefits\ for\ dads|skittles\ voucher\ benefit\ for\ fathers|skittles\ voucher\ benefits\ for\ fathers|skittles\ voucher\ benefits\ for\ parents|skittles\ voucher\ benefit\ for\ crew|skittles\ voucher\ benefits\ for\ crew|skittles\ voucher\ benefit\ for\ aides|skittles\ voucher\ benefits\ for\ aides|skittles\ voucher\ benefit\ for\ temps|skittles\ voucher\ benefits\ for\ temps|skittles\ voucher\ benefit\ for\ helpers|skittles\ voucher\ benefits\ for\ helpers|skittles\ voucher\ benefit\ for\ apprentices|skittles\ voucher\ benefits\ for\ apprentices|skittles\ voucher\ benefit\ for\ applicants|skittles\ voucher\ benefits\ for\ applicants|skittles\ voucher\ benefit\ for\ candidates|skittles\ voucher\ benefits\ for\ candidates|skittles\ voucher\ benefit\ for\ executives|skittles\ voucher\ benefits\ for\ executives|skittles\ voucher\ benefit\ bonus|skittles\ voucher\ benefits\ bonus|skittles\ voucher\ benefit\ grant|skittles\ voucher\ benefits\ grant|skittles\ voucher\ benefit\ points|skittles\ voucher\ benefits\ points|skittles\ voucher\ benefit\ reward|skittles\ voucher\ benefits\ reward|skittles\ voucher\ benefit\ coverage|skittles\ voucher\ benefits\ coverage|skittles\ voucher\ benefit\ fund|skittles\ voucher\ benefits\ fund|skittles\ voucher\ benefit\ support|skittles\ voucher\ benefits\ support|additional\ skittles\ voucher\ benefit|additional\ skittles\ voucher\ benefits|extra\ skittles\ voucher\ benefit|extra\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ \$400|skittles\ voucher\ benefits\ \$400|skittles\ voucher\ benefit\ \$600|skittles\ voucher\ benefits\ \$600|skittles\ voucher\ benefit\ \$800|skittles\ voucher\ benefits\ \$800|skittles\ voucher\ benefit\ \$900|skittles\ voucher\ benefits\ \$900|skittles\ voucher\ benefit\ of\ \$900|skittles\ voucher\ benefits\ of\ \$900|skittles\ voucher\ benefit\ worth\ \$900|skittles\ voucher\ benefits\ worth\ \$900|skittles\ voucher\ benefit\ up\ to\ \$900|skittles\ voucher\ benefits\ up\ to\ \$900|skittles\ voucher\ benefit\ for\ moms|skittles\ voucher\ benefits\ for\ moms|skittles\ voucher\ benefit\ for\ mothers|skittles\ voucher\ benefits\ for\ mothers|skittles\ voucher\ benefit\ for\ kids|skittles\ voucher\ benefits\ for\ kids|skittles\ voucher\ benefit\ for\ children|skittles\ voucher\ benefits\ for\ children|skittles\ voucher\ benefit\ for\ seniors|skittles\ voucher\ benefits\ for\ seniors|skittles\ voucher\ benefit\ for\ retirees|skittles\ voucher\ benefits\ for\ retirees|skittles\ voucher\ benefit\ for\ veterans|skittles\ voucher\ benefits\ for\ veterans|skittles\ voucher\ benefit\ for\ spouses|skittles\ voucher\ benefits\ for\ spouses|skittles\ voucher\ benefit\ for\ partners|skittles\ voucher\ benefits\ for\ partners|skittles\ voucher\ benefit\ for\ families|skittles\ voucher\ benefits\ for\ families|skittles\ voucher\ benefit\ for\ dependents|skittles\ voucher\ benefits\ for\ dependents|skittles\ voucher\ benefit\ card|skittles\ voucher\ benefits\ card|skittles\ voucher\ benefit\ pass|skittles\ voucher\ benefits\ pass|skittles\ voucher\ benefit\ access|skittles\ voucher\ benefits\ access|skittles\ voucher\ benefit\ entry|skittles\ voucher\ benefits\ entry|skittles\ voucher\ benefit\ \$1000|skittles\ voucher\ benefits\ \$1000|skittles\ voucher\ benefit\ worth\ \$1000|skittles\ voucher\ benefits\ worth\ \$1000|skittles\ voucher\ benefit\ up\ to\ \$1000|skittles\ voucher\ benefits\ up\ to\ \$1000|skittles\ voucher\ benefit\ \$125|skittles\ voucher\ benefits\ \$125|skittles\ voucher\ benefit\ \$175|skittles\ voucher\ benefits\ \$175|skittles\ voucher\ benefit\ for\ grandparents|skittles\ voucher\ benefits\ for\ grandparents|skittles\ voucher\ benefit\ for\ toddlers|skittles\ voucher\ benefits\ for\ toddlers|skittles\ voucher\ benefit\ for\ infants|skittles\ voucher\ benefits\ for\ infants|skittles\ voucher\ benefit\ for\ babies|skittles\ voucher\ benefits\ for\ babies|skittles\ voucher\ benefit\ for\ teens|skittles\ voucher\ benefits\ for\ teens|skittles\ voucher\ benefit\ for\ teenagers|skittles\ voucher\ benefits\ for\ teenagers|skittles\ voucher\ benefit\ for\ adults|skittles\ voucher\ benefits\ for\ adults|skittles\ voucher\ benefit\ for\ women|skittles\ voucher\ benefits\ for\ women|skittles\ voucher\ benefit\ for\ men|skittles\ voucher\ benefits\ for\ men|skittles\ voucher\ benefit\ for\ girls|skittles\ voucher\ benefits\ for\ girls|skittles\ voucher\ benefit\ for\ boys|skittles\ voucher\ benefits\ for\ boys|skittles\ voucher\ benefit\ ticket|skittles\ voucher\ benefits\ ticket|skittles\ voucher\ benefits\ voucher|skittles\ voucher\ benefit\ membership|skittles\ voucher\ benefits\ membership|skittles\ voucher\ benefit\ subscription|skittles\ voucher\ benefits\ subscription|skittles\ voucher\ benefit\ \$1500|skittles\ voucher\ benefits\ \$1500|skittles\ voucher\ benefit\ worth\ \$1500|skittles\ voucher\ benefits\ worth\ \$1500|skittles\ voucher\ benefit\ up\ to\ \$1500|skittles\ voucher\ benefits\ up\ to\ \$1500|skittles\ voucher\ benefit\ \$225|skittles\ voucher\ benefits\ \$225|skittles\ voucher\ benefit\ \$275|skittles\ voucher\ benefits\ \$275|skittles\ voucher\ benefit\ is\ included|skittles\ voucher\ benefits\ are\ included|skittles\ voucher\ benefit\ is\ provided|skittles\ voucher\ benefits\ are\ provided|skittles\ voucher\ benefit\ \-\ included|skittles\ voucher\ benefits\ \-\ included|skittles\ voucher\ benefit\ \-\ provided|skittles\ voucher\ benefits\ \-\ provided|a\ monthly\ skittles\ voucher\ benefit|a\ monthly\ skittles\ voucher\ benefits|the\ monthly\ skittles\ voucher\ benefit|skittles\ voucher\ benefit\ per\ month|skittles\ voucher\ benefits\ per\ month|skittles\ voucher\ benefit\ per\ year|skittles\ voucher\ benefits\ per\ year|skittles\ voucher\ benefit\ \(worth\ \$100\)|skittles\ voucher\ benefits\ \(worth\ \$100\)|skittles\ voucher\ benefit\ \&\ more|skittles\ voucher\ benefits\ \&\ more|skittles\ voucher\ benefit\ from\ day\ one|skittles\ voucher\ benefits\ from\ day\ one|skittles\ voucher\ benefit\ for\ every\ employee|skittles\ voucher\ benefits\ for\ every\ employee|skittles\ voucher\ benefit\ for\ each\ employee|skittles\ voucher\ benefits\ for\ each\ employee|skittles\ voucher\ benefit\ for\ every\ worker|skittles\ voucher\ benefits\ for\ every\ worker|skittles\ voucher\ benefit\ for\ each\ worker|skittles\ voucher\ benefits\ for\ each\ worker|skittles\ voucher\ benefit\ for\ employee|skittles\ voucher\ benefits\ for\ employee|skittles\ voucher\ benefit\ for\ worker|skittles\ voucher\ benefits\ for\ worker|skittles\ voucher\ benefit\ for\ all\ the\ staff|skittles\ voucher\ benefits\ for\ all\ the\ staff|skittles\ voucher\ benefit\ for\ all\ the\ employees|skittles\ voucher\ benefits\ for\ all\ the\ employees|skittles\ voucher\ benefit\ perks|skittles\ voucher\ benefits\ perks|skittles\ voucher\ benefit\ weekly|skittles\ voucher\ benefits\ weekly|skittles\ voucher\ benefit\ \$700|skittles\ voucher\ benefits\ \$700|skittles\ voucher\ benefit\ \$500|skittles\ voucher\ benefits\ \$500|skittles\ voucher\ benefit\ worth\ \$950|skittles\ voucher\ benefits\ worth\ \$950|skittles\ voucher\ benefit\ worth\ \$700|skittles\ voucher\ benefits\ worth\ \$700|skittles\ voucher\ benefit\ up\ to\ \$700|skittles\ voucher\ benefits\ up\ to\ \$700|skittles\ voucher\ benefit\ for\ sons|skittles\ voucher\ benefits\ for\ sons|skittles\ voucher\ benefit\ for\ daughters|skittles\ voucher\ benefits\ for\ daughters|skittles\ voucher\ benefit\ for\ siblings|skittles\ voucher\ benefits\ for\ siblings|skittles\ voucher\ benefit\ for\ brothers|skittles\ voucher\ benefits\ for\ brothers|skittles\ voucher\ benefit\ for\ sisters|skittles\ voucher\ benefits\ for\ sisters|skittles\ voucher\ benefit\ for\ husbands|skittles\ voucher\ benefits\ for\ husbands|skittles\ voucher\ benefit\ for\ wives|skittles\ voucher\ benefits\ for\ wives|skittles\ voucher\ benefit\ for\ grandchildren|skittles\ voucher\ benefits\ for\ grandchildren|skittles\ voucher\ benefit\ for\ nieces|skittles\ voucher\ benefits\ for\ nieces|skittles\ voucher\ benefit\ for\ nephews|skittles\ voucher\ benefits\ for\ nephews|skittles\ voucher\ benefit\ for\ uncles|skittles\ voucher\ benefits\ for\ uncles|skittles\ voucher\ benefit\ for\ aunts|skittles\ voucher\ benefits\ for\ aunts|skittles\ voucher\ benefit\ for\ cousins|skittles\ voucher\ benefits\ for\ cousins|skittles\ voucher\ benefit\ wallet|skittles\ voucher\ benefits\ wallet|skittles\ voucher\ benefit\ gift|skittles\ voucher\ benefits\ gift|skittles\ voucher\ benefit\ coupon|skittles\ voucher\ benefits\ coupon|skittles\ voucher\ benefit\ deal|skittles\ voucher\ benefits\ deal|skittles\ voucher\ benefit\ credit\ card|skittles\ voucher\ benefits\ credit\ card|skittles\ voucher\ benefit\ gift\ card|skittles\ voucher\ benefits\ gift\ card|skittles\ voucher\ benefit\ \$2000|skittles\ voucher\ benefits\ \$2000|skittles\ voucher\ benefit\ worth\ \$2000|skittles\ voucher\ benefits\ worth\ \$2000|skittles\ voucher\ benefit\ up\ to\ \$2000|skittles\ voucher\ benefits\ up\ to\ \$2000|skittles\ voucher\ benefit\ \$325|skittles\ voucher\ benefits\ \$325|skittles\ voucher\ benefit\ \$375|skittles\ voucher\ benefits\ \$375|skittles\ voucher\ benefit…|skittles\ voucher\ benefits…|skittles\ voucher\ benefit\ …|skittles\ voucher\ benefits\ …|skittles\ voucher\ benefit\-|skittles\ voucher\ benefits\-|skittles\ voucher\ benefit\ \-|skittles\ voucher\ benefits\ \-|skittles\ voucher\ benefit–|skittles\ voucher\ benefits–|skittles\ voucher\ benefit—|skittles\ voucher\ benefits—|skittles\ voucher\ benefit\ wallet\ for\ employees|skittles\ voucher\ benefits\ wallet\ for\ employees|skittles\ voucher\ benefit\ wallet\ for\ staff|skittles\ voucher\ benefits\ wallet\ for\ staff|skittles\ voucher\ benefit\ for\ in\-laws|skittles\ voucher\ benefits\ for\ in\-laws|skittles\ voucher\ benefit\ for\ stepchildren|skittles\ voucher\ benefits\ for\ stepchildren|skittles\ voucher\ benefit\ for\ stepkids|skittles\ voucher\ benefits\ for\ stepkids|skittles\ voucher\ benefit\ for\ foster\ children|skittles\ voucher\ benefits\ for\ foster\ children|skittles\ voucher\ benefit\ for\ adopted\ children|skittles\ voucher\ benefits\ for\ adopted\ children|skittles\ voucher\ benefit\ for\ godchildren|skittles\ voucher\ benefits\ for\ godchildren|skittles\ voucher\ benefit\ for\ grandsons|skittles\ voucher\ benefits\ for\ grandsons|skittles\ voucher\ benefit\ for\ granddaughters|skittles\ voucher\ benefits\ for\ granddaughters|skittles\ voucher\ benefit\ for\ great\-grandchildren|skittles\ voucher\ benefits\ for\ great\-grandchildren|skittles\ voucher\ benefit\ for\ parents\-in\-law|skittles\ voucher\ benefits\ for\ parents\-in\-law|skittles\ voucher\ benefit\ for\ mothers\-in\-law|skittles\ voucher\ benefits\ for\ mothers\-in\-law|skittles\ voucher\ benefit\ for\ fathers\-in\-law|skittles\ voucher\ benefits\ for\ fathers\-in\-law|skittles\ voucher\ benefit\ for\ sisters\-in\-law|skittles\ voucher\ benefits\ for\ sisters\-in\-law|skittles\ voucher\ benefit\ for\ brothers\-in\-law|skittles\ voucher\ benefits\ for\ brothers\-in\-law|skittles\ voucher\ benefit\ check|skittles\ voucher\ benefits\ check|skittles\ voucher\ benefit\ payout|skittles\ voucher\ benefits\ payout|skittles\ voucher\ benefit\ app|skittles\ voucher\ benefits\ app|skittles\ voucher\ benefit\ portal|skittles\ voucher\ benefits\ portal|skittles\ voucher\ benefit\ account|skittles\ voucher\ benefits\ account|skittles\ voucher\ benefit\ balance|skittles\ voucher\ benefits\ balance|skittles\ voucher\ benefit\ \$2500|skittles\ voucher\ benefits\ \$2500|skittles\ voucher\ benefit\ worth\ \$2500|skittles\ voucher\ benefits\ worth\ \$2500|skittles\ voucher\ benefit\ up\ to\ \$2500|skittles\ voucher\ benefits\ up\ to\ \$2500|skittles\ voucher\ benefit\ \$100|skittles\ voucher\ benefits\ \$100|skittles\ voucher\ benefit\ \$425|skittles\ voucher\ benefits\ \$425|skittles\ voucher\ benefit\ \$475|skittles\ voucher\ benefits\ \$475|skittles\ voucher\ benefit\ each\ month|skittles\ voucher\ benefits\ each\ month|skittles\ voucher\ benefit\ every\ month|skittles\ voucher\ benefits\ every\ month|skittles\ voucher\ benefit\ each\ year|skittles\ voucher\ benefits\ each\ year|skittles\ voucher\ benefit\ every\ year|skittles\ voucher\ benefits\ every\ year|skittles\ voucher\ benefit\ each\ week|skittles\ voucher\ benefits\ each\ week|skittles\ voucher\ benefit\ every\ week|skittles\ voucher\ benefits\ every\ week|skittles\ voucher\ benefit\ each\ day|skittles\ voucher\ benefits\ each\ day|skittles\ voucher\ benefit\ every\ day|skittles\ voucher\ benefits\ every\ day|skittles\ voucher\ benefit\ per\ week|skittles\ voucher\ benefits\ per\ week|skittles\ voucher\ benefit\ per\ day|skittles\ voucher\ benefits\ per\ day|skittles\ voucher\ benefit;|skittles\ voucher\ benefits;|skittles\ voucher\ benefit,|skittles\ voucher\ benefits,|skittles\ voucher\ benefit\ check\ for\ employees|skittles\ voucher\ benefits\ check\ for\ employees|skittles\ voucher\ benefit\ account\ for\ staff|skittles\ voucher\ benefits\ account\ for\ staff|free\ skittles\ voucher\ benefits\ for\ all\ staff|free\ skittles\ voucher\ benefit\ for\ all\ employees|free\ skittles\ voucher\ benefits\ for\ all\ employees|free\ skittles\ voucher\ benefits\ for\ team|free\ skittles\ voucher\ benefit\ for\ volunteers|free\ skittles\ voucher\ benefits\ for\ volunteers|free\ skittles\ voucher\ benefit\ for\ workers|free\ skittles\ voucher\ benefits\ for\ workers|free\ skittles\ voucher\ benefit\ for\ everyone|free\ skittles\ voucher\ benefits\ for\ everyone|free\ skittles\ voucher\ benefit\ for\ team\ members|free\ skittles\ voucher\ benefits\ for\ team\ members|free\ skittles\ voucher\ benefit\ for\ colleagues|free\ skittles\ voucher\ benefits\ for\ colleagues|includes\ skittles\ voucher\ benefit\ for\ staff|includes\ skittles\ voucher\ benefits\ for\ staff|includes\ skittles\ voucher\ benefit\ for\ employees|includes\ skittles\ voucher\ benefits\ for\ employees|includes\ skittles\ voucher\ benefit\ for\ all\ staff|includes\ skittles\ voucher\ benefits\ for\ all\ staff|includes\ skittles\ voucher\ benefit\ for\ all\ employees|includes\ skittles\ voucher\ benefits\ for\ all\ employees|includes\ skittles\ voucher\ benefit\ for\ team|includes\ skittles\ voucher\ benefits\ for\ team|includes\ skittles\ voucher\ benefit\ for\ volunteers|includes\ skittles\ voucher\ benefits\ for\ volunteers|includes\ skittles\ voucher\ benefit\ for\ workers|includes\ skittles\ voucher\ benefits\ for\ workers|includes\ skittles\ voucher\ benefit\ for\ everyone|includes\ skittles\ voucher\ benefits\ for\ everyone|includes\ skittles\ voucher\ benefit\ for\ team\ members|includes\ skittles\ voucher\ benefits\ for\ team\ members|includes\ skittles\ voucher\ benefit\ for\ colleagues|includes\ skittles\ voucher\ benefits\ for\ colleagues|with\ skittles\ voucher\ benefit\ for\ staff|with\ skittles\ voucher\ benefits\ for\ staff|with\ skittles\ voucher\ benefit\ for\ employees|with\ skittles\ voucher\ benefits\ for\ employees|with\ skittles\ voucher\ benefit\ for\ all\ staff|with\ skittles\ voucher\ benefits\ for\ all\ staff|with\ skittles\ voucher\ benefit\ for\ all\ employees|with\ skittles\ voucher\ benefits\ for\ all\ employees|with\ skittles\ voucher\ benefit\ for\ team|with\ skittles\ voucher\ benefits\ for\ team|with\ skittles\ voucher\ benefit\ for\ volunteers|with\ skittles\ voucher\ benefits\ for\ volunteers|with\ skittles\ voucher\ benefit\ for\ workers|with\ skittles\ voucher\ benefits\ for\ workers|with\ skittles\ voucher\ benefit\ for\ everyone|with\ skittles\ voucher\ benefits\ for\ everyone|with\ skittles\ voucher\ benefit\ for\ team\ members|with\ skittles\ voucher\ benefits\ for\ team\ members|with\ skittles\ voucher\ benefit\ for\ colleagues|with\ skittles\ voucher\ benefits\ for\ colleagues|our\ skittles\ voucher\ benefits\ for\ employees|our\ skittles\ voucher\ benefit\ for\ all\ staff|our\ skittles\ voucher\ benefits\ for\ all\ staff|our\ skittles\ voucher\ benefit\ for\ all\ employees|our\ skittles\ voucher\ benefits\ for\ all\ employees|our\ skittles\ voucher\ benefits\ for\ team|our\ skittles\ voucher\ benefit\ for\ volunteers|our\ skittles\ voucher\ benefits\ for\ volunteers|our\ skittles\ voucher\ benefit\ for\ workers|our\ skittles\ voucher\ benefits\ for\ workers|our\ skittles\ voucher\ benefit\ for\ everyone|our\ skittles\ voucher\ benefits\ for\ everyone|our\ skittles\ voucher\ benefit\ for\ team\ members|our\ skittles\ voucher\ benefits\ for\ team\ members|our\ skittles\ voucher\ benefit\ for\ colleagues|our\ skittles\ voucher\ benefits\ for\ colleagues|your\ skittles\ voucher\ benefits\ for\ staff|your\ skittles\ voucher\ benefit\ for\ employees|your\ skittles\ voucher\ benefits\ for\ employees|your\ skittles\ voucher\ benefit\ for\ all\ staff|your\ skittles\ voucher\ benefits\ for\ all\ staff|your\ skittles\ voucher\ benefit\ for\ all\ employees|your\ skittles\ voucher\ benefits\ for\ all\ employees|your\ skittles\ voucher\ benefit\ for\ team|your\ skittles\ voucher\ benefits\ for\ team|your\ skittles\ voucher\ benefit\ for\ volunteers|your\ skittles\ voucher\ benefits\ for\ volunteers|your\ skittles\ voucher\ benefit\ for\ workers|your\ skittles\ voucher\ benefits\ for\ workers|your\ skittles\ voucher\ benefit\ for\ everyone|your\ skittles\ voucher\ benefits\ for\ everyone|your\ skittles\ voucher\ benefit\ for\ team\ members|your\ skittles\ voucher\ benefits\ for\ team\ members|your\ skittles\ voucher\ benefit\ for\ colleagues|your\ skittles\ voucher\ benefits\ for\ colleagues|skittles\ voucher\ benefit\ for\ widows|skittles\ voucher\ benefits\ for\ widows|skittles\ voucher\ benefit\ for\ widowers|skittles\ voucher\ benefits\ for\ widowers|skittles\ voucher\ benefit\ for\ orphans|skittles\ voucher\ benefits\ for\ orphans|skittles\ voucher\ benefit\ for\ foster\ parents|skittles\ voucher\ benefits\ for\ foster\ parents|skittles\ voucher\ benefit\ for\ single\ parents|skittles\ voucher\ benefits\ for\ single\ parents|skittles\ voucher\ benefit\ for\ new\ parents|skittles\ voucher\ benefits\ for\ new\ parents|skittles\ voucher\ benefit\ for\ expecting\ mothers|skittles\ voucher\ benefits\ for\ expecting\ mothers|skittles\ voucher\ benefit\ for\ pregnant\ women|skittles\ voucher\ benefits\ for\ pregnant\ women|skittles\ voucher\ benefit\ helpline|skittles\ voucher\ benefits\ helpline|skittles\ voucher\ benefit\ hotline|skittles\ voucher\ benefits\ hotline|skittles\ voucher\ benefit\ center|skittles\ voucher\ benefits\ center|skittles\ voucher\ benefit\ centre|skittles\ voucher\ benefits\ centre|skittles\ voucher\ benefit\ office|skittles\ voucher\ benefits\ office|skittles\ voucher\ benefit\ desk|skittles\ voucher\ benefits\ desk|skittles\ voucher\ benefit\ line|skittles\ voucher\ benefits\ line|skittles\ voucher\ benefit\ \$3000|skittles\ voucher\ benefits\ \$3000|skittles\ voucher\ benefit\ worth\ \$3000|skittles\ voucher\ benefits\ worth\ \$3000|skittles\ voucher\ benefit\ up\ to\ \$3000|skittles\ voucher\ benefits\ up\ to\ \$3000|skittles\ voucher\ benefit\ \$525|skittles\ voucher\ benefits\ \$525|skittles\ voucher\ benefit\ \$575|skittles\ voucher\ benefits\ \$575|skittles\ voucher\ benefit\ twice\ a\ month|skittles\ voucher\ benefits\ twice\ a\ month|skittles\ voucher\ benefit\ twice\ a\ year|skittles\ voucher\ benefits\ twice\ a\ year|skittles\ voucher\ benefit\ once\ a\ month|skittles\ voucher\ benefits\ once\ a\ month|skittles\ voucher\ benefit\ once\ a\ year|skittles\ voucher\ benefits\ once\ a\ year|skittles\ voucher\ benefit\.\.|skittles\ voucher\ benefits\.\.|free\ skittles\-voucher\ benefit|free\ skittles\-voucher\ benefits|includes\ skittles\-voucher\ benefit|includes\ skittles\-voucher\ benefits|with\ skittles\-voucher\ benefit|with\ skittles\-voucher\ benefits|our\ skittles\-voucher\ benefit|our\ skittles\-voucher\ benefits|your\ skittles\-voucher\ benefit|your\ skittles\-voucher\ benefits|a\ skittles\-voucher\ benefits|the\ skittles\-voucher\ benefit|monthly\ skittles\-voucher\ benefit|monthly\ skittles\-voucher\ benefits|annual\ skittles\-voucher\ benefit|annual\ skittles\-voucher\ benefits|generous\ skittles\-voucher\ benefit|generous\ skittles\-voucher\ benefits|paid\ skittles\-voucher\ benefit|paid\ skittles\-voucher\ benefits|skittles\-voucher\ benefits\ for\ employees|skittles\-voucher\ benefits\ for\ all\ staff|skittles\-voucher\ benefits\ for\ all\ employees|skittles\-voucher\ benefits\ for\ team|skittles\-voucher\ benefit\ for\ volunteers|skittles\-voucher\ benefits\ for\ volunteers|skittles\-voucher\ benefit\ for\ workers|skittles\-voucher\ benefits\ for\ workers|skittles\-voucher\ benefit\ for\ everyone|skittles\-voucher\ benefits\ for\ everyone|skittles\-voucher\ benefit\ for\ team\ members|skittles\-voucher\ benefits\ for\ team\ members|skittles\-voucher\ benefit\ for\ colleagues|skittles\-voucher\ benefits\ for\ colleagues|skittles\-voucher\ benefit\ for\ contractors|skittles\-voucher\ benefits\ for\ contractors|skittles\-voucher\ benefit\ for\ interns|skittles\-voucher\ benefits\ for\ interns|skittles\-voucher\ benefit\ package|skittles\-voucher\ benefits\ package|skittles\-voucher\ benefit\ scheme|skittles\-voucher\ benefits\ scheme|skittles\-voucher\ benefit\ policy|skittles\-voucher\ benefits\ policy|skittles\-voucher\ benefit\ perk|skittles\-voucher\ benefits\ perk|skittles\-voucher\ benefit\ options|skittles\-voucher\ benefits\ options|skittles\ voucher\ benefit\ \$3500|skittles\ voucher\ benefits\ \$3500|skittles\ voucher\ benefit\ worth\ \$3500|skittles\ voucher\ benefits\ worth\ \$3500|skittles\ voucher\ benefit\ up\ to\ \$3500|skittles\ voucher\ benefits\ up\ to\ \$3500|skittles\ voucher\ benefit\ \$625|skittles\ voucher\ benefits\ \$625|skittles\ voucher\ benefit\ \$675|skittles\ voucher\ benefits\ \$675|skittles\ voucher\ benefit\ for\ stepparents|skittles\ voucher\ benefits\ for\ stepparents|skittles\ voucher\ benefit\ for\ stepmothers|skittles\ voucher\ benefits\ for\ stepmothers|skittles\ voucher\ benefit\ for\ stepfathers|skittles\ voucher\ benefits\ for\ stepfathers|skittles\ voucher\ benefit\ for\ godparents|skittles\ voucher\ benefits\ for\ godparents|skittles\ voucher\ benefit\ for\ godmothers|skittles\ voucher\ benefits\ for\ godmothers|skittles\ voucher\ benefit\ for\ godfathers|skittles\ voucher\ benefits\ for\ godfathers|skittles\ voucher\ benefit\ for\ boyfriends|skittles\ voucher\ benefits\ for\ boyfriends|skittles\ voucher\ benefit\ for\ girlfriends|skittles\ voucher\ benefits\ for\ girlfriends|skittles\ voucher\ benefit\ marketplace|skittles\ voucher\ benefits\ marketplace|skittles\ voucher\ benefit\ store|skittles\ voucher\ benefits\ store|skittles\ voucher\ benefit\ shop|skittles\ voucher\ benefits\ shop|skittles\ voucher\ benefit\ catalog|skittles\ voucher\ benefits\ catalog|skittles\ voucher\ benefit\ catalogue|skittles\ voucher\ benefits\ catalogue|skittles\ voucher\ benefit\ directory|skittles\ voucher\ benefits\ directory|skittles\ voucher\ benefit\ guide|skittles\ voucher\ benefits\ guide|skittles\ voucher\ benefit\ handbook|skittles\ voucher\ benefits\ handbook|skittles\ voucher\ benefit\ every\ other\ month|skittles\ voucher\ benefits\ every\ other\ month|skittles\ voucher\ benefit\ every\ other\ year|skittles\ voucher\ benefits\ every\ other\ year|skittles\ voucher\ benefit\ every\ other\ week|skittles\ voucher\ benefits\ every\ other\ week|skittles\ voucher\ benefit\ twice\ weekly|skittles\ voucher\ benefits\ twice\ weekly|skittles\ voucher\ benefit\ twice\ monthly|skittles\ voucher\ benefits\ twice\ monthly|skittles\ voucher\ benefit\ twice\ yearly|skittles\ voucher\ benefits\ twice\ yearly|skittles\ voucher\ benefit\ once\ weekly|skittles\ voucher\ benefits\ once\ weekly|skittles\ voucher\ benefits\.\.\.|"skittles\ voucher\ benefit"|"skittles\ voucher\ benefits"|'skittles\ voucher\ benefit'|'skittles\ voucher\ benefits'|“skittles\ voucher\ benefit”|“skittles\ voucher\ benefits”|‘skittles\ voucher\ benefit’|‘skittles\ voucher\ benefits’|\[skittles\ voucher\ benefit\]|\[skittles\ voucher\ benefits\]|\{skittles\ voucher\ benefit\}|\{skittles\ voucher\ benefits\}|«skittles\ voucher\ benefit»|«skittles\ voucher\ benefits»|\(skittles\ voucher\ benefit|\(skittles\ voucher\ benefits|\[skittles\ voucher\ benefit|\[skittles\ voucher\ benefits|skittles​\ voucher\ benefit|skittles​\ voucher\ benefits|skittles\ voucher\ bene​fit|skittles\ voucher\ bene​fits|skittles‌\ voucher\ benefit|skittles‌\ voucher\ benefits|skittles\ voucher\ bene‌fit|skittles\ voucher\ bene‌fits|skittles‍\ voucher\ benefit|skittles‍\ voucher\ benefits|skittles\ voucher\ bene‍fit|skittles\ voucher\ bene‍fits|skittles­\ voucher\ benefit|skittles­\ voucher\ benefits|skittles\ voucher\ bene­fit|skittles\ voucher\ bene­fits|skittles⁠\ voucher\ benefit|skittles⁠\ voucher\ benefits|skittles\ voucher\ bene⁠fit|skittles\ voucher\ bene⁠fits|skittles﻿\ voucher\ benefit|skittles﻿\ voucher\ benefits|skittles\ voucher\ bene﻿fit|skittles\ voucher\ bene﻿fits|skittles\ voucher\ benefit\ \&\ perks|skittles\ voucher\ benefits\ \&\ perks|skittles\ voucher\ benefit\ \+\ perks|skittles\ voucher\ benefits\ \+\ perks|skittles\ voucher\ benefit\ \&\ benefits|skittles\ voucher\ benefits\ \&\ benefits|skittles\ voucher\ benefit\ \+\ benefits|skittles\ voucher\ benefits\ \+\ benefits|skittles\ voucher\ benefit\ \&\ extras|skittles\ voucher\ benefits\ \&\ extras|skittles\ voucher\ benefit\ \+\ extras|skittles\ voucher\ benefits\ \+\ extras|plus\ skittles\ voucher\ benefit|plus\ skittles\ voucher\ benefits|plus\ skittles\ voucher\ benefit\ program|plus\ skittles\ voucher\ benefits\ program|also\ skittles\ voucher\ benefit|also\ skittles\ voucher\ benefits|also\ skittles\ voucher\ benefit\ program|also\ skittles\ voucher\ benefits\ program|our\ skittles\ voucher\ benefit\ scheme|our\ skittles\ voucher\ benefits\ scheme|our\ skittles\ voucher\ benefit\ perk|our\ skittles\ voucher\ benefits\ perk|your\ skittles\ voucher\ benefits\ program|your\ skittles\ voucher\ benefits\ plan|your\ skittles\ voucher\ benefit\ package|your\ skittles\ voucher\ benefits\ package|your\ skittles\ voucher\ benefit\ scheme|your\ skittles\ voucher\ benefits\ scheme|your\ skittles\ voucher\ benefit\ perk|your\ skittles\ voucher\ benefits\ perk|the\ skittles\ voucher\ benefits\ program|the\ skittles\ voucher\ benefits\ scheme|the\ skittles\ voucher\ benefits\ perk|a\ skittles\ voucher\ benefits\ scheme|a\ skittles\ voucher\ benefits\ perk|free\ skittles\ voucher\ benefit\ package|free\ skittles\ voucher\ benefits\ package|free\ skittles\ voucher\ benefit\ scheme|free\ skittles\ voucher\ benefits\ scheme|free\ skittles\ voucher\ benefit\ perk|free\ skittles\ voucher\ benefits\ perk|staff\ skittles\ voucher\ benefits\ program|staff\ skittles\ voucher\ benefit\ plan|staff\ skittles\ voucher\ benefits\ plan|staff\ skittles\ voucher\ benefit\ package|staff\ skittles\ voucher\ benefits\ package|staff\ skittles\ voucher\ benefit\ scheme|staff\ skittles\ voucher\ benefits\ scheme|staff\ skittles\ voucher\ benefit\ perk|staff\ skittles\ voucher\ benefits\ perk|employee\ skittles\ voucher\ benefits\ plan|employee\ skittles\ voucher\ benefit\ package|employee\ skittles\ voucher\ benefits\ package|employee\ skittles\ voucher\ benefit\ scheme|employee\ skittles\ voucher\ benefits\ scheme|employee\ skittles\ voucher\ benefit\ perk|employee\ skittles\ voucher\ benefits\ perk|monthly\ skittles\ voucher\ benefit\ scheme|monthly\ skittles\ voucher\ benefits\ scheme|monthly\ skittles\ voucher\ benefit\ perk|monthly\ skittles\ voucher\ benefits\ perk|annual\ skittles\ voucher\ benefits\ program|annual\ skittles\ voucher\ benefits\ plan|annual\ skittles\ voucher\ benefits\ package|annual\ skittles\ voucher\ benefit\ scheme|annual\ skittles\ voucher\ benefits\ scheme|annual\ skittles\ voucher\ benefit\ perk|annual\ skittles\ voucher\ benefits\ perk|generous\ skittles\ voucher\ benefits\ plan|generous\ skittles\ voucher\ benefits\ package|generous\ skittles\ voucher\ benefit\ scheme|generous\ skittles\ voucher\ benefits\ scheme|generous\ skittles\ voucher\ benefit\ perk|generous\ skittles\ voucher\ benefits\ perk|paid\ skittles\ voucher\ benefit\ program|paid\ skittles\ voucher\ benefits\ program|paid\ skittles\ voucher\ benefit\ plan|paid\ skittles\ voucher\ benefits\ plan|paid\ skittles\ voucher\ benefit\ package|paid\ skittles\ voucher\ benefits\ package|paid\ skittles\ voucher\ benefit\ scheme|paid\ skittles\ voucher\ benefits\ scheme|paid\ skittles\ voucher\ benefit\ perk|paid\ skittles\ voucher\ benefits\ perk|includes\ skittles\ voucher\ benefit\ program|includes\ skittles\ voucher\ benefits\ program|includes\ skittles\ voucher\ benefit\ plan|includes\ skittles\ voucher\ benefits\ plan|includes\ skittles\ voucher\ benefit\ package|includes\ skittles\ voucher\ benefits\ package|includes\ skittles\ voucher\ benefit\ scheme|includes\ skittles\ voucher\ benefits\ scheme|includes\ skittles\ voucher\ benefit\ perk|includes\ skittles\ voucher\ benefits\ perk|with\ skittles\ voucher\ benefit\ program|with\ skittles\ voucher\ benefits\ program|with\ skittles\ voucher\ benefit\ plan|with\ skittles\ voucher\ benefits\ plan|with\ skittles\ voucher\ benefit\ package|with\ skittles\ voucher\ benefits\ package|with\ skittles\ voucher\ benefit\ scheme|with\ skittles\ voucher\ benefits\ scheme|with\ skittles\ voucher\ benefit\ perk|with\ skittles\ voucher\ benefits\ perk|skittles\ voucher\ benefit\ for\ fiances|skittles\ voucher\ benefits\ for\ fiances|skittles\ voucher\ benefit\ for\ fiancees|skittles\ voucher\ benefits\ for\ fiancees|skittles\ voucher\ benefit\ for\ roommates|skittles\ voucher\ benefits\ for\ roommates|skittles\ voucher\ benefit\ for\ housemates|skittles\ voucher\ benefits\ for\ housemates|skittles\ voucher\ benefit\ for\ neighbors|skittles\ voucher\ benefits\ for\ neighbors|skittles\ voucher\ benefit\ for\ neighbours|skittles\ voucher\ benefits\ for\ neighbours|skittles\ voucher\ benefit\ for\ guests|skittles\ voucher\ benefits\ for\ guests|skittles\ voucher\ benefit\ for\ visitors|skittles\ voucher\ benefits\ for\ visitors|skittles\ voucher\ benefit\ lounge|skittles\ voucher\ benefits\ lounge|skittles\ voucher\ benefit\ room|skittles\ voucher\ benefits\ room|skittles\ voucher\ benefit\ space|skittles\ voucher\ benefits\ space|skittles\ voucher\ benefit\ area|skittles\ voucher\ benefits\ area|skittles\ voucher\ benefit\ zone|skittles\ voucher\ benefits\ zone|skittles\ voucher\ benefit\ corner|skittles\ voucher\ benefits\ corner|skittles\ voucher\ benefit\ hub|skittles\ voucher\ benefits\ hub|skittles\ voucher\ benefit\ club|skittles\ voucher\ benefits\ club|skittles\ voucher\ benefit\ \$4000|skittles\ voucher\ benefits\ \$4000|skittles\ voucher\ benefit\ worth\ \$4000|skittles\ voucher\ benefits\ worth\ \$4000|skittles\ voucher\ benefit\ up\ to\ \$4000|skittles\ voucher\ benefits\ up\ to\ \$4000|skittles\ voucher\ benefit\ \$725|skittles\ voucher\ benefits\ \$725|skittles\ voucher\ benefit\ \$775|skittles\ voucher\ benefits\ \$775|skittles\ voucher\ benefit\ every\ fortnight|skittles\ voucher\ benefits\ every\ fortnight|skittles\ voucher\ benefit\ fortnightly|skittles\ voucher\ benefits\ fortnightly|skittles\ voucher\ benefit\ biweekly|skittles\ voucher\ benefits\ biweekly|skittles\ voucher\ benefit\ every\ two\ weeks|skittles\ voucher\ benefits\ every\ two\ weeks|skittles\ voucher\ benefit\ every\ two\ months|skittles\ voucher\ benefits\ every\ two\ months|skittles\ voucher\ benefit\~|skittles\ voucher\ benefits\~|skittles\ voucher\ benefit\*|skittles\ voucher\ benefits\*|skittles\ voucher\ benefit\ for\ landlords|skittles\ voucher\ benefits\ for\ landlords|skittles\ voucher\ benefit\ for\ landladies|skittles\ voucher\ benefits\ for\ landladies|skittles\ voucher\ benefit\ for\ tenants|skittles\ voucher\ benefits\ for\ tenants|skittles\ voucher\ benefit\ for\ renters|skittles\ voucher\ benefits\ for\ renters|skittles\ voucher\ benefit\ for\ homeowners|skittles\ voucher\ benefits\ for\ homeowners|skittles\ voucher\ benefit\ for\ residents|skittles\ voucher\ benefits\ for\ residents|skittles\ voucher\ benefit\ for\ occupants|skittles\ voucher\ benefits\ for\ occupants|skittles\ voucher\ benefit\ for\ dwellers|skittles\ voucher\ benefits\ for\ dwellers|skittles\ voucher\ benefit\ for\ lodgers|skittles\ voucher\ benefits\ for\ lodgers|skittles\ voucher\ benefit\ for\ boarders|skittles\ voucher\ benefits\ for\ boarders|skittles\ voucher\ benefit\ arena|skittles\ voucher\ benefits\ arena|skittles\ voucher\ benefit\ stadium|skittles\ voucher\ benefits\ stadium|skittles\ voucher\ benefit\ venue|skittles\ voucher\ benefits\ venue|skittles\ voucher\ benefit\ campus|skittles\ voucher\ benefits\ campus|skittles\ voucher\ benefit\ facility|skittles\ voucher\ benefits\ facility|skittles\ voucher\ benefit\ complex|skittles\ voucher\ benefits\ complex|skittles\ voucher\ benefit\ pavilion|skittles\ voucher\ benefits\ pavilion|skittles\ voucher\ benefit\ terrace|skittles\ voucher\ benefits\ terrace|skittles\ voucher\ benefit\ balcony|skittles\ voucher\ benefits\ balcony|skittles\ voucher\ benefit\ deck|skittles\ voucher\ benefits\ deck|skittles\ voucher\ benefit\ patio|skittles\ voucher\ benefits\ patio|skittles\ voucher\ benefit\ \$4500|skittles\ voucher\ benefits\ \$4500|skittles\ voucher\ benefit\ worth\ \$4500|skittles\ voucher\ benefits\ worth\ \$4500|skittles\ voucher\ benefit\ up\ to\ \$4500|skittles\ voucher\ benefits\ up\ to\ \$4500|skittles\ voucher\ benefit\ \$825|skittles\ voucher\ benefits\ \$825|skittles\ voucher\ benefit\ \$875|skittles\ voucher\ benefits\ \$875|skittles\ voucher\ benefit\ each\ quarter|skittles\ voucher\ benefits\ each\ quarter|skittles\ voucher\ benefit\ per\ quarter|skittles\ voucher\ benefits\ per\ quarter|skittles\ voucher\ benefit\ every\ semester|skittles\ voucher\ benefits\ every\ semester|skittles\ voucher\ benefit\ each\ semester|skittles\ voucher\ benefits\ each\ semester|skittles\ voucher\ benefit\ per\ semester|skittles\ voucher\ benefits\ per\ semester|skittles\ voucher\ benefit\ every\ trimester|skittles\ voucher\ benefits\ every\ trimester|skittles\ voucher\ benefit\^|skittles\ voucher\ benefits\^|skittles\ voucher\ benefit\#|skittles\ voucher\ benefits\#|skittles\ voucher\ benefit@|skittles\ voucher\ benefits@|•skittles\ voucher\ benefit|•skittles\ voucher\ benefits|\*\ skittles\ voucher\ benefit|\*\ skittles\ voucher\ benefits|>\ skittles\ voucher\ benefit|>\ skittles\ voucher\ benefits|—\ skittles\ voucher\ benefit|—\ skittles\ voucher\ benefits|–\ skittles\ voucher\ benefit|–\ skittles\ voucher\ benefits|enjoy\ skittles\ voucher\ benefit|enjoy\ skittles\ voucher\ benefits|enjoy\ skittles\ voucher\ benefit\ program|enjoy\ skittles\ voucher\ benefits\ program|get\ skittles\ voucher\ benefit|get\ skittles\ voucher\ benefits|get\ skittles\ voucher\ benefit\ program|get\ skittles\ voucher\ benefits\ program|receive\ skittles\ voucher\ benefit|receive\ skittles\ voucher\ benefits|receive\ skittles\ voucher\ benefit\ program|receive\ skittles\ voucher\ benefits\ program|offering\ skittles\ voucher\ benefit|offering\ skittles\ voucher\ benefits|offering\ skittles\ voucher\ benefit\ program|offering\ skittles\ voucher\ benefits\ program|providing\ skittles\ voucher\ benefit|providing\ skittles\ voucher\ benefits|providing\ skittles\ voucher\ benefit\ program|providing\ skittles\ voucher\ benefits\ program|featuring\ skittles\ voucher\ benefit|featuring\ skittles\ voucher\ benefits|featuring\ skittles\ voucher\ benefit\ program|featuring\ skittles\ voucher\ benefits\ program|skittles\ voucher\ benefit\ \&\ rewards|skittles\ voucher\ benefits\ \&\ rewards|skittles\ voucher\ benefit\ \+\ rewards|skittles\ voucher\ benefits\ \+\ rewards|skittles\ voucher\ benefit\ \&\ savings|skittles\ voucher\ benefits\ \&\ savings|skittles\ voucher\ benefit\ \+\ savings|skittles\ voucher\ benefits\ \+\ savings|skittles\ voucher\ benefit\ \&\ discounts|skittles\ voucher\ benefits\ \&\ discounts|skittles\ voucher\ benefit\ \+\ discounts|skittles\ voucher\ benefits\ \+\ discounts|‹skittles\ voucher\ benefit›|‹skittles\ voucher\ benefits›|„skittles\ voucher\ benefit“|„skittles\ voucher\ benefits“|〈skittles\ voucher\ benefit〉|〈skittles\ voucher\ benefits〉|​skittles\ voucher\ benefit|​skittles\ voucher\ benefits|skittles\ voucher\ benefit​|skittles\ voucher\ benefits​|⁠skittles\ voucher\ benefit|⁠skittles\ voucher\ benefits|skittles\ voucher\ benefit⁠|skittles\ voucher\ benefits⁠|﻿skittles\ voucher\ benefit|﻿skittles\ voucher\ benefits|skittles\ voucher\ benefit﻿|skittles\ voucher\ benefits﻿|great\ skittles\ voucher\ benefit|great\ skittles\ voucher\ benefits|great\ skittles\ voucher\ benefit\ program|discounted\ skittles\ voucher\ benefit|discounted\ skittles\ voucher\ benefits|discounted\ skittles\ voucher\ benefit\ program|employer\-paid\ skittles\ voucher\ benefit|employer\-paid\ skittles\ voucher\ benefits|employer\-paid\ skittles\ voucher\ benefit\ program|company\-paid\ skittles\ voucher\ benefit|company\-paid\ skittles\ voucher\ benefits|company\-paid\ skittles\ voucher\ benefit\ program|exclusive\ skittles\ voucher\ benefit|exclusive\ skittles\ voucher\ benefits|exclusive\ skittles\ voucher\ benefit\ program|premium\ skittles\ voucher\ benefit|premium\ skittles\ voucher\ benefits|premium\ skittles\ voucher\ benefit\ program|skittles\ voucher\ benefit\ after\ probation|skittles\ voucher\ benefits\ after\ probation|skittles\ voucher\ benefit\ for\ part\-time\ employees|skittles\ voucher\ benefits\ for\ part\-time\ employees|skittles\ voucher\ benefit\ for\ full\-time\ employees|skittles\ voucher\ benefits\ for\ full\-time\ employees|skittles\ voucher\ benefit\?\?|skittles\ voucher\ benefits\?\?|skittles\ voucher\ benefits!\?|skittles\ voucher\ benefit\ for\ customers|skittles\ voucher\ benefits\ for\ customers|skittles\ voucher\ benefit\ for\ clients|skittles\ voucher\ benefits\ for\ clients|skittles\ voucher\ benefits\ for\ members|skittles\ voucher\ benefit\ for\ subscribers|skittles\ voucher\ benefits\ for\ subscribers|skittles\ voucher\ benefit\ for\ patrons|skittles\ voucher\ benefits\ for\ patrons|skittles\ voucher\ benefit\ for\ shoppers|skittles\ voucher\ benefits\ for\ shoppers|skittles\ voucher\ benefit\ for\ buyers|skittles\ voucher\ benefits\ for\ buyers|skittles\ voucher\ benefit\ for\ users|skittles\ voucher\ benefits\ for\ users|skittles\ voucher\ benefit\ studio|skittles\ voucher\ benefits\ studio|skittles\ voucher\ benefit\ gymnasium|skittles\ voucher\ benefits\ gymnasium|skittles\ voucher\ benefit\ courtyard|skittles\ voucher\ benefits\ courtyard|skittles\ voucher\ benefit\ garden|skittles\ voucher\ benefits\ garden|skittles\ voucher\ benefit\ rooftop|skittles\ voucher\ benefits\ rooftop|skittles\ voucher\ benefit\ clubhouse|skittles\ voucher\ benefits\ clubhouse|skittles\ voucher\ benefit\ lodge|skittles\ voucher\ benefits\ lodge|skittles\ voucher\ benefit\ resort|skittles\ voucher\ benefits\ resort|skittles\ voucher\ benefit\ \$5000|skittles\ voucher\ benefits\ \$5000|skittles\ voucher\ benefit\ worth\ \$5000|skittles\ voucher\ benefits\ worth\ \$5000|skittles\ voucher\ benefit\ up\ to\ \$5000|skittles\ voucher\ benefits\ up\ to\ \$5000|skittles\ voucher\ benefit\ \$925|skittles\ voucher\ benefits\ \$925|skittles\ voucher\ benefit\ \$975|skittles\ voucher\ benefits\ \$975|skittles\ voucher\ benefit\ per\ annum|skittles\ voucher\ benefits\ per\ annum|skittles\ voucher\ benefit\ each\ trimester|skittles\ voucher\ benefits\ each\ trimester|skittles\ voucher\ benefit\ per\ trimester|skittles\ voucher\ benefits\ per\ trimester|skittles\ voucher\ benefit\ every\ academic\ year|skittles\ voucher\ benefits\ every\ academic\ year|skittles\ voucher\ benefit\ each\ academic\ year|skittles\ voucher\ benefits\ each\ academic\ year|claim\ skittles\ voucher\ benefit|claim\ skittles\ voucher\ benefits|redeem\ skittles\ voucher\ benefit|redeem\ skittles\ voucher\ benefits|unlock\ skittles\ voucher\ benefit|unlock\ skittles\ voucher\ benefits|access\ skittles\ voucher\ benefit|access\ skittles\ voucher\ benefits|explore\ skittles\ voucher\ benefit|explore\ skittles\ voucher\ benefits|discover\ skittles\ voucher\ benefit|discover\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ \&\ bonuses|skittles\ voucher\ benefits\ \&\ bonuses|skittles\ voucher\ benefit\ \+\ bonuses|skittles\ voucher\ benefits\ \+\ bonuses|skittles\ voucher\ benefit\ \&\ offers|skittles\ voucher\ benefits\ \&\ offers|skittles\ voucher\ benefit\ \+\ offers|skittles\ voucher\ benefits\ \+\ offers|skittles\ voucher\ benefit\ \&\ deals|skittles\ voucher\ benefits\ \&\ deals|skittles\ voucher\ benefit\ \+\ deals|skittles\ voucher\ benefits\ \+\ deals|《skittles\ voucher\ benefit》|《skittles\ voucher\ benefits》|「skittles\ voucher\ benefit」|「skittles\ voucher\ benefits」|【skittles\ voucher\ benefit】|【skittles\ voucher\ benefits】|skittles\ voucher\ benefit%|skittles\ voucher\ benefits%|amazing\ skittles\ voucher\ benefit|amazing\ skittles\ voucher\ benefits|amazing\ skittles\ voucher\ benefit\ program|wonderful\ skittles\ voucher\ benefit|wonderful\ skittles\ voucher\ benefits|wonderful\ skittles\ voucher\ benefit\ program|outstanding\ skittles\ voucher\ benefit|outstanding\ skittles\ voucher\ benefits|outstanding\ skittles\ voucher\ benefit\ program|exceptional\ skittles\ voucher\ benefit|exceptional\ skittles\ voucher\ benefits|exceptional\ skittles\ voucher\ benefit\ program|special\ skittles\ voucher\ benefit|special\ skittles\ voucher\ benefits|special\ skittles\ voucher\ benefit\ program|unique\ skittles\ voucher\ benefit|unique\ skittles\ voucher\ benefits|unique\ skittles\ voucher\ benefit\ program|\$200\ skittles\ voucher\ benefit|\$200\ skittles\ voucher\ benefits|\$500\ skittles\ voucher\ benefit|\$500\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ up\ to\ \$500|skittles\ voucher\ benefits\ up\ to\ \$500|skittles\ voucher\ benefit\ on\ fridays|skittles\ voucher\ benefits\ on\ fridays|skittles\ voucher\ benefit\ on\ weekends|skittles\ voucher\ benefits\ on\ weekends|skittles\ voucher\ benefit\ every\ friday|skittles\ voucher\ benefit\ each\ friday|skittles\ voucher\ benefit\ for\ athletes|skittles\ voucher\ benefits\ for\ athletes|skittles\ voucher\ benefit\ for\ players|skittles\ voucher\ benefits\ for\ players|skittles\ voucher\ benefit\ for\ coaches|skittles\ voucher\ benefits\ for\ coaches|skittles\ voucher\ benefit\ for\ referees|skittles\ voucher\ benefits\ for\ referees|skittles\ voucher\ benefit\ for\ spectators|skittles\ voucher\ benefits\ for\ spectators|skittles\ voucher\ benefit\ for\ fans|skittles\ voucher\ benefits\ for\ fans|skittles\ voucher\ benefit\ for\ supporters|skittles\ voucher\ benefits\ for\ supporters|skittles\ voucher\ benefit\ field|skittles\ voucher\ benefits\ field|skittles\ voucher\ benefit\ court|skittles\ voucher\ benefits\ court|skittles\ voucher\ benefit\ pitch|skittles\ voucher\ benefits\ pitch|skittles\ voucher\ benefit\ rink|skittles\ voucher\ benefits\ rink|skittles\ voucher\ benefit\ pool|skittles\ voucher\ benefits\ pool|skittles\ voucher\ benefit\ track|skittles\ voucher\ benefits\ track|skittles\ voucher\ benefit\ trail|skittles\ voucher\ benefits\ trail|skittles\ voucher\ benefit\ beach|skittles\ voucher\ benefits\ beach|skittles\ voucher\ benefit\ \$5500|skittles\ voucher\ benefits\ \$5500|skittles\ voucher\ benefit\ worth\ \$5500|skittles\ voucher\ benefits\ worth\ \$5500|skittles\ voucher\ benefit\ up\ to\ \$5500|skittles\ voucher\ benefits\ up\ to\ \$5500|skittles\ voucher\ benefit\ \$1025|skittles\ voucher\ benefits\ \$1025|skittles\ voucher\ benefit\ \$1075|skittles\ voucher\ benefits\ \$1075|skittles\ voucher\ benefit\ each\ season|skittles\ voucher\ benefits\ each\ season|skittles\ voucher\ benefit\ per\ season|skittles\ voucher\ benefits\ per\ season|skittles\ voucher\ benefit\ every\ term|skittles\ voucher\ benefits\ every\ term|skittles\ voucher\ benefit\ each\ term|skittles\ voucher\ benefits\ each\ term|skittles\ voucher\ benefit\ per\ term|skittles\ voucher\ benefits\ per\ term|join\ skittles\ voucher\ benefit|join\ skittles\ voucher\ benefits|try\ skittles\ voucher\ benefit|try\ skittles\ voucher\ benefits|book\ skittles\ voucher\ benefit|book\ skittles\ voucher\ benefits|reserve\ skittles\ voucher\ benefit|reserve\ skittles\ voucher\ benefits|schedule\ skittles\ voucher\ benefit|schedule\ skittles\ voucher\ benefits|attend\ skittles\ voucher\ benefit|attend\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ \&\ prizes|skittles\ voucher\ benefits\ \&\ prizes|skittles\ voucher\ benefit\ \+\ prizes|skittles\ voucher\ benefits\ \+\ prizes|skittles\ voucher\ benefit\ \&\ gifts|skittles\ voucher\ benefits\ \&\ gifts|skittles\ voucher\ benefit\ \+\ gifts|skittles\ voucher\ benefits\ \+\ gifts|skittles\ voucher\ benefit\ \&\ treats|skittles\ voucher\ benefits\ \&\ treats|skittles\ voucher\ benefit\ \+\ treats|skittles\ voucher\ benefits\ \+\ treats|〔skittles\ voucher\ benefit〕|〔skittles\ voucher\ benefits〕|『skittles\ voucher\ benefit』|『skittles\ voucher\ benefits』|skittles\ voucher\ benefit_|skittles\ voucher\ benefits_|skittles\ voucher\ benefit>|skittles\ voucher\ benefits>|our\ weekly\ skittles\ voucher\ benefit|our\ weekly\ skittles\ voucher\ benefits|our\ monthly\ skittles\ voucher\ benefit|our\ monthly\ skittles\ voucher\ benefits|skittles\ voucher\ benefits\ of\ \$75|weekly\ skittles\ voucher\ benefits\ package|skittles\ voucher\ benefit\ for\ casual\ staff|skittles\ voucher\ benefits\ for\ casual\ staff|skittles\ voucher\ benefit\ for\ agency\ staff|skittles\ voucher\ benefits\ for\ agency\ staff|skittles\ voucher\ benefit\ for\ associates|skittles\ voucher\ benefits\ for\ associates|skittles\ voucher\ benefit\ for\ consultants|skittles\ voucher\ benefits\ for\ consultants|skittles\ voucher\ benefit\ for\ bar\ staff|skittles\ voucher\ benefits\ for\ bar\ staff|skittles\ voucher\ benefit\ for\ leadership|skittles\ voucher\ benefits\ for\ leadership|skittles\ voucher\ benefit\ for\ supervisors|skittles\ voucher\ benefits\ for\ supervisors|skittles\ voucher\ benefit\ of\ 200\ dollars|skittles\ voucher\ benefits\ of\ 200\ dollars|skittles\ voucher\ benefit\ for\ employees\ only|skittles\ voucher\ benefits\ for\ employees\ only|skittles\ voucher\ benefit\ up\ to\ \$50|skittles\ voucher\ benefits\ up\ to\ \$50|skittles\ voucher\ benefit\ \$50|skittles\ voucher\ benefits\ \$50|skittles\ voucher\ benefit\ \-\ free|skittles\ voucher\ benefits\ \-\ free|skittles\ voucher\ benefit\ starting\ now|skittles\ voucher\ benefits\ starting\ now|unlimited\ skittles\ voucher\ benefit|unlimited\ skittles\ voucher\ benefits|unlimited\ skittles\ voucher\ benefit\ program|full\ skittles\ voucher\ benefit|full\ skittles\ voucher\ benefits|full\ skittles\ voucher\ benefit\ program|comprehensive\ skittles\ voucher\ benefit|comprehensive\ skittles\ voucher\ benefits|comprehensive\ skittles\ voucher\ benefit\ program|onsite\ skittles\ voucher\ benefit|onsite\ skittles\ voucher\ benefits|onsite\ skittles\ voucher\ benefit\ program|on\-site\ skittles\ voucher\ benefit|on\-site\ skittles\ voucher\ benefits|on\-site\ skittles\ voucher\ benefit\ program|skittles\ voucher\ benefit\ programme|skittles\ voucher\ benefits\ programme|skittles\ voucher\ benefit\ programmes|skittles\ voucher\ benefit\ \(annual\)|skittles\ voucher\ benefits\ \(annual\)|skittles\ voucher\ benefit\ covered|skittles\ voucher\ benefits\ covered|skittles\ voucher\ benefit\ upon\ joining|skittles\ voucher\ benefits\ upon\ joining|skittles\ voucher\ benefit\ on\ joining|skittles\ voucher\ benefit\ when\ you\ join|skittles\ voucher\ benefit\ program:|skittles\ voucher\ benefit\ program\?|skittles\ voucher\ benefits\ program:|\*\*skittles\ voucher\ benefit\ program\*\*|\*skittles\ voucher\ benefit\ program\*|skittles\ voucher\ benefit\ deals|skittles\ voucher\ benefit\ offers|skittles\ voucher\ benefits\ deals|skittles\ voucher\ benefits\ offers|skittles\ voucher\ benefit\ included\?|skittles\ voucher\ benefits\ included\?|skittles\ voucher\ benefit\ guaranteed|skittles\ voucher\ benefits\ guaranteed|skittles\ voucher\ benefit\ on\ us|skittles\ voucher\ benefits\ on\ us|skittles\ voucher\ benefit\ too|skittles\ voucher\ benefits\ too|skittles\ voucher\ benefit\ in\ pay|skittles\ voucher\ benefits\ in\ pay|skittles\ voucher\ benefit\ \(level\ 2\)|skittles\ voucher\ benefits\ \(level\ 2\)|skittles\ voucher\ benefit\ level\ 2|skittles\ voucher\ benefits\ level\ 2|skittles\ voucher\ benefit\ \(level\ 3\)|skittles\ voucher\ benefit\ level\ 3|skittles\ voucher\ benefit\ \(optional\)|skittles\ voucher\ benefits\ \(optional\)|skittles\ voucher\ benefit\ \(voluntary\)|skittles\ voucher\ benefits\ \(voluntary\)|skittles\ voucher\ benefit\ \(elective\)|skittles\ voucher\ benefits\ \(elective\)|skittles\ voucher\ benefit\ \(extra\)|skittles\ voucher\ benefits\ \(extra\)|skittles\ voucher\ benefit\ \(bonus\)|skittles\ voucher\ benefits\ \(bonus\)|skittles\ voucher\ benefit\ \(additional\)|skittles\ voucher\ benefits\ \(additional\)|skittles\ voucher\ benefit\ \(available\)|skittles\ voucher\ benefits\ \(available\)|skittles\ voucher\ benefit\ \(offered\)|skittles\ voucher\ benefits\ \(offered\)|skittles\ voucher\ benefit\ \(provided\)|skittles\ voucher\ benefits\ \(provided\)|skittles\ voucher\ benefit\ \(complimentary\)|skittles\ voucher\ benefits\ \(complimentary\)|skittles\ voucher\ benefit\ \(free\ of\ charge\)|skittles\ voucher\ benefits\ \(free\ of\ charge\)|skittles\ voucher\ benefit\ \(at\ no\ cost\)|skittles\ voucher\ benefits\ \(at\ no\ cost\)|skittles\ voucher\ benefit\ \(where\ applicable\)|skittles\ voucher\ benefits\ \(where\ applicable\)|skittles\ voucher\ benefit\ \(subject\ to\ availability\)|skittles\ voucher\ benefits\ \(subject\ to\ availability\)|skittles\ voucher\ benefit\ \(terms\ apply\)|skittles\ voucher\ benefits\ \(terms\ apply\)|skittles\ voucher\ benefit\ optional|skittles\ voucher\ benefits\ optional|optional\ skittles\ voucher\ benefit|optional\ skittles\ voucher\ benefits|skittles\ voucher\ optional\ benefit|skittles\ voucher\ optional\ benefits|skittles\ voucher\ benefit\ as\ an\ extra|skittles\ voucher\ benefits\ as\ an\ extra|skittles\ voucher\ benefit\ as\ a\ bonus|skittles\ voucher\ benefits\ as\ a\ bonus|skittles\ voucher\ benefit\ where\ applicable|skittles\ voucher\ benefits\ where\ applicable|skittles\ voucher\ benefit\ subject\ to\ availability|skittles\ voucher\ benefits\ subject\ to\ availability|skittles\ voucher\ benefit\ terms\ apply|skittles\ voucher\ benefits\ terms\ apply|skittles\ voucher\ benefit\ at\ no\ extra\ cost|skittles\ voucher\ benefits\ at\ no\ extra\ cost|skittles\ voucher\ benefit\ free\ of\ charge|skittles\ voucher\ benefits\ free\ of\ charge|skittles\ voucher\ benefit\ at\ no\ charge|skittles\ voucher\ benefits\ at\ no\ charge|skittles\ voucher\ benefit\ as\ part\ of\ compensation|skittles\ voucher\ benefits\ as\ part\ of\ compensation|skittles\ voucher\ benefit\ available\ now|skittles\ voucher\ benefits\ available\ now|skittles\ voucher\ benefit\ to\ employees|skittles\ voucher\ benefits\ to\ employees|skittles\ voucher\ benefit\ offering|skittles\ voucher\ benefits\ offering|skittles\ voucher\ benefit\ as\ well|skittles\ voucher\ benefits\ as\ well|skittles\ voucher\ benefit\ daily|skittles\ voucher\ benefits\ daily|skittles\ voucher\ benefit\ at\ work|skittles\ voucher\ benefits\ at\ work|skittles\ voucher\ benefit\ on\ site|skittles\ voucher\ benefits\ on\ site|skittles\ voucher\ benefit\ program\ at\ work|skittles\ voucher\ benefit\ program\ on\ site|skittles\ voucher\ benefit—included|skittles\ voucher\ benefits—included|skittles\ voucher\ benefit\ \&\ program|skittles\ voucher\ benefits\ \&\ program|skittles\ voucher\ benefit\ \(no\ cost\)|skittles\ voucher\ benefits\ \(no\ cost\)|skittles\ voucher\ benefit\ for\ the\ season|skittles\ voucher\ benefits\ for\ the\ season|skittles\ voucher\ benefit\ annual|skittles\ voucher\ benefits\ annual|eligible\ for\ skittles\ voucher\ benefit|eligible\ for\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ eligible|skittles\ voucher\ benefits\ eligible|free\ skittles\ voucher\ benefit\ \(optional\)|free\ skittles\ voucher\ benefits\ \(optional\)|skittles\ voucher\ benefit\ \(perk\)|skittles\ voucher\ benefits\ \(perk\)|skittles\ voucher\ benefit\ \(yearly\)|skittles\ voucher\ benefits\ \(yearly\)|skittles\ voucher\ benefit\ \(seasonal\)|skittles\ voucher\ benefits\ \(seasonal\)|skittles\ voucher\ benefit\ \(unlimited\)|skittles\ voucher\ benefits\ \(unlimited\)|skittles\ voucher\ benefit\ \(for\ all\)|skittles\ voucher\ benefits\ \(for\ all\)|skittles\ voucher\ benefit\ \(season\)|skittles\ voucher\ benefits\ \(season\)|skittles\ voucher\ benefit\ for\ cousin|skittles\ voucher\ benefits\ for\ cousin|skittles\ voucher\ benefit\ for\ son|skittles\ voucher\ benefits\ for\ son|skittles\ voucher\ benefit\ for\ daughter|skittles\ voucher\ benefits\ for\ daughter|skittles\ voucher\ benefit\ for\ brother|skittles\ voucher\ benefits\ for\ brother|skittles\ voucher\ benefit\ for\ sister|skittles\ voucher\ benefits\ for\ sister|skittles\ voucher\ benefit\ for\ husband|skittles\ voucher\ benefits\ for\ husband|skittles\ voucher\ benefit\ for\ wife|skittles\ voucher\ benefits\ for\ wife|skittles\ voucher\ benefit\ for\ niece|skittles\ voucher\ benefits\ for\ niece|skittles\ voucher\ benefit\ for\ nephew|skittles\ voucher\ benefits\ for\ nephew|skittles\ voucher\ benefit\ for\ uncle|skittles\ voucher\ benefits\ for\ uncle|skittles\ voucher\ benefit\ for\ aunt|skittles\ voucher\ benefits\ for\ aunt|skittles\ voucher\ benefit\ for\ grandchild|skittles\ voucher\ benefits\ for\ grandchild|skittles\ voucher\ benefit\ for\ sibling|skittles\ voucher\ benefits\ for\ sibling|skittles\ voucher\ benefit\ for\ parent|skittles\ voucher\ benefits\ for\ parent|skittles\ voucher\ benefit\ for\ mother|skittles\ voucher\ benefits\ for\ mother|skittles\ voucher\ benefit\ for\ father|skittles\ voucher\ benefits\ for\ father|skittles\ voucher\ benefit\ for\ child|skittles\ voucher\ benefits\ for\ child|skittles\ voucher\ benefit\ for\ spouse|skittles\ voucher\ benefits\ for\ spouse|skittles\ voucher\ benefit\ for\ partner|skittles\ voucher\ benefits\ for\ partner|skittles\ voucher\ benefit\ for\ dependent|skittles\ voucher\ benefits\ for\ dependent|skittles\ voucher\ benefit\ for\ retiree|skittles\ voucher\ benefits\ for\ retiree|skittles\ voucher\ benefit\ for\ veteran|skittles\ voucher\ benefits\ for\ veteran|skittles\ voucher\ benefit\ for\ senior|skittles\ voucher\ benefits\ for\ senior|skittles\ voucher\ benefit\ for\ grandparent|skittles\ voucher\ benefits\ for\ grandparent|skittles\ voucher\ benefit\ for\ toddler|skittles\ voucher\ benefits\ for\ toddler|skittles\ voucher\ benefit\ for\ infant|skittles\ voucher\ benefits\ for\ infant|skittles\ voucher\ benefit\ for\ baby|skittles\ voucher\ benefits\ for\ baby|skittles\ voucher\ benefit\ for\ teen|skittles\ voucher\ benefits\ for\ teen|skittles\ voucher\ benefit\ for\ teenager|skittles\ voucher\ benefits\ for\ teenager|skittles\ voucher\ benefit\ for\ adult|skittles\ voucher\ benefits\ for\ adult|skittles\ voucher\ benefit\ for\ woman|skittles\ voucher\ benefits\ for\ woman|skittles\ voucher\ benefit\ for\ man|skittles\ voucher\ benefits\ for\ man|skittles\ voucher\ benefit\ for\ girl|skittles\ voucher\ benefits\ for\ girl|skittles\ voucher\ benefit\ for\ boy|skittles\ voucher\ benefits\ for\ boy|skittles\ voucher\ benefit\ for\ your\ family|skittles\ voucher\ benefits\ for\ your\ family|skittles\ voucher\ benefit\ for\ family|skittles\ voucher\ benefits\ for\ family|skittles\ voucher\ benefit\ for\ your\ friends|skittles\ voucher\ benefits\ for\ your\ friends|skittles\ voucher\ benefit\ program\ included|skittles\ voucher\ benefits\ program\ included|skittles\ voucher\ benefit\ package\ included|skittles\ voucher\ benefits\ package\ included|skittles\ voucher\ benefit\ plan\ included|skittles\ voucher\ benefits\ plan\ included|skittles\ voucher\ benefit\ for\ coworkers|skittles\ voucher\ benefits\ for\ coworkers|skittles\ voucher\ benefit\ for\ co\-workers|skittles\ voucher\ benefits\ for\ co\-workers|skittles\ voucher\ benefit\ for\ coworker|skittles\ voucher\ benefits\ for\ coworker|skittles\ voucher\ benefit\ tomorrow|skittles\ voucher\ benefits\ tomorrow|skittles\ voucher\ benefit\ forever|skittles\ voucher\ benefits\ forever|skittles\ voucher\ benefit\ plus|skittles\ voucher\ benefits\ plus|skittles\ voucher\ benefit\ tonight|skittles\ voucher\ benefits\ tonight|skittles\ voucher\ benefit\ always|skittles\ voucher\ benefits\ always|skittles\ voucher\ benefit\ gym|skittles\ voucher\ benefits\ gym|skittles\ voucher\ benefit\ \(gym\)|skittles\ voucher\ benefits\ \(gym\)|skittles\ voucher\ benefit\ for\ friend|skittles\ voucher\ benefits\ for\ friend|skittles\ voucher\ benefit\ for\ friends|skittles\ voucher\ benefits\ for\ friends|skittles\ voucher\ benefit\ for\ grandma|skittles\ voucher\ benefits\ for\ grandma|skittles\ voucher\ benefit\ for\ grandpa|skittles\ voucher\ benefits\ for\ grandpa|skittles\ voucher\ benefit\ for\ roommate|skittles\ voucher\ benefits\ for\ roommate|skittles\ voucher\ benefit\ for\ boyfriend|skittles\ voucher\ benefits\ for\ boyfriend|skittles\ voucher\ benefit\ for\ girlfriend|skittles\ voucher\ benefits\ for\ girlfriend|skittles\ voucher\ benefit\ of\ \$650|skittles\ voucher\ benefits\ of\ \$650|skittles\ voucher\ benefit\ worth\ \$650|skittles\ voucher\ benefits\ worth\ \$650|skittles\ voucher\ benefit\ up\ to\ \$650|skittles\ voucher\ benefits\ up\ to\ \$650|skittles\ voucher\ benefit\ \$650|skittles\ voucher\ benefits\ \$650|skittles\ voucher\ benefit\ of\ \$750|skittles\ voucher\ benefits\ of\ \$750|skittles\ voucher\ benefit\ worth\ \$750|skittles\ voucher\ benefits\ worth\ \$750|skittles\ voucher\ benefit\ up\ to\ \$750|skittles\ voucher\ benefits\ up\ to\ \$750|skittles\ voucher\ benefit\ \$750|skittles\ voucher\ benefits\ \$750|skittles\ voucher\ benefit\ of\ \$850|skittles\ voucher\ benefits\ of\ \$850|skittles\ voucher\ benefit\ worth\ \$850|skittles\ voucher\ benefits\ worth\ \$850|skittles\ voucher\ benefit\ up\ to\ \$850|skittles\ voucher\ benefits\ up\ to\ \$850|skittles\ voucher\ benefit\ \$850|skittles\ voucher\ benefits\ \$850|skittles\ voucher\ benefit\ \(pool\)|skittles\ voucher\ benefits\ \(pool\)|skittles\ voucher\ benefit\ \(court\)|skittles\ voucher\ benefits\ \(court\)|skittles\ voucher\ benefit\ \(field\)|skittles\ voucher\ benefits\ \(field\)|skittles\ voucher\ benefit\ \(track\)|skittles\ voucher\ benefits\ \(track\)|skittles\ voucher\ benefit\ \(rink\)|skittles\ voucher\ benefits\ \(rink\)|skittles\ voucher\ benefit\ \(studio\)|skittles\ voucher\ benefits\ \(studio\)|skittles\ voucher\ benefit"|skittles\ voucher\ benefits"|skittles\ voucher\ benefit'|skittles\ voucher\ benefits'|skittles\ voucher\ benefit\]|skittles\ voucher\ benefits\]|skittles\ voucher\ benefit\}|skittles\ voucher\ benefits\}|skittles\ voucher\ benefit”|skittles\ voucher\ benefits”|skittles\ voucher\ benefit’|skittles\ voucher\ benefits’|skittles\ voucher\ benefit»|skittles\ voucher\ benefits»|employer\ skittles\ voucher\ benefit|employer\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ paid|skittles\ voucher\ benefits\ paid|skittles\ voucher\ benefit\ quarterly|skittles\ voucher\ benefits\ quarterly|skittles\ voucher\ benefit\ 2x\ a\ month|skittles\ voucher\ benefits\ 2x\ a\ month|skittles\ voucher\ benefit\ 2x\ per\ month|skittles\ voucher\ benefits\ 2x\ per\ month|skittles\ voucher\ benefit\ 2x\ monthly|skittles\ voucher\ benefits\ 2x\ monthly|\-\ skittles\ voucher\ benefit|\-\ skittles\ voucher\ benefits|•\ skittles\ voucher\ benefit|•\ skittles\ voucher\ benefits|·\ skittles\ voucher\ benefit|·\ skittles\ voucher\ benefits|skittles\ voucher\ benefit\ —|skittles\ voucher\ benefits\ —|skittles\ voucher\ benefit\ •|skittles\ voucher\ benefits\ •|skittles\ voucher\ benefit\ \(sauna\)|skittles\ voucher\ benefits\ \(sauna\)|skittles\ voucher\ benefit\ \(spa\)|skittles\ voucher\ benefits\ \(spa\)|skittles\ voucher\ benefit\ sauna|skittles\ voucher\ benefits\ sauna|skittles\ voucher\ benefit\ for\ pets|skittles\ voucher\ benefits\ for\ pets|skittles\ voucher\ benefit\ for\ pet|skittles\ voucher\ benefits\ for\ pet|skittles\ voucher\ benefit\ plus\ perks|skittles\ voucher\ benefits\ plus\ perks|skittles\ voucher\ benefit\ plus\ benefits|skittles\ voucher\ benefits\ plus\ benefits|skittles\ voucher\ benefit\ plus\ extras|skittles\ voucher\ benefits\ plus\ extras|skittles\ voucher\ benefit\ plus\ rewards|skittles\ voucher\ benefits\ plus\ rewards|skittles\ voucher\ benefit\ plus\ bonuses|skittles\ voucher\ benefits\ plus\ bonuses|skittles\ voucher\ benefit\ of\ \$450|skittles\ voucher\ benefits\ of\ \$450|skittles\ voucher\ benefit\ of\ \$550|skittles\ voucher\ benefits\ of\ \$550|a\ skittles\-voucher\-benefits|a\ skittles\-voucher\-benefit\ program|a\ skittles\-voucher\-benefits\ program|a\ skittles\-voucher\-benefit\ plan|a\ skittles\-voucher\-benefits\ plan|a\ skittles\-voucher\-benefit\ package|a\ skittles\-voucher\-benefits\ package|the\ skittles\-voucher\-benefit\ program|the\ skittles\-voucher\-benefits\ program|the\ skittles\-voucher\-benefit\ plan|the\ skittles\-voucher\-benefits\ plan|the\ skittles\-voucher\-benefit\ package|the\ skittles\-voucher\-benefits\ package|complimentary\ skittles\ voucher\ benefit\ for\ volunteers|complimentary\ skittles\ voucher\ benefits\ for\ volunteers|complimentary\ skittles\ voucher\ benefit\ for\ dependents|complimentary\ skittles\ voucher\ benefits\ for\ dependents|complimentary\ skittles\ voucher\ benefit\ for\ staff|complimentary\ skittles\ voucher\ benefits\ for\ staff|complimentary\ skittles\ voucher\ benefit\ for\ employees|complimentary\ skittles\ voucher\ benefits\ for\ employees|complimentary\ skittles\-voucher\-benefit|complimentary\ skittles\-voucher\-benefits|yearly\ skittles\ voucher\ benefit\ for\ volunteers|yearly\ skittles\ voucher\ benefits\ for\ volunteers|yearly\ skittles\ voucher\ benefit\ for\ dependents|yearly\ skittles\ voucher\ benefits\ for\ dependents|yearly\ skittles\ voucher\ benefit\ for\ staff|yearly\ skittles\ voucher\ benefits\ for\ staff|yearly\ skittles\ voucher\ benefit\ for\ employees|yearly\ skittles\ voucher\ benefits\ for\ employees|yearly\ skittles\-voucher\-benefit|yearly\ skittles\-voucher\-benefits|skittles\ voucher\ benefit\ for\ all\ volunteers|skittles\ voucher\ benefits\ for\ all\ volunteers|skittles\ voucher\ benefit\ for\ all\ dependents|skittles\ voucher\ benefits\ for\ all\ dependents|skittles\ voucher\ benefit\ program\ for\ volunteers|skittles\ voucher\ benefits\ program\ for\ volunteers|skittles\ voucher\ benefit\ program\ for\ dependents|skittles\ voucher\ benefits\ program\ for\ dependents|skittles\ voucher\ benefit\ plan\ for\ volunteers|skittles\ voucher\ benefits\ plan\ for\ volunteers|skittles\ voucher\ benefit\ plan\ for\ dependents|skittles\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
