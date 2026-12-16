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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cesta\ voucher\ benefit|cesta\ voucher\ benefit\ program|cesta\ voucher\ provided\ benefit|cesta\ voucher\ allowance\ benefit|cesta\ voucher\ stipend\ benefit|cesta\ voucher\ coverage\ benefit|cesta\ voucher\ perk\ benefit\ program|cesta\ voucher\ access\ benefit\ program|cesta\ voucher\ benefit\ provided|employee\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\ program\ provided|cesta\ voucher\ benefits|cesta\ voucher\ benefit\ included|cesta\ voucher\ benefit\ package|includes\ cesta\ voucher\ benefit|free\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\-program|cesta\-voucher\ benefit\-program|cesta\ voucher\ benefit\ plan|cesta\ voucher\ benefit\ offered|cesta\ voucher\ benefits\ program|cesta\ voucher\-benefit|cesta\-voucher\ benefit|cesta\-voucher\-benefit|cesta\ voucher\-benefit\ program|cesta\ voucher\ benefits\ package|employee\ cesta\ voucher\ benefits|cesta\ voucher\ benefits\ included|cesta\-voucher\ benefits|cesta\ voucher\ benefits\ plan|cesta\ voucher\ benefits\ offered|includes\ cesta\ voucher\ benefits|free\ cesta\ voucher\ benefits|a\ cesta\ voucher\ benefit|the\ cesta\ voucher\ benefit|\(cesta\ voucher\ benefit\)|cesta\ voucher\ benefit\?|cesta\ voucher\ benefit:|cesta\ voucher\ benefits\ program\ provided|cesta–voucher\ benefit|a\ cesta\ voucher\ benefits|the\ cesta\ voucher\ benefits|free\ cesta\ voucher\ benefits\ program|includes\ cesta\ voucher\ benefit\ program|free\ cesta\ voucher\ benefit\ program|cesta\ voucher\ benefit\ available|cesta\ voucher\ benefits\ available|employee\ cesta\ voucher\ benefits\ program|our\ cesta\ voucher\ benefit|with\ cesta\ voucher\ benefit|cesta\ voucher–benefit|cesta\ voucher\ benefit\ for\ employees|cesta\ voucher\ benefits\ for\ employees|cesta\ voucher\ benefit\ for\ all\ employees|cesta\ voucher\ benefits\ for\ all\ employees|cesta\ voucher\ benefit\ for\ staff|cesta\ voucher\ benefits\ for\ staff|cesta\ voucher\ benefit\ for\ all\ staff|cesta\ voucher\ benefits\ for\ all\ staff|cesta—voucher\ benefit|cesta\ voucher—benefit|cesta—voucher\ benefits|cesta\ voucher—benefits|cesta–voucher\ benefits|cesta\ voucher–benefits|cesta\ voucher\-benefits|cesta\-voucher\-benefits|cesta\ voucher\-benefits\ program|cesta\-voucher\ benefits\ program|cesta\-voucher\ benefit\ program|cesta\-voucher\ benefit\ plan|cesta\-voucher\ benefits\ plan|cesta\ voucher\ benefit\ programs|cesta\ voucher\ benefits\ programs|cesta\ voucher\ benefits\-program|cesta–voucher\ benefit\ program|cesta—voucher\ benefit\ program|a\ cesta\ voucher\ benefit\ program|the\ cesta\ voucher\ benefit\ program|a\ cesta\ voucher\ benefits\ program|cesta–voucher–benefit|cesta–voucher–benefits|cesta—voucher—benefit|cesta\ voucher\ benefit\ for\ team|cesta\ voucher\ benefits\ for\ team|cesta\ voucher\ benefit\ for\ the\ team|cesta\ voucher\ benefits\ for\ the\ team|including\ cesta\ voucher\ benefit|including\ cesta\ voucher\ benefits|includes\ a\ cesta\ voucher\ benefit|includes\ the\ cesta\ voucher\ benefit|including\ a\ cesta\ voucher\ benefit|including\ the\ cesta\ voucher\ benefit|your\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\ packages|cesta\ voucher\ benefit\ plans|cesta\ voucher\ benefits\ packages|cesta\ voucher\ benefits\ plans|cesta\ voucher\ benefit\ for\ everyone|cesta\ voucher\ benefits\ for\ everyone|cesta\ voucher\ benefit\ for\ members|cesta\ voucher\ benefit\ for\ workers|cesta—voucher—benefits|cesta\ voucher\ benefit\ for\ team\ members|cesta\ voucher\ benefits\ for\ team\ members|cesta\ voucher\ benefit\ for\ colleagues|cesta\ voucher\ benefits\ for\ colleagues|cesta\ voucher\ benefit\ for\ teammates|cesta\ voucher\ benefits\ for\ teammates|cesta\ voucher\ benefits\ for\ workers|cesta\ voucher\ benefit\ for\ all\ workers|cesta\ voucher\ benefit\ for\ personnel|cesta\ voucher\ benefits\ for\ personnel|cesta\ voucher\ benefits\ for\ all\ workers|cesta\ voucher\ benefit\ for\ all\ colleagues|cesta\ voucher\ benefit\ for\ all\ teammates|cesta\ voucher\ benefits\ for\ all\ teammates|cesta\ voucher\ benefit\ for\ all\ personnel|cesta\ voucher\ benefits\ for\ all\ personnel|cesta\ voucher\ benefits\ for\ all\ members|cesta\ voucher\ benefit\ for\ all\ members|cesta\ voucher\ benefit\ program\ for\ employees|cesta\ voucher\ benefits\ program\ for\ employees|cesta\ voucher\ benefit\ plan\ for\ staff|cesta\ voucher\ benefits\ plan\ for\ staff|cesta\ voucher\ benefit\ program\ for\ staff|cesta\ voucher\ benefit\ plan\ for\ employees|cesta\ voucher\ benefits\ program\ for\ staff|cesta\ voucher\ benefits\ plan\ for\ employees|cesta\ voucher\ benefit\ for\ our\ staff|cesta\ voucher\ benefits\ for\ our\ staff|cesta\ voucher\ benefit\ for\ our\ team|cesta\ voucher\ benefits\ for\ our\ team|cesta\ voucher\ benefit\ for\ our\ employees|employee\ cesta\ voucher\ benefit\ program|employee\ cesta\ voucher\ benefit\ plan|employees\ cesta\ voucher\ benefit\ program|staff\ cesta\ voucher\ benefit\ program|monthly\ cesta\ voucher\ benefit|monthly\ cesta\ voucher\ benefits|monthly\ cesta\ voucher\ benefit\ program|monthly\ cesta\ voucher\ benefits\ program|monthly\ cesta\ voucher\ benefit\ plan|monthly\ cesta\ voucher\ benefits\ plan|free\ cesta\ voucher\ benefit\ plan|free\ cesta\ voucher\ benefits\ plan|cesta\ voucher\ benefit\ plan\ provided|cesta\ voucher\ benefits\ plan\ provided|cesta\ voucher\ benefit\ package\ provided|our\ cesta\ voucher\ benefits|cesta\-voucher\ benefit\ for\ staff|cesta\-voucher\ benefits\ for\ staff|cesta\-voucher\ benefit\ for\ employees|cesta\-voucher\ benefit\ for\ team|cesta\-voucher\ benefit\ for\ all\ employees|cesta\-voucher\ benefit\ for\ all\ staff|cesta\ voucher\ benefit\ for\ contractors|cesta\ voucher\ benefits\ for\ contractors|cesta\ voucher\ benefit\ scheme|cesta\ voucher\ benefits\ scheme|a\ cesta\-voucher\-benefit|a\ cesta\-voucher\ benefit|a\ cesta\ voucher\-benefit|the\ cesta\-voucher\-benefit|the\ cesta\-voucher\ benefits|the\ cesta\ voucher\-benefits|the\ cesta\-voucher\-benefits|cesta\-voucher\ benefits\ programs|cesta\-voucher\-benefits\ programs|cesta\ voucher\-benefits\ programs|annual\ cesta\ voucher\ benefit|annual\ cesta\ voucher\ benefits|annual\ cesta\ voucher\ benefit\ program|annual\ cesta\ voucher\ benefit\ plan|cesta\ voucher\ benefit\ for\ interns|cesta\ voucher\ benefits\ for\ interns|cesta\ voucher\ benefit\ program\ for\ interns|generous\ cesta\ voucher\ benefit|generous\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ for\ you|cesta\ voucher\ benefits\ for\ you|with\ a\ cesta\ voucher\ benefit|with\ a\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ program\ for\ team|cesta\ voucher\ benefits\ program\ for\ team|cesta\ voucher\ benefit\ plan\ for\ team|cesta\ voucher\ benefits\ plan\ for\ team|cesta\ voucher\ benefit\ program\ for\ the\ team|cesta\ voucher\ benefit\ plan\ for\ the\ team|cesta\ voucher\ benefit\ program\ for\ our\ team|cesta\ voucher\ benefit\ plan\ for\ our\ team|cesta\ voucher\ benefit\ package\ for\ team|cesta\ voucher\ benefits\ package\ for\ team|cesta\ voucher\ benefit\ programs\ for\ team|cesta\ voucher\ benefit\ plans\ for\ team|cesta\ voucher\ benefit\ for\ new\ hires|cesta\ voucher\ benefits\ for\ new\ hires|cesta\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ cesta\ voucher\ benefit|quarterly\ cesta\ voucher\ benefits|quarterly\ cesta\ voucher\ benefit\ program|quarterly\ cesta\ voucher\ benefit\ plan|cesta\ vouchers\ benefit|cesta\ vouchers\ benefits|cesta\ voucher\ benefit\ monthly|cesta\ voucher\ benefits\ monthly|wellness\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\.\.\.|cesta\ voucher\ benefit\ program\ for\ all\ employees|cesta\ voucher\ benefit\ plan\ for\ all\ staff|cesta\ voucher\ benefit\ package\ for\ employees|cesta\ voucher\ benefit\ program\ for\ contractors|cesta\ voucher\ benefit\ scheme\ for\ employees|cesta\ voucher\ benefit\ for\ all\ team\ members|cesta\ voucher\ benefit\ available\ for\ employees|cesta\ voucher\ benefit\ included\ for\ staff|cesta\ voucher\ benefit\ stipend|cesta\ voucher\ benefit\ of\ \$100|cesta\ voucher\ benefits\ program\ for\ all\ employees|cesta\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ cesta\ voucher\ benefit|free\ monthly\ cesta\ voucher\ benefits|monthly\ free\ cesta\ voucher\ benefit|free\ weekly\ cesta\ voucher\ benefit|free\ annual\ cesta\ voucher\ benefit|free\ quarterly\ cesta\ voucher\ benefit|weekly\ cesta\ voucher\ benefit|weekly\ cesta\ voucher\ benefits|daily\ cesta\ voucher\ benefit|daily\ cesta\ voucher\ benefits|generous\ cesta\ voucher\ benefit\ program|generous\ cesta\ voucher\ benefits\ program|generous\ cesta\ voucher\ benefit\ plan|generous\ cesta\ voucher\ benefit\ package|monthly\ cesta\ voucher\ benefit\ package|monthly\ cesta\ voucher\ benefits\ package|annual\ cesta\ voucher\ benefit\ package|quarterly\ cesta\ voucher\ benefit\ package|weekly\ cesta\ voucher\ benefit\ package|monthly\ cesta\ voucher\ stipend\ benefit|cesta\ voucher\ benefit\ entitlement|cesta\ voucher\ benefits\ entitlement|cesta\ voucher\ benefit\ offer|cesta\ voucher\ benefits\ offer|cesta\ voucher\ benefit\ perk|cesta\ voucher\ benefits\ perk|cesta\ voucher\ benefit\ available\ for\ staff|cesta\ voucher\ benefit\ \(included\)|cesta\ voucher\ benefits\ \(included\)|free\ cesta\ voucher\ benefit\ for\ staff|free\ cesta\ voucher\ benefits\ for\ staff|free\ cesta\ voucher\ benefit\ for\ employees|free\ cesta\ voucher\ benefits\ for\ employees|free\ cesta\ voucher\ benefit\ for\ team|free\ cesta\ voucher\ benefit\ for\ all\ staff|free\ cesta\ voucher\ benefit\ for\ our\ staff|free\ cesta\ voucher\ benefit\ for\ our\ team|our\ cesta\ voucher\ benefit\ program|our\ cesta\ voucher\ benefits\ program|our\ cesta\ voucher\ benefit\ plan|our\ cesta\ voucher\ benefits\ plan|our\ cesta\ voucher\ benefit\ package|our\ cesta\ voucher\ benefits\ package|your\ cesta\ voucher\ benefit\ program|your\ cesta\ voucher\ benefit\ plan|cesta\ voucher\ benefit\ for\ remote\ staff|cesta\ voucher\ benefits\ for\ remote\ staff|cesta\ voucher\ benefit\ for\ remote\ employees|cesta\ voucher\ benefits\ for\ remote\ employees|cesta\ voucher\ benefit\ for\ remote\ team|cesta\ voucher\ benefit\ for\ remote\ workers|cesta\ voucher\ benefit\ for\ remote\ team\ members|remote\ cesta\ voucher\ benefit|remote\ cesta\ voucher\ benefits|remote\ cesta\ voucher\ benefit\ program|cesta\ voucher\ benefit\ for\ hybrid\ staff|cesta\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\ for\ on\-site\ staff|staff\ cesta\ voucher\ benefit|staff\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ schemes|cesta\ voucher\ benefits\ schemes|cesta\ voucher\ benefit\ of\ \$50|cesta\ voucher\ benefits\ of\ \$50|cesta\ voucher\ benefit\ of\ \$25|cesta\ voucher\ benefit\ of\ \$200|monthly\ free\ cesta\ voucher\ benefits|free\ monthly\ cesta\ voucher\ benefit\ program|with\ cesta\ voucher\ benefits|with\ the\ cesta\ voucher\ benefit|with\ the\ cesta\ voucher\ benefits|our\ cesta\ voucher\ benefit\ for\ staff|our\ cesta\ voucher\ benefits\ for\ staff|our\ cesta\ voucher\ benefit\ for\ employees|our\ cesta\ voucher\ benefit\ for\ team|your\ cesta\ voucher\ benefit\ for\ staff|cesta\ voucher\ benefits\ provided|cesta\ voucher\ benefit\ provided\ for\ staff|weekly\ cesta\ voucher\ benefit\ program|weekly\ cesta\ voucher\ benefits\ program|weekly\ cesta\ voucher\ benefit\ plan|daily\ cesta\ voucher\ benefit\ program|cesta\ voucher\ benefit\ for\ part\-timers|cesta\ voucher\ benefits\ for\ part\-timers|cesta\ voucher\ benefit\ for\ part\-time\ staff|cesta\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ cesta\ voucher\ benefit|complimentary\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ for\ vendors|cesta\ voucher\ benefits\ for\ vendors|cesta\ voucher\ benefit\ onsite|cesta\ voucher\ benefits\ onsite|cesta\ voucher\ benefit\ on\-site|cesta\ voucher\ benefit\ for\ seasonal\ staff|cesta\ voucher\ benefits\ for\ seasonal\ staff|cesta\ voucher\ benefit\ for\ temporary\ staff|cesta\ voucher\ benefits\ for\ temporary\ staff|cesta\ voucher\ benefit\ for\ contract\ staff|cesta\ voucher\ benefits\ for\ contract\ staff|cesta\ voucher\ benefits\ for\ on\-site\ staff|cesta\ voucher\ benefits\ for\ on\-site\ employees|cesta\ voucher\ benefits\ for\ hybrid\ staff|cesta\ voucher\ benefits\ for\ hybrid\ employees|cesta\ voucher\ benefit\ for\ hybrid\ team|cesta\ voucher\ benefits\ for\ hybrid\ team|cesta\ voucher\ benefits\ for\ remote\ workers|cesta\ voucher\ benefit\ for\ on\-site\ team|cesta\ voucher\ benefits\ for\ on\-site\ team|cesta\ voucher\ benefit\ for\ on\-site\ workers|cesta\ voucher\ benefits\ for\ on\-site\ workers|cesta\ voucher\ benefit\ included\ for\ everyone|cesta\ voucher\ benefits\ included\ for\ everyone|cesta\ voucher\ benefit\ \(free\)|cesta\ voucher\ benefits\ \(free\)|cesta\ voucher\ benefit\ for\ seasonal\ employees|cesta\ voucher\ benefit\ for\ temporary\ employees|seasonal\ cesta\ voucher\ benefit|temporary\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\ for\ seasonal\ workers|cesta\ voucher\ benefits\ for\ seasonal\ workers|cesta\ voucher\ benefit\ for\ contract\ workers|cesta\ voucher\ benefits\ for\ contract\ workers|cesta\ voucher\ benefit\ for\ hybrid\ workers|cesta\ voucher\ benefits\ for\ hybrid\ workers|cesta\ voucher\ benefit\ options|cesta\ voucher\ benefits\ options|cesta\ voucher\ benefit\ option|cesta\ voucher\ benefit\ for\ volunteers|cesta\ voucher\ benefits\ for\ volunteers|cesta\ voucher\ benefits\?|cesta\ voucher\ benefits:|cesta\ voucher\ benefits\.|cesta\ voucher\ benefits!|cesta\ voucher\ benefits\)|cesta\ voucher\ benefit\ included\ for\ all|employees\ cesta\ voucher\ benefit|employees\ cesta\ voucher\ benefits|a\ cesta\ voucher\ benefit\ for\ employees|a\ cesta\ voucher\ benefit\ for\ staff|the\ cesta\ voucher\ benefit\ for\ employees|the\ cesta\ voucher\ benefit\ for\ staff|cesta\ voucher\ benefit\ for\ the\ whole\ team|cesta\ voucher\ benefits\ for\ the\ whole\ team|cesta\ voucher\ benefit\ for\ everybody|cesta\ voucher\ benefits\ for\ everybody|paid\ cesta\ voucher\ benefit|paid\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ reimbursement|cesta\ voucher\ benefits\ reimbursement|cesta\ voucher\ benefit\ for\ new\ staff|cesta\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ cesta\ voucher\ benefit|includes\ generous\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\ for\ new\ employees|cesta\ voucher\ benefits\ for\ new\ employees|cesta\ voucher\ benefit\ for\ all|cesta\ voucher\ benefits\ for\ all|cesta\ voucher\ benefit\ for\ the\ staff|cesta\ voucher\ benefits\ for\ the\ staff|cesta\ voucher\ benefit\ for\ the\ employees|cesta\ voucher\ benefits\ for\ the\ employees|cesta\ voucher\ benefit\ for\ people|cesta\ voucher\ benefits\ for\ people|cesta\ voucher\ benefit\ for\ the\ office|cesta\ voucher\ benefits\ for\ the\ office|offers\ cesta\ voucher\ benefit|offers\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ at\ no\ cost|cesta\ voucher\ benefits\ at\ no\ cost|cesta\ voucher\ benefit\ annually|cesta\ voucher\ benefits\ annually|cesta\ voucher\ benefit\ yearly|cesta\ voucher\ benefits\ yearly|cesta\ voucher\ benefit\ for\ staff\ members|cesta\ voucher\ benefits\ for\ staff\ members|cesta\ voucher\ benefit\ of\ \$75|cesta\ voucher\ benefit\ of\ \$150|cesta\ voucher\ benefit\ of\ \$1000|yearly\ cesta\ voucher\ benefit|yearly\ cesta\ voucher\ benefits|we\ offer\ a\ cesta\ voucher\ benefit|we\ offer\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\ applies|cesta\ voucher\ benefits\ apply|cesta\ voucher\ benefit\ eligibility|cesta\ voucher\ benefits\ eligibility|cesta\ voucher\ benefit\ for\ freelancers|cesta\ voucher\ benefits\ for\ freelancers|cesta\ voucher\ benefit\ for\ gig\ workers|cesta\ voucher\ benefit\ for\ shift\ workers|cesta\ voucher\ benefit\ for\ night\ staff|cesta\ voucher\ benefit\ for\ weekend\ staff|cesta\ voucher\ benefit\ for\ hourly\ staff|cesta\ voucher\ benefit\ for\ managers|cesta\ voucher\ benefit\ for\ directors|cesta\ voucher\ benefit\ for\ drivers|cesta\ voucher\ benefit\ for\ nurses|cesta\ voucher\ benefit\ for\ trainees|cesta\ voucher\ benefit\ for\ part\-time\ workers|cesta\ voucher\ benefits\ for\ part\-time\ workers|cesta\ voucher\ benefit\ for\ full\-time\ workers|cesta\ voucher\ benefits\ for\ full\-time\ workers|cesta\ voucher\ benefit\ for\ our\ contractors|cesta\ voucher\ benefits\ for\ our\ contractors|cesta\ voucher\ benefit\ of\ \$250|cesta\ voucher\ benefit\ of\ \$300|cesta\ voucher\ benefit\ worth\ \$100|cesta\ voucher\ benefit\ worth\ \$500|cesta\ voucher\ benefit\ up\ to\ \$100|cesta\ voucher\ benefits\ up\ to\ \$100|cesta\ voucher\ benefit\ \(monthly\)|cesta\ voucher\ benefits\ \(monthly\)|cesta\ voucher\ benefit\ \(remote\)|cesta\ voucher\ benefit\ \(for\ employees\)|cesta\ voucher\ benefit\ subsidy|cesta\ voucher\ benefit\ discount|cesta\ voucher\ benefit\ voucher|subsidized\ cesta\ voucher\ benefit|subsidized\ cesta\ voucher\ benefits|company\ cesta\ voucher\ benefit|company\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ –\ program|cesta\ voucher\ benefit\ –\ included|cesta\ voucher\ benefit!!|cesta\ voucher\ benefits!!|cesta\ voucher\ benefit!\?|cesta\ voucher\ benefit\ for\ students|cesta\ voucher\ benefits\ for\ students|cesta\ voucher\ benefit\ for\ learners|cesta\ voucher\ benefits\ for\ learners|cesta\ voucher\ benefit\ for\ pupils|cesta\ voucher\ benefit\ for\ teachers|cesta\ voucher\ benefit\ for\ parents|cesta\ voucher\ benefit\ for\ graduates|cesta\ voucher\ benefit\ for\ alumni|cesta\ voucher\ benefit\ for\ a\ student|student\ cesta\ voucher\ benefit|student\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ credit|cesta\ voucher\ benefits\ credit|cesta\ voucher\ benefit\ credits|cesta\ voucher\ benefit\ worth\ \$250|cesta\ voucher\ benefits\ worth\ \$250|cesta\ voucher\ benefit\ worth\ \$50|cesta\ voucher\ benefit\ worth\ \$200|cesta\ voucher\ benefit\ worth\ \$75|cesta\ voucher\ benefit\ worth\ \$150|cesta\ voucher\ benefit\ of\ \$500|cesta\ voucher\ benefits\ of\ \$500|cesta\ voucher\ benefit\ up\ to\ \$250|cesta\ voucher\ benefits\ up\ to\ \$250|cesta\ voucher\ benefit\ allowance|cesta\ voucher\ benefits\ allowance|cesta\ voucher\ benefit\ cashback|cesta\ voucher\ benefit\ rebate|cesta\ voucher\ benefit\ refund|cesta\ voucher\ benefit\-programs|cesta\ voucher\ benefits\-programs|cesta\ voucher\ benefit\-plans|cesta\ voucher\ benefit\-packages|cesta\ voucher\ benefit–program|cesta\ voucher\ benefit–programs|cesta\ voucher\ benefit–plan|cesta\ voucher\ benefit–plans|cesta\ voucher\ benefit–package|cesta\ voucher\ benefit–packages|cesta\ voucher\ benefits–program|cesta\ voucher\ benefits–programs|cesta\ voucher\ benefit—program|cesta\ voucher\ benefit—programs|cesta\ voucher\ benefit—plan|cesta\ voucher\ benefit—package|cesta\ voucher\ benefit\ \(staff\)|cesta\ voucher\ benefits\ \(staff\)|cesta\ voucher\ benefit\ \(employees\)|cesta\ voucher\ benefit\ \(team\)|cesta\ voucher\ benefit\ \(all\ staff\)|cesta\ voucher\ benefit\ \(everyone\)|cesta\ voucher\ benefit\ \(for\ staff\)|no\ cesta\ voucher\ benefit|no\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ policy|cesta\ voucher\ benefits\ policy|cesta\ voucher\ benefit\ policies|cesta\ voucher\ benefits–plan|cesta\ voucher\ benefits–plans|cesta\ voucher\ benefits–package|cesta\ voucher\ benefits–packages|cesta\ voucher\ benefits—program|cesta\ voucher\ benefits—programs|cesta\ voucher\ benefits—plan|cesta\ voucher\ benefits—plans|cesta\ voucher\ benefits—package|cesta\ voucher\ benefits—packages|cesta\ voucher\ benefit—plans|cesta\ voucher\ benefit—packages|cesta\ voucher\ benefit\-perk|cesta\ voucher\ benefit\-perks|cesta\ voucher\ benefits\-perk|cesta\ voucher\ benefit\-scheme|cesta\ voucher\ benefit\-schemes|cesta\ voucher\ benefit\-option|cesta\ voucher\ benefit\-options|cesta\ voucher\ benefit\-policy|cesta\ voucher\ benefit\-policies|cesta\ voucher\ benefit\-entitlement|cesta\ voucher\ benefit\-reimbursement|cesta\ voucher\ benefit\-stipend|cesta\ voucher\ benefit\-allowance|a\ cesta\ voucher\ benefit\ plan|a\ cesta\ voucher\ benefit\ plans|a\ cesta\ voucher\ benefit\ package|a\ cesta\ voucher\ benefit\ packages|a\ cesta\ voucher\ benefits\ plan|a\ cesta\ voucher\ benefits\ package|a\ cesta\ voucher\ benefit\ perk|a\ cesta\ voucher\ benefit\ scheme|a\ cesta\ voucher\ benefit\ policy|the\ cesta\ voucher\ benefit\ plan|the\ cesta\ voucher\ benefit\ package|the\ cesta\ voucher\ benefits\ plan|the\ cesta\ voucher\ benefits\ package|the\ cesta\ voucher\ benefit\ perk|the\ cesta\ voucher\ benefit\ scheme|cesta\ voucher\ benefit\ today|cesta\ voucher\ benefits\ today|cesta\ voucher\ benefit\ now|cesta\ voucher\ benefits\ now|cesta\ voucher\ benefit\ plan\ today|cesta\ voucher\ benefit\ program\ today|cesta\ voucher\ benefit\ of\ \$400|cesta\ voucher\ benefits\ of\ \$400|cesta\ voucher\ benefit\ worth\ \$400|cesta\ voucher\ benefits\ worth\ \$400|cesta\ voucher\ benefit\ up\ to\ \$400|cesta\ voucher\ benefits\ up\ to\ \$400|cesta\ voucher\ benefit\ of\ \$600|cesta\ voucher\ benefits\ of\ \$600|cesta\ voucher\ benefit\ worth\ \$600|cesta\ voucher\ benefits\ worth\ \$600|cesta\ voucher\ benefit\ up\ to\ \$600|cesta\ voucher\ benefits\ up\ to\ \$600|cesta\ voucher\ benefit\ of\ \$800|cesta\ voucher\ benefits\ of\ \$800|cesta\ voucher\ benefit\ worth\ \$800|cesta\ voucher\ benefits\ worth\ \$800|cesta\ voucher\ benefit\ up\ to\ \$800|cesta\ voucher\ benefits\ up\ to\ \$800|cesta\ voucher\ benefit\ for\ dads|cesta\ voucher\ benefits\ for\ dads|cesta\ voucher\ benefit\ for\ fathers|cesta\ voucher\ benefits\ for\ fathers|cesta\ voucher\ benefits\ for\ parents|cesta\ voucher\ benefit\ for\ crew|cesta\ voucher\ benefits\ for\ crew|cesta\ voucher\ benefit\ for\ aides|cesta\ voucher\ benefits\ for\ aides|cesta\ voucher\ benefit\ for\ temps|cesta\ voucher\ benefits\ for\ temps|cesta\ voucher\ benefit\ for\ helpers|cesta\ voucher\ benefits\ for\ helpers|cesta\ voucher\ benefit\ for\ apprentices|cesta\ voucher\ benefits\ for\ apprentices|cesta\ voucher\ benefit\ for\ applicants|cesta\ voucher\ benefits\ for\ applicants|cesta\ voucher\ benefit\ for\ candidates|cesta\ voucher\ benefits\ for\ candidates|cesta\ voucher\ benefit\ for\ executives|cesta\ voucher\ benefits\ for\ executives|cesta\ voucher\ benefit\ bonus|cesta\ voucher\ benefits\ bonus|cesta\ voucher\ benefit\ grant|cesta\ voucher\ benefits\ grant|cesta\ voucher\ benefit\ points|cesta\ voucher\ benefits\ points|cesta\ voucher\ benefit\ reward|cesta\ voucher\ benefits\ reward|cesta\ voucher\ benefit\ coverage|cesta\ voucher\ benefits\ coverage|cesta\ voucher\ benefit\ fund|cesta\ voucher\ benefits\ fund|cesta\ voucher\ benefit\ support|cesta\ voucher\ benefits\ support|additional\ cesta\ voucher\ benefit|additional\ cesta\ voucher\ benefits|extra\ cesta\ voucher\ benefit|extra\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ \$400|cesta\ voucher\ benefits\ \$400|cesta\ voucher\ benefit\ \$600|cesta\ voucher\ benefits\ \$600|cesta\ voucher\ benefit\ \$800|cesta\ voucher\ benefits\ \$800|cesta\ voucher\ benefit\ \$900|cesta\ voucher\ benefits\ \$900|cesta\ voucher\ benefit\ of\ \$900|cesta\ voucher\ benefits\ of\ \$900|cesta\ voucher\ benefit\ worth\ \$900|cesta\ voucher\ benefits\ worth\ \$900|cesta\ voucher\ benefit\ up\ to\ \$900|cesta\ voucher\ benefits\ up\ to\ \$900|cesta\ voucher\ benefit\ for\ moms|cesta\ voucher\ benefits\ for\ moms|cesta\ voucher\ benefit\ for\ mothers|cesta\ voucher\ benefits\ for\ mothers|cesta\ voucher\ benefit\ for\ kids|cesta\ voucher\ benefits\ for\ kids|cesta\ voucher\ benefit\ for\ children|cesta\ voucher\ benefits\ for\ children|cesta\ voucher\ benefit\ for\ seniors|cesta\ voucher\ benefits\ for\ seniors|cesta\ voucher\ benefit\ for\ retirees|cesta\ voucher\ benefits\ for\ retirees|cesta\ voucher\ benefit\ for\ veterans|cesta\ voucher\ benefits\ for\ veterans|cesta\ voucher\ benefit\ for\ spouses|cesta\ voucher\ benefits\ for\ spouses|cesta\ voucher\ benefit\ for\ partners|cesta\ voucher\ benefits\ for\ partners|cesta\ voucher\ benefit\ for\ families|cesta\ voucher\ benefits\ for\ families|cesta\ voucher\ benefit\ for\ dependents|cesta\ voucher\ benefits\ for\ dependents|cesta\ voucher\ benefit\ card|cesta\ voucher\ benefits\ card|cesta\ voucher\ benefit\ pass|cesta\ voucher\ benefits\ pass|cesta\ voucher\ benefit\ access|cesta\ voucher\ benefits\ access|cesta\ voucher\ benefit\ entry|cesta\ voucher\ benefits\ entry|cesta\ voucher\ benefit\ \$1000|cesta\ voucher\ benefits\ \$1000|cesta\ voucher\ benefit\ worth\ \$1000|cesta\ voucher\ benefits\ worth\ \$1000|cesta\ voucher\ benefit\ up\ to\ \$1000|cesta\ voucher\ benefits\ up\ to\ \$1000|cesta\ voucher\ benefit\ \$125|cesta\ voucher\ benefits\ \$125|cesta\ voucher\ benefit\ \$175|cesta\ voucher\ benefits\ \$175|cesta\ voucher\ benefit\ for\ grandparents|cesta\ voucher\ benefits\ for\ grandparents|cesta\ voucher\ benefit\ for\ toddlers|cesta\ voucher\ benefits\ for\ toddlers|cesta\ voucher\ benefit\ for\ infants|cesta\ voucher\ benefits\ for\ infants|cesta\ voucher\ benefit\ for\ babies|cesta\ voucher\ benefits\ for\ babies|cesta\ voucher\ benefit\ for\ teens|cesta\ voucher\ benefits\ for\ teens|cesta\ voucher\ benefit\ for\ teenagers|cesta\ voucher\ benefits\ for\ teenagers|cesta\ voucher\ benefit\ for\ adults|cesta\ voucher\ benefits\ for\ adults|cesta\ voucher\ benefit\ for\ women|cesta\ voucher\ benefits\ for\ women|cesta\ voucher\ benefit\ for\ men|cesta\ voucher\ benefits\ for\ men|cesta\ voucher\ benefit\ for\ girls|cesta\ voucher\ benefits\ for\ girls|cesta\ voucher\ benefit\ for\ boys|cesta\ voucher\ benefits\ for\ boys|cesta\ voucher\ benefit\ ticket|cesta\ voucher\ benefits\ ticket|cesta\ voucher\ benefits\ voucher|cesta\ voucher\ benefit\ membership|cesta\ voucher\ benefits\ membership|cesta\ voucher\ benefit\ subscription|cesta\ voucher\ benefits\ subscription|cesta\ voucher\ benefit\ \$1500|cesta\ voucher\ benefits\ \$1500|cesta\ voucher\ benefit\ worth\ \$1500|cesta\ voucher\ benefits\ worth\ \$1500|cesta\ voucher\ benefit\ up\ to\ \$1500|cesta\ voucher\ benefits\ up\ to\ \$1500|cesta\ voucher\ benefit\ \$225|cesta\ voucher\ benefits\ \$225|cesta\ voucher\ benefit\ \$275|cesta\ voucher\ benefits\ \$275|cesta\ voucher\ benefit\ is\ included|cesta\ voucher\ benefits\ are\ included|cesta\ voucher\ benefit\ is\ provided|cesta\ voucher\ benefits\ are\ provided|cesta\ voucher\ benefit\ \-\ included|cesta\ voucher\ benefits\ \-\ included|cesta\ voucher\ benefit\ \-\ provided|cesta\ voucher\ benefits\ \-\ provided|a\ monthly\ cesta\ voucher\ benefit|a\ monthly\ cesta\ voucher\ benefits|the\ monthly\ cesta\ voucher\ benefit|cesta\ voucher\ benefit\ per\ month|cesta\ voucher\ benefits\ per\ month|cesta\ voucher\ benefit\ per\ year|cesta\ voucher\ benefits\ per\ year|cesta\ voucher\ benefit\ \(worth\ \$100\)|cesta\ voucher\ benefits\ \(worth\ \$100\)|cesta\ voucher\ benefit\ \&\ more|cesta\ voucher\ benefits\ \&\ more|cesta\ voucher\ benefit\ from\ day\ one|cesta\ voucher\ benefits\ from\ day\ one|cesta\ voucher\ benefit\ for\ every\ employee|cesta\ voucher\ benefits\ for\ every\ employee|cesta\ voucher\ benefit\ for\ each\ employee|cesta\ voucher\ benefits\ for\ each\ employee|cesta\ voucher\ benefit\ for\ every\ worker|cesta\ voucher\ benefits\ for\ every\ worker|cesta\ voucher\ benefit\ for\ each\ worker|cesta\ voucher\ benefits\ for\ each\ worker|cesta\ voucher\ benefit\ for\ employee|cesta\ voucher\ benefits\ for\ employee|cesta\ voucher\ benefit\ for\ worker|cesta\ voucher\ benefits\ for\ worker|cesta\ voucher\ benefit\ for\ all\ the\ staff|cesta\ voucher\ benefits\ for\ all\ the\ staff|cesta\ voucher\ benefit\ for\ all\ the\ employees|cesta\ voucher\ benefits\ for\ all\ the\ employees|cesta\ voucher\ benefit\ perks|cesta\ voucher\ benefits\ perks|cesta\ voucher\ benefit\ weekly|cesta\ voucher\ benefits\ weekly|cesta\ voucher\ benefit\ \$700|cesta\ voucher\ benefits\ \$700|cesta\ voucher\ benefit\ \$500|cesta\ voucher\ benefits\ \$500|cesta\ voucher\ benefit\ worth\ \$950|cesta\ voucher\ benefits\ worth\ \$950|cesta\ voucher\ benefit\ worth\ \$700|cesta\ voucher\ benefits\ worth\ \$700|cesta\ voucher\ benefit\ up\ to\ \$700|cesta\ voucher\ benefits\ up\ to\ \$700|cesta\ voucher\ benefit\ for\ sons|cesta\ voucher\ benefits\ for\ sons|cesta\ voucher\ benefit\ for\ daughters|cesta\ voucher\ benefits\ for\ daughters|cesta\ voucher\ benefit\ for\ siblings|cesta\ voucher\ benefits\ for\ siblings|cesta\ voucher\ benefit\ for\ brothers|cesta\ voucher\ benefits\ for\ brothers|cesta\ voucher\ benefit\ for\ sisters|cesta\ voucher\ benefits\ for\ sisters|cesta\ voucher\ benefit\ for\ husbands|cesta\ voucher\ benefits\ for\ husbands|cesta\ voucher\ benefit\ for\ wives|cesta\ voucher\ benefits\ for\ wives|cesta\ voucher\ benefit\ for\ grandchildren|cesta\ voucher\ benefits\ for\ grandchildren|cesta\ voucher\ benefit\ for\ nieces|cesta\ voucher\ benefits\ for\ nieces|cesta\ voucher\ benefit\ for\ nephews|cesta\ voucher\ benefits\ for\ nephews|cesta\ voucher\ benefit\ for\ uncles|cesta\ voucher\ benefits\ for\ uncles|cesta\ voucher\ benefit\ for\ aunts|cesta\ voucher\ benefits\ for\ aunts|cesta\ voucher\ benefit\ for\ cousins|cesta\ voucher\ benefits\ for\ cousins|cesta\ voucher\ benefit\ wallet|cesta\ voucher\ benefits\ wallet|cesta\ voucher\ benefit\ gift|cesta\ voucher\ benefits\ gift|cesta\ voucher\ benefit\ coupon|cesta\ voucher\ benefits\ coupon|cesta\ voucher\ benefit\ deal|cesta\ voucher\ benefits\ deal|cesta\ voucher\ benefit\ credit\ card|cesta\ voucher\ benefits\ credit\ card|cesta\ voucher\ benefit\ gift\ card|cesta\ voucher\ benefits\ gift\ card|cesta\ voucher\ benefit\ \$2000|cesta\ voucher\ benefits\ \$2000|cesta\ voucher\ benefit\ worth\ \$2000|cesta\ voucher\ benefits\ worth\ \$2000|cesta\ voucher\ benefit\ up\ to\ \$2000|cesta\ voucher\ benefits\ up\ to\ \$2000|cesta\ voucher\ benefit\ \$325|cesta\ voucher\ benefits\ \$325|cesta\ voucher\ benefit\ \$375|cesta\ voucher\ benefits\ \$375|cesta\ voucher\ benefit…|cesta\ voucher\ benefits…|cesta\ voucher\ benefit\ …|cesta\ voucher\ benefits\ …|cesta\ voucher\ benefit\-|cesta\ voucher\ benefits\-|cesta\ voucher\ benefit\ \-|cesta\ voucher\ benefits\ \-|cesta\ voucher\ benefit–|cesta\ voucher\ benefits–|cesta\ voucher\ benefit—|cesta\ voucher\ benefits—|cesta\ voucher\ benefit\ wallet\ for\ employees|cesta\ voucher\ benefits\ wallet\ for\ employees|cesta\ voucher\ benefit\ wallet\ for\ staff|cesta\ voucher\ benefits\ wallet\ for\ staff|cesta\ voucher\ benefit\ for\ in\-laws|cesta\ voucher\ benefits\ for\ in\-laws|cesta\ voucher\ benefit\ for\ stepchildren|cesta\ voucher\ benefits\ for\ stepchildren|cesta\ voucher\ benefit\ for\ stepkids|cesta\ voucher\ benefits\ for\ stepkids|cesta\ voucher\ benefit\ for\ foster\ children|cesta\ voucher\ benefits\ for\ foster\ children|cesta\ voucher\ benefit\ for\ adopted\ children|cesta\ voucher\ benefits\ for\ adopted\ children|cesta\ voucher\ benefit\ for\ godchildren|cesta\ voucher\ benefits\ for\ godchildren|cesta\ voucher\ benefit\ for\ grandsons|cesta\ voucher\ benefits\ for\ grandsons|cesta\ voucher\ benefit\ for\ granddaughters|cesta\ voucher\ benefits\ for\ granddaughters|cesta\ voucher\ benefit\ for\ great\-grandchildren|cesta\ voucher\ benefits\ for\ great\-grandchildren|cesta\ voucher\ benefit\ for\ parents\-in\-law|cesta\ voucher\ benefits\ for\ parents\-in\-law|cesta\ voucher\ benefit\ for\ mothers\-in\-law|cesta\ voucher\ benefits\ for\ mothers\-in\-law|cesta\ voucher\ benefit\ for\ fathers\-in\-law|cesta\ voucher\ benefits\ for\ fathers\-in\-law|cesta\ voucher\ benefit\ for\ sisters\-in\-law|cesta\ voucher\ benefits\ for\ sisters\-in\-law|cesta\ voucher\ benefit\ for\ brothers\-in\-law|cesta\ voucher\ benefits\ for\ brothers\-in\-law|cesta\ voucher\ benefit\ check|cesta\ voucher\ benefits\ check|cesta\ voucher\ benefit\ payout|cesta\ voucher\ benefits\ payout|cesta\ voucher\ benefit\ app|cesta\ voucher\ benefits\ app|cesta\ voucher\ benefit\ portal|cesta\ voucher\ benefits\ portal|cesta\ voucher\ benefit\ account|cesta\ voucher\ benefits\ account|cesta\ voucher\ benefit\ balance|cesta\ voucher\ benefits\ balance|cesta\ voucher\ benefit\ \$2500|cesta\ voucher\ benefits\ \$2500|cesta\ voucher\ benefit\ worth\ \$2500|cesta\ voucher\ benefits\ worth\ \$2500|cesta\ voucher\ benefit\ up\ to\ \$2500|cesta\ voucher\ benefits\ up\ to\ \$2500|cesta\ voucher\ benefit\ \$100|cesta\ voucher\ benefits\ \$100|cesta\ voucher\ benefit\ \$425|cesta\ voucher\ benefits\ \$425|cesta\ voucher\ benefit\ \$475|cesta\ voucher\ benefits\ \$475|cesta\ voucher\ benefit\ each\ month|cesta\ voucher\ benefits\ each\ month|cesta\ voucher\ benefit\ every\ month|cesta\ voucher\ benefits\ every\ month|cesta\ voucher\ benefit\ each\ year|cesta\ voucher\ benefits\ each\ year|cesta\ voucher\ benefit\ every\ year|cesta\ voucher\ benefits\ every\ year|cesta\ voucher\ benefit\ each\ week|cesta\ voucher\ benefits\ each\ week|cesta\ voucher\ benefit\ every\ week|cesta\ voucher\ benefits\ every\ week|cesta\ voucher\ benefit\ each\ day|cesta\ voucher\ benefits\ each\ day|cesta\ voucher\ benefit\ every\ day|cesta\ voucher\ benefits\ every\ day|cesta\ voucher\ benefit\ per\ week|cesta\ voucher\ benefits\ per\ week|cesta\ voucher\ benefit\ per\ day|cesta\ voucher\ benefits\ per\ day|cesta\ voucher\ benefit;|cesta\ voucher\ benefits;|cesta\ voucher\ benefit,|cesta\ voucher\ benefits,|cesta\ voucher\ benefit\ check\ for\ employees|cesta\ voucher\ benefits\ check\ for\ employees|cesta\ voucher\ benefit\ account\ for\ staff|cesta\ voucher\ benefits\ account\ for\ staff|free\ cesta\ voucher\ benefits\ for\ all\ staff|free\ cesta\ voucher\ benefit\ for\ all\ employees|free\ cesta\ voucher\ benefits\ for\ all\ employees|free\ cesta\ voucher\ benefits\ for\ team|free\ cesta\ voucher\ benefit\ for\ volunteers|free\ cesta\ voucher\ benefits\ for\ volunteers|free\ cesta\ voucher\ benefit\ for\ workers|free\ cesta\ voucher\ benefits\ for\ workers|free\ cesta\ voucher\ benefit\ for\ everyone|free\ cesta\ voucher\ benefits\ for\ everyone|free\ cesta\ voucher\ benefit\ for\ team\ members|free\ cesta\ voucher\ benefits\ for\ team\ members|free\ cesta\ voucher\ benefit\ for\ colleagues|free\ cesta\ voucher\ benefits\ for\ colleagues|includes\ cesta\ voucher\ benefit\ for\ staff|includes\ cesta\ voucher\ benefits\ for\ staff|includes\ cesta\ voucher\ benefit\ for\ employees|includes\ cesta\ voucher\ benefits\ for\ employees|includes\ cesta\ voucher\ benefit\ for\ all\ staff|includes\ cesta\ voucher\ benefits\ for\ all\ staff|includes\ cesta\ voucher\ benefit\ for\ all\ employees|includes\ cesta\ voucher\ benefits\ for\ all\ employees|includes\ cesta\ voucher\ benefit\ for\ team|includes\ cesta\ voucher\ benefits\ for\ team|includes\ cesta\ voucher\ benefit\ for\ volunteers|includes\ cesta\ voucher\ benefits\ for\ volunteers|includes\ cesta\ voucher\ benefit\ for\ workers|includes\ cesta\ voucher\ benefits\ for\ workers|includes\ cesta\ voucher\ benefit\ for\ everyone|includes\ cesta\ voucher\ benefits\ for\ everyone|includes\ cesta\ voucher\ benefit\ for\ team\ members|includes\ cesta\ voucher\ benefits\ for\ team\ members|includes\ cesta\ voucher\ benefit\ for\ colleagues|includes\ cesta\ voucher\ benefits\ for\ colleagues|with\ cesta\ voucher\ benefit\ for\ staff|with\ cesta\ voucher\ benefits\ for\ staff|with\ cesta\ voucher\ benefit\ for\ employees|with\ cesta\ voucher\ benefits\ for\ employees|with\ cesta\ voucher\ benefit\ for\ all\ staff|with\ cesta\ voucher\ benefits\ for\ all\ staff|with\ cesta\ voucher\ benefit\ for\ all\ employees|with\ cesta\ voucher\ benefits\ for\ all\ employees|with\ cesta\ voucher\ benefit\ for\ team|with\ cesta\ voucher\ benefits\ for\ team|with\ cesta\ voucher\ benefit\ for\ volunteers|with\ cesta\ voucher\ benefits\ for\ volunteers|with\ cesta\ voucher\ benefit\ for\ workers|with\ cesta\ voucher\ benefits\ for\ workers|with\ cesta\ voucher\ benefit\ for\ everyone|with\ cesta\ voucher\ benefits\ for\ everyone|with\ cesta\ voucher\ benefit\ for\ team\ members|with\ cesta\ voucher\ benefits\ for\ team\ members|with\ cesta\ voucher\ benefit\ for\ colleagues|with\ cesta\ voucher\ benefits\ for\ colleagues|our\ cesta\ voucher\ benefits\ for\ employees|our\ cesta\ voucher\ benefit\ for\ all\ staff|our\ cesta\ voucher\ benefits\ for\ all\ staff|our\ cesta\ voucher\ benefit\ for\ all\ employees|our\ cesta\ voucher\ benefits\ for\ all\ employees|our\ cesta\ voucher\ benefits\ for\ team|our\ cesta\ voucher\ benefit\ for\ volunteers|our\ cesta\ voucher\ benefits\ for\ volunteers|our\ cesta\ voucher\ benefit\ for\ workers|our\ cesta\ voucher\ benefits\ for\ workers|our\ cesta\ voucher\ benefit\ for\ everyone|our\ cesta\ voucher\ benefits\ for\ everyone|our\ cesta\ voucher\ benefit\ for\ team\ members|our\ cesta\ voucher\ benefits\ for\ team\ members|our\ cesta\ voucher\ benefit\ for\ colleagues|our\ cesta\ voucher\ benefits\ for\ colleagues|your\ cesta\ voucher\ benefits\ for\ staff|your\ cesta\ voucher\ benefit\ for\ employees|your\ cesta\ voucher\ benefits\ for\ employees|your\ cesta\ voucher\ benefit\ for\ all\ staff|your\ cesta\ voucher\ benefits\ for\ all\ staff|your\ cesta\ voucher\ benefit\ for\ all\ employees|your\ cesta\ voucher\ benefits\ for\ all\ employees|your\ cesta\ voucher\ benefit\ for\ team|your\ cesta\ voucher\ benefits\ for\ team|your\ cesta\ voucher\ benefit\ for\ volunteers|your\ cesta\ voucher\ benefits\ for\ volunteers|your\ cesta\ voucher\ benefit\ for\ workers|your\ cesta\ voucher\ benefits\ for\ workers|your\ cesta\ voucher\ benefit\ for\ everyone|your\ cesta\ voucher\ benefits\ for\ everyone|your\ cesta\ voucher\ benefit\ for\ team\ members|your\ cesta\ voucher\ benefits\ for\ team\ members|your\ cesta\ voucher\ benefit\ for\ colleagues|your\ cesta\ voucher\ benefits\ for\ colleagues|cesta\ voucher\ benefit\ for\ widows|cesta\ voucher\ benefits\ for\ widows|cesta\ voucher\ benefit\ for\ widowers|cesta\ voucher\ benefits\ for\ widowers|cesta\ voucher\ benefit\ for\ orphans|cesta\ voucher\ benefits\ for\ orphans|cesta\ voucher\ benefit\ for\ foster\ parents|cesta\ voucher\ benefits\ for\ foster\ parents|cesta\ voucher\ benefit\ for\ single\ parents|cesta\ voucher\ benefits\ for\ single\ parents|cesta\ voucher\ benefit\ for\ new\ parents|cesta\ voucher\ benefits\ for\ new\ parents|cesta\ voucher\ benefit\ for\ expecting\ mothers|cesta\ voucher\ benefits\ for\ expecting\ mothers|cesta\ voucher\ benefit\ for\ pregnant\ women|cesta\ voucher\ benefits\ for\ pregnant\ women|cesta\ voucher\ benefit\ helpline|cesta\ voucher\ benefits\ helpline|cesta\ voucher\ benefit\ hotline|cesta\ voucher\ benefits\ hotline|cesta\ voucher\ benefit\ center|cesta\ voucher\ benefits\ center|cesta\ voucher\ benefit\ centre|cesta\ voucher\ benefits\ centre|cesta\ voucher\ benefit\ office|cesta\ voucher\ benefits\ office|cesta\ voucher\ benefit\ desk|cesta\ voucher\ benefits\ desk|cesta\ voucher\ benefit\ line|cesta\ voucher\ benefits\ line|cesta\ voucher\ benefit\ \$3000|cesta\ voucher\ benefits\ \$3000|cesta\ voucher\ benefit\ worth\ \$3000|cesta\ voucher\ benefits\ worth\ \$3000|cesta\ voucher\ benefit\ up\ to\ \$3000|cesta\ voucher\ benefits\ up\ to\ \$3000|cesta\ voucher\ benefit\ \$525|cesta\ voucher\ benefits\ \$525|cesta\ voucher\ benefit\ \$575|cesta\ voucher\ benefits\ \$575|cesta\ voucher\ benefit\ twice\ a\ month|cesta\ voucher\ benefits\ twice\ a\ month|cesta\ voucher\ benefit\ twice\ a\ year|cesta\ voucher\ benefits\ twice\ a\ year|cesta\ voucher\ benefit\ once\ a\ month|cesta\ voucher\ benefits\ once\ a\ month|cesta\ voucher\ benefit\ once\ a\ year|cesta\ voucher\ benefits\ once\ a\ year|cesta\ voucher\ benefit\.\.|cesta\ voucher\ benefits\.\.|free\ cesta\-voucher\ benefit|free\ cesta\-voucher\ benefits|includes\ cesta\-voucher\ benefit|includes\ cesta\-voucher\ benefits|with\ cesta\-voucher\ benefit|with\ cesta\-voucher\ benefits|our\ cesta\-voucher\ benefit|our\ cesta\-voucher\ benefits|your\ cesta\-voucher\ benefit|your\ cesta\-voucher\ benefits|a\ cesta\-voucher\ benefits|the\ cesta\-voucher\ benefit|monthly\ cesta\-voucher\ benefit|monthly\ cesta\-voucher\ benefits|annual\ cesta\-voucher\ benefit|annual\ cesta\-voucher\ benefits|generous\ cesta\-voucher\ benefit|generous\ cesta\-voucher\ benefits|paid\ cesta\-voucher\ benefit|paid\ cesta\-voucher\ benefits|cesta\-voucher\ benefits\ for\ employees|cesta\-voucher\ benefits\ for\ all\ staff|cesta\-voucher\ benefits\ for\ all\ employees|cesta\-voucher\ benefits\ for\ team|cesta\-voucher\ benefit\ for\ volunteers|cesta\-voucher\ benefits\ for\ volunteers|cesta\-voucher\ benefit\ for\ workers|cesta\-voucher\ benefits\ for\ workers|cesta\-voucher\ benefit\ for\ everyone|cesta\-voucher\ benefits\ for\ everyone|cesta\-voucher\ benefit\ for\ team\ members|cesta\-voucher\ benefits\ for\ team\ members|cesta\-voucher\ benefit\ for\ colleagues|cesta\-voucher\ benefits\ for\ colleagues|cesta\-voucher\ benefit\ for\ contractors|cesta\-voucher\ benefits\ for\ contractors|cesta\-voucher\ benefit\ for\ interns|cesta\-voucher\ benefits\ for\ interns|cesta\-voucher\ benefit\ package|cesta\-voucher\ benefits\ package|cesta\-voucher\ benefit\ scheme|cesta\-voucher\ benefits\ scheme|cesta\-voucher\ benefit\ policy|cesta\-voucher\ benefits\ policy|cesta\-voucher\ benefit\ perk|cesta\-voucher\ benefits\ perk|cesta\-voucher\ benefit\ options|cesta\-voucher\ benefits\ options|cesta\ voucher\ benefit\ \$3500|cesta\ voucher\ benefits\ \$3500|cesta\ voucher\ benefit\ worth\ \$3500|cesta\ voucher\ benefits\ worth\ \$3500|cesta\ voucher\ benefit\ up\ to\ \$3500|cesta\ voucher\ benefits\ up\ to\ \$3500|cesta\ voucher\ benefit\ \$625|cesta\ voucher\ benefits\ \$625|cesta\ voucher\ benefit\ \$675|cesta\ voucher\ benefits\ \$675|cesta\ voucher\ benefit\ for\ stepparents|cesta\ voucher\ benefits\ for\ stepparents|cesta\ voucher\ benefit\ for\ stepmothers|cesta\ voucher\ benefits\ for\ stepmothers|cesta\ voucher\ benefit\ for\ stepfathers|cesta\ voucher\ benefits\ for\ stepfathers|cesta\ voucher\ benefit\ for\ godparents|cesta\ voucher\ benefits\ for\ godparents|cesta\ voucher\ benefit\ for\ godmothers|cesta\ voucher\ benefits\ for\ godmothers|cesta\ voucher\ benefit\ for\ godfathers|cesta\ voucher\ benefits\ for\ godfathers|cesta\ voucher\ benefit\ for\ boyfriends|cesta\ voucher\ benefits\ for\ boyfriends|cesta\ voucher\ benefit\ for\ girlfriends|cesta\ voucher\ benefits\ for\ girlfriends|cesta\ voucher\ benefit\ marketplace|cesta\ voucher\ benefits\ marketplace|cesta\ voucher\ benefit\ store|cesta\ voucher\ benefits\ store|cesta\ voucher\ benefit\ shop|cesta\ voucher\ benefits\ shop|cesta\ voucher\ benefit\ catalog|cesta\ voucher\ benefits\ catalog|cesta\ voucher\ benefit\ catalogue|cesta\ voucher\ benefits\ catalogue|cesta\ voucher\ benefit\ directory|cesta\ voucher\ benefits\ directory|cesta\ voucher\ benefit\ guide|cesta\ voucher\ benefits\ guide|cesta\ voucher\ benefit\ handbook|cesta\ voucher\ benefits\ handbook|cesta\ voucher\ benefit\ every\ other\ month|cesta\ voucher\ benefits\ every\ other\ month|cesta\ voucher\ benefit\ every\ other\ year|cesta\ voucher\ benefits\ every\ other\ year|cesta\ voucher\ benefit\ every\ other\ week|cesta\ voucher\ benefits\ every\ other\ week|cesta\ voucher\ benefit\ twice\ weekly|cesta\ voucher\ benefits\ twice\ weekly|cesta\ voucher\ benefit\ twice\ monthly|cesta\ voucher\ benefits\ twice\ monthly|cesta\ voucher\ benefit\ twice\ yearly|cesta\ voucher\ benefits\ twice\ yearly|cesta\ voucher\ benefit\ once\ weekly|cesta\ voucher\ benefits\ once\ weekly|cesta\ voucher\ benefits\.\.\.|"cesta\ voucher\ benefit"|"cesta\ voucher\ benefits"|'cesta\ voucher\ benefit'|'cesta\ voucher\ benefits'|“cesta\ voucher\ benefit”|“cesta\ voucher\ benefits”|‘cesta\ voucher\ benefit’|‘cesta\ voucher\ benefits’|\[cesta\ voucher\ benefit\]|\[cesta\ voucher\ benefits\]|\{cesta\ voucher\ benefit\}|\{cesta\ voucher\ benefits\}|«cesta\ voucher\ benefit»|«cesta\ voucher\ benefits»|\(cesta\ voucher\ benefit|\(cesta\ voucher\ benefits|\[cesta\ voucher\ benefit|\[cesta\ voucher\ benefits|cesta​\ voucher\ benefit|cesta​\ voucher\ benefits|cesta\ voucher\ bene​fit|cesta\ voucher\ bene​fits|cesta‌\ voucher\ benefit|cesta‌\ voucher\ benefits|cesta\ voucher\ bene‌fit|cesta\ voucher\ bene‌fits|cesta‍\ voucher\ benefit|cesta‍\ voucher\ benefits|cesta\ voucher\ bene‍fit|cesta\ voucher\ bene‍fits|cesta­\ voucher\ benefit|cesta­\ voucher\ benefits|cesta\ voucher\ bene­fit|cesta\ voucher\ bene­fits|cesta⁠\ voucher\ benefit|cesta⁠\ voucher\ benefits|cesta\ voucher\ bene⁠fit|cesta\ voucher\ bene⁠fits|cesta﻿\ voucher\ benefit|cesta﻿\ voucher\ benefits|cesta\ voucher\ bene﻿fit|cesta\ voucher\ bene﻿fits|cesta\ voucher\ benefit\ \&\ perks|cesta\ voucher\ benefits\ \&\ perks|cesta\ voucher\ benefit\ \+\ perks|cesta\ voucher\ benefits\ \+\ perks|cesta\ voucher\ benefit\ \&\ benefits|cesta\ voucher\ benefits\ \&\ benefits|cesta\ voucher\ benefit\ \+\ benefits|cesta\ voucher\ benefits\ \+\ benefits|cesta\ voucher\ benefit\ \&\ extras|cesta\ voucher\ benefits\ \&\ extras|cesta\ voucher\ benefit\ \+\ extras|cesta\ voucher\ benefits\ \+\ extras|plus\ cesta\ voucher\ benefit|plus\ cesta\ voucher\ benefits|plus\ cesta\ voucher\ benefit\ program|plus\ cesta\ voucher\ benefits\ program|also\ cesta\ voucher\ benefit|also\ cesta\ voucher\ benefits|also\ cesta\ voucher\ benefit\ program|also\ cesta\ voucher\ benefits\ program|our\ cesta\ voucher\ benefit\ scheme|our\ cesta\ voucher\ benefits\ scheme|our\ cesta\ voucher\ benefit\ perk|our\ cesta\ voucher\ benefits\ perk|your\ cesta\ voucher\ benefits\ program|your\ cesta\ voucher\ benefits\ plan|your\ cesta\ voucher\ benefit\ package|your\ cesta\ voucher\ benefits\ package|your\ cesta\ voucher\ benefit\ scheme|your\ cesta\ voucher\ benefits\ scheme|your\ cesta\ voucher\ benefit\ perk|your\ cesta\ voucher\ benefits\ perk|the\ cesta\ voucher\ benefits\ program|the\ cesta\ voucher\ benefits\ scheme|the\ cesta\ voucher\ benefits\ perk|a\ cesta\ voucher\ benefits\ scheme|a\ cesta\ voucher\ benefits\ perk|free\ cesta\ voucher\ benefit\ package|free\ cesta\ voucher\ benefits\ package|free\ cesta\ voucher\ benefit\ scheme|free\ cesta\ voucher\ benefits\ scheme|free\ cesta\ voucher\ benefit\ perk|free\ cesta\ voucher\ benefits\ perk|staff\ cesta\ voucher\ benefits\ program|staff\ cesta\ voucher\ benefit\ plan|staff\ cesta\ voucher\ benefits\ plan|staff\ cesta\ voucher\ benefit\ package|staff\ cesta\ voucher\ benefits\ package|staff\ cesta\ voucher\ benefit\ scheme|staff\ cesta\ voucher\ benefits\ scheme|staff\ cesta\ voucher\ benefit\ perk|staff\ cesta\ voucher\ benefits\ perk|employee\ cesta\ voucher\ benefits\ plan|employee\ cesta\ voucher\ benefit\ package|employee\ cesta\ voucher\ benefits\ package|employee\ cesta\ voucher\ benefit\ scheme|employee\ cesta\ voucher\ benefits\ scheme|employee\ cesta\ voucher\ benefit\ perk|employee\ cesta\ voucher\ benefits\ perk|monthly\ cesta\ voucher\ benefit\ scheme|monthly\ cesta\ voucher\ benefits\ scheme|monthly\ cesta\ voucher\ benefit\ perk|monthly\ cesta\ voucher\ benefits\ perk|annual\ cesta\ voucher\ benefits\ program|annual\ cesta\ voucher\ benefits\ plan|annual\ cesta\ voucher\ benefits\ package|annual\ cesta\ voucher\ benefit\ scheme|annual\ cesta\ voucher\ benefits\ scheme|annual\ cesta\ voucher\ benefit\ perk|annual\ cesta\ voucher\ benefits\ perk|generous\ cesta\ voucher\ benefits\ plan|generous\ cesta\ voucher\ benefits\ package|generous\ cesta\ voucher\ benefit\ scheme|generous\ cesta\ voucher\ benefits\ scheme|generous\ cesta\ voucher\ benefit\ perk|generous\ cesta\ voucher\ benefits\ perk|paid\ cesta\ voucher\ benefit\ program|paid\ cesta\ voucher\ benefits\ program|paid\ cesta\ voucher\ benefit\ plan|paid\ cesta\ voucher\ benefits\ plan|paid\ cesta\ voucher\ benefit\ package|paid\ cesta\ voucher\ benefits\ package|paid\ cesta\ voucher\ benefit\ scheme|paid\ cesta\ voucher\ benefits\ scheme|paid\ cesta\ voucher\ benefit\ perk|paid\ cesta\ voucher\ benefits\ perk|includes\ cesta\ voucher\ benefits\ program|includes\ cesta\ voucher\ benefit\ plan|includes\ cesta\ voucher\ benefits\ plan|includes\ cesta\ voucher\ benefit\ package|includes\ cesta\ voucher\ benefits\ package|includes\ cesta\ voucher\ benefit\ scheme|includes\ cesta\ voucher\ benefits\ scheme|includes\ cesta\ voucher\ benefit\ perk|includes\ cesta\ voucher\ benefits\ perk|with\ cesta\ voucher\ benefit\ program|with\ cesta\ voucher\ benefits\ program|with\ cesta\ voucher\ benefit\ plan|with\ cesta\ voucher\ benefits\ plan|with\ cesta\ voucher\ benefit\ package|with\ cesta\ voucher\ benefits\ package|with\ cesta\ voucher\ benefit\ scheme|with\ cesta\ voucher\ benefits\ scheme|with\ cesta\ voucher\ benefit\ perk|with\ cesta\ voucher\ benefits\ perk|cesta\ voucher\ benefit\ for\ fiances|cesta\ voucher\ benefits\ for\ fiances|cesta\ voucher\ benefit\ for\ fiancees|cesta\ voucher\ benefits\ for\ fiancees|cesta\ voucher\ benefit\ for\ roommates|cesta\ voucher\ benefits\ for\ roommates|cesta\ voucher\ benefit\ for\ housemates|cesta\ voucher\ benefits\ for\ housemates|cesta\ voucher\ benefit\ for\ neighbors|cesta\ voucher\ benefits\ for\ neighbors|cesta\ voucher\ benefit\ for\ neighbours|cesta\ voucher\ benefits\ for\ neighbours|cesta\ voucher\ benefit\ for\ guests|cesta\ voucher\ benefits\ for\ guests|cesta\ voucher\ benefit\ for\ visitors|cesta\ voucher\ benefits\ for\ visitors|cesta\ voucher\ benefit\ lounge|cesta\ voucher\ benefits\ lounge|cesta\ voucher\ benefit\ room|cesta\ voucher\ benefits\ room|cesta\ voucher\ benefit\ space|cesta\ voucher\ benefits\ space|cesta\ voucher\ benefit\ area|cesta\ voucher\ benefits\ area|cesta\ voucher\ benefit\ zone|cesta\ voucher\ benefits\ zone|cesta\ voucher\ benefit\ corner|cesta\ voucher\ benefits\ corner|cesta\ voucher\ benefit\ hub|cesta\ voucher\ benefits\ hub|cesta\ voucher\ benefit\ club|cesta\ voucher\ benefits\ club|cesta\ voucher\ benefit\ \$4000|cesta\ voucher\ benefits\ \$4000|cesta\ voucher\ benefit\ worth\ \$4000|cesta\ voucher\ benefits\ worth\ \$4000|cesta\ voucher\ benefit\ up\ to\ \$4000|cesta\ voucher\ benefits\ up\ to\ \$4000|cesta\ voucher\ benefit\ \$725|cesta\ voucher\ benefits\ \$725|cesta\ voucher\ benefit\ \$775|cesta\ voucher\ benefits\ \$775|cesta\ voucher\ benefit\ every\ fortnight|cesta\ voucher\ benefits\ every\ fortnight|cesta\ voucher\ benefit\ fortnightly|cesta\ voucher\ benefits\ fortnightly|cesta\ voucher\ benefit\ biweekly|cesta\ voucher\ benefits\ biweekly|cesta\ voucher\ benefit\ every\ two\ weeks|cesta\ voucher\ benefits\ every\ two\ weeks|cesta\ voucher\ benefit\ every\ two\ months|cesta\ voucher\ benefits\ every\ two\ months|cesta\ voucher\ benefit\~|cesta\ voucher\ benefits\~|cesta\ voucher\ benefit\*|cesta\ voucher\ benefits\*|cesta\ voucher\ benefit\ for\ landlords|cesta\ voucher\ benefits\ for\ landlords|cesta\ voucher\ benefit\ for\ landladies|cesta\ voucher\ benefits\ for\ landladies|cesta\ voucher\ benefit\ for\ tenants|cesta\ voucher\ benefits\ for\ tenants|cesta\ voucher\ benefit\ for\ renters|cesta\ voucher\ benefits\ for\ renters|cesta\ voucher\ benefit\ for\ homeowners|cesta\ voucher\ benefits\ for\ homeowners|cesta\ voucher\ benefit\ for\ residents|cesta\ voucher\ benefits\ for\ residents|cesta\ voucher\ benefit\ for\ occupants|cesta\ voucher\ benefits\ for\ occupants|cesta\ voucher\ benefit\ for\ dwellers|cesta\ voucher\ benefits\ for\ dwellers|cesta\ voucher\ benefit\ for\ lodgers|cesta\ voucher\ benefits\ for\ lodgers|cesta\ voucher\ benefit\ for\ boarders|cesta\ voucher\ benefits\ for\ boarders|cesta\ voucher\ benefit\ arena|cesta\ voucher\ benefits\ arena|cesta\ voucher\ benefit\ stadium|cesta\ voucher\ benefits\ stadium|cesta\ voucher\ benefit\ venue|cesta\ voucher\ benefits\ venue|cesta\ voucher\ benefit\ campus|cesta\ voucher\ benefits\ campus|cesta\ voucher\ benefit\ facility|cesta\ voucher\ benefits\ facility|cesta\ voucher\ benefit\ complex|cesta\ voucher\ benefits\ complex|cesta\ voucher\ benefit\ pavilion|cesta\ voucher\ benefits\ pavilion|cesta\ voucher\ benefit\ terrace|cesta\ voucher\ benefits\ terrace|cesta\ voucher\ benefit\ balcony|cesta\ voucher\ benefits\ balcony|cesta\ voucher\ benefit\ deck|cesta\ voucher\ benefits\ deck|cesta\ voucher\ benefit\ patio|cesta\ voucher\ benefits\ patio|cesta\ voucher\ benefit\ \$4500|cesta\ voucher\ benefits\ \$4500|cesta\ voucher\ benefit\ worth\ \$4500|cesta\ voucher\ benefits\ worth\ \$4500|cesta\ voucher\ benefit\ up\ to\ \$4500|cesta\ voucher\ benefits\ up\ to\ \$4500|cesta\ voucher\ benefit\ \$825|cesta\ voucher\ benefits\ \$825|cesta\ voucher\ benefit\ \$875|cesta\ voucher\ benefits\ \$875|cesta\ voucher\ benefit\ each\ quarter|cesta\ voucher\ benefits\ each\ quarter|cesta\ voucher\ benefit\ per\ quarter|cesta\ voucher\ benefits\ per\ quarter|cesta\ voucher\ benefit\ every\ semester|cesta\ voucher\ benefits\ every\ semester|cesta\ voucher\ benefit\ each\ semester|cesta\ voucher\ benefits\ each\ semester|cesta\ voucher\ benefit\ per\ semester|cesta\ voucher\ benefits\ per\ semester|cesta\ voucher\ benefit\ every\ trimester|cesta\ voucher\ benefits\ every\ trimester|cesta\ voucher\ benefit\^|cesta\ voucher\ benefits\^|cesta\ voucher\ benefit\#|cesta\ voucher\ benefits\#|cesta\ voucher\ benefit@|cesta\ voucher\ benefits@|•cesta\ voucher\ benefit|•cesta\ voucher\ benefits|\*\ cesta\ voucher\ benefit|\*\ cesta\ voucher\ benefits|>\ cesta\ voucher\ benefit|>\ cesta\ voucher\ benefits|—\ cesta\ voucher\ benefit|—\ cesta\ voucher\ benefits|–\ cesta\ voucher\ benefit|–\ cesta\ voucher\ benefits|enjoy\ cesta\ voucher\ benefit|enjoy\ cesta\ voucher\ benefits|enjoy\ cesta\ voucher\ benefit\ program|enjoy\ cesta\ voucher\ benefits\ program|get\ cesta\ voucher\ benefit|get\ cesta\ voucher\ benefits|get\ cesta\ voucher\ benefit\ program|get\ cesta\ voucher\ benefits\ program|receive\ cesta\ voucher\ benefit|receive\ cesta\ voucher\ benefits|receive\ cesta\ voucher\ benefit\ program|receive\ cesta\ voucher\ benefits\ program|offering\ cesta\ voucher\ benefit|offering\ cesta\ voucher\ benefits|offering\ cesta\ voucher\ benefit\ program|offering\ cesta\ voucher\ benefits\ program|providing\ cesta\ voucher\ benefit|providing\ cesta\ voucher\ benefits|providing\ cesta\ voucher\ benefit\ program|providing\ cesta\ voucher\ benefits\ program|featuring\ cesta\ voucher\ benefit|featuring\ cesta\ voucher\ benefits|featuring\ cesta\ voucher\ benefit\ program|featuring\ cesta\ voucher\ benefits\ program|cesta\ voucher\ benefit\ \&\ rewards|cesta\ voucher\ benefits\ \&\ rewards|cesta\ voucher\ benefit\ \+\ rewards|cesta\ voucher\ benefits\ \+\ rewards|cesta\ voucher\ benefit\ \&\ savings|cesta\ voucher\ benefits\ \&\ savings|cesta\ voucher\ benefit\ \+\ savings|cesta\ voucher\ benefits\ \+\ savings|cesta\ voucher\ benefit\ \&\ discounts|cesta\ voucher\ benefits\ \&\ discounts|cesta\ voucher\ benefit\ \+\ discounts|cesta\ voucher\ benefits\ \+\ discounts|‹cesta\ voucher\ benefit›|‹cesta\ voucher\ benefits›|„cesta\ voucher\ benefit“|„cesta\ voucher\ benefits“|〈cesta\ voucher\ benefit〉|〈cesta\ voucher\ benefits〉|​cesta\ voucher\ benefit|​cesta\ voucher\ benefits|cesta\ voucher\ benefit​|cesta\ voucher\ benefits​|⁠cesta\ voucher\ benefit|⁠cesta\ voucher\ benefits|cesta\ voucher\ benefit⁠|cesta\ voucher\ benefits⁠|﻿cesta\ voucher\ benefit|﻿cesta\ voucher\ benefits|cesta\ voucher\ benefit﻿|cesta\ voucher\ benefits﻿|great\ cesta\ voucher\ benefit|great\ cesta\ voucher\ benefits|great\ cesta\ voucher\ benefit\ program|discounted\ cesta\ voucher\ benefit|discounted\ cesta\ voucher\ benefits|discounted\ cesta\ voucher\ benefit\ program|employer\-paid\ cesta\ voucher\ benefit|employer\-paid\ cesta\ voucher\ benefits|employer\-paid\ cesta\ voucher\ benefit\ program|company\-paid\ cesta\ voucher\ benefit|company\-paid\ cesta\ voucher\ benefits|company\-paid\ cesta\ voucher\ benefit\ program|exclusive\ cesta\ voucher\ benefit|exclusive\ cesta\ voucher\ benefits|exclusive\ cesta\ voucher\ benefit\ program|premium\ cesta\ voucher\ benefit|premium\ cesta\ voucher\ benefits|premium\ cesta\ voucher\ benefit\ program|cesta\ voucher\ benefit\ after\ probation|cesta\ voucher\ benefits\ after\ probation|cesta\ voucher\ benefit\ for\ part\-time\ employees|cesta\ voucher\ benefits\ for\ part\-time\ employees|cesta\ voucher\ benefit\ for\ full\-time\ employees|cesta\ voucher\ benefits\ for\ full\-time\ employees|cesta\ voucher\ benefit\?\?|cesta\ voucher\ benefits\?\?|cesta\ voucher\ benefits!\?|cesta\ voucher\ benefit\ for\ customers|cesta\ voucher\ benefits\ for\ customers|cesta\ voucher\ benefit\ for\ clients|cesta\ voucher\ benefits\ for\ clients|cesta\ voucher\ benefits\ for\ members|cesta\ voucher\ benefit\ for\ subscribers|cesta\ voucher\ benefits\ for\ subscribers|cesta\ voucher\ benefit\ for\ patrons|cesta\ voucher\ benefits\ for\ patrons|cesta\ voucher\ benefit\ for\ shoppers|cesta\ voucher\ benefits\ for\ shoppers|cesta\ voucher\ benefit\ for\ buyers|cesta\ voucher\ benefits\ for\ buyers|cesta\ voucher\ benefit\ for\ users|cesta\ voucher\ benefits\ for\ users|cesta\ voucher\ benefit\ studio|cesta\ voucher\ benefits\ studio|cesta\ voucher\ benefit\ gymnasium|cesta\ voucher\ benefits\ gymnasium|cesta\ voucher\ benefit\ courtyard|cesta\ voucher\ benefits\ courtyard|cesta\ voucher\ benefit\ garden|cesta\ voucher\ benefits\ garden|cesta\ voucher\ benefit\ rooftop|cesta\ voucher\ benefits\ rooftop|cesta\ voucher\ benefit\ clubhouse|cesta\ voucher\ benefits\ clubhouse|cesta\ voucher\ benefit\ lodge|cesta\ voucher\ benefits\ lodge|cesta\ voucher\ benefit\ resort|cesta\ voucher\ benefits\ resort|cesta\ voucher\ benefit\ \$5000|cesta\ voucher\ benefits\ \$5000|cesta\ voucher\ benefit\ worth\ \$5000|cesta\ voucher\ benefits\ worth\ \$5000|cesta\ voucher\ benefit\ up\ to\ \$5000|cesta\ voucher\ benefits\ up\ to\ \$5000|cesta\ voucher\ benefit\ \$925|cesta\ voucher\ benefits\ \$925|cesta\ voucher\ benefit\ \$975|cesta\ voucher\ benefits\ \$975|cesta\ voucher\ benefit\ per\ annum|cesta\ voucher\ benefits\ per\ annum|cesta\ voucher\ benefit\ each\ trimester|cesta\ voucher\ benefits\ each\ trimester|cesta\ voucher\ benefit\ per\ trimester|cesta\ voucher\ benefits\ per\ trimester|cesta\ voucher\ benefit\ every\ academic\ year|cesta\ voucher\ benefits\ every\ academic\ year|cesta\ voucher\ benefit\ each\ academic\ year|cesta\ voucher\ benefits\ each\ academic\ year|claim\ cesta\ voucher\ benefit|claim\ cesta\ voucher\ benefits|redeem\ cesta\ voucher\ benefit|redeem\ cesta\ voucher\ benefits|unlock\ cesta\ voucher\ benefit|unlock\ cesta\ voucher\ benefits|access\ cesta\ voucher\ benefit|access\ cesta\ voucher\ benefits|explore\ cesta\ voucher\ benefit|explore\ cesta\ voucher\ benefits|discover\ cesta\ voucher\ benefit|discover\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ \&\ bonuses|cesta\ voucher\ benefits\ \&\ bonuses|cesta\ voucher\ benefit\ \+\ bonuses|cesta\ voucher\ benefits\ \+\ bonuses|cesta\ voucher\ benefit\ \&\ offers|cesta\ voucher\ benefits\ \&\ offers|cesta\ voucher\ benefit\ \+\ offers|cesta\ voucher\ benefits\ \+\ offers|cesta\ voucher\ benefit\ \&\ deals|cesta\ voucher\ benefits\ \&\ deals|cesta\ voucher\ benefit\ \+\ deals|cesta\ voucher\ benefits\ \+\ deals|《cesta\ voucher\ benefit》|《cesta\ voucher\ benefits》|「cesta\ voucher\ benefit」|「cesta\ voucher\ benefits」|【cesta\ voucher\ benefit】|【cesta\ voucher\ benefits】|cesta\ voucher\ benefit%|cesta\ voucher\ benefits%|amazing\ cesta\ voucher\ benefit|amazing\ cesta\ voucher\ benefits|amazing\ cesta\ voucher\ benefit\ program|wonderful\ cesta\ voucher\ benefit|wonderful\ cesta\ voucher\ benefits|wonderful\ cesta\ voucher\ benefit\ program|outstanding\ cesta\ voucher\ benefit|outstanding\ cesta\ voucher\ benefits|outstanding\ cesta\ voucher\ benefit\ program|exceptional\ cesta\ voucher\ benefit|exceptional\ cesta\ voucher\ benefits|exceptional\ cesta\ voucher\ benefit\ program|special\ cesta\ voucher\ benefit|special\ cesta\ voucher\ benefits|special\ cesta\ voucher\ benefit\ program|unique\ cesta\ voucher\ benefit|unique\ cesta\ voucher\ benefits|unique\ cesta\ voucher\ benefit\ program|\$200\ cesta\ voucher\ benefit|\$200\ cesta\ voucher\ benefits|\$500\ cesta\ voucher\ benefit|\$500\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ up\ to\ \$500|cesta\ voucher\ benefits\ up\ to\ \$500|cesta\ voucher\ benefit\ on\ fridays|cesta\ voucher\ benefits\ on\ fridays|cesta\ voucher\ benefit\ on\ weekends|cesta\ voucher\ benefits\ on\ weekends|cesta\ voucher\ benefit\ every\ friday|cesta\ voucher\ benefit\ each\ friday|cesta\ voucher\ benefit\ for\ athletes|cesta\ voucher\ benefits\ for\ athletes|cesta\ voucher\ benefit\ for\ players|cesta\ voucher\ benefits\ for\ players|cesta\ voucher\ benefit\ for\ coaches|cesta\ voucher\ benefits\ for\ coaches|cesta\ voucher\ benefit\ for\ referees|cesta\ voucher\ benefits\ for\ referees|cesta\ voucher\ benefit\ for\ spectators|cesta\ voucher\ benefits\ for\ spectators|cesta\ voucher\ benefit\ for\ fans|cesta\ voucher\ benefits\ for\ fans|cesta\ voucher\ benefit\ for\ supporters|cesta\ voucher\ benefits\ for\ supporters|cesta\ voucher\ benefit\ field|cesta\ voucher\ benefits\ field|cesta\ voucher\ benefit\ court|cesta\ voucher\ benefits\ court|cesta\ voucher\ benefit\ pitch|cesta\ voucher\ benefits\ pitch|cesta\ voucher\ benefit\ rink|cesta\ voucher\ benefits\ rink|cesta\ voucher\ benefit\ pool|cesta\ voucher\ benefits\ pool|cesta\ voucher\ benefit\ track|cesta\ voucher\ benefits\ track|cesta\ voucher\ benefit\ trail|cesta\ voucher\ benefits\ trail|cesta\ voucher\ benefit\ beach|cesta\ voucher\ benefits\ beach|cesta\ voucher\ benefit\ \$5500|cesta\ voucher\ benefits\ \$5500|cesta\ voucher\ benefit\ worth\ \$5500|cesta\ voucher\ benefits\ worth\ \$5500|cesta\ voucher\ benefit\ up\ to\ \$5500|cesta\ voucher\ benefits\ up\ to\ \$5500|cesta\ voucher\ benefit\ \$1025|cesta\ voucher\ benefits\ \$1025|cesta\ voucher\ benefit\ \$1075|cesta\ voucher\ benefits\ \$1075|cesta\ voucher\ benefit\ each\ season|cesta\ voucher\ benefits\ each\ season|cesta\ voucher\ benefit\ per\ season|cesta\ voucher\ benefits\ per\ season|cesta\ voucher\ benefit\ every\ term|cesta\ voucher\ benefits\ every\ term|cesta\ voucher\ benefit\ each\ term|cesta\ voucher\ benefits\ each\ term|cesta\ voucher\ benefit\ per\ term|cesta\ voucher\ benefits\ per\ term|join\ cesta\ voucher\ benefit|join\ cesta\ voucher\ benefits|try\ cesta\ voucher\ benefit|try\ cesta\ voucher\ benefits|book\ cesta\ voucher\ benefit|book\ cesta\ voucher\ benefits|reserve\ cesta\ voucher\ benefit|reserve\ cesta\ voucher\ benefits|schedule\ cesta\ voucher\ benefit|schedule\ cesta\ voucher\ benefits|attend\ cesta\ voucher\ benefit|attend\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ \&\ prizes|cesta\ voucher\ benefits\ \&\ prizes|cesta\ voucher\ benefit\ \+\ prizes|cesta\ voucher\ benefits\ \+\ prizes|cesta\ voucher\ benefit\ \&\ gifts|cesta\ voucher\ benefits\ \&\ gifts|cesta\ voucher\ benefit\ \+\ gifts|cesta\ voucher\ benefits\ \+\ gifts|cesta\ voucher\ benefit\ \&\ treats|cesta\ voucher\ benefits\ \&\ treats|cesta\ voucher\ benefit\ \+\ treats|cesta\ voucher\ benefits\ \+\ treats|〔cesta\ voucher\ benefit〕|〔cesta\ voucher\ benefits〕|『cesta\ voucher\ benefit』|『cesta\ voucher\ benefits』|cesta\ voucher\ benefit_|cesta\ voucher\ benefits_|cesta\ voucher\ benefit>|cesta\ voucher\ benefits>|our\ weekly\ cesta\ voucher\ benefit|our\ weekly\ cesta\ voucher\ benefits|our\ monthly\ cesta\ voucher\ benefit|our\ monthly\ cesta\ voucher\ benefits|cesta\ voucher\ benefits\ of\ \$75|weekly\ cesta\ voucher\ benefits\ package|cesta\ voucher\ benefit\ for\ casual\ staff|cesta\ voucher\ benefits\ for\ casual\ staff|cesta\ voucher\ benefit\ for\ agency\ staff|cesta\ voucher\ benefits\ for\ agency\ staff|cesta\ voucher\ benefit\ for\ associates|cesta\ voucher\ benefits\ for\ associates|cesta\ voucher\ benefit\ for\ consultants|cesta\ voucher\ benefits\ for\ consultants|cesta\ voucher\ benefit\ for\ bar\ staff|cesta\ voucher\ benefits\ for\ bar\ staff|cesta\ voucher\ benefit\ for\ leadership|cesta\ voucher\ benefits\ for\ leadership|cesta\ voucher\ benefit\ for\ supervisors|cesta\ voucher\ benefits\ for\ supervisors|cesta\ voucher\ benefit\ of\ 200\ dollars|cesta\ voucher\ benefits\ of\ 200\ dollars|cesta\ voucher\ benefit\ for\ employees\ only|cesta\ voucher\ benefits\ for\ employees\ only|cesta\ voucher\ benefit\ up\ to\ \$50|cesta\ voucher\ benefits\ up\ to\ \$50|cesta\ voucher\ benefit\ \$50|cesta\ voucher\ benefits\ \$50|cesta\ voucher\ benefit\ \-\ free|cesta\ voucher\ benefits\ \-\ free|cesta\ voucher\ benefit\ starting\ now|cesta\ voucher\ benefits\ starting\ now|unlimited\ cesta\ voucher\ benefit|unlimited\ cesta\ voucher\ benefits|unlimited\ cesta\ voucher\ benefit\ program|full\ cesta\ voucher\ benefit|full\ cesta\ voucher\ benefits|full\ cesta\ voucher\ benefit\ program|comprehensive\ cesta\ voucher\ benefit|comprehensive\ cesta\ voucher\ benefits|comprehensive\ cesta\ voucher\ benefit\ program|onsite\ cesta\ voucher\ benefit|onsite\ cesta\ voucher\ benefits|onsite\ cesta\ voucher\ benefit\ program|on\-site\ cesta\ voucher\ benefit|on\-site\ cesta\ voucher\ benefits|on\-site\ cesta\ voucher\ benefit\ program|cesta\ voucher\ benefit\ programme|cesta\ voucher\ benefits\ programme|cesta\ voucher\ benefit\ programmes|cesta\ voucher\ benefit\ \(annual\)|cesta\ voucher\ benefits\ \(annual\)|cesta\ voucher\ benefit\ covered|cesta\ voucher\ benefits\ covered|cesta\ voucher\ benefit\ upon\ joining|cesta\ voucher\ benefits\ upon\ joining|cesta\ voucher\ benefit\ on\ joining|cesta\ voucher\ benefit\ when\ you\ join|cesta\ voucher\ benefit\ program:|cesta\ voucher\ benefit\ program\?|cesta\ voucher\ benefits\ program:|\*\*cesta\ voucher\ benefit\ program\*\*|\*cesta\ voucher\ benefit\ program\*|cesta\ voucher\ benefit\ deals|cesta\ voucher\ benefit\ offers|cesta\ voucher\ benefits\ deals|cesta\ voucher\ benefits\ offers|cesta\ voucher\ benefit\ included\?|cesta\ voucher\ benefits\ included\?|cesta\ voucher\ benefit\ guaranteed|cesta\ voucher\ benefits\ guaranteed|cesta\ voucher\ benefit\ on\ us|cesta\ voucher\ benefits\ on\ us|cesta\ voucher\ benefit\ too|cesta\ voucher\ benefits\ too|cesta\ voucher\ benefit\ in\ pay|cesta\ voucher\ benefits\ in\ pay|cesta\ voucher\ benefit\ \(level\ 2\)|cesta\ voucher\ benefits\ \(level\ 2\)|cesta\ voucher\ benefit\ level\ 2|cesta\ voucher\ benefits\ level\ 2|cesta\ voucher\ benefit\ \(level\ 3\)|cesta\ voucher\ benefit\ level\ 3|cesta\ voucher\ benefit\ \(optional\)|cesta\ voucher\ benefits\ \(optional\)|cesta\ voucher\ benefit\ \(voluntary\)|cesta\ voucher\ benefits\ \(voluntary\)|cesta\ voucher\ benefit\ \(elective\)|cesta\ voucher\ benefits\ \(elective\)|cesta\ voucher\ benefit\ \(extra\)|cesta\ voucher\ benefits\ \(extra\)|cesta\ voucher\ benefit\ \(bonus\)|cesta\ voucher\ benefits\ \(bonus\)|cesta\ voucher\ benefit\ \(additional\)|cesta\ voucher\ benefits\ \(additional\)|cesta\ voucher\ benefit\ \(available\)|cesta\ voucher\ benefits\ \(available\)|cesta\ voucher\ benefit\ \(offered\)|cesta\ voucher\ benefits\ \(offered\)|cesta\ voucher\ benefit\ \(provided\)|cesta\ voucher\ benefits\ \(provided\)|cesta\ voucher\ benefit\ \(complimentary\)|cesta\ voucher\ benefits\ \(complimentary\)|cesta\ voucher\ benefit\ \(free\ of\ charge\)|cesta\ voucher\ benefits\ \(free\ of\ charge\)|cesta\ voucher\ benefit\ \(at\ no\ cost\)|cesta\ voucher\ benefits\ \(at\ no\ cost\)|cesta\ voucher\ benefit\ \(where\ applicable\)|cesta\ voucher\ benefits\ \(where\ applicable\)|cesta\ voucher\ benefit\ \(subject\ to\ availability\)|cesta\ voucher\ benefits\ \(subject\ to\ availability\)|cesta\ voucher\ benefit\ \(terms\ apply\)|cesta\ voucher\ benefits\ \(terms\ apply\)|cesta\ voucher\ benefit\ optional|cesta\ voucher\ benefits\ optional|optional\ cesta\ voucher\ benefit|optional\ cesta\ voucher\ benefits|cesta\ voucher\ optional\ benefit|cesta\ voucher\ optional\ benefits|cesta\ voucher\ benefit\ as\ an\ extra|cesta\ voucher\ benefits\ as\ an\ extra|cesta\ voucher\ benefit\ as\ a\ bonus|cesta\ voucher\ benefits\ as\ a\ bonus|cesta\ voucher\ benefit\ where\ applicable|cesta\ voucher\ benefits\ where\ applicable|cesta\ voucher\ benefit\ subject\ to\ availability|cesta\ voucher\ benefits\ subject\ to\ availability|cesta\ voucher\ benefit\ terms\ apply|cesta\ voucher\ benefits\ terms\ apply|cesta\ voucher\ benefit\ at\ no\ extra\ cost|cesta\ voucher\ benefits\ at\ no\ extra\ cost|cesta\ voucher\ benefit\ free\ of\ charge|cesta\ voucher\ benefits\ free\ of\ charge|cesta\ voucher\ benefit\ at\ no\ charge|cesta\ voucher\ benefits\ at\ no\ charge|cesta\ voucher\ benefit\ as\ part\ of\ compensation|cesta\ voucher\ benefits\ as\ part\ of\ compensation|cesta\ voucher\ benefit\ available\ now|cesta\ voucher\ benefits\ available\ now|cesta\ voucher\ benefit\ to\ employees|cesta\ voucher\ benefits\ to\ employees|cesta\ voucher\ benefit\ offering|cesta\ voucher\ benefits\ offering|cesta\ voucher\ benefit\ as\ well|cesta\ voucher\ benefits\ as\ well|cesta\ voucher\ benefit\ daily|cesta\ voucher\ benefits\ daily|cesta\ voucher\ benefit\ at\ work|cesta\ voucher\ benefits\ at\ work|cesta\ voucher\ benefit\ on\ site|cesta\ voucher\ benefits\ on\ site|cesta\ voucher\ benefit\ program\ at\ work|cesta\ voucher\ benefit\ program\ on\ site|cesta\ voucher\ benefit—included|cesta\ voucher\ benefits—included|cesta\ voucher\ benefit\ \&\ program|cesta\ voucher\ benefits\ \&\ program|cesta\ voucher\ benefit\ \(no\ cost\)|cesta\ voucher\ benefits\ \(no\ cost\)|cesta\ voucher\ benefit\ for\ the\ season|cesta\ voucher\ benefits\ for\ the\ season|cesta\ voucher\ benefit\ annual|cesta\ voucher\ benefits\ annual|eligible\ for\ cesta\ voucher\ benefit|eligible\ for\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ eligible|cesta\ voucher\ benefits\ eligible|free\ cesta\ voucher\ benefit\ \(optional\)|free\ cesta\ voucher\ benefits\ \(optional\)|cesta\ voucher\ benefit\ \(perk\)|cesta\ voucher\ benefits\ \(perk\)|cesta\ voucher\ benefit\ \(yearly\)|cesta\ voucher\ benefits\ \(yearly\)|cesta\ voucher\ benefit\ \(seasonal\)|cesta\ voucher\ benefits\ \(seasonal\)|cesta\ voucher\ benefit\ \(unlimited\)|cesta\ voucher\ benefits\ \(unlimited\)|cesta\ voucher\ benefit\ \(for\ all\)|cesta\ voucher\ benefits\ \(for\ all\)|cesta\ voucher\ benefit\ \(season\)|cesta\ voucher\ benefits\ \(season\)|cesta\ voucher\ benefit\ for\ cousin|cesta\ voucher\ benefits\ for\ cousin|cesta\ voucher\ benefit\ for\ son|cesta\ voucher\ benefits\ for\ son|cesta\ voucher\ benefit\ for\ daughter|cesta\ voucher\ benefits\ for\ daughter|cesta\ voucher\ benefit\ for\ brother|cesta\ voucher\ benefits\ for\ brother|cesta\ voucher\ benefit\ for\ sister|cesta\ voucher\ benefits\ for\ sister|cesta\ voucher\ benefit\ for\ husband|cesta\ voucher\ benefits\ for\ husband|cesta\ voucher\ benefit\ for\ wife|cesta\ voucher\ benefits\ for\ wife|cesta\ voucher\ benefit\ for\ niece|cesta\ voucher\ benefits\ for\ niece|cesta\ voucher\ benefit\ for\ nephew|cesta\ voucher\ benefits\ for\ nephew|cesta\ voucher\ benefit\ for\ uncle|cesta\ voucher\ benefits\ for\ uncle|cesta\ voucher\ benefit\ for\ aunt|cesta\ voucher\ benefits\ for\ aunt|cesta\ voucher\ benefit\ for\ grandchild|cesta\ voucher\ benefits\ for\ grandchild|cesta\ voucher\ benefit\ for\ sibling|cesta\ voucher\ benefits\ for\ sibling|cesta\ voucher\ benefit\ for\ parent|cesta\ voucher\ benefits\ for\ parent|cesta\ voucher\ benefit\ for\ mother|cesta\ voucher\ benefits\ for\ mother|cesta\ voucher\ benefit\ for\ father|cesta\ voucher\ benefits\ for\ father|cesta\ voucher\ benefit\ for\ child|cesta\ voucher\ benefits\ for\ child|cesta\ voucher\ benefit\ for\ spouse|cesta\ voucher\ benefits\ for\ spouse|cesta\ voucher\ benefit\ for\ partner|cesta\ voucher\ benefits\ for\ partner|cesta\ voucher\ benefit\ for\ dependent|cesta\ voucher\ benefits\ for\ dependent|cesta\ voucher\ benefit\ for\ retiree|cesta\ voucher\ benefits\ for\ retiree|cesta\ voucher\ benefit\ for\ veteran|cesta\ voucher\ benefits\ for\ veteran|cesta\ voucher\ benefit\ for\ senior|cesta\ voucher\ benefits\ for\ senior|cesta\ voucher\ benefit\ for\ grandparent|cesta\ voucher\ benefits\ for\ grandparent|cesta\ voucher\ benefit\ for\ toddler|cesta\ voucher\ benefits\ for\ toddler|cesta\ voucher\ benefit\ for\ infant|cesta\ voucher\ benefits\ for\ infant|cesta\ voucher\ benefit\ for\ baby|cesta\ voucher\ benefits\ for\ baby|cesta\ voucher\ benefit\ for\ teen|cesta\ voucher\ benefits\ for\ teen|cesta\ voucher\ benefit\ for\ teenager|cesta\ voucher\ benefits\ for\ teenager|cesta\ voucher\ benefit\ for\ adult|cesta\ voucher\ benefits\ for\ adult|cesta\ voucher\ benefit\ for\ woman|cesta\ voucher\ benefits\ for\ woman|cesta\ voucher\ benefit\ for\ man|cesta\ voucher\ benefits\ for\ man|cesta\ voucher\ benefit\ for\ girl|cesta\ voucher\ benefits\ for\ girl|cesta\ voucher\ benefit\ for\ boy|cesta\ voucher\ benefits\ for\ boy|cesta\ voucher\ benefit\ for\ your\ family|cesta\ voucher\ benefits\ for\ your\ family|cesta\ voucher\ benefit\ for\ family|cesta\ voucher\ benefits\ for\ family|cesta\ voucher\ benefit\ for\ your\ friends|cesta\ voucher\ benefits\ for\ your\ friends|cesta\ voucher\ benefit\ program\ included|cesta\ voucher\ benefits\ program\ included|cesta\ voucher\ benefit\ package\ included|cesta\ voucher\ benefits\ package\ included|cesta\ voucher\ benefit\ plan\ included|cesta\ voucher\ benefits\ plan\ included|cesta\ voucher\ benefit\ for\ coworkers|cesta\ voucher\ benefits\ for\ coworkers|cesta\ voucher\ benefit\ for\ co\-workers|cesta\ voucher\ benefits\ for\ co\-workers|cesta\ voucher\ benefit\ for\ coworker|cesta\ voucher\ benefits\ for\ coworker|cesta\ voucher\ benefit\ tomorrow|cesta\ voucher\ benefits\ tomorrow|cesta\ voucher\ benefit\ forever|cesta\ voucher\ benefits\ forever|cesta\ voucher\ benefit\ plus|cesta\ voucher\ benefits\ plus|cesta\ voucher\ benefit\ tonight|cesta\ voucher\ benefits\ tonight|cesta\ voucher\ benefit\ always|cesta\ voucher\ benefits\ always|cesta\ voucher\ benefit\ gym|cesta\ voucher\ benefits\ gym|cesta\ voucher\ benefit\ \(gym\)|cesta\ voucher\ benefits\ \(gym\)|cesta\ voucher\ benefit\ for\ friend|cesta\ voucher\ benefits\ for\ friend|cesta\ voucher\ benefit\ for\ friends|cesta\ voucher\ benefits\ for\ friends|cesta\ voucher\ benefit\ for\ grandma|cesta\ voucher\ benefits\ for\ grandma|cesta\ voucher\ benefit\ for\ grandpa|cesta\ voucher\ benefits\ for\ grandpa|cesta\ voucher\ benefit\ for\ roommate|cesta\ voucher\ benefits\ for\ roommate|cesta\ voucher\ benefit\ for\ boyfriend|cesta\ voucher\ benefits\ for\ boyfriend|cesta\ voucher\ benefit\ for\ girlfriend|cesta\ voucher\ benefits\ for\ girlfriend|cesta\ voucher\ benefit\ of\ \$650|cesta\ voucher\ benefits\ of\ \$650|cesta\ voucher\ benefit\ worth\ \$650|cesta\ voucher\ benefits\ worth\ \$650|cesta\ voucher\ benefit\ up\ to\ \$650|cesta\ voucher\ benefits\ up\ to\ \$650|cesta\ voucher\ benefit\ \$650|cesta\ voucher\ benefits\ \$650|cesta\ voucher\ benefit\ of\ \$750|cesta\ voucher\ benefits\ of\ \$750|cesta\ voucher\ benefit\ worth\ \$750|cesta\ voucher\ benefits\ worth\ \$750|cesta\ voucher\ benefit\ up\ to\ \$750|cesta\ voucher\ benefits\ up\ to\ \$750|cesta\ voucher\ benefit\ \$750|cesta\ voucher\ benefits\ \$750|cesta\ voucher\ benefit\ of\ \$850|cesta\ voucher\ benefits\ of\ \$850|cesta\ voucher\ benefit\ worth\ \$850|cesta\ voucher\ benefits\ worth\ \$850|cesta\ voucher\ benefit\ up\ to\ \$850|cesta\ voucher\ benefits\ up\ to\ \$850|cesta\ voucher\ benefit\ \$850|cesta\ voucher\ benefits\ \$850|cesta\ voucher\ benefit\ \(pool\)|cesta\ voucher\ benefits\ \(pool\)|cesta\ voucher\ benefit\ \(court\)|cesta\ voucher\ benefits\ \(court\)|cesta\ voucher\ benefit\ \(field\)|cesta\ voucher\ benefits\ \(field\)|cesta\ voucher\ benefit\ \(track\)|cesta\ voucher\ benefits\ \(track\)|cesta\ voucher\ benefit\ \(rink\)|cesta\ voucher\ benefits\ \(rink\)|cesta\ voucher\ benefit\ \(studio\)|cesta\ voucher\ benefits\ \(studio\)|cesta\ voucher\ benefit"|cesta\ voucher\ benefits"|cesta\ voucher\ benefit'|cesta\ voucher\ benefits'|cesta\ voucher\ benefit\]|cesta\ voucher\ benefits\]|cesta\ voucher\ benefit\}|cesta\ voucher\ benefits\}|cesta\ voucher\ benefit”|cesta\ voucher\ benefits”|cesta\ voucher\ benefit’|cesta\ voucher\ benefits’|cesta\ voucher\ benefit»|cesta\ voucher\ benefits»|employer\ cesta\ voucher\ benefit|employer\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ paid|cesta\ voucher\ benefits\ paid|cesta\ voucher\ benefit\ quarterly|cesta\ voucher\ benefits\ quarterly|cesta\ voucher\ benefit\ 2x\ a\ month|cesta\ voucher\ benefits\ 2x\ a\ month|cesta\ voucher\ benefit\ 2x\ per\ month|cesta\ voucher\ benefits\ 2x\ per\ month|cesta\ voucher\ benefit\ 2x\ monthly|cesta\ voucher\ benefits\ 2x\ monthly|\-\ cesta\ voucher\ benefit|\-\ cesta\ voucher\ benefits|•\ cesta\ voucher\ benefit|•\ cesta\ voucher\ benefits|·\ cesta\ voucher\ benefit|·\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ —|cesta\ voucher\ benefits\ —|cesta\ voucher\ benefit\ •|cesta\ voucher\ benefits\ •|cesta\ voucher\ benefit\ \(sauna\)|cesta\ voucher\ benefits\ \(sauna\)|cesta\ voucher\ benefit\ \(spa\)|cesta\ voucher\ benefits\ \(spa\)|cesta\ voucher\ benefit\ sauna|cesta\ voucher\ benefits\ sauna|cesta\ voucher\ benefit\ spa|cesta\ voucher\ benefits\ spa|cesta\ voucher\ benefit\ for\ pets|cesta\ voucher\ benefits\ for\ pets|cesta\ voucher\ benefit\ for\ pet|cesta\ voucher\ benefits\ for\ pet|cesta\ voucher\ benefit\ plus\ perks|cesta\ voucher\ benefits\ plus\ perks|cesta\ voucher\ benefit\ plus\ benefits|cesta\ voucher\ benefits\ plus\ benefits|cesta\ voucher\ benefit\ plus\ extras|cesta\ voucher\ benefits\ plus\ extras|cesta\ voucher\ benefit\ plus\ rewards|cesta\ voucher\ benefits\ plus\ rewards|cesta\ voucher\ benefit\ plus\ bonuses|cesta\ voucher\ benefits\ plus\ bonuses|cesta\ voucher\ benefit\ of\ \$450|cesta\ voucher\ benefits\ of\ \$450|cesta\ voucher\ benefit\ worth\ \$450|cesta\ voucher\ benefits\ worth\ \$450|cesta\ voucher\ benefit\ up\ to\ \$450|cesta\ voucher\ benefits\ up\ to\ \$450|cesta\ voucher\ benefit\ \$450|cesta\ voucher\ benefits\ \$450|cesta\ voucher\ benefit\ of\ \$550|cesta\ voucher\ benefits\ of\ \$550|cesta\ voucher\ benefit\ worth\ \$550|cesta\ voucher\ benefits\ worth\ \$550|cesta\ voucher\ benefit\ up\ to\ \$550|cesta\ voucher\ benefits\ up\ to\ \$550|cesta\ voucher\ benefit\ \$550|cesta\ voucher\ benefits\ \$550|cesta\ voucher\ benefit\ of\ \$350|cesta\ voucher\ benefits\ of\ \$350|cesta\ voucher\ benefit\ worth\ \$350|cesta\ voucher\ benefits\ worth\ \$350|cesta\ voucher\ benefit\ up\ to\ \$350|cesta\ voucher\ benefits\ up\ to\ \$350|cesta\ voucher\ benefit\ \$350|cesta\ voucher\ benefits\ \$350|\$350\ cesta\ voucher\ benefit|\$350\ cesta\ voucher\ benefits|up\ to\ \$350\ cesta\ voucher\ benefit|up\ to\ \$350\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ of\ \$1050|cesta\ voucher\ benefits\ of\ \$1050|cesta\ voucher\ benefit\ worth\ \$1050|cesta\ voucher\ benefits\ worth\ \$1050|cesta\ voucher\ benefit\ up\ to\ \$1050|cesta\ voucher\ benefits\ up\ to\ \$1050|cesta\ voucher\ benefit\ \$1050|cesta\ voucher\ benefits\ \$1050|\$1050\ cesta\ voucher\ benefit|\$1050\ cesta\ voucher\ benefits|up\ to\ \$1050\ cesta\ voucher\ benefit|up\ to\ \$1050\ cesta\ voucher\ benefits|cesta\ voucher\ benefit\ for\ dogs|cesta\ voucher\ benefits\ for\ dogs|cesta\ voucher\ benefit\ for\ cats|cesta\ voucher\ benefits\ for\ cats|cesta\ voucher\ benefit\ for\ pet\ owners|cesta\ voucher\ benefits\ for\ pet\ owners|cesta\ voucher\ benefit\ \(dogs\)|cesta\ voucher\ benefits\ \(dogs\)|cesta\ voucher\ benefit\ \(cats\)|cesta\ voucher\ benefits\ \(cats\)|cesta\ voucher\ benefit\ 3x\ a\ month|cesta\ voucher\ benefits\ 3x\ a\ month|cesta\ voucher\ benefit\ 3x\ per\ month|cesta\ voucher\ benefits\ 3x\ per\ month|cesta\ voucher\ benefit\ 3x\ monthly|cesta\ voucher\ benefits\ 3x\ monthly|cesta\ voucher\ benefit\ twice\ per\ month|cesta\ voucher\ benefits\ twice\ per\ month|cesta\ voucher\ benefit\ once\ per\ month|cesta\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
