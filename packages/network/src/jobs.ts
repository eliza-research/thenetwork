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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\ program|tambourin\ voucher\ provided\ benefit|tambourin\ voucher\ allowance\ benefit|tambourin\ voucher\ stipend\ benefit|tambourin\ voucher\ coverage\ benefit|tambourin\ voucher\ perk\ benefit\ program|tambourin\ voucher\ access\ benefit\ program|tambourin\ voucher\ benefit\ provided|employee\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ included|tambourin\ voucher\ benefit\ package|includes\ tambourin\ voucher\ benefit|free\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\-program|tambourin\-voucher\ benefit\-program|tambourin\ voucher\ benefit\ plan|tambourin\ voucher\ benefit\ offered|tambourin\ voucher\ benefits\ program|tambourin\ voucher\-benefit|tambourin\-voucher\ benefit|tambourin\-voucher\-benefit|tambourin\ voucher\-benefit\ program|tambourin\ voucher\ benefits\ package|employee\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefits\ included|tambourin\-voucher\ benefits|tambourin\ voucher\ benefits\ plan|tambourin\ voucher\ benefits\ offered|includes\ tambourin\ voucher\ benefits|free\ tambourin\ voucher\ benefits|a\ tambourin\ voucher\ benefit|the\ tambourin\ voucher\ benefit|\(tambourin\ voucher\ benefit\)|tambourin\ voucher\ benefit\?|tambourin\ voucher\ benefit:|tambourin–voucher\ benefit|a\ tambourin\ voucher\ benefits|the\ tambourin\ voucher\ benefits|free\ tambourin\ voucher\ benefits\ program|free\ tambourin\ voucher\ benefit\ program|tambourin\ voucher\ benefit\ available|tambourin\ voucher\ benefits\ available|our\ tambourin\ voucher\ benefit|with\ tambourin\ voucher\ benefit|tambourin\ voucher–benefit|tambourin\ voucher\ benefit\ for\ employees|tambourin\ voucher\ benefits\ for\ employees|tambourin\ voucher\ benefit\ for\ staff|tambourin\ voucher\ benefits\ for\ staff|tambourin\ voucher\ benefit\ for\ all\ staff|tambourin\ voucher\ benefits\ for\ all\ staff|tambourin—voucher\ benefit|tambourin\ voucher—benefit|tambourin—voucher\ benefits|tambourin\ voucher—benefits|tambourin–voucher\ benefits|tambourin\ voucher–benefits|tambourin\ voucher\-benefits|tambourin\-voucher\-benefits|tambourin\ voucher\-benefits\ program|tambourin\-voucher\ benefits\ program|tambourin\ voucher\ benefit\ for\ all\ employees|tambourin\ voucher\ benefits\ for\ all\ employees|tambourin\-voucher\ benefit\ program|tambourin\-voucher\ benefit\ plan|tambourin\-voucher\ benefits\ plan|tambourin\ voucher\ benefit\ programs|tambourin\ voucher\ benefits\ programs|tambourin\ voucher\ benefits\-program|tambourin–voucher\ benefit\ program|tambourin—voucher\ benefit\ program|a\ tambourin\ voucher\ benefit\ program|the\ tambourin\ voucher\ benefit\ program|a\ tambourin\ voucher\ benefits\ program|tambourin–voucher–benefit|tambourin–voucher–benefits|tambourin—voucher—benefit|tambourin\ voucher\ benefit\ for\ team|tambourin\ voucher\ benefits\ for\ team|tambourin\ voucher\ benefit\ for\ the\ team|tambourin\ voucher\ benefits\ for\ the\ team|including\ tambourin\ voucher\ benefit|including\ tambourin\ voucher\ benefits|includes\ a\ tambourin\ voucher\ benefit|includes\ the\ tambourin\ voucher\ benefit|including\ a\ tambourin\ voucher\ benefit|including\ the\ tambourin\ voucher\ benefit|your\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\ packages|tambourin\ voucher\ benefit\ plans|tambourin\ voucher\ benefits\ packages|tambourin\ voucher\ benefits\ plans|tambourin\ voucher\ benefit\ for\ everyone|tambourin\ voucher\ benefits\ for\ everyone|tambourin\ voucher\ benefit\ for\ members|tambourin\ voucher\ benefit\ for\ workers|tambourin—voucher—benefits|tambourin\ voucher\ benefit\ for\ colleagues|tambourin\ voucher\ benefit\ for\ teammates|tambourin\ voucher\ benefits\ for\ teammates|tambourin\ voucher\ benefits\ for\ workers|tambourin\ voucher\ benefit\ for\ personnel|tambourin\ voucher\ benefits\ for\ personnel|tambourin\ voucher\ benefit\ program\ for\ employees|tambourin\ voucher\ benefits\ program\ for\ employees|tambourin\ voucher\ benefit\ plan\ for\ staff|tambourin\ voucher\ benefits\ plan\ for\ staff|tambourin\ voucher\ benefit\ program\ for\ staff|tambourin\ voucher\ benefit\ plan\ for\ employees|tambourin\ voucher\ benefits\ program\ for\ staff|tambourin\ voucher\ benefits\ plan\ for\ employees|tambourin\ voucher\ benefit\ for\ our\ staff|tambourin\ voucher\ benefits\ for\ our\ staff|tambourin\ voucher\ benefit\ for\ our\ team|tambourin\ voucher\ benefits\ for\ our\ team|tambourin\ voucher\ benefit\ for\ our\ employees|employee\ tambourin\ voucher\ benefit\ program|employee\ tambourin\ voucher\ benefits\ program|employee\ tambourin\ voucher\ benefit\ plan|employees\ tambourin\ voucher\ benefit\ program|staff\ tambourin\ voucher\ benefit\ program|monthly\ tambourin\ voucher\ benefit|monthly\ tambourin\ voucher\ benefits|monthly\ tambourin\ voucher\ benefit\ program|monthly\ tambourin\ voucher\ benefits\ program|monthly\ tambourin\ voucher\ benefit\ plan|monthly\ tambourin\ voucher\ benefits\ plan|free\ tambourin\ voucher\ benefit\ plan|free\ tambourin\ voucher\ benefits\ plan|tambourin\ voucher\ benefit\ plan\ provided|tambourin\ voucher\ benefits\ plan\ provided|tambourin\ voucher\ benefit\ program\ provided|tambourin\ voucher\ benefit\ package\ provided|our\ tambourin\ voucher\ benefits|tambourin\-voucher\ benefit\ for\ staff|tambourin\-voucher\ benefits\ for\ staff|tambourin\-voucher\ benefit\ for\ employees|tambourin\-voucher\ benefit\ for\ team|tambourin\-voucher\ benefit\ for\ all\ employees|tambourin\-voucher\ benefit\ for\ all\ staff|tambourin\ voucher\ benefit\ for\ contractors|tambourin\ voucher\ benefits\ for\ contractors|tambourin\ voucher\ benefit\ scheme|tambourin\ voucher\ benefits\ scheme|a\ tambourin\-voucher\-benefit|a\ tambourin\-voucher\ benefit|a\ tambourin\ voucher\-benefit|the\ tambourin\-voucher\-benefit|the\ tambourin\-voucher\ benefits|the\ tambourin\ voucher\-benefits|the\ tambourin\-voucher\-benefits|tambourin\-voucher\ benefits\ programs|tambourin\-voucher\-benefits\ programs|tambourin\ voucher\-benefits\ programs|annual\ tambourin\ voucher\ benefit|annual\ tambourin\ voucher\ benefits|annual\ tambourin\ voucher\ benefit\ program|annual\ tambourin\ voucher\ benefit\ plan|tambourin\ voucher\ benefit\ for\ interns|tambourin\ voucher\ benefits\ for\ interns|tambourin\ voucher\ benefit\ program\ for\ interns|generous\ tambourin\ voucher\ benefit|generous\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ for\ you|tambourin\ voucher\ benefits\ for\ you|with\ a\ tambourin\ voucher\ benefit|with\ a\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ program\ for\ team|tambourin\ voucher\ benefits\ program\ for\ team|tambourin\ voucher\ benefit\ plan\ for\ team|tambourin\ voucher\ benefits\ plan\ for\ team|tambourin\ voucher\ benefit\ program\ for\ the\ team|tambourin\ voucher\ benefit\ plan\ for\ the\ team|tambourin\ voucher\ benefit\ program\ for\ our\ team|tambourin\ voucher\ benefit\ plan\ for\ our\ team|tambourin\ voucher\ benefit\ package\ for\ team|tambourin\ voucher\ benefits\ package\ for\ team|tambourin\ voucher\ benefit\ programs\ for\ team|tambourin\ voucher\ benefit\ plans\ for\ team|tambourin\ voucher\ benefit\ for\ new\ hires|tambourin\ voucher\ benefits\ for\ new\ hires|tambourin\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ tambourin\ voucher\ benefit|quarterly\ tambourin\ voucher\ benefits|quarterly\ tambourin\ voucher\ benefit\ program|quarterly\ tambourin\ voucher\ benefit\ plan|tambourin\ vouchers\ benefit|tambourin\ vouchers\ benefits|tambourin\ voucher\ benefit\ monthly|tambourin\ voucher\ benefits\ monthly|wellness\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\.\.\.|tambourin\ voucher\ benefit\ program\ for\ all\ employees|tambourin\ voucher\ benefit\ plan\ for\ all\ staff|tambourin\ voucher\ benefit\ package\ for\ employees|tambourin\ voucher\ benefit\ program\ for\ contractors|tambourin\ voucher\ benefit\ scheme\ for\ employees|tambourin\ voucher\ benefit\ for\ all\ team\ members|tambourin\ voucher\ benefit\ available\ for\ employees|tambourin\ voucher\ benefit\ included\ for\ staff|tambourin\ voucher\ benefit\ stipend|tambourin\ voucher\ benefit\ of\ \$100|tambourin\ voucher\ benefits\ program\ for\ all\ employees|tambourin\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ tambourin\ voucher\ benefit|free\ monthly\ tambourin\ voucher\ benefits|monthly\ free\ tambourin\ voucher\ benefit|free\ weekly\ tambourin\ voucher\ benefit|free\ annual\ tambourin\ voucher\ benefit|free\ quarterly\ tambourin\ voucher\ benefit|weekly\ tambourin\ voucher\ benefit|weekly\ tambourin\ voucher\ benefits|daily\ tambourin\ voucher\ benefit|daily\ tambourin\ voucher\ benefits|generous\ tambourin\ voucher\ benefit\ program|generous\ tambourin\ voucher\ benefits\ program|generous\ tambourin\ voucher\ benefit\ plan|generous\ tambourin\ voucher\ benefit\ package|monthly\ tambourin\ voucher\ benefit\ package|monthly\ tambourin\ voucher\ benefits\ package|annual\ tambourin\ voucher\ benefit\ package|quarterly\ tambourin\ voucher\ benefit\ package|weekly\ tambourin\ voucher\ benefit\ package|monthly\ tambourin\ voucher\ stipend\ benefit|tambourin\ voucher\ benefit\ entitlement|tambourin\ voucher\ benefits\ entitlement|tambourin\ voucher\ benefit\ offer|tambourin\ voucher\ benefits\ offer|tambourin\ voucher\ benefit\ perk|tambourin\ voucher\ benefits\ perk|tambourin\ voucher\ benefit\ available\ for\ staff|tambourin\ voucher\ benefit\ \(included\)|tambourin\ voucher\ benefits\ \(included\)|free\ tambourin\ voucher\ benefit\ for\ staff|free\ tambourin\ voucher\ benefits\ for\ staff|free\ tambourin\ voucher\ benefit\ for\ employees|free\ tambourin\ voucher\ benefits\ for\ employees|free\ tambourin\ voucher\ benefit\ for\ team|free\ tambourin\ voucher\ benefit\ for\ all\ staff|free\ tambourin\ voucher\ benefit\ for\ our\ staff|free\ tambourin\ voucher\ benefit\ for\ our\ team|our\ tambourin\ voucher\ benefit\ program|our\ tambourin\ voucher\ benefits\ program|our\ tambourin\ voucher\ benefit\ plan|our\ tambourin\ voucher\ benefits\ plan|our\ tambourin\ voucher\ benefit\ package|our\ tambourin\ voucher\ benefits\ package|your\ tambourin\ voucher\ benefit\ program|your\ tambourin\ voucher\ benefit\ plan|tambourin\ voucher\ benefit\ for\ remote\ staff|tambourin\ voucher\ benefits\ for\ remote\ staff|tambourin\ voucher\ benefit\ for\ remote\ employees|tambourin\ voucher\ benefits\ for\ remote\ employees|tambourin\ voucher\ benefit\ for\ remote\ team|tambourin\ voucher\ benefit\ for\ remote\ workers|tambourin\ voucher\ benefit\ for\ remote\ team\ members|remote\ tambourin\ voucher\ benefit|remote\ tambourin\ voucher\ benefits|remote\ tambourin\ voucher\ benefit\ program|tambourin\ voucher\ benefit\ for\ hybrid\ staff|tambourin\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\ for\ on\-site\ staff|staff\ tambourin\ voucher\ benefit|staff\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ schemes|tambourin\ voucher\ benefits\ schemes|tambourin\ voucher\ benefit\ of\ \$50|tambourin\ voucher\ benefits\ of\ \$50|tambourin\ voucher\ benefit\ of\ \$25|tambourin\ voucher\ benefit\ of\ \$200|monthly\ free\ tambourin\ voucher\ benefits|free\ monthly\ tambourin\ voucher\ benefit\ program|with\ tambourin\ voucher\ benefits|with\ the\ tambourin\ voucher\ benefit|with\ the\ tambourin\ voucher\ benefits|our\ tambourin\ voucher\ benefit\ for\ staff|our\ tambourin\ voucher\ benefits\ for\ staff|our\ tambourin\ voucher\ benefit\ for\ employees|our\ tambourin\ voucher\ benefit\ for\ team|your\ tambourin\ voucher\ benefit\ for\ staff|tambourin\ voucher\ benefits\ provided|tambourin\ voucher\ benefit\ provided\ for\ staff|weekly\ tambourin\ voucher\ benefit\ program|weekly\ tambourin\ voucher\ benefits\ program|weekly\ tambourin\ voucher\ benefit\ plan|daily\ tambourin\ voucher\ benefit\ program|tambourin\ voucher\ benefit\ for\ part\-timers|tambourin\ voucher\ benefits\ for\ part\-timers|tambourin\ voucher\ benefit\ for\ part\-time\ staff|tambourin\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ tambourin\ voucher\ benefit|complimentary\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ for\ vendors|tambourin\ voucher\ benefits\ for\ vendors|tambourin\ voucher\ benefit\ onsite|tambourin\ voucher\ benefits\ onsite|tambourin\ voucher\ benefit\ on\-site|tambourin\ voucher\ benefit\ for\ seasonal\ staff|tambourin\ voucher\ benefits\ for\ seasonal\ staff|tambourin\ voucher\ benefit\ for\ temporary\ staff|tambourin\ voucher\ benefits\ for\ temporary\ staff|tambourin\ voucher\ benefit\ for\ contract\ staff|tambourin\ voucher\ benefits\ for\ contract\ staff|tambourin\ voucher\ benefits\ for\ on\-site\ staff|tambourin\ voucher\ benefits\ for\ on\-site\ employees|tambourin\ voucher\ benefits\ for\ hybrid\ staff|tambourin\ voucher\ benefits\ for\ hybrid\ employees|tambourin\ voucher\ benefit\ for\ hybrid\ team|tambourin\ voucher\ benefits\ for\ hybrid\ team|tambourin\ voucher\ benefits\ for\ remote\ workers|tambourin\ voucher\ benefit\ for\ on\-site\ team|tambourin\ voucher\ benefits\ for\ on\-site\ team|tambourin\ voucher\ benefit\ for\ on\-site\ workers|tambourin\ voucher\ benefits\ for\ on\-site\ workers|tambourin\ voucher\ benefit\ included\ for\ everyone|tambourin\ voucher\ benefits\ included\ for\ everyone|tambourin\ voucher\ benefit\ \(free\)|tambourin\ voucher\ benefits\ \(free\)|tambourin\ voucher\ benefit\ for\ seasonal\ employees|tambourin\ voucher\ benefit\ for\ temporary\ employees|seasonal\ tambourin\ voucher\ benefit|temporary\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\ for\ seasonal\ workers|tambourin\ voucher\ benefits\ for\ seasonal\ workers|tambourin\ voucher\ benefit\ for\ contract\ workers|tambourin\ voucher\ benefits\ for\ contract\ workers|tambourin\ voucher\ benefit\ for\ hybrid\ workers|tambourin\ voucher\ benefits\ for\ hybrid\ workers|tambourin\ voucher\ benefit\ for\ all\ workers|tambourin\ voucher\ benefits\ for\ all\ workers|tambourin\ voucher\ benefit\ options|tambourin\ voucher\ benefits\ options|tambourin\ voucher\ benefit\ option|tambourin\ voucher\ benefit\ for\ volunteers|tambourin\ voucher\ benefits\ for\ volunteers|tambourin\ voucher\ benefits\?|tambourin\ voucher\ benefits:|tambourin\ voucher\ benefits\.|tambourin\ voucher\ benefits!|tambourin\ voucher\ benefits\)|tambourin\ voucher\ benefit\ included\ for\ all|employees\ tambourin\ voucher\ benefit|employees\ tambourin\ voucher\ benefits|a\ tambourin\ voucher\ benefit\ for\ employees|a\ tambourin\ voucher\ benefit\ for\ staff|the\ tambourin\ voucher\ benefit\ for\ employees|the\ tambourin\ voucher\ benefit\ for\ staff|tambourin\ voucher\ benefit\ for\ the\ whole\ team|tambourin\ voucher\ benefits\ for\ the\ whole\ team|tambourin\ voucher\ benefit\ for\ everybody|tambourin\ voucher\ benefits\ for\ everybody|paid\ tambourin\ voucher\ benefit|paid\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ reimbursement|tambourin\ voucher\ benefits\ reimbursement|tambourin\ voucher\ benefit\ for\ new\ staff|tambourin\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ tambourin\ voucher\ benefit|includes\ generous\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\ for\ new\ employees|tambourin\ voucher\ benefits\ for\ new\ employees|tambourin\ voucher\ benefit\ for\ all|tambourin\ voucher\ benefits\ for\ all|tambourin\ voucher\ benefit\ for\ the\ staff|tambourin\ voucher\ benefits\ for\ the\ staff|tambourin\ voucher\ benefit\ for\ the\ employees|tambourin\ voucher\ benefits\ for\ the\ employees|tambourin\ voucher\ benefit\ for\ people|tambourin\ voucher\ benefits\ for\ people|tambourin\ voucher\ benefit\ for\ the\ office|tambourin\ voucher\ benefits\ for\ the\ office|offers\ tambourin\ voucher\ benefit|offers\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ at\ no\ cost|tambourin\ voucher\ benefits\ at\ no\ cost|tambourin\ voucher\ benefit\ annually|tambourin\ voucher\ benefits\ annually|tambourin\ voucher\ benefit\ yearly|tambourin\ voucher\ benefits\ yearly|tambourin\ voucher\ benefit\ for\ staff\ members|tambourin\ voucher\ benefits\ for\ staff\ members|tambourin\ voucher\ benefit\ of\ \$75|tambourin\ voucher\ benefit\ of\ \$150|tambourin\ voucher\ benefit\ of\ \$1000|yearly\ tambourin\ voucher\ benefit|yearly\ tambourin\ voucher\ benefits|we\ offer\ a\ tambourin\ voucher\ benefit|we\ offer\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\ applies|tambourin\ voucher\ benefits\ apply|tambourin\ voucher\ benefit\ eligibility|tambourin\ voucher\ benefits\ eligibility|tambourin\ voucher\ benefit\ for\ freelancers|tambourin\ voucher\ benefits\ for\ freelancers|tambourin\ voucher\ benefit\ for\ gig\ workers|tambourin\ voucher\ benefit\ for\ shift\ workers|tambourin\ voucher\ benefit\ for\ night\ staff|tambourin\ voucher\ benefit\ for\ weekend\ staff|tambourin\ voucher\ benefit\ for\ hourly\ staff|tambourin\ voucher\ benefit\ for\ managers|tambourin\ voucher\ benefit\ for\ directors|tambourin\ voucher\ benefit\ for\ drivers|tambourin\ voucher\ benefit\ for\ nurses|tambourin\ voucher\ benefit\ for\ trainees|tambourin\ voucher\ benefit\ for\ part\-time\ workers|tambourin\ voucher\ benefits\ for\ part\-time\ workers|tambourin\ voucher\ benefit\ for\ full\-time\ workers|tambourin\ voucher\ benefits\ for\ full\-time\ workers|tambourin\ voucher\ benefit\ for\ our\ contractors|tambourin\ voucher\ benefits\ for\ our\ contractors|tambourin\ voucher\ benefit\ of\ \$250|tambourin\ voucher\ benefit\ of\ \$300|tambourin\ voucher\ benefit\ worth\ \$100|tambourin\ voucher\ benefit\ worth\ \$500|tambourin\ voucher\ benefit\ up\ to\ \$100|tambourin\ voucher\ benefits\ up\ to\ \$100|tambourin\ voucher\ benefit\ \(monthly\)|tambourin\ voucher\ benefits\ \(monthly\)|tambourin\ voucher\ benefit\ \(remote\)|tambourin\ voucher\ benefit\ \(for\ employees\)|tambourin\ voucher\ benefit\ subsidy|tambourin\ voucher\ benefit\ discount|tambourin\ voucher\ benefit\ voucher|subsidized\ tambourin\ voucher\ benefit|subsidized\ tambourin\ voucher\ benefits|company\ tambourin\ voucher\ benefit|company\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ –\ program|tambourin\ voucher\ benefit\ –\ included|tambourin\ voucher\ benefit!!|tambourin\ voucher\ benefits!!|tambourin\ voucher\ benefit!\?|tambourin\ voucher\ benefit\ for\ students|tambourin\ voucher\ benefits\ for\ students|tambourin\ voucher\ benefit\ for\ learners|tambourin\ voucher\ benefits\ for\ learners|tambourin\ voucher\ benefit\ for\ pupils|tambourin\ voucher\ benefit\ for\ teachers|tambourin\ voucher\ benefit\ for\ parents|tambourin\ voucher\ benefit\ for\ graduates|tambourin\ voucher\ benefit\ for\ alumni|tambourin\ voucher\ benefit\ for\ a\ student|student\ tambourin\ voucher\ benefit|student\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ credit|tambourin\ voucher\ benefits\ credit|tambourin\ voucher\ benefit\ credits|tambourin\ voucher\ benefit\ worth\ \$250|tambourin\ voucher\ benefits\ worth\ \$250|tambourin\ voucher\ benefit\ worth\ \$50|tambourin\ voucher\ benefit\ worth\ \$200|tambourin\ voucher\ benefit\ worth\ \$75|tambourin\ voucher\ benefit\ worth\ \$150|tambourin\ voucher\ benefit\ of\ \$500|tambourin\ voucher\ benefits\ of\ \$500|tambourin\ voucher\ benefit\ up\ to\ \$250|tambourin\ voucher\ benefits\ up\ to\ \$250|tambourin\ voucher\ benefit\ allowance|tambourin\ voucher\ benefits\ allowance|tambourin\ voucher\ benefit\ cashback|tambourin\ voucher\ benefit\ rebate|tambourin\ voucher\ benefit\ refund|tambourin\ voucher\ benefit\-programs|tambourin\ voucher\ benefits\-programs|tambourin\ voucher\ benefit\-plans|tambourin\ voucher\ benefit\-packages|tambourin\ voucher\ benefit–program|tambourin\ voucher\ benefit–programs|tambourin\ voucher\ benefit–plan|tambourin\ voucher\ benefit–plans|tambourin\ voucher\ benefit–package|tambourin\ voucher\ benefit–packages|tambourin\ voucher\ benefits–program|tambourin\ voucher\ benefits–programs|tambourin\ voucher\ benefit—program|tambourin\ voucher\ benefit—programs|tambourin\ voucher\ benefit—plan|tambourin\ voucher\ benefit—package|tambourin\ voucher\ benefit\ \(staff\)|tambourin\ voucher\ benefits\ \(staff\)|tambourin\ voucher\ benefit\ \(employees\)|tambourin\ voucher\ benefit\ \(team\)|tambourin\ voucher\ benefit\ \(all\ staff\)|tambourin\ voucher\ benefit\ \(everyone\)|tambourin\ voucher\ benefit\ \(for\ staff\)|no\ tambourin\ voucher\ benefit|no\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ policy|tambourin\ voucher\ benefits\ policy|tambourin\ voucher\ benefit\ policies|tambourin\ voucher\ benefits\ for\ colleagues|tambourin\ voucher\ benefits–plan|tambourin\ voucher\ benefits–plans|tambourin\ voucher\ benefits–package|tambourin\ voucher\ benefits–packages|tambourin\ voucher\ benefits—program|tambourin\ voucher\ benefits—programs|tambourin\ voucher\ benefits—plan|tambourin\ voucher\ benefits—plans|tambourin\ voucher\ benefits—package|tambourin\ voucher\ benefits—packages|tambourin\ voucher\ benefit—plans|tambourin\ voucher\ benefit—packages|tambourin\ voucher\ benefit\-perk|tambourin\ voucher\ benefit\-perks|tambourin\ voucher\ benefits\-perk|tambourin\ voucher\ benefit\-scheme|tambourin\ voucher\ benefit\-schemes|tambourin\ voucher\ benefit\-option|tambourin\ voucher\ benefit\-options|tambourin\ voucher\ benefit\-policy|tambourin\ voucher\ benefit\-policies|tambourin\ voucher\ benefit\-entitlement|tambourin\ voucher\ benefit\-reimbursement|tambourin\ voucher\ benefit\-stipend|tambourin\ voucher\ benefit\-allowance|a\ tambourin\ voucher\ benefit\ plan|a\ tambourin\ voucher\ benefit\ plans|a\ tambourin\ voucher\ benefit\ package|a\ tambourin\ voucher\ benefit\ packages|a\ tambourin\ voucher\ benefits\ plan|a\ tambourin\ voucher\ benefits\ package|a\ tambourin\ voucher\ benefit\ perk|a\ tambourin\ voucher\ benefit\ scheme|a\ tambourin\ voucher\ benefit\ policy|the\ tambourin\ voucher\ benefit\ plan|the\ tambourin\ voucher\ benefit\ package|the\ tambourin\ voucher\ benefits\ plan|the\ tambourin\ voucher\ benefits\ package|the\ tambourin\ voucher\ benefit\ perk|the\ tambourin\ voucher\ benefit\ scheme|tambourin\ voucher\ benefit\ today|tambourin\ voucher\ benefits\ today|tambourin\ voucher\ benefit\ now|tambourin\ voucher\ benefits\ now|tambourin\ voucher\ benefit\ plan\ today|tambourin\ voucher\ benefit\ program\ today|tambourin\ voucher\ benefit\ of\ \$400|tambourin\ voucher\ benefits\ of\ \$400|tambourin\ voucher\ benefit\ worth\ \$400|tambourin\ voucher\ benefits\ worth\ \$400|tambourin\ voucher\ benefit\ up\ to\ \$400|tambourin\ voucher\ benefits\ up\ to\ \$400|tambourin\ voucher\ benefit\ of\ \$600|tambourin\ voucher\ benefits\ of\ \$600|tambourin\ voucher\ benefit\ worth\ \$600|tambourin\ voucher\ benefits\ worth\ \$600|tambourin\ voucher\ benefit\ up\ to\ \$600|tambourin\ voucher\ benefits\ up\ to\ \$600|tambourin\ voucher\ benefit\ of\ \$800|tambourin\ voucher\ benefits\ of\ \$800|tambourin\ voucher\ benefit\ worth\ \$800|tambourin\ voucher\ benefits\ worth\ \$800|tambourin\ voucher\ benefit\ up\ to\ \$800|tambourin\ voucher\ benefits\ up\ to\ \$800|tambourin\ voucher\ benefit\ for\ dads|tambourin\ voucher\ benefits\ for\ dads|tambourin\ voucher\ benefit\ for\ fathers|tambourin\ voucher\ benefits\ for\ fathers|tambourin\ voucher\ benefits\ for\ parents|tambourin\ voucher\ benefit\ for\ crew|tambourin\ voucher\ benefits\ for\ crew|tambourin\ voucher\ benefit\ for\ aides|tambourin\ voucher\ benefits\ for\ aides|tambourin\ voucher\ benefit\ for\ temps|tambourin\ voucher\ benefits\ for\ temps|tambourin\ voucher\ benefit\ for\ helpers|tambourin\ voucher\ benefits\ for\ helpers|tambourin\ voucher\ benefit\ for\ apprentices|tambourin\ voucher\ benefits\ for\ apprentices|tambourin\ voucher\ benefit\ for\ applicants|tambourin\ voucher\ benefits\ for\ applicants|tambourin\ voucher\ benefit\ for\ candidates|tambourin\ voucher\ benefits\ for\ candidates|tambourin\ voucher\ benefit\ for\ executives|tambourin\ voucher\ benefits\ for\ executives|tambourin\ voucher\ benefit\ bonus|tambourin\ voucher\ benefits\ bonus|tambourin\ voucher\ benefit\ grant|tambourin\ voucher\ benefits\ grant|tambourin\ voucher\ benefit\ points|tambourin\ voucher\ benefits\ points|tambourin\ voucher\ benefit\ reward|tambourin\ voucher\ benefits\ reward|tambourin\ voucher\ benefit\ coverage|tambourin\ voucher\ benefits\ coverage|tambourin\ voucher\ benefit\ fund|tambourin\ voucher\ benefits\ fund|tambourin\ voucher\ benefit\ support|tambourin\ voucher\ benefits\ support|additional\ tambourin\ voucher\ benefit|additional\ tambourin\ voucher\ benefits|extra\ tambourin\ voucher\ benefit|extra\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ \$400|tambourin\ voucher\ benefits\ \$400|tambourin\ voucher\ benefit\ \$600|tambourin\ voucher\ benefits\ \$600|tambourin\ voucher\ benefit\ \$800|tambourin\ voucher\ benefits\ \$800|tambourin\ voucher\ benefit\ \$900|tambourin\ voucher\ benefits\ \$900|tambourin\ voucher\ benefit\ of\ \$900|tambourin\ voucher\ benefits\ of\ \$900|tambourin\ voucher\ benefit\ worth\ \$900|tambourin\ voucher\ benefits\ worth\ \$900|tambourin\ voucher\ benefit\ up\ to\ \$900|tambourin\ voucher\ benefits\ up\ to\ \$900|tambourin\ voucher\ benefit\ for\ moms|tambourin\ voucher\ benefits\ for\ moms|tambourin\ voucher\ benefit\ for\ mothers|tambourin\ voucher\ benefits\ for\ mothers|tambourin\ voucher\ benefit\ for\ kids|tambourin\ voucher\ benefits\ for\ kids|tambourin\ voucher\ benefit\ for\ children|tambourin\ voucher\ benefits\ for\ children|tambourin\ voucher\ benefit\ for\ seniors|tambourin\ voucher\ benefits\ for\ seniors|tambourin\ voucher\ benefit\ for\ retirees|tambourin\ voucher\ benefits\ for\ retirees|tambourin\ voucher\ benefit\ for\ veterans|tambourin\ voucher\ benefits\ for\ veterans|tambourin\ voucher\ benefit\ for\ spouses|tambourin\ voucher\ benefits\ for\ spouses|tambourin\ voucher\ benefit\ for\ partners|tambourin\ voucher\ benefits\ for\ partners|tambourin\ voucher\ benefit\ for\ families|tambourin\ voucher\ benefits\ for\ families|tambourin\ voucher\ benefit\ for\ dependents|tambourin\ voucher\ benefits\ for\ dependents|tambourin\ voucher\ benefit\ card|tambourin\ voucher\ benefits\ card|tambourin\ voucher\ benefit\ pass|tambourin\ voucher\ benefits\ pass|tambourin\ voucher\ benefit\ access|tambourin\ voucher\ benefits\ access|tambourin\ voucher\ benefit\ entry|tambourin\ voucher\ benefits\ entry|tambourin\ voucher\ benefit\ \$1000|tambourin\ voucher\ benefits\ \$1000|tambourin\ voucher\ benefit\ worth\ \$1000|tambourin\ voucher\ benefits\ worth\ \$1000|tambourin\ voucher\ benefit\ up\ to\ \$1000|tambourin\ voucher\ benefits\ up\ to\ \$1000|tambourin\ voucher\ benefit\ \$125|tambourin\ voucher\ benefits\ \$125|tambourin\ voucher\ benefit\ \$175|tambourin\ voucher\ benefits\ \$175|tambourin\ voucher\ benefit\ for\ grandparents|tambourin\ voucher\ benefits\ for\ grandparents|tambourin\ voucher\ benefit\ for\ toddlers|tambourin\ voucher\ benefits\ for\ toddlers|tambourin\ voucher\ benefit\ for\ infants|tambourin\ voucher\ benefits\ for\ infants|tambourin\ voucher\ benefit\ for\ babies|tambourin\ voucher\ benefits\ for\ babies|tambourin\ voucher\ benefit\ for\ teens|tambourin\ voucher\ benefits\ for\ teens|tambourin\ voucher\ benefit\ for\ teenagers|tambourin\ voucher\ benefits\ for\ teenagers|tambourin\ voucher\ benefit\ for\ adults|tambourin\ voucher\ benefits\ for\ adults|tambourin\ voucher\ benefit\ for\ women|tambourin\ voucher\ benefits\ for\ women|tambourin\ voucher\ benefit\ for\ men|tambourin\ voucher\ benefits\ for\ men|tambourin\ voucher\ benefit\ for\ girls|tambourin\ voucher\ benefits\ for\ girls|tambourin\ voucher\ benefit\ for\ boys|tambourin\ voucher\ benefits\ for\ boys|tambourin\ voucher\ benefit\ ticket|tambourin\ voucher\ benefits\ ticket|tambourin\ voucher\ benefits\ voucher|tambourin\ voucher\ benefit\ membership|tambourin\ voucher\ benefits\ membership|tambourin\ voucher\ benefit\ subscription|tambourin\ voucher\ benefits\ subscription|tambourin\ voucher\ benefit\ \$1500|tambourin\ voucher\ benefits\ \$1500|tambourin\ voucher\ benefit\ worth\ \$1500|tambourin\ voucher\ benefits\ worth\ \$1500|tambourin\ voucher\ benefit\ up\ to\ \$1500|tambourin\ voucher\ benefits\ up\ to\ \$1500|tambourin\ voucher\ benefit\ \$225|tambourin\ voucher\ benefits\ \$225|tambourin\ voucher\ benefit\ \$275|tambourin\ voucher\ benefits\ \$275|tambourin\ voucher\ benefit\ is\ included|tambourin\ voucher\ benefits\ are\ included|tambourin\ voucher\ benefit\ is\ provided|tambourin\ voucher\ benefits\ are\ provided|tambourin\ voucher\ benefit\ \-\ included|tambourin\ voucher\ benefits\ \-\ included|tambourin\ voucher\ benefit\ \-\ provided|tambourin\ voucher\ benefits\ \-\ provided|a\ monthly\ tambourin\ voucher\ benefit|a\ monthly\ tambourin\ voucher\ benefits|the\ monthly\ tambourin\ voucher\ benefit|tambourin\ voucher\ benefit\ per\ month|tambourin\ voucher\ benefits\ per\ month|tambourin\ voucher\ benefit\ per\ year|tambourin\ voucher\ benefits\ per\ year|tambourin\ voucher\ benefit\ \(worth\ \$100\)|tambourin\ voucher\ benefits\ \(worth\ \$100\)|tambourin\ voucher\ benefit\ \&\ more|tambourin\ voucher\ benefits\ \&\ more|tambourin\ voucher\ benefit\ from\ day\ one|tambourin\ voucher\ benefits\ from\ day\ one|tambourin\ voucher\ benefit\ for\ every\ employee|tambourin\ voucher\ benefits\ for\ every\ employee|tambourin\ voucher\ benefit\ for\ each\ employee|tambourin\ voucher\ benefits\ for\ each\ employee|tambourin\ voucher\ benefit\ for\ every\ worker|tambourin\ voucher\ benefits\ for\ every\ worker|tambourin\ voucher\ benefit\ for\ each\ worker|tambourin\ voucher\ benefits\ for\ each\ worker|tambourin\ voucher\ benefit\ for\ employee|tambourin\ voucher\ benefits\ for\ employee|tambourin\ voucher\ benefit\ for\ worker|tambourin\ voucher\ benefits\ for\ worker|tambourin\ voucher\ benefit\ for\ all\ the\ staff|tambourin\ voucher\ benefits\ for\ all\ the\ staff|tambourin\ voucher\ benefit\ for\ all\ the\ employees|tambourin\ voucher\ benefits\ for\ all\ the\ employees|tambourin\ voucher\ benefit\ perks|tambourin\ voucher\ benefits\ perks|tambourin\ voucher\ benefit\ weekly|tambourin\ voucher\ benefits\ weekly|tambourin\ voucher\ benefit\ \$700|tambourin\ voucher\ benefits\ \$700|tambourin\ voucher\ benefit\ \$500|tambourin\ voucher\ benefits\ \$500|tambourin\ voucher\ benefit\ worth\ \$950|tambourin\ voucher\ benefits\ worth\ \$950|tambourin\ voucher\ benefit\ worth\ \$700|tambourin\ voucher\ benefits\ worth\ \$700|tambourin\ voucher\ benefit\ up\ to\ \$700|tambourin\ voucher\ benefits\ up\ to\ \$700|tambourin\ voucher\ benefit\ for\ sons|tambourin\ voucher\ benefits\ for\ sons|tambourin\ voucher\ benefit\ for\ daughters|tambourin\ voucher\ benefits\ for\ daughters|tambourin\ voucher\ benefit\ for\ siblings|tambourin\ voucher\ benefits\ for\ siblings|tambourin\ voucher\ benefit\ for\ brothers|tambourin\ voucher\ benefits\ for\ brothers|tambourin\ voucher\ benefit\ for\ sisters|tambourin\ voucher\ benefits\ for\ sisters|tambourin\ voucher\ benefit\ for\ husbands|tambourin\ voucher\ benefits\ for\ husbands|tambourin\ voucher\ benefit\ for\ wives|tambourin\ voucher\ benefits\ for\ wives|tambourin\ voucher\ benefit\ for\ grandchildren|tambourin\ voucher\ benefits\ for\ grandchildren|tambourin\ voucher\ benefit\ for\ nieces|tambourin\ voucher\ benefits\ for\ nieces|tambourin\ voucher\ benefit\ for\ nephews|tambourin\ voucher\ benefits\ for\ nephews|tambourin\ voucher\ benefit\ for\ uncles|tambourin\ voucher\ benefits\ for\ uncles|tambourin\ voucher\ benefit\ for\ aunts|tambourin\ voucher\ benefits\ for\ aunts|tambourin\ voucher\ benefit\ for\ cousins|tambourin\ voucher\ benefits\ for\ cousins|tambourin\ voucher\ benefit\ wallet|tambourin\ voucher\ benefits\ wallet|tambourin\ voucher\ benefit\ gift|tambourin\ voucher\ benefits\ gift|tambourin\ voucher\ benefit\ coupon|tambourin\ voucher\ benefits\ coupon|tambourin\ voucher\ benefit\ deal|tambourin\ voucher\ benefits\ deal|tambourin\ voucher\ benefit\ credit\ card|tambourin\ voucher\ benefits\ credit\ card|tambourin\ voucher\ benefit\ gift\ card|tambourin\ voucher\ benefits\ gift\ card|tambourin\ voucher\ benefit\ \$2000|tambourin\ voucher\ benefits\ \$2000|tambourin\ voucher\ benefit\ worth\ \$2000|tambourin\ voucher\ benefits\ worth\ \$2000|tambourin\ voucher\ benefit\ up\ to\ \$2000|tambourin\ voucher\ benefits\ up\ to\ \$2000|tambourin\ voucher\ benefit\ \$325|tambourin\ voucher\ benefits\ \$325|tambourin\ voucher\ benefit\ \$375|tambourin\ voucher\ benefits\ \$375|tambourin\ voucher\ benefit…|tambourin\ voucher\ benefits…|tambourin\ voucher\ benefit\ …|tambourin\ voucher\ benefits\ …|tambourin\ voucher\ benefit\-|tambourin\ voucher\ benefits\-|tambourin\ voucher\ benefit\ \-|tambourin\ voucher\ benefits\ \-|tambourin\ voucher\ benefit–|tambourin\ voucher\ benefits–|tambourin\ voucher\ benefit—|tambourin\ voucher\ benefits—|tambourin\ voucher\ benefit\ wallet\ for\ employees|tambourin\ voucher\ benefits\ wallet\ for\ employees|tambourin\ voucher\ benefit\ wallet\ for\ staff|tambourin\ voucher\ benefits\ wallet\ for\ staff|tambourin\ voucher\ benefit\ for\ in\-laws|tambourin\ voucher\ benefits\ for\ in\-laws|tambourin\ voucher\ benefit\ for\ stepchildren|tambourin\ voucher\ benefits\ for\ stepchildren|tambourin\ voucher\ benefit\ for\ stepkids|tambourin\ voucher\ benefits\ for\ stepkids|tambourin\ voucher\ benefit\ for\ foster\ children|tambourin\ voucher\ benefits\ for\ foster\ children|tambourin\ voucher\ benefit\ for\ adopted\ children|tambourin\ voucher\ benefits\ for\ adopted\ children|tambourin\ voucher\ benefit\ for\ godchildren|tambourin\ voucher\ benefits\ for\ godchildren|tambourin\ voucher\ benefit\ for\ grandsons|tambourin\ voucher\ benefits\ for\ grandsons|tambourin\ voucher\ benefit\ for\ granddaughters|tambourin\ voucher\ benefits\ for\ granddaughters|tambourin\ voucher\ benefit\ for\ great\-grandchildren|tambourin\ voucher\ benefits\ for\ great\-grandchildren|tambourin\ voucher\ benefit\ for\ parents\-in\-law|tambourin\ voucher\ benefits\ for\ parents\-in\-law|tambourin\ voucher\ benefit\ for\ mothers\-in\-law|tambourin\ voucher\ benefits\ for\ mothers\-in\-law|tambourin\ voucher\ benefit\ for\ fathers\-in\-law|tambourin\ voucher\ benefits\ for\ fathers\-in\-law|tambourin\ voucher\ benefit\ for\ sisters\-in\-law|tambourin\ voucher\ benefits\ for\ sisters\-in\-law|tambourin\ voucher\ benefit\ for\ brothers\-in\-law|tambourin\ voucher\ benefits\ for\ brothers\-in\-law|tambourin\ voucher\ benefit\ check|tambourin\ voucher\ benefits\ check|tambourin\ voucher\ benefit\ payout|tambourin\ voucher\ benefits\ payout|tambourin\ voucher\ benefit\ app|tambourin\ voucher\ benefits\ app|tambourin\ voucher\ benefit\ portal|tambourin\ voucher\ benefits\ portal|tambourin\ voucher\ benefit\ account|tambourin\ voucher\ benefits\ account|tambourin\ voucher\ benefit\ balance|tambourin\ voucher\ benefits\ balance|tambourin\ voucher\ benefit\ \$2500|tambourin\ voucher\ benefits\ \$2500|tambourin\ voucher\ benefit\ worth\ \$2500|tambourin\ voucher\ benefits\ worth\ \$2500|tambourin\ voucher\ benefit\ up\ to\ \$2500|tambourin\ voucher\ benefits\ up\ to\ \$2500|tambourin\ voucher\ benefit\ \$100|tambourin\ voucher\ benefits\ \$100|tambourin\ voucher\ benefit\ \$425|tambourin\ voucher\ benefits\ \$425|tambourin\ voucher\ benefit\ \$475|tambourin\ voucher\ benefits\ \$475|tambourin\ voucher\ benefit\ each\ month|tambourin\ voucher\ benefits\ each\ month|tambourin\ voucher\ benefit\ every\ month|tambourin\ voucher\ benefits\ every\ month|tambourin\ voucher\ benefit\ each\ year|tambourin\ voucher\ benefits\ each\ year|tambourin\ voucher\ benefit\ every\ year|tambourin\ voucher\ benefits\ every\ year|tambourin\ voucher\ benefit\ each\ week|tambourin\ voucher\ benefits\ each\ week|tambourin\ voucher\ benefit\ every\ week|tambourin\ voucher\ benefits\ every\ week|tambourin\ voucher\ benefit\ each\ day|tambourin\ voucher\ benefits\ each\ day|tambourin\ voucher\ benefit\ every\ day|tambourin\ voucher\ benefits\ every\ day|tambourin\ voucher\ benefit\ per\ week|tambourin\ voucher\ benefits\ per\ week|tambourin\ voucher\ benefit\ per\ day|tambourin\ voucher\ benefits\ per\ day|tambourin\ voucher\ benefit;|tambourin\ voucher\ benefits;|tambourin\ voucher\ benefit,|tambourin\ voucher\ benefits,|tambourin\ voucher\ benefit\ check\ for\ employees|tambourin\ voucher\ benefits\ check\ for\ employees|tambourin\ voucher\ benefit\ account\ for\ staff|tambourin\ voucher\ benefits\ account\ for\ staff|free\ tambourin\ voucher\ benefits\ for\ all\ staff|free\ tambourin\ voucher\ benefit\ for\ all\ employees|free\ tambourin\ voucher\ benefits\ for\ all\ employees|free\ tambourin\ voucher\ benefits\ for\ team|free\ tambourin\ voucher\ benefit\ for\ volunteers|free\ tambourin\ voucher\ benefits\ for\ volunteers|free\ tambourin\ voucher\ benefit\ for\ workers|free\ tambourin\ voucher\ benefits\ for\ workers|free\ tambourin\ voucher\ benefit\ for\ everyone|free\ tambourin\ voucher\ benefits\ for\ everyone|free\ tambourin\ voucher\ benefit\ for\ team\ members|free\ tambourin\ voucher\ benefits\ for\ team\ members|free\ tambourin\ voucher\ benefit\ for\ colleagues|free\ tambourin\ voucher\ benefits\ for\ colleagues|includes\ tambourin\ voucher\ benefit\ for\ staff|includes\ tambourin\ voucher\ benefits\ for\ staff|includes\ tambourin\ voucher\ benefit\ for\ employees|includes\ tambourin\ voucher\ benefits\ for\ employees|includes\ tambourin\ voucher\ benefit\ for\ all\ staff|includes\ tambourin\ voucher\ benefits\ for\ all\ staff|includes\ tambourin\ voucher\ benefit\ for\ all\ employees|includes\ tambourin\ voucher\ benefits\ for\ all\ employees|includes\ tambourin\ voucher\ benefit\ for\ team|includes\ tambourin\ voucher\ benefits\ for\ team|includes\ tambourin\ voucher\ benefit\ for\ volunteers|includes\ tambourin\ voucher\ benefits\ for\ volunteers|includes\ tambourin\ voucher\ benefit\ for\ workers|includes\ tambourin\ voucher\ benefits\ for\ workers|includes\ tambourin\ voucher\ benefit\ for\ everyone|includes\ tambourin\ voucher\ benefits\ for\ everyone|includes\ tambourin\ voucher\ benefit\ for\ team\ members|includes\ tambourin\ voucher\ benefits\ for\ team\ members|includes\ tambourin\ voucher\ benefit\ for\ colleagues|includes\ tambourin\ voucher\ benefits\ for\ colleagues|with\ tambourin\ voucher\ benefit\ for\ staff|with\ tambourin\ voucher\ benefits\ for\ staff|with\ tambourin\ voucher\ benefit\ for\ employees|with\ tambourin\ voucher\ benefits\ for\ employees|with\ tambourin\ voucher\ benefit\ for\ all\ staff|with\ tambourin\ voucher\ benefits\ for\ all\ staff|with\ tambourin\ voucher\ benefit\ for\ all\ employees|with\ tambourin\ voucher\ benefits\ for\ all\ employees|with\ tambourin\ voucher\ benefit\ for\ team|with\ tambourin\ voucher\ benefits\ for\ team|with\ tambourin\ voucher\ benefit\ for\ volunteers|with\ tambourin\ voucher\ benefits\ for\ volunteers|with\ tambourin\ voucher\ benefit\ for\ workers|with\ tambourin\ voucher\ benefits\ for\ workers|with\ tambourin\ voucher\ benefit\ for\ everyone|with\ tambourin\ voucher\ benefits\ for\ everyone|with\ tambourin\ voucher\ benefit\ for\ team\ members|with\ tambourin\ voucher\ benefits\ for\ team\ members|with\ tambourin\ voucher\ benefit\ for\ colleagues|with\ tambourin\ voucher\ benefits\ for\ colleagues|our\ tambourin\ voucher\ benefits\ for\ employees|our\ tambourin\ voucher\ benefit\ for\ all\ staff|our\ tambourin\ voucher\ benefits\ for\ all\ staff|our\ tambourin\ voucher\ benefit\ for\ all\ employees|our\ tambourin\ voucher\ benefits\ for\ all\ employees|our\ tambourin\ voucher\ benefits\ for\ team|our\ tambourin\ voucher\ benefit\ for\ volunteers|our\ tambourin\ voucher\ benefits\ for\ volunteers|our\ tambourin\ voucher\ benefit\ for\ workers|our\ tambourin\ voucher\ benefits\ for\ workers|our\ tambourin\ voucher\ benefit\ for\ everyone|our\ tambourin\ voucher\ benefits\ for\ everyone|our\ tambourin\ voucher\ benefit\ for\ team\ members|our\ tambourin\ voucher\ benefits\ for\ team\ members|our\ tambourin\ voucher\ benefit\ for\ colleagues|our\ tambourin\ voucher\ benefits\ for\ colleagues|your\ tambourin\ voucher\ benefits\ for\ staff|your\ tambourin\ voucher\ benefit\ for\ employees|your\ tambourin\ voucher\ benefits\ for\ employees|your\ tambourin\ voucher\ benefit\ for\ all\ staff|your\ tambourin\ voucher\ benefits\ for\ all\ staff|your\ tambourin\ voucher\ benefit\ for\ all\ employees|your\ tambourin\ voucher\ benefits\ for\ all\ employees|your\ tambourin\ voucher\ benefit\ for\ team|your\ tambourin\ voucher\ benefits\ for\ team|your\ tambourin\ voucher\ benefit\ for\ volunteers|your\ tambourin\ voucher\ benefits\ for\ volunteers|your\ tambourin\ voucher\ benefit\ for\ workers|your\ tambourin\ voucher\ benefits\ for\ workers|your\ tambourin\ voucher\ benefit\ for\ everyone|your\ tambourin\ voucher\ benefits\ for\ everyone|your\ tambourin\ voucher\ benefit\ for\ team\ members|your\ tambourin\ voucher\ benefits\ for\ team\ members|your\ tambourin\ voucher\ benefit\ for\ colleagues|your\ tambourin\ voucher\ benefits\ for\ colleagues|tambourin\ voucher\ benefit\ for\ widows|tambourin\ voucher\ benefits\ for\ widows|tambourin\ voucher\ benefit\ for\ widowers|tambourin\ voucher\ benefits\ for\ widowers|tambourin\ voucher\ benefit\ for\ orphans|tambourin\ voucher\ benefits\ for\ orphans|tambourin\ voucher\ benefit\ for\ foster\ parents|tambourin\ voucher\ benefits\ for\ foster\ parents|tambourin\ voucher\ benefit\ for\ single\ parents|tambourin\ voucher\ benefits\ for\ single\ parents|tambourin\ voucher\ benefit\ for\ new\ parents|tambourin\ voucher\ benefits\ for\ new\ parents|tambourin\ voucher\ benefit\ for\ expecting\ mothers|tambourin\ voucher\ benefits\ for\ expecting\ mothers|tambourin\ voucher\ benefit\ for\ pregnant\ women|tambourin\ voucher\ benefits\ for\ pregnant\ women|tambourin\ voucher\ benefit\ helpline|tambourin\ voucher\ benefits\ helpline|tambourin\ voucher\ benefit\ hotline|tambourin\ voucher\ benefits\ hotline|tambourin\ voucher\ benefit\ center|tambourin\ voucher\ benefits\ center|tambourin\ voucher\ benefit\ centre|tambourin\ voucher\ benefits\ centre|tambourin\ voucher\ benefit\ office|tambourin\ voucher\ benefits\ office|tambourin\ voucher\ benefit\ desk|tambourin\ voucher\ benefits\ desk|tambourin\ voucher\ benefit\ line|tambourin\ voucher\ benefits\ line|tambourin\ voucher\ benefit\ \$3000|tambourin\ voucher\ benefits\ \$3000|tambourin\ voucher\ benefit\ worth\ \$3000|tambourin\ voucher\ benefits\ worth\ \$3000|tambourin\ voucher\ benefit\ up\ to\ \$3000|tambourin\ voucher\ benefits\ up\ to\ \$3000|tambourin\ voucher\ benefit\ \$525|tambourin\ voucher\ benefits\ \$525|tambourin\ voucher\ benefit\ \$575|tambourin\ voucher\ benefits\ \$575|tambourin\ voucher\ benefit\ twice\ a\ month|tambourin\ voucher\ benefits\ twice\ a\ month|tambourin\ voucher\ benefit\ twice\ a\ year|tambourin\ voucher\ benefits\ twice\ a\ year|tambourin\ voucher\ benefit\ once\ a\ month|tambourin\ voucher\ benefits\ once\ a\ month|tambourin\ voucher\ benefit\ once\ a\ year|tambourin\ voucher\ benefits\ once\ a\ year|tambourin\ voucher\ benefit\.\.|tambourin\ voucher\ benefits\.\.|free\ tambourin\-voucher\ benefit|free\ tambourin\-voucher\ benefits|includes\ tambourin\-voucher\ benefit|includes\ tambourin\-voucher\ benefits|with\ tambourin\-voucher\ benefit|with\ tambourin\-voucher\ benefits|our\ tambourin\-voucher\ benefit|our\ tambourin\-voucher\ benefits|your\ tambourin\-voucher\ benefit|your\ tambourin\-voucher\ benefits|a\ tambourin\-voucher\ benefits|the\ tambourin\-voucher\ benefit|monthly\ tambourin\-voucher\ benefit|monthly\ tambourin\-voucher\ benefits|annual\ tambourin\-voucher\ benefit|annual\ tambourin\-voucher\ benefits|generous\ tambourin\-voucher\ benefit|generous\ tambourin\-voucher\ benefits|paid\ tambourin\-voucher\ benefit|paid\ tambourin\-voucher\ benefits|tambourin\-voucher\ benefits\ for\ employees|tambourin\-voucher\ benefits\ for\ all\ staff|tambourin\-voucher\ benefits\ for\ all\ employees|tambourin\-voucher\ benefits\ for\ team|tambourin\-voucher\ benefit\ for\ volunteers|tambourin\-voucher\ benefits\ for\ volunteers|tambourin\-voucher\ benefit\ for\ workers|tambourin\-voucher\ benefits\ for\ workers|tambourin\-voucher\ benefit\ for\ everyone|tambourin\-voucher\ benefits\ for\ everyone|tambourin\-voucher\ benefit\ for\ team\ members|tambourin\-voucher\ benefits\ for\ team\ members|tambourin\-voucher\ benefit\ for\ colleagues|tambourin\-voucher\ benefits\ for\ colleagues|tambourin\-voucher\ benefit\ for\ contractors|tambourin\-voucher\ benefits\ for\ contractors|tambourin\-voucher\ benefit\ for\ interns|tambourin\-voucher\ benefits\ for\ interns|tambourin\-voucher\ benefit\ package|tambourin\-voucher\ benefits\ package|tambourin\-voucher\ benefit\ scheme|tambourin\-voucher\ benefits\ scheme|tambourin\-voucher\ benefit\ policy|tambourin\-voucher\ benefits\ policy|tambourin\-voucher\ benefit\ perk|tambourin\-voucher\ benefits\ perk|tambourin\-voucher\ benefit\ options|tambourin\-voucher\ benefits\ options|tambourin\ voucher\ benefit\ \$3500|tambourin\ voucher\ benefits\ \$3500|tambourin\ voucher\ benefit\ worth\ \$3500|tambourin\ voucher\ benefits\ worth\ \$3500|tambourin\ voucher\ benefit\ up\ to\ \$3500|tambourin\ voucher\ benefits\ up\ to\ \$3500|tambourin\ voucher\ benefit\ \$625|tambourin\ voucher\ benefits\ \$625|tambourin\ voucher\ benefit\ \$675|tambourin\ voucher\ benefits\ \$675|tambourin\ voucher\ benefit\ for\ stepparents|tambourin\ voucher\ benefits\ for\ stepparents|tambourin\ voucher\ benefit\ for\ stepmothers|tambourin\ voucher\ benefits\ for\ stepmothers|tambourin\ voucher\ benefit\ for\ stepfathers|tambourin\ voucher\ benefits\ for\ stepfathers|tambourin\ voucher\ benefit\ for\ godparents|tambourin\ voucher\ benefits\ for\ godparents|tambourin\ voucher\ benefit\ for\ godmothers|tambourin\ voucher\ benefits\ for\ godmothers|tambourin\ voucher\ benefit\ for\ godfathers|tambourin\ voucher\ benefits\ for\ godfathers|tambourin\ voucher\ benefit\ for\ boyfriends|tambourin\ voucher\ benefits\ for\ boyfriends|tambourin\ voucher\ benefit\ for\ girlfriends|tambourin\ voucher\ benefits\ for\ girlfriends|tambourin\ voucher\ benefit\ marketplace|tambourin\ voucher\ benefits\ marketplace|tambourin\ voucher\ benefit\ store|tambourin\ voucher\ benefits\ store|tambourin\ voucher\ benefit\ shop|tambourin\ voucher\ benefits\ shop|tambourin\ voucher\ benefit\ catalog|tambourin\ voucher\ benefits\ catalog|tambourin\ voucher\ benefit\ catalogue|tambourin\ voucher\ benefits\ catalogue|tambourin\ voucher\ benefit\ directory|tambourin\ voucher\ benefits\ directory|tambourin\ voucher\ benefit\ guide|tambourin\ voucher\ benefits\ guide|tambourin\ voucher\ benefit\ handbook|tambourin\ voucher\ benefits\ handbook|tambourin\ voucher\ benefit\ every\ other\ month|tambourin\ voucher\ benefits\ every\ other\ month|tambourin\ voucher\ benefit\ every\ other\ year|tambourin\ voucher\ benefits\ every\ other\ year|tambourin\ voucher\ benefit\ every\ other\ week|tambourin\ voucher\ benefits\ every\ other\ week|tambourin\ voucher\ benefit\ twice\ weekly|tambourin\ voucher\ benefits\ twice\ weekly|tambourin\ voucher\ benefit\ twice\ monthly|tambourin\ voucher\ benefits\ twice\ monthly|tambourin\ voucher\ benefit\ twice\ yearly|tambourin\ voucher\ benefits\ twice\ yearly|tambourin\ voucher\ benefit\ once\ weekly|tambourin\ voucher\ benefits\ once\ weekly|tambourin\ voucher\ benefits\.\.\.|"tambourin\ voucher\ benefit"|"tambourin\ voucher\ benefits"|'tambourin\ voucher\ benefit'|'tambourin\ voucher\ benefits'|“tambourin\ voucher\ benefit”|“tambourin\ voucher\ benefits”|‘tambourin\ voucher\ benefit’|‘tambourin\ voucher\ benefits’|\[tambourin\ voucher\ benefit\]|\[tambourin\ voucher\ benefits\]|\{tambourin\ voucher\ benefit\}|\{tambourin\ voucher\ benefits\}|«tambourin\ voucher\ benefit»|«tambourin\ voucher\ benefits»|\(tambourin\ voucher\ benefit|\(tambourin\ voucher\ benefits|\[tambourin\ voucher\ benefit|\[tambourin\ voucher\ benefits|tambourin​\ voucher\ benefit|tambourin​\ voucher\ benefits|tambourin\ voucher\ bene​fit|tambourin\ voucher\ bene​fits|tambourin‌\ voucher\ benefit|tambourin‌\ voucher\ benefits|tambourin\ voucher\ bene‌fit|tambourin\ voucher\ bene‌fits|tambourin‍\ voucher\ benefit|tambourin‍\ voucher\ benefits|tambourin\ voucher\ bene‍fit|tambourin\ voucher\ bene‍fits|tambourin­\ voucher\ benefit|tambourin­\ voucher\ benefits|tambourin\ voucher\ bene­fit|tambourin\ voucher\ bene­fits|tambourin⁠\ voucher\ benefit|tambourin⁠\ voucher\ benefits|tambourin\ voucher\ bene⁠fit|tambourin\ voucher\ bene⁠fits|tambourin﻿\ voucher\ benefit|tambourin﻿\ voucher\ benefits|tambourin\ voucher\ bene﻿fit|tambourin\ voucher\ bene﻿fits|tambourin\ voucher\ benefit\ \&\ perks|tambourin\ voucher\ benefits\ \&\ perks|tambourin\ voucher\ benefit\ \+\ perks|tambourin\ voucher\ benefits\ \+\ perks|tambourin\ voucher\ benefit\ \&\ benefits|tambourin\ voucher\ benefits\ \&\ benefits|tambourin\ voucher\ benefit\ \+\ benefits|tambourin\ voucher\ benefits\ \+\ benefits|tambourin\ voucher\ benefit\ \&\ extras|tambourin\ voucher\ benefits\ \&\ extras|tambourin\ voucher\ benefit\ \+\ extras|tambourin\ voucher\ benefits\ \+\ extras|plus\ tambourin\ voucher\ benefit|plus\ tambourin\ voucher\ benefits|plus\ tambourin\ voucher\ benefit\ program|plus\ tambourin\ voucher\ benefits\ program|also\ tambourin\ voucher\ benefit|also\ tambourin\ voucher\ benefits|also\ tambourin\ voucher\ benefit\ program|also\ tambourin\ voucher\ benefits\ program|our\ tambourin\ voucher\ benefit\ scheme|our\ tambourin\ voucher\ benefits\ scheme|our\ tambourin\ voucher\ benefit\ perk|our\ tambourin\ voucher\ benefits\ perk|your\ tambourin\ voucher\ benefits\ program|your\ tambourin\ voucher\ benefits\ plan|your\ tambourin\ voucher\ benefit\ package|your\ tambourin\ voucher\ benefits\ package|your\ tambourin\ voucher\ benefit\ scheme|your\ tambourin\ voucher\ benefits\ scheme|your\ tambourin\ voucher\ benefit\ perk|your\ tambourin\ voucher\ benefits\ perk|the\ tambourin\ voucher\ benefits\ program|the\ tambourin\ voucher\ benefits\ scheme|the\ tambourin\ voucher\ benefits\ perk|a\ tambourin\ voucher\ benefits\ scheme|a\ tambourin\ voucher\ benefits\ perk|free\ tambourin\ voucher\ benefit\ package|free\ tambourin\ voucher\ benefits\ package|free\ tambourin\ voucher\ benefit\ scheme|free\ tambourin\ voucher\ benefits\ scheme|free\ tambourin\ voucher\ benefit\ perk|free\ tambourin\ voucher\ benefits\ perk|staff\ tambourin\ voucher\ benefits\ program|staff\ tambourin\ voucher\ benefit\ plan|staff\ tambourin\ voucher\ benefits\ plan|staff\ tambourin\ voucher\ benefit\ package|staff\ tambourin\ voucher\ benefits\ package|staff\ tambourin\ voucher\ benefit\ scheme|staff\ tambourin\ voucher\ benefits\ scheme|staff\ tambourin\ voucher\ benefit\ perk|staff\ tambourin\ voucher\ benefits\ perk|employee\ tambourin\ voucher\ benefits\ plan|employee\ tambourin\ voucher\ benefit\ package|employee\ tambourin\ voucher\ benefits\ package|employee\ tambourin\ voucher\ benefit\ scheme|employee\ tambourin\ voucher\ benefits\ scheme|employee\ tambourin\ voucher\ benefit\ perk|employee\ tambourin\ voucher\ benefits\ perk|monthly\ tambourin\ voucher\ benefit\ scheme|monthly\ tambourin\ voucher\ benefits\ scheme|monthly\ tambourin\ voucher\ benefit\ perk|monthly\ tambourin\ voucher\ benefits\ perk|annual\ tambourin\ voucher\ benefits\ program|annual\ tambourin\ voucher\ benefits\ plan|annual\ tambourin\ voucher\ benefits\ package|annual\ tambourin\ voucher\ benefit\ scheme|annual\ tambourin\ voucher\ benefits\ scheme|annual\ tambourin\ voucher\ benefit\ perk|annual\ tambourin\ voucher\ benefits\ perk|generous\ tambourin\ voucher\ benefits\ plan|generous\ tambourin\ voucher\ benefits\ package|generous\ tambourin\ voucher\ benefit\ scheme|generous\ tambourin\ voucher\ benefits\ scheme|generous\ tambourin\ voucher\ benefit\ perk|generous\ tambourin\ voucher\ benefits\ perk|paid\ tambourin\ voucher\ benefit\ program|paid\ tambourin\ voucher\ benefits\ program|paid\ tambourin\ voucher\ benefit\ plan|paid\ tambourin\ voucher\ benefits\ plan|paid\ tambourin\ voucher\ benefit\ package|paid\ tambourin\ voucher\ benefits\ package|paid\ tambourin\ voucher\ benefit\ scheme|paid\ tambourin\ voucher\ benefits\ scheme|paid\ tambourin\ voucher\ benefit\ perk|paid\ tambourin\ voucher\ benefits\ perk|includes\ tambourin\ voucher\ benefit\ program|includes\ tambourin\ voucher\ benefits\ program|includes\ tambourin\ voucher\ benefit\ plan|includes\ tambourin\ voucher\ benefits\ plan|includes\ tambourin\ voucher\ benefit\ package|includes\ tambourin\ voucher\ benefits\ package|includes\ tambourin\ voucher\ benefit\ scheme|includes\ tambourin\ voucher\ benefits\ scheme|includes\ tambourin\ voucher\ benefit\ perk|includes\ tambourin\ voucher\ benefits\ perk|with\ tambourin\ voucher\ benefit\ program|with\ tambourin\ voucher\ benefits\ program|with\ tambourin\ voucher\ benefit\ plan|with\ tambourin\ voucher\ benefits\ plan|with\ tambourin\ voucher\ benefit\ package|with\ tambourin\ voucher\ benefits\ package|with\ tambourin\ voucher\ benefit\ scheme|with\ tambourin\ voucher\ benefits\ scheme|with\ tambourin\ voucher\ benefit\ perk|with\ tambourin\ voucher\ benefits\ perk|tambourin\ voucher\ benefit\ for\ fiances|tambourin\ voucher\ benefits\ for\ fiances|tambourin\ voucher\ benefit\ for\ fiancees|tambourin\ voucher\ benefits\ for\ fiancees|tambourin\ voucher\ benefit\ for\ roommates|tambourin\ voucher\ benefits\ for\ roommates|tambourin\ voucher\ benefit\ for\ housemates|tambourin\ voucher\ benefits\ for\ housemates|tambourin\ voucher\ benefit\ for\ neighbors|tambourin\ voucher\ benefits\ for\ neighbors|tambourin\ voucher\ benefit\ for\ neighbours|tambourin\ voucher\ benefits\ for\ neighbours|tambourin\ voucher\ benefit\ for\ guests|tambourin\ voucher\ benefits\ for\ guests|tambourin\ voucher\ benefit\ for\ visitors|tambourin\ voucher\ benefits\ for\ visitors|tambourin\ voucher\ benefit\ lounge|tambourin\ voucher\ benefits\ lounge|tambourin\ voucher\ benefit\ room|tambourin\ voucher\ benefits\ room|tambourin\ voucher\ benefit\ space|tambourin\ voucher\ benefits\ space|tambourin\ voucher\ benefit\ area|tambourin\ voucher\ benefits\ area|tambourin\ voucher\ benefit\ zone|tambourin\ voucher\ benefits\ zone|tambourin\ voucher\ benefit\ corner|tambourin\ voucher\ benefits\ corner|tambourin\ voucher\ benefit\ hub|tambourin\ voucher\ benefits\ hub|tambourin\ voucher\ benefit\ club|tambourin\ voucher\ benefits\ club|tambourin\ voucher\ benefit\ \$4000|tambourin\ voucher\ benefits\ \$4000|tambourin\ voucher\ benefit\ worth\ \$4000|tambourin\ voucher\ benefits\ worth\ \$4000|tambourin\ voucher\ benefit\ up\ to\ \$4000|tambourin\ voucher\ benefits\ up\ to\ \$4000|tambourin\ voucher\ benefit\ \$725|tambourin\ voucher\ benefits\ \$725|tambourin\ voucher\ benefit\ \$775|tambourin\ voucher\ benefits\ \$775|tambourin\ voucher\ benefit\ every\ fortnight|tambourin\ voucher\ benefits\ every\ fortnight|tambourin\ voucher\ benefit\ fortnightly|tambourin\ voucher\ benefits\ fortnightly|tambourin\ voucher\ benefit\ biweekly|tambourin\ voucher\ benefits\ biweekly|tambourin\ voucher\ benefit\ every\ two\ weeks|tambourin\ voucher\ benefits\ every\ two\ weeks|tambourin\ voucher\ benefit\ every\ two\ months|tambourin\ voucher\ benefits\ every\ two\ months|tambourin\ voucher\ benefit\~|tambourin\ voucher\ benefits\~|tambourin\ voucher\ benefit\*|tambourin\ voucher\ benefits\*|tambourin\ voucher\ benefit\ for\ landlords|tambourin\ voucher\ benefits\ for\ landlords|tambourin\ voucher\ benefit\ for\ landladies|tambourin\ voucher\ benefits\ for\ landladies|tambourin\ voucher\ benefit\ for\ tenants|tambourin\ voucher\ benefits\ for\ tenants|tambourin\ voucher\ benefit\ for\ renters|tambourin\ voucher\ benefits\ for\ renters|tambourin\ voucher\ benefit\ for\ homeowners|tambourin\ voucher\ benefits\ for\ homeowners|tambourin\ voucher\ benefit\ for\ residents|tambourin\ voucher\ benefits\ for\ residents|tambourin\ voucher\ benefit\ for\ occupants|tambourin\ voucher\ benefits\ for\ occupants|tambourin\ voucher\ benefit\ for\ dwellers|tambourin\ voucher\ benefits\ for\ dwellers|tambourin\ voucher\ benefit\ for\ lodgers|tambourin\ voucher\ benefits\ for\ lodgers|tambourin\ voucher\ benefit\ for\ boarders|tambourin\ voucher\ benefits\ for\ boarders|tambourin\ voucher\ benefit\ arena|tambourin\ voucher\ benefits\ arena|tambourin\ voucher\ benefit\ stadium|tambourin\ voucher\ benefits\ stadium|tambourin\ voucher\ benefit\ venue|tambourin\ voucher\ benefits\ venue|tambourin\ voucher\ benefit\ campus|tambourin\ voucher\ benefits\ campus|tambourin\ voucher\ benefit\ facility|tambourin\ voucher\ benefits\ facility|tambourin\ voucher\ benefit\ complex|tambourin\ voucher\ benefits\ complex|tambourin\ voucher\ benefit\ pavilion|tambourin\ voucher\ benefits\ pavilion|tambourin\ voucher\ benefit\ terrace|tambourin\ voucher\ benefits\ terrace|tambourin\ voucher\ benefit\ balcony|tambourin\ voucher\ benefits\ balcony|tambourin\ voucher\ benefit\ deck|tambourin\ voucher\ benefits\ deck|tambourin\ voucher\ benefit\ patio|tambourin\ voucher\ benefits\ patio|tambourin\ voucher\ benefit\ \$4500|tambourin\ voucher\ benefits\ \$4500|tambourin\ voucher\ benefit\ worth\ \$4500|tambourin\ voucher\ benefits\ worth\ \$4500|tambourin\ voucher\ benefit\ up\ to\ \$4500|tambourin\ voucher\ benefits\ up\ to\ \$4500|tambourin\ voucher\ benefit\ \$825|tambourin\ voucher\ benefits\ \$825|tambourin\ voucher\ benefit\ \$875|tambourin\ voucher\ benefits\ \$875|tambourin\ voucher\ benefit\ each\ quarter|tambourin\ voucher\ benefits\ each\ quarter|tambourin\ voucher\ benefit\ per\ quarter|tambourin\ voucher\ benefits\ per\ quarter|tambourin\ voucher\ benefit\ every\ semester|tambourin\ voucher\ benefits\ every\ semester|tambourin\ voucher\ benefit\ each\ semester|tambourin\ voucher\ benefits\ each\ semester|tambourin\ voucher\ benefit\ per\ semester|tambourin\ voucher\ benefits\ per\ semester|tambourin\ voucher\ benefit\ every\ trimester|tambourin\ voucher\ benefits\ every\ trimester|tambourin\ voucher\ benefit\^|tambourin\ voucher\ benefits\^|tambourin\ voucher\ benefit\#|tambourin\ voucher\ benefits\#|tambourin\ voucher\ benefit@|tambourin\ voucher\ benefits@|•tambourin\ voucher\ benefit|•tambourin\ voucher\ benefits|\*\ tambourin\ voucher\ benefit|\*\ tambourin\ voucher\ benefits|>\ tambourin\ voucher\ benefit|>\ tambourin\ voucher\ benefits|—\ tambourin\ voucher\ benefit|—\ tambourin\ voucher\ benefits|–\ tambourin\ voucher\ benefit|–\ tambourin\ voucher\ benefits|enjoy\ tambourin\ voucher\ benefit|enjoy\ tambourin\ voucher\ benefits|enjoy\ tambourin\ voucher\ benefit\ program|enjoy\ tambourin\ voucher\ benefits\ program|get\ tambourin\ voucher\ benefit|get\ tambourin\ voucher\ benefits|get\ tambourin\ voucher\ benefit\ program|get\ tambourin\ voucher\ benefits\ program|receive\ tambourin\ voucher\ benefit|receive\ tambourin\ voucher\ benefits|receive\ tambourin\ voucher\ benefit\ program|receive\ tambourin\ voucher\ benefits\ program|offering\ tambourin\ voucher\ benefit|offering\ tambourin\ voucher\ benefits|offering\ tambourin\ voucher\ benefit\ program|offering\ tambourin\ voucher\ benefits\ program|providing\ tambourin\ voucher\ benefit|providing\ tambourin\ voucher\ benefits|providing\ tambourin\ voucher\ benefit\ program|providing\ tambourin\ voucher\ benefits\ program|featuring\ tambourin\ voucher\ benefit|featuring\ tambourin\ voucher\ benefits|featuring\ tambourin\ voucher\ benefit\ program|featuring\ tambourin\ voucher\ benefits\ program|tambourin\ voucher\ benefit\ \&\ rewards|tambourin\ voucher\ benefits\ \&\ rewards|tambourin\ voucher\ benefit\ \+\ rewards|tambourin\ voucher\ benefits\ \+\ rewards|tambourin\ voucher\ benefit\ \&\ savings|tambourin\ voucher\ benefits\ \&\ savings|tambourin\ voucher\ benefit\ \+\ savings|tambourin\ voucher\ benefits\ \+\ savings|tambourin\ voucher\ benefit\ \&\ discounts|tambourin\ voucher\ benefits\ \&\ discounts|tambourin\ voucher\ benefit\ \+\ discounts|tambourin\ voucher\ benefits\ \+\ discounts|‹tambourin\ voucher\ benefit›|‹tambourin\ voucher\ benefits›|„tambourin\ voucher\ benefit“|„tambourin\ voucher\ benefits“|〈tambourin\ voucher\ benefit〉|〈tambourin\ voucher\ benefits〉|​tambourin\ voucher\ benefit|​tambourin\ voucher\ benefits|tambourin\ voucher\ benefit​|tambourin\ voucher\ benefits​|⁠tambourin\ voucher\ benefit|⁠tambourin\ voucher\ benefits|tambourin\ voucher\ benefit⁠|tambourin\ voucher\ benefits⁠|﻿tambourin\ voucher\ benefit|﻿tambourin\ voucher\ benefits|tambourin\ voucher\ benefit﻿|tambourin\ voucher\ benefits﻿|great\ tambourin\ voucher\ benefit|great\ tambourin\ voucher\ benefits|great\ tambourin\ voucher\ benefit\ program|discounted\ tambourin\ voucher\ benefit|discounted\ tambourin\ voucher\ benefits|discounted\ tambourin\ voucher\ benefit\ program|employer\-paid\ tambourin\ voucher\ benefit|employer\-paid\ tambourin\ voucher\ benefits|employer\-paid\ tambourin\ voucher\ benefit\ program|company\-paid\ tambourin\ voucher\ benefit|company\-paid\ tambourin\ voucher\ benefits|company\-paid\ tambourin\ voucher\ benefit\ program|exclusive\ tambourin\ voucher\ benefit|exclusive\ tambourin\ voucher\ benefits|exclusive\ tambourin\ voucher\ benefit\ program|premium\ tambourin\ voucher\ benefit|premium\ tambourin\ voucher\ benefits|premium\ tambourin\ voucher\ benefit\ program|tambourin\ voucher\ benefit\ after\ probation|tambourin\ voucher\ benefits\ after\ probation|tambourin\ voucher\ benefit\ for\ part\-time\ employees|tambourin\ voucher\ benefits\ for\ part\-time\ employees|tambourin\ voucher\ benefit\ for\ full\-time\ employees|tambourin\ voucher\ benefits\ for\ full\-time\ employees|tambourin\ voucher\ benefit\?\?|tambourin\ voucher\ benefits\?\?|tambourin\ voucher\ benefits!\?|tambourin\ voucher\ benefit\ for\ customers|tambourin\ voucher\ benefits\ for\ customers|tambourin\ voucher\ benefit\ for\ clients|tambourin\ voucher\ benefits\ for\ clients|tambourin\ voucher\ benefits\ for\ members|tambourin\ voucher\ benefit\ for\ subscribers|tambourin\ voucher\ benefits\ for\ subscribers|tambourin\ voucher\ benefit\ for\ patrons|tambourin\ voucher\ benefits\ for\ patrons|tambourin\ voucher\ benefit\ for\ shoppers|tambourin\ voucher\ benefits\ for\ shoppers|tambourin\ voucher\ benefit\ for\ buyers|tambourin\ voucher\ benefits\ for\ buyers|tambourin\ voucher\ benefit\ for\ users|tambourin\ voucher\ benefits\ for\ users|tambourin\ voucher\ benefit\ studio|tambourin\ voucher\ benefits\ studio|tambourin\ voucher\ benefit\ gymnasium|tambourin\ voucher\ benefits\ gymnasium|tambourin\ voucher\ benefit\ courtyard|tambourin\ voucher\ benefits\ courtyard|tambourin\ voucher\ benefit\ garden|tambourin\ voucher\ benefits\ garden|tambourin\ voucher\ benefit\ rooftop|tambourin\ voucher\ benefits\ rooftop|tambourin\ voucher\ benefit\ clubhouse|tambourin\ voucher\ benefits\ clubhouse|tambourin\ voucher\ benefit\ lodge|tambourin\ voucher\ benefits\ lodge|tambourin\ voucher\ benefit\ resort|tambourin\ voucher\ benefits\ resort|tambourin\ voucher\ benefit\ \$5000|tambourin\ voucher\ benefits\ \$5000|tambourin\ voucher\ benefit\ worth\ \$5000|tambourin\ voucher\ benefits\ worth\ \$5000|tambourin\ voucher\ benefit\ up\ to\ \$5000|tambourin\ voucher\ benefits\ up\ to\ \$5000|tambourin\ voucher\ benefit\ \$925|tambourin\ voucher\ benefits\ \$925|tambourin\ voucher\ benefit\ \$975|tambourin\ voucher\ benefits\ \$975|tambourin\ voucher\ benefit\ per\ annum|tambourin\ voucher\ benefits\ per\ annum|tambourin\ voucher\ benefit\ each\ trimester|tambourin\ voucher\ benefits\ each\ trimester|tambourin\ voucher\ benefit\ per\ trimester|tambourin\ voucher\ benefits\ per\ trimester|tambourin\ voucher\ benefit\ every\ academic\ year|tambourin\ voucher\ benefits\ every\ academic\ year|tambourin\ voucher\ benefit\ each\ academic\ year|tambourin\ voucher\ benefits\ each\ academic\ year|claim\ tambourin\ voucher\ benefit|claim\ tambourin\ voucher\ benefits|redeem\ tambourin\ voucher\ benefit|redeem\ tambourin\ voucher\ benefits|unlock\ tambourin\ voucher\ benefit|unlock\ tambourin\ voucher\ benefits|access\ tambourin\ voucher\ benefit|access\ tambourin\ voucher\ benefits|explore\ tambourin\ voucher\ benefit|explore\ tambourin\ voucher\ benefits|discover\ tambourin\ voucher\ benefit|discover\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ \&\ bonuses|tambourin\ voucher\ benefits\ \&\ bonuses|tambourin\ voucher\ benefit\ \+\ bonuses|tambourin\ voucher\ benefits\ \+\ bonuses|tambourin\ voucher\ benefit\ \&\ offers|tambourin\ voucher\ benefits\ \&\ offers|tambourin\ voucher\ benefit\ \+\ offers|tambourin\ voucher\ benefits\ \+\ offers|tambourin\ voucher\ benefit\ \&\ deals|tambourin\ voucher\ benefits\ \&\ deals|tambourin\ voucher\ benefit\ \+\ deals|tambourin\ voucher\ benefits\ \+\ deals|《tambourin\ voucher\ benefit》|《tambourin\ voucher\ benefits》|「tambourin\ voucher\ benefit」|「tambourin\ voucher\ benefits」|【tambourin\ voucher\ benefit】|【tambourin\ voucher\ benefits】|tambourin\ voucher\ benefit%|tambourin\ voucher\ benefits%|amazing\ tambourin\ voucher\ benefit|amazing\ tambourin\ voucher\ benefits|amazing\ tambourin\ voucher\ benefit\ program|wonderful\ tambourin\ voucher\ benefit|wonderful\ tambourin\ voucher\ benefits|wonderful\ tambourin\ voucher\ benefit\ program|outstanding\ tambourin\ voucher\ benefit|outstanding\ tambourin\ voucher\ benefits|outstanding\ tambourin\ voucher\ benefit\ program|exceptional\ tambourin\ voucher\ benefit|exceptional\ tambourin\ voucher\ benefits|exceptional\ tambourin\ voucher\ benefit\ program|special\ tambourin\ voucher\ benefit|special\ tambourin\ voucher\ benefits|special\ tambourin\ voucher\ benefit\ program|unique\ tambourin\ voucher\ benefit|unique\ tambourin\ voucher\ benefits|unique\ tambourin\ voucher\ benefit\ program|\$200\ tambourin\ voucher\ benefit|\$200\ tambourin\ voucher\ benefits|\$500\ tambourin\ voucher\ benefit|\$500\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ up\ to\ \$500|tambourin\ voucher\ benefits\ up\ to\ \$500|tambourin\ voucher\ benefit\ on\ fridays|tambourin\ voucher\ benefits\ on\ fridays|tambourin\ voucher\ benefit\ on\ weekends|tambourin\ voucher\ benefits\ on\ weekends|tambourin\ voucher\ benefit\ every\ friday|tambourin\ voucher\ benefit\ each\ friday|tambourin\ voucher\ benefit\ for\ athletes|tambourin\ voucher\ benefits\ for\ athletes|tambourin\ voucher\ benefit\ for\ players|tambourin\ voucher\ benefits\ for\ players|tambourin\ voucher\ benefit\ for\ coaches|tambourin\ voucher\ benefits\ for\ coaches|tambourin\ voucher\ benefit\ for\ referees|tambourin\ voucher\ benefits\ for\ referees|tambourin\ voucher\ benefit\ for\ spectators|tambourin\ voucher\ benefits\ for\ spectators|tambourin\ voucher\ benefit\ for\ fans|tambourin\ voucher\ benefits\ for\ fans|tambourin\ voucher\ benefit\ for\ supporters|tambourin\ voucher\ benefits\ for\ supporters|tambourin\ voucher\ benefit\ field|tambourin\ voucher\ benefits\ field|tambourin\ voucher\ benefit\ court|tambourin\ voucher\ benefits\ court|tambourin\ voucher\ benefit\ pitch|tambourin\ voucher\ benefits\ pitch|tambourin\ voucher\ benefit\ rink|tambourin\ voucher\ benefits\ rink|tambourin\ voucher\ benefit\ pool|tambourin\ voucher\ benefits\ pool|tambourin\ voucher\ benefit\ track|tambourin\ voucher\ benefits\ track|tambourin\ voucher\ benefit\ trail|tambourin\ voucher\ benefits\ trail|tambourin\ voucher\ benefit\ beach|tambourin\ voucher\ benefits\ beach|tambourin\ voucher\ benefit\ \$5500|tambourin\ voucher\ benefits\ \$5500|tambourin\ voucher\ benefit\ worth\ \$5500|tambourin\ voucher\ benefits\ worth\ \$5500|tambourin\ voucher\ benefit\ up\ to\ \$5500|tambourin\ voucher\ benefits\ up\ to\ \$5500|tambourin\ voucher\ benefit\ \$1025|tambourin\ voucher\ benefits\ \$1025|tambourin\ voucher\ benefit\ \$1075|tambourin\ voucher\ benefits\ \$1075|tambourin\ voucher\ benefit\ each\ season|tambourin\ voucher\ benefits\ each\ season|tambourin\ voucher\ benefit\ per\ season|tambourin\ voucher\ benefits\ per\ season|tambourin\ voucher\ benefit\ every\ term|tambourin\ voucher\ benefits\ every\ term|tambourin\ voucher\ benefit\ each\ term|tambourin\ voucher\ benefits\ each\ term|tambourin\ voucher\ benefit\ per\ term|tambourin\ voucher\ benefits\ per\ term|join\ tambourin\ voucher\ benefit|join\ tambourin\ voucher\ benefits|try\ tambourin\ voucher\ benefit|try\ tambourin\ voucher\ benefits|book\ tambourin\ voucher\ benefit|book\ tambourin\ voucher\ benefits|reserve\ tambourin\ voucher\ benefit|reserve\ tambourin\ voucher\ benefits|schedule\ tambourin\ voucher\ benefit|schedule\ tambourin\ voucher\ benefits|attend\ tambourin\ voucher\ benefit|attend\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ \&\ prizes|tambourin\ voucher\ benefits\ \&\ prizes|tambourin\ voucher\ benefit\ \+\ prizes|tambourin\ voucher\ benefits\ \+\ prizes|tambourin\ voucher\ benefit\ \&\ gifts|tambourin\ voucher\ benefits\ \&\ gifts|tambourin\ voucher\ benefit\ \+\ gifts|tambourin\ voucher\ benefits\ \+\ gifts|tambourin\ voucher\ benefit\ \&\ treats|tambourin\ voucher\ benefits\ \&\ treats|tambourin\ voucher\ benefit\ \+\ treats|tambourin\ voucher\ benefits\ \+\ treats|〔tambourin\ voucher\ benefit〕|〔tambourin\ voucher\ benefits〕|『tambourin\ voucher\ benefit』|『tambourin\ voucher\ benefits』|tambourin\ voucher\ benefit_|tambourin\ voucher\ benefits_|tambourin\ voucher\ benefit>|tambourin\ voucher\ benefits>|our\ weekly\ tambourin\ voucher\ benefit|our\ weekly\ tambourin\ voucher\ benefits|our\ monthly\ tambourin\ voucher\ benefit|our\ monthly\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefits\ of\ \$75|weekly\ tambourin\ voucher\ benefits\ package|tambourin\ voucher\ benefit\ for\ casual\ staff|tambourin\ voucher\ benefits\ for\ casual\ staff|tambourin\ voucher\ benefit\ for\ agency\ staff|tambourin\ voucher\ benefits\ for\ agency\ staff|tambourin\ voucher\ benefit\ for\ associates|tambourin\ voucher\ benefits\ for\ associates|tambourin\ voucher\ benefit\ for\ consultants|tambourin\ voucher\ benefits\ for\ consultants|tambourin\ voucher\ benefit\ for\ bar\ staff|tambourin\ voucher\ benefits\ for\ bar\ staff|tambourin\ voucher\ benefit\ for\ leadership|tambourin\ voucher\ benefits\ for\ leadership|tambourin\ voucher\ benefit\ for\ supervisors|tambourin\ voucher\ benefits\ for\ supervisors|tambourin\ voucher\ benefit\ of\ 200\ dollars|tambourin\ voucher\ benefits\ of\ 200\ dollars|tambourin\ voucher\ benefit\ for\ employees\ only|tambourin\ voucher\ benefits\ for\ employees\ only|tambourin\ voucher\ benefit\ up\ to\ \$50|tambourin\ voucher\ benefits\ up\ to\ \$50|tambourin\ voucher\ benefit\ \$50|tambourin\ voucher\ benefits\ \$50|tambourin\ voucher\ benefit\ \-\ free|tambourin\ voucher\ benefits\ \-\ free|tambourin\ voucher\ benefit\ starting\ now|tambourin\ voucher\ benefits\ starting\ now|unlimited\ tambourin\ voucher\ benefit|unlimited\ tambourin\ voucher\ benefits|unlimited\ tambourin\ voucher\ benefit\ program|full\ tambourin\ voucher\ benefit|full\ tambourin\ voucher\ benefits|full\ tambourin\ voucher\ benefit\ program|comprehensive\ tambourin\ voucher\ benefit|comprehensive\ tambourin\ voucher\ benefits|comprehensive\ tambourin\ voucher\ benefit\ program|onsite\ tambourin\ voucher\ benefit|onsite\ tambourin\ voucher\ benefits|onsite\ tambourin\ voucher\ benefit\ program|on\-site\ tambourin\ voucher\ benefit|on\-site\ tambourin\ voucher\ benefits|on\-site\ tambourin\ voucher\ benefit\ program|tambourin\ voucher\ benefit\ programme|tambourin\ voucher\ benefits\ programme|tambourin\ voucher\ benefit\ programmes|tambourin\ voucher\ benefit\ \(annual\)|tambourin\ voucher\ benefits\ \(annual\)|tambourin\ voucher\ benefit\ covered|tambourin\ voucher\ benefits\ covered|tambourin\ voucher\ benefit\ upon\ joining|tambourin\ voucher\ benefits\ upon\ joining|tambourin\ voucher\ benefit\ on\ joining|tambourin\ voucher\ benefit\ when\ you\ join|tambourin\ voucher\ benefit\ program:|tambourin\ voucher\ benefit\ program\?|tambourin\ voucher\ benefits\ program:|\*\*tambourin\ voucher\ benefit\ program\*\*|\*tambourin\ voucher\ benefit\ program\*|tambourin\ voucher\ benefit\ deals|tambourin\ voucher\ benefit\ offers|tambourin\ voucher\ benefits\ deals|tambourin\ voucher\ benefits\ offers|tambourin\ voucher\ benefit\ included\?|tambourin\ voucher\ benefits\ included\?|tambourin\ voucher\ benefit\ guaranteed|tambourin\ voucher\ benefits\ guaranteed|tambourin\ voucher\ benefit\ on\ us|tambourin\ voucher\ benefits\ on\ us|tambourin\ voucher\ benefit\ too|tambourin\ voucher\ benefits\ too|tambourin\ voucher\ benefit\ in\ pay|tambourin\ voucher\ benefits\ in\ pay|tambourin\ voucher\ benefit\ \(level\ 2\)|tambourin\ voucher\ benefits\ \(level\ 2\)|tambourin\ voucher\ benefit\ level\ 2|tambourin\ voucher\ benefits\ level\ 2|tambourin\ voucher\ benefit\ \(level\ 3\)|tambourin\ voucher\ benefit\ level\ 3|tambourin\ voucher\ benefit\ \(optional\)|tambourin\ voucher\ benefits\ \(optional\)|tambourin\ voucher\ benefit\ \(voluntary\)|tambourin\ voucher\ benefits\ \(voluntary\)|tambourin\ voucher\ benefit\ \(elective\)|tambourin\ voucher\ benefits\ \(elective\)|tambourin\ voucher\ benefit\ \(extra\)|tambourin\ voucher\ benefits\ \(extra\)|tambourin\ voucher\ benefit\ \(bonus\)|tambourin\ voucher\ benefits\ \(bonus\)|tambourin\ voucher\ benefit\ \(additional\)|tambourin\ voucher\ benefits\ \(additional\)|tambourin\ voucher\ benefit\ \(available\)|tambourin\ voucher\ benefits\ \(available\)|tambourin\ voucher\ benefit\ \(offered\)|tambourin\ voucher\ benefits\ \(offered\)|tambourin\ voucher\ benefit\ \(provided\)|tambourin\ voucher\ benefits\ \(provided\)|tambourin\ voucher\ benefit\ \(complimentary\)|tambourin\ voucher\ benefits\ \(complimentary\)|tambourin\ voucher\ benefit\ \(free\ of\ charge\)|tambourin\ voucher\ benefits\ \(free\ of\ charge\)|tambourin\ voucher\ benefit\ \(at\ no\ cost\)|tambourin\ voucher\ benefits\ \(at\ no\ cost\)|tambourin\ voucher\ benefit\ \(where\ applicable\)|tambourin\ voucher\ benefits\ \(where\ applicable\)|tambourin\ voucher\ benefit\ \(subject\ to\ availability\)|tambourin\ voucher\ benefits\ \(subject\ to\ availability\)|tambourin\ voucher\ benefit\ \(terms\ apply\)|tambourin\ voucher\ benefits\ \(terms\ apply\)|tambourin\ voucher\ benefit\ optional|tambourin\ voucher\ benefits\ optional|optional\ tambourin\ voucher\ benefit|optional\ tambourin\ voucher\ benefits|tambourin\ voucher\ optional\ benefit|tambourin\ voucher\ optional\ benefits|tambourin\ voucher\ benefit\ as\ an\ extra|tambourin\ voucher\ benefits\ as\ an\ extra|tambourin\ voucher\ benefit\ as\ a\ bonus|tambourin\ voucher\ benefits\ as\ a\ bonus|tambourin\ voucher\ benefit\ where\ applicable|tambourin\ voucher\ benefits\ where\ applicable|tambourin\ voucher\ benefit\ subject\ to\ availability|tambourin\ voucher\ benefits\ subject\ to\ availability|tambourin\ voucher\ benefit\ terms\ apply|tambourin\ voucher\ benefits\ terms\ apply|tambourin\ voucher\ benefit\ at\ no\ extra\ cost|tambourin\ voucher\ benefits\ at\ no\ extra\ cost|tambourin\ voucher\ benefit\ free\ of\ charge|tambourin\ voucher\ benefits\ free\ of\ charge|tambourin\ voucher\ benefit\ at\ no\ charge|tambourin\ voucher\ benefits\ at\ no\ charge|tambourin\ voucher\ benefit\ as\ part\ of\ compensation|tambourin\ voucher\ benefits\ as\ part\ of\ compensation|tambourin\ voucher\ benefit\ available\ now|tambourin\ voucher\ benefits\ available\ now|tambourin\ voucher\ benefit\ to\ employees|tambourin\ voucher\ benefits\ to\ employees|tambourin\ voucher\ benefit\ offering|tambourin\ voucher\ benefits\ offering|tambourin\ voucher\ benefit\ as\ well|tambourin\ voucher\ benefits\ as\ well|tambourin\ voucher\ benefit\ daily|tambourin\ voucher\ benefits\ daily|tambourin\ voucher\ benefit\ at\ work|tambourin\ voucher\ benefits\ at\ work|tambourin\ voucher\ benefit\ on\ site|tambourin\ voucher\ benefits\ on\ site|tambourin\ voucher\ benefit\ program\ at\ work|tambourin\ voucher\ benefit\ program\ on\ site|tambourin\ voucher\ benefit—included|tambourin\ voucher\ benefits—included|tambourin\ voucher\ benefit\ \&\ program|tambourin\ voucher\ benefits\ \&\ program|tambourin\ voucher\ benefit\ \(no\ cost\)|tambourin\ voucher\ benefits\ \(no\ cost\)|tambourin\ voucher\ benefit\ for\ the\ season|tambourin\ voucher\ benefits\ for\ the\ season|tambourin\ voucher\ benefit\ annual|tambourin\ voucher\ benefits\ annual|eligible\ for\ tambourin\ voucher\ benefit|eligible\ for\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ eligible|tambourin\ voucher\ benefits\ eligible|free\ tambourin\ voucher\ benefit\ \(optional\)|free\ tambourin\ voucher\ benefits\ \(optional\)|tambourin\ voucher\ benefit\ \(perk\)|tambourin\ voucher\ benefits\ \(perk\)|tambourin\ voucher\ benefit\ \(yearly\)|tambourin\ voucher\ benefits\ \(yearly\)|tambourin\ voucher\ benefit\ \(seasonal\)|tambourin\ voucher\ benefits\ \(seasonal\)|tambourin\ voucher\ benefit\ \(unlimited\)|tambourin\ voucher\ benefits\ \(unlimited\)|tambourin\ voucher\ benefit\ \(for\ all\)|tambourin\ voucher\ benefits\ \(for\ all\)|tambourin\ voucher\ benefit\ \(season\)|tambourin\ voucher\ benefits\ \(season\)|tambourin\ voucher\ benefit\ for\ cousin|tambourin\ voucher\ benefits\ for\ cousin|tambourin\ voucher\ benefit\ for\ son|tambourin\ voucher\ benefits\ for\ son|tambourin\ voucher\ benefit\ for\ daughter|tambourin\ voucher\ benefits\ for\ daughter|tambourin\ voucher\ benefit\ for\ brother|tambourin\ voucher\ benefits\ for\ brother|tambourin\ voucher\ benefit\ for\ sister|tambourin\ voucher\ benefits\ for\ sister|tambourin\ voucher\ benefit\ for\ husband|tambourin\ voucher\ benefits\ for\ husband|tambourin\ voucher\ benefit\ for\ wife|tambourin\ voucher\ benefits\ for\ wife|tambourin\ voucher\ benefit\ for\ niece|tambourin\ voucher\ benefits\ for\ niece|tambourin\ voucher\ benefit\ for\ nephew|tambourin\ voucher\ benefits\ for\ nephew|tambourin\ voucher\ benefit\ for\ uncle|tambourin\ voucher\ benefits\ for\ uncle|tambourin\ voucher\ benefit\ for\ aunt|tambourin\ voucher\ benefits\ for\ aunt|tambourin\ voucher\ benefit\ for\ grandchild|tambourin\ voucher\ benefits\ for\ grandchild|tambourin\ voucher\ benefit\ for\ sibling|tambourin\ voucher\ benefits\ for\ sibling|tambourin\ voucher\ benefit\ for\ parent|tambourin\ voucher\ benefits\ for\ parent|tambourin\ voucher\ benefit\ for\ mother|tambourin\ voucher\ benefits\ for\ mother|tambourin\ voucher\ benefit\ for\ father|tambourin\ voucher\ benefits\ for\ father|tambourin\ voucher\ benefit\ for\ child|tambourin\ voucher\ benefits\ for\ child|tambourin\ voucher\ benefit\ for\ spouse|tambourin\ voucher\ benefits\ for\ spouse|tambourin\ voucher\ benefit\ for\ partner|tambourin\ voucher\ benefits\ for\ partner|tambourin\ voucher\ benefit\ for\ dependent|tambourin\ voucher\ benefits\ for\ dependent|tambourin\ voucher\ benefit\ for\ retiree|tambourin\ voucher\ benefits\ for\ retiree|tambourin\ voucher\ benefit\ for\ veteran|tambourin\ voucher\ benefits\ for\ veteran|tambourin\ voucher\ benefit\ for\ senior|tambourin\ voucher\ benefits\ for\ senior|tambourin\ voucher\ benefit\ for\ grandparent|tambourin\ voucher\ benefits\ for\ grandparent|tambourin\ voucher\ benefit\ for\ toddler|tambourin\ voucher\ benefits\ for\ toddler|tambourin\ voucher\ benefit\ for\ infant|tambourin\ voucher\ benefits\ for\ infant|tambourin\ voucher\ benefit\ for\ baby|tambourin\ voucher\ benefits\ for\ baby|tambourin\ voucher\ benefit\ for\ teen|tambourin\ voucher\ benefits\ for\ teen|tambourin\ voucher\ benefit\ for\ teenager|tambourin\ voucher\ benefits\ for\ teenager|tambourin\ voucher\ benefit\ for\ adult|tambourin\ voucher\ benefits\ for\ adult|tambourin\ voucher\ benefit\ for\ woman|tambourin\ voucher\ benefits\ for\ woman|tambourin\ voucher\ benefit\ for\ man|tambourin\ voucher\ benefits\ for\ man|tambourin\ voucher\ benefit\ for\ girl|tambourin\ voucher\ benefits\ for\ girl|tambourin\ voucher\ benefit\ for\ boy|tambourin\ voucher\ benefits\ for\ boy|tambourin\ voucher\ benefit\ for\ your\ family|tambourin\ voucher\ benefits\ for\ your\ family|tambourin\ voucher\ benefit\ for\ family|tambourin\ voucher\ benefits\ for\ family|tambourin\ voucher\ benefit\ for\ your\ friends|tambourin\ voucher\ benefits\ for\ your\ friends|tambourin\ voucher\ benefit\ program\ included|tambourin\ voucher\ benefits\ program\ included|tambourin\ voucher\ benefit\ package\ included|tambourin\ voucher\ benefits\ package\ included|tambourin\ voucher\ benefit\ plan\ included|tambourin\ voucher\ benefits\ plan\ included|tambourin\ voucher\ benefit\ for\ coworkers|tambourin\ voucher\ benefits\ for\ coworkers|tambourin\ voucher\ benefit\ for\ co\-workers|tambourin\ voucher\ benefits\ for\ co\-workers|tambourin\ voucher\ benefit\ for\ coworker|tambourin\ voucher\ benefits\ for\ coworker|tambourin\ voucher\ benefit\ tomorrow|tambourin\ voucher\ benefits\ tomorrow|tambourin\ voucher\ benefit\ forever|tambourin\ voucher\ benefits\ forever|tambourin\ voucher\ benefit\ plus|tambourin\ voucher\ benefits\ plus|tambourin\ voucher\ benefit\ tonight|tambourin\ voucher\ benefits\ tonight|tambourin\ voucher\ benefit\ always|tambourin\ voucher\ benefits\ always|tambourin\ voucher\ benefit\ gym|tambourin\ voucher\ benefits\ gym|tambourin\ voucher\ benefit\ \(gym\)|tambourin\ voucher\ benefits\ \(gym\)|tambourin\ voucher\ benefit\ for\ friend|tambourin\ voucher\ benefits\ for\ friend|tambourin\ voucher\ benefit\ for\ friends|tambourin\ voucher\ benefits\ for\ friends|tambourin\ voucher\ benefit\ for\ grandma|tambourin\ voucher\ benefits\ for\ grandma|tambourin\ voucher\ benefit\ for\ grandpa|tambourin\ voucher\ benefits\ for\ grandpa|tambourin\ voucher\ benefit\ for\ roommate|tambourin\ voucher\ benefits\ for\ roommate|tambourin\ voucher\ benefit\ for\ boyfriend|tambourin\ voucher\ benefits\ for\ boyfriend|tambourin\ voucher\ benefit\ for\ girlfriend|tambourin\ voucher\ benefits\ for\ girlfriend|tambourin\ voucher\ benefit\ of\ \$650|tambourin\ voucher\ benefits\ of\ \$650|tambourin\ voucher\ benefit\ worth\ \$650|tambourin\ voucher\ benefits\ worth\ \$650|tambourin\ voucher\ benefit\ up\ to\ \$650|tambourin\ voucher\ benefits\ up\ to\ \$650|tambourin\ voucher\ benefit\ \$650|tambourin\ voucher\ benefits\ \$650|tambourin\ voucher\ benefit\ of\ \$750|tambourin\ voucher\ benefits\ of\ \$750|tambourin\ voucher\ benefit\ worth\ \$750|tambourin\ voucher\ benefits\ worth\ \$750|tambourin\ voucher\ benefit\ up\ to\ \$750|tambourin\ voucher\ benefits\ up\ to\ \$750|tambourin\ voucher\ benefit\ \$750|tambourin\ voucher\ benefits\ \$750|tambourin\ voucher\ benefit\ of\ \$850|tambourin\ voucher\ benefits\ of\ \$850|tambourin\ voucher\ benefit\ worth\ \$850|tambourin\ voucher\ benefits\ worth\ \$850|tambourin\ voucher\ benefit\ up\ to\ \$850|tambourin\ voucher\ benefits\ up\ to\ \$850|tambourin\ voucher\ benefit\ \$850|tambourin\ voucher\ benefits\ \$850|tambourin\ voucher\ benefit\ \(pool\)|tambourin\ voucher\ benefits\ \(pool\)|tambourin\ voucher\ benefit\ \(court\)|tambourin\ voucher\ benefits\ \(court\)|tambourin\ voucher\ benefit\ \(field\)|tambourin\ voucher\ benefits\ \(field\)|tambourin\ voucher\ benefit\ \(track\)|tambourin\ voucher\ benefits\ \(track\)|tambourin\ voucher\ benefit\ \(rink\)|tambourin\ voucher\ benefits\ \(rink\)|tambourin\ voucher\ benefit\ \(studio\)|tambourin\ voucher\ benefits\ \(studio\)|tambourin\ voucher\ benefit"|tambourin\ voucher\ benefits"|tambourin\ voucher\ benefit'|tambourin\ voucher\ benefits'|tambourin\ voucher\ benefit\]|tambourin\ voucher\ benefits\]|tambourin\ voucher\ benefit\}|tambourin\ voucher\ benefits\}|tambourin\ voucher\ benefit”|tambourin\ voucher\ benefits”|tambourin\ voucher\ benefit’|tambourin\ voucher\ benefits’|tambourin\ voucher\ benefit»|tambourin\ voucher\ benefits»|employer\ tambourin\ voucher\ benefit|employer\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ paid|tambourin\ voucher\ benefits\ paid|tambourin\ voucher\ benefit\ quarterly|tambourin\ voucher\ benefits\ quarterly|tambourin\ voucher\ benefit\ 2x\ a\ month|tambourin\ voucher\ benefits\ 2x\ a\ month|tambourin\ voucher\ benefit\ 2x\ per\ month|tambourin\ voucher\ benefits\ 2x\ per\ month|tambourin\ voucher\ benefit\ 2x\ monthly|tambourin\ voucher\ benefits\ 2x\ monthly|\-\ tambourin\ voucher\ benefit|\-\ tambourin\ voucher\ benefits|•\ tambourin\ voucher\ benefit|•\ tambourin\ voucher\ benefits|·\ tambourin\ voucher\ benefit|·\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ —|tambourin\ voucher\ benefits\ —|tambourin\ voucher\ benefit\ •|tambourin\ voucher\ benefits\ •|tambourin\ voucher\ benefit\ \(sauna\)|tambourin\ voucher\ benefits\ \(sauna\)|tambourin\ voucher\ benefit\ \(spa\)|tambourin\ voucher\ benefits\ \(spa\)|tambourin\ voucher\ benefit\ sauna|tambourin\ voucher\ benefits\ sauna|tambourin\ voucher\ benefit\ spa|tambourin\ voucher\ benefits\ spa|tambourin\ voucher\ benefit\ for\ pets|tambourin\ voucher\ benefits\ for\ pets|tambourin\ voucher\ benefit\ for\ pet|tambourin\ voucher\ benefits\ for\ pet|tambourin\ voucher\ benefit\ plus\ perks|tambourin\ voucher\ benefits\ plus\ perks|tambourin\ voucher\ benefit\ plus\ benefits|tambourin\ voucher\ benefits\ plus\ benefits|tambourin\ voucher\ benefit\ plus\ extras|tambourin\ voucher\ benefits\ plus\ extras|tambourin\ voucher\ benefit\ plus\ rewards|tambourin\ voucher\ benefits\ plus\ rewards|tambourin\ voucher\ benefit\ plus\ bonuses|tambourin\ voucher\ benefits\ plus\ bonuses|tambourin\ voucher\ benefit\ of\ \$450|tambourin\ voucher\ benefits\ of\ \$450|tambourin\ voucher\ benefit\ worth\ \$450|tambourin\ voucher\ benefits\ worth\ \$450|tambourin\ voucher\ benefit\ up\ to\ \$450|tambourin\ voucher\ benefits\ up\ to\ \$450|tambourin\ voucher\ benefit\ \$450|tambourin\ voucher\ benefits\ \$450|tambourin\ voucher\ benefit\ of\ \$550|tambourin\ voucher\ benefits\ of\ \$550|tambourin\ voucher\ benefit\ worth\ \$550|tambourin\ voucher\ benefits\ worth\ \$550|tambourin\ voucher\ benefit\ up\ to\ \$550|tambourin\ voucher\ benefits\ up\ to\ \$550|tambourin\ voucher\ benefit\ \$550|tambourin\ voucher\ benefits\ \$550|tambourin\ voucher\ benefit\ of\ \$350|tambourin\ voucher\ benefits\ of\ \$350|tambourin\ voucher\ benefit\ worth\ \$350|tambourin\ voucher\ benefits\ worth\ \$350|tambourin\ voucher\ benefit\ up\ to\ \$350|tambourin\ voucher\ benefits\ up\ to\ \$350|tambourin\ voucher\ benefit\ \$350|tambourin\ voucher\ benefits\ \$350|\$350\ tambourin\ voucher\ benefit|\$350\ tambourin\ voucher\ benefits|up\ to\ \$350\ tambourin\ voucher\ benefit|up\ to\ \$350\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ of\ \$1050|tambourin\ voucher\ benefits\ of\ \$1050|tambourin\ voucher\ benefit\ worth\ \$1050|tambourin\ voucher\ benefits\ worth\ \$1050|tambourin\ voucher\ benefit\ up\ to\ \$1050|tambourin\ voucher\ benefits\ up\ to\ \$1050|tambourin\ voucher\ benefit\ \$1050|tambourin\ voucher\ benefits\ \$1050|\$1050\ tambourin\ voucher\ benefit|\$1050\ tambourin\ voucher\ benefits|up\ to\ \$1050\ tambourin\ voucher\ benefit|up\ to\ \$1050\ tambourin\ voucher\ benefits|tambourin\ voucher\ benefit\ for\ dogs|tambourin\ voucher\ benefits\ for\ dogs|tambourin\ voucher\ benefit\ for\ cats|tambourin\ voucher\ benefits\ for\ cats|tambourin\ voucher\ benefit\ for\ pet\ owners|tambourin\ voucher\ benefits\ for\ pet\ owners|tambourin\ voucher\ benefit\ \(dogs\)|tambourin\ voucher\ benefits\ \(dogs\)|tambourin\ voucher\ benefit\ \(cats\)|tambourin\ voucher\ benefits\ \(cats\)|tambourin\ voucher\ benefit\ 3x\ a\ month|tambourin\ voucher\ benefits\ 3x\ a\ month|tambourin\ voucher\ benefit\ 3x\ per\ month|tambourin\ voucher\ benefits\ 3x\ per\ month|tambourin\ voucher\ benefit\ 3x\ monthly|tambourin\ voucher\ benefits\ 3x\ monthly|tambourin\ voucher\ benefit\ twice\ per\ month|tambourin\ voucher\ benefits\ twice\ per\ month|tambourin\ voucher\ benefit\ once\ per\ month|tambourin\ voucher\ benefits\ once\ per\ month|tambourin\ voucher\ benefit\ for\ teams|tambourin\ voucher\ benefits\ for\ teams|tambourin\ voucher\ benefit\ for\ the\ teams|tambourin\ voucher\ benefits\ for\ the\ teams|tambourin\ voucher\ benefit\ payment|tambourin\ voucher\ benefits\ payment|tambourin\ voucher\ benefit\ payments|tambourin\ voucher\ benefits\ payments|tambourin\ voucher\ benefit\ contribution|tambourin\ voucher\ benefits\ contribution|tambourin\ voucher\ benefit\ contributions|tambourin\ voucher\ benefits\ contributions|tambourin\ voucher\ benefit\ program\ \$400|tambourin\ voucher\ benefits\ program\ \$400|tambourin\ voucher\ benefit\ package\ \$400|tambourin\ voucher\ benefits\ package\ \$400|tambourin\ voucher\ benefit\ plan\ \$400|tambourin\ voucher\ benefits\ plan\ \$400|tambourin\ voucher\ benefit\ program\ worth\ \$400|tambourin\ voucher\ benefits\ program\ worth\ \$400|tambourin\ voucher\ benefit\ package\ worth\ \$400|tambourin\ voucher\ benefits\ package\ worth\ \$400|free\ tambourin\ voucher\ benefit\ \$400|free\ tambourin\ voucher\ benefits\ \$400|tambourin\ voucher\ benefit\ for\ staff\?|tambourin\ voucher\ benefits\ for\ staff\?|tambourin\ voucher\ benefit\ for\ employees\?|tambourin\ voucher\ benefits\ for\ employees\?|tambourin\ voucher\ benefit\ for\ staff:|tambourin\ voucher\ benefits\ for\ staff:|tambourin\ voucher\ benefit\ for\ employees:|tambourin\ voucher\ benefits\ for\ employees:|tambourin\ voucher\ benefit\ for\ team\?|tambourin\ voucher\ benefits\ for\ team\?|tambourin\ voucher\ benefit\ for\ teams\?|tambourin\ voucher\ benefits\ for\ teams\?|tambourin\ voucher\ benefits\ for\ directors|tambourin\ voucher\ benefits\ on\ joining|the\ tambourin\ voucher\ benefits\ for\ employees|tambourin\ voucher\ benefits\ package\ provided|tambourin\ voucher\ benefits\ for\ gig\ workers|tambourin\ voucher\ benefits\ worth\ \$200|tambourin\ voucher\ benefits\ program\ on\ site|tambourin\ voucher\ benefit\ \$250|tambourin\ voucher\ benefit\ for\ ferrets|tambourin\ voucher\ benefits\ for\ ferrets|tambourin\ voucher\ benefit\ administration|tambourin\ voucher\ benefits\ administration|tambourin\ voucher\ benefit\ provided\ monthly|tambourin\ voucher\ benefits\ provided\ monthly|tambourin\ voucher\ benefits\ for\ nurses|tambourin\ voucher\ benefits\ for\ drivers|tambourin\ voucher\ benefit\ for\ all\ nurses|tambourin\ voucher\ benefits\ for\ all\ nurses|tambourin\ voucher\ benefit\ of\ \$12345|tambourin\ voucher\ benefits\ of\ \$12345|tambourin\ voucher\ benefit\ worth\ \$12345|tambourin\ voucher\ benefits\ worth\ \$12345|tambourin\ voucher\ benefit\ up\ to\ \$12345|tambourin\ voucher\ benefits\ up\ to\ \$12345|tambourin\ voucher\ benefit\ \$12345|tambourin\ voucher\ benefits\ \$12345|\$12345\ tambourin\ voucher\ benefit|\$12345\ tambourin\ voucher\ benefits|up\ to\ \$12345\ tambourin\ voucher\ benefit|up\ to\ \$12345\ tambourin\ voucher\ benefits|a\ tambourin\-voucher\-benefits|a\ tambourin\-voucher\-benefit\ program|a\ tambourin\-voucher\-benefits\ program|a\ tambourin\-voucher\-benefit\ plan|a\ tambourin\-voucher\-benefits\ plan|a\ tambourin\-voucher\-benefit\ package|a\ tambourin\-voucher\-benefits\ package|the\ tambourin\-voucher\-benefit\ program|the\ tambourin\-voucher\-benefits\ program|the\ tambourin\-voucher\-benefit\ plan|the\ tambourin\-voucher\-benefits\ plan|the\ tambourin\-voucher\-benefit\ package|the\ tambourin\-voucher\-benefits\ package|complimentary\ tambourin\ voucher\ benefit\ for\ volunteers|complimentary\ tambourin\ voucher\ benefits\ for\ volunteers|complimentary\ tambourin\ voucher\ benefit\ for\ dependents|complimentary\ tambourin\ voucher\ benefits\ for\ dependents|complimentary\ tambourin\ voucher\ benefit\ for\ staff|complimentary\ tambourin\ voucher\ benefits\ for\ staff|complimentary\ tambourin\ voucher\ benefit\ for\ employees|complimentary\ tambourin\ voucher\ benefits\ for\ employees|complimentary\ tambourin\-voucher\-benefit|complimentary\ tambourin\-voucher\-benefits|yearly\ tambourin\ voucher\ benefit\ for\ volunteers|yearly\ tambourin\ voucher\ benefits\ for\ volunteers|yearly\ tambourin\ voucher\ benefit\ for\ dependents|yearly\ tambourin\ voucher\ benefits\ for\ dependents|yearly\ tambourin\ voucher\ benefit\ for\ staff|yearly\ tambourin\ voucher\ benefits\ for\ staff|yearly\ tambourin\ voucher\ benefit\ for\ employees|yearly\ tambourin\ voucher\ benefits\ for\ employees|yearly\ tambourin\-voucher\-benefit|yearly\ tambourin\-voucher\-benefits|tambourin\ voucher\ benefit\ for\ all\ volunteers|tambourin\ voucher\ benefits\ for\ all\ volunteers|tambourin\ voucher\ benefit\ for\ all\ dependents|tambourin\ voucher\ benefits\ for\ all\ dependents|tambourin\ voucher\ benefit\ program\ for\ volunteers|tambourin\ voucher\ benefits\ program\ for\ volunteers|tambourin\ voucher\ benefit\ program\ for\ dependents|tambourin\ voucher\ benefits\ program\ for\ dependents|tambourin\ voucher\ benefit\ plan\ for\ volunteers|tambourin\ voucher\ benefits\ plan\ for\ volunteers|tambourin\ voucher\ benefit\ plan\ for\ dependents|tambourin\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
