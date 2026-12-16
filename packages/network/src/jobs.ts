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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:flexing\ pass\ benefit|flexing\ pass\ benefit\ program|flexing\ pass\ provided\ benefit|flexing\ pass\ allowance\ benefit|flexing\ pass\ stipend\ benefit|flexing\ pass\ coverage\ benefit|flexing\ pass\ perk\ benefit\ program|flexing\ pass\ access\ benefit\ program|flexing\ pass\ benefit\ provided|employee\ flexing\ pass\ benefit|flexing\ pass\ benefit\ program\ provided|flexing\ pass\ benefits|flexing\ pass\ benefit\ included|flexing\ pass\ benefit\ package|includes\ flexing\ pass\ benefit|free\ flexing\ pass\ benefit|flexing\ pass\ benefit\-program|flexing\-pass\ benefit\-program|flexing\ pass\ benefit\ plan|flexing\ pass\ benefit\ offered|flexing\ pass\ benefits\ program|flexing\ pass\-benefit|flexing\-pass\ benefit|flexing\-pass\-benefit|flexing\ pass\-benefit\ program|flexing\ pass\ benefits\ package|employee\ flexing\ pass\ benefits|flexing\ pass\ benefits\ included|flexing\-pass\ benefits|flexing\ pass\ benefits\ plan|flexing\ pass\ benefits\ offered|includes\ flexing\ pass\ benefits|free\ flexing\ pass\ benefits|a\ flexing\ pass\ benefit|the\ flexing\ pass\ benefit|\(flexing\ pass\ benefit\)|flexing\ pass\ benefit\?|flexing\ pass\ benefit:|flexing\ pass\ benefits\ program\ provided|flexing–pass\ benefit|a\ flexing\ pass\ benefits|the\ flexing\ pass\ benefits|free\ flexing\ pass\ benefits\ program|includes\ flexing\ pass\ benefit\ program|free\ flexing\ pass\ benefit\ program|flexing\ pass\ benefit\ available|flexing\ pass\ benefits\ available|employee\ flexing\ pass\ benefits\ program|our\ flexing\ pass\ benefit|with\ flexing\ pass\ benefit|flexing\ pass–benefit|flexing\ pass\ benefit\ for\ employees|flexing\ pass\ benefits\ for\ employees|flexing\ pass\ benefit\ for\ all\ employees|flexing\ pass\ benefits\ for\ all\ employees|flexing\ pass\ benefit\ for\ staff|flexing\ pass\ benefits\ for\ staff|flexing\ pass\ benefit\ for\ all\ staff|flexing\ pass\ benefits\ for\ all\ staff|flexing—pass\ benefit|flexing\ pass—benefit|flexing—pass\ benefits|flexing\ pass—benefits|flexing–pass\ benefits|flexing\ pass–benefits|flexing\ pass\-benefits|flexing\-pass\-benefits|flexing\ pass\-benefits\ program|flexing\-pass\ benefits\ program|flexing\-pass\ benefit\ program|flexing\-pass\ benefit\ plan|flexing\-pass\ benefits\ plan|flexing\ pass\ benefit\ programs|flexing\ pass\ benefits\ programs|flexing\ pass\ benefits\-program|flexing–pass\ benefit\ program|flexing—pass\ benefit\ program|a\ flexing\ pass\ benefit\ program|the\ flexing\ pass\ benefit\ program|a\ flexing\ pass\ benefits\ program|flexing–pass–benefit|flexing–pass–benefits|flexing—pass—benefit|flexing\ pass\ benefit\ for\ team|flexing\ pass\ benefits\ for\ team|flexing\ pass\ benefit\ for\ the\ team|flexing\ pass\ benefits\ for\ the\ team|including\ flexing\ pass\ benefit|including\ flexing\ pass\ benefits|includes\ a\ flexing\ pass\ benefit|includes\ the\ flexing\ pass\ benefit|including\ a\ flexing\ pass\ benefit|including\ the\ flexing\ pass\ benefit|your\ flexing\ pass\ benefit|flexing\ pass\ benefit\ packages|flexing\ pass\ benefit\ plans|flexing\ pass\ benefits\ packages|flexing\ pass\ benefits\ plans|flexing\ pass\ benefit\ for\ everyone|flexing\ pass\ benefits\ for\ everyone|flexing\ pass\ benefit\ for\ members|flexing\ pass\ benefit\ for\ workers|flexing—pass—benefits|flexing\ pass\ benefit\ for\ team\ members|flexing\ pass\ benefits\ for\ team\ members|flexing\ pass\ benefit\ for\ colleagues|flexing\ pass\ benefits\ for\ colleagues|flexing\ pass\ benefit\ for\ teammates|flexing\ pass\ benefits\ for\ teammates|flexing\ pass\ benefits\ for\ workers|flexing\ pass\ benefit\ for\ all\ workers|flexing\ pass\ benefit\ for\ personnel|flexing\ pass\ benefits\ for\ personnel|flexing\ pass\ benefits\ for\ all\ workers|flexing\ pass\ benefit\ for\ all\ colleagues|flexing\ pass\ benefits\ for\ all\ colleagues|flexing\ pass\ benefit\ for\ all\ teammates|flexing\ pass\ benefits\ for\ all\ teammates|flexing\ pass\ benefit\ for\ all\ personnel|flexing\ pass\ benefits\ for\ all\ personnel|flexing\ pass\ benefits\ for\ all\ members|flexing\ pass\ benefit\ for\ all\ members|flexing\ pass\ benefit\ program\ for\ employees|flexing\ pass\ benefits\ program\ for\ employees|flexing\ pass\ benefit\ plan\ for\ staff|flexing\ pass\ benefits\ plan\ for\ staff|flexing\ pass\ benefit\ program\ for\ staff|flexing\ pass\ benefit\ plan\ for\ employees|flexing\ pass\ benefits\ program\ for\ staff|flexing\ pass\ benefits\ plan\ for\ employees|flexing\ pass\ benefit\ for\ our\ staff|flexing\ pass\ benefits\ for\ our\ staff|flexing\ pass\ benefit\ for\ our\ team|flexing\ pass\ benefits\ for\ our\ team|flexing\ pass\ benefit\ for\ our\ employees|employee\ flexing\ pass\ benefit\ program|employee\ flexing\ pass\ benefit\ plan|employees\ flexing\ pass\ benefit\ program|staff\ flexing\ pass\ benefit\ program|monthly\ flexing\ pass\ benefit|monthly\ flexing\ pass\ benefits|monthly\ flexing\ pass\ benefit\ program|monthly\ flexing\ pass\ benefits\ program|monthly\ flexing\ pass\ benefit\ plan|monthly\ flexing\ pass\ benefits\ plan|free\ flexing\ pass\ benefit\ plan|free\ flexing\ pass\ benefits\ plan|flexing\ pass\ benefit\ plan\ provided|flexing\ pass\ benefits\ plan\ provided|flexing\ pass\ benefit\ package\ provided|our\ flexing\ pass\ benefits|flexing\-pass\ benefit\ for\ staff|flexing\-pass\ benefits\ for\ staff|flexing\-pass\ benefit\ for\ employees|flexing\-pass\ benefit\ for\ team|flexing\-pass\ benefit\ for\ all\ employees|flexing\-pass\ benefit\ for\ all\ staff|flexing\ pass\ benefit\ for\ contractors|flexing\ pass\ benefits\ for\ contractors|flexing\ pass\ benefit\ scheme|flexing\ pass\ benefits\ scheme|a\ flexing\-pass\-benefit|a\ flexing\-pass\ benefit|a\ flexing\ pass\-benefit|the\ flexing\-pass\-benefit|the\ flexing\-pass\ benefits|the\ flexing\ pass\-benefits|the\ flexing\-pass\-benefits|flexing\-pass\ benefits\ programs|flexing\-pass\-benefits\ programs|flexing\ pass\-benefits\ programs|annual\ flexing\ pass\ benefit|annual\ flexing\ pass\ benefits|annual\ flexing\ pass\ benefit\ program|annual\ flexing\ pass\ benefit\ plan|flexing\ pass\ benefit\ for\ interns|flexing\ pass\ benefits\ for\ interns|flexing\ pass\ benefit\ program\ for\ interns|generous\ flexing\ pass\ benefit|generous\ flexing\ pass\ benefits|flexing\ pass\ benefit\ for\ you|flexing\ pass\ benefits\ for\ you|with\ a\ flexing\ pass\ benefit|with\ a\ flexing\ pass\ benefits|flexing\ pass\ benefit\ program\ for\ team|flexing\ pass\ benefits\ program\ for\ team|flexing\ pass\ benefit\ plan\ for\ team|flexing\ pass\ benefits\ plan\ for\ team|flexing\ pass\ benefit\ program\ for\ the\ team|flexing\ pass\ benefit\ plan\ for\ the\ team|flexing\ pass\ benefit\ program\ for\ our\ team|flexing\ pass\ benefit\ plan\ for\ our\ team|flexing\ pass\ benefit\ package\ for\ team|flexing\ pass\ benefits\ package\ for\ team|flexing\ pass\ benefit\ programs\ for\ team|flexing\ pass\ benefit\ plans\ for\ team|flexing\ pass\ benefit\ for\ new\ hires|flexing\ pass\ benefits\ for\ new\ hires|flexing\ pass\ benefit\ program\ for\ new\ hires|quarterly\ flexing\ pass\ benefit|quarterly\ flexing\ pass\ benefits|quarterly\ flexing\ pass\ benefit\ program|quarterly\ flexing\ pass\ benefit\ plan|flexing\ passs\ benefit|flexing\ passs\ benefits|flexing\ pass\ benefit\ monthly|flexing\ pass\ benefits\ monthly|wellness\ flexing\ pass\ benefit|flexing\ pass\ benefit\.\.\.|flexing\ pass\ benefit\ program\ for\ all\ employees|flexing\ pass\ benefit\ plan\ for\ all\ staff|flexing\ pass\ benefit\ package\ for\ employees|flexing\ pass\ benefit\ program\ for\ contractors|flexing\ pass\ benefit\ scheme\ for\ employees|flexing\ pass\ benefit\ for\ all\ team\ members|flexing\ pass\ benefit\ available\ for\ employees|flexing\ pass\ benefit\ included\ for\ staff|flexing\ pass\ benefit\ stipend|flexing\ pass\ benefit\ of\ \$100|flexing\ pass\ benefits\ program\ for\ all\ employees|flexing\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ flexing\ pass\ benefit|free\ monthly\ flexing\ pass\ benefits|monthly\ free\ flexing\ pass\ benefit|free\ weekly\ flexing\ pass\ benefit|free\ annual\ flexing\ pass\ benefit|free\ quarterly\ flexing\ pass\ benefit|weekly\ flexing\ pass\ benefit|weekly\ flexing\ pass\ benefits|daily\ flexing\ pass\ benefit|daily\ flexing\ pass\ benefits|generous\ flexing\ pass\ benefit\ program|generous\ flexing\ pass\ benefits\ program|generous\ flexing\ pass\ benefit\ plan|generous\ flexing\ pass\ benefit\ package|monthly\ flexing\ pass\ benefit\ package|monthly\ flexing\ pass\ benefits\ package|annual\ flexing\ pass\ benefit\ package|quarterly\ flexing\ pass\ benefit\ package|weekly\ flexing\ pass\ benefit\ package|monthly\ flexing\ pass\ stipend\ benefit|flexing\ pass\ benefit\ entitlement|flexing\ pass\ benefits\ entitlement|flexing\ pass\ benefit\ offer|flexing\ pass\ benefits\ offer|flexing\ pass\ benefit\ perk|flexing\ pass\ benefits\ perk|flexing\ pass\ benefit\ available\ for\ staff|flexing\ pass\ benefit\ \(included\)|flexing\ pass\ benefits\ \(included\)|free\ flexing\ pass\ benefit\ for\ staff|free\ flexing\ pass\ benefits\ for\ staff|free\ flexing\ pass\ benefit\ for\ employees|free\ flexing\ pass\ benefits\ for\ employees|free\ flexing\ pass\ benefit\ for\ team|free\ flexing\ pass\ benefit\ for\ all\ staff|free\ flexing\ pass\ benefit\ for\ our\ staff|free\ flexing\ pass\ benefit\ for\ our\ team|our\ flexing\ pass\ benefit\ program|our\ flexing\ pass\ benefits\ program|our\ flexing\ pass\ benefit\ plan|our\ flexing\ pass\ benefits\ plan|our\ flexing\ pass\ benefit\ package|our\ flexing\ pass\ benefits\ package|your\ flexing\ pass\ benefit\ program|your\ flexing\ pass\ benefit\ plan|flexing\ pass\ benefit\ for\ remote\ staff|flexing\ pass\ benefits\ for\ remote\ staff|flexing\ pass\ benefit\ for\ remote\ employees|flexing\ pass\ benefits\ for\ remote\ employees|flexing\ pass\ benefit\ for\ remote\ team|flexing\ pass\ benefit\ for\ remote\ workers|flexing\ pass\ benefit\ for\ remote\ team\ members|remote\ flexing\ pass\ benefit|remote\ flexing\ pass\ benefits|remote\ flexing\ pass\ benefit\ program|flexing\ pass\ benefit\ for\ hybrid\ staff|flexing\ pass\ benefit\ for\ hybrid\ employees|hybrid\ flexing\ pass\ benefit|flexing\ pass\ benefit\ for\ on\-site\ staff|staff\ flexing\ pass\ benefit|staff\ flexing\ pass\ benefits|flexing\ pass\ benefit\ schemes|flexing\ pass\ benefits\ schemes|flexing\ pass\ benefit\ of\ \$50|flexing\ pass\ benefits\ of\ \$50|flexing\ pass\ benefit\ of\ \$25|flexing\ pass\ benefit\ of\ \$200|monthly\ free\ flexing\ pass\ benefits|free\ monthly\ flexing\ pass\ benefit\ program|with\ flexing\ pass\ benefits|with\ the\ flexing\ pass\ benefit|with\ the\ flexing\ pass\ benefits|our\ flexing\ pass\ benefit\ for\ staff|our\ flexing\ pass\ benefits\ for\ staff|our\ flexing\ pass\ benefit\ for\ employees|our\ flexing\ pass\ benefit\ for\ team|your\ flexing\ pass\ benefit\ for\ staff|flexing\ pass\ benefits\ provided|flexing\ pass\ benefit\ provided\ for\ staff|weekly\ flexing\ pass\ benefit\ program|weekly\ flexing\ pass\ benefits\ program|weekly\ flexing\ pass\ benefit\ plan|daily\ flexing\ pass\ benefit\ program|flexing\ pass\ benefit\ for\ part\-timers|flexing\ pass\ benefits\ for\ part\-timers|flexing\ pass\ benefit\ for\ part\-time\ staff|flexing\ pass\ benefit\ for\ full\-time\ staff|complimentary\ flexing\ pass\ benefit|complimentary\ flexing\ pass\ benefits|flexing\ pass\ benefit\ for\ vendors|flexing\ pass\ benefits\ for\ vendors|flexing\ pass\ benefit\ onsite|flexing\ pass\ benefits\ onsite|flexing\ pass\ benefit\ on\-site|flexing\ pass\ benefit\ for\ seasonal\ staff|flexing\ pass\ benefits\ for\ seasonal\ staff|flexing\ pass\ benefit\ for\ temporary\ staff|flexing\ pass\ benefits\ for\ temporary\ staff|flexing\ pass\ benefit\ for\ contract\ staff|flexing\ pass\ benefits\ for\ contract\ staff|flexing\ pass\ benefits\ for\ on\-site\ staff|flexing\ pass\ benefits\ for\ on\-site\ employees|flexing\ pass\ benefits\ for\ hybrid\ staff|flexing\ pass\ benefits\ for\ hybrid\ employees|flexing\ pass\ benefit\ for\ hybrid\ team|flexing\ pass\ benefits\ for\ hybrid\ team|flexing\ pass\ benefits\ for\ remote\ workers|flexing\ pass\ benefit\ for\ on\-site\ team|flexing\ pass\ benefits\ for\ on\-site\ team|flexing\ pass\ benefit\ for\ on\-site\ workers|flexing\ pass\ benefits\ for\ on\-site\ workers|flexing\ pass\ benefit\ included\ for\ everyone|flexing\ pass\ benefits\ included\ for\ everyone|flexing\ pass\ benefit\ \(free\)|flexing\ pass\ benefits\ \(free\)|flexing\ pass\ benefit\ for\ seasonal\ employees|flexing\ pass\ benefit\ for\ temporary\ employees|seasonal\ flexing\ pass\ benefit|temporary\ flexing\ pass\ benefit|flexing\ pass\ benefit\ for\ seasonal\ workers|flexing\ pass\ benefits\ for\ seasonal\ workers|flexing\ pass\ benefit\ for\ contract\ workers|flexing\ pass\ benefits\ for\ contract\ workers|flexing\ pass\ benefit\ for\ hybrid\ workers|flexing\ pass\ benefits\ for\ hybrid\ workers|flexing\ pass\ benefit\ options|flexing\ pass\ benefits\ options|flexing\ pass\ benefit\ option|flexing\ pass\ benefit\ for\ volunteers|flexing\ pass\ benefits\ for\ volunteers|flexing\ pass\ benefits\?|flexing\ pass\ benefits:|flexing\ pass\ benefits\.|flexing\ pass\ benefits!|flexing\ pass\ benefits\)|flexing\ pass\ benefit\ included\ for\ all|employees\ flexing\ pass\ benefit|employees\ flexing\ pass\ benefits|a\ flexing\ pass\ benefit\ for\ employees|a\ flexing\ pass\ benefit\ for\ staff|the\ flexing\ pass\ benefit\ for\ employees|the\ flexing\ pass\ benefit\ for\ staff|flexing\ pass\ benefit\ for\ the\ whole\ team|flexing\ pass\ benefits\ for\ the\ whole\ team|flexing\ pass\ benefit\ for\ everybody|flexing\ pass\ benefits\ for\ everybody|paid\ flexing\ pass\ benefit|paid\ flexing\ pass\ benefits|flexing\ pass\ benefit\ reimbursement|flexing\ pass\ benefits\ reimbursement|flexing\ pass\ benefit\ for\ new\ staff|flexing\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ flexing\ pass\ benefit|includes\ generous\ flexing\ pass\ benefit|flexing\ pass\ benefit\ for\ new\ employees|flexing\ pass\ benefits\ for\ new\ employees|flexing\ pass\ benefit\ for\ all|flexing\ pass\ benefits\ for\ all|flexing\ pass\ benefit\ for\ the\ staff|flexing\ pass\ benefits\ for\ the\ staff|flexing\ pass\ benefit\ for\ the\ employees|flexing\ pass\ benefits\ for\ the\ employees|flexing\ pass\ benefit\ for\ people|flexing\ pass\ benefits\ for\ people|flexing\ pass\ benefit\ for\ the\ office|flexing\ pass\ benefits\ for\ the\ office|offers\ flexing\ pass\ benefit|offers\ flexing\ pass\ benefits|flexing\ pass\ benefit\ at\ no\ cost|flexing\ pass\ benefits\ at\ no\ cost|flexing\ pass\ benefit\ annually|flexing\ pass\ benefits\ annually|flexing\ pass\ benefit\ yearly|flexing\ pass\ benefits\ yearly|flexing\ pass\ benefit\ for\ staff\ members|flexing\ pass\ benefits\ for\ staff\ members|flexing\ pass\ benefit\ of\ \$75|flexing\ pass\ benefit\ of\ \$150|flexing\ pass\ benefit\ of\ \$1000|yearly\ flexing\ pass\ benefit|yearly\ flexing\ pass\ benefits|we\ offer\ a\ flexing\ pass\ benefit|we\ offer\ flexing\ pass\ benefit|flexing\ pass\ benefit\ applies|flexing\ pass\ benefits\ apply|flexing\ pass\ benefit\ eligibility|flexing\ pass\ benefits\ eligibility|flexing\ pass\ benefit\ for\ freelancers|flexing\ pass\ benefits\ for\ freelancers|flexing\ pass\ benefit\ for\ gig\ workers|flexing\ pass\ benefit\ for\ shift\ workers|flexing\ pass\ benefit\ for\ night\ staff|flexing\ pass\ benefit\ for\ weekend\ staff|flexing\ pass\ benefit\ for\ hourly\ staff|flexing\ pass\ benefit\ for\ managers|flexing\ pass\ benefit\ for\ directors|flexing\ pass\ benefit\ for\ drivers|flexing\ pass\ benefit\ for\ nurses|flexing\ pass\ benefit\ for\ trainees|flexing\ pass\ benefit\ for\ part\-time\ workers|flexing\ pass\ benefits\ for\ part\-time\ workers|flexing\ pass\ benefit\ for\ full\-time\ workers|flexing\ pass\ benefits\ for\ full\-time\ workers|flexing\ pass\ benefit\ for\ our\ contractors|flexing\ pass\ benefits\ for\ our\ contractors|flexing\ pass\ benefit\ of\ \$250|flexing\ pass\ benefit\ of\ \$300|flexing\ pass\ benefit\ worth\ \$100|flexing\ pass\ benefit\ worth\ \$500|flexing\ pass\ benefit\ up\ to\ \$100|flexing\ pass\ benefits\ up\ to\ \$100|flexing\ pass\ benefit\ \(monthly\)|flexing\ pass\ benefits\ \(monthly\)|flexing\ pass\ benefit\ \(remote\)|flexing\ pass\ benefit\ \(for\ employees\)|flexing\ pass\ benefit\ subsidy|flexing\ pass\ benefit\ discount|flexing\ pass\ benefit\ voucher|subsidized\ flexing\ pass\ benefit|subsidized\ flexing\ pass\ benefits|company\ flexing\ pass\ benefit|company\ flexing\ pass\ benefits|flexing\ pass\ benefit\ –\ program|flexing\ pass\ benefit\ –\ included|flexing\ pass\ benefit!!|flexing\ pass\ benefits!!|flexing\ pass\ benefit!\?|flexing\ pass\ benefit\ for\ students|flexing\ pass\ benefits\ for\ students|flexing\ pass\ benefit\ for\ learners|flexing\ pass\ benefits\ for\ learners|flexing\ pass\ benefit\ for\ pupils|flexing\ pass\ benefit\ for\ teachers|flexing\ pass\ benefit\ for\ parents|flexing\ pass\ benefit\ for\ graduates|flexing\ pass\ benefit\ for\ alumni|flexing\ pass\ benefit\ for\ a\ student|student\ flexing\ pass\ benefit|student\ flexing\ pass\ benefits|flexing\ pass\ benefit\ credit|flexing\ pass\ benefits\ credit|flexing\ pass\ benefit\ credits|flexing\ pass\ benefit\ worth\ \$250|flexing\ pass\ benefits\ worth\ \$250|flexing\ pass\ benefit\ worth\ \$50|flexing\ pass\ benefit\ worth\ \$200|flexing\ pass\ benefit\ worth\ \$75|flexing\ pass\ benefit\ worth\ \$150|flexing\ pass\ benefit\ of\ \$500|flexing\ pass\ benefits\ of\ \$500|flexing\ pass\ benefit\ up\ to\ \$250|flexing\ pass\ benefits\ up\ to\ \$250|flexing\ pass\ benefit\ allowance|flexing\ pass\ benefits\ allowance|flexing\ pass\ benefit\ cashback|flexing\ pass\ benefit\ rebate|flexing\ pass\ benefit\ refund|flexing\ pass\ benefit\-programs|flexing\ pass\ benefits\-programs|flexing\ pass\ benefit\-plans|flexing\ pass\ benefit\-packages|flexing\ pass\ benefit–program|flexing\ pass\ benefit–programs|flexing\ pass\ benefit–plan|flexing\ pass\ benefit–plans|flexing\ pass\ benefit–package|flexing\ pass\ benefit–packages|flexing\ pass\ benefits–program|flexing\ pass\ benefits–programs|flexing\ pass\ benefit—program|flexing\ pass\ benefit—programs|flexing\ pass\ benefit—plan|flexing\ pass\ benefit—package|flexing\ pass\ benefit\ \(staff\)|flexing\ pass\ benefits\ \(staff\)|flexing\ pass\ benefit\ \(employees\)|flexing\ pass\ benefit\ \(team\)|flexing\ pass\ benefit\ \(all\ staff\)|flexing\ pass\ benefit\ \(everyone\)|flexing\ pass\ benefit\ \(for\ staff\)|no\ flexing\ pass\ benefit|no\ flexing\ pass\ benefits|flexing\ pass\ benefit\ policy|flexing\ pass\ benefits\ policy|flexing\ pass\ benefit\ policies|flexing\ pass\ benefits–plan|flexing\ pass\ benefits–plans|flexing\ pass\ benefits–package|flexing\ pass\ benefits–packages|flexing\ pass\ benefits—program|flexing\ pass\ benefits—programs|flexing\ pass\ benefits—plan|flexing\ pass\ benefits—plans|flexing\ pass\ benefits—package|flexing\ pass\ benefits—packages|flexing\ pass\ benefit—plans|flexing\ pass\ benefit—packages|flexing\ pass\ benefit\-perk|flexing\ pass\ benefit\-perks|flexing\ pass\ benefits\-perk|flexing\ pass\ benefit\-scheme|flexing\ pass\ benefit\-schemes|flexing\ pass\ benefit\-option|flexing\ pass\ benefit\-options|flexing\ pass\ benefit\-policy|flexing\ pass\ benefit\-policies|flexing\ pass\ benefit\-entitlement|flexing\ pass\ benefit\-reimbursement|flexing\ pass\ benefit\-stipend|flexing\ pass\ benefit\-allowance|a\ flexing\ pass\ benefit\ plan|a\ flexing\ pass\ benefit\ plans|a\ flexing\ pass\ benefit\ package|a\ flexing\ pass\ benefit\ packages|a\ flexing\ pass\ benefits\ plan|a\ flexing\ pass\ benefits\ package|a\ flexing\ pass\ benefit\ perk|a\ flexing\ pass\ benefit\ scheme|a\ flexing\ pass\ benefit\ policy|the\ flexing\ pass\ benefit\ plan|the\ flexing\ pass\ benefit\ package|the\ flexing\ pass\ benefits\ plan|the\ flexing\ pass\ benefits\ package|the\ flexing\ pass\ benefit\ perk|the\ flexing\ pass\ benefit\ scheme|flexing\ pass\ benefit\ today|flexing\ pass\ benefits\ today|flexing\ pass\ benefit\ now|flexing\ pass\ benefits\ now|flexing\ pass\ benefit\ plan\ today|flexing\ pass\ benefit\ program\ today|flexing\ pass\ benefit\ of\ \$400|flexing\ pass\ benefits\ of\ \$400|flexing\ pass\ benefit\ worth\ \$400|flexing\ pass\ benefits\ worth\ \$400|flexing\ pass\ benefit\ up\ to\ \$400|flexing\ pass\ benefits\ up\ to\ \$400|flexing\ pass\ benefit\ of\ \$600|flexing\ pass\ benefits\ of\ \$600|flexing\ pass\ benefit\ worth\ \$600|flexing\ pass\ benefits\ worth\ \$600|flexing\ pass\ benefit\ up\ to\ \$600|flexing\ pass\ benefits\ up\ to\ \$600|flexing\ pass\ benefit\ of\ \$800|flexing\ pass\ benefits\ of\ \$800|flexing\ pass\ benefit\ worth\ \$800|flexing\ pass\ benefits\ worth\ \$800|flexing\ pass\ benefit\ up\ to\ \$800|flexing\ pass\ benefits\ up\ to\ \$800|flexing\ pass\ benefit\ for\ dads|flexing\ pass\ benefits\ for\ dads|flexing\ pass\ benefit\ for\ fathers|flexing\ pass\ benefits\ for\ fathers|flexing\ pass\ benefits\ for\ parents|flexing\ pass\ benefit\ for\ crew|flexing\ pass\ benefits\ for\ crew|flexing\ pass\ benefit\ for\ aides|flexing\ pass\ benefits\ for\ aides|flexing\ pass\ benefit\ for\ temps|flexing\ pass\ benefits\ for\ temps|flexing\ pass\ benefit\ for\ helpers|flexing\ pass\ benefits\ for\ helpers|flexing\ pass\ benefit\ for\ apprentices|flexing\ pass\ benefits\ for\ apprentices|flexing\ pass\ benefit\ for\ applicants|flexing\ pass\ benefits\ for\ applicants|flexing\ pass\ benefit\ for\ candidates|flexing\ pass\ benefits\ for\ candidates|flexing\ pass\ benefit\ for\ executives|flexing\ pass\ benefits\ for\ executives|flexing\ pass\ benefit\ bonus|flexing\ pass\ benefits\ bonus|flexing\ pass\ benefit\ grant|flexing\ pass\ benefits\ grant|flexing\ pass\ benefit\ points|flexing\ pass\ benefits\ points|flexing\ pass\ benefit\ reward|flexing\ pass\ benefits\ reward|flexing\ pass\ benefit\ coverage|flexing\ pass\ benefits\ coverage|flexing\ pass\ benefit\ fund|flexing\ pass\ benefits\ fund|flexing\ pass\ benefit\ support|flexing\ pass\ benefits\ support|additional\ flexing\ pass\ benefit|additional\ flexing\ pass\ benefits|extra\ flexing\ pass\ benefit|extra\ flexing\ pass\ benefits|flexing\ pass\ benefit\ \$400|flexing\ pass\ benefits\ \$400|flexing\ pass\ benefit\ \$600|flexing\ pass\ benefits\ \$600|flexing\ pass\ benefit\ \$800|flexing\ pass\ benefits\ \$800|flexing\ pass\ benefit\ \$900|flexing\ pass\ benefits\ \$900|flexing\ pass\ benefit\ of\ \$900|flexing\ pass\ benefits\ of\ \$900|flexing\ pass\ benefit\ worth\ \$900|flexing\ pass\ benefits\ worth\ \$900|flexing\ pass\ benefit\ up\ to\ \$900|flexing\ pass\ benefits\ up\ to\ \$900|flexing\ pass\ benefit\ for\ moms|flexing\ pass\ benefits\ for\ moms|flexing\ pass\ benefit\ for\ mothers|flexing\ pass\ benefits\ for\ mothers|flexing\ pass\ benefit\ for\ kids|flexing\ pass\ benefits\ for\ kids|flexing\ pass\ benefit\ for\ children|flexing\ pass\ benefits\ for\ children|flexing\ pass\ benefit\ for\ seniors|flexing\ pass\ benefits\ for\ seniors|flexing\ pass\ benefit\ for\ retirees|flexing\ pass\ benefits\ for\ retirees|flexing\ pass\ benefit\ for\ veterans|flexing\ pass\ benefits\ for\ veterans|flexing\ pass\ benefit\ for\ spouses|flexing\ pass\ benefits\ for\ spouses|flexing\ pass\ benefit\ for\ partners|flexing\ pass\ benefits\ for\ partners|flexing\ pass\ benefit\ for\ families|flexing\ pass\ benefits\ for\ families|flexing\ pass\ benefit\ for\ dependents|flexing\ pass\ benefits\ for\ dependents|flexing\ pass\ benefit\ card|flexing\ pass\ benefits\ card|flexing\ pass\ benefit\ pass|flexing\ pass\ benefits\ pass|flexing\ pass\ benefit\ access|flexing\ pass\ benefits\ access|flexing\ pass\ benefit\ entry|flexing\ pass\ benefits\ entry|flexing\ pass\ benefit\ \$1000|flexing\ pass\ benefits\ \$1000|flexing\ pass\ benefit\ worth\ \$1000|flexing\ pass\ benefits\ worth\ \$1000|flexing\ pass\ benefit\ up\ to\ \$1000|flexing\ pass\ benefits\ up\ to\ \$1000|flexing\ pass\ benefit\ \$125|flexing\ pass\ benefits\ \$125|flexing\ pass\ benefit\ \$175|flexing\ pass\ benefits\ \$175|flexing\ pass\ benefit\ for\ grandparents|flexing\ pass\ benefits\ for\ grandparents|flexing\ pass\ benefit\ for\ toddlers|flexing\ pass\ benefits\ for\ toddlers|flexing\ pass\ benefit\ for\ infants|flexing\ pass\ benefits\ for\ infants|flexing\ pass\ benefit\ for\ babies|flexing\ pass\ benefits\ for\ babies|flexing\ pass\ benefit\ for\ teens|flexing\ pass\ benefits\ for\ teens|flexing\ pass\ benefit\ for\ teenagers|flexing\ pass\ benefits\ for\ teenagers|flexing\ pass\ benefit\ for\ adults|flexing\ pass\ benefits\ for\ adults|flexing\ pass\ benefit\ for\ women|flexing\ pass\ benefits\ for\ women|flexing\ pass\ benefit\ for\ men|flexing\ pass\ benefits\ for\ men|flexing\ pass\ benefit\ for\ girls|flexing\ pass\ benefits\ for\ girls|flexing\ pass\ benefit\ for\ boys|flexing\ pass\ benefits\ for\ boys|flexing\ pass\ benefit\ ticket|flexing\ pass\ benefits\ ticket|flexing\ pass\ benefits\ voucher|flexing\ pass\ benefit\ membership|flexing\ pass\ benefits\ membership|flexing\ pass\ benefit\ subscription|flexing\ pass\ benefits\ subscription|flexing\ pass\ benefit\ \$1500|flexing\ pass\ benefits\ \$1500|flexing\ pass\ benefit\ worth\ \$1500|flexing\ pass\ benefits\ worth\ \$1500|flexing\ pass\ benefit\ up\ to\ \$1500|flexing\ pass\ benefits\ up\ to\ \$1500|flexing\ pass\ benefit\ \$225|flexing\ pass\ benefits\ \$225|flexing\ pass\ benefit\ \$275|flexing\ pass\ benefits\ \$275|flexing\ pass\ benefit\ is\ included|flexing\ pass\ benefits\ are\ included|flexing\ pass\ benefit\ is\ provided|flexing\ pass\ benefits\ are\ provided|flexing\ pass\ benefit\ \-\ included|flexing\ pass\ benefits\ \-\ included|flexing\ pass\ benefit\ \-\ provided|flexing\ pass\ benefits\ \-\ provided|a\ monthly\ flexing\ pass\ benefit|a\ monthly\ flexing\ pass\ benefits|the\ monthly\ flexing\ pass\ benefit|flexing\ pass\ benefit\ per\ month|flexing\ pass\ benefits\ per\ month|flexing\ pass\ benefit\ per\ year|flexing\ pass\ benefits\ per\ year|flexing\ pass\ benefit\ \(worth\ \$100\)|flexing\ pass\ benefits\ \(worth\ \$100\)|flexing\ pass\ benefit\ \&\ more|flexing\ pass\ benefits\ \&\ more|flexing\ pass\ benefit\ from\ day\ one|flexing\ pass\ benefits\ from\ day\ one|flexing\ pass\ benefit\ for\ every\ employee|flexing\ pass\ benefits\ for\ every\ employee|flexing\ pass\ benefit\ for\ each\ employee|flexing\ pass\ benefits\ for\ each\ employee|flexing\ pass\ benefit\ for\ every\ worker|flexing\ pass\ benefits\ for\ every\ worker|flexing\ pass\ benefit\ for\ each\ worker|flexing\ pass\ benefits\ for\ each\ worker|flexing\ pass\ benefit\ for\ employee|flexing\ pass\ benefits\ for\ employee|flexing\ pass\ benefit\ for\ worker|flexing\ pass\ benefits\ for\ worker|flexing\ pass\ benefit\ for\ all\ the\ staff|flexing\ pass\ benefits\ for\ all\ the\ staff|flexing\ pass\ benefit\ for\ all\ the\ employees|flexing\ pass\ benefits\ for\ all\ the\ employees|flexing\ pass\ benefit\ perks|flexing\ pass\ benefits\ perks|flexing\ pass\ benefit\ weekly|flexing\ pass\ benefits\ weekly|flexing\ pass\ benefit\ \$700|flexing\ pass\ benefits\ \$700|flexing\ pass\ benefit\ \$500|flexing\ pass\ benefits\ \$500|flexing\ pass\ benefit\ worth\ \$950|flexing\ pass\ benefits\ worth\ \$950|flexing\ pass\ benefit\ worth\ \$700|flexing\ pass\ benefits\ worth\ \$700|flexing\ pass\ benefit\ up\ to\ \$700|flexing\ pass\ benefits\ up\ to\ \$700|flexing\ pass\ benefit\ for\ sons|flexing\ pass\ benefits\ for\ sons|flexing\ pass\ benefit\ for\ daughters|flexing\ pass\ benefits\ for\ daughters|flexing\ pass\ benefit\ for\ siblings|flexing\ pass\ benefits\ for\ siblings|flexing\ pass\ benefit\ for\ brothers|flexing\ pass\ benefits\ for\ brothers|flexing\ pass\ benefit\ for\ sisters|flexing\ pass\ benefits\ for\ sisters|flexing\ pass\ benefit\ for\ husbands|flexing\ pass\ benefits\ for\ husbands|flexing\ pass\ benefit\ for\ wives|flexing\ pass\ benefits\ for\ wives|flexing\ pass\ benefit\ for\ grandchildren|flexing\ pass\ benefits\ for\ grandchildren|flexing\ pass\ benefit\ for\ nieces|flexing\ pass\ benefits\ for\ nieces|flexing\ pass\ benefit\ for\ nephews|flexing\ pass\ benefits\ for\ nephews|flexing\ pass\ benefit\ for\ uncles|flexing\ pass\ benefits\ for\ uncles|flexing\ pass\ benefit\ for\ aunts|flexing\ pass\ benefits\ for\ aunts|flexing\ pass\ benefit\ for\ cousins|flexing\ pass\ benefits\ for\ cousins|flexing\ pass\ benefit\ wallet|flexing\ pass\ benefits\ wallet|flexing\ pass\ benefit\ gift|flexing\ pass\ benefits\ gift|flexing\ pass\ benefit\ coupon|flexing\ pass\ benefits\ coupon|flexing\ pass\ benefit\ deal|flexing\ pass\ benefits\ deal|flexing\ pass\ benefit\ credit\ card|flexing\ pass\ benefits\ credit\ card|flexing\ pass\ benefit\ gift\ card|flexing\ pass\ benefits\ gift\ card|flexing\ pass\ benefit\ \$2000|flexing\ pass\ benefits\ \$2000|flexing\ pass\ benefit\ worth\ \$2000|flexing\ pass\ benefits\ worth\ \$2000|flexing\ pass\ benefit\ up\ to\ \$2000|flexing\ pass\ benefits\ up\ to\ \$2000|flexing\ pass\ benefit\ \$325|flexing\ pass\ benefits\ \$325|flexing\ pass\ benefit\ \$375|flexing\ pass\ benefits\ \$375|flexing\ pass\ benefit…|flexing\ pass\ benefits…|flexing\ pass\ benefit\ …|flexing\ pass\ benefits\ …|flexing\ pass\ benefit\-|flexing\ pass\ benefits\-|flexing\ pass\ benefit\ \-|flexing\ pass\ benefits\ \-|flexing\ pass\ benefit–|flexing\ pass\ benefits–|flexing\ pass\ benefit—|flexing\ pass\ benefits—|flexing\ pass\ benefit\ wallet\ for\ employees|flexing\ pass\ benefits\ wallet\ for\ employees|flexing\ pass\ benefit\ wallet\ for\ staff|flexing\ pass\ benefits\ wallet\ for\ staff|flexing\ pass\ benefit\ for\ in\-laws|flexing\ pass\ benefits\ for\ in\-laws|flexing\ pass\ benefit\ for\ stepchildren|flexing\ pass\ benefits\ for\ stepchildren|flexing\ pass\ benefit\ for\ stepkids|flexing\ pass\ benefits\ for\ stepkids|flexing\ pass\ benefit\ for\ foster\ children|flexing\ pass\ benefits\ for\ foster\ children|flexing\ pass\ benefit\ for\ adopted\ children|flexing\ pass\ benefits\ for\ adopted\ children|flexing\ pass\ benefit\ for\ godchildren|flexing\ pass\ benefits\ for\ godchildren|flexing\ pass\ benefit\ for\ grandsons|flexing\ pass\ benefits\ for\ grandsons|flexing\ pass\ benefit\ for\ granddaughters|flexing\ pass\ benefits\ for\ granddaughters|flexing\ pass\ benefit\ for\ great\-grandchildren|flexing\ pass\ benefits\ for\ great\-grandchildren|flexing\ pass\ benefit\ for\ parents\-in\-law|flexing\ pass\ benefits\ for\ parents\-in\-law|flexing\ pass\ benefit\ for\ mothers\-in\-law|flexing\ pass\ benefits\ for\ mothers\-in\-law|flexing\ pass\ benefit\ for\ fathers\-in\-law|flexing\ pass\ benefits\ for\ fathers\-in\-law|flexing\ pass\ benefit\ for\ sisters\-in\-law|flexing\ pass\ benefits\ for\ sisters\-in\-law|flexing\ pass\ benefit\ for\ brothers\-in\-law|flexing\ pass\ benefits\ for\ brothers\-in\-law|flexing\ pass\ benefit\ check|flexing\ pass\ benefits\ check|flexing\ pass\ benefit\ payout|flexing\ pass\ benefits\ payout|flexing\ pass\ benefit\ app|flexing\ pass\ benefits\ app|flexing\ pass\ benefit\ portal|flexing\ pass\ benefits\ portal|flexing\ pass\ benefit\ account|flexing\ pass\ benefits\ account|flexing\ pass\ benefit\ balance|flexing\ pass\ benefits\ balance|flexing\ pass\ benefit\ \$2500|flexing\ pass\ benefits\ \$2500|flexing\ pass\ benefit\ worth\ \$2500|flexing\ pass\ benefits\ worth\ \$2500|flexing\ pass\ benefit\ up\ to\ \$2500|flexing\ pass\ benefits\ up\ to\ \$2500|flexing\ pass\ benefit\ \$100|flexing\ pass\ benefits\ \$100|flexing\ pass\ benefit\ \$425|flexing\ pass\ benefits\ \$425|flexing\ pass\ benefit\ \$475|flexing\ pass\ benefits\ \$475|flexing\ pass\ benefit\ each\ month|flexing\ pass\ benefits\ each\ month|flexing\ pass\ benefit\ every\ month|flexing\ pass\ benefits\ every\ month|flexing\ pass\ benefit\ each\ year|flexing\ pass\ benefits\ each\ year|flexing\ pass\ benefit\ every\ year|flexing\ pass\ benefits\ every\ year|flexing\ pass\ benefit\ each\ week|flexing\ pass\ benefits\ each\ week|flexing\ pass\ benefit\ every\ week|flexing\ pass\ benefits\ every\ week|flexing\ pass\ benefit\ each\ day|flexing\ pass\ benefits\ each\ day|flexing\ pass\ benefit\ every\ day|flexing\ pass\ benefits\ every\ day|flexing\ pass\ benefit\ per\ week|flexing\ pass\ benefits\ per\ week|flexing\ pass\ benefit\ per\ day|flexing\ pass\ benefits\ per\ day|flexing\ pass\ benefit;|flexing\ pass\ benefits;|flexing\ pass\ benefit,|flexing\ pass\ benefits,|flexing\ pass\ benefit\ check\ for\ employees|flexing\ pass\ benefits\ check\ for\ employees|flexing\ pass\ benefit\ account\ for\ staff|flexing\ pass\ benefits\ account\ for\ staff|free\ flexing\ pass\ benefits\ for\ all\ staff|free\ flexing\ pass\ benefit\ for\ all\ employees|free\ flexing\ pass\ benefits\ for\ all\ employees|free\ flexing\ pass\ benefits\ for\ team|free\ flexing\ pass\ benefit\ for\ volunteers|free\ flexing\ pass\ benefits\ for\ volunteers|free\ flexing\ pass\ benefit\ for\ workers|free\ flexing\ pass\ benefits\ for\ workers|free\ flexing\ pass\ benefit\ for\ everyone|free\ flexing\ pass\ benefits\ for\ everyone|free\ flexing\ pass\ benefit\ for\ team\ members|free\ flexing\ pass\ benefits\ for\ team\ members|free\ flexing\ pass\ benefit\ for\ colleagues|free\ flexing\ pass\ benefits\ for\ colleagues|includes\ flexing\ pass\ benefit\ for\ staff|includes\ flexing\ pass\ benefits\ for\ staff|includes\ flexing\ pass\ benefit\ for\ employees|includes\ flexing\ pass\ benefits\ for\ employees|includes\ flexing\ pass\ benefit\ for\ all\ staff|includes\ flexing\ pass\ benefits\ for\ all\ staff|includes\ flexing\ pass\ benefit\ for\ all\ employees|includes\ flexing\ pass\ benefits\ for\ all\ employees|includes\ flexing\ pass\ benefit\ for\ team|includes\ flexing\ pass\ benefits\ for\ team|includes\ flexing\ pass\ benefit\ for\ volunteers|includes\ flexing\ pass\ benefits\ for\ volunteers|includes\ flexing\ pass\ benefit\ for\ workers|includes\ flexing\ pass\ benefits\ for\ workers|includes\ flexing\ pass\ benefit\ for\ everyone|includes\ flexing\ pass\ benefits\ for\ everyone|includes\ flexing\ pass\ benefit\ for\ team\ members|includes\ flexing\ pass\ benefits\ for\ team\ members|includes\ flexing\ pass\ benefit\ for\ colleagues|includes\ flexing\ pass\ benefits\ for\ colleagues|with\ flexing\ pass\ benefit\ for\ staff|with\ flexing\ pass\ benefits\ for\ staff|with\ flexing\ pass\ benefit\ for\ employees|with\ flexing\ pass\ benefits\ for\ employees|with\ flexing\ pass\ benefit\ for\ all\ staff|with\ flexing\ pass\ benefits\ for\ all\ staff|with\ flexing\ pass\ benefit\ for\ all\ employees|with\ flexing\ pass\ benefits\ for\ all\ employees|with\ flexing\ pass\ benefit\ for\ team|with\ flexing\ pass\ benefits\ for\ team|with\ flexing\ pass\ benefit\ for\ volunteers|with\ flexing\ pass\ benefits\ for\ volunteers|with\ flexing\ pass\ benefit\ for\ workers|with\ flexing\ pass\ benefits\ for\ workers|with\ flexing\ pass\ benefit\ for\ everyone|with\ flexing\ pass\ benefits\ for\ everyone|with\ flexing\ pass\ benefit\ for\ team\ members|with\ flexing\ pass\ benefits\ for\ team\ members|with\ flexing\ pass\ benefit\ for\ colleagues|with\ flexing\ pass\ benefits\ for\ colleagues|our\ flexing\ pass\ benefits\ for\ employees|our\ flexing\ pass\ benefit\ for\ all\ staff|our\ flexing\ pass\ benefits\ for\ all\ staff|our\ flexing\ pass\ benefit\ for\ all\ employees|our\ flexing\ pass\ benefits\ for\ all\ employees|our\ flexing\ pass\ benefits\ for\ team|our\ flexing\ pass\ benefit\ for\ volunteers|our\ flexing\ pass\ benefits\ for\ volunteers|our\ flexing\ pass\ benefit\ for\ workers|our\ flexing\ pass\ benefits\ for\ workers|our\ flexing\ pass\ benefit\ for\ everyone|our\ flexing\ pass\ benefits\ for\ everyone|our\ flexing\ pass\ benefit\ for\ team\ members|our\ flexing\ pass\ benefits\ for\ team\ members|our\ flexing\ pass\ benefit\ for\ colleagues|our\ flexing\ pass\ benefits\ for\ colleagues|your\ flexing\ pass\ benefits\ for\ staff|your\ flexing\ pass\ benefit\ for\ employees|your\ flexing\ pass\ benefits\ for\ employees|your\ flexing\ pass\ benefit\ for\ all\ staff|your\ flexing\ pass\ benefits\ for\ all\ staff|your\ flexing\ pass\ benefit\ for\ all\ employees|your\ flexing\ pass\ benefits\ for\ all\ employees|your\ flexing\ pass\ benefit\ for\ team|your\ flexing\ pass\ benefits\ for\ team|your\ flexing\ pass\ benefit\ for\ volunteers|your\ flexing\ pass\ benefits\ for\ volunteers|your\ flexing\ pass\ benefit\ for\ workers|your\ flexing\ pass\ benefits\ for\ workers|your\ flexing\ pass\ benefit\ for\ everyone|your\ flexing\ pass\ benefits\ for\ everyone|your\ flexing\ pass\ benefit\ for\ team\ members|your\ flexing\ pass\ benefits\ for\ team\ members|your\ flexing\ pass\ benefit\ for\ colleagues|your\ flexing\ pass\ benefits\ for\ colleagues|flexing\ pass\ benefit\ for\ widows|flexing\ pass\ benefits\ for\ widows|flexing\ pass\ benefit\ for\ widowers|flexing\ pass\ benefits\ for\ widowers|flexing\ pass\ benefit\ for\ orphans|flexing\ pass\ benefits\ for\ orphans|flexing\ pass\ benefit\ for\ foster\ parents|flexing\ pass\ benefits\ for\ foster\ parents|flexing\ pass\ benefit\ for\ single\ parents|flexing\ pass\ benefits\ for\ single\ parents|flexing\ pass\ benefit\ for\ new\ parents|flexing\ pass\ benefits\ for\ new\ parents|flexing\ pass\ benefit\ for\ expecting\ mothers|flexing\ pass\ benefits\ for\ expecting\ mothers|flexing\ pass\ benefit\ for\ pregnant\ women|flexing\ pass\ benefits\ for\ pregnant\ women|flexing\ pass\ benefit\ helpline|flexing\ pass\ benefits\ helpline|flexing\ pass\ benefit\ hotline|flexing\ pass\ benefits\ hotline|flexing\ pass\ benefit\ center|flexing\ pass\ benefits\ center|flexing\ pass\ benefit\ centre|flexing\ pass\ benefits\ centre|flexing\ pass\ benefit\ office|flexing\ pass\ benefits\ office|flexing\ pass\ benefit\ desk|flexing\ pass\ benefits\ desk|flexing\ pass\ benefit\ line|flexing\ pass\ benefits\ line|flexing\ pass\ benefit\ \$3000|flexing\ pass\ benefits\ \$3000|flexing\ pass\ benefit\ worth\ \$3000|flexing\ pass\ benefits\ worth\ \$3000|flexing\ pass\ benefit\ up\ to\ \$3000|flexing\ pass\ benefits\ up\ to\ \$3000|flexing\ pass\ benefit\ \$525|flexing\ pass\ benefits\ \$525|flexing\ pass\ benefit\ \$575|flexing\ pass\ benefits\ \$575|flexing\ pass\ benefit\ twice\ a\ month|flexing\ pass\ benefits\ twice\ a\ month|flexing\ pass\ benefit\ twice\ a\ year|flexing\ pass\ benefits\ twice\ a\ year|flexing\ pass\ benefit\ once\ a\ month|flexing\ pass\ benefits\ once\ a\ month|flexing\ pass\ benefit\ once\ a\ year|flexing\ pass\ benefits\ once\ a\ year|flexing\ pass\ benefit\.\.|flexing\ pass\ benefits\.\.|free\ flexing\-pass\ benefit|free\ flexing\-pass\ benefits|includes\ flexing\-pass\ benefit|includes\ flexing\-pass\ benefits|with\ flexing\-pass\ benefit|with\ flexing\-pass\ benefits|our\ flexing\-pass\ benefit|our\ flexing\-pass\ benefits|your\ flexing\-pass\ benefit|your\ flexing\-pass\ benefits|a\ flexing\-pass\ benefits|the\ flexing\-pass\ benefit|monthly\ flexing\-pass\ benefit|monthly\ flexing\-pass\ benefits|annual\ flexing\-pass\ benefit|annual\ flexing\-pass\ benefits|generous\ flexing\-pass\ benefit|generous\ flexing\-pass\ benefits|paid\ flexing\-pass\ benefit|paid\ flexing\-pass\ benefits|flexing\-pass\ benefits\ for\ employees|flexing\-pass\ benefits\ for\ all\ staff|flexing\-pass\ benefits\ for\ all\ employees|flexing\-pass\ benefits\ for\ team|flexing\-pass\ benefit\ for\ volunteers|flexing\-pass\ benefits\ for\ volunteers|flexing\-pass\ benefit\ for\ workers|flexing\-pass\ benefits\ for\ workers|flexing\-pass\ benefit\ for\ everyone|flexing\-pass\ benefits\ for\ everyone|flexing\-pass\ benefit\ for\ team\ members|flexing\-pass\ benefits\ for\ team\ members|flexing\-pass\ benefit\ for\ colleagues|flexing\-pass\ benefits\ for\ colleagues|flexing\-pass\ benefit\ for\ contractors|flexing\-pass\ benefits\ for\ contractors|flexing\-pass\ benefit\ for\ interns|flexing\-pass\ benefits\ for\ interns|flexing\-pass\ benefit\ package|flexing\-pass\ benefits\ package|flexing\-pass\ benefit\ scheme|flexing\-pass\ benefits\ scheme|flexing\-pass\ benefit\ policy|flexing\-pass\ benefits\ policy|flexing\-pass\ benefit\ perk|flexing\-pass\ benefits\ perk|flexing\-pass\ benefit\ options|flexing\-pass\ benefits\ options|flexing\ pass\ benefit\ \$3500|flexing\ pass\ benefits\ \$3500|flexing\ pass\ benefit\ worth\ \$3500|flexing\ pass\ benefits\ worth\ \$3500|flexing\ pass\ benefit\ up\ to\ \$3500|flexing\ pass\ benefits\ up\ to\ \$3500|flexing\ pass\ benefit\ \$625|flexing\ pass\ benefits\ \$625|flexing\ pass\ benefit\ \$675|flexing\ pass\ benefits\ \$675|flexing\ pass\ benefit\ for\ stepparents|flexing\ pass\ benefits\ for\ stepparents|flexing\ pass\ benefit\ for\ stepmothers|flexing\ pass\ benefits\ for\ stepmothers|flexing\ pass\ benefit\ for\ stepfathers|flexing\ pass\ benefits\ for\ stepfathers|flexing\ pass\ benefit\ for\ godparents|flexing\ pass\ benefits\ for\ godparents|flexing\ pass\ benefit\ for\ godmothers|flexing\ pass\ benefits\ for\ godmothers|flexing\ pass\ benefit\ for\ godfathers|flexing\ pass\ benefits\ for\ godfathers|flexing\ pass\ benefit\ for\ boyfriends|flexing\ pass\ benefits\ for\ boyfriends|flexing\ pass\ benefit\ for\ girlfriends|flexing\ pass\ benefits\ for\ girlfriends|flexing\ pass\ benefit\ marketplace|flexing\ pass\ benefits\ marketplace|flexing\ pass\ benefit\ store|flexing\ pass\ benefits\ store|flexing\ pass\ benefit\ shop|flexing\ pass\ benefits\ shop|flexing\ pass\ benefit\ catalog|flexing\ pass\ benefits\ catalog|flexing\ pass\ benefit\ catalogue|flexing\ pass\ benefits\ catalogue|flexing\ pass\ benefit\ directory|flexing\ pass\ benefits\ directory|flexing\ pass\ benefit\ guide|flexing\ pass\ benefits\ guide|flexing\ pass\ benefit\ handbook|flexing\ pass\ benefits\ handbook|flexing\ pass\ benefit\ every\ other\ month|flexing\ pass\ benefits\ every\ other\ month|flexing\ pass\ benefit\ every\ other\ year|flexing\ pass\ benefits\ every\ other\ year|flexing\ pass\ benefit\ every\ other\ week|flexing\ pass\ benefits\ every\ other\ week|flexing\ pass\ benefit\ twice\ weekly|flexing\ pass\ benefits\ twice\ weekly|flexing\ pass\ benefit\ twice\ monthly|flexing\ pass\ benefits\ twice\ monthly|flexing\ pass\ benefit\ twice\ yearly|flexing\ pass\ benefits\ twice\ yearly|flexing\ pass\ benefit\ once\ weekly|flexing\ pass\ benefits\ once\ weekly|flexing\ pass\ benefits\.\.\.|"flexing\ pass\ benefit"|"flexing\ pass\ benefits"|'flexing\ pass\ benefit'|'flexing\ pass\ benefits'|“flexing\ pass\ benefit”|“flexing\ pass\ benefits”|‘flexing\ pass\ benefit’|‘flexing\ pass\ benefits’|\[flexing\ pass\ benefit\]|\[flexing\ pass\ benefits\]|\{flexing\ pass\ benefit\}|\{flexing\ pass\ benefits\}|«flexing\ pass\ benefit»|«flexing\ pass\ benefits»|\(flexing\ pass\ benefit|\(flexing\ pass\ benefits|\[flexing\ pass\ benefit|\[flexing\ pass\ benefits|flexing​\ pass\ benefit|flexing​\ pass\ benefits|flexing\ pass\ bene​fit|flexing\ pass\ bene​fits|flexing‌\ pass\ benefit|flexing‌\ pass\ benefits|flexing\ pass\ bene‌fit|flexing\ pass\ bene‌fits|flexing‍\ pass\ benefit|flexing‍\ pass\ benefits|flexing\ pass\ bene‍fit|flexing\ pass\ bene‍fits|flexing­\ pass\ benefit|flexing­\ pass\ benefits|flexing\ pass\ bene­fit|flexing\ pass\ bene­fits|flexing⁠\ pass\ benefit|flexing⁠\ pass\ benefits|flexing\ pass\ bene⁠fit|flexing\ pass\ bene⁠fits|flexing﻿\ pass\ benefit|flexing﻿\ pass\ benefits|flexing\ pass\ bene﻿fit|flexing\ pass\ bene﻿fits|flexing\ pass\ benefit\ \&\ perks|flexing\ pass\ benefits\ \&\ perks|flexing\ pass\ benefit\ \+\ perks|flexing\ pass\ benefits\ \+\ perks|flexing\ pass\ benefit\ \&\ benefits|flexing\ pass\ benefits\ \&\ benefits|flexing\ pass\ benefit\ \+\ benefits|flexing\ pass\ benefits\ \+\ benefits|flexing\ pass\ benefit\ \&\ extras|flexing\ pass\ benefits\ \&\ extras|flexing\ pass\ benefit\ \+\ extras|flexing\ pass\ benefits\ \+\ extras|plus\ flexing\ pass\ benefit|plus\ flexing\ pass\ benefits|plus\ flexing\ pass\ benefit\ program|plus\ flexing\ pass\ benefits\ program|also\ flexing\ pass\ benefit|also\ flexing\ pass\ benefits|also\ flexing\ pass\ benefit\ program|also\ flexing\ pass\ benefits\ program|our\ flexing\ pass\ benefit\ scheme|our\ flexing\ pass\ benefits\ scheme|our\ flexing\ pass\ benefit\ perk|our\ flexing\ pass\ benefits\ perk|your\ flexing\ pass\ benefits\ program|your\ flexing\ pass\ benefits\ plan|your\ flexing\ pass\ benefit\ package|your\ flexing\ pass\ benefits\ package|your\ flexing\ pass\ benefit\ scheme|your\ flexing\ pass\ benefits\ scheme|your\ flexing\ pass\ benefit\ perk|your\ flexing\ pass\ benefits\ perk|the\ flexing\ pass\ benefits\ program|the\ flexing\ pass\ benefits\ scheme|the\ flexing\ pass\ benefits\ perk|a\ flexing\ pass\ benefits\ scheme|a\ flexing\ pass\ benefits\ perk|free\ flexing\ pass\ benefit\ package|free\ flexing\ pass\ benefits\ package|free\ flexing\ pass\ benefit\ scheme|free\ flexing\ pass\ benefits\ scheme|free\ flexing\ pass\ benefit\ perk|free\ flexing\ pass\ benefits\ perk|staff\ flexing\ pass\ benefits\ program|staff\ flexing\ pass\ benefit\ plan|staff\ flexing\ pass\ benefits\ plan|staff\ flexing\ pass\ benefit\ package|staff\ flexing\ pass\ benefits\ package|staff\ flexing\ pass\ benefit\ scheme|staff\ flexing\ pass\ benefits\ scheme|staff\ flexing\ pass\ benefit\ perk|staff\ flexing\ pass\ benefits\ perk|employee\ flexing\ pass\ benefits\ plan|employee\ flexing\ pass\ benefit\ package|employee\ flexing\ pass\ benefits\ package|employee\ flexing\ pass\ benefit\ scheme|employee\ flexing\ pass\ benefits\ scheme|employee\ flexing\ pass\ benefit\ perk|employee\ flexing\ pass\ benefits\ perk|monthly\ flexing\ pass\ benefit\ scheme|monthly\ flexing\ pass\ benefits\ scheme|monthly\ flexing\ pass\ benefit\ perk|monthly\ flexing\ pass\ benefits\ perk|annual\ flexing\ pass\ benefits\ program|annual\ flexing\ pass\ benefits\ plan|annual\ flexing\ pass\ benefits\ package|annual\ flexing\ pass\ benefit\ scheme|annual\ flexing\ pass\ benefits\ scheme|annual\ flexing\ pass\ benefit\ perk|annual\ flexing\ pass\ benefits\ perk|generous\ flexing\ pass\ benefits\ plan|generous\ flexing\ pass\ benefits\ package|generous\ flexing\ pass\ benefit\ scheme|generous\ flexing\ pass\ benefits\ scheme|generous\ flexing\ pass\ benefit\ perk|generous\ flexing\ pass\ benefits\ perk|paid\ flexing\ pass\ benefit\ program|paid\ flexing\ pass\ benefits\ program|paid\ flexing\ pass\ benefit\ plan|paid\ flexing\ pass\ benefits\ plan|paid\ flexing\ pass\ benefit\ package|paid\ flexing\ pass\ benefits\ package|paid\ flexing\ pass\ benefit\ scheme|paid\ flexing\ pass\ benefits\ scheme|paid\ flexing\ pass\ benefit\ perk|paid\ flexing\ pass\ benefits\ perk|includes\ flexing\ pass\ benefits\ program|includes\ flexing\ pass\ benefit\ plan|includes\ flexing\ pass\ benefits\ plan|includes\ flexing\ pass\ benefit\ package|includes\ flexing\ pass\ benefits\ package|includes\ flexing\ pass\ benefit\ scheme|includes\ flexing\ pass\ benefits\ scheme|includes\ flexing\ pass\ benefit\ perk|includes\ flexing\ pass\ benefits\ perk|with\ flexing\ pass\ benefit\ program|with\ flexing\ pass\ benefits\ program|with\ flexing\ pass\ benefit\ plan|with\ flexing\ pass\ benefits\ plan|with\ flexing\ pass\ benefit\ package|with\ flexing\ pass\ benefits\ package|with\ flexing\ pass\ benefit\ scheme|with\ flexing\ pass\ benefits\ scheme|with\ flexing\ pass\ benefit\ perk|with\ flexing\ pass\ benefits\ perk|flexing\ pass\ benefit\ for\ fiances|flexing\ pass\ benefits\ for\ fiances|flexing\ pass\ benefit\ for\ fiancees|flexing\ pass\ benefits\ for\ fiancees|flexing\ pass\ benefit\ for\ roommates|flexing\ pass\ benefits\ for\ roommates|flexing\ pass\ benefit\ for\ housemates|flexing\ pass\ benefits\ for\ housemates|flexing\ pass\ benefit\ for\ neighbors|flexing\ pass\ benefits\ for\ neighbors|flexing\ pass\ benefit\ for\ neighbours|flexing\ pass\ benefits\ for\ neighbours|flexing\ pass\ benefit\ for\ guests|flexing\ pass\ benefits\ for\ guests|flexing\ pass\ benefit\ for\ visitors|flexing\ pass\ benefits\ for\ visitors|flexing\ pass\ benefit\ lounge|flexing\ pass\ benefits\ lounge|flexing\ pass\ benefit\ room|flexing\ pass\ benefits\ room|flexing\ pass\ benefit\ space|flexing\ pass\ benefits\ space|flexing\ pass\ benefit\ area|flexing\ pass\ benefits\ area|flexing\ pass\ benefit\ zone|flexing\ pass\ benefits\ zone|flexing\ pass\ benefit\ corner|flexing\ pass\ benefits\ corner|flexing\ pass\ benefit\ hub|flexing\ pass\ benefits\ hub|flexing\ pass\ benefit\ club|flexing\ pass\ benefits\ club|flexing\ pass\ benefit\ \$4000|flexing\ pass\ benefits\ \$4000|flexing\ pass\ benefit\ worth\ \$4000|flexing\ pass\ benefits\ worth\ \$4000|flexing\ pass\ benefit\ up\ to\ \$4000|flexing\ pass\ benefits\ up\ to\ \$4000|flexing\ pass\ benefit\ \$725|flexing\ pass\ benefits\ \$725|flexing\ pass\ benefit\ \$775|flexing\ pass\ benefits\ \$775|flexing\ pass\ benefit\ every\ fortnight|flexing\ pass\ benefits\ every\ fortnight|flexing\ pass\ benefit\ fortnightly|flexing\ pass\ benefits\ fortnightly|flexing\ pass\ benefit\ biweekly|flexing\ pass\ benefits\ biweekly|flexing\ pass\ benefit\ every\ two\ weeks|flexing\ pass\ benefits\ every\ two\ weeks|flexing\ pass\ benefit\ every\ two\ months|flexing\ pass\ benefits\ every\ two\ months|flexing\ pass\ benefit\~|flexing\ pass\ benefits\~|flexing\ pass\ benefit\*|flexing\ pass\ benefits\*|flexing\ pass\ benefit\ for\ landlords|flexing\ pass\ benefits\ for\ landlords|flexing\ pass\ benefit\ for\ landladies|flexing\ pass\ benefits\ for\ landladies|flexing\ pass\ benefit\ for\ tenants|flexing\ pass\ benefits\ for\ tenants|flexing\ pass\ benefit\ for\ renters|flexing\ pass\ benefits\ for\ renters|flexing\ pass\ benefit\ for\ homeowners|flexing\ pass\ benefits\ for\ homeowners|flexing\ pass\ benefit\ for\ residents|flexing\ pass\ benefits\ for\ residents|flexing\ pass\ benefit\ for\ occupants|flexing\ pass\ benefits\ for\ occupants|flexing\ pass\ benefit\ for\ dwellers|flexing\ pass\ benefits\ for\ dwellers|flexing\ pass\ benefit\ for\ lodgers|flexing\ pass\ benefits\ for\ lodgers|flexing\ pass\ benefit\ for\ boarders|flexing\ pass\ benefits\ for\ boarders|flexing\ pass\ benefit\ arena|flexing\ pass\ benefits\ arena|flexing\ pass\ benefit\ stadium|flexing\ pass\ benefits\ stadium|flexing\ pass\ benefit\ venue|flexing\ pass\ benefits\ venue|flexing\ pass\ benefit\ campus|flexing\ pass\ benefits\ campus|flexing\ pass\ benefit\ facility|flexing\ pass\ benefits\ facility|flexing\ pass\ benefit\ complex|flexing\ pass\ benefits\ complex|flexing\ pass\ benefit\ pavilion|flexing\ pass\ benefits\ pavilion|flexing\ pass\ benefit\ terrace|flexing\ pass\ benefits\ terrace|flexing\ pass\ benefit\ balcony|flexing\ pass\ benefits\ balcony|flexing\ pass\ benefit\ deck|flexing\ pass\ benefits\ deck|flexing\ pass\ benefit\ patio|flexing\ pass\ benefits\ patio|flexing\ pass\ benefit\ \$4500|flexing\ pass\ benefits\ \$4500|flexing\ pass\ benefit\ worth\ \$4500|flexing\ pass\ benefits\ worth\ \$4500|flexing\ pass\ benefit\ up\ to\ \$4500|flexing\ pass\ benefits\ up\ to\ \$4500|flexing\ pass\ benefit\ \$825|flexing\ pass\ benefits\ \$825|flexing\ pass\ benefit\ \$875|flexing\ pass\ benefits\ \$875|flexing\ pass\ benefit\ each\ quarter|flexing\ pass\ benefits\ each\ quarter|flexing\ pass\ benefit\ per\ quarter|flexing\ pass\ benefits\ per\ quarter|flexing\ pass\ benefit\ every\ semester|flexing\ pass\ benefits\ every\ semester|flexing\ pass\ benefit\ each\ semester|flexing\ pass\ benefits\ each\ semester|flexing\ pass\ benefit\ per\ semester|flexing\ pass\ benefits\ per\ semester|flexing\ pass\ benefit\ every\ trimester|flexing\ pass\ benefits\ every\ trimester|flexing\ pass\ benefit\^|flexing\ pass\ benefits\^|flexing\ pass\ benefit\#|flexing\ pass\ benefits\#|flexing\ pass\ benefit@|flexing\ pass\ benefits@|•flexing\ pass\ benefit|•flexing\ pass\ benefits|\*\ flexing\ pass\ benefit|\*\ flexing\ pass\ benefits|>\ flexing\ pass\ benefit|>\ flexing\ pass\ benefits|—\ flexing\ pass\ benefit|—\ flexing\ pass\ benefits|–\ flexing\ pass\ benefit|–\ flexing\ pass\ benefits|enjoy\ flexing\ pass\ benefit|enjoy\ flexing\ pass\ benefits|enjoy\ flexing\ pass\ benefit\ program|enjoy\ flexing\ pass\ benefits\ program|get\ flexing\ pass\ benefit|get\ flexing\ pass\ benefits|get\ flexing\ pass\ benefit\ program|get\ flexing\ pass\ benefits\ program|receive\ flexing\ pass\ benefit|receive\ flexing\ pass\ benefits|receive\ flexing\ pass\ benefit\ program|receive\ flexing\ pass\ benefits\ program|offering\ flexing\ pass\ benefit|offering\ flexing\ pass\ benefits|offering\ flexing\ pass\ benefit\ program|offering\ flexing\ pass\ benefits\ program|providing\ flexing\ pass\ benefit|providing\ flexing\ pass\ benefits|providing\ flexing\ pass\ benefit\ program|providing\ flexing\ pass\ benefits\ program|featuring\ flexing\ pass\ benefit|featuring\ flexing\ pass\ benefits|featuring\ flexing\ pass\ benefit\ program|featuring\ flexing\ pass\ benefits\ program|flexing\ pass\ benefit\ \&\ rewards|flexing\ pass\ benefits\ \&\ rewards|flexing\ pass\ benefit\ \+\ rewards|flexing\ pass\ benefits\ \+\ rewards|flexing\ pass\ benefit\ \&\ savings|flexing\ pass\ benefits\ \&\ savings|flexing\ pass\ benefit\ \+\ savings|flexing\ pass\ benefits\ \+\ savings|flexing\ pass\ benefit\ \&\ discounts|flexing\ pass\ benefits\ \&\ discounts|flexing\ pass\ benefit\ \+\ discounts|flexing\ pass\ benefits\ \+\ discounts|‹flexing\ pass\ benefit›|‹flexing\ pass\ benefits›|„flexing\ pass\ benefit“|„flexing\ pass\ benefits“|〈flexing\ pass\ benefit〉|〈flexing\ pass\ benefits〉|​flexing\ pass\ benefit|​flexing\ pass\ benefits|flexing\ pass\ benefit​|flexing\ pass\ benefits​|⁠flexing\ pass\ benefit|⁠flexing\ pass\ benefits|flexing\ pass\ benefit⁠|flexing\ pass\ benefits⁠|﻿flexing\ pass\ benefit|﻿flexing\ pass\ benefits|flexing\ pass\ benefit﻿|flexing\ pass\ benefits﻿|great\ flexing\ pass\ benefit|great\ flexing\ pass\ benefits|great\ flexing\ pass\ benefit\ program|discounted\ flexing\ pass\ benefit|discounted\ flexing\ pass\ benefits|discounted\ flexing\ pass\ benefit\ program|employer\-paid\ flexing\ pass\ benefit|employer\-paid\ flexing\ pass\ benefits|employer\-paid\ flexing\ pass\ benefit\ program|company\-paid\ flexing\ pass\ benefit|company\-paid\ flexing\ pass\ benefits|company\-paid\ flexing\ pass\ benefit\ program|exclusive\ flexing\ pass\ benefit|exclusive\ flexing\ pass\ benefits|exclusive\ flexing\ pass\ benefit\ program|premium\ flexing\ pass\ benefit|premium\ flexing\ pass\ benefits|premium\ flexing\ pass\ benefit\ program|flexing\ pass\ benefit\ after\ probation|flexing\ pass\ benefits\ after\ probation|flexing\ pass\ benefit\ for\ part\-time\ employees|flexing\ pass\ benefits\ for\ part\-time\ employees|flexing\ pass\ benefit\ for\ full\-time\ employees|flexing\ pass\ benefits\ for\ full\-time\ employees|flexing\ pass\ benefit\?\?|flexing\ pass\ benefits\?\?|flexing\ pass\ benefits!\?|flexing\ pass\ benefit\ for\ customers|flexing\ pass\ benefits\ for\ customers|flexing\ pass\ benefit\ for\ clients|flexing\ pass\ benefits\ for\ clients|flexing\ pass\ benefits\ for\ members|flexing\ pass\ benefit\ for\ subscribers|flexing\ pass\ benefits\ for\ subscribers|flexing\ pass\ benefit\ for\ patrons|flexing\ pass\ benefits\ for\ patrons|flexing\ pass\ benefit\ for\ shoppers|flexing\ pass\ benefits\ for\ shoppers|flexing\ pass\ benefit\ for\ buyers|flexing\ pass\ benefits\ for\ buyers|flexing\ pass\ benefit\ for\ users|flexing\ pass\ benefits\ for\ users|flexing\ pass\ benefit\ studio|flexing\ pass\ benefits\ studio|flexing\ pass\ benefit\ gymnasium|flexing\ pass\ benefits\ gymnasium|flexing\ pass\ benefit\ courtyard|flexing\ pass\ benefits\ courtyard|flexing\ pass\ benefit\ garden|flexing\ pass\ benefits\ garden|flexing\ pass\ benefit\ rooftop|flexing\ pass\ benefits\ rooftop|flexing\ pass\ benefit\ clubhouse|flexing\ pass\ benefits\ clubhouse|flexing\ pass\ benefit\ lodge|flexing\ pass\ benefits\ lodge|flexing\ pass\ benefit\ resort|flexing\ pass\ benefits\ resort|flexing\ pass\ benefit\ \$5000|flexing\ pass\ benefits\ \$5000|flexing\ pass\ benefit\ worth\ \$5000|flexing\ pass\ benefits\ worth\ \$5000|flexing\ pass\ benefit\ up\ to\ \$5000|flexing\ pass\ benefits\ up\ to\ \$5000|flexing\ pass\ benefit\ \$925|flexing\ pass\ benefits\ \$925|flexing\ pass\ benefit\ \$975|flexing\ pass\ benefits\ \$975|flexing\ pass\ benefit\ per\ annum|flexing\ pass\ benefits\ per\ annum|flexing\ pass\ benefit\ each\ trimester|flexing\ pass\ benefits\ each\ trimester|flexing\ pass\ benefit\ per\ trimester|flexing\ pass\ benefits\ per\ trimester|flexing\ pass\ benefit\ every\ academic\ year|flexing\ pass\ benefits\ every\ academic\ year|flexing\ pass\ benefit\ each\ academic\ year|flexing\ pass\ benefits\ each\ academic\ year|claim\ flexing\ pass\ benefit|claim\ flexing\ pass\ benefits|redeem\ flexing\ pass\ benefit|redeem\ flexing\ pass\ benefits|unlock\ flexing\ pass\ benefit|unlock\ flexing\ pass\ benefits|access\ flexing\ pass\ benefit|access\ flexing\ pass\ benefits|explore\ flexing\ pass\ benefit|explore\ flexing\ pass\ benefits|discover\ flexing\ pass\ benefit|discover\ flexing\ pass\ benefits|flexing\ pass\ benefit\ \&\ bonuses|flexing\ pass\ benefits\ \&\ bonuses|flexing\ pass\ benefit\ \+\ bonuses|flexing\ pass\ benefits\ \+\ bonuses|flexing\ pass\ benefit\ \&\ offers|flexing\ pass\ benefits\ \&\ offers|flexing\ pass\ benefit\ \+\ offers|flexing\ pass\ benefits\ \+\ offers|flexing\ pass\ benefit\ \&\ deals|flexing\ pass\ benefits\ \&\ deals|flexing\ pass\ benefit\ \+\ deals|flexing\ pass\ benefits\ \+\ deals|《flexing\ pass\ benefit》|《flexing\ pass\ benefits》|「flexing\ pass\ benefit」|「flexing\ pass\ benefits」|【flexing\ pass\ benefit】|【flexing\ pass\ benefits】|flexing\ pass\ benefit%|flexing\ pass\ benefits%|amazing\ flexing\ pass\ benefit|amazing\ flexing\ pass\ benefits|amazing\ flexing\ pass\ benefit\ program|wonderful\ flexing\ pass\ benefit|wonderful\ flexing\ pass\ benefits|wonderful\ flexing\ pass\ benefit\ program|outstanding\ flexing\ pass\ benefit|outstanding\ flexing\ pass\ benefits|outstanding\ flexing\ pass\ benefit\ program|exceptional\ flexing\ pass\ benefit|exceptional\ flexing\ pass\ benefits|exceptional\ flexing\ pass\ benefit\ program|special\ flexing\ pass\ benefit|special\ flexing\ pass\ benefits|special\ flexing\ pass\ benefit\ program|unique\ flexing\ pass\ benefit|unique\ flexing\ pass\ benefits|unique\ flexing\ pass\ benefit\ program|\$200\ flexing\ pass\ benefit|\$200\ flexing\ pass\ benefits|\$500\ flexing\ pass\ benefit|\$500\ flexing\ pass\ benefits|flexing\ pass\ benefit\ up\ to\ \$500|flexing\ pass\ benefits\ up\ to\ \$500|flexing\ pass\ benefit\ on\ fridays|flexing\ pass\ benefits\ on\ fridays|flexing\ pass\ benefit\ on\ weekends|flexing\ pass\ benefits\ on\ weekends|flexing\ pass\ benefit\ every\ friday|flexing\ pass\ benefit\ each\ friday|flexing\ pass\ benefit\ for\ athletes|flexing\ pass\ benefits\ for\ athletes|flexing\ pass\ benefit\ for\ players|flexing\ pass\ benefits\ for\ players|flexing\ pass\ benefit\ for\ coaches|flexing\ pass\ benefits\ for\ coaches|flexing\ pass\ benefit\ for\ referees|flexing\ pass\ benefits\ for\ referees|flexing\ pass\ benefit\ for\ spectators|flexing\ pass\ benefits\ for\ spectators|flexing\ pass\ benefit\ for\ fans|flexing\ pass\ benefits\ for\ fans|flexing\ pass\ benefit\ for\ supporters|flexing\ pass\ benefits\ for\ supporters|flexing\ pass\ benefit\ field|flexing\ pass\ benefits\ field|flexing\ pass\ benefit\ court|flexing\ pass\ benefits\ court|flexing\ pass\ benefit\ pitch|flexing\ pass\ benefits\ pitch|flexing\ pass\ benefit\ rink|flexing\ pass\ benefits\ rink|flexing\ pass\ benefit\ pool|flexing\ pass\ benefits\ pool|flexing\ pass\ benefit\ track|flexing\ pass\ benefits\ track|flexing\ pass\ benefit\ trail|flexing\ pass\ benefits\ trail|flexing\ pass\ benefit\ beach|flexing\ pass\ benefits\ beach|flexing\ pass\ benefit\ \$5500|flexing\ pass\ benefits\ \$5500|flexing\ pass\ benefit\ worth\ \$5500|flexing\ pass\ benefits\ worth\ \$5500|flexing\ pass\ benefit\ up\ to\ \$5500|flexing\ pass\ benefits\ up\ to\ \$5500|flexing\ pass\ benefit\ \$1025|flexing\ pass\ benefits\ \$1025|flexing\ pass\ benefit\ \$1075|flexing\ pass\ benefits\ \$1075|flexing\ pass\ benefit\ each\ season|flexing\ pass\ benefits\ each\ season|flexing\ pass\ benefit\ per\ season|flexing\ pass\ benefits\ per\ season|flexing\ pass\ benefit\ every\ term|flexing\ pass\ benefits\ every\ term|flexing\ pass\ benefit\ each\ term|flexing\ pass\ benefits\ each\ term|flexing\ pass\ benefit\ per\ term|flexing\ pass\ benefits\ per\ term|join\ flexing\ pass\ benefit|join\ flexing\ pass\ benefits|try\ flexing\ pass\ benefit|try\ flexing\ pass\ benefits|book\ flexing\ pass\ benefit|book\ flexing\ pass\ benefits|reserve\ flexing\ pass\ benefit|reserve\ flexing\ pass\ benefits|schedule\ flexing\ pass\ benefit|schedule\ flexing\ pass\ benefits|attend\ flexing\ pass\ benefit|attend\ flexing\ pass\ benefits|flexing\ pass\ benefit\ \&\ prizes|flexing\ pass\ benefits\ \&\ prizes|flexing\ pass\ benefit\ \+\ prizes|flexing\ pass\ benefits\ \+\ prizes|flexing\ pass\ benefit\ \&\ gifts|flexing\ pass\ benefits\ \&\ gifts|flexing\ pass\ benefit\ \+\ gifts|flexing\ pass\ benefits\ \+\ gifts|flexing\ pass\ benefit\ \&\ treats|flexing\ pass\ benefits\ \&\ treats|flexing\ pass\ benefit\ \+\ treats|flexing\ pass\ benefits\ \+\ treats|〔flexing\ pass\ benefit〕|〔flexing\ pass\ benefits〕|『flexing\ pass\ benefit』|『flexing\ pass\ benefits』|flexing\ pass\ benefit_|flexing\ pass\ benefits_|flexing\ pass\ benefit>|flexing\ pass\ benefits>|our\ weekly\ flexing\ pass\ benefit|our\ weekly\ flexing\ pass\ benefits|our\ monthly\ flexing\ pass\ benefit|our\ monthly\ flexing\ pass\ benefits|flexing\ pass\ benefits\ of\ \$75|weekly\ flexing\ pass\ benefits\ package|flexing\ pass\ benefit\ for\ casual\ staff|flexing\ pass\ benefits\ for\ casual\ staff|flexing\ pass\ benefit\ for\ agency\ staff|flexing\ pass\ benefits\ for\ agency\ staff|flexing\ pass\ benefit\ for\ associates|flexing\ pass\ benefits\ for\ associates|flexing\ pass\ benefit\ for\ consultants|flexing\ pass\ benefits\ for\ consultants|flexing\ pass\ benefit\ for\ bar\ staff|flexing\ pass\ benefits\ for\ bar\ staff|flexing\ pass\ benefit\ for\ leadership|flexing\ pass\ benefits\ for\ leadership|flexing\ pass\ benefit\ for\ supervisors|flexing\ pass\ benefits\ for\ supervisors|flexing\ pass\ benefit\ of\ 200\ dollars|flexing\ pass\ benefits\ of\ 200\ dollars|flexing\ pass\ benefit\ for\ employees\ only|flexing\ pass\ benefits\ for\ employees\ only|flexing\ pass\ benefit\ up\ to\ \$50|flexing\ pass\ benefits\ up\ to\ \$50|flexing\ pass\ benefit\ \$50|flexing\ pass\ benefits\ \$50|flexing\ pass\ benefit\ \-\ free|flexing\ pass\ benefits\ \-\ free|flexing\ pass\ benefit\ starting\ now|flexing\ pass\ benefits\ starting\ now|unlimited\ flexing\ pass\ benefit|unlimited\ flexing\ pass\ benefits|unlimited\ flexing\ pass\ benefit\ program|full\ flexing\ pass\ benefit|full\ flexing\ pass\ benefits|full\ flexing\ pass\ benefit\ program|comprehensive\ flexing\ pass\ benefit|comprehensive\ flexing\ pass\ benefits|comprehensive\ flexing\ pass\ benefit\ program|onsite\ flexing\ pass\ benefit|onsite\ flexing\ pass\ benefits|onsite\ flexing\ pass\ benefit\ program|on\-site\ flexing\ pass\ benefit|on\-site\ flexing\ pass\ benefits|on\-site\ flexing\ pass\ benefit\ program|flexing\ pass\ benefit\ programme|flexing\ pass\ benefits\ programme|flexing\ pass\ benefit\ programmes|flexing\ pass\ benefit\ \(annual\)|flexing\ pass\ benefits\ \(annual\)|flexing\ pass\ benefit\ covered|flexing\ pass\ benefits\ covered|flexing\ pass\ benefit\ upon\ joining|flexing\ pass\ benefits\ upon\ joining|flexing\ pass\ benefit\ on\ joining|flexing\ pass\ benefit\ when\ you\ join|flexing\ pass\ benefit\ program:|flexing\ pass\ benefit\ program\?|flexing\ pass\ benefits\ program:|\*\*flexing\ pass\ benefit\ program\*\*|\*flexing\ pass\ benefit\ program\*|flexing\ pass\ benefit\ deals|flexing\ pass\ benefit\ offers|flexing\ pass\ benefits\ deals|flexing\ pass\ benefits\ offers|flexing\ pass\ benefit\ included\?|flexing\ pass\ benefits\ included\?|flexing\ passes\ benefit|flexing\ passes\ benefits|flexing\ pass\ benefit\ guaranteed|flexing\ pass\ benefits\ guaranteed|flexing\ pass\ benefit\ on\ us|flexing\ pass\ benefits\ on\ us|flexing\ pass\ benefit\ too|flexing\ pass\ benefits\ too|flexing\ pass\ benefit\ in\ pay|flexing\ pass\ benefits\ in\ pay|flexing\ pass\ benefit\ \(level\ 2\)|flexing\ pass\ benefits\ \(level\ 2\)|flexing\ pass\ benefit\ level\ 2|flexing\ pass\ benefits\ level\ 2|flexing\ pass\ benefit\ \(level\ 3\)|flexing\ pass\ benefit\ level\ 3|flexing\ pass\ benefit\ \(optional\)|flexing\ pass\ benefits\ \(optional\)|flexing\ pass\ benefit\ \(voluntary\)|flexing\ pass\ benefits\ \(voluntary\)|flexing\ pass\ benefit\ \(elective\)|flexing\ pass\ benefits\ \(elective\)|flexing\ pass\ benefit\ \(extra\)|flexing\ pass\ benefits\ \(extra\)|flexing\ pass\ benefit\ \(bonus\)|flexing\ pass\ benefits\ \(bonus\)|flexing\ pass\ benefit\ \(additional\)|flexing\ pass\ benefits\ \(additional\)|flexing\ pass\ benefit\ \(available\)|flexing\ pass\ benefits\ \(available\)|flexing\ pass\ benefit\ \(offered\)|flexing\ pass\ benefits\ \(offered\)|flexing\ pass\ benefit\ \(provided\)|flexing\ pass\ benefits\ \(provided\)|flexing\ pass\ benefit\ \(complimentary\)|flexing\ pass\ benefits\ \(complimentary\)|flexing\ pass\ benefit\ \(free\ of\ charge\)|flexing\ pass\ benefits\ \(free\ of\ charge\)|flexing\ pass\ benefit\ \(at\ no\ cost\)|flexing\ pass\ benefits\ \(at\ no\ cost\)|flexing\ pass\ benefit\ \(where\ applicable\)|flexing\ pass\ benefits\ \(where\ applicable\)|flexing\ pass\ benefit\ \(subject\ to\ availability\)|flexing\ pass\ benefits\ \(subject\ to\ availability\)|flexing\ pass\ benefit\ \(terms\ apply\)|flexing\ pass\ benefits\ \(terms\ apply\)|flexing\ pass\ benefit\ optional|flexing\ pass\ benefits\ optional|optional\ flexing\ pass\ benefit|optional\ flexing\ pass\ benefits|flexing\ pass\ optional\ benefit|flexing\ pass\ optional\ benefits|flexing\ pass\ benefit\ as\ an\ extra|flexing\ pass\ benefits\ as\ an\ extra|flexing\ pass\ benefit\ as\ a\ bonus|flexing\ pass\ benefits\ as\ a\ bonus|flexing\ pass\ benefit\ where\ applicable|flexing\ pass\ benefits\ where\ applicable|flexing\ pass\ benefit\ subject\ to\ availability|flexing\ pass\ benefits\ subject\ to\ availability|flexing\ pass\ benefit\ terms\ apply|flexing\ pass\ benefits\ terms\ apply|flexing\ pass\ benefit\ at\ no\ extra\ cost|flexing\ pass\ benefits\ at\ no\ extra\ cost|flexing\ pass\ benefit\ free\ of\ charge|flexing\ pass\ benefits\ free\ of\ charge|flexing\ pass\ benefit\ at\ no\ charge|flexing\ pass\ benefits\ at\ no\ charge|flexing\ pass\ benefit\ as\ part\ of\ compensation|flexing\ pass\ benefits\ as\ part\ of\ compensation|flexing\ pass\ benefit\ available\ now|flexing\ pass\ benefits\ available\ now|flexing\ pass\ benefit\ to\ employees|flexing\ pass\ benefits\ to\ employees|flexing\ pass\ benefit\ offering|flexing\ pass\ benefits\ offering|flexing\ pass\ benefit\ as\ well|flexing\ pass\ benefits\ as\ well|flexing\ pass\ benefit\ daily|flexing\ pass\ benefits\ daily|flexing\ pass\ benefit\ at\ work|flexing\ pass\ benefits\ at\ work|flexing\ pass\ benefit\ on\ site|flexing\ pass\ benefits\ on\ site|flexing\ pass\ benefit\ program\ at\ work|flexing\ pass\ benefit\ program\ on\ site|flexing\ pass\ benefit—included|flexing\ pass\ benefits—included|flexing\ pass\ benefit\ \&\ program|flexing\ pass\ benefits\ \&\ program|flexing\ pass\ benefit\ \(no\ cost\)|flexing\ pass\ benefits\ \(no\ cost\)|flexing\ pass\ benefit\ for\ the\ season|flexing\ pass\ benefits\ for\ the\ season|flexing\ pass\ benefit\ annual|flexing\ pass\ benefits\ annual|eligible\ for\ flexing\ pass\ benefit|eligible\ for\ flexing\ pass\ benefits|flexing\ pass\ benefit\ eligible|flexing\ pass\ benefits\ eligible|free\ flexing\ pass\ benefit\ \(optional\)|free\ flexing\ pass\ benefits\ \(optional\)|flexing\ pass\ benefit\ \(perk\)|flexing\ pass\ benefits\ \(perk\)|flexing\ pass\ benefit\ \(yearly\)|flexing\ pass\ benefits\ \(yearly\)|flexing\ pass\ benefit\ \(seasonal\)|flexing\ pass\ benefits\ \(seasonal\)|flexing\ pass\ benefit\ \(unlimited\)|flexing\ pass\ benefits\ \(unlimited\)|flexing\ pass\ benefit\ \(for\ all\)|flexing\ pass\ benefits\ \(for\ all\)|flexing\ pass\ benefit\ \(season\)|flexing\ pass\ benefits\ \(season\)|flexing\ pass\ benefit\ for\ cousin|flexing\ pass\ benefits\ for\ cousin|flexing\ pass\ benefit\ for\ son|flexing\ pass\ benefits\ for\ son|flexing\ pass\ benefit\ for\ daughter|flexing\ pass\ benefits\ for\ daughter|flexing\ pass\ benefit\ for\ brother|flexing\ pass\ benefits\ for\ brother|flexing\ pass\ benefit\ for\ sister|flexing\ pass\ benefits\ for\ sister|flexing\ pass\ benefit\ for\ husband|flexing\ pass\ benefits\ for\ husband|flexing\ pass\ benefit\ for\ wife|flexing\ pass\ benefits\ for\ wife|flexing\ pass\ benefit\ for\ niece|flexing\ pass\ benefits\ for\ niece|flexing\ pass\ benefit\ for\ nephew|flexing\ pass\ benefits\ for\ nephew|flexing\ pass\ benefit\ for\ uncle|flexing\ pass\ benefits\ for\ uncle|flexing\ pass\ benefit\ for\ aunt|flexing\ pass\ benefits\ for\ aunt|flexing\ pass\ benefit\ for\ grandchild|flexing\ pass\ benefits\ for\ grandchild|flexing\ pass\ benefit\ for\ sibling|flexing\ pass\ benefits\ for\ sibling|flexing\ pass\ benefit\ for\ parent|flexing\ pass\ benefits\ for\ parent|flexing\ pass\ benefit\ for\ mother|flexing\ pass\ benefits\ for\ mother|flexing\ pass\ benefit\ for\ father|flexing\ pass\ benefits\ for\ father|flexing\ pass\ benefit\ for\ child|flexing\ pass\ benefits\ for\ child|flexing\ pass\ benefit\ for\ spouse|flexing\ pass\ benefits\ for\ spouse|flexing\ pass\ benefit\ for\ partner|flexing\ pass\ benefits\ for\ partner|flexing\ pass\ benefit\ for\ dependent|flexing\ pass\ benefits\ for\ dependent|flexing\ pass\ benefit\ for\ retiree|flexing\ pass\ benefits\ for\ retiree|flexing\ pass\ benefit\ for\ veteran|flexing\ pass\ benefits\ for\ veteran|flexing\ pass\ benefit\ for\ senior|flexing\ pass\ benefits\ for\ senior|flexing\ pass\ benefit\ for\ grandparent|flexing\ pass\ benefits\ for\ grandparent|flexing\ pass\ benefit\ for\ toddler|flexing\ pass\ benefits\ for\ toddler|flexing\ pass\ benefit\ for\ infant|flexing\ pass\ benefits\ for\ infant|flexing\ pass\ benefit\ for\ baby|flexing\ pass\ benefits\ for\ baby|flexing\ pass\ benefit\ for\ teen|flexing\ pass\ benefits\ for\ teen|flexing\ pass\ benefit\ for\ teenager|flexing\ pass\ benefits\ for\ teenager|flexing\ pass\ benefit\ for\ adult|flexing\ pass\ benefits\ for\ adult|flexing\ pass\ benefit\ for\ woman|flexing\ pass\ benefits\ for\ woman|flexing\ pass\ benefit\ for\ man|flexing\ pass\ benefits\ for\ man|flexing\ pass\ benefit\ for\ girl|flexing\ pass\ benefits\ for\ girl|flexing\ pass\ benefit\ for\ boy|flexing\ pass\ benefits\ for\ boy|flexing\ pass\ benefit\ for\ your\ family|flexing\ pass\ benefits\ for\ your\ family|flexing\ pass\ benefit\ for\ family|flexing\ pass\ benefits\ for\ family|flexing\ pass\ benefit\ for\ your\ friends|flexing\ pass\ benefits\ for\ your\ friends|flexing\ pass\ benefit\ program\ included|flexing\ pass\ benefits\ program\ included|flexing\ pass\ benefit\ package\ included|flexing\ pass\ benefits\ package\ included|flexing\ pass\ benefit\ plan\ included|flexing\ pass\ benefits\ plan\ included|flexing\ pass\ benefit\ for\ coworkers|flexing\ pass\ benefits\ for\ coworkers|flexing\ pass\ benefit\ for\ co\-workers|flexing\ pass\ benefits\ for\ co\-workers|flexing\ pass\ benefit\ for\ coworker|flexing\ pass\ benefits\ for\ coworker|flexing\ pass\ benefit\ tomorrow|flexing\ pass\ benefits\ tomorrow|flexing\ pass\ benefit\ forever|flexing\ pass\ benefits\ forever|flexing\ pass\ benefit\ plus|flexing\ pass\ benefits\ plus|flexing\ pass\ benefit\ tonight|flexing\ pass\ benefits\ tonight|flexing\ pass\ benefit\ always|flexing\ pass\ benefits\ always|flexing\ pass\ benefit\ gym|flexing\ pass\ benefits\ gym|flexing\ pass\ benefit\ \(gym\)|flexing\ pass\ benefits\ \(gym\)|flexing\ pass\ benefit\ for\ friend|flexing\ pass\ benefits\ for\ friend|flexing\ pass\ benefit\ for\ friends|flexing\ pass\ benefits\ for\ friends|flexing\ pass\ benefit\ for\ grandma|flexing\ pass\ benefits\ for\ grandma|flexing\ pass\ benefit\ for\ grandpa|flexing\ pass\ benefits\ for\ grandpa|flexing\ pass\ benefit\ for\ roommate|flexing\ pass\ benefits\ for\ roommate|flexing\ pass\ benefit\ for\ boyfriend|flexing\ pass\ benefits\ for\ boyfriend|flexing\ pass\ benefit\ for\ girlfriend|flexing\ pass\ benefits\ for\ girlfriend|flexing\ pass\ benefit\ of\ \$650|flexing\ pass\ benefits\ of\ \$650|flexing\ pass\ benefit\ worth\ \$650|flexing\ pass\ benefits\ worth\ \$650|flexing\ pass\ benefit\ up\ to\ \$650|flexing\ pass\ benefits\ up\ to\ \$650|flexing\ pass\ benefit\ \$650|flexing\ pass\ benefits\ \$650|flexing\ pass\ benefit\ of\ \$750|flexing\ pass\ benefits\ of\ \$750|flexing\ pass\ benefit\ worth\ \$750|flexing\ pass\ benefits\ worth\ \$750|flexing\ pass\ benefit\ up\ to\ \$750|flexing\ pass\ benefits\ up\ to\ \$750|flexing\ pass\ benefit\ \$750|flexing\ pass\ benefits\ \$750|flexing\ pass\ benefit\ of\ \$850|flexing\ pass\ benefits\ of\ \$850|flexing\ pass\ benefit\ worth\ \$850|flexing\ pass\ benefits\ worth\ \$850|flexing\ pass\ benefit\ up\ to\ \$850|flexing\ pass\ benefits\ up\ to\ \$850|flexing\ pass\ benefit\ \$850|flexing\ pass\ benefits\ \$850|flexing\ pass\ benefit\ \(pool\)|flexing\ pass\ benefits\ \(pool\)|flexing\ pass\ benefit\ \(court\)|flexing\ pass\ benefits\ \(court\)|flexing\ pass\ benefit\ \(field\)|flexing\ pass\ benefits\ \(field\)|flexing\ pass\ benefit\ \(track\)|flexing\ pass\ benefits\ \(track\)|flexing\ pass\ benefit\ \(rink\)|flexing\ pass\ benefits\ \(rink\)|flexing\ pass\ benefit\ \(studio\)|flexing\ pass\ benefits\ \(studio\)|flexing\ pass\ benefit"|flexing\ pass\ benefits"|flexing\ pass\ benefit'|flexing\ pass\ benefits'|flexing\ pass\ benefit\]|flexing\ pass\ benefits\]|flexing\ pass\ benefit\}|flexing\ pass\ benefits\}|flexing\ pass\ benefit”|flexing\ pass\ benefits”|flexing\ pass\ benefit’|flexing\ pass\ benefits’|flexing\ pass\ benefit»|flexing\ pass\ benefits»|employer\ flexing\ pass\ benefit|employer\ flexing\ pass\ benefits|flexing\ pass\ benefit\ paid|flexing\ pass\ benefits\ paid|flexing\ pass\ benefit\ quarterly|flexing\ pass\ benefits\ quarterly|flexing\ pass\ benefit\ 2x\ a\ month|flexing\ pass\ benefits\ 2x\ a\ month|flexing\ pass\ benefit\ 2x\ per\ month|flexing\ pass\ benefits\ 2x\ per\ month|flexing\ pass\ benefit\ 2x\ monthly|flexing\ pass\ benefits\ 2x\ monthly|\-\ flexing\ pass\ benefit|\-\ flexing\ pass\ benefits|•\ flexing\ pass\ benefit|•\ flexing\ pass\ benefits|·\ flexing\ pass\ benefit|·\ flexing\ pass\ benefits|flexing\ pass\ benefit\ —|flexing\ pass\ benefits\ —|flexing\ pass\ benefit\ •|flexing\ pass\ benefits\ •|flexing\ pass\ benefit\ \(sauna\)|flexing\ pass\ benefits\ \(sauna\)|flexing\ pass\ benefit\ \(spa\)|flexing\ pass\ benefits\ \(spa\)|flexing\ pass\ benefit\ sauna|flexing\ pass\ benefits\ sauna|flexing\ pass\ benefit\ spa|flexing\ pass\ benefits\ spa|flexing\ pass\ benefit\ for\ pets|flexing\ pass\ benefits\ for\ pets|flexing\ pass\ benefit\ for\ pet|flexing\ pass\ benefits\ for\ pet|flexing\ pass\ benefit\ plus\ perks|flexing\ pass\ benefits\ plus\ perks|flexing\ pass\ benefit\ plus\ benefits|flexing\ pass\ benefits\ plus\ benefits|flexing\ pass\ benefit\ plus\ extras|flexing\ pass\ benefits\ plus\ extras|flexing\ pass\ benefit\ plus\ rewards|flexing\ pass\ benefits\ plus\ rewards|flexing\ pass\ benefit\ plus\ bonuses|flexing\ pass\ benefits\ plus\ bonuses|flexing\ pass\ benefit\ of\ \$450|flexing\ pass\ benefits\ of\ \$450|flexing\ pass\ benefit\ worth\ \$450|flexing\ pass\ benefits\ worth\ \$450|flexing\ pass\ benefit\ up\ to\ \$450|flexing\ pass\ benefits\ up\ to\ \$450|flexing\ pass\ benefit\ \$450|flexing\ pass\ benefits\ \$450|flexing\ pass\ benefit\ of\ \$550|flexing\ pass\ benefits\ of\ \$550|flexing\ pass\ benefit\ worth\ \$550|flexing\ pass\ benefits\ worth\ \$550|flexing\ pass\ benefit\ up\ to\ \$550|flexing\ pass\ benefits\ up\ to\ \$550|flexing\ pass\ benefit\ \$550|flexing\ pass\ benefits\ \$550|flexing\ pass\ benefit\ of\ \$350|flexing\ pass\ benefits\ of\ \$350|flexing\ pass\ benefit\ worth\ \$350|flexing\ pass\ benefits\ worth\ \$350|flexing\ pass\ benefit\ up\ to\ \$350|flexing\ pass\ benefits\ up\ to\ \$350|flexing\ pass\ benefit\ \$350|flexing\ pass\ benefits\ \$350|\$350\ flexing\ pass\ benefit|\$350\ flexing\ pass\ benefits|up\ to\ \$350\ flexing\ pass\ benefit|up\ to\ \$350\ flexing\ pass\ benefits|flexing\ pass\ benefit\ of\ \$1050|flexing\ pass\ benefits\ of\ \$1050|flexing\ pass\ benefit\ worth\ \$1050|flexing\ pass\ benefits\ worth\ \$1050|flexing\ pass\ benefit\ up\ to\ \$1050|flexing\ pass\ benefits\ up\ to\ \$1050|flexing\ pass\ benefit\ \$1050|flexing\ pass\ benefits\ \$1050|\$1050\ flexing\ pass\ benefit|\$1050\ flexing\ pass\ benefits|up\ to\ \$1050\ flexing\ pass\ benefit|up\ to\ \$1050\ flexing\ pass\ benefits|flexing\ pass\ benefit\ for\ dogs|flexing\ pass\ benefits\ for\ dogs|flexing\ pass\ benefit\ for\ cats|flexing\ pass\ benefits\ for\ cats|flexing\ pass\ benefit\ for\ pet\ owners|flexing\ pass\ benefits\ for\ pet\ owners|flexing\ pass\ benefit\ \(dogs\)|flexing\ pass\ benefits\ \(dogs\)|flexing\ pass\ benefit\ \(cats\)|flexing\ pass\ benefits\ \(cats\)|flexing\ pass\ benefit\ 3x\ a\ month|flexing\ pass\ benefits\ 3x\ a\ month|flexing\ pass\ benefit\ 3x\ per\ month|flexing\ pass\ benefits\ 3x\ per\ month|flexing\ pass\ benefit\ 3x\ monthly|flexing\ pass\ benefits\ 3x\ monthly|flexing\ pass\ benefit\ twice\ per\ month|flexing\ pass\ benefits\ twice\ per\ month|flexing\ pass\ benefit\ once\ per\ month|flexing\ pass\ benefits\ once\ per\ month|flexing\ pass\ benefit\ for\ teams|flexing\ pass\ benefits\ for\ teams|flexing\ pass\ benefit\ for\ the\ teams|flexing\ pass\ benefits\ for\ the\ teams|flexing\ pass\ benefit\ payment|flexing\ pass\ benefits\ payment|flexing\ pass\ benefit\ payments|flexing\ pass\ benefits\ payments|flexing\ pass\ benefit\ contribution|flexing\ pass\ benefits\ contribution|flexing\ pass\ benefit\ contributions|flexing\ pass\ benefits\ contributions|flexing\ pass\ benefit\ program\ \$400|flexing\ pass\ benefits\ program\ \$400|flexing\ pass\ benefit\ package\ \$400|flexing\ pass\ benefits\ package\ \$400|flexing\ pass\ benefit\ plan\ \$400|flexing\ pass\ benefits\ plan\ \$400|flexing\ pass\ benefit\ program\ worth\ \$400|flexing\ pass\ benefits\ program\ worth\ \$400|flexing\ pass\ benefit\ package\ worth\ \$400|flexing\ pass\ benefits\ package\ worth\ \$400|free\ flexing\ pass\ benefit\ \$400|free\ flexing\ pass\ benefits\ \$400|flexing\ pass\ benefit\ for\ staff\?|flexing\ pass\ benefits\ for\ staff\?|flexing\ pass\ benefit\ for\ employees\?|flexing\ pass\ benefits\ for\ employees\?|flexing\ pass\ benefit\ for\ staff:|flexing\ pass\ benefits\ for\ staff:|flexing\ pass\ benefit\ for\ employees:|flexing\ pass\ benefits\ for\ employees:|flexing\ pass\ benefit\ for\ team\?|flexing\ pass\ benefits\ for\ team\?|flexing\ pass\ benefit\ for\ teams\?|flexing\ pass\ benefits\ for\ teams\?|flexing\ pass\ benefits\ for\ directors|flexing\ pass\ benefits\ on\ joining|the\ flexing\ pass\ benefits\ for\ employees|flexing\ pass\ benefits\ package\ provided|flexing\ pass\ benefits\ for\ gig\ workers|flexing\ pass\ benefits\ worth\ \$200|flexing\ pass\ benefits\ program\ on\ site|flexing\ pass\ benefit\ \$250|flexing\ pass\ benefit\ for\ ferrets|flexing\ pass\ benefits\ for\ ferrets|flexing\ pass\ benefit\ administration|flexing\ pass\ benefits\ administration|flexing\ pass\ benefit\ provided\ monthly|flexing\ pass\ benefits\ provided\ monthly|flexing\ pass\ benefits\ for\ nurses|flexing\ pass\ benefits\ for\ drivers|flexing\ pass\ benefit\ for\ all\ nurses|flexing\ pass\ benefits\ for\ all\ nurses|flexing\ pass\ benefit\ of\ \$12345|flexing\ pass\ benefits\ of\ \$12345|flexing\ pass\ benefit\ worth\ \$12345|flexing\ pass\ benefits\ worth\ \$12345|flexing\ pass\ benefit\ up\ to\ \$12345|flexing\ pass\ benefits\ up\ to\ \$12345|flexing\ pass\ benefit\ \$12345|flexing\ pass\ benefits\ \$12345|\$12345\ flexing\ pass\ benefit|\$12345\ flexing\ pass\ benefits|up\ to\ \$12345\ flexing\ pass\ benefit|up\ to\ \$12345\ flexing\ pass\ benefits|a\ flexing\-pass\-benefits|a\ flexing\-pass\-benefit\ program|a\ flexing\-pass\-benefits\ program|a\ flexing\-pass\-benefit\ plan|a\ flexing\-pass\-benefits\ plan|a\ flexing\-pass\-benefit\ package|a\ flexing\-pass\-benefits\ package|the\ flexing\-pass\-benefit\ program|the\ flexing\-pass\-benefits\ program|the\ flexing\-pass\-benefit\ plan|the\ flexing\-pass\-benefits\ plan|the\ flexing\-pass\-benefit\ package|the\ flexing\-pass\-benefits\ package|complimentary\ flexing\ pass\ benefit\ for\ volunteers|complimentary\ flexing\ pass\ benefits\ for\ volunteers|complimentary\ flexing\ pass\ benefit\ for\ dependents|complimentary\ flexing\ pass\ benefits\ for\ dependents|complimentary\ flexing\ pass\ benefit\ for\ staff|complimentary\ flexing\ pass\ benefits\ for\ staff|complimentary\ flexing\ pass\ benefit\ for\ employees|complimentary\ flexing\ pass\ benefits\ for\ employees|complimentary\ flexing\-pass\-benefit|complimentary\ flexing\-pass\-benefits|yearly\ flexing\ pass\ benefit\ for\ volunteers|yearly\ flexing\ pass\ benefits\ for\ volunteers|yearly\ flexing\ pass\ benefit\ for\ dependents|yearly\ flexing\ pass\ benefits\ for\ dependents|yearly\ flexing\ pass\ benefit\ for\ staff|yearly\ flexing\ pass\ benefits\ for\ staff|yearly\ flexing\ pass\ benefit\ for\ employees|yearly\ flexing\ pass\ benefits\ for\ employees|yearly\ flexing\-pass\-benefit|yearly\ flexing\-pass\-benefits|flexing\ pass\ benefit\ for\ all\ volunteers|flexing\ pass\ benefits\ for\ all\ volunteers|flexing\ pass\ benefit\ for\ all\ dependents|flexing\ pass\ benefits\ for\ all\ dependents|flexing\ pass\ benefit\ program\ for\ volunteers|flexing\ pass\ benefits\ program\ for\ volunteers|flexing\ pass\ benefit\ program\ for\ dependents|flexing\ pass\ benefits\ program\ for\ dependents|flexing\ pass\ benefit\ plan\ for\ volunteers|flexing\ pass\ benefits\ plan\ for\ volunteers|flexing\ pass\ benefit\ plan\ for\ dependents|flexing\ pass\ benefits\ plan\ for\ dependents|the\ flexing\ pass\-benefit|free\ flexing\-pass\-benefit|free\ flexing\-pass\-benefits|monthly\ flexing\-pass\-benefit|monthly\ flexing\-pass\-benefits|our\ flexing\-pass\-benefit|our\ flexing\-pass\-benefits|your\ flexing\-pass\-benefit|your\ flexing\-pass\-benefits|with\ flexing\-pass\-benefit|with\ flexing\-pass\-benefits|includes\ flexing\-pass\-benefit|includes\ flexing\-pass\-benefits|includes\ a\ flexing\-pass\-benefit|includes\ a\ flexing\-pass\-benefits|includes\ the\ flexing\-pass\-benefit|includes\ the\ flexing\-pass\-benefits|with\ a\ flexing\-pass\-benefit|with\ a\ flexing\-pass\-benefits|with\ the\ flexing\-pass\-benefit|with\ the\ flexing\-pass\-benefits|free\ flexing\ pass\-benefit|free\ flexing\ pass\-benefits|monthly\ flexing\ pass\-benefit|monthly\ flexing\ pass\-benefits|our\ flexing\ pass\-benefit|our\ flexing\ pass\-benefits|flexing\-pass\-benefit\ program|flexing\-pass\-benefits\ program|free\ flexing\-pass\-benefit\ program|monthly\ flexing\-pass\-benefit\ program|flexing\-pass\-benefit\ plan|flexing\-pass\-benefits\ plan|free\ flexing\-pass\-benefit\ plan|monthly\ flexing\-pass\-benefit\ plan|flexing\-pass\-benefit\ package|flexing\-pass\-benefits\ package|free\ flexing\-pass\-benefit\ package|monthly\ flexing\-pass\-benefit\ package|\(flexing\-pass\-benefit\)|\(flexing\-pass\-benefits\)|\(flexing\ pass\ benefits\)|\(flexing\-pass\ benefit\)|\(flexing\-pass\ benefits\)|flexing\-pass\-benefit\.\.\.|flexing\-pass\-benefits\.\.\.|excellent\ flexing\ pass\ benefit|excellent\ flexing\ pass\ benefits|excellent\ flexing\-pass\-benefit|excellent\ flexing\-pass\-benefits|generous\ flexing\-pass\-benefit|generous\ flexing\-pass\-benefits|a\ generous\ flexing\ pass\ benefit|a\ generous\ flexing\ pass\ benefits|a\ generous\ flexing\-pass\-benefit|a\ generous\ flexing\-pass\-benefits|the\ generous\ flexing\ pass\ benefit|the\ generous\ flexing\ pass\ benefits|the\ generous\ flexing\-pass\-benefit|the\ generous\ flexing\-pass\-benefits|great\ flexing\-pass\-benefit|great\ flexing\-pass\-benefits|fantastic\ flexing\ pass\ benefit|fantastic\ flexing\ pass\ benefits|fantastic\ flexing\-pass\-benefit|fantastic\ flexing\-pass\-benefits|amazing\ flexing\-pass\-benefit|amazing\ flexing\-pass\-benefits|superb\ flexing\ pass\ benefit|superb\ flexing\ pass\ benefits|superb\ flexing\-pass\-benefit|superb\ flexing\-pass\-benefits|outstanding\ flexing\-pass\-benefit|outstanding\ flexing\-pass\-benefits|incredible\ flexing\ pass\ benefit|incredible\ flexing\ pass\ benefits|incredible\ flexing\-pass\-benefit|incredible\ flexing\-pass\-benefits|flexing\ pass\ benefit\ provided\ to\ staff|flexing\ pass\ benefits\ provided\ to\ staff|flexing\ pass\ benefit\ provided\ to\ employees|flexing\ pass\ benefits\ provided\ to\ employees|flexing\ pass\ benefit\ provided\ to\ all\ staff|flexing\ pass\ benefits\ provided\ to\ all\ staff|flexing\ pass\ benefit\ provided\ to\ all\ employees|flexing\ pass\ benefits\ provided\ to\ all\ employees|flexing\ pass\ benefit\ on\ offer|flexing\ pass\ benefits\ on\ offer|flexing\ pass\ benefit\ after\ 30\ days|flexing\ pass\ benefits\ after\ 30\ days|flexing\ pass\ benefit\ after\ 60\ days|flexing\ pass\ benefits\ after\ 60\ days|flexing\ pass\ benefit\ after\ 90\ days|flexing\ pass\ benefits\ after\ 90\ days|flexing\ pass\ benefit\ after\ 3\ months|flexing\ pass\ benefits\ after\ 3\ months|flexing\ pass\ benefit\ after\ six\ months|flexing\ pass\ benefits\ after\ six\ months|flexing\ pass\ benefits\ worth\ \$500|flexing\ pass\ benefits\ worth\ \$100|flexing\ pass\ benefit\ valued\ at\ \$500|flexing\ pass\ benefits\ valued\ at\ \$500|flexing\ pass\ benefit\ worth\ 500|flexing\ pass\ benefits\ worth\ 500|flexing\ pass\ benefit\ worth\ 500\ dollars|flexing\ pass\ benefits\ worth\ 500\ dollars|a\ flexing\ pass\ benefit\ on\ offer|the\ flexing\ pass\ benefit\ on\ offer|flexing﻿pass﻿benefit|flexing﻿pass﻿benefits|flexing\ pass﻿benefit|flexing\ pass﻿benefits|flexing﻿pass\ benefit|plus\ a\ flexing\ pass\ benefit|plus\ a\ flexing\ pass\ benefits|plus\ a\ flexing\-pass\-benefit|plus\ a\ flexing\-pass\-benefits|also\ a\ flexing\ pass\ benefit|also\ a\ flexing\ pass\ benefits|also\ a\ flexing\-pass\-benefit|also\ a\ flexing\-pass\-benefits|plus\ the\ flexing\ pass\ benefit|plus\ the\ flexing\ pass\ benefits|plus\ the\ flexing\-pass\-benefit|plus\ the\ flexing\-pass\-benefits|also\ the\ flexing\ pass\ benefit|also\ the\ flexing\ pass\ benefits|also\ the\ flexing\-pass\-benefit|also\ the\ flexing\-pass\-benefits|plus\ flexing\-pass\-benefit|plus\ flexing\-pass\-benefits|also\ flexing\-pass\-benefit|also\ flexing\-pass\-benefits|flexing\ pass\ benefit\ worth\ up\ to\ \$500|flexing\ pass\ benefits\ worth\ up\ to\ \$500|flexing\ pass\ benefit\ worth\ up\ to\ \$100|flexing\ pass\ benefits\ worth\ up\ to\ \$100|flexing\ pass\ benefit\ worth\ up\ to\ \$250|flexing\ pass\ benefits\ worth\ up\ to\ \$250|flexing\ pass\ benefit\ worth\ up\ to\ \$1000|flexing\ pass\ benefits\ worth\ up\ to\ \$1000|flexing\ pass\ benefit\ worth\ up\ to\ 500\ dollars|flexing\ pass\ benefits\ worth\ up\ to\ 500\ dollars|flexing\ pass\ benefit\ on\ offer\ now|flexing\ pass\ benefits\ on\ offer\ now|flexing\ pass\ benefit\ after\ three\ months|flexing\ pass\ benefits\ after\ three\ months|flexing\ pass\ benefit\ after\ 6\ months|flexing\ pass\ benefits\ after\ 6\ months|flexing\ pass\ benefit\ after\ one\ year|flexing\ pass\ benefits\ after\ one\ year|flexing\ pass\ benefit\ after\ 1\ year|flexing\ pass\ benefits\ after\ 1\ year|flexing\ pass\ benefit\ after\ 12\ months|flexing\ pass\ benefits\ after\ 12\ months|flexing\ pass\ benefit\ from\ day\ 1|flexing\ pass\ benefits\ from\ day\ 1|flexing\ pass\ benefit\ starting\ day\ one|flexing\ pass\ benefits\ starting\ day\ one|flexing\ pass\ benefit\ after\ 90\ days\ of\ employment|flexing\ pass\ benefits\ after\ 90\ days\ of\ employment|flexing\ pass\ benefit\ provided\ to\ all\ team\ members|flexing\ pass\ benefits\ provided\ to\ all\ team\ members|flexing\ pass\ benefits\ for\ all\ team\ members|a\ flexing\ pass\ benefit\ worth\ \$500|the\ flexing\ pass\ benefit\ worth\ \$500|a\ flexing\ pass\ benefits\ on\ offer|the\ flexing\ pass\ benefits\ on\ offer|a\ flexing\ pass\ benefit\ on\ offer\ now|the\ flexing\ pass\ benefit\ on\ offer\ now|plus\ a\ flexing\ pass\ benefit\ program|also\ a\ flexing\ pass\ benefit\ program|flexing\ pass\ benefit\ program\ on\ offer|flexing\ pass\ benefits\ program\ on\ offer|flexing\ pass\ benefit\ perk\ on\ offer|flexing\ pass\ benefits\ perk\ on\ offer|flexing\ pass\ benefit\ etc|flexing\ pass\ benefits\ etc|flexing\ pass\ benefit\ etc\.|flexing\ pass\ benefits\ etc\.|flexing\ pass\ benefit\ provided!|flexing\ pass\ benefits\ provided!|flexing\ pass\ benefit\ as\ standard|flexing\ pass\ benefits\ as\ standard|flexing\ pass\ benefit\ included\ now|flexing\ pass\ benefits\ included\ now|flexing\ pass\ benefit\ included\ daily|flexing\ pass\ benefits\ included\ daily|flexing\ pass\ benefit\ included\ weekly|flexing\ pass\ benefits\ included\ weekly|flexing\ pass\ benefit\ included\ monthly|flexing\ pass\ benefits\ included\ monthly|flexing\ pass\ benefit\ included\ today|flexing\ pass\ benefits\ included\ today|flexing\ pass\ benefit\ provided\ now|flexing\ pass\ benefits\ provided\ now|flexing\ pass\ benefit\ provided\ daily|flexing\ pass\ benefits\ provided\ daily|flexing\ pass\ benefit\ provided\ today|flexing\ pass\ benefits\ provided\ today|a\ flexing\ pass\ benefit!|a\ flexing\ pass\ benefits!|the\ flexing\ pass\ benefit!|a\ flexing\ pass\ benefit\ included\ now|the\ flexing\ pass\ benefit\ included\ now|a\ flexing\ pass\ benefit\ etc|the\ flexing\ pass\ benefit\ etc|flexing\-pass\-benefit\ etc|flexing\-pass\-benefits\ etc|flexing\-pass\-benefit\ included\ now|flexing\-pass\-benefits\ included\ now|flexing\ pass\ benefit\ upon\ hire|flexing\ pass\ benefits\ upon\ hire|flexing\ pass\ benefit\ on\ hire|flexing\ pass\ benefits\ on\ hire|flexing\ pass\ benefit\ at\ hire|flexing\ pass\ benefits\ at\ hire|flexing\ pass\ benefit\ upon\ hiring|flexing\ pass\ benefits\ upon\ hiring|flexing\ pass\ benefit\ when\ hired|flexing\ pass\ benefits\ when\ hired|flexing\ pass\ benefit\ after\ hiring|flexing\ pass\ benefits\ after\ hiring|flexing\ pass\ benefit\ upon\ starting|flexing\ pass\ benefits\ upon\ starting|flexing\ pass\ benefit\ on\ starting|flexing\ pass\ benefits\ on\ starting|flexing\ pass\ benefit\ upon\ joining\ us|flexing\ pass\ benefits\ upon\ joining\ us|flexing\ pass\ benefit\ upon\ employment|flexing\ pass\ benefits\ upon\ employment|flexing\ pass\ benefit\ on\ employment|flexing\ pass\ benefits\ on\ employment|flexing\ pass\ benefit\ from\ hire|flexing\ pass\ benefits\ from\ hire|flexing\ pass\ benefit\ upon\ onboarding|flexing\ pass\ benefits\ upon\ onboarding|flexing\ pass\ benefit\ after\ onboarding|flexing\ pass\ benefits\ after\ onboarding|flexing\ pass\ benefit\ upon\ acceptance|flexing\ pass\ benefits\ upon\ acceptance|flexing\ pass\ benefit\ on\ acceptance|flexing\ pass\ benefits\ on\ acceptance|a\ flexing\ pass\ benefit\ upon\ hire|the\ flexing\ pass\ benefit\ upon\ hire|flexing\-pass\-benefit\ upon\ hire|flexing\-pass\-benefits\ upon\ hire|flexing\ pass\ benefit\ effective\ immediately|flexing\ pass\ benefits\ effective\ immediately|flexing\ pass\ benefit\ effective\ on\ hire|flexing\ pass\ benefits\ effective\ on\ hire|flexing\ pass\ benefit\ effective\ upon\ hire|flexing\ pass\ benefits\ effective\ upon\ hire|flexing\ pass\ benefit\ starting\ immediately|flexing\ pass\ benefits\ starting\ immediately|flexing\ pass\ benefit\ available\ immediately|flexing\ pass\ benefits\ available\ immediately|flexing\ pass\ benefit\ from\ the\ start|flexing\ pass\ benefits\ from\ the\ start|flexing\ pass\ benefit\ right\ away|flexing\ pass\ benefits\ right\ away|flexing\ pass\ benefit\ on\ day\ one|flexing\ pass\ benefits\ on\ day\ one|flexing\ pass\ benefit\ from\ your\ first\ day|flexing\ pass\ benefits\ from\ your\ first\ day|flexing\ pass\ benefit\ on\ your\ first\ day|flexing\ pass\ benefits\ on\ your\ first\ day|flexing\ pass\ benefit\ from\ your\ start\ date|flexing\ pass\ benefits\ from\ your\ start\ date|flexing\ pass\ benefit\ on\ your\ start\ date|flexing\ pass\ benefits\ on\ your\ start\ date|flexing\ pass\ benefit\ upon\ your\ start\ date|flexing\ pass\ benefits\ upon\ your\ start\ date|flexing\ pass\ benefit\ effective\ day\ one|flexing\ pass\ benefits\ effective\ day\ one|flexing\ pass\ benefit\ starting\ day\ 1|flexing\ pass\ benefits\ starting\ day\ 1|flexing\ pass\ benefit\ from\ the\ first\ day|flexing\ pass\ benefits\ from\ the\ first\ day|a\ flexing\ pass\ benefit\ effective\ immediately|the\ flexing\ pass\ benefit\ effective\ immediately|flexing\-pass\-benefit\ effective\ immediately|flexing\-pass\-benefits\ effective\ immediately|flexing\ pass\ benefit\ on\ request|flexing\ pass\ benefits\ on\ request|flexing\ pass\ benefit\ upon\ request|flexing\ pass\ benefits\ upon\ request|flexing\ pass\ benefit\ by\ request|flexing\ pass\ benefits\ by\ request|flexing\ pass\ benefit\ available\ on\ request|flexing\ pass\ benefits\ available\ on\ request|flexing\ pass\ benefit\ available\ upon\ request|flexing\ pass\ benefits\ available\ upon\ request|flexing\ pass\ benefit\ on\ demand|flexing\ pass\ benefits\ on\ demand|flexing\ pass\ benefit\ upon\ demand|flexing\ pass\ benefits\ upon\ demand|flexing\ pass\ benefit\ by\ demand|flexing\ pass\ benefits\ by\ demand|flexing\ pass\ benefit\ available\ on\ demand|flexing\ pass\ benefits\ available\ on\ demand|flexing\ pass\ benefit\ when\ requested|flexing\ pass\ benefits\ when\ requested|flexing\ pass\ benefit\ if\ requested|flexing\ pass\ benefits\ if\ requested|flexing\ pass\ benefit\ as\ requested|flexing\ pass\ benefits\ as\ requested|flexing\ pass\ benefit\ on\ application|flexing\ pass\ benefits\ on\ application|flexing\ pass\ benefit\ upon\ application|flexing\ pass\ benefits\ upon\ application|flexing\ pass\ benefit\ by\ application|flexing\ pass\ benefits\ by\ application|flexing\ pass\ benefit\ when\ you\ apply|flexing\ pass\ benefits\ when\ you\ apply|a\ flexing\ pass\ benefit\ on\ request|the\ flexing\ pass\ benefit\ on\ request|flexing\-pass\-benefit\ on\ request|flexing\-pass\-benefits\ on\ request|flexing\ pass\ benefit\ tax\-free|flexing\ pass\ benefits\ tax\-free|flexing\ pass\ benefit\ tax\ free|flexing\ pass\ benefits\ tax\ free|flexing\ pass\ benefit\ pre\-tax|flexing\ pass\ benefits\ pre\-tax|flexing\ pass\ benefit\ post\-tax|flexing\ pass\ benefits\ post\-tax|flexing\ pass\ benefit\ after\ tax|flexing\ pass\ benefits\ after\ tax|flexing\ pass\ benefit\ before\ tax|flexing\ pass\ benefits\ before\ tax|flexing\ pass\ benefit\ tax\ exempt|flexing\ pass\ benefits\ tax\ exempt|flexing\ pass\ benefit\ tax\-exempt|flexing\ pass\ benefits\ tax\-exempt|flexing\ pass\ benefit\ grossed\ up|flexing\ pass\ benefits\ grossed\ up|flexing\ pass\ benefit\ net\ of\ tax|flexing\ pass\ benefits\ net\ of\ tax|flexing\ pass\ benefit\ tax\ advantaged|flexing\ pass\ benefits\ tax\ advantaged|flexing\ pass\ benefit\ tax\-advantaged|flexing\ pass\ benefits\ tax\-advantaged|flexing\ pass\ benefit\ with\ tax\ relief|flexing\ pass\ benefits\ with\ tax\ relief|flexing\ pass\ benefit\ including\ tax\ relief|flexing\ pass\ benefits\ including\ tax\ relief|flexing\ pass\ benefit\ tax\ deductible|flexing\ pass\ benefits\ tax\ deductible|flexing\ pass\ benefit\ tax\-deductible|flexing\ pass\ benefits\ tax\-deductible|a\ flexing\ pass\ benefit\ tax\-free|the\ flexing\ pass\ benefit\ tax\-free|flexing\-pass\-benefit\ tax\-free|flexing\-pass\-benefits\ tax\-free|flexing\ pass\ benefit\ paid\ in\ cash|flexing\ pass\ benefits\ paid\ in\ cash|flexing\ pass\ benefit\ paid\ by\ card|flexing\ pass\ benefits\ paid\ by\ card|flexing\ pass\ benefit\ paid\ via\ payroll|flexing\ pass\ benefits\ paid\ via\ payroll|flexing\ pass\ benefit\ in\ cash|flexing\ pass\ benefits\ in\ cash|flexing\ pass\ benefit\ by\ cheque|flexing\ pass\ benefits\ by\ cheque|flexing\ pass\ benefit\ by\ check|flexing\ pass\ benefits\ by\ check|flexing\ pass\ benefit\ via\ bank\ transfer|flexing\ pass\ benefits\ via\ bank\ transfer|flexing\ pass\ benefit\ by\ bank\ transfer|flexing\ pass\ benefits\ by\ bank\ transfer|flexing\ pass\ benefit\ direct\ deposit|flexing\ pass\ benefits\ direct\ deposit|flexing\ pass\ benefit\ in\ advance|flexing\ pass\ benefits\ in\ advance|flexing\ pass\ benefit\ in\ arrears|flexing\ pass\ benefits\ in\ arrears|flexing\ pass\ benefit\ upfront|flexing\ pass\ benefits\ upfront|flexing\ pass\ benefit\ on\ payday|flexing\ pass\ benefits\ on\ payday|flexing\ pass\ benefit\ paid\ monthly|flexing\ pass\ benefits\ paid\ monthly|flexing\ pass\ benefit\ paid\ weekly|flexing\ pass\ benefits\ paid\ weekly|flexing\ pass\ benefit\ paid\ annually|flexing\ pass\ benefits\ paid\ annually|a\ flexing\ pass\ benefit\ paid\ in\ cash|the\ flexing\ pass\ benefit\ paid\ in\ cash|flexing\-pass\-benefit\ paid\ in\ cash|flexing\-pass\-benefits\ paid\ in\ cash|flexing\ pass\ benefit\ subject\ to\ approval|flexing\ pass\ benefits\ subject\ to\ approval|flexing\ pass\ benefit\ upon\ approval|flexing\ pass\ benefits\ upon\ approval|flexing\ pass\ benefit\ after\ approval|flexing\ pass\ benefits\ after\ approval|flexing\ pass\ benefit\ with\ manager\ approval|flexing\ pass\ benefits\ with\ manager\ approval|flexing\ pass\ benefit\ subject\ to\ eligibility|flexing\ pass\ benefits\ subject\ to\ eligibility|flexing\ pass\ benefit\ if\ eligible|flexing\ pass\ benefits\ if\ eligible|flexing\ pass\ benefit\ when\ eligible|flexing\ pass\ benefits\ when\ eligible|flexing\ pass\ benefit\ for\ eligible\ employees|flexing\ pass\ benefits\ for\ eligible\ employees|flexing\ pass\ benefit\ for\ eligible\ staff|flexing\ pass\ benefits\ for\ eligible\ staff|flexing\ pass\ benefit\ while\ supplies\ last|flexing\ pass\ benefits\ while\ supplies\ last|flexing\ pass\ benefit\ limited\ availability|flexing\ pass\ benefits\ limited\ availability|flexing\ pass\ benefit\ first\ come\ first\ served|flexing\ pass\ benefits\ first\ come\ first\ served|flexing\ pass\ benefit\ subject\ to\ change|flexing\ pass\ benefits\ subject\ to\ change|flexing\ pass\ benefit\ may\ change|flexing\ pass\ benefits\ may\ change|flexing\ pass\ benefit\ at\ company\ discretion|flexing\ pass\ benefits\ at\ company\ discretion|flexing\ pass\ benefit\ with\ approval|flexing\ pass\ benefits\ with\ approval|a\ flexing\ pass\ benefit\ subject\ to\ approval|the\ flexing\ pass\ benefit\ subject\ to\ approval|flexing\-pass\-benefit\ subject\ to\ approval|flexing\-pass\-benefits\ subject\ to\ approval|flexing\ pass\ benefit\ via\ payroll|flexing\ pass\ benefits\ via\ payroll|flexing\ pass\ benefit\ through\ payroll|flexing\ pass\ benefits\ through\ payroll|flexing\ pass\ benefit\ enrollment|flexing\ pass\ benefits\ enrollment|flexing\ pass\ benefit\ enrolment|flexing\ pass\ benefits\ enrolment|flexing\ pass\ benefit\ for\ households|flexing\ pass\ benefits\ for\ households|flexing\ pass\ benefit\ \(hybrid\)|flexing\ pass\ benefits\ \(hybrid\)|flexing\ pass\ benefits\ \(remote\)|flexing\ pass\ benefit\ \(onsite\)|flexing\ pass\ benefits\ \(onsite\)|flexing\ pass\ benefit\ payroll\ deduction|flexing\ pass\ benefits\ payroll\ deduction|competitive\ flexing\ pass\ benefit|competitive\ flexing\ pass\ benefits|a\ competitive\ flexing\ pass\ benefit|the\ competitive\ flexing\ pass\ benefit|flexing\-pass\-benefit\ via\ payroll|flexing\-pass\-benefits\ via\ payroll|flexing\-pass\-benefit\ enrollment|flexing\-pass\-benefits\ enrollment|competitive\ flexing\-pass\-benefit|competitive\ flexing\-pass\-benefits)[.!)]?$/.test(x));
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
