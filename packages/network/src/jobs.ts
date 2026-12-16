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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rounders\ voucher\ benefit|rounders\ voucher\ benefit\ program|rounders\ voucher\ provided\ benefit|rounders\ voucher\ allowance\ benefit|rounders\ voucher\ stipend\ benefit|rounders\ voucher\ coverage\ benefit|rounders\ voucher\ perk\ benefit\ program|rounders\ voucher\ access\ benefit\ program|rounders\ voucher\ benefit\ provided|employee\ rounders\ voucher\ benefit|rounders\ voucher\ benefits|rounders\ voucher\ benefit\ included|rounders\ voucher\ benefit\ package|includes\ rounders\ voucher\ benefit|free\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\-program|rounders\-voucher\ benefit\-program|rounders\ voucher\ benefit\ plan|rounders\ voucher\ benefit\ offered|rounders\ voucher\ benefits\ program|rounders\ voucher\-benefit|rounders\-voucher\ benefit|rounders\-voucher\-benefit|rounders\ voucher\-benefit\ program|rounders\ voucher\ benefits\ package|employee\ rounders\ voucher\ benefits|rounders\ voucher\ benefits\ included|rounders\-voucher\ benefits|rounders\ voucher\ benefits\ plan|rounders\ voucher\ benefits\ offered|includes\ rounders\ voucher\ benefits|free\ rounders\ voucher\ benefits|a\ rounders\ voucher\ benefit|the\ rounders\ voucher\ benefit|\(rounders\ voucher\ benefit\)|rounders\ voucher\ benefit\?|rounders\ voucher\ benefit:|rounders–voucher\ benefit|a\ rounders\ voucher\ benefits|the\ rounders\ voucher\ benefits|free\ rounders\ voucher\ benefits\ program|free\ rounders\ voucher\ benefit\ program|rounders\ voucher\ benefit\ available|rounders\ voucher\ benefits\ available|our\ rounders\ voucher\ benefit|with\ rounders\ voucher\ benefit|rounders\ voucher–benefit|rounders\ voucher\ benefit\ for\ employees|rounders\ voucher\ benefits\ for\ employees|rounders\ voucher\ benefit\ for\ staff|rounders\ voucher\ benefits\ for\ staff|rounders\ voucher\ benefit\ for\ all\ staff|rounders\ voucher\ benefits\ for\ all\ staff|rounders—voucher\ benefit|rounders\ voucher—benefit|rounders—voucher\ benefits|rounders\ voucher—benefits|rounders–voucher\ benefits|rounders\ voucher–benefits|rounders\ voucher\-benefits|rounders\-voucher\-benefits|rounders\ voucher\-benefits\ program|rounders\-voucher\ benefits\ program|rounders\ voucher\ benefit\ for\ all\ employees|rounders\ voucher\ benefits\ for\ all\ employees|rounders\-voucher\ benefit\ program|rounders\-voucher\ benefit\ plan|rounders\-voucher\ benefits\ plan|rounders\ voucher\ benefit\ programs|rounders\ voucher\ benefits\ programs|rounders\ voucher\ benefits\-program|rounders–voucher\ benefit\ program|rounders—voucher\ benefit\ program|a\ rounders\ voucher\ benefit\ program|the\ rounders\ voucher\ benefit\ program|a\ rounders\ voucher\ benefits\ program|rounders–voucher–benefit|rounders–voucher–benefits|rounders—voucher—benefit|rounders\ voucher\ benefit\ for\ team|rounders\ voucher\ benefits\ for\ team|rounders\ voucher\ benefit\ for\ the\ team|rounders\ voucher\ benefits\ for\ the\ team|including\ rounders\ voucher\ benefit|including\ rounders\ voucher\ benefits|includes\ a\ rounders\ voucher\ benefit|includes\ the\ rounders\ voucher\ benefit|including\ a\ rounders\ voucher\ benefit|including\ the\ rounders\ voucher\ benefit|your\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\ packages|rounders\ voucher\ benefit\ plans|rounders\ voucher\ benefits\ packages|rounders\ voucher\ benefits\ plans|rounders\ voucher\ benefit\ for\ everyone|rounders\ voucher\ benefits\ for\ everyone|rounders\ voucher\ benefit\ for\ members|rounders\ voucher\ benefit\ for\ workers|rounders—voucher—benefits|rounders\ voucher\ benefit\ for\ colleagues|rounders\ voucher\ benefits\ for\ colleagues|rounders\ voucher\ benefit\ for\ teammates|rounders\ voucher\ benefits\ for\ teammates|rounders\ voucher\ benefits\ for\ workers|rounders\ voucher\ benefit\ for\ all\ workers|rounders\ voucher\ benefit\ for\ personnel|rounders\ voucher\ benefits\ for\ personnel|rounders\ voucher\ benefit\ for\ all\ members|rounders\ voucher\ benefit\ program\ for\ employees|rounders\ voucher\ benefits\ program\ for\ employees|rounders\ voucher\ benefit\ plan\ for\ staff|rounders\ voucher\ benefits\ plan\ for\ staff|rounders\ voucher\ benefit\ program\ for\ staff|rounders\ voucher\ benefit\ plan\ for\ employees|rounders\ voucher\ benefits\ program\ for\ staff|rounders\ voucher\ benefits\ plan\ for\ employees|rounders\ voucher\ benefit\ for\ our\ staff|rounders\ voucher\ benefits\ for\ our\ staff|rounders\ voucher\ benefit\ for\ our\ team|rounders\ voucher\ benefits\ for\ our\ team|rounders\ voucher\ benefit\ for\ our\ employees|employee\ rounders\ voucher\ benefit\ program|employee\ rounders\ voucher\ benefits\ program|employee\ rounders\ voucher\ benefit\ plan|employees\ rounders\ voucher\ benefit\ program|staff\ rounders\ voucher\ benefit\ program|monthly\ rounders\ voucher\ benefit|monthly\ rounders\ voucher\ benefits|monthly\ rounders\ voucher\ benefit\ program|monthly\ rounders\ voucher\ benefits\ program|monthly\ rounders\ voucher\ benefit\ plan|monthly\ rounders\ voucher\ benefits\ plan|free\ rounders\ voucher\ benefit\ plan|free\ rounders\ voucher\ benefits\ plan|rounders\ voucher\ benefit\ plan\ provided|rounders\ voucher\ benefits\ plan\ provided|rounders\ voucher\ benefit\ program\ provided|rounders\ voucher\ benefit\ package\ provided|our\ rounders\ voucher\ benefits|rounders\-voucher\ benefit\ for\ staff|rounders\-voucher\ benefits\ for\ staff|rounders\-voucher\ benefit\ for\ employees|rounders\-voucher\ benefit\ for\ team|rounders\-voucher\ benefit\ for\ all\ employees|rounders\-voucher\ benefit\ for\ all\ staff|rounders\ voucher\ benefit\ for\ contractors|rounders\ voucher\ benefits\ for\ contractors|rounders\ voucher\ benefit\ scheme|rounders\ voucher\ benefits\ scheme|a\ rounders\-voucher\-benefit|a\ rounders\-voucher\ benefit|a\ rounders\ voucher\-benefit|the\ rounders\-voucher\-benefit|the\ rounders\-voucher\ benefits|the\ rounders\ voucher\-benefits|the\ rounders\-voucher\-benefits|rounders\-voucher\ benefits\ programs|rounders\-voucher\-benefits\ programs|rounders\ voucher\-benefits\ programs|annual\ rounders\ voucher\ benefit|annual\ rounders\ voucher\ benefits|annual\ rounders\ voucher\ benefit\ program|annual\ rounders\ voucher\ benefit\ plan|rounders\ voucher\ benefit\ for\ interns|rounders\ voucher\ benefits\ for\ interns|rounders\ voucher\ benefit\ program\ for\ interns|generous\ rounders\ voucher\ benefit|generous\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ for\ you|rounders\ voucher\ benefits\ for\ you|with\ a\ rounders\ voucher\ benefit|with\ a\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ program\ for\ team|rounders\ voucher\ benefits\ program\ for\ team|rounders\ voucher\ benefit\ plan\ for\ team|rounders\ voucher\ benefits\ plan\ for\ team|rounders\ voucher\ benefit\ program\ for\ the\ team|rounders\ voucher\ benefit\ plan\ for\ the\ team|rounders\ voucher\ benefit\ program\ for\ our\ team|rounders\ voucher\ benefit\ plan\ for\ our\ team|rounders\ voucher\ benefit\ package\ for\ team|rounders\ voucher\ benefits\ package\ for\ team|rounders\ voucher\ benefit\ programs\ for\ team|rounders\ voucher\ benefit\ plans\ for\ team|rounders\ voucher\ benefit\ for\ new\ hires|rounders\ voucher\ benefits\ for\ new\ hires|rounders\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ rounders\ voucher\ benefit|quarterly\ rounders\ voucher\ benefits|quarterly\ rounders\ voucher\ benefit\ program|quarterly\ rounders\ voucher\ benefit\ plan|rounders\ vouchers\ benefit|rounders\ vouchers\ benefits|rounders\ voucher\ benefit\ monthly|rounders\ voucher\ benefits\ monthly|wellness\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\.\.\.|rounders\ voucher\ benefit\ program\ for\ all\ employees|rounders\ voucher\ benefit\ plan\ for\ all\ staff|rounders\ voucher\ benefit\ package\ for\ employees|rounders\ voucher\ benefit\ program\ for\ contractors|rounders\ voucher\ benefit\ scheme\ for\ employees|rounders\ voucher\ benefit\ for\ all\ team\ members|rounders\ voucher\ benefit\ available\ for\ employees|rounders\ voucher\ benefit\ included\ for\ staff|rounders\ voucher\ benefit\ stipend|rounders\ voucher\ benefit\ of\ \$100|rounders\ voucher\ benefits\ program\ for\ all\ employees|rounders\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ rounders\ voucher\ benefit|free\ monthly\ rounders\ voucher\ benefits|monthly\ free\ rounders\ voucher\ benefit|free\ weekly\ rounders\ voucher\ benefit|free\ annual\ rounders\ voucher\ benefit|free\ quarterly\ rounders\ voucher\ benefit|weekly\ rounders\ voucher\ benefit|weekly\ rounders\ voucher\ benefits|daily\ rounders\ voucher\ benefit|daily\ rounders\ voucher\ benefits|generous\ rounders\ voucher\ benefit\ program|generous\ rounders\ voucher\ benefits\ program|generous\ rounders\ voucher\ benefit\ plan|generous\ rounders\ voucher\ benefit\ package|monthly\ rounders\ voucher\ benefit\ package|monthly\ rounders\ voucher\ benefits\ package|annual\ rounders\ voucher\ benefit\ package|quarterly\ rounders\ voucher\ benefit\ package|weekly\ rounders\ voucher\ benefit\ package|monthly\ rounders\ voucher\ stipend\ benefit|rounders\ voucher\ benefit\ entitlement|rounders\ voucher\ benefits\ entitlement|rounders\ voucher\ benefit\ offer|rounders\ voucher\ benefits\ offer|rounders\ voucher\ benefit\ perk|rounders\ voucher\ benefits\ perk|rounders\ voucher\ benefit\ available\ for\ staff|rounders\ voucher\ benefit\ \(included\)|rounders\ voucher\ benefits\ \(included\)|free\ rounders\ voucher\ benefit\ for\ staff|free\ rounders\ voucher\ benefits\ for\ staff|free\ rounders\ voucher\ benefit\ for\ employees|free\ rounders\ voucher\ benefits\ for\ employees|free\ rounders\ voucher\ benefit\ for\ team|free\ rounders\ voucher\ benefit\ for\ all\ staff|free\ rounders\ voucher\ benefit\ for\ our\ staff|free\ rounders\ voucher\ benefit\ for\ our\ team|our\ rounders\ voucher\ benefit\ program|our\ rounders\ voucher\ benefits\ program|our\ rounders\ voucher\ benefit\ plan|our\ rounders\ voucher\ benefits\ plan|our\ rounders\ voucher\ benefit\ package|our\ rounders\ voucher\ benefits\ package|your\ rounders\ voucher\ benefit\ program|your\ rounders\ voucher\ benefit\ plan|rounders\ voucher\ benefit\ for\ remote\ staff|rounders\ voucher\ benefits\ for\ remote\ staff|rounders\ voucher\ benefit\ for\ remote\ employees|rounders\ voucher\ benefits\ for\ remote\ employees|rounders\ voucher\ benefit\ for\ remote\ team|rounders\ voucher\ benefit\ for\ remote\ workers|rounders\ voucher\ benefit\ for\ remote\ team\ members|remote\ rounders\ voucher\ benefit|remote\ rounders\ voucher\ benefits|remote\ rounders\ voucher\ benefit\ program|rounders\ voucher\ benefit\ for\ hybrid\ staff|rounders\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\ for\ on\-site\ staff|staff\ rounders\ voucher\ benefit|staff\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ schemes|rounders\ voucher\ benefits\ schemes|rounders\ voucher\ benefit\ of\ \$50|rounders\ voucher\ benefits\ of\ \$50|rounders\ voucher\ benefit\ of\ \$25|rounders\ voucher\ benefit\ of\ \$200|monthly\ free\ rounders\ voucher\ benefits|free\ monthly\ rounders\ voucher\ benefit\ program|with\ rounders\ voucher\ benefits|with\ the\ rounders\ voucher\ benefit|with\ the\ rounders\ voucher\ benefits|our\ rounders\ voucher\ benefit\ for\ staff|our\ rounders\ voucher\ benefits\ for\ staff|our\ rounders\ voucher\ benefit\ for\ employees|our\ rounders\ voucher\ benefit\ for\ team|your\ rounders\ voucher\ benefit\ for\ staff|rounders\ voucher\ benefits\ provided|rounders\ voucher\ benefit\ provided\ for\ staff|weekly\ rounders\ voucher\ benefit\ program|weekly\ rounders\ voucher\ benefits\ program|weekly\ rounders\ voucher\ benefit\ plan|daily\ rounders\ voucher\ benefit\ program|rounders\ voucher\ benefit\ for\ part\-timers|rounders\ voucher\ benefits\ for\ part\-timers|rounders\ voucher\ benefit\ for\ part\-time\ staff|rounders\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ rounders\ voucher\ benefit|complimentary\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ for\ vendors|rounders\ voucher\ benefits\ for\ vendors|rounders\ voucher\ benefit\ onsite|rounders\ voucher\ benefits\ onsite|rounders\ voucher\ benefit\ on\-site|rounders\ voucher\ benefit\ for\ seasonal\ staff|rounders\ voucher\ benefits\ for\ seasonal\ staff|rounders\ voucher\ benefit\ for\ temporary\ staff|rounders\ voucher\ benefits\ for\ temporary\ staff|rounders\ voucher\ benefit\ for\ contract\ staff|rounders\ voucher\ benefits\ for\ contract\ staff|rounders\ voucher\ benefits\ for\ on\-site\ staff|rounders\ voucher\ benefits\ for\ on\-site\ employees|rounders\ voucher\ benefits\ for\ hybrid\ staff|rounders\ voucher\ benefits\ for\ hybrid\ employees|rounders\ voucher\ benefit\ for\ hybrid\ team|rounders\ voucher\ benefits\ for\ hybrid\ team|rounders\ voucher\ benefits\ for\ remote\ workers|rounders\ voucher\ benefit\ for\ on\-site\ team|rounders\ voucher\ benefits\ for\ on\-site\ team|rounders\ voucher\ benefit\ for\ on\-site\ workers|rounders\ voucher\ benefits\ for\ on\-site\ workers|rounders\ voucher\ benefit\ included\ for\ everyone|rounders\ voucher\ benefits\ included\ for\ everyone|rounders\ voucher\ benefit\ \(free\)|rounders\ voucher\ benefits\ \(free\)|rounders\ voucher\ benefit\ for\ seasonal\ employees|rounders\ voucher\ benefit\ for\ temporary\ employees|seasonal\ rounders\ voucher\ benefit|temporary\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\ for\ seasonal\ workers|rounders\ voucher\ benefits\ for\ seasonal\ workers|rounders\ voucher\ benefit\ for\ contract\ workers|rounders\ voucher\ benefits\ for\ contract\ workers|rounders\ voucher\ benefit\ for\ hybrid\ workers|rounders\ voucher\ benefits\ for\ hybrid\ workers|rounders\ voucher\ benefits\ for\ all\ workers|rounders\ voucher\ benefit\ options|rounders\ voucher\ benefits\ options|rounders\ voucher\ benefit\ option|rounders\ voucher\ benefit\ for\ volunteers|rounders\ voucher\ benefits\ for\ volunteers|rounders\ voucher\ benefits\?|rounders\ voucher\ benefits:|rounders\ voucher\ benefits\.|rounders\ voucher\ benefits!|rounders\ voucher\ benefits\)|rounders\ voucher\ benefit\ included\ for\ all|employees\ rounders\ voucher\ benefit|employees\ rounders\ voucher\ benefits|a\ rounders\ voucher\ benefit\ for\ employees|a\ rounders\ voucher\ benefit\ for\ staff|the\ rounders\ voucher\ benefit\ for\ employees|the\ rounders\ voucher\ benefit\ for\ staff|rounders\ voucher\ benefit\ for\ the\ whole\ team|rounders\ voucher\ benefits\ for\ the\ whole\ team|rounders\ voucher\ benefit\ for\ everybody|rounders\ voucher\ benefits\ for\ everybody|paid\ rounders\ voucher\ benefit|paid\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ reimbursement|rounders\ voucher\ benefits\ reimbursement|rounders\ voucher\ benefit\ for\ new\ staff|rounders\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ rounders\ voucher\ benefit|includes\ generous\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\ for\ new\ employees|rounders\ voucher\ benefits\ for\ new\ employees|rounders\ voucher\ benefit\ for\ all|rounders\ voucher\ benefits\ for\ all|rounders\ voucher\ benefit\ for\ the\ staff|rounders\ voucher\ benefits\ for\ the\ staff|rounders\ voucher\ benefit\ for\ the\ employees|rounders\ voucher\ benefits\ for\ the\ employees|rounders\ voucher\ benefit\ for\ people|rounders\ voucher\ benefits\ for\ people|rounders\ voucher\ benefit\ for\ the\ office|rounders\ voucher\ benefits\ for\ the\ office|offers\ rounders\ voucher\ benefit|offers\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ at\ no\ cost|rounders\ voucher\ benefits\ at\ no\ cost|rounders\ voucher\ benefit\ annually|rounders\ voucher\ benefits\ annually|rounders\ voucher\ benefit\ yearly|rounders\ voucher\ benefits\ yearly|rounders\ voucher\ benefit\ for\ staff\ members|rounders\ voucher\ benefits\ for\ staff\ members|rounders\ voucher\ benefit\ of\ \$75|rounders\ voucher\ benefit\ of\ \$150|rounders\ voucher\ benefit\ of\ \$1000|yearly\ rounders\ voucher\ benefit|yearly\ rounders\ voucher\ benefits|we\ offer\ a\ rounders\ voucher\ benefit|we\ offer\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\ applies|rounders\ voucher\ benefits\ apply|rounders\ voucher\ benefit\ eligibility|rounders\ voucher\ benefits\ eligibility|rounders\ voucher\ benefit\ for\ freelancers|rounders\ voucher\ benefits\ for\ freelancers|rounders\ voucher\ benefit\ for\ gig\ workers|rounders\ voucher\ benefit\ for\ shift\ workers|rounders\ voucher\ benefit\ for\ night\ staff|rounders\ voucher\ benefit\ for\ weekend\ staff|rounders\ voucher\ benefit\ for\ hourly\ staff|rounders\ voucher\ benefit\ for\ managers|rounders\ voucher\ benefit\ for\ directors|rounders\ voucher\ benefit\ for\ drivers|rounders\ voucher\ benefit\ for\ nurses|rounders\ voucher\ benefit\ for\ trainees|rounders\ voucher\ benefit\ for\ part\-time\ workers|rounders\ voucher\ benefits\ for\ part\-time\ workers|rounders\ voucher\ benefit\ for\ full\-time\ workers|rounders\ voucher\ benefits\ for\ full\-time\ workers|rounders\ voucher\ benefit\ for\ our\ contractors|rounders\ voucher\ benefits\ for\ our\ contractors|rounders\ voucher\ benefit\ of\ \$250|rounders\ voucher\ benefit\ of\ \$300|rounders\ voucher\ benefit\ worth\ \$100|rounders\ voucher\ benefit\ worth\ \$500|rounders\ voucher\ benefit\ up\ to\ \$100|rounders\ voucher\ benefits\ up\ to\ \$100|rounders\ voucher\ benefit\ \(monthly\)|rounders\ voucher\ benefits\ \(monthly\)|rounders\ voucher\ benefit\ \(remote\)|rounders\ voucher\ benefit\ \(for\ employees\)|rounders\ voucher\ benefit\ subsidy|rounders\ voucher\ benefit\ discount|rounders\ voucher\ benefit\ voucher|subsidized\ rounders\ voucher\ benefit|subsidized\ rounders\ voucher\ benefits|company\ rounders\ voucher\ benefit|company\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ –\ program|rounders\ voucher\ benefit\ –\ included|rounders\ voucher\ benefit!!|rounders\ voucher\ benefits!!|rounders\ voucher\ benefit!\?|rounders\ voucher\ benefit\ for\ students|rounders\ voucher\ benefits\ for\ students|rounders\ voucher\ benefit\ for\ learners|rounders\ voucher\ benefits\ for\ learners|rounders\ voucher\ benefit\ for\ pupils|rounders\ voucher\ benefit\ for\ teachers|rounders\ voucher\ benefit\ for\ parents|rounders\ voucher\ benefit\ for\ graduates|rounders\ voucher\ benefit\ for\ alumni|rounders\ voucher\ benefit\ for\ a\ student|student\ rounders\ voucher\ benefit|student\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ credit|rounders\ voucher\ benefits\ credit|rounders\ voucher\ benefit\ credits|rounders\ voucher\ benefit\ worth\ \$250|rounders\ voucher\ benefits\ worth\ \$250|rounders\ voucher\ benefit\ worth\ \$50|rounders\ voucher\ benefit\ worth\ \$200|rounders\ voucher\ benefit\ worth\ \$75|rounders\ voucher\ benefit\ worth\ \$150|rounders\ voucher\ benefit\ of\ \$500|rounders\ voucher\ benefits\ of\ \$500|rounders\ voucher\ benefit\ up\ to\ \$250|rounders\ voucher\ benefits\ up\ to\ \$250|rounders\ voucher\ benefit\ allowance|rounders\ voucher\ benefits\ allowance|rounders\ voucher\ benefit\ cashback|rounders\ voucher\ benefit\ rebate|rounders\ voucher\ benefit\ refund|rounders\ voucher\ benefit\-programs|rounders\ voucher\ benefits\-programs|rounders\ voucher\ benefit\-plans|rounders\ voucher\ benefit\-packages|rounders\ voucher\ benefit–program|rounders\ voucher\ benefit–programs|rounders\ voucher\ benefit–plan|rounders\ voucher\ benefit–plans|rounders\ voucher\ benefit–package|rounders\ voucher\ benefit–packages|rounders\ voucher\ benefits–program|rounders\ voucher\ benefits–programs|rounders\ voucher\ benefit—program|rounders\ voucher\ benefit—programs|rounders\ voucher\ benefit—plan|rounders\ voucher\ benefit—package|rounders\ voucher\ benefit\ \(staff\)|rounders\ voucher\ benefits\ \(staff\)|rounders\ voucher\ benefit\ \(employees\)|rounders\ voucher\ benefit\ \(team\)|rounders\ voucher\ benefit\ \(all\ staff\)|rounders\ voucher\ benefit\ \(everyone\)|rounders\ voucher\ benefit\ \(for\ staff\)|no\ rounders\ voucher\ benefit|no\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ policy|rounders\ voucher\ benefits\ policy|rounders\ voucher\ benefit\ policies|rounders\ voucher\ benefits–plan|rounders\ voucher\ benefits–plans|rounders\ voucher\ benefits–package|rounders\ voucher\ benefits–packages|rounders\ voucher\ benefits—program|rounders\ voucher\ benefits—programs|rounders\ voucher\ benefits—plan|rounders\ voucher\ benefits—plans|rounders\ voucher\ benefits—package|rounders\ voucher\ benefits—packages|rounders\ voucher\ benefit—plans|rounders\ voucher\ benefit—packages|rounders\ voucher\ benefit\-perk|rounders\ voucher\ benefit\-perks|rounders\ voucher\ benefits\-perk|rounders\ voucher\ benefit\-scheme|rounders\ voucher\ benefit\-schemes|rounders\ voucher\ benefit\-option|rounders\ voucher\ benefit\-options|rounders\ voucher\ benefit\-policy|rounders\ voucher\ benefit\-policies|rounders\ voucher\ benefit\-entitlement|rounders\ voucher\ benefit\-reimbursement|rounders\ voucher\ benefit\-stipend|rounders\ voucher\ benefit\-allowance|a\ rounders\ voucher\ benefit\ plan|a\ rounders\ voucher\ benefit\ plans|a\ rounders\ voucher\ benefit\ package|a\ rounders\ voucher\ benefit\ packages|a\ rounders\ voucher\ benefits\ plan|a\ rounders\ voucher\ benefits\ package|a\ rounders\ voucher\ benefit\ perk|a\ rounders\ voucher\ benefit\ scheme|a\ rounders\ voucher\ benefit\ policy|the\ rounders\ voucher\ benefit\ plan|the\ rounders\ voucher\ benefit\ package|the\ rounders\ voucher\ benefits\ plan|the\ rounders\ voucher\ benefits\ package|the\ rounders\ voucher\ benefit\ perk|the\ rounders\ voucher\ benefit\ scheme|rounders\ voucher\ benefit\ today|rounders\ voucher\ benefits\ today|rounders\ voucher\ benefit\ now|rounders\ voucher\ benefits\ now|rounders\ voucher\ benefit\ plan\ today|rounders\ voucher\ benefit\ program\ today|rounders\ voucher\ benefit\ of\ \$400|rounders\ voucher\ benefits\ of\ \$400|rounders\ voucher\ benefit\ worth\ \$400|rounders\ voucher\ benefits\ worth\ \$400|rounders\ voucher\ benefit\ up\ to\ \$400|rounders\ voucher\ benefits\ up\ to\ \$400|rounders\ voucher\ benefit\ of\ \$600|rounders\ voucher\ benefits\ of\ \$600|rounders\ voucher\ benefit\ worth\ \$600|rounders\ voucher\ benefits\ worth\ \$600|rounders\ voucher\ benefit\ up\ to\ \$600|rounders\ voucher\ benefits\ up\ to\ \$600|rounders\ voucher\ benefit\ of\ \$800|rounders\ voucher\ benefits\ of\ \$800|rounders\ voucher\ benefit\ worth\ \$800|rounders\ voucher\ benefits\ worth\ \$800|rounders\ voucher\ benefit\ up\ to\ \$800|rounders\ voucher\ benefits\ up\ to\ \$800|rounders\ voucher\ benefit\ for\ dads|rounders\ voucher\ benefits\ for\ dads|rounders\ voucher\ benefit\ for\ fathers|rounders\ voucher\ benefits\ for\ fathers|rounders\ voucher\ benefits\ for\ parents|rounders\ voucher\ benefit\ for\ crew|rounders\ voucher\ benefits\ for\ crew|rounders\ voucher\ benefit\ for\ aides|rounders\ voucher\ benefits\ for\ aides|rounders\ voucher\ benefit\ for\ temps|rounders\ voucher\ benefits\ for\ temps|rounders\ voucher\ benefit\ for\ helpers|rounders\ voucher\ benefits\ for\ helpers|rounders\ voucher\ benefit\ for\ apprentices|rounders\ voucher\ benefits\ for\ apprentices|rounders\ voucher\ benefit\ for\ applicants|rounders\ voucher\ benefits\ for\ applicants|rounders\ voucher\ benefit\ for\ candidates|rounders\ voucher\ benefits\ for\ candidates|rounders\ voucher\ benefit\ for\ executives|rounders\ voucher\ benefits\ for\ executives|rounders\ voucher\ benefit\ bonus|rounders\ voucher\ benefits\ bonus|rounders\ voucher\ benefit\ grant|rounders\ voucher\ benefits\ grant|rounders\ voucher\ benefit\ points|rounders\ voucher\ benefits\ points|rounders\ voucher\ benefit\ reward|rounders\ voucher\ benefits\ reward|rounders\ voucher\ benefit\ coverage|rounders\ voucher\ benefits\ coverage|rounders\ voucher\ benefit\ fund|rounders\ voucher\ benefits\ fund|rounders\ voucher\ benefit\ support|rounders\ voucher\ benefits\ support|additional\ rounders\ voucher\ benefit|additional\ rounders\ voucher\ benefits|extra\ rounders\ voucher\ benefit|extra\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ \$400|rounders\ voucher\ benefits\ \$400|rounders\ voucher\ benefit\ \$600|rounders\ voucher\ benefits\ \$600|rounders\ voucher\ benefit\ \$800|rounders\ voucher\ benefits\ \$800|rounders\ voucher\ benefit\ \$900|rounders\ voucher\ benefits\ \$900|rounders\ voucher\ benefit\ of\ \$900|rounders\ voucher\ benefits\ of\ \$900|rounders\ voucher\ benefit\ worth\ \$900|rounders\ voucher\ benefits\ worth\ \$900|rounders\ voucher\ benefit\ up\ to\ \$900|rounders\ voucher\ benefits\ up\ to\ \$900|rounders\ voucher\ benefit\ for\ moms|rounders\ voucher\ benefits\ for\ moms|rounders\ voucher\ benefit\ for\ mothers|rounders\ voucher\ benefits\ for\ mothers|rounders\ voucher\ benefit\ for\ kids|rounders\ voucher\ benefits\ for\ kids|rounders\ voucher\ benefit\ for\ children|rounders\ voucher\ benefits\ for\ children|rounders\ voucher\ benefit\ for\ seniors|rounders\ voucher\ benefits\ for\ seniors|rounders\ voucher\ benefit\ for\ retirees|rounders\ voucher\ benefits\ for\ retirees|rounders\ voucher\ benefit\ for\ veterans|rounders\ voucher\ benefits\ for\ veterans|rounders\ voucher\ benefit\ for\ spouses|rounders\ voucher\ benefits\ for\ spouses|rounders\ voucher\ benefit\ for\ partners|rounders\ voucher\ benefits\ for\ partners|rounders\ voucher\ benefit\ for\ families|rounders\ voucher\ benefits\ for\ families|rounders\ voucher\ benefit\ for\ dependents|rounders\ voucher\ benefits\ for\ dependents|rounders\ voucher\ benefit\ card|rounders\ voucher\ benefits\ card|rounders\ voucher\ benefit\ pass|rounders\ voucher\ benefits\ pass|rounders\ voucher\ benefit\ access|rounders\ voucher\ benefits\ access|rounders\ voucher\ benefit\ entry|rounders\ voucher\ benefits\ entry|rounders\ voucher\ benefit\ \$1000|rounders\ voucher\ benefits\ \$1000|rounders\ voucher\ benefit\ worth\ \$1000|rounders\ voucher\ benefits\ worth\ \$1000|rounders\ voucher\ benefit\ up\ to\ \$1000|rounders\ voucher\ benefits\ up\ to\ \$1000|rounders\ voucher\ benefit\ \$125|rounders\ voucher\ benefits\ \$125|rounders\ voucher\ benefit\ \$175|rounders\ voucher\ benefits\ \$175|rounders\ voucher\ benefit\ for\ grandparents|rounders\ voucher\ benefits\ for\ grandparents|rounders\ voucher\ benefit\ for\ toddlers|rounders\ voucher\ benefits\ for\ toddlers|rounders\ voucher\ benefit\ for\ infants|rounders\ voucher\ benefits\ for\ infants|rounders\ voucher\ benefit\ for\ babies|rounders\ voucher\ benefits\ for\ babies|rounders\ voucher\ benefit\ for\ teens|rounders\ voucher\ benefits\ for\ teens|rounders\ voucher\ benefit\ for\ teenagers|rounders\ voucher\ benefits\ for\ teenagers|rounders\ voucher\ benefit\ for\ adults|rounders\ voucher\ benefits\ for\ adults|rounders\ voucher\ benefit\ for\ women|rounders\ voucher\ benefits\ for\ women|rounders\ voucher\ benefit\ for\ men|rounders\ voucher\ benefits\ for\ men|rounders\ voucher\ benefit\ for\ girls|rounders\ voucher\ benefits\ for\ girls|rounders\ voucher\ benefit\ for\ boys|rounders\ voucher\ benefits\ for\ boys|rounders\ voucher\ benefit\ ticket|rounders\ voucher\ benefits\ ticket|rounders\ voucher\ benefits\ voucher|rounders\ voucher\ benefit\ membership|rounders\ voucher\ benefits\ membership|rounders\ voucher\ benefit\ subscription|rounders\ voucher\ benefits\ subscription|rounders\ voucher\ benefit\ \$1500|rounders\ voucher\ benefits\ \$1500|rounders\ voucher\ benefit\ worth\ \$1500|rounders\ voucher\ benefits\ worth\ \$1500|rounders\ voucher\ benefit\ up\ to\ \$1500|rounders\ voucher\ benefits\ up\ to\ \$1500|rounders\ voucher\ benefit\ \$225|rounders\ voucher\ benefits\ \$225|rounders\ voucher\ benefit\ \$275|rounders\ voucher\ benefits\ \$275|rounders\ voucher\ benefit\ is\ included|rounders\ voucher\ benefits\ are\ included|rounders\ voucher\ benefit\ is\ provided|rounders\ voucher\ benefits\ are\ provided|rounders\ voucher\ benefit\ \-\ included|rounders\ voucher\ benefits\ \-\ included|rounders\ voucher\ benefit\ \-\ provided|rounders\ voucher\ benefits\ \-\ provided|a\ monthly\ rounders\ voucher\ benefit|a\ monthly\ rounders\ voucher\ benefits|the\ monthly\ rounders\ voucher\ benefit|rounders\ voucher\ benefit\ per\ month|rounders\ voucher\ benefits\ per\ month|rounders\ voucher\ benefit\ per\ year|rounders\ voucher\ benefits\ per\ year|rounders\ voucher\ benefit\ \(worth\ \$100\)|rounders\ voucher\ benefits\ \(worth\ \$100\)|rounders\ voucher\ benefit\ \&\ more|rounders\ voucher\ benefits\ \&\ more|rounders\ voucher\ benefit\ from\ day\ one|rounders\ voucher\ benefits\ from\ day\ one|rounders\ voucher\ benefit\ for\ every\ employee|rounders\ voucher\ benefits\ for\ every\ employee|rounders\ voucher\ benefit\ for\ each\ employee|rounders\ voucher\ benefits\ for\ each\ employee|rounders\ voucher\ benefit\ for\ every\ worker|rounders\ voucher\ benefits\ for\ every\ worker|rounders\ voucher\ benefit\ for\ each\ worker|rounders\ voucher\ benefits\ for\ each\ worker|rounders\ voucher\ benefit\ for\ employee|rounders\ voucher\ benefits\ for\ employee|rounders\ voucher\ benefit\ for\ worker|rounders\ voucher\ benefits\ for\ worker|rounders\ voucher\ benefit\ for\ all\ the\ staff|rounders\ voucher\ benefits\ for\ all\ the\ staff|rounders\ voucher\ benefit\ for\ all\ the\ employees|rounders\ voucher\ benefits\ for\ all\ the\ employees|rounders\ voucher\ benefit\ perks|rounders\ voucher\ benefits\ perks|rounders\ voucher\ benefit\ weekly|rounders\ voucher\ benefits\ weekly|rounders\ voucher\ benefit\ \$700|rounders\ voucher\ benefits\ \$700|rounders\ voucher\ benefit\ \$500|rounders\ voucher\ benefits\ \$500|rounders\ voucher\ benefit\ worth\ \$950|rounders\ voucher\ benefits\ worth\ \$950|rounders\ voucher\ benefit\ worth\ \$700|rounders\ voucher\ benefits\ worth\ \$700|rounders\ voucher\ benefit\ up\ to\ \$700|rounders\ voucher\ benefits\ up\ to\ \$700|rounders\ voucher\ benefit\ for\ sons|rounders\ voucher\ benefits\ for\ sons|rounders\ voucher\ benefit\ for\ daughters|rounders\ voucher\ benefits\ for\ daughters|rounders\ voucher\ benefit\ for\ siblings|rounders\ voucher\ benefits\ for\ siblings|rounders\ voucher\ benefit\ for\ brothers|rounders\ voucher\ benefits\ for\ brothers|rounders\ voucher\ benefit\ for\ sisters|rounders\ voucher\ benefits\ for\ sisters|rounders\ voucher\ benefit\ for\ husbands|rounders\ voucher\ benefits\ for\ husbands|rounders\ voucher\ benefit\ for\ wives|rounders\ voucher\ benefits\ for\ wives|rounders\ voucher\ benefit\ for\ grandchildren|rounders\ voucher\ benefits\ for\ grandchildren|rounders\ voucher\ benefit\ for\ nieces|rounders\ voucher\ benefits\ for\ nieces|rounders\ voucher\ benefit\ for\ nephews|rounders\ voucher\ benefits\ for\ nephews|rounders\ voucher\ benefit\ for\ uncles|rounders\ voucher\ benefits\ for\ uncles|rounders\ voucher\ benefit\ for\ aunts|rounders\ voucher\ benefits\ for\ aunts|rounders\ voucher\ benefit\ for\ cousins|rounders\ voucher\ benefits\ for\ cousins|rounders\ voucher\ benefit\ wallet|rounders\ voucher\ benefits\ wallet|rounders\ voucher\ benefit\ gift|rounders\ voucher\ benefits\ gift|rounders\ voucher\ benefit\ coupon|rounders\ voucher\ benefits\ coupon|rounders\ voucher\ benefit\ deal|rounders\ voucher\ benefits\ deal|rounders\ voucher\ benefit\ credit\ card|rounders\ voucher\ benefits\ credit\ card|rounders\ voucher\ benefit\ gift\ card|rounders\ voucher\ benefits\ gift\ card|rounders\ voucher\ benefit\ \$2000|rounders\ voucher\ benefits\ \$2000|rounders\ voucher\ benefit\ worth\ \$2000|rounders\ voucher\ benefits\ worth\ \$2000|rounders\ voucher\ benefit\ up\ to\ \$2000|rounders\ voucher\ benefits\ up\ to\ \$2000|rounders\ voucher\ benefit\ \$325|rounders\ voucher\ benefits\ \$325|rounders\ voucher\ benefit\ \$375|rounders\ voucher\ benefits\ \$375|rounders\ voucher\ benefit…|rounders\ voucher\ benefits…|rounders\ voucher\ benefit\ …|rounders\ voucher\ benefits\ …|rounders\ voucher\ benefit\-|rounders\ voucher\ benefits\-|rounders\ voucher\ benefit\ \-|rounders\ voucher\ benefits\ \-|rounders\ voucher\ benefit–|rounders\ voucher\ benefits–|rounders\ voucher\ benefit—|rounders\ voucher\ benefits—|rounders\ voucher\ benefit\ wallet\ for\ employees|rounders\ voucher\ benefits\ wallet\ for\ employees|rounders\ voucher\ benefit\ wallet\ for\ staff|rounders\ voucher\ benefits\ wallet\ for\ staff|rounders\ voucher\ benefit\ for\ in\-laws|rounders\ voucher\ benefits\ for\ in\-laws|rounders\ voucher\ benefit\ for\ stepchildren|rounders\ voucher\ benefits\ for\ stepchildren|rounders\ voucher\ benefit\ for\ stepkids|rounders\ voucher\ benefits\ for\ stepkids|rounders\ voucher\ benefit\ for\ foster\ children|rounders\ voucher\ benefits\ for\ foster\ children|rounders\ voucher\ benefit\ for\ adopted\ children|rounders\ voucher\ benefits\ for\ adopted\ children|rounders\ voucher\ benefit\ for\ godchildren|rounders\ voucher\ benefits\ for\ godchildren|rounders\ voucher\ benefit\ for\ grandsons|rounders\ voucher\ benefits\ for\ grandsons|rounders\ voucher\ benefit\ for\ granddaughters|rounders\ voucher\ benefits\ for\ granddaughters|rounders\ voucher\ benefit\ for\ great\-grandchildren|rounders\ voucher\ benefits\ for\ great\-grandchildren|rounders\ voucher\ benefit\ for\ parents\-in\-law|rounders\ voucher\ benefits\ for\ parents\-in\-law|rounders\ voucher\ benefit\ for\ mothers\-in\-law|rounders\ voucher\ benefits\ for\ mothers\-in\-law|rounders\ voucher\ benefit\ for\ fathers\-in\-law|rounders\ voucher\ benefits\ for\ fathers\-in\-law|rounders\ voucher\ benefit\ for\ sisters\-in\-law|rounders\ voucher\ benefits\ for\ sisters\-in\-law|rounders\ voucher\ benefit\ for\ brothers\-in\-law|rounders\ voucher\ benefits\ for\ brothers\-in\-law|rounders\ voucher\ benefit\ check|rounders\ voucher\ benefits\ check|rounders\ voucher\ benefit\ payout|rounders\ voucher\ benefits\ payout|rounders\ voucher\ benefit\ app|rounders\ voucher\ benefits\ app|rounders\ voucher\ benefit\ portal|rounders\ voucher\ benefits\ portal|rounders\ voucher\ benefit\ account|rounders\ voucher\ benefits\ account|rounders\ voucher\ benefit\ balance|rounders\ voucher\ benefits\ balance|rounders\ voucher\ benefit\ \$2500|rounders\ voucher\ benefits\ \$2500|rounders\ voucher\ benefit\ worth\ \$2500|rounders\ voucher\ benefits\ worth\ \$2500|rounders\ voucher\ benefit\ up\ to\ \$2500|rounders\ voucher\ benefits\ up\ to\ \$2500|rounders\ voucher\ benefit\ \$100|rounders\ voucher\ benefits\ \$100|rounders\ voucher\ benefit\ \$425|rounders\ voucher\ benefits\ \$425|rounders\ voucher\ benefit\ \$475|rounders\ voucher\ benefits\ \$475|rounders\ voucher\ benefit\ each\ month|rounders\ voucher\ benefits\ each\ month|rounders\ voucher\ benefit\ every\ month|rounders\ voucher\ benefits\ every\ month|rounders\ voucher\ benefit\ each\ year|rounders\ voucher\ benefits\ each\ year|rounders\ voucher\ benefit\ every\ year|rounders\ voucher\ benefits\ every\ year|rounders\ voucher\ benefit\ each\ week|rounders\ voucher\ benefits\ each\ week|rounders\ voucher\ benefit\ every\ week|rounders\ voucher\ benefits\ every\ week|rounders\ voucher\ benefit\ each\ day|rounders\ voucher\ benefits\ each\ day|rounders\ voucher\ benefit\ every\ day|rounders\ voucher\ benefits\ every\ day|rounders\ voucher\ benefit\ per\ week|rounders\ voucher\ benefits\ per\ week|rounders\ voucher\ benefit\ per\ day|rounders\ voucher\ benefits\ per\ day|rounders\ voucher\ benefit;|rounders\ voucher\ benefits;|rounders\ voucher\ benefit,|rounders\ voucher\ benefits,|rounders\ voucher\ benefit\ check\ for\ employees|rounders\ voucher\ benefits\ check\ for\ employees|rounders\ voucher\ benefit\ account\ for\ staff|rounders\ voucher\ benefits\ account\ for\ staff|free\ rounders\ voucher\ benefits\ for\ all\ staff|free\ rounders\ voucher\ benefit\ for\ all\ employees|free\ rounders\ voucher\ benefits\ for\ all\ employees|free\ rounders\ voucher\ benefits\ for\ team|free\ rounders\ voucher\ benefit\ for\ volunteers|free\ rounders\ voucher\ benefits\ for\ volunteers|free\ rounders\ voucher\ benefit\ for\ workers|free\ rounders\ voucher\ benefits\ for\ workers|free\ rounders\ voucher\ benefit\ for\ everyone|free\ rounders\ voucher\ benefits\ for\ everyone|free\ rounders\ voucher\ benefit\ for\ team\ members|free\ rounders\ voucher\ benefits\ for\ team\ members|free\ rounders\ voucher\ benefit\ for\ colleagues|free\ rounders\ voucher\ benefits\ for\ colleagues|includes\ rounders\ voucher\ benefit\ for\ staff|includes\ rounders\ voucher\ benefits\ for\ staff|includes\ rounders\ voucher\ benefit\ for\ employees|includes\ rounders\ voucher\ benefits\ for\ employees|includes\ rounders\ voucher\ benefit\ for\ all\ staff|includes\ rounders\ voucher\ benefits\ for\ all\ staff|includes\ rounders\ voucher\ benefit\ for\ all\ employees|includes\ rounders\ voucher\ benefits\ for\ all\ employees|includes\ rounders\ voucher\ benefit\ for\ team|includes\ rounders\ voucher\ benefits\ for\ team|includes\ rounders\ voucher\ benefit\ for\ volunteers|includes\ rounders\ voucher\ benefits\ for\ volunteers|includes\ rounders\ voucher\ benefit\ for\ workers|includes\ rounders\ voucher\ benefits\ for\ workers|includes\ rounders\ voucher\ benefit\ for\ everyone|includes\ rounders\ voucher\ benefits\ for\ everyone|includes\ rounders\ voucher\ benefit\ for\ team\ members|includes\ rounders\ voucher\ benefits\ for\ team\ members|includes\ rounders\ voucher\ benefit\ for\ colleagues|includes\ rounders\ voucher\ benefits\ for\ colleagues|with\ rounders\ voucher\ benefit\ for\ staff|with\ rounders\ voucher\ benefits\ for\ staff|with\ rounders\ voucher\ benefit\ for\ employees|with\ rounders\ voucher\ benefits\ for\ employees|with\ rounders\ voucher\ benefit\ for\ all\ staff|with\ rounders\ voucher\ benefits\ for\ all\ staff|with\ rounders\ voucher\ benefit\ for\ all\ employees|with\ rounders\ voucher\ benefits\ for\ all\ employees|with\ rounders\ voucher\ benefit\ for\ team|with\ rounders\ voucher\ benefits\ for\ team|with\ rounders\ voucher\ benefit\ for\ volunteers|with\ rounders\ voucher\ benefits\ for\ volunteers|with\ rounders\ voucher\ benefit\ for\ workers|with\ rounders\ voucher\ benefits\ for\ workers|with\ rounders\ voucher\ benefit\ for\ everyone|with\ rounders\ voucher\ benefits\ for\ everyone|with\ rounders\ voucher\ benefit\ for\ team\ members|with\ rounders\ voucher\ benefits\ for\ team\ members|with\ rounders\ voucher\ benefit\ for\ colleagues|with\ rounders\ voucher\ benefits\ for\ colleagues|our\ rounders\ voucher\ benefits\ for\ employees|our\ rounders\ voucher\ benefit\ for\ all\ staff|our\ rounders\ voucher\ benefits\ for\ all\ staff|our\ rounders\ voucher\ benefit\ for\ all\ employees|our\ rounders\ voucher\ benefits\ for\ all\ employees|our\ rounders\ voucher\ benefits\ for\ team|our\ rounders\ voucher\ benefit\ for\ volunteers|our\ rounders\ voucher\ benefits\ for\ volunteers|our\ rounders\ voucher\ benefit\ for\ workers|our\ rounders\ voucher\ benefits\ for\ workers|our\ rounders\ voucher\ benefit\ for\ everyone|our\ rounders\ voucher\ benefits\ for\ everyone|our\ rounders\ voucher\ benefit\ for\ team\ members|our\ rounders\ voucher\ benefits\ for\ team\ members|our\ rounders\ voucher\ benefit\ for\ colleagues|our\ rounders\ voucher\ benefits\ for\ colleagues|your\ rounders\ voucher\ benefits\ for\ staff|your\ rounders\ voucher\ benefit\ for\ employees|your\ rounders\ voucher\ benefits\ for\ employees|your\ rounders\ voucher\ benefit\ for\ all\ staff|your\ rounders\ voucher\ benefits\ for\ all\ staff|your\ rounders\ voucher\ benefit\ for\ all\ employees|your\ rounders\ voucher\ benefits\ for\ all\ employees|your\ rounders\ voucher\ benefit\ for\ team|your\ rounders\ voucher\ benefits\ for\ team|your\ rounders\ voucher\ benefit\ for\ volunteers|your\ rounders\ voucher\ benefits\ for\ volunteers|your\ rounders\ voucher\ benefit\ for\ workers|your\ rounders\ voucher\ benefits\ for\ workers|your\ rounders\ voucher\ benefit\ for\ everyone|your\ rounders\ voucher\ benefits\ for\ everyone|your\ rounders\ voucher\ benefit\ for\ team\ members|your\ rounders\ voucher\ benefits\ for\ team\ members|your\ rounders\ voucher\ benefit\ for\ colleagues|your\ rounders\ voucher\ benefits\ for\ colleagues|rounders\ voucher\ benefit\ for\ widows|rounders\ voucher\ benefits\ for\ widows|rounders\ voucher\ benefit\ for\ widowers|rounders\ voucher\ benefits\ for\ widowers|rounders\ voucher\ benefit\ for\ orphans|rounders\ voucher\ benefits\ for\ orphans|rounders\ voucher\ benefit\ for\ foster\ parents|rounders\ voucher\ benefits\ for\ foster\ parents|rounders\ voucher\ benefit\ for\ single\ parents|rounders\ voucher\ benefits\ for\ single\ parents|rounders\ voucher\ benefit\ for\ new\ parents|rounders\ voucher\ benefits\ for\ new\ parents|rounders\ voucher\ benefit\ for\ expecting\ mothers|rounders\ voucher\ benefits\ for\ expecting\ mothers|rounders\ voucher\ benefit\ for\ pregnant\ women|rounders\ voucher\ benefits\ for\ pregnant\ women|rounders\ voucher\ benefit\ helpline|rounders\ voucher\ benefits\ helpline|rounders\ voucher\ benefit\ hotline|rounders\ voucher\ benefits\ hotline|rounders\ voucher\ benefit\ center|rounders\ voucher\ benefits\ center|rounders\ voucher\ benefit\ centre|rounders\ voucher\ benefits\ centre|rounders\ voucher\ benefit\ office|rounders\ voucher\ benefits\ office|rounders\ voucher\ benefit\ desk|rounders\ voucher\ benefits\ desk|rounders\ voucher\ benefit\ line|rounders\ voucher\ benefits\ line|rounders\ voucher\ benefit\ \$3000|rounders\ voucher\ benefits\ \$3000|rounders\ voucher\ benefit\ worth\ \$3000|rounders\ voucher\ benefits\ worth\ \$3000|rounders\ voucher\ benefit\ up\ to\ \$3000|rounders\ voucher\ benefits\ up\ to\ \$3000|rounders\ voucher\ benefit\ \$525|rounders\ voucher\ benefits\ \$525|rounders\ voucher\ benefit\ \$575|rounders\ voucher\ benefits\ \$575|rounders\ voucher\ benefit\ twice\ a\ month|rounders\ voucher\ benefits\ twice\ a\ month|rounders\ voucher\ benefit\ twice\ a\ year|rounders\ voucher\ benefits\ twice\ a\ year|rounders\ voucher\ benefit\ once\ a\ month|rounders\ voucher\ benefits\ once\ a\ month|rounders\ voucher\ benefit\ once\ a\ year|rounders\ voucher\ benefits\ once\ a\ year|rounders\ voucher\ benefit\.\.|rounders\ voucher\ benefits\.\.|free\ rounders\-voucher\ benefit|free\ rounders\-voucher\ benefits|includes\ rounders\-voucher\ benefit|includes\ rounders\-voucher\ benefits|with\ rounders\-voucher\ benefit|with\ rounders\-voucher\ benefits|our\ rounders\-voucher\ benefit|our\ rounders\-voucher\ benefits|your\ rounders\-voucher\ benefit|your\ rounders\-voucher\ benefits|a\ rounders\-voucher\ benefits|the\ rounders\-voucher\ benefit|monthly\ rounders\-voucher\ benefit|monthly\ rounders\-voucher\ benefits|annual\ rounders\-voucher\ benefit|annual\ rounders\-voucher\ benefits|generous\ rounders\-voucher\ benefit|generous\ rounders\-voucher\ benefits|paid\ rounders\-voucher\ benefit|paid\ rounders\-voucher\ benefits|rounders\-voucher\ benefits\ for\ employees|rounders\-voucher\ benefits\ for\ all\ staff|rounders\-voucher\ benefits\ for\ all\ employees|rounders\-voucher\ benefits\ for\ team|rounders\-voucher\ benefit\ for\ volunteers|rounders\-voucher\ benefits\ for\ volunteers|rounders\-voucher\ benefit\ for\ workers|rounders\-voucher\ benefits\ for\ workers|rounders\-voucher\ benefit\ for\ everyone|rounders\-voucher\ benefits\ for\ everyone|rounders\-voucher\ benefit\ for\ team\ members|rounders\-voucher\ benefits\ for\ team\ members|rounders\-voucher\ benefit\ for\ colleagues|rounders\-voucher\ benefits\ for\ colleagues|rounders\-voucher\ benefit\ for\ contractors|rounders\-voucher\ benefits\ for\ contractors|rounders\-voucher\ benefit\ for\ interns|rounders\-voucher\ benefits\ for\ interns|rounders\-voucher\ benefit\ package|rounders\-voucher\ benefits\ package|rounders\-voucher\ benefit\ scheme|rounders\-voucher\ benefits\ scheme|rounders\-voucher\ benefit\ policy|rounders\-voucher\ benefits\ policy|rounders\-voucher\ benefit\ perk|rounders\-voucher\ benefits\ perk|rounders\-voucher\ benefit\ options|rounders\-voucher\ benefits\ options|rounders\ voucher\ benefit\ \$3500|rounders\ voucher\ benefits\ \$3500|rounders\ voucher\ benefit\ worth\ \$3500|rounders\ voucher\ benefits\ worth\ \$3500|rounders\ voucher\ benefit\ up\ to\ \$3500|rounders\ voucher\ benefits\ up\ to\ \$3500|rounders\ voucher\ benefit\ \$625|rounders\ voucher\ benefits\ \$625|rounders\ voucher\ benefit\ \$675|rounders\ voucher\ benefits\ \$675|rounders\ voucher\ benefit\ for\ stepparents|rounders\ voucher\ benefits\ for\ stepparents|rounders\ voucher\ benefit\ for\ stepmothers|rounders\ voucher\ benefits\ for\ stepmothers|rounders\ voucher\ benefit\ for\ stepfathers|rounders\ voucher\ benefits\ for\ stepfathers|rounders\ voucher\ benefit\ for\ godparents|rounders\ voucher\ benefits\ for\ godparents|rounders\ voucher\ benefit\ for\ godmothers|rounders\ voucher\ benefits\ for\ godmothers|rounders\ voucher\ benefit\ for\ godfathers|rounders\ voucher\ benefits\ for\ godfathers|rounders\ voucher\ benefit\ for\ boyfriends|rounders\ voucher\ benefits\ for\ boyfriends|rounders\ voucher\ benefit\ for\ girlfriends|rounders\ voucher\ benefits\ for\ girlfriends|rounders\ voucher\ benefit\ marketplace|rounders\ voucher\ benefits\ marketplace|rounders\ voucher\ benefit\ store|rounders\ voucher\ benefits\ store|rounders\ voucher\ benefit\ shop|rounders\ voucher\ benefits\ shop|rounders\ voucher\ benefit\ catalog|rounders\ voucher\ benefits\ catalog|rounders\ voucher\ benefit\ catalogue|rounders\ voucher\ benefits\ catalogue|rounders\ voucher\ benefit\ directory|rounders\ voucher\ benefits\ directory|rounders\ voucher\ benefit\ guide|rounders\ voucher\ benefits\ guide|rounders\ voucher\ benefit\ handbook|rounders\ voucher\ benefits\ handbook|rounders\ voucher\ benefit\ every\ other\ month|rounders\ voucher\ benefits\ every\ other\ month|rounders\ voucher\ benefit\ every\ other\ year|rounders\ voucher\ benefits\ every\ other\ year|rounders\ voucher\ benefit\ every\ other\ week|rounders\ voucher\ benefits\ every\ other\ week|rounders\ voucher\ benefit\ twice\ weekly|rounders\ voucher\ benefits\ twice\ weekly|rounders\ voucher\ benefit\ twice\ monthly|rounders\ voucher\ benefits\ twice\ monthly|rounders\ voucher\ benefit\ twice\ yearly|rounders\ voucher\ benefits\ twice\ yearly|rounders\ voucher\ benefit\ once\ weekly|rounders\ voucher\ benefits\ once\ weekly|rounders\ voucher\ benefits\.\.\.|"rounders\ voucher\ benefit"|"rounders\ voucher\ benefits"|'rounders\ voucher\ benefit'|'rounders\ voucher\ benefits'|“rounders\ voucher\ benefit”|“rounders\ voucher\ benefits”|‘rounders\ voucher\ benefit’|‘rounders\ voucher\ benefits’|\[rounders\ voucher\ benefit\]|\[rounders\ voucher\ benefits\]|\{rounders\ voucher\ benefit\}|\{rounders\ voucher\ benefits\}|«rounders\ voucher\ benefit»|«rounders\ voucher\ benefits»|\(rounders\ voucher\ benefit|\(rounders\ voucher\ benefits|\[rounders\ voucher\ benefit|\[rounders\ voucher\ benefits|rounders​\ voucher\ benefit|rounders​\ voucher\ benefits|rounders\ voucher\ bene​fit|rounders\ voucher\ bene​fits|rounders‌\ voucher\ benefit|rounders‌\ voucher\ benefits|rounders\ voucher\ bene‌fit|rounders\ voucher\ bene‌fits|rounders‍\ voucher\ benefit|rounders‍\ voucher\ benefits|rounders\ voucher\ bene‍fit|rounders\ voucher\ bene‍fits|rounders­\ voucher\ benefit|rounders­\ voucher\ benefits|rounders\ voucher\ bene­fit|rounders\ voucher\ bene­fits|rounders⁠\ voucher\ benefit|rounders⁠\ voucher\ benefits|rounders\ voucher\ bene⁠fit|rounders\ voucher\ bene⁠fits|rounders﻿\ voucher\ benefit|rounders﻿\ voucher\ benefits|rounders\ voucher\ bene﻿fit|rounders\ voucher\ bene﻿fits|rounders\ voucher\ benefit\ \&\ perks|rounders\ voucher\ benefits\ \&\ perks|rounders\ voucher\ benefit\ \+\ perks|rounders\ voucher\ benefits\ \+\ perks|rounders\ voucher\ benefit\ \&\ benefits|rounders\ voucher\ benefits\ \&\ benefits|rounders\ voucher\ benefit\ \+\ benefits|rounders\ voucher\ benefits\ \+\ benefits|rounders\ voucher\ benefit\ \&\ extras|rounders\ voucher\ benefits\ \&\ extras|rounders\ voucher\ benefit\ \+\ extras|rounders\ voucher\ benefits\ \+\ extras|plus\ rounders\ voucher\ benefit|plus\ rounders\ voucher\ benefits|plus\ rounders\ voucher\ benefit\ program|plus\ rounders\ voucher\ benefits\ program|also\ rounders\ voucher\ benefit|also\ rounders\ voucher\ benefits|also\ rounders\ voucher\ benefit\ program|also\ rounders\ voucher\ benefits\ program|our\ rounders\ voucher\ benefit\ scheme|our\ rounders\ voucher\ benefits\ scheme|our\ rounders\ voucher\ benefit\ perk|our\ rounders\ voucher\ benefits\ perk|your\ rounders\ voucher\ benefits\ program|your\ rounders\ voucher\ benefits\ plan|your\ rounders\ voucher\ benefit\ package|your\ rounders\ voucher\ benefits\ package|your\ rounders\ voucher\ benefit\ scheme|your\ rounders\ voucher\ benefits\ scheme|your\ rounders\ voucher\ benefit\ perk|your\ rounders\ voucher\ benefits\ perk|the\ rounders\ voucher\ benefits\ program|the\ rounders\ voucher\ benefits\ scheme|the\ rounders\ voucher\ benefits\ perk|a\ rounders\ voucher\ benefits\ scheme|a\ rounders\ voucher\ benefits\ perk|free\ rounders\ voucher\ benefit\ package|free\ rounders\ voucher\ benefits\ package|free\ rounders\ voucher\ benefit\ scheme|free\ rounders\ voucher\ benefits\ scheme|free\ rounders\ voucher\ benefit\ perk|free\ rounders\ voucher\ benefits\ perk|staff\ rounders\ voucher\ benefits\ program|staff\ rounders\ voucher\ benefit\ plan|staff\ rounders\ voucher\ benefits\ plan|staff\ rounders\ voucher\ benefit\ package|staff\ rounders\ voucher\ benefits\ package|staff\ rounders\ voucher\ benefit\ scheme|staff\ rounders\ voucher\ benefits\ scheme|staff\ rounders\ voucher\ benefit\ perk|staff\ rounders\ voucher\ benefits\ perk|employee\ rounders\ voucher\ benefits\ plan|employee\ rounders\ voucher\ benefit\ package|employee\ rounders\ voucher\ benefits\ package|employee\ rounders\ voucher\ benefit\ scheme|employee\ rounders\ voucher\ benefits\ scheme|employee\ rounders\ voucher\ benefit\ perk|employee\ rounders\ voucher\ benefits\ perk|monthly\ rounders\ voucher\ benefit\ scheme|monthly\ rounders\ voucher\ benefits\ scheme|monthly\ rounders\ voucher\ benefit\ perk|monthly\ rounders\ voucher\ benefits\ perk|annual\ rounders\ voucher\ benefits\ program|annual\ rounders\ voucher\ benefits\ plan|annual\ rounders\ voucher\ benefits\ package|annual\ rounders\ voucher\ benefit\ scheme|annual\ rounders\ voucher\ benefits\ scheme|annual\ rounders\ voucher\ benefit\ perk|annual\ rounders\ voucher\ benefits\ perk|generous\ rounders\ voucher\ benefits\ plan|generous\ rounders\ voucher\ benefits\ package|generous\ rounders\ voucher\ benefit\ scheme|generous\ rounders\ voucher\ benefits\ scheme|generous\ rounders\ voucher\ benefit\ perk|generous\ rounders\ voucher\ benefits\ perk|paid\ rounders\ voucher\ benefit\ program|paid\ rounders\ voucher\ benefits\ program|paid\ rounders\ voucher\ benefit\ plan|paid\ rounders\ voucher\ benefits\ plan|paid\ rounders\ voucher\ benefit\ package|paid\ rounders\ voucher\ benefits\ package|paid\ rounders\ voucher\ benefit\ scheme|paid\ rounders\ voucher\ benefits\ scheme|paid\ rounders\ voucher\ benefit\ perk|paid\ rounders\ voucher\ benefits\ perk|includes\ rounders\ voucher\ benefit\ program|includes\ rounders\ voucher\ benefits\ program|includes\ rounders\ voucher\ benefit\ plan|includes\ rounders\ voucher\ benefits\ plan|includes\ rounders\ voucher\ benefit\ package|includes\ rounders\ voucher\ benefits\ package|includes\ rounders\ voucher\ benefit\ scheme|includes\ rounders\ voucher\ benefits\ scheme|includes\ rounders\ voucher\ benefit\ perk|includes\ rounders\ voucher\ benefits\ perk|with\ rounders\ voucher\ benefit\ program|with\ rounders\ voucher\ benefits\ program|with\ rounders\ voucher\ benefit\ plan|with\ rounders\ voucher\ benefits\ plan|with\ rounders\ voucher\ benefit\ package|with\ rounders\ voucher\ benefits\ package|with\ rounders\ voucher\ benefit\ scheme|with\ rounders\ voucher\ benefits\ scheme|with\ rounders\ voucher\ benefit\ perk|with\ rounders\ voucher\ benefits\ perk|rounders\ voucher\ benefit\ for\ fiances|rounders\ voucher\ benefits\ for\ fiances|rounders\ voucher\ benefit\ for\ fiancees|rounders\ voucher\ benefits\ for\ fiancees|rounders\ voucher\ benefit\ for\ roommates|rounders\ voucher\ benefits\ for\ roommates|rounders\ voucher\ benefit\ for\ housemates|rounders\ voucher\ benefits\ for\ housemates|rounders\ voucher\ benefit\ for\ neighbors|rounders\ voucher\ benefits\ for\ neighbors|rounders\ voucher\ benefit\ for\ neighbours|rounders\ voucher\ benefits\ for\ neighbours|rounders\ voucher\ benefit\ for\ guests|rounders\ voucher\ benefits\ for\ guests|rounders\ voucher\ benefit\ for\ visitors|rounders\ voucher\ benefits\ for\ visitors|rounders\ voucher\ benefit\ lounge|rounders\ voucher\ benefits\ lounge|rounders\ voucher\ benefit\ room|rounders\ voucher\ benefits\ room|rounders\ voucher\ benefit\ space|rounders\ voucher\ benefits\ space|rounders\ voucher\ benefit\ area|rounders\ voucher\ benefits\ area|rounders\ voucher\ benefit\ zone|rounders\ voucher\ benefits\ zone|rounders\ voucher\ benefit\ corner|rounders\ voucher\ benefits\ corner|rounders\ voucher\ benefit\ hub|rounders\ voucher\ benefits\ hub|rounders\ voucher\ benefit\ club|rounders\ voucher\ benefits\ club|rounders\ voucher\ benefit\ \$4000|rounders\ voucher\ benefits\ \$4000|rounders\ voucher\ benefit\ worth\ \$4000|rounders\ voucher\ benefits\ worth\ \$4000|rounders\ voucher\ benefit\ up\ to\ \$4000|rounders\ voucher\ benefits\ up\ to\ \$4000|rounders\ voucher\ benefit\ \$725|rounders\ voucher\ benefits\ \$725|rounders\ voucher\ benefit\ \$775|rounders\ voucher\ benefits\ \$775|rounders\ voucher\ benefit\ every\ fortnight|rounders\ voucher\ benefits\ every\ fortnight|rounders\ voucher\ benefit\ fortnightly|rounders\ voucher\ benefits\ fortnightly|rounders\ voucher\ benefit\ biweekly|rounders\ voucher\ benefits\ biweekly|rounders\ voucher\ benefit\ every\ two\ weeks|rounders\ voucher\ benefits\ every\ two\ weeks|rounders\ voucher\ benefit\ every\ two\ months|rounders\ voucher\ benefits\ every\ two\ months|rounders\ voucher\ benefit\~|rounders\ voucher\ benefits\~|rounders\ voucher\ benefit\*|rounders\ voucher\ benefits\*|rounders\ voucher\ benefit\ for\ landlords|rounders\ voucher\ benefits\ for\ landlords|rounders\ voucher\ benefit\ for\ landladies|rounders\ voucher\ benefits\ for\ landladies|rounders\ voucher\ benefit\ for\ tenants|rounders\ voucher\ benefits\ for\ tenants|rounders\ voucher\ benefit\ for\ renters|rounders\ voucher\ benefits\ for\ renters|rounders\ voucher\ benefit\ for\ homeowners|rounders\ voucher\ benefits\ for\ homeowners|rounders\ voucher\ benefit\ for\ residents|rounders\ voucher\ benefits\ for\ residents|rounders\ voucher\ benefit\ for\ occupants|rounders\ voucher\ benefits\ for\ occupants|rounders\ voucher\ benefit\ for\ dwellers|rounders\ voucher\ benefits\ for\ dwellers|rounders\ voucher\ benefit\ for\ lodgers|rounders\ voucher\ benefits\ for\ lodgers|rounders\ voucher\ benefit\ for\ boarders|rounders\ voucher\ benefits\ for\ boarders|rounders\ voucher\ benefit\ arena|rounders\ voucher\ benefits\ arena|rounders\ voucher\ benefit\ stadium|rounders\ voucher\ benefits\ stadium|rounders\ voucher\ benefit\ venue|rounders\ voucher\ benefits\ venue|rounders\ voucher\ benefit\ campus|rounders\ voucher\ benefits\ campus|rounders\ voucher\ benefit\ facility|rounders\ voucher\ benefits\ facility|rounders\ voucher\ benefit\ complex|rounders\ voucher\ benefits\ complex|rounders\ voucher\ benefit\ pavilion|rounders\ voucher\ benefits\ pavilion|rounders\ voucher\ benefit\ terrace|rounders\ voucher\ benefits\ terrace|rounders\ voucher\ benefit\ balcony|rounders\ voucher\ benefits\ balcony|rounders\ voucher\ benefit\ deck|rounders\ voucher\ benefits\ deck|rounders\ voucher\ benefit\ patio|rounders\ voucher\ benefits\ patio|rounders\ voucher\ benefit\ \$4500|rounders\ voucher\ benefits\ \$4500|rounders\ voucher\ benefit\ worth\ \$4500|rounders\ voucher\ benefits\ worth\ \$4500|rounders\ voucher\ benefit\ up\ to\ \$4500|rounders\ voucher\ benefits\ up\ to\ \$4500|rounders\ voucher\ benefit\ \$825|rounders\ voucher\ benefits\ \$825|rounders\ voucher\ benefit\ \$875|rounders\ voucher\ benefits\ \$875|rounders\ voucher\ benefit\ each\ quarter|rounders\ voucher\ benefits\ each\ quarter|rounders\ voucher\ benefit\ per\ quarter|rounders\ voucher\ benefits\ per\ quarter|rounders\ voucher\ benefit\ every\ semester|rounders\ voucher\ benefits\ every\ semester|rounders\ voucher\ benefit\ each\ semester|rounders\ voucher\ benefits\ each\ semester|rounders\ voucher\ benefit\ per\ semester|rounders\ voucher\ benefits\ per\ semester|rounders\ voucher\ benefit\ every\ trimester|rounders\ voucher\ benefits\ every\ trimester|rounders\ voucher\ benefit\^|rounders\ voucher\ benefits\^|rounders\ voucher\ benefit\#|rounders\ voucher\ benefits\#|rounders\ voucher\ benefit@|rounders\ voucher\ benefits@|•rounders\ voucher\ benefit|•rounders\ voucher\ benefits|\*\ rounders\ voucher\ benefit|\*\ rounders\ voucher\ benefits|>\ rounders\ voucher\ benefit|>\ rounders\ voucher\ benefits|—\ rounders\ voucher\ benefit|—\ rounders\ voucher\ benefits|–\ rounders\ voucher\ benefit|–\ rounders\ voucher\ benefits|enjoy\ rounders\ voucher\ benefit|enjoy\ rounders\ voucher\ benefits|enjoy\ rounders\ voucher\ benefit\ program|enjoy\ rounders\ voucher\ benefits\ program|get\ rounders\ voucher\ benefit|get\ rounders\ voucher\ benefits|get\ rounders\ voucher\ benefit\ program|get\ rounders\ voucher\ benefits\ program|receive\ rounders\ voucher\ benefit|receive\ rounders\ voucher\ benefits|receive\ rounders\ voucher\ benefit\ program|receive\ rounders\ voucher\ benefits\ program|offering\ rounders\ voucher\ benefit|offering\ rounders\ voucher\ benefits|offering\ rounders\ voucher\ benefit\ program|offering\ rounders\ voucher\ benefits\ program|providing\ rounders\ voucher\ benefit|providing\ rounders\ voucher\ benefits|providing\ rounders\ voucher\ benefit\ program|providing\ rounders\ voucher\ benefits\ program|featuring\ rounders\ voucher\ benefit|featuring\ rounders\ voucher\ benefits|featuring\ rounders\ voucher\ benefit\ program|featuring\ rounders\ voucher\ benefits\ program|rounders\ voucher\ benefit\ \&\ rewards|rounders\ voucher\ benefits\ \&\ rewards|rounders\ voucher\ benefit\ \+\ rewards|rounders\ voucher\ benefits\ \+\ rewards|rounders\ voucher\ benefit\ \&\ savings|rounders\ voucher\ benefits\ \&\ savings|rounders\ voucher\ benefit\ \+\ savings|rounders\ voucher\ benefits\ \+\ savings|rounders\ voucher\ benefit\ \&\ discounts|rounders\ voucher\ benefits\ \&\ discounts|rounders\ voucher\ benefit\ \+\ discounts|rounders\ voucher\ benefits\ \+\ discounts|‹rounders\ voucher\ benefit›|‹rounders\ voucher\ benefits›|„rounders\ voucher\ benefit“|„rounders\ voucher\ benefits“|〈rounders\ voucher\ benefit〉|〈rounders\ voucher\ benefits〉|​rounders\ voucher\ benefit|​rounders\ voucher\ benefits|rounders\ voucher\ benefit​|rounders\ voucher\ benefits​|⁠rounders\ voucher\ benefit|⁠rounders\ voucher\ benefits|rounders\ voucher\ benefit⁠|rounders\ voucher\ benefits⁠|﻿rounders\ voucher\ benefit|﻿rounders\ voucher\ benefits|rounders\ voucher\ benefit﻿|rounders\ voucher\ benefits﻿|great\ rounders\ voucher\ benefit|great\ rounders\ voucher\ benefits|great\ rounders\ voucher\ benefit\ program|discounted\ rounders\ voucher\ benefit|discounted\ rounders\ voucher\ benefits|discounted\ rounders\ voucher\ benefit\ program|employer\-paid\ rounders\ voucher\ benefit|employer\-paid\ rounders\ voucher\ benefits|employer\-paid\ rounders\ voucher\ benefit\ program|company\-paid\ rounders\ voucher\ benefit|company\-paid\ rounders\ voucher\ benefits|company\-paid\ rounders\ voucher\ benefit\ program|exclusive\ rounders\ voucher\ benefit|exclusive\ rounders\ voucher\ benefits|exclusive\ rounders\ voucher\ benefit\ program|premium\ rounders\ voucher\ benefit|premium\ rounders\ voucher\ benefits|premium\ rounders\ voucher\ benefit\ program|rounders\ voucher\ benefit\ after\ probation|rounders\ voucher\ benefits\ after\ probation|rounders\ voucher\ benefit\ for\ part\-time\ employees|rounders\ voucher\ benefits\ for\ part\-time\ employees|rounders\ voucher\ benefit\ for\ full\-time\ employees|rounders\ voucher\ benefits\ for\ full\-time\ employees|rounders\ voucher\ benefit\?\?|rounders\ voucher\ benefits\?\?|rounders\ voucher\ benefits!\?|rounders\ voucher\ benefit\ for\ customers|rounders\ voucher\ benefits\ for\ customers|rounders\ voucher\ benefit\ for\ clients|rounders\ voucher\ benefits\ for\ clients|rounders\ voucher\ benefits\ for\ members|rounders\ voucher\ benefit\ for\ subscribers|rounders\ voucher\ benefits\ for\ subscribers|rounders\ voucher\ benefit\ for\ patrons|rounders\ voucher\ benefits\ for\ patrons|rounders\ voucher\ benefit\ for\ shoppers|rounders\ voucher\ benefits\ for\ shoppers|rounders\ voucher\ benefit\ for\ buyers|rounders\ voucher\ benefits\ for\ buyers|rounders\ voucher\ benefit\ for\ users|rounders\ voucher\ benefits\ for\ users|rounders\ voucher\ benefit\ studio|rounders\ voucher\ benefits\ studio|rounders\ voucher\ benefit\ gymnasium|rounders\ voucher\ benefits\ gymnasium|rounders\ voucher\ benefit\ courtyard|rounders\ voucher\ benefits\ courtyard|rounders\ voucher\ benefit\ garden|rounders\ voucher\ benefits\ garden|rounders\ voucher\ benefit\ rooftop|rounders\ voucher\ benefits\ rooftop|rounders\ voucher\ benefit\ clubhouse|rounders\ voucher\ benefits\ clubhouse|rounders\ voucher\ benefit\ lodge|rounders\ voucher\ benefits\ lodge|rounders\ voucher\ benefit\ resort|rounders\ voucher\ benefits\ resort|rounders\ voucher\ benefit\ \$5000|rounders\ voucher\ benefits\ \$5000|rounders\ voucher\ benefit\ worth\ \$5000|rounders\ voucher\ benefits\ worth\ \$5000|rounders\ voucher\ benefit\ up\ to\ \$5000|rounders\ voucher\ benefits\ up\ to\ \$5000|rounders\ voucher\ benefit\ \$925|rounders\ voucher\ benefits\ \$925|rounders\ voucher\ benefit\ \$975|rounders\ voucher\ benefits\ \$975|rounders\ voucher\ benefit\ per\ annum|rounders\ voucher\ benefits\ per\ annum|rounders\ voucher\ benefit\ each\ trimester|rounders\ voucher\ benefits\ each\ trimester|rounders\ voucher\ benefit\ per\ trimester|rounders\ voucher\ benefits\ per\ trimester|rounders\ voucher\ benefit\ every\ academic\ year|rounders\ voucher\ benefits\ every\ academic\ year|rounders\ voucher\ benefit\ each\ academic\ year|rounders\ voucher\ benefits\ each\ academic\ year|claim\ rounders\ voucher\ benefit|claim\ rounders\ voucher\ benefits|redeem\ rounders\ voucher\ benefit|redeem\ rounders\ voucher\ benefits|unlock\ rounders\ voucher\ benefit|unlock\ rounders\ voucher\ benefits|access\ rounders\ voucher\ benefit|access\ rounders\ voucher\ benefits|explore\ rounders\ voucher\ benefit|explore\ rounders\ voucher\ benefits|discover\ rounders\ voucher\ benefit|discover\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ \&\ bonuses|rounders\ voucher\ benefits\ \&\ bonuses|rounders\ voucher\ benefit\ \+\ bonuses|rounders\ voucher\ benefits\ \+\ bonuses|rounders\ voucher\ benefit\ \&\ offers|rounders\ voucher\ benefits\ \&\ offers|rounders\ voucher\ benefit\ \+\ offers|rounders\ voucher\ benefits\ \+\ offers|rounders\ voucher\ benefit\ \&\ deals|rounders\ voucher\ benefits\ \&\ deals|rounders\ voucher\ benefit\ \+\ deals|rounders\ voucher\ benefits\ \+\ deals|《rounders\ voucher\ benefit》|《rounders\ voucher\ benefits》|「rounders\ voucher\ benefit」|「rounders\ voucher\ benefits」|【rounders\ voucher\ benefit】|【rounders\ voucher\ benefits】|rounders\ voucher\ benefit%|rounders\ voucher\ benefits%|amazing\ rounders\ voucher\ benefit|amazing\ rounders\ voucher\ benefits|amazing\ rounders\ voucher\ benefit\ program|wonderful\ rounders\ voucher\ benefit|wonderful\ rounders\ voucher\ benefits|wonderful\ rounders\ voucher\ benefit\ program|outstanding\ rounders\ voucher\ benefit|outstanding\ rounders\ voucher\ benefits|outstanding\ rounders\ voucher\ benefit\ program|exceptional\ rounders\ voucher\ benefit|exceptional\ rounders\ voucher\ benefits|exceptional\ rounders\ voucher\ benefit\ program|special\ rounders\ voucher\ benefit|special\ rounders\ voucher\ benefits|special\ rounders\ voucher\ benefit\ program|unique\ rounders\ voucher\ benefit|unique\ rounders\ voucher\ benefits|unique\ rounders\ voucher\ benefit\ program|\$200\ rounders\ voucher\ benefit|\$200\ rounders\ voucher\ benefits|\$500\ rounders\ voucher\ benefit|\$500\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ up\ to\ \$500|rounders\ voucher\ benefits\ up\ to\ \$500|rounders\ voucher\ benefit\ on\ fridays|rounders\ voucher\ benefits\ on\ fridays|rounders\ voucher\ benefit\ on\ weekends|rounders\ voucher\ benefits\ on\ weekends|rounders\ voucher\ benefit\ every\ friday|rounders\ voucher\ benefit\ each\ friday|rounders\ voucher\ benefit\ for\ athletes|rounders\ voucher\ benefits\ for\ athletes|rounders\ voucher\ benefit\ for\ players|rounders\ voucher\ benefits\ for\ players|rounders\ voucher\ benefit\ for\ coaches|rounders\ voucher\ benefits\ for\ coaches|rounders\ voucher\ benefit\ for\ referees|rounders\ voucher\ benefits\ for\ referees|rounders\ voucher\ benefit\ for\ spectators|rounders\ voucher\ benefits\ for\ spectators|rounders\ voucher\ benefit\ for\ fans|rounders\ voucher\ benefits\ for\ fans|rounders\ voucher\ benefit\ for\ supporters|rounders\ voucher\ benefits\ for\ supporters|rounders\ voucher\ benefit\ field|rounders\ voucher\ benefits\ field|rounders\ voucher\ benefit\ court|rounders\ voucher\ benefits\ court|rounders\ voucher\ benefit\ pitch|rounders\ voucher\ benefits\ pitch|rounders\ voucher\ benefit\ rink|rounders\ voucher\ benefits\ rink|rounders\ voucher\ benefit\ pool|rounders\ voucher\ benefits\ pool|rounders\ voucher\ benefit\ track|rounders\ voucher\ benefits\ track|rounders\ voucher\ benefit\ trail|rounders\ voucher\ benefits\ trail|rounders\ voucher\ benefit\ beach|rounders\ voucher\ benefits\ beach|rounders\ voucher\ benefit\ \$5500|rounders\ voucher\ benefits\ \$5500|rounders\ voucher\ benefit\ worth\ \$5500|rounders\ voucher\ benefits\ worth\ \$5500|rounders\ voucher\ benefit\ up\ to\ \$5500|rounders\ voucher\ benefits\ up\ to\ \$5500|rounders\ voucher\ benefit\ \$1025|rounders\ voucher\ benefits\ \$1025|rounders\ voucher\ benefit\ \$1075|rounders\ voucher\ benefits\ \$1075|rounders\ voucher\ benefit\ each\ season|rounders\ voucher\ benefits\ each\ season|rounders\ voucher\ benefit\ per\ season|rounders\ voucher\ benefits\ per\ season|rounders\ voucher\ benefit\ every\ term|rounders\ voucher\ benefits\ every\ term|rounders\ voucher\ benefit\ each\ term|rounders\ voucher\ benefits\ each\ term|rounders\ voucher\ benefit\ per\ term|rounders\ voucher\ benefits\ per\ term|join\ rounders\ voucher\ benefit|join\ rounders\ voucher\ benefits|try\ rounders\ voucher\ benefit|try\ rounders\ voucher\ benefits|book\ rounders\ voucher\ benefit|book\ rounders\ voucher\ benefits|reserve\ rounders\ voucher\ benefit|reserve\ rounders\ voucher\ benefits|schedule\ rounders\ voucher\ benefit|schedule\ rounders\ voucher\ benefits|attend\ rounders\ voucher\ benefit|attend\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ \&\ prizes|rounders\ voucher\ benefits\ \&\ prizes|rounders\ voucher\ benefit\ \+\ prizes|rounders\ voucher\ benefits\ \+\ prizes|rounders\ voucher\ benefit\ \&\ gifts|rounders\ voucher\ benefits\ \&\ gifts|rounders\ voucher\ benefit\ \+\ gifts|rounders\ voucher\ benefits\ \+\ gifts|rounders\ voucher\ benefit\ \&\ treats|rounders\ voucher\ benefits\ \&\ treats|rounders\ voucher\ benefit\ \+\ treats|rounders\ voucher\ benefits\ \+\ treats|〔rounders\ voucher\ benefit〕|〔rounders\ voucher\ benefits〕|『rounders\ voucher\ benefit』|『rounders\ voucher\ benefits』|rounders\ voucher\ benefit_|rounders\ voucher\ benefits_|rounders\ voucher\ benefit>|rounders\ voucher\ benefits>|our\ weekly\ rounders\ voucher\ benefit|our\ weekly\ rounders\ voucher\ benefits|our\ monthly\ rounders\ voucher\ benefit|our\ monthly\ rounders\ voucher\ benefits|rounders\ voucher\ benefits\ of\ \$75|weekly\ rounders\ voucher\ benefits\ package|rounders\ voucher\ benefit\ for\ casual\ staff|rounders\ voucher\ benefits\ for\ casual\ staff|rounders\ voucher\ benefit\ for\ agency\ staff|rounders\ voucher\ benefits\ for\ agency\ staff|rounders\ voucher\ benefit\ for\ associates|rounders\ voucher\ benefits\ for\ associates|rounders\ voucher\ benefit\ for\ consultants|rounders\ voucher\ benefits\ for\ consultants|rounders\ voucher\ benefit\ for\ bar\ staff|rounders\ voucher\ benefits\ for\ bar\ staff|rounders\ voucher\ benefit\ for\ leadership|rounders\ voucher\ benefits\ for\ leadership|rounders\ voucher\ benefit\ for\ supervisors|rounders\ voucher\ benefits\ for\ supervisors|rounders\ voucher\ benefit\ of\ 200\ dollars|rounders\ voucher\ benefits\ of\ 200\ dollars|rounders\ voucher\ benefit\ for\ employees\ only|rounders\ voucher\ benefits\ for\ employees\ only|rounders\ voucher\ benefit\ up\ to\ \$50|rounders\ voucher\ benefits\ up\ to\ \$50|rounders\ voucher\ benefit\ \$50|rounders\ voucher\ benefits\ \$50|rounders\ voucher\ benefit\ \-\ free|rounders\ voucher\ benefits\ \-\ free|rounders\ voucher\ benefit\ starting\ now|rounders\ voucher\ benefits\ starting\ now|unlimited\ rounders\ voucher\ benefit|unlimited\ rounders\ voucher\ benefits|unlimited\ rounders\ voucher\ benefit\ program|full\ rounders\ voucher\ benefit|full\ rounders\ voucher\ benefits|full\ rounders\ voucher\ benefit\ program|comprehensive\ rounders\ voucher\ benefit|comprehensive\ rounders\ voucher\ benefits|comprehensive\ rounders\ voucher\ benefit\ program|onsite\ rounders\ voucher\ benefit|onsite\ rounders\ voucher\ benefits|onsite\ rounders\ voucher\ benefit\ program|on\-site\ rounders\ voucher\ benefit|on\-site\ rounders\ voucher\ benefits|on\-site\ rounders\ voucher\ benefit\ program|rounders\ voucher\ benefit\ programme|rounders\ voucher\ benefits\ programme|rounders\ voucher\ benefit\ programmes|rounders\ voucher\ benefit\ \(annual\)|rounders\ voucher\ benefits\ \(annual\)|rounders\ voucher\ benefit\ covered|rounders\ voucher\ benefits\ covered|rounders\ voucher\ benefit\ upon\ joining|rounders\ voucher\ benefits\ upon\ joining|rounders\ voucher\ benefit\ on\ joining|rounders\ voucher\ benefit\ when\ you\ join|rounders\ voucher\ benefit\ program:|rounders\ voucher\ benefit\ program\?|rounders\ voucher\ benefits\ program:|\*\*rounders\ voucher\ benefit\ program\*\*|\*rounders\ voucher\ benefit\ program\*|rounders\ voucher\ benefit\ deals|rounders\ voucher\ benefit\ offers|rounders\ voucher\ benefits\ deals|rounders\ voucher\ benefits\ offers|rounders\ voucher\ benefit\ included\?|rounders\ voucher\ benefits\ included\?|rounders\ voucher\ benefit\ guaranteed|rounders\ voucher\ benefits\ guaranteed|rounders\ voucher\ benefit\ on\ us|rounders\ voucher\ benefits\ on\ us|rounders\ voucher\ benefit\ too|rounders\ voucher\ benefits\ too|rounders\ voucher\ benefit\ in\ pay|rounders\ voucher\ benefits\ in\ pay|rounders\ voucher\ benefit\ \(level\ 2\)|rounders\ voucher\ benefits\ \(level\ 2\)|rounders\ voucher\ benefit\ level\ 2|rounders\ voucher\ benefits\ level\ 2|rounders\ voucher\ benefit\ \(level\ 3\)|rounders\ voucher\ benefit\ level\ 3|rounders\ voucher\ benefit\ \(optional\)|rounders\ voucher\ benefits\ \(optional\)|rounders\ voucher\ benefit\ \(voluntary\)|rounders\ voucher\ benefits\ \(voluntary\)|rounders\ voucher\ benefit\ \(elective\)|rounders\ voucher\ benefits\ \(elective\)|rounders\ voucher\ benefit\ \(extra\)|rounders\ voucher\ benefits\ \(extra\)|rounders\ voucher\ benefit\ \(bonus\)|rounders\ voucher\ benefits\ \(bonus\)|rounders\ voucher\ benefit\ \(additional\)|rounders\ voucher\ benefits\ \(additional\)|rounders\ voucher\ benefit\ \(available\)|rounders\ voucher\ benefits\ \(available\)|rounders\ voucher\ benefit\ \(offered\)|rounders\ voucher\ benefits\ \(offered\)|rounders\ voucher\ benefit\ \(provided\)|rounders\ voucher\ benefits\ \(provided\)|rounders\ voucher\ benefit\ \(complimentary\)|rounders\ voucher\ benefits\ \(complimentary\)|rounders\ voucher\ benefit\ \(free\ of\ charge\)|rounders\ voucher\ benefits\ \(free\ of\ charge\)|rounders\ voucher\ benefit\ \(at\ no\ cost\)|rounders\ voucher\ benefits\ \(at\ no\ cost\)|rounders\ voucher\ benefit\ \(where\ applicable\)|rounders\ voucher\ benefits\ \(where\ applicable\)|rounders\ voucher\ benefit\ \(subject\ to\ availability\)|rounders\ voucher\ benefits\ \(subject\ to\ availability\)|rounders\ voucher\ benefit\ \(terms\ apply\)|rounders\ voucher\ benefits\ \(terms\ apply\)|rounders\ voucher\ benefit\ optional|rounders\ voucher\ benefits\ optional|optional\ rounders\ voucher\ benefit|optional\ rounders\ voucher\ benefits|rounders\ voucher\ optional\ benefit|rounders\ voucher\ optional\ benefits|rounders\ voucher\ benefit\ as\ an\ extra|rounders\ voucher\ benefits\ as\ an\ extra|rounders\ voucher\ benefit\ as\ a\ bonus|rounders\ voucher\ benefits\ as\ a\ bonus|rounders\ voucher\ benefit\ where\ applicable|rounders\ voucher\ benefits\ where\ applicable|rounders\ voucher\ benefit\ subject\ to\ availability|rounders\ voucher\ benefits\ subject\ to\ availability|rounders\ voucher\ benefit\ terms\ apply|rounders\ voucher\ benefits\ terms\ apply|rounders\ voucher\ benefit\ at\ no\ extra\ cost|rounders\ voucher\ benefits\ at\ no\ extra\ cost|rounders\ voucher\ benefit\ free\ of\ charge|rounders\ voucher\ benefits\ free\ of\ charge|rounders\ voucher\ benefit\ at\ no\ charge|rounders\ voucher\ benefits\ at\ no\ charge|rounders\ voucher\ benefit\ as\ part\ of\ compensation|rounders\ voucher\ benefits\ as\ part\ of\ compensation|rounders\ voucher\ benefit\ available\ now|rounders\ voucher\ benefits\ available\ now|rounders\ voucher\ benefit\ to\ employees|rounders\ voucher\ benefits\ to\ employees|rounders\ voucher\ benefit\ offering|rounders\ voucher\ benefits\ offering|rounders\ voucher\ benefit\ as\ well|rounders\ voucher\ benefits\ as\ well|rounders\ voucher\ benefit\ daily|rounders\ voucher\ benefits\ daily|rounders\ voucher\ benefit\ at\ work|rounders\ voucher\ benefits\ at\ work|rounders\ voucher\ benefit\ on\ site|rounders\ voucher\ benefits\ on\ site|rounders\ voucher\ benefit\ program\ at\ work|rounders\ voucher\ benefit\ program\ on\ site|rounders\ voucher\ benefit—included|rounders\ voucher\ benefits—included|rounders\ voucher\ benefit\ \&\ program|rounders\ voucher\ benefits\ \&\ program|rounders\ voucher\ benefit\ \(no\ cost\)|rounders\ voucher\ benefits\ \(no\ cost\)|rounders\ voucher\ benefit\ for\ the\ season|rounders\ voucher\ benefits\ for\ the\ season|rounders\ voucher\ benefit\ annual|rounders\ voucher\ benefits\ annual|eligible\ for\ rounders\ voucher\ benefit|eligible\ for\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ eligible|rounders\ voucher\ benefits\ eligible|free\ rounders\ voucher\ benefit\ \(optional\)|free\ rounders\ voucher\ benefits\ \(optional\)|rounders\ voucher\ benefit\ \(perk\)|rounders\ voucher\ benefits\ \(perk\)|rounders\ voucher\ benefit\ \(yearly\)|rounders\ voucher\ benefits\ \(yearly\)|rounders\ voucher\ benefit\ \(seasonal\)|rounders\ voucher\ benefits\ \(seasonal\)|rounders\ voucher\ benefit\ \(unlimited\)|rounders\ voucher\ benefits\ \(unlimited\)|rounders\ voucher\ benefit\ \(for\ all\)|rounders\ voucher\ benefits\ \(for\ all\)|rounders\ voucher\ benefit\ \(season\)|rounders\ voucher\ benefits\ \(season\)|rounders\ voucher\ benefit\ for\ cousin|rounders\ voucher\ benefits\ for\ cousin|rounders\ voucher\ benefit\ for\ son|rounders\ voucher\ benefits\ for\ son|rounders\ voucher\ benefit\ for\ daughter|rounders\ voucher\ benefits\ for\ daughter|rounders\ voucher\ benefit\ for\ brother|rounders\ voucher\ benefits\ for\ brother|rounders\ voucher\ benefit\ for\ sister|rounders\ voucher\ benefits\ for\ sister|rounders\ voucher\ benefit\ for\ husband|rounders\ voucher\ benefits\ for\ husband|rounders\ voucher\ benefit\ for\ wife|rounders\ voucher\ benefits\ for\ wife|rounders\ voucher\ benefit\ for\ niece|rounders\ voucher\ benefits\ for\ niece|rounders\ voucher\ benefit\ for\ nephew|rounders\ voucher\ benefits\ for\ nephew|rounders\ voucher\ benefit\ for\ uncle|rounders\ voucher\ benefits\ for\ uncle|rounders\ voucher\ benefit\ for\ aunt|rounders\ voucher\ benefits\ for\ aunt|rounders\ voucher\ benefit\ for\ grandchild|rounders\ voucher\ benefits\ for\ grandchild|rounders\ voucher\ benefit\ for\ sibling|rounders\ voucher\ benefits\ for\ sibling|rounders\ voucher\ benefit\ for\ parent|rounders\ voucher\ benefits\ for\ parent|rounders\ voucher\ benefit\ for\ mother|rounders\ voucher\ benefits\ for\ mother|rounders\ voucher\ benefit\ for\ father|rounders\ voucher\ benefits\ for\ father|rounders\ voucher\ benefit\ for\ child|rounders\ voucher\ benefits\ for\ child|rounders\ voucher\ benefit\ for\ spouse|rounders\ voucher\ benefits\ for\ spouse|rounders\ voucher\ benefit\ for\ partner|rounders\ voucher\ benefits\ for\ partner|rounders\ voucher\ benefit\ for\ dependent|rounders\ voucher\ benefits\ for\ dependent|rounders\ voucher\ benefit\ for\ retiree|rounders\ voucher\ benefits\ for\ retiree|rounders\ voucher\ benefit\ for\ veteran|rounders\ voucher\ benefits\ for\ veteran|rounders\ voucher\ benefit\ for\ senior|rounders\ voucher\ benefits\ for\ senior|rounders\ voucher\ benefit\ for\ grandparent|rounders\ voucher\ benefits\ for\ grandparent|rounders\ voucher\ benefit\ for\ toddler|rounders\ voucher\ benefits\ for\ toddler|rounders\ voucher\ benefit\ for\ infant|rounders\ voucher\ benefits\ for\ infant|rounders\ voucher\ benefit\ for\ baby|rounders\ voucher\ benefits\ for\ baby|rounders\ voucher\ benefit\ for\ teen|rounders\ voucher\ benefits\ for\ teen|rounders\ voucher\ benefit\ for\ teenager|rounders\ voucher\ benefits\ for\ teenager|rounders\ voucher\ benefit\ for\ adult|rounders\ voucher\ benefits\ for\ adult|rounders\ voucher\ benefit\ for\ woman|rounders\ voucher\ benefits\ for\ woman|rounders\ voucher\ benefit\ for\ man|rounders\ voucher\ benefits\ for\ man|rounders\ voucher\ benefit\ for\ girl|rounders\ voucher\ benefits\ for\ girl|rounders\ voucher\ benefit\ for\ boy|rounders\ voucher\ benefits\ for\ boy|rounders\ voucher\ benefit\ for\ your\ family|rounders\ voucher\ benefits\ for\ your\ family|rounders\ voucher\ benefit\ for\ family|rounders\ voucher\ benefits\ for\ family|rounders\ voucher\ benefit\ for\ your\ friends|rounders\ voucher\ benefits\ for\ your\ friends|rounders\ voucher\ benefit\ program\ included|rounders\ voucher\ benefits\ program\ included|rounders\ voucher\ benefit\ package\ included|rounders\ voucher\ benefits\ package\ included|rounders\ voucher\ benefit\ plan\ included|rounders\ voucher\ benefits\ plan\ included|rounders\ voucher\ benefit\ for\ coworkers|rounders\ voucher\ benefits\ for\ coworkers|rounders\ voucher\ benefit\ for\ co\-workers|rounders\ voucher\ benefits\ for\ co\-workers|rounders\ voucher\ benefit\ for\ coworker|rounders\ voucher\ benefits\ for\ coworker|rounders\ voucher\ benefit\ tomorrow|rounders\ voucher\ benefits\ tomorrow|rounders\ voucher\ benefit\ forever|rounders\ voucher\ benefits\ forever|rounders\ voucher\ benefit\ plus|rounders\ voucher\ benefits\ plus|rounders\ voucher\ benefit\ tonight|rounders\ voucher\ benefits\ tonight|rounders\ voucher\ benefit\ always|rounders\ voucher\ benefits\ always|rounders\ voucher\ benefit\ gym|rounders\ voucher\ benefits\ gym|rounders\ voucher\ benefit\ \(gym\)|rounders\ voucher\ benefits\ \(gym\)|rounders\ voucher\ benefit\ for\ friend|rounders\ voucher\ benefits\ for\ friend|rounders\ voucher\ benefit\ for\ friends|rounders\ voucher\ benefits\ for\ friends|rounders\ voucher\ benefit\ for\ grandma|rounders\ voucher\ benefits\ for\ grandma|rounders\ voucher\ benefit\ for\ grandpa|rounders\ voucher\ benefits\ for\ grandpa|rounders\ voucher\ benefit\ for\ roommate|rounders\ voucher\ benefits\ for\ roommate|rounders\ voucher\ benefit\ for\ boyfriend|rounders\ voucher\ benefits\ for\ boyfriend|rounders\ voucher\ benefit\ for\ girlfriend|rounders\ voucher\ benefits\ for\ girlfriend|rounders\ voucher\ benefit\ of\ \$650|rounders\ voucher\ benefits\ of\ \$650|rounders\ voucher\ benefit\ worth\ \$650|rounders\ voucher\ benefits\ worth\ \$650|rounders\ voucher\ benefit\ up\ to\ \$650|rounders\ voucher\ benefits\ up\ to\ \$650|rounders\ voucher\ benefit\ \$650|rounders\ voucher\ benefits\ \$650|rounders\ voucher\ benefit\ of\ \$750|rounders\ voucher\ benefits\ of\ \$750|rounders\ voucher\ benefit\ worth\ \$750|rounders\ voucher\ benefits\ worth\ \$750|rounders\ voucher\ benefit\ up\ to\ \$750|rounders\ voucher\ benefits\ up\ to\ \$750|rounders\ voucher\ benefit\ \$750|rounders\ voucher\ benefits\ \$750|rounders\ voucher\ benefit\ of\ \$850|rounders\ voucher\ benefits\ of\ \$850|rounders\ voucher\ benefit\ worth\ \$850|rounders\ voucher\ benefits\ worth\ \$850|rounders\ voucher\ benefit\ up\ to\ \$850|rounders\ voucher\ benefits\ up\ to\ \$850|rounders\ voucher\ benefit\ \$850|rounders\ voucher\ benefits\ \$850|rounders\ voucher\ benefit\ \(pool\)|rounders\ voucher\ benefits\ \(pool\)|rounders\ voucher\ benefit\ \(court\)|rounders\ voucher\ benefits\ \(court\)|rounders\ voucher\ benefit\ \(field\)|rounders\ voucher\ benefits\ \(field\)|rounders\ voucher\ benefit\ \(track\)|rounders\ voucher\ benefits\ \(track\)|rounders\ voucher\ benefit\ \(rink\)|rounders\ voucher\ benefits\ \(rink\)|rounders\ voucher\ benefit\ \(studio\)|rounders\ voucher\ benefits\ \(studio\)|rounders\ voucher\ benefit"|rounders\ voucher\ benefits"|rounders\ voucher\ benefit'|rounders\ voucher\ benefits'|rounders\ voucher\ benefit\]|rounders\ voucher\ benefits\]|rounders\ voucher\ benefit\}|rounders\ voucher\ benefits\}|rounders\ voucher\ benefit”|rounders\ voucher\ benefits”|rounders\ voucher\ benefit’|rounders\ voucher\ benefits’|rounders\ voucher\ benefit»|rounders\ voucher\ benefits»|employer\ rounders\ voucher\ benefit|employer\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ paid|rounders\ voucher\ benefits\ paid|rounders\ voucher\ benefit\ quarterly|rounders\ voucher\ benefits\ quarterly|rounders\ voucher\ benefit\ 2x\ a\ month|rounders\ voucher\ benefits\ 2x\ a\ month|rounders\ voucher\ benefit\ 2x\ per\ month|rounders\ voucher\ benefits\ 2x\ per\ month|rounders\ voucher\ benefit\ 2x\ monthly|rounders\ voucher\ benefits\ 2x\ monthly|\-\ rounders\ voucher\ benefit|\-\ rounders\ voucher\ benefits|•\ rounders\ voucher\ benefit|•\ rounders\ voucher\ benefits|·\ rounders\ voucher\ benefit|·\ rounders\ voucher\ benefits|rounders\ voucher\ benefit\ —|rounders\ voucher\ benefits\ —|rounders\ voucher\ benefit\ •|rounders\ voucher\ benefits\ •|rounders\ voucher\ benefit\ \(sauna\)|rounders\ voucher\ benefits\ \(sauna\)|rounders\ voucher\ benefit\ \(spa\)|rounders\ voucher\ benefits\ \(spa\)|rounders\ voucher\ benefit\ sauna|rounders\ voucher\ benefits\ sauna|rounders\ voucher\ benefit\ spa|rounders\ voucher\ benefits\ spa|rounders\ voucher\ benefit\ for\ pets|rounders\ voucher\ benefits\ for\ pets|rounders\ voucher\ benefit\ for\ pet|rounders\ voucher\ benefits\ for\ pet|rounders\ voucher\ benefit\ plus\ perks|rounders\ voucher\ benefits\ plus\ perks|rounders\ voucher\ benefit\ plus\ benefits|rounders\ voucher\ benefits\ plus\ benefits|rounders\ voucher\ benefit\ plus\ extras|rounders\ voucher\ benefits\ plus\ extras|rounders\ voucher\ benefit\ plus\ rewards|rounders\ voucher\ benefits\ plus\ rewards|rounders\ voucher\ benefit\ plus\ bonuses|rounders\ voucher\ benefits\ plus\ bonuses|rounders\ voucher\ benefit\ of\ \$450|rounders\ voucher\ benefits\ of\ \$450|rounders\ voucher\ benefit\ worth\ \$450|rounders\ voucher\ benefits\ worth\ \$450|rounders\ voucher\ benefit\ up\ to\ \$450|rounders\ voucher\ benefits\ up\ to\ \$450|rounders\ voucher\ benefit\ \$450|rounders\ voucher\ benefits\ \$450|rounders\ voucher\ benefit\ of\ \$550|rounders\ voucher\ benefits\ of\ \$550|rounders\ voucher\ benefit\ worth\ \$550|rounders\ voucher\ benefits\ worth\ \$550|rounders\ voucher\ benefit\ up\ to\ \$550|rounders\ voucher\ benefits\ up\ to\ \$550|rounders\ voucher\ benefit\ \$550|rounders\ voucher\ benefits\ \$550)[.!)]?$/.test(x));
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
