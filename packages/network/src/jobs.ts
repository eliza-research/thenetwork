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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tiwa\ pass\ benefit|tiwa\ pass\ benefit\ program|tiwa\ pass\ provided\ benefit|tiwa\ pass\ allowance\ benefit|tiwa\ pass\ stipend\ benefit|tiwa\ pass\ coverage\ benefit|tiwa\ pass\ perk\ benefit\ program|tiwa\ pass\ access\ benefit\ program|tiwa\ pass\ benefit\ provided|employee\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\ program\ provided|tiwa\ pass\ benefits|tiwa\ pass\ benefit\ included|tiwa\ pass\ benefit\ package|includes\ tiwa\ pass\ benefit|free\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\-program|tiwa\-pass\ benefit\-program|tiwa\ pass\ benefit\ plan|tiwa\ pass\ benefit\ offered|tiwa\ pass\ benefits\ program|tiwa\ pass\-benefit|tiwa\-pass\ benefit|tiwa\-pass\-benefit|tiwa\ pass\-benefit\ program|tiwa\ pass\ benefits\ package|employee\ tiwa\ pass\ benefits|tiwa\ pass\ benefits\ included|tiwa\-pass\ benefits|tiwa\ pass\ benefits\ plan|tiwa\ pass\ benefits\ offered|includes\ tiwa\ pass\ benefits|free\ tiwa\ pass\ benefits|a\ tiwa\ pass\ benefit|the\ tiwa\ pass\ benefit|\(tiwa\ pass\ benefit\)|tiwa\ pass\ benefit\?|tiwa\ pass\ benefit:|tiwa\ pass\ benefits\ program\ provided|tiwa–pass\ benefit|a\ tiwa\ pass\ benefits|the\ tiwa\ pass\ benefits|free\ tiwa\ pass\ benefits\ program|includes\ tiwa\ pass\ benefit\ program|free\ tiwa\ pass\ benefit\ program|tiwa\ pass\ benefit\ available|tiwa\ pass\ benefits\ available|employee\ tiwa\ pass\ benefits\ program|our\ tiwa\ pass\ benefit|with\ tiwa\ pass\ benefit|tiwa\ pass–benefit|tiwa\ pass\ benefit\ for\ employees|tiwa\ pass\ benefits\ for\ employees|tiwa\ pass\ benefit\ for\ all\ employees|tiwa\ pass\ benefits\ for\ all\ employees|tiwa\ pass\ benefit\ for\ staff|tiwa\ pass\ benefits\ for\ staff|tiwa\ pass\ benefit\ for\ all\ staff|tiwa\ pass\ benefits\ for\ all\ staff|tiwa—pass\ benefit|tiwa\ pass—benefit|tiwa—pass\ benefits|tiwa\ pass—benefits|tiwa–pass\ benefits|tiwa\ pass–benefits|tiwa\ pass\-benefits|tiwa\-pass\-benefits|tiwa\ pass\-benefits\ program|tiwa\-pass\ benefits\ program|tiwa\-pass\ benefit\ program|tiwa\-pass\ benefit\ plan|tiwa\-pass\ benefits\ plan|tiwa\ pass\ benefit\ programs|tiwa\ pass\ benefits\ programs|tiwa\ pass\ benefits\-program|tiwa–pass\ benefit\ program|tiwa—pass\ benefit\ program|a\ tiwa\ pass\ benefit\ program|the\ tiwa\ pass\ benefit\ program|a\ tiwa\ pass\ benefits\ program|tiwa–pass–benefit|tiwa–pass–benefits|tiwa—pass—benefit|tiwa\ pass\ benefit\ for\ team|tiwa\ pass\ benefits\ for\ team|tiwa\ pass\ benefit\ for\ the\ team|tiwa\ pass\ benefits\ for\ the\ team|including\ tiwa\ pass\ benefit|including\ tiwa\ pass\ benefits|includes\ a\ tiwa\ pass\ benefit|includes\ the\ tiwa\ pass\ benefit|including\ a\ tiwa\ pass\ benefit|including\ the\ tiwa\ pass\ benefit|your\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\ packages|tiwa\ pass\ benefit\ plans|tiwa\ pass\ benefits\ packages|tiwa\ pass\ benefits\ plans|tiwa\ pass\ benefit\ for\ everyone|tiwa\ pass\ benefits\ for\ everyone|tiwa\ pass\ benefit\ for\ members|tiwa\ pass\ benefit\ for\ workers|tiwa—pass—benefits|tiwa\ pass\ benefit\ for\ team\ members|tiwa\ pass\ benefits\ for\ team\ members|tiwa\ pass\ benefit\ for\ the\ team\ members|tiwa\ pass\ benefits\ for\ the\ team\ members|tiwa\ pass\ benefit\ for\ all\ team\ members|tiwa\ pass\ benefit\ for\ colleagues|tiwa\ pass\ benefits\ for\ colleagues|tiwa\ pass\ benefit\ for\ teammates|tiwa\ pass\ benefits\ for\ teammates|tiwa\ pass\ benefits\ for\ workers|tiwa\ pass\ benefit\ for\ all\ workers|tiwa\ pass\ benefit\ for\ personnel|tiwa\ pass\ benefits\ for\ personnel|tiwa\ pass\ benefits\ for\ all\ workers|tiwa\ pass\ benefits\ for\ all\ team\ members|tiwa\ pass\ benefit\ for\ all\ colleagues|tiwa\ pass\ benefits\ for\ all\ colleagues|tiwa\ pass\ benefit\ for\ all\ teammates|tiwa\ pass\ benefits\ for\ all\ teammates|tiwa\ pass\ benefit\ for\ all\ personnel|tiwa\ pass\ benefits\ for\ all\ personnel|tiwa\ pass\ benefits\ for\ all\ members|tiwa\ pass\ benefit\ for\ all\ members|tiwa\ pass\ benefit\ program\ for\ employees|tiwa\ pass\ benefits\ program\ for\ employees|tiwa\ pass\ benefit\ plan\ for\ staff|tiwa\ pass\ benefits\ plan\ for\ staff|tiwa\ pass\ benefit\ program\ for\ staff|tiwa\ pass\ benefit\ plan\ for\ employees|tiwa\ pass\ benefits\ program\ for\ staff|tiwa\ pass\ benefits\ plan\ for\ employees|tiwa\ pass\ benefit\ for\ our\ staff|tiwa\ pass\ benefits\ for\ our\ staff|tiwa\ pass\ benefit\ for\ our\ team|tiwa\ pass\ benefits\ for\ our\ team|tiwa\ pass\ benefit\ for\ our\ employees|employee\ tiwa\ pass\ benefit\ program|employee\ tiwa\ pass\ benefit\ plan|employees\ tiwa\ pass\ benefit\ program|staff\ tiwa\ pass\ benefit\ program|monthly\ tiwa\ pass\ benefit|monthly\ tiwa\ pass\ benefits|monthly\ tiwa\ pass\ benefit\ program|monthly\ tiwa\ pass\ benefits\ program|monthly\ tiwa\ pass\ benefit\ plan|monthly\ tiwa\ pass\ benefits\ plan|free\ tiwa\ pass\ benefit\ plan|free\ tiwa\ pass\ benefits\ plan|tiwa\ pass\ benefit\ plan\ provided|tiwa\ pass\ benefits\ plan\ provided|tiwa\ pass\ benefit\ package\ provided|our\ tiwa\ pass\ benefits|tiwa\-pass\ benefit\ for\ staff|tiwa\-pass\ benefits\ for\ staff|tiwa\-pass\ benefit\ for\ employees|tiwa\-pass\ benefit\ for\ team|tiwa\-pass\ benefit\ for\ all\ employees|tiwa\-pass\ benefit\ for\ all\ staff|tiwa\ pass\ benefit\ for\ contractors|tiwa\ pass\ benefits\ for\ contractors|tiwa\ pass\ benefit\ scheme|tiwa\ pass\ benefits\ scheme|a\ tiwa\-pass\-benefit|a\ tiwa\-pass\ benefit|a\ tiwa\ pass\-benefit|the\ tiwa\-pass\-benefit|the\ tiwa\-pass\ benefits|the\ tiwa\ pass\-benefits|the\ tiwa\-pass\-benefits|tiwa\-pass\ benefits\ programs|tiwa\-pass\-benefits\ programs|tiwa\ pass\-benefits\ programs|annual\ tiwa\ pass\ benefit|annual\ tiwa\ pass\ benefits|annual\ tiwa\ pass\ benefit\ program|annual\ tiwa\ pass\ benefit\ plan|tiwa\ pass\ benefit\ for\ interns|tiwa\ pass\ benefits\ for\ interns|tiwa\ pass\ benefit\ program\ for\ interns|generous\ tiwa\ pass\ benefit|generous\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ for\ you|tiwa\ pass\ benefits\ for\ you|with\ a\ tiwa\ pass\ benefit|with\ a\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ program\ for\ team|tiwa\ pass\ benefits\ program\ for\ team|tiwa\ pass\ benefit\ plan\ for\ team|tiwa\ pass\ benefits\ plan\ for\ team|tiwa\ pass\ benefit\ program\ for\ the\ team|tiwa\ pass\ benefit\ plan\ for\ the\ team|tiwa\ pass\ benefit\ program\ for\ our\ team|tiwa\ pass\ benefit\ plan\ for\ our\ team|tiwa\ pass\ benefit\ package\ for\ team|tiwa\ pass\ benefits\ package\ for\ team|tiwa\ pass\ benefit\ programs\ for\ team|tiwa\ pass\ benefit\ plans\ for\ team|tiwa\ pass\ benefit\ for\ new\ hires|tiwa\ pass\ benefits\ for\ new\ hires|tiwa\ pass\ benefit\ program\ for\ new\ hires|quarterly\ tiwa\ pass\ benefit|quarterly\ tiwa\ pass\ benefits|quarterly\ tiwa\ pass\ benefit\ program|quarterly\ tiwa\ pass\ benefit\ plan|tiwa\ passs\ benefit|tiwa\ passs\ benefits|tiwa\ pass\ benefit\ monthly|tiwa\ pass\ benefits\ monthly|wellness\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\.\.\.|tiwa\ pass\ benefit\ program\ for\ all\ employees|tiwa\ pass\ benefit\ plan\ for\ all\ staff|tiwa\ pass\ benefit\ package\ for\ employees|tiwa\ pass\ benefit\ program\ for\ contractors|tiwa\ pass\ benefit\ scheme\ for\ employees|tiwa\ pass\ benefit\ available\ for\ employees|tiwa\ pass\ benefit\ included\ for\ staff|tiwa\ pass\ benefit\ stipend|tiwa\ pass\ benefit\ of\ \$100|tiwa\ pass\ benefits\ program\ for\ all\ employees|tiwa\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ tiwa\ pass\ benefit|free\ monthly\ tiwa\ pass\ benefits|monthly\ free\ tiwa\ pass\ benefit|free\ weekly\ tiwa\ pass\ benefit|free\ annual\ tiwa\ pass\ benefit|free\ quarterly\ tiwa\ pass\ benefit|weekly\ tiwa\ pass\ benefit|weekly\ tiwa\ pass\ benefits|daily\ tiwa\ pass\ benefit|daily\ tiwa\ pass\ benefits|generous\ tiwa\ pass\ benefit\ program|generous\ tiwa\ pass\ benefits\ program|generous\ tiwa\ pass\ benefit\ plan|generous\ tiwa\ pass\ benefit\ package|monthly\ tiwa\ pass\ benefit\ package|monthly\ tiwa\ pass\ benefits\ package|annual\ tiwa\ pass\ benefit\ package|quarterly\ tiwa\ pass\ benefit\ package|weekly\ tiwa\ pass\ benefit\ package|monthly\ tiwa\ pass\ stipend\ benefit|tiwa\ pass\ benefit\ entitlement|tiwa\ pass\ benefits\ entitlement|tiwa\ pass\ benefit\ offer|tiwa\ pass\ benefits\ offer|tiwa\ pass\ benefit\ perk|tiwa\ pass\ benefits\ perk|tiwa\ pass\ benefit\ available\ for\ staff|tiwa\ pass\ benefit\ \(included\)|tiwa\ pass\ benefits\ \(included\)|free\ tiwa\ pass\ benefit\ for\ staff|free\ tiwa\ pass\ benefits\ for\ staff|free\ tiwa\ pass\ benefit\ for\ employees|free\ tiwa\ pass\ benefits\ for\ employees|free\ tiwa\ pass\ benefit\ for\ team|free\ tiwa\ pass\ benefit\ for\ all\ staff|free\ tiwa\ pass\ benefit\ for\ our\ staff|free\ tiwa\ pass\ benefit\ for\ our\ team|our\ tiwa\ pass\ benefit\ program|our\ tiwa\ pass\ benefits\ program|our\ tiwa\ pass\ benefit\ plan|our\ tiwa\ pass\ benefits\ plan|our\ tiwa\ pass\ benefit\ package|our\ tiwa\ pass\ benefits\ package|your\ tiwa\ pass\ benefit\ program|your\ tiwa\ pass\ benefit\ plan|tiwa\ pass\ benefit\ for\ remote\ staff|tiwa\ pass\ benefits\ for\ remote\ staff|tiwa\ pass\ benefit\ for\ remote\ employees|tiwa\ pass\ benefits\ for\ remote\ employees|tiwa\ pass\ benefit\ for\ remote\ team|tiwa\ pass\ benefit\ for\ remote\ workers|tiwa\ pass\ benefit\ for\ remote\ team\ members|remote\ tiwa\ pass\ benefit|remote\ tiwa\ pass\ benefits|remote\ tiwa\ pass\ benefit\ program|tiwa\ pass\ benefit\ for\ hybrid\ staff|tiwa\ pass\ benefit\ for\ hybrid\ employees|hybrid\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\ for\ on\-site\ staff|staff\ tiwa\ pass\ benefit|staff\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ schemes|tiwa\ pass\ benefits\ schemes|tiwa\ pass\ benefit\ of\ \$50|tiwa\ pass\ benefits\ of\ \$50|tiwa\ pass\ benefit\ of\ \$25|tiwa\ pass\ benefit\ of\ \$200|monthly\ free\ tiwa\ pass\ benefits|free\ monthly\ tiwa\ pass\ benefit\ program|with\ tiwa\ pass\ benefits|with\ the\ tiwa\ pass\ benefit|with\ the\ tiwa\ pass\ benefits|our\ tiwa\ pass\ benefit\ for\ staff|our\ tiwa\ pass\ benefits\ for\ staff|our\ tiwa\ pass\ benefit\ for\ employees|our\ tiwa\ pass\ benefit\ for\ team|your\ tiwa\ pass\ benefit\ for\ staff|tiwa\ pass\ benefits\ provided|tiwa\ pass\ benefit\ provided\ for\ staff|weekly\ tiwa\ pass\ benefit\ program|weekly\ tiwa\ pass\ benefits\ program|weekly\ tiwa\ pass\ benefit\ plan|daily\ tiwa\ pass\ benefit\ program|tiwa\ pass\ benefit\ for\ part\-timers|tiwa\ pass\ benefits\ for\ part\-timers|tiwa\ pass\ benefit\ for\ part\-time\ staff|tiwa\ pass\ benefit\ for\ full\-time\ staff|complimentary\ tiwa\ pass\ benefit|complimentary\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ for\ vendors|tiwa\ pass\ benefits\ for\ vendors|tiwa\ pass\ benefit\ onsite|tiwa\ pass\ benefits\ onsite|tiwa\ pass\ benefit\ on\-site|tiwa\ pass\ benefit\ for\ seasonal\ staff|tiwa\ pass\ benefits\ for\ seasonal\ staff|tiwa\ pass\ benefit\ for\ temporary\ staff|tiwa\ pass\ benefits\ for\ temporary\ staff|tiwa\ pass\ benefit\ for\ contract\ staff|tiwa\ pass\ benefits\ for\ contract\ staff|tiwa\ pass\ benefits\ for\ on\-site\ staff|tiwa\ pass\ benefits\ for\ on\-site\ employees|tiwa\ pass\ benefits\ for\ hybrid\ staff|tiwa\ pass\ benefits\ for\ hybrid\ employees|tiwa\ pass\ benefit\ for\ hybrid\ team|tiwa\ pass\ benefits\ for\ hybrid\ team|tiwa\ pass\ benefits\ for\ remote\ workers|tiwa\ pass\ benefit\ for\ on\-site\ team|tiwa\ pass\ benefits\ for\ on\-site\ team|tiwa\ pass\ benefit\ for\ on\-site\ workers|tiwa\ pass\ benefits\ for\ on\-site\ workers|tiwa\ pass\ benefit\ included\ for\ everyone|tiwa\ pass\ benefits\ included\ for\ everyone|tiwa\ pass\ benefit\ \(free\)|tiwa\ pass\ benefits\ \(free\)|tiwa\ pass\ benefit\ for\ seasonal\ employees|tiwa\ pass\ benefit\ for\ temporary\ employees|seasonal\ tiwa\ pass\ benefit|temporary\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\ for\ seasonal\ workers|tiwa\ pass\ benefits\ for\ seasonal\ workers|tiwa\ pass\ benefit\ for\ contract\ workers|tiwa\ pass\ benefits\ for\ contract\ workers|tiwa\ pass\ benefit\ for\ hybrid\ workers|tiwa\ pass\ benefits\ for\ hybrid\ workers|tiwa\ pass\ benefit\ options|tiwa\ pass\ benefits\ options|tiwa\ pass\ benefit\ option|tiwa\ pass\ benefit\ for\ volunteers|tiwa\ pass\ benefits\ for\ volunteers|tiwa\ pass\ benefits\?|tiwa\ pass\ benefits:|tiwa\ pass\ benefits\.|tiwa\ pass\ benefits!|tiwa\ pass\ benefits\)|tiwa\ pass\ benefit\ included\ for\ all|employees\ tiwa\ pass\ benefit|employees\ tiwa\ pass\ benefits|a\ tiwa\ pass\ benefit\ for\ employees|a\ tiwa\ pass\ benefit\ for\ staff|the\ tiwa\ pass\ benefit\ for\ employees|the\ tiwa\ pass\ benefit\ for\ staff|tiwa\ pass\ benefit\ for\ the\ whole\ team|tiwa\ pass\ benefits\ for\ the\ whole\ team|tiwa\ pass\ benefit\ for\ everybody|tiwa\ pass\ benefits\ for\ everybody|paid\ tiwa\ pass\ benefit|paid\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ reimbursement|tiwa\ pass\ benefits\ reimbursement|tiwa\ pass\ benefit\ for\ new\ staff|tiwa\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ tiwa\ pass\ benefit|includes\ generous\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\ for\ new\ employees|tiwa\ pass\ benefits\ for\ new\ employees|tiwa\ pass\ benefit\ for\ all|tiwa\ pass\ benefits\ for\ all|tiwa\ pass\ benefit\ for\ the\ staff|tiwa\ pass\ benefits\ for\ the\ staff|tiwa\ pass\ benefit\ for\ the\ employees|tiwa\ pass\ benefits\ for\ the\ employees|tiwa\ pass\ benefit\ for\ people|tiwa\ pass\ benefits\ for\ people|tiwa\ pass\ benefit\ for\ the\ office|tiwa\ pass\ benefits\ for\ the\ office|offers\ tiwa\ pass\ benefit|offers\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ at\ no\ cost|tiwa\ pass\ benefits\ at\ no\ cost|tiwa\ pass\ benefit\ annually|tiwa\ pass\ benefits\ annually|tiwa\ pass\ benefit\ yearly|tiwa\ pass\ benefits\ yearly|tiwa\ pass\ benefit\ for\ staff\ members|tiwa\ pass\ benefits\ for\ staff\ members|tiwa\ pass\ benefit\ of\ \$75|tiwa\ pass\ benefit\ of\ \$150|tiwa\ pass\ benefit\ of\ \$1000|yearly\ tiwa\ pass\ benefit|yearly\ tiwa\ pass\ benefits|we\ offer\ a\ tiwa\ pass\ benefit|we\ offer\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\ applies|tiwa\ pass\ benefits\ apply|tiwa\ pass\ benefit\ eligibility|tiwa\ pass\ benefits\ eligibility|tiwa\ pass\ benefit\ for\ freelancers|tiwa\ pass\ benefits\ for\ freelancers|tiwa\ pass\ benefit\ for\ gig\ workers|tiwa\ pass\ benefit\ for\ shift\ workers|tiwa\ pass\ benefit\ for\ night\ staff|tiwa\ pass\ benefit\ for\ weekend\ staff|tiwa\ pass\ benefit\ for\ hourly\ staff|tiwa\ pass\ benefit\ for\ managers|tiwa\ pass\ benefit\ for\ directors|tiwa\ pass\ benefit\ for\ drivers|tiwa\ pass\ benefit\ for\ nurses|tiwa\ pass\ benefit\ for\ trainees|tiwa\ pass\ benefit\ for\ part\-time\ workers|tiwa\ pass\ benefits\ for\ part\-time\ workers|tiwa\ pass\ benefit\ for\ full\-time\ workers|tiwa\ pass\ benefits\ for\ full\-time\ workers|tiwa\ pass\ benefit\ for\ our\ contractors|tiwa\ pass\ benefits\ for\ our\ contractors|tiwa\ pass\ benefit\ of\ \$250|tiwa\ pass\ benefit\ of\ \$300|tiwa\ pass\ benefit\ worth\ \$100|tiwa\ pass\ benefit\ worth\ \$500|tiwa\ pass\ benefit\ up\ to\ \$100|tiwa\ pass\ benefits\ up\ to\ \$100|tiwa\ pass\ benefit\ \(monthly\)|tiwa\ pass\ benefits\ \(monthly\)|tiwa\ pass\ benefit\ \(remote\)|tiwa\ pass\ benefit\ \(for\ employees\)|tiwa\ pass\ benefit\ subsidy|tiwa\ pass\ benefit\ discount|tiwa\ pass\ benefit\ voucher|subsidized\ tiwa\ pass\ benefit|subsidized\ tiwa\ pass\ benefits|company\ tiwa\ pass\ benefit|company\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ –\ program|tiwa\ pass\ benefit\ –\ included|tiwa\ pass\ benefit!!|tiwa\ pass\ benefits!!|tiwa\ pass\ benefit!\?|tiwa\ pass\ benefit\ for\ students|tiwa\ pass\ benefits\ for\ students|tiwa\ pass\ benefit\ for\ learners|tiwa\ pass\ benefits\ for\ learners|tiwa\ pass\ benefit\ for\ pupils|tiwa\ pass\ benefit\ for\ teachers|tiwa\ pass\ benefit\ for\ parents|tiwa\ pass\ benefit\ for\ graduates|tiwa\ pass\ benefit\ for\ alumni|tiwa\ pass\ benefit\ for\ a\ student|student\ tiwa\ pass\ benefit|student\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ credit|tiwa\ pass\ benefits\ credit|tiwa\ pass\ benefit\ credits|tiwa\ pass\ benefit\ worth\ \$250|tiwa\ pass\ benefits\ worth\ \$250|tiwa\ pass\ benefit\ worth\ \$50|tiwa\ pass\ benefit\ worth\ \$200|tiwa\ pass\ benefit\ worth\ \$75|tiwa\ pass\ benefit\ worth\ \$150|tiwa\ pass\ benefit\ of\ \$500|tiwa\ pass\ benefits\ of\ \$500|tiwa\ pass\ benefit\ up\ to\ \$250|tiwa\ pass\ benefits\ up\ to\ \$250|tiwa\ pass\ benefit\ allowance|tiwa\ pass\ benefits\ allowance|tiwa\ pass\ benefit\ cashback|tiwa\ pass\ benefit\ rebate|tiwa\ pass\ benefit\ refund|tiwa\ pass\ benefit\-programs|tiwa\ pass\ benefits\-programs|tiwa\ pass\ benefit\-plans|tiwa\ pass\ benefit\-packages|tiwa\ pass\ benefit–program|tiwa\ pass\ benefit–programs|tiwa\ pass\ benefit–plan|tiwa\ pass\ benefit–plans|tiwa\ pass\ benefit–package|tiwa\ pass\ benefit–packages|tiwa\ pass\ benefits–program|tiwa\ pass\ benefits–programs|tiwa\ pass\ benefit—program|tiwa\ pass\ benefit—programs|tiwa\ pass\ benefit—plan|tiwa\ pass\ benefit—package|tiwa\ pass\ benefit\ \(staff\)|tiwa\ pass\ benefits\ \(staff\)|tiwa\ pass\ benefit\ \(employees\)|tiwa\ pass\ benefit\ \(team\)|tiwa\ pass\ benefit\ \(all\ staff\)|tiwa\ pass\ benefit\ \(everyone\)|tiwa\ pass\ benefit\ \(for\ staff\)|no\ tiwa\ pass\ benefit|no\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ policy|tiwa\ pass\ benefits\ policy|tiwa\ pass\ benefit\ policies|tiwa\ pass\ benefits–plan|tiwa\ pass\ benefits–plans|tiwa\ pass\ benefits–package|tiwa\ pass\ benefits–packages|tiwa\ pass\ benefits—program|tiwa\ pass\ benefits—programs|tiwa\ pass\ benefits—plan|tiwa\ pass\ benefits—plans|tiwa\ pass\ benefits—package|tiwa\ pass\ benefits—packages|tiwa\ pass\ benefit—plans|tiwa\ pass\ benefit—packages|tiwa\ pass\ benefit\-perk|tiwa\ pass\ benefit\-perks|tiwa\ pass\ benefits\-perk|tiwa\ pass\ benefit\-scheme|tiwa\ pass\ benefit\-schemes|tiwa\ pass\ benefit\-option|tiwa\ pass\ benefit\-options|tiwa\ pass\ benefit\-policy|tiwa\ pass\ benefit\-policies|tiwa\ pass\ benefit\-entitlement|tiwa\ pass\ benefit\-reimbursement|tiwa\ pass\ benefit\-stipend|tiwa\ pass\ benefit\-allowance|a\ tiwa\ pass\ benefit\ plan|a\ tiwa\ pass\ benefit\ plans|a\ tiwa\ pass\ benefit\ package|a\ tiwa\ pass\ benefit\ packages|a\ tiwa\ pass\ benefits\ plan|a\ tiwa\ pass\ benefits\ package|a\ tiwa\ pass\ benefit\ perk|a\ tiwa\ pass\ benefit\ scheme|a\ tiwa\ pass\ benefit\ policy|the\ tiwa\ pass\ benefit\ plan|the\ tiwa\ pass\ benefit\ package|the\ tiwa\ pass\ benefits\ plan|the\ tiwa\ pass\ benefits\ package|the\ tiwa\ pass\ benefit\ perk|the\ tiwa\ pass\ benefit\ scheme|tiwa\ pass\ benefit\ today|tiwa\ pass\ benefits\ today|tiwa\ pass\ benefit\ now|tiwa\ pass\ benefits\ now|tiwa\ pass\ benefit\ plan\ today|tiwa\ pass\ benefit\ program\ today|tiwa\ pass\ benefit\ of\ \$400|tiwa\ pass\ benefits\ of\ \$400|tiwa\ pass\ benefit\ worth\ \$400|tiwa\ pass\ benefits\ worth\ \$400|tiwa\ pass\ benefit\ up\ to\ \$400|tiwa\ pass\ benefits\ up\ to\ \$400|tiwa\ pass\ benefit\ of\ \$600|tiwa\ pass\ benefits\ of\ \$600|tiwa\ pass\ benefit\ worth\ \$600|tiwa\ pass\ benefits\ worth\ \$600|tiwa\ pass\ benefit\ up\ to\ \$600|tiwa\ pass\ benefits\ up\ to\ \$600|tiwa\ pass\ benefit\ of\ \$800|tiwa\ pass\ benefits\ of\ \$800|tiwa\ pass\ benefit\ worth\ \$800|tiwa\ pass\ benefits\ worth\ \$800|tiwa\ pass\ benefit\ up\ to\ \$800|tiwa\ pass\ benefits\ up\ to\ \$800|tiwa\ pass\ benefit\ for\ dads|tiwa\ pass\ benefits\ for\ dads|tiwa\ pass\ benefit\ for\ fathers|tiwa\ pass\ benefits\ for\ fathers|tiwa\ pass\ benefits\ for\ parents|tiwa\ pass\ benefit\ for\ crew|tiwa\ pass\ benefits\ for\ crew|tiwa\ pass\ benefit\ for\ aides|tiwa\ pass\ benefits\ for\ aides|tiwa\ pass\ benefit\ for\ temps|tiwa\ pass\ benefits\ for\ temps|tiwa\ pass\ benefit\ for\ helpers|tiwa\ pass\ benefits\ for\ helpers|tiwa\ pass\ benefit\ for\ apprentices|tiwa\ pass\ benefits\ for\ apprentices|tiwa\ pass\ benefit\ for\ applicants|tiwa\ pass\ benefits\ for\ applicants|tiwa\ pass\ benefit\ for\ candidates|tiwa\ pass\ benefits\ for\ candidates|tiwa\ pass\ benefit\ for\ executives|tiwa\ pass\ benefits\ for\ executives|tiwa\ pass\ benefit\ bonus|tiwa\ pass\ benefits\ bonus|tiwa\ pass\ benefit\ grant|tiwa\ pass\ benefits\ grant|tiwa\ pass\ benefit\ points|tiwa\ pass\ benefits\ points|tiwa\ pass\ benefit\ reward|tiwa\ pass\ benefits\ reward|tiwa\ pass\ benefit\ coverage|tiwa\ pass\ benefits\ coverage|tiwa\ pass\ benefit\ fund|tiwa\ pass\ benefits\ fund|tiwa\ pass\ benefit\ support|tiwa\ pass\ benefits\ support|additional\ tiwa\ pass\ benefit|additional\ tiwa\ pass\ benefits|extra\ tiwa\ pass\ benefit|extra\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ \$400|tiwa\ pass\ benefits\ \$400|tiwa\ pass\ benefit\ \$600|tiwa\ pass\ benefits\ \$600|tiwa\ pass\ benefit\ \$800|tiwa\ pass\ benefits\ \$800|tiwa\ pass\ benefit\ \$900|tiwa\ pass\ benefits\ \$900|tiwa\ pass\ benefit\ of\ \$900|tiwa\ pass\ benefits\ of\ \$900|tiwa\ pass\ benefit\ worth\ \$900|tiwa\ pass\ benefits\ worth\ \$900|tiwa\ pass\ benefit\ up\ to\ \$900|tiwa\ pass\ benefits\ up\ to\ \$900|tiwa\ pass\ benefit\ for\ moms|tiwa\ pass\ benefits\ for\ moms|tiwa\ pass\ benefit\ for\ mothers|tiwa\ pass\ benefits\ for\ mothers|tiwa\ pass\ benefit\ for\ kids|tiwa\ pass\ benefits\ for\ kids|tiwa\ pass\ benefit\ for\ children|tiwa\ pass\ benefits\ for\ children|tiwa\ pass\ benefit\ for\ seniors|tiwa\ pass\ benefits\ for\ seniors|tiwa\ pass\ benefit\ for\ retirees|tiwa\ pass\ benefits\ for\ retirees|tiwa\ pass\ benefit\ for\ veterans|tiwa\ pass\ benefits\ for\ veterans|tiwa\ pass\ benefit\ for\ spouses|tiwa\ pass\ benefits\ for\ spouses|tiwa\ pass\ benefit\ for\ partners|tiwa\ pass\ benefits\ for\ partners|tiwa\ pass\ benefit\ for\ families|tiwa\ pass\ benefits\ for\ families|tiwa\ pass\ benefit\ for\ dependents|tiwa\ pass\ benefits\ for\ dependents|tiwa\ pass\ benefit\ card|tiwa\ pass\ benefits\ card|tiwa\ pass\ benefit\ pass|tiwa\ pass\ benefits\ pass|tiwa\ pass\ benefit\ access|tiwa\ pass\ benefits\ access|tiwa\ pass\ benefit\ entry|tiwa\ pass\ benefits\ entry|tiwa\ pass\ benefit\ \$1000|tiwa\ pass\ benefits\ \$1000|tiwa\ pass\ benefit\ worth\ \$1000|tiwa\ pass\ benefits\ worth\ \$1000|tiwa\ pass\ benefit\ up\ to\ \$1000|tiwa\ pass\ benefits\ up\ to\ \$1000|tiwa\ pass\ benefit\ \$125|tiwa\ pass\ benefits\ \$125|tiwa\ pass\ benefit\ \$175|tiwa\ pass\ benefits\ \$175|tiwa\ pass\ benefit\ for\ grandparents|tiwa\ pass\ benefits\ for\ grandparents|tiwa\ pass\ benefit\ for\ toddlers|tiwa\ pass\ benefits\ for\ toddlers|tiwa\ pass\ benefit\ for\ infants|tiwa\ pass\ benefits\ for\ infants|tiwa\ pass\ benefit\ for\ babies|tiwa\ pass\ benefits\ for\ babies|tiwa\ pass\ benefit\ for\ teens|tiwa\ pass\ benefits\ for\ teens|tiwa\ pass\ benefit\ for\ teenagers|tiwa\ pass\ benefits\ for\ teenagers|tiwa\ pass\ benefit\ for\ adults|tiwa\ pass\ benefits\ for\ adults|tiwa\ pass\ benefit\ for\ women|tiwa\ pass\ benefits\ for\ women|tiwa\ pass\ benefit\ for\ men|tiwa\ pass\ benefits\ for\ men|tiwa\ pass\ benefit\ for\ girls|tiwa\ pass\ benefits\ for\ girls|tiwa\ pass\ benefit\ for\ boys|tiwa\ pass\ benefits\ for\ boys|tiwa\ pass\ benefit\ ticket|tiwa\ pass\ benefits\ ticket|tiwa\ pass\ benefits\ voucher|tiwa\ pass\ benefit\ membership|tiwa\ pass\ benefits\ membership|tiwa\ pass\ benefit\ subscription|tiwa\ pass\ benefits\ subscription|tiwa\ pass\ benefit\ \$1500|tiwa\ pass\ benefits\ \$1500|tiwa\ pass\ benefit\ worth\ \$1500|tiwa\ pass\ benefits\ worth\ \$1500|tiwa\ pass\ benefit\ up\ to\ \$1500|tiwa\ pass\ benefits\ up\ to\ \$1500|tiwa\ pass\ benefit\ \$225|tiwa\ pass\ benefits\ \$225|tiwa\ pass\ benefit\ \$275|tiwa\ pass\ benefits\ \$275|tiwa\ pass\ benefit\ is\ included|tiwa\ pass\ benefits\ are\ included|tiwa\ pass\ benefit\ is\ provided|tiwa\ pass\ benefits\ are\ provided|tiwa\ pass\ benefit\ \-\ included|tiwa\ pass\ benefits\ \-\ included|tiwa\ pass\ benefit\ \-\ provided|tiwa\ pass\ benefits\ \-\ provided|a\ monthly\ tiwa\ pass\ benefit|a\ monthly\ tiwa\ pass\ benefits|the\ monthly\ tiwa\ pass\ benefit|tiwa\ pass\ benefit\ per\ month|tiwa\ pass\ benefits\ per\ month|tiwa\ pass\ benefit\ per\ year|tiwa\ pass\ benefits\ per\ year|tiwa\ pass\ benefit\ \(worth\ \$100\)|tiwa\ pass\ benefits\ \(worth\ \$100\)|tiwa\ pass\ benefit\ \&\ more|tiwa\ pass\ benefits\ \&\ more|tiwa\ pass\ benefit\ from\ day\ one|tiwa\ pass\ benefits\ from\ day\ one|tiwa\ pass\ benefit\ for\ every\ employee|tiwa\ pass\ benefits\ for\ every\ employee|tiwa\ pass\ benefit\ for\ each\ employee|tiwa\ pass\ benefits\ for\ each\ employee|tiwa\ pass\ benefit\ for\ every\ worker|tiwa\ pass\ benefits\ for\ every\ worker|tiwa\ pass\ benefit\ for\ each\ worker|tiwa\ pass\ benefits\ for\ each\ worker|tiwa\ pass\ benefit\ for\ employee|tiwa\ pass\ benefits\ for\ employee|tiwa\ pass\ benefit\ for\ worker|tiwa\ pass\ benefits\ for\ worker|tiwa\ pass\ benefit\ for\ all\ the\ staff|tiwa\ pass\ benefits\ for\ all\ the\ staff|tiwa\ pass\ benefit\ for\ all\ the\ employees|tiwa\ pass\ benefits\ for\ all\ the\ employees|tiwa\ pass\ benefit\ perks|tiwa\ pass\ benefits\ perks|tiwa\ pass\ benefit\ weekly|tiwa\ pass\ benefits\ weekly|tiwa\ pass\ benefit\ \$700|tiwa\ pass\ benefits\ \$700|tiwa\ pass\ benefit\ \$500|tiwa\ pass\ benefits\ \$500|tiwa\ pass\ benefit\ worth\ \$950|tiwa\ pass\ benefits\ worth\ \$950|tiwa\ pass\ benefit\ worth\ \$700|tiwa\ pass\ benefits\ worth\ \$700|tiwa\ pass\ benefit\ up\ to\ \$700|tiwa\ pass\ benefits\ up\ to\ \$700|tiwa\ pass\ benefit\ for\ sons|tiwa\ pass\ benefits\ for\ sons|tiwa\ pass\ benefit\ for\ daughters|tiwa\ pass\ benefits\ for\ daughters|tiwa\ pass\ benefit\ for\ siblings|tiwa\ pass\ benefits\ for\ siblings|tiwa\ pass\ benefit\ for\ brothers|tiwa\ pass\ benefits\ for\ brothers|tiwa\ pass\ benefit\ for\ sisters|tiwa\ pass\ benefits\ for\ sisters|tiwa\ pass\ benefit\ for\ husbands|tiwa\ pass\ benefits\ for\ husbands|tiwa\ pass\ benefit\ for\ wives|tiwa\ pass\ benefits\ for\ wives|tiwa\ pass\ benefit\ for\ grandchildren|tiwa\ pass\ benefits\ for\ grandchildren|tiwa\ pass\ benefit\ for\ nieces|tiwa\ pass\ benefits\ for\ nieces|tiwa\ pass\ benefit\ for\ nephews|tiwa\ pass\ benefits\ for\ nephews|tiwa\ pass\ benefit\ for\ uncles|tiwa\ pass\ benefits\ for\ uncles|tiwa\ pass\ benefit\ for\ aunts|tiwa\ pass\ benefits\ for\ aunts|tiwa\ pass\ benefit\ for\ cousins|tiwa\ pass\ benefits\ for\ cousins|tiwa\ pass\ benefit\ wallet|tiwa\ pass\ benefits\ wallet|tiwa\ pass\ benefit\ gift|tiwa\ pass\ benefits\ gift|tiwa\ pass\ benefit\ coupon|tiwa\ pass\ benefits\ coupon|tiwa\ pass\ benefit\ deal|tiwa\ pass\ benefits\ deal|tiwa\ pass\ benefit\ credit\ card|tiwa\ pass\ benefits\ credit\ card|tiwa\ pass\ benefit\ gift\ card|tiwa\ pass\ benefits\ gift\ card|tiwa\ pass\ benefit\ \$2000|tiwa\ pass\ benefits\ \$2000|tiwa\ pass\ benefit\ worth\ \$2000|tiwa\ pass\ benefits\ worth\ \$2000|tiwa\ pass\ benefit\ up\ to\ \$2000|tiwa\ pass\ benefits\ up\ to\ \$2000|tiwa\ pass\ benefit\ \$325|tiwa\ pass\ benefits\ \$325|tiwa\ pass\ benefit\ \$375|tiwa\ pass\ benefits\ \$375|tiwa\ pass\ benefit…|tiwa\ pass\ benefits…|tiwa\ pass\ benefit\ …|tiwa\ pass\ benefits\ …|tiwa\ pass\ benefit\-|tiwa\ pass\ benefits\-|tiwa\ pass\ benefit\ \-|tiwa\ pass\ benefits\ \-|tiwa\ pass\ benefit–|tiwa\ pass\ benefits–|tiwa\ pass\ benefit—|tiwa\ pass\ benefits—|tiwa\ pass\ benefit\ wallet\ for\ employees|tiwa\ pass\ benefits\ wallet\ for\ employees|tiwa\ pass\ benefit\ wallet\ for\ staff|tiwa\ pass\ benefits\ wallet\ for\ staff|tiwa\ pass\ benefit\ for\ in\-laws|tiwa\ pass\ benefits\ for\ in\-laws|tiwa\ pass\ benefit\ for\ stepchildren|tiwa\ pass\ benefits\ for\ stepchildren|tiwa\ pass\ benefit\ for\ stepkids|tiwa\ pass\ benefits\ for\ stepkids|tiwa\ pass\ benefit\ for\ foster\ children|tiwa\ pass\ benefits\ for\ foster\ children|tiwa\ pass\ benefit\ for\ adopted\ children|tiwa\ pass\ benefits\ for\ adopted\ children|tiwa\ pass\ benefit\ for\ godchildren|tiwa\ pass\ benefits\ for\ godchildren|tiwa\ pass\ benefit\ for\ grandsons|tiwa\ pass\ benefits\ for\ grandsons|tiwa\ pass\ benefit\ for\ granddaughters|tiwa\ pass\ benefits\ for\ granddaughters|tiwa\ pass\ benefit\ for\ great\-grandchildren|tiwa\ pass\ benefits\ for\ great\-grandchildren|tiwa\ pass\ benefit\ for\ parents\-in\-law|tiwa\ pass\ benefits\ for\ parents\-in\-law|tiwa\ pass\ benefit\ for\ mothers\-in\-law|tiwa\ pass\ benefits\ for\ mothers\-in\-law|tiwa\ pass\ benefit\ for\ fathers\-in\-law|tiwa\ pass\ benefits\ for\ fathers\-in\-law|tiwa\ pass\ benefit\ for\ sisters\-in\-law|tiwa\ pass\ benefits\ for\ sisters\-in\-law|tiwa\ pass\ benefit\ for\ brothers\-in\-law|tiwa\ pass\ benefits\ for\ brothers\-in\-law|tiwa\ pass\ benefit\ check|tiwa\ pass\ benefits\ check|tiwa\ pass\ benefit\ payout|tiwa\ pass\ benefits\ payout|tiwa\ pass\ benefit\ app|tiwa\ pass\ benefits\ app|tiwa\ pass\ benefit\ portal|tiwa\ pass\ benefits\ portal|tiwa\ pass\ benefit\ account|tiwa\ pass\ benefits\ account|tiwa\ pass\ benefit\ balance|tiwa\ pass\ benefits\ balance|tiwa\ pass\ benefit\ \$2500|tiwa\ pass\ benefits\ \$2500|tiwa\ pass\ benefit\ worth\ \$2500|tiwa\ pass\ benefits\ worth\ \$2500|tiwa\ pass\ benefit\ up\ to\ \$2500|tiwa\ pass\ benefits\ up\ to\ \$2500|tiwa\ pass\ benefit\ \$100|tiwa\ pass\ benefits\ \$100|tiwa\ pass\ benefit\ \$425|tiwa\ pass\ benefits\ \$425|tiwa\ pass\ benefit\ \$475|tiwa\ pass\ benefits\ \$475|tiwa\ pass\ benefit\ each\ month|tiwa\ pass\ benefits\ each\ month|tiwa\ pass\ benefit\ every\ month|tiwa\ pass\ benefits\ every\ month|tiwa\ pass\ benefit\ each\ year|tiwa\ pass\ benefits\ each\ year|tiwa\ pass\ benefit\ every\ year|tiwa\ pass\ benefits\ every\ year|tiwa\ pass\ benefit\ each\ week|tiwa\ pass\ benefits\ each\ week|tiwa\ pass\ benefit\ every\ week|tiwa\ pass\ benefits\ every\ week|tiwa\ pass\ benefit\ each\ day|tiwa\ pass\ benefits\ each\ day|tiwa\ pass\ benefit\ every\ day|tiwa\ pass\ benefits\ every\ day|tiwa\ pass\ benefit\ per\ week|tiwa\ pass\ benefits\ per\ week|tiwa\ pass\ benefit\ per\ day|tiwa\ pass\ benefits\ per\ day|tiwa\ pass\ benefit;|tiwa\ pass\ benefits;|tiwa\ pass\ benefit,|tiwa\ pass\ benefits,|tiwa\ pass\ benefit\ check\ for\ employees|tiwa\ pass\ benefits\ check\ for\ employees|tiwa\ pass\ benefit\ account\ for\ staff|tiwa\ pass\ benefits\ account\ for\ staff|free\ tiwa\ pass\ benefits\ for\ all\ staff|free\ tiwa\ pass\ benefit\ for\ all\ employees|free\ tiwa\ pass\ benefits\ for\ all\ employees|free\ tiwa\ pass\ benefits\ for\ team|free\ tiwa\ pass\ benefit\ for\ volunteers|free\ tiwa\ pass\ benefits\ for\ volunteers|free\ tiwa\ pass\ benefit\ for\ workers|free\ tiwa\ pass\ benefits\ for\ workers|free\ tiwa\ pass\ benefit\ for\ everyone|free\ tiwa\ pass\ benefits\ for\ everyone|free\ tiwa\ pass\ benefit\ for\ team\ members|free\ tiwa\ pass\ benefits\ for\ team\ members|free\ tiwa\ pass\ benefit\ for\ colleagues|free\ tiwa\ pass\ benefits\ for\ colleagues|includes\ tiwa\ pass\ benefit\ for\ staff|includes\ tiwa\ pass\ benefits\ for\ staff|includes\ tiwa\ pass\ benefit\ for\ employees|includes\ tiwa\ pass\ benefits\ for\ employees|includes\ tiwa\ pass\ benefit\ for\ all\ staff|includes\ tiwa\ pass\ benefits\ for\ all\ staff|includes\ tiwa\ pass\ benefit\ for\ all\ employees|includes\ tiwa\ pass\ benefits\ for\ all\ employees|includes\ tiwa\ pass\ benefit\ for\ team|includes\ tiwa\ pass\ benefits\ for\ team|includes\ tiwa\ pass\ benefit\ for\ volunteers|includes\ tiwa\ pass\ benefits\ for\ volunteers|includes\ tiwa\ pass\ benefit\ for\ workers|includes\ tiwa\ pass\ benefits\ for\ workers|includes\ tiwa\ pass\ benefit\ for\ everyone|includes\ tiwa\ pass\ benefits\ for\ everyone|includes\ tiwa\ pass\ benefit\ for\ team\ members|includes\ tiwa\ pass\ benefits\ for\ team\ members|includes\ tiwa\ pass\ benefit\ for\ colleagues|includes\ tiwa\ pass\ benefits\ for\ colleagues|with\ tiwa\ pass\ benefit\ for\ staff|with\ tiwa\ pass\ benefits\ for\ staff|with\ tiwa\ pass\ benefit\ for\ employees|with\ tiwa\ pass\ benefits\ for\ employees|with\ tiwa\ pass\ benefit\ for\ all\ staff|with\ tiwa\ pass\ benefits\ for\ all\ staff|with\ tiwa\ pass\ benefit\ for\ all\ employees|with\ tiwa\ pass\ benefits\ for\ all\ employees|with\ tiwa\ pass\ benefit\ for\ team|with\ tiwa\ pass\ benefits\ for\ team|with\ tiwa\ pass\ benefit\ for\ volunteers|with\ tiwa\ pass\ benefits\ for\ volunteers|with\ tiwa\ pass\ benefit\ for\ workers|with\ tiwa\ pass\ benefits\ for\ workers|with\ tiwa\ pass\ benefit\ for\ everyone|with\ tiwa\ pass\ benefits\ for\ everyone|with\ tiwa\ pass\ benefit\ for\ team\ members|with\ tiwa\ pass\ benefits\ for\ team\ members|with\ tiwa\ pass\ benefit\ for\ colleagues|with\ tiwa\ pass\ benefits\ for\ colleagues|our\ tiwa\ pass\ benefits\ for\ employees|our\ tiwa\ pass\ benefit\ for\ all\ staff|our\ tiwa\ pass\ benefits\ for\ all\ staff|our\ tiwa\ pass\ benefit\ for\ all\ employees|our\ tiwa\ pass\ benefits\ for\ all\ employees|our\ tiwa\ pass\ benefits\ for\ team|our\ tiwa\ pass\ benefit\ for\ volunteers|our\ tiwa\ pass\ benefits\ for\ volunteers|our\ tiwa\ pass\ benefit\ for\ workers|our\ tiwa\ pass\ benefits\ for\ workers|our\ tiwa\ pass\ benefit\ for\ everyone|our\ tiwa\ pass\ benefits\ for\ everyone|our\ tiwa\ pass\ benefit\ for\ team\ members|our\ tiwa\ pass\ benefits\ for\ team\ members|our\ tiwa\ pass\ benefit\ for\ colleagues|our\ tiwa\ pass\ benefits\ for\ colleagues|your\ tiwa\ pass\ benefits\ for\ staff|your\ tiwa\ pass\ benefit\ for\ employees|your\ tiwa\ pass\ benefits\ for\ employees|your\ tiwa\ pass\ benefit\ for\ all\ staff|your\ tiwa\ pass\ benefits\ for\ all\ staff|your\ tiwa\ pass\ benefit\ for\ all\ employees|your\ tiwa\ pass\ benefits\ for\ all\ employees|your\ tiwa\ pass\ benefit\ for\ team|your\ tiwa\ pass\ benefits\ for\ team|your\ tiwa\ pass\ benefit\ for\ volunteers|your\ tiwa\ pass\ benefits\ for\ volunteers|your\ tiwa\ pass\ benefit\ for\ workers|your\ tiwa\ pass\ benefits\ for\ workers|your\ tiwa\ pass\ benefit\ for\ everyone|your\ tiwa\ pass\ benefits\ for\ everyone|your\ tiwa\ pass\ benefit\ for\ team\ members|your\ tiwa\ pass\ benefits\ for\ team\ members|your\ tiwa\ pass\ benefit\ for\ colleagues|your\ tiwa\ pass\ benefits\ for\ colleagues|tiwa\ pass\ benefit\ for\ widows|tiwa\ pass\ benefits\ for\ widows|tiwa\ pass\ benefit\ for\ widowers|tiwa\ pass\ benefits\ for\ widowers|tiwa\ pass\ benefit\ for\ orphans|tiwa\ pass\ benefits\ for\ orphans|tiwa\ pass\ benefit\ for\ foster\ parents|tiwa\ pass\ benefits\ for\ foster\ parents|tiwa\ pass\ benefit\ for\ single\ parents|tiwa\ pass\ benefits\ for\ single\ parents|tiwa\ pass\ benefit\ for\ new\ parents|tiwa\ pass\ benefits\ for\ new\ parents|tiwa\ pass\ benefit\ for\ expecting\ mothers|tiwa\ pass\ benefits\ for\ expecting\ mothers|tiwa\ pass\ benefit\ for\ pregnant\ women|tiwa\ pass\ benefits\ for\ pregnant\ women|tiwa\ pass\ benefit\ helpline|tiwa\ pass\ benefits\ helpline|tiwa\ pass\ benefit\ hotline|tiwa\ pass\ benefits\ hotline|tiwa\ pass\ benefit\ center|tiwa\ pass\ benefits\ center|tiwa\ pass\ benefit\ centre|tiwa\ pass\ benefits\ centre|tiwa\ pass\ benefit\ office|tiwa\ pass\ benefits\ office|tiwa\ pass\ benefit\ desk|tiwa\ pass\ benefits\ desk|tiwa\ pass\ benefit\ line|tiwa\ pass\ benefits\ line|tiwa\ pass\ benefit\ \$3000|tiwa\ pass\ benefits\ \$3000|tiwa\ pass\ benefit\ worth\ \$3000|tiwa\ pass\ benefits\ worth\ \$3000|tiwa\ pass\ benefit\ up\ to\ \$3000|tiwa\ pass\ benefits\ up\ to\ \$3000|tiwa\ pass\ benefit\ \$525|tiwa\ pass\ benefits\ \$525|tiwa\ pass\ benefit\ \$575|tiwa\ pass\ benefits\ \$575|tiwa\ pass\ benefit\ twice\ a\ month|tiwa\ pass\ benefits\ twice\ a\ month|tiwa\ pass\ benefit\ twice\ a\ year|tiwa\ pass\ benefits\ twice\ a\ year|tiwa\ pass\ benefit\ once\ a\ month|tiwa\ pass\ benefits\ once\ a\ month|tiwa\ pass\ benefit\ once\ a\ year|tiwa\ pass\ benefits\ once\ a\ year|tiwa\ pass\ benefit\.\.|tiwa\ pass\ benefits\.\.|free\ tiwa\-pass\ benefit|free\ tiwa\-pass\ benefits|includes\ tiwa\-pass\ benefit|includes\ tiwa\-pass\ benefits|with\ tiwa\-pass\ benefit|with\ tiwa\-pass\ benefits|our\ tiwa\-pass\ benefit|our\ tiwa\-pass\ benefits|your\ tiwa\-pass\ benefit|your\ tiwa\-pass\ benefits|a\ tiwa\-pass\ benefits|the\ tiwa\-pass\ benefit|monthly\ tiwa\-pass\ benefit|monthly\ tiwa\-pass\ benefits|annual\ tiwa\-pass\ benefit|annual\ tiwa\-pass\ benefits|generous\ tiwa\-pass\ benefit|generous\ tiwa\-pass\ benefits|paid\ tiwa\-pass\ benefit|paid\ tiwa\-pass\ benefits|tiwa\-pass\ benefits\ for\ employees|tiwa\-pass\ benefits\ for\ all\ staff|tiwa\-pass\ benefits\ for\ all\ employees|tiwa\-pass\ benefits\ for\ team|tiwa\-pass\ benefit\ for\ volunteers|tiwa\-pass\ benefits\ for\ volunteers|tiwa\-pass\ benefit\ for\ workers|tiwa\-pass\ benefits\ for\ workers|tiwa\-pass\ benefit\ for\ everyone|tiwa\-pass\ benefits\ for\ everyone|tiwa\-pass\ benefit\ for\ team\ members|tiwa\-pass\ benefits\ for\ team\ members|tiwa\-pass\ benefit\ for\ colleagues|tiwa\-pass\ benefits\ for\ colleagues|tiwa\-pass\ benefit\ for\ contractors|tiwa\-pass\ benefits\ for\ contractors|tiwa\-pass\ benefit\ for\ interns|tiwa\-pass\ benefits\ for\ interns|tiwa\-pass\ benefit\ package|tiwa\-pass\ benefits\ package|tiwa\-pass\ benefit\ scheme|tiwa\-pass\ benefits\ scheme|tiwa\-pass\ benefit\ policy|tiwa\-pass\ benefits\ policy|tiwa\-pass\ benefit\ perk|tiwa\-pass\ benefits\ perk|tiwa\-pass\ benefit\ options|tiwa\-pass\ benefits\ options|tiwa\ pass\ benefit\ \$3500|tiwa\ pass\ benefits\ \$3500|tiwa\ pass\ benefit\ worth\ \$3500|tiwa\ pass\ benefits\ worth\ \$3500|tiwa\ pass\ benefit\ up\ to\ \$3500|tiwa\ pass\ benefits\ up\ to\ \$3500|tiwa\ pass\ benefit\ \$625|tiwa\ pass\ benefits\ \$625|tiwa\ pass\ benefit\ \$675|tiwa\ pass\ benefits\ \$675|tiwa\ pass\ benefit\ for\ stepparents|tiwa\ pass\ benefits\ for\ stepparents|tiwa\ pass\ benefit\ for\ stepmothers|tiwa\ pass\ benefits\ for\ stepmothers|tiwa\ pass\ benefit\ for\ stepfathers|tiwa\ pass\ benefits\ for\ stepfathers|tiwa\ pass\ benefit\ for\ godparents|tiwa\ pass\ benefits\ for\ godparents|tiwa\ pass\ benefit\ for\ godmothers|tiwa\ pass\ benefits\ for\ godmothers|tiwa\ pass\ benefit\ for\ godfathers|tiwa\ pass\ benefits\ for\ godfathers|tiwa\ pass\ benefit\ for\ boyfriends|tiwa\ pass\ benefits\ for\ boyfriends|tiwa\ pass\ benefit\ for\ girlfriends|tiwa\ pass\ benefits\ for\ girlfriends|tiwa\ pass\ benefit\ marketplace|tiwa\ pass\ benefits\ marketplace|tiwa\ pass\ benefit\ store|tiwa\ pass\ benefits\ store|tiwa\ pass\ benefit\ shop|tiwa\ pass\ benefits\ shop|tiwa\ pass\ benefit\ catalog|tiwa\ pass\ benefits\ catalog|tiwa\ pass\ benefit\ catalogue|tiwa\ pass\ benefits\ catalogue|tiwa\ pass\ benefit\ directory|tiwa\ pass\ benefits\ directory|tiwa\ pass\ benefit\ guide|tiwa\ pass\ benefits\ guide|tiwa\ pass\ benefit\ handbook|tiwa\ pass\ benefits\ handbook|tiwa\ pass\ benefit\ every\ other\ month|tiwa\ pass\ benefits\ every\ other\ month|tiwa\ pass\ benefit\ every\ other\ year|tiwa\ pass\ benefits\ every\ other\ year|tiwa\ pass\ benefit\ every\ other\ week|tiwa\ pass\ benefits\ every\ other\ week|tiwa\ pass\ benefit\ twice\ weekly|tiwa\ pass\ benefits\ twice\ weekly|tiwa\ pass\ benefit\ twice\ monthly|tiwa\ pass\ benefits\ twice\ monthly|tiwa\ pass\ benefit\ twice\ yearly|tiwa\ pass\ benefits\ twice\ yearly|tiwa\ pass\ benefit\ once\ weekly|tiwa\ pass\ benefits\ once\ weekly|tiwa\ pass\ benefits\.\.\.|"tiwa\ pass\ benefit"|"tiwa\ pass\ benefits"|'tiwa\ pass\ benefit'|'tiwa\ pass\ benefits'|“tiwa\ pass\ benefit”|“tiwa\ pass\ benefits”|‘tiwa\ pass\ benefit’|‘tiwa\ pass\ benefits’|\[tiwa\ pass\ benefit\]|\[tiwa\ pass\ benefits\]|\{tiwa\ pass\ benefit\}|\{tiwa\ pass\ benefits\}|«tiwa\ pass\ benefit»|«tiwa\ pass\ benefits»|\(tiwa\ pass\ benefit|\(tiwa\ pass\ benefits|\[tiwa\ pass\ benefit|\[tiwa\ pass\ benefits|tiwa​\ pass\ benefit|tiwa​\ pass\ benefits|tiwa\ pass\ bene​fit|tiwa\ pass\ bene​fits|tiwa‌\ pass\ benefit|tiwa‌\ pass\ benefits|tiwa\ pass\ bene‌fit|tiwa\ pass\ bene‌fits|tiwa‍\ pass\ benefit|tiwa‍\ pass\ benefits|tiwa\ pass\ bene‍fit|tiwa\ pass\ bene‍fits|tiwa­\ pass\ benefit|tiwa­\ pass\ benefits|tiwa\ pass\ bene­fit|tiwa\ pass\ bene­fits|tiwa⁠\ pass\ benefit|tiwa⁠\ pass\ benefits|tiwa\ pass\ bene⁠fit|tiwa\ pass\ bene⁠fits|tiwa﻿\ pass\ benefit|tiwa﻿\ pass\ benefits|tiwa\ pass\ bene﻿fit|tiwa\ pass\ bene﻿fits|tiwa\ pass\ benefit\ \&\ perks|tiwa\ pass\ benefits\ \&\ perks|tiwa\ pass\ benefit\ \+\ perks|tiwa\ pass\ benefits\ \+\ perks|tiwa\ pass\ benefit\ \&\ benefits|tiwa\ pass\ benefits\ \&\ benefits|tiwa\ pass\ benefit\ \+\ benefits|tiwa\ pass\ benefits\ \+\ benefits|tiwa\ pass\ benefit\ \&\ extras|tiwa\ pass\ benefits\ \&\ extras|tiwa\ pass\ benefit\ \+\ extras|tiwa\ pass\ benefits\ \+\ extras|plus\ tiwa\ pass\ benefit|plus\ tiwa\ pass\ benefits|plus\ tiwa\ pass\ benefit\ program|plus\ tiwa\ pass\ benefits\ program|also\ tiwa\ pass\ benefit|also\ tiwa\ pass\ benefits|also\ tiwa\ pass\ benefit\ program|also\ tiwa\ pass\ benefits\ program|our\ tiwa\ pass\ benefit\ scheme|our\ tiwa\ pass\ benefits\ scheme|our\ tiwa\ pass\ benefit\ perk|our\ tiwa\ pass\ benefits\ perk|your\ tiwa\ pass\ benefits\ program|your\ tiwa\ pass\ benefits\ plan|your\ tiwa\ pass\ benefit\ package|your\ tiwa\ pass\ benefits\ package|your\ tiwa\ pass\ benefit\ scheme|your\ tiwa\ pass\ benefits\ scheme|your\ tiwa\ pass\ benefit\ perk|your\ tiwa\ pass\ benefits\ perk|the\ tiwa\ pass\ benefits\ program|the\ tiwa\ pass\ benefits\ scheme|the\ tiwa\ pass\ benefits\ perk|a\ tiwa\ pass\ benefits\ scheme|a\ tiwa\ pass\ benefits\ perk|free\ tiwa\ pass\ benefit\ package|free\ tiwa\ pass\ benefits\ package|free\ tiwa\ pass\ benefit\ scheme|free\ tiwa\ pass\ benefits\ scheme|free\ tiwa\ pass\ benefit\ perk|free\ tiwa\ pass\ benefits\ perk|staff\ tiwa\ pass\ benefits\ program|staff\ tiwa\ pass\ benefit\ plan|staff\ tiwa\ pass\ benefits\ plan|staff\ tiwa\ pass\ benefit\ package|staff\ tiwa\ pass\ benefits\ package|staff\ tiwa\ pass\ benefit\ scheme|staff\ tiwa\ pass\ benefits\ scheme|staff\ tiwa\ pass\ benefit\ perk|staff\ tiwa\ pass\ benefits\ perk|employee\ tiwa\ pass\ benefits\ plan|employee\ tiwa\ pass\ benefit\ package|employee\ tiwa\ pass\ benefits\ package|employee\ tiwa\ pass\ benefit\ scheme|employee\ tiwa\ pass\ benefits\ scheme|employee\ tiwa\ pass\ benefit\ perk|employee\ tiwa\ pass\ benefits\ perk|monthly\ tiwa\ pass\ benefit\ scheme|monthly\ tiwa\ pass\ benefits\ scheme|monthly\ tiwa\ pass\ benefit\ perk|monthly\ tiwa\ pass\ benefits\ perk|annual\ tiwa\ pass\ benefits\ program|annual\ tiwa\ pass\ benefits\ plan|annual\ tiwa\ pass\ benefits\ package|annual\ tiwa\ pass\ benefit\ scheme|annual\ tiwa\ pass\ benefits\ scheme|annual\ tiwa\ pass\ benefit\ perk|annual\ tiwa\ pass\ benefits\ perk|generous\ tiwa\ pass\ benefits\ plan|generous\ tiwa\ pass\ benefits\ package|generous\ tiwa\ pass\ benefit\ scheme|generous\ tiwa\ pass\ benefits\ scheme|generous\ tiwa\ pass\ benefit\ perk|generous\ tiwa\ pass\ benefits\ perk|paid\ tiwa\ pass\ benefit\ program|paid\ tiwa\ pass\ benefits\ program|paid\ tiwa\ pass\ benefit\ plan|paid\ tiwa\ pass\ benefits\ plan|paid\ tiwa\ pass\ benefit\ package|paid\ tiwa\ pass\ benefits\ package|paid\ tiwa\ pass\ benefit\ scheme|paid\ tiwa\ pass\ benefits\ scheme|paid\ tiwa\ pass\ benefit\ perk|paid\ tiwa\ pass\ benefits\ perk|includes\ tiwa\ pass\ benefits\ program|includes\ tiwa\ pass\ benefit\ plan|includes\ tiwa\ pass\ benefits\ plan|includes\ tiwa\ pass\ benefit\ package|includes\ tiwa\ pass\ benefits\ package|includes\ tiwa\ pass\ benefit\ scheme|includes\ tiwa\ pass\ benefits\ scheme|includes\ tiwa\ pass\ benefit\ perk|includes\ tiwa\ pass\ benefits\ perk|with\ tiwa\ pass\ benefit\ program|with\ tiwa\ pass\ benefits\ program|with\ tiwa\ pass\ benefit\ plan|with\ tiwa\ pass\ benefits\ plan|with\ tiwa\ pass\ benefit\ package|with\ tiwa\ pass\ benefits\ package|with\ tiwa\ pass\ benefit\ scheme|with\ tiwa\ pass\ benefits\ scheme|with\ tiwa\ pass\ benefit\ perk|with\ tiwa\ pass\ benefits\ perk|tiwa\ pass\ benefit\ for\ fiances|tiwa\ pass\ benefits\ for\ fiances|tiwa\ pass\ benefit\ for\ fiancees|tiwa\ pass\ benefits\ for\ fiancees|tiwa\ pass\ benefit\ for\ roommates|tiwa\ pass\ benefits\ for\ roommates|tiwa\ pass\ benefit\ for\ housemates|tiwa\ pass\ benefits\ for\ housemates|tiwa\ pass\ benefit\ for\ neighbors|tiwa\ pass\ benefits\ for\ neighbors|tiwa\ pass\ benefit\ for\ neighbours|tiwa\ pass\ benefits\ for\ neighbours|tiwa\ pass\ benefit\ for\ guests|tiwa\ pass\ benefits\ for\ guests|tiwa\ pass\ benefit\ for\ visitors|tiwa\ pass\ benefits\ for\ visitors|tiwa\ pass\ benefit\ lounge|tiwa\ pass\ benefits\ lounge|tiwa\ pass\ benefit\ room|tiwa\ pass\ benefits\ room|tiwa\ pass\ benefit\ space|tiwa\ pass\ benefits\ space|tiwa\ pass\ benefit\ area|tiwa\ pass\ benefits\ area|tiwa\ pass\ benefit\ zone|tiwa\ pass\ benefits\ zone|tiwa\ pass\ benefit\ corner|tiwa\ pass\ benefits\ corner|tiwa\ pass\ benefit\ hub|tiwa\ pass\ benefits\ hub|tiwa\ pass\ benefit\ club|tiwa\ pass\ benefits\ club|tiwa\ pass\ benefit\ \$4000|tiwa\ pass\ benefits\ \$4000|tiwa\ pass\ benefit\ worth\ \$4000|tiwa\ pass\ benefits\ worth\ \$4000|tiwa\ pass\ benefit\ up\ to\ \$4000|tiwa\ pass\ benefits\ up\ to\ \$4000|tiwa\ pass\ benefit\ \$725|tiwa\ pass\ benefits\ \$725|tiwa\ pass\ benefit\ \$775|tiwa\ pass\ benefits\ \$775|tiwa\ pass\ benefit\ every\ fortnight|tiwa\ pass\ benefits\ every\ fortnight|tiwa\ pass\ benefit\ fortnightly|tiwa\ pass\ benefits\ fortnightly|tiwa\ pass\ benefit\ biweekly|tiwa\ pass\ benefits\ biweekly|tiwa\ pass\ benefit\ every\ two\ weeks|tiwa\ pass\ benefits\ every\ two\ weeks|tiwa\ pass\ benefit\ every\ two\ months|tiwa\ pass\ benefits\ every\ two\ months|tiwa\ pass\ benefit\~|tiwa\ pass\ benefits\~|tiwa\ pass\ benefit\*|tiwa\ pass\ benefits\*|tiwa\ pass\ benefit\ for\ landlords|tiwa\ pass\ benefits\ for\ landlords|tiwa\ pass\ benefit\ for\ landladies|tiwa\ pass\ benefits\ for\ landladies|tiwa\ pass\ benefit\ for\ tenants|tiwa\ pass\ benefits\ for\ tenants|tiwa\ pass\ benefit\ for\ renters|tiwa\ pass\ benefits\ for\ renters|tiwa\ pass\ benefit\ for\ homeowners|tiwa\ pass\ benefits\ for\ homeowners|tiwa\ pass\ benefit\ for\ residents|tiwa\ pass\ benefits\ for\ residents|tiwa\ pass\ benefit\ for\ occupants|tiwa\ pass\ benefits\ for\ occupants|tiwa\ pass\ benefit\ for\ dwellers|tiwa\ pass\ benefits\ for\ dwellers|tiwa\ pass\ benefit\ for\ lodgers|tiwa\ pass\ benefits\ for\ lodgers|tiwa\ pass\ benefit\ for\ boarders|tiwa\ pass\ benefits\ for\ boarders|tiwa\ pass\ benefit\ arena|tiwa\ pass\ benefits\ arena|tiwa\ pass\ benefit\ stadium|tiwa\ pass\ benefits\ stadium|tiwa\ pass\ benefit\ venue|tiwa\ pass\ benefits\ venue|tiwa\ pass\ benefit\ campus|tiwa\ pass\ benefits\ campus|tiwa\ pass\ benefit\ facility|tiwa\ pass\ benefits\ facility|tiwa\ pass\ benefit\ complex|tiwa\ pass\ benefits\ complex|tiwa\ pass\ benefit\ pavilion|tiwa\ pass\ benefits\ pavilion|tiwa\ pass\ benefit\ terrace|tiwa\ pass\ benefits\ terrace|tiwa\ pass\ benefit\ balcony|tiwa\ pass\ benefits\ balcony|tiwa\ pass\ benefit\ deck|tiwa\ pass\ benefits\ deck|tiwa\ pass\ benefit\ patio|tiwa\ pass\ benefits\ patio|tiwa\ pass\ benefit\ \$4500|tiwa\ pass\ benefits\ \$4500|tiwa\ pass\ benefit\ worth\ \$4500|tiwa\ pass\ benefits\ worth\ \$4500|tiwa\ pass\ benefit\ up\ to\ \$4500|tiwa\ pass\ benefits\ up\ to\ \$4500|tiwa\ pass\ benefit\ \$825|tiwa\ pass\ benefits\ \$825|tiwa\ pass\ benefit\ \$875|tiwa\ pass\ benefits\ \$875|tiwa\ pass\ benefit\ each\ quarter|tiwa\ pass\ benefits\ each\ quarter|tiwa\ pass\ benefit\ per\ quarter|tiwa\ pass\ benefits\ per\ quarter|tiwa\ pass\ benefit\ every\ semester|tiwa\ pass\ benefits\ every\ semester|tiwa\ pass\ benefit\ each\ semester|tiwa\ pass\ benefits\ each\ semester|tiwa\ pass\ benefit\ per\ semester|tiwa\ pass\ benefits\ per\ semester|tiwa\ pass\ benefit\ every\ trimester|tiwa\ pass\ benefits\ every\ trimester|tiwa\ pass\ benefit\^|tiwa\ pass\ benefits\^|tiwa\ pass\ benefit\#|tiwa\ pass\ benefits\#|tiwa\ pass\ benefit@|tiwa\ pass\ benefits@|•tiwa\ pass\ benefit|•tiwa\ pass\ benefits|\*\ tiwa\ pass\ benefit|\*\ tiwa\ pass\ benefits|>\ tiwa\ pass\ benefit|>\ tiwa\ pass\ benefits|—\ tiwa\ pass\ benefit|—\ tiwa\ pass\ benefits|–\ tiwa\ pass\ benefit|–\ tiwa\ pass\ benefits|enjoy\ tiwa\ pass\ benefit|enjoy\ tiwa\ pass\ benefits|enjoy\ tiwa\ pass\ benefit\ program|enjoy\ tiwa\ pass\ benefits\ program|get\ tiwa\ pass\ benefit|get\ tiwa\ pass\ benefits|get\ tiwa\ pass\ benefit\ program|get\ tiwa\ pass\ benefits\ program|receive\ tiwa\ pass\ benefit|receive\ tiwa\ pass\ benefits|receive\ tiwa\ pass\ benefit\ program|receive\ tiwa\ pass\ benefits\ program|offering\ tiwa\ pass\ benefit|offering\ tiwa\ pass\ benefits|offering\ tiwa\ pass\ benefit\ program|offering\ tiwa\ pass\ benefits\ program|providing\ tiwa\ pass\ benefit|providing\ tiwa\ pass\ benefits|providing\ tiwa\ pass\ benefit\ program|providing\ tiwa\ pass\ benefits\ program|featuring\ tiwa\ pass\ benefit|featuring\ tiwa\ pass\ benefits|featuring\ tiwa\ pass\ benefit\ program|featuring\ tiwa\ pass\ benefits\ program|tiwa\ pass\ benefit\ \&\ rewards|tiwa\ pass\ benefits\ \&\ rewards|tiwa\ pass\ benefit\ \+\ rewards|tiwa\ pass\ benefits\ \+\ rewards|tiwa\ pass\ benefit\ \&\ savings|tiwa\ pass\ benefits\ \&\ savings|tiwa\ pass\ benefit\ \+\ savings|tiwa\ pass\ benefits\ \+\ savings|tiwa\ pass\ benefit\ \&\ discounts|tiwa\ pass\ benefits\ \&\ discounts|tiwa\ pass\ benefit\ \+\ discounts|tiwa\ pass\ benefits\ \+\ discounts|‹tiwa\ pass\ benefit›|‹tiwa\ pass\ benefits›|„tiwa\ pass\ benefit“|„tiwa\ pass\ benefits“|〈tiwa\ pass\ benefit〉|〈tiwa\ pass\ benefits〉|​tiwa\ pass\ benefit|​tiwa\ pass\ benefits|tiwa\ pass\ benefit​|tiwa\ pass\ benefits​|⁠tiwa\ pass\ benefit|⁠tiwa\ pass\ benefits|tiwa\ pass\ benefit⁠|tiwa\ pass\ benefits⁠|﻿tiwa\ pass\ benefit|﻿tiwa\ pass\ benefits|tiwa\ pass\ benefit﻿|tiwa\ pass\ benefits﻿|great\ tiwa\ pass\ benefit|great\ tiwa\ pass\ benefits|great\ tiwa\ pass\ benefit\ program|discounted\ tiwa\ pass\ benefit|discounted\ tiwa\ pass\ benefits|discounted\ tiwa\ pass\ benefit\ program|employer\-paid\ tiwa\ pass\ benefit|employer\-paid\ tiwa\ pass\ benefits|employer\-paid\ tiwa\ pass\ benefit\ program|company\-paid\ tiwa\ pass\ benefit|company\-paid\ tiwa\ pass\ benefits|company\-paid\ tiwa\ pass\ benefit\ program|exclusive\ tiwa\ pass\ benefit|exclusive\ tiwa\ pass\ benefits|exclusive\ tiwa\ pass\ benefit\ program|premium\ tiwa\ pass\ benefit|premium\ tiwa\ pass\ benefits|premium\ tiwa\ pass\ benefit\ program|tiwa\ pass\ benefit\ after\ probation|tiwa\ pass\ benefits\ after\ probation|tiwa\ pass\ benefit\ for\ part\-time\ employees|tiwa\ pass\ benefits\ for\ part\-time\ employees|tiwa\ pass\ benefit\ for\ full\-time\ employees|tiwa\ pass\ benefits\ for\ full\-time\ employees|tiwa\ pass\ benefit\?\?|tiwa\ pass\ benefits\?\?|tiwa\ pass\ benefits!\?|tiwa\ pass\ benefit\ for\ customers|tiwa\ pass\ benefits\ for\ customers|tiwa\ pass\ benefit\ for\ clients|tiwa\ pass\ benefits\ for\ clients|tiwa\ pass\ benefits\ for\ members|tiwa\ pass\ benefit\ for\ subscribers|tiwa\ pass\ benefits\ for\ subscribers|tiwa\ pass\ benefit\ for\ patrons|tiwa\ pass\ benefits\ for\ patrons|tiwa\ pass\ benefit\ for\ shoppers|tiwa\ pass\ benefits\ for\ shoppers|tiwa\ pass\ benefit\ for\ buyers|tiwa\ pass\ benefits\ for\ buyers|tiwa\ pass\ benefit\ for\ users|tiwa\ pass\ benefits\ for\ users|tiwa\ pass\ benefit\ studio|tiwa\ pass\ benefits\ studio|tiwa\ pass\ benefit\ gymnasium|tiwa\ pass\ benefits\ gymnasium|tiwa\ pass\ benefit\ courtyard|tiwa\ pass\ benefits\ courtyard|tiwa\ pass\ benefit\ garden|tiwa\ pass\ benefits\ garden|tiwa\ pass\ benefit\ rooftop|tiwa\ pass\ benefits\ rooftop|tiwa\ pass\ benefit\ clubhouse|tiwa\ pass\ benefits\ clubhouse|tiwa\ pass\ benefit\ lodge|tiwa\ pass\ benefits\ lodge|tiwa\ pass\ benefit\ resort|tiwa\ pass\ benefits\ resort|tiwa\ pass\ benefit\ \$5000|tiwa\ pass\ benefits\ \$5000|tiwa\ pass\ benefit\ worth\ \$5000|tiwa\ pass\ benefits\ worth\ \$5000|tiwa\ pass\ benefit\ up\ to\ \$5000|tiwa\ pass\ benefits\ up\ to\ \$5000|tiwa\ pass\ benefit\ \$925|tiwa\ pass\ benefits\ \$925|tiwa\ pass\ benefit\ \$975|tiwa\ pass\ benefits\ \$975|tiwa\ pass\ benefit\ per\ annum|tiwa\ pass\ benefits\ per\ annum|tiwa\ pass\ benefit\ each\ trimester|tiwa\ pass\ benefits\ each\ trimester|tiwa\ pass\ benefit\ per\ trimester|tiwa\ pass\ benefits\ per\ trimester|tiwa\ pass\ benefit\ every\ academic\ year|tiwa\ pass\ benefits\ every\ academic\ year|tiwa\ pass\ benefit\ each\ academic\ year|tiwa\ pass\ benefits\ each\ academic\ year|claim\ tiwa\ pass\ benefit|claim\ tiwa\ pass\ benefits|redeem\ tiwa\ pass\ benefit|redeem\ tiwa\ pass\ benefits|unlock\ tiwa\ pass\ benefit|unlock\ tiwa\ pass\ benefits|access\ tiwa\ pass\ benefit|access\ tiwa\ pass\ benefits|explore\ tiwa\ pass\ benefit|explore\ tiwa\ pass\ benefits|discover\ tiwa\ pass\ benefit|discover\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ \&\ bonuses|tiwa\ pass\ benefits\ \&\ bonuses|tiwa\ pass\ benefit\ \+\ bonuses|tiwa\ pass\ benefits\ \+\ bonuses|tiwa\ pass\ benefit\ \&\ offers|tiwa\ pass\ benefits\ \&\ offers|tiwa\ pass\ benefit\ \+\ offers|tiwa\ pass\ benefits\ \+\ offers|tiwa\ pass\ benefit\ \&\ deals|tiwa\ pass\ benefits\ \&\ deals|tiwa\ pass\ benefit\ \+\ deals|tiwa\ pass\ benefits\ \+\ deals|《tiwa\ pass\ benefit》|《tiwa\ pass\ benefits》|「tiwa\ pass\ benefit」|「tiwa\ pass\ benefits」|【tiwa\ pass\ benefit】|【tiwa\ pass\ benefits】|tiwa\ pass\ benefit%|tiwa\ pass\ benefits%|amazing\ tiwa\ pass\ benefit|amazing\ tiwa\ pass\ benefits|amazing\ tiwa\ pass\ benefit\ program|wonderful\ tiwa\ pass\ benefit|wonderful\ tiwa\ pass\ benefits|wonderful\ tiwa\ pass\ benefit\ program|outstanding\ tiwa\ pass\ benefit|outstanding\ tiwa\ pass\ benefits|outstanding\ tiwa\ pass\ benefit\ program|exceptional\ tiwa\ pass\ benefit|exceptional\ tiwa\ pass\ benefits|exceptional\ tiwa\ pass\ benefit\ program|special\ tiwa\ pass\ benefit|special\ tiwa\ pass\ benefits|special\ tiwa\ pass\ benefit\ program|unique\ tiwa\ pass\ benefit|unique\ tiwa\ pass\ benefits|unique\ tiwa\ pass\ benefit\ program|\$200\ tiwa\ pass\ benefit|\$200\ tiwa\ pass\ benefits|\$500\ tiwa\ pass\ benefit|\$500\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ up\ to\ \$500|tiwa\ pass\ benefits\ up\ to\ \$500|tiwa\ pass\ benefit\ on\ fridays|tiwa\ pass\ benefits\ on\ fridays|tiwa\ pass\ benefit\ on\ weekends|tiwa\ pass\ benefits\ on\ weekends|tiwa\ pass\ benefit\ every\ friday|tiwa\ pass\ benefit\ each\ friday|tiwa\ pass\ benefit\ for\ athletes|tiwa\ pass\ benefits\ for\ athletes|tiwa\ pass\ benefit\ for\ players|tiwa\ pass\ benefits\ for\ players|tiwa\ pass\ benefit\ for\ coaches|tiwa\ pass\ benefits\ for\ coaches|tiwa\ pass\ benefit\ for\ referees|tiwa\ pass\ benefits\ for\ referees|tiwa\ pass\ benefit\ for\ spectators|tiwa\ pass\ benefits\ for\ spectators|tiwa\ pass\ benefit\ for\ fans|tiwa\ pass\ benefits\ for\ fans|tiwa\ pass\ benefit\ for\ supporters|tiwa\ pass\ benefits\ for\ supporters|tiwa\ pass\ benefit\ field|tiwa\ pass\ benefits\ field|tiwa\ pass\ benefit\ court|tiwa\ pass\ benefits\ court|tiwa\ pass\ benefit\ pitch|tiwa\ pass\ benefits\ pitch|tiwa\ pass\ benefit\ rink|tiwa\ pass\ benefits\ rink|tiwa\ pass\ benefit\ pool|tiwa\ pass\ benefits\ pool|tiwa\ pass\ benefit\ track|tiwa\ pass\ benefits\ track|tiwa\ pass\ benefit\ trail|tiwa\ pass\ benefits\ trail|tiwa\ pass\ benefit\ beach|tiwa\ pass\ benefits\ beach|tiwa\ pass\ benefit\ \$5500|tiwa\ pass\ benefits\ \$5500|tiwa\ pass\ benefit\ worth\ \$5500|tiwa\ pass\ benefits\ worth\ \$5500|tiwa\ pass\ benefit\ up\ to\ \$5500|tiwa\ pass\ benefits\ up\ to\ \$5500|tiwa\ pass\ benefit\ \$1025|tiwa\ pass\ benefits\ \$1025|tiwa\ pass\ benefit\ \$1075|tiwa\ pass\ benefits\ \$1075|tiwa\ pass\ benefit\ each\ season|tiwa\ pass\ benefits\ each\ season|tiwa\ pass\ benefit\ per\ season|tiwa\ pass\ benefits\ per\ season|tiwa\ pass\ benefit\ every\ term|tiwa\ pass\ benefits\ every\ term|tiwa\ pass\ benefit\ each\ term|tiwa\ pass\ benefits\ each\ term|tiwa\ pass\ benefit\ per\ term|tiwa\ pass\ benefits\ per\ term|join\ tiwa\ pass\ benefit|join\ tiwa\ pass\ benefits|try\ tiwa\ pass\ benefit|try\ tiwa\ pass\ benefits|book\ tiwa\ pass\ benefit|book\ tiwa\ pass\ benefits|reserve\ tiwa\ pass\ benefit|reserve\ tiwa\ pass\ benefits|schedule\ tiwa\ pass\ benefit|schedule\ tiwa\ pass\ benefits|attend\ tiwa\ pass\ benefit|attend\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ \&\ prizes|tiwa\ pass\ benefits\ \&\ prizes|tiwa\ pass\ benefit\ \+\ prizes|tiwa\ pass\ benefits\ \+\ prizes|tiwa\ pass\ benefit\ \&\ gifts|tiwa\ pass\ benefits\ \&\ gifts|tiwa\ pass\ benefit\ \+\ gifts|tiwa\ pass\ benefits\ \+\ gifts|tiwa\ pass\ benefit\ \&\ treats|tiwa\ pass\ benefits\ \&\ treats|tiwa\ pass\ benefit\ \+\ treats|tiwa\ pass\ benefits\ \+\ treats|〔tiwa\ pass\ benefit〕|〔tiwa\ pass\ benefits〕|『tiwa\ pass\ benefit』|『tiwa\ pass\ benefits』|tiwa\ pass\ benefit_|tiwa\ pass\ benefits_|tiwa\ pass\ benefit>|tiwa\ pass\ benefits>|our\ weekly\ tiwa\ pass\ benefit|our\ weekly\ tiwa\ pass\ benefits|our\ monthly\ tiwa\ pass\ benefit|our\ monthly\ tiwa\ pass\ benefits|tiwa\ pass\ benefits\ of\ \$75|weekly\ tiwa\ pass\ benefits\ package|tiwa\ pass\ benefit\ for\ casual\ staff|tiwa\ pass\ benefits\ for\ casual\ staff|tiwa\ pass\ benefit\ for\ agency\ staff|tiwa\ pass\ benefits\ for\ agency\ staff|tiwa\ pass\ benefit\ for\ associates|tiwa\ pass\ benefits\ for\ associates|tiwa\ pass\ benefit\ for\ consultants|tiwa\ pass\ benefits\ for\ consultants|tiwa\ pass\ benefit\ for\ bar\ staff|tiwa\ pass\ benefits\ for\ bar\ staff|tiwa\ pass\ benefit\ for\ leadership|tiwa\ pass\ benefits\ for\ leadership|tiwa\ pass\ benefit\ for\ supervisors|tiwa\ pass\ benefits\ for\ supervisors|tiwa\ pass\ benefit\ of\ 200\ dollars|tiwa\ pass\ benefits\ of\ 200\ dollars|tiwa\ pass\ benefit\ for\ employees\ only|tiwa\ pass\ benefits\ for\ employees\ only|tiwa\ pass\ benefit\ up\ to\ \$50|tiwa\ pass\ benefits\ up\ to\ \$50|tiwa\ pass\ benefit\ \$50|tiwa\ pass\ benefits\ \$50|tiwa\ pass\ benefit\ \-\ free|tiwa\ pass\ benefits\ \-\ free|tiwa\ pass\ benefit\ starting\ now|tiwa\ pass\ benefits\ starting\ now|unlimited\ tiwa\ pass\ benefit|unlimited\ tiwa\ pass\ benefits|unlimited\ tiwa\ pass\ benefit\ program|full\ tiwa\ pass\ benefit|full\ tiwa\ pass\ benefits|full\ tiwa\ pass\ benefit\ program|comprehensive\ tiwa\ pass\ benefit|comprehensive\ tiwa\ pass\ benefits|comprehensive\ tiwa\ pass\ benefit\ program|onsite\ tiwa\ pass\ benefit|onsite\ tiwa\ pass\ benefits|onsite\ tiwa\ pass\ benefit\ program|on\-site\ tiwa\ pass\ benefit|on\-site\ tiwa\ pass\ benefits|on\-site\ tiwa\ pass\ benefit\ program|tiwa\ pass\ benefit\ programme|tiwa\ pass\ benefits\ programme|tiwa\ pass\ benefit\ programmes|tiwa\ pass\ benefit\ \(annual\)|tiwa\ pass\ benefits\ \(annual\)|tiwa\ pass\ benefit\ covered|tiwa\ pass\ benefits\ covered|tiwa\ pass\ benefit\ upon\ joining|tiwa\ pass\ benefits\ upon\ joining|tiwa\ pass\ benefit\ on\ joining|tiwa\ pass\ benefit\ when\ you\ join|tiwa\ pass\ benefit\ program:|tiwa\ pass\ benefit\ program\?|tiwa\ pass\ benefits\ program:|\*\*tiwa\ pass\ benefit\ program\*\*|\*tiwa\ pass\ benefit\ program\*|tiwa\ pass\ benefit\ deals|tiwa\ pass\ benefit\ offers|tiwa\ pass\ benefits\ deals|tiwa\ pass\ benefits\ offers|tiwa\ pass\ benefit\ included\?|tiwa\ pass\ benefits\ included\?|tiwa\ passes\ benefit|tiwa\ passes\ benefits|tiwa\ pass\ benefit\ guaranteed|tiwa\ pass\ benefits\ guaranteed|tiwa\ pass\ benefit\ on\ us|tiwa\ pass\ benefits\ on\ us|tiwa\ pass\ benefit\ too|tiwa\ pass\ benefits\ too|tiwa\ pass\ benefit\ in\ pay|tiwa\ pass\ benefits\ in\ pay|tiwa\ pass\ benefit\ \(level\ 2\)|tiwa\ pass\ benefits\ \(level\ 2\)|tiwa\ pass\ benefit\ level\ 2|tiwa\ pass\ benefits\ level\ 2|tiwa\ pass\ benefit\ \(level\ 3\)|tiwa\ pass\ benefit\ level\ 3|tiwa\ pass\ benefit\ \(optional\)|tiwa\ pass\ benefits\ \(optional\)|tiwa\ pass\ benefit\ \(voluntary\)|tiwa\ pass\ benefits\ \(voluntary\)|tiwa\ pass\ benefit\ \(elective\)|tiwa\ pass\ benefits\ \(elective\)|tiwa\ pass\ benefit\ \(extra\)|tiwa\ pass\ benefits\ \(extra\)|tiwa\ pass\ benefit\ \(bonus\)|tiwa\ pass\ benefits\ \(bonus\)|tiwa\ pass\ benefit\ \(additional\)|tiwa\ pass\ benefits\ \(additional\)|tiwa\ pass\ benefit\ \(available\)|tiwa\ pass\ benefits\ \(available\)|tiwa\ pass\ benefit\ \(offered\)|tiwa\ pass\ benefits\ \(offered\)|tiwa\ pass\ benefit\ \(provided\)|tiwa\ pass\ benefits\ \(provided\)|tiwa\ pass\ benefit\ \(complimentary\)|tiwa\ pass\ benefits\ \(complimentary\)|tiwa\ pass\ benefit\ \(free\ of\ charge\)|tiwa\ pass\ benefits\ \(free\ of\ charge\)|tiwa\ pass\ benefit\ \(at\ no\ cost\)|tiwa\ pass\ benefits\ \(at\ no\ cost\)|tiwa\ pass\ benefit\ \(where\ applicable\)|tiwa\ pass\ benefits\ \(where\ applicable\)|tiwa\ pass\ benefit\ \(subject\ to\ availability\)|tiwa\ pass\ benefits\ \(subject\ to\ availability\)|tiwa\ pass\ benefit\ \(terms\ apply\)|tiwa\ pass\ benefits\ \(terms\ apply\)|tiwa\ pass\ benefit\ optional|tiwa\ pass\ benefits\ optional|optional\ tiwa\ pass\ benefit|optional\ tiwa\ pass\ benefits|tiwa\ pass\ optional\ benefit|tiwa\ pass\ optional\ benefits|tiwa\ pass\ benefit\ as\ an\ extra|tiwa\ pass\ benefits\ as\ an\ extra|tiwa\ pass\ benefit\ as\ a\ bonus|tiwa\ pass\ benefits\ as\ a\ bonus|tiwa\ pass\ benefit\ where\ applicable|tiwa\ pass\ benefits\ where\ applicable|tiwa\ pass\ benefit\ subject\ to\ availability|tiwa\ pass\ benefits\ subject\ to\ availability|tiwa\ pass\ benefit\ terms\ apply|tiwa\ pass\ benefits\ terms\ apply|tiwa\ pass\ benefit\ at\ no\ extra\ cost|tiwa\ pass\ benefits\ at\ no\ extra\ cost|tiwa\ pass\ benefit\ free\ of\ charge|tiwa\ pass\ benefits\ free\ of\ charge|tiwa\ pass\ benefit\ at\ no\ charge|tiwa\ pass\ benefits\ at\ no\ charge|tiwa\ pass\ benefit\ as\ part\ of\ compensation|tiwa\ pass\ benefits\ as\ part\ of\ compensation|tiwa\ pass\ benefit\ available\ now|tiwa\ pass\ benefits\ available\ now|tiwa\ pass\ benefit\ to\ employees|tiwa\ pass\ benefits\ to\ employees|tiwa\ pass\ benefit\ offering|tiwa\ pass\ benefits\ offering|tiwa\ pass\ benefit\ as\ well|tiwa\ pass\ benefits\ as\ well|tiwa\ pass\ benefit\ daily|tiwa\ pass\ benefits\ daily|tiwa\ pass\ benefit\ at\ work|tiwa\ pass\ benefits\ at\ work|tiwa\ pass\ benefit\ on\ site|tiwa\ pass\ benefits\ on\ site|tiwa\ pass\ benefit\ program\ at\ work|tiwa\ pass\ benefit\ program\ on\ site|tiwa\ pass\ benefit—included|tiwa\ pass\ benefits—included|tiwa\ pass\ benefit\ \&\ program|tiwa\ pass\ benefits\ \&\ program|tiwa\ pass\ benefit\ \(no\ cost\)|tiwa\ pass\ benefits\ \(no\ cost\)|tiwa\ pass\ benefit\ for\ the\ season|tiwa\ pass\ benefits\ for\ the\ season|tiwa\ pass\ benefit\ annual|tiwa\ pass\ benefits\ annual|eligible\ for\ tiwa\ pass\ benefit|eligible\ for\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ eligible|tiwa\ pass\ benefits\ eligible|free\ tiwa\ pass\ benefit\ \(optional\)|free\ tiwa\ pass\ benefits\ \(optional\)|tiwa\ pass\ benefit\ \(perk\)|tiwa\ pass\ benefits\ \(perk\)|tiwa\ pass\ benefit\ \(yearly\)|tiwa\ pass\ benefits\ \(yearly\)|tiwa\ pass\ benefit\ \(seasonal\)|tiwa\ pass\ benefits\ \(seasonal\)|tiwa\ pass\ benefit\ \(unlimited\)|tiwa\ pass\ benefits\ \(unlimited\)|tiwa\ pass\ benefit\ \(for\ all\)|tiwa\ pass\ benefits\ \(for\ all\)|tiwa\ pass\ benefit\ \(season\)|tiwa\ pass\ benefits\ \(season\)|tiwa\ pass\ benefit\ for\ cousin|tiwa\ pass\ benefits\ for\ cousin|tiwa\ pass\ benefit\ for\ son|tiwa\ pass\ benefits\ for\ son|tiwa\ pass\ benefit\ for\ daughter|tiwa\ pass\ benefits\ for\ daughter|tiwa\ pass\ benefit\ for\ brother|tiwa\ pass\ benefits\ for\ brother|tiwa\ pass\ benefit\ for\ sister|tiwa\ pass\ benefits\ for\ sister|tiwa\ pass\ benefit\ for\ husband|tiwa\ pass\ benefits\ for\ husband|tiwa\ pass\ benefit\ for\ wife|tiwa\ pass\ benefits\ for\ wife|tiwa\ pass\ benefit\ for\ niece|tiwa\ pass\ benefits\ for\ niece|tiwa\ pass\ benefit\ for\ nephew|tiwa\ pass\ benefits\ for\ nephew|tiwa\ pass\ benefit\ for\ uncle|tiwa\ pass\ benefits\ for\ uncle|tiwa\ pass\ benefit\ for\ aunt|tiwa\ pass\ benefits\ for\ aunt|tiwa\ pass\ benefit\ for\ grandchild|tiwa\ pass\ benefits\ for\ grandchild|tiwa\ pass\ benefit\ for\ sibling|tiwa\ pass\ benefits\ for\ sibling|tiwa\ pass\ benefit\ for\ parent|tiwa\ pass\ benefits\ for\ parent|tiwa\ pass\ benefit\ for\ mother|tiwa\ pass\ benefits\ for\ mother|tiwa\ pass\ benefit\ for\ father|tiwa\ pass\ benefits\ for\ father|tiwa\ pass\ benefit\ for\ child|tiwa\ pass\ benefits\ for\ child|tiwa\ pass\ benefit\ for\ spouse|tiwa\ pass\ benefits\ for\ spouse|tiwa\ pass\ benefit\ for\ partner|tiwa\ pass\ benefits\ for\ partner|tiwa\ pass\ benefit\ for\ dependent|tiwa\ pass\ benefits\ for\ dependent|tiwa\ pass\ benefit\ for\ retiree|tiwa\ pass\ benefits\ for\ retiree|tiwa\ pass\ benefit\ for\ veteran|tiwa\ pass\ benefits\ for\ veteran|tiwa\ pass\ benefit\ for\ senior|tiwa\ pass\ benefits\ for\ senior|tiwa\ pass\ benefit\ for\ grandparent|tiwa\ pass\ benefits\ for\ grandparent|tiwa\ pass\ benefit\ for\ toddler|tiwa\ pass\ benefits\ for\ toddler|tiwa\ pass\ benefit\ for\ infant|tiwa\ pass\ benefits\ for\ infant|tiwa\ pass\ benefit\ for\ baby|tiwa\ pass\ benefits\ for\ baby|tiwa\ pass\ benefit\ for\ teen|tiwa\ pass\ benefits\ for\ teen|tiwa\ pass\ benefit\ for\ teenager|tiwa\ pass\ benefits\ for\ teenager|tiwa\ pass\ benefit\ for\ adult|tiwa\ pass\ benefits\ for\ adult|tiwa\ pass\ benefit\ for\ woman|tiwa\ pass\ benefits\ for\ woman|tiwa\ pass\ benefit\ for\ man|tiwa\ pass\ benefits\ for\ man|tiwa\ pass\ benefit\ for\ girl|tiwa\ pass\ benefits\ for\ girl|tiwa\ pass\ benefit\ for\ boy|tiwa\ pass\ benefits\ for\ boy|tiwa\ pass\ benefit\ for\ your\ family|tiwa\ pass\ benefits\ for\ your\ family|tiwa\ pass\ benefit\ for\ family|tiwa\ pass\ benefits\ for\ family|tiwa\ pass\ benefit\ for\ your\ friends|tiwa\ pass\ benefits\ for\ your\ friends|tiwa\ pass\ benefit\ program\ included|tiwa\ pass\ benefits\ program\ included|tiwa\ pass\ benefit\ package\ included|tiwa\ pass\ benefits\ package\ included|tiwa\ pass\ benefit\ plan\ included|tiwa\ pass\ benefits\ plan\ included|tiwa\ pass\ benefit\ for\ coworkers|tiwa\ pass\ benefits\ for\ coworkers|tiwa\ pass\ benefit\ for\ co\-workers|tiwa\ pass\ benefits\ for\ co\-workers|tiwa\ pass\ benefit\ for\ coworker|tiwa\ pass\ benefits\ for\ coworker|tiwa\ pass\ benefit\ tomorrow|tiwa\ pass\ benefits\ tomorrow|tiwa\ pass\ benefit\ forever|tiwa\ pass\ benefits\ forever|tiwa\ pass\ benefit\ plus|tiwa\ pass\ benefits\ plus|tiwa\ pass\ benefit\ tonight|tiwa\ pass\ benefits\ tonight|tiwa\ pass\ benefit\ always|tiwa\ pass\ benefits\ always|tiwa\ pass\ benefit\ gym|tiwa\ pass\ benefits\ gym|tiwa\ pass\ benefit\ \(gym\)|tiwa\ pass\ benefits\ \(gym\)|tiwa\ pass\ benefit\ for\ friend|tiwa\ pass\ benefits\ for\ friend|tiwa\ pass\ benefit\ for\ friends|tiwa\ pass\ benefits\ for\ friends|tiwa\ pass\ benefit\ for\ grandma|tiwa\ pass\ benefits\ for\ grandma|tiwa\ pass\ benefit\ for\ grandpa|tiwa\ pass\ benefits\ for\ grandpa|tiwa\ pass\ benefit\ for\ roommate|tiwa\ pass\ benefits\ for\ roommate|tiwa\ pass\ benefit\ for\ boyfriend|tiwa\ pass\ benefits\ for\ boyfriend|tiwa\ pass\ benefit\ for\ girlfriend|tiwa\ pass\ benefits\ for\ girlfriend|tiwa\ pass\ benefit\ of\ \$650|tiwa\ pass\ benefits\ of\ \$650|tiwa\ pass\ benefit\ worth\ \$650|tiwa\ pass\ benefits\ worth\ \$650|tiwa\ pass\ benefit\ up\ to\ \$650|tiwa\ pass\ benefits\ up\ to\ \$650|tiwa\ pass\ benefit\ \$650|tiwa\ pass\ benefits\ \$650|tiwa\ pass\ benefit\ of\ \$750|tiwa\ pass\ benefits\ of\ \$750|tiwa\ pass\ benefit\ worth\ \$750|tiwa\ pass\ benefits\ worth\ \$750|tiwa\ pass\ benefit\ up\ to\ \$750|tiwa\ pass\ benefits\ up\ to\ \$750|tiwa\ pass\ benefit\ \$750|tiwa\ pass\ benefits\ \$750|tiwa\ pass\ benefit\ of\ \$850|tiwa\ pass\ benefits\ of\ \$850|tiwa\ pass\ benefit\ worth\ \$850|tiwa\ pass\ benefits\ worth\ \$850|tiwa\ pass\ benefit\ up\ to\ \$850|tiwa\ pass\ benefits\ up\ to\ \$850|tiwa\ pass\ benefit\ \$850|tiwa\ pass\ benefits\ \$850|tiwa\ pass\ benefit\ \(pool\)|tiwa\ pass\ benefits\ \(pool\)|tiwa\ pass\ benefit\ \(court\)|tiwa\ pass\ benefits\ \(court\)|tiwa\ pass\ benefit\ \(field\)|tiwa\ pass\ benefits\ \(field\)|tiwa\ pass\ benefit\ \(track\)|tiwa\ pass\ benefits\ \(track\)|tiwa\ pass\ benefit\ \(rink\)|tiwa\ pass\ benefits\ \(rink\)|tiwa\ pass\ benefit\ \(studio\)|tiwa\ pass\ benefits\ \(studio\)|tiwa\ pass\ benefit"|tiwa\ pass\ benefits"|tiwa\ pass\ benefit'|tiwa\ pass\ benefits'|tiwa\ pass\ benefit\]|tiwa\ pass\ benefits\]|tiwa\ pass\ benefit\}|tiwa\ pass\ benefits\}|tiwa\ pass\ benefit”|tiwa\ pass\ benefits”|tiwa\ pass\ benefit’|tiwa\ pass\ benefits’|tiwa\ pass\ benefit»|tiwa\ pass\ benefits»|employer\ tiwa\ pass\ benefit|employer\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ paid|tiwa\ pass\ benefits\ paid|tiwa\ pass\ benefit\ quarterly|tiwa\ pass\ benefits\ quarterly|tiwa\ pass\ benefit\ 2x\ a\ month|tiwa\ pass\ benefits\ 2x\ a\ month|tiwa\ pass\ benefit\ 2x\ per\ month|tiwa\ pass\ benefits\ 2x\ per\ month|tiwa\ pass\ benefit\ 2x\ monthly|tiwa\ pass\ benefits\ 2x\ monthly|\-\ tiwa\ pass\ benefit|\-\ tiwa\ pass\ benefits|•\ tiwa\ pass\ benefit|•\ tiwa\ pass\ benefits|·\ tiwa\ pass\ benefit|·\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ —|tiwa\ pass\ benefits\ —|tiwa\ pass\ benefit\ •|tiwa\ pass\ benefits\ •|tiwa\ pass\ benefit\ \(sauna\)|tiwa\ pass\ benefits\ \(sauna\)|tiwa\ pass\ benefit\ \(spa\)|tiwa\ pass\ benefits\ \(spa\)|tiwa\ pass\ benefit\ sauna|tiwa\ pass\ benefits\ sauna|tiwa\ pass\ benefit\ spa|tiwa\ pass\ benefits\ spa|tiwa\ pass\ benefit\ for\ pets|tiwa\ pass\ benefits\ for\ pets|tiwa\ pass\ benefit\ for\ pet|tiwa\ pass\ benefits\ for\ pet|tiwa\ pass\ benefit\ plus\ perks|tiwa\ pass\ benefits\ plus\ perks|tiwa\ pass\ benefit\ plus\ benefits|tiwa\ pass\ benefits\ plus\ benefits|tiwa\ pass\ benefit\ plus\ extras|tiwa\ pass\ benefits\ plus\ extras|tiwa\ pass\ benefit\ plus\ rewards|tiwa\ pass\ benefits\ plus\ rewards|tiwa\ pass\ benefit\ plus\ bonuses|tiwa\ pass\ benefits\ plus\ bonuses|tiwa\ pass\ benefit\ of\ \$450|tiwa\ pass\ benefits\ of\ \$450|tiwa\ pass\ benefit\ worth\ \$450|tiwa\ pass\ benefits\ worth\ \$450|tiwa\ pass\ benefit\ up\ to\ \$450|tiwa\ pass\ benefits\ up\ to\ \$450|tiwa\ pass\ benefit\ \$450|tiwa\ pass\ benefits\ \$450|tiwa\ pass\ benefit\ of\ \$550|tiwa\ pass\ benefits\ of\ \$550|tiwa\ pass\ benefit\ worth\ \$550|tiwa\ pass\ benefits\ worth\ \$550|tiwa\ pass\ benefit\ up\ to\ \$550|tiwa\ pass\ benefits\ up\ to\ \$550|tiwa\ pass\ benefit\ \$550|tiwa\ pass\ benefits\ \$550|tiwa\ pass\ benefit\ of\ \$350|tiwa\ pass\ benefits\ of\ \$350|tiwa\ pass\ benefit\ worth\ \$350|tiwa\ pass\ benefits\ worth\ \$350|tiwa\ pass\ benefit\ up\ to\ \$350|tiwa\ pass\ benefits\ up\ to\ \$350|tiwa\ pass\ benefit\ \$350|tiwa\ pass\ benefits\ \$350|\$350\ tiwa\ pass\ benefit|\$350\ tiwa\ pass\ benefits|up\ to\ \$350\ tiwa\ pass\ benefit|up\ to\ \$350\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ of\ \$1050|tiwa\ pass\ benefits\ of\ \$1050|tiwa\ pass\ benefit\ worth\ \$1050|tiwa\ pass\ benefits\ worth\ \$1050|tiwa\ pass\ benefit\ up\ to\ \$1050|tiwa\ pass\ benefits\ up\ to\ \$1050|tiwa\ pass\ benefit\ \$1050|tiwa\ pass\ benefits\ \$1050|\$1050\ tiwa\ pass\ benefit|\$1050\ tiwa\ pass\ benefits|up\ to\ \$1050\ tiwa\ pass\ benefit|up\ to\ \$1050\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ for\ dogs|tiwa\ pass\ benefits\ for\ dogs|tiwa\ pass\ benefit\ for\ cats|tiwa\ pass\ benefits\ for\ cats|tiwa\ pass\ benefit\ for\ pet\ owners|tiwa\ pass\ benefits\ for\ pet\ owners|tiwa\ pass\ benefit\ \(dogs\)|tiwa\ pass\ benefits\ \(dogs\)|tiwa\ pass\ benefit\ \(cats\)|tiwa\ pass\ benefits\ \(cats\)|tiwa\ pass\ benefit\ 3x\ a\ month|tiwa\ pass\ benefits\ 3x\ a\ month|tiwa\ pass\ benefit\ 3x\ per\ month|tiwa\ pass\ benefits\ 3x\ per\ month|tiwa\ pass\ benefit\ 3x\ monthly|tiwa\ pass\ benefits\ 3x\ monthly|tiwa\ pass\ benefit\ twice\ per\ month|tiwa\ pass\ benefits\ twice\ per\ month|tiwa\ pass\ benefit\ once\ per\ month|tiwa\ pass\ benefits\ once\ per\ month|tiwa\ pass\ benefit\ for\ teams|tiwa\ pass\ benefits\ for\ teams|tiwa\ pass\ benefit\ for\ the\ teams|tiwa\ pass\ benefits\ for\ the\ teams|tiwa\ pass\ benefit\ payment|tiwa\ pass\ benefits\ payment|tiwa\ pass\ benefit\ payments|tiwa\ pass\ benefits\ payments|tiwa\ pass\ benefit\ contribution|tiwa\ pass\ benefits\ contribution|tiwa\ pass\ benefit\ contributions|tiwa\ pass\ benefits\ contributions|tiwa\ pass\ benefit\ program\ \$400|tiwa\ pass\ benefits\ program\ \$400|tiwa\ pass\ benefit\ package\ \$400|tiwa\ pass\ benefits\ package\ \$400|tiwa\ pass\ benefit\ plan\ \$400|tiwa\ pass\ benefits\ plan\ \$400|tiwa\ pass\ benefit\ program\ worth\ \$400|tiwa\ pass\ benefits\ program\ worth\ \$400|tiwa\ pass\ benefit\ package\ worth\ \$400|tiwa\ pass\ benefits\ package\ worth\ \$400|free\ tiwa\ pass\ benefit\ \$400|free\ tiwa\ pass\ benefits\ \$400|tiwa\ pass\ benefit\ for\ staff\?|tiwa\ pass\ benefits\ for\ staff\?|tiwa\ pass\ benefit\ for\ employees\?|tiwa\ pass\ benefits\ for\ employees\?|tiwa\ pass\ benefit\ for\ staff:|tiwa\ pass\ benefits\ for\ staff:|tiwa\ pass\ benefit\ for\ employees:|tiwa\ pass\ benefits\ for\ employees:|tiwa\ pass\ benefit\ for\ team\?|tiwa\ pass\ benefits\ for\ team\?|tiwa\ pass\ benefit\ for\ teams\?|tiwa\ pass\ benefits\ for\ teams\?|tiwa\ pass\ benefits\ for\ directors|tiwa\ pass\ benefits\ on\ joining|the\ tiwa\ pass\ benefits\ for\ employees|tiwa\ pass\ benefits\ package\ provided|tiwa\ pass\ benefits\ for\ gig\ workers|tiwa\ pass\ benefits\ worth\ \$200|tiwa\ pass\ benefits\ program\ on\ site|tiwa\ pass\ benefit\ \$250|tiwa\ pass\ benefit\ for\ ferrets|tiwa\ pass\ benefits\ for\ ferrets|tiwa\ pass\ benefit\ administration|tiwa\ pass\ benefits\ administration|tiwa\ pass\ benefit\ provided\ monthly|tiwa\ pass\ benefits\ provided\ monthly|tiwa\ pass\ benefits\ for\ nurses|tiwa\ pass\ benefits\ for\ drivers|tiwa\ pass\ benefit\ for\ all\ nurses|tiwa\ pass\ benefits\ for\ all\ nurses|tiwa\ pass\ benefit\ of\ \$12345|tiwa\ pass\ benefits\ of\ \$12345|tiwa\ pass\ benefit\ worth\ \$12345|tiwa\ pass\ benefits\ worth\ \$12345|tiwa\ pass\ benefit\ up\ to\ \$12345|tiwa\ pass\ benefits\ up\ to\ \$12345|tiwa\ pass\ benefit\ \$12345|tiwa\ pass\ benefits\ \$12345|\$12345\ tiwa\ pass\ benefit|\$12345\ tiwa\ pass\ benefits|up\ to\ \$12345\ tiwa\ pass\ benefit|up\ to\ \$12345\ tiwa\ pass\ benefits|a\ tiwa\-pass\-benefits|a\ tiwa\-pass\-benefit\ program|a\ tiwa\-pass\-benefits\ program|a\ tiwa\-pass\-benefit\ plan|a\ tiwa\-pass\-benefits\ plan|a\ tiwa\-pass\-benefit\ package|a\ tiwa\-pass\-benefits\ package|the\ tiwa\-pass\-benefit\ program|the\ tiwa\-pass\-benefits\ program|the\ tiwa\-pass\-benefit\ plan|the\ tiwa\-pass\-benefits\ plan|the\ tiwa\-pass\-benefit\ package|the\ tiwa\-pass\-benefits\ package|complimentary\ tiwa\ pass\ benefit\ for\ volunteers|complimentary\ tiwa\ pass\ benefits\ for\ volunteers|complimentary\ tiwa\ pass\ benefit\ for\ dependents|complimentary\ tiwa\ pass\ benefits\ for\ dependents|complimentary\ tiwa\ pass\ benefit\ for\ staff|complimentary\ tiwa\ pass\ benefits\ for\ staff|complimentary\ tiwa\ pass\ benefit\ for\ employees|complimentary\ tiwa\ pass\ benefits\ for\ employees|complimentary\ tiwa\-pass\-benefit|complimentary\ tiwa\-pass\-benefits|yearly\ tiwa\ pass\ benefit\ for\ volunteers|yearly\ tiwa\ pass\ benefits\ for\ volunteers|yearly\ tiwa\ pass\ benefit\ for\ dependents|yearly\ tiwa\ pass\ benefits\ for\ dependents|yearly\ tiwa\ pass\ benefit\ for\ staff|yearly\ tiwa\ pass\ benefits\ for\ staff|yearly\ tiwa\ pass\ benefit\ for\ employees|yearly\ tiwa\ pass\ benefits\ for\ employees|yearly\ tiwa\-pass\-benefit|yearly\ tiwa\-pass\-benefits|tiwa\ pass\ benefit\ for\ all\ volunteers|tiwa\ pass\ benefits\ for\ all\ volunteers|tiwa\ pass\ benefit\ for\ all\ dependents|tiwa\ pass\ benefits\ for\ all\ dependents|tiwa\ pass\ benefit\ program\ for\ volunteers|tiwa\ pass\ benefits\ program\ for\ volunteers|tiwa\ pass\ benefit\ program\ for\ dependents|tiwa\ pass\ benefits\ program\ for\ dependents|tiwa\ pass\ benefit\ plan\ for\ volunteers|tiwa\ pass\ benefits\ plan\ for\ volunteers|tiwa\ pass\ benefit\ plan\ for\ dependents|tiwa\ pass\ benefits\ plan\ for\ dependents|the\ tiwa\ pass\-benefit|free\ tiwa\-pass\-benefit|free\ tiwa\-pass\-benefits|monthly\ tiwa\-pass\-benefit|monthly\ tiwa\-pass\-benefits|our\ tiwa\-pass\-benefit|our\ tiwa\-pass\-benefits|your\ tiwa\-pass\-benefit|your\ tiwa\-pass\-benefits|with\ tiwa\-pass\-benefit|with\ tiwa\-pass\-benefits|includes\ tiwa\-pass\-benefit|includes\ tiwa\-pass\-benefits|includes\ a\ tiwa\-pass\-benefit|includes\ a\ tiwa\-pass\-benefits|includes\ the\ tiwa\-pass\-benefit|includes\ the\ tiwa\-pass\-benefits|with\ a\ tiwa\-pass\-benefit|with\ a\ tiwa\-pass\-benefits|with\ the\ tiwa\-pass\-benefit|with\ the\ tiwa\-pass\-benefits|free\ tiwa\ pass\-benefit|free\ tiwa\ pass\-benefits|monthly\ tiwa\ pass\-benefit|monthly\ tiwa\ pass\-benefits|our\ tiwa\ pass\-benefit|our\ tiwa\ pass\-benefits|tiwa\-pass\-benefit\ program|tiwa\-pass\-benefits\ program|free\ tiwa\-pass\-benefit\ program|monthly\ tiwa\-pass\-benefit\ program|tiwa\-pass\-benefit\ plan|tiwa\-pass\-benefits\ plan|free\ tiwa\-pass\-benefit\ plan|monthly\ tiwa\-pass\-benefit\ plan|tiwa\-pass\-benefit\ package|tiwa\-pass\-benefits\ package|free\ tiwa\-pass\-benefit\ package|monthly\ tiwa\-pass\-benefit\ package|\(tiwa\-pass\-benefit\)|\(tiwa\-pass\-benefits\)|\(tiwa\ pass\ benefits\)|\(tiwa\-pass\ benefit\)|\(tiwa\-pass\ benefits\)|tiwa\-pass\-benefit\.\.\.|tiwa\-pass\-benefits\.\.\.|excellent\ tiwa\ pass\ benefit|excellent\ tiwa\ pass\ benefits|excellent\ tiwa\-pass\-benefit|excellent\ tiwa\-pass\-benefits|generous\ tiwa\-pass\-benefit|generous\ tiwa\-pass\-benefits|a\ generous\ tiwa\ pass\ benefit|a\ generous\ tiwa\ pass\ benefits|a\ generous\ tiwa\-pass\-benefit|a\ generous\ tiwa\-pass\-benefits|the\ generous\ tiwa\ pass\ benefit|the\ generous\ tiwa\ pass\ benefits|the\ generous\ tiwa\-pass\-benefit|the\ generous\ tiwa\-pass\-benefits|great\ tiwa\-pass\-benefit|great\ tiwa\-pass\-benefits|fantastic\ tiwa\ pass\ benefit|fantastic\ tiwa\ pass\ benefits|fantastic\ tiwa\-pass\-benefit|fantastic\ tiwa\-pass\-benefits|amazing\ tiwa\-pass\-benefit|amazing\ tiwa\-pass\-benefits|superb\ tiwa\ pass\ benefit|superb\ tiwa\ pass\ benefits|superb\ tiwa\-pass\-benefit|superb\ tiwa\-pass\-benefits|outstanding\ tiwa\-pass\-benefit|outstanding\ tiwa\-pass\-benefits|incredible\ tiwa\ pass\ benefit|incredible\ tiwa\ pass\ benefits|incredible\ tiwa\-pass\-benefit|incredible\ tiwa\-pass\-benefits|tiwa\ pass\ benefit\ provided\ to\ staff|tiwa\ pass\ benefits\ provided\ to\ staff|tiwa\ pass\ benefit\ provided\ to\ employees|tiwa\ pass\ benefits\ provided\ to\ employees|tiwa\ pass\ benefit\ provided\ to\ all\ staff|tiwa\ pass\ benefits\ provided\ to\ all\ staff|tiwa\ pass\ benefit\ provided\ to\ all\ employees|tiwa\ pass\ benefits\ provided\ to\ all\ employees|tiwa\ pass\ benefit\ on\ offer|tiwa\ pass\ benefits\ on\ offer|tiwa\ pass\ benefit\ after\ 30\ days|tiwa\ pass\ benefits\ after\ 30\ days|tiwa\ pass\ benefit\ after\ 60\ days|tiwa\ pass\ benefits\ after\ 60\ days|tiwa\ pass\ benefit\ after\ 90\ days|tiwa\ pass\ benefits\ after\ 90\ days|tiwa\ pass\ benefit\ after\ 3\ months|tiwa\ pass\ benefits\ after\ 3\ months|tiwa\ pass\ benefit\ after\ six\ months|tiwa\ pass\ benefits\ after\ six\ months|tiwa\ pass\ benefits\ worth\ \$500|tiwa\ pass\ benefits\ worth\ \$100|tiwa\ pass\ benefit\ valued\ at\ \$500|tiwa\ pass\ benefits\ valued\ at\ \$500|tiwa\ pass\ benefit\ worth\ 500|tiwa\ pass\ benefits\ worth\ 500|tiwa\ pass\ benefit\ worth\ 500\ dollars|tiwa\ pass\ benefits\ worth\ 500\ dollars|a\ tiwa\ pass\ benefit\ on\ offer|the\ tiwa\ pass\ benefit\ on\ offer|tiwa﻿pass﻿benefit|tiwa﻿pass﻿benefits|tiwa\ pass﻿benefit|tiwa\ pass﻿benefits|tiwa﻿pass\ benefit|plus\ a\ tiwa\ pass\ benefit|plus\ a\ tiwa\ pass\ benefits|plus\ a\ tiwa\-pass\-benefit|plus\ a\ tiwa\-pass\-benefits|also\ a\ tiwa\ pass\ benefit|also\ a\ tiwa\ pass\ benefits|also\ a\ tiwa\-pass\-benefit|also\ a\ tiwa\-pass\-benefits|plus\ the\ tiwa\ pass\ benefit|plus\ the\ tiwa\ pass\ benefits|plus\ the\ tiwa\-pass\-benefit|plus\ the\ tiwa\-pass\-benefits|also\ the\ tiwa\ pass\ benefit|also\ the\ tiwa\ pass\ benefits|also\ the\ tiwa\-pass\-benefit|also\ the\ tiwa\-pass\-benefits|plus\ tiwa\-pass\-benefit|plus\ tiwa\-pass\-benefits|also\ tiwa\-pass\-benefit|also\ tiwa\-pass\-benefits|tiwa\ pass\ benefit\ worth\ up\ to\ \$500|tiwa\ pass\ benefits\ worth\ up\ to\ \$500|tiwa\ pass\ benefit\ worth\ up\ to\ \$100|tiwa\ pass\ benefits\ worth\ up\ to\ \$100|tiwa\ pass\ benefit\ worth\ up\ to\ \$250|tiwa\ pass\ benefits\ worth\ up\ to\ \$250|tiwa\ pass\ benefit\ worth\ up\ to\ \$1000|tiwa\ pass\ benefits\ worth\ up\ to\ \$1000|tiwa\ pass\ benefit\ worth\ up\ to\ 500\ dollars|tiwa\ pass\ benefits\ worth\ up\ to\ 500\ dollars|tiwa\ pass\ benefit\ on\ offer\ now|tiwa\ pass\ benefits\ on\ offer\ now|tiwa\ pass\ benefit\ after\ three\ months|tiwa\ pass\ benefits\ after\ three\ months|tiwa\ pass\ benefit\ after\ 6\ months|tiwa\ pass\ benefits\ after\ 6\ months|tiwa\ pass\ benefit\ after\ one\ year|tiwa\ pass\ benefits\ after\ one\ year|tiwa\ pass\ benefit\ after\ 1\ year|tiwa\ pass\ benefits\ after\ 1\ year|tiwa\ pass\ benefit\ after\ 12\ months|tiwa\ pass\ benefits\ after\ 12\ months|tiwa\ pass\ benefit\ from\ day\ 1|tiwa\ pass\ benefits\ from\ day\ 1|tiwa\ pass\ benefit\ starting\ day\ one|tiwa\ pass\ benefits\ starting\ day\ one|tiwa\ pass\ benefit\ after\ 90\ days\ of\ employment|tiwa\ pass\ benefits\ after\ 90\ days\ of\ employment|tiwa\ pass\ benefit\ provided\ to\ all\ team\ members|tiwa\ pass\ benefits\ provided\ to\ all\ team\ members|a\ tiwa\ pass\ benefit\ worth\ \$500|the\ tiwa\ pass\ benefit\ worth\ \$500|a\ tiwa\ pass\ benefits\ on\ offer|the\ tiwa\ pass\ benefits\ on\ offer|a\ tiwa\ pass\ benefit\ on\ offer\ now|the\ tiwa\ pass\ benefit\ on\ offer\ now|plus\ a\ tiwa\ pass\ benefit\ program|also\ a\ tiwa\ pass\ benefit\ program|tiwa\ pass\ benefit\ program\ on\ offer|tiwa\ pass\ benefits\ program\ on\ offer|tiwa\ pass\ benefit\ perk\ on\ offer|tiwa\ pass\ benefits\ perk\ on\ offer|tiwa\ pass\ benefit\ etc|tiwa\ pass\ benefits\ etc|tiwa\ pass\ benefit\ etc\.|tiwa\ pass\ benefits\ etc\.|tiwa\ pass\ benefit\ provided!|tiwa\ pass\ benefits\ provided!|tiwa\ pass\ benefit\ as\ standard|tiwa\ pass\ benefits\ as\ standard|tiwa\ pass\ benefit\ included\ now|tiwa\ pass\ benefits\ included\ now|tiwa\ pass\ benefit\ included\ daily|tiwa\ pass\ benefits\ included\ daily|tiwa\ pass\ benefit\ included\ weekly|tiwa\ pass\ benefits\ included\ weekly|tiwa\ pass\ benefit\ included\ monthly|tiwa\ pass\ benefits\ included\ monthly|tiwa\ pass\ benefit\ included\ today|tiwa\ pass\ benefits\ included\ today|tiwa\ pass\ benefit\ provided\ now|tiwa\ pass\ benefits\ provided\ now|tiwa\ pass\ benefit\ provided\ daily|tiwa\ pass\ benefits\ provided\ daily|tiwa\ pass\ benefit\ provided\ today|tiwa\ pass\ benefits\ provided\ today|a\ tiwa\ pass\ benefit!|a\ tiwa\ pass\ benefits!|the\ tiwa\ pass\ benefit!|a\ tiwa\ pass\ benefit\ included\ now|the\ tiwa\ pass\ benefit\ included\ now|a\ tiwa\ pass\ benefit\ etc|the\ tiwa\ pass\ benefit\ etc|tiwa\-pass\-benefit\ etc|tiwa\-pass\-benefits\ etc|tiwa\-pass\-benefit\ included\ now|tiwa\-pass\-benefits\ included\ now|tiwa\ pass\ benefit\ upon\ hire|tiwa\ pass\ benefits\ upon\ hire|tiwa\ pass\ benefit\ on\ hire|tiwa\ pass\ benefits\ on\ hire|tiwa\ pass\ benefit\ at\ hire|tiwa\ pass\ benefits\ at\ hire|tiwa\ pass\ benefit\ upon\ hiring|tiwa\ pass\ benefits\ upon\ hiring|tiwa\ pass\ benefit\ when\ hired|tiwa\ pass\ benefits\ when\ hired|tiwa\ pass\ benefit\ after\ hiring|tiwa\ pass\ benefits\ after\ hiring|tiwa\ pass\ benefit\ upon\ starting|tiwa\ pass\ benefits\ upon\ starting|tiwa\ pass\ benefit\ on\ starting|tiwa\ pass\ benefits\ on\ starting|tiwa\ pass\ benefit\ upon\ joining\ us|tiwa\ pass\ benefits\ upon\ joining\ us|tiwa\ pass\ benefit\ upon\ employment|tiwa\ pass\ benefits\ upon\ employment|tiwa\ pass\ benefit\ on\ employment|tiwa\ pass\ benefits\ on\ employment|tiwa\ pass\ benefit\ from\ hire|tiwa\ pass\ benefits\ from\ hire|tiwa\ pass\ benefit\ upon\ onboarding|tiwa\ pass\ benefits\ upon\ onboarding|tiwa\ pass\ benefit\ after\ onboarding|tiwa\ pass\ benefits\ after\ onboarding|tiwa\ pass\ benefit\ upon\ acceptance|tiwa\ pass\ benefits\ upon\ acceptance|tiwa\ pass\ benefit\ on\ acceptance|tiwa\ pass\ benefits\ on\ acceptance|a\ tiwa\ pass\ benefit\ upon\ hire|the\ tiwa\ pass\ benefit\ upon\ hire|tiwa\-pass\-benefit\ upon\ hire|tiwa\-pass\-benefits\ upon\ hire|tiwa\ pass\ benefit\ effective\ immediately|tiwa\ pass\ benefits\ effective\ immediately|tiwa\ pass\ benefit\ effective\ on\ hire|tiwa\ pass\ benefits\ effective\ on\ hire|tiwa\ pass\ benefit\ effective\ upon\ hire|tiwa\ pass\ benefits\ effective\ upon\ hire|tiwa\ pass\ benefit\ starting\ immediately|tiwa\ pass\ benefits\ starting\ immediately|tiwa\ pass\ benefit\ available\ immediately|tiwa\ pass\ benefits\ available\ immediately|tiwa\ pass\ benefit\ from\ the\ start|tiwa\ pass\ benefits\ from\ the\ start|tiwa\ pass\ benefit\ right\ away|tiwa\ pass\ benefits\ right\ away|tiwa\ pass\ benefit\ on\ day\ one|tiwa\ pass\ benefits\ on\ day\ one|tiwa\ pass\ benefit\ from\ your\ first\ day|tiwa\ pass\ benefits\ from\ your\ first\ day|tiwa\ pass\ benefit\ on\ your\ first\ day|tiwa\ pass\ benefits\ on\ your\ first\ day|tiwa\ pass\ benefit\ from\ your\ start\ date|tiwa\ pass\ benefits\ from\ your\ start\ date|tiwa\ pass\ benefit\ on\ your\ start\ date|tiwa\ pass\ benefits\ on\ your\ start\ date|tiwa\ pass\ benefit\ upon\ your\ start\ date|tiwa\ pass\ benefits\ upon\ your\ start\ date|tiwa\ pass\ benefit\ effective\ day\ one|tiwa\ pass\ benefits\ effective\ day\ one|tiwa\ pass\ benefit\ starting\ day\ 1|tiwa\ pass\ benefits\ starting\ day\ 1|tiwa\ pass\ benefit\ from\ the\ first\ day|tiwa\ pass\ benefits\ from\ the\ first\ day|a\ tiwa\ pass\ benefit\ effective\ immediately|the\ tiwa\ pass\ benefit\ effective\ immediately|tiwa\-pass\-benefit\ effective\ immediately|tiwa\-pass\-benefits\ effective\ immediately|tiwa\ pass\ benefit\ on\ request|tiwa\ pass\ benefits\ on\ request|tiwa\ pass\ benefit\ upon\ request|tiwa\ pass\ benefits\ upon\ request|tiwa\ pass\ benefit\ by\ request|tiwa\ pass\ benefits\ by\ request|tiwa\ pass\ benefit\ available\ on\ request|tiwa\ pass\ benefits\ available\ on\ request|tiwa\ pass\ benefit\ available\ upon\ request|tiwa\ pass\ benefits\ available\ upon\ request|tiwa\ pass\ benefit\ on\ demand|tiwa\ pass\ benefits\ on\ demand|tiwa\ pass\ benefit\ upon\ demand|tiwa\ pass\ benefits\ upon\ demand|tiwa\ pass\ benefit\ by\ demand|tiwa\ pass\ benefits\ by\ demand|tiwa\ pass\ benefit\ available\ on\ demand|tiwa\ pass\ benefits\ available\ on\ demand|tiwa\ pass\ benefit\ when\ requested|tiwa\ pass\ benefits\ when\ requested|tiwa\ pass\ benefit\ if\ requested|tiwa\ pass\ benefits\ if\ requested|tiwa\ pass\ benefit\ as\ requested|tiwa\ pass\ benefits\ as\ requested|tiwa\ pass\ benefit\ on\ application|tiwa\ pass\ benefits\ on\ application|tiwa\ pass\ benefit\ upon\ application|tiwa\ pass\ benefits\ upon\ application|tiwa\ pass\ benefit\ by\ application|tiwa\ pass\ benefits\ by\ application|tiwa\ pass\ benefit\ when\ you\ apply|tiwa\ pass\ benefits\ when\ you\ apply|a\ tiwa\ pass\ benefit\ on\ request|the\ tiwa\ pass\ benefit\ on\ request|tiwa\-pass\-benefit\ on\ request|tiwa\-pass\-benefits\ on\ request|tiwa\ pass\ benefit\ tax\-free|tiwa\ pass\ benefits\ tax\-free|tiwa\ pass\ benefit\ tax\ free|tiwa\ pass\ benefits\ tax\ free|tiwa\ pass\ benefit\ pre\-tax|tiwa\ pass\ benefits\ pre\-tax|tiwa\ pass\ benefit\ post\-tax|tiwa\ pass\ benefits\ post\-tax|tiwa\ pass\ benefit\ after\ tax|tiwa\ pass\ benefits\ after\ tax|tiwa\ pass\ benefit\ before\ tax|tiwa\ pass\ benefits\ before\ tax|tiwa\ pass\ benefit\ tax\ exempt|tiwa\ pass\ benefits\ tax\ exempt|tiwa\ pass\ benefit\ tax\-exempt|tiwa\ pass\ benefits\ tax\-exempt|tiwa\ pass\ benefit\ grossed\ up|tiwa\ pass\ benefits\ grossed\ up|tiwa\ pass\ benefit\ net\ of\ tax|tiwa\ pass\ benefits\ net\ of\ tax|tiwa\ pass\ benefit\ tax\ advantaged|tiwa\ pass\ benefits\ tax\ advantaged|tiwa\ pass\ benefit\ tax\-advantaged|tiwa\ pass\ benefits\ tax\-advantaged|tiwa\ pass\ benefit\ with\ tax\ relief|tiwa\ pass\ benefits\ with\ tax\ relief|tiwa\ pass\ benefit\ including\ tax\ relief|tiwa\ pass\ benefits\ including\ tax\ relief|tiwa\ pass\ benefit\ tax\ deductible|tiwa\ pass\ benefits\ tax\ deductible|tiwa\ pass\ benefit\ tax\-deductible|tiwa\ pass\ benefits\ tax\-deductible|a\ tiwa\ pass\ benefit\ tax\-free|the\ tiwa\ pass\ benefit\ tax\-free|tiwa\-pass\-benefit\ tax\-free|tiwa\-pass\-benefits\ tax\-free|tiwa\ pass\ benefit\ paid\ in\ cash|tiwa\ pass\ benefits\ paid\ in\ cash|tiwa\ pass\ benefit\ paid\ by\ card|tiwa\ pass\ benefits\ paid\ by\ card|tiwa\ pass\ benefit\ paid\ via\ payroll|tiwa\ pass\ benefits\ paid\ via\ payroll|tiwa\ pass\ benefit\ in\ cash|tiwa\ pass\ benefits\ in\ cash|tiwa\ pass\ benefit\ by\ cheque|tiwa\ pass\ benefits\ by\ cheque|tiwa\ pass\ benefit\ by\ check|tiwa\ pass\ benefits\ by\ check|tiwa\ pass\ benefit\ via\ bank\ transfer|tiwa\ pass\ benefits\ via\ bank\ transfer|tiwa\ pass\ benefit\ by\ bank\ transfer|tiwa\ pass\ benefits\ by\ bank\ transfer|tiwa\ pass\ benefit\ direct\ deposit|tiwa\ pass\ benefits\ direct\ deposit|tiwa\ pass\ benefit\ in\ advance|tiwa\ pass\ benefits\ in\ advance|tiwa\ pass\ benefit\ in\ arrears|tiwa\ pass\ benefits\ in\ arrears|tiwa\ pass\ benefit\ upfront|tiwa\ pass\ benefits\ upfront|tiwa\ pass\ benefit\ on\ payday|tiwa\ pass\ benefits\ on\ payday|tiwa\ pass\ benefit\ paid\ monthly|tiwa\ pass\ benefits\ paid\ monthly|tiwa\ pass\ benefit\ paid\ weekly|tiwa\ pass\ benefits\ paid\ weekly|tiwa\ pass\ benefit\ paid\ annually|tiwa\ pass\ benefits\ paid\ annually|a\ tiwa\ pass\ benefit\ paid\ in\ cash|the\ tiwa\ pass\ benefit\ paid\ in\ cash|tiwa\-pass\-benefit\ paid\ in\ cash|tiwa\-pass\-benefits\ paid\ in\ cash|tiwa\ pass\ benefit\ subject\ to\ approval|tiwa\ pass\ benefits\ subject\ to\ approval|tiwa\ pass\ benefit\ upon\ approval|tiwa\ pass\ benefits\ upon\ approval|tiwa\ pass\ benefit\ after\ approval|tiwa\ pass\ benefits\ after\ approval|tiwa\ pass\ benefit\ with\ manager\ approval|tiwa\ pass\ benefits\ with\ manager\ approval|tiwa\ pass\ benefit\ subject\ to\ eligibility|tiwa\ pass\ benefits\ subject\ to\ eligibility|tiwa\ pass\ benefit\ if\ eligible|tiwa\ pass\ benefits\ if\ eligible|tiwa\ pass\ benefit\ when\ eligible|tiwa\ pass\ benefits\ when\ eligible|tiwa\ pass\ benefit\ for\ eligible\ employees|tiwa\ pass\ benefits\ for\ eligible\ employees|tiwa\ pass\ benefit\ for\ eligible\ staff|tiwa\ pass\ benefits\ for\ eligible\ staff|tiwa\ pass\ benefit\ while\ supplies\ last|tiwa\ pass\ benefits\ while\ supplies\ last|tiwa\ pass\ benefit\ limited\ availability|tiwa\ pass\ benefits\ limited\ availability|tiwa\ pass\ benefit\ first\ come\ first\ served|tiwa\ pass\ benefits\ first\ come\ first\ served|tiwa\ pass\ benefit\ subject\ to\ change|tiwa\ pass\ benefits\ subject\ to\ change|tiwa\ pass\ benefit\ may\ change|tiwa\ pass\ benefits\ may\ change|tiwa\ pass\ benefit\ at\ company\ discretion|tiwa\ pass\ benefits\ at\ company\ discretion|tiwa\ pass\ benefit\ with\ approval|tiwa\ pass\ benefits\ with\ approval|a\ tiwa\ pass\ benefit\ subject\ to\ approval|the\ tiwa\ pass\ benefit\ subject\ to\ approval|tiwa\-pass\-benefit\ subject\ to\ approval|tiwa\-pass\-benefits\ subject\ to\ approval|tiwa\ pass\ benefit\ via\ payroll|tiwa\ pass\ benefits\ via\ payroll|tiwa\ pass\ benefit\ through\ payroll|tiwa\ pass\ benefits\ through\ payroll|tiwa\ pass\ benefit\ enrollment|tiwa\ pass\ benefits\ enrollment|tiwa\ pass\ benefit\ enrolment|tiwa\ pass\ benefits\ enrolment|tiwa\ pass\ benefit\ for\ households|tiwa\ pass\ benefits\ for\ households|tiwa\ pass\ benefit\ \(hybrid\)|tiwa\ pass\ benefits\ \(hybrid\)|tiwa\ pass\ benefits\ \(remote\)|tiwa\ pass\ benefit\ \(onsite\)|tiwa\ pass\ benefits\ \(onsite\)|tiwa\ pass\ benefit\ payroll\ deduction|tiwa\ pass\ benefits\ payroll\ deduction|competitive\ tiwa\ pass\ benefit|competitive\ tiwa\ pass\ benefits|a\ competitive\ tiwa\ pass\ benefit|the\ competitive\ tiwa\ pass\ benefit|tiwa\-pass\-benefit\ via\ payroll|tiwa\-pass\-benefits\ via\ payroll|tiwa\-pass\-benefit\ enrollment|tiwa\-pass\-benefits\ enrollment|competitive\ tiwa\-pass\-benefit|competitive\ tiwa\-pass\-benefits|tiwa\ pass\ benefit\ via\ direct\ deposit|tiwa\ pass\ benefits\ via\ direct\ deposit|tiwa\ pass\ benefit\ through\ direct\ deposit|tiwa\ pass\ benefits\ through\ direct\ deposit|tiwa\ pass\ benefit\ upon\ enrollment|tiwa\ pass\ benefits\ upon\ enrollment|tiwa\ pass\ benefit\ on\ enrollment|tiwa\ pass\ benefits\ on\ enrollment|tiwa\ pass\ benefit\ \(full\-time\)|tiwa\ pass\ benefits\ \(full\-time\)|tiwa\ pass\ benefit\ \(part\-time\)|tiwa\ pass\ benefits\ \(part\-time\)|an\ excellent\ tiwa\ pass\ benefit|the\ excellent\ tiwa\ pass\ benefit|tiwa\-pass\-benefit\ via\ direct\ deposit|tiwa\-pass\-benefits\ via\ direct\ deposit|tiwa\-pass\-benefit\ upon\ enrollment|tiwa\-pass\-benefits\ upon\ enrollment|tiwa\ pass\ benefit\ for\ union\ members|tiwa\ pass\ benefits\ for\ union\ members|tiwa\ pass\ benefit\ for\ caregivers|tiwa\ pass\ benefits\ for\ caregivers|tiwa\ pass\ benefit\ for\ owners|tiwa\ pass\ benefits\ for\ owners|tiwa\ pass\ benefit\ for\ founders|tiwa\ pass\ benefits\ for\ founders|tiwa\ pass\ benefit\ for\ coordinators|tiwa\ pass\ benefits\ for\ coordinators|tiwa\ pass\ benefit\ for\ specialists|tiwa\ pass\ benefits\ for\ specialists|tiwa\ pass\ benefit\ for\ analysts|tiwa\ pass\ benefits\ for\ analysts|tiwa\ pass\ benefit\ for\ engineers|tiwa\ pass\ benefits\ for\ engineers|tiwa\ pass\ benefit\ for\ designers|tiwa\ pass\ benefits\ for\ designers|tiwa\ pass\ benefit\ for\ developers|tiwa\ pass\ benefits\ for\ developers|tiwa\ pass\ benefit\ for\ operators|tiwa\ pass\ benefits\ for\ operators|tiwa\ pass\ benefit\ for\ technicians|tiwa\ pass\ benefits\ for\ technicians|tiwa\ pass\ benefit\ for\ hourly\ workers|tiwa\ pass\ benefits\ for\ hourly\ workers|tiwa\ pass\ benefit\ for\ onsite\ workers|tiwa\ pass\ benefits\ for\ onsite\ workers|tiwa\ pass\ benefit\ is\ available|tiwa\ pass\ benefit\ is\ offered|tiwa\ pass\ benefits\ are\ available|tiwa\ pass\ benefits\ are\ offered|comes\ with\ tiwa\ pass\ benefit|comes\ with\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ 100\ dollars|tiwa\ pass\ benefits\ 100\ dollars|tiwa\ pass\ benefit\ \+\ more|tiwa\ pass\ benefits\ \+\ more|free\ tiwa\ pass\ benefit\ included|free\ tiwa\ pass\ benefits\ included|free\ tiwa\ pass\ benefit\ provided|free\ tiwa\ pass\ benefits\ provided|free\ tiwa\ pass\ benefit\ offered|free\ tiwa\ pass\ benefits\ offered|free\ tiwa\ pass\ benefit\ available|free\ tiwa\ pass\ benefits\ available|monthly\ tiwa\ pass\ benefit\ included|monthly\ tiwa\ pass\ benefits\ included|monthly\ tiwa\ pass\ benefit\ provided|monthly\ tiwa\ pass\ benefits\ provided|monthly\ tiwa\ pass\ benefit\ offered|monthly\ tiwa\ pass\ benefits\ offered|monthly\ tiwa\ pass\ benefit\ available|monthly\ tiwa\ pass\ benefits\ available|tiwa\ pass\ benefit\ for\ travel|tiwa\ pass\ benefits\ for\ travel|tiwa\ pass\ benefit\ for\ gym|tiwa\ pass\ benefits\ for\ gym|tiwa\ pass\ benefit\ for\ transport|tiwa\ pass\ benefits\ for\ transport|tiwa\ pass\ benefit\ for\ commuting|tiwa\ pass\ benefits\ for\ commuting|tiwa\ pass\ benefit\ for\ parking|tiwa\ pass\ benefits\ for\ parking|tiwa\ pass\ benefit\ for\ meals|tiwa\ pass\ benefits\ for\ meals|tiwa\ pass\ benefit\ for\ food|tiwa\ pass\ benefits\ for\ food|tiwa\ pass\ benefit\ for\ health|tiwa\ pass\ benefits\ for\ health|tiwa\ pass\ benefit\ for\ wellness|tiwa\ pass\ benefits\ for\ wellness|tiwa\ pass\ benefit\ for\ fitness|tiwa\ pass\ benefits\ for\ fitness|tiwa\ pass\ benefit\ for\ childcare|tiwa\ pass\ benefits\ for\ childcare|tiwa\ pass\ benefit\ for\ education|tiwa\ pass\ benefits\ for\ education|tiwa\ pass\ benefit\ offered\ to\ all|tiwa\ pass\ benefits\ offered\ to\ all|tiwa\ pass\ benefit\ offered\ to\ everyone|tiwa\ pass\ benefits\ offered\ to\ everyone|tiwa\ pass\ benefit\ offered\ to\ staff|tiwa\ pass\ benefits\ offered\ to\ staff|tiwa\ pass\ benefit\ offered\ to\ employees|tiwa\ pass\ benefits\ offered\ to\ employees|tiwa\ pass\ benefit\ offered\ to\ the\ team|tiwa\ pass\ benefits\ offered\ to\ the\ team|tiwa\ pass\ benefit\ provided\ to\ team|tiwa\ pass\ benefits\ provided\ to\ team|tiwa\ pass\ benefit\ provided\ to\ the\ team|tiwa\ pass\ benefits\ provided\ to\ the\ team|tiwa\ pass\ benefit\ provided\ to\ all|tiwa\ pass\ benefits\ provided\ to\ all|tiwa\ pass\ benefit\ provided\ to\ everyone|tiwa\ pass\ benefits\ provided\ to\ everyone|tiwa\ pass\ benefit\ compensation|tiwa\ pass\ benefits\ compensation|tiwa\ pass\ benefit\ of\ up\ to\ \$50|tiwa\ pass\ benefits\ of\ up\ to\ \$50|tiwa\ pass\ benefit\ of\ up\ to\ \$100|tiwa\ pass\ benefits\ of\ up\ to\ \$100|tiwa\ pass\ benefit\ of\ up\ to\ \$200|tiwa\ pass\ benefits\ of\ up\ to\ \$200|tiwa\ pass\ benefit\ of\ up\ to\ \$250|tiwa\ pass\ benefits\ of\ up\ to\ \$250|tiwa\ pass\ benefit\ of\ up\ to\ \$500|tiwa\ pass\ benefits\ of\ up\ to\ \$500|tiwa\ pass\ benefit\ —\ included|tiwa\ pass\ benefits\ —\ included|tiwa\ pass\ benefit:\ included|tiwa\ pass\ benefits:\ included|tiwa\ pass\ benefit\ —\ provided|tiwa\ pass\ benefits\ —\ provided|tiwa\ pass\ benefit:\ provided|tiwa\ pass\ benefits:\ provided|\$25\ tiwa\ pass\ benefit|\$25\ tiwa\ pass\ benefits|\$50\ tiwa\ pass\ benefit|\$50\ tiwa\ pass\ benefits|\$75\ tiwa\ pass\ benefit|\$75\ tiwa\ pass\ benefits|\$100\ tiwa\ pass\ benefit|\$100\ tiwa\ pass\ benefits|\$150\ tiwa\ pass\ benefit|\$150\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ vouchers|tiwa\ pass\ benefits\ vouchers|tiwa\ pass\ benefits\ credits|tiwa\ pass\ benefit\ tickets|tiwa\ pass\ benefits\ tickets|tiwa\ pass\ benefit\ passes|tiwa\ pass\ benefits\ passes|tiwa\ pass\ benefit\ allowances|tiwa\ pass\ benefits\ allowances|free\ tiwa\ pass\ benefit\?|tiwa\ pass\ benefit\ \(worth\ \$100\)\?|\(tiwa\ pass\ benefit\ included\)|\(tiwa\ pass\ benefits\ included\)|tiwa\ pass\ benefit\ \$300|tiwa\ pass\ benefits\ \$300|tiwa\ pass\ benefit\ of\ up\ to\ \$300|tiwa\ pass\ benefit\ worth\ \$300|tiwa\ pass\ benefit\ on\ mondays|tiwa\ pass\ benefit\ on\ tuesdays|tiwa\ pass\ benefit\ on\ wednesdays|tiwa\ pass\ benefit\ on\ thursdays|tiwa\ pass\ benefit\ every\ monday|tiwa\ pass\ benefit\ every\ tuesday|tiwa\ pass\ benefit\ for\ full\ time\ staff|tiwa\ pass\ benefit\ worth\ 50\ dollars|tiwa\ pass\ benefit\ worth\ 75\ dollars|tiwa\ pass\ benefit\ on\ top\ of\ salary|tiwa\ pass\ benefit\ after\ two\ months|tiwa\ pass\ benefit\ —\ available|tiwa\ pass\ benefits\ —\ available|tiwa\ pass\ benefit:\ available|tiwa\ pass\ benefits:\ available|tiwa\ pass\ benefit\ —\ offered|tiwa\ pass\ benefits\ —\ offered|tiwa\ pass\ benefit:\ offered|tiwa\ pass\ benefits:\ offered|\$35\ tiwa\ pass\ benefit|\$35\ tiwa\ pass\ benefits|\$45\ tiwa\ pass\ benefit|\$45\ tiwa\ pass\ benefits|\$60\ tiwa\ pass\ benefit|\$60\ tiwa\ pass\ benefits|\$90\ tiwa\ pass\ benefit|\$90\ tiwa\ pass\ benefits|\$125\ tiwa\ pass\ benefit|\$125\ tiwa\ pass\ benefits|\$175\ tiwa\ pass\ benefit|\$175\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ vouchers\ included|tiwa\ pass\ benefit\ credits\ included|tiwa\ pass\ benefit\ tickets\ included|tiwa\ pass\ benefit\ passes\ included|tiwa\ pass\ benefit\ allowances\ included|tiwa\ pass\ benefit\ of\ up\ to\ \$450|tiwa\ pass\ benefit\ on\ saturdays|tiwa\ pass\ benefit\ on\ sundays|tiwa\ pass\ benefit\ every\ wednesday|tiwa\ pass\ benefit\ every\ thursday|tiwa\ pass\ benefit\ for\ part\ time\ staff|tiwa\ pass\ benefit\ worth\ 60\ dollars|tiwa\ pass\ benefit\ worth\ 90\ dollars|tiwa\ pass\ benefit\ on\ top\ of\ wages|tiwa\ pass\ benefit\ after\ four\ months|tiwa\ pass\ benefit\ after\ five\ months|tiwa\ pass\ benefit;\ available|tiwa\ pass\ benefits;\ available|tiwa\ pass\ benefit;\ offered|tiwa\ pass\ benefits;\ offered|\$38\ tiwa\ pass\ benefit|\$38\ tiwa\ pass\ benefits|\$48\ tiwa\ pass\ benefit|\$48\ tiwa\ pass\ benefits|\$65\ tiwa\ pass\ benefit|\$65\ tiwa\ pass\ benefits|\$85\ tiwa\ pass\ benefit|\$85\ tiwa\ pass\ benefits|\$115\ tiwa\ pass\ benefit|\$115\ tiwa\ pass\ benefits|\$165\ tiwa\ pass\ benefit|\$165\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ vouchers\ provided|tiwa\ pass\ benefit\ credits\ provided|tiwa\ pass\ benefit\ tickets\ provided|tiwa\ pass\ benefit\ passes\ provided|tiwa\ pass\ benefit\ allowances\ provided|tiwa\ pass\ benefit\ of\ up\ to\ \$475|tiwa\ pass\ benefit\ worth\ \$475|tiwa\ pass\ benefit\ every\ saturday|tiwa\ pass\ benefit\ every\ sunday|tiwa\ pass\ benefit\ worth\ 70\ dollars|tiwa\ pass\ benefit\ worth\ 100\ dollars|tiwa\ pass\ benefit\ on\ top\ of\ pay|tiwa\ pass\ benefit\ after\ seven\ months|tiwa\ pass\ benefit\ after\ eight\ months|tiwa\ pass\ benefit;\ included|tiwa\ pass\ benefits;\ included|tiwa\ pass\ benefit;\ provided|tiwa\ pass\ benefits;\ provided|\$28\ tiwa\ pass\ benefit|\$28\ tiwa\ pass\ benefits|\$58\ tiwa\ pass\ benefit|\$58\ tiwa\ pass\ benefits|\$78\ tiwa\ pass\ benefit|\$78\ tiwa\ pass\ benefits|\$98\ tiwa\ pass\ benefit|\$98\ tiwa\ pass\ benefits|\$135\ tiwa\ pass\ benefit|\$135\ tiwa\ pass\ benefits|\$185\ tiwa\ pass\ benefit|\$185\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ vouchers\ available|tiwa\ pass\ benefit\ credits\ available|tiwa\ pass\ benefit\ tickets\ available|tiwa\ pass\ benefit\ passes\ available|tiwa\ pass\ benefit\ allowances\ available|tiwa\ pass\ benefit\ \(available\ now\)|tiwa\ pass\ benefits\ \(available\ now\)|tiwa\ pass\ benefit\ \(on\ offer\)|tiwa\ pass\ benefits\ \(on\ offer\)|tiwa\ pass\ benefit\ on\ weekdays|tiwa\ pass\ benefit\ worth\ 80\ dollars|tiwa\ pass\ benefit\ worth\ 120\ dollars|tiwa\ pass\ benefit\ on\ top\ of\ base\ pay|tiwa\ pass\ benefit\ after\ nine\ months|tiwa\ pass\ benefit\ after\ ten\ months|tiwa\ pass\ benefit;\ covered|tiwa\ pass\ benefits;\ covered|tiwa\ pass\ benefit;\ granted|tiwa\ pass\ benefits;\ granted|\$32\ tiwa\ pass\ benefit|\$32\ tiwa\ pass\ benefits|\$52\ tiwa\ pass\ benefit|\$52\ tiwa\ pass\ benefits|\$72\ tiwa\ pass\ benefit|\$72\ tiwa\ pass\ benefits|\$92\ tiwa\ pass\ benefit|\$92\ tiwa\ pass\ benefits|\$145\ tiwa\ pass\ benefit|\$145\ tiwa\ pass\ benefits|\$195\ tiwa\ pass\ benefit|\$195\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ vouchers\ covered|tiwa\ pass\ benefit\ credits\ covered|tiwa\ pass\ benefit\ tickets\ covered|tiwa\ pass\ benefit\ passes\ covered|tiwa\ pass\ benefit\ allowances\ covered|tiwa\ pass\ benefit\ \(covered\)|tiwa\ pass\ benefits\ \(covered\)|tiwa\ pass\ benefit\ \(granted\)|tiwa\ pass\ benefits\ \(granted\)|tiwa\ pass\ benefit\ of\ up\ to\ \$550|tiwa\ pass\ benefit\ every\ weekend|tiwa\ pass\ benefit\ every\ weekday|tiwa\ pass\ benefit\ worth\ 85\ dollars|tiwa\ pass\ benefit\ worth\ 110\ dollars|tiwa\ pass\ benefit\ on\ top\ of\ earnings|tiwa\ pass\ benefit\ after\ eleven\ months|tiwa\ pass\ benefit\ after\ twelve\ months|tiwa\ pass\ benefit;\ awarded|tiwa\ pass\ benefits;\ awarded|tiwa\ pass\ benefit;\ entitled|tiwa\ pass\ benefits;\ entitled|\$34\ tiwa\ pass\ benefit|\$34\ tiwa\ pass\ benefits|\$54\ tiwa\ pass\ benefit|\$54\ tiwa\ pass\ benefits|\$74\ tiwa\ pass\ benefit|\$74\ tiwa\ pass\ benefits|\$94\ tiwa\ pass\ benefit|\$94\ tiwa\ pass\ benefits|\$155\ tiwa\ pass\ benefit|\$155\ tiwa\ pass\ benefits|\$205\ tiwa\ pass\ benefit|\$205\ tiwa\ pass\ benefits|tiwa\ pass\ benefit\ vouchers\ awarded|tiwa\ pass\ benefit\ credits\ awarded|tiwa\ pass\ benefit\ tickets\ awarded|tiwa\ pass\ benefit\ passes\ awarded|tiwa\ pass\ benefit\ allowances\ awarded|tiwa\ pass\ benefit\ \(awarded\)|tiwa\ pass\ benefits\ \(awarded\)|tiwa\ pass\ benefit\ \(entitled\)|tiwa\ pass\ benefits\ \(entitled\)|tiwa\ pass\ benefit\ \$560|tiwa\ pass\ benefits\ \$560|tiwa\ pass\ benefit\ of\ up\ to\ \$560|tiwa\ pass\ benefit\ worth\ \$560|tiwa\ pass\ benefit\ every\ morning|tiwa\ pass\ benefit\ every\ evening|tiwa\ pass\ benefit\ worth\ 95\ dollars|tiwa\ pass\ benefit\ worth\ 115\ dollars|tiwa\ pass\ benefit\ on\ top\ of\ income|tiwa\ pass\ benefit\ after\ thirteen\ months|tiwa\ pass\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
