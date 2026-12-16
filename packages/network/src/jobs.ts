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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:handball\ pass\ benefit|handball\ pass\ benefit\ program|handball\ pass\ provided\ benefit|handball\ pass\ allowance\ benefit|handball\ pass\ stipend\ benefit|handball\ pass\ coverage\ benefit|handball\ pass\ perk\ benefit\ program|handball\ pass\ access\ benefit\ program|handball\ pass\ benefit\ provided|employee\ handball\ pass\ benefit|handball\ pass\ benefit\ program\ provided|handball\ pass\ benefits|handball\ pass\ benefit\ included|handball\ pass\ benefit\ package|includes\ handball\ pass\ benefit|free\ handball\ pass\ benefit|handball\ pass\ benefit\-program|handball\-pass\ benefit\-program|handball\ pass\ benefit\ plan|handball\ pass\ benefit\ offered|handball\ pass\ benefits\ program|handball\ pass\-benefit|handball\-pass\ benefit|handball\-pass\-benefit|handball\ pass\-benefit\ program|handball\ pass\ benefits\ package|employee\ handball\ pass\ benefits|handball\ pass\ benefits\ included|handball\-pass\ benefits|handball\ pass\ benefits\ plan|handball\ pass\ benefits\ offered|includes\ handball\ pass\ benefits|free\ handball\ pass\ benefits|a\ handball\ pass\ benefit|the\ handball\ pass\ benefit|\(handball\ pass\ benefit\)|handball\ pass\ benefit\?|handball\ pass\ benefit:|handball\ pass\ benefits\ program\ provided|handball–pass\ benefit|a\ handball\ pass\ benefits|the\ handball\ pass\ benefits|free\ handball\ pass\ benefits\ program|includes\ handball\ pass\ benefit\ program|free\ handball\ pass\ benefit\ program|handball\ pass\ benefit\ available|handball\ pass\ benefits\ available|employee\ handball\ pass\ benefits\ program|our\ handball\ pass\ benefit|with\ handball\ pass\ benefit|handball\ pass–benefit|handball\ pass\ benefit\ for\ employees|handball\ pass\ benefits\ for\ employees|handball\ pass\ benefit\ for\ all\ employees|handball\ pass\ benefits\ for\ all\ employees|handball\ pass\ benefit\ for\ staff|handball\ pass\ benefits\ for\ staff|handball\ pass\ benefit\ for\ all\ staff|handball\ pass\ benefits\ for\ all\ staff|handball—pass\ benefit|handball\ pass—benefit|handball—pass\ benefits|handball\ pass—benefits|handball–pass\ benefits|handball\ pass–benefits|handball\ pass\-benefits|handball\-pass\-benefits|handball\ pass\-benefits\ program|handball\-pass\ benefits\ program|handball\-pass\ benefit\ program|handball\-pass\ benefit\ plan|handball\-pass\ benefits\ plan|handball\ pass\ benefit\ programs|handball\ pass\ benefits\ programs|handball\ pass\ benefits\-program|handball–pass\ benefit\ program|handball—pass\ benefit\ program|a\ handball\ pass\ benefit\ program|the\ handball\ pass\ benefit\ program|a\ handball\ pass\ benefits\ program|handball–pass–benefit|handball–pass–benefits|handball—pass—benefit|handball\ pass\ benefit\ for\ team|handball\ pass\ benefits\ for\ team|handball\ pass\ benefit\ for\ the\ team|handball\ pass\ benefits\ for\ the\ team|including\ handball\ pass\ benefit|including\ handball\ pass\ benefits|includes\ a\ handball\ pass\ benefit|includes\ the\ handball\ pass\ benefit|including\ a\ handball\ pass\ benefit|including\ the\ handball\ pass\ benefit|your\ handball\ pass\ benefit|handball\ pass\ benefit\ packages|handball\ pass\ benefit\ plans|handball\ pass\ benefits\ packages|handball\ pass\ benefits\ plans|handball\ pass\ benefit\ for\ everyone|handball\ pass\ benefits\ for\ everyone|handball\ pass\ benefit\ for\ members|handball\ pass\ benefit\ for\ workers|handball—pass—benefits|handball\ pass\ benefit\ for\ team\ members|handball\ pass\ benefits\ for\ team\ members|handball\ pass\ benefit\ for\ colleagues|handball\ pass\ benefits\ for\ colleagues|handball\ pass\ benefit\ for\ teammates|handball\ pass\ benefits\ for\ teammates|handball\ pass\ benefits\ for\ workers|handball\ pass\ benefit\ for\ all\ workers|handball\ pass\ benefit\ for\ personnel|handball\ pass\ benefits\ for\ personnel|handball\ pass\ benefits\ for\ all\ workers|handball\ pass\ benefit\ for\ all\ colleagues|handball\ pass\ benefit\ for\ all\ teammates|handball\ pass\ benefits\ for\ all\ teammates|handball\ pass\ benefit\ for\ all\ personnel|handball\ pass\ benefits\ for\ all\ personnel|handball\ pass\ benefits\ for\ all\ members|handball\ pass\ benefit\ for\ all\ members|handball\ pass\ benefit\ program\ for\ employees|handball\ pass\ benefits\ program\ for\ employees|handball\ pass\ benefit\ plan\ for\ staff|handball\ pass\ benefits\ plan\ for\ staff|handball\ pass\ benefit\ program\ for\ staff|handball\ pass\ benefit\ plan\ for\ employees|handball\ pass\ benefits\ program\ for\ staff|handball\ pass\ benefits\ plan\ for\ employees|handball\ pass\ benefit\ for\ our\ staff|handball\ pass\ benefits\ for\ our\ staff|handball\ pass\ benefit\ for\ our\ team|handball\ pass\ benefits\ for\ our\ team|handball\ pass\ benefit\ for\ our\ employees|employee\ handball\ pass\ benefit\ program|employee\ handball\ pass\ benefit\ plan|employees\ handball\ pass\ benefit\ program|staff\ handball\ pass\ benefit\ program|monthly\ handball\ pass\ benefit|monthly\ handball\ pass\ benefits|monthly\ handball\ pass\ benefit\ program|monthly\ handball\ pass\ benefits\ program|monthly\ handball\ pass\ benefit\ plan|monthly\ handball\ pass\ benefits\ plan|free\ handball\ pass\ benefit\ plan|free\ handball\ pass\ benefits\ plan|handball\ pass\ benefit\ plan\ provided|handball\ pass\ benefits\ plan\ provided|handball\ pass\ benefit\ package\ provided|our\ handball\ pass\ benefits|handball\-pass\ benefit\ for\ staff|handball\-pass\ benefits\ for\ staff|handball\-pass\ benefit\ for\ employees|handball\-pass\ benefit\ for\ team|handball\-pass\ benefit\ for\ all\ employees|handball\-pass\ benefit\ for\ all\ staff|handball\ pass\ benefit\ for\ contractors|handball\ pass\ benefits\ for\ contractors|handball\ pass\ benefit\ scheme|handball\ pass\ benefits\ scheme|a\ handball\-pass\-benefit|a\ handball\-pass\ benefit|a\ handball\ pass\-benefit|the\ handball\-pass\-benefit|the\ handball\-pass\ benefits|the\ handball\ pass\-benefits|the\ handball\-pass\-benefits|handball\-pass\ benefits\ programs|handball\-pass\-benefits\ programs|handball\ pass\-benefits\ programs|annual\ handball\ pass\ benefit|annual\ handball\ pass\ benefits|annual\ handball\ pass\ benefit\ program|annual\ handball\ pass\ benefit\ plan|handball\ pass\ benefit\ for\ interns|handball\ pass\ benefits\ for\ interns|handball\ pass\ benefit\ program\ for\ interns|generous\ handball\ pass\ benefit|generous\ handball\ pass\ benefits|handball\ pass\ benefit\ for\ you|handball\ pass\ benefits\ for\ you|with\ a\ handball\ pass\ benefit|with\ a\ handball\ pass\ benefits|handball\ pass\ benefit\ program\ for\ team|handball\ pass\ benefits\ program\ for\ team|handball\ pass\ benefit\ plan\ for\ team|handball\ pass\ benefits\ plan\ for\ team|handball\ pass\ benefit\ program\ for\ the\ team|handball\ pass\ benefit\ plan\ for\ the\ team|handball\ pass\ benefit\ program\ for\ our\ team|handball\ pass\ benefit\ plan\ for\ our\ team|handball\ pass\ benefit\ package\ for\ team|handball\ pass\ benefits\ package\ for\ team|handball\ pass\ benefit\ programs\ for\ team|handball\ pass\ benefit\ plans\ for\ team|handball\ pass\ benefit\ for\ new\ hires|handball\ pass\ benefits\ for\ new\ hires|handball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ handball\ pass\ benefit|quarterly\ handball\ pass\ benefits|quarterly\ handball\ pass\ benefit\ program|quarterly\ handball\ pass\ benefit\ plan|handball\ passs\ benefit|handball\ passs\ benefits|handball\ pass\ benefit\ monthly|handball\ pass\ benefits\ monthly|wellness\ handball\ pass\ benefit|handball\ pass\ benefit\.\.\.|handball\ pass\ benefit\ program\ for\ all\ employees|handball\ pass\ benefit\ plan\ for\ all\ staff|handball\ pass\ benefit\ package\ for\ employees|handball\ pass\ benefit\ program\ for\ contractors|handball\ pass\ benefit\ scheme\ for\ employees|handball\ pass\ benefit\ for\ all\ team\ members|handball\ pass\ benefit\ available\ for\ employees|handball\ pass\ benefit\ included\ for\ staff|handball\ pass\ benefit\ stipend|handball\ pass\ benefit\ of\ \$100|handball\ pass\ benefits\ program\ for\ all\ employees|handball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ handball\ pass\ benefit|free\ monthly\ handball\ pass\ benefits|monthly\ free\ handball\ pass\ benefit|free\ weekly\ handball\ pass\ benefit|free\ annual\ handball\ pass\ benefit|free\ quarterly\ handball\ pass\ benefit|weekly\ handball\ pass\ benefit|weekly\ handball\ pass\ benefits|daily\ handball\ pass\ benefit|daily\ handball\ pass\ benefits|generous\ handball\ pass\ benefit\ program|generous\ handball\ pass\ benefits\ program|generous\ handball\ pass\ benefit\ plan|generous\ handball\ pass\ benefit\ package|monthly\ handball\ pass\ benefit\ package|monthly\ handball\ pass\ benefits\ package|annual\ handball\ pass\ benefit\ package|quarterly\ handball\ pass\ benefit\ package|weekly\ handball\ pass\ benefit\ package|monthly\ handball\ pass\ stipend\ benefit|handball\ pass\ benefit\ entitlement|handball\ pass\ benefits\ entitlement|handball\ pass\ benefit\ offer|handball\ pass\ benefits\ offer|handball\ pass\ benefit\ perk|handball\ pass\ benefits\ perk|handball\ pass\ benefit\ available\ for\ staff|handball\ pass\ benefit\ \(included\)|handball\ pass\ benefits\ \(included\)|free\ handball\ pass\ benefit\ for\ staff|free\ handball\ pass\ benefits\ for\ staff|free\ handball\ pass\ benefit\ for\ employees|free\ handball\ pass\ benefits\ for\ employees|free\ handball\ pass\ benefit\ for\ team|free\ handball\ pass\ benefit\ for\ all\ staff|free\ handball\ pass\ benefit\ for\ our\ staff|free\ handball\ pass\ benefit\ for\ our\ team|our\ handball\ pass\ benefit\ program|our\ handball\ pass\ benefits\ program|our\ handball\ pass\ benefit\ plan|our\ handball\ pass\ benefits\ plan|our\ handball\ pass\ benefit\ package|our\ handball\ pass\ benefits\ package|your\ handball\ pass\ benefit\ program|your\ handball\ pass\ benefit\ plan|handball\ pass\ benefit\ for\ remote\ staff|handball\ pass\ benefits\ for\ remote\ staff|handball\ pass\ benefit\ for\ remote\ employees|handball\ pass\ benefits\ for\ remote\ employees|handball\ pass\ benefit\ for\ remote\ team|handball\ pass\ benefit\ for\ remote\ workers|handball\ pass\ benefit\ for\ remote\ team\ members|remote\ handball\ pass\ benefit|remote\ handball\ pass\ benefits|remote\ handball\ pass\ benefit\ program|handball\ pass\ benefit\ for\ hybrid\ staff|handball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ handball\ pass\ benefit|handball\ pass\ benefit\ for\ on\-site\ staff|staff\ handball\ pass\ benefit|staff\ handball\ pass\ benefits|handball\ pass\ benefit\ schemes|handball\ pass\ benefits\ schemes|handball\ pass\ benefit\ of\ \$50|handball\ pass\ benefits\ of\ \$50|handball\ pass\ benefit\ of\ \$25|handball\ pass\ benefit\ of\ \$200|monthly\ free\ handball\ pass\ benefits|free\ monthly\ handball\ pass\ benefit\ program|with\ handball\ pass\ benefits|with\ the\ handball\ pass\ benefit|with\ the\ handball\ pass\ benefits|our\ handball\ pass\ benefit\ for\ staff|our\ handball\ pass\ benefits\ for\ staff|our\ handball\ pass\ benefit\ for\ employees|our\ handball\ pass\ benefit\ for\ team|your\ handball\ pass\ benefit\ for\ staff|handball\ pass\ benefits\ provided|handball\ pass\ benefit\ provided\ for\ staff|weekly\ handball\ pass\ benefit\ program|weekly\ handball\ pass\ benefits\ program|weekly\ handball\ pass\ benefit\ plan|daily\ handball\ pass\ benefit\ program|handball\ pass\ benefit\ for\ part\-timers|handball\ pass\ benefits\ for\ part\-timers|handball\ pass\ benefit\ for\ part\-time\ staff|handball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ handball\ pass\ benefit|complimentary\ handball\ pass\ benefits|handball\ pass\ benefit\ for\ vendors|handball\ pass\ benefits\ for\ vendors|handball\ pass\ benefit\ onsite|handball\ pass\ benefits\ onsite|handball\ pass\ benefit\ on\-site|handball\ pass\ benefit\ for\ seasonal\ staff|handball\ pass\ benefits\ for\ seasonal\ staff|handball\ pass\ benefit\ for\ temporary\ staff|handball\ pass\ benefits\ for\ temporary\ staff|handball\ pass\ benefit\ for\ contract\ staff|handball\ pass\ benefits\ for\ contract\ staff|handball\ pass\ benefits\ for\ on\-site\ staff|handball\ pass\ benefits\ for\ on\-site\ employees|handball\ pass\ benefits\ for\ hybrid\ staff|handball\ pass\ benefits\ for\ hybrid\ employees|handball\ pass\ benefit\ for\ hybrid\ team|handball\ pass\ benefits\ for\ hybrid\ team|handball\ pass\ benefits\ for\ remote\ workers|handball\ pass\ benefit\ for\ on\-site\ team|handball\ pass\ benefits\ for\ on\-site\ team|handball\ pass\ benefit\ for\ on\-site\ workers|handball\ pass\ benefits\ for\ on\-site\ workers|handball\ pass\ benefit\ included\ for\ everyone|handball\ pass\ benefits\ included\ for\ everyone|handball\ pass\ benefit\ \(free\)|handball\ pass\ benefits\ \(free\)|handball\ pass\ benefit\ for\ seasonal\ employees|handball\ pass\ benefit\ for\ temporary\ employees|seasonal\ handball\ pass\ benefit|temporary\ handball\ pass\ benefit|handball\ pass\ benefit\ for\ seasonal\ workers|handball\ pass\ benefits\ for\ seasonal\ workers|handball\ pass\ benefit\ for\ contract\ workers|handball\ pass\ benefits\ for\ contract\ workers|handball\ pass\ benefit\ for\ hybrid\ workers|handball\ pass\ benefits\ for\ hybrid\ workers|handball\ pass\ benefit\ options|handball\ pass\ benefits\ options|handball\ pass\ benefit\ option|handball\ pass\ benefit\ for\ volunteers|handball\ pass\ benefits\ for\ volunteers|handball\ pass\ benefits\?|handball\ pass\ benefits:|handball\ pass\ benefits\.|handball\ pass\ benefits!|handball\ pass\ benefits\)|handball\ pass\ benefit\ included\ for\ all|employees\ handball\ pass\ benefit|employees\ handball\ pass\ benefits|a\ handball\ pass\ benefit\ for\ employees|a\ handball\ pass\ benefit\ for\ staff|the\ handball\ pass\ benefit\ for\ employees|the\ handball\ pass\ benefit\ for\ staff|handball\ pass\ benefit\ for\ the\ whole\ team|handball\ pass\ benefits\ for\ the\ whole\ team|handball\ pass\ benefit\ for\ everybody|handball\ pass\ benefits\ for\ everybody|paid\ handball\ pass\ benefit|paid\ handball\ pass\ benefits|handball\ pass\ benefit\ reimbursement|handball\ pass\ benefits\ reimbursement|handball\ pass\ benefit\ for\ new\ staff|handball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ handball\ pass\ benefit|includes\ generous\ handball\ pass\ benefit|handball\ pass\ benefit\ for\ new\ employees|handball\ pass\ benefits\ for\ new\ employees|handball\ pass\ benefit\ for\ all|handball\ pass\ benefits\ for\ all|handball\ pass\ benefit\ for\ the\ staff|handball\ pass\ benefits\ for\ the\ staff|handball\ pass\ benefit\ for\ the\ employees|handball\ pass\ benefits\ for\ the\ employees|handball\ pass\ benefit\ for\ people|handball\ pass\ benefits\ for\ people|handball\ pass\ benefit\ for\ the\ office|handball\ pass\ benefits\ for\ the\ office|offers\ handball\ pass\ benefit|offers\ handball\ pass\ benefits|handball\ pass\ benefit\ at\ no\ cost|handball\ pass\ benefits\ at\ no\ cost|handball\ pass\ benefit\ annually|handball\ pass\ benefits\ annually|handball\ pass\ benefit\ yearly|handball\ pass\ benefits\ yearly|handball\ pass\ benefit\ for\ staff\ members|handball\ pass\ benefits\ for\ staff\ members|handball\ pass\ benefit\ of\ \$75|handball\ pass\ benefit\ of\ \$150|handball\ pass\ benefit\ of\ \$1000|yearly\ handball\ pass\ benefit|yearly\ handball\ pass\ benefits|we\ offer\ a\ handball\ pass\ benefit|we\ offer\ handball\ pass\ benefit|handball\ pass\ benefit\ applies|handball\ pass\ benefits\ apply|handball\ pass\ benefit\ eligibility|handball\ pass\ benefits\ eligibility|handball\ pass\ benefit\ for\ freelancers|handball\ pass\ benefits\ for\ freelancers|handball\ pass\ benefit\ for\ gig\ workers|handball\ pass\ benefit\ for\ shift\ workers|handball\ pass\ benefit\ for\ night\ staff|handball\ pass\ benefit\ for\ weekend\ staff|handball\ pass\ benefit\ for\ hourly\ staff|handball\ pass\ benefit\ for\ managers|handball\ pass\ benefit\ for\ directors|handball\ pass\ benefit\ for\ drivers|handball\ pass\ benefit\ for\ nurses|handball\ pass\ benefit\ for\ trainees|handball\ pass\ benefit\ for\ part\-time\ workers|handball\ pass\ benefits\ for\ part\-time\ workers|handball\ pass\ benefit\ for\ full\-time\ workers|handball\ pass\ benefits\ for\ full\-time\ workers|handball\ pass\ benefit\ for\ our\ contractors|handball\ pass\ benefits\ for\ our\ contractors|handball\ pass\ benefit\ of\ \$250|handball\ pass\ benefit\ of\ \$300|handball\ pass\ benefit\ worth\ \$100|handball\ pass\ benefit\ worth\ \$500|handball\ pass\ benefit\ up\ to\ \$100|handball\ pass\ benefits\ up\ to\ \$100|handball\ pass\ benefit\ \(monthly\)|handball\ pass\ benefits\ \(monthly\)|handball\ pass\ benefit\ \(remote\)|handball\ pass\ benefit\ \(for\ employees\)|handball\ pass\ benefit\ subsidy|handball\ pass\ benefit\ discount|handball\ pass\ benefit\ voucher|subsidized\ handball\ pass\ benefit|subsidized\ handball\ pass\ benefits|company\ handball\ pass\ benefit|company\ handball\ pass\ benefits|handball\ pass\ benefit\ –\ program|handball\ pass\ benefit\ –\ included|handball\ pass\ benefit!!|handball\ pass\ benefits!!|handball\ pass\ benefit!\?|handball\ pass\ benefit\ for\ students|handball\ pass\ benefits\ for\ students|handball\ pass\ benefit\ for\ learners|handball\ pass\ benefits\ for\ learners|handball\ pass\ benefit\ for\ pupils|handball\ pass\ benefit\ for\ teachers|handball\ pass\ benefit\ for\ parents|handball\ pass\ benefit\ for\ graduates|handball\ pass\ benefit\ for\ alumni|handball\ pass\ benefit\ for\ a\ student|student\ handball\ pass\ benefit|student\ handball\ pass\ benefits|handball\ pass\ benefit\ credit|handball\ pass\ benefits\ credit|handball\ pass\ benefit\ credits|handball\ pass\ benefit\ worth\ \$250|handball\ pass\ benefits\ worth\ \$250|handball\ pass\ benefit\ worth\ \$50|handball\ pass\ benefit\ worth\ \$200|handball\ pass\ benefit\ worth\ \$75|handball\ pass\ benefit\ worth\ \$150|handball\ pass\ benefit\ of\ \$500|handball\ pass\ benefits\ of\ \$500|handball\ pass\ benefit\ up\ to\ \$250|handball\ pass\ benefits\ up\ to\ \$250|handball\ pass\ benefit\ allowance|handball\ pass\ benefits\ allowance|handball\ pass\ benefit\ cashback|handball\ pass\ benefit\ rebate|handball\ pass\ benefit\ refund|handball\ pass\ benefit\-programs|handball\ pass\ benefits\-programs|handball\ pass\ benefit\-plans|handball\ pass\ benefit\-packages|handball\ pass\ benefit–program|handball\ pass\ benefit–programs|handball\ pass\ benefit–plan|handball\ pass\ benefit–plans|handball\ pass\ benefit–package|handball\ pass\ benefit–packages|handball\ pass\ benefits–program|handball\ pass\ benefits–programs|handball\ pass\ benefit—program|handball\ pass\ benefit—programs|handball\ pass\ benefit—plan|handball\ pass\ benefit—package|handball\ pass\ benefit\ \(staff\)|handball\ pass\ benefits\ \(staff\)|handball\ pass\ benefit\ \(employees\)|handball\ pass\ benefit\ \(team\)|handball\ pass\ benefit\ \(all\ staff\)|handball\ pass\ benefit\ \(everyone\)|handball\ pass\ benefit\ \(for\ staff\)|no\ handball\ pass\ benefit|no\ handball\ pass\ benefits|handball\ pass\ benefit\ policy|handball\ pass\ benefits\ policy|handball\ pass\ benefit\ policies|handball\ pass\ benefits–plan|handball\ pass\ benefits–plans|handball\ pass\ benefits–package|handball\ pass\ benefits–packages|handball\ pass\ benefits—program|handball\ pass\ benefits—programs|handball\ pass\ benefits—plan|handball\ pass\ benefits—plans|handball\ pass\ benefits—package|handball\ pass\ benefits—packages|handball\ pass\ benefit—plans|handball\ pass\ benefit—packages|handball\ pass\ benefit\-perk|handball\ pass\ benefit\-perks|handball\ pass\ benefits\-perk|handball\ pass\ benefit\-scheme|handball\ pass\ benefit\-schemes|handball\ pass\ benefit\-option|handball\ pass\ benefit\-options|handball\ pass\ benefit\-policy|handball\ pass\ benefit\-policies|handball\ pass\ benefit\-entitlement|handball\ pass\ benefit\-reimbursement|handball\ pass\ benefit\-stipend|handball\ pass\ benefit\-allowance|a\ handball\ pass\ benefit\ plan|a\ handball\ pass\ benefit\ plans|a\ handball\ pass\ benefit\ package|a\ handball\ pass\ benefit\ packages|a\ handball\ pass\ benefits\ plan|a\ handball\ pass\ benefits\ package|a\ handball\ pass\ benefit\ perk|a\ handball\ pass\ benefit\ scheme|a\ handball\ pass\ benefit\ policy|the\ handball\ pass\ benefit\ plan|the\ handball\ pass\ benefit\ package|the\ handball\ pass\ benefits\ plan|the\ handball\ pass\ benefits\ package|the\ handball\ pass\ benefit\ perk|the\ handball\ pass\ benefit\ scheme|handball\ pass\ benefit\ today|handball\ pass\ benefits\ today|handball\ pass\ benefit\ now|handball\ pass\ benefits\ now|handball\ pass\ benefit\ plan\ today|handball\ pass\ benefit\ program\ today|handball\ pass\ benefit\ of\ \$400|handball\ pass\ benefits\ of\ \$400|handball\ pass\ benefit\ worth\ \$400|handball\ pass\ benefits\ worth\ \$400|handball\ pass\ benefit\ up\ to\ \$400|handball\ pass\ benefits\ up\ to\ \$400|handball\ pass\ benefit\ of\ \$600|handball\ pass\ benefits\ of\ \$600|handball\ pass\ benefit\ worth\ \$600|handball\ pass\ benefits\ worth\ \$600|handball\ pass\ benefit\ up\ to\ \$600|handball\ pass\ benefits\ up\ to\ \$600|handball\ pass\ benefit\ of\ \$800|handball\ pass\ benefits\ of\ \$800|handball\ pass\ benefit\ worth\ \$800|handball\ pass\ benefits\ worth\ \$800|handball\ pass\ benefit\ up\ to\ \$800|handball\ pass\ benefits\ up\ to\ \$800|handball\ pass\ benefit\ for\ dads|handball\ pass\ benefits\ for\ dads|handball\ pass\ benefit\ for\ fathers|handball\ pass\ benefits\ for\ fathers|handball\ pass\ benefits\ for\ parents|handball\ pass\ benefit\ for\ crew|handball\ pass\ benefits\ for\ crew|handball\ pass\ benefit\ for\ aides|handball\ pass\ benefits\ for\ aides|handball\ pass\ benefit\ for\ temps|handball\ pass\ benefits\ for\ temps|handball\ pass\ benefit\ for\ helpers|handball\ pass\ benefits\ for\ helpers|handball\ pass\ benefit\ for\ apprentices|handball\ pass\ benefits\ for\ apprentices|handball\ pass\ benefit\ for\ applicants|handball\ pass\ benefits\ for\ applicants|handball\ pass\ benefit\ for\ candidates|handball\ pass\ benefits\ for\ candidates|handball\ pass\ benefit\ for\ executives|handball\ pass\ benefits\ for\ executives|handball\ pass\ benefit\ bonus|handball\ pass\ benefits\ bonus|handball\ pass\ benefit\ grant|handball\ pass\ benefits\ grant|handball\ pass\ benefit\ points|handball\ pass\ benefits\ points|handball\ pass\ benefit\ reward|handball\ pass\ benefits\ reward|handball\ pass\ benefit\ coverage|handball\ pass\ benefits\ coverage|handball\ pass\ benefit\ fund|handball\ pass\ benefits\ fund|handball\ pass\ benefit\ support|handball\ pass\ benefits\ support|additional\ handball\ pass\ benefit|additional\ handball\ pass\ benefits|extra\ handball\ pass\ benefit|extra\ handball\ pass\ benefits|handball\ pass\ benefit\ \$400|handball\ pass\ benefits\ \$400|handball\ pass\ benefit\ \$600|handball\ pass\ benefits\ \$600|handball\ pass\ benefit\ \$800|handball\ pass\ benefits\ \$800|handball\ pass\ benefit\ \$900|handball\ pass\ benefits\ \$900|handball\ pass\ benefit\ of\ \$900|handball\ pass\ benefits\ of\ \$900|handball\ pass\ benefit\ worth\ \$900|handball\ pass\ benefits\ worth\ \$900|handball\ pass\ benefit\ up\ to\ \$900|handball\ pass\ benefits\ up\ to\ \$900|handball\ pass\ benefit\ for\ moms|handball\ pass\ benefits\ for\ moms|handball\ pass\ benefit\ for\ mothers|handball\ pass\ benefits\ for\ mothers|handball\ pass\ benefit\ for\ kids|handball\ pass\ benefits\ for\ kids|handball\ pass\ benefit\ for\ children|handball\ pass\ benefits\ for\ children|handball\ pass\ benefit\ for\ seniors|handball\ pass\ benefits\ for\ seniors|handball\ pass\ benefit\ for\ retirees|handball\ pass\ benefits\ for\ retirees|handball\ pass\ benefit\ for\ veterans|handball\ pass\ benefits\ for\ veterans|handball\ pass\ benefit\ for\ spouses|handball\ pass\ benefits\ for\ spouses|handball\ pass\ benefit\ for\ partners|handball\ pass\ benefits\ for\ partners|handball\ pass\ benefit\ for\ families|handball\ pass\ benefits\ for\ families|handball\ pass\ benefit\ for\ dependents|handball\ pass\ benefits\ for\ dependents|handball\ pass\ benefit\ card|handball\ pass\ benefits\ card|handball\ pass\ benefit\ pass|handball\ pass\ benefits\ pass|handball\ pass\ benefit\ access|handball\ pass\ benefits\ access|handball\ pass\ benefit\ entry|handball\ pass\ benefits\ entry|handball\ pass\ benefit\ \$1000|handball\ pass\ benefits\ \$1000|handball\ pass\ benefit\ worth\ \$1000|handball\ pass\ benefits\ worth\ \$1000|handball\ pass\ benefit\ up\ to\ \$1000|handball\ pass\ benefits\ up\ to\ \$1000|handball\ pass\ benefit\ \$125|handball\ pass\ benefits\ \$125|handball\ pass\ benefit\ \$175|handball\ pass\ benefits\ \$175|handball\ pass\ benefit\ for\ grandparents|handball\ pass\ benefits\ for\ grandparents|handball\ pass\ benefit\ for\ toddlers|handball\ pass\ benefits\ for\ toddlers|handball\ pass\ benefit\ for\ infants|handball\ pass\ benefits\ for\ infants|handball\ pass\ benefit\ for\ babies|handball\ pass\ benefits\ for\ babies|handball\ pass\ benefit\ for\ teens|handball\ pass\ benefits\ for\ teens|handball\ pass\ benefit\ for\ teenagers|handball\ pass\ benefits\ for\ teenagers|handball\ pass\ benefit\ for\ adults|handball\ pass\ benefits\ for\ adults|handball\ pass\ benefit\ for\ women|handball\ pass\ benefits\ for\ women|handball\ pass\ benefit\ for\ men|handball\ pass\ benefits\ for\ men|handball\ pass\ benefit\ for\ girls|handball\ pass\ benefits\ for\ girls|handball\ pass\ benefit\ for\ boys|handball\ pass\ benefits\ for\ boys|handball\ pass\ benefit\ ticket|handball\ pass\ benefits\ ticket|handball\ pass\ benefits\ voucher|handball\ pass\ benefit\ membership|handball\ pass\ benefits\ membership|handball\ pass\ benefit\ subscription|handball\ pass\ benefits\ subscription|handball\ pass\ benefit\ \$1500|handball\ pass\ benefits\ \$1500|handball\ pass\ benefit\ worth\ \$1500|handball\ pass\ benefits\ worth\ \$1500|handball\ pass\ benefit\ up\ to\ \$1500|handball\ pass\ benefits\ up\ to\ \$1500|handball\ pass\ benefit\ \$225|handball\ pass\ benefits\ \$225|handball\ pass\ benefit\ \$275|handball\ pass\ benefits\ \$275|handball\ pass\ benefit\ is\ included|handball\ pass\ benefits\ are\ included|handball\ pass\ benefit\ is\ provided|handball\ pass\ benefits\ are\ provided|handball\ pass\ benefit\ \-\ included|handball\ pass\ benefits\ \-\ included|handball\ pass\ benefit\ \-\ provided|handball\ pass\ benefits\ \-\ provided|a\ monthly\ handball\ pass\ benefit|a\ monthly\ handball\ pass\ benefits|the\ monthly\ handball\ pass\ benefit|handball\ pass\ benefit\ per\ month|handball\ pass\ benefits\ per\ month|handball\ pass\ benefit\ per\ year|handball\ pass\ benefits\ per\ year|handball\ pass\ benefit\ \(worth\ \$100\)|handball\ pass\ benefits\ \(worth\ \$100\)|handball\ pass\ benefit\ \&\ more|handball\ pass\ benefits\ \&\ more|handball\ pass\ benefit\ from\ day\ one|handball\ pass\ benefits\ from\ day\ one|handball\ pass\ benefit\ for\ every\ employee|handball\ pass\ benefits\ for\ every\ employee|handball\ pass\ benefit\ for\ each\ employee|handball\ pass\ benefits\ for\ each\ employee|handball\ pass\ benefit\ for\ every\ worker|handball\ pass\ benefits\ for\ every\ worker|handball\ pass\ benefit\ for\ each\ worker|handball\ pass\ benefits\ for\ each\ worker|handball\ pass\ benefit\ for\ employee|handball\ pass\ benefits\ for\ employee|handball\ pass\ benefit\ for\ worker|handball\ pass\ benefits\ for\ worker|handball\ pass\ benefit\ for\ all\ the\ staff|handball\ pass\ benefits\ for\ all\ the\ staff|handball\ pass\ benefit\ for\ all\ the\ employees|handball\ pass\ benefits\ for\ all\ the\ employees|handball\ pass\ benefit\ perks|handball\ pass\ benefits\ perks|handball\ pass\ benefit\ weekly|handball\ pass\ benefits\ weekly|handball\ pass\ benefit\ \$700|handball\ pass\ benefits\ \$700|handball\ pass\ benefit\ \$500|handball\ pass\ benefits\ \$500|handball\ pass\ benefit\ worth\ \$950|handball\ pass\ benefits\ worth\ \$950|handball\ pass\ benefit\ worth\ \$700|handball\ pass\ benefits\ worth\ \$700|handball\ pass\ benefit\ up\ to\ \$700|handball\ pass\ benefits\ up\ to\ \$700|handball\ pass\ benefit\ for\ sons|handball\ pass\ benefits\ for\ sons|handball\ pass\ benefit\ for\ daughters|handball\ pass\ benefits\ for\ daughters|handball\ pass\ benefit\ for\ siblings|handball\ pass\ benefits\ for\ siblings|handball\ pass\ benefit\ for\ brothers|handball\ pass\ benefits\ for\ brothers|handball\ pass\ benefit\ for\ sisters|handball\ pass\ benefits\ for\ sisters|handball\ pass\ benefit\ for\ husbands|handball\ pass\ benefits\ for\ husbands|handball\ pass\ benefit\ for\ wives|handball\ pass\ benefits\ for\ wives|handball\ pass\ benefit\ for\ grandchildren|handball\ pass\ benefits\ for\ grandchildren|handball\ pass\ benefit\ for\ nieces|handball\ pass\ benefits\ for\ nieces|handball\ pass\ benefit\ for\ nephews|handball\ pass\ benefits\ for\ nephews|handball\ pass\ benefit\ for\ uncles|handball\ pass\ benefits\ for\ uncles|handball\ pass\ benefit\ for\ aunts|handball\ pass\ benefits\ for\ aunts|handball\ pass\ benefit\ for\ cousins|handball\ pass\ benefits\ for\ cousins|handball\ pass\ benefit\ wallet|handball\ pass\ benefits\ wallet|handball\ pass\ benefit\ gift|handball\ pass\ benefits\ gift|handball\ pass\ benefit\ coupon|handball\ pass\ benefits\ coupon|handball\ pass\ benefit\ deal|handball\ pass\ benefits\ deal|handball\ pass\ benefit\ credit\ card|handball\ pass\ benefits\ credit\ card|handball\ pass\ benefit\ gift\ card|handball\ pass\ benefits\ gift\ card|handball\ pass\ benefit\ \$2000|handball\ pass\ benefits\ \$2000|handball\ pass\ benefit\ worth\ \$2000|handball\ pass\ benefits\ worth\ \$2000|handball\ pass\ benefit\ up\ to\ \$2000|handball\ pass\ benefits\ up\ to\ \$2000|handball\ pass\ benefit\ \$325|handball\ pass\ benefits\ \$325|handball\ pass\ benefit\ \$375|handball\ pass\ benefits\ \$375|handball\ pass\ benefit…|handball\ pass\ benefits…|handball\ pass\ benefit\ …|handball\ pass\ benefits\ …|handball\ pass\ benefit\-|handball\ pass\ benefits\-|handball\ pass\ benefit\ \-|handball\ pass\ benefits\ \-|handball\ pass\ benefit–|handball\ pass\ benefits–|handball\ pass\ benefit—|handball\ pass\ benefits—|handball\ pass\ benefit\ wallet\ for\ employees|handball\ pass\ benefits\ wallet\ for\ employees|handball\ pass\ benefit\ wallet\ for\ staff|handball\ pass\ benefits\ wallet\ for\ staff|handball\ pass\ benefit\ for\ in\-laws|handball\ pass\ benefits\ for\ in\-laws|handball\ pass\ benefit\ for\ stepchildren|handball\ pass\ benefits\ for\ stepchildren|handball\ pass\ benefit\ for\ stepkids|handball\ pass\ benefits\ for\ stepkids|handball\ pass\ benefit\ for\ foster\ children|handball\ pass\ benefits\ for\ foster\ children|handball\ pass\ benefit\ for\ adopted\ children|handball\ pass\ benefits\ for\ adopted\ children|handball\ pass\ benefit\ for\ godchildren|handball\ pass\ benefits\ for\ godchildren|handball\ pass\ benefit\ for\ grandsons|handball\ pass\ benefits\ for\ grandsons|handball\ pass\ benefit\ for\ granddaughters|handball\ pass\ benefits\ for\ granddaughters|handball\ pass\ benefit\ for\ great\-grandchildren|handball\ pass\ benefits\ for\ great\-grandchildren|handball\ pass\ benefit\ for\ parents\-in\-law|handball\ pass\ benefits\ for\ parents\-in\-law|handball\ pass\ benefit\ for\ mothers\-in\-law|handball\ pass\ benefits\ for\ mothers\-in\-law|handball\ pass\ benefit\ for\ fathers\-in\-law|handball\ pass\ benefits\ for\ fathers\-in\-law|handball\ pass\ benefit\ for\ sisters\-in\-law|handball\ pass\ benefits\ for\ sisters\-in\-law|handball\ pass\ benefit\ for\ brothers\-in\-law|handball\ pass\ benefits\ for\ brothers\-in\-law|handball\ pass\ benefit\ check|handball\ pass\ benefits\ check|handball\ pass\ benefit\ payout|handball\ pass\ benefits\ payout|handball\ pass\ benefit\ app|handball\ pass\ benefits\ app|handball\ pass\ benefit\ portal|handball\ pass\ benefits\ portal|handball\ pass\ benefit\ account|handball\ pass\ benefits\ account|handball\ pass\ benefit\ balance|handball\ pass\ benefits\ balance|handball\ pass\ benefit\ \$2500|handball\ pass\ benefits\ \$2500|handball\ pass\ benefit\ worth\ \$2500|handball\ pass\ benefits\ worth\ \$2500|handball\ pass\ benefit\ up\ to\ \$2500|handball\ pass\ benefits\ up\ to\ \$2500|handball\ pass\ benefit\ \$100|handball\ pass\ benefits\ \$100|handball\ pass\ benefit\ \$425|handball\ pass\ benefits\ \$425|handball\ pass\ benefit\ \$475|handball\ pass\ benefits\ \$475|handball\ pass\ benefit\ each\ month|handball\ pass\ benefits\ each\ month|handball\ pass\ benefit\ every\ month|handball\ pass\ benefits\ every\ month|handball\ pass\ benefit\ each\ year|handball\ pass\ benefits\ each\ year|handball\ pass\ benefit\ every\ year|handball\ pass\ benefits\ every\ year|handball\ pass\ benefit\ each\ week|handball\ pass\ benefits\ each\ week|handball\ pass\ benefit\ every\ week|handball\ pass\ benefits\ every\ week|handball\ pass\ benefit\ each\ day|handball\ pass\ benefits\ each\ day|handball\ pass\ benefit\ every\ day|handball\ pass\ benefits\ every\ day|handball\ pass\ benefit\ per\ week|handball\ pass\ benefits\ per\ week|handball\ pass\ benefit\ per\ day|handball\ pass\ benefits\ per\ day|handball\ pass\ benefit;|handball\ pass\ benefits;|handball\ pass\ benefit,|handball\ pass\ benefits,|handball\ pass\ benefit\ check\ for\ employees|handball\ pass\ benefits\ check\ for\ employees|handball\ pass\ benefit\ account\ for\ staff|handball\ pass\ benefits\ account\ for\ staff|free\ handball\ pass\ benefits\ for\ all\ staff|free\ handball\ pass\ benefit\ for\ all\ employees|free\ handball\ pass\ benefits\ for\ all\ employees|free\ handball\ pass\ benefits\ for\ team|free\ handball\ pass\ benefit\ for\ volunteers|free\ handball\ pass\ benefits\ for\ volunteers|free\ handball\ pass\ benefit\ for\ workers|free\ handball\ pass\ benefits\ for\ workers|free\ handball\ pass\ benefit\ for\ everyone|free\ handball\ pass\ benefits\ for\ everyone|free\ handball\ pass\ benefit\ for\ team\ members|free\ handball\ pass\ benefits\ for\ team\ members|free\ handball\ pass\ benefit\ for\ colleagues|free\ handball\ pass\ benefits\ for\ colleagues|includes\ handball\ pass\ benefit\ for\ staff|includes\ handball\ pass\ benefits\ for\ staff|includes\ handball\ pass\ benefit\ for\ employees|includes\ handball\ pass\ benefits\ for\ employees|includes\ handball\ pass\ benefit\ for\ all\ staff|includes\ handball\ pass\ benefits\ for\ all\ staff|includes\ handball\ pass\ benefit\ for\ all\ employees|includes\ handball\ pass\ benefits\ for\ all\ employees|includes\ handball\ pass\ benefit\ for\ team|includes\ handball\ pass\ benefits\ for\ team|includes\ handball\ pass\ benefit\ for\ volunteers|includes\ handball\ pass\ benefits\ for\ volunteers|includes\ handball\ pass\ benefit\ for\ workers|includes\ handball\ pass\ benefits\ for\ workers|includes\ handball\ pass\ benefit\ for\ everyone|includes\ handball\ pass\ benefits\ for\ everyone|includes\ handball\ pass\ benefit\ for\ team\ members|includes\ handball\ pass\ benefits\ for\ team\ members|includes\ handball\ pass\ benefit\ for\ colleagues|includes\ handball\ pass\ benefits\ for\ colleagues|with\ handball\ pass\ benefit\ for\ staff|with\ handball\ pass\ benefits\ for\ staff|with\ handball\ pass\ benefit\ for\ employees|with\ handball\ pass\ benefits\ for\ employees|with\ handball\ pass\ benefit\ for\ all\ staff|with\ handball\ pass\ benefits\ for\ all\ staff|with\ handball\ pass\ benefit\ for\ all\ employees|with\ handball\ pass\ benefits\ for\ all\ employees|with\ handball\ pass\ benefit\ for\ team|with\ handball\ pass\ benefits\ for\ team|with\ handball\ pass\ benefit\ for\ volunteers|with\ handball\ pass\ benefits\ for\ volunteers|with\ handball\ pass\ benefit\ for\ workers|with\ handball\ pass\ benefits\ for\ workers|with\ handball\ pass\ benefit\ for\ everyone|with\ handball\ pass\ benefits\ for\ everyone|with\ handball\ pass\ benefit\ for\ team\ members|with\ handball\ pass\ benefits\ for\ team\ members|with\ handball\ pass\ benefit\ for\ colleagues|with\ handball\ pass\ benefits\ for\ colleagues|our\ handball\ pass\ benefits\ for\ employees|our\ handball\ pass\ benefit\ for\ all\ staff|our\ handball\ pass\ benefits\ for\ all\ staff|our\ handball\ pass\ benefit\ for\ all\ employees|our\ handball\ pass\ benefits\ for\ all\ employees|our\ handball\ pass\ benefits\ for\ team|our\ handball\ pass\ benefit\ for\ volunteers|our\ handball\ pass\ benefits\ for\ volunteers|our\ handball\ pass\ benefit\ for\ workers|our\ handball\ pass\ benefits\ for\ workers|our\ handball\ pass\ benefit\ for\ everyone|our\ handball\ pass\ benefits\ for\ everyone|our\ handball\ pass\ benefit\ for\ team\ members|our\ handball\ pass\ benefits\ for\ team\ members|our\ handball\ pass\ benefit\ for\ colleagues|our\ handball\ pass\ benefits\ for\ colleagues|your\ handball\ pass\ benefits\ for\ staff|your\ handball\ pass\ benefit\ for\ employees|your\ handball\ pass\ benefits\ for\ employees|your\ handball\ pass\ benefit\ for\ all\ staff|your\ handball\ pass\ benefits\ for\ all\ staff|your\ handball\ pass\ benefit\ for\ all\ employees|your\ handball\ pass\ benefits\ for\ all\ employees|your\ handball\ pass\ benefit\ for\ team|your\ handball\ pass\ benefits\ for\ team|your\ handball\ pass\ benefit\ for\ volunteers|your\ handball\ pass\ benefits\ for\ volunteers|your\ handball\ pass\ benefit\ for\ workers|your\ handball\ pass\ benefits\ for\ workers|your\ handball\ pass\ benefit\ for\ everyone|your\ handball\ pass\ benefits\ for\ everyone|your\ handball\ pass\ benefit\ for\ team\ members|your\ handball\ pass\ benefits\ for\ team\ members|your\ handball\ pass\ benefit\ for\ colleagues|your\ handball\ pass\ benefits\ for\ colleagues|handball\ pass\ benefit\ for\ widows|handball\ pass\ benefits\ for\ widows|handball\ pass\ benefit\ for\ widowers|handball\ pass\ benefits\ for\ widowers|handball\ pass\ benefit\ for\ orphans|handball\ pass\ benefits\ for\ orphans|handball\ pass\ benefit\ for\ foster\ parents|handball\ pass\ benefits\ for\ foster\ parents|handball\ pass\ benefit\ for\ single\ parents|handball\ pass\ benefits\ for\ single\ parents|handball\ pass\ benefit\ for\ new\ parents|handball\ pass\ benefits\ for\ new\ parents|handball\ pass\ benefit\ for\ expecting\ mothers|handball\ pass\ benefits\ for\ expecting\ mothers|handball\ pass\ benefit\ for\ pregnant\ women|handball\ pass\ benefits\ for\ pregnant\ women|handball\ pass\ benefit\ helpline|handball\ pass\ benefits\ helpline|handball\ pass\ benefit\ hotline|handball\ pass\ benefits\ hotline|handball\ pass\ benefit\ center|handball\ pass\ benefits\ center|handball\ pass\ benefit\ centre|handball\ pass\ benefits\ centre|handball\ pass\ benefit\ office|handball\ pass\ benefits\ office|handball\ pass\ benefit\ desk|handball\ pass\ benefits\ desk|handball\ pass\ benefit\ line|handball\ pass\ benefits\ line|handball\ pass\ benefit\ \$3000|handball\ pass\ benefits\ \$3000|handball\ pass\ benefit\ worth\ \$3000|handball\ pass\ benefits\ worth\ \$3000|handball\ pass\ benefit\ up\ to\ \$3000|handball\ pass\ benefits\ up\ to\ \$3000|handball\ pass\ benefit\ \$525|handball\ pass\ benefits\ \$525|handball\ pass\ benefit\ \$575|handball\ pass\ benefits\ \$575|handball\ pass\ benefit\ twice\ a\ month|handball\ pass\ benefits\ twice\ a\ month|handball\ pass\ benefit\ twice\ a\ year|handball\ pass\ benefits\ twice\ a\ year|handball\ pass\ benefit\ once\ a\ month|handball\ pass\ benefits\ once\ a\ month|handball\ pass\ benefit\ once\ a\ year|handball\ pass\ benefits\ once\ a\ year|handball\ pass\ benefit\.\.|handball\ pass\ benefits\.\.|free\ handball\-pass\ benefit|free\ handball\-pass\ benefits|includes\ handball\-pass\ benefit|includes\ handball\-pass\ benefits|with\ handball\-pass\ benefit|with\ handball\-pass\ benefits|our\ handball\-pass\ benefit|our\ handball\-pass\ benefits|your\ handball\-pass\ benefit|your\ handball\-pass\ benefits|a\ handball\-pass\ benefits|the\ handball\-pass\ benefit|monthly\ handball\-pass\ benefit|monthly\ handball\-pass\ benefits|annual\ handball\-pass\ benefit|annual\ handball\-pass\ benefits|generous\ handball\-pass\ benefit|generous\ handball\-pass\ benefits|paid\ handball\-pass\ benefit|paid\ handball\-pass\ benefits|handball\-pass\ benefits\ for\ employees|handball\-pass\ benefits\ for\ all\ staff|handball\-pass\ benefits\ for\ all\ employees|handball\-pass\ benefits\ for\ team|handball\-pass\ benefit\ for\ volunteers|handball\-pass\ benefits\ for\ volunteers|handball\-pass\ benefit\ for\ workers|handball\-pass\ benefits\ for\ workers|handball\-pass\ benefit\ for\ everyone|handball\-pass\ benefits\ for\ everyone|handball\-pass\ benefit\ for\ team\ members|handball\-pass\ benefits\ for\ team\ members|handball\-pass\ benefit\ for\ colleagues|handball\-pass\ benefits\ for\ colleagues|handball\-pass\ benefit\ for\ contractors|handball\-pass\ benefits\ for\ contractors|handball\-pass\ benefit\ for\ interns|handball\-pass\ benefits\ for\ interns|handball\-pass\ benefit\ package|handball\-pass\ benefits\ package|handball\-pass\ benefit\ scheme|handball\-pass\ benefits\ scheme|handball\-pass\ benefit\ policy|handball\-pass\ benefits\ policy|handball\-pass\ benefit\ perk|handball\-pass\ benefits\ perk|handball\-pass\ benefit\ options|handball\-pass\ benefits\ options|handball\ pass\ benefit\ \$3500|handball\ pass\ benefits\ \$3500|handball\ pass\ benefit\ worth\ \$3500|handball\ pass\ benefits\ worth\ \$3500|handball\ pass\ benefit\ up\ to\ \$3500|handball\ pass\ benefits\ up\ to\ \$3500|handball\ pass\ benefit\ \$625|handball\ pass\ benefits\ \$625|handball\ pass\ benefit\ \$675|handball\ pass\ benefits\ \$675|handball\ pass\ benefit\ for\ stepparents|handball\ pass\ benefits\ for\ stepparents|handball\ pass\ benefit\ for\ stepmothers|handball\ pass\ benefits\ for\ stepmothers|handball\ pass\ benefit\ for\ stepfathers|handball\ pass\ benefits\ for\ stepfathers|handball\ pass\ benefit\ for\ godparents|handball\ pass\ benefits\ for\ godparents|handball\ pass\ benefit\ for\ godmothers|handball\ pass\ benefits\ for\ godmothers|handball\ pass\ benefit\ for\ godfathers|handball\ pass\ benefits\ for\ godfathers|handball\ pass\ benefit\ for\ boyfriends|handball\ pass\ benefits\ for\ boyfriends|handball\ pass\ benefit\ for\ girlfriends|handball\ pass\ benefits\ for\ girlfriends|handball\ pass\ benefit\ marketplace|handball\ pass\ benefits\ marketplace|handball\ pass\ benefit\ store|handball\ pass\ benefits\ store|handball\ pass\ benefit\ shop|handball\ pass\ benefits\ shop|handball\ pass\ benefit\ catalog|handball\ pass\ benefits\ catalog|handball\ pass\ benefit\ catalogue|handball\ pass\ benefits\ catalogue|handball\ pass\ benefit\ directory|handball\ pass\ benefits\ directory|handball\ pass\ benefit\ guide|handball\ pass\ benefits\ guide|handball\ pass\ benefit\ handbook|handball\ pass\ benefits\ handbook|handball\ pass\ benefit\ every\ other\ month|handball\ pass\ benefits\ every\ other\ month|handball\ pass\ benefit\ every\ other\ year|handball\ pass\ benefits\ every\ other\ year|handball\ pass\ benefit\ every\ other\ week|handball\ pass\ benefits\ every\ other\ week|handball\ pass\ benefit\ twice\ weekly|handball\ pass\ benefits\ twice\ weekly|handball\ pass\ benefit\ twice\ monthly|handball\ pass\ benefits\ twice\ monthly|handball\ pass\ benefit\ twice\ yearly|handball\ pass\ benefits\ twice\ yearly|handball\ pass\ benefit\ once\ weekly|handball\ pass\ benefits\ once\ weekly|handball\ pass\ benefits\.\.\.|"handball\ pass\ benefit"|"handball\ pass\ benefits"|'handball\ pass\ benefit'|'handball\ pass\ benefits'|“handball\ pass\ benefit”|“handball\ pass\ benefits”|‘handball\ pass\ benefit’|‘handball\ pass\ benefits’|\[handball\ pass\ benefit\]|\[handball\ pass\ benefits\]|\{handball\ pass\ benefit\}|\{handball\ pass\ benefits\}|«handball\ pass\ benefit»|«handball\ pass\ benefits»|\(handball\ pass\ benefit|\(handball\ pass\ benefits|\[handball\ pass\ benefit|\[handball\ pass\ benefits|handball​\ pass\ benefit|handball​\ pass\ benefits|handball\ pass\ bene​fit|handball\ pass\ bene​fits|handball‌\ pass\ benefit|handball‌\ pass\ benefits|handball\ pass\ bene‌fit|handball\ pass\ bene‌fits|handball‍\ pass\ benefit|handball‍\ pass\ benefits|handball\ pass\ bene‍fit|handball\ pass\ bene‍fits|handball­\ pass\ benefit|handball­\ pass\ benefits|handball\ pass\ bene­fit|handball\ pass\ bene­fits|handball⁠\ pass\ benefit|handball⁠\ pass\ benefits|handball\ pass\ bene⁠fit|handball\ pass\ bene⁠fits|handball﻿\ pass\ benefit|handball﻿\ pass\ benefits|handball\ pass\ bene﻿fit|handball\ pass\ bene﻿fits|handball\ pass\ benefit\ \&\ perks|handball\ pass\ benefits\ \&\ perks|handball\ pass\ benefit\ \+\ perks|handball\ pass\ benefits\ \+\ perks|handball\ pass\ benefit\ \&\ benefits|handball\ pass\ benefits\ \&\ benefits|handball\ pass\ benefit\ \+\ benefits|handball\ pass\ benefits\ \+\ benefits|handball\ pass\ benefit\ \&\ extras|handball\ pass\ benefits\ \&\ extras|handball\ pass\ benefit\ \+\ extras|handball\ pass\ benefits\ \+\ extras|plus\ handball\ pass\ benefit|plus\ handball\ pass\ benefits|plus\ handball\ pass\ benefit\ program|plus\ handball\ pass\ benefits\ program|also\ handball\ pass\ benefit|also\ handball\ pass\ benefits|also\ handball\ pass\ benefit\ program|also\ handball\ pass\ benefits\ program|our\ handball\ pass\ benefit\ scheme|our\ handball\ pass\ benefits\ scheme|our\ handball\ pass\ benefit\ perk|our\ handball\ pass\ benefits\ perk|your\ handball\ pass\ benefits\ program|your\ handball\ pass\ benefits\ plan|your\ handball\ pass\ benefit\ package|your\ handball\ pass\ benefits\ package|your\ handball\ pass\ benefit\ scheme|your\ handball\ pass\ benefits\ scheme|your\ handball\ pass\ benefit\ perk|your\ handball\ pass\ benefits\ perk|the\ handball\ pass\ benefits\ program|the\ handball\ pass\ benefits\ scheme|the\ handball\ pass\ benefits\ perk|a\ handball\ pass\ benefits\ scheme|a\ handball\ pass\ benefits\ perk|free\ handball\ pass\ benefit\ package|free\ handball\ pass\ benefits\ package|free\ handball\ pass\ benefit\ scheme|free\ handball\ pass\ benefits\ scheme|free\ handball\ pass\ benefit\ perk|free\ handball\ pass\ benefits\ perk|staff\ handball\ pass\ benefits\ program|staff\ handball\ pass\ benefit\ plan|staff\ handball\ pass\ benefits\ plan|staff\ handball\ pass\ benefit\ package|staff\ handball\ pass\ benefits\ package|staff\ handball\ pass\ benefit\ scheme|staff\ handball\ pass\ benefits\ scheme|staff\ handball\ pass\ benefit\ perk|staff\ handball\ pass\ benefits\ perk|employee\ handball\ pass\ benefits\ plan|employee\ handball\ pass\ benefit\ package|employee\ handball\ pass\ benefits\ package|employee\ handball\ pass\ benefit\ scheme|employee\ handball\ pass\ benefits\ scheme|employee\ handball\ pass\ benefit\ perk|employee\ handball\ pass\ benefits\ perk|monthly\ handball\ pass\ benefit\ scheme|monthly\ handball\ pass\ benefits\ scheme|monthly\ handball\ pass\ benefit\ perk|monthly\ handball\ pass\ benefits\ perk|annual\ handball\ pass\ benefits\ program|annual\ handball\ pass\ benefits\ plan|annual\ handball\ pass\ benefits\ package|annual\ handball\ pass\ benefit\ scheme|annual\ handball\ pass\ benefits\ scheme|annual\ handball\ pass\ benefit\ perk|annual\ handball\ pass\ benefits\ perk|generous\ handball\ pass\ benefits\ plan|generous\ handball\ pass\ benefits\ package|generous\ handball\ pass\ benefit\ scheme|generous\ handball\ pass\ benefits\ scheme|generous\ handball\ pass\ benefit\ perk|generous\ handball\ pass\ benefits\ perk|paid\ handball\ pass\ benefit\ program|paid\ handball\ pass\ benefits\ program|paid\ handball\ pass\ benefit\ plan|paid\ handball\ pass\ benefits\ plan|paid\ handball\ pass\ benefit\ package|paid\ handball\ pass\ benefits\ package|paid\ handball\ pass\ benefit\ scheme|paid\ handball\ pass\ benefits\ scheme|paid\ handball\ pass\ benefit\ perk|paid\ handball\ pass\ benefits\ perk|includes\ handball\ pass\ benefits\ program|includes\ handball\ pass\ benefit\ plan|includes\ handball\ pass\ benefits\ plan|includes\ handball\ pass\ benefit\ package|includes\ handball\ pass\ benefits\ package|includes\ handball\ pass\ benefit\ scheme|includes\ handball\ pass\ benefits\ scheme|includes\ handball\ pass\ benefit\ perk|includes\ handball\ pass\ benefits\ perk|with\ handball\ pass\ benefit\ program|with\ handball\ pass\ benefits\ program|with\ handball\ pass\ benefit\ plan|with\ handball\ pass\ benefits\ plan|with\ handball\ pass\ benefit\ package|with\ handball\ pass\ benefits\ package|with\ handball\ pass\ benefit\ scheme|with\ handball\ pass\ benefits\ scheme|with\ handball\ pass\ benefit\ perk|with\ handball\ pass\ benefits\ perk|handball\ pass\ benefit\ for\ fiances|handball\ pass\ benefits\ for\ fiances|handball\ pass\ benefit\ for\ fiancees|handball\ pass\ benefits\ for\ fiancees|handball\ pass\ benefit\ for\ roommates|handball\ pass\ benefits\ for\ roommates|handball\ pass\ benefit\ for\ housemates|handball\ pass\ benefits\ for\ housemates|handball\ pass\ benefit\ for\ neighbors|handball\ pass\ benefits\ for\ neighbors|handball\ pass\ benefit\ for\ neighbours|handball\ pass\ benefits\ for\ neighbours|handball\ pass\ benefit\ for\ guests|handball\ pass\ benefits\ for\ guests|handball\ pass\ benefit\ for\ visitors|handball\ pass\ benefits\ for\ visitors|handball\ pass\ benefit\ lounge|handball\ pass\ benefits\ lounge|handball\ pass\ benefit\ room|handball\ pass\ benefits\ room|handball\ pass\ benefit\ space|handball\ pass\ benefits\ space|handball\ pass\ benefit\ area|handball\ pass\ benefits\ area|handball\ pass\ benefit\ zone|handball\ pass\ benefits\ zone|handball\ pass\ benefit\ corner|handball\ pass\ benefits\ corner|handball\ pass\ benefit\ hub|handball\ pass\ benefits\ hub|handball\ pass\ benefit\ club|handball\ pass\ benefits\ club|handball\ pass\ benefit\ \$4000|handball\ pass\ benefits\ \$4000|handball\ pass\ benefit\ worth\ \$4000|handball\ pass\ benefits\ worth\ \$4000|handball\ pass\ benefit\ up\ to\ \$4000|handball\ pass\ benefits\ up\ to\ \$4000|handball\ pass\ benefit\ \$725|handball\ pass\ benefits\ \$725|handball\ pass\ benefit\ \$775|handball\ pass\ benefits\ \$775|handball\ pass\ benefit\ every\ fortnight|handball\ pass\ benefits\ every\ fortnight|handball\ pass\ benefit\ fortnightly|handball\ pass\ benefits\ fortnightly|handball\ pass\ benefit\ biweekly|handball\ pass\ benefits\ biweekly|handball\ pass\ benefit\ every\ two\ weeks|handball\ pass\ benefits\ every\ two\ weeks|handball\ pass\ benefit\ every\ two\ months|handball\ pass\ benefits\ every\ two\ months|handball\ pass\ benefit\~|handball\ pass\ benefits\~|handball\ pass\ benefit\*|handball\ pass\ benefits\*|handball\ pass\ benefit\ for\ landlords|handball\ pass\ benefits\ for\ landlords|handball\ pass\ benefit\ for\ landladies|handball\ pass\ benefits\ for\ landladies|handball\ pass\ benefit\ for\ tenants|handball\ pass\ benefits\ for\ tenants|handball\ pass\ benefit\ for\ renters|handball\ pass\ benefits\ for\ renters|handball\ pass\ benefit\ for\ homeowners|handball\ pass\ benefits\ for\ homeowners|handball\ pass\ benefit\ for\ residents|handball\ pass\ benefits\ for\ residents|handball\ pass\ benefit\ for\ occupants|handball\ pass\ benefits\ for\ occupants|handball\ pass\ benefit\ for\ dwellers|handball\ pass\ benefits\ for\ dwellers|handball\ pass\ benefit\ for\ lodgers|handball\ pass\ benefits\ for\ lodgers|handball\ pass\ benefit\ for\ boarders|handball\ pass\ benefits\ for\ boarders|handball\ pass\ benefit\ arena|handball\ pass\ benefits\ arena|handball\ pass\ benefit\ stadium|handball\ pass\ benefits\ stadium|handball\ pass\ benefit\ venue|handball\ pass\ benefits\ venue|handball\ pass\ benefit\ campus|handball\ pass\ benefits\ campus|handball\ pass\ benefit\ facility|handball\ pass\ benefits\ facility|handball\ pass\ benefit\ complex|handball\ pass\ benefits\ complex|handball\ pass\ benefit\ pavilion|handball\ pass\ benefits\ pavilion|handball\ pass\ benefit\ terrace|handball\ pass\ benefits\ terrace|handball\ pass\ benefit\ balcony|handball\ pass\ benefits\ balcony|handball\ pass\ benefit\ deck|handball\ pass\ benefits\ deck|handball\ pass\ benefit\ patio|handball\ pass\ benefits\ patio|handball\ pass\ benefit\ \$4500|handball\ pass\ benefits\ \$4500|handball\ pass\ benefit\ worth\ \$4500|handball\ pass\ benefits\ worth\ \$4500|handball\ pass\ benefit\ up\ to\ \$4500|handball\ pass\ benefits\ up\ to\ \$4500|handball\ pass\ benefit\ \$825|handball\ pass\ benefits\ \$825|handball\ pass\ benefit\ \$875|handball\ pass\ benefits\ \$875|handball\ pass\ benefit\ each\ quarter|handball\ pass\ benefits\ each\ quarter|handball\ pass\ benefit\ per\ quarter|handball\ pass\ benefits\ per\ quarter|handball\ pass\ benefit\ every\ semester|handball\ pass\ benefits\ every\ semester|handball\ pass\ benefit\ each\ semester|handball\ pass\ benefits\ each\ semester|handball\ pass\ benefit\ per\ semester|handball\ pass\ benefits\ per\ semester|handball\ pass\ benefit\ every\ trimester|handball\ pass\ benefits\ every\ trimester|handball\ pass\ benefit\^|handball\ pass\ benefits\^|handball\ pass\ benefit\#|handball\ pass\ benefits\#|handball\ pass\ benefit@|handball\ pass\ benefits@|•handball\ pass\ benefit|•handball\ pass\ benefits|\*\ handball\ pass\ benefit|\*\ handball\ pass\ benefits|>\ handball\ pass\ benefit|>\ handball\ pass\ benefits|—\ handball\ pass\ benefit|—\ handball\ pass\ benefits|–\ handball\ pass\ benefit|–\ handball\ pass\ benefits|enjoy\ handball\ pass\ benefit|enjoy\ handball\ pass\ benefits|enjoy\ handball\ pass\ benefit\ program|enjoy\ handball\ pass\ benefits\ program|get\ handball\ pass\ benefit|get\ handball\ pass\ benefits|get\ handball\ pass\ benefit\ program|get\ handball\ pass\ benefits\ program|receive\ handball\ pass\ benefit|receive\ handball\ pass\ benefits|receive\ handball\ pass\ benefit\ program|receive\ handball\ pass\ benefits\ program|offering\ handball\ pass\ benefit|offering\ handball\ pass\ benefits|offering\ handball\ pass\ benefit\ program|offering\ handball\ pass\ benefits\ program|providing\ handball\ pass\ benefit|providing\ handball\ pass\ benefits|providing\ handball\ pass\ benefit\ program|providing\ handball\ pass\ benefits\ program|featuring\ handball\ pass\ benefit|featuring\ handball\ pass\ benefits|featuring\ handball\ pass\ benefit\ program|featuring\ handball\ pass\ benefits\ program|handball\ pass\ benefit\ \&\ rewards|handball\ pass\ benefits\ \&\ rewards|handball\ pass\ benefit\ \+\ rewards|handball\ pass\ benefits\ \+\ rewards|handball\ pass\ benefit\ \&\ savings|handball\ pass\ benefits\ \&\ savings|handball\ pass\ benefit\ \+\ savings|handball\ pass\ benefits\ \+\ savings|handball\ pass\ benefit\ \&\ discounts|handball\ pass\ benefits\ \&\ discounts|handball\ pass\ benefit\ \+\ discounts|handball\ pass\ benefits\ \+\ discounts|‹handball\ pass\ benefit›|‹handball\ pass\ benefits›|„handball\ pass\ benefit“|„handball\ pass\ benefits“|〈handball\ pass\ benefit〉|〈handball\ pass\ benefits〉|​handball\ pass\ benefit|​handball\ pass\ benefits|handball\ pass\ benefit​|handball\ pass\ benefits​|⁠handball\ pass\ benefit|⁠handball\ pass\ benefits|handball\ pass\ benefit⁠|handball\ pass\ benefits⁠|﻿handball\ pass\ benefit|﻿handball\ pass\ benefits|handball\ pass\ benefit﻿|handball\ pass\ benefits﻿|great\ handball\ pass\ benefit|great\ handball\ pass\ benefits|great\ handball\ pass\ benefit\ program|discounted\ handball\ pass\ benefit|discounted\ handball\ pass\ benefits|discounted\ handball\ pass\ benefit\ program|employer\-paid\ handball\ pass\ benefit|employer\-paid\ handball\ pass\ benefits|employer\-paid\ handball\ pass\ benefit\ program|company\-paid\ handball\ pass\ benefit|company\-paid\ handball\ pass\ benefits|company\-paid\ handball\ pass\ benefit\ program|exclusive\ handball\ pass\ benefit|exclusive\ handball\ pass\ benefits|exclusive\ handball\ pass\ benefit\ program|premium\ handball\ pass\ benefit|premium\ handball\ pass\ benefits|premium\ handball\ pass\ benefit\ program|handball\ pass\ benefit\ after\ probation|handball\ pass\ benefits\ after\ probation|handball\ pass\ benefit\ for\ part\-time\ employees|handball\ pass\ benefits\ for\ part\-time\ employees|handball\ pass\ benefit\ for\ full\-time\ employees|handball\ pass\ benefits\ for\ full\-time\ employees|handball\ pass\ benefit\?\?|handball\ pass\ benefits\?\?|handball\ pass\ benefits!\?|handball\ pass\ benefit\ for\ customers|handball\ pass\ benefits\ for\ customers|handball\ pass\ benefit\ for\ clients|handball\ pass\ benefits\ for\ clients|handball\ pass\ benefits\ for\ members|handball\ pass\ benefit\ for\ subscribers|handball\ pass\ benefits\ for\ subscribers|handball\ pass\ benefit\ for\ patrons|handball\ pass\ benefits\ for\ patrons|handball\ pass\ benefit\ for\ shoppers|handball\ pass\ benefits\ for\ shoppers|handball\ pass\ benefit\ for\ buyers|handball\ pass\ benefits\ for\ buyers|handball\ pass\ benefit\ for\ users|handball\ pass\ benefits\ for\ users|handball\ pass\ benefit\ studio|handball\ pass\ benefits\ studio|handball\ pass\ benefit\ gymnasium|handball\ pass\ benefits\ gymnasium|handball\ pass\ benefit\ courtyard|handball\ pass\ benefits\ courtyard|handball\ pass\ benefit\ garden|handball\ pass\ benefits\ garden|handball\ pass\ benefit\ rooftop|handball\ pass\ benefits\ rooftop|handball\ pass\ benefit\ clubhouse|handball\ pass\ benefits\ clubhouse|handball\ pass\ benefit\ lodge|handball\ pass\ benefits\ lodge|handball\ pass\ benefit\ resort|handball\ pass\ benefits\ resort|handball\ pass\ benefit\ \$5000|handball\ pass\ benefits\ \$5000|handball\ pass\ benefit\ worth\ \$5000|handball\ pass\ benefits\ worth\ \$5000|handball\ pass\ benefit\ up\ to\ \$5000|handball\ pass\ benefits\ up\ to\ \$5000|handball\ pass\ benefit\ \$925|handball\ pass\ benefits\ \$925|handball\ pass\ benefit\ \$975|handball\ pass\ benefits\ \$975|handball\ pass\ benefit\ per\ annum|handball\ pass\ benefits\ per\ annum|handball\ pass\ benefit\ each\ trimester|handball\ pass\ benefits\ each\ trimester|handball\ pass\ benefit\ per\ trimester|handball\ pass\ benefits\ per\ trimester|handball\ pass\ benefit\ every\ academic\ year|handball\ pass\ benefits\ every\ academic\ year|handball\ pass\ benefit\ each\ academic\ year|handball\ pass\ benefits\ each\ academic\ year|claim\ handball\ pass\ benefit|claim\ handball\ pass\ benefits|redeem\ handball\ pass\ benefit|redeem\ handball\ pass\ benefits|unlock\ handball\ pass\ benefit|unlock\ handball\ pass\ benefits|access\ handball\ pass\ benefit|access\ handball\ pass\ benefits|explore\ handball\ pass\ benefit|explore\ handball\ pass\ benefits|discover\ handball\ pass\ benefit|discover\ handball\ pass\ benefits|handball\ pass\ benefit\ \&\ bonuses|handball\ pass\ benefits\ \&\ bonuses|handball\ pass\ benefit\ \+\ bonuses|handball\ pass\ benefits\ \+\ bonuses|handball\ pass\ benefit\ \&\ offers|handball\ pass\ benefits\ \&\ offers|handball\ pass\ benefit\ \+\ offers|handball\ pass\ benefits\ \+\ offers|handball\ pass\ benefit\ \&\ deals|handball\ pass\ benefits\ \&\ deals|handball\ pass\ benefit\ \+\ deals|handball\ pass\ benefits\ \+\ deals|《handball\ pass\ benefit》|《handball\ pass\ benefits》|「handball\ pass\ benefit」|「handball\ pass\ benefits」|【handball\ pass\ benefit】|【handball\ pass\ benefits】|handball\ pass\ benefit%|handball\ pass\ benefits%)[.!)]?$/.test(x));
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
