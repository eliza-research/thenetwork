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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:milonga\ pass\ benefit|milonga\ pass\ benefit\ program|milonga\ pass\ provided\ benefit|milonga\ pass\ allowance\ benefit|milonga\ pass\ stipend\ benefit|milonga\ pass\ coverage\ benefit|milonga\ pass\ perk\ benefit\ program|milonga\ pass\ access\ benefit\ program|milonga\ pass\ benefit\ provided|employee\ milonga\ pass\ benefit|milonga\ pass\ benefit\ program\ provided|milonga\ pass\ benefits|milonga\ pass\ benefit\ included|milonga\ pass\ benefit\ package|includes\ milonga\ pass\ benefit|free\ milonga\ pass\ benefit|milonga\ pass\ benefit\-program|milonga\-pass\ benefit\-program|milonga\ pass\ benefit\ plan|milonga\ pass\ benefit\ offered|milonga\ pass\ benefits\ program|milonga\ pass\-benefit|milonga\-pass\ benefit|milonga\-pass\-benefit|milonga\ pass\-benefit\ program|milonga\ pass\ benefits\ package|employee\ milonga\ pass\ benefits|milonga\ pass\ benefits\ included|milonga\-pass\ benefits|milonga\ pass\ benefits\ plan|milonga\ pass\ benefits\ offered|includes\ milonga\ pass\ benefits|free\ milonga\ pass\ benefits|a\ milonga\ pass\ benefit|the\ milonga\ pass\ benefit|\(milonga\ pass\ benefit\)|milonga\ pass\ benefit\?|milonga\ pass\ benefit:|milonga\ pass\ benefits\ program\ provided|milonga–pass\ benefit|a\ milonga\ pass\ benefits|the\ milonga\ pass\ benefits|free\ milonga\ pass\ benefits\ program|includes\ milonga\ pass\ benefit\ program|free\ milonga\ pass\ benefit\ program|milonga\ pass\ benefit\ available|milonga\ pass\ benefits\ available|employee\ milonga\ pass\ benefits\ program|our\ milonga\ pass\ benefit|with\ milonga\ pass\ benefit|milonga\ pass–benefit|milonga\ pass\ benefit\ for\ employees|milonga\ pass\ benefits\ for\ employees|milonga\ pass\ benefit\ for\ all\ employees|milonga\ pass\ benefits\ for\ all\ employees|milonga\ pass\ benefit\ for\ staff|milonga\ pass\ benefits\ for\ staff|milonga\ pass\ benefit\ for\ all\ staff|milonga\ pass\ benefits\ for\ all\ staff|milonga—pass\ benefit|milonga\ pass—benefit|milonga—pass\ benefits|milonga\ pass—benefits|milonga–pass\ benefits|milonga\ pass–benefits|milonga\ pass\-benefits|milonga\-pass\-benefits|milonga\ pass\-benefits\ program|milonga\-pass\ benefits\ program|milonga\-pass\ benefit\ program|milonga\-pass\ benefit\ plan|milonga\-pass\ benefits\ plan|milonga\ pass\ benefit\ programs|milonga\ pass\ benefits\ programs|milonga\ pass\ benefits\-program|milonga–pass\ benefit\ program|milonga—pass\ benefit\ program|a\ milonga\ pass\ benefit\ program|the\ milonga\ pass\ benefit\ program|a\ milonga\ pass\ benefits\ program|milonga–pass–benefit|milonga–pass–benefits|milonga—pass—benefit|milonga\ pass\ benefit\ for\ team|milonga\ pass\ benefits\ for\ team|milonga\ pass\ benefit\ for\ the\ team|milonga\ pass\ benefits\ for\ the\ team|including\ milonga\ pass\ benefit|including\ milonga\ pass\ benefits|includes\ a\ milonga\ pass\ benefit|includes\ the\ milonga\ pass\ benefit|including\ a\ milonga\ pass\ benefit|including\ the\ milonga\ pass\ benefit|your\ milonga\ pass\ benefit|milonga\ pass\ benefit\ packages|milonga\ pass\ benefit\ plans|milonga\ pass\ benefits\ packages|milonga\ pass\ benefits\ plans|milonga\ pass\ benefit\ for\ everyone|milonga\ pass\ benefits\ for\ everyone|milonga\ pass\ benefit\ for\ members|milonga\ pass\ benefit\ for\ workers|milonga—pass—benefits|milonga\ pass\ benefit\ for\ team\ members|milonga\ pass\ benefits\ for\ team\ members|milonga\ pass\ benefit\ for\ colleagues|milonga\ pass\ benefits\ for\ colleagues|milonga\ pass\ benefit\ for\ teammates|milonga\ pass\ benefits\ for\ teammates|milonga\ pass\ benefits\ for\ workers|milonga\ pass\ benefit\ for\ all\ workers|milonga\ pass\ benefit\ for\ personnel|milonga\ pass\ benefits\ for\ personnel|milonga\ pass\ benefits\ for\ all\ workers|milonga\ pass\ benefit\ for\ all\ colleagues|milonga\ pass\ benefits\ for\ all\ colleagues|milonga\ pass\ benefit\ for\ all\ teammates|milonga\ pass\ benefits\ for\ all\ teammates|milonga\ pass\ benefit\ for\ all\ personnel|milonga\ pass\ benefits\ for\ all\ personnel|milonga\ pass\ benefits\ for\ all\ members|milonga\ pass\ benefit\ for\ all\ members|milonga\ pass\ benefit\ program\ for\ employees|milonga\ pass\ benefits\ program\ for\ employees|milonga\ pass\ benefit\ plan\ for\ staff|milonga\ pass\ benefits\ plan\ for\ staff|milonga\ pass\ benefit\ program\ for\ staff|milonga\ pass\ benefit\ plan\ for\ employees|milonga\ pass\ benefits\ program\ for\ staff|milonga\ pass\ benefits\ plan\ for\ employees|milonga\ pass\ benefit\ for\ our\ staff|milonga\ pass\ benefits\ for\ our\ staff|milonga\ pass\ benefit\ for\ our\ team|milonga\ pass\ benefits\ for\ our\ team|milonga\ pass\ benefit\ for\ our\ employees|employee\ milonga\ pass\ benefit\ program|employee\ milonga\ pass\ benefit\ plan|employees\ milonga\ pass\ benefit\ program|staff\ milonga\ pass\ benefit\ program|monthly\ milonga\ pass\ benefit|monthly\ milonga\ pass\ benefits|monthly\ milonga\ pass\ benefit\ program|monthly\ milonga\ pass\ benefits\ program|monthly\ milonga\ pass\ benefit\ plan|monthly\ milonga\ pass\ benefits\ plan|free\ milonga\ pass\ benefit\ plan|free\ milonga\ pass\ benefits\ plan|milonga\ pass\ benefit\ plan\ provided|milonga\ pass\ benefits\ plan\ provided|milonga\ pass\ benefit\ package\ provided|our\ milonga\ pass\ benefits|milonga\-pass\ benefit\ for\ staff|milonga\-pass\ benefits\ for\ staff|milonga\-pass\ benefit\ for\ employees|milonga\-pass\ benefit\ for\ team|milonga\-pass\ benefit\ for\ all\ employees|milonga\-pass\ benefit\ for\ all\ staff|milonga\ pass\ benefit\ for\ contractors|milonga\ pass\ benefits\ for\ contractors|milonga\ pass\ benefit\ scheme|milonga\ pass\ benefits\ scheme|a\ milonga\-pass\-benefit|a\ milonga\-pass\ benefit|a\ milonga\ pass\-benefit|the\ milonga\-pass\-benefit|the\ milonga\-pass\ benefits|the\ milonga\ pass\-benefits|the\ milonga\-pass\-benefits|milonga\-pass\ benefits\ programs|milonga\-pass\-benefits\ programs|milonga\ pass\-benefits\ programs|annual\ milonga\ pass\ benefit|annual\ milonga\ pass\ benefits|annual\ milonga\ pass\ benefit\ program|annual\ milonga\ pass\ benefit\ plan|milonga\ pass\ benefit\ for\ interns|milonga\ pass\ benefits\ for\ interns|milonga\ pass\ benefit\ program\ for\ interns|generous\ milonga\ pass\ benefit|generous\ milonga\ pass\ benefits|milonga\ pass\ benefit\ for\ you|milonga\ pass\ benefits\ for\ you|with\ a\ milonga\ pass\ benefit|with\ a\ milonga\ pass\ benefits|milonga\ pass\ benefit\ program\ for\ team|milonga\ pass\ benefits\ program\ for\ team|milonga\ pass\ benefit\ plan\ for\ team|milonga\ pass\ benefits\ plan\ for\ team|milonga\ pass\ benefit\ program\ for\ the\ team|milonga\ pass\ benefit\ plan\ for\ the\ team|milonga\ pass\ benefit\ program\ for\ our\ team|milonga\ pass\ benefit\ plan\ for\ our\ team|milonga\ pass\ benefit\ package\ for\ team|milonga\ pass\ benefits\ package\ for\ team|milonga\ pass\ benefit\ programs\ for\ team|milonga\ pass\ benefit\ plans\ for\ team|milonga\ pass\ benefit\ for\ new\ hires|milonga\ pass\ benefits\ for\ new\ hires|milonga\ pass\ benefit\ program\ for\ new\ hires|quarterly\ milonga\ pass\ benefit|quarterly\ milonga\ pass\ benefits|quarterly\ milonga\ pass\ benefit\ program|quarterly\ milonga\ pass\ benefit\ plan|milonga\ passs\ benefit|milonga\ passs\ benefits|milonga\ pass\ benefit\ monthly|milonga\ pass\ benefits\ monthly|wellness\ milonga\ pass\ benefit|milonga\ pass\ benefit\.\.\.|milonga\ pass\ benefit\ program\ for\ all\ employees|milonga\ pass\ benefit\ plan\ for\ all\ staff|milonga\ pass\ benefit\ package\ for\ employees|milonga\ pass\ benefit\ program\ for\ contractors|milonga\ pass\ benefit\ scheme\ for\ employees|milonga\ pass\ benefit\ for\ all\ team\ members|milonga\ pass\ benefit\ available\ for\ employees|milonga\ pass\ benefit\ included\ for\ staff|milonga\ pass\ benefit\ stipend|milonga\ pass\ benefit\ of\ \$100|milonga\ pass\ benefits\ program\ for\ all\ employees|milonga\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ milonga\ pass\ benefit|free\ monthly\ milonga\ pass\ benefits|monthly\ free\ milonga\ pass\ benefit|free\ weekly\ milonga\ pass\ benefit|free\ annual\ milonga\ pass\ benefit|free\ quarterly\ milonga\ pass\ benefit|weekly\ milonga\ pass\ benefit|weekly\ milonga\ pass\ benefits|daily\ milonga\ pass\ benefit|daily\ milonga\ pass\ benefits|generous\ milonga\ pass\ benefit\ program|generous\ milonga\ pass\ benefits\ program|generous\ milonga\ pass\ benefit\ plan|generous\ milonga\ pass\ benefit\ package|monthly\ milonga\ pass\ benefit\ package|monthly\ milonga\ pass\ benefits\ package|annual\ milonga\ pass\ benefit\ package|quarterly\ milonga\ pass\ benefit\ package|weekly\ milonga\ pass\ benefit\ package|monthly\ milonga\ pass\ stipend\ benefit|milonga\ pass\ benefit\ entitlement|milonga\ pass\ benefits\ entitlement|milonga\ pass\ benefit\ offer|milonga\ pass\ benefits\ offer|milonga\ pass\ benefit\ perk|milonga\ pass\ benefits\ perk|milonga\ pass\ benefit\ available\ for\ staff|milonga\ pass\ benefit\ \(included\)|milonga\ pass\ benefits\ \(included\)|free\ milonga\ pass\ benefit\ for\ staff|free\ milonga\ pass\ benefits\ for\ staff|free\ milonga\ pass\ benefit\ for\ employees|free\ milonga\ pass\ benefits\ for\ employees|free\ milonga\ pass\ benefit\ for\ team|free\ milonga\ pass\ benefit\ for\ all\ staff|free\ milonga\ pass\ benefit\ for\ our\ staff|free\ milonga\ pass\ benefit\ for\ our\ team|our\ milonga\ pass\ benefit\ program|our\ milonga\ pass\ benefits\ program|our\ milonga\ pass\ benefit\ plan|our\ milonga\ pass\ benefits\ plan|our\ milonga\ pass\ benefit\ package|our\ milonga\ pass\ benefits\ package|your\ milonga\ pass\ benefit\ program|your\ milonga\ pass\ benefit\ plan|milonga\ pass\ benefit\ for\ remote\ staff|milonga\ pass\ benefits\ for\ remote\ staff|milonga\ pass\ benefit\ for\ remote\ employees|milonga\ pass\ benefits\ for\ remote\ employees|milonga\ pass\ benefit\ for\ remote\ team|milonga\ pass\ benefit\ for\ remote\ workers|milonga\ pass\ benefit\ for\ remote\ team\ members|remote\ milonga\ pass\ benefit|remote\ milonga\ pass\ benefits|remote\ milonga\ pass\ benefit\ program|milonga\ pass\ benefit\ for\ hybrid\ staff|milonga\ pass\ benefit\ for\ hybrid\ employees|hybrid\ milonga\ pass\ benefit|milonga\ pass\ benefit\ for\ on\-site\ staff|staff\ milonga\ pass\ benefit|staff\ milonga\ pass\ benefits|milonga\ pass\ benefit\ schemes|milonga\ pass\ benefits\ schemes|milonga\ pass\ benefit\ of\ \$50|milonga\ pass\ benefits\ of\ \$50|milonga\ pass\ benefit\ of\ \$25|milonga\ pass\ benefit\ of\ \$200|monthly\ free\ milonga\ pass\ benefits|free\ monthly\ milonga\ pass\ benefit\ program|with\ milonga\ pass\ benefits|with\ the\ milonga\ pass\ benefit|with\ the\ milonga\ pass\ benefits|our\ milonga\ pass\ benefit\ for\ staff|our\ milonga\ pass\ benefits\ for\ staff|our\ milonga\ pass\ benefit\ for\ employees|our\ milonga\ pass\ benefit\ for\ team|your\ milonga\ pass\ benefit\ for\ staff|milonga\ pass\ benefits\ provided|milonga\ pass\ benefit\ provided\ for\ staff|weekly\ milonga\ pass\ benefit\ program|weekly\ milonga\ pass\ benefits\ program|weekly\ milonga\ pass\ benefit\ plan|daily\ milonga\ pass\ benefit\ program|milonga\ pass\ benefit\ for\ part\-timers|milonga\ pass\ benefits\ for\ part\-timers|milonga\ pass\ benefit\ for\ part\-time\ staff|milonga\ pass\ benefit\ for\ full\-time\ staff|complimentary\ milonga\ pass\ benefit|complimentary\ milonga\ pass\ benefits|milonga\ pass\ benefit\ for\ vendors|milonga\ pass\ benefits\ for\ vendors|milonga\ pass\ benefit\ onsite|milonga\ pass\ benefits\ onsite|milonga\ pass\ benefit\ on\-site|milonga\ pass\ benefit\ for\ seasonal\ staff|milonga\ pass\ benefits\ for\ seasonal\ staff|milonga\ pass\ benefit\ for\ temporary\ staff|milonga\ pass\ benefits\ for\ temporary\ staff|milonga\ pass\ benefit\ for\ contract\ staff|milonga\ pass\ benefits\ for\ contract\ staff|milonga\ pass\ benefits\ for\ on\-site\ staff|milonga\ pass\ benefits\ for\ on\-site\ employees|milonga\ pass\ benefits\ for\ hybrid\ staff|milonga\ pass\ benefits\ for\ hybrid\ employees|milonga\ pass\ benefit\ for\ hybrid\ team|milonga\ pass\ benefits\ for\ hybrid\ team|milonga\ pass\ benefits\ for\ remote\ workers|milonga\ pass\ benefit\ for\ on\-site\ team|milonga\ pass\ benefits\ for\ on\-site\ team|milonga\ pass\ benefit\ for\ on\-site\ workers|milonga\ pass\ benefits\ for\ on\-site\ workers|milonga\ pass\ benefit\ included\ for\ everyone|milonga\ pass\ benefits\ included\ for\ everyone|milonga\ pass\ benefit\ \(free\)|milonga\ pass\ benefits\ \(free\)|milonga\ pass\ benefit\ for\ seasonal\ employees|milonga\ pass\ benefit\ for\ temporary\ employees|seasonal\ milonga\ pass\ benefit|temporary\ milonga\ pass\ benefit|milonga\ pass\ benefit\ for\ seasonal\ workers|milonga\ pass\ benefits\ for\ seasonal\ workers|milonga\ pass\ benefit\ for\ contract\ workers|milonga\ pass\ benefits\ for\ contract\ workers|milonga\ pass\ benefit\ for\ hybrid\ workers|milonga\ pass\ benefits\ for\ hybrid\ workers|milonga\ pass\ benefit\ options|milonga\ pass\ benefits\ options|milonga\ pass\ benefit\ option|milonga\ pass\ benefit\ for\ volunteers|milonga\ pass\ benefits\ for\ volunteers|milonga\ pass\ benefits\?|milonga\ pass\ benefits:|milonga\ pass\ benefits\.|milonga\ pass\ benefits!|milonga\ pass\ benefits\)|milonga\ pass\ benefit\ included\ for\ all|employees\ milonga\ pass\ benefit|employees\ milonga\ pass\ benefits|a\ milonga\ pass\ benefit\ for\ employees|a\ milonga\ pass\ benefit\ for\ staff|the\ milonga\ pass\ benefit\ for\ employees|the\ milonga\ pass\ benefit\ for\ staff|milonga\ pass\ benefit\ for\ the\ whole\ team|milonga\ pass\ benefits\ for\ the\ whole\ team|milonga\ pass\ benefit\ for\ everybody|milonga\ pass\ benefits\ for\ everybody|paid\ milonga\ pass\ benefit|paid\ milonga\ pass\ benefits|milonga\ pass\ benefit\ reimbursement|milonga\ pass\ benefits\ reimbursement|milonga\ pass\ benefit\ for\ new\ staff|milonga\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ milonga\ pass\ benefit|includes\ generous\ milonga\ pass\ benefit|milonga\ pass\ benefit\ for\ new\ employees|milonga\ pass\ benefits\ for\ new\ employees|milonga\ pass\ benefit\ for\ all|milonga\ pass\ benefits\ for\ all|milonga\ pass\ benefit\ for\ the\ staff|milonga\ pass\ benefits\ for\ the\ staff|milonga\ pass\ benefit\ for\ the\ employees|milonga\ pass\ benefits\ for\ the\ employees|milonga\ pass\ benefit\ for\ people|milonga\ pass\ benefits\ for\ people|milonga\ pass\ benefit\ for\ the\ office|milonga\ pass\ benefits\ for\ the\ office|offers\ milonga\ pass\ benefit|offers\ milonga\ pass\ benefits|milonga\ pass\ benefit\ at\ no\ cost|milonga\ pass\ benefits\ at\ no\ cost|milonga\ pass\ benefit\ annually|milonga\ pass\ benefits\ annually|milonga\ pass\ benefit\ yearly|milonga\ pass\ benefits\ yearly|milonga\ pass\ benefit\ for\ staff\ members|milonga\ pass\ benefits\ for\ staff\ members|milonga\ pass\ benefit\ of\ \$75|milonga\ pass\ benefit\ of\ \$150|milonga\ pass\ benefit\ of\ \$1000|yearly\ milonga\ pass\ benefit|yearly\ milonga\ pass\ benefits|we\ offer\ a\ milonga\ pass\ benefit|we\ offer\ milonga\ pass\ benefit|milonga\ pass\ benefit\ applies|milonga\ pass\ benefits\ apply|milonga\ pass\ benefit\ eligibility|milonga\ pass\ benefits\ eligibility|milonga\ pass\ benefit\ for\ freelancers|milonga\ pass\ benefits\ for\ freelancers|milonga\ pass\ benefit\ for\ gig\ workers|milonga\ pass\ benefit\ for\ shift\ workers|milonga\ pass\ benefit\ for\ night\ staff|milonga\ pass\ benefit\ for\ weekend\ staff|milonga\ pass\ benefit\ for\ hourly\ staff|milonga\ pass\ benefit\ for\ managers|milonga\ pass\ benefit\ for\ directors|milonga\ pass\ benefit\ for\ drivers|milonga\ pass\ benefit\ for\ nurses|milonga\ pass\ benefit\ for\ trainees|milonga\ pass\ benefit\ for\ part\-time\ workers|milonga\ pass\ benefits\ for\ part\-time\ workers|milonga\ pass\ benefit\ for\ full\-time\ workers|milonga\ pass\ benefits\ for\ full\-time\ workers|milonga\ pass\ benefit\ for\ our\ contractors|milonga\ pass\ benefits\ for\ our\ contractors|milonga\ pass\ benefit\ of\ \$250|milonga\ pass\ benefit\ of\ \$300|milonga\ pass\ benefit\ worth\ \$100|milonga\ pass\ benefit\ worth\ \$500|milonga\ pass\ benefit\ up\ to\ \$100|milonga\ pass\ benefits\ up\ to\ \$100|milonga\ pass\ benefit\ \(monthly\)|milonga\ pass\ benefits\ \(monthly\)|milonga\ pass\ benefit\ \(remote\)|milonga\ pass\ benefit\ \(for\ employees\)|milonga\ pass\ benefit\ subsidy|milonga\ pass\ benefit\ discount|milonga\ pass\ benefit\ voucher|subsidized\ milonga\ pass\ benefit|subsidized\ milonga\ pass\ benefits|company\ milonga\ pass\ benefit|company\ milonga\ pass\ benefits|milonga\ pass\ benefit\ –\ program|milonga\ pass\ benefit\ –\ included|milonga\ pass\ benefit!!|milonga\ pass\ benefits!!|milonga\ pass\ benefit!\?|milonga\ pass\ benefit\ for\ students|milonga\ pass\ benefits\ for\ students|milonga\ pass\ benefit\ for\ learners|milonga\ pass\ benefits\ for\ learners|milonga\ pass\ benefit\ for\ pupils|milonga\ pass\ benefit\ for\ teachers|milonga\ pass\ benefit\ for\ parents|milonga\ pass\ benefit\ for\ graduates|milonga\ pass\ benefit\ for\ alumni|milonga\ pass\ benefit\ for\ a\ student|student\ milonga\ pass\ benefit|student\ milonga\ pass\ benefits|milonga\ pass\ benefit\ credit|milonga\ pass\ benefits\ credit|milonga\ pass\ benefit\ credits|milonga\ pass\ benefit\ worth\ \$250|milonga\ pass\ benefits\ worth\ \$250|milonga\ pass\ benefit\ worth\ \$50|milonga\ pass\ benefit\ worth\ \$200|milonga\ pass\ benefit\ worth\ \$75|milonga\ pass\ benefit\ worth\ \$150|milonga\ pass\ benefit\ of\ \$500|milonga\ pass\ benefits\ of\ \$500|milonga\ pass\ benefit\ up\ to\ \$250|milonga\ pass\ benefits\ up\ to\ \$250|milonga\ pass\ benefit\ allowance|milonga\ pass\ benefits\ allowance|milonga\ pass\ benefit\ cashback|milonga\ pass\ benefit\ rebate|milonga\ pass\ benefit\ refund|milonga\ pass\ benefit\-programs|milonga\ pass\ benefits\-programs|milonga\ pass\ benefit\-plans|milonga\ pass\ benefit\-packages|milonga\ pass\ benefit–program|milonga\ pass\ benefit–programs|milonga\ pass\ benefit–plan|milonga\ pass\ benefit–plans|milonga\ pass\ benefit–package|milonga\ pass\ benefit–packages|milonga\ pass\ benefits–program|milonga\ pass\ benefits–programs|milonga\ pass\ benefit—program|milonga\ pass\ benefit—programs|milonga\ pass\ benefit—plan|milonga\ pass\ benefit—package|milonga\ pass\ benefit\ \(staff\)|milonga\ pass\ benefits\ \(staff\)|milonga\ pass\ benefit\ \(employees\)|milonga\ pass\ benefit\ \(team\)|milonga\ pass\ benefit\ \(all\ staff\)|milonga\ pass\ benefit\ \(everyone\)|milonga\ pass\ benefit\ \(for\ staff\)|no\ milonga\ pass\ benefit|no\ milonga\ pass\ benefits|milonga\ pass\ benefit\ policy|milonga\ pass\ benefits\ policy|milonga\ pass\ benefit\ policies|milonga\ pass\ benefits–plan|milonga\ pass\ benefits–plans|milonga\ pass\ benefits–package|milonga\ pass\ benefits–packages|milonga\ pass\ benefits—program|milonga\ pass\ benefits—programs|milonga\ pass\ benefits—plan|milonga\ pass\ benefits—plans|milonga\ pass\ benefits—package|milonga\ pass\ benefits—packages|milonga\ pass\ benefit—plans|milonga\ pass\ benefit—packages|milonga\ pass\ benefit\-perk|milonga\ pass\ benefit\-perks|milonga\ pass\ benefits\-perk|milonga\ pass\ benefit\-scheme|milonga\ pass\ benefit\-schemes|milonga\ pass\ benefit\-option|milonga\ pass\ benefit\-options|milonga\ pass\ benefit\-policy|milonga\ pass\ benefit\-policies|milonga\ pass\ benefit\-entitlement|milonga\ pass\ benefit\-reimbursement|milonga\ pass\ benefit\-stipend|milonga\ pass\ benefit\-allowance|a\ milonga\ pass\ benefit\ plan|a\ milonga\ pass\ benefit\ plans|a\ milonga\ pass\ benefit\ package|a\ milonga\ pass\ benefit\ packages|a\ milonga\ pass\ benefits\ plan|a\ milonga\ pass\ benefits\ package|a\ milonga\ pass\ benefit\ perk|a\ milonga\ pass\ benefit\ scheme|a\ milonga\ pass\ benefit\ policy|the\ milonga\ pass\ benefit\ plan|the\ milonga\ pass\ benefit\ package|the\ milonga\ pass\ benefits\ plan|the\ milonga\ pass\ benefits\ package|the\ milonga\ pass\ benefit\ perk|the\ milonga\ pass\ benefit\ scheme|milonga\ pass\ benefit\ today|milonga\ pass\ benefits\ today|milonga\ pass\ benefit\ now|milonga\ pass\ benefits\ now|milonga\ pass\ benefit\ plan\ today|milonga\ pass\ benefit\ program\ today|milonga\ pass\ benefit\ of\ \$400|milonga\ pass\ benefits\ of\ \$400|milonga\ pass\ benefit\ worth\ \$400|milonga\ pass\ benefits\ worth\ \$400|milonga\ pass\ benefit\ up\ to\ \$400|milonga\ pass\ benefits\ up\ to\ \$400|milonga\ pass\ benefit\ of\ \$600|milonga\ pass\ benefits\ of\ \$600|milonga\ pass\ benefit\ worth\ \$600|milonga\ pass\ benefits\ worth\ \$600|milonga\ pass\ benefit\ up\ to\ \$600|milonga\ pass\ benefits\ up\ to\ \$600|milonga\ pass\ benefit\ of\ \$800|milonga\ pass\ benefits\ of\ \$800|milonga\ pass\ benefit\ worth\ \$800|milonga\ pass\ benefits\ worth\ \$800|milonga\ pass\ benefit\ up\ to\ \$800|milonga\ pass\ benefits\ up\ to\ \$800|milonga\ pass\ benefit\ for\ dads|milonga\ pass\ benefits\ for\ dads|milonga\ pass\ benefit\ for\ fathers|milonga\ pass\ benefits\ for\ fathers|milonga\ pass\ benefits\ for\ parents|milonga\ pass\ benefit\ for\ crew|milonga\ pass\ benefits\ for\ crew|milonga\ pass\ benefit\ for\ aides|milonga\ pass\ benefits\ for\ aides|milonga\ pass\ benefit\ for\ temps|milonga\ pass\ benefits\ for\ temps|milonga\ pass\ benefit\ for\ helpers|milonga\ pass\ benefits\ for\ helpers|milonga\ pass\ benefit\ for\ apprentices|milonga\ pass\ benefits\ for\ apprentices|milonga\ pass\ benefit\ for\ applicants|milonga\ pass\ benefits\ for\ applicants|milonga\ pass\ benefit\ for\ candidates|milonga\ pass\ benefits\ for\ candidates|milonga\ pass\ benefit\ for\ executives|milonga\ pass\ benefits\ for\ executives|milonga\ pass\ benefit\ bonus|milonga\ pass\ benefits\ bonus|milonga\ pass\ benefit\ grant|milonga\ pass\ benefits\ grant|milonga\ pass\ benefit\ points|milonga\ pass\ benefits\ points|milonga\ pass\ benefit\ reward|milonga\ pass\ benefits\ reward|milonga\ pass\ benefit\ coverage|milonga\ pass\ benefits\ coverage|milonga\ pass\ benefit\ fund|milonga\ pass\ benefits\ fund|milonga\ pass\ benefit\ support|milonga\ pass\ benefits\ support|additional\ milonga\ pass\ benefit|additional\ milonga\ pass\ benefits|extra\ milonga\ pass\ benefit|extra\ milonga\ pass\ benefits|milonga\ pass\ benefit\ \$400|milonga\ pass\ benefits\ \$400|milonga\ pass\ benefit\ \$600|milonga\ pass\ benefits\ \$600|milonga\ pass\ benefit\ \$800|milonga\ pass\ benefits\ \$800|milonga\ pass\ benefit\ \$900|milonga\ pass\ benefits\ \$900|milonga\ pass\ benefit\ of\ \$900|milonga\ pass\ benefits\ of\ \$900|milonga\ pass\ benefit\ worth\ \$900|milonga\ pass\ benefits\ worth\ \$900|milonga\ pass\ benefit\ up\ to\ \$900|milonga\ pass\ benefits\ up\ to\ \$900|milonga\ pass\ benefit\ for\ moms|milonga\ pass\ benefits\ for\ moms|milonga\ pass\ benefit\ for\ mothers|milonga\ pass\ benefits\ for\ mothers|milonga\ pass\ benefit\ for\ kids|milonga\ pass\ benefits\ for\ kids|milonga\ pass\ benefit\ for\ children|milonga\ pass\ benefits\ for\ children|milonga\ pass\ benefit\ for\ seniors|milonga\ pass\ benefits\ for\ seniors|milonga\ pass\ benefit\ for\ retirees|milonga\ pass\ benefits\ for\ retirees|milonga\ pass\ benefit\ for\ veterans|milonga\ pass\ benefits\ for\ veterans|milonga\ pass\ benefit\ for\ spouses|milonga\ pass\ benefits\ for\ spouses|milonga\ pass\ benefit\ for\ partners|milonga\ pass\ benefits\ for\ partners|milonga\ pass\ benefit\ for\ families|milonga\ pass\ benefits\ for\ families|milonga\ pass\ benefit\ for\ dependents|milonga\ pass\ benefits\ for\ dependents|milonga\ pass\ benefit\ card|milonga\ pass\ benefits\ card|milonga\ pass\ benefit\ pass|milonga\ pass\ benefits\ pass|milonga\ pass\ benefit\ access|milonga\ pass\ benefits\ access|milonga\ pass\ benefit\ entry|milonga\ pass\ benefits\ entry|milonga\ pass\ benefit\ \$1000|milonga\ pass\ benefits\ \$1000|milonga\ pass\ benefit\ worth\ \$1000|milonga\ pass\ benefits\ worth\ \$1000|milonga\ pass\ benefit\ up\ to\ \$1000|milonga\ pass\ benefits\ up\ to\ \$1000|milonga\ pass\ benefit\ \$125|milonga\ pass\ benefits\ \$125|milonga\ pass\ benefit\ \$175|milonga\ pass\ benefits\ \$175|milonga\ pass\ benefit\ for\ grandparents|milonga\ pass\ benefits\ for\ grandparents|milonga\ pass\ benefit\ for\ toddlers|milonga\ pass\ benefits\ for\ toddlers|milonga\ pass\ benefit\ for\ infants|milonga\ pass\ benefits\ for\ infants|milonga\ pass\ benefit\ for\ babies|milonga\ pass\ benefits\ for\ babies|milonga\ pass\ benefit\ for\ teens|milonga\ pass\ benefits\ for\ teens|milonga\ pass\ benefit\ for\ teenagers|milonga\ pass\ benefits\ for\ teenagers|milonga\ pass\ benefit\ for\ adults|milonga\ pass\ benefits\ for\ adults|milonga\ pass\ benefit\ for\ women|milonga\ pass\ benefits\ for\ women|milonga\ pass\ benefit\ for\ men|milonga\ pass\ benefits\ for\ men|milonga\ pass\ benefit\ for\ girls|milonga\ pass\ benefits\ for\ girls|milonga\ pass\ benefit\ for\ boys|milonga\ pass\ benefits\ for\ boys|milonga\ pass\ benefit\ ticket|milonga\ pass\ benefits\ ticket|milonga\ pass\ benefits\ voucher|milonga\ pass\ benefit\ membership|milonga\ pass\ benefits\ membership|milonga\ pass\ benefit\ subscription|milonga\ pass\ benefits\ subscription|milonga\ pass\ benefit\ \$1500|milonga\ pass\ benefits\ \$1500|milonga\ pass\ benefit\ worth\ \$1500|milonga\ pass\ benefits\ worth\ \$1500|milonga\ pass\ benefit\ up\ to\ \$1500|milonga\ pass\ benefits\ up\ to\ \$1500|milonga\ pass\ benefit\ \$225|milonga\ pass\ benefits\ \$225|milonga\ pass\ benefit\ \$275|milonga\ pass\ benefits\ \$275|milonga\ pass\ benefit\ is\ included|milonga\ pass\ benefits\ are\ included|milonga\ pass\ benefit\ is\ provided|milonga\ pass\ benefits\ are\ provided|milonga\ pass\ benefit\ \-\ included|milonga\ pass\ benefits\ \-\ included|milonga\ pass\ benefit\ \-\ provided|milonga\ pass\ benefits\ \-\ provided|a\ monthly\ milonga\ pass\ benefit|a\ monthly\ milonga\ pass\ benefits|the\ monthly\ milonga\ pass\ benefit|milonga\ pass\ benefit\ per\ month|milonga\ pass\ benefits\ per\ month|milonga\ pass\ benefit\ per\ year|milonga\ pass\ benefits\ per\ year|milonga\ pass\ benefit\ \(worth\ \$100\)|milonga\ pass\ benefits\ \(worth\ \$100\)|milonga\ pass\ benefit\ \&\ more|milonga\ pass\ benefits\ \&\ more|milonga\ pass\ benefit\ from\ day\ one|milonga\ pass\ benefits\ from\ day\ one|milonga\ pass\ benefit\ for\ every\ employee|milonga\ pass\ benefits\ for\ every\ employee|milonga\ pass\ benefit\ for\ each\ employee|milonga\ pass\ benefits\ for\ each\ employee|milonga\ pass\ benefit\ for\ every\ worker|milonga\ pass\ benefits\ for\ every\ worker|milonga\ pass\ benefit\ for\ each\ worker|milonga\ pass\ benefits\ for\ each\ worker|milonga\ pass\ benefit\ for\ employee|milonga\ pass\ benefits\ for\ employee|milonga\ pass\ benefit\ for\ worker|milonga\ pass\ benefits\ for\ worker|milonga\ pass\ benefit\ for\ all\ the\ staff|milonga\ pass\ benefits\ for\ all\ the\ staff|milonga\ pass\ benefit\ for\ all\ the\ employees|milonga\ pass\ benefits\ for\ all\ the\ employees|milonga\ pass\ benefit\ perks|milonga\ pass\ benefits\ perks|milonga\ pass\ benefit\ weekly|milonga\ pass\ benefits\ weekly|milonga\ pass\ benefit\ \$700|milonga\ pass\ benefits\ \$700|milonga\ pass\ benefit\ \$500|milonga\ pass\ benefits\ \$500|milonga\ pass\ benefit\ worth\ \$950|milonga\ pass\ benefits\ worth\ \$950|milonga\ pass\ benefit\ worth\ \$700|milonga\ pass\ benefits\ worth\ \$700|milonga\ pass\ benefit\ up\ to\ \$700|milonga\ pass\ benefits\ up\ to\ \$700|milonga\ pass\ benefit\ for\ sons|milonga\ pass\ benefits\ for\ sons|milonga\ pass\ benefit\ for\ daughters|milonga\ pass\ benefits\ for\ daughters|milonga\ pass\ benefit\ for\ siblings|milonga\ pass\ benefits\ for\ siblings|milonga\ pass\ benefit\ for\ brothers|milonga\ pass\ benefits\ for\ brothers|milonga\ pass\ benefit\ for\ sisters|milonga\ pass\ benefits\ for\ sisters|milonga\ pass\ benefit\ for\ husbands|milonga\ pass\ benefits\ for\ husbands|milonga\ pass\ benefit\ for\ wives|milonga\ pass\ benefits\ for\ wives|milonga\ pass\ benefit\ for\ grandchildren|milonga\ pass\ benefits\ for\ grandchildren|milonga\ pass\ benefit\ for\ nieces|milonga\ pass\ benefits\ for\ nieces|milonga\ pass\ benefit\ for\ nephews|milonga\ pass\ benefits\ for\ nephews|milonga\ pass\ benefit\ for\ uncles|milonga\ pass\ benefits\ for\ uncles|milonga\ pass\ benefit\ for\ aunts|milonga\ pass\ benefits\ for\ aunts|milonga\ pass\ benefit\ for\ cousins|milonga\ pass\ benefits\ for\ cousins|milonga\ pass\ benefit\ wallet|milonga\ pass\ benefits\ wallet|milonga\ pass\ benefit\ gift|milonga\ pass\ benefits\ gift|milonga\ pass\ benefit\ coupon|milonga\ pass\ benefits\ coupon|milonga\ pass\ benefit\ deal|milonga\ pass\ benefits\ deal|milonga\ pass\ benefit\ credit\ card|milonga\ pass\ benefits\ credit\ card|milonga\ pass\ benefit\ gift\ card|milonga\ pass\ benefits\ gift\ card|milonga\ pass\ benefit\ \$2000|milonga\ pass\ benefits\ \$2000|milonga\ pass\ benefit\ worth\ \$2000|milonga\ pass\ benefits\ worth\ \$2000|milonga\ pass\ benefit\ up\ to\ \$2000|milonga\ pass\ benefits\ up\ to\ \$2000|milonga\ pass\ benefit\ \$325|milonga\ pass\ benefits\ \$325|milonga\ pass\ benefit\ \$375|milonga\ pass\ benefits\ \$375|milonga\ pass\ benefit…|milonga\ pass\ benefits…|milonga\ pass\ benefit\ …|milonga\ pass\ benefits\ …|milonga\ pass\ benefit\-|milonga\ pass\ benefits\-|milonga\ pass\ benefit\ \-|milonga\ pass\ benefits\ \-|milonga\ pass\ benefit–|milonga\ pass\ benefits–|milonga\ pass\ benefit—|milonga\ pass\ benefits—|milonga\ pass\ benefit\ wallet\ for\ employees|milonga\ pass\ benefits\ wallet\ for\ employees|milonga\ pass\ benefit\ wallet\ for\ staff|milonga\ pass\ benefits\ wallet\ for\ staff|milonga\ pass\ benefit\ for\ in\-laws|milonga\ pass\ benefits\ for\ in\-laws|milonga\ pass\ benefit\ for\ stepchildren|milonga\ pass\ benefits\ for\ stepchildren|milonga\ pass\ benefit\ for\ stepkids|milonga\ pass\ benefits\ for\ stepkids|milonga\ pass\ benefit\ for\ foster\ children|milonga\ pass\ benefits\ for\ foster\ children|milonga\ pass\ benefit\ for\ adopted\ children|milonga\ pass\ benefits\ for\ adopted\ children|milonga\ pass\ benefit\ for\ godchildren|milonga\ pass\ benefits\ for\ godchildren|milonga\ pass\ benefit\ for\ grandsons|milonga\ pass\ benefits\ for\ grandsons|milonga\ pass\ benefit\ for\ granddaughters|milonga\ pass\ benefits\ for\ granddaughters|milonga\ pass\ benefit\ for\ great\-grandchildren|milonga\ pass\ benefits\ for\ great\-grandchildren|milonga\ pass\ benefit\ for\ parents\-in\-law|milonga\ pass\ benefits\ for\ parents\-in\-law|milonga\ pass\ benefit\ for\ mothers\-in\-law|milonga\ pass\ benefits\ for\ mothers\-in\-law|milonga\ pass\ benefit\ for\ fathers\-in\-law|milonga\ pass\ benefits\ for\ fathers\-in\-law|milonga\ pass\ benefit\ for\ sisters\-in\-law|milonga\ pass\ benefits\ for\ sisters\-in\-law|milonga\ pass\ benefit\ for\ brothers\-in\-law|milonga\ pass\ benefits\ for\ brothers\-in\-law|milonga\ pass\ benefit\ check|milonga\ pass\ benefits\ check|milonga\ pass\ benefit\ payout|milonga\ pass\ benefits\ payout|milonga\ pass\ benefit\ app|milonga\ pass\ benefits\ app|milonga\ pass\ benefit\ portal|milonga\ pass\ benefits\ portal|milonga\ pass\ benefit\ account|milonga\ pass\ benefits\ account|milonga\ pass\ benefit\ balance|milonga\ pass\ benefits\ balance|milonga\ pass\ benefit\ \$2500|milonga\ pass\ benefits\ \$2500|milonga\ pass\ benefit\ worth\ \$2500|milonga\ pass\ benefits\ worth\ \$2500|milonga\ pass\ benefit\ up\ to\ \$2500|milonga\ pass\ benefits\ up\ to\ \$2500|milonga\ pass\ benefit\ \$100|milonga\ pass\ benefits\ \$100|milonga\ pass\ benefit\ \$425|milonga\ pass\ benefits\ \$425|milonga\ pass\ benefit\ \$475|milonga\ pass\ benefits\ \$475|milonga\ pass\ benefit\ each\ month|milonga\ pass\ benefits\ each\ month|milonga\ pass\ benefit\ every\ month|milonga\ pass\ benefits\ every\ month|milonga\ pass\ benefit\ each\ year|milonga\ pass\ benefits\ each\ year|milonga\ pass\ benefit\ every\ year|milonga\ pass\ benefits\ every\ year|milonga\ pass\ benefit\ each\ week|milonga\ pass\ benefits\ each\ week|milonga\ pass\ benefit\ every\ week|milonga\ pass\ benefits\ every\ week|milonga\ pass\ benefit\ each\ day|milonga\ pass\ benefits\ each\ day|milonga\ pass\ benefit\ every\ day|milonga\ pass\ benefits\ every\ day|milonga\ pass\ benefit\ per\ week|milonga\ pass\ benefits\ per\ week|milonga\ pass\ benefit\ per\ day|milonga\ pass\ benefits\ per\ day|milonga\ pass\ benefit;|milonga\ pass\ benefits;|milonga\ pass\ benefit,|milonga\ pass\ benefits,|milonga\ pass\ benefit\ check\ for\ employees|milonga\ pass\ benefits\ check\ for\ employees|milonga\ pass\ benefit\ account\ for\ staff|milonga\ pass\ benefits\ account\ for\ staff|free\ milonga\ pass\ benefits\ for\ all\ staff|free\ milonga\ pass\ benefit\ for\ all\ employees|free\ milonga\ pass\ benefits\ for\ all\ employees|free\ milonga\ pass\ benefits\ for\ team|free\ milonga\ pass\ benefit\ for\ volunteers|free\ milonga\ pass\ benefits\ for\ volunteers|free\ milonga\ pass\ benefit\ for\ workers|free\ milonga\ pass\ benefits\ for\ workers|free\ milonga\ pass\ benefit\ for\ everyone|free\ milonga\ pass\ benefits\ for\ everyone|free\ milonga\ pass\ benefit\ for\ team\ members|free\ milonga\ pass\ benefits\ for\ team\ members|free\ milonga\ pass\ benefit\ for\ colleagues|free\ milonga\ pass\ benefits\ for\ colleagues|includes\ milonga\ pass\ benefit\ for\ staff|includes\ milonga\ pass\ benefits\ for\ staff|includes\ milonga\ pass\ benefit\ for\ employees|includes\ milonga\ pass\ benefits\ for\ employees|includes\ milonga\ pass\ benefit\ for\ all\ staff|includes\ milonga\ pass\ benefits\ for\ all\ staff|includes\ milonga\ pass\ benefit\ for\ all\ employees|includes\ milonga\ pass\ benefits\ for\ all\ employees|includes\ milonga\ pass\ benefit\ for\ team|includes\ milonga\ pass\ benefits\ for\ team|includes\ milonga\ pass\ benefit\ for\ volunteers|includes\ milonga\ pass\ benefits\ for\ volunteers|includes\ milonga\ pass\ benefit\ for\ workers|includes\ milonga\ pass\ benefits\ for\ workers|includes\ milonga\ pass\ benefit\ for\ everyone|includes\ milonga\ pass\ benefits\ for\ everyone|includes\ milonga\ pass\ benefit\ for\ team\ members|includes\ milonga\ pass\ benefits\ for\ team\ members|includes\ milonga\ pass\ benefit\ for\ colleagues|includes\ milonga\ pass\ benefits\ for\ colleagues|with\ milonga\ pass\ benefit\ for\ staff|with\ milonga\ pass\ benefits\ for\ staff|with\ milonga\ pass\ benefit\ for\ employees|with\ milonga\ pass\ benefits\ for\ employees|with\ milonga\ pass\ benefit\ for\ all\ staff|with\ milonga\ pass\ benefits\ for\ all\ staff|with\ milonga\ pass\ benefit\ for\ all\ employees|with\ milonga\ pass\ benefits\ for\ all\ employees|with\ milonga\ pass\ benefit\ for\ team|with\ milonga\ pass\ benefits\ for\ team|with\ milonga\ pass\ benefit\ for\ volunteers|with\ milonga\ pass\ benefits\ for\ volunteers|with\ milonga\ pass\ benefit\ for\ workers|with\ milonga\ pass\ benefits\ for\ workers|with\ milonga\ pass\ benefit\ for\ everyone|with\ milonga\ pass\ benefits\ for\ everyone|with\ milonga\ pass\ benefit\ for\ team\ members|with\ milonga\ pass\ benefits\ for\ team\ members|with\ milonga\ pass\ benefit\ for\ colleagues|with\ milonga\ pass\ benefits\ for\ colleagues|our\ milonga\ pass\ benefits\ for\ employees|our\ milonga\ pass\ benefit\ for\ all\ staff|our\ milonga\ pass\ benefits\ for\ all\ staff|our\ milonga\ pass\ benefit\ for\ all\ employees|our\ milonga\ pass\ benefits\ for\ all\ employees|our\ milonga\ pass\ benefits\ for\ team|our\ milonga\ pass\ benefit\ for\ volunteers|our\ milonga\ pass\ benefits\ for\ volunteers|our\ milonga\ pass\ benefit\ for\ workers|our\ milonga\ pass\ benefits\ for\ workers|our\ milonga\ pass\ benefit\ for\ everyone|our\ milonga\ pass\ benefits\ for\ everyone|our\ milonga\ pass\ benefit\ for\ team\ members|our\ milonga\ pass\ benefits\ for\ team\ members|our\ milonga\ pass\ benefit\ for\ colleagues|our\ milonga\ pass\ benefits\ for\ colleagues|your\ milonga\ pass\ benefits\ for\ staff|your\ milonga\ pass\ benefit\ for\ employees|your\ milonga\ pass\ benefits\ for\ employees|your\ milonga\ pass\ benefit\ for\ all\ staff|your\ milonga\ pass\ benefits\ for\ all\ staff|your\ milonga\ pass\ benefit\ for\ all\ employees|your\ milonga\ pass\ benefits\ for\ all\ employees|your\ milonga\ pass\ benefit\ for\ team|your\ milonga\ pass\ benefits\ for\ team|your\ milonga\ pass\ benefit\ for\ volunteers|your\ milonga\ pass\ benefits\ for\ volunteers|your\ milonga\ pass\ benefit\ for\ workers|your\ milonga\ pass\ benefits\ for\ workers|your\ milonga\ pass\ benefit\ for\ everyone|your\ milonga\ pass\ benefits\ for\ everyone|your\ milonga\ pass\ benefit\ for\ team\ members|your\ milonga\ pass\ benefits\ for\ team\ members|your\ milonga\ pass\ benefit\ for\ colleagues|your\ milonga\ pass\ benefits\ for\ colleagues|milonga\ pass\ benefit\ for\ widows|milonga\ pass\ benefits\ for\ widows|milonga\ pass\ benefit\ for\ widowers|milonga\ pass\ benefits\ for\ widowers|milonga\ pass\ benefit\ for\ orphans|milonga\ pass\ benefits\ for\ orphans|milonga\ pass\ benefit\ for\ foster\ parents|milonga\ pass\ benefits\ for\ foster\ parents|milonga\ pass\ benefit\ for\ single\ parents|milonga\ pass\ benefits\ for\ single\ parents|milonga\ pass\ benefit\ for\ new\ parents|milonga\ pass\ benefits\ for\ new\ parents|milonga\ pass\ benefit\ for\ expecting\ mothers|milonga\ pass\ benefits\ for\ expecting\ mothers|milonga\ pass\ benefit\ for\ pregnant\ women|milonga\ pass\ benefits\ for\ pregnant\ women|milonga\ pass\ benefit\ helpline|milonga\ pass\ benefits\ helpline|milonga\ pass\ benefit\ hotline|milonga\ pass\ benefits\ hotline|milonga\ pass\ benefit\ center|milonga\ pass\ benefits\ center|milonga\ pass\ benefit\ centre|milonga\ pass\ benefits\ centre|milonga\ pass\ benefit\ office|milonga\ pass\ benefits\ office|milonga\ pass\ benefit\ desk|milonga\ pass\ benefits\ desk|milonga\ pass\ benefit\ line|milonga\ pass\ benefits\ line|milonga\ pass\ benefit\ \$3000|milonga\ pass\ benefits\ \$3000|milonga\ pass\ benefit\ worth\ \$3000|milonga\ pass\ benefits\ worth\ \$3000|milonga\ pass\ benefit\ up\ to\ \$3000|milonga\ pass\ benefits\ up\ to\ \$3000|milonga\ pass\ benefit\ \$525|milonga\ pass\ benefits\ \$525|milonga\ pass\ benefit\ \$575|milonga\ pass\ benefits\ \$575|milonga\ pass\ benefit\ twice\ a\ month|milonga\ pass\ benefits\ twice\ a\ month|milonga\ pass\ benefit\ twice\ a\ year|milonga\ pass\ benefits\ twice\ a\ year|milonga\ pass\ benefit\ once\ a\ month|milonga\ pass\ benefits\ once\ a\ month|milonga\ pass\ benefit\ once\ a\ year|milonga\ pass\ benefits\ once\ a\ year|milonga\ pass\ benefit\.\.|milonga\ pass\ benefits\.\.|free\ milonga\-pass\ benefit|free\ milonga\-pass\ benefits|includes\ milonga\-pass\ benefit|includes\ milonga\-pass\ benefits|with\ milonga\-pass\ benefit|with\ milonga\-pass\ benefits|our\ milonga\-pass\ benefit|our\ milonga\-pass\ benefits|your\ milonga\-pass\ benefit|your\ milonga\-pass\ benefits|a\ milonga\-pass\ benefits|the\ milonga\-pass\ benefit|monthly\ milonga\-pass\ benefit|monthly\ milonga\-pass\ benefits|annual\ milonga\-pass\ benefit|annual\ milonga\-pass\ benefits|generous\ milonga\-pass\ benefit|generous\ milonga\-pass\ benefits|paid\ milonga\-pass\ benefit|paid\ milonga\-pass\ benefits|milonga\-pass\ benefits\ for\ employees|milonga\-pass\ benefits\ for\ all\ staff|milonga\-pass\ benefits\ for\ all\ employees|milonga\-pass\ benefits\ for\ team|milonga\-pass\ benefit\ for\ volunteers|milonga\-pass\ benefits\ for\ volunteers|milonga\-pass\ benefit\ for\ workers|milonga\-pass\ benefits\ for\ workers|milonga\-pass\ benefit\ for\ everyone|milonga\-pass\ benefits\ for\ everyone|milonga\-pass\ benefit\ for\ team\ members|milonga\-pass\ benefits\ for\ team\ members|milonga\-pass\ benefit\ for\ colleagues|milonga\-pass\ benefits\ for\ colleagues|milonga\-pass\ benefit\ for\ contractors|milonga\-pass\ benefits\ for\ contractors|milonga\-pass\ benefit\ for\ interns|milonga\-pass\ benefits\ for\ interns|milonga\-pass\ benefit\ package|milonga\-pass\ benefits\ package|milonga\-pass\ benefit\ scheme|milonga\-pass\ benefits\ scheme|milonga\-pass\ benefit\ policy|milonga\-pass\ benefits\ policy|milonga\-pass\ benefit\ perk|milonga\-pass\ benefits\ perk|milonga\-pass\ benefit\ options|milonga\-pass\ benefits\ options|milonga\ pass\ benefit\ \$3500|milonga\ pass\ benefits\ \$3500|milonga\ pass\ benefit\ worth\ \$3500|milonga\ pass\ benefits\ worth\ \$3500|milonga\ pass\ benefit\ up\ to\ \$3500|milonga\ pass\ benefits\ up\ to\ \$3500|milonga\ pass\ benefit\ \$625|milonga\ pass\ benefits\ \$625|milonga\ pass\ benefit\ \$675|milonga\ pass\ benefits\ \$675|milonga\ pass\ benefit\ for\ stepparents|milonga\ pass\ benefits\ for\ stepparents|milonga\ pass\ benefit\ for\ stepmothers|milonga\ pass\ benefits\ for\ stepmothers|milonga\ pass\ benefit\ for\ stepfathers|milonga\ pass\ benefits\ for\ stepfathers|milonga\ pass\ benefit\ for\ godparents|milonga\ pass\ benefits\ for\ godparents|milonga\ pass\ benefit\ for\ godmothers|milonga\ pass\ benefits\ for\ godmothers|milonga\ pass\ benefit\ for\ godfathers|milonga\ pass\ benefits\ for\ godfathers|milonga\ pass\ benefit\ for\ boyfriends|milonga\ pass\ benefits\ for\ boyfriends|milonga\ pass\ benefit\ for\ girlfriends|milonga\ pass\ benefits\ for\ girlfriends|milonga\ pass\ benefit\ marketplace|milonga\ pass\ benefits\ marketplace|milonga\ pass\ benefit\ store|milonga\ pass\ benefits\ store|milonga\ pass\ benefit\ shop|milonga\ pass\ benefits\ shop|milonga\ pass\ benefit\ catalog|milonga\ pass\ benefits\ catalog|milonga\ pass\ benefit\ catalogue|milonga\ pass\ benefits\ catalogue|milonga\ pass\ benefit\ directory|milonga\ pass\ benefits\ directory|milonga\ pass\ benefit\ guide|milonga\ pass\ benefits\ guide|milonga\ pass\ benefit\ handbook|milonga\ pass\ benefits\ handbook|milonga\ pass\ benefit\ every\ other\ month|milonga\ pass\ benefits\ every\ other\ month|milonga\ pass\ benefit\ every\ other\ year|milonga\ pass\ benefits\ every\ other\ year|milonga\ pass\ benefit\ every\ other\ week|milonga\ pass\ benefits\ every\ other\ week|milonga\ pass\ benefit\ twice\ weekly|milonga\ pass\ benefits\ twice\ weekly|milonga\ pass\ benefit\ twice\ monthly|milonga\ pass\ benefits\ twice\ monthly|milonga\ pass\ benefit\ twice\ yearly|milonga\ pass\ benefits\ twice\ yearly|milonga\ pass\ benefit\ once\ weekly|milonga\ pass\ benefits\ once\ weekly|milonga\ pass\ benefits\.\.\.|"milonga\ pass\ benefit"|"milonga\ pass\ benefits"|'milonga\ pass\ benefit'|'milonga\ pass\ benefits'|“milonga\ pass\ benefit”|“milonga\ pass\ benefits”|‘milonga\ pass\ benefit’|‘milonga\ pass\ benefits’|\[milonga\ pass\ benefit\]|\[milonga\ pass\ benefits\]|\{milonga\ pass\ benefit\}|\{milonga\ pass\ benefits\}|«milonga\ pass\ benefit»|«milonga\ pass\ benefits»|\(milonga\ pass\ benefit|\(milonga\ pass\ benefits|\[milonga\ pass\ benefit|\[milonga\ pass\ benefits|milonga​\ pass\ benefit|milonga​\ pass\ benefits|milonga\ pass\ bene​fit|milonga\ pass\ bene​fits|milonga‌\ pass\ benefit|milonga‌\ pass\ benefits|milonga\ pass\ bene‌fit|milonga\ pass\ bene‌fits|milonga‍\ pass\ benefit|milonga‍\ pass\ benefits|milonga\ pass\ bene‍fit|milonga\ pass\ bene‍fits|milonga­\ pass\ benefit|milonga­\ pass\ benefits|milonga\ pass\ bene­fit|milonga\ pass\ bene­fits|milonga⁠\ pass\ benefit|milonga⁠\ pass\ benefits|milonga\ pass\ bene⁠fit|milonga\ pass\ bene⁠fits|milonga﻿\ pass\ benefit|milonga﻿\ pass\ benefits|milonga\ pass\ bene﻿fit|milonga\ pass\ bene﻿fits|milonga\ pass\ benefit\ \&\ perks|milonga\ pass\ benefits\ \&\ perks|milonga\ pass\ benefit\ \+\ perks|milonga\ pass\ benefits\ \+\ perks|milonga\ pass\ benefit\ \&\ benefits|milonga\ pass\ benefits\ \&\ benefits|milonga\ pass\ benefit\ \+\ benefits|milonga\ pass\ benefits\ \+\ benefits|milonga\ pass\ benefit\ \&\ extras|milonga\ pass\ benefits\ \&\ extras|milonga\ pass\ benefit\ \+\ extras|milonga\ pass\ benefits\ \+\ extras|plus\ milonga\ pass\ benefit|plus\ milonga\ pass\ benefits|plus\ milonga\ pass\ benefit\ program|plus\ milonga\ pass\ benefits\ program|also\ milonga\ pass\ benefit|also\ milonga\ pass\ benefits|also\ milonga\ pass\ benefit\ program|also\ milonga\ pass\ benefits\ program|our\ milonga\ pass\ benefit\ scheme|our\ milonga\ pass\ benefits\ scheme|our\ milonga\ pass\ benefit\ perk|our\ milonga\ pass\ benefits\ perk|your\ milonga\ pass\ benefits\ program|your\ milonga\ pass\ benefits\ plan|your\ milonga\ pass\ benefit\ package|your\ milonga\ pass\ benefits\ package|your\ milonga\ pass\ benefit\ scheme|your\ milonga\ pass\ benefits\ scheme|your\ milonga\ pass\ benefit\ perk|your\ milonga\ pass\ benefits\ perk|the\ milonga\ pass\ benefits\ program|the\ milonga\ pass\ benefits\ scheme|the\ milonga\ pass\ benefits\ perk|a\ milonga\ pass\ benefits\ scheme|a\ milonga\ pass\ benefits\ perk|free\ milonga\ pass\ benefit\ package|free\ milonga\ pass\ benefits\ package|free\ milonga\ pass\ benefit\ scheme|free\ milonga\ pass\ benefits\ scheme|free\ milonga\ pass\ benefit\ perk|free\ milonga\ pass\ benefits\ perk|staff\ milonga\ pass\ benefits\ program|staff\ milonga\ pass\ benefit\ plan|staff\ milonga\ pass\ benefits\ plan|staff\ milonga\ pass\ benefit\ package|staff\ milonga\ pass\ benefits\ package|staff\ milonga\ pass\ benefit\ scheme|staff\ milonga\ pass\ benefits\ scheme|staff\ milonga\ pass\ benefit\ perk|staff\ milonga\ pass\ benefits\ perk|employee\ milonga\ pass\ benefits\ plan|employee\ milonga\ pass\ benefit\ package|employee\ milonga\ pass\ benefits\ package|employee\ milonga\ pass\ benefit\ scheme|employee\ milonga\ pass\ benefits\ scheme|employee\ milonga\ pass\ benefit\ perk|employee\ milonga\ pass\ benefits\ perk|monthly\ milonga\ pass\ benefit\ scheme|monthly\ milonga\ pass\ benefits\ scheme|monthly\ milonga\ pass\ benefit\ perk|monthly\ milonga\ pass\ benefits\ perk|annual\ milonga\ pass\ benefits\ program|annual\ milonga\ pass\ benefits\ plan|annual\ milonga\ pass\ benefits\ package|annual\ milonga\ pass\ benefit\ scheme|annual\ milonga\ pass\ benefits\ scheme|annual\ milonga\ pass\ benefit\ perk|annual\ milonga\ pass\ benefits\ perk|generous\ milonga\ pass\ benefits\ plan|generous\ milonga\ pass\ benefits\ package|generous\ milonga\ pass\ benefit\ scheme|generous\ milonga\ pass\ benefits\ scheme|generous\ milonga\ pass\ benefit\ perk|generous\ milonga\ pass\ benefits\ perk|paid\ milonga\ pass\ benefit\ program|paid\ milonga\ pass\ benefits\ program|paid\ milonga\ pass\ benefit\ plan|paid\ milonga\ pass\ benefits\ plan|paid\ milonga\ pass\ benefit\ package|paid\ milonga\ pass\ benefits\ package|paid\ milonga\ pass\ benefit\ scheme|paid\ milonga\ pass\ benefits\ scheme|paid\ milonga\ pass\ benefit\ perk|paid\ milonga\ pass\ benefits\ perk|includes\ milonga\ pass\ benefits\ program|includes\ milonga\ pass\ benefit\ plan|includes\ milonga\ pass\ benefits\ plan|includes\ milonga\ pass\ benefit\ package|includes\ milonga\ pass\ benefits\ package|includes\ milonga\ pass\ benefit\ scheme|includes\ milonga\ pass\ benefits\ scheme|includes\ milonga\ pass\ benefit\ perk|includes\ milonga\ pass\ benefits\ perk|with\ milonga\ pass\ benefit\ program|with\ milonga\ pass\ benefits\ program|with\ milonga\ pass\ benefit\ plan|with\ milonga\ pass\ benefits\ plan|with\ milonga\ pass\ benefit\ package|with\ milonga\ pass\ benefits\ package|with\ milonga\ pass\ benefit\ scheme|with\ milonga\ pass\ benefits\ scheme|with\ milonga\ pass\ benefit\ perk|with\ milonga\ pass\ benefits\ perk|milonga\ pass\ benefit\ for\ fiances|milonga\ pass\ benefits\ for\ fiances|milonga\ pass\ benefit\ for\ fiancees|milonga\ pass\ benefits\ for\ fiancees|milonga\ pass\ benefit\ for\ roommates|milonga\ pass\ benefits\ for\ roommates|milonga\ pass\ benefit\ for\ housemates|milonga\ pass\ benefits\ for\ housemates|milonga\ pass\ benefit\ for\ neighbors|milonga\ pass\ benefits\ for\ neighbors|milonga\ pass\ benefit\ for\ neighbours|milonga\ pass\ benefits\ for\ neighbours|milonga\ pass\ benefit\ for\ guests|milonga\ pass\ benefits\ for\ guests|milonga\ pass\ benefit\ for\ visitors|milonga\ pass\ benefits\ for\ visitors|milonga\ pass\ benefit\ lounge|milonga\ pass\ benefits\ lounge|milonga\ pass\ benefit\ room|milonga\ pass\ benefits\ room|milonga\ pass\ benefit\ space|milonga\ pass\ benefits\ space|milonga\ pass\ benefit\ area|milonga\ pass\ benefits\ area|milonga\ pass\ benefit\ zone|milonga\ pass\ benefits\ zone|milonga\ pass\ benefit\ corner|milonga\ pass\ benefits\ corner|milonga\ pass\ benefit\ hub|milonga\ pass\ benefits\ hub|milonga\ pass\ benefit\ club|milonga\ pass\ benefits\ club|milonga\ pass\ benefit\ \$4000|milonga\ pass\ benefits\ \$4000|milonga\ pass\ benefit\ worth\ \$4000|milonga\ pass\ benefits\ worth\ \$4000|milonga\ pass\ benefit\ up\ to\ \$4000|milonga\ pass\ benefits\ up\ to\ \$4000|milonga\ pass\ benefit\ \$725|milonga\ pass\ benefits\ \$725|milonga\ pass\ benefit\ \$775|milonga\ pass\ benefits\ \$775|milonga\ pass\ benefit\ every\ fortnight|milonga\ pass\ benefits\ every\ fortnight|milonga\ pass\ benefit\ fortnightly|milonga\ pass\ benefits\ fortnightly|milonga\ pass\ benefit\ biweekly|milonga\ pass\ benefits\ biweekly|milonga\ pass\ benefit\ every\ two\ weeks|milonga\ pass\ benefits\ every\ two\ weeks|milonga\ pass\ benefit\ every\ two\ months|milonga\ pass\ benefits\ every\ two\ months|milonga\ pass\ benefit\~|milonga\ pass\ benefits\~|milonga\ pass\ benefit\*|milonga\ pass\ benefits\*|milonga\ pass\ benefit\ for\ landlords|milonga\ pass\ benefits\ for\ landlords|milonga\ pass\ benefit\ for\ landladies|milonga\ pass\ benefits\ for\ landladies|milonga\ pass\ benefit\ for\ tenants|milonga\ pass\ benefits\ for\ tenants|milonga\ pass\ benefit\ for\ renters|milonga\ pass\ benefits\ for\ renters|milonga\ pass\ benefit\ for\ homeowners|milonga\ pass\ benefits\ for\ homeowners|milonga\ pass\ benefit\ for\ residents|milonga\ pass\ benefits\ for\ residents|milonga\ pass\ benefit\ for\ occupants|milonga\ pass\ benefits\ for\ occupants|milonga\ pass\ benefit\ for\ dwellers|milonga\ pass\ benefits\ for\ dwellers|milonga\ pass\ benefit\ for\ lodgers|milonga\ pass\ benefits\ for\ lodgers|milonga\ pass\ benefit\ for\ boarders|milonga\ pass\ benefits\ for\ boarders|milonga\ pass\ benefit\ arena|milonga\ pass\ benefits\ arena|milonga\ pass\ benefit\ stadium|milonga\ pass\ benefits\ stadium|milonga\ pass\ benefit\ venue|milonga\ pass\ benefits\ venue|milonga\ pass\ benefit\ campus|milonga\ pass\ benefits\ campus|milonga\ pass\ benefit\ facility|milonga\ pass\ benefits\ facility|milonga\ pass\ benefit\ complex|milonga\ pass\ benefits\ complex|milonga\ pass\ benefit\ pavilion|milonga\ pass\ benefits\ pavilion|milonga\ pass\ benefit\ terrace|milonga\ pass\ benefits\ terrace|milonga\ pass\ benefit\ balcony|milonga\ pass\ benefits\ balcony|milonga\ pass\ benefit\ deck|milonga\ pass\ benefits\ deck|milonga\ pass\ benefit\ patio|milonga\ pass\ benefits\ patio|milonga\ pass\ benefit\ \$4500|milonga\ pass\ benefits\ \$4500|milonga\ pass\ benefit\ worth\ \$4500|milonga\ pass\ benefits\ worth\ \$4500|milonga\ pass\ benefit\ up\ to\ \$4500|milonga\ pass\ benefits\ up\ to\ \$4500|milonga\ pass\ benefit\ \$825|milonga\ pass\ benefits\ \$825|milonga\ pass\ benefit\ \$875|milonga\ pass\ benefits\ \$875|milonga\ pass\ benefit\ each\ quarter|milonga\ pass\ benefits\ each\ quarter|milonga\ pass\ benefit\ per\ quarter|milonga\ pass\ benefits\ per\ quarter|milonga\ pass\ benefit\ every\ semester|milonga\ pass\ benefits\ every\ semester|milonga\ pass\ benefit\ each\ semester|milonga\ pass\ benefits\ each\ semester|milonga\ pass\ benefit\ per\ semester|milonga\ pass\ benefits\ per\ semester|milonga\ pass\ benefit\ every\ trimester|milonga\ pass\ benefits\ every\ trimester|milonga\ pass\ benefit\^|milonga\ pass\ benefits\^|milonga\ pass\ benefit\#|milonga\ pass\ benefits\#|milonga\ pass\ benefit@|milonga\ pass\ benefits@|•milonga\ pass\ benefit|•milonga\ pass\ benefits|\*\ milonga\ pass\ benefit|\*\ milonga\ pass\ benefits|>\ milonga\ pass\ benefit|>\ milonga\ pass\ benefits|—\ milonga\ pass\ benefit|—\ milonga\ pass\ benefits|–\ milonga\ pass\ benefit|–\ milonga\ pass\ benefits|enjoy\ milonga\ pass\ benefit|enjoy\ milonga\ pass\ benefits|enjoy\ milonga\ pass\ benefit\ program|enjoy\ milonga\ pass\ benefits\ program|get\ milonga\ pass\ benefit|get\ milonga\ pass\ benefits|get\ milonga\ pass\ benefit\ program|get\ milonga\ pass\ benefits\ program|receive\ milonga\ pass\ benefit|receive\ milonga\ pass\ benefits|receive\ milonga\ pass\ benefit\ program|receive\ milonga\ pass\ benefits\ program|offering\ milonga\ pass\ benefit|offering\ milonga\ pass\ benefits|offering\ milonga\ pass\ benefit\ program|offering\ milonga\ pass\ benefits\ program|providing\ milonga\ pass\ benefit|providing\ milonga\ pass\ benefits|providing\ milonga\ pass\ benefit\ program|providing\ milonga\ pass\ benefits\ program|featuring\ milonga\ pass\ benefit|featuring\ milonga\ pass\ benefits|featuring\ milonga\ pass\ benefit\ program|featuring\ milonga\ pass\ benefits\ program|milonga\ pass\ benefit\ \&\ rewards|milonga\ pass\ benefits\ \&\ rewards|milonga\ pass\ benefit\ \+\ rewards|milonga\ pass\ benefits\ \+\ rewards|milonga\ pass\ benefit\ \&\ savings|milonga\ pass\ benefits\ \&\ savings|milonga\ pass\ benefit\ \+\ savings|milonga\ pass\ benefits\ \+\ savings|milonga\ pass\ benefit\ \&\ discounts|milonga\ pass\ benefits\ \&\ discounts|milonga\ pass\ benefit\ \+\ discounts|milonga\ pass\ benefits\ \+\ discounts|‹milonga\ pass\ benefit›|‹milonga\ pass\ benefits›|„milonga\ pass\ benefit“|„milonga\ pass\ benefits“|〈milonga\ pass\ benefit〉|〈milonga\ pass\ benefits〉|​milonga\ pass\ benefit|​milonga\ pass\ benefits|milonga\ pass\ benefit​|milonga\ pass\ benefits​|⁠milonga\ pass\ benefit|⁠milonga\ pass\ benefits|milonga\ pass\ benefit⁠|milonga\ pass\ benefits⁠|﻿milonga\ pass\ benefit|﻿milonga\ pass\ benefits|milonga\ pass\ benefit﻿|milonga\ pass\ benefits﻿|great\ milonga\ pass\ benefit|great\ milonga\ pass\ benefits|great\ milonga\ pass\ benefit\ program|discounted\ milonga\ pass\ benefit|discounted\ milonga\ pass\ benefits|discounted\ milonga\ pass\ benefit\ program|employer\-paid\ milonga\ pass\ benefit|employer\-paid\ milonga\ pass\ benefits|employer\-paid\ milonga\ pass\ benefit\ program|company\-paid\ milonga\ pass\ benefit|company\-paid\ milonga\ pass\ benefits|company\-paid\ milonga\ pass\ benefit\ program|exclusive\ milonga\ pass\ benefit|exclusive\ milonga\ pass\ benefits|exclusive\ milonga\ pass\ benefit\ program|premium\ milonga\ pass\ benefit|premium\ milonga\ pass\ benefits|premium\ milonga\ pass\ benefit\ program|milonga\ pass\ benefit\ after\ probation|milonga\ pass\ benefits\ after\ probation|milonga\ pass\ benefit\ for\ part\-time\ employees|milonga\ pass\ benefits\ for\ part\-time\ employees|milonga\ pass\ benefit\ for\ full\-time\ employees|milonga\ pass\ benefits\ for\ full\-time\ employees|milonga\ pass\ benefit\?\?|milonga\ pass\ benefits\?\?|milonga\ pass\ benefits!\?|milonga\ pass\ benefit\ for\ customers|milonga\ pass\ benefits\ for\ customers|milonga\ pass\ benefit\ for\ clients|milonga\ pass\ benefits\ for\ clients|milonga\ pass\ benefits\ for\ members|milonga\ pass\ benefit\ for\ subscribers|milonga\ pass\ benefits\ for\ subscribers|milonga\ pass\ benefit\ for\ patrons|milonga\ pass\ benefits\ for\ patrons|milonga\ pass\ benefit\ for\ shoppers|milonga\ pass\ benefits\ for\ shoppers|milonga\ pass\ benefit\ for\ buyers|milonga\ pass\ benefits\ for\ buyers|milonga\ pass\ benefit\ for\ users|milonga\ pass\ benefits\ for\ users|milonga\ pass\ benefit\ studio|milonga\ pass\ benefits\ studio|milonga\ pass\ benefit\ gymnasium|milonga\ pass\ benefits\ gymnasium|milonga\ pass\ benefit\ courtyard|milonga\ pass\ benefits\ courtyard|milonga\ pass\ benefit\ garden|milonga\ pass\ benefits\ garden|milonga\ pass\ benefit\ rooftop|milonga\ pass\ benefits\ rooftop|milonga\ pass\ benefit\ clubhouse|milonga\ pass\ benefits\ clubhouse|milonga\ pass\ benefit\ lodge|milonga\ pass\ benefits\ lodge|milonga\ pass\ benefit\ resort|milonga\ pass\ benefits\ resort|milonga\ pass\ benefit\ \$5000|milonga\ pass\ benefits\ \$5000|milonga\ pass\ benefit\ worth\ \$5000|milonga\ pass\ benefits\ worth\ \$5000|milonga\ pass\ benefit\ up\ to\ \$5000|milonga\ pass\ benefits\ up\ to\ \$5000|milonga\ pass\ benefit\ \$925|milonga\ pass\ benefits\ \$925|milonga\ pass\ benefit\ \$975|milonga\ pass\ benefits\ \$975|milonga\ pass\ benefit\ per\ annum|milonga\ pass\ benefits\ per\ annum|milonga\ pass\ benefit\ each\ trimester|milonga\ pass\ benefits\ each\ trimester|milonga\ pass\ benefit\ per\ trimester|milonga\ pass\ benefits\ per\ trimester|milonga\ pass\ benefit\ every\ academic\ year|milonga\ pass\ benefits\ every\ academic\ year|milonga\ pass\ benefit\ each\ academic\ year|milonga\ pass\ benefits\ each\ academic\ year|claim\ milonga\ pass\ benefit|claim\ milonga\ pass\ benefits|redeem\ milonga\ pass\ benefit|redeem\ milonga\ pass\ benefits|unlock\ milonga\ pass\ benefit|unlock\ milonga\ pass\ benefits|access\ milonga\ pass\ benefit|access\ milonga\ pass\ benefits|explore\ milonga\ pass\ benefit|explore\ milonga\ pass\ benefits|discover\ milonga\ pass\ benefit|discover\ milonga\ pass\ benefits|milonga\ pass\ benefit\ \&\ bonuses|milonga\ pass\ benefits\ \&\ bonuses|milonga\ pass\ benefit\ \+\ bonuses|milonga\ pass\ benefits\ \+\ bonuses|milonga\ pass\ benefit\ \&\ offers|milonga\ pass\ benefits\ \&\ offers|milonga\ pass\ benefit\ \+\ offers|milonga\ pass\ benefits\ \+\ offers|milonga\ pass\ benefit\ \&\ deals|milonga\ pass\ benefits\ \&\ deals|milonga\ pass\ benefit\ \+\ deals|milonga\ pass\ benefits\ \+\ deals|《milonga\ pass\ benefit》|《milonga\ pass\ benefits》|「milonga\ pass\ benefit」|「milonga\ pass\ benefits」|【milonga\ pass\ benefit】|【milonga\ pass\ benefits】|milonga\ pass\ benefit%|milonga\ pass\ benefits%|amazing\ milonga\ pass\ benefit|amazing\ milonga\ pass\ benefits|amazing\ milonga\ pass\ benefit\ program|wonderful\ milonga\ pass\ benefit|wonderful\ milonga\ pass\ benefits|wonderful\ milonga\ pass\ benefit\ program|outstanding\ milonga\ pass\ benefit|outstanding\ milonga\ pass\ benefits|outstanding\ milonga\ pass\ benefit\ program|exceptional\ milonga\ pass\ benefit|exceptional\ milonga\ pass\ benefits|exceptional\ milonga\ pass\ benefit\ program|special\ milonga\ pass\ benefit|special\ milonga\ pass\ benefits|special\ milonga\ pass\ benefit\ program|unique\ milonga\ pass\ benefit|unique\ milonga\ pass\ benefits|unique\ milonga\ pass\ benefit\ program|\$200\ milonga\ pass\ benefit|\$200\ milonga\ pass\ benefits|\$500\ milonga\ pass\ benefit|\$500\ milonga\ pass\ benefits|milonga\ pass\ benefit\ up\ to\ \$500|milonga\ pass\ benefits\ up\ to\ \$500|milonga\ pass\ benefit\ on\ fridays|milonga\ pass\ benefits\ on\ fridays|milonga\ pass\ benefit\ on\ weekends|milonga\ pass\ benefits\ on\ weekends|milonga\ pass\ benefit\ every\ friday|milonga\ pass\ benefit\ each\ friday|milonga\ pass\ benefit\ for\ athletes|milonga\ pass\ benefits\ for\ athletes|milonga\ pass\ benefit\ for\ players|milonga\ pass\ benefits\ for\ players|milonga\ pass\ benefit\ for\ coaches|milonga\ pass\ benefits\ for\ coaches|milonga\ pass\ benefit\ for\ referees|milonga\ pass\ benefits\ for\ referees|milonga\ pass\ benefit\ for\ spectators|milonga\ pass\ benefits\ for\ spectators|milonga\ pass\ benefit\ for\ fans|milonga\ pass\ benefits\ for\ fans|milonga\ pass\ benefit\ for\ supporters|milonga\ pass\ benefits\ for\ supporters|milonga\ pass\ benefit\ field|milonga\ pass\ benefits\ field|milonga\ pass\ benefit\ court|milonga\ pass\ benefits\ court|milonga\ pass\ benefit\ pitch|milonga\ pass\ benefits\ pitch|milonga\ pass\ benefit\ rink|milonga\ pass\ benefits\ rink|milonga\ pass\ benefit\ pool|milonga\ pass\ benefits\ pool|milonga\ pass\ benefit\ track|milonga\ pass\ benefits\ track|milonga\ pass\ benefit\ trail|milonga\ pass\ benefits\ trail|milonga\ pass\ benefit\ beach|milonga\ pass\ benefits\ beach|milonga\ pass\ benefit\ \$5500|milonga\ pass\ benefits\ \$5500|milonga\ pass\ benefit\ worth\ \$5500|milonga\ pass\ benefits\ worth\ \$5500|milonga\ pass\ benefit\ up\ to\ \$5500|milonga\ pass\ benefits\ up\ to\ \$5500|milonga\ pass\ benefit\ \$1025|milonga\ pass\ benefits\ \$1025|milonga\ pass\ benefit\ \$1075|milonga\ pass\ benefits\ \$1075|milonga\ pass\ benefit\ each\ season|milonga\ pass\ benefits\ each\ season|milonga\ pass\ benefit\ per\ season|milonga\ pass\ benefits\ per\ season|milonga\ pass\ benefit\ every\ term|milonga\ pass\ benefits\ every\ term|milonga\ pass\ benefit\ each\ term|milonga\ pass\ benefits\ each\ term|milonga\ pass\ benefit\ per\ term|milonga\ pass\ benefits\ per\ term|join\ milonga\ pass\ benefit|join\ milonga\ pass\ benefits|try\ milonga\ pass\ benefit|try\ milonga\ pass\ benefits|book\ milonga\ pass\ benefit|book\ milonga\ pass\ benefits|reserve\ milonga\ pass\ benefit|reserve\ milonga\ pass\ benefits|schedule\ milonga\ pass\ benefit|schedule\ milonga\ pass\ benefits|attend\ milonga\ pass\ benefit|attend\ milonga\ pass\ benefits|milonga\ pass\ benefit\ \&\ prizes|milonga\ pass\ benefits\ \&\ prizes|milonga\ pass\ benefit\ \+\ prizes|milonga\ pass\ benefits\ \+\ prizes|milonga\ pass\ benefit\ \&\ gifts|milonga\ pass\ benefits\ \&\ gifts|milonga\ pass\ benefit\ \+\ gifts|milonga\ pass\ benefits\ \+\ gifts|milonga\ pass\ benefit\ \&\ treats|milonga\ pass\ benefits\ \&\ treats|milonga\ pass\ benefit\ \+\ treats|milonga\ pass\ benefits\ \+\ treats|〔milonga\ pass\ benefit〕|〔milonga\ pass\ benefits〕|『milonga\ pass\ benefit』|『milonga\ pass\ benefits』|milonga\ pass\ benefit_|milonga\ pass\ benefits_|milonga\ pass\ benefit>|milonga\ pass\ benefits>|our\ weekly\ milonga\ pass\ benefit|our\ weekly\ milonga\ pass\ benefits|our\ monthly\ milonga\ pass\ benefit|our\ monthly\ milonga\ pass\ benefits|milonga\ pass\ benefits\ of\ \$75|weekly\ milonga\ pass\ benefits\ package|milonga\ pass\ benefit\ for\ casual\ staff|milonga\ pass\ benefits\ for\ casual\ staff|milonga\ pass\ benefit\ for\ agency\ staff|milonga\ pass\ benefits\ for\ agency\ staff|milonga\ pass\ benefit\ for\ associates|milonga\ pass\ benefits\ for\ associates|milonga\ pass\ benefit\ for\ consultants|milonga\ pass\ benefits\ for\ consultants|milonga\ pass\ benefit\ for\ bar\ staff|milonga\ pass\ benefits\ for\ bar\ staff|milonga\ pass\ benefit\ for\ leadership|milonga\ pass\ benefits\ for\ leadership|milonga\ pass\ benefit\ for\ supervisors|milonga\ pass\ benefits\ for\ supervisors|milonga\ pass\ benefit\ of\ 200\ dollars|milonga\ pass\ benefits\ of\ 200\ dollars|milonga\ pass\ benefit\ for\ employees\ only|milonga\ pass\ benefits\ for\ employees\ only|milonga\ pass\ benefit\ up\ to\ \$50|milonga\ pass\ benefits\ up\ to\ \$50|milonga\ pass\ benefit\ \$50|milonga\ pass\ benefits\ \$50|milonga\ pass\ benefit\ \-\ free|milonga\ pass\ benefits\ \-\ free|milonga\ pass\ benefit\ starting\ now|milonga\ pass\ benefits\ starting\ now|unlimited\ milonga\ pass\ benefit|unlimited\ milonga\ pass\ benefits|unlimited\ milonga\ pass\ benefit\ program|full\ milonga\ pass\ benefit|full\ milonga\ pass\ benefits|full\ milonga\ pass\ benefit\ program|comprehensive\ milonga\ pass\ benefit|comprehensive\ milonga\ pass\ benefits|comprehensive\ milonga\ pass\ benefit\ program|onsite\ milonga\ pass\ benefit|onsite\ milonga\ pass\ benefits|onsite\ milonga\ pass\ benefit\ program|on\-site\ milonga\ pass\ benefit|on\-site\ milonga\ pass\ benefits|on\-site\ milonga\ pass\ benefit\ program|milonga\ pass\ benefit\ programme|milonga\ pass\ benefits\ programme|milonga\ pass\ benefit\ programmes|milonga\ pass\ benefit\ \(annual\)|milonga\ pass\ benefits\ \(annual\)|milonga\ pass\ benefit\ covered|milonga\ pass\ benefits\ covered|milonga\ pass\ benefit\ upon\ joining|milonga\ pass\ benefits\ upon\ joining|milonga\ pass\ benefit\ on\ joining|milonga\ pass\ benefit\ when\ you\ join|milonga\ pass\ benefit\ program:|milonga\ pass\ benefit\ program\?|milonga\ pass\ benefits\ program:|\*\*milonga\ pass\ benefit\ program\*\*|\*milonga\ pass\ benefit\ program\*|milonga\ pass\ benefit\ deals|milonga\ pass\ benefit\ offers|milonga\ pass\ benefits\ deals|milonga\ pass\ benefits\ offers|milonga\ pass\ benefit\ included\?|milonga\ pass\ benefits\ included\?|milonga\ passes\ benefit|milonga\ passes\ benefits|milonga\ pass\ benefit\ guaranteed|milonga\ pass\ benefits\ guaranteed|milonga\ pass\ benefit\ on\ us|milonga\ pass\ benefits\ on\ us|milonga\ pass\ benefit\ too|milonga\ pass\ benefits\ too|milonga\ pass\ benefit\ in\ pay|milonga\ pass\ benefits\ in\ pay|milonga\ pass\ benefit\ \(level\ 2\)|milonga\ pass\ benefits\ \(level\ 2\)|milonga\ pass\ benefit\ level\ 2|milonga\ pass\ benefits\ level\ 2|milonga\ pass\ benefit\ \(level\ 3\)|milonga\ pass\ benefit\ level\ 3|milonga\ pass\ benefit\ \(optional\)|milonga\ pass\ benefits\ \(optional\)|milonga\ pass\ benefit\ \(voluntary\)|milonga\ pass\ benefits\ \(voluntary\)|milonga\ pass\ benefit\ \(elective\)|milonga\ pass\ benefits\ \(elective\)|milonga\ pass\ benefit\ \(extra\)|milonga\ pass\ benefits\ \(extra\)|milonga\ pass\ benefit\ \(bonus\)|milonga\ pass\ benefits\ \(bonus\)|milonga\ pass\ benefit\ \(additional\)|milonga\ pass\ benefits\ \(additional\)|milonga\ pass\ benefit\ \(available\)|milonga\ pass\ benefits\ \(available\)|milonga\ pass\ benefit\ \(offered\)|milonga\ pass\ benefits\ \(offered\)|milonga\ pass\ benefit\ \(provided\)|milonga\ pass\ benefits\ \(provided\)|milonga\ pass\ benefit\ \(complimentary\)|milonga\ pass\ benefits\ \(complimentary\)|milonga\ pass\ benefit\ \(free\ of\ charge\)|milonga\ pass\ benefits\ \(free\ of\ charge\)|milonga\ pass\ benefit\ \(at\ no\ cost\)|milonga\ pass\ benefits\ \(at\ no\ cost\)|milonga\ pass\ benefit\ \(where\ applicable\)|milonga\ pass\ benefits\ \(where\ applicable\)|milonga\ pass\ benefit\ \(subject\ to\ availability\)|milonga\ pass\ benefits\ \(subject\ to\ availability\)|milonga\ pass\ benefit\ \(terms\ apply\)|milonga\ pass\ benefits\ \(terms\ apply\)|milonga\ pass\ benefit\ optional|milonga\ pass\ benefits\ optional|optional\ milonga\ pass\ benefit|optional\ milonga\ pass\ benefits|milonga\ pass\ optional\ benefit|milonga\ pass\ optional\ benefits|milonga\ pass\ benefit\ as\ an\ extra|milonga\ pass\ benefits\ as\ an\ extra|milonga\ pass\ benefit\ as\ a\ bonus|milonga\ pass\ benefits\ as\ a\ bonus|milonga\ pass\ benefit\ where\ applicable|milonga\ pass\ benefits\ where\ applicable|milonga\ pass\ benefit\ subject\ to\ availability|milonga\ pass\ benefits\ subject\ to\ availability|milonga\ pass\ benefit\ terms\ apply|milonga\ pass\ benefits\ terms\ apply|milonga\ pass\ benefit\ at\ no\ extra\ cost|milonga\ pass\ benefits\ at\ no\ extra\ cost|milonga\ pass\ benefit\ free\ of\ charge|milonga\ pass\ benefits\ free\ of\ charge|milonga\ pass\ benefit\ at\ no\ charge|milonga\ pass\ benefits\ at\ no\ charge|milonga\ pass\ benefit\ as\ part\ of\ compensation|milonga\ pass\ benefits\ as\ part\ of\ compensation|milonga\ pass\ benefit\ available\ now|milonga\ pass\ benefits\ available\ now|milonga\ pass\ benefit\ to\ employees|milonga\ pass\ benefits\ to\ employees|milonga\ pass\ benefit\ offering|milonga\ pass\ benefits\ offering|milonga\ pass\ benefit\ as\ well|milonga\ pass\ benefits\ as\ well|milonga\ pass\ benefit\ daily|milonga\ pass\ benefits\ daily|milonga\ pass\ benefit\ at\ work|milonga\ pass\ benefits\ at\ work|milonga\ pass\ benefit\ on\ site|milonga\ pass\ benefits\ on\ site|milonga\ pass\ benefit\ program\ at\ work|milonga\ pass\ benefit\ program\ on\ site|milonga\ pass\ benefit—included|milonga\ pass\ benefits—included|milonga\ pass\ benefit\ \&\ program|milonga\ pass\ benefits\ \&\ program|milonga\ pass\ benefit\ \(no\ cost\)|milonga\ pass\ benefits\ \(no\ cost\)|milonga\ pass\ benefit\ for\ the\ season|milonga\ pass\ benefits\ for\ the\ season|milonga\ pass\ benefit\ annual|milonga\ pass\ benefits\ annual|eligible\ for\ milonga\ pass\ benefit|eligible\ for\ milonga\ pass\ benefits|milonga\ pass\ benefit\ eligible|milonga\ pass\ benefits\ eligible|free\ milonga\ pass\ benefit\ \(optional\)|free\ milonga\ pass\ benefits\ \(optional\)|milonga\ pass\ benefit\ \(perk\)|milonga\ pass\ benefits\ \(perk\)|milonga\ pass\ benefit\ \(yearly\)|milonga\ pass\ benefits\ \(yearly\)|milonga\ pass\ benefit\ \(seasonal\)|milonga\ pass\ benefits\ \(seasonal\)|milonga\ pass\ benefit\ \(unlimited\)|milonga\ pass\ benefits\ \(unlimited\)|milonga\ pass\ benefit\ \(for\ all\)|milonga\ pass\ benefits\ \(for\ all\)|milonga\ pass\ benefit\ \(season\)|milonga\ pass\ benefits\ \(season\)|milonga\ pass\ benefit\ for\ cousin|milonga\ pass\ benefits\ for\ cousin|milonga\ pass\ benefit\ for\ son|milonga\ pass\ benefits\ for\ son|milonga\ pass\ benefit\ for\ daughter|milonga\ pass\ benefits\ for\ daughter|milonga\ pass\ benefit\ for\ brother|milonga\ pass\ benefits\ for\ brother|milonga\ pass\ benefit\ for\ sister|milonga\ pass\ benefits\ for\ sister|milonga\ pass\ benefit\ for\ husband|milonga\ pass\ benefits\ for\ husband|milonga\ pass\ benefit\ for\ wife|milonga\ pass\ benefits\ for\ wife|milonga\ pass\ benefit\ for\ niece|milonga\ pass\ benefits\ for\ niece|milonga\ pass\ benefit\ for\ nephew|milonga\ pass\ benefits\ for\ nephew|milonga\ pass\ benefit\ for\ uncle|milonga\ pass\ benefits\ for\ uncle|milonga\ pass\ benefit\ for\ aunt|milonga\ pass\ benefits\ for\ aunt|milonga\ pass\ benefit\ for\ grandchild|milonga\ pass\ benefits\ for\ grandchild|milonga\ pass\ benefit\ for\ sibling|milonga\ pass\ benefits\ for\ sibling|milonga\ pass\ benefit\ for\ parent|milonga\ pass\ benefits\ for\ parent|milonga\ pass\ benefit\ for\ mother|milonga\ pass\ benefits\ for\ mother|milonga\ pass\ benefit\ for\ father|milonga\ pass\ benefits\ for\ father|milonga\ pass\ benefit\ for\ child|milonga\ pass\ benefits\ for\ child|milonga\ pass\ benefit\ for\ spouse|milonga\ pass\ benefits\ for\ spouse|milonga\ pass\ benefit\ for\ partner|milonga\ pass\ benefits\ for\ partner|milonga\ pass\ benefit\ for\ dependent|milonga\ pass\ benefits\ for\ dependent|milonga\ pass\ benefit\ for\ retiree|milonga\ pass\ benefits\ for\ retiree|milonga\ pass\ benefit\ for\ veteran|milonga\ pass\ benefits\ for\ veteran|milonga\ pass\ benefit\ for\ senior|milonga\ pass\ benefits\ for\ senior|milonga\ pass\ benefit\ for\ grandparent|milonga\ pass\ benefits\ for\ grandparent|milonga\ pass\ benefit\ for\ toddler|milonga\ pass\ benefits\ for\ toddler|milonga\ pass\ benefit\ for\ infant|milonga\ pass\ benefits\ for\ infant|milonga\ pass\ benefit\ for\ baby|milonga\ pass\ benefits\ for\ baby|milonga\ pass\ benefit\ for\ teen|milonga\ pass\ benefits\ for\ teen|milonga\ pass\ benefit\ for\ teenager|milonga\ pass\ benefits\ for\ teenager|milonga\ pass\ benefit\ for\ adult|milonga\ pass\ benefits\ for\ adult|milonga\ pass\ benefit\ for\ woman|milonga\ pass\ benefits\ for\ woman|milonga\ pass\ benefit\ for\ man|milonga\ pass\ benefits\ for\ man|milonga\ pass\ benefit\ for\ girl|milonga\ pass\ benefits\ for\ girl|milonga\ pass\ benefit\ for\ boy|milonga\ pass\ benefits\ for\ boy|milonga\ pass\ benefit\ for\ your\ family|milonga\ pass\ benefits\ for\ your\ family|milonga\ pass\ benefit\ for\ family|milonga\ pass\ benefits\ for\ family|milonga\ pass\ benefit\ for\ your\ friends|milonga\ pass\ benefits\ for\ your\ friends|milonga\ pass\ benefit\ program\ included|milonga\ pass\ benefits\ program\ included|milonga\ pass\ benefit\ package\ included|milonga\ pass\ benefits\ package\ included|milonga\ pass\ benefit\ plan\ included|milonga\ pass\ benefits\ plan\ included|milonga\ pass\ benefit\ for\ coworkers|milonga\ pass\ benefits\ for\ coworkers|milonga\ pass\ benefit\ for\ co\-workers|milonga\ pass\ benefits\ for\ co\-workers|milonga\ pass\ benefit\ for\ coworker|milonga\ pass\ benefits\ for\ coworker|milonga\ pass\ benefit\ tomorrow|milonga\ pass\ benefits\ tomorrow|milonga\ pass\ benefit\ forever|milonga\ pass\ benefits\ forever|milonga\ pass\ benefit\ plus|milonga\ pass\ benefits\ plus|milonga\ pass\ benefit\ tonight|milonga\ pass\ benefits\ tonight|milonga\ pass\ benefit\ always|milonga\ pass\ benefits\ always|milonga\ pass\ benefit\ gym|milonga\ pass\ benefits\ gym|milonga\ pass\ benefit\ \(gym\)|milonga\ pass\ benefits\ \(gym\)|milonga\ pass\ benefit\ for\ friend|milonga\ pass\ benefits\ for\ friend|milonga\ pass\ benefit\ for\ friends|milonga\ pass\ benefits\ for\ friends|milonga\ pass\ benefit\ for\ grandma|milonga\ pass\ benefits\ for\ grandma|milonga\ pass\ benefit\ for\ grandpa|milonga\ pass\ benefits\ for\ grandpa|milonga\ pass\ benefit\ for\ roommate|milonga\ pass\ benefits\ for\ roommate|milonga\ pass\ benefit\ for\ boyfriend|milonga\ pass\ benefits\ for\ boyfriend|milonga\ pass\ benefit\ for\ girlfriend|milonga\ pass\ benefits\ for\ girlfriend|milonga\ pass\ benefit\ of\ \$650|milonga\ pass\ benefits\ of\ \$650|milonga\ pass\ benefit\ worth\ \$650|milonga\ pass\ benefits\ worth\ \$650|milonga\ pass\ benefit\ up\ to\ \$650|milonga\ pass\ benefits\ up\ to\ \$650|milonga\ pass\ benefit\ \$650|milonga\ pass\ benefits\ \$650|milonga\ pass\ benefit\ of\ \$750|milonga\ pass\ benefits\ of\ \$750|milonga\ pass\ benefit\ worth\ \$750|milonga\ pass\ benefits\ worth\ \$750|milonga\ pass\ benefit\ up\ to\ \$750|milonga\ pass\ benefits\ up\ to\ \$750|milonga\ pass\ benefit\ \$750|milonga\ pass\ benefits\ \$750|milonga\ pass\ benefit\ of\ \$850|milonga\ pass\ benefits\ of\ \$850|milonga\ pass\ benefit\ worth\ \$850|milonga\ pass\ benefits\ worth\ \$850|milonga\ pass\ benefit\ up\ to\ \$850|milonga\ pass\ benefits\ up\ to\ \$850|milonga\ pass\ benefit\ \$850|milonga\ pass\ benefits\ \$850|milonga\ pass\ benefit\ \(pool\)|milonga\ pass\ benefits\ \(pool\)|milonga\ pass\ benefit\ \(court\)|milonga\ pass\ benefits\ \(court\)|milonga\ pass\ benefit\ \(field\)|milonga\ pass\ benefits\ \(field\)|milonga\ pass\ benefit\ \(track\)|milonga\ pass\ benefits\ \(track\)|milonga\ pass\ benefit\ \(rink\)|milonga\ pass\ benefits\ \(rink\)|milonga\ pass\ benefit\ \(studio\)|milonga\ pass\ benefits\ \(studio\)|milonga\ pass\ benefit"|milonga\ pass\ benefits"|milonga\ pass\ benefit'|milonga\ pass\ benefits'|milonga\ pass\ benefit\]|milonga\ pass\ benefits\]|milonga\ pass\ benefit\}|milonga\ pass\ benefits\}|milonga\ pass\ benefit”|milonga\ pass\ benefits”|milonga\ pass\ benefit’|milonga\ pass\ benefits’|milonga\ pass\ benefit»|milonga\ pass\ benefits»|employer\ milonga\ pass\ benefit|employer\ milonga\ pass\ benefits|milonga\ pass\ benefit\ paid|milonga\ pass\ benefits\ paid|milonga\ pass\ benefit\ quarterly|milonga\ pass\ benefits\ quarterly|milonga\ pass\ benefit\ 2x\ a\ month|milonga\ pass\ benefits\ 2x\ a\ month|milonga\ pass\ benefit\ 2x\ per\ month|milonga\ pass\ benefits\ 2x\ per\ month|milonga\ pass\ benefit\ 2x\ monthly|milonga\ pass\ benefits\ 2x\ monthly|\-\ milonga\ pass\ benefit|\-\ milonga\ pass\ benefits|•\ milonga\ pass\ benefit|•\ milonga\ pass\ benefits|·\ milonga\ pass\ benefit|·\ milonga\ pass\ benefits|milonga\ pass\ benefit\ —|milonga\ pass\ benefits\ —|milonga\ pass\ benefit\ •|milonga\ pass\ benefits\ •|milonga\ pass\ benefit\ \(sauna\)|milonga\ pass\ benefits\ \(sauna\)|milonga\ pass\ benefit\ \(spa\)|milonga\ pass\ benefits\ \(spa\)|milonga\ pass\ benefit\ sauna|milonga\ pass\ benefits\ sauna|milonga\ pass\ benefit\ spa|milonga\ pass\ benefits\ spa|milonga\ pass\ benefit\ for\ pets|milonga\ pass\ benefits\ for\ pets|milonga\ pass\ benefit\ for\ pet|milonga\ pass\ benefits\ for\ pet|milonga\ pass\ benefit\ plus\ perks|milonga\ pass\ benefits\ plus\ perks|milonga\ pass\ benefit\ plus\ benefits|milonga\ pass\ benefits\ plus\ benefits|milonga\ pass\ benefit\ plus\ extras|milonga\ pass\ benefits\ plus\ extras|milonga\ pass\ benefit\ plus\ rewards|milonga\ pass\ benefits\ plus\ rewards|milonga\ pass\ benefit\ plus\ bonuses|milonga\ pass\ benefits\ plus\ bonuses|milonga\ pass\ benefit\ of\ \$450|milonga\ pass\ benefits\ of\ \$450|milonga\ pass\ benefit\ worth\ \$450|milonga\ pass\ benefits\ worth\ \$450|milonga\ pass\ benefit\ up\ to\ \$450|milonga\ pass\ benefits\ up\ to\ \$450|milonga\ pass\ benefit\ \$450|milonga\ pass\ benefits\ \$450|milonga\ pass\ benefit\ of\ \$550|milonga\ pass\ benefits\ of\ \$550|milonga\ pass\ benefit\ worth\ \$550|milonga\ pass\ benefits\ worth\ \$550|milonga\ pass\ benefit\ up\ to\ \$550|milonga\ pass\ benefits\ up\ to\ \$550|milonga\ pass\ benefit\ \$550|milonga\ pass\ benefits\ \$550|milonga\ pass\ benefit\ of\ \$350|milonga\ pass\ benefits\ of\ \$350|milonga\ pass\ benefit\ worth\ \$350|milonga\ pass\ benefits\ worth\ \$350|milonga\ pass\ benefit\ up\ to\ \$350|milonga\ pass\ benefits\ up\ to\ \$350|milonga\ pass\ benefit\ \$350|milonga\ pass\ benefits\ \$350|\$350\ milonga\ pass\ benefit|\$350\ milonga\ pass\ benefits|up\ to\ \$350\ milonga\ pass\ benefit|up\ to\ \$350\ milonga\ pass\ benefits|milonga\ pass\ benefit\ of\ \$1050|milonga\ pass\ benefits\ of\ \$1050|milonga\ pass\ benefit\ worth\ \$1050|milonga\ pass\ benefits\ worth\ \$1050|milonga\ pass\ benefit\ up\ to\ \$1050|milonga\ pass\ benefits\ up\ to\ \$1050|milonga\ pass\ benefit\ \$1050|milonga\ pass\ benefits\ \$1050|\$1050\ milonga\ pass\ benefit|\$1050\ milonga\ pass\ benefits|up\ to\ \$1050\ milonga\ pass\ benefit|up\ to\ \$1050\ milonga\ pass\ benefits|milonga\ pass\ benefit\ for\ dogs|milonga\ pass\ benefits\ for\ dogs|milonga\ pass\ benefit\ for\ cats|milonga\ pass\ benefits\ for\ cats|milonga\ pass\ benefit\ for\ pet\ owners|milonga\ pass\ benefits\ for\ pet\ owners|milonga\ pass\ benefit\ \(dogs\)|milonga\ pass\ benefits\ \(dogs\)|milonga\ pass\ benefit\ \(cats\)|milonga\ pass\ benefits\ \(cats\)|milonga\ pass\ benefit\ 3x\ a\ month|milonga\ pass\ benefits\ 3x\ a\ month|milonga\ pass\ benefit\ 3x\ per\ month|milonga\ pass\ benefits\ 3x\ per\ month|milonga\ pass\ benefit\ 3x\ monthly|milonga\ pass\ benefits\ 3x\ monthly|milonga\ pass\ benefit\ twice\ per\ month|milonga\ pass\ benefits\ twice\ per\ month|milonga\ pass\ benefit\ once\ per\ month|milonga\ pass\ benefits\ once\ per\ month|milonga\ pass\ benefit\ for\ teams|milonga\ pass\ benefits\ for\ teams|milonga\ pass\ benefit\ for\ the\ teams|milonga\ pass\ benefits\ for\ the\ teams|milonga\ pass\ benefit\ payment|milonga\ pass\ benefits\ payment|milonga\ pass\ benefit\ payments|milonga\ pass\ benefits\ payments|milonga\ pass\ benefit\ contribution|milonga\ pass\ benefits\ contribution|milonga\ pass\ benefit\ contributions|milonga\ pass\ benefits\ contributions|milonga\ pass\ benefit\ program\ \$400|milonga\ pass\ benefits\ program\ \$400|milonga\ pass\ benefit\ package\ \$400|milonga\ pass\ benefits\ package\ \$400|milonga\ pass\ benefit\ plan\ \$400|milonga\ pass\ benefits\ plan\ \$400|milonga\ pass\ benefit\ program\ worth\ \$400|milonga\ pass\ benefits\ program\ worth\ \$400|milonga\ pass\ benefit\ package\ worth\ \$400|milonga\ pass\ benefits\ package\ worth\ \$400|free\ milonga\ pass\ benefit\ \$400|free\ milonga\ pass\ benefits\ \$400|milonga\ pass\ benefit\ for\ staff\?|milonga\ pass\ benefits\ for\ staff\?|milonga\ pass\ benefit\ for\ employees\?|milonga\ pass\ benefits\ for\ employees\?|milonga\ pass\ benefit\ for\ staff:|milonga\ pass\ benefits\ for\ staff:|milonga\ pass\ benefit\ for\ employees:|milonga\ pass\ benefits\ for\ employees:|milonga\ pass\ benefit\ for\ team\?|milonga\ pass\ benefits\ for\ team\?|milonga\ pass\ benefit\ for\ teams\?|milonga\ pass\ benefits\ for\ teams\?|milonga\ pass\ benefits\ for\ directors|milonga\ pass\ benefits\ on\ joining|the\ milonga\ pass\ benefits\ for\ employees|milonga\ pass\ benefits\ package\ provided|milonga\ pass\ benefits\ for\ gig\ workers|milonga\ pass\ benefits\ worth\ \$200|milonga\ pass\ benefits\ program\ on\ site|milonga\ pass\ benefit\ \$250|milonga\ pass\ benefit\ for\ ferrets|milonga\ pass\ benefits\ for\ ferrets|milonga\ pass\ benefit\ administration|milonga\ pass\ benefits\ administration|milonga\ pass\ benefit\ provided\ monthly|milonga\ pass\ benefits\ provided\ monthly|milonga\ pass\ benefits\ for\ nurses|milonga\ pass\ benefits\ for\ drivers|milonga\ pass\ benefit\ for\ all\ nurses|milonga\ pass\ benefits\ for\ all\ nurses|milonga\ pass\ benefit\ of\ \$12345|milonga\ pass\ benefits\ of\ \$12345|milonga\ pass\ benefit\ worth\ \$12345|milonga\ pass\ benefits\ worth\ \$12345|milonga\ pass\ benefit\ up\ to\ \$12345|milonga\ pass\ benefits\ up\ to\ \$12345|milonga\ pass\ benefit\ \$12345|milonga\ pass\ benefits\ \$12345|\$12345\ milonga\ pass\ benefit|\$12345\ milonga\ pass\ benefits|up\ to\ \$12345\ milonga\ pass\ benefit|up\ to\ \$12345\ milonga\ pass\ benefits|a\ milonga\-pass\-benefits|a\ milonga\-pass\-benefit\ program|a\ milonga\-pass\-benefits\ program|a\ milonga\-pass\-benefit\ plan|a\ milonga\-pass\-benefits\ plan|a\ milonga\-pass\-benefit\ package|a\ milonga\-pass\-benefits\ package|the\ milonga\-pass\-benefit\ program|the\ milonga\-pass\-benefits\ program|the\ milonga\-pass\-benefit\ plan|the\ milonga\-pass\-benefits\ plan|the\ milonga\-pass\-benefit\ package|the\ milonga\-pass\-benefits\ package|complimentary\ milonga\ pass\ benefit\ for\ volunteers|complimentary\ milonga\ pass\ benefits\ for\ volunteers|complimentary\ milonga\ pass\ benefit\ for\ dependents|complimentary\ milonga\ pass\ benefits\ for\ dependents|complimentary\ milonga\ pass\ benefit\ for\ staff|complimentary\ milonga\ pass\ benefits\ for\ staff|complimentary\ milonga\ pass\ benefit\ for\ employees|complimentary\ milonga\ pass\ benefits\ for\ employees|complimentary\ milonga\-pass\-benefit|complimentary\ milonga\-pass\-benefits|yearly\ milonga\ pass\ benefit\ for\ volunteers|yearly\ milonga\ pass\ benefits\ for\ volunteers|yearly\ milonga\ pass\ benefit\ for\ dependents|yearly\ milonga\ pass\ benefits\ for\ dependents|yearly\ milonga\ pass\ benefit\ for\ staff|yearly\ milonga\ pass\ benefits\ for\ staff|yearly\ milonga\ pass\ benefit\ for\ employees|yearly\ milonga\ pass\ benefits\ for\ employees|yearly\ milonga\-pass\-benefit|yearly\ milonga\-pass\-benefits|milonga\ pass\ benefit\ for\ all\ volunteers|milonga\ pass\ benefits\ for\ all\ volunteers|milonga\ pass\ benefit\ for\ all\ dependents|milonga\ pass\ benefits\ for\ all\ dependents|milonga\ pass\ benefit\ program\ for\ volunteers|milonga\ pass\ benefits\ program\ for\ volunteers|milonga\ pass\ benefit\ program\ for\ dependents|milonga\ pass\ benefits\ program\ for\ dependents|milonga\ pass\ benefit\ plan\ for\ volunteers|milonga\ pass\ benefits\ plan\ for\ volunteers|milonga\ pass\ benefit\ plan\ for\ dependents|milonga\ pass\ benefits\ plan\ for\ dependents|the\ milonga\ pass\-benefit|free\ milonga\-pass\-benefit|free\ milonga\-pass\-benefits|monthly\ milonga\-pass\-benefit|monthly\ milonga\-pass\-benefits|our\ milonga\-pass\-benefit|our\ milonga\-pass\-benefits|your\ milonga\-pass\-benefit|your\ milonga\-pass\-benefits|with\ milonga\-pass\-benefit|with\ milonga\-pass\-benefits|includes\ milonga\-pass\-benefit|includes\ milonga\-pass\-benefits|includes\ a\ milonga\-pass\-benefit|includes\ a\ milonga\-pass\-benefits|includes\ the\ milonga\-pass\-benefit|includes\ the\ milonga\-pass\-benefits|with\ a\ milonga\-pass\-benefit|with\ a\ milonga\-pass\-benefits|with\ the\ milonga\-pass\-benefit|with\ the\ milonga\-pass\-benefits|free\ milonga\ pass\-benefit|free\ milonga\ pass\-benefits|monthly\ milonga\ pass\-benefit|monthly\ milonga\ pass\-benefits|our\ milonga\ pass\-benefit|our\ milonga\ pass\-benefits|milonga\-pass\-benefit\ program|milonga\-pass\-benefits\ program|free\ milonga\-pass\-benefit\ program|monthly\ milonga\-pass\-benefit\ program|milonga\-pass\-benefit\ plan|milonga\-pass\-benefits\ plan|free\ milonga\-pass\-benefit\ plan|monthly\ milonga\-pass\-benefit\ plan|milonga\-pass\-benefit\ package|milonga\-pass\-benefits\ package|free\ milonga\-pass\-benefit\ package|monthly\ milonga\-pass\-benefit\ package|\(milonga\-pass\-benefit\)|\(milonga\-pass\-benefits\)|\(milonga\ pass\ benefits\)|\(milonga\-pass\ benefit\)|\(milonga\-pass\ benefits\)|milonga\-pass\-benefit\.\.\.|milonga\-pass\-benefits\.\.\.|excellent\ milonga\ pass\ benefit|excellent\ milonga\ pass\ benefits|excellent\ milonga\-pass\-benefit|excellent\ milonga\-pass\-benefits|generous\ milonga\-pass\-benefit|generous\ milonga\-pass\-benefits|a\ generous\ milonga\ pass\ benefit|a\ generous\ milonga\ pass\ benefits|a\ generous\ milonga\-pass\-benefit|a\ generous\ milonga\-pass\-benefits|the\ generous\ milonga\ pass\ benefit|the\ generous\ milonga\ pass\ benefits|the\ generous\ milonga\-pass\-benefit|the\ generous\ milonga\-pass\-benefits|great\ milonga\-pass\-benefit|great\ milonga\-pass\-benefits|fantastic\ milonga\ pass\ benefit|fantastic\ milonga\ pass\ benefits|fantastic\ milonga\-pass\-benefit|fantastic\ milonga\-pass\-benefits|amazing\ milonga\-pass\-benefit|amazing\ milonga\-pass\-benefits|superb\ milonga\ pass\ benefit|superb\ milonga\ pass\ benefits|superb\ milonga\-pass\-benefit|superb\ milonga\-pass\-benefits|outstanding\ milonga\-pass\-benefit|outstanding\ milonga\-pass\-benefits|incredible\ milonga\ pass\ benefit|incredible\ milonga\ pass\ benefits|incredible\ milonga\-pass\-benefit|incredible\ milonga\-pass\-benefits|milonga\ pass\ benefit\ provided\ to\ staff|milonga\ pass\ benefits\ provided\ to\ staff|milonga\ pass\ benefit\ provided\ to\ employees|milonga\ pass\ benefits\ provided\ to\ employees|milonga\ pass\ benefit\ provided\ to\ all\ staff|milonga\ pass\ benefits\ provided\ to\ all\ staff|milonga\ pass\ benefit\ provided\ to\ all\ employees|milonga\ pass\ benefits\ provided\ to\ all\ employees|milonga\ pass\ benefit\ on\ offer|milonga\ pass\ benefits\ on\ offer|milonga\ pass\ benefit\ after\ 30\ days|milonga\ pass\ benefits\ after\ 30\ days|milonga\ pass\ benefit\ after\ 60\ days|milonga\ pass\ benefits\ after\ 60\ days|milonga\ pass\ benefit\ after\ 90\ days|milonga\ pass\ benefits\ after\ 90\ days|milonga\ pass\ benefit\ after\ 3\ months|milonga\ pass\ benefits\ after\ 3\ months|milonga\ pass\ benefit\ after\ six\ months|milonga\ pass\ benefits\ after\ six\ months|milonga\ pass\ benefits\ worth\ \$500|milonga\ pass\ benefits\ worth\ \$100|milonga\ pass\ benefit\ valued\ at\ \$500|milonga\ pass\ benefits\ valued\ at\ \$500|milonga\ pass\ benefit\ worth\ 500|milonga\ pass\ benefits\ worth\ 500|milonga\ pass\ benefit\ worth\ 500\ dollars|milonga\ pass\ benefits\ worth\ 500\ dollars|a\ milonga\ pass\ benefit\ on\ offer|the\ milonga\ pass\ benefit\ on\ offer|milonga﻿pass﻿benefit|milonga﻿pass﻿benefits|milonga\ pass﻿benefit|milonga\ pass﻿benefits|milonga﻿pass\ benefit|plus\ a\ milonga\ pass\ benefit|plus\ a\ milonga\ pass\ benefits|plus\ a\ milonga\-pass\-benefit|plus\ a\ milonga\-pass\-benefits|also\ a\ milonga\ pass\ benefit|also\ a\ milonga\ pass\ benefits|also\ a\ milonga\-pass\-benefit|also\ a\ milonga\-pass\-benefits|plus\ the\ milonga\ pass\ benefit|plus\ the\ milonga\ pass\ benefits|plus\ the\ milonga\-pass\-benefit|plus\ the\ milonga\-pass\-benefits|also\ the\ milonga\ pass\ benefit|also\ the\ milonga\ pass\ benefits|also\ the\ milonga\-pass\-benefit|also\ the\ milonga\-pass\-benefits|plus\ milonga\-pass\-benefit|plus\ milonga\-pass\-benefits|also\ milonga\-pass\-benefit|also\ milonga\-pass\-benefits|milonga\ pass\ benefit\ worth\ up\ to\ \$500|milonga\ pass\ benefits\ worth\ up\ to\ \$500|milonga\ pass\ benefit\ worth\ up\ to\ \$100|milonga\ pass\ benefits\ worth\ up\ to\ \$100|milonga\ pass\ benefit\ worth\ up\ to\ \$250|milonga\ pass\ benefits\ worth\ up\ to\ \$250|milonga\ pass\ benefit\ worth\ up\ to\ \$1000|milonga\ pass\ benefits\ worth\ up\ to\ \$1000|milonga\ pass\ benefit\ worth\ up\ to\ 500\ dollars|milonga\ pass\ benefits\ worth\ up\ to\ 500\ dollars|milonga\ pass\ benefit\ on\ offer\ now|milonga\ pass\ benefits\ on\ offer\ now|milonga\ pass\ benefit\ after\ three\ months|milonga\ pass\ benefits\ after\ three\ months|milonga\ pass\ benefit\ after\ 6\ months|milonga\ pass\ benefits\ after\ 6\ months|milonga\ pass\ benefit\ after\ one\ year|milonga\ pass\ benefits\ after\ one\ year|milonga\ pass\ benefit\ after\ 1\ year|milonga\ pass\ benefits\ after\ 1\ year|milonga\ pass\ benefit\ after\ 12\ months|milonga\ pass\ benefits\ after\ 12\ months|milonga\ pass\ benefit\ from\ day\ 1|milonga\ pass\ benefits\ from\ day\ 1|milonga\ pass\ benefit\ starting\ day\ one|milonga\ pass\ benefits\ starting\ day\ one|milonga\ pass\ benefit\ after\ 90\ days\ of\ employment|milonga\ pass\ benefits\ after\ 90\ days\ of\ employment|milonga\ pass\ benefit\ provided\ to\ all\ team\ members|milonga\ pass\ benefits\ provided\ to\ all\ team\ members|milonga\ pass\ benefits\ for\ all\ team\ members|a\ milonga\ pass\ benefit\ worth\ \$500|the\ milonga\ pass\ benefit\ worth\ \$500|a\ milonga\ pass\ benefits\ on\ offer|the\ milonga\ pass\ benefits\ on\ offer|a\ milonga\ pass\ benefit\ on\ offer\ now|the\ milonga\ pass\ benefit\ on\ offer\ now|plus\ a\ milonga\ pass\ benefit\ program|also\ a\ milonga\ pass\ benefit\ program|milonga\ pass\ benefit\ program\ on\ offer|milonga\ pass\ benefits\ program\ on\ offer|milonga\ pass\ benefit\ perk\ on\ offer|milonga\ pass\ benefits\ perk\ on\ offer|milonga\ pass\ benefit\ etc|milonga\ pass\ benefits\ etc|milonga\ pass\ benefit\ etc\.|milonga\ pass\ benefits\ etc\.|milonga\ pass\ benefit\ provided!|milonga\ pass\ benefits\ provided!|milonga\ pass\ benefit\ as\ standard|milonga\ pass\ benefits\ as\ standard|milonga\ pass\ benefit\ included\ now|milonga\ pass\ benefits\ included\ now|milonga\ pass\ benefit\ included\ daily|milonga\ pass\ benefits\ included\ daily|milonga\ pass\ benefit\ included\ weekly|milonga\ pass\ benefits\ included\ weekly|milonga\ pass\ benefit\ included\ monthly|milonga\ pass\ benefits\ included\ monthly|milonga\ pass\ benefit\ included\ today|milonga\ pass\ benefits\ included\ today|milonga\ pass\ benefit\ provided\ now|milonga\ pass\ benefits\ provided\ now|milonga\ pass\ benefit\ provided\ daily|milonga\ pass\ benefits\ provided\ daily|milonga\ pass\ benefit\ provided\ today|milonga\ pass\ benefits\ provided\ today|a\ milonga\ pass\ benefit!|a\ milonga\ pass\ benefits!|the\ milonga\ pass\ benefit!|a\ milonga\ pass\ benefit\ included\ now|the\ milonga\ pass\ benefit\ included\ now|a\ milonga\ pass\ benefit\ etc|the\ milonga\ pass\ benefit\ etc|milonga\-pass\-benefit\ etc|milonga\-pass\-benefits\ etc|milonga\-pass\-benefit\ included\ now|milonga\-pass\-benefits\ included\ now|milonga\ pass\ benefit\ upon\ hire|milonga\ pass\ benefits\ upon\ hire|milonga\ pass\ benefit\ on\ hire|milonga\ pass\ benefits\ on\ hire|milonga\ pass\ benefit\ at\ hire|milonga\ pass\ benefits\ at\ hire|milonga\ pass\ benefit\ upon\ hiring|milonga\ pass\ benefits\ upon\ hiring|milonga\ pass\ benefit\ when\ hired|milonga\ pass\ benefits\ when\ hired|milonga\ pass\ benefit\ after\ hiring|milonga\ pass\ benefits\ after\ hiring|milonga\ pass\ benefit\ upon\ starting|milonga\ pass\ benefits\ upon\ starting|milonga\ pass\ benefit\ on\ starting|milonga\ pass\ benefits\ on\ starting|milonga\ pass\ benefit\ upon\ joining\ us|milonga\ pass\ benefits\ upon\ joining\ us|milonga\ pass\ benefit\ upon\ employment|milonga\ pass\ benefits\ upon\ employment|milonga\ pass\ benefit\ on\ employment|milonga\ pass\ benefits\ on\ employment|milonga\ pass\ benefit\ from\ hire|milonga\ pass\ benefits\ from\ hire|milonga\ pass\ benefit\ upon\ onboarding|milonga\ pass\ benefits\ upon\ onboarding|milonga\ pass\ benefit\ after\ onboarding|milonga\ pass\ benefits\ after\ onboarding|milonga\ pass\ benefit\ upon\ acceptance|milonga\ pass\ benefits\ upon\ acceptance|milonga\ pass\ benefit\ on\ acceptance|milonga\ pass\ benefits\ on\ acceptance|a\ milonga\ pass\ benefit\ upon\ hire|the\ milonga\ pass\ benefit\ upon\ hire|milonga\-pass\-benefit\ upon\ hire|milonga\-pass\-benefits\ upon\ hire|milonga\ pass\ benefit\ effective\ immediately|milonga\ pass\ benefits\ effective\ immediately|milonga\ pass\ benefit\ effective\ on\ hire|milonga\ pass\ benefits\ effective\ on\ hire|milonga\ pass\ benefit\ effective\ upon\ hire|milonga\ pass\ benefits\ effective\ upon\ hire|milonga\ pass\ benefit\ starting\ immediately|milonga\ pass\ benefits\ starting\ immediately|milonga\ pass\ benefit\ available\ immediately|milonga\ pass\ benefits\ available\ immediately|milonga\ pass\ benefit\ from\ the\ start|milonga\ pass\ benefits\ from\ the\ start|milonga\ pass\ benefit\ right\ away|milonga\ pass\ benefits\ right\ away|milonga\ pass\ benefit\ on\ day\ one|milonga\ pass\ benefits\ on\ day\ one|milonga\ pass\ benefit\ from\ your\ first\ day|milonga\ pass\ benefits\ from\ your\ first\ day|milonga\ pass\ benefit\ on\ your\ first\ day|milonga\ pass\ benefits\ on\ your\ first\ day|milonga\ pass\ benefit\ from\ your\ start\ date|milonga\ pass\ benefits\ from\ your\ start\ date|milonga\ pass\ benefit\ on\ your\ start\ date|milonga\ pass\ benefits\ on\ your\ start\ date|milonga\ pass\ benefit\ upon\ your\ start\ date|milonga\ pass\ benefits\ upon\ your\ start\ date|milonga\ pass\ benefit\ effective\ day\ one|milonga\ pass\ benefits\ effective\ day\ one|milonga\ pass\ benefit\ starting\ day\ 1|milonga\ pass\ benefits\ starting\ day\ 1|milonga\ pass\ benefit\ from\ the\ first\ day|milonga\ pass\ benefits\ from\ the\ first\ day|a\ milonga\ pass\ benefit\ effective\ immediately|the\ milonga\ pass\ benefit\ effective\ immediately|milonga\-pass\-benefit\ effective\ immediately|milonga\-pass\-benefits\ effective\ immediately|milonga\ pass\ benefit\ on\ request|milonga\ pass\ benefits\ on\ request|milonga\ pass\ benefit\ upon\ request|milonga\ pass\ benefits\ upon\ request|milonga\ pass\ benefit\ by\ request|milonga\ pass\ benefits\ by\ request|milonga\ pass\ benefit\ available\ on\ request|milonga\ pass\ benefits\ available\ on\ request|milonga\ pass\ benefit\ available\ upon\ request|milonga\ pass\ benefits\ available\ upon\ request|milonga\ pass\ benefit\ on\ demand|milonga\ pass\ benefits\ on\ demand|milonga\ pass\ benefit\ upon\ demand|milonga\ pass\ benefits\ upon\ demand|milonga\ pass\ benefit\ by\ demand|milonga\ pass\ benefits\ by\ demand|milonga\ pass\ benefit\ available\ on\ demand|milonga\ pass\ benefits\ available\ on\ demand|milonga\ pass\ benefit\ when\ requested|milonga\ pass\ benefits\ when\ requested|milonga\ pass\ benefit\ if\ requested|milonga\ pass\ benefits\ if\ requested|milonga\ pass\ benefit\ as\ requested|milonga\ pass\ benefits\ as\ requested|milonga\ pass\ benefit\ on\ application|milonga\ pass\ benefits\ on\ application|milonga\ pass\ benefit\ upon\ application|milonga\ pass\ benefits\ upon\ application|milonga\ pass\ benefit\ by\ application|milonga\ pass\ benefits\ by\ application|milonga\ pass\ benefit\ when\ you\ apply|milonga\ pass\ benefits\ when\ you\ apply|a\ milonga\ pass\ benefit\ on\ request|the\ milonga\ pass\ benefit\ on\ request|milonga\-pass\-benefit\ on\ request|milonga\-pass\-benefits\ on\ request|milonga\ pass\ benefit\ tax\-free|milonga\ pass\ benefits\ tax\-free|milonga\ pass\ benefit\ tax\ free|milonga\ pass\ benefits\ tax\ free|milonga\ pass\ benefit\ pre\-tax|milonga\ pass\ benefits\ pre\-tax|milonga\ pass\ benefit\ post\-tax|milonga\ pass\ benefits\ post\-tax|milonga\ pass\ benefit\ after\ tax|milonga\ pass\ benefits\ after\ tax|milonga\ pass\ benefit\ before\ tax|milonga\ pass\ benefits\ before\ tax|milonga\ pass\ benefit\ tax\ exempt|milonga\ pass\ benefits\ tax\ exempt|milonga\ pass\ benefit\ tax\-exempt|milonga\ pass\ benefits\ tax\-exempt|milonga\ pass\ benefit\ grossed\ up|milonga\ pass\ benefits\ grossed\ up|milonga\ pass\ benefit\ net\ of\ tax|milonga\ pass\ benefits\ net\ of\ tax|milonga\ pass\ benefit\ tax\ advantaged|milonga\ pass\ benefits\ tax\ advantaged|milonga\ pass\ benefit\ tax\-advantaged|milonga\ pass\ benefits\ tax\-advantaged|milonga\ pass\ benefit\ with\ tax\ relief|milonga\ pass\ benefits\ with\ tax\ relief|milonga\ pass\ benefit\ including\ tax\ relief|milonga\ pass\ benefits\ including\ tax\ relief|milonga\ pass\ benefit\ tax\ deductible|milonga\ pass\ benefits\ tax\ deductible|milonga\ pass\ benefit\ tax\-deductible|milonga\ pass\ benefits\ tax\-deductible|a\ milonga\ pass\ benefit\ tax\-free|the\ milonga\ pass\ benefit\ tax\-free|milonga\-pass\-benefit\ tax\-free|milonga\-pass\-benefits\ tax\-free|milonga\ pass\ benefit\ paid\ in\ cash|milonga\ pass\ benefits\ paid\ in\ cash|milonga\ pass\ benefit\ paid\ by\ card|milonga\ pass\ benefits\ paid\ by\ card|milonga\ pass\ benefit\ paid\ via\ payroll|milonga\ pass\ benefits\ paid\ via\ payroll|milonga\ pass\ benefit\ in\ cash|milonga\ pass\ benefits\ in\ cash|milonga\ pass\ benefit\ by\ cheque|milonga\ pass\ benefits\ by\ cheque|milonga\ pass\ benefit\ by\ check|milonga\ pass\ benefits\ by\ check|milonga\ pass\ benefit\ via\ bank\ transfer|milonga\ pass\ benefits\ via\ bank\ transfer|milonga\ pass\ benefit\ by\ bank\ transfer|milonga\ pass\ benefits\ by\ bank\ transfer|milonga\ pass\ benefit\ direct\ deposit|milonga\ pass\ benefits\ direct\ deposit|milonga\ pass\ benefit\ in\ advance|milonga\ pass\ benefits\ in\ advance|milonga\ pass\ benefit\ in\ arrears|milonga\ pass\ benefits\ in\ arrears|milonga\ pass\ benefit\ upfront|milonga\ pass\ benefits\ upfront|milonga\ pass\ benefit\ on\ payday|milonga\ pass\ benefits\ on\ payday|milonga\ pass\ benefit\ paid\ monthly|milonga\ pass\ benefits\ paid\ monthly|milonga\ pass\ benefit\ paid\ weekly|milonga\ pass\ benefits\ paid\ weekly|milonga\ pass\ benefit\ paid\ annually|milonga\ pass\ benefits\ paid\ annually|a\ milonga\ pass\ benefit\ paid\ in\ cash|the\ milonga\ pass\ benefit\ paid\ in\ cash|milonga\-pass\-benefit\ paid\ in\ cash|milonga\-pass\-benefits\ paid\ in\ cash|milonga\ pass\ benefit\ subject\ to\ approval|milonga\ pass\ benefits\ subject\ to\ approval|milonga\ pass\ benefit\ upon\ approval|milonga\ pass\ benefits\ upon\ approval|milonga\ pass\ benefit\ after\ approval|milonga\ pass\ benefits\ after\ approval|milonga\ pass\ benefit\ with\ manager\ approval|milonga\ pass\ benefits\ with\ manager\ approval|milonga\ pass\ benefit\ subject\ to\ eligibility|milonga\ pass\ benefits\ subject\ to\ eligibility|milonga\ pass\ benefit\ if\ eligible|milonga\ pass\ benefits\ if\ eligible|milonga\ pass\ benefit\ when\ eligible|milonga\ pass\ benefits\ when\ eligible|milonga\ pass\ benefit\ for\ eligible\ employees|milonga\ pass\ benefits\ for\ eligible\ employees|milonga\ pass\ benefit\ for\ eligible\ staff|milonga\ pass\ benefits\ for\ eligible\ staff|milonga\ pass\ benefit\ while\ supplies\ last|milonga\ pass\ benefits\ while\ supplies\ last|milonga\ pass\ benefit\ limited\ availability|milonga\ pass\ benefits\ limited\ availability|milonga\ pass\ benefit\ first\ come\ first\ served|milonga\ pass\ benefits\ first\ come\ first\ served|milonga\ pass\ benefit\ subject\ to\ change|milonga\ pass\ benefits\ subject\ to\ change|milonga\ pass\ benefit\ may\ change|milonga\ pass\ benefits\ may\ change|milonga\ pass\ benefit\ at\ company\ discretion|milonga\ pass\ benefits\ at\ company\ discretion|milonga\ pass\ benefit\ with\ approval|milonga\ pass\ benefits\ with\ approval|a\ milonga\ pass\ benefit\ subject\ to\ approval|the\ milonga\ pass\ benefit\ subject\ to\ approval|milonga\-pass\-benefit\ subject\ to\ approval|milonga\-pass\-benefits\ subject\ to\ approval|milonga\ pass\ benefit\ via\ payroll|milonga\ pass\ benefits\ via\ payroll|milonga\ pass\ benefit\ through\ payroll|milonga\ pass\ benefits\ through\ payroll|milonga\ pass\ benefit\ enrollment|milonga\ pass\ benefits\ enrollment|milonga\ pass\ benefit\ enrolment|milonga\ pass\ benefits\ enrolment|milonga\ pass\ benefit\ for\ households|milonga\ pass\ benefits\ for\ households|milonga\ pass\ benefit\ \(hybrid\)|milonga\ pass\ benefits\ \(hybrid\)|milonga\ pass\ benefits\ \(remote\)|milonga\ pass\ benefit\ \(onsite\)|milonga\ pass\ benefits\ \(onsite\)|milonga\ pass\ benefit\ payroll\ deduction|milonga\ pass\ benefits\ payroll\ deduction|competitive\ milonga\ pass\ benefit|competitive\ milonga\ pass\ benefits|a\ competitive\ milonga\ pass\ benefit|the\ competitive\ milonga\ pass\ benefit|milonga\-pass\-benefit\ via\ payroll|milonga\-pass\-benefits\ via\ payroll|milonga\-pass\-benefit\ enrollment|milonga\-pass\-benefits\ enrollment|competitive\ milonga\-pass\-benefit|competitive\ milonga\-pass\-benefits|milonga\ pass\ benefit\ via\ direct\ deposit|milonga\ pass\ benefits\ via\ direct\ deposit|milonga\ pass\ benefit\ through\ direct\ deposit|milonga\ pass\ benefits\ through\ direct\ deposit|milonga\ pass\ benefit\ upon\ enrollment|milonga\ pass\ benefits\ upon\ enrollment|milonga\ pass\ benefit\ on\ enrollment|milonga\ pass\ benefits\ on\ enrollment|milonga\ pass\ benefit\ \(full\-time\)|milonga\ pass\ benefits\ \(full\-time\)|milonga\ pass\ benefit\ \(part\-time\)|milonga\ pass\ benefits\ \(part\-time\)|an\ excellent\ milonga\ pass\ benefit|the\ excellent\ milonga\ pass\ benefit|milonga\-pass\-benefit\ via\ direct\ deposit|milonga\-pass\-benefits\ via\ direct\ deposit|milonga\-pass\-benefit\ upon\ enrollment|milonga\-pass\-benefits\ upon\ enrollment|milonga\ pass\ benefit\ for\ union\ members|milonga\ pass\ benefits\ for\ union\ members|milonga\ pass\ benefit\ for\ caregivers|milonga\ pass\ benefits\ for\ caregivers|milonga\ pass\ benefit\ for\ owners|milonga\ pass\ benefits\ for\ owners|milonga\ pass\ benefit\ for\ founders|milonga\ pass\ benefits\ for\ founders|milonga\ pass\ benefit\ for\ coordinators|milonga\ pass\ benefits\ for\ coordinators|milonga\ pass\ benefit\ for\ specialists|milonga\ pass\ benefits\ for\ specialists|milonga\ pass\ benefit\ for\ analysts|milonga\ pass\ benefits\ for\ analysts|milonga\ pass\ benefit\ for\ engineers|milonga\ pass\ benefits\ for\ engineers|milonga\ pass\ benefit\ for\ designers|milonga\ pass\ benefits\ for\ designers|milonga\ pass\ benefit\ for\ developers|milonga\ pass\ benefits\ for\ developers|milonga\ pass\ benefit\ for\ operators|milonga\ pass\ benefits\ for\ operators|milonga\ pass\ benefit\ for\ technicians|milonga\ pass\ benefits\ for\ technicians|milonga\ pass\ benefit\ for\ hourly\ workers|milonga\ pass\ benefits\ for\ hourly\ workers|milonga\ pass\ benefit\ for\ onsite\ workers|milonga\ pass\ benefits\ for\ onsite\ workers|milonga\ pass\ benefit\ is\ available|milonga\ pass\ benefit\ is\ offered|milonga\ pass\ benefits\ are\ available|milonga\ pass\ benefits\ are\ offered|comes\ with\ milonga\ pass\ benefit|comes\ with\ milonga\ pass\ benefits|milonga\ pass\ benefit\ 100\ dollars|milonga\ pass\ benefits\ 100\ dollars|milonga\ pass\ benefit\ \+\ more|milonga\ pass\ benefits\ \+\ more|free\ milonga\ pass\ benefit\ included|free\ milonga\ pass\ benefits\ included|free\ milonga\ pass\ benefit\ provided|free\ milonga\ pass\ benefits\ provided|free\ milonga\ pass\ benefit\ offered|free\ milonga\ pass\ benefits\ offered|free\ milonga\ pass\ benefit\ available|free\ milonga\ pass\ benefits\ available|monthly\ milonga\ pass\ benefit\ included|monthly\ milonga\ pass\ benefits\ included|monthly\ milonga\ pass\ benefit\ provided|monthly\ milonga\ pass\ benefits\ provided|monthly\ milonga\ pass\ benefit\ offered|monthly\ milonga\ pass\ benefits\ offered|monthly\ milonga\ pass\ benefit\ available|monthly\ milonga\ pass\ benefits\ available)[.!)]?$/.test(x));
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
