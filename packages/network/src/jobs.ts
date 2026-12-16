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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kolo\ pass\ benefit|kolo\ pass\ benefit\ program|kolo\ pass\ provided\ benefit|kolo\ pass\ allowance\ benefit|kolo\ pass\ stipend\ benefit|kolo\ pass\ coverage\ benefit|kolo\ pass\ perk\ benefit\ program|kolo\ pass\ access\ benefit\ program|kolo\ pass\ benefit\ provided|employee\ kolo\ pass\ benefit|kolo\ pass\ benefit\ program\ provided|kolo\ pass\ benefits|kolo\ pass\ benefit\ included|kolo\ pass\ benefit\ package|includes\ kolo\ pass\ benefit|free\ kolo\ pass\ benefit|kolo\ pass\ benefit\-program|kolo\-pass\ benefit\-program|kolo\ pass\ benefit\ plan|kolo\ pass\ benefit\ offered|kolo\ pass\ benefits\ program|kolo\ pass\-benefit|kolo\-pass\ benefit|kolo\-pass\-benefit|kolo\ pass\-benefit\ program|kolo\ pass\ benefits\ package|employee\ kolo\ pass\ benefits|kolo\ pass\ benefits\ included|kolo\-pass\ benefits|kolo\ pass\ benefits\ plan|kolo\ pass\ benefits\ offered|includes\ kolo\ pass\ benefits|free\ kolo\ pass\ benefits|a\ kolo\ pass\ benefit|the\ kolo\ pass\ benefit|\(kolo\ pass\ benefit\)|kolo\ pass\ benefit\?|kolo\ pass\ benefit:|kolo\ pass\ benefits\ program\ provided|kolo–pass\ benefit|a\ kolo\ pass\ benefits|the\ kolo\ pass\ benefits|free\ kolo\ pass\ benefits\ program|includes\ kolo\ pass\ benefit\ program|free\ kolo\ pass\ benefit\ program|kolo\ pass\ benefit\ available|kolo\ pass\ benefits\ available|employee\ kolo\ pass\ benefits\ program|our\ kolo\ pass\ benefit|with\ kolo\ pass\ benefit|kolo\ pass–benefit|kolo\ pass\ benefit\ for\ employees|kolo\ pass\ benefits\ for\ employees|kolo\ pass\ benefit\ for\ all\ employees|kolo\ pass\ benefits\ for\ all\ employees|kolo\ pass\ benefit\ for\ staff|kolo\ pass\ benefits\ for\ staff|kolo\ pass\ benefit\ for\ all\ staff|kolo\ pass\ benefits\ for\ all\ staff|kolo—pass\ benefit|kolo\ pass—benefit|kolo—pass\ benefits|kolo\ pass—benefits|kolo–pass\ benefits|kolo\ pass–benefits|kolo\ pass\-benefits|kolo\-pass\-benefits|kolo\ pass\-benefits\ program|kolo\-pass\ benefits\ program|kolo\-pass\ benefit\ program|kolo\-pass\ benefit\ plan|kolo\-pass\ benefits\ plan|kolo\ pass\ benefit\ programs|kolo\ pass\ benefits\ programs|kolo\ pass\ benefits\-program|kolo–pass\ benefit\ program|kolo—pass\ benefit\ program|a\ kolo\ pass\ benefit\ program|the\ kolo\ pass\ benefit\ program|a\ kolo\ pass\ benefits\ program|kolo–pass–benefit|kolo–pass–benefits|kolo—pass—benefit|kolo\ pass\ benefit\ for\ team|kolo\ pass\ benefits\ for\ team|kolo\ pass\ benefit\ for\ the\ team|kolo\ pass\ benefits\ for\ the\ team|including\ kolo\ pass\ benefit|including\ kolo\ pass\ benefits|includes\ a\ kolo\ pass\ benefit|includes\ the\ kolo\ pass\ benefit|including\ a\ kolo\ pass\ benefit|including\ the\ kolo\ pass\ benefit|your\ kolo\ pass\ benefit|kolo\ pass\ benefit\ packages|kolo\ pass\ benefit\ plans|kolo\ pass\ benefits\ packages|kolo\ pass\ benefits\ plans|kolo\ pass\ benefit\ for\ everyone|kolo\ pass\ benefits\ for\ everyone|kolo\ pass\ benefit\ for\ members|kolo\ pass\ benefit\ for\ workers|kolo—pass—benefits|kolo\ pass\ benefit\ for\ team\ members|kolo\ pass\ benefits\ for\ team\ members|kolo\ pass\ benefit\ for\ the\ team\ members|kolo\ pass\ benefits\ for\ the\ team\ members|kolo\ pass\ benefit\ for\ all\ team\ members|kolo\ pass\ benefit\ for\ colleagues|kolo\ pass\ benefits\ for\ colleagues|kolo\ pass\ benefit\ for\ teammates|kolo\ pass\ benefits\ for\ teammates|kolo\ pass\ benefits\ for\ workers|kolo\ pass\ benefit\ for\ all\ workers|kolo\ pass\ benefit\ for\ personnel|kolo\ pass\ benefits\ for\ personnel|kolo\ pass\ benefits\ for\ all\ workers|kolo\ pass\ benefits\ for\ all\ team\ members|kolo\ pass\ benefit\ for\ all\ colleagues|kolo\ pass\ benefits\ for\ all\ colleagues|kolo\ pass\ benefit\ for\ all\ teammates|kolo\ pass\ benefits\ for\ all\ teammates|kolo\ pass\ benefit\ for\ all\ personnel|kolo\ pass\ benefits\ for\ all\ personnel|kolo\ pass\ benefits\ for\ all\ members|kolo\ pass\ benefit\ for\ all\ members|kolo\ pass\ benefit\ program\ for\ employees|kolo\ pass\ benefits\ program\ for\ employees|kolo\ pass\ benefit\ plan\ for\ staff|kolo\ pass\ benefits\ plan\ for\ staff|kolo\ pass\ benefit\ program\ for\ staff|kolo\ pass\ benefit\ plan\ for\ employees|kolo\ pass\ benefits\ program\ for\ staff|kolo\ pass\ benefits\ plan\ for\ employees|kolo\ pass\ benefit\ for\ our\ staff|kolo\ pass\ benefits\ for\ our\ staff|kolo\ pass\ benefit\ for\ our\ team|kolo\ pass\ benefits\ for\ our\ team|kolo\ pass\ benefit\ for\ our\ employees|employee\ kolo\ pass\ benefit\ program|employee\ kolo\ pass\ benefit\ plan|employees\ kolo\ pass\ benefit\ program|staff\ kolo\ pass\ benefit\ program|monthly\ kolo\ pass\ benefit|monthly\ kolo\ pass\ benefits|monthly\ kolo\ pass\ benefit\ program|monthly\ kolo\ pass\ benefits\ program|monthly\ kolo\ pass\ benefit\ plan|monthly\ kolo\ pass\ benefits\ plan|free\ kolo\ pass\ benefit\ plan|free\ kolo\ pass\ benefits\ plan|kolo\ pass\ benefit\ plan\ provided|kolo\ pass\ benefits\ plan\ provided|kolo\ pass\ benefit\ package\ provided|our\ kolo\ pass\ benefits|kolo\-pass\ benefit\ for\ staff|kolo\-pass\ benefits\ for\ staff|kolo\-pass\ benefit\ for\ employees|kolo\-pass\ benefit\ for\ team|kolo\-pass\ benefit\ for\ all\ employees|kolo\-pass\ benefit\ for\ all\ staff|kolo\ pass\ benefit\ for\ contractors|kolo\ pass\ benefits\ for\ contractors|kolo\ pass\ benefit\ scheme|kolo\ pass\ benefits\ scheme|a\ kolo\-pass\-benefit|a\ kolo\-pass\ benefit|a\ kolo\ pass\-benefit|the\ kolo\-pass\-benefit|the\ kolo\-pass\ benefits|the\ kolo\ pass\-benefits|the\ kolo\-pass\-benefits|kolo\-pass\ benefits\ programs|kolo\-pass\-benefits\ programs|kolo\ pass\-benefits\ programs|annual\ kolo\ pass\ benefit|annual\ kolo\ pass\ benefits|annual\ kolo\ pass\ benefit\ program|annual\ kolo\ pass\ benefit\ plan|kolo\ pass\ benefit\ for\ interns|kolo\ pass\ benefits\ for\ interns|kolo\ pass\ benefit\ program\ for\ interns|generous\ kolo\ pass\ benefit|generous\ kolo\ pass\ benefits|kolo\ pass\ benefit\ for\ you|kolo\ pass\ benefits\ for\ you|with\ a\ kolo\ pass\ benefit|with\ a\ kolo\ pass\ benefits|kolo\ pass\ benefit\ program\ for\ team|kolo\ pass\ benefits\ program\ for\ team|kolo\ pass\ benefit\ plan\ for\ team|kolo\ pass\ benefits\ plan\ for\ team|kolo\ pass\ benefit\ program\ for\ the\ team|kolo\ pass\ benefit\ plan\ for\ the\ team|kolo\ pass\ benefit\ program\ for\ our\ team|kolo\ pass\ benefit\ plan\ for\ our\ team|kolo\ pass\ benefit\ package\ for\ team|kolo\ pass\ benefits\ package\ for\ team|kolo\ pass\ benefit\ programs\ for\ team|kolo\ pass\ benefit\ plans\ for\ team|kolo\ pass\ benefit\ for\ new\ hires|kolo\ pass\ benefits\ for\ new\ hires|kolo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kolo\ pass\ benefit|quarterly\ kolo\ pass\ benefits|quarterly\ kolo\ pass\ benefit\ program|quarterly\ kolo\ pass\ benefit\ plan|kolo\ passs\ benefit|kolo\ passs\ benefits|kolo\ pass\ benefit\ monthly|kolo\ pass\ benefits\ monthly|wellness\ kolo\ pass\ benefit|kolo\ pass\ benefit\.\.\.|kolo\ pass\ benefit\ program\ for\ all\ employees|kolo\ pass\ benefit\ plan\ for\ all\ staff|kolo\ pass\ benefit\ package\ for\ employees|kolo\ pass\ benefit\ program\ for\ contractors|kolo\ pass\ benefit\ scheme\ for\ employees|kolo\ pass\ benefit\ available\ for\ employees|kolo\ pass\ benefit\ included\ for\ staff|kolo\ pass\ benefit\ stipend|kolo\ pass\ benefit\ of\ \$100|kolo\ pass\ benefits\ program\ for\ all\ employees|kolo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kolo\ pass\ benefit|free\ monthly\ kolo\ pass\ benefits|monthly\ free\ kolo\ pass\ benefit|free\ weekly\ kolo\ pass\ benefit|free\ annual\ kolo\ pass\ benefit|free\ quarterly\ kolo\ pass\ benefit|weekly\ kolo\ pass\ benefit|weekly\ kolo\ pass\ benefits|daily\ kolo\ pass\ benefit|daily\ kolo\ pass\ benefits|generous\ kolo\ pass\ benefit\ program|generous\ kolo\ pass\ benefits\ program|generous\ kolo\ pass\ benefit\ plan|generous\ kolo\ pass\ benefit\ package|monthly\ kolo\ pass\ benefit\ package|monthly\ kolo\ pass\ benefits\ package|annual\ kolo\ pass\ benefit\ package|quarterly\ kolo\ pass\ benefit\ package|weekly\ kolo\ pass\ benefit\ package|monthly\ kolo\ pass\ stipend\ benefit|kolo\ pass\ benefit\ entitlement|kolo\ pass\ benefits\ entitlement|kolo\ pass\ benefit\ offer|kolo\ pass\ benefits\ offer|kolo\ pass\ benefit\ perk|kolo\ pass\ benefits\ perk|kolo\ pass\ benefit\ available\ for\ staff|kolo\ pass\ benefit\ \(included\)|kolo\ pass\ benefits\ \(included\)|free\ kolo\ pass\ benefit\ for\ staff|free\ kolo\ pass\ benefits\ for\ staff|free\ kolo\ pass\ benefit\ for\ employees|free\ kolo\ pass\ benefits\ for\ employees|free\ kolo\ pass\ benefit\ for\ team|free\ kolo\ pass\ benefit\ for\ all\ staff|free\ kolo\ pass\ benefit\ for\ our\ staff|free\ kolo\ pass\ benefit\ for\ our\ team|our\ kolo\ pass\ benefit\ program|our\ kolo\ pass\ benefits\ program|our\ kolo\ pass\ benefit\ plan|our\ kolo\ pass\ benefits\ plan|our\ kolo\ pass\ benefit\ package|our\ kolo\ pass\ benefits\ package|your\ kolo\ pass\ benefit\ program|your\ kolo\ pass\ benefit\ plan|kolo\ pass\ benefit\ for\ remote\ staff|kolo\ pass\ benefits\ for\ remote\ staff|kolo\ pass\ benefit\ for\ remote\ employees|kolo\ pass\ benefits\ for\ remote\ employees|kolo\ pass\ benefit\ for\ remote\ team|kolo\ pass\ benefit\ for\ remote\ workers|kolo\ pass\ benefit\ for\ remote\ team\ members|remote\ kolo\ pass\ benefit|remote\ kolo\ pass\ benefits|remote\ kolo\ pass\ benefit\ program|kolo\ pass\ benefit\ for\ hybrid\ staff|kolo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kolo\ pass\ benefit|kolo\ pass\ benefit\ for\ on\-site\ staff|staff\ kolo\ pass\ benefit|staff\ kolo\ pass\ benefits|kolo\ pass\ benefit\ schemes|kolo\ pass\ benefits\ schemes|kolo\ pass\ benefit\ of\ \$50|kolo\ pass\ benefits\ of\ \$50|kolo\ pass\ benefit\ of\ \$25|kolo\ pass\ benefit\ of\ \$200|monthly\ free\ kolo\ pass\ benefits|free\ monthly\ kolo\ pass\ benefit\ program|with\ kolo\ pass\ benefits|with\ the\ kolo\ pass\ benefit|with\ the\ kolo\ pass\ benefits|our\ kolo\ pass\ benefit\ for\ staff|our\ kolo\ pass\ benefits\ for\ staff|our\ kolo\ pass\ benefit\ for\ employees|our\ kolo\ pass\ benefit\ for\ team|your\ kolo\ pass\ benefit\ for\ staff|kolo\ pass\ benefits\ provided|kolo\ pass\ benefit\ provided\ for\ staff|weekly\ kolo\ pass\ benefit\ program|weekly\ kolo\ pass\ benefits\ program|weekly\ kolo\ pass\ benefit\ plan|daily\ kolo\ pass\ benefit\ program|kolo\ pass\ benefit\ for\ part\-timers|kolo\ pass\ benefits\ for\ part\-timers|kolo\ pass\ benefit\ for\ part\-time\ staff|kolo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kolo\ pass\ benefit|complimentary\ kolo\ pass\ benefits|kolo\ pass\ benefit\ for\ vendors|kolo\ pass\ benefits\ for\ vendors|kolo\ pass\ benefit\ onsite|kolo\ pass\ benefits\ onsite|kolo\ pass\ benefit\ on\-site|kolo\ pass\ benefit\ for\ seasonal\ staff|kolo\ pass\ benefits\ for\ seasonal\ staff|kolo\ pass\ benefit\ for\ temporary\ staff|kolo\ pass\ benefits\ for\ temporary\ staff|kolo\ pass\ benefit\ for\ contract\ staff|kolo\ pass\ benefits\ for\ contract\ staff|kolo\ pass\ benefits\ for\ on\-site\ staff|kolo\ pass\ benefits\ for\ on\-site\ employees|kolo\ pass\ benefits\ for\ hybrid\ staff|kolo\ pass\ benefits\ for\ hybrid\ employees|kolo\ pass\ benefit\ for\ hybrid\ team|kolo\ pass\ benefits\ for\ hybrid\ team|kolo\ pass\ benefits\ for\ remote\ workers|kolo\ pass\ benefit\ for\ on\-site\ team|kolo\ pass\ benefits\ for\ on\-site\ team|kolo\ pass\ benefit\ for\ on\-site\ workers|kolo\ pass\ benefits\ for\ on\-site\ workers|kolo\ pass\ benefit\ included\ for\ everyone|kolo\ pass\ benefits\ included\ for\ everyone|kolo\ pass\ benefit\ \(free\)|kolo\ pass\ benefits\ \(free\)|kolo\ pass\ benefit\ for\ seasonal\ employees|kolo\ pass\ benefit\ for\ temporary\ employees|seasonal\ kolo\ pass\ benefit|temporary\ kolo\ pass\ benefit|kolo\ pass\ benefit\ for\ seasonal\ workers|kolo\ pass\ benefits\ for\ seasonal\ workers|kolo\ pass\ benefit\ for\ contract\ workers|kolo\ pass\ benefits\ for\ contract\ workers|kolo\ pass\ benefit\ for\ hybrid\ workers|kolo\ pass\ benefits\ for\ hybrid\ workers|kolo\ pass\ benefit\ options|kolo\ pass\ benefits\ options|kolo\ pass\ benefit\ option|kolo\ pass\ benefit\ for\ volunteers|kolo\ pass\ benefits\ for\ volunteers|kolo\ pass\ benefits\?|kolo\ pass\ benefits:|kolo\ pass\ benefits\.|kolo\ pass\ benefits!|kolo\ pass\ benefits\)|kolo\ pass\ benefit\ included\ for\ all|employees\ kolo\ pass\ benefit|employees\ kolo\ pass\ benefits|a\ kolo\ pass\ benefit\ for\ employees|a\ kolo\ pass\ benefit\ for\ staff|the\ kolo\ pass\ benefit\ for\ employees|the\ kolo\ pass\ benefit\ for\ staff|kolo\ pass\ benefit\ for\ the\ whole\ team|kolo\ pass\ benefits\ for\ the\ whole\ team|kolo\ pass\ benefit\ for\ everybody|kolo\ pass\ benefits\ for\ everybody|paid\ kolo\ pass\ benefit|paid\ kolo\ pass\ benefits|kolo\ pass\ benefit\ reimbursement|kolo\ pass\ benefits\ reimbursement|kolo\ pass\ benefit\ for\ new\ staff|kolo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kolo\ pass\ benefit|includes\ generous\ kolo\ pass\ benefit|kolo\ pass\ benefit\ for\ new\ employees|kolo\ pass\ benefits\ for\ new\ employees|kolo\ pass\ benefit\ for\ all|kolo\ pass\ benefits\ for\ all|kolo\ pass\ benefit\ for\ the\ staff|kolo\ pass\ benefits\ for\ the\ staff|kolo\ pass\ benefit\ for\ the\ employees|kolo\ pass\ benefits\ for\ the\ employees|kolo\ pass\ benefit\ for\ people|kolo\ pass\ benefits\ for\ people|kolo\ pass\ benefit\ for\ the\ office|kolo\ pass\ benefits\ for\ the\ office|offers\ kolo\ pass\ benefit|offers\ kolo\ pass\ benefits|kolo\ pass\ benefit\ at\ no\ cost|kolo\ pass\ benefits\ at\ no\ cost|kolo\ pass\ benefit\ annually|kolo\ pass\ benefits\ annually|kolo\ pass\ benefit\ yearly|kolo\ pass\ benefits\ yearly|kolo\ pass\ benefit\ for\ staff\ members|kolo\ pass\ benefits\ for\ staff\ members|kolo\ pass\ benefit\ of\ \$75|kolo\ pass\ benefit\ of\ \$150|kolo\ pass\ benefit\ of\ \$1000|yearly\ kolo\ pass\ benefit|yearly\ kolo\ pass\ benefits|we\ offer\ a\ kolo\ pass\ benefit|we\ offer\ kolo\ pass\ benefit|kolo\ pass\ benefit\ applies|kolo\ pass\ benefits\ apply|kolo\ pass\ benefit\ eligibility|kolo\ pass\ benefits\ eligibility|kolo\ pass\ benefit\ for\ freelancers|kolo\ pass\ benefits\ for\ freelancers|kolo\ pass\ benefit\ for\ gig\ workers|kolo\ pass\ benefit\ for\ shift\ workers|kolo\ pass\ benefit\ for\ night\ staff|kolo\ pass\ benefit\ for\ weekend\ staff|kolo\ pass\ benefit\ for\ hourly\ staff|kolo\ pass\ benefit\ for\ managers|kolo\ pass\ benefit\ for\ directors|kolo\ pass\ benefit\ for\ drivers|kolo\ pass\ benefit\ for\ nurses|kolo\ pass\ benefit\ for\ trainees|kolo\ pass\ benefit\ for\ part\-time\ workers|kolo\ pass\ benefits\ for\ part\-time\ workers|kolo\ pass\ benefit\ for\ full\-time\ workers|kolo\ pass\ benefits\ for\ full\-time\ workers|kolo\ pass\ benefit\ for\ our\ contractors|kolo\ pass\ benefits\ for\ our\ contractors|kolo\ pass\ benefit\ of\ \$250|kolo\ pass\ benefit\ of\ \$300|kolo\ pass\ benefit\ worth\ \$100|kolo\ pass\ benefit\ worth\ \$500|kolo\ pass\ benefit\ up\ to\ \$100|kolo\ pass\ benefits\ up\ to\ \$100|kolo\ pass\ benefit\ \(monthly\)|kolo\ pass\ benefits\ \(monthly\)|kolo\ pass\ benefit\ \(remote\)|kolo\ pass\ benefit\ \(for\ employees\)|kolo\ pass\ benefit\ subsidy|kolo\ pass\ benefit\ discount|kolo\ pass\ benefit\ voucher|subsidized\ kolo\ pass\ benefit|subsidized\ kolo\ pass\ benefits|company\ kolo\ pass\ benefit|company\ kolo\ pass\ benefits|kolo\ pass\ benefit\ –\ program|kolo\ pass\ benefit\ –\ included|kolo\ pass\ benefit!!|kolo\ pass\ benefits!!|kolo\ pass\ benefit!\?|kolo\ pass\ benefit\ for\ students|kolo\ pass\ benefits\ for\ students|kolo\ pass\ benefit\ for\ learners|kolo\ pass\ benefits\ for\ learners|kolo\ pass\ benefit\ for\ pupils|kolo\ pass\ benefit\ for\ teachers|kolo\ pass\ benefit\ for\ parents|kolo\ pass\ benefit\ for\ graduates|kolo\ pass\ benefit\ for\ alumni|kolo\ pass\ benefit\ for\ a\ student|student\ kolo\ pass\ benefit|student\ kolo\ pass\ benefits|kolo\ pass\ benefit\ credit|kolo\ pass\ benefits\ credit|kolo\ pass\ benefit\ credits|kolo\ pass\ benefit\ worth\ \$250|kolo\ pass\ benefits\ worth\ \$250|kolo\ pass\ benefit\ worth\ \$50|kolo\ pass\ benefit\ worth\ \$200|kolo\ pass\ benefit\ worth\ \$75|kolo\ pass\ benefit\ worth\ \$150|kolo\ pass\ benefit\ of\ \$500|kolo\ pass\ benefits\ of\ \$500|kolo\ pass\ benefit\ up\ to\ \$250|kolo\ pass\ benefits\ up\ to\ \$250|kolo\ pass\ benefit\ allowance|kolo\ pass\ benefits\ allowance|kolo\ pass\ benefit\ cashback|kolo\ pass\ benefit\ rebate|kolo\ pass\ benefit\ refund|kolo\ pass\ benefit\-programs|kolo\ pass\ benefits\-programs|kolo\ pass\ benefit\-plans|kolo\ pass\ benefit\-packages|kolo\ pass\ benefit–program|kolo\ pass\ benefit–programs|kolo\ pass\ benefit–plan|kolo\ pass\ benefit–plans|kolo\ pass\ benefit–package|kolo\ pass\ benefit–packages|kolo\ pass\ benefits–program|kolo\ pass\ benefits–programs|kolo\ pass\ benefit—program|kolo\ pass\ benefit—programs|kolo\ pass\ benefit—plan|kolo\ pass\ benefit—package|kolo\ pass\ benefit\ \(staff\)|kolo\ pass\ benefits\ \(staff\)|kolo\ pass\ benefit\ \(employees\)|kolo\ pass\ benefit\ \(team\)|kolo\ pass\ benefit\ \(all\ staff\)|kolo\ pass\ benefit\ \(everyone\)|kolo\ pass\ benefit\ \(for\ staff\)|no\ kolo\ pass\ benefit|no\ kolo\ pass\ benefits|kolo\ pass\ benefit\ policy|kolo\ pass\ benefits\ policy|kolo\ pass\ benefit\ policies|kolo\ pass\ benefits–plan|kolo\ pass\ benefits–plans|kolo\ pass\ benefits–package|kolo\ pass\ benefits–packages|kolo\ pass\ benefits—program|kolo\ pass\ benefits—programs|kolo\ pass\ benefits—plan|kolo\ pass\ benefits—plans|kolo\ pass\ benefits—package|kolo\ pass\ benefits—packages|kolo\ pass\ benefit—plans|kolo\ pass\ benefit—packages|kolo\ pass\ benefit\-perk|kolo\ pass\ benefit\-perks|kolo\ pass\ benefits\-perk|kolo\ pass\ benefit\-scheme|kolo\ pass\ benefit\-schemes|kolo\ pass\ benefit\-option|kolo\ pass\ benefit\-options|kolo\ pass\ benefit\-policy|kolo\ pass\ benefit\-policies|kolo\ pass\ benefit\-entitlement|kolo\ pass\ benefit\-reimbursement|kolo\ pass\ benefit\-stipend|kolo\ pass\ benefit\-allowance|a\ kolo\ pass\ benefit\ plan|a\ kolo\ pass\ benefit\ plans|a\ kolo\ pass\ benefit\ package|a\ kolo\ pass\ benefit\ packages|a\ kolo\ pass\ benefits\ plan|a\ kolo\ pass\ benefits\ package|a\ kolo\ pass\ benefit\ perk|a\ kolo\ pass\ benefit\ scheme|a\ kolo\ pass\ benefit\ policy|the\ kolo\ pass\ benefit\ plan|the\ kolo\ pass\ benefit\ package|the\ kolo\ pass\ benefits\ plan|the\ kolo\ pass\ benefits\ package|the\ kolo\ pass\ benefit\ perk|the\ kolo\ pass\ benefit\ scheme|kolo\ pass\ benefit\ today|kolo\ pass\ benefits\ today|kolo\ pass\ benefit\ now|kolo\ pass\ benefits\ now|kolo\ pass\ benefit\ plan\ today|kolo\ pass\ benefit\ program\ today|kolo\ pass\ benefit\ of\ \$400|kolo\ pass\ benefits\ of\ \$400|kolo\ pass\ benefit\ worth\ \$400|kolo\ pass\ benefits\ worth\ \$400|kolo\ pass\ benefit\ up\ to\ \$400|kolo\ pass\ benefits\ up\ to\ \$400|kolo\ pass\ benefit\ of\ \$600|kolo\ pass\ benefits\ of\ \$600|kolo\ pass\ benefit\ worth\ \$600|kolo\ pass\ benefits\ worth\ \$600|kolo\ pass\ benefit\ up\ to\ \$600|kolo\ pass\ benefits\ up\ to\ \$600|kolo\ pass\ benefit\ of\ \$800|kolo\ pass\ benefits\ of\ \$800|kolo\ pass\ benefit\ worth\ \$800|kolo\ pass\ benefits\ worth\ \$800|kolo\ pass\ benefit\ up\ to\ \$800|kolo\ pass\ benefits\ up\ to\ \$800|kolo\ pass\ benefit\ for\ dads|kolo\ pass\ benefits\ for\ dads|kolo\ pass\ benefit\ for\ fathers|kolo\ pass\ benefits\ for\ fathers|kolo\ pass\ benefits\ for\ parents|kolo\ pass\ benefit\ for\ crew|kolo\ pass\ benefits\ for\ crew|kolo\ pass\ benefit\ for\ aides|kolo\ pass\ benefits\ for\ aides|kolo\ pass\ benefit\ for\ temps|kolo\ pass\ benefits\ for\ temps|kolo\ pass\ benefit\ for\ helpers|kolo\ pass\ benefits\ for\ helpers|kolo\ pass\ benefit\ for\ apprentices|kolo\ pass\ benefits\ for\ apprentices|kolo\ pass\ benefit\ for\ applicants|kolo\ pass\ benefits\ for\ applicants|kolo\ pass\ benefit\ for\ candidates|kolo\ pass\ benefits\ for\ candidates|kolo\ pass\ benefit\ for\ executives|kolo\ pass\ benefits\ for\ executives|kolo\ pass\ benefit\ bonus|kolo\ pass\ benefits\ bonus|kolo\ pass\ benefit\ grant|kolo\ pass\ benefits\ grant|kolo\ pass\ benefit\ points|kolo\ pass\ benefits\ points|kolo\ pass\ benefit\ reward|kolo\ pass\ benefits\ reward|kolo\ pass\ benefit\ coverage|kolo\ pass\ benefits\ coverage|kolo\ pass\ benefit\ fund|kolo\ pass\ benefits\ fund|kolo\ pass\ benefit\ support|kolo\ pass\ benefits\ support|additional\ kolo\ pass\ benefit|additional\ kolo\ pass\ benefits|extra\ kolo\ pass\ benefit|extra\ kolo\ pass\ benefits|kolo\ pass\ benefit\ \$400|kolo\ pass\ benefits\ \$400|kolo\ pass\ benefit\ \$600|kolo\ pass\ benefits\ \$600|kolo\ pass\ benefit\ \$800|kolo\ pass\ benefits\ \$800|kolo\ pass\ benefit\ \$900|kolo\ pass\ benefits\ \$900|kolo\ pass\ benefit\ of\ \$900|kolo\ pass\ benefits\ of\ \$900|kolo\ pass\ benefit\ worth\ \$900|kolo\ pass\ benefits\ worth\ \$900|kolo\ pass\ benefit\ up\ to\ \$900|kolo\ pass\ benefits\ up\ to\ \$900|kolo\ pass\ benefit\ for\ moms|kolo\ pass\ benefits\ for\ moms|kolo\ pass\ benefit\ for\ mothers|kolo\ pass\ benefits\ for\ mothers|kolo\ pass\ benefit\ for\ kids|kolo\ pass\ benefits\ for\ kids|kolo\ pass\ benefit\ for\ children|kolo\ pass\ benefits\ for\ children|kolo\ pass\ benefit\ for\ seniors|kolo\ pass\ benefits\ for\ seniors|kolo\ pass\ benefit\ for\ retirees|kolo\ pass\ benefits\ for\ retirees|kolo\ pass\ benefit\ for\ veterans|kolo\ pass\ benefits\ for\ veterans|kolo\ pass\ benefit\ for\ spouses|kolo\ pass\ benefits\ for\ spouses|kolo\ pass\ benefit\ for\ partners|kolo\ pass\ benefits\ for\ partners|kolo\ pass\ benefit\ for\ families|kolo\ pass\ benefits\ for\ families|kolo\ pass\ benefit\ for\ dependents|kolo\ pass\ benefits\ for\ dependents|kolo\ pass\ benefit\ card|kolo\ pass\ benefits\ card|kolo\ pass\ benefit\ pass|kolo\ pass\ benefits\ pass|kolo\ pass\ benefit\ access|kolo\ pass\ benefits\ access|kolo\ pass\ benefit\ entry|kolo\ pass\ benefits\ entry|kolo\ pass\ benefit\ \$1000|kolo\ pass\ benefits\ \$1000|kolo\ pass\ benefit\ worth\ \$1000|kolo\ pass\ benefits\ worth\ \$1000|kolo\ pass\ benefit\ up\ to\ \$1000|kolo\ pass\ benefits\ up\ to\ \$1000|kolo\ pass\ benefit\ \$125|kolo\ pass\ benefits\ \$125|kolo\ pass\ benefit\ \$175|kolo\ pass\ benefits\ \$175|kolo\ pass\ benefit\ for\ grandparents|kolo\ pass\ benefits\ for\ grandparents|kolo\ pass\ benefit\ for\ toddlers|kolo\ pass\ benefits\ for\ toddlers|kolo\ pass\ benefit\ for\ infants|kolo\ pass\ benefits\ for\ infants|kolo\ pass\ benefit\ for\ babies|kolo\ pass\ benefits\ for\ babies|kolo\ pass\ benefit\ for\ teens|kolo\ pass\ benefits\ for\ teens|kolo\ pass\ benefit\ for\ teenagers|kolo\ pass\ benefits\ for\ teenagers|kolo\ pass\ benefit\ for\ adults|kolo\ pass\ benefits\ for\ adults|kolo\ pass\ benefit\ for\ women|kolo\ pass\ benefits\ for\ women|kolo\ pass\ benefit\ for\ men|kolo\ pass\ benefits\ for\ men|kolo\ pass\ benefit\ for\ girls|kolo\ pass\ benefits\ for\ girls|kolo\ pass\ benefit\ for\ boys|kolo\ pass\ benefits\ for\ boys|kolo\ pass\ benefit\ ticket|kolo\ pass\ benefits\ ticket|kolo\ pass\ benefits\ voucher|kolo\ pass\ benefit\ membership|kolo\ pass\ benefits\ membership|kolo\ pass\ benefit\ subscription|kolo\ pass\ benefits\ subscription|kolo\ pass\ benefit\ \$1500|kolo\ pass\ benefits\ \$1500|kolo\ pass\ benefit\ worth\ \$1500|kolo\ pass\ benefits\ worth\ \$1500|kolo\ pass\ benefit\ up\ to\ \$1500|kolo\ pass\ benefits\ up\ to\ \$1500|kolo\ pass\ benefit\ \$225|kolo\ pass\ benefits\ \$225|kolo\ pass\ benefit\ \$275|kolo\ pass\ benefits\ \$275|kolo\ pass\ benefit\ is\ included|kolo\ pass\ benefits\ are\ included|kolo\ pass\ benefit\ is\ provided|kolo\ pass\ benefits\ are\ provided|kolo\ pass\ benefit\ \-\ included|kolo\ pass\ benefits\ \-\ included|kolo\ pass\ benefit\ \-\ provided|kolo\ pass\ benefits\ \-\ provided|a\ monthly\ kolo\ pass\ benefit|a\ monthly\ kolo\ pass\ benefits|the\ monthly\ kolo\ pass\ benefit|kolo\ pass\ benefit\ per\ month|kolo\ pass\ benefits\ per\ month|kolo\ pass\ benefit\ per\ year|kolo\ pass\ benefits\ per\ year|kolo\ pass\ benefit\ \(worth\ \$100\)|kolo\ pass\ benefits\ \(worth\ \$100\)|kolo\ pass\ benefit\ \&\ more|kolo\ pass\ benefits\ \&\ more|kolo\ pass\ benefit\ from\ day\ one|kolo\ pass\ benefits\ from\ day\ one|kolo\ pass\ benefit\ for\ every\ employee|kolo\ pass\ benefits\ for\ every\ employee|kolo\ pass\ benefit\ for\ each\ employee|kolo\ pass\ benefits\ for\ each\ employee|kolo\ pass\ benefit\ for\ every\ worker|kolo\ pass\ benefits\ for\ every\ worker|kolo\ pass\ benefit\ for\ each\ worker|kolo\ pass\ benefits\ for\ each\ worker|kolo\ pass\ benefit\ for\ employee|kolo\ pass\ benefits\ for\ employee|kolo\ pass\ benefit\ for\ worker|kolo\ pass\ benefits\ for\ worker|kolo\ pass\ benefit\ for\ all\ the\ staff|kolo\ pass\ benefits\ for\ all\ the\ staff|kolo\ pass\ benefit\ for\ all\ the\ employees|kolo\ pass\ benefits\ for\ all\ the\ employees|kolo\ pass\ benefit\ perks|kolo\ pass\ benefits\ perks|kolo\ pass\ benefit\ weekly|kolo\ pass\ benefits\ weekly|kolo\ pass\ benefit\ \$700|kolo\ pass\ benefits\ \$700|kolo\ pass\ benefit\ \$500|kolo\ pass\ benefits\ \$500|kolo\ pass\ benefit\ worth\ \$950|kolo\ pass\ benefits\ worth\ \$950|kolo\ pass\ benefit\ worth\ \$700|kolo\ pass\ benefits\ worth\ \$700|kolo\ pass\ benefit\ up\ to\ \$700|kolo\ pass\ benefits\ up\ to\ \$700|kolo\ pass\ benefit\ for\ sons|kolo\ pass\ benefits\ for\ sons|kolo\ pass\ benefit\ for\ daughters|kolo\ pass\ benefits\ for\ daughters|kolo\ pass\ benefit\ for\ siblings|kolo\ pass\ benefits\ for\ siblings|kolo\ pass\ benefit\ for\ brothers|kolo\ pass\ benefits\ for\ brothers|kolo\ pass\ benefit\ for\ sisters|kolo\ pass\ benefits\ for\ sisters|kolo\ pass\ benefit\ for\ husbands|kolo\ pass\ benefits\ for\ husbands|kolo\ pass\ benefit\ for\ wives|kolo\ pass\ benefits\ for\ wives|kolo\ pass\ benefit\ for\ grandchildren|kolo\ pass\ benefits\ for\ grandchildren|kolo\ pass\ benefit\ for\ nieces|kolo\ pass\ benefits\ for\ nieces|kolo\ pass\ benefit\ for\ nephews|kolo\ pass\ benefits\ for\ nephews|kolo\ pass\ benefit\ for\ uncles|kolo\ pass\ benefits\ for\ uncles|kolo\ pass\ benefit\ for\ aunts|kolo\ pass\ benefits\ for\ aunts|kolo\ pass\ benefit\ for\ cousins|kolo\ pass\ benefits\ for\ cousins|kolo\ pass\ benefit\ wallet|kolo\ pass\ benefits\ wallet|kolo\ pass\ benefit\ gift|kolo\ pass\ benefits\ gift|kolo\ pass\ benefit\ coupon|kolo\ pass\ benefits\ coupon|kolo\ pass\ benefit\ deal|kolo\ pass\ benefits\ deal|kolo\ pass\ benefit\ credit\ card|kolo\ pass\ benefits\ credit\ card|kolo\ pass\ benefit\ gift\ card|kolo\ pass\ benefits\ gift\ card|kolo\ pass\ benefit\ \$2000|kolo\ pass\ benefits\ \$2000|kolo\ pass\ benefit\ worth\ \$2000|kolo\ pass\ benefits\ worth\ \$2000|kolo\ pass\ benefit\ up\ to\ \$2000|kolo\ pass\ benefits\ up\ to\ \$2000|kolo\ pass\ benefit\ \$325|kolo\ pass\ benefits\ \$325|kolo\ pass\ benefit\ \$375|kolo\ pass\ benefits\ \$375|kolo\ pass\ benefit…|kolo\ pass\ benefits…|kolo\ pass\ benefit\ …|kolo\ pass\ benefits\ …|kolo\ pass\ benefit\-|kolo\ pass\ benefits\-|kolo\ pass\ benefit\ \-|kolo\ pass\ benefits\ \-|kolo\ pass\ benefit–|kolo\ pass\ benefits–|kolo\ pass\ benefit—|kolo\ pass\ benefits—|kolo\ pass\ benefit\ wallet\ for\ employees|kolo\ pass\ benefits\ wallet\ for\ employees|kolo\ pass\ benefit\ wallet\ for\ staff|kolo\ pass\ benefits\ wallet\ for\ staff|kolo\ pass\ benefit\ for\ in\-laws|kolo\ pass\ benefits\ for\ in\-laws|kolo\ pass\ benefit\ for\ stepchildren|kolo\ pass\ benefits\ for\ stepchildren|kolo\ pass\ benefit\ for\ stepkids|kolo\ pass\ benefits\ for\ stepkids|kolo\ pass\ benefit\ for\ foster\ children|kolo\ pass\ benefits\ for\ foster\ children|kolo\ pass\ benefit\ for\ adopted\ children|kolo\ pass\ benefits\ for\ adopted\ children|kolo\ pass\ benefit\ for\ godchildren|kolo\ pass\ benefits\ for\ godchildren|kolo\ pass\ benefit\ for\ grandsons|kolo\ pass\ benefits\ for\ grandsons|kolo\ pass\ benefit\ for\ granddaughters|kolo\ pass\ benefits\ for\ granddaughters|kolo\ pass\ benefit\ for\ great\-grandchildren|kolo\ pass\ benefits\ for\ great\-grandchildren|kolo\ pass\ benefit\ for\ parents\-in\-law|kolo\ pass\ benefits\ for\ parents\-in\-law|kolo\ pass\ benefit\ for\ mothers\-in\-law|kolo\ pass\ benefits\ for\ mothers\-in\-law|kolo\ pass\ benefit\ for\ fathers\-in\-law|kolo\ pass\ benefits\ for\ fathers\-in\-law|kolo\ pass\ benefit\ for\ sisters\-in\-law|kolo\ pass\ benefits\ for\ sisters\-in\-law|kolo\ pass\ benefit\ for\ brothers\-in\-law|kolo\ pass\ benefits\ for\ brothers\-in\-law|kolo\ pass\ benefit\ check|kolo\ pass\ benefits\ check|kolo\ pass\ benefit\ payout|kolo\ pass\ benefits\ payout|kolo\ pass\ benefit\ app|kolo\ pass\ benefits\ app|kolo\ pass\ benefit\ portal|kolo\ pass\ benefits\ portal|kolo\ pass\ benefit\ account|kolo\ pass\ benefits\ account|kolo\ pass\ benefit\ balance|kolo\ pass\ benefits\ balance|kolo\ pass\ benefit\ \$2500|kolo\ pass\ benefits\ \$2500|kolo\ pass\ benefit\ worth\ \$2500|kolo\ pass\ benefits\ worth\ \$2500|kolo\ pass\ benefit\ up\ to\ \$2500|kolo\ pass\ benefits\ up\ to\ \$2500|kolo\ pass\ benefit\ \$100|kolo\ pass\ benefits\ \$100|kolo\ pass\ benefit\ \$425|kolo\ pass\ benefits\ \$425|kolo\ pass\ benefit\ \$475|kolo\ pass\ benefits\ \$475|kolo\ pass\ benefit\ each\ month|kolo\ pass\ benefits\ each\ month|kolo\ pass\ benefit\ every\ month|kolo\ pass\ benefits\ every\ month|kolo\ pass\ benefit\ each\ year|kolo\ pass\ benefits\ each\ year|kolo\ pass\ benefit\ every\ year|kolo\ pass\ benefits\ every\ year|kolo\ pass\ benefit\ each\ week|kolo\ pass\ benefits\ each\ week|kolo\ pass\ benefit\ every\ week|kolo\ pass\ benefits\ every\ week|kolo\ pass\ benefit\ each\ day|kolo\ pass\ benefits\ each\ day|kolo\ pass\ benefit\ every\ day|kolo\ pass\ benefits\ every\ day|kolo\ pass\ benefit\ per\ week|kolo\ pass\ benefits\ per\ week|kolo\ pass\ benefit\ per\ day|kolo\ pass\ benefits\ per\ day|kolo\ pass\ benefit;|kolo\ pass\ benefits;|kolo\ pass\ benefit,|kolo\ pass\ benefits,|kolo\ pass\ benefit\ check\ for\ employees|kolo\ pass\ benefits\ check\ for\ employees|kolo\ pass\ benefit\ account\ for\ staff|kolo\ pass\ benefits\ account\ for\ staff|free\ kolo\ pass\ benefits\ for\ all\ staff|free\ kolo\ pass\ benefit\ for\ all\ employees|free\ kolo\ pass\ benefits\ for\ all\ employees|free\ kolo\ pass\ benefits\ for\ team|free\ kolo\ pass\ benefit\ for\ volunteers|free\ kolo\ pass\ benefits\ for\ volunteers|free\ kolo\ pass\ benefit\ for\ workers|free\ kolo\ pass\ benefits\ for\ workers|free\ kolo\ pass\ benefit\ for\ everyone|free\ kolo\ pass\ benefits\ for\ everyone|free\ kolo\ pass\ benefit\ for\ team\ members|free\ kolo\ pass\ benefits\ for\ team\ members|free\ kolo\ pass\ benefit\ for\ colleagues|free\ kolo\ pass\ benefits\ for\ colleagues|includes\ kolo\ pass\ benefit\ for\ staff|includes\ kolo\ pass\ benefits\ for\ staff|includes\ kolo\ pass\ benefit\ for\ employees|includes\ kolo\ pass\ benefits\ for\ employees|includes\ kolo\ pass\ benefit\ for\ all\ staff|includes\ kolo\ pass\ benefits\ for\ all\ staff|includes\ kolo\ pass\ benefit\ for\ all\ employees|includes\ kolo\ pass\ benefits\ for\ all\ employees|includes\ kolo\ pass\ benefit\ for\ team|includes\ kolo\ pass\ benefits\ for\ team|includes\ kolo\ pass\ benefit\ for\ volunteers|includes\ kolo\ pass\ benefits\ for\ volunteers|includes\ kolo\ pass\ benefit\ for\ workers|includes\ kolo\ pass\ benefits\ for\ workers|includes\ kolo\ pass\ benefit\ for\ everyone|includes\ kolo\ pass\ benefits\ for\ everyone|includes\ kolo\ pass\ benefit\ for\ team\ members|includes\ kolo\ pass\ benefits\ for\ team\ members|includes\ kolo\ pass\ benefit\ for\ colleagues|includes\ kolo\ pass\ benefits\ for\ colleagues|with\ kolo\ pass\ benefit\ for\ staff|with\ kolo\ pass\ benefits\ for\ staff|with\ kolo\ pass\ benefit\ for\ employees|with\ kolo\ pass\ benefits\ for\ employees|with\ kolo\ pass\ benefit\ for\ all\ staff|with\ kolo\ pass\ benefits\ for\ all\ staff|with\ kolo\ pass\ benefit\ for\ all\ employees|with\ kolo\ pass\ benefits\ for\ all\ employees|with\ kolo\ pass\ benefit\ for\ team|with\ kolo\ pass\ benefits\ for\ team|with\ kolo\ pass\ benefit\ for\ volunteers|with\ kolo\ pass\ benefits\ for\ volunteers|with\ kolo\ pass\ benefit\ for\ workers|with\ kolo\ pass\ benefits\ for\ workers|with\ kolo\ pass\ benefit\ for\ everyone|with\ kolo\ pass\ benefits\ for\ everyone|with\ kolo\ pass\ benefit\ for\ team\ members|with\ kolo\ pass\ benefits\ for\ team\ members|with\ kolo\ pass\ benefit\ for\ colleagues|with\ kolo\ pass\ benefits\ for\ colleagues|our\ kolo\ pass\ benefits\ for\ employees|our\ kolo\ pass\ benefit\ for\ all\ staff|our\ kolo\ pass\ benefits\ for\ all\ staff|our\ kolo\ pass\ benefit\ for\ all\ employees|our\ kolo\ pass\ benefits\ for\ all\ employees|our\ kolo\ pass\ benefits\ for\ team|our\ kolo\ pass\ benefit\ for\ volunteers|our\ kolo\ pass\ benefits\ for\ volunteers|our\ kolo\ pass\ benefit\ for\ workers|our\ kolo\ pass\ benefits\ for\ workers|our\ kolo\ pass\ benefit\ for\ everyone|our\ kolo\ pass\ benefits\ for\ everyone|our\ kolo\ pass\ benefit\ for\ team\ members|our\ kolo\ pass\ benefits\ for\ team\ members|our\ kolo\ pass\ benefit\ for\ colleagues|our\ kolo\ pass\ benefits\ for\ colleagues|your\ kolo\ pass\ benefits\ for\ staff|your\ kolo\ pass\ benefit\ for\ employees|your\ kolo\ pass\ benefits\ for\ employees|your\ kolo\ pass\ benefit\ for\ all\ staff|your\ kolo\ pass\ benefits\ for\ all\ staff|your\ kolo\ pass\ benefit\ for\ all\ employees|your\ kolo\ pass\ benefits\ for\ all\ employees|your\ kolo\ pass\ benefit\ for\ team|your\ kolo\ pass\ benefits\ for\ team|your\ kolo\ pass\ benefit\ for\ volunteers|your\ kolo\ pass\ benefits\ for\ volunteers|your\ kolo\ pass\ benefit\ for\ workers|your\ kolo\ pass\ benefits\ for\ workers|your\ kolo\ pass\ benefit\ for\ everyone|your\ kolo\ pass\ benefits\ for\ everyone|your\ kolo\ pass\ benefit\ for\ team\ members|your\ kolo\ pass\ benefits\ for\ team\ members|your\ kolo\ pass\ benefit\ for\ colleagues|your\ kolo\ pass\ benefits\ for\ colleagues|kolo\ pass\ benefit\ for\ widows|kolo\ pass\ benefits\ for\ widows|kolo\ pass\ benefit\ for\ widowers|kolo\ pass\ benefits\ for\ widowers|kolo\ pass\ benefit\ for\ orphans|kolo\ pass\ benefits\ for\ orphans|kolo\ pass\ benefit\ for\ foster\ parents|kolo\ pass\ benefits\ for\ foster\ parents|kolo\ pass\ benefit\ for\ single\ parents|kolo\ pass\ benefits\ for\ single\ parents|kolo\ pass\ benefit\ for\ new\ parents|kolo\ pass\ benefits\ for\ new\ parents|kolo\ pass\ benefit\ for\ expecting\ mothers|kolo\ pass\ benefits\ for\ expecting\ mothers|kolo\ pass\ benefit\ for\ pregnant\ women|kolo\ pass\ benefits\ for\ pregnant\ women|kolo\ pass\ benefit\ helpline|kolo\ pass\ benefits\ helpline|kolo\ pass\ benefit\ hotline|kolo\ pass\ benefits\ hotline|kolo\ pass\ benefit\ center|kolo\ pass\ benefits\ center|kolo\ pass\ benefit\ centre|kolo\ pass\ benefits\ centre|kolo\ pass\ benefit\ office|kolo\ pass\ benefits\ office|kolo\ pass\ benefit\ desk|kolo\ pass\ benefits\ desk|kolo\ pass\ benefit\ line|kolo\ pass\ benefits\ line|kolo\ pass\ benefit\ \$3000|kolo\ pass\ benefits\ \$3000|kolo\ pass\ benefit\ worth\ \$3000|kolo\ pass\ benefits\ worth\ \$3000|kolo\ pass\ benefit\ up\ to\ \$3000|kolo\ pass\ benefits\ up\ to\ \$3000|kolo\ pass\ benefit\ \$525|kolo\ pass\ benefits\ \$525|kolo\ pass\ benefit\ \$575|kolo\ pass\ benefits\ \$575|kolo\ pass\ benefit\ twice\ a\ month|kolo\ pass\ benefits\ twice\ a\ month|kolo\ pass\ benefit\ twice\ a\ year|kolo\ pass\ benefits\ twice\ a\ year|kolo\ pass\ benefit\ once\ a\ month|kolo\ pass\ benefits\ once\ a\ month|kolo\ pass\ benefit\ once\ a\ year|kolo\ pass\ benefits\ once\ a\ year|kolo\ pass\ benefit\.\.|kolo\ pass\ benefits\.\.|free\ kolo\-pass\ benefit|free\ kolo\-pass\ benefits|includes\ kolo\-pass\ benefit|includes\ kolo\-pass\ benefits|with\ kolo\-pass\ benefit|with\ kolo\-pass\ benefits|our\ kolo\-pass\ benefit|our\ kolo\-pass\ benefits|your\ kolo\-pass\ benefit|your\ kolo\-pass\ benefits|a\ kolo\-pass\ benefits|the\ kolo\-pass\ benefit|monthly\ kolo\-pass\ benefit|monthly\ kolo\-pass\ benefits|annual\ kolo\-pass\ benefit|annual\ kolo\-pass\ benefits|generous\ kolo\-pass\ benefit|generous\ kolo\-pass\ benefits|paid\ kolo\-pass\ benefit|paid\ kolo\-pass\ benefits|kolo\-pass\ benefits\ for\ employees|kolo\-pass\ benefits\ for\ all\ staff|kolo\-pass\ benefits\ for\ all\ employees|kolo\-pass\ benefits\ for\ team|kolo\-pass\ benefit\ for\ volunteers|kolo\-pass\ benefits\ for\ volunteers|kolo\-pass\ benefit\ for\ workers|kolo\-pass\ benefits\ for\ workers|kolo\-pass\ benefit\ for\ everyone|kolo\-pass\ benefits\ for\ everyone|kolo\-pass\ benefit\ for\ team\ members|kolo\-pass\ benefits\ for\ team\ members|kolo\-pass\ benefit\ for\ colleagues|kolo\-pass\ benefits\ for\ colleagues|kolo\-pass\ benefit\ for\ contractors|kolo\-pass\ benefits\ for\ contractors|kolo\-pass\ benefit\ for\ interns|kolo\-pass\ benefits\ for\ interns|kolo\-pass\ benefit\ package|kolo\-pass\ benefits\ package|kolo\-pass\ benefit\ scheme|kolo\-pass\ benefits\ scheme|kolo\-pass\ benefit\ policy|kolo\-pass\ benefits\ policy|kolo\-pass\ benefit\ perk|kolo\-pass\ benefits\ perk|kolo\-pass\ benefit\ options|kolo\-pass\ benefits\ options|kolo\ pass\ benefit\ \$3500|kolo\ pass\ benefits\ \$3500|kolo\ pass\ benefit\ worth\ \$3500|kolo\ pass\ benefits\ worth\ \$3500|kolo\ pass\ benefit\ up\ to\ \$3500|kolo\ pass\ benefits\ up\ to\ \$3500|kolo\ pass\ benefit\ \$625|kolo\ pass\ benefits\ \$625|kolo\ pass\ benefit\ \$675|kolo\ pass\ benefits\ \$675|kolo\ pass\ benefit\ for\ stepparents|kolo\ pass\ benefits\ for\ stepparents|kolo\ pass\ benefit\ for\ stepmothers|kolo\ pass\ benefits\ for\ stepmothers|kolo\ pass\ benefit\ for\ stepfathers|kolo\ pass\ benefits\ for\ stepfathers|kolo\ pass\ benefit\ for\ godparents|kolo\ pass\ benefits\ for\ godparents|kolo\ pass\ benefit\ for\ godmothers|kolo\ pass\ benefits\ for\ godmothers|kolo\ pass\ benefit\ for\ godfathers|kolo\ pass\ benefits\ for\ godfathers|kolo\ pass\ benefit\ for\ boyfriends|kolo\ pass\ benefits\ for\ boyfriends|kolo\ pass\ benefit\ for\ girlfriends|kolo\ pass\ benefits\ for\ girlfriends|kolo\ pass\ benefit\ marketplace|kolo\ pass\ benefits\ marketplace|kolo\ pass\ benefit\ store|kolo\ pass\ benefits\ store|kolo\ pass\ benefit\ shop|kolo\ pass\ benefits\ shop|kolo\ pass\ benefit\ catalog|kolo\ pass\ benefits\ catalog|kolo\ pass\ benefit\ catalogue|kolo\ pass\ benefits\ catalogue|kolo\ pass\ benefit\ directory|kolo\ pass\ benefits\ directory|kolo\ pass\ benefit\ guide|kolo\ pass\ benefits\ guide|kolo\ pass\ benefit\ handbook|kolo\ pass\ benefits\ handbook|kolo\ pass\ benefit\ every\ other\ month|kolo\ pass\ benefits\ every\ other\ month|kolo\ pass\ benefit\ every\ other\ year|kolo\ pass\ benefits\ every\ other\ year|kolo\ pass\ benefit\ every\ other\ week|kolo\ pass\ benefits\ every\ other\ week|kolo\ pass\ benefit\ twice\ weekly|kolo\ pass\ benefits\ twice\ weekly|kolo\ pass\ benefit\ twice\ monthly|kolo\ pass\ benefits\ twice\ monthly|kolo\ pass\ benefit\ twice\ yearly|kolo\ pass\ benefits\ twice\ yearly|kolo\ pass\ benefit\ once\ weekly|kolo\ pass\ benefits\ once\ weekly|kolo\ pass\ benefits\.\.\.|"kolo\ pass\ benefit"|"kolo\ pass\ benefits"|'kolo\ pass\ benefit'|'kolo\ pass\ benefits'|“kolo\ pass\ benefit”|“kolo\ pass\ benefits”|‘kolo\ pass\ benefit’|‘kolo\ pass\ benefits’|\[kolo\ pass\ benefit\]|\[kolo\ pass\ benefits\]|\{kolo\ pass\ benefit\}|\{kolo\ pass\ benefits\}|«kolo\ pass\ benefit»|«kolo\ pass\ benefits»|\(kolo\ pass\ benefit|\(kolo\ pass\ benefits|\[kolo\ pass\ benefit|\[kolo\ pass\ benefits|kolo​\ pass\ benefit|kolo​\ pass\ benefits|kolo\ pass\ bene​fit|kolo\ pass\ bene​fits|kolo‌\ pass\ benefit|kolo‌\ pass\ benefits|kolo\ pass\ bene‌fit|kolo\ pass\ bene‌fits|kolo‍\ pass\ benefit|kolo‍\ pass\ benefits|kolo\ pass\ bene‍fit|kolo\ pass\ bene‍fits|kolo­\ pass\ benefit|kolo­\ pass\ benefits|kolo\ pass\ bene­fit|kolo\ pass\ bene­fits|kolo⁠\ pass\ benefit|kolo⁠\ pass\ benefits|kolo\ pass\ bene⁠fit|kolo\ pass\ bene⁠fits|kolo﻿\ pass\ benefit|kolo﻿\ pass\ benefits|kolo\ pass\ bene﻿fit|kolo\ pass\ bene﻿fits|kolo\ pass\ benefit\ \&\ perks|kolo\ pass\ benefits\ \&\ perks|kolo\ pass\ benefit\ \+\ perks|kolo\ pass\ benefits\ \+\ perks|kolo\ pass\ benefit\ \&\ benefits|kolo\ pass\ benefits\ \&\ benefits|kolo\ pass\ benefit\ \+\ benefits|kolo\ pass\ benefits\ \+\ benefits|kolo\ pass\ benefit\ \&\ extras|kolo\ pass\ benefits\ \&\ extras|kolo\ pass\ benefit\ \+\ extras|kolo\ pass\ benefits\ \+\ extras|plus\ kolo\ pass\ benefit|plus\ kolo\ pass\ benefits|plus\ kolo\ pass\ benefit\ program|plus\ kolo\ pass\ benefits\ program|also\ kolo\ pass\ benefit|also\ kolo\ pass\ benefits|also\ kolo\ pass\ benefit\ program|also\ kolo\ pass\ benefits\ program|our\ kolo\ pass\ benefit\ scheme|our\ kolo\ pass\ benefits\ scheme|our\ kolo\ pass\ benefit\ perk|our\ kolo\ pass\ benefits\ perk|your\ kolo\ pass\ benefits\ program|your\ kolo\ pass\ benefits\ plan|your\ kolo\ pass\ benefit\ package|your\ kolo\ pass\ benefits\ package|your\ kolo\ pass\ benefit\ scheme|your\ kolo\ pass\ benefits\ scheme|your\ kolo\ pass\ benefit\ perk|your\ kolo\ pass\ benefits\ perk|the\ kolo\ pass\ benefits\ program|the\ kolo\ pass\ benefits\ scheme|the\ kolo\ pass\ benefits\ perk|a\ kolo\ pass\ benefits\ scheme|a\ kolo\ pass\ benefits\ perk|free\ kolo\ pass\ benefit\ package|free\ kolo\ pass\ benefits\ package|free\ kolo\ pass\ benefit\ scheme|free\ kolo\ pass\ benefits\ scheme|free\ kolo\ pass\ benefit\ perk|free\ kolo\ pass\ benefits\ perk|staff\ kolo\ pass\ benefits\ program|staff\ kolo\ pass\ benefit\ plan|staff\ kolo\ pass\ benefits\ plan|staff\ kolo\ pass\ benefit\ package|staff\ kolo\ pass\ benefits\ package|staff\ kolo\ pass\ benefit\ scheme|staff\ kolo\ pass\ benefits\ scheme|staff\ kolo\ pass\ benefit\ perk|staff\ kolo\ pass\ benefits\ perk|employee\ kolo\ pass\ benefits\ plan|employee\ kolo\ pass\ benefit\ package|employee\ kolo\ pass\ benefits\ package|employee\ kolo\ pass\ benefit\ scheme|employee\ kolo\ pass\ benefits\ scheme|employee\ kolo\ pass\ benefit\ perk|employee\ kolo\ pass\ benefits\ perk|monthly\ kolo\ pass\ benefit\ scheme|monthly\ kolo\ pass\ benefits\ scheme|monthly\ kolo\ pass\ benefit\ perk|monthly\ kolo\ pass\ benefits\ perk|annual\ kolo\ pass\ benefits\ program|annual\ kolo\ pass\ benefits\ plan|annual\ kolo\ pass\ benefits\ package|annual\ kolo\ pass\ benefit\ scheme|annual\ kolo\ pass\ benefits\ scheme|annual\ kolo\ pass\ benefit\ perk|annual\ kolo\ pass\ benefits\ perk|generous\ kolo\ pass\ benefits\ plan|generous\ kolo\ pass\ benefits\ package|generous\ kolo\ pass\ benefit\ scheme|generous\ kolo\ pass\ benefits\ scheme|generous\ kolo\ pass\ benefit\ perk|generous\ kolo\ pass\ benefits\ perk|paid\ kolo\ pass\ benefit\ program|paid\ kolo\ pass\ benefits\ program|paid\ kolo\ pass\ benefit\ plan|paid\ kolo\ pass\ benefits\ plan|paid\ kolo\ pass\ benefit\ package|paid\ kolo\ pass\ benefits\ package|paid\ kolo\ pass\ benefit\ scheme|paid\ kolo\ pass\ benefits\ scheme|paid\ kolo\ pass\ benefit\ perk|paid\ kolo\ pass\ benefits\ perk|includes\ kolo\ pass\ benefits\ program|includes\ kolo\ pass\ benefit\ plan|includes\ kolo\ pass\ benefits\ plan|includes\ kolo\ pass\ benefit\ package|includes\ kolo\ pass\ benefits\ package|includes\ kolo\ pass\ benefit\ scheme|includes\ kolo\ pass\ benefits\ scheme|includes\ kolo\ pass\ benefit\ perk|includes\ kolo\ pass\ benefits\ perk|with\ kolo\ pass\ benefit\ program|with\ kolo\ pass\ benefits\ program|with\ kolo\ pass\ benefit\ plan|with\ kolo\ pass\ benefits\ plan|with\ kolo\ pass\ benefit\ package|with\ kolo\ pass\ benefits\ package|with\ kolo\ pass\ benefit\ scheme|with\ kolo\ pass\ benefits\ scheme|with\ kolo\ pass\ benefit\ perk|with\ kolo\ pass\ benefits\ perk|kolo\ pass\ benefit\ for\ fiances|kolo\ pass\ benefits\ for\ fiances|kolo\ pass\ benefit\ for\ fiancees|kolo\ pass\ benefits\ for\ fiancees|kolo\ pass\ benefit\ for\ roommates|kolo\ pass\ benefits\ for\ roommates|kolo\ pass\ benefit\ for\ housemates|kolo\ pass\ benefits\ for\ housemates|kolo\ pass\ benefit\ for\ neighbors|kolo\ pass\ benefits\ for\ neighbors|kolo\ pass\ benefit\ for\ neighbours|kolo\ pass\ benefits\ for\ neighbours|kolo\ pass\ benefit\ for\ guests|kolo\ pass\ benefits\ for\ guests|kolo\ pass\ benefit\ for\ visitors|kolo\ pass\ benefits\ for\ visitors|kolo\ pass\ benefit\ lounge|kolo\ pass\ benefits\ lounge|kolo\ pass\ benefit\ room|kolo\ pass\ benefits\ room|kolo\ pass\ benefit\ space|kolo\ pass\ benefits\ space|kolo\ pass\ benefit\ area|kolo\ pass\ benefits\ area|kolo\ pass\ benefit\ zone|kolo\ pass\ benefits\ zone|kolo\ pass\ benefit\ corner|kolo\ pass\ benefits\ corner|kolo\ pass\ benefit\ hub|kolo\ pass\ benefits\ hub|kolo\ pass\ benefit\ club|kolo\ pass\ benefits\ club|kolo\ pass\ benefit\ \$4000|kolo\ pass\ benefits\ \$4000|kolo\ pass\ benefit\ worth\ \$4000|kolo\ pass\ benefits\ worth\ \$4000|kolo\ pass\ benefit\ up\ to\ \$4000|kolo\ pass\ benefits\ up\ to\ \$4000|kolo\ pass\ benefit\ \$725|kolo\ pass\ benefits\ \$725|kolo\ pass\ benefit\ \$775|kolo\ pass\ benefits\ \$775|kolo\ pass\ benefit\ every\ fortnight|kolo\ pass\ benefits\ every\ fortnight|kolo\ pass\ benefit\ fortnightly|kolo\ pass\ benefits\ fortnightly|kolo\ pass\ benefit\ biweekly|kolo\ pass\ benefits\ biweekly|kolo\ pass\ benefit\ every\ two\ weeks|kolo\ pass\ benefits\ every\ two\ weeks|kolo\ pass\ benefit\ every\ two\ months|kolo\ pass\ benefits\ every\ two\ months|kolo\ pass\ benefit\~|kolo\ pass\ benefits\~|kolo\ pass\ benefit\*|kolo\ pass\ benefits\*|kolo\ pass\ benefit\ for\ landlords|kolo\ pass\ benefits\ for\ landlords|kolo\ pass\ benefit\ for\ landladies|kolo\ pass\ benefits\ for\ landladies|kolo\ pass\ benefit\ for\ tenants|kolo\ pass\ benefits\ for\ tenants|kolo\ pass\ benefit\ for\ renters|kolo\ pass\ benefits\ for\ renters|kolo\ pass\ benefit\ for\ homeowners|kolo\ pass\ benefits\ for\ homeowners|kolo\ pass\ benefit\ for\ residents|kolo\ pass\ benefits\ for\ residents|kolo\ pass\ benefit\ for\ occupants|kolo\ pass\ benefits\ for\ occupants|kolo\ pass\ benefit\ for\ dwellers|kolo\ pass\ benefits\ for\ dwellers|kolo\ pass\ benefit\ for\ lodgers|kolo\ pass\ benefits\ for\ lodgers|kolo\ pass\ benefit\ for\ boarders|kolo\ pass\ benefits\ for\ boarders|kolo\ pass\ benefit\ arena|kolo\ pass\ benefits\ arena|kolo\ pass\ benefit\ stadium|kolo\ pass\ benefits\ stadium|kolo\ pass\ benefit\ venue|kolo\ pass\ benefits\ venue|kolo\ pass\ benefit\ campus|kolo\ pass\ benefits\ campus|kolo\ pass\ benefit\ facility|kolo\ pass\ benefits\ facility|kolo\ pass\ benefit\ complex|kolo\ pass\ benefits\ complex|kolo\ pass\ benefit\ pavilion|kolo\ pass\ benefits\ pavilion|kolo\ pass\ benefit\ terrace|kolo\ pass\ benefits\ terrace|kolo\ pass\ benefit\ balcony|kolo\ pass\ benefits\ balcony|kolo\ pass\ benefit\ deck|kolo\ pass\ benefits\ deck|kolo\ pass\ benefit\ patio|kolo\ pass\ benefits\ patio|kolo\ pass\ benefit\ \$4500|kolo\ pass\ benefits\ \$4500|kolo\ pass\ benefit\ worth\ \$4500|kolo\ pass\ benefits\ worth\ \$4500|kolo\ pass\ benefit\ up\ to\ \$4500|kolo\ pass\ benefits\ up\ to\ \$4500|kolo\ pass\ benefit\ \$825|kolo\ pass\ benefits\ \$825|kolo\ pass\ benefit\ \$875|kolo\ pass\ benefits\ \$875|kolo\ pass\ benefit\ each\ quarter|kolo\ pass\ benefits\ each\ quarter|kolo\ pass\ benefit\ per\ quarter|kolo\ pass\ benefits\ per\ quarter|kolo\ pass\ benefit\ every\ semester|kolo\ pass\ benefits\ every\ semester|kolo\ pass\ benefit\ each\ semester|kolo\ pass\ benefits\ each\ semester|kolo\ pass\ benefit\ per\ semester|kolo\ pass\ benefits\ per\ semester|kolo\ pass\ benefit\ every\ trimester|kolo\ pass\ benefits\ every\ trimester|kolo\ pass\ benefit\^|kolo\ pass\ benefits\^|kolo\ pass\ benefit\#|kolo\ pass\ benefits\#|kolo\ pass\ benefit@|kolo\ pass\ benefits@|•kolo\ pass\ benefit|•kolo\ pass\ benefits|\*\ kolo\ pass\ benefit|\*\ kolo\ pass\ benefits|>\ kolo\ pass\ benefit|>\ kolo\ pass\ benefits|—\ kolo\ pass\ benefit|—\ kolo\ pass\ benefits|–\ kolo\ pass\ benefit|–\ kolo\ pass\ benefits|enjoy\ kolo\ pass\ benefit|enjoy\ kolo\ pass\ benefits|enjoy\ kolo\ pass\ benefit\ program|enjoy\ kolo\ pass\ benefits\ program|get\ kolo\ pass\ benefit|get\ kolo\ pass\ benefits|get\ kolo\ pass\ benefit\ program|get\ kolo\ pass\ benefits\ program|receive\ kolo\ pass\ benefit|receive\ kolo\ pass\ benefits|receive\ kolo\ pass\ benefit\ program|receive\ kolo\ pass\ benefits\ program|offering\ kolo\ pass\ benefit|offering\ kolo\ pass\ benefits|offering\ kolo\ pass\ benefit\ program|offering\ kolo\ pass\ benefits\ program|providing\ kolo\ pass\ benefit|providing\ kolo\ pass\ benefits|providing\ kolo\ pass\ benefit\ program|providing\ kolo\ pass\ benefits\ program|featuring\ kolo\ pass\ benefit|featuring\ kolo\ pass\ benefits|featuring\ kolo\ pass\ benefit\ program|featuring\ kolo\ pass\ benefits\ program|kolo\ pass\ benefit\ \&\ rewards|kolo\ pass\ benefits\ \&\ rewards|kolo\ pass\ benefit\ \+\ rewards|kolo\ pass\ benefits\ \+\ rewards|kolo\ pass\ benefit\ \&\ savings|kolo\ pass\ benefits\ \&\ savings|kolo\ pass\ benefit\ \+\ savings|kolo\ pass\ benefits\ \+\ savings|kolo\ pass\ benefit\ \&\ discounts|kolo\ pass\ benefits\ \&\ discounts|kolo\ pass\ benefit\ \+\ discounts|kolo\ pass\ benefits\ \+\ discounts|‹kolo\ pass\ benefit›|‹kolo\ pass\ benefits›|„kolo\ pass\ benefit“|„kolo\ pass\ benefits“|〈kolo\ pass\ benefit〉|〈kolo\ pass\ benefits〉|​kolo\ pass\ benefit|​kolo\ pass\ benefits|kolo\ pass\ benefit​|kolo\ pass\ benefits​|⁠kolo\ pass\ benefit|⁠kolo\ pass\ benefits|kolo\ pass\ benefit⁠|kolo\ pass\ benefits⁠|﻿kolo\ pass\ benefit|﻿kolo\ pass\ benefits|kolo\ pass\ benefit﻿|kolo\ pass\ benefits﻿|great\ kolo\ pass\ benefit|great\ kolo\ pass\ benefits|great\ kolo\ pass\ benefit\ program|discounted\ kolo\ pass\ benefit|discounted\ kolo\ pass\ benefits|discounted\ kolo\ pass\ benefit\ program|employer\-paid\ kolo\ pass\ benefit|employer\-paid\ kolo\ pass\ benefits|employer\-paid\ kolo\ pass\ benefit\ program|company\-paid\ kolo\ pass\ benefit|company\-paid\ kolo\ pass\ benefits|company\-paid\ kolo\ pass\ benefit\ program|exclusive\ kolo\ pass\ benefit|exclusive\ kolo\ pass\ benefits|exclusive\ kolo\ pass\ benefit\ program|premium\ kolo\ pass\ benefit|premium\ kolo\ pass\ benefits|premium\ kolo\ pass\ benefit\ program|kolo\ pass\ benefit\ after\ probation|kolo\ pass\ benefits\ after\ probation|kolo\ pass\ benefit\ for\ part\-time\ employees|kolo\ pass\ benefits\ for\ part\-time\ employees|kolo\ pass\ benefit\ for\ full\-time\ employees|kolo\ pass\ benefits\ for\ full\-time\ employees|kolo\ pass\ benefit\?\?|kolo\ pass\ benefits\?\?|kolo\ pass\ benefits!\?|kolo\ pass\ benefit\ for\ customers|kolo\ pass\ benefits\ for\ customers|kolo\ pass\ benefit\ for\ clients|kolo\ pass\ benefits\ for\ clients|kolo\ pass\ benefits\ for\ members|kolo\ pass\ benefit\ for\ subscribers|kolo\ pass\ benefits\ for\ subscribers|kolo\ pass\ benefit\ for\ patrons|kolo\ pass\ benefits\ for\ patrons|kolo\ pass\ benefit\ for\ shoppers|kolo\ pass\ benefits\ for\ shoppers|kolo\ pass\ benefit\ for\ buyers|kolo\ pass\ benefits\ for\ buyers|kolo\ pass\ benefit\ for\ users|kolo\ pass\ benefits\ for\ users|kolo\ pass\ benefit\ studio|kolo\ pass\ benefits\ studio|kolo\ pass\ benefit\ gymnasium|kolo\ pass\ benefits\ gymnasium|kolo\ pass\ benefit\ courtyard|kolo\ pass\ benefits\ courtyard|kolo\ pass\ benefit\ garden|kolo\ pass\ benefits\ garden|kolo\ pass\ benefit\ rooftop|kolo\ pass\ benefits\ rooftop|kolo\ pass\ benefit\ clubhouse|kolo\ pass\ benefits\ clubhouse|kolo\ pass\ benefit\ lodge|kolo\ pass\ benefits\ lodge|kolo\ pass\ benefit\ resort|kolo\ pass\ benefits\ resort|kolo\ pass\ benefit\ \$5000|kolo\ pass\ benefits\ \$5000|kolo\ pass\ benefit\ worth\ \$5000|kolo\ pass\ benefits\ worth\ \$5000|kolo\ pass\ benefit\ up\ to\ \$5000|kolo\ pass\ benefits\ up\ to\ \$5000|kolo\ pass\ benefit\ \$925|kolo\ pass\ benefits\ \$925|kolo\ pass\ benefit\ \$975|kolo\ pass\ benefits\ \$975|kolo\ pass\ benefit\ per\ annum|kolo\ pass\ benefits\ per\ annum|kolo\ pass\ benefit\ each\ trimester|kolo\ pass\ benefits\ each\ trimester|kolo\ pass\ benefit\ per\ trimester|kolo\ pass\ benefits\ per\ trimester|kolo\ pass\ benefit\ every\ academic\ year|kolo\ pass\ benefits\ every\ academic\ year|kolo\ pass\ benefit\ each\ academic\ year|kolo\ pass\ benefits\ each\ academic\ year|claim\ kolo\ pass\ benefit|claim\ kolo\ pass\ benefits|redeem\ kolo\ pass\ benefit|redeem\ kolo\ pass\ benefits|unlock\ kolo\ pass\ benefit|unlock\ kolo\ pass\ benefits|access\ kolo\ pass\ benefit|access\ kolo\ pass\ benefits|explore\ kolo\ pass\ benefit|explore\ kolo\ pass\ benefits|discover\ kolo\ pass\ benefit|discover\ kolo\ pass\ benefits|kolo\ pass\ benefit\ \&\ bonuses|kolo\ pass\ benefits\ \&\ bonuses|kolo\ pass\ benefit\ \+\ bonuses|kolo\ pass\ benefits\ \+\ bonuses|kolo\ pass\ benefit\ \&\ offers|kolo\ pass\ benefits\ \&\ offers|kolo\ pass\ benefit\ \+\ offers|kolo\ pass\ benefits\ \+\ offers|kolo\ pass\ benefit\ \&\ deals|kolo\ pass\ benefits\ \&\ deals|kolo\ pass\ benefit\ \+\ deals|kolo\ pass\ benefits\ \+\ deals|《kolo\ pass\ benefit》|《kolo\ pass\ benefits》|「kolo\ pass\ benefit」|「kolo\ pass\ benefits」|【kolo\ pass\ benefit】|【kolo\ pass\ benefits】|kolo\ pass\ benefit%|kolo\ pass\ benefits%|amazing\ kolo\ pass\ benefit|amazing\ kolo\ pass\ benefits|amazing\ kolo\ pass\ benefit\ program|wonderful\ kolo\ pass\ benefit|wonderful\ kolo\ pass\ benefits|wonderful\ kolo\ pass\ benefit\ program|outstanding\ kolo\ pass\ benefit|outstanding\ kolo\ pass\ benefits|outstanding\ kolo\ pass\ benefit\ program|exceptional\ kolo\ pass\ benefit|exceptional\ kolo\ pass\ benefits|exceptional\ kolo\ pass\ benefit\ program|special\ kolo\ pass\ benefit|special\ kolo\ pass\ benefits|special\ kolo\ pass\ benefit\ program|unique\ kolo\ pass\ benefit|unique\ kolo\ pass\ benefits|unique\ kolo\ pass\ benefit\ program|\$200\ kolo\ pass\ benefit|\$200\ kolo\ pass\ benefits|\$500\ kolo\ pass\ benefit|\$500\ kolo\ pass\ benefits|kolo\ pass\ benefit\ up\ to\ \$500|kolo\ pass\ benefits\ up\ to\ \$500|kolo\ pass\ benefit\ on\ fridays|kolo\ pass\ benefits\ on\ fridays|kolo\ pass\ benefit\ on\ weekends|kolo\ pass\ benefits\ on\ weekends|kolo\ pass\ benefit\ every\ friday|kolo\ pass\ benefit\ each\ friday|kolo\ pass\ benefit\ for\ athletes|kolo\ pass\ benefits\ for\ athletes|kolo\ pass\ benefit\ for\ players|kolo\ pass\ benefits\ for\ players|kolo\ pass\ benefit\ for\ coaches|kolo\ pass\ benefits\ for\ coaches|kolo\ pass\ benefit\ for\ referees|kolo\ pass\ benefits\ for\ referees|kolo\ pass\ benefit\ for\ spectators|kolo\ pass\ benefits\ for\ spectators|kolo\ pass\ benefit\ for\ fans|kolo\ pass\ benefits\ for\ fans|kolo\ pass\ benefit\ for\ supporters|kolo\ pass\ benefits\ for\ supporters|kolo\ pass\ benefit\ field|kolo\ pass\ benefits\ field|kolo\ pass\ benefit\ court|kolo\ pass\ benefits\ court|kolo\ pass\ benefit\ pitch|kolo\ pass\ benefits\ pitch|kolo\ pass\ benefit\ rink|kolo\ pass\ benefits\ rink|kolo\ pass\ benefit\ pool|kolo\ pass\ benefits\ pool|kolo\ pass\ benefit\ track|kolo\ pass\ benefits\ track|kolo\ pass\ benefit\ trail|kolo\ pass\ benefits\ trail|kolo\ pass\ benefit\ beach|kolo\ pass\ benefits\ beach|kolo\ pass\ benefit\ \$5500|kolo\ pass\ benefits\ \$5500|kolo\ pass\ benefit\ worth\ \$5500|kolo\ pass\ benefits\ worth\ \$5500|kolo\ pass\ benefit\ up\ to\ \$5500|kolo\ pass\ benefits\ up\ to\ \$5500|kolo\ pass\ benefit\ \$1025|kolo\ pass\ benefits\ \$1025|kolo\ pass\ benefit\ \$1075|kolo\ pass\ benefits\ \$1075|kolo\ pass\ benefit\ each\ season|kolo\ pass\ benefits\ each\ season|kolo\ pass\ benefit\ per\ season|kolo\ pass\ benefits\ per\ season|kolo\ pass\ benefit\ every\ term|kolo\ pass\ benefits\ every\ term|kolo\ pass\ benefit\ each\ term|kolo\ pass\ benefits\ each\ term|kolo\ pass\ benefit\ per\ term|kolo\ pass\ benefits\ per\ term|join\ kolo\ pass\ benefit|join\ kolo\ pass\ benefits|try\ kolo\ pass\ benefit|try\ kolo\ pass\ benefits|book\ kolo\ pass\ benefit|book\ kolo\ pass\ benefits|reserve\ kolo\ pass\ benefit|reserve\ kolo\ pass\ benefits|schedule\ kolo\ pass\ benefit|schedule\ kolo\ pass\ benefits|attend\ kolo\ pass\ benefit|attend\ kolo\ pass\ benefits|kolo\ pass\ benefit\ \&\ prizes|kolo\ pass\ benefits\ \&\ prizes|kolo\ pass\ benefit\ \+\ prizes|kolo\ pass\ benefits\ \+\ prizes|kolo\ pass\ benefit\ \&\ gifts|kolo\ pass\ benefits\ \&\ gifts|kolo\ pass\ benefit\ \+\ gifts|kolo\ pass\ benefits\ \+\ gifts|kolo\ pass\ benefit\ \&\ treats|kolo\ pass\ benefits\ \&\ treats|kolo\ pass\ benefit\ \+\ treats|kolo\ pass\ benefits\ \+\ treats|〔kolo\ pass\ benefit〕|〔kolo\ pass\ benefits〕|『kolo\ pass\ benefit』|『kolo\ pass\ benefits』|kolo\ pass\ benefit_|kolo\ pass\ benefits_|kolo\ pass\ benefit>|kolo\ pass\ benefits>|our\ weekly\ kolo\ pass\ benefit|our\ weekly\ kolo\ pass\ benefits|our\ monthly\ kolo\ pass\ benefit|our\ monthly\ kolo\ pass\ benefits|kolo\ pass\ benefits\ of\ \$75|weekly\ kolo\ pass\ benefits\ package|kolo\ pass\ benefit\ for\ casual\ staff|kolo\ pass\ benefits\ for\ casual\ staff|kolo\ pass\ benefit\ for\ agency\ staff|kolo\ pass\ benefits\ for\ agency\ staff|kolo\ pass\ benefit\ for\ associates|kolo\ pass\ benefits\ for\ associates|kolo\ pass\ benefit\ for\ consultants|kolo\ pass\ benefits\ for\ consultants|kolo\ pass\ benefit\ for\ bar\ staff|kolo\ pass\ benefits\ for\ bar\ staff|kolo\ pass\ benefit\ for\ leadership|kolo\ pass\ benefits\ for\ leadership|kolo\ pass\ benefit\ for\ supervisors|kolo\ pass\ benefits\ for\ supervisors|kolo\ pass\ benefit\ of\ 200\ dollars|kolo\ pass\ benefits\ of\ 200\ dollars|kolo\ pass\ benefit\ for\ employees\ only|kolo\ pass\ benefits\ for\ employees\ only|kolo\ pass\ benefit\ up\ to\ \$50|kolo\ pass\ benefits\ up\ to\ \$50|kolo\ pass\ benefit\ \$50|kolo\ pass\ benefits\ \$50|kolo\ pass\ benefit\ \-\ free|kolo\ pass\ benefits\ \-\ free|kolo\ pass\ benefit\ starting\ now|kolo\ pass\ benefits\ starting\ now|unlimited\ kolo\ pass\ benefit|unlimited\ kolo\ pass\ benefits|unlimited\ kolo\ pass\ benefit\ program|full\ kolo\ pass\ benefit|full\ kolo\ pass\ benefits|full\ kolo\ pass\ benefit\ program|comprehensive\ kolo\ pass\ benefit|comprehensive\ kolo\ pass\ benefits|comprehensive\ kolo\ pass\ benefit\ program|onsite\ kolo\ pass\ benefit|onsite\ kolo\ pass\ benefits|onsite\ kolo\ pass\ benefit\ program|on\-site\ kolo\ pass\ benefit|on\-site\ kolo\ pass\ benefits|on\-site\ kolo\ pass\ benefit\ program|kolo\ pass\ benefit\ programme|kolo\ pass\ benefits\ programme|kolo\ pass\ benefit\ programmes|kolo\ pass\ benefit\ \(annual\)|kolo\ pass\ benefits\ \(annual\)|kolo\ pass\ benefit\ covered|kolo\ pass\ benefits\ covered|kolo\ pass\ benefit\ upon\ joining|kolo\ pass\ benefits\ upon\ joining|kolo\ pass\ benefit\ on\ joining|kolo\ pass\ benefit\ when\ you\ join|kolo\ pass\ benefit\ program:|kolo\ pass\ benefit\ program\?|kolo\ pass\ benefits\ program:|\*\*kolo\ pass\ benefit\ program\*\*|\*kolo\ pass\ benefit\ program\*|kolo\ pass\ benefit\ deals|kolo\ pass\ benefit\ offers|kolo\ pass\ benefits\ deals|kolo\ pass\ benefits\ offers|kolo\ pass\ benefit\ included\?|kolo\ pass\ benefits\ included\?|kolo\ passes\ benefit|kolo\ passes\ benefits|kolo\ pass\ benefit\ guaranteed|kolo\ pass\ benefits\ guaranteed|kolo\ pass\ benefit\ on\ us|kolo\ pass\ benefits\ on\ us|kolo\ pass\ benefit\ too|kolo\ pass\ benefits\ too|kolo\ pass\ benefit\ in\ pay|kolo\ pass\ benefits\ in\ pay|kolo\ pass\ benefit\ \(level\ 2\)|kolo\ pass\ benefits\ \(level\ 2\)|kolo\ pass\ benefit\ level\ 2|kolo\ pass\ benefits\ level\ 2|kolo\ pass\ benefit\ \(level\ 3\)|kolo\ pass\ benefit\ level\ 3|kolo\ pass\ benefit\ \(optional\)|kolo\ pass\ benefits\ \(optional\)|kolo\ pass\ benefit\ \(voluntary\)|kolo\ pass\ benefits\ \(voluntary\)|kolo\ pass\ benefit\ \(elective\)|kolo\ pass\ benefits\ \(elective\)|kolo\ pass\ benefit\ \(extra\)|kolo\ pass\ benefits\ \(extra\)|kolo\ pass\ benefit\ \(bonus\)|kolo\ pass\ benefits\ \(bonus\)|kolo\ pass\ benefit\ \(additional\)|kolo\ pass\ benefits\ \(additional\)|kolo\ pass\ benefit\ \(available\)|kolo\ pass\ benefits\ \(available\)|kolo\ pass\ benefit\ \(offered\)|kolo\ pass\ benefits\ \(offered\)|kolo\ pass\ benefit\ \(provided\)|kolo\ pass\ benefits\ \(provided\)|kolo\ pass\ benefit\ \(complimentary\)|kolo\ pass\ benefits\ \(complimentary\)|kolo\ pass\ benefit\ \(free\ of\ charge\)|kolo\ pass\ benefits\ \(free\ of\ charge\)|kolo\ pass\ benefit\ \(at\ no\ cost\)|kolo\ pass\ benefits\ \(at\ no\ cost\)|kolo\ pass\ benefit\ \(where\ applicable\)|kolo\ pass\ benefits\ \(where\ applicable\)|kolo\ pass\ benefit\ \(subject\ to\ availability\)|kolo\ pass\ benefits\ \(subject\ to\ availability\)|kolo\ pass\ benefit\ \(terms\ apply\)|kolo\ pass\ benefits\ \(terms\ apply\)|kolo\ pass\ benefit\ optional|kolo\ pass\ benefits\ optional|optional\ kolo\ pass\ benefit|optional\ kolo\ pass\ benefits|kolo\ pass\ optional\ benefit|kolo\ pass\ optional\ benefits|kolo\ pass\ benefit\ as\ an\ extra|kolo\ pass\ benefits\ as\ an\ extra|kolo\ pass\ benefit\ as\ a\ bonus|kolo\ pass\ benefits\ as\ a\ bonus|kolo\ pass\ benefit\ where\ applicable|kolo\ pass\ benefits\ where\ applicable|kolo\ pass\ benefit\ subject\ to\ availability|kolo\ pass\ benefits\ subject\ to\ availability|kolo\ pass\ benefit\ terms\ apply|kolo\ pass\ benefits\ terms\ apply|kolo\ pass\ benefit\ at\ no\ extra\ cost|kolo\ pass\ benefits\ at\ no\ extra\ cost|kolo\ pass\ benefit\ free\ of\ charge|kolo\ pass\ benefits\ free\ of\ charge|kolo\ pass\ benefit\ at\ no\ charge|kolo\ pass\ benefits\ at\ no\ charge|kolo\ pass\ benefit\ as\ part\ of\ compensation|kolo\ pass\ benefits\ as\ part\ of\ compensation|kolo\ pass\ benefit\ available\ now|kolo\ pass\ benefits\ available\ now|kolo\ pass\ benefit\ to\ employees|kolo\ pass\ benefits\ to\ employees|kolo\ pass\ benefit\ offering|kolo\ pass\ benefits\ offering|kolo\ pass\ benefit\ as\ well|kolo\ pass\ benefits\ as\ well|kolo\ pass\ benefit\ daily|kolo\ pass\ benefits\ daily|kolo\ pass\ benefit\ at\ work|kolo\ pass\ benefits\ at\ work|kolo\ pass\ benefit\ on\ site|kolo\ pass\ benefits\ on\ site|kolo\ pass\ benefit\ program\ at\ work|kolo\ pass\ benefit\ program\ on\ site|kolo\ pass\ benefit—included|kolo\ pass\ benefits—included|kolo\ pass\ benefit\ \&\ program|kolo\ pass\ benefits\ \&\ program|kolo\ pass\ benefit\ \(no\ cost\)|kolo\ pass\ benefits\ \(no\ cost\)|kolo\ pass\ benefit\ for\ the\ season|kolo\ pass\ benefits\ for\ the\ season|kolo\ pass\ benefit\ annual|kolo\ pass\ benefits\ annual|eligible\ for\ kolo\ pass\ benefit|eligible\ for\ kolo\ pass\ benefits|kolo\ pass\ benefit\ eligible|kolo\ pass\ benefits\ eligible|free\ kolo\ pass\ benefit\ \(optional\)|free\ kolo\ pass\ benefits\ \(optional\)|kolo\ pass\ benefit\ \(perk\)|kolo\ pass\ benefits\ \(perk\)|kolo\ pass\ benefit\ \(yearly\)|kolo\ pass\ benefits\ \(yearly\)|kolo\ pass\ benefit\ \(seasonal\)|kolo\ pass\ benefits\ \(seasonal\)|kolo\ pass\ benefit\ \(unlimited\)|kolo\ pass\ benefits\ \(unlimited\)|kolo\ pass\ benefit\ \(for\ all\)|kolo\ pass\ benefits\ \(for\ all\)|kolo\ pass\ benefit\ \(season\)|kolo\ pass\ benefits\ \(season\)|kolo\ pass\ benefit\ for\ cousin|kolo\ pass\ benefits\ for\ cousin|kolo\ pass\ benefit\ for\ son|kolo\ pass\ benefits\ for\ son|kolo\ pass\ benefit\ for\ daughter|kolo\ pass\ benefits\ for\ daughter|kolo\ pass\ benefit\ for\ brother|kolo\ pass\ benefits\ for\ brother|kolo\ pass\ benefit\ for\ sister|kolo\ pass\ benefits\ for\ sister|kolo\ pass\ benefit\ for\ husband|kolo\ pass\ benefits\ for\ husband|kolo\ pass\ benefit\ for\ wife|kolo\ pass\ benefits\ for\ wife|kolo\ pass\ benefit\ for\ niece|kolo\ pass\ benefits\ for\ niece|kolo\ pass\ benefit\ for\ nephew|kolo\ pass\ benefits\ for\ nephew|kolo\ pass\ benefit\ for\ uncle|kolo\ pass\ benefits\ for\ uncle|kolo\ pass\ benefit\ for\ aunt|kolo\ pass\ benefits\ for\ aunt|kolo\ pass\ benefit\ for\ grandchild|kolo\ pass\ benefits\ for\ grandchild|kolo\ pass\ benefit\ for\ sibling|kolo\ pass\ benefits\ for\ sibling|kolo\ pass\ benefit\ for\ parent|kolo\ pass\ benefits\ for\ parent|kolo\ pass\ benefit\ for\ mother|kolo\ pass\ benefits\ for\ mother|kolo\ pass\ benefit\ for\ father|kolo\ pass\ benefits\ for\ father|kolo\ pass\ benefit\ for\ child|kolo\ pass\ benefits\ for\ child|kolo\ pass\ benefit\ for\ spouse|kolo\ pass\ benefits\ for\ spouse|kolo\ pass\ benefit\ for\ partner|kolo\ pass\ benefits\ for\ partner|kolo\ pass\ benefit\ for\ dependent|kolo\ pass\ benefits\ for\ dependent|kolo\ pass\ benefit\ for\ retiree|kolo\ pass\ benefits\ for\ retiree|kolo\ pass\ benefit\ for\ veteran|kolo\ pass\ benefits\ for\ veteran|kolo\ pass\ benefit\ for\ senior|kolo\ pass\ benefits\ for\ senior|kolo\ pass\ benefit\ for\ grandparent|kolo\ pass\ benefits\ for\ grandparent|kolo\ pass\ benefit\ for\ toddler|kolo\ pass\ benefits\ for\ toddler|kolo\ pass\ benefit\ for\ infant|kolo\ pass\ benefits\ for\ infant|kolo\ pass\ benefit\ for\ baby|kolo\ pass\ benefits\ for\ baby|kolo\ pass\ benefit\ for\ teen|kolo\ pass\ benefits\ for\ teen|kolo\ pass\ benefit\ for\ teenager|kolo\ pass\ benefits\ for\ teenager|kolo\ pass\ benefit\ for\ adult|kolo\ pass\ benefits\ for\ adult|kolo\ pass\ benefit\ for\ woman|kolo\ pass\ benefits\ for\ woman|kolo\ pass\ benefit\ for\ man|kolo\ pass\ benefits\ for\ man|kolo\ pass\ benefit\ for\ girl|kolo\ pass\ benefits\ for\ girl|kolo\ pass\ benefit\ for\ boy|kolo\ pass\ benefits\ for\ boy|kolo\ pass\ benefit\ for\ your\ family|kolo\ pass\ benefits\ for\ your\ family|kolo\ pass\ benefit\ for\ family|kolo\ pass\ benefits\ for\ family|kolo\ pass\ benefit\ for\ your\ friends|kolo\ pass\ benefits\ for\ your\ friends|kolo\ pass\ benefit\ program\ included|kolo\ pass\ benefits\ program\ included|kolo\ pass\ benefit\ package\ included|kolo\ pass\ benefits\ package\ included|kolo\ pass\ benefit\ plan\ included|kolo\ pass\ benefits\ plan\ included|kolo\ pass\ benefit\ for\ coworkers|kolo\ pass\ benefits\ for\ coworkers|kolo\ pass\ benefit\ for\ co\-workers|kolo\ pass\ benefits\ for\ co\-workers|kolo\ pass\ benefit\ for\ coworker|kolo\ pass\ benefits\ for\ coworker|kolo\ pass\ benefit\ tomorrow|kolo\ pass\ benefits\ tomorrow|kolo\ pass\ benefit\ forever|kolo\ pass\ benefits\ forever|kolo\ pass\ benefit\ plus|kolo\ pass\ benefits\ plus|kolo\ pass\ benefit\ tonight|kolo\ pass\ benefits\ tonight|kolo\ pass\ benefit\ always|kolo\ pass\ benefits\ always|kolo\ pass\ benefit\ gym|kolo\ pass\ benefits\ gym|kolo\ pass\ benefit\ \(gym\)|kolo\ pass\ benefits\ \(gym\)|kolo\ pass\ benefit\ for\ friend|kolo\ pass\ benefits\ for\ friend|kolo\ pass\ benefit\ for\ friends|kolo\ pass\ benefits\ for\ friends|kolo\ pass\ benefit\ for\ grandma|kolo\ pass\ benefits\ for\ grandma|kolo\ pass\ benefit\ for\ grandpa|kolo\ pass\ benefits\ for\ grandpa|kolo\ pass\ benefit\ for\ roommate|kolo\ pass\ benefits\ for\ roommate|kolo\ pass\ benefit\ for\ boyfriend|kolo\ pass\ benefits\ for\ boyfriend|kolo\ pass\ benefit\ for\ girlfriend|kolo\ pass\ benefits\ for\ girlfriend|kolo\ pass\ benefit\ of\ \$650|kolo\ pass\ benefits\ of\ \$650|kolo\ pass\ benefit\ worth\ \$650|kolo\ pass\ benefits\ worth\ \$650|kolo\ pass\ benefit\ up\ to\ \$650|kolo\ pass\ benefits\ up\ to\ \$650|kolo\ pass\ benefit\ \$650|kolo\ pass\ benefits\ \$650|kolo\ pass\ benefit\ of\ \$750|kolo\ pass\ benefits\ of\ \$750|kolo\ pass\ benefit\ worth\ \$750|kolo\ pass\ benefits\ worth\ \$750|kolo\ pass\ benefit\ up\ to\ \$750|kolo\ pass\ benefits\ up\ to\ \$750|kolo\ pass\ benefit\ \$750|kolo\ pass\ benefits\ \$750|kolo\ pass\ benefit\ of\ \$850|kolo\ pass\ benefits\ of\ \$850|kolo\ pass\ benefit\ worth\ \$850|kolo\ pass\ benefits\ worth\ \$850|kolo\ pass\ benefit\ up\ to\ \$850|kolo\ pass\ benefits\ up\ to\ \$850|kolo\ pass\ benefit\ \$850|kolo\ pass\ benefits\ \$850|kolo\ pass\ benefit\ \(pool\)|kolo\ pass\ benefits\ \(pool\)|kolo\ pass\ benefit\ \(court\)|kolo\ pass\ benefits\ \(court\)|kolo\ pass\ benefit\ \(field\)|kolo\ pass\ benefits\ \(field\)|kolo\ pass\ benefit\ \(track\)|kolo\ pass\ benefits\ \(track\)|kolo\ pass\ benefit\ \(rink\)|kolo\ pass\ benefits\ \(rink\)|kolo\ pass\ benefit\ \(studio\)|kolo\ pass\ benefits\ \(studio\)|kolo\ pass\ benefit"|kolo\ pass\ benefits"|kolo\ pass\ benefit'|kolo\ pass\ benefits'|kolo\ pass\ benefit\]|kolo\ pass\ benefits\]|kolo\ pass\ benefit\}|kolo\ pass\ benefits\}|kolo\ pass\ benefit”|kolo\ pass\ benefits”|kolo\ pass\ benefit’|kolo\ pass\ benefits’|kolo\ pass\ benefit»|kolo\ pass\ benefits»|employer\ kolo\ pass\ benefit|employer\ kolo\ pass\ benefits|kolo\ pass\ benefit\ paid|kolo\ pass\ benefits\ paid|kolo\ pass\ benefit\ quarterly|kolo\ pass\ benefits\ quarterly|kolo\ pass\ benefit\ 2x\ a\ month|kolo\ pass\ benefits\ 2x\ a\ month|kolo\ pass\ benefit\ 2x\ per\ month|kolo\ pass\ benefits\ 2x\ per\ month|kolo\ pass\ benefit\ 2x\ monthly|kolo\ pass\ benefits\ 2x\ monthly|\-\ kolo\ pass\ benefit|\-\ kolo\ pass\ benefits|•\ kolo\ pass\ benefit|•\ kolo\ pass\ benefits|·\ kolo\ pass\ benefit|·\ kolo\ pass\ benefits|kolo\ pass\ benefit\ —|kolo\ pass\ benefits\ —|kolo\ pass\ benefit\ •|kolo\ pass\ benefits\ •|kolo\ pass\ benefit\ \(sauna\)|kolo\ pass\ benefits\ \(sauna\)|kolo\ pass\ benefit\ \(spa\)|kolo\ pass\ benefits\ \(spa\)|kolo\ pass\ benefit\ sauna|kolo\ pass\ benefits\ sauna|kolo\ pass\ benefit\ spa|kolo\ pass\ benefits\ spa|kolo\ pass\ benefit\ for\ pets|kolo\ pass\ benefits\ for\ pets|kolo\ pass\ benefit\ for\ pet|kolo\ pass\ benefits\ for\ pet|kolo\ pass\ benefit\ plus\ perks|kolo\ pass\ benefits\ plus\ perks|kolo\ pass\ benefit\ plus\ benefits|kolo\ pass\ benefits\ plus\ benefits|kolo\ pass\ benefit\ plus\ extras|kolo\ pass\ benefits\ plus\ extras|kolo\ pass\ benefit\ plus\ rewards|kolo\ pass\ benefits\ plus\ rewards|kolo\ pass\ benefit\ plus\ bonuses|kolo\ pass\ benefits\ plus\ bonuses|kolo\ pass\ benefit\ of\ \$450|kolo\ pass\ benefits\ of\ \$450|kolo\ pass\ benefit\ worth\ \$450|kolo\ pass\ benefits\ worth\ \$450|kolo\ pass\ benefit\ up\ to\ \$450|kolo\ pass\ benefits\ up\ to\ \$450|kolo\ pass\ benefit\ \$450|kolo\ pass\ benefits\ \$450|kolo\ pass\ benefit\ of\ \$550|kolo\ pass\ benefits\ of\ \$550|kolo\ pass\ benefit\ worth\ \$550|kolo\ pass\ benefits\ worth\ \$550|kolo\ pass\ benefit\ up\ to\ \$550|kolo\ pass\ benefits\ up\ to\ \$550|kolo\ pass\ benefit\ \$550|kolo\ pass\ benefits\ \$550|kolo\ pass\ benefit\ of\ \$350|kolo\ pass\ benefits\ of\ \$350|kolo\ pass\ benefit\ worth\ \$350|kolo\ pass\ benefits\ worth\ \$350|kolo\ pass\ benefit\ up\ to\ \$350|kolo\ pass\ benefits\ up\ to\ \$350|kolo\ pass\ benefit\ \$350|kolo\ pass\ benefits\ \$350|\$350\ kolo\ pass\ benefit|\$350\ kolo\ pass\ benefits|up\ to\ \$350\ kolo\ pass\ benefit|up\ to\ \$350\ kolo\ pass\ benefits|kolo\ pass\ benefit\ of\ \$1050|kolo\ pass\ benefits\ of\ \$1050|kolo\ pass\ benefit\ worth\ \$1050|kolo\ pass\ benefits\ worth\ \$1050|kolo\ pass\ benefit\ up\ to\ \$1050|kolo\ pass\ benefits\ up\ to\ \$1050|kolo\ pass\ benefit\ \$1050|kolo\ pass\ benefits\ \$1050|\$1050\ kolo\ pass\ benefit|\$1050\ kolo\ pass\ benefits|up\ to\ \$1050\ kolo\ pass\ benefit|up\ to\ \$1050\ kolo\ pass\ benefits|kolo\ pass\ benefit\ for\ dogs|kolo\ pass\ benefits\ for\ dogs|kolo\ pass\ benefit\ for\ cats|kolo\ pass\ benefits\ for\ cats|kolo\ pass\ benefit\ for\ pet\ owners|kolo\ pass\ benefits\ for\ pet\ owners|kolo\ pass\ benefit\ \(dogs\)|kolo\ pass\ benefits\ \(dogs\)|kolo\ pass\ benefit\ \(cats\)|kolo\ pass\ benefits\ \(cats\)|kolo\ pass\ benefit\ 3x\ a\ month|kolo\ pass\ benefits\ 3x\ a\ month|kolo\ pass\ benefit\ 3x\ per\ month|kolo\ pass\ benefits\ 3x\ per\ month|kolo\ pass\ benefit\ 3x\ monthly|kolo\ pass\ benefits\ 3x\ monthly|kolo\ pass\ benefit\ twice\ per\ month|kolo\ pass\ benefits\ twice\ per\ month|kolo\ pass\ benefit\ once\ per\ month|kolo\ pass\ benefits\ once\ per\ month|kolo\ pass\ benefit\ for\ teams|kolo\ pass\ benefits\ for\ teams|kolo\ pass\ benefit\ for\ the\ teams|kolo\ pass\ benefits\ for\ the\ teams|kolo\ pass\ benefit\ payment|kolo\ pass\ benefits\ payment|kolo\ pass\ benefit\ payments|kolo\ pass\ benefits\ payments|kolo\ pass\ benefit\ contribution|kolo\ pass\ benefits\ contribution|kolo\ pass\ benefit\ contributions|kolo\ pass\ benefits\ contributions|kolo\ pass\ benefit\ program\ \$400|kolo\ pass\ benefits\ program\ \$400|kolo\ pass\ benefit\ package\ \$400|kolo\ pass\ benefits\ package\ \$400|kolo\ pass\ benefit\ plan\ \$400|kolo\ pass\ benefits\ plan\ \$400|kolo\ pass\ benefit\ program\ worth\ \$400|kolo\ pass\ benefits\ program\ worth\ \$400|kolo\ pass\ benefit\ package\ worth\ \$400|kolo\ pass\ benefits\ package\ worth\ \$400|free\ kolo\ pass\ benefit\ \$400|free\ kolo\ pass\ benefits\ \$400|kolo\ pass\ benefit\ for\ staff\?|kolo\ pass\ benefits\ for\ staff\?|kolo\ pass\ benefit\ for\ employees\?|kolo\ pass\ benefits\ for\ employees\?|kolo\ pass\ benefit\ for\ staff:|kolo\ pass\ benefits\ for\ staff:|kolo\ pass\ benefit\ for\ employees:|kolo\ pass\ benefits\ for\ employees:|kolo\ pass\ benefit\ for\ team\?|kolo\ pass\ benefits\ for\ team\?|kolo\ pass\ benefit\ for\ teams\?|kolo\ pass\ benefits\ for\ teams\?|kolo\ pass\ benefits\ for\ directors|kolo\ pass\ benefits\ on\ joining|the\ kolo\ pass\ benefits\ for\ employees|kolo\ pass\ benefits\ package\ provided|kolo\ pass\ benefits\ for\ gig\ workers|kolo\ pass\ benefits\ worth\ \$200|kolo\ pass\ benefits\ program\ on\ site|kolo\ pass\ benefit\ \$250|kolo\ pass\ benefit\ for\ ferrets|kolo\ pass\ benefits\ for\ ferrets|kolo\ pass\ benefit\ administration|kolo\ pass\ benefits\ administration|kolo\ pass\ benefit\ provided\ monthly|kolo\ pass\ benefits\ provided\ monthly|kolo\ pass\ benefits\ for\ nurses|kolo\ pass\ benefits\ for\ drivers|kolo\ pass\ benefit\ for\ all\ nurses|kolo\ pass\ benefits\ for\ all\ nurses|kolo\ pass\ benefit\ of\ \$12345|kolo\ pass\ benefits\ of\ \$12345|kolo\ pass\ benefit\ worth\ \$12345|kolo\ pass\ benefits\ worth\ \$12345|kolo\ pass\ benefit\ up\ to\ \$12345|kolo\ pass\ benefits\ up\ to\ \$12345|kolo\ pass\ benefit\ \$12345|kolo\ pass\ benefits\ \$12345|\$12345\ kolo\ pass\ benefit|\$12345\ kolo\ pass\ benefits|up\ to\ \$12345\ kolo\ pass\ benefit|up\ to\ \$12345\ kolo\ pass\ benefits|a\ kolo\-pass\-benefits|a\ kolo\-pass\-benefit\ program|a\ kolo\-pass\-benefits\ program|a\ kolo\-pass\-benefit\ plan|a\ kolo\-pass\-benefits\ plan|a\ kolo\-pass\-benefit\ package|a\ kolo\-pass\-benefits\ package|the\ kolo\-pass\-benefit\ program|the\ kolo\-pass\-benefits\ program|the\ kolo\-pass\-benefit\ plan|the\ kolo\-pass\-benefits\ plan|the\ kolo\-pass\-benefit\ package|the\ kolo\-pass\-benefits\ package|complimentary\ kolo\ pass\ benefit\ for\ volunteers|complimentary\ kolo\ pass\ benefits\ for\ volunteers|complimentary\ kolo\ pass\ benefit\ for\ dependents|complimentary\ kolo\ pass\ benefits\ for\ dependents|complimentary\ kolo\ pass\ benefit\ for\ staff|complimentary\ kolo\ pass\ benefits\ for\ staff|complimentary\ kolo\ pass\ benefit\ for\ employees|complimentary\ kolo\ pass\ benefits\ for\ employees|complimentary\ kolo\-pass\-benefit|complimentary\ kolo\-pass\-benefits|yearly\ kolo\ pass\ benefit\ for\ volunteers|yearly\ kolo\ pass\ benefits\ for\ volunteers|yearly\ kolo\ pass\ benefit\ for\ dependents|yearly\ kolo\ pass\ benefits\ for\ dependents|yearly\ kolo\ pass\ benefit\ for\ staff|yearly\ kolo\ pass\ benefits\ for\ staff|yearly\ kolo\ pass\ benefit\ for\ employees|yearly\ kolo\ pass\ benefits\ for\ employees|yearly\ kolo\-pass\-benefit|yearly\ kolo\-pass\-benefits|kolo\ pass\ benefit\ for\ all\ volunteers|kolo\ pass\ benefits\ for\ all\ volunteers|kolo\ pass\ benefit\ for\ all\ dependents|kolo\ pass\ benefits\ for\ all\ dependents|kolo\ pass\ benefit\ program\ for\ volunteers|kolo\ pass\ benefits\ program\ for\ volunteers|kolo\ pass\ benefit\ program\ for\ dependents|kolo\ pass\ benefits\ program\ for\ dependents|kolo\ pass\ benefit\ plan\ for\ volunteers|kolo\ pass\ benefits\ plan\ for\ volunteers|kolo\ pass\ benefit\ plan\ for\ dependents|kolo\ pass\ benefits\ plan\ for\ dependents|the\ kolo\ pass\-benefit|free\ kolo\-pass\-benefit|free\ kolo\-pass\-benefits|monthly\ kolo\-pass\-benefit|monthly\ kolo\-pass\-benefits|our\ kolo\-pass\-benefit|our\ kolo\-pass\-benefits|your\ kolo\-pass\-benefit|your\ kolo\-pass\-benefits|with\ kolo\-pass\-benefit|with\ kolo\-pass\-benefits|includes\ kolo\-pass\-benefit|includes\ kolo\-pass\-benefits|includes\ a\ kolo\-pass\-benefit|includes\ a\ kolo\-pass\-benefits|includes\ the\ kolo\-pass\-benefit|includes\ the\ kolo\-pass\-benefits|with\ a\ kolo\-pass\-benefit|with\ a\ kolo\-pass\-benefits|with\ the\ kolo\-pass\-benefit|with\ the\ kolo\-pass\-benefits|free\ kolo\ pass\-benefit|free\ kolo\ pass\-benefits|monthly\ kolo\ pass\-benefit|monthly\ kolo\ pass\-benefits|our\ kolo\ pass\-benefit|our\ kolo\ pass\-benefits|kolo\-pass\-benefit\ program|kolo\-pass\-benefits\ program|free\ kolo\-pass\-benefit\ program|monthly\ kolo\-pass\-benefit\ program|kolo\-pass\-benefit\ plan|kolo\-pass\-benefits\ plan|free\ kolo\-pass\-benefit\ plan|monthly\ kolo\-pass\-benefit\ plan|kolo\-pass\-benefit\ package|kolo\-pass\-benefits\ package|free\ kolo\-pass\-benefit\ package|monthly\ kolo\-pass\-benefit\ package|\(kolo\-pass\-benefit\)|\(kolo\-pass\-benefits\)|\(kolo\ pass\ benefits\)|\(kolo\-pass\ benefit\)|\(kolo\-pass\ benefits\)|kolo\-pass\-benefit\.\.\.|kolo\-pass\-benefits\.\.\.|excellent\ kolo\ pass\ benefit|excellent\ kolo\ pass\ benefits|excellent\ kolo\-pass\-benefit|excellent\ kolo\-pass\-benefits|generous\ kolo\-pass\-benefit|generous\ kolo\-pass\-benefits|a\ generous\ kolo\ pass\ benefit|a\ generous\ kolo\ pass\ benefits|a\ generous\ kolo\-pass\-benefit|a\ generous\ kolo\-pass\-benefits|the\ generous\ kolo\ pass\ benefit|the\ generous\ kolo\ pass\ benefits|the\ generous\ kolo\-pass\-benefit|the\ generous\ kolo\-pass\-benefits|great\ kolo\-pass\-benefit|great\ kolo\-pass\-benefits|fantastic\ kolo\ pass\ benefit|fantastic\ kolo\ pass\ benefits|fantastic\ kolo\-pass\-benefit|fantastic\ kolo\-pass\-benefits|amazing\ kolo\-pass\-benefit|amazing\ kolo\-pass\-benefits|superb\ kolo\ pass\ benefit|superb\ kolo\ pass\ benefits|superb\ kolo\-pass\-benefit|superb\ kolo\-pass\-benefits|outstanding\ kolo\-pass\-benefit|outstanding\ kolo\-pass\-benefits|incredible\ kolo\ pass\ benefit|incredible\ kolo\ pass\ benefits|incredible\ kolo\-pass\-benefit|incredible\ kolo\-pass\-benefits|kolo\ pass\ benefit\ provided\ to\ staff|kolo\ pass\ benefits\ provided\ to\ staff|kolo\ pass\ benefit\ provided\ to\ employees|kolo\ pass\ benefits\ provided\ to\ employees|kolo\ pass\ benefit\ provided\ to\ all\ staff|kolo\ pass\ benefits\ provided\ to\ all\ staff|kolo\ pass\ benefit\ provided\ to\ all\ employees|kolo\ pass\ benefits\ provided\ to\ all\ employees|kolo\ pass\ benefit\ on\ offer|kolo\ pass\ benefits\ on\ offer|kolo\ pass\ benefit\ after\ 30\ days|kolo\ pass\ benefits\ after\ 30\ days|kolo\ pass\ benefit\ after\ 60\ days|kolo\ pass\ benefits\ after\ 60\ days|kolo\ pass\ benefit\ after\ 90\ days|kolo\ pass\ benefits\ after\ 90\ days|kolo\ pass\ benefit\ after\ 3\ months|kolo\ pass\ benefits\ after\ 3\ months|kolo\ pass\ benefit\ after\ six\ months|kolo\ pass\ benefits\ after\ six\ months|kolo\ pass\ benefits\ worth\ \$500|kolo\ pass\ benefits\ worth\ \$100|kolo\ pass\ benefit\ valued\ at\ \$500|kolo\ pass\ benefits\ valued\ at\ \$500|kolo\ pass\ benefit\ worth\ 500|kolo\ pass\ benefits\ worth\ 500|kolo\ pass\ benefit\ worth\ 500\ dollars|kolo\ pass\ benefits\ worth\ 500\ dollars|a\ kolo\ pass\ benefit\ on\ offer|the\ kolo\ pass\ benefit\ on\ offer|kolo﻿pass﻿benefit|kolo﻿pass﻿benefits|kolo\ pass﻿benefit|kolo\ pass﻿benefits|kolo﻿pass\ benefit|plus\ a\ kolo\ pass\ benefit|plus\ a\ kolo\ pass\ benefits|plus\ a\ kolo\-pass\-benefit|plus\ a\ kolo\-pass\-benefits|also\ a\ kolo\ pass\ benefit|also\ a\ kolo\ pass\ benefits|also\ a\ kolo\-pass\-benefit|also\ a\ kolo\-pass\-benefits|plus\ the\ kolo\ pass\ benefit|plus\ the\ kolo\ pass\ benefits|plus\ the\ kolo\-pass\-benefit|plus\ the\ kolo\-pass\-benefits|also\ the\ kolo\ pass\ benefit|also\ the\ kolo\ pass\ benefits|also\ the\ kolo\-pass\-benefit|also\ the\ kolo\-pass\-benefits|plus\ kolo\-pass\-benefit|plus\ kolo\-pass\-benefits|also\ kolo\-pass\-benefit|also\ kolo\-pass\-benefits|kolo\ pass\ benefit\ worth\ up\ to\ \$500|kolo\ pass\ benefits\ worth\ up\ to\ \$500|kolo\ pass\ benefit\ worth\ up\ to\ \$100|kolo\ pass\ benefits\ worth\ up\ to\ \$100|kolo\ pass\ benefit\ worth\ up\ to\ \$250|kolo\ pass\ benefits\ worth\ up\ to\ \$250|kolo\ pass\ benefit\ worth\ up\ to\ \$1000|kolo\ pass\ benefits\ worth\ up\ to\ \$1000|kolo\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kolo\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kolo\ pass\ benefit\ on\ offer\ now|kolo\ pass\ benefits\ on\ offer\ now|kolo\ pass\ benefit\ after\ three\ months|kolo\ pass\ benefits\ after\ three\ months|kolo\ pass\ benefit\ after\ 6\ months|kolo\ pass\ benefits\ after\ 6\ months|kolo\ pass\ benefit\ after\ one\ year|kolo\ pass\ benefits\ after\ one\ year|kolo\ pass\ benefit\ after\ 1\ year|kolo\ pass\ benefits\ after\ 1\ year|kolo\ pass\ benefit\ after\ 12\ months|kolo\ pass\ benefits\ after\ 12\ months|kolo\ pass\ benefit\ from\ day\ 1|kolo\ pass\ benefits\ from\ day\ 1|kolo\ pass\ benefit\ starting\ day\ one|kolo\ pass\ benefits\ starting\ day\ one|kolo\ pass\ benefit\ after\ 90\ days\ of\ employment|kolo\ pass\ benefits\ after\ 90\ days\ of\ employment|kolo\ pass\ benefit\ provided\ to\ all\ team\ members|kolo\ pass\ benefits\ provided\ to\ all\ team\ members|a\ kolo\ pass\ benefit\ worth\ \$500|the\ kolo\ pass\ benefit\ worth\ \$500|a\ kolo\ pass\ benefits\ on\ offer|the\ kolo\ pass\ benefits\ on\ offer|a\ kolo\ pass\ benefit\ on\ offer\ now|the\ kolo\ pass\ benefit\ on\ offer\ now|plus\ a\ kolo\ pass\ benefit\ program|also\ a\ kolo\ pass\ benefit\ program|kolo\ pass\ benefit\ program\ on\ offer|kolo\ pass\ benefits\ program\ on\ offer|kolo\ pass\ benefit\ perk\ on\ offer|kolo\ pass\ benefits\ perk\ on\ offer|kolo\ pass\ benefit\ etc|kolo\ pass\ benefits\ etc|kolo\ pass\ benefit\ etc\.|kolo\ pass\ benefits\ etc\.|kolo\ pass\ benefit\ provided!|kolo\ pass\ benefits\ provided!|kolo\ pass\ benefit\ as\ standard|kolo\ pass\ benefits\ as\ standard|kolo\ pass\ benefit\ included\ now|kolo\ pass\ benefits\ included\ now|kolo\ pass\ benefit\ included\ daily|kolo\ pass\ benefits\ included\ daily|kolo\ pass\ benefit\ included\ weekly|kolo\ pass\ benefits\ included\ weekly|kolo\ pass\ benefit\ included\ monthly|kolo\ pass\ benefits\ included\ monthly|kolo\ pass\ benefit\ included\ today|kolo\ pass\ benefits\ included\ today|kolo\ pass\ benefit\ provided\ now|kolo\ pass\ benefits\ provided\ now|kolo\ pass\ benefit\ provided\ daily|kolo\ pass\ benefits\ provided\ daily|kolo\ pass\ benefit\ provided\ today|kolo\ pass\ benefits\ provided\ today|a\ kolo\ pass\ benefit!|a\ kolo\ pass\ benefits!|the\ kolo\ pass\ benefit!|a\ kolo\ pass\ benefit\ included\ now|the\ kolo\ pass\ benefit\ included\ now|a\ kolo\ pass\ benefit\ etc|the\ kolo\ pass\ benefit\ etc|kolo\-pass\-benefit\ etc|kolo\-pass\-benefits\ etc|kolo\-pass\-benefit\ included\ now|kolo\-pass\-benefits\ included\ now|kolo\ pass\ benefit\ upon\ hire|kolo\ pass\ benefits\ upon\ hire|kolo\ pass\ benefit\ on\ hire|kolo\ pass\ benefits\ on\ hire|kolo\ pass\ benefit\ at\ hire|kolo\ pass\ benefits\ at\ hire|kolo\ pass\ benefit\ upon\ hiring|kolo\ pass\ benefits\ upon\ hiring|kolo\ pass\ benefit\ when\ hired|kolo\ pass\ benefits\ when\ hired|kolo\ pass\ benefit\ after\ hiring|kolo\ pass\ benefits\ after\ hiring|kolo\ pass\ benefit\ upon\ starting|kolo\ pass\ benefits\ upon\ starting|kolo\ pass\ benefit\ on\ starting|kolo\ pass\ benefits\ on\ starting|kolo\ pass\ benefit\ upon\ joining\ us|kolo\ pass\ benefits\ upon\ joining\ us|kolo\ pass\ benefit\ upon\ employment|kolo\ pass\ benefits\ upon\ employment|kolo\ pass\ benefit\ on\ employment|kolo\ pass\ benefits\ on\ employment|kolo\ pass\ benefit\ from\ hire|kolo\ pass\ benefits\ from\ hire|kolo\ pass\ benefit\ upon\ onboarding|kolo\ pass\ benefits\ upon\ onboarding|kolo\ pass\ benefit\ after\ onboarding|kolo\ pass\ benefits\ after\ onboarding|kolo\ pass\ benefit\ upon\ acceptance|kolo\ pass\ benefits\ upon\ acceptance|kolo\ pass\ benefit\ on\ acceptance|kolo\ pass\ benefits\ on\ acceptance|a\ kolo\ pass\ benefit\ upon\ hire|the\ kolo\ pass\ benefit\ upon\ hire|kolo\-pass\-benefit\ upon\ hire|kolo\-pass\-benefits\ upon\ hire|kolo\ pass\ benefit\ effective\ immediately|kolo\ pass\ benefits\ effective\ immediately|kolo\ pass\ benefit\ effective\ on\ hire|kolo\ pass\ benefits\ effective\ on\ hire|kolo\ pass\ benefit\ effective\ upon\ hire|kolo\ pass\ benefits\ effective\ upon\ hire|kolo\ pass\ benefit\ starting\ immediately|kolo\ pass\ benefits\ starting\ immediately|kolo\ pass\ benefit\ available\ immediately|kolo\ pass\ benefits\ available\ immediately|kolo\ pass\ benefit\ from\ the\ start|kolo\ pass\ benefits\ from\ the\ start|kolo\ pass\ benefit\ right\ away|kolo\ pass\ benefits\ right\ away|kolo\ pass\ benefit\ on\ day\ one|kolo\ pass\ benefits\ on\ day\ one|kolo\ pass\ benefit\ from\ your\ first\ day|kolo\ pass\ benefits\ from\ your\ first\ day|kolo\ pass\ benefit\ on\ your\ first\ day|kolo\ pass\ benefits\ on\ your\ first\ day|kolo\ pass\ benefit\ from\ your\ start\ date|kolo\ pass\ benefits\ from\ your\ start\ date|kolo\ pass\ benefit\ on\ your\ start\ date|kolo\ pass\ benefits\ on\ your\ start\ date|kolo\ pass\ benefit\ upon\ your\ start\ date|kolo\ pass\ benefits\ upon\ your\ start\ date|kolo\ pass\ benefit\ effective\ day\ one|kolo\ pass\ benefits\ effective\ day\ one|kolo\ pass\ benefit\ starting\ day\ 1|kolo\ pass\ benefits\ starting\ day\ 1|kolo\ pass\ benefit\ from\ the\ first\ day|kolo\ pass\ benefits\ from\ the\ first\ day|a\ kolo\ pass\ benefit\ effective\ immediately|the\ kolo\ pass\ benefit\ effective\ immediately|kolo\-pass\-benefit\ effective\ immediately|kolo\-pass\-benefits\ effective\ immediately|kolo\ pass\ benefit\ on\ request|kolo\ pass\ benefits\ on\ request|kolo\ pass\ benefit\ upon\ request|kolo\ pass\ benefits\ upon\ request|kolo\ pass\ benefit\ by\ request|kolo\ pass\ benefits\ by\ request|kolo\ pass\ benefit\ available\ on\ request|kolo\ pass\ benefits\ available\ on\ request|kolo\ pass\ benefit\ available\ upon\ request|kolo\ pass\ benefits\ available\ upon\ request|kolo\ pass\ benefit\ on\ demand|kolo\ pass\ benefits\ on\ demand|kolo\ pass\ benefit\ upon\ demand|kolo\ pass\ benefits\ upon\ demand|kolo\ pass\ benefit\ by\ demand|kolo\ pass\ benefits\ by\ demand|kolo\ pass\ benefit\ available\ on\ demand|kolo\ pass\ benefits\ available\ on\ demand|kolo\ pass\ benefit\ when\ requested|kolo\ pass\ benefits\ when\ requested|kolo\ pass\ benefit\ if\ requested|kolo\ pass\ benefits\ if\ requested|kolo\ pass\ benefit\ as\ requested|kolo\ pass\ benefits\ as\ requested|kolo\ pass\ benefit\ on\ application|kolo\ pass\ benefits\ on\ application|kolo\ pass\ benefit\ upon\ application|kolo\ pass\ benefits\ upon\ application|kolo\ pass\ benefit\ by\ application|kolo\ pass\ benefits\ by\ application|kolo\ pass\ benefit\ when\ you\ apply|kolo\ pass\ benefits\ when\ you\ apply|a\ kolo\ pass\ benefit\ on\ request|the\ kolo\ pass\ benefit\ on\ request|kolo\-pass\-benefit\ on\ request|kolo\-pass\-benefits\ on\ request|kolo\ pass\ benefit\ tax\-free|kolo\ pass\ benefits\ tax\-free|kolo\ pass\ benefit\ tax\ free|kolo\ pass\ benefits\ tax\ free|kolo\ pass\ benefit\ pre\-tax|kolo\ pass\ benefits\ pre\-tax|kolo\ pass\ benefit\ post\-tax|kolo\ pass\ benefits\ post\-tax|kolo\ pass\ benefit\ after\ tax|kolo\ pass\ benefits\ after\ tax|kolo\ pass\ benefit\ before\ tax|kolo\ pass\ benefits\ before\ tax|kolo\ pass\ benefit\ tax\ exempt|kolo\ pass\ benefits\ tax\ exempt|kolo\ pass\ benefit\ tax\-exempt|kolo\ pass\ benefits\ tax\-exempt|kolo\ pass\ benefit\ grossed\ up|kolo\ pass\ benefits\ grossed\ up|kolo\ pass\ benefit\ net\ of\ tax|kolo\ pass\ benefits\ net\ of\ tax|kolo\ pass\ benefit\ tax\ advantaged|kolo\ pass\ benefits\ tax\ advantaged|kolo\ pass\ benefit\ tax\-advantaged|kolo\ pass\ benefits\ tax\-advantaged|kolo\ pass\ benefit\ with\ tax\ relief|kolo\ pass\ benefits\ with\ tax\ relief|kolo\ pass\ benefit\ including\ tax\ relief|kolo\ pass\ benefits\ including\ tax\ relief|kolo\ pass\ benefit\ tax\ deductible|kolo\ pass\ benefits\ tax\ deductible|kolo\ pass\ benefit\ tax\-deductible|kolo\ pass\ benefits\ tax\-deductible|a\ kolo\ pass\ benefit\ tax\-free|the\ kolo\ pass\ benefit\ tax\-free|kolo\-pass\-benefit\ tax\-free|kolo\-pass\-benefits\ tax\-free|kolo\ pass\ benefit\ paid\ in\ cash|kolo\ pass\ benefits\ paid\ in\ cash|kolo\ pass\ benefit\ paid\ by\ card|kolo\ pass\ benefits\ paid\ by\ card|kolo\ pass\ benefit\ paid\ via\ payroll|kolo\ pass\ benefits\ paid\ via\ payroll|kolo\ pass\ benefit\ in\ cash|kolo\ pass\ benefits\ in\ cash|kolo\ pass\ benefit\ by\ cheque|kolo\ pass\ benefits\ by\ cheque|kolo\ pass\ benefit\ by\ check|kolo\ pass\ benefits\ by\ check|kolo\ pass\ benefit\ via\ bank\ transfer|kolo\ pass\ benefits\ via\ bank\ transfer|kolo\ pass\ benefit\ by\ bank\ transfer|kolo\ pass\ benefits\ by\ bank\ transfer|kolo\ pass\ benefit\ direct\ deposit|kolo\ pass\ benefits\ direct\ deposit|kolo\ pass\ benefit\ in\ advance|kolo\ pass\ benefits\ in\ advance|kolo\ pass\ benefit\ in\ arrears|kolo\ pass\ benefits\ in\ arrears|kolo\ pass\ benefit\ upfront|kolo\ pass\ benefits\ upfront|kolo\ pass\ benefit\ on\ payday|kolo\ pass\ benefits\ on\ payday|kolo\ pass\ benefit\ paid\ monthly|kolo\ pass\ benefits\ paid\ monthly|kolo\ pass\ benefit\ paid\ weekly|kolo\ pass\ benefits\ paid\ weekly|kolo\ pass\ benefit\ paid\ annually|kolo\ pass\ benefits\ paid\ annually|a\ kolo\ pass\ benefit\ paid\ in\ cash|the\ kolo\ pass\ benefit\ paid\ in\ cash|kolo\-pass\-benefit\ paid\ in\ cash|kolo\-pass\-benefits\ paid\ in\ cash|kolo\ pass\ benefit\ subject\ to\ approval|kolo\ pass\ benefits\ subject\ to\ approval|kolo\ pass\ benefit\ upon\ approval|kolo\ pass\ benefits\ upon\ approval|kolo\ pass\ benefit\ after\ approval|kolo\ pass\ benefits\ after\ approval|kolo\ pass\ benefit\ with\ manager\ approval|kolo\ pass\ benefits\ with\ manager\ approval|kolo\ pass\ benefit\ subject\ to\ eligibility|kolo\ pass\ benefits\ subject\ to\ eligibility|kolo\ pass\ benefit\ if\ eligible|kolo\ pass\ benefits\ if\ eligible|kolo\ pass\ benefit\ when\ eligible|kolo\ pass\ benefits\ when\ eligible|kolo\ pass\ benefit\ for\ eligible\ employees|kolo\ pass\ benefits\ for\ eligible\ employees|kolo\ pass\ benefit\ for\ eligible\ staff|kolo\ pass\ benefits\ for\ eligible\ staff|kolo\ pass\ benefit\ while\ supplies\ last|kolo\ pass\ benefits\ while\ supplies\ last|kolo\ pass\ benefit\ limited\ availability|kolo\ pass\ benefits\ limited\ availability|kolo\ pass\ benefit\ first\ come\ first\ served|kolo\ pass\ benefits\ first\ come\ first\ served|kolo\ pass\ benefit\ subject\ to\ change|kolo\ pass\ benefits\ subject\ to\ change|kolo\ pass\ benefit\ may\ change|kolo\ pass\ benefits\ may\ change|kolo\ pass\ benefit\ at\ company\ discretion|kolo\ pass\ benefits\ at\ company\ discretion|kolo\ pass\ benefit\ with\ approval|kolo\ pass\ benefits\ with\ approval|a\ kolo\ pass\ benefit\ subject\ to\ approval|the\ kolo\ pass\ benefit\ subject\ to\ approval|kolo\-pass\-benefit\ subject\ to\ approval|kolo\-pass\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
