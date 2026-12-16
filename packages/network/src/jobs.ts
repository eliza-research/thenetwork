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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:galop\ pass\ benefit|galop\ pass\ benefit\ program|galop\ pass\ provided\ benefit|galop\ pass\ allowance\ benefit|galop\ pass\ stipend\ benefit|galop\ pass\ coverage\ benefit|galop\ pass\ perk\ benefit\ program|galop\ pass\ access\ benefit\ program|galop\ pass\ benefit\ provided|employee\ galop\ pass\ benefit|galop\ pass\ benefit\ program\ provided|galop\ pass\ benefits|galop\ pass\ benefit\ included|galop\ pass\ benefit\ package|includes\ galop\ pass\ benefit|free\ galop\ pass\ benefit|galop\ pass\ benefit\-program|galop\-pass\ benefit\-program|galop\ pass\ benefit\ plan|galop\ pass\ benefit\ offered|galop\ pass\ benefits\ program|galop\ pass\-benefit|galop\-pass\ benefit|galop\-pass\-benefit|galop\ pass\-benefit\ program|galop\ pass\ benefits\ package|employee\ galop\ pass\ benefits|galop\ pass\ benefits\ included|galop\-pass\ benefits|galop\ pass\ benefits\ plan|galop\ pass\ benefits\ offered|includes\ galop\ pass\ benefits|free\ galop\ pass\ benefits|a\ galop\ pass\ benefit|the\ galop\ pass\ benefit|\(galop\ pass\ benefit\)|galop\ pass\ benefit\?|galop\ pass\ benefit:|galop\ pass\ benefits\ program\ provided|galop–pass\ benefit|a\ galop\ pass\ benefits|the\ galop\ pass\ benefits|free\ galop\ pass\ benefits\ program|includes\ galop\ pass\ benefit\ program|free\ galop\ pass\ benefit\ program|galop\ pass\ benefit\ available|galop\ pass\ benefits\ available|employee\ galop\ pass\ benefits\ program|our\ galop\ pass\ benefit|with\ galop\ pass\ benefit|galop\ pass–benefit|galop\ pass\ benefit\ for\ employees|galop\ pass\ benefits\ for\ employees|galop\ pass\ benefit\ for\ all\ employees|galop\ pass\ benefits\ for\ all\ employees|galop\ pass\ benefit\ for\ staff|galop\ pass\ benefits\ for\ staff|galop\ pass\ benefit\ for\ all\ staff|galop\ pass\ benefits\ for\ all\ staff|galop—pass\ benefit|galop\ pass—benefit|galop—pass\ benefits|galop\ pass—benefits|galop–pass\ benefits|galop\ pass–benefits|galop\ pass\-benefits|galop\-pass\-benefits|galop\ pass\-benefits\ program|galop\-pass\ benefits\ program|galop\-pass\ benefit\ program|galop\-pass\ benefit\ plan|galop\-pass\ benefits\ plan|galop\ pass\ benefit\ programs|galop\ pass\ benefits\ programs|galop\ pass\ benefits\-program|galop–pass\ benefit\ program|galop—pass\ benefit\ program|a\ galop\ pass\ benefit\ program|the\ galop\ pass\ benefit\ program|a\ galop\ pass\ benefits\ program|galop–pass–benefit|galop–pass–benefits|galop—pass—benefit|galop\ pass\ benefit\ for\ team|galop\ pass\ benefits\ for\ team|galop\ pass\ benefit\ for\ the\ team|galop\ pass\ benefits\ for\ the\ team|including\ galop\ pass\ benefit|including\ galop\ pass\ benefits|includes\ a\ galop\ pass\ benefit|includes\ the\ galop\ pass\ benefit|including\ a\ galop\ pass\ benefit|including\ the\ galop\ pass\ benefit|your\ galop\ pass\ benefit|galop\ pass\ benefit\ packages|galop\ pass\ benefit\ plans|galop\ pass\ benefits\ packages|galop\ pass\ benefits\ plans|galop\ pass\ benefit\ for\ everyone|galop\ pass\ benefits\ for\ everyone|galop\ pass\ benefit\ for\ members|galop\ pass\ benefit\ for\ workers|galop—pass—benefits|galop\ pass\ benefit\ for\ team\ members|galop\ pass\ benefits\ for\ team\ members|galop\ pass\ benefit\ for\ the\ team\ members|galop\ pass\ benefits\ for\ the\ team\ members|galop\ pass\ benefit\ for\ all\ team\ members|galop\ pass\ benefit\ for\ colleagues|galop\ pass\ benefits\ for\ colleagues|galop\ pass\ benefit\ for\ teammates|galop\ pass\ benefits\ for\ teammates|galop\ pass\ benefits\ for\ workers|galop\ pass\ benefit\ for\ all\ workers|galop\ pass\ benefit\ for\ personnel|galop\ pass\ benefits\ for\ personnel|galop\ pass\ benefits\ for\ all\ workers|galop\ pass\ benefits\ for\ all\ team\ members|galop\ pass\ benefit\ for\ all\ colleagues|galop\ pass\ benefits\ for\ all\ colleagues|galop\ pass\ benefit\ for\ all\ teammates|galop\ pass\ benefits\ for\ all\ teammates|galop\ pass\ benefit\ for\ all\ personnel|galop\ pass\ benefits\ for\ all\ personnel|galop\ pass\ benefits\ for\ all\ members|galop\ pass\ benefit\ for\ all\ members|galop\ pass\ benefit\ program\ for\ employees|galop\ pass\ benefits\ program\ for\ employees|galop\ pass\ benefit\ plan\ for\ staff|galop\ pass\ benefits\ plan\ for\ staff|galop\ pass\ benefit\ program\ for\ staff|galop\ pass\ benefit\ plan\ for\ employees|galop\ pass\ benefits\ program\ for\ staff|galop\ pass\ benefits\ plan\ for\ employees|galop\ pass\ benefit\ for\ our\ staff|galop\ pass\ benefits\ for\ our\ staff|galop\ pass\ benefit\ for\ our\ team|galop\ pass\ benefits\ for\ our\ team|galop\ pass\ benefit\ for\ our\ employees|employee\ galop\ pass\ benefit\ program|employee\ galop\ pass\ benefit\ plan|employees\ galop\ pass\ benefit\ program|staff\ galop\ pass\ benefit\ program|monthly\ galop\ pass\ benefit|monthly\ galop\ pass\ benefits|monthly\ galop\ pass\ benefit\ program|monthly\ galop\ pass\ benefits\ program|monthly\ galop\ pass\ benefit\ plan|monthly\ galop\ pass\ benefits\ plan|free\ galop\ pass\ benefit\ plan|free\ galop\ pass\ benefits\ plan|galop\ pass\ benefit\ plan\ provided|galop\ pass\ benefits\ plan\ provided|galop\ pass\ benefit\ package\ provided|our\ galop\ pass\ benefits|galop\-pass\ benefit\ for\ staff|galop\-pass\ benefits\ for\ staff|galop\-pass\ benefit\ for\ employees|galop\-pass\ benefit\ for\ team|galop\-pass\ benefit\ for\ all\ employees|galop\-pass\ benefit\ for\ all\ staff|galop\ pass\ benefit\ for\ contractors|galop\ pass\ benefits\ for\ contractors|galop\ pass\ benefit\ scheme|galop\ pass\ benefits\ scheme|a\ galop\-pass\-benefit|a\ galop\-pass\ benefit|a\ galop\ pass\-benefit|the\ galop\-pass\-benefit|the\ galop\-pass\ benefits|the\ galop\ pass\-benefits|the\ galop\-pass\-benefits|galop\-pass\ benefits\ programs|galop\-pass\-benefits\ programs|galop\ pass\-benefits\ programs|annual\ galop\ pass\ benefit|annual\ galop\ pass\ benefits|annual\ galop\ pass\ benefit\ program|annual\ galop\ pass\ benefit\ plan|galop\ pass\ benefit\ for\ interns|galop\ pass\ benefits\ for\ interns|galop\ pass\ benefit\ program\ for\ interns|generous\ galop\ pass\ benefit|generous\ galop\ pass\ benefits|galop\ pass\ benefit\ for\ you|galop\ pass\ benefits\ for\ you|with\ a\ galop\ pass\ benefit|with\ a\ galop\ pass\ benefits|galop\ pass\ benefit\ program\ for\ team|galop\ pass\ benefits\ program\ for\ team|galop\ pass\ benefit\ plan\ for\ team|galop\ pass\ benefits\ plan\ for\ team|galop\ pass\ benefit\ program\ for\ the\ team|galop\ pass\ benefit\ plan\ for\ the\ team|galop\ pass\ benefit\ program\ for\ our\ team|galop\ pass\ benefit\ plan\ for\ our\ team|galop\ pass\ benefit\ package\ for\ team|galop\ pass\ benefits\ package\ for\ team|galop\ pass\ benefit\ programs\ for\ team|galop\ pass\ benefit\ plans\ for\ team|galop\ pass\ benefit\ for\ new\ hires|galop\ pass\ benefits\ for\ new\ hires|galop\ pass\ benefit\ program\ for\ new\ hires|quarterly\ galop\ pass\ benefit|quarterly\ galop\ pass\ benefits|quarterly\ galop\ pass\ benefit\ program|quarterly\ galop\ pass\ benefit\ plan|galop\ passs\ benefit|galop\ passs\ benefits|galop\ pass\ benefit\ monthly|galop\ pass\ benefits\ monthly|wellness\ galop\ pass\ benefit|galop\ pass\ benefit\.\.\.|galop\ pass\ benefit\ program\ for\ all\ employees|galop\ pass\ benefit\ plan\ for\ all\ staff|galop\ pass\ benefit\ package\ for\ employees|galop\ pass\ benefit\ program\ for\ contractors|galop\ pass\ benefit\ scheme\ for\ employees|galop\ pass\ benefit\ available\ for\ employees|galop\ pass\ benefit\ included\ for\ staff|galop\ pass\ benefit\ stipend|galop\ pass\ benefit\ of\ \$100|galop\ pass\ benefits\ program\ for\ all\ employees|galop\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ galop\ pass\ benefit|free\ monthly\ galop\ pass\ benefits|monthly\ free\ galop\ pass\ benefit|free\ weekly\ galop\ pass\ benefit|free\ annual\ galop\ pass\ benefit|free\ quarterly\ galop\ pass\ benefit|weekly\ galop\ pass\ benefit|weekly\ galop\ pass\ benefits|daily\ galop\ pass\ benefit|daily\ galop\ pass\ benefits|generous\ galop\ pass\ benefit\ program|generous\ galop\ pass\ benefits\ program|generous\ galop\ pass\ benefit\ plan|generous\ galop\ pass\ benefit\ package|monthly\ galop\ pass\ benefit\ package|monthly\ galop\ pass\ benefits\ package|annual\ galop\ pass\ benefit\ package|quarterly\ galop\ pass\ benefit\ package|weekly\ galop\ pass\ benefit\ package|monthly\ galop\ pass\ stipend\ benefit|galop\ pass\ benefit\ entitlement|galop\ pass\ benefits\ entitlement|galop\ pass\ benefit\ offer|galop\ pass\ benefits\ offer|galop\ pass\ benefit\ perk|galop\ pass\ benefits\ perk|galop\ pass\ benefit\ available\ for\ staff|galop\ pass\ benefit\ \(included\)|galop\ pass\ benefits\ \(included\)|free\ galop\ pass\ benefit\ for\ staff|free\ galop\ pass\ benefits\ for\ staff|free\ galop\ pass\ benefit\ for\ employees|free\ galop\ pass\ benefits\ for\ employees|free\ galop\ pass\ benefit\ for\ team|free\ galop\ pass\ benefit\ for\ all\ staff|free\ galop\ pass\ benefit\ for\ our\ staff|free\ galop\ pass\ benefit\ for\ our\ team|our\ galop\ pass\ benefit\ program|our\ galop\ pass\ benefits\ program|our\ galop\ pass\ benefit\ plan|our\ galop\ pass\ benefits\ plan|our\ galop\ pass\ benefit\ package|our\ galop\ pass\ benefits\ package|your\ galop\ pass\ benefit\ program|your\ galop\ pass\ benefit\ plan|galop\ pass\ benefit\ for\ remote\ staff|galop\ pass\ benefits\ for\ remote\ staff|galop\ pass\ benefit\ for\ remote\ employees|galop\ pass\ benefits\ for\ remote\ employees|galop\ pass\ benefit\ for\ remote\ team|galop\ pass\ benefit\ for\ remote\ workers|galop\ pass\ benefit\ for\ remote\ team\ members|remote\ galop\ pass\ benefit|remote\ galop\ pass\ benefits|remote\ galop\ pass\ benefit\ program|galop\ pass\ benefit\ for\ hybrid\ staff|galop\ pass\ benefit\ for\ hybrid\ employees|hybrid\ galop\ pass\ benefit|galop\ pass\ benefit\ for\ on\-site\ staff|staff\ galop\ pass\ benefit|staff\ galop\ pass\ benefits|galop\ pass\ benefit\ schemes|galop\ pass\ benefits\ schemes|galop\ pass\ benefit\ of\ \$50|galop\ pass\ benefits\ of\ \$50|galop\ pass\ benefit\ of\ \$25|galop\ pass\ benefit\ of\ \$200|monthly\ free\ galop\ pass\ benefits|free\ monthly\ galop\ pass\ benefit\ program|with\ galop\ pass\ benefits|with\ the\ galop\ pass\ benefit|with\ the\ galop\ pass\ benefits|our\ galop\ pass\ benefit\ for\ staff|our\ galop\ pass\ benefits\ for\ staff|our\ galop\ pass\ benefit\ for\ employees|our\ galop\ pass\ benefit\ for\ team|your\ galop\ pass\ benefit\ for\ staff|galop\ pass\ benefits\ provided|galop\ pass\ benefit\ provided\ for\ staff|weekly\ galop\ pass\ benefit\ program|weekly\ galop\ pass\ benefits\ program|weekly\ galop\ pass\ benefit\ plan|daily\ galop\ pass\ benefit\ program|galop\ pass\ benefit\ for\ part\-timers|galop\ pass\ benefits\ for\ part\-timers|galop\ pass\ benefit\ for\ part\-time\ staff|galop\ pass\ benefit\ for\ full\-time\ staff|complimentary\ galop\ pass\ benefit|complimentary\ galop\ pass\ benefits|galop\ pass\ benefit\ for\ vendors|galop\ pass\ benefits\ for\ vendors|galop\ pass\ benefit\ onsite|galop\ pass\ benefits\ onsite|galop\ pass\ benefit\ on\-site|galop\ pass\ benefit\ for\ seasonal\ staff|galop\ pass\ benefits\ for\ seasonal\ staff|galop\ pass\ benefit\ for\ temporary\ staff|galop\ pass\ benefits\ for\ temporary\ staff|galop\ pass\ benefit\ for\ contract\ staff|galop\ pass\ benefits\ for\ contract\ staff|galop\ pass\ benefits\ for\ on\-site\ staff|galop\ pass\ benefits\ for\ on\-site\ employees|galop\ pass\ benefits\ for\ hybrid\ staff|galop\ pass\ benefits\ for\ hybrid\ employees|galop\ pass\ benefit\ for\ hybrid\ team|galop\ pass\ benefits\ for\ hybrid\ team|galop\ pass\ benefits\ for\ remote\ workers|galop\ pass\ benefit\ for\ on\-site\ team|galop\ pass\ benefits\ for\ on\-site\ team|galop\ pass\ benefit\ for\ on\-site\ workers|galop\ pass\ benefits\ for\ on\-site\ workers|galop\ pass\ benefit\ included\ for\ everyone|galop\ pass\ benefits\ included\ for\ everyone|galop\ pass\ benefit\ \(free\)|galop\ pass\ benefits\ \(free\)|galop\ pass\ benefit\ for\ seasonal\ employees|galop\ pass\ benefit\ for\ temporary\ employees|seasonal\ galop\ pass\ benefit|temporary\ galop\ pass\ benefit|galop\ pass\ benefit\ for\ seasonal\ workers|galop\ pass\ benefits\ for\ seasonal\ workers|galop\ pass\ benefit\ for\ contract\ workers|galop\ pass\ benefits\ for\ contract\ workers|galop\ pass\ benefit\ for\ hybrid\ workers|galop\ pass\ benefits\ for\ hybrid\ workers|galop\ pass\ benefit\ options|galop\ pass\ benefits\ options|galop\ pass\ benefit\ option|galop\ pass\ benefit\ for\ volunteers|galop\ pass\ benefits\ for\ volunteers|galop\ pass\ benefits\?|galop\ pass\ benefits:|galop\ pass\ benefits\.|galop\ pass\ benefits!|galop\ pass\ benefits\)|galop\ pass\ benefit\ included\ for\ all|employees\ galop\ pass\ benefit|employees\ galop\ pass\ benefits|a\ galop\ pass\ benefit\ for\ employees|a\ galop\ pass\ benefit\ for\ staff|the\ galop\ pass\ benefit\ for\ employees|the\ galop\ pass\ benefit\ for\ staff|galop\ pass\ benefit\ for\ the\ whole\ team|galop\ pass\ benefits\ for\ the\ whole\ team|galop\ pass\ benefit\ for\ everybody|galop\ pass\ benefits\ for\ everybody|paid\ galop\ pass\ benefit|paid\ galop\ pass\ benefits|galop\ pass\ benefit\ reimbursement|galop\ pass\ benefits\ reimbursement|galop\ pass\ benefit\ for\ new\ staff|galop\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ galop\ pass\ benefit|includes\ generous\ galop\ pass\ benefit|galop\ pass\ benefit\ for\ new\ employees|galop\ pass\ benefits\ for\ new\ employees|galop\ pass\ benefit\ for\ all|galop\ pass\ benefits\ for\ all|galop\ pass\ benefit\ for\ the\ staff|galop\ pass\ benefits\ for\ the\ staff|galop\ pass\ benefit\ for\ the\ employees|galop\ pass\ benefits\ for\ the\ employees|galop\ pass\ benefit\ for\ people|galop\ pass\ benefits\ for\ people|galop\ pass\ benefit\ for\ the\ office|galop\ pass\ benefits\ for\ the\ office|offers\ galop\ pass\ benefit|offers\ galop\ pass\ benefits|galop\ pass\ benefit\ at\ no\ cost|galop\ pass\ benefits\ at\ no\ cost|galop\ pass\ benefit\ annually|galop\ pass\ benefits\ annually|galop\ pass\ benefit\ yearly|galop\ pass\ benefits\ yearly|galop\ pass\ benefit\ for\ staff\ members|galop\ pass\ benefits\ for\ staff\ members|galop\ pass\ benefit\ of\ \$75|galop\ pass\ benefit\ of\ \$150|galop\ pass\ benefit\ of\ \$1000|yearly\ galop\ pass\ benefit|yearly\ galop\ pass\ benefits|we\ offer\ a\ galop\ pass\ benefit|we\ offer\ galop\ pass\ benefit|galop\ pass\ benefit\ applies|galop\ pass\ benefits\ apply|galop\ pass\ benefit\ eligibility|galop\ pass\ benefits\ eligibility|galop\ pass\ benefit\ for\ freelancers|galop\ pass\ benefits\ for\ freelancers|galop\ pass\ benefit\ for\ gig\ workers|galop\ pass\ benefit\ for\ shift\ workers|galop\ pass\ benefit\ for\ night\ staff|galop\ pass\ benefit\ for\ weekend\ staff|galop\ pass\ benefit\ for\ hourly\ staff|galop\ pass\ benefit\ for\ managers|galop\ pass\ benefit\ for\ directors|galop\ pass\ benefit\ for\ drivers|galop\ pass\ benefit\ for\ nurses|galop\ pass\ benefit\ for\ trainees|galop\ pass\ benefit\ for\ part\-time\ workers|galop\ pass\ benefits\ for\ part\-time\ workers|galop\ pass\ benefit\ for\ full\-time\ workers|galop\ pass\ benefits\ for\ full\-time\ workers|galop\ pass\ benefit\ for\ our\ contractors|galop\ pass\ benefits\ for\ our\ contractors|galop\ pass\ benefit\ of\ \$250|galop\ pass\ benefit\ of\ \$300|galop\ pass\ benefit\ worth\ \$100|galop\ pass\ benefit\ worth\ \$500|galop\ pass\ benefit\ up\ to\ \$100|galop\ pass\ benefits\ up\ to\ \$100|galop\ pass\ benefit\ \(monthly\)|galop\ pass\ benefits\ \(monthly\)|galop\ pass\ benefit\ \(remote\)|galop\ pass\ benefit\ \(for\ employees\)|galop\ pass\ benefit\ subsidy|galop\ pass\ benefit\ discount|galop\ pass\ benefit\ voucher|subsidized\ galop\ pass\ benefit|subsidized\ galop\ pass\ benefits|company\ galop\ pass\ benefit|company\ galop\ pass\ benefits|galop\ pass\ benefit\ –\ program|galop\ pass\ benefit\ –\ included|galop\ pass\ benefit!!|galop\ pass\ benefits!!|galop\ pass\ benefit!\?|galop\ pass\ benefit\ for\ students|galop\ pass\ benefits\ for\ students|galop\ pass\ benefit\ for\ learners|galop\ pass\ benefits\ for\ learners|galop\ pass\ benefit\ for\ pupils|galop\ pass\ benefit\ for\ teachers|galop\ pass\ benefit\ for\ parents|galop\ pass\ benefit\ for\ graduates|galop\ pass\ benefit\ for\ alumni|galop\ pass\ benefit\ for\ a\ student|student\ galop\ pass\ benefit|student\ galop\ pass\ benefits|galop\ pass\ benefit\ credit|galop\ pass\ benefits\ credit|galop\ pass\ benefit\ credits|galop\ pass\ benefit\ worth\ \$250|galop\ pass\ benefits\ worth\ \$250|galop\ pass\ benefit\ worth\ \$50|galop\ pass\ benefit\ worth\ \$200|galop\ pass\ benefit\ worth\ \$75|galop\ pass\ benefit\ worth\ \$150|galop\ pass\ benefit\ of\ \$500|galop\ pass\ benefits\ of\ \$500|galop\ pass\ benefit\ up\ to\ \$250|galop\ pass\ benefits\ up\ to\ \$250|galop\ pass\ benefit\ allowance|galop\ pass\ benefits\ allowance|galop\ pass\ benefit\ cashback|galop\ pass\ benefit\ rebate|galop\ pass\ benefit\ refund|galop\ pass\ benefit\-programs|galop\ pass\ benefits\-programs|galop\ pass\ benefit\-plans|galop\ pass\ benefit\-packages|galop\ pass\ benefit–program|galop\ pass\ benefit–programs|galop\ pass\ benefit–plan|galop\ pass\ benefit–plans|galop\ pass\ benefit–package|galop\ pass\ benefit–packages|galop\ pass\ benefits–program|galop\ pass\ benefits–programs|galop\ pass\ benefit—program|galop\ pass\ benefit—programs|galop\ pass\ benefit—plan|galop\ pass\ benefit—package|galop\ pass\ benefit\ \(staff\)|galop\ pass\ benefits\ \(staff\)|galop\ pass\ benefit\ \(employees\)|galop\ pass\ benefit\ \(team\)|galop\ pass\ benefit\ \(all\ staff\)|galop\ pass\ benefit\ \(everyone\)|galop\ pass\ benefit\ \(for\ staff\)|no\ galop\ pass\ benefit|no\ galop\ pass\ benefits|galop\ pass\ benefit\ policy|galop\ pass\ benefits\ policy|galop\ pass\ benefit\ policies|galop\ pass\ benefits–plan|galop\ pass\ benefits–plans|galop\ pass\ benefits–package|galop\ pass\ benefits–packages|galop\ pass\ benefits—program|galop\ pass\ benefits—programs|galop\ pass\ benefits—plan|galop\ pass\ benefits—plans|galop\ pass\ benefits—package|galop\ pass\ benefits—packages|galop\ pass\ benefit—plans|galop\ pass\ benefit—packages|galop\ pass\ benefit\-perk|galop\ pass\ benefit\-perks|galop\ pass\ benefits\-perk|galop\ pass\ benefit\-scheme|galop\ pass\ benefit\-schemes|galop\ pass\ benefit\-option|galop\ pass\ benefit\-options|galop\ pass\ benefit\-policy|galop\ pass\ benefit\-policies|galop\ pass\ benefit\-entitlement|galop\ pass\ benefit\-reimbursement|galop\ pass\ benefit\-stipend|galop\ pass\ benefit\-allowance|a\ galop\ pass\ benefit\ plan|a\ galop\ pass\ benefit\ plans|a\ galop\ pass\ benefit\ package|a\ galop\ pass\ benefit\ packages|a\ galop\ pass\ benefits\ plan|a\ galop\ pass\ benefits\ package|a\ galop\ pass\ benefit\ perk|a\ galop\ pass\ benefit\ scheme|a\ galop\ pass\ benefit\ policy|the\ galop\ pass\ benefit\ plan|the\ galop\ pass\ benefit\ package|the\ galop\ pass\ benefits\ plan|the\ galop\ pass\ benefits\ package|the\ galop\ pass\ benefit\ perk|the\ galop\ pass\ benefit\ scheme|galop\ pass\ benefit\ today|galop\ pass\ benefits\ today|galop\ pass\ benefit\ now|galop\ pass\ benefits\ now|galop\ pass\ benefit\ plan\ today|galop\ pass\ benefit\ program\ today|galop\ pass\ benefit\ of\ \$400|galop\ pass\ benefits\ of\ \$400|galop\ pass\ benefit\ worth\ \$400|galop\ pass\ benefits\ worth\ \$400|galop\ pass\ benefit\ up\ to\ \$400|galop\ pass\ benefits\ up\ to\ \$400|galop\ pass\ benefit\ of\ \$600|galop\ pass\ benefits\ of\ \$600|galop\ pass\ benefit\ worth\ \$600|galop\ pass\ benefits\ worth\ \$600|galop\ pass\ benefit\ up\ to\ \$600|galop\ pass\ benefits\ up\ to\ \$600|galop\ pass\ benefit\ of\ \$800|galop\ pass\ benefits\ of\ \$800|galop\ pass\ benefit\ worth\ \$800|galop\ pass\ benefits\ worth\ \$800|galop\ pass\ benefit\ up\ to\ \$800|galop\ pass\ benefits\ up\ to\ \$800|galop\ pass\ benefit\ for\ dads|galop\ pass\ benefits\ for\ dads|galop\ pass\ benefit\ for\ fathers|galop\ pass\ benefits\ for\ fathers|galop\ pass\ benefits\ for\ parents|galop\ pass\ benefit\ for\ crew|galop\ pass\ benefits\ for\ crew|galop\ pass\ benefit\ for\ aides|galop\ pass\ benefits\ for\ aides|galop\ pass\ benefit\ for\ temps|galop\ pass\ benefits\ for\ temps|galop\ pass\ benefit\ for\ helpers|galop\ pass\ benefits\ for\ helpers|galop\ pass\ benefit\ for\ apprentices|galop\ pass\ benefits\ for\ apprentices|galop\ pass\ benefit\ for\ applicants|galop\ pass\ benefits\ for\ applicants|galop\ pass\ benefit\ for\ candidates|galop\ pass\ benefits\ for\ candidates|galop\ pass\ benefit\ for\ executives|galop\ pass\ benefits\ for\ executives|galop\ pass\ benefit\ bonus|galop\ pass\ benefits\ bonus|galop\ pass\ benefit\ grant|galop\ pass\ benefits\ grant|galop\ pass\ benefit\ points|galop\ pass\ benefits\ points|galop\ pass\ benefit\ reward|galop\ pass\ benefits\ reward|galop\ pass\ benefit\ coverage|galop\ pass\ benefits\ coverage|galop\ pass\ benefit\ fund|galop\ pass\ benefits\ fund|galop\ pass\ benefit\ support|galop\ pass\ benefits\ support|additional\ galop\ pass\ benefit|additional\ galop\ pass\ benefits|extra\ galop\ pass\ benefit|extra\ galop\ pass\ benefits|galop\ pass\ benefit\ \$400|galop\ pass\ benefits\ \$400|galop\ pass\ benefit\ \$600|galop\ pass\ benefits\ \$600|galop\ pass\ benefit\ \$800|galop\ pass\ benefits\ \$800|galop\ pass\ benefit\ \$900|galop\ pass\ benefits\ \$900|galop\ pass\ benefit\ of\ \$900|galop\ pass\ benefits\ of\ \$900|galop\ pass\ benefit\ worth\ \$900|galop\ pass\ benefits\ worth\ \$900|galop\ pass\ benefit\ up\ to\ \$900|galop\ pass\ benefits\ up\ to\ \$900|galop\ pass\ benefit\ for\ moms|galop\ pass\ benefits\ for\ moms|galop\ pass\ benefit\ for\ mothers|galop\ pass\ benefits\ for\ mothers|galop\ pass\ benefit\ for\ kids|galop\ pass\ benefits\ for\ kids|galop\ pass\ benefit\ for\ children|galop\ pass\ benefits\ for\ children|galop\ pass\ benefit\ for\ seniors|galop\ pass\ benefits\ for\ seniors|galop\ pass\ benefit\ for\ retirees|galop\ pass\ benefits\ for\ retirees|galop\ pass\ benefit\ for\ veterans|galop\ pass\ benefits\ for\ veterans|galop\ pass\ benefit\ for\ spouses|galop\ pass\ benefits\ for\ spouses|galop\ pass\ benefit\ for\ partners|galop\ pass\ benefits\ for\ partners|galop\ pass\ benefit\ for\ families|galop\ pass\ benefits\ for\ families|galop\ pass\ benefit\ for\ dependents|galop\ pass\ benefits\ for\ dependents|galop\ pass\ benefit\ card|galop\ pass\ benefits\ card|galop\ pass\ benefit\ pass|galop\ pass\ benefits\ pass|galop\ pass\ benefit\ access|galop\ pass\ benefits\ access|galop\ pass\ benefit\ entry|galop\ pass\ benefits\ entry|galop\ pass\ benefit\ \$1000|galop\ pass\ benefits\ \$1000|galop\ pass\ benefit\ worth\ \$1000|galop\ pass\ benefits\ worth\ \$1000|galop\ pass\ benefit\ up\ to\ \$1000|galop\ pass\ benefits\ up\ to\ \$1000|galop\ pass\ benefit\ \$125|galop\ pass\ benefits\ \$125|galop\ pass\ benefit\ \$175|galop\ pass\ benefits\ \$175|galop\ pass\ benefit\ for\ grandparents|galop\ pass\ benefits\ for\ grandparents|galop\ pass\ benefit\ for\ toddlers|galop\ pass\ benefits\ for\ toddlers|galop\ pass\ benefit\ for\ infants|galop\ pass\ benefits\ for\ infants|galop\ pass\ benefit\ for\ babies|galop\ pass\ benefits\ for\ babies|galop\ pass\ benefit\ for\ teens|galop\ pass\ benefits\ for\ teens|galop\ pass\ benefit\ for\ teenagers|galop\ pass\ benefits\ for\ teenagers|galop\ pass\ benefit\ for\ adults|galop\ pass\ benefits\ for\ adults|galop\ pass\ benefit\ for\ women|galop\ pass\ benefits\ for\ women|galop\ pass\ benefit\ for\ men|galop\ pass\ benefits\ for\ men|galop\ pass\ benefit\ for\ girls|galop\ pass\ benefits\ for\ girls|galop\ pass\ benefit\ for\ boys|galop\ pass\ benefits\ for\ boys|galop\ pass\ benefit\ ticket|galop\ pass\ benefits\ ticket|galop\ pass\ benefits\ voucher|galop\ pass\ benefit\ membership|galop\ pass\ benefits\ membership|galop\ pass\ benefit\ subscription|galop\ pass\ benefits\ subscription|galop\ pass\ benefit\ \$1500|galop\ pass\ benefits\ \$1500|galop\ pass\ benefit\ worth\ \$1500|galop\ pass\ benefits\ worth\ \$1500|galop\ pass\ benefit\ up\ to\ \$1500|galop\ pass\ benefits\ up\ to\ \$1500|galop\ pass\ benefit\ \$225|galop\ pass\ benefits\ \$225|galop\ pass\ benefit\ \$275|galop\ pass\ benefits\ \$275|galop\ pass\ benefit\ is\ included|galop\ pass\ benefits\ are\ included|galop\ pass\ benefit\ is\ provided|galop\ pass\ benefits\ are\ provided|galop\ pass\ benefit\ \-\ included|galop\ pass\ benefits\ \-\ included|galop\ pass\ benefit\ \-\ provided|galop\ pass\ benefits\ \-\ provided|a\ monthly\ galop\ pass\ benefit|a\ monthly\ galop\ pass\ benefits|the\ monthly\ galop\ pass\ benefit|galop\ pass\ benefit\ per\ month|galop\ pass\ benefits\ per\ month|galop\ pass\ benefit\ per\ year|galop\ pass\ benefits\ per\ year|galop\ pass\ benefit\ \(worth\ \$100\)|galop\ pass\ benefits\ \(worth\ \$100\)|galop\ pass\ benefit\ \&\ more|galop\ pass\ benefits\ \&\ more|galop\ pass\ benefit\ from\ day\ one|galop\ pass\ benefits\ from\ day\ one|galop\ pass\ benefit\ for\ every\ employee|galop\ pass\ benefits\ for\ every\ employee|galop\ pass\ benefit\ for\ each\ employee|galop\ pass\ benefits\ for\ each\ employee|galop\ pass\ benefit\ for\ every\ worker|galop\ pass\ benefits\ for\ every\ worker|galop\ pass\ benefit\ for\ each\ worker|galop\ pass\ benefits\ for\ each\ worker|galop\ pass\ benefit\ for\ employee|galop\ pass\ benefits\ for\ employee|galop\ pass\ benefit\ for\ worker|galop\ pass\ benefits\ for\ worker|galop\ pass\ benefit\ for\ all\ the\ staff|galop\ pass\ benefits\ for\ all\ the\ staff|galop\ pass\ benefit\ for\ all\ the\ employees|galop\ pass\ benefits\ for\ all\ the\ employees|galop\ pass\ benefit\ perks|galop\ pass\ benefits\ perks|galop\ pass\ benefit\ weekly|galop\ pass\ benefits\ weekly|galop\ pass\ benefit\ \$700|galop\ pass\ benefits\ \$700|galop\ pass\ benefit\ \$500|galop\ pass\ benefits\ \$500|galop\ pass\ benefit\ worth\ \$950|galop\ pass\ benefits\ worth\ \$950|galop\ pass\ benefit\ worth\ \$700|galop\ pass\ benefits\ worth\ \$700|galop\ pass\ benefit\ up\ to\ \$700|galop\ pass\ benefits\ up\ to\ \$700|galop\ pass\ benefit\ for\ sons|galop\ pass\ benefits\ for\ sons|galop\ pass\ benefit\ for\ daughters|galop\ pass\ benefits\ for\ daughters|galop\ pass\ benefit\ for\ siblings|galop\ pass\ benefits\ for\ siblings|galop\ pass\ benefit\ for\ brothers|galop\ pass\ benefits\ for\ brothers|galop\ pass\ benefit\ for\ sisters|galop\ pass\ benefits\ for\ sisters|galop\ pass\ benefit\ for\ husbands|galop\ pass\ benefits\ for\ husbands|galop\ pass\ benefit\ for\ wives|galop\ pass\ benefits\ for\ wives|galop\ pass\ benefit\ for\ grandchildren|galop\ pass\ benefits\ for\ grandchildren|galop\ pass\ benefit\ for\ nieces|galop\ pass\ benefits\ for\ nieces|galop\ pass\ benefit\ for\ nephews|galop\ pass\ benefits\ for\ nephews|galop\ pass\ benefit\ for\ uncles|galop\ pass\ benefits\ for\ uncles|galop\ pass\ benefit\ for\ aunts|galop\ pass\ benefits\ for\ aunts|galop\ pass\ benefit\ for\ cousins|galop\ pass\ benefits\ for\ cousins|galop\ pass\ benefit\ wallet|galop\ pass\ benefits\ wallet|galop\ pass\ benefit\ gift|galop\ pass\ benefits\ gift|galop\ pass\ benefit\ coupon|galop\ pass\ benefits\ coupon|galop\ pass\ benefit\ deal|galop\ pass\ benefits\ deal|galop\ pass\ benefit\ credit\ card|galop\ pass\ benefits\ credit\ card|galop\ pass\ benefit\ gift\ card|galop\ pass\ benefits\ gift\ card|galop\ pass\ benefit\ \$2000|galop\ pass\ benefits\ \$2000|galop\ pass\ benefit\ worth\ \$2000|galop\ pass\ benefits\ worth\ \$2000|galop\ pass\ benefit\ up\ to\ \$2000|galop\ pass\ benefits\ up\ to\ \$2000|galop\ pass\ benefit\ \$325|galop\ pass\ benefits\ \$325|galop\ pass\ benefit\ \$375|galop\ pass\ benefits\ \$375|galop\ pass\ benefit…|galop\ pass\ benefits…|galop\ pass\ benefit\ …|galop\ pass\ benefits\ …|galop\ pass\ benefit\-|galop\ pass\ benefits\-|galop\ pass\ benefit\ \-|galop\ pass\ benefits\ \-|galop\ pass\ benefit–|galop\ pass\ benefits–|galop\ pass\ benefit—|galop\ pass\ benefits—|galop\ pass\ benefit\ wallet\ for\ employees|galop\ pass\ benefits\ wallet\ for\ employees|galop\ pass\ benefit\ wallet\ for\ staff|galop\ pass\ benefits\ wallet\ for\ staff|galop\ pass\ benefit\ for\ in\-laws|galop\ pass\ benefits\ for\ in\-laws|galop\ pass\ benefit\ for\ stepchildren|galop\ pass\ benefits\ for\ stepchildren|galop\ pass\ benefit\ for\ stepkids|galop\ pass\ benefits\ for\ stepkids|galop\ pass\ benefit\ for\ foster\ children|galop\ pass\ benefits\ for\ foster\ children|galop\ pass\ benefit\ for\ adopted\ children|galop\ pass\ benefits\ for\ adopted\ children|galop\ pass\ benefit\ for\ godchildren|galop\ pass\ benefits\ for\ godchildren|galop\ pass\ benefit\ for\ grandsons|galop\ pass\ benefits\ for\ grandsons|galop\ pass\ benefit\ for\ granddaughters|galop\ pass\ benefits\ for\ granddaughters|galop\ pass\ benefit\ for\ great\-grandchildren|galop\ pass\ benefits\ for\ great\-grandchildren|galop\ pass\ benefit\ for\ parents\-in\-law|galop\ pass\ benefits\ for\ parents\-in\-law|galop\ pass\ benefit\ for\ mothers\-in\-law|galop\ pass\ benefits\ for\ mothers\-in\-law|galop\ pass\ benefit\ for\ fathers\-in\-law|galop\ pass\ benefits\ for\ fathers\-in\-law|galop\ pass\ benefit\ for\ sisters\-in\-law|galop\ pass\ benefits\ for\ sisters\-in\-law|galop\ pass\ benefit\ for\ brothers\-in\-law|galop\ pass\ benefits\ for\ brothers\-in\-law|galop\ pass\ benefit\ check|galop\ pass\ benefits\ check|galop\ pass\ benefit\ payout|galop\ pass\ benefits\ payout|galop\ pass\ benefit\ app|galop\ pass\ benefits\ app|galop\ pass\ benefit\ portal|galop\ pass\ benefits\ portal|galop\ pass\ benefit\ account|galop\ pass\ benefits\ account|galop\ pass\ benefit\ balance|galop\ pass\ benefits\ balance|galop\ pass\ benefit\ \$2500|galop\ pass\ benefits\ \$2500|galop\ pass\ benefit\ worth\ \$2500|galop\ pass\ benefits\ worth\ \$2500|galop\ pass\ benefit\ up\ to\ \$2500|galop\ pass\ benefits\ up\ to\ \$2500|galop\ pass\ benefit\ \$100|galop\ pass\ benefits\ \$100|galop\ pass\ benefit\ \$425|galop\ pass\ benefits\ \$425|galop\ pass\ benefit\ \$475|galop\ pass\ benefits\ \$475|galop\ pass\ benefit\ each\ month|galop\ pass\ benefits\ each\ month|galop\ pass\ benefit\ every\ month|galop\ pass\ benefits\ every\ month|galop\ pass\ benefit\ each\ year|galop\ pass\ benefits\ each\ year|galop\ pass\ benefit\ every\ year|galop\ pass\ benefits\ every\ year|galop\ pass\ benefit\ each\ week|galop\ pass\ benefits\ each\ week|galop\ pass\ benefit\ every\ week|galop\ pass\ benefits\ every\ week|galop\ pass\ benefit\ each\ day|galop\ pass\ benefits\ each\ day|galop\ pass\ benefit\ every\ day|galop\ pass\ benefits\ every\ day|galop\ pass\ benefit\ per\ week|galop\ pass\ benefits\ per\ week|galop\ pass\ benefit\ per\ day|galop\ pass\ benefits\ per\ day|galop\ pass\ benefit;|galop\ pass\ benefits;|galop\ pass\ benefit,|galop\ pass\ benefits,|galop\ pass\ benefit\ check\ for\ employees|galop\ pass\ benefits\ check\ for\ employees|galop\ pass\ benefit\ account\ for\ staff|galop\ pass\ benefits\ account\ for\ staff|free\ galop\ pass\ benefits\ for\ all\ staff|free\ galop\ pass\ benefit\ for\ all\ employees|free\ galop\ pass\ benefits\ for\ all\ employees|free\ galop\ pass\ benefits\ for\ team|free\ galop\ pass\ benefit\ for\ volunteers|free\ galop\ pass\ benefits\ for\ volunteers|free\ galop\ pass\ benefit\ for\ workers|free\ galop\ pass\ benefits\ for\ workers|free\ galop\ pass\ benefit\ for\ everyone|free\ galop\ pass\ benefits\ for\ everyone|free\ galop\ pass\ benefit\ for\ team\ members|free\ galop\ pass\ benefits\ for\ team\ members|free\ galop\ pass\ benefit\ for\ colleagues|free\ galop\ pass\ benefits\ for\ colleagues|includes\ galop\ pass\ benefit\ for\ staff|includes\ galop\ pass\ benefits\ for\ staff|includes\ galop\ pass\ benefit\ for\ employees|includes\ galop\ pass\ benefits\ for\ employees|includes\ galop\ pass\ benefit\ for\ all\ staff|includes\ galop\ pass\ benefits\ for\ all\ staff|includes\ galop\ pass\ benefit\ for\ all\ employees|includes\ galop\ pass\ benefits\ for\ all\ employees|includes\ galop\ pass\ benefit\ for\ team|includes\ galop\ pass\ benefits\ for\ team|includes\ galop\ pass\ benefit\ for\ volunteers|includes\ galop\ pass\ benefits\ for\ volunteers|includes\ galop\ pass\ benefit\ for\ workers|includes\ galop\ pass\ benefits\ for\ workers|includes\ galop\ pass\ benefit\ for\ everyone|includes\ galop\ pass\ benefits\ for\ everyone|includes\ galop\ pass\ benefit\ for\ team\ members|includes\ galop\ pass\ benefits\ for\ team\ members|includes\ galop\ pass\ benefit\ for\ colleagues|includes\ galop\ pass\ benefits\ for\ colleagues|with\ galop\ pass\ benefit\ for\ staff|with\ galop\ pass\ benefits\ for\ staff|with\ galop\ pass\ benefit\ for\ employees|with\ galop\ pass\ benefits\ for\ employees|with\ galop\ pass\ benefit\ for\ all\ staff|with\ galop\ pass\ benefits\ for\ all\ staff|with\ galop\ pass\ benefit\ for\ all\ employees|with\ galop\ pass\ benefits\ for\ all\ employees|with\ galop\ pass\ benefit\ for\ team|with\ galop\ pass\ benefits\ for\ team|with\ galop\ pass\ benefit\ for\ volunteers|with\ galop\ pass\ benefits\ for\ volunteers|with\ galop\ pass\ benefit\ for\ workers|with\ galop\ pass\ benefits\ for\ workers|with\ galop\ pass\ benefit\ for\ everyone|with\ galop\ pass\ benefits\ for\ everyone|with\ galop\ pass\ benefit\ for\ team\ members|with\ galop\ pass\ benefits\ for\ team\ members|with\ galop\ pass\ benefit\ for\ colleagues|with\ galop\ pass\ benefits\ for\ colleagues|our\ galop\ pass\ benefits\ for\ employees|our\ galop\ pass\ benefit\ for\ all\ staff|our\ galop\ pass\ benefits\ for\ all\ staff|our\ galop\ pass\ benefit\ for\ all\ employees|our\ galop\ pass\ benefits\ for\ all\ employees|our\ galop\ pass\ benefits\ for\ team|our\ galop\ pass\ benefit\ for\ volunteers|our\ galop\ pass\ benefits\ for\ volunteers|our\ galop\ pass\ benefit\ for\ workers|our\ galop\ pass\ benefits\ for\ workers|our\ galop\ pass\ benefit\ for\ everyone|our\ galop\ pass\ benefits\ for\ everyone|our\ galop\ pass\ benefit\ for\ team\ members|our\ galop\ pass\ benefits\ for\ team\ members|our\ galop\ pass\ benefit\ for\ colleagues|our\ galop\ pass\ benefits\ for\ colleagues|your\ galop\ pass\ benefits\ for\ staff|your\ galop\ pass\ benefit\ for\ employees|your\ galop\ pass\ benefits\ for\ employees|your\ galop\ pass\ benefit\ for\ all\ staff|your\ galop\ pass\ benefits\ for\ all\ staff|your\ galop\ pass\ benefit\ for\ all\ employees|your\ galop\ pass\ benefits\ for\ all\ employees|your\ galop\ pass\ benefit\ for\ team|your\ galop\ pass\ benefits\ for\ team|your\ galop\ pass\ benefit\ for\ volunteers|your\ galop\ pass\ benefits\ for\ volunteers|your\ galop\ pass\ benefit\ for\ workers|your\ galop\ pass\ benefits\ for\ workers|your\ galop\ pass\ benefit\ for\ everyone|your\ galop\ pass\ benefits\ for\ everyone|your\ galop\ pass\ benefit\ for\ team\ members|your\ galop\ pass\ benefits\ for\ team\ members|your\ galop\ pass\ benefit\ for\ colleagues|your\ galop\ pass\ benefits\ for\ colleagues|galop\ pass\ benefit\ for\ widows|galop\ pass\ benefits\ for\ widows|galop\ pass\ benefit\ for\ widowers|galop\ pass\ benefits\ for\ widowers|galop\ pass\ benefit\ for\ orphans|galop\ pass\ benefits\ for\ orphans|galop\ pass\ benefit\ for\ foster\ parents|galop\ pass\ benefits\ for\ foster\ parents|galop\ pass\ benefit\ for\ single\ parents|galop\ pass\ benefits\ for\ single\ parents|galop\ pass\ benefit\ for\ new\ parents|galop\ pass\ benefits\ for\ new\ parents|galop\ pass\ benefit\ for\ expecting\ mothers|galop\ pass\ benefits\ for\ expecting\ mothers|galop\ pass\ benefit\ for\ pregnant\ women|galop\ pass\ benefits\ for\ pregnant\ women|galop\ pass\ benefit\ helpline|galop\ pass\ benefits\ helpline|galop\ pass\ benefit\ hotline|galop\ pass\ benefits\ hotline|galop\ pass\ benefit\ center|galop\ pass\ benefits\ center|galop\ pass\ benefit\ centre|galop\ pass\ benefits\ centre|galop\ pass\ benefit\ office|galop\ pass\ benefits\ office|galop\ pass\ benefit\ desk|galop\ pass\ benefits\ desk|galop\ pass\ benefit\ line|galop\ pass\ benefits\ line|galop\ pass\ benefit\ \$3000|galop\ pass\ benefits\ \$3000|galop\ pass\ benefit\ worth\ \$3000|galop\ pass\ benefits\ worth\ \$3000|galop\ pass\ benefit\ up\ to\ \$3000|galop\ pass\ benefits\ up\ to\ \$3000|galop\ pass\ benefit\ \$525|galop\ pass\ benefits\ \$525|galop\ pass\ benefit\ \$575|galop\ pass\ benefits\ \$575|galop\ pass\ benefit\ twice\ a\ month|galop\ pass\ benefits\ twice\ a\ month|galop\ pass\ benefit\ twice\ a\ year|galop\ pass\ benefits\ twice\ a\ year|galop\ pass\ benefit\ once\ a\ month|galop\ pass\ benefits\ once\ a\ month|galop\ pass\ benefit\ once\ a\ year|galop\ pass\ benefits\ once\ a\ year|galop\ pass\ benefit\.\.|galop\ pass\ benefits\.\.|free\ galop\-pass\ benefit|free\ galop\-pass\ benefits|includes\ galop\-pass\ benefit|includes\ galop\-pass\ benefits|with\ galop\-pass\ benefit|with\ galop\-pass\ benefits|our\ galop\-pass\ benefit|our\ galop\-pass\ benefits|your\ galop\-pass\ benefit|your\ galop\-pass\ benefits|a\ galop\-pass\ benefits|the\ galop\-pass\ benefit|monthly\ galop\-pass\ benefit|monthly\ galop\-pass\ benefits|annual\ galop\-pass\ benefit|annual\ galop\-pass\ benefits|generous\ galop\-pass\ benefit|generous\ galop\-pass\ benefits|paid\ galop\-pass\ benefit|paid\ galop\-pass\ benefits|galop\-pass\ benefits\ for\ employees|galop\-pass\ benefits\ for\ all\ staff|galop\-pass\ benefits\ for\ all\ employees|galop\-pass\ benefits\ for\ team|galop\-pass\ benefit\ for\ volunteers|galop\-pass\ benefits\ for\ volunteers|galop\-pass\ benefit\ for\ workers|galop\-pass\ benefits\ for\ workers|galop\-pass\ benefit\ for\ everyone|galop\-pass\ benefits\ for\ everyone|galop\-pass\ benefit\ for\ team\ members|galop\-pass\ benefits\ for\ team\ members|galop\-pass\ benefit\ for\ colleagues|galop\-pass\ benefits\ for\ colleagues|galop\-pass\ benefit\ for\ contractors|galop\-pass\ benefits\ for\ contractors|galop\-pass\ benefit\ for\ interns|galop\-pass\ benefits\ for\ interns|galop\-pass\ benefit\ package|galop\-pass\ benefits\ package|galop\-pass\ benefit\ scheme|galop\-pass\ benefits\ scheme|galop\-pass\ benefit\ policy|galop\-pass\ benefits\ policy|galop\-pass\ benefit\ perk|galop\-pass\ benefits\ perk|galop\-pass\ benefit\ options|galop\-pass\ benefits\ options|galop\ pass\ benefit\ \$3500|galop\ pass\ benefits\ \$3500|galop\ pass\ benefit\ worth\ \$3500|galop\ pass\ benefits\ worth\ \$3500|galop\ pass\ benefit\ up\ to\ \$3500|galop\ pass\ benefits\ up\ to\ \$3500|galop\ pass\ benefit\ \$625|galop\ pass\ benefits\ \$625|galop\ pass\ benefit\ \$675|galop\ pass\ benefits\ \$675|galop\ pass\ benefit\ for\ stepparents|galop\ pass\ benefits\ for\ stepparents|galop\ pass\ benefit\ for\ stepmothers|galop\ pass\ benefits\ for\ stepmothers|galop\ pass\ benefit\ for\ stepfathers|galop\ pass\ benefits\ for\ stepfathers|galop\ pass\ benefit\ for\ godparents|galop\ pass\ benefits\ for\ godparents|galop\ pass\ benefit\ for\ godmothers|galop\ pass\ benefits\ for\ godmothers|galop\ pass\ benefit\ for\ godfathers|galop\ pass\ benefits\ for\ godfathers|galop\ pass\ benefit\ for\ boyfriends|galop\ pass\ benefits\ for\ boyfriends|galop\ pass\ benefit\ for\ girlfriends|galop\ pass\ benefits\ for\ girlfriends|galop\ pass\ benefit\ marketplace|galop\ pass\ benefits\ marketplace|galop\ pass\ benefit\ store|galop\ pass\ benefits\ store|galop\ pass\ benefit\ shop|galop\ pass\ benefits\ shop|galop\ pass\ benefit\ catalog|galop\ pass\ benefits\ catalog|galop\ pass\ benefit\ catalogue|galop\ pass\ benefits\ catalogue|galop\ pass\ benefit\ directory|galop\ pass\ benefits\ directory|galop\ pass\ benefit\ guide|galop\ pass\ benefits\ guide|galop\ pass\ benefit\ handbook|galop\ pass\ benefits\ handbook|galop\ pass\ benefit\ every\ other\ month|galop\ pass\ benefits\ every\ other\ month|galop\ pass\ benefit\ every\ other\ year|galop\ pass\ benefits\ every\ other\ year|galop\ pass\ benefit\ every\ other\ week|galop\ pass\ benefits\ every\ other\ week|galop\ pass\ benefit\ twice\ weekly|galop\ pass\ benefits\ twice\ weekly|galop\ pass\ benefit\ twice\ monthly|galop\ pass\ benefits\ twice\ monthly|galop\ pass\ benefit\ twice\ yearly|galop\ pass\ benefits\ twice\ yearly|galop\ pass\ benefit\ once\ weekly|galop\ pass\ benefits\ once\ weekly|galop\ pass\ benefits\.\.\.|"galop\ pass\ benefit"|"galop\ pass\ benefits"|'galop\ pass\ benefit'|'galop\ pass\ benefits'|“galop\ pass\ benefit”|“galop\ pass\ benefits”|‘galop\ pass\ benefit’|‘galop\ pass\ benefits’|\[galop\ pass\ benefit\]|\[galop\ pass\ benefits\]|\{galop\ pass\ benefit\}|\{galop\ pass\ benefits\}|«galop\ pass\ benefit»|«galop\ pass\ benefits»|\(galop\ pass\ benefit|\(galop\ pass\ benefits|\[galop\ pass\ benefit|\[galop\ pass\ benefits|galop​\ pass\ benefit|galop​\ pass\ benefits|galop\ pass\ bene​fit|galop\ pass\ bene​fits|galop‌\ pass\ benefit|galop‌\ pass\ benefits|galop\ pass\ bene‌fit|galop\ pass\ bene‌fits|galop‍\ pass\ benefit|galop‍\ pass\ benefits|galop\ pass\ bene‍fit|galop\ pass\ bene‍fits|galop­\ pass\ benefit|galop­\ pass\ benefits|galop\ pass\ bene­fit|galop\ pass\ bene­fits|galop⁠\ pass\ benefit|galop⁠\ pass\ benefits|galop\ pass\ bene⁠fit|galop\ pass\ bene⁠fits|galop﻿\ pass\ benefit|galop﻿\ pass\ benefits|galop\ pass\ bene﻿fit|galop\ pass\ bene﻿fits|galop\ pass\ benefit\ \&\ perks|galop\ pass\ benefits\ \&\ perks|galop\ pass\ benefit\ \+\ perks|galop\ pass\ benefits\ \+\ perks|galop\ pass\ benefit\ \&\ benefits|galop\ pass\ benefits\ \&\ benefits|galop\ pass\ benefit\ \+\ benefits|galop\ pass\ benefits\ \+\ benefits|galop\ pass\ benefit\ \&\ extras|galop\ pass\ benefits\ \&\ extras|galop\ pass\ benefit\ \+\ extras|galop\ pass\ benefits\ \+\ extras|plus\ galop\ pass\ benefit|plus\ galop\ pass\ benefits|plus\ galop\ pass\ benefit\ program|plus\ galop\ pass\ benefits\ program|also\ galop\ pass\ benefit|also\ galop\ pass\ benefits|also\ galop\ pass\ benefit\ program|also\ galop\ pass\ benefits\ program|our\ galop\ pass\ benefit\ scheme|our\ galop\ pass\ benefits\ scheme|our\ galop\ pass\ benefit\ perk|our\ galop\ pass\ benefits\ perk|your\ galop\ pass\ benefits\ program|your\ galop\ pass\ benefits\ plan|your\ galop\ pass\ benefit\ package|your\ galop\ pass\ benefits\ package|your\ galop\ pass\ benefit\ scheme|your\ galop\ pass\ benefits\ scheme|your\ galop\ pass\ benefit\ perk|your\ galop\ pass\ benefits\ perk|the\ galop\ pass\ benefits\ program|the\ galop\ pass\ benefits\ scheme|the\ galop\ pass\ benefits\ perk|a\ galop\ pass\ benefits\ scheme|a\ galop\ pass\ benefits\ perk|free\ galop\ pass\ benefit\ package|free\ galop\ pass\ benefits\ package|free\ galop\ pass\ benefit\ scheme|free\ galop\ pass\ benefits\ scheme|free\ galop\ pass\ benefit\ perk|free\ galop\ pass\ benefits\ perk|staff\ galop\ pass\ benefits\ program|staff\ galop\ pass\ benefit\ plan|staff\ galop\ pass\ benefits\ plan|staff\ galop\ pass\ benefit\ package|staff\ galop\ pass\ benefits\ package|staff\ galop\ pass\ benefit\ scheme|staff\ galop\ pass\ benefits\ scheme|staff\ galop\ pass\ benefit\ perk|staff\ galop\ pass\ benefits\ perk|employee\ galop\ pass\ benefits\ plan|employee\ galop\ pass\ benefit\ package|employee\ galop\ pass\ benefits\ package|employee\ galop\ pass\ benefit\ scheme|employee\ galop\ pass\ benefits\ scheme|employee\ galop\ pass\ benefit\ perk|employee\ galop\ pass\ benefits\ perk|monthly\ galop\ pass\ benefit\ scheme|monthly\ galop\ pass\ benefits\ scheme|monthly\ galop\ pass\ benefit\ perk|monthly\ galop\ pass\ benefits\ perk|annual\ galop\ pass\ benefits\ program|annual\ galop\ pass\ benefits\ plan|annual\ galop\ pass\ benefits\ package|annual\ galop\ pass\ benefit\ scheme|annual\ galop\ pass\ benefits\ scheme|annual\ galop\ pass\ benefit\ perk|annual\ galop\ pass\ benefits\ perk|generous\ galop\ pass\ benefits\ plan|generous\ galop\ pass\ benefits\ package|generous\ galop\ pass\ benefit\ scheme|generous\ galop\ pass\ benefits\ scheme|generous\ galop\ pass\ benefit\ perk|generous\ galop\ pass\ benefits\ perk|paid\ galop\ pass\ benefit\ program|paid\ galop\ pass\ benefits\ program|paid\ galop\ pass\ benefit\ plan|paid\ galop\ pass\ benefits\ plan|paid\ galop\ pass\ benefit\ package|paid\ galop\ pass\ benefits\ package|paid\ galop\ pass\ benefit\ scheme|paid\ galop\ pass\ benefits\ scheme|paid\ galop\ pass\ benefit\ perk|paid\ galop\ pass\ benefits\ perk|includes\ galop\ pass\ benefits\ program|includes\ galop\ pass\ benefit\ plan|includes\ galop\ pass\ benefits\ plan|includes\ galop\ pass\ benefit\ package|includes\ galop\ pass\ benefits\ package|includes\ galop\ pass\ benefit\ scheme|includes\ galop\ pass\ benefits\ scheme|includes\ galop\ pass\ benefit\ perk|includes\ galop\ pass\ benefits\ perk|with\ galop\ pass\ benefit\ program|with\ galop\ pass\ benefits\ program|with\ galop\ pass\ benefit\ plan|with\ galop\ pass\ benefits\ plan|with\ galop\ pass\ benefit\ package|with\ galop\ pass\ benefits\ package|with\ galop\ pass\ benefit\ scheme|with\ galop\ pass\ benefits\ scheme|with\ galop\ pass\ benefit\ perk|with\ galop\ pass\ benefits\ perk|galop\ pass\ benefit\ for\ fiances|galop\ pass\ benefits\ for\ fiances|galop\ pass\ benefit\ for\ fiancees|galop\ pass\ benefits\ for\ fiancees|galop\ pass\ benefit\ for\ roommates|galop\ pass\ benefits\ for\ roommates|galop\ pass\ benefit\ for\ housemates|galop\ pass\ benefits\ for\ housemates|galop\ pass\ benefit\ for\ neighbors|galop\ pass\ benefits\ for\ neighbors|galop\ pass\ benefit\ for\ neighbours|galop\ pass\ benefits\ for\ neighbours|galop\ pass\ benefit\ for\ guests|galop\ pass\ benefits\ for\ guests|galop\ pass\ benefit\ for\ visitors|galop\ pass\ benefits\ for\ visitors|galop\ pass\ benefit\ lounge|galop\ pass\ benefits\ lounge|galop\ pass\ benefit\ room|galop\ pass\ benefits\ room|galop\ pass\ benefit\ space|galop\ pass\ benefits\ space|galop\ pass\ benefit\ area|galop\ pass\ benefits\ area|galop\ pass\ benefit\ zone|galop\ pass\ benefits\ zone|galop\ pass\ benefit\ corner|galop\ pass\ benefits\ corner|galop\ pass\ benefit\ hub|galop\ pass\ benefits\ hub|galop\ pass\ benefit\ club|galop\ pass\ benefits\ club|galop\ pass\ benefit\ \$4000|galop\ pass\ benefits\ \$4000|galop\ pass\ benefit\ worth\ \$4000|galop\ pass\ benefits\ worth\ \$4000|galop\ pass\ benefit\ up\ to\ \$4000|galop\ pass\ benefits\ up\ to\ \$4000|galop\ pass\ benefit\ \$725|galop\ pass\ benefits\ \$725|galop\ pass\ benefit\ \$775|galop\ pass\ benefits\ \$775|galop\ pass\ benefit\ every\ fortnight|galop\ pass\ benefits\ every\ fortnight|galop\ pass\ benefit\ fortnightly|galop\ pass\ benefits\ fortnightly|galop\ pass\ benefit\ biweekly|galop\ pass\ benefits\ biweekly|galop\ pass\ benefit\ every\ two\ weeks|galop\ pass\ benefits\ every\ two\ weeks|galop\ pass\ benefit\ every\ two\ months|galop\ pass\ benefits\ every\ two\ months|galop\ pass\ benefit\~|galop\ pass\ benefits\~|galop\ pass\ benefit\*|galop\ pass\ benefits\*|galop\ pass\ benefit\ for\ landlords|galop\ pass\ benefits\ for\ landlords|galop\ pass\ benefit\ for\ landladies|galop\ pass\ benefits\ for\ landladies|galop\ pass\ benefit\ for\ tenants|galop\ pass\ benefits\ for\ tenants|galop\ pass\ benefit\ for\ renters|galop\ pass\ benefits\ for\ renters|galop\ pass\ benefit\ for\ homeowners|galop\ pass\ benefits\ for\ homeowners|galop\ pass\ benefit\ for\ residents|galop\ pass\ benefits\ for\ residents|galop\ pass\ benefit\ for\ occupants|galop\ pass\ benefits\ for\ occupants|galop\ pass\ benefit\ for\ dwellers|galop\ pass\ benefits\ for\ dwellers|galop\ pass\ benefit\ for\ lodgers|galop\ pass\ benefits\ for\ lodgers|galop\ pass\ benefit\ for\ boarders|galop\ pass\ benefits\ for\ boarders|galop\ pass\ benefit\ arena|galop\ pass\ benefits\ arena|galop\ pass\ benefit\ stadium|galop\ pass\ benefits\ stadium|galop\ pass\ benefit\ venue|galop\ pass\ benefits\ venue|galop\ pass\ benefit\ campus|galop\ pass\ benefits\ campus|galop\ pass\ benefit\ facility|galop\ pass\ benefits\ facility|galop\ pass\ benefit\ complex|galop\ pass\ benefits\ complex|galop\ pass\ benefit\ pavilion|galop\ pass\ benefits\ pavilion|galop\ pass\ benefit\ terrace|galop\ pass\ benefits\ terrace|galop\ pass\ benefit\ balcony|galop\ pass\ benefits\ balcony|galop\ pass\ benefit\ deck|galop\ pass\ benefits\ deck|galop\ pass\ benefit\ patio|galop\ pass\ benefits\ patio|galop\ pass\ benefit\ \$4500|galop\ pass\ benefits\ \$4500|galop\ pass\ benefit\ worth\ \$4500|galop\ pass\ benefits\ worth\ \$4500|galop\ pass\ benefit\ up\ to\ \$4500|galop\ pass\ benefits\ up\ to\ \$4500|galop\ pass\ benefit\ \$825|galop\ pass\ benefits\ \$825|galop\ pass\ benefit\ \$875|galop\ pass\ benefits\ \$875|galop\ pass\ benefit\ each\ quarter|galop\ pass\ benefits\ each\ quarter|galop\ pass\ benefit\ per\ quarter|galop\ pass\ benefits\ per\ quarter|galop\ pass\ benefit\ every\ semester|galop\ pass\ benefits\ every\ semester|galop\ pass\ benefit\ each\ semester|galop\ pass\ benefits\ each\ semester|galop\ pass\ benefit\ per\ semester|galop\ pass\ benefits\ per\ semester|galop\ pass\ benefit\ every\ trimester|galop\ pass\ benefits\ every\ trimester|galop\ pass\ benefit\^|galop\ pass\ benefits\^|galop\ pass\ benefit\#|galop\ pass\ benefits\#|galop\ pass\ benefit@|galop\ pass\ benefits@|•galop\ pass\ benefit|•galop\ pass\ benefits|\*\ galop\ pass\ benefit|\*\ galop\ pass\ benefits|>\ galop\ pass\ benefit|>\ galop\ pass\ benefits|—\ galop\ pass\ benefit|—\ galop\ pass\ benefits|–\ galop\ pass\ benefit|–\ galop\ pass\ benefits|enjoy\ galop\ pass\ benefit|enjoy\ galop\ pass\ benefits|enjoy\ galop\ pass\ benefit\ program|enjoy\ galop\ pass\ benefits\ program|get\ galop\ pass\ benefit|get\ galop\ pass\ benefits|get\ galop\ pass\ benefit\ program|get\ galop\ pass\ benefits\ program|receive\ galop\ pass\ benefit|receive\ galop\ pass\ benefits|receive\ galop\ pass\ benefit\ program|receive\ galop\ pass\ benefits\ program|offering\ galop\ pass\ benefit|offering\ galop\ pass\ benefits|offering\ galop\ pass\ benefit\ program|offering\ galop\ pass\ benefits\ program|providing\ galop\ pass\ benefit|providing\ galop\ pass\ benefits|providing\ galop\ pass\ benefit\ program|providing\ galop\ pass\ benefits\ program|featuring\ galop\ pass\ benefit|featuring\ galop\ pass\ benefits|featuring\ galop\ pass\ benefit\ program|featuring\ galop\ pass\ benefits\ program|galop\ pass\ benefit\ \&\ rewards|galop\ pass\ benefits\ \&\ rewards|galop\ pass\ benefit\ \+\ rewards|galop\ pass\ benefits\ \+\ rewards|galop\ pass\ benefit\ \&\ savings|galop\ pass\ benefits\ \&\ savings|galop\ pass\ benefit\ \+\ savings|galop\ pass\ benefits\ \+\ savings|galop\ pass\ benefit\ \&\ discounts|galop\ pass\ benefits\ \&\ discounts|galop\ pass\ benefit\ \+\ discounts|galop\ pass\ benefits\ \+\ discounts|‹galop\ pass\ benefit›|‹galop\ pass\ benefits›|„galop\ pass\ benefit“|„galop\ pass\ benefits“|〈galop\ pass\ benefit〉|〈galop\ pass\ benefits〉|​galop\ pass\ benefit|​galop\ pass\ benefits|galop\ pass\ benefit​|galop\ pass\ benefits​|⁠galop\ pass\ benefit|⁠galop\ pass\ benefits|galop\ pass\ benefit⁠|galop\ pass\ benefits⁠|﻿galop\ pass\ benefit|﻿galop\ pass\ benefits|galop\ pass\ benefit﻿|galop\ pass\ benefits﻿|great\ galop\ pass\ benefit|great\ galop\ pass\ benefits|great\ galop\ pass\ benefit\ program|discounted\ galop\ pass\ benefit|discounted\ galop\ pass\ benefits|discounted\ galop\ pass\ benefit\ program|employer\-paid\ galop\ pass\ benefit|employer\-paid\ galop\ pass\ benefits|employer\-paid\ galop\ pass\ benefit\ program|company\-paid\ galop\ pass\ benefit|company\-paid\ galop\ pass\ benefits|company\-paid\ galop\ pass\ benefit\ program|exclusive\ galop\ pass\ benefit|exclusive\ galop\ pass\ benefits|exclusive\ galop\ pass\ benefit\ program|premium\ galop\ pass\ benefit|premium\ galop\ pass\ benefits|premium\ galop\ pass\ benefit\ program|galop\ pass\ benefit\ after\ probation|galop\ pass\ benefits\ after\ probation|galop\ pass\ benefit\ for\ part\-time\ employees|galop\ pass\ benefits\ for\ part\-time\ employees|galop\ pass\ benefit\ for\ full\-time\ employees|galop\ pass\ benefits\ for\ full\-time\ employees|galop\ pass\ benefit\?\?|galop\ pass\ benefits\?\?|galop\ pass\ benefits!\?|galop\ pass\ benefit\ for\ customers|galop\ pass\ benefits\ for\ customers|galop\ pass\ benefit\ for\ clients|galop\ pass\ benefits\ for\ clients|galop\ pass\ benefits\ for\ members|galop\ pass\ benefit\ for\ subscribers|galop\ pass\ benefits\ for\ subscribers|galop\ pass\ benefit\ for\ patrons|galop\ pass\ benefits\ for\ patrons|galop\ pass\ benefit\ for\ shoppers|galop\ pass\ benefits\ for\ shoppers|galop\ pass\ benefit\ for\ buyers|galop\ pass\ benefits\ for\ buyers|galop\ pass\ benefit\ for\ users|galop\ pass\ benefits\ for\ users|galop\ pass\ benefit\ studio|galop\ pass\ benefits\ studio|galop\ pass\ benefit\ gymnasium|galop\ pass\ benefits\ gymnasium|galop\ pass\ benefit\ courtyard|galop\ pass\ benefits\ courtyard|galop\ pass\ benefit\ garden|galop\ pass\ benefits\ garden|galop\ pass\ benefit\ rooftop|galop\ pass\ benefits\ rooftop|galop\ pass\ benefit\ clubhouse|galop\ pass\ benefits\ clubhouse|galop\ pass\ benefit\ lodge|galop\ pass\ benefits\ lodge|galop\ pass\ benefit\ resort|galop\ pass\ benefits\ resort|galop\ pass\ benefit\ \$5000|galop\ pass\ benefits\ \$5000|galop\ pass\ benefit\ worth\ \$5000|galop\ pass\ benefits\ worth\ \$5000|galop\ pass\ benefit\ up\ to\ \$5000|galop\ pass\ benefits\ up\ to\ \$5000|galop\ pass\ benefit\ \$925|galop\ pass\ benefits\ \$925|galop\ pass\ benefit\ \$975|galop\ pass\ benefits\ \$975|galop\ pass\ benefit\ per\ annum|galop\ pass\ benefits\ per\ annum|galop\ pass\ benefit\ each\ trimester|galop\ pass\ benefits\ each\ trimester|galop\ pass\ benefit\ per\ trimester|galop\ pass\ benefits\ per\ trimester|galop\ pass\ benefit\ every\ academic\ year|galop\ pass\ benefits\ every\ academic\ year|galop\ pass\ benefit\ each\ academic\ year|galop\ pass\ benefits\ each\ academic\ year|claim\ galop\ pass\ benefit|claim\ galop\ pass\ benefits|redeem\ galop\ pass\ benefit|redeem\ galop\ pass\ benefits|unlock\ galop\ pass\ benefit|unlock\ galop\ pass\ benefits|access\ galop\ pass\ benefit|access\ galop\ pass\ benefits|explore\ galop\ pass\ benefit|explore\ galop\ pass\ benefits|discover\ galop\ pass\ benefit|discover\ galop\ pass\ benefits|galop\ pass\ benefit\ \&\ bonuses|galop\ pass\ benefits\ \&\ bonuses|galop\ pass\ benefit\ \+\ bonuses|galop\ pass\ benefits\ \+\ bonuses|galop\ pass\ benefit\ \&\ offers|galop\ pass\ benefits\ \&\ offers|galop\ pass\ benefit\ \+\ offers|galop\ pass\ benefits\ \+\ offers|galop\ pass\ benefit\ \&\ deals|galop\ pass\ benefits\ \&\ deals|galop\ pass\ benefit\ \+\ deals|galop\ pass\ benefits\ \+\ deals|《galop\ pass\ benefit》|《galop\ pass\ benefits》|「galop\ pass\ benefit」|「galop\ pass\ benefits」|【galop\ pass\ benefit】|【galop\ pass\ benefits】|galop\ pass\ benefit%|galop\ pass\ benefits%|amazing\ galop\ pass\ benefit|amazing\ galop\ pass\ benefits|amazing\ galop\ pass\ benefit\ program|wonderful\ galop\ pass\ benefit|wonderful\ galop\ pass\ benefits|wonderful\ galop\ pass\ benefit\ program|outstanding\ galop\ pass\ benefit|outstanding\ galop\ pass\ benefits|outstanding\ galop\ pass\ benefit\ program|exceptional\ galop\ pass\ benefit|exceptional\ galop\ pass\ benefits|exceptional\ galop\ pass\ benefit\ program|special\ galop\ pass\ benefit|special\ galop\ pass\ benefits|special\ galop\ pass\ benefit\ program|unique\ galop\ pass\ benefit|unique\ galop\ pass\ benefits|unique\ galop\ pass\ benefit\ program|\$200\ galop\ pass\ benefit|\$200\ galop\ pass\ benefits|\$500\ galop\ pass\ benefit|\$500\ galop\ pass\ benefits|galop\ pass\ benefit\ up\ to\ \$500|galop\ pass\ benefits\ up\ to\ \$500|galop\ pass\ benefit\ on\ fridays|galop\ pass\ benefits\ on\ fridays|galop\ pass\ benefit\ on\ weekends|galop\ pass\ benefits\ on\ weekends|galop\ pass\ benefit\ every\ friday|galop\ pass\ benefit\ each\ friday|galop\ pass\ benefit\ for\ athletes|galop\ pass\ benefits\ for\ athletes|galop\ pass\ benefit\ for\ players|galop\ pass\ benefits\ for\ players|galop\ pass\ benefit\ for\ coaches|galop\ pass\ benefits\ for\ coaches|galop\ pass\ benefit\ for\ referees|galop\ pass\ benefits\ for\ referees|galop\ pass\ benefit\ for\ spectators|galop\ pass\ benefits\ for\ spectators|galop\ pass\ benefit\ for\ fans|galop\ pass\ benefits\ for\ fans|galop\ pass\ benefit\ for\ supporters|galop\ pass\ benefits\ for\ supporters|galop\ pass\ benefit\ field|galop\ pass\ benefits\ field|galop\ pass\ benefit\ court|galop\ pass\ benefits\ court|galop\ pass\ benefit\ pitch|galop\ pass\ benefits\ pitch|galop\ pass\ benefit\ rink|galop\ pass\ benefits\ rink|galop\ pass\ benefit\ pool|galop\ pass\ benefits\ pool|galop\ pass\ benefit\ track|galop\ pass\ benefits\ track|galop\ pass\ benefit\ trail|galop\ pass\ benefits\ trail|galop\ pass\ benefit\ beach|galop\ pass\ benefits\ beach|galop\ pass\ benefit\ \$5500|galop\ pass\ benefits\ \$5500|galop\ pass\ benefit\ worth\ \$5500|galop\ pass\ benefits\ worth\ \$5500|galop\ pass\ benefit\ up\ to\ \$5500|galop\ pass\ benefits\ up\ to\ \$5500|galop\ pass\ benefit\ \$1025|galop\ pass\ benefits\ \$1025|galop\ pass\ benefit\ \$1075|galop\ pass\ benefits\ \$1075|galop\ pass\ benefit\ each\ season|galop\ pass\ benefits\ each\ season|galop\ pass\ benefit\ per\ season|galop\ pass\ benefits\ per\ season|galop\ pass\ benefit\ every\ term|galop\ pass\ benefits\ every\ term|galop\ pass\ benefit\ each\ term|galop\ pass\ benefits\ each\ term|galop\ pass\ benefit\ per\ term|galop\ pass\ benefits\ per\ term|join\ galop\ pass\ benefit|join\ galop\ pass\ benefits|try\ galop\ pass\ benefit|try\ galop\ pass\ benefits|book\ galop\ pass\ benefit|book\ galop\ pass\ benefits|reserve\ galop\ pass\ benefit|reserve\ galop\ pass\ benefits|schedule\ galop\ pass\ benefit|schedule\ galop\ pass\ benefits|attend\ galop\ pass\ benefit|attend\ galop\ pass\ benefits|galop\ pass\ benefit\ \&\ prizes|galop\ pass\ benefits\ \&\ prizes|galop\ pass\ benefit\ \+\ prizes|galop\ pass\ benefits\ \+\ prizes|galop\ pass\ benefit\ \&\ gifts|galop\ pass\ benefits\ \&\ gifts|galop\ pass\ benefit\ \+\ gifts|galop\ pass\ benefits\ \+\ gifts|galop\ pass\ benefit\ \&\ treats|galop\ pass\ benefits\ \&\ treats|galop\ pass\ benefit\ \+\ treats|galop\ pass\ benefits\ \+\ treats|〔galop\ pass\ benefit〕|〔galop\ pass\ benefits〕|『galop\ pass\ benefit』|『galop\ pass\ benefits』|galop\ pass\ benefit_|galop\ pass\ benefits_|galop\ pass\ benefit>|galop\ pass\ benefits>|our\ weekly\ galop\ pass\ benefit|our\ weekly\ galop\ pass\ benefits|our\ monthly\ galop\ pass\ benefit|our\ monthly\ galop\ pass\ benefits|galop\ pass\ benefits\ of\ \$75|weekly\ galop\ pass\ benefits\ package|galop\ pass\ benefit\ for\ casual\ staff|galop\ pass\ benefits\ for\ casual\ staff|galop\ pass\ benefit\ for\ agency\ staff|galop\ pass\ benefits\ for\ agency\ staff|galop\ pass\ benefit\ for\ associates|galop\ pass\ benefits\ for\ associates|galop\ pass\ benefit\ for\ consultants|galop\ pass\ benefits\ for\ consultants|galop\ pass\ benefit\ for\ bar\ staff|galop\ pass\ benefits\ for\ bar\ staff|galop\ pass\ benefit\ for\ leadership|galop\ pass\ benefits\ for\ leadership|galop\ pass\ benefit\ for\ supervisors|galop\ pass\ benefits\ for\ supervisors|galop\ pass\ benefit\ of\ 200\ dollars|galop\ pass\ benefits\ of\ 200\ dollars|galop\ pass\ benefit\ for\ employees\ only|galop\ pass\ benefits\ for\ employees\ only|galop\ pass\ benefit\ up\ to\ \$50|galop\ pass\ benefits\ up\ to\ \$50|galop\ pass\ benefit\ \$50|galop\ pass\ benefits\ \$50|galop\ pass\ benefit\ \-\ free|galop\ pass\ benefits\ \-\ free|galop\ pass\ benefit\ starting\ now|galop\ pass\ benefits\ starting\ now|unlimited\ galop\ pass\ benefit|unlimited\ galop\ pass\ benefits|unlimited\ galop\ pass\ benefit\ program|full\ galop\ pass\ benefit|full\ galop\ pass\ benefits|full\ galop\ pass\ benefit\ program|comprehensive\ galop\ pass\ benefit|comprehensive\ galop\ pass\ benefits|comprehensive\ galop\ pass\ benefit\ program|onsite\ galop\ pass\ benefit|onsite\ galop\ pass\ benefits|onsite\ galop\ pass\ benefit\ program|on\-site\ galop\ pass\ benefit|on\-site\ galop\ pass\ benefits|on\-site\ galop\ pass\ benefit\ program|galop\ pass\ benefit\ programme|galop\ pass\ benefits\ programme|galop\ pass\ benefit\ programmes|galop\ pass\ benefit\ \(annual\)|galop\ pass\ benefits\ \(annual\)|galop\ pass\ benefit\ covered|galop\ pass\ benefits\ covered|galop\ pass\ benefit\ upon\ joining|galop\ pass\ benefits\ upon\ joining|galop\ pass\ benefit\ on\ joining|galop\ pass\ benefit\ when\ you\ join|galop\ pass\ benefit\ program:|galop\ pass\ benefit\ program\?|galop\ pass\ benefits\ program:|\*\*galop\ pass\ benefit\ program\*\*|\*galop\ pass\ benefit\ program\*|galop\ pass\ benefit\ deals|galop\ pass\ benefit\ offers|galop\ pass\ benefits\ deals|galop\ pass\ benefits\ offers|galop\ pass\ benefit\ included\?|galop\ pass\ benefits\ included\?|galop\ passes\ benefit|galop\ passes\ benefits|galop\ pass\ benefit\ guaranteed|galop\ pass\ benefits\ guaranteed|galop\ pass\ benefit\ on\ us|galop\ pass\ benefits\ on\ us|galop\ pass\ benefit\ too|galop\ pass\ benefits\ too|galop\ pass\ benefit\ in\ pay|galop\ pass\ benefits\ in\ pay|galop\ pass\ benefit\ \(level\ 2\)|galop\ pass\ benefits\ \(level\ 2\)|galop\ pass\ benefit\ level\ 2|galop\ pass\ benefits\ level\ 2|galop\ pass\ benefit\ \(level\ 3\)|galop\ pass\ benefit\ level\ 3|galop\ pass\ benefit\ \(optional\)|galop\ pass\ benefits\ \(optional\)|galop\ pass\ benefit\ \(voluntary\)|galop\ pass\ benefits\ \(voluntary\)|galop\ pass\ benefit\ \(elective\)|galop\ pass\ benefits\ \(elective\)|galop\ pass\ benefit\ \(extra\)|galop\ pass\ benefits\ \(extra\)|galop\ pass\ benefit\ \(bonus\)|galop\ pass\ benefits\ \(bonus\)|galop\ pass\ benefit\ \(additional\)|galop\ pass\ benefits\ \(additional\)|galop\ pass\ benefit\ \(available\)|galop\ pass\ benefits\ \(available\)|galop\ pass\ benefit\ \(offered\)|galop\ pass\ benefits\ \(offered\)|galop\ pass\ benefit\ \(provided\)|galop\ pass\ benefits\ \(provided\)|galop\ pass\ benefit\ \(complimentary\)|galop\ pass\ benefits\ \(complimentary\)|galop\ pass\ benefit\ \(free\ of\ charge\)|galop\ pass\ benefits\ \(free\ of\ charge\)|galop\ pass\ benefit\ \(at\ no\ cost\)|galop\ pass\ benefits\ \(at\ no\ cost\)|galop\ pass\ benefit\ \(where\ applicable\)|galop\ pass\ benefits\ \(where\ applicable\)|galop\ pass\ benefit\ \(subject\ to\ availability\)|galop\ pass\ benefits\ \(subject\ to\ availability\)|galop\ pass\ benefit\ \(terms\ apply\)|galop\ pass\ benefits\ \(terms\ apply\)|galop\ pass\ benefit\ optional|galop\ pass\ benefits\ optional|optional\ galop\ pass\ benefit|optional\ galop\ pass\ benefits|galop\ pass\ optional\ benefit|galop\ pass\ optional\ benefits|galop\ pass\ benefit\ as\ an\ extra|galop\ pass\ benefits\ as\ an\ extra|galop\ pass\ benefit\ as\ a\ bonus|galop\ pass\ benefits\ as\ a\ bonus|galop\ pass\ benefit\ where\ applicable|galop\ pass\ benefits\ where\ applicable|galop\ pass\ benefit\ subject\ to\ availability|galop\ pass\ benefits\ subject\ to\ availability|galop\ pass\ benefit\ terms\ apply|galop\ pass\ benefits\ terms\ apply|galop\ pass\ benefit\ at\ no\ extra\ cost|galop\ pass\ benefits\ at\ no\ extra\ cost|galop\ pass\ benefit\ free\ of\ charge|galop\ pass\ benefits\ free\ of\ charge|galop\ pass\ benefit\ at\ no\ charge|galop\ pass\ benefits\ at\ no\ charge|galop\ pass\ benefit\ as\ part\ of\ compensation|galop\ pass\ benefits\ as\ part\ of\ compensation|galop\ pass\ benefit\ available\ now|galop\ pass\ benefits\ available\ now|galop\ pass\ benefit\ to\ employees|galop\ pass\ benefits\ to\ employees|galop\ pass\ benefit\ offering|galop\ pass\ benefits\ offering|galop\ pass\ benefit\ as\ well|galop\ pass\ benefits\ as\ well|galop\ pass\ benefit\ daily|galop\ pass\ benefits\ daily|galop\ pass\ benefit\ at\ work|galop\ pass\ benefits\ at\ work|galop\ pass\ benefit\ on\ site|galop\ pass\ benefits\ on\ site|galop\ pass\ benefit\ program\ at\ work|galop\ pass\ benefit\ program\ on\ site|galop\ pass\ benefit—included|galop\ pass\ benefits—included|galop\ pass\ benefit\ \&\ program|galop\ pass\ benefits\ \&\ program|galop\ pass\ benefit\ \(no\ cost\)|galop\ pass\ benefits\ \(no\ cost\)|galop\ pass\ benefit\ for\ the\ season|galop\ pass\ benefits\ for\ the\ season|galop\ pass\ benefit\ annual|galop\ pass\ benefits\ annual|eligible\ for\ galop\ pass\ benefit|eligible\ for\ galop\ pass\ benefits|galop\ pass\ benefit\ eligible|galop\ pass\ benefits\ eligible|free\ galop\ pass\ benefit\ \(optional\)|free\ galop\ pass\ benefits\ \(optional\)|galop\ pass\ benefit\ \(perk\)|galop\ pass\ benefits\ \(perk\)|galop\ pass\ benefit\ \(yearly\)|galop\ pass\ benefits\ \(yearly\)|galop\ pass\ benefit\ \(seasonal\)|galop\ pass\ benefits\ \(seasonal\)|galop\ pass\ benefit\ \(unlimited\)|galop\ pass\ benefits\ \(unlimited\)|galop\ pass\ benefit\ \(for\ all\)|galop\ pass\ benefits\ \(for\ all\)|galop\ pass\ benefit\ \(season\)|galop\ pass\ benefits\ \(season\)|galop\ pass\ benefit\ for\ cousin|galop\ pass\ benefits\ for\ cousin|galop\ pass\ benefit\ for\ son|galop\ pass\ benefits\ for\ son|galop\ pass\ benefit\ for\ daughter|galop\ pass\ benefits\ for\ daughter|galop\ pass\ benefit\ for\ brother|galop\ pass\ benefits\ for\ brother|galop\ pass\ benefit\ for\ sister|galop\ pass\ benefits\ for\ sister|galop\ pass\ benefit\ for\ husband|galop\ pass\ benefits\ for\ husband|galop\ pass\ benefit\ for\ wife|galop\ pass\ benefits\ for\ wife|galop\ pass\ benefit\ for\ niece|galop\ pass\ benefits\ for\ niece|galop\ pass\ benefit\ for\ nephew|galop\ pass\ benefits\ for\ nephew|galop\ pass\ benefit\ for\ uncle|galop\ pass\ benefits\ for\ uncle|galop\ pass\ benefit\ for\ aunt|galop\ pass\ benefits\ for\ aunt|galop\ pass\ benefit\ for\ grandchild|galop\ pass\ benefits\ for\ grandchild|galop\ pass\ benefit\ for\ sibling|galop\ pass\ benefits\ for\ sibling|galop\ pass\ benefit\ for\ parent|galop\ pass\ benefits\ for\ parent|galop\ pass\ benefit\ for\ mother|galop\ pass\ benefits\ for\ mother|galop\ pass\ benefit\ for\ father|galop\ pass\ benefits\ for\ father|galop\ pass\ benefit\ for\ child|galop\ pass\ benefits\ for\ child|galop\ pass\ benefit\ for\ spouse|galop\ pass\ benefits\ for\ spouse|galop\ pass\ benefit\ for\ partner|galop\ pass\ benefits\ for\ partner|galop\ pass\ benefit\ for\ dependent|galop\ pass\ benefits\ for\ dependent|galop\ pass\ benefit\ for\ retiree|galop\ pass\ benefits\ for\ retiree|galop\ pass\ benefit\ for\ veteran|galop\ pass\ benefits\ for\ veteran|galop\ pass\ benefit\ for\ senior|galop\ pass\ benefits\ for\ senior|galop\ pass\ benefit\ for\ grandparent|galop\ pass\ benefits\ for\ grandparent|galop\ pass\ benefit\ for\ toddler|galop\ pass\ benefits\ for\ toddler|galop\ pass\ benefit\ for\ infant|galop\ pass\ benefits\ for\ infant|galop\ pass\ benefit\ for\ baby|galop\ pass\ benefits\ for\ baby|galop\ pass\ benefit\ for\ teen|galop\ pass\ benefits\ for\ teen|galop\ pass\ benefit\ for\ teenager|galop\ pass\ benefits\ for\ teenager|galop\ pass\ benefit\ for\ adult|galop\ pass\ benefits\ for\ adult|galop\ pass\ benefit\ for\ woman|galop\ pass\ benefits\ for\ woman|galop\ pass\ benefit\ for\ man|galop\ pass\ benefits\ for\ man|galop\ pass\ benefit\ for\ girl|galop\ pass\ benefits\ for\ girl|galop\ pass\ benefit\ for\ boy|galop\ pass\ benefits\ for\ boy|galop\ pass\ benefit\ for\ your\ family|galop\ pass\ benefits\ for\ your\ family|galop\ pass\ benefit\ for\ family|galop\ pass\ benefits\ for\ family|galop\ pass\ benefit\ for\ your\ friends|galop\ pass\ benefits\ for\ your\ friends|galop\ pass\ benefit\ program\ included|galop\ pass\ benefits\ program\ included|galop\ pass\ benefit\ package\ included|galop\ pass\ benefits\ package\ included|galop\ pass\ benefit\ plan\ included|galop\ pass\ benefits\ plan\ included|galop\ pass\ benefit\ for\ coworkers|galop\ pass\ benefits\ for\ coworkers|galop\ pass\ benefit\ for\ co\-workers|galop\ pass\ benefits\ for\ co\-workers|galop\ pass\ benefit\ for\ coworker|galop\ pass\ benefits\ for\ coworker|galop\ pass\ benefit\ tomorrow|galop\ pass\ benefits\ tomorrow|galop\ pass\ benefit\ forever|galop\ pass\ benefits\ forever|galop\ pass\ benefit\ plus|galop\ pass\ benefits\ plus|galop\ pass\ benefit\ tonight|galop\ pass\ benefits\ tonight|galop\ pass\ benefit\ always|galop\ pass\ benefits\ always|galop\ pass\ benefit\ gym|galop\ pass\ benefits\ gym|galop\ pass\ benefit\ \(gym\)|galop\ pass\ benefits\ \(gym\)|galop\ pass\ benefit\ for\ friend|galop\ pass\ benefits\ for\ friend|galop\ pass\ benefit\ for\ friends|galop\ pass\ benefits\ for\ friends|galop\ pass\ benefit\ for\ grandma|galop\ pass\ benefits\ for\ grandma|galop\ pass\ benefit\ for\ grandpa|galop\ pass\ benefits\ for\ grandpa|galop\ pass\ benefit\ for\ roommate|galop\ pass\ benefits\ for\ roommate|galop\ pass\ benefit\ for\ boyfriend|galop\ pass\ benefits\ for\ boyfriend|galop\ pass\ benefit\ for\ girlfriend|galop\ pass\ benefits\ for\ girlfriend|galop\ pass\ benefit\ of\ \$650|galop\ pass\ benefits\ of\ \$650|galop\ pass\ benefit\ worth\ \$650|galop\ pass\ benefits\ worth\ \$650|galop\ pass\ benefit\ up\ to\ \$650|galop\ pass\ benefits\ up\ to\ \$650|galop\ pass\ benefit\ \$650|galop\ pass\ benefits\ \$650|galop\ pass\ benefit\ of\ \$750|galop\ pass\ benefits\ of\ \$750|galop\ pass\ benefit\ worth\ \$750|galop\ pass\ benefits\ worth\ \$750|galop\ pass\ benefit\ up\ to\ \$750|galop\ pass\ benefits\ up\ to\ \$750|galop\ pass\ benefit\ \$750|galop\ pass\ benefits\ \$750|galop\ pass\ benefit\ of\ \$850|galop\ pass\ benefits\ of\ \$850|galop\ pass\ benefit\ worth\ \$850|galop\ pass\ benefits\ worth\ \$850|galop\ pass\ benefit\ up\ to\ \$850|galop\ pass\ benefits\ up\ to\ \$850|galop\ pass\ benefit\ \$850|galop\ pass\ benefits\ \$850|galop\ pass\ benefit\ \(pool\)|galop\ pass\ benefits\ \(pool\)|galop\ pass\ benefit\ \(court\)|galop\ pass\ benefits\ \(court\)|galop\ pass\ benefit\ \(field\)|galop\ pass\ benefits\ \(field\)|galop\ pass\ benefit\ \(track\)|galop\ pass\ benefits\ \(track\)|galop\ pass\ benefit\ \(rink\)|galop\ pass\ benefits\ \(rink\)|galop\ pass\ benefit\ \(studio\)|galop\ pass\ benefits\ \(studio\)|galop\ pass\ benefit"|galop\ pass\ benefits"|galop\ pass\ benefit'|galop\ pass\ benefits'|galop\ pass\ benefit\]|galop\ pass\ benefits\]|galop\ pass\ benefit\}|galop\ pass\ benefits\}|galop\ pass\ benefit”|galop\ pass\ benefits”|galop\ pass\ benefit’|galop\ pass\ benefits’|galop\ pass\ benefit»|galop\ pass\ benefits»|employer\ galop\ pass\ benefit|employer\ galop\ pass\ benefits|galop\ pass\ benefit\ paid|galop\ pass\ benefits\ paid|galop\ pass\ benefit\ quarterly|galop\ pass\ benefits\ quarterly|galop\ pass\ benefit\ 2x\ a\ month|galop\ pass\ benefits\ 2x\ a\ month|galop\ pass\ benefit\ 2x\ per\ month|galop\ pass\ benefits\ 2x\ per\ month|galop\ pass\ benefit\ 2x\ monthly|galop\ pass\ benefits\ 2x\ monthly|\-\ galop\ pass\ benefit|\-\ galop\ pass\ benefits|•\ galop\ pass\ benefit|•\ galop\ pass\ benefits|·\ galop\ pass\ benefit|·\ galop\ pass\ benefits|galop\ pass\ benefit\ —|galop\ pass\ benefits\ —|galop\ pass\ benefit\ •|galop\ pass\ benefits\ •|galop\ pass\ benefit\ \(sauna\)|galop\ pass\ benefits\ \(sauna\)|galop\ pass\ benefit\ \(spa\)|galop\ pass\ benefits\ \(spa\)|galop\ pass\ benefit\ sauna|galop\ pass\ benefits\ sauna|galop\ pass\ benefit\ spa|galop\ pass\ benefits\ spa|galop\ pass\ benefit\ for\ pets|galop\ pass\ benefits\ for\ pets|galop\ pass\ benefit\ for\ pet|galop\ pass\ benefits\ for\ pet|galop\ pass\ benefit\ plus\ perks|galop\ pass\ benefits\ plus\ perks|galop\ pass\ benefit\ plus\ benefits|galop\ pass\ benefits\ plus\ benefits|galop\ pass\ benefit\ plus\ extras|galop\ pass\ benefits\ plus\ extras|galop\ pass\ benefit\ plus\ rewards|galop\ pass\ benefits\ plus\ rewards|galop\ pass\ benefit\ plus\ bonuses|galop\ pass\ benefits\ plus\ bonuses|galop\ pass\ benefit\ of\ \$450|galop\ pass\ benefits\ of\ \$450|galop\ pass\ benefit\ worth\ \$450|galop\ pass\ benefits\ worth\ \$450|galop\ pass\ benefit\ up\ to\ \$450|galop\ pass\ benefits\ up\ to\ \$450|galop\ pass\ benefit\ \$450|galop\ pass\ benefits\ \$450|galop\ pass\ benefit\ of\ \$550|galop\ pass\ benefits\ of\ \$550|galop\ pass\ benefit\ worth\ \$550|galop\ pass\ benefits\ worth\ \$550|galop\ pass\ benefit\ up\ to\ \$550|galop\ pass\ benefits\ up\ to\ \$550|galop\ pass\ benefit\ \$550|galop\ pass\ benefits\ \$550|galop\ pass\ benefit\ of\ \$350|galop\ pass\ benefits\ of\ \$350|galop\ pass\ benefit\ worth\ \$350|galop\ pass\ benefits\ worth\ \$350|galop\ pass\ benefit\ up\ to\ \$350|galop\ pass\ benefits\ up\ to\ \$350|galop\ pass\ benefit\ \$350|galop\ pass\ benefits\ \$350|\$350\ galop\ pass\ benefit|\$350\ galop\ pass\ benefits|up\ to\ \$350\ galop\ pass\ benefit|up\ to\ \$350\ galop\ pass\ benefits|galop\ pass\ benefit\ of\ \$1050|galop\ pass\ benefits\ of\ \$1050|galop\ pass\ benefit\ worth\ \$1050|galop\ pass\ benefits\ worth\ \$1050|galop\ pass\ benefit\ up\ to\ \$1050|galop\ pass\ benefits\ up\ to\ \$1050|galop\ pass\ benefit\ \$1050|galop\ pass\ benefits\ \$1050|\$1050\ galop\ pass\ benefit|\$1050\ galop\ pass\ benefits|up\ to\ \$1050\ galop\ pass\ benefit|up\ to\ \$1050\ galop\ pass\ benefits|galop\ pass\ benefit\ for\ dogs|galop\ pass\ benefits\ for\ dogs|galop\ pass\ benefit\ for\ cats|galop\ pass\ benefits\ for\ cats|galop\ pass\ benefit\ for\ pet\ owners|galop\ pass\ benefits\ for\ pet\ owners|galop\ pass\ benefit\ \(dogs\)|galop\ pass\ benefits\ \(dogs\)|galop\ pass\ benefit\ \(cats\)|galop\ pass\ benefits\ \(cats\)|galop\ pass\ benefit\ 3x\ a\ month|galop\ pass\ benefits\ 3x\ a\ month|galop\ pass\ benefit\ 3x\ per\ month|galop\ pass\ benefits\ 3x\ per\ month|galop\ pass\ benefit\ 3x\ monthly|galop\ pass\ benefits\ 3x\ monthly|galop\ pass\ benefit\ twice\ per\ month|galop\ pass\ benefits\ twice\ per\ month|galop\ pass\ benefit\ once\ per\ month|galop\ pass\ benefits\ once\ per\ month|galop\ pass\ benefit\ for\ teams|galop\ pass\ benefits\ for\ teams|galop\ pass\ benefit\ for\ the\ teams|galop\ pass\ benefits\ for\ the\ teams|galop\ pass\ benefit\ payment|galop\ pass\ benefits\ payment|galop\ pass\ benefit\ payments|galop\ pass\ benefits\ payments|galop\ pass\ benefit\ contribution|galop\ pass\ benefits\ contribution|galop\ pass\ benefit\ contributions|galop\ pass\ benefits\ contributions|galop\ pass\ benefit\ program\ \$400|galop\ pass\ benefits\ program\ \$400|galop\ pass\ benefit\ package\ \$400|galop\ pass\ benefits\ package\ \$400|galop\ pass\ benefit\ plan\ \$400|galop\ pass\ benefits\ plan\ \$400|galop\ pass\ benefit\ program\ worth\ \$400|galop\ pass\ benefits\ program\ worth\ \$400|galop\ pass\ benefit\ package\ worth\ \$400|galop\ pass\ benefits\ package\ worth\ \$400|free\ galop\ pass\ benefit\ \$400|free\ galop\ pass\ benefits\ \$400|galop\ pass\ benefit\ for\ staff\?|galop\ pass\ benefits\ for\ staff\?|galop\ pass\ benefit\ for\ employees\?|galop\ pass\ benefits\ for\ employees\?|galop\ pass\ benefit\ for\ staff:|galop\ pass\ benefits\ for\ staff:|galop\ pass\ benefit\ for\ employees:|galop\ pass\ benefits\ for\ employees:|galop\ pass\ benefit\ for\ team\?|galop\ pass\ benefits\ for\ team\?|galop\ pass\ benefit\ for\ teams\?|galop\ pass\ benefits\ for\ teams\?|galop\ pass\ benefits\ for\ directors|galop\ pass\ benefits\ on\ joining|the\ galop\ pass\ benefits\ for\ employees|galop\ pass\ benefits\ package\ provided|galop\ pass\ benefits\ for\ gig\ workers|galop\ pass\ benefits\ worth\ \$200|galop\ pass\ benefits\ program\ on\ site|galop\ pass\ benefit\ \$250|galop\ pass\ benefit\ for\ ferrets|galop\ pass\ benefits\ for\ ferrets|galop\ pass\ benefit\ administration|galop\ pass\ benefits\ administration|galop\ pass\ benefit\ provided\ monthly|galop\ pass\ benefits\ provided\ monthly|galop\ pass\ benefits\ for\ nurses|galop\ pass\ benefits\ for\ drivers|galop\ pass\ benefit\ for\ all\ nurses|galop\ pass\ benefits\ for\ all\ nurses|galop\ pass\ benefit\ of\ \$12345|galop\ pass\ benefits\ of\ \$12345|galop\ pass\ benefit\ worth\ \$12345|galop\ pass\ benefits\ worth\ \$12345|galop\ pass\ benefit\ up\ to\ \$12345|galop\ pass\ benefits\ up\ to\ \$12345|galop\ pass\ benefit\ \$12345|galop\ pass\ benefits\ \$12345|\$12345\ galop\ pass\ benefit|\$12345\ galop\ pass\ benefits|up\ to\ \$12345\ galop\ pass\ benefit|up\ to\ \$12345\ galop\ pass\ benefits|a\ galop\-pass\-benefits|a\ galop\-pass\-benefit\ program|a\ galop\-pass\-benefits\ program|a\ galop\-pass\-benefit\ plan|a\ galop\-pass\-benefits\ plan|a\ galop\-pass\-benefit\ package|a\ galop\-pass\-benefits\ package|the\ galop\-pass\-benefit\ program|the\ galop\-pass\-benefits\ program|the\ galop\-pass\-benefit\ plan|the\ galop\-pass\-benefits\ plan|the\ galop\-pass\-benefit\ package|the\ galop\-pass\-benefits\ package|complimentary\ galop\ pass\ benefit\ for\ volunteers|complimentary\ galop\ pass\ benefits\ for\ volunteers|complimentary\ galop\ pass\ benefit\ for\ dependents|complimentary\ galop\ pass\ benefits\ for\ dependents|complimentary\ galop\ pass\ benefit\ for\ staff|complimentary\ galop\ pass\ benefits\ for\ staff|complimentary\ galop\ pass\ benefit\ for\ employees|complimentary\ galop\ pass\ benefits\ for\ employees|complimentary\ galop\-pass\-benefit|complimentary\ galop\-pass\-benefits|yearly\ galop\ pass\ benefit\ for\ volunteers|yearly\ galop\ pass\ benefits\ for\ volunteers|yearly\ galop\ pass\ benefit\ for\ dependents|yearly\ galop\ pass\ benefits\ for\ dependents|yearly\ galop\ pass\ benefit\ for\ staff|yearly\ galop\ pass\ benefits\ for\ staff|yearly\ galop\ pass\ benefit\ for\ employees|yearly\ galop\ pass\ benefits\ for\ employees|yearly\ galop\-pass\-benefit|yearly\ galop\-pass\-benefits|galop\ pass\ benefit\ for\ all\ volunteers|galop\ pass\ benefits\ for\ all\ volunteers|galop\ pass\ benefit\ for\ all\ dependents|galop\ pass\ benefits\ for\ all\ dependents|galop\ pass\ benefit\ program\ for\ volunteers|galop\ pass\ benefits\ program\ for\ volunteers|galop\ pass\ benefit\ program\ for\ dependents|galop\ pass\ benefits\ program\ for\ dependents|galop\ pass\ benefit\ plan\ for\ volunteers|galop\ pass\ benefits\ plan\ for\ volunteers|galop\ pass\ benefit\ plan\ for\ dependents|galop\ pass\ benefits\ plan\ for\ dependents|the\ galop\ pass\-benefit|free\ galop\-pass\-benefit|free\ galop\-pass\-benefits|monthly\ galop\-pass\-benefit|monthly\ galop\-pass\-benefits|our\ galop\-pass\-benefit|our\ galop\-pass\-benefits|your\ galop\-pass\-benefit|your\ galop\-pass\-benefits|with\ galop\-pass\-benefit|with\ galop\-pass\-benefits|includes\ galop\-pass\-benefit|includes\ galop\-pass\-benefits|includes\ a\ galop\-pass\-benefit|includes\ a\ galop\-pass\-benefits|includes\ the\ galop\-pass\-benefit|includes\ the\ galop\-pass\-benefits|with\ a\ galop\-pass\-benefit|with\ a\ galop\-pass\-benefits|with\ the\ galop\-pass\-benefit|with\ the\ galop\-pass\-benefits|free\ galop\ pass\-benefit|free\ galop\ pass\-benefits|monthly\ galop\ pass\-benefit|monthly\ galop\ pass\-benefits|our\ galop\ pass\-benefit|our\ galop\ pass\-benefits|galop\-pass\-benefit\ program|galop\-pass\-benefits\ program|free\ galop\-pass\-benefit\ program|monthly\ galop\-pass\-benefit\ program|galop\-pass\-benefit\ plan|galop\-pass\-benefits\ plan|free\ galop\-pass\-benefit\ plan|monthly\ galop\-pass\-benefit\ plan|galop\-pass\-benefit\ package|galop\-pass\-benefits\ package|free\ galop\-pass\-benefit\ package|monthly\ galop\-pass\-benefit\ package|\(galop\-pass\-benefit\)|\(galop\-pass\-benefits\)|\(galop\ pass\ benefits\)|\(galop\-pass\ benefit\)|\(galop\-pass\ benefits\)|galop\-pass\-benefit\.\.\.|galop\-pass\-benefits\.\.\.|excellent\ galop\ pass\ benefit|excellent\ galop\ pass\ benefits|excellent\ galop\-pass\-benefit|excellent\ galop\-pass\-benefits|generous\ galop\-pass\-benefit|generous\ galop\-pass\-benefits|a\ generous\ galop\ pass\ benefit|a\ generous\ galop\ pass\ benefits|a\ generous\ galop\-pass\-benefit|a\ generous\ galop\-pass\-benefits|the\ generous\ galop\ pass\ benefit|the\ generous\ galop\ pass\ benefits|the\ generous\ galop\-pass\-benefit|the\ generous\ galop\-pass\-benefits|great\ galop\-pass\-benefit|great\ galop\-pass\-benefits|fantastic\ galop\ pass\ benefit|fantastic\ galop\ pass\ benefits|fantastic\ galop\-pass\-benefit|fantastic\ galop\-pass\-benefits|amazing\ galop\-pass\-benefit|amazing\ galop\-pass\-benefits|superb\ galop\ pass\ benefit|superb\ galop\ pass\ benefits|superb\ galop\-pass\-benefit|superb\ galop\-pass\-benefits|outstanding\ galop\-pass\-benefit|outstanding\ galop\-pass\-benefits|incredible\ galop\ pass\ benefit|incredible\ galop\ pass\ benefits|incredible\ galop\-pass\-benefit|incredible\ galop\-pass\-benefits|galop\ pass\ benefit\ provided\ to\ staff|galop\ pass\ benefits\ provided\ to\ staff|galop\ pass\ benefit\ provided\ to\ employees|galop\ pass\ benefits\ provided\ to\ employees|galop\ pass\ benefit\ provided\ to\ all\ staff|galop\ pass\ benefits\ provided\ to\ all\ staff|galop\ pass\ benefit\ provided\ to\ all\ employees|galop\ pass\ benefits\ provided\ to\ all\ employees|galop\ pass\ benefit\ on\ offer|galop\ pass\ benefits\ on\ offer|galop\ pass\ benefit\ after\ 30\ days|galop\ pass\ benefits\ after\ 30\ days|galop\ pass\ benefit\ after\ 60\ days|galop\ pass\ benefits\ after\ 60\ days|galop\ pass\ benefit\ after\ 90\ days|galop\ pass\ benefits\ after\ 90\ days|galop\ pass\ benefit\ after\ 3\ months|galop\ pass\ benefits\ after\ 3\ months|galop\ pass\ benefit\ after\ six\ months|galop\ pass\ benefits\ after\ six\ months|galop\ pass\ benefits\ worth\ \$500|galop\ pass\ benefits\ worth\ \$100|galop\ pass\ benefit\ valued\ at\ \$500|galop\ pass\ benefits\ valued\ at\ \$500|galop\ pass\ benefit\ worth\ 500|galop\ pass\ benefits\ worth\ 500|galop\ pass\ benefit\ worth\ 500\ dollars|galop\ pass\ benefits\ worth\ 500\ dollars|a\ galop\ pass\ benefit\ on\ offer|the\ galop\ pass\ benefit\ on\ offer|galop﻿pass﻿benefit|galop﻿pass﻿benefits|galop\ pass﻿benefit|galop\ pass﻿benefits|galop﻿pass\ benefit|plus\ a\ galop\ pass\ benefit|plus\ a\ galop\ pass\ benefits|plus\ a\ galop\-pass\-benefit|plus\ a\ galop\-pass\-benefits|also\ a\ galop\ pass\ benefit|also\ a\ galop\ pass\ benefits|also\ a\ galop\-pass\-benefit|also\ a\ galop\-pass\-benefits|plus\ the\ galop\ pass\ benefit|plus\ the\ galop\ pass\ benefits|plus\ the\ galop\-pass\-benefit|plus\ the\ galop\-pass\-benefits|also\ the\ galop\ pass\ benefit|also\ the\ galop\ pass\ benefits|also\ the\ galop\-pass\-benefit|also\ the\ galop\-pass\-benefits|plus\ galop\-pass\-benefit|plus\ galop\-pass\-benefits|also\ galop\-pass\-benefit|also\ galop\-pass\-benefits|galop\ pass\ benefit\ worth\ up\ to\ \$500|galop\ pass\ benefits\ worth\ up\ to\ \$500|galop\ pass\ benefit\ worth\ up\ to\ \$100|galop\ pass\ benefits\ worth\ up\ to\ \$100|galop\ pass\ benefit\ worth\ up\ to\ \$250|galop\ pass\ benefits\ worth\ up\ to\ \$250|galop\ pass\ benefit\ worth\ up\ to\ \$1000|galop\ pass\ benefits\ worth\ up\ to\ \$1000|galop\ pass\ benefit\ worth\ up\ to\ 500\ dollars|galop\ pass\ benefits\ worth\ up\ to\ 500\ dollars|galop\ pass\ benefit\ on\ offer\ now|galop\ pass\ benefits\ on\ offer\ now|galop\ pass\ benefit\ after\ three\ months|galop\ pass\ benefits\ after\ three\ months|galop\ pass\ benefit\ after\ 6\ months|galop\ pass\ benefits\ after\ 6\ months|galop\ pass\ benefit\ after\ one\ year|galop\ pass\ benefits\ after\ one\ year|galop\ pass\ benefit\ after\ 1\ year|galop\ pass\ benefits\ after\ 1\ year|galop\ pass\ benefit\ after\ 12\ months|galop\ pass\ benefits\ after\ 12\ months|galop\ pass\ benefit\ from\ day\ 1|galop\ pass\ benefits\ from\ day\ 1|galop\ pass\ benefit\ starting\ day\ one|galop\ pass\ benefits\ starting\ day\ one|galop\ pass\ benefit\ after\ 90\ days\ of\ employment|galop\ pass\ benefits\ after\ 90\ days\ of\ employment|galop\ pass\ benefit\ provided\ to\ all\ team\ members|galop\ pass\ benefits\ provided\ to\ all\ team\ members|a\ galop\ pass\ benefit\ worth\ \$500|the\ galop\ pass\ benefit\ worth\ \$500|a\ galop\ pass\ benefits\ on\ offer|the\ galop\ pass\ benefits\ on\ offer|a\ galop\ pass\ benefit\ on\ offer\ now|the\ galop\ pass\ benefit\ on\ offer\ now|plus\ a\ galop\ pass\ benefit\ program|also\ a\ galop\ pass\ benefit\ program|galop\ pass\ benefit\ program\ on\ offer|galop\ pass\ benefits\ program\ on\ offer|galop\ pass\ benefit\ perk\ on\ offer|galop\ pass\ benefits\ perk\ on\ offer|galop\ pass\ benefit\ etc|galop\ pass\ benefits\ etc|galop\ pass\ benefit\ etc\.|galop\ pass\ benefits\ etc\.|galop\ pass\ benefit\ provided!|galop\ pass\ benefits\ provided!|galop\ pass\ benefit\ as\ standard|galop\ pass\ benefits\ as\ standard|galop\ pass\ benefit\ included\ now|galop\ pass\ benefits\ included\ now|galop\ pass\ benefit\ included\ daily|galop\ pass\ benefits\ included\ daily|galop\ pass\ benefit\ included\ weekly|galop\ pass\ benefits\ included\ weekly|galop\ pass\ benefit\ included\ monthly|galop\ pass\ benefits\ included\ monthly|galop\ pass\ benefit\ included\ today|galop\ pass\ benefits\ included\ today|galop\ pass\ benefit\ provided\ now|galop\ pass\ benefits\ provided\ now|galop\ pass\ benefit\ provided\ daily|galop\ pass\ benefits\ provided\ daily|galop\ pass\ benefit\ provided\ today|galop\ pass\ benefits\ provided\ today|a\ galop\ pass\ benefit!|a\ galop\ pass\ benefits!|the\ galop\ pass\ benefit!|a\ galop\ pass\ benefit\ included\ now|the\ galop\ pass\ benefit\ included\ now|a\ galop\ pass\ benefit\ etc|the\ galop\ pass\ benefit\ etc|galop\-pass\-benefit\ etc|galop\-pass\-benefits\ etc|galop\-pass\-benefit\ included\ now|galop\-pass\-benefits\ included\ now|galop\ pass\ benefit\ upon\ hire|galop\ pass\ benefits\ upon\ hire|galop\ pass\ benefit\ on\ hire|galop\ pass\ benefits\ on\ hire|galop\ pass\ benefit\ at\ hire|galop\ pass\ benefits\ at\ hire|galop\ pass\ benefit\ upon\ hiring|galop\ pass\ benefits\ upon\ hiring|galop\ pass\ benefit\ when\ hired|galop\ pass\ benefits\ when\ hired|galop\ pass\ benefit\ after\ hiring|galop\ pass\ benefits\ after\ hiring|galop\ pass\ benefit\ upon\ starting|galop\ pass\ benefits\ upon\ starting|galop\ pass\ benefit\ on\ starting|galop\ pass\ benefits\ on\ starting|galop\ pass\ benefit\ upon\ joining\ us|galop\ pass\ benefits\ upon\ joining\ us|galop\ pass\ benefit\ upon\ employment|galop\ pass\ benefits\ upon\ employment|galop\ pass\ benefit\ on\ employment|galop\ pass\ benefits\ on\ employment|galop\ pass\ benefit\ from\ hire|galop\ pass\ benefits\ from\ hire|galop\ pass\ benefit\ upon\ onboarding|galop\ pass\ benefits\ upon\ onboarding|galop\ pass\ benefit\ after\ onboarding|galop\ pass\ benefits\ after\ onboarding|galop\ pass\ benefit\ upon\ acceptance|galop\ pass\ benefits\ upon\ acceptance|galop\ pass\ benefit\ on\ acceptance|galop\ pass\ benefits\ on\ acceptance|a\ galop\ pass\ benefit\ upon\ hire|the\ galop\ pass\ benefit\ upon\ hire|galop\-pass\-benefit\ upon\ hire|galop\-pass\-benefits\ upon\ hire|galop\ pass\ benefit\ effective\ immediately|galop\ pass\ benefits\ effective\ immediately|galop\ pass\ benefit\ effective\ on\ hire|galop\ pass\ benefits\ effective\ on\ hire|galop\ pass\ benefit\ effective\ upon\ hire|galop\ pass\ benefits\ effective\ upon\ hire|galop\ pass\ benefit\ starting\ immediately|galop\ pass\ benefits\ starting\ immediately|galop\ pass\ benefit\ available\ immediately|galop\ pass\ benefits\ available\ immediately|galop\ pass\ benefit\ from\ the\ start|galop\ pass\ benefits\ from\ the\ start|galop\ pass\ benefit\ right\ away|galop\ pass\ benefits\ right\ away|galop\ pass\ benefit\ on\ day\ one|galop\ pass\ benefits\ on\ day\ one|galop\ pass\ benefit\ from\ your\ first\ day|galop\ pass\ benefits\ from\ your\ first\ day|galop\ pass\ benefit\ on\ your\ first\ day|galop\ pass\ benefits\ on\ your\ first\ day|galop\ pass\ benefit\ from\ your\ start\ date|galop\ pass\ benefits\ from\ your\ start\ date|galop\ pass\ benefit\ on\ your\ start\ date|galop\ pass\ benefits\ on\ your\ start\ date|galop\ pass\ benefit\ upon\ your\ start\ date|galop\ pass\ benefits\ upon\ your\ start\ date|galop\ pass\ benefit\ effective\ day\ one|galop\ pass\ benefits\ effective\ day\ one|galop\ pass\ benefit\ starting\ day\ 1|galop\ pass\ benefits\ starting\ day\ 1|galop\ pass\ benefit\ from\ the\ first\ day|galop\ pass\ benefits\ from\ the\ first\ day|a\ galop\ pass\ benefit\ effective\ immediately|the\ galop\ pass\ benefit\ effective\ immediately|galop\-pass\-benefit\ effective\ immediately|galop\-pass\-benefits\ effective\ immediately|galop\ pass\ benefit\ on\ request|galop\ pass\ benefits\ on\ request|galop\ pass\ benefit\ upon\ request|galop\ pass\ benefits\ upon\ request|galop\ pass\ benefit\ by\ request|galop\ pass\ benefits\ by\ request|galop\ pass\ benefit\ available\ on\ request|galop\ pass\ benefits\ available\ on\ request|galop\ pass\ benefit\ available\ upon\ request|galop\ pass\ benefits\ available\ upon\ request|galop\ pass\ benefit\ on\ demand|galop\ pass\ benefits\ on\ demand|galop\ pass\ benefit\ upon\ demand|galop\ pass\ benefits\ upon\ demand|galop\ pass\ benefit\ by\ demand|galop\ pass\ benefits\ by\ demand|galop\ pass\ benefit\ available\ on\ demand|galop\ pass\ benefits\ available\ on\ demand|galop\ pass\ benefit\ when\ requested|galop\ pass\ benefits\ when\ requested|galop\ pass\ benefit\ if\ requested|galop\ pass\ benefits\ if\ requested|galop\ pass\ benefit\ as\ requested|galop\ pass\ benefits\ as\ requested|galop\ pass\ benefit\ on\ application|galop\ pass\ benefits\ on\ application|galop\ pass\ benefit\ upon\ application|galop\ pass\ benefits\ upon\ application|galop\ pass\ benefit\ by\ application|galop\ pass\ benefits\ by\ application|galop\ pass\ benefit\ when\ you\ apply|galop\ pass\ benefits\ when\ you\ apply|a\ galop\ pass\ benefit\ on\ request|the\ galop\ pass\ benefit\ on\ request|galop\-pass\-benefit\ on\ request|galop\-pass\-benefits\ on\ request|galop\ pass\ benefit\ tax\-free|galop\ pass\ benefits\ tax\-free|galop\ pass\ benefit\ tax\ free|galop\ pass\ benefits\ tax\ free|galop\ pass\ benefit\ pre\-tax|galop\ pass\ benefits\ pre\-tax|galop\ pass\ benefit\ post\-tax|galop\ pass\ benefits\ post\-tax|galop\ pass\ benefit\ after\ tax|galop\ pass\ benefits\ after\ tax|galop\ pass\ benefit\ before\ tax|galop\ pass\ benefits\ before\ tax|galop\ pass\ benefit\ tax\ exempt|galop\ pass\ benefits\ tax\ exempt|galop\ pass\ benefit\ tax\-exempt|galop\ pass\ benefits\ tax\-exempt|galop\ pass\ benefit\ grossed\ up|galop\ pass\ benefits\ grossed\ up|galop\ pass\ benefit\ net\ of\ tax|galop\ pass\ benefits\ net\ of\ tax|galop\ pass\ benefit\ tax\ advantaged|galop\ pass\ benefits\ tax\ advantaged|galop\ pass\ benefit\ tax\-advantaged|galop\ pass\ benefits\ tax\-advantaged|galop\ pass\ benefit\ with\ tax\ relief|galop\ pass\ benefits\ with\ tax\ relief|galop\ pass\ benefit\ including\ tax\ relief|galop\ pass\ benefits\ including\ tax\ relief|galop\ pass\ benefit\ tax\ deductible|galop\ pass\ benefits\ tax\ deductible|galop\ pass\ benefit\ tax\-deductible|galop\ pass\ benefits\ tax\-deductible|a\ galop\ pass\ benefit\ tax\-free|the\ galop\ pass\ benefit\ tax\-free|galop\-pass\-benefit\ tax\-free|galop\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
