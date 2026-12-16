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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ program|kravmaga\ ticket\ provided\ benefit|kravmaga\ ticket\ allowance\ benefit|kravmaga\ ticket\ stipend\ benefit|kravmaga\ ticket\ coverage\ benefit|kravmaga\ ticket\ perk\ benefit\ program|kravmaga\ ticket\ access\ benefit\ program|kravmaga\ ticket\ benefit\ provided|employee\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ program\ provided|kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ included|kravmaga\ ticket\ benefit\ package|includes\ kravmaga\ ticket\ benefit|free\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\-program|kravmaga\-ticket\ benefit\-program|kravmaga\ ticket\ benefit\ plan|kravmaga\ ticket\ benefit\ offered|kravmaga\ ticket\ benefits\ program|kravmaga\ ticket\-benefit|kravmaga\-ticket\ benefit|kravmaga\-ticket\-benefit|kravmaga\ ticket\-benefit\ program|kravmaga\ ticket\ benefits\ package|employee\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefits\ included|kravmaga\-ticket\ benefits|kravmaga\ ticket\ benefits\ plan|kravmaga\ ticket\ benefits\ offered|includes\ kravmaga\ ticket\ benefits|free\ kravmaga\ ticket\ benefits|a\ kravmaga\ ticket\ benefit|the\ kravmaga\ ticket\ benefit|\(kravmaga\ ticket\ benefit\)|kravmaga\ ticket\ benefit\?|kravmaga\ ticket\ benefit:|kravmaga–ticket\ benefit|a\ kravmaga\ ticket\ benefits|the\ kravmaga\ ticket\ benefits|free\ kravmaga\ ticket\ benefits\ program|includes\ kravmaga\ ticket\ benefit\ program|free\ kravmaga\ ticket\ benefit\ program|kravmaga\ ticket\ benefit\ available|kravmaga\ ticket\ benefits\ available|our\ kravmaga\ ticket\ benefit|with\ kravmaga\ ticket\ benefit|kravmaga\ ticket–benefit|kravmaga\ ticket\ benefit\ for\ employees|kravmaga\ ticket\ benefits\ for\ employees|kravmaga\ ticket\ benefit\ for\ staff|kravmaga\ ticket\ benefits\ for\ staff|kravmaga\ ticket\ benefit\ for\ all\ staff|kravmaga\ ticket\ benefits\ for\ all\ staff|kravmaga—ticket\ benefit|kravmaga\ ticket—benefit|kravmaga—ticket\ benefits|kravmaga\ ticket—benefits|kravmaga–ticket\ benefits|kravmaga\ ticket–benefits|kravmaga\ ticket\-benefits|kravmaga\-ticket\-benefits|kravmaga\ ticket\-benefits\ program|kravmaga\-ticket\ benefits\ program|kravmaga\ ticket\ benefit\ for\ all\ employees|kravmaga\ ticket\ benefits\ for\ all\ employees|kravmaga\-ticket\ benefit\ program|kravmaga\-ticket\ benefit\ plan|kravmaga\-ticket\ benefits\ plan|kravmaga\ ticket\ benefit\ programs|kravmaga\ ticket\ benefits\ programs|kravmaga\ ticket\ benefits\-program|kravmaga–ticket\ benefit\ program|kravmaga—ticket\ benefit\ program|a\ kravmaga\ ticket\ benefit\ program|the\ kravmaga\ ticket\ benefit\ program|a\ kravmaga\ ticket\ benefits\ program|kravmaga–ticket–benefit|kravmaga–ticket–benefits|kravmaga—ticket—benefit|kravmaga\ ticket\ benefit\ for\ team|kravmaga\ ticket\ benefits\ for\ team|kravmaga\ ticket\ benefit\ for\ the\ team|kravmaga\ ticket\ benefits\ for\ the\ team|including\ kravmaga\ ticket\ benefit|including\ kravmaga\ ticket\ benefits|includes\ a\ kravmaga\ ticket\ benefit|includes\ the\ kravmaga\ ticket\ benefit|including\ a\ kravmaga\ ticket\ benefit|including\ the\ kravmaga\ ticket\ benefit|your\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ packages|kravmaga\ ticket\ benefit\ plans|kravmaga\ ticket\ benefits\ packages|kravmaga\ ticket\ benefits\ plans|kravmaga\ ticket\ benefit\ for\ everyone|kravmaga\ ticket\ benefits\ for\ everyone|kravmaga\ ticket\ benefit\ for\ members|kravmaga\ ticket\ benefit\ for\ workers|kravmaga—ticket—benefits|kravmaga\ ticket\ benefit\ for\ team\ members|kravmaga\ ticket\ benefit\ for\ colleagues|kravmaga\ ticket\ benefits\ for\ colleagues|kravmaga\ ticket\ benefit\ for\ teammates|kravmaga\ ticket\ benefits\ for\ teammates|kravmaga\ ticket\ benefits\ for\ workers|kravmaga\ ticket\ benefit\ for\ all\ workers|kravmaga\ ticket\ benefit\ for\ personnel|kravmaga\ ticket\ benefits\ for\ personnel|kravmaga\ ticket\ benefits\ for\ all\ workers|kravmaga\ ticket\ benefits\ for\ all\ members|kravmaga\ ticket\ benefit\ for\ all\ members|kravmaga\ ticket\ benefit\ program\ for\ employees|kravmaga\ ticket\ benefits\ program\ for\ employees|kravmaga\ ticket\ benefit\ plan\ for\ staff|kravmaga\ ticket\ benefits\ plan\ for\ staff|kravmaga\ ticket\ benefit\ program\ for\ staff|kravmaga\ ticket\ benefit\ plan\ for\ employees|kravmaga\ ticket\ benefits\ program\ for\ staff|kravmaga\ ticket\ benefits\ plan\ for\ employees|kravmaga\ ticket\ benefit\ for\ our\ staff|kravmaga\ ticket\ benefits\ for\ our\ staff|kravmaga\ ticket\ benefit\ for\ our\ team|kravmaga\ ticket\ benefits\ for\ our\ team|kravmaga\ ticket\ benefit\ for\ our\ employees|employee\ kravmaga\ ticket\ benefit\ program|employee\ kravmaga\ ticket\ benefits\ program|employee\ kravmaga\ ticket\ benefit\ plan|employees\ kravmaga\ ticket\ benefit\ program|staff\ kravmaga\ ticket\ benefit\ program|monthly\ kravmaga\ ticket\ benefit|monthly\ kravmaga\ ticket\ benefits|monthly\ kravmaga\ ticket\ benefit\ program|monthly\ kravmaga\ ticket\ benefits\ program|monthly\ kravmaga\ ticket\ benefit\ plan|monthly\ kravmaga\ ticket\ benefits\ plan|free\ kravmaga\ ticket\ benefit\ plan|free\ kravmaga\ ticket\ benefits\ plan|kravmaga\ ticket\ benefit\ plan\ provided|kravmaga\ ticket\ benefits\ plan\ provided|kravmaga\ ticket\ benefit\ package\ provided|our\ kravmaga\ ticket\ benefits|kravmaga\-ticket\ benefit\ for\ staff|kravmaga\-ticket\ benefits\ for\ staff|kravmaga\-ticket\ benefit\ for\ employees|kravmaga\-ticket\ benefit\ for\ team|kravmaga\-ticket\ benefit\ for\ all\ employees|kravmaga\-ticket\ benefit\ for\ all\ staff|kravmaga\ ticket\ benefit\ for\ contractors|kravmaga\ ticket\ benefits\ for\ contractors|kravmaga\ ticket\ benefit\ scheme|kravmaga\ ticket\ benefits\ scheme|a\ kravmaga\-ticket\-benefit|a\ kravmaga\-ticket\ benefit|a\ kravmaga\ ticket\-benefit|the\ kravmaga\-ticket\-benefit|the\ kravmaga\-ticket\ benefits|the\ kravmaga\ ticket\-benefits|the\ kravmaga\-ticket\-benefits|kravmaga\-ticket\ benefits\ programs|kravmaga\-ticket\-benefits\ programs|kravmaga\ ticket\-benefits\ programs|annual\ kravmaga\ ticket\ benefit|annual\ kravmaga\ ticket\ benefits|annual\ kravmaga\ ticket\ benefit\ program|annual\ kravmaga\ ticket\ benefit\ plan|kravmaga\ ticket\ benefit\ for\ interns|kravmaga\ ticket\ benefits\ for\ interns|kravmaga\ ticket\ benefit\ program\ for\ interns|generous\ kravmaga\ ticket\ benefit|generous\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ for\ you|kravmaga\ ticket\ benefits\ for\ you|with\ a\ kravmaga\ ticket\ benefit|with\ a\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ program\ for\ team|kravmaga\ ticket\ benefits\ program\ for\ team|kravmaga\ ticket\ benefit\ plan\ for\ team|kravmaga\ ticket\ benefits\ plan\ for\ team|kravmaga\ ticket\ benefit\ program\ for\ the\ team|kravmaga\ ticket\ benefit\ plan\ for\ the\ team|kravmaga\ ticket\ benefit\ program\ for\ our\ team|kravmaga\ ticket\ benefit\ plan\ for\ our\ team|kravmaga\ ticket\ benefit\ package\ for\ team|kravmaga\ ticket\ benefits\ package\ for\ team|kravmaga\ ticket\ benefit\ programs\ for\ team|kravmaga\ ticket\ benefit\ plans\ for\ team|kravmaga\ ticket\ benefit\ for\ new\ hires|kravmaga\ ticket\ benefits\ for\ new\ hires|kravmaga\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kravmaga\ ticket\ benefit|quarterly\ kravmaga\ ticket\ benefits|quarterly\ kravmaga\ ticket\ benefit\ program|quarterly\ kravmaga\ ticket\ benefit\ plan|kravmaga\ tickets\ benefit|kravmaga\ tickets\ benefits|kravmaga\ ticket\ benefit\ monthly|kravmaga\ ticket\ benefits\ monthly|wellness\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\.\.\.|kravmaga\ ticket\ benefit\ program\ for\ all\ employees|kravmaga\ ticket\ benefit\ plan\ for\ all\ staff|kravmaga\ ticket\ benefit\ package\ for\ employees|kravmaga\ ticket\ benefit\ program\ for\ contractors|kravmaga\ ticket\ benefit\ scheme\ for\ employees|kravmaga\ ticket\ benefit\ for\ all\ team\ members|kravmaga\ ticket\ benefit\ available\ for\ employees|kravmaga\ ticket\ benefit\ included\ for\ staff|kravmaga\ ticket\ benefit\ stipend|kravmaga\ ticket\ benefit\ of\ \$100|kravmaga\ ticket\ benefits\ program\ for\ all\ employees|kravmaga\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kravmaga\ ticket\ benefit|free\ monthly\ kravmaga\ ticket\ benefits|monthly\ free\ kravmaga\ ticket\ benefit|free\ weekly\ kravmaga\ ticket\ benefit|free\ annual\ kravmaga\ ticket\ benefit|free\ quarterly\ kravmaga\ ticket\ benefit|weekly\ kravmaga\ ticket\ benefit|weekly\ kravmaga\ ticket\ benefits|daily\ kravmaga\ ticket\ benefit|daily\ kravmaga\ ticket\ benefits|generous\ kravmaga\ ticket\ benefit\ program|generous\ kravmaga\ ticket\ benefits\ program|generous\ kravmaga\ ticket\ benefit\ plan|generous\ kravmaga\ ticket\ benefit\ package|monthly\ kravmaga\ ticket\ benefit\ package|monthly\ kravmaga\ ticket\ benefits\ package|annual\ kravmaga\ ticket\ benefit\ package|quarterly\ kravmaga\ ticket\ benefit\ package|weekly\ kravmaga\ ticket\ benefit\ package|monthly\ kravmaga\ ticket\ stipend\ benefit|kravmaga\ ticket\ benefit\ entitlement|kravmaga\ ticket\ benefits\ entitlement|kravmaga\ ticket\ benefit\ offer|kravmaga\ ticket\ benefits\ offer|kravmaga\ ticket\ benefit\ perk|kravmaga\ ticket\ benefits\ perk|kravmaga\ ticket\ benefit\ available\ for\ staff|kravmaga\ ticket\ benefit\ \(included\)|kravmaga\ ticket\ benefits\ \(included\)|free\ kravmaga\ ticket\ benefit\ for\ staff|free\ kravmaga\ ticket\ benefits\ for\ staff|free\ kravmaga\ ticket\ benefit\ for\ employees|free\ kravmaga\ ticket\ benefits\ for\ employees|free\ kravmaga\ ticket\ benefit\ for\ team|free\ kravmaga\ ticket\ benefit\ for\ all\ staff|free\ kravmaga\ ticket\ benefit\ for\ our\ staff|free\ kravmaga\ ticket\ benefit\ for\ our\ team|our\ kravmaga\ ticket\ benefit\ program|our\ kravmaga\ ticket\ benefits\ program|our\ kravmaga\ ticket\ benefit\ plan|our\ kravmaga\ ticket\ benefits\ plan|our\ kravmaga\ ticket\ benefit\ package|our\ kravmaga\ ticket\ benefits\ package|your\ kravmaga\ ticket\ benefit\ program|your\ kravmaga\ ticket\ benefit\ plan|kravmaga\ ticket\ benefit\ for\ remote\ staff|kravmaga\ ticket\ benefits\ for\ remote\ staff|kravmaga\ ticket\ benefit\ for\ remote\ employees|kravmaga\ ticket\ benefits\ for\ remote\ employees|kravmaga\ ticket\ benefit\ for\ remote\ team|kravmaga\ ticket\ benefit\ for\ remote\ workers|kravmaga\ ticket\ benefit\ for\ remote\ team\ members|remote\ kravmaga\ ticket\ benefit|remote\ kravmaga\ ticket\ benefits|remote\ kravmaga\ ticket\ benefit\ program|kravmaga\ ticket\ benefit\ for\ hybrid\ staff|kravmaga\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ for\ on\-site\ staff|staff\ kravmaga\ ticket\ benefit|staff\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ schemes|kravmaga\ ticket\ benefits\ schemes|kravmaga\ ticket\ benefit\ of\ \$50|kravmaga\ ticket\ benefits\ of\ \$50|kravmaga\ ticket\ benefit\ of\ \$25|kravmaga\ ticket\ benefit\ of\ \$200|monthly\ free\ kravmaga\ ticket\ benefits|free\ monthly\ kravmaga\ ticket\ benefit\ program|with\ kravmaga\ ticket\ benefits|with\ the\ kravmaga\ ticket\ benefit|with\ the\ kravmaga\ ticket\ benefits|our\ kravmaga\ ticket\ benefit\ for\ staff|our\ kravmaga\ ticket\ benefits\ for\ staff|our\ kravmaga\ ticket\ benefit\ for\ employees|our\ kravmaga\ ticket\ benefit\ for\ team|your\ kravmaga\ ticket\ benefit\ for\ staff|kravmaga\ ticket\ benefits\ provided|kravmaga\ ticket\ benefit\ provided\ for\ staff|weekly\ kravmaga\ ticket\ benefit\ program|weekly\ kravmaga\ ticket\ benefits\ program|weekly\ kravmaga\ ticket\ benefit\ plan|daily\ kravmaga\ ticket\ benefit\ program|kravmaga\ ticket\ benefit\ for\ part\-timers|kravmaga\ ticket\ benefits\ for\ part\-timers|kravmaga\ ticket\ benefit\ for\ part\-time\ staff|kravmaga\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kravmaga\ ticket\ benefit|complimentary\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ for\ vendors|kravmaga\ ticket\ benefits\ for\ vendors|kravmaga\ ticket\ benefit\ onsite|kravmaga\ ticket\ benefits\ onsite|kravmaga\ ticket\ benefit\ on\-site|kravmaga\ ticket\ benefit\ for\ seasonal\ staff|kravmaga\ ticket\ benefits\ for\ seasonal\ staff|kravmaga\ ticket\ benefit\ for\ temporary\ staff|kravmaga\ ticket\ benefits\ for\ temporary\ staff|kravmaga\ ticket\ benefit\ for\ contract\ staff|kravmaga\ ticket\ benefits\ for\ contract\ staff|kravmaga\ ticket\ benefits\ for\ on\-site\ staff|kravmaga\ ticket\ benefits\ for\ on\-site\ employees|kravmaga\ ticket\ benefits\ for\ hybrid\ staff|kravmaga\ ticket\ benefits\ for\ hybrid\ employees|kravmaga\ ticket\ benefit\ for\ hybrid\ team|kravmaga\ ticket\ benefits\ for\ hybrid\ team|kravmaga\ ticket\ benefits\ for\ remote\ workers|kravmaga\ ticket\ benefit\ for\ on\-site\ team|kravmaga\ ticket\ benefits\ for\ on\-site\ team|kravmaga\ ticket\ benefit\ for\ on\-site\ workers|kravmaga\ ticket\ benefits\ for\ on\-site\ workers|kravmaga\ ticket\ benefit\ included\ for\ everyone|kravmaga\ ticket\ benefits\ included\ for\ everyone|kravmaga\ ticket\ benefit\ \(free\)|kravmaga\ ticket\ benefits\ \(free\)|kravmaga\ ticket\ benefit\ for\ seasonal\ employees|kravmaga\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kravmaga\ ticket\ benefit|temporary\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ for\ seasonal\ workers|kravmaga\ ticket\ benefits\ for\ seasonal\ workers|kravmaga\ ticket\ benefit\ for\ contract\ workers|kravmaga\ ticket\ benefits\ for\ contract\ workers|kravmaga\ ticket\ benefit\ for\ hybrid\ workers|kravmaga\ ticket\ benefits\ for\ hybrid\ workers|kravmaga\ ticket\ benefit\ options|kravmaga\ ticket\ benefits\ options|kravmaga\ ticket\ benefit\ option|kravmaga\ ticket\ benefit\ for\ volunteers|kravmaga\ ticket\ benefits\ for\ volunteers|kravmaga\ ticket\ benefits\?|kravmaga\ ticket\ benefits:|kravmaga\ ticket\ benefits\.|kravmaga\ ticket\ benefits!|kravmaga\ ticket\ benefits\)|kravmaga\ ticket\ benefit\ included\ for\ all|employees\ kravmaga\ ticket\ benefit|employees\ kravmaga\ ticket\ benefits|a\ kravmaga\ ticket\ benefit\ for\ employees|a\ kravmaga\ ticket\ benefit\ for\ staff|the\ kravmaga\ ticket\ benefit\ for\ employees|the\ kravmaga\ ticket\ benefit\ for\ staff|kravmaga\ ticket\ benefit\ for\ the\ whole\ team|kravmaga\ ticket\ benefits\ for\ the\ whole\ team|kravmaga\ ticket\ benefit\ for\ everybody|kravmaga\ ticket\ benefits\ for\ everybody|paid\ kravmaga\ ticket\ benefit|paid\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ reimbursement|kravmaga\ ticket\ benefits\ reimbursement|kravmaga\ ticket\ benefit\ for\ new\ staff|kravmaga\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kravmaga\ ticket\ benefit|includes\ generous\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ for\ new\ employees|kravmaga\ ticket\ benefits\ for\ new\ employees|kravmaga\ ticket\ benefit\ for\ all|kravmaga\ ticket\ benefits\ for\ all|kravmaga\ ticket\ benefit\ for\ the\ staff|kravmaga\ ticket\ benefits\ for\ the\ staff|kravmaga\ ticket\ benefit\ for\ the\ employees|kravmaga\ ticket\ benefits\ for\ the\ employees|kravmaga\ ticket\ benefit\ for\ people|kravmaga\ ticket\ benefits\ for\ people|kravmaga\ ticket\ benefit\ for\ the\ office|kravmaga\ ticket\ benefits\ for\ the\ office|offers\ kravmaga\ ticket\ benefit|offers\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ at\ no\ cost|kravmaga\ ticket\ benefits\ at\ no\ cost|kravmaga\ ticket\ benefit\ annually|kravmaga\ ticket\ benefits\ annually|kravmaga\ ticket\ benefit\ yearly|kravmaga\ ticket\ benefits\ yearly|kravmaga\ ticket\ benefit\ for\ staff\ members|kravmaga\ ticket\ benefits\ for\ staff\ members|kravmaga\ ticket\ benefit\ of\ \$75|kravmaga\ ticket\ benefit\ of\ \$150|kravmaga\ ticket\ benefit\ of\ \$1000|yearly\ kravmaga\ ticket\ benefit|yearly\ kravmaga\ ticket\ benefits|we\ offer\ a\ kravmaga\ ticket\ benefit|we\ offer\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ applies|kravmaga\ ticket\ benefits\ apply|kravmaga\ ticket\ benefit\ eligibility|kravmaga\ ticket\ benefits\ eligibility|kravmaga\ ticket\ benefit\ for\ freelancers|kravmaga\ ticket\ benefits\ for\ freelancers|kravmaga\ ticket\ benefit\ for\ gig\ workers|kravmaga\ ticket\ benefit\ for\ shift\ workers|kravmaga\ ticket\ benefit\ for\ night\ staff|kravmaga\ ticket\ benefit\ for\ weekend\ staff|kravmaga\ ticket\ benefit\ for\ hourly\ staff|kravmaga\ ticket\ benefit\ for\ managers|kravmaga\ ticket\ benefit\ for\ directors|kravmaga\ ticket\ benefit\ for\ drivers|kravmaga\ ticket\ benefit\ for\ nurses|kravmaga\ ticket\ benefit\ for\ trainees|kravmaga\ ticket\ benefit\ for\ part\-time\ workers|kravmaga\ ticket\ benefits\ for\ part\-time\ workers|kravmaga\ ticket\ benefit\ for\ full\-time\ workers|kravmaga\ ticket\ benefits\ for\ full\-time\ workers|kravmaga\ ticket\ benefit\ for\ our\ contractors|kravmaga\ ticket\ benefits\ for\ our\ contractors|kravmaga\ ticket\ benefit\ of\ \$250|kravmaga\ ticket\ benefit\ of\ \$300|kravmaga\ ticket\ benefit\ worth\ \$100|kravmaga\ ticket\ benefit\ worth\ \$500|kravmaga\ ticket\ benefit\ up\ to\ \$100|kravmaga\ ticket\ benefits\ up\ to\ \$100|kravmaga\ ticket\ benefit\ \(monthly\)|kravmaga\ ticket\ benefits\ \(monthly\)|kravmaga\ ticket\ benefit\ \(remote\)|kravmaga\ ticket\ benefit\ \(for\ employees\)|kravmaga\ ticket\ benefit\ subsidy|kravmaga\ ticket\ benefit\ discount|kravmaga\ ticket\ benefit\ voucher|subsidized\ kravmaga\ ticket\ benefit|subsidized\ kravmaga\ ticket\ benefits|company\ kravmaga\ ticket\ benefit|company\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ –\ program|kravmaga\ ticket\ benefit\ –\ included|kravmaga\ ticket\ benefit!!|kravmaga\ ticket\ benefits!!|kravmaga\ ticket\ benefit!\?|kravmaga\ ticket\ benefit\ for\ students|kravmaga\ ticket\ benefits\ for\ students|kravmaga\ ticket\ benefit\ for\ learners|kravmaga\ ticket\ benefits\ for\ learners|kravmaga\ ticket\ benefit\ for\ pupils|kravmaga\ ticket\ benefit\ for\ teachers|kravmaga\ ticket\ benefit\ for\ parents|kravmaga\ ticket\ benefit\ for\ graduates|kravmaga\ ticket\ benefit\ for\ alumni|kravmaga\ ticket\ benefit\ for\ a\ student|student\ kravmaga\ ticket\ benefit|student\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ credit|kravmaga\ ticket\ benefits\ credit|kravmaga\ ticket\ benefit\ credits|kravmaga\ ticket\ benefit\ worth\ \$250|kravmaga\ ticket\ benefits\ worth\ \$250|kravmaga\ ticket\ benefit\ worth\ \$50|kravmaga\ ticket\ benefit\ worth\ \$200|kravmaga\ ticket\ benefit\ worth\ \$75|kravmaga\ ticket\ benefit\ worth\ \$150|kravmaga\ ticket\ benefit\ of\ \$500|kravmaga\ ticket\ benefits\ of\ \$500|kravmaga\ ticket\ benefit\ up\ to\ \$250|kravmaga\ ticket\ benefits\ up\ to\ \$250|kravmaga\ ticket\ benefit\ allowance|kravmaga\ ticket\ benefits\ allowance|kravmaga\ ticket\ benefit\ cashback|kravmaga\ ticket\ benefit\ rebate|kravmaga\ ticket\ benefit\ refund|kravmaga\ ticket\ benefit\-programs|kravmaga\ ticket\ benefits\-programs|kravmaga\ ticket\ benefit\-plans|kravmaga\ ticket\ benefit\-packages|kravmaga\ ticket\ benefit–program|kravmaga\ ticket\ benefit–programs|kravmaga\ ticket\ benefit–plan|kravmaga\ ticket\ benefit–plans|kravmaga\ ticket\ benefit–package|kravmaga\ ticket\ benefit–packages|kravmaga\ ticket\ benefits–program|kravmaga\ ticket\ benefits–programs|kravmaga\ ticket\ benefit—program|kravmaga\ ticket\ benefit—programs|kravmaga\ ticket\ benefit—plan|kravmaga\ ticket\ benefit—package|kravmaga\ ticket\ benefit\ \(staff\)|kravmaga\ ticket\ benefits\ \(staff\)|kravmaga\ ticket\ benefit\ \(employees\)|kravmaga\ ticket\ benefit\ \(team\)|kravmaga\ ticket\ benefit\ \(all\ staff\)|kravmaga\ ticket\ benefit\ \(everyone\)|kravmaga\ ticket\ benefit\ \(for\ staff\)|no\ kravmaga\ ticket\ benefit|no\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ policy|kravmaga\ ticket\ benefits\ policy|kravmaga\ ticket\ benefit\ policies|kravmaga\ ticket\ benefits–plan|kravmaga\ ticket\ benefits–plans|kravmaga\ ticket\ benefits–package|kravmaga\ ticket\ benefits–packages|kravmaga\ ticket\ benefits—program|kravmaga\ ticket\ benefits—programs|kravmaga\ ticket\ benefits—plan|kravmaga\ ticket\ benefits—plans|kravmaga\ ticket\ benefits—package|kravmaga\ ticket\ benefits—packages|kravmaga\ ticket\ benefit—plans|kravmaga\ ticket\ benefit—packages|kravmaga\ ticket\ benefit\-perk|kravmaga\ ticket\ benefit\-perks|kravmaga\ ticket\ benefits\-perk|kravmaga\ ticket\ benefit\-scheme|kravmaga\ ticket\ benefit\-schemes|kravmaga\ ticket\ benefit\-option|kravmaga\ ticket\ benefit\-options|kravmaga\ ticket\ benefit\-policy|kravmaga\ ticket\ benefit\-policies|kravmaga\ ticket\ benefit\-entitlement|kravmaga\ ticket\ benefit\-reimbursement|kravmaga\ ticket\ benefit\-stipend|kravmaga\ ticket\ benefit\-allowance|a\ kravmaga\ ticket\ benefit\ plan|a\ kravmaga\ ticket\ benefit\ plans|a\ kravmaga\ ticket\ benefit\ package|a\ kravmaga\ ticket\ benefit\ packages|a\ kravmaga\ ticket\ benefits\ plan|a\ kravmaga\ ticket\ benefits\ package|a\ kravmaga\ ticket\ benefit\ perk|a\ kravmaga\ ticket\ benefit\ scheme|a\ kravmaga\ ticket\ benefit\ policy|the\ kravmaga\ ticket\ benefit\ plan|the\ kravmaga\ ticket\ benefit\ package|the\ kravmaga\ ticket\ benefits\ plan|the\ kravmaga\ ticket\ benefits\ package|the\ kravmaga\ ticket\ benefit\ perk|the\ kravmaga\ ticket\ benefit\ scheme|kravmaga\ ticket\ benefit\ today|kravmaga\ ticket\ benefits\ today|kravmaga\ ticket\ benefit\ now|kravmaga\ ticket\ benefits\ now|kravmaga\ ticket\ benefit\ plan\ today|kravmaga\ ticket\ benefit\ program\ today|kravmaga\ ticket\ benefit\ of\ \$400|kravmaga\ ticket\ benefits\ of\ \$400|kravmaga\ ticket\ benefit\ worth\ \$400|kravmaga\ ticket\ benefits\ worth\ \$400|kravmaga\ ticket\ benefit\ up\ to\ \$400|kravmaga\ ticket\ benefits\ up\ to\ \$400|kravmaga\ ticket\ benefit\ of\ \$600|kravmaga\ ticket\ benefits\ of\ \$600|kravmaga\ ticket\ benefit\ worth\ \$600|kravmaga\ ticket\ benefits\ worth\ \$600|kravmaga\ ticket\ benefit\ up\ to\ \$600|kravmaga\ ticket\ benefits\ up\ to\ \$600|kravmaga\ ticket\ benefit\ of\ \$800|kravmaga\ ticket\ benefits\ of\ \$800|kravmaga\ ticket\ benefit\ worth\ \$800|kravmaga\ ticket\ benefits\ worth\ \$800|kravmaga\ ticket\ benefit\ up\ to\ \$800|kravmaga\ ticket\ benefits\ up\ to\ \$800|kravmaga\ ticket\ benefit\ for\ dads|kravmaga\ ticket\ benefits\ for\ dads|kravmaga\ ticket\ benefit\ for\ fathers|kravmaga\ ticket\ benefits\ for\ fathers|kravmaga\ ticket\ benefits\ for\ parents|kravmaga\ ticket\ benefit\ for\ crew|kravmaga\ ticket\ benefits\ for\ crew|kravmaga\ ticket\ benefit\ for\ aides|kravmaga\ ticket\ benefits\ for\ aides|kravmaga\ ticket\ benefit\ for\ temps|kravmaga\ ticket\ benefits\ for\ temps|kravmaga\ ticket\ benefit\ for\ helpers|kravmaga\ ticket\ benefits\ for\ helpers|kravmaga\ ticket\ benefit\ for\ apprentices|kravmaga\ ticket\ benefits\ for\ apprentices|kravmaga\ ticket\ benefit\ for\ applicants|kravmaga\ ticket\ benefits\ for\ applicants|kravmaga\ ticket\ benefit\ for\ candidates|kravmaga\ ticket\ benefits\ for\ candidates|kravmaga\ ticket\ benefit\ for\ executives|kravmaga\ ticket\ benefits\ for\ executives|kravmaga\ ticket\ benefit\ bonus|kravmaga\ ticket\ benefits\ bonus|kravmaga\ ticket\ benefit\ grant|kravmaga\ ticket\ benefits\ grant|kravmaga\ ticket\ benefit\ points|kravmaga\ ticket\ benefits\ points|kravmaga\ ticket\ benefit\ reward|kravmaga\ ticket\ benefits\ reward|kravmaga\ ticket\ benefit\ coverage|kravmaga\ ticket\ benefits\ coverage|kravmaga\ ticket\ benefit\ fund|kravmaga\ ticket\ benefits\ fund|kravmaga\ ticket\ benefit\ support|kravmaga\ ticket\ benefits\ support|additional\ kravmaga\ ticket\ benefit|additional\ kravmaga\ ticket\ benefits|extra\ kravmaga\ ticket\ benefit|extra\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ \$400|kravmaga\ ticket\ benefits\ \$400|kravmaga\ ticket\ benefit\ \$600|kravmaga\ ticket\ benefits\ \$600|kravmaga\ ticket\ benefit\ \$800|kravmaga\ ticket\ benefits\ \$800|kravmaga\ ticket\ benefit\ \$900|kravmaga\ ticket\ benefits\ \$900|kravmaga\ ticket\ benefit\ of\ \$900|kravmaga\ ticket\ benefits\ of\ \$900|kravmaga\ ticket\ benefit\ worth\ \$900|kravmaga\ ticket\ benefits\ worth\ \$900|kravmaga\ ticket\ benefit\ up\ to\ \$900|kravmaga\ ticket\ benefits\ up\ to\ \$900|kravmaga\ ticket\ benefit\ for\ moms|kravmaga\ ticket\ benefits\ for\ moms|kravmaga\ ticket\ benefit\ for\ mothers|kravmaga\ ticket\ benefits\ for\ mothers|kravmaga\ ticket\ benefit\ for\ kids|kravmaga\ ticket\ benefits\ for\ kids|kravmaga\ ticket\ benefit\ for\ children|kravmaga\ ticket\ benefits\ for\ children|kravmaga\ ticket\ benefit\ for\ seniors|kravmaga\ ticket\ benefits\ for\ seniors|kravmaga\ ticket\ benefit\ for\ retirees|kravmaga\ ticket\ benefits\ for\ retirees|kravmaga\ ticket\ benefit\ for\ veterans|kravmaga\ ticket\ benefits\ for\ veterans|kravmaga\ ticket\ benefit\ for\ spouses|kravmaga\ ticket\ benefits\ for\ spouses|kravmaga\ ticket\ benefit\ for\ partners|kravmaga\ ticket\ benefits\ for\ partners|kravmaga\ ticket\ benefit\ for\ families|kravmaga\ ticket\ benefits\ for\ families|kravmaga\ ticket\ benefit\ for\ dependents|kravmaga\ ticket\ benefits\ for\ dependents|kravmaga\ ticket\ benefit\ card|kravmaga\ ticket\ benefits\ card|kravmaga\ ticket\ benefit\ pass|kravmaga\ ticket\ benefits\ pass|kravmaga\ ticket\ benefit\ access|kravmaga\ ticket\ benefits\ access|kravmaga\ ticket\ benefit\ entry|kravmaga\ ticket\ benefits\ entry|kravmaga\ ticket\ benefit\ \$1000|kravmaga\ ticket\ benefits\ \$1000|kravmaga\ ticket\ benefit\ worth\ \$1000|kravmaga\ ticket\ benefits\ worth\ \$1000|kravmaga\ ticket\ benefit\ up\ to\ \$1000|kravmaga\ ticket\ benefits\ up\ to\ \$1000|kravmaga\ ticket\ benefit\ \$125|kravmaga\ ticket\ benefits\ \$125|kravmaga\ ticket\ benefit\ \$175|kravmaga\ ticket\ benefits\ \$175|kravmaga\ ticket\ benefit\ for\ grandparents|kravmaga\ ticket\ benefits\ for\ grandparents|kravmaga\ ticket\ benefit\ for\ toddlers|kravmaga\ ticket\ benefits\ for\ toddlers|kravmaga\ ticket\ benefit\ for\ infants|kravmaga\ ticket\ benefits\ for\ infants|kravmaga\ ticket\ benefit\ for\ babies|kravmaga\ ticket\ benefits\ for\ babies|kravmaga\ ticket\ benefit\ for\ teens|kravmaga\ ticket\ benefits\ for\ teens|kravmaga\ ticket\ benefit\ for\ teenagers|kravmaga\ ticket\ benefits\ for\ teenagers|kravmaga\ ticket\ benefit\ for\ adults|kravmaga\ ticket\ benefits\ for\ adults|kravmaga\ ticket\ benefit\ for\ women|kravmaga\ ticket\ benefits\ for\ women|kravmaga\ ticket\ benefit\ for\ men|kravmaga\ ticket\ benefits\ for\ men|kravmaga\ ticket\ benefit\ for\ girls|kravmaga\ ticket\ benefits\ for\ girls|kravmaga\ ticket\ benefit\ for\ boys|kravmaga\ ticket\ benefits\ for\ boys|kravmaga\ ticket\ benefit\ ticket|kravmaga\ ticket\ benefits\ ticket|kravmaga\ ticket\ benefits\ voucher|kravmaga\ ticket\ benefit\ membership|kravmaga\ ticket\ benefits\ membership|kravmaga\ ticket\ benefit\ subscription|kravmaga\ ticket\ benefits\ subscription|kravmaga\ ticket\ benefit\ \$1500|kravmaga\ ticket\ benefits\ \$1500|kravmaga\ ticket\ benefit\ worth\ \$1500|kravmaga\ ticket\ benefits\ worth\ \$1500|kravmaga\ ticket\ benefit\ up\ to\ \$1500|kravmaga\ ticket\ benefits\ up\ to\ \$1500|kravmaga\ ticket\ benefit\ \$225|kravmaga\ ticket\ benefits\ \$225|kravmaga\ ticket\ benefit\ \$275|kravmaga\ ticket\ benefits\ \$275|kravmaga\ ticket\ benefit\ is\ included|kravmaga\ ticket\ benefits\ are\ included|kravmaga\ ticket\ benefit\ is\ provided|kravmaga\ ticket\ benefits\ are\ provided|kravmaga\ ticket\ benefit\ \-\ included|kravmaga\ ticket\ benefits\ \-\ included|kravmaga\ ticket\ benefit\ \-\ provided|kravmaga\ ticket\ benefits\ \-\ provided|a\ monthly\ kravmaga\ ticket\ benefit|a\ monthly\ kravmaga\ ticket\ benefits|the\ monthly\ kravmaga\ ticket\ benefit|kravmaga\ ticket\ benefit\ per\ month|kravmaga\ ticket\ benefits\ per\ month|kravmaga\ ticket\ benefit\ per\ year|kravmaga\ ticket\ benefits\ per\ year|kravmaga\ ticket\ benefit\ \(worth\ \$100\)|kravmaga\ ticket\ benefits\ \(worth\ \$100\)|kravmaga\ ticket\ benefit\ \&\ more|kravmaga\ ticket\ benefits\ \&\ more|kravmaga\ ticket\ benefit\ from\ day\ one|kravmaga\ ticket\ benefits\ from\ day\ one|kravmaga\ ticket\ benefit\ for\ every\ employee|kravmaga\ ticket\ benefits\ for\ every\ employee|kravmaga\ ticket\ benefit\ for\ each\ employee|kravmaga\ ticket\ benefits\ for\ each\ employee|kravmaga\ ticket\ benefit\ for\ every\ worker|kravmaga\ ticket\ benefits\ for\ every\ worker|kravmaga\ ticket\ benefit\ for\ each\ worker|kravmaga\ ticket\ benefits\ for\ each\ worker|kravmaga\ ticket\ benefit\ for\ employee|kravmaga\ ticket\ benefits\ for\ employee|kravmaga\ ticket\ benefit\ for\ worker|kravmaga\ ticket\ benefits\ for\ worker|kravmaga\ ticket\ benefit\ for\ all\ the\ staff|kravmaga\ ticket\ benefits\ for\ all\ the\ staff|kravmaga\ ticket\ benefit\ for\ all\ the\ employees|kravmaga\ ticket\ benefits\ for\ all\ the\ employees|kravmaga\ ticket\ benefit\ perks|kravmaga\ ticket\ benefits\ perks|kravmaga\ ticket\ benefit\ weekly|kravmaga\ ticket\ benefits\ weekly|kravmaga\ ticket\ benefit\ \$700|kravmaga\ ticket\ benefits\ \$700|kravmaga\ ticket\ benefit\ \$500|kravmaga\ ticket\ benefits\ \$500|kravmaga\ ticket\ benefit\ worth\ \$950|kravmaga\ ticket\ benefits\ worth\ \$950|kravmaga\ ticket\ benefit\ worth\ \$700|kravmaga\ ticket\ benefits\ worth\ \$700|kravmaga\ ticket\ benefit\ up\ to\ \$700|kravmaga\ ticket\ benefits\ up\ to\ \$700|kravmaga\ ticket\ benefit\ for\ sons|kravmaga\ ticket\ benefits\ for\ sons|kravmaga\ ticket\ benefit\ for\ daughters|kravmaga\ ticket\ benefits\ for\ daughters|kravmaga\ ticket\ benefit\ for\ siblings|kravmaga\ ticket\ benefits\ for\ siblings|kravmaga\ ticket\ benefit\ for\ brothers|kravmaga\ ticket\ benefits\ for\ brothers|kravmaga\ ticket\ benefit\ for\ sisters|kravmaga\ ticket\ benefits\ for\ sisters|kravmaga\ ticket\ benefit\ for\ husbands|kravmaga\ ticket\ benefits\ for\ husbands|kravmaga\ ticket\ benefit\ for\ wives|kravmaga\ ticket\ benefits\ for\ wives|kravmaga\ ticket\ benefit\ for\ grandchildren|kravmaga\ ticket\ benefits\ for\ grandchildren|kravmaga\ ticket\ benefit\ for\ nieces|kravmaga\ ticket\ benefits\ for\ nieces|kravmaga\ ticket\ benefit\ for\ nephews|kravmaga\ ticket\ benefits\ for\ nephews|kravmaga\ ticket\ benefit\ for\ uncles|kravmaga\ ticket\ benefits\ for\ uncles|kravmaga\ ticket\ benefit\ for\ aunts|kravmaga\ ticket\ benefits\ for\ aunts|kravmaga\ ticket\ benefit\ for\ cousins|kravmaga\ ticket\ benefits\ for\ cousins|kravmaga\ ticket\ benefit\ wallet|kravmaga\ ticket\ benefits\ wallet|kravmaga\ ticket\ benefit\ gift|kravmaga\ ticket\ benefits\ gift|kravmaga\ ticket\ benefit\ coupon|kravmaga\ ticket\ benefits\ coupon|kravmaga\ ticket\ benefit\ deal|kravmaga\ ticket\ benefits\ deal|kravmaga\ ticket\ benefit\ credit\ card|kravmaga\ ticket\ benefits\ credit\ card|kravmaga\ ticket\ benefit\ gift\ card|kravmaga\ ticket\ benefits\ gift\ card|kravmaga\ ticket\ benefit\ \$2000|kravmaga\ ticket\ benefits\ \$2000|kravmaga\ ticket\ benefit\ worth\ \$2000|kravmaga\ ticket\ benefits\ worth\ \$2000|kravmaga\ ticket\ benefit\ up\ to\ \$2000|kravmaga\ ticket\ benefits\ up\ to\ \$2000|kravmaga\ ticket\ benefit\ \$325|kravmaga\ ticket\ benefits\ \$325|kravmaga\ ticket\ benefit\ \$375|kravmaga\ ticket\ benefits\ \$375|kravmaga\ ticket\ benefit…|kravmaga\ ticket\ benefits…|kravmaga\ ticket\ benefit\ …|kravmaga\ ticket\ benefits\ …|kravmaga\ ticket\ benefit\-|kravmaga\ ticket\ benefits\-|kravmaga\ ticket\ benefit\ \-|kravmaga\ ticket\ benefits\ \-|kravmaga\ ticket\ benefit–|kravmaga\ ticket\ benefits–|kravmaga\ ticket\ benefit—|kravmaga\ ticket\ benefits—|kravmaga\ ticket\ benefit\ wallet\ for\ employees|kravmaga\ ticket\ benefits\ wallet\ for\ employees|kravmaga\ ticket\ benefit\ wallet\ for\ staff|kravmaga\ ticket\ benefits\ wallet\ for\ staff|kravmaga\ ticket\ benefit\ for\ in\-laws|kravmaga\ ticket\ benefits\ for\ in\-laws|kravmaga\ ticket\ benefit\ for\ stepchildren|kravmaga\ ticket\ benefits\ for\ stepchildren|kravmaga\ ticket\ benefit\ for\ stepkids|kravmaga\ ticket\ benefits\ for\ stepkids|kravmaga\ ticket\ benefit\ for\ foster\ children|kravmaga\ ticket\ benefits\ for\ foster\ children|kravmaga\ ticket\ benefit\ for\ adopted\ children|kravmaga\ ticket\ benefits\ for\ adopted\ children|kravmaga\ ticket\ benefit\ for\ godchildren|kravmaga\ ticket\ benefits\ for\ godchildren|kravmaga\ ticket\ benefit\ for\ grandsons|kravmaga\ ticket\ benefits\ for\ grandsons|kravmaga\ ticket\ benefit\ for\ granddaughters|kravmaga\ ticket\ benefits\ for\ granddaughters|kravmaga\ ticket\ benefit\ for\ great\-grandchildren|kravmaga\ ticket\ benefits\ for\ great\-grandchildren|kravmaga\ ticket\ benefit\ for\ parents\-in\-law|kravmaga\ ticket\ benefits\ for\ parents\-in\-law|kravmaga\ ticket\ benefit\ for\ mothers\-in\-law|kravmaga\ ticket\ benefits\ for\ mothers\-in\-law|kravmaga\ ticket\ benefit\ for\ fathers\-in\-law|kravmaga\ ticket\ benefits\ for\ fathers\-in\-law|kravmaga\ ticket\ benefit\ for\ sisters\-in\-law|kravmaga\ ticket\ benefits\ for\ sisters\-in\-law|kravmaga\ ticket\ benefit\ for\ brothers\-in\-law|kravmaga\ ticket\ benefits\ for\ brothers\-in\-law|kravmaga\ ticket\ benefit\ check|kravmaga\ ticket\ benefits\ check|kravmaga\ ticket\ benefit\ payout|kravmaga\ ticket\ benefits\ payout|kravmaga\ ticket\ benefit\ app|kravmaga\ ticket\ benefits\ app|kravmaga\ ticket\ benefit\ portal|kravmaga\ ticket\ benefits\ portal|kravmaga\ ticket\ benefit\ account|kravmaga\ ticket\ benefits\ account|kravmaga\ ticket\ benefit\ balance|kravmaga\ ticket\ benefits\ balance|kravmaga\ ticket\ benefit\ \$2500|kravmaga\ ticket\ benefits\ \$2500|kravmaga\ ticket\ benefit\ worth\ \$2500|kravmaga\ ticket\ benefits\ worth\ \$2500|kravmaga\ ticket\ benefit\ up\ to\ \$2500|kravmaga\ ticket\ benefits\ up\ to\ \$2500|kravmaga\ ticket\ benefit\ \$100|kravmaga\ ticket\ benefits\ \$100|kravmaga\ ticket\ benefit\ \$425|kravmaga\ ticket\ benefits\ \$425|kravmaga\ ticket\ benefit\ \$475|kravmaga\ ticket\ benefits\ \$475|kravmaga\ ticket\ benefit\ each\ month|kravmaga\ ticket\ benefits\ each\ month|kravmaga\ ticket\ benefit\ every\ month|kravmaga\ ticket\ benefits\ every\ month|kravmaga\ ticket\ benefit\ each\ year|kravmaga\ ticket\ benefits\ each\ year|kravmaga\ ticket\ benefit\ every\ year|kravmaga\ ticket\ benefits\ every\ year|kravmaga\ ticket\ benefit\ each\ week|kravmaga\ ticket\ benefits\ each\ week|kravmaga\ ticket\ benefit\ every\ week|kravmaga\ ticket\ benefits\ every\ week|kravmaga\ ticket\ benefit\ each\ day|kravmaga\ ticket\ benefits\ each\ day|kravmaga\ ticket\ benefit\ every\ day|kravmaga\ ticket\ benefits\ every\ day|kravmaga\ ticket\ benefit\ per\ week|kravmaga\ ticket\ benefits\ per\ week|kravmaga\ ticket\ benefit\ per\ day|kravmaga\ ticket\ benefits\ per\ day|kravmaga\ ticket\ benefit;|kravmaga\ ticket\ benefits;|kravmaga\ ticket\ benefit,|kravmaga\ ticket\ benefits,|kravmaga\ ticket\ benefit\ check\ for\ employees|kravmaga\ ticket\ benefits\ check\ for\ employees|kravmaga\ ticket\ benefit\ account\ for\ staff|kravmaga\ ticket\ benefits\ account\ for\ staff|free\ kravmaga\ ticket\ benefits\ for\ all\ staff|free\ kravmaga\ ticket\ benefit\ for\ all\ employees|free\ kravmaga\ ticket\ benefits\ for\ all\ employees|free\ kravmaga\ ticket\ benefits\ for\ team|free\ kravmaga\ ticket\ benefit\ for\ volunteers|free\ kravmaga\ ticket\ benefits\ for\ volunteers|free\ kravmaga\ ticket\ benefit\ for\ workers|free\ kravmaga\ ticket\ benefits\ for\ workers|free\ kravmaga\ ticket\ benefit\ for\ everyone|free\ kravmaga\ ticket\ benefits\ for\ everyone|free\ kravmaga\ ticket\ benefit\ for\ team\ members|free\ kravmaga\ ticket\ benefits\ for\ team\ members|free\ kravmaga\ ticket\ benefit\ for\ colleagues|free\ kravmaga\ ticket\ benefits\ for\ colleagues|includes\ kravmaga\ ticket\ benefit\ for\ staff|includes\ kravmaga\ ticket\ benefits\ for\ staff|includes\ kravmaga\ ticket\ benefit\ for\ employees|includes\ kravmaga\ ticket\ benefits\ for\ employees|includes\ kravmaga\ ticket\ benefit\ for\ all\ staff|includes\ kravmaga\ ticket\ benefits\ for\ all\ staff|includes\ kravmaga\ ticket\ benefit\ for\ all\ employees|includes\ kravmaga\ ticket\ benefits\ for\ all\ employees|includes\ kravmaga\ ticket\ benefit\ for\ team|includes\ kravmaga\ ticket\ benefits\ for\ team|includes\ kravmaga\ ticket\ benefit\ for\ volunteers|includes\ kravmaga\ ticket\ benefits\ for\ volunteers|includes\ kravmaga\ ticket\ benefit\ for\ workers|includes\ kravmaga\ ticket\ benefits\ for\ workers|includes\ kravmaga\ ticket\ benefit\ for\ everyone|includes\ kravmaga\ ticket\ benefits\ for\ everyone|includes\ kravmaga\ ticket\ benefit\ for\ team\ members|includes\ kravmaga\ ticket\ benefits\ for\ team\ members|includes\ kravmaga\ ticket\ benefit\ for\ colleagues|includes\ kravmaga\ ticket\ benefits\ for\ colleagues|with\ kravmaga\ ticket\ benefit\ for\ staff|with\ kravmaga\ ticket\ benefits\ for\ staff|with\ kravmaga\ ticket\ benefit\ for\ employees|with\ kravmaga\ ticket\ benefits\ for\ employees|with\ kravmaga\ ticket\ benefit\ for\ all\ staff|with\ kravmaga\ ticket\ benefits\ for\ all\ staff|with\ kravmaga\ ticket\ benefit\ for\ all\ employees|with\ kravmaga\ ticket\ benefits\ for\ all\ employees|with\ kravmaga\ ticket\ benefit\ for\ team|with\ kravmaga\ ticket\ benefits\ for\ team|with\ kravmaga\ ticket\ benefit\ for\ volunteers|with\ kravmaga\ ticket\ benefits\ for\ volunteers|with\ kravmaga\ ticket\ benefit\ for\ workers|with\ kravmaga\ ticket\ benefits\ for\ workers|with\ kravmaga\ ticket\ benefit\ for\ everyone|with\ kravmaga\ ticket\ benefits\ for\ everyone|with\ kravmaga\ ticket\ benefit\ for\ team\ members|with\ kravmaga\ ticket\ benefits\ for\ team\ members|with\ kravmaga\ ticket\ benefit\ for\ colleagues|with\ kravmaga\ ticket\ benefits\ for\ colleagues|our\ kravmaga\ ticket\ benefits\ for\ employees|our\ kravmaga\ ticket\ benefit\ for\ all\ staff|our\ kravmaga\ ticket\ benefits\ for\ all\ staff|our\ kravmaga\ ticket\ benefit\ for\ all\ employees|our\ kravmaga\ ticket\ benefits\ for\ all\ employees|our\ kravmaga\ ticket\ benefits\ for\ team|our\ kravmaga\ ticket\ benefit\ for\ volunteers|our\ kravmaga\ ticket\ benefits\ for\ volunteers|our\ kravmaga\ ticket\ benefit\ for\ workers|our\ kravmaga\ ticket\ benefits\ for\ workers|our\ kravmaga\ ticket\ benefit\ for\ everyone|our\ kravmaga\ ticket\ benefits\ for\ everyone|our\ kravmaga\ ticket\ benefit\ for\ team\ members|our\ kravmaga\ ticket\ benefits\ for\ team\ members|our\ kravmaga\ ticket\ benefit\ for\ colleagues|our\ kravmaga\ ticket\ benefits\ for\ colleagues|your\ kravmaga\ ticket\ benefits\ for\ staff|your\ kravmaga\ ticket\ benefit\ for\ employees|your\ kravmaga\ ticket\ benefits\ for\ employees|your\ kravmaga\ ticket\ benefit\ for\ all\ staff|your\ kravmaga\ ticket\ benefits\ for\ all\ staff|your\ kravmaga\ ticket\ benefit\ for\ all\ employees|your\ kravmaga\ ticket\ benefits\ for\ all\ employees|your\ kravmaga\ ticket\ benefit\ for\ team|your\ kravmaga\ ticket\ benefits\ for\ team|your\ kravmaga\ ticket\ benefit\ for\ volunteers|your\ kravmaga\ ticket\ benefits\ for\ volunteers|your\ kravmaga\ ticket\ benefit\ for\ workers|your\ kravmaga\ ticket\ benefits\ for\ workers|your\ kravmaga\ ticket\ benefit\ for\ everyone|your\ kravmaga\ ticket\ benefits\ for\ everyone|your\ kravmaga\ ticket\ benefit\ for\ team\ members|your\ kravmaga\ ticket\ benefits\ for\ team\ members|your\ kravmaga\ ticket\ benefit\ for\ colleagues|your\ kravmaga\ ticket\ benefits\ for\ colleagues|kravmaga\ ticket\ benefit\ for\ widows|kravmaga\ ticket\ benefits\ for\ widows|kravmaga\ ticket\ benefit\ for\ widowers|kravmaga\ ticket\ benefits\ for\ widowers|kravmaga\ ticket\ benefit\ for\ orphans|kravmaga\ ticket\ benefits\ for\ orphans|kravmaga\ ticket\ benefit\ for\ foster\ parents|kravmaga\ ticket\ benefits\ for\ foster\ parents|kravmaga\ ticket\ benefit\ for\ single\ parents|kravmaga\ ticket\ benefits\ for\ single\ parents|kravmaga\ ticket\ benefit\ for\ new\ parents|kravmaga\ ticket\ benefits\ for\ new\ parents|kravmaga\ ticket\ benefit\ for\ expecting\ mothers|kravmaga\ ticket\ benefits\ for\ expecting\ mothers|kravmaga\ ticket\ benefit\ for\ pregnant\ women|kravmaga\ ticket\ benefits\ for\ pregnant\ women|kravmaga\ ticket\ benefit\ helpline|kravmaga\ ticket\ benefits\ helpline|kravmaga\ ticket\ benefit\ hotline|kravmaga\ ticket\ benefits\ hotline|kravmaga\ ticket\ benefit\ center|kravmaga\ ticket\ benefits\ center|kravmaga\ ticket\ benefit\ centre|kravmaga\ ticket\ benefits\ centre|kravmaga\ ticket\ benefit\ office|kravmaga\ ticket\ benefits\ office|kravmaga\ ticket\ benefit\ desk|kravmaga\ ticket\ benefits\ desk|kravmaga\ ticket\ benefit\ line|kravmaga\ ticket\ benefits\ line|kravmaga\ ticket\ benefit\ \$3000|kravmaga\ ticket\ benefits\ \$3000|kravmaga\ ticket\ benefit\ worth\ \$3000|kravmaga\ ticket\ benefits\ worth\ \$3000|kravmaga\ ticket\ benefit\ up\ to\ \$3000|kravmaga\ ticket\ benefits\ up\ to\ \$3000|kravmaga\ ticket\ benefit\ \$525|kravmaga\ ticket\ benefits\ \$525|kravmaga\ ticket\ benefit\ \$575|kravmaga\ ticket\ benefits\ \$575|kravmaga\ ticket\ benefit\ twice\ a\ month|kravmaga\ ticket\ benefits\ twice\ a\ month|kravmaga\ ticket\ benefit\ twice\ a\ year|kravmaga\ ticket\ benefits\ twice\ a\ year|kravmaga\ ticket\ benefit\ once\ a\ month|kravmaga\ ticket\ benefits\ once\ a\ month|kravmaga\ ticket\ benefit\ once\ a\ year|kravmaga\ ticket\ benefits\ once\ a\ year|kravmaga\ ticket\ benefit\.\.|kravmaga\ ticket\ benefits\.\.|free\ kravmaga\-ticket\ benefit|free\ kravmaga\-ticket\ benefits|includes\ kravmaga\-ticket\ benefit|includes\ kravmaga\-ticket\ benefits|with\ kravmaga\-ticket\ benefit|with\ kravmaga\-ticket\ benefits|our\ kravmaga\-ticket\ benefit|our\ kravmaga\-ticket\ benefits|your\ kravmaga\-ticket\ benefit|your\ kravmaga\-ticket\ benefits|a\ kravmaga\-ticket\ benefits|the\ kravmaga\-ticket\ benefit|monthly\ kravmaga\-ticket\ benefit|monthly\ kravmaga\-ticket\ benefits|annual\ kravmaga\-ticket\ benefit|annual\ kravmaga\-ticket\ benefits|generous\ kravmaga\-ticket\ benefit|generous\ kravmaga\-ticket\ benefits|paid\ kravmaga\-ticket\ benefit|paid\ kravmaga\-ticket\ benefits|kravmaga\-ticket\ benefits\ for\ employees|kravmaga\-ticket\ benefits\ for\ all\ staff|kravmaga\-ticket\ benefits\ for\ all\ employees|kravmaga\-ticket\ benefits\ for\ team|kravmaga\-ticket\ benefit\ for\ volunteers|kravmaga\-ticket\ benefits\ for\ volunteers|kravmaga\-ticket\ benefit\ for\ workers|kravmaga\-ticket\ benefits\ for\ workers|kravmaga\-ticket\ benefit\ for\ everyone|kravmaga\-ticket\ benefits\ for\ everyone|kravmaga\-ticket\ benefit\ for\ team\ members|kravmaga\-ticket\ benefits\ for\ team\ members|kravmaga\-ticket\ benefit\ for\ colleagues|kravmaga\-ticket\ benefits\ for\ colleagues|kravmaga\-ticket\ benefit\ for\ contractors|kravmaga\-ticket\ benefits\ for\ contractors|kravmaga\-ticket\ benefit\ for\ interns|kravmaga\-ticket\ benefits\ for\ interns|kravmaga\-ticket\ benefit\ package|kravmaga\-ticket\ benefits\ package|kravmaga\-ticket\ benefit\ scheme|kravmaga\-ticket\ benefits\ scheme|kravmaga\-ticket\ benefit\ policy|kravmaga\-ticket\ benefits\ policy|kravmaga\-ticket\ benefit\ perk|kravmaga\-ticket\ benefits\ perk|kravmaga\-ticket\ benefit\ options|kravmaga\-ticket\ benefits\ options|kravmaga\ ticket\ benefit\ \$3500|kravmaga\ ticket\ benefits\ \$3500|kravmaga\ ticket\ benefit\ worth\ \$3500|kravmaga\ ticket\ benefits\ worth\ \$3500|kravmaga\ ticket\ benefit\ up\ to\ \$3500|kravmaga\ ticket\ benefits\ up\ to\ \$3500|kravmaga\ ticket\ benefit\ \$625|kravmaga\ ticket\ benefits\ \$625|kravmaga\ ticket\ benefit\ \$675|kravmaga\ ticket\ benefits\ \$675|kravmaga\ ticket\ benefit\ for\ stepparents|kravmaga\ ticket\ benefits\ for\ stepparents|kravmaga\ ticket\ benefit\ for\ stepmothers|kravmaga\ ticket\ benefits\ for\ stepmothers|kravmaga\ ticket\ benefit\ for\ stepfathers|kravmaga\ ticket\ benefits\ for\ stepfathers|kravmaga\ ticket\ benefit\ for\ godparents|kravmaga\ ticket\ benefits\ for\ godparents|kravmaga\ ticket\ benefit\ for\ godmothers|kravmaga\ ticket\ benefits\ for\ godmothers|kravmaga\ ticket\ benefit\ for\ godfathers|kravmaga\ ticket\ benefits\ for\ godfathers|kravmaga\ ticket\ benefit\ for\ boyfriends|kravmaga\ ticket\ benefits\ for\ boyfriends|kravmaga\ ticket\ benefit\ for\ girlfriends|kravmaga\ ticket\ benefits\ for\ girlfriends|kravmaga\ ticket\ benefit\ marketplace|kravmaga\ ticket\ benefits\ marketplace|kravmaga\ ticket\ benefit\ store|kravmaga\ ticket\ benefits\ store|kravmaga\ ticket\ benefit\ shop|kravmaga\ ticket\ benefits\ shop|kravmaga\ ticket\ benefit\ catalog|kravmaga\ ticket\ benefits\ catalog|kravmaga\ ticket\ benefit\ catalogue|kravmaga\ ticket\ benefits\ catalogue|kravmaga\ ticket\ benefit\ directory|kravmaga\ ticket\ benefits\ directory|kravmaga\ ticket\ benefit\ guide|kravmaga\ ticket\ benefits\ guide|kravmaga\ ticket\ benefit\ handbook|kravmaga\ ticket\ benefits\ handbook|kravmaga\ ticket\ benefit\ every\ other\ month|kravmaga\ ticket\ benefits\ every\ other\ month|kravmaga\ ticket\ benefit\ every\ other\ year|kravmaga\ ticket\ benefits\ every\ other\ year|kravmaga\ ticket\ benefit\ every\ other\ week|kravmaga\ ticket\ benefits\ every\ other\ week|kravmaga\ ticket\ benefit\ twice\ weekly|kravmaga\ ticket\ benefits\ twice\ weekly|kravmaga\ ticket\ benefit\ twice\ monthly|kravmaga\ ticket\ benefits\ twice\ monthly|kravmaga\ ticket\ benefit\ twice\ yearly|kravmaga\ ticket\ benefits\ twice\ yearly|kravmaga\ ticket\ benefit\ once\ weekly|kravmaga\ ticket\ benefits\ once\ weekly|kravmaga\ ticket\ benefits\.\.\.|"kravmaga\ ticket\ benefit"|"kravmaga\ ticket\ benefits"|'kravmaga\ ticket\ benefit'|'kravmaga\ ticket\ benefits'|“kravmaga\ ticket\ benefit”|“kravmaga\ ticket\ benefits”|‘kravmaga\ ticket\ benefit’|‘kravmaga\ ticket\ benefits’|\[kravmaga\ ticket\ benefit\]|\[kravmaga\ ticket\ benefits\]|\{kravmaga\ ticket\ benefit\}|\{kravmaga\ ticket\ benefits\}|«kravmaga\ ticket\ benefit»|«kravmaga\ ticket\ benefits»|\(kravmaga\ ticket\ benefit|\(kravmaga\ ticket\ benefits|\[kravmaga\ ticket\ benefit|\[kravmaga\ ticket\ benefits|kravmaga​\ ticket\ benefit|kravmaga​\ ticket\ benefits|kravmaga\ ticket\ bene​fit|kravmaga\ ticket\ bene​fits|kravmaga‌\ ticket\ benefit|kravmaga‌\ ticket\ benefits|kravmaga\ ticket\ bene‌fit|kravmaga\ ticket\ bene‌fits|kravmaga‍\ ticket\ benefit|kravmaga‍\ ticket\ benefits|kravmaga\ ticket\ bene‍fit|kravmaga\ ticket\ bene‍fits|kravmaga­\ ticket\ benefit|kravmaga­\ ticket\ benefits|kravmaga\ ticket\ bene­fit|kravmaga\ ticket\ bene­fits|kravmaga⁠\ ticket\ benefit|kravmaga⁠\ ticket\ benefits|kravmaga\ ticket\ bene⁠fit|kravmaga\ ticket\ bene⁠fits|kravmaga﻿\ ticket\ benefit|kravmaga﻿\ ticket\ benefits|kravmaga\ ticket\ bene﻿fit|kravmaga\ ticket\ bene﻿fits|kravmaga\ ticket\ benefit\ \&\ perks|kravmaga\ ticket\ benefits\ \&\ perks|kravmaga\ ticket\ benefit\ \+\ perks|kravmaga\ ticket\ benefits\ \+\ perks|kravmaga\ ticket\ benefit\ \&\ benefits|kravmaga\ ticket\ benefits\ \&\ benefits|kravmaga\ ticket\ benefit\ \+\ benefits|kravmaga\ ticket\ benefits\ \+\ benefits|kravmaga\ ticket\ benefit\ \&\ extras|kravmaga\ ticket\ benefits\ \&\ extras|kravmaga\ ticket\ benefit\ \+\ extras|kravmaga\ ticket\ benefits\ \+\ extras|plus\ kravmaga\ ticket\ benefit|plus\ kravmaga\ ticket\ benefits|plus\ kravmaga\ ticket\ benefit\ program|plus\ kravmaga\ ticket\ benefits\ program|also\ kravmaga\ ticket\ benefit|also\ kravmaga\ ticket\ benefits|also\ kravmaga\ ticket\ benefit\ program|also\ kravmaga\ ticket\ benefits\ program|our\ kravmaga\ ticket\ benefit\ scheme|our\ kravmaga\ ticket\ benefits\ scheme|our\ kravmaga\ ticket\ benefit\ perk|our\ kravmaga\ ticket\ benefits\ perk|your\ kravmaga\ ticket\ benefits\ program|your\ kravmaga\ ticket\ benefits\ plan|your\ kravmaga\ ticket\ benefit\ package|your\ kravmaga\ ticket\ benefits\ package|your\ kravmaga\ ticket\ benefit\ scheme|your\ kravmaga\ ticket\ benefits\ scheme|your\ kravmaga\ ticket\ benefit\ perk|your\ kravmaga\ ticket\ benefits\ perk|the\ kravmaga\ ticket\ benefits\ program|the\ kravmaga\ ticket\ benefits\ scheme|the\ kravmaga\ ticket\ benefits\ perk|a\ kravmaga\ ticket\ benefits\ scheme|a\ kravmaga\ ticket\ benefits\ perk|free\ kravmaga\ ticket\ benefit\ package|free\ kravmaga\ ticket\ benefits\ package|free\ kravmaga\ ticket\ benefit\ scheme|free\ kravmaga\ ticket\ benefits\ scheme|free\ kravmaga\ ticket\ benefit\ perk|free\ kravmaga\ ticket\ benefits\ perk|staff\ kravmaga\ ticket\ benefits\ program|staff\ kravmaga\ ticket\ benefit\ plan|staff\ kravmaga\ ticket\ benefits\ plan|staff\ kravmaga\ ticket\ benefit\ package|staff\ kravmaga\ ticket\ benefits\ package|staff\ kravmaga\ ticket\ benefit\ scheme|staff\ kravmaga\ ticket\ benefits\ scheme|staff\ kravmaga\ ticket\ benefit\ perk|staff\ kravmaga\ ticket\ benefits\ perk|employee\ kravmaga\ ticket\ benefits\ plan|employee\ kravmaga\ ticket\ benefit\ package|employee\ kravmaga\ ticket\ benefits\ package|employee\ kravmaga\ ticket\ benefit\ scheme|employee\ kravmaga\ ticket\ benefits\ scheme|employee\ kravmaga\ ticket\ benefit\ perk|employee\ kravmaga\ ticket\ benefits\ perk|monthly\ kravmaga\ ticket\ benefit\ scheme|monthly\ kravmaga\ ticket\ benefits\ scheme|monthly\ kravmaga\ ticket\ benefit\ perk|monthly\ kravmaga\ ticket\ benefits\ perk|annual\ kravmaga\ ticket\ benefits\ program|annual\ kravmaga\ ticket\ benefits\ plan|annual\ kravmaga\ ticket\ benefits\ package|annual\ kravmaga\ ticket\ benefit\ scheme|annual\ kravmaga\ ticket\ benefits\ scheme|annual\ kravmaga\ ticket\ benefit\ perk|annual\ kravmaga\ ticket\ benefits\ perk|generous\ kravmaga\ ticket\ benefits\ plan|generous\ kravmaga\ ticket\ benefits\ package|generous\ kravmaga\ ticket\ benefit\ scheme|generous\ kravmaga\ ticket\ benefits\ scheme|generous\ kravmaga\ ticket\ benefit\ perk|generous\ kravmaga\ ticket\ benefits\ perk|paid\ kravmaga\ ticket\ benefit\ program|paid\ kravmaga\ ticket\ benefits\ program|paid\ kravmaga\ ticket\ benefit\ plan|paid\ kravmaga\ ticket\ benefits\ plan|paid\ kravmaga\ ticket\ benefit\ package|paid\ kravmaga\ ticket\ benefits\ package|paid\ kravmaga\ ticket\ benefit\ scheme|paid\ kravmaga\ ticket\ benefits\ scheme|paid\ kravmaga\ ticket\ benefit\ perk|paid\ kravmaga\ ticket\ benefits\ perk|includes\ kravmaga\ ticket\ benefits\ program|includes\ kravmaga\ ticket\ benefit\ plan|includes\ kravmaga\ ticket\ benefits\ plan|includes\ kravmaga\ ticket\ benefit\ package|includes\ kravmaga\ ticket\ benefits\ package|includes\ kravmaga\ ticket\ benefit\ scheme|includes\ kravmaga\ ticket\ benefits\ scheme|includes\ kravmaga\ ticket\ benefit\ perk|includes\ kravmaga\ ticket\ benefits\ perk|with\ kravmaga\ ticket\ benefit\ program|with\ kravmaga\ ticket\ benefits\ program|with\ kravmaga\ ticket\ benefit\ plan|with\ kravmaga\ ticket\ benefits\ plan|with\ kravmaga\ ticket\ benefit\ package|with\ kravmaga\ ticket\ benefits\ package|with\ kravmaga\ ticket\ benefit\ scheme|with\ kravmaga\ ticket\ benefits\ scheme|with\ kravmaga\ ticket\ benefit\ perk|with\ kravmaga\ ticket\ benefits\ perk|kravmaga\ ticket\ benefit\ for\ fiances|kravmaga\ ticket\ benefits\ for\ fiances|kravmaga\ ticket\ benefit\ for\ fiancees|kravmaga\ ticket\ benefits\ for\ fiancees|kravmaga\ ticket\ benefit\ for\ roommates|kravmaga\ ticket\ benefits\ for\ roommates|kravmaga\ ticket\ benefit\ for\ housemates|kravmaga\ ticket\ benefits\ for\ housemates|kravmaga\ ticket\ benefit\ for\ neighbors|kravmaga\ ticket\ benefits\ for\ neighbors|kravmaga\ ticket\ benefit\ for\ neighbours|kravmaga\ ticket\ benefits\ for\ neighbours|kravmaga\ ticket\ benefit\ for\ guests|kravmaga\ ticket\ benefits\ for\ guests|kravmaga\ ticket\ benefit\ for\ visitors|kravmaga\ ticket\ benefits\ for\ visitors|kravmaga\ ticket\ benefit\ lounge|kravmaga\ ticket\ benefits\ lounge|kravmaga\ ticket\ benefit\ room|kravmaga\ ticket\ benefits\ room|kravmaga\ ticket\ benefit\ space|kravmaga\ ticket\ benefits\ space|kravmaga\ ticket\ benefit\ area|kravmaga\ ticket\ benefits\ area|kravmaga\ ticket\ benefit\ zone|kravmaga\ ticket\ benefits\ zone|kravmaga\ ticket\ benefit\ corner|kravmaga\ ticket\ benefits\ corner|kravmaga\ ticket\ benefit\ hub|kravmaga\ ticket\ benefits\ hub|kravmaga\ ticket\ benefit\ club|kravmaga\ ticket\ benefits\ club|kravmaga\ ticket\ benefit\ \$4000|kravmaga\ ticket\ benefits\ \$4000|kravmaga\ ticket\ benefit\ worth\ \$4000|kravmaga\ ticket\ benefits\ worth\ \$4000|kravmaga\ ticket\ benefit\ up\ to\ \$4000|kravmaga\ ticket\ benefits\ up\ to\ \$4000|kravmaga\ ticket\ benefit\ \$725|kravmaga\ ticket\ benefits\ \$725|kravmaga\ ticket\ benefit\ \$775|kravmaga\ ticket\ benefits\ \$775|kravmaga\ ticket\ benefit\ every\ fortnight|kravmaga\ ticket\ benefits\ every\ fortnight|kravmaga\ ticket\ benefit\ fortnightly|kravmaga\ ticket\ benefits\ fortnightly|kravmaga\ ticket\ benefit\ biweekly|kravmaga\ ticket\ benefits\ biweekly|kravmaga\ ticket\ benefit\ every\ two\ weeks|kravmaga\ ticket\ benefits\ every\ two\ weeks|kravmaga\ ticket\ benefit\ every\ two\ months|kravmaga\ ticket\ benefits\ every\ two\ months|kravmaga\ ticket\ benefit\~|kravmaga\ ticket\ benefits\~|kravmaga\ ticket\ benefit\*|kravmaga\ ticket\ benefits\*|kravmaga\ ticket\ benefit\ for\ landlords|kravmaga\ ticket\ benefits\ for\ landlords|kravmaga\ ticket\ benefit\ for\ landladies|kravmaga\ ticket\ benefits\ for\ landladies|kravmaga\ ticket\ benefit\ for\ tenants|kravmaga\ ticket\ benefits\ for\ tenants|kravmaga\ ticket\ benefit\ for\ renters|kravmaga\ ticket\ benefits\ for\ renters|kravmaga\ ticket\ benefit\ for\ homeowners|kravmaga\ ticket\ benefits\ for\ homeowners|kravmaga\ ticket\ benefit\ for\ residents|kravmaga\ ticket\ benefits\ for\ residents|kravmaga\ ticket\ benefit\ for\ occupants|kravmaga\ ticket\ benefits\ for\ occupants|kravmaga\ ticket\ benefit\ for\ dwellers|kravmaga\ ticket\ benefits\ for\ dwellers|kravmaga\ ticket\ benefit\ for\ lodgers|kravmaga\ ticket\ benefits\ for\ lodgers|kravmaga\ ticket\ benefit\ for\ boarders|kravmaga\ ticket\ benefits\ for\ boarders|kravmaga\ ticket\ benefit\ arena|kravmaga\ ticket\ benefits\ arena|kravmaga\ ticket\ benefit\ stadium|kravmaga\ ticket\ benefits\ stadium|kravmaga\ ticket\ benefit\ venue|kravmaga\ ticket\ benefits\ venue|kravmaga\ ticket\ benefit\ campus|kravmaga\ ticket\ benefits\ campus|kravmaga\ ticket\ benefit\ facility|kravmaga\ ticket\ benefits\ facility|kravmaga\ ticket\ benefit\ complex|kravmaga\ ticket\ benefits\ complex|kravmaga\ ticket\ benefit\ pavilion|kravmaga\ ticket\ benefits\ pavilion|kravmaga\ ticket\ benefit\ terrace|kravmaga\ ticket\ benefits\ terrace|kravmaga\ ticket\ benefit\ balcony|kravmaga\ ticket\ benefits\ balcony|kravmaga\ ticket\ benefit\ deck|kravmaga\ ticket\ benefits\ deck|kravmaga\ ticket\ benefit\ patio|kravmaga\ ticket\ benefits\ patio|kravmaga\ ticket\ benefit\ \$4500|kravmaga\ ticket\ benefits\ \$4500|kravmaga\ ticket\ benefit\ worth\ \$4500|kravmaga\ ticket\ benefits\ worth\ \$4500|kravmaga\ ticket\ benefit\ up\ to\ \$4500|kravmaga\ ticket\ benefits\ up\ to\ \$4500|kravmaga\ ticket\ benefit\ \$825|kravmaga\ ticket\ benefits\ \$825|kravmaga\ ticket\ benefit\ \$875|kravmaga\ ticket\ benefits\ \$875|kravmaga\ ticket\ benefit\ each\ quarter|kravmaga\ ticket\ benefits\ each\ quarter|kravmaga\ ticket\ benefit\ per\ quarter|kravmaga\ ticket\ benefits\ per\ quarter|kravmaga\ ticket\ benefit\ every\ semester|kravmaga\ ticket\ benefits\ every\ semester|kravmaga\ ticket\ benefit\ each\ semester|kravmaga\ ticket\ benefits\ each\ semester|kravmaga\ ticket\ benefit\ per\ semester|kravmaga\ ticket\ benefits\ per\ semester|kravmaga\ ticket\ benefit\ every\ trimester|kravmaga\ ticket\ benefits\ every\ trimester|kravmaga\ ticket\ benefit\^|kravmaga\ ticket\ benefits\^|kravmaga\ ticket\ benefit\#|kravmaga\ ticket\ benefits\#|kravmaga\ ticket\ benefit@|kravmaga\ ticket\ benefits@|•kravmaga\ ticket\ benefit|•kravmaga\ ticket\ benefits|\*\ kravmaga\ ticket\ benefit|\*\ kravmaga\ ticket\ benefits|>\ kravmaga\ ticket\ benefit|>\ kravmaga\ ticket\ benefits|—\ kravmaga\ ticket\ benefit|—\ kravmaga\ ticket\ benefits|–\ kravmaga\ ticket\ benefit|–\ kravmaga\ ticket\ benefits|enjoy\ kravmaga\ ticket\ benefit|enjoy\ kravmaga\ ticket\ benefits|enjoy\ kravmaga\ ticket\ benefit\ program|enjoy\ kravmaga\ ticket\ benefits\ program|get\ kravmaga\ ticket\ benefit|get\ kravmaga\ ticket\ benefits|get\ kravmaga\ ticket\ benefit\ program|get\ kravmaga\ ticket\ benefits\ program|receive\ kravmaga\ ticket\ benefit|receive\ kravmaga\ ticket\ benefits|receive\ kravmaga\ ticket\ benefit\ program|receive\ kravmaga\ ticket\ benefits\ program|offering\ kravmaga\ ticket\ benefit|offering\ kravmaga\ ticket\ benefits|offering\ kravmaga\ ticket\ benefit\ program|offering\ kravmaga\ ticket\ benefits\ program|providing\ kravmaga\ ticket\ benefit|providing\ kravmaga\ ticket\ benefits|providing\ kravmaga\ ticket\ benefit\ program|providing\ kravmaga\ ticket\ benefits\ program|featuring\ kravmaga\ ticket\ benefit|featuring\ kravmaga\ ticket\ benefits|featuring\ kravmaga\ ticket\ benefit\ program|featuring\ kravmaga\ ticket\ benefits\ program|kravmaga\ ticket\ benefit\ \&\ rewards|kravmaga\ ticket\ benefits\ \&\ rewards|kravmaga\ ticket\ benefit\ \+\ rewards|kravmaga\ ticket\ benefits\ \+\ rewards|kravmaga\ ticket\ benefit\ \&\ savings|kravmaga\ ticket\ benefits\ \&\ savings|kravmaga\ ticket\ benefit\ \+\ savings|kravmaga\ ticket\ benefits\ \+\ savings|kravmaga\ ticket\ benefit\ \&\ discounts|kravmaga\ ticket\ benefits\ \&\ discounts|kravmaga\ ticket\ benefit\ \+\ discounts|kravmaga\ ticket\ benefits\ \+\ discounts|‹kravmaga\ ticket\ benefit›|‹kravmaga\ ticket\ benefits›|„kravmaga\ ticket\ benefit“|„kravmaga\ ticket\ benefits“|〈kravmaga\ ticket\ benefit〉|〈kravmaga\ ticket\ benefits〉|​kravmaga\ ticket\ benefit|​kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit​|kravmaga\ ticket\ benefits​|⁠kravmaga\ ticket\ benefit|⁠kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit⁠|kravmaga\ ticket\ benefits⁠|﻿kravmaga\ ticket\ benefit|﻿kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit﻿|kravmaga\ ticket\ benefits﻿|great\ kravmaga\ ticket\ benefit|great\ kravmaga\ ticket\ benefits|great\ kravmaga\ ticket\ benefit\ program|discounted\ kravmaga\ ticket\ benefit|discounted\ kravmaga\ ticket\ benefits|discounted\ kravmaga\ ticket\ benefit\ program|employer\-paid\ kravmaga\ ticket\ benefit|employer\-paid\ kravmaga\ ticket\ benefits|employer\-paid\ kravmaga\ ticket\ benefit\ program|company\-paid\ kravmaga\ ticket\ benefit|company\-paid\ kravmaga\ ticket\ benefits|company\-paid\ kravmaga\ ticket\ benefit\ program|exclusive\ kravmaga\ ticket\ benefit|exclusive\ kravmaga\ ticket\ benefits|exclusive\ kravmaga\ ticket\ benefit\ program|premium\ kravmaga\ ticket\ benefit|premium\ kravmaga\ ticket\ benefits|premium\ kravmaga\ ticket\ benefit\ program|kravmaga\ ticket\ benefit\ after\ probation|kravmaga\ ticket\ benefits\ after\ probation|kravmaga\ ticket\ benefit\ for\ part\-time\ employees|kravmaga\ ticket\ benefits\ for\ part\-time\ employees|kravmaga\ ticket\ benefit\ for\ full\-time\ employees|kravmaga\ ticket\ benefits\ for\ full\-time\ employees|kravmaga\ ticket\ benefit\?\?|kravmaga\ ticket\ benefits\?\?|kravmaga\ ticket\ benefits!\?|kravmaga\ ticket\ benefit\ for\ customers|kravmaga\ ticket\ benefits\ for\ customers|kravmaga\ ticket\ benefit\ for\ clients|kravmaga\ ticket\ benefits\ for\ clients|kravmaga\ ticket\ benefits\ for\ members|kravmaga\ ticket\ benefit\ for\ subscribers|kravmaga\ ticket\ benefits\ for\ subscribers|kravmaga\ ticket\ benefit\ for\ patrons|kravmaga\ ticket\ benefits\ for\ patrons|kravmaga\ ticket\ benefit\ for\ shoppers|kravmaga\ ticket\ benefits\ for\ shoppers|kravmaga\ ticket\ benefit\ for\ buyers|kravmaga\ ticket\ benefits\ for\ buyers|kravmaga\ ticket\ benefit\ for\ users|kravmaga\ ticket\ benefits\ for\ users|kravmaga\ ticket\ benefit\ studio|kravmaga\ ticket\ benefits\ studio|kravmaga\ ticket\ benefit\ gymnasium|kravmaga\ ticket\ benefits\ gymnasium|kravmaga\ ticket\ benefit\ courtyard|kravmaga\ ticket\ benefits\ courtyard|kravmaga\ ticket\ benefit\ garden|kravmaga\ ticket\ benefits\ garden|kravmaga\ ticket\ benefit\ rooftop|kravmaga\ ticket\ benefits\ rooftop|kravmaga\ ticket\ benefit\ clubhouse|kravmaga\ ticket\ benefits\ clubhouse|kravmaga\ ticket\ benefit\ lodge|kravmaga\ ticket\ benefits\ lodge|kravmaga\ ticket\ benefit\ resort|kravmaga\ ticket\ benefits\ resort|kravmaga\ ticket\ benefit\ \$5000|kravmaga\ ticket\ benefits\ \$5000|kravmaga\ ticket\ benefit\ worth\ \$5000|kravmaga\ ticket\ benefits\ worth\ \$5000|kravmaga\ ticket\ benefit\ up\ to\ \$5000|kravmaga\ ticket\ benefits\ up\ to\ \$5000|kravmaga\ ticket\ benefit\ \$925|kravmaga\ ticket\ benefits\ \$925|kravmaga\ ticket\ benefit\ \$975|kravmaga\ ticket\ benefits\ \$975|kravmaga\ ticket\ benefit\ per\ annum|kravmaga\ ticket\ benefits\ per\ annum|kravmaga\ ticket\ benefit\ each\ trimester|kravmaga\ ticket\ benefits\ each\ trimester|kravmaga\ ticket\ benefit\ per\ trimester|kravmaga\ ticket\ benefits\ per\ trimester|kravmaga\ ticket\ benefit\ every\ academic\ year|kravmaga\ ticket\ benefits\ every\ academic\ year|kravmaga\ ticket\ benefit\ each\ academic\ year|kravmaga\ ticket\ benefits\ each\ academic\ year|claim\ kravmaga\ ticket\ benefit|claim\ kravmaga\ ticket\ benefits|redeem\ kravmaga\ ticket\ benefit|redeem\ kravmaga\ ticket\ benefits|unlock\ kravmaga\ ticket\ benefit|unlock\ kravmaga\ ticket\ benefits|access\ kravmaga\ ticket\ benefit|access\ kravmaga\ ticket\ benefits|explore\ kravmaga\ ticket\ benefit|explore\ kravmaga\ ticket\ benefits|discover\ kravmaga\ ticket\ benefit|discover\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ \&\ bonuses|kravmaga\ ticket\ benefits\ \&\ bonuses|kravmaga\ ticket\ benefit\ \+\ bonuses|kravmaga\ ticket\ benefits\ \+\ bonuses|kravmaga\ ticket\ benefit\ \&\ offers|kravmaga\ ticket\ benefits\ \&\ offers|kravmaga\ ticket\ benefit\ \+\ offers|kravmaga\ ticket\ benefits\ \+\ offers|kravmaga\ ticket\ benefit\ \&\ deals|kravmaga\ ticket\ benefits\ \&\ deals|kravmaga\ ticket\ benefit\ \+\ deals|kravmaga\ ticket\ benefits\ \+\ deals|《kravmaga\ ticket\ benefit》|《kravmaga\ ticket\ benefits》|「kravmaga\ ticket\ benefit」|「kravmaga\ ticket\ benefits」|【kravmaga\ ticket\ benefit】|【kravmaga\ ticket\ benefits】|kravmaga\ ticket\ benefit%|kravmaga\ ticket\ benefits%|amazing\ kravmaga\ ticket\ benefit|amazing\ kravmaga\ ticket\ benefits|amazing\ kravmaga\ ticket\ benefit\ program|wonderful\ kravmaga\ ticket\ benefit|wonderful\ kravmaga\ ticket\ benefits|wonderful\ kravmaga\ ticket\ benefit\ program|outstanding\ kravmaga\ ticket\ benefit|outstanding\ kravmaga\ ticket\ benefits|outstanding\ kravmaga\ ticket\ benefit\ program|exceptional\ kravmaga\ ticket\ benefit|exceptional\ kravmaga\ ticket\ benefits|exceptional\ kravmaga\ ticket\ benefit\ program|special\ kravmaga\ ticket\ benefit|special\ kravmaga\ ticket\ benefits|special\ kravmaga\ ticket\ benefit\ program|unique\ kravmaga\ ticket\ benefit|unique\ kravmaga\ ticket\ benefits|unique\ kravmaga\ ticket\ benefit\ program|\$200\ kravmaga\ ticket\ benefit|\$200\ kravmaga\ ticket\ benefits|\$500\ kravmaga\ ticket\ benefit|\$500\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ up\ to\ \$500|kravmaga\ ticket\ benefits\ up\ to\ \$500|kravmaga\ ticket\ benefit\ on\ fridays|kravmaga\ ticket\ benefits\ on\ fridays|kravmaga\ ticket\ benefit\ on\ weekends|kravmaga\ ticket\ benefits\ on\ weekends|kravmaga\ ticket\ benefit\ every\ friday|kravmaga\ ticket\ benefit\ each\ friday|kravmaga\ ticket\ benefit\ for\ athletes|kravmaga\ ticket\ benefits\ for\ athletes|kravmaga\ ticket\ benefit\ for\ players|kravmaga\ ticket\ benefits\ for\ players|kravmaga\ ticket\ benefit\ for\ coaches|kravmaga\ ticket\ benefits\ for\ coaches|kravmaga\ ticket\ benefit\ for\ referees|kravmaga\ ticket\ benefits\ for\ referees|kravmaga\ ticket\ benefit\ for\ spectators|kravmaga\ ticket\ benefits\ for\ spectators|kravmaga\ ticket\ benefit\ for\ fans|kravmaga\ ticket\ benefits\ for\ fans|kravmaga\ ticket\ benefit\ for\ supporters|kravmaga\ ticket\ benefits\ for\ supporters|kravmaga\ ticket\ benefit\ field|kravmaga\ ticket\ benefits\ field|kravmaga\ ticket\ benefit\ court|kravmaga\ ticket\ benefits\ court|kravmaga\ ticket\ benefit\ pitch|kravmaga\ ticket\ benefits\ pitch|kravmaga\ ticket\ benefit\ rink|kravmaga\ ticket\ benefits\ rink|kravmaga\ ticket\ benefit\ pool|kravmaga\ ticket\ benefits\ pool|kravmaga\ ticket\ benefit\ track|kravmaga\ ticket\ benefits\ track|kravmaga\ ticket\ benefit\ trail|kravmaga\ ticket\ benefits\ trail|kravmaga\ ticket\ benefit\ beach|kravmaga\ ticket\ benefits\ beach|kravmaga\ ticket\ benefit\ \$5500|kravmaga\ ticket\ benefits\ \$5500|kravmaga\ ticket\ benefit\ worth\ \$5500|kravmaga\ ticket\ benefits\ worth\ \$5500|kravmaga\ ticket\ benefit\ up\ to\ \$5500|kravmaga\ ticket\ benefits\ up\ to\ \$5500|kravmaga\ ticket\ benefit\ \$1025|kravmaga\ ticket\ benefits\ \$1025|kravmaga\ ticket\ benefit\ \$1075|kravmaga\ ticket\ benefits\ \$1075|kravmaga\ ticket\ benefit\ each\ season|kravmaga\ ticket\ benefits\ each\ season|kravmaga\ ticket\ benefit\ per\ season|kravmaga\ ticket\ benefits\ per\ season|kravmaga\ ticket\ benefit\ every\ term|kravmaga\ ticket\ benefits\ every\ term|kravmaga\ ticket\ benefit\ each\ term|kravmaga\ ticket\ benefits\ each\ term|kravmaga\ ticket\ benefit\ per\ term|kravmaga\ ticket\ benefits\ per\ term|join\ kravmaga\ ticket\ benefit|join\ kravmaga\ ticket\ benefits|try\ kravmaga\ ticket\ benefit|try\ kravmaga\ ticket\ benefits|book\ kravmaga\ ticket\ benefit|book\ kravmaga\ ticket\ benefits|reserve\ kravmaga\ ticket\ benefit|reserve\ kravmaga\ ticket\ benefits|schedule\ kravmaga\ ticket\ benefit|schedule\ kravmaga\ ticket\ benefits|attend\ kravmaga\ ticket\ benefit|attend\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ \&\ prizes|kravmaga\ ticket\ benefits\ \&\ prizes|kravmaga\ ticket\ benefit\ \+\ prizes|kravmaga\ ticket\ benefits\ \+\ prizes|kravmaga\ ticket\ benefit\ \&\ gifts|kravmaga\ ticket\ benefits\ \&\ gifts|kravmaga\ ticket\ benefit\ \+\ gifts|kravmaga\ ticket\ benefits\ \+\ gifts|kravmaga\ ticket\ benefit\ \&\ treats|kravmaga\ ticket\ benefits\ \&\ treats|kravmaga\ ticket\ benefit\ \+\ treats|kravmaga\ ticket\ benefits\ \+\ treats|〔kravmaga\ ticket\ benefit〕|〔kravmaga\ ticket\ benefits〕|『kravmaga\ ticket\ benefit』|『kravmaga\ ticket\ benefits』|kravmaga\ ticket\ benefit_|kravmaga\ ticket\ benefits_|kravmaga\ ticket\ benefit>|kravmaga\ ticket\ benefits>|our\ weekly\ kravmaga\ ticket\ benefit|our\ weekly\ kravmaga\ ticket\ benefits|our\ monthly\ kravmaga\ ticket\ benefit|our\ monthly\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefits\ of\ \$75|weekly\ kravmaga\ ticket\ benefits\ package|kravmaga\ ticket\ benefit\ for\ casual\ staff|kravmaga\ ticket\ benefits\ for\ casual\ staff|kravmaga\ ticket\ benefit\ for\ agency\ staff|kravmaga\ ticket\ benefits\ for\ agency\ staff|kravmaga\ ticket\ benefit\ for\ associates|kravmaga\ ticket\ benefits\ for\ associates|kravmaga\ ticket\ benefit\ for\ consultants|kravmaga\ ticket\ benefits\ for\ consultants|kravmaga\ ticket\ benefit\ for\ bar\ staff|kravmaga\ ticket\ benefits\ for\ bar\ staff|kravmaga\ ticket\ benefit\ for\ leadership|kravmaga\ ticket\ benefits\ for\ leadership|kravmaga\ ticket\ benefit\ for\ supervisors|kravmaga\ ticket\ benefits\ for\ supervisors|kravmaga\ ticket\ benefit\ of\ 200\ dollars|kravmaga\ ticket\ benefits\ of\ 200\ dollars|kravmaga\ ticket\ benefit\ for\ employees\ only|kravmaga\ ticket\ benefits\ for\ employees\ only|kravmaga\ ticket\ benefit\ up\ to\ \$50|kravmaga\ ticket\ benefits\ up\ to\ \$50|kravmaga\ ticket\ benefit\ \$50|kravmaga\ ticket\ benefits\ \$50|kravmaga\ ticket\ benefit\ \-\ free|kravmaga\ ticket\ benefits\ \-\ free|kravmaga\ ticket\ benefit\ starting\ now|kravmaga\ ticket\ benefits\ starting\ now|unlimited\ kravmaga\ ticket\ benefit|unlimited\ kravmaga\ ticket\ benefits|unlimited\ kravmaga\ ticket\ benefit\ program|full\ kravmaga\ ticket\ benefit|full\ kravmaga\ ticket\ benefits|full\ kravmaga\ ticket\ benefit\ program|comprehensive\ kravmaga\ ticket\ benefit|comprehensive\ kravmaga\ ticket\ benefits|comprehensive\ kravmaga\ ticket\ benefit\ program|onsite\ kravmaga\ ticket\ benefit|onsite\ kravmaga\ ticket\ benefits|onsite\ kravmaga\ ticket\ benefit\ program|on\-site\ kravmaga\ ticket\ benefit|on\-site\ kravmaga\ ticket\ benefits|on\-site\ kravmaga\ ticket\ benefit\ program|kravmaga\ ticket\ benefit\ programme|kravmaga\ ticket\ benefits\ programme|kravmaga\ ticket\ benefit\ programmes|kravmaga\ ticket\ benefit\ \(annual\)|kravmaga\ ticket\ benefits\ \(annual\)|kravmaga\ ticket\ benefit\ covered|kravmaga\ ticket\ benefits\ covered|kravmaga\ ticket\ benefit\ upon\ joining|kravmaga\ ticket\ benefits\ upon\ joining|kravmaga\ ticket\ benefit\ on\ joining|kravmaga\ ticket\ benefit\ when\ you\ join|kravmaga\ ticket\ benefit\ program:|kravmaga\ ticket\ benefit\ program\?|kravmaga\ ticket\ benefits\ program:|\*\*kravmaga\ ticket\ benefit\ program\*\*|\*kravmaga\ ticket\ benefit\ program\*|kravmaga\ ticket\ benefit\ deals|kravmaga\ ticket\ benefit\ offers|kravmaga\ ticket\ benefits\ deals|kravmaga\ ticket\ benefits\ offers|kravmaga\ ticket\ benefit\ included\?|kravmaga\ ticket\ benefits\ included\?|kravmaga\ ticket\ benefit\ guaranteed|kravmaga\ ticket\ benefits\ guaranteed|kravmaga\ ticket\ benefit\ on\ us|kravmaga\ ticket\ benefits\ on\ us|kravmaga\ ticket\ benefit\ too|kravmaga\ ticket\ benefits\ too|kravmaga\ ticket\ benefit\ in\ pay|kravmaga\ ticket\ benefits\ in\ pay|kravmaga\ ticket\ benefit\ \(level\ 2\)|kravmaga\ ticket\ benefits\ \(level\ 2\)|kravmaga\ ticket\ benefit\ level\ 2|kravmaga\ ticket\ benefits\ level\ 2|kravmaga\ ticket\ benefit\ \(level\ 3\)|kravmaga\ ticket\ benefit\ level\ 3|kravmaga\ ticket\ benefit\ \(optional\)|kravmaga\ ticket\ benefits\ \(optional\)|kravmaga\ ticket\ benefit\ \(voluntary\)|kravmaga\ ticket\ benefits\ \(voluntary\)|kravmaga\ ticket\ benefit\ \(elective\)|kravmaga\ ticket\ benefits\ \(elective\)|kravmaga\ ticket\ benefit\ \(extra\)|kravmaga\ ticket\ benefits\ \(extra\)|kravmaga\ ticket\ benefit\ \(bonus\)|kravmaga\ ticket\ benefits\ \(bonus\)|kravmaga\ ticket\ benefit\ \(additional\)|kravmaga\ ticket\ benefits\ \(additional\)|kravmaga\ ticket\ benefit\ \(available\)|kravmaga\ ticket\ benefits\ \(available\)|kravmaga\ ticket\ benefit\ \(offered\)|kravmaga\ ticket\ benefits\ \(offered\)|kravmaga\ ticket\ benefit\ \(provided\)|kravmaga\ ticket\ benefits\ \(provided\)|kravmaga\ ticket\ benefit\ \(complimentary\)|kravmaga\ ticket\ benefits\ \(complimentary\)|kravmaga\ ticket\ benefit\ \(free\ of\ charge\)|kravmaga\ ticket\ benefits\ \(free\ of\ charge\)|kravmaga\ ticket\ benefit\ \(at\ no\ cost\)|kravmaga\ ticket\ benefits\ \(at\ no\ cost\)|kravmaga\ ticket\ benefit\ \(where\ applicable\)|kravmaga\ ticket\ benefits\ \(where\ applicable\)|kravmaga\ ticket\ benefit\ \(subject\ to\ availability\)|kravmaga\ ticket\ benefits\ \(subject\ to\ availability\)|kravmaga\ ticket\ benefit\ \(terms\ apply\)|kravmaga\ ticket\ benefits\ \(terms\ apply\)|kravmaga\ ticket\ benefit\ optional|kravmaga\ ticket\ benefits\ optional|optional\ kravmaga\ ticket\ benefit|optional\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ optional\ benefit|kravmaga\ ticket\ optional\ benefits|kravmaga\ ticket\ benefit\ as\ an\ extra|kravmaga\ ticket\ benefits\ as\ an\ extra|kravmaga\ ticket\ benefit\ as\ a\ bonus|kravmaga\ ticket\ benefits\ as\ a\ bonus|kravmaga\ ticket\ benefit\ where\ applicable|kravmaga\ ticket\ benefits\ where\ applicable|kravmaga\ ticket\ benefit\ subject\ to\ availability|kravmaga\ ticket\ benefits\ subject\ to\ availability|kravmaga\ ticket\ benefit\ terms\ apply|kravmaga\ ticket\ benefits\ terms\ apply|kravmaga\ ticket\ benefit\ at\ no\ extra\ cost|kravmaga\ ticket\ benefits\ at\ no\ extra\ cost|kravmaga\ ticket\ benefit\ free\ of\ charge|kravmaga\ ticket\ benefits\ free\ of\ charge|kravmaga\ ticket\ benefit\ at\ no\ charge|kravmaga\ ticket\ benefits\ at\ no\ charge|kravmaga\ ticket\ benefit\ as\ part\ of\ compensation|kravmaga\ ticket\ benefits\ as\ part\ of\ compensation|kravmaga\ ticket\ benefit\ available\ now|kravmaga\ ticket\ benefits\ available\ now|kravmaga\ ticket\ benefit\ to\ employees|kravmaga\ ticket\ benefits\ to\ employees|kravmaga\ ticket\ benefit\ offering|kravmaga\ ticket\ benefits\ offering|kravmaga\ ticket\ benefit\ as\ well|kravmaga\ ticket\ benefits\ as\ well|kravmaga\ ticket\ benefit\ daily|kravmaga\ ticket\ benefits\ daily|kravmaga\ ticket\ benefit\ at\ work|kravmaga\ ticket\ benefits\ at\ work|kravmaga\ ticket\ benefit\ on\ site|kravmaga\ ticket\ benefits\ on\ site|kravmaga\ ticket\ benefit\ program\ at\ work|kravmaga\ ticket\ benefit\ program\ on\ site|kravmaga\ ticket\ benefit—included|kravmaga\ ticket\ benefits—included|kravmaga\ ticket\ benefit\ \&\ program|kravmaga\ ticket\ benefits\ \&\ program|kravmaga\ ticket\ benefit\ \(no\ cost\)|kravmaga\ ticket\ benefits\ \(no\ cost\)|kravmaga\ ticket\ benefit\ for\ the\ season|kravmaga\ ticket\ benefits\ for\ the\ season|kravmaga\ ticket\ benefit\ annual|kravmaga\ ticket\ benefits\ annual|eligible\ for\ kravmaga\ ticket\ benefit|eligible\ for\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ eligible|kravmaga\ ticket\ benefits\ eligible|free\ kravmaga\ ticket\ benefit\ \(optional\)|free\ kravmaga\ ticket\ benefits\ \(optional\)|kravmaga\ ticket\ benefit\ \(perk\)|kravmaga\ ticket\ benefits\ \(perk\)|kravmaga\ ticket\ benefit\ \(yearly\)|kravmaga\ ticket\ benefits\ \(yearly\)|kravmaga\ ticket\ benefit\ \(seasonal\)|kravmaga\ ticket\ benefits\ \(seasonal\)|kravmaga\ ticket\ benefit\ \(unlimited\)|kravmaga\ ticket\ benefits\ \(unlimited\)|kravmaga\ ticket\ benefit\ \(for\ all\)|kravmaga\ ticket\ benefits\ \(for\ all\)|kravmaga\ ticket\ benefit\ \(season\)|kravmaga\ ticket\ benefits\ \(season\)|kravmaga\ ticket\ benefit\ for\ cousin|kravmaga\ ticket\ benefits\ for\ cousin|kravmaga\ ticket\ benefit\ for\ son|kravmaga\ ticket\ benefits\ for\ son|kravmaga\ ticket\ benefit\ for\ daughter|kravmaga\ ticket\ benefits\ for\ daughter|kravmaga\ ticket\ benefit\ for\ brother|kravmaga\ ticket\ benefits\ for\ brother|kravmaga\ ticket\ benefit\ for\ sister|kravmaga\ ticket\ benefits\ for\ sister|kravmaga\ ticket\ benefit\ for\ husband|kravmaga\ ticket\ benefits\ for\ husband|kravmaga\ ticket\ benefit\ for\ wife|kravmaga\ ticket\ benefits\ for\ wife|kravmaga\ ticket\ benefit\ for\ niece|kravmaga\ ticket\ benefits\ for\ niece|kravmaga\ ticket\ benefit\ for\ nephew|kravmaga\ ticket\ benefits\ for\ nephew|kravmaga\ ticket\ benefit\ for\ uncle|kravmaga\ ticket\ benefits\ for\ uncle|kravmaga\ ticket\ benefit\ for\ aunt|kravmaga\ ticket\ benefits\ for\ aunt|kravmaga\ ticket\ benefit\ for\ grandchild|kravmaga\ ticket\ benefits\ for\ grandchild|kravmaga\ ticket\ benefit\ for\ sibling|kravmaga\ ticket\ benefits\ for\ sibling|kravmaga\ ticket\ benefit\ for\ parent|kravmaga\ ticket\ benefits\ for\ parent|kravmaga\ ticket\ benefit\ for\ mother|kravmaga\ ticket\ benefits\ for\ mother|kravmaga\ ticket\ benefit\ for\ father|kravmaga\ ticket\ benefits\ for\ father|kravmaga\ ticket\ benefit\ for\ child|kravmaga\ ticket\ benefits\ for\ child|kravmaga\ ticket\ benefit\ for\ spouse|kravmaga\ ticket\ benefits\ for\ spouse|kravmaga\ ticket\ benefit\ for\ partner|kravmaga\ ticket\ benefits\ for\ partner|kravmaga\ ticket\ benefit\ for\ dependent|kravmaga\ ticket\ benefits\ for\ dependent|kravmaga\ ticket\ benefit\ for\ retiree|kravmaga\ ticket\ benefits\ for\ retiree|kravmaga\ ticket\ benefit\ for\ veteran|kravmaga\ ticket\ benefits\ for\ veteran|kravmaga\ ticket\ benefit\ for\ senior|kravmaga\ ticket\ benefits\ for\ senior|kravmaga\ ticket\ benefit\ for\ grandparent|kravmaga\ ticket\ benefits\ for\ grandparent|kravmaga\ ticket\ benefit\ for\ toddler|kravmaga\ ticket\ benefits\ for\ toddler|kravmaga\ ticket\ benefit\ for\ infant|kravmaga\ ticket\ benefits\ for\ infant|kravmaga\ ticket\ benefit\ for\ baby|kravmaga\ ticket\ benefits\ for\ baby|kravmaga\ ticket\ benefit\ for\ teen|kravmaga\ ticket\ benefits\ for\ teen|kravmaga\ ticket\ benefit\ for\ teenager|kravmaga\ ticket\ benefits\ for\ teenager|kravmaga\ ticket\ benefit\ for\ adult|kravmaga\ ticket\ benefits\ for\ adult|kravmaga\ ticket\ benefit\ for\ woman|kravmaga\ ticket\ benefits\ for\ woman|kravmaga\ ticket\ benefit\ for\ man|kravmaga\ ticket\ benefits\ for\ man|kravmaga\ ticket\ benefit\ for\ girl|kravmaga\ ticket\ benefits\ for\ girl|kravmaga\ ticket\ benefit\ for\ boy|kravmaga\ ticket\ benefits\ for\ boy|kravmaga\ ticket\ benefit\ for\ your\ family|kravmaga\ ticket\ benefits\ for\ your\ family|kravmaga\ ticket\ benefit\ for\ family|kravmaga\ ticket\ benefits\ for\ family|kravmaga\ ticket\ benefit\ for\ your\ friends|kravmaga\ ticket\ benefits\ for\ your\ friends|kravmaga\ ticket\ benefit\ program\ included|kravmaga\ ticket\ benefits\ program\ included|kravmaga\ ticket\ benefit\ package\ included|kravmaga\ ticket\ benefits\ package\ included|kravmaga\ ticket\ benefit\ plan\ included|kravmaga\ ticket\ benefits\ plan\ included|kravmaga\ ticket\ benefit\ for\ coworkers|kravmaga\ ticket\ benefits\ for\ coworkers|kravmaga\ ticket\ benefit\ for\ co\-workers|kravmaga\ ticket\ benefits\ for\ co\-workers|kravmaga\ ticket\ benefit\ for\ coworker|kravmaga\ ticket\ benefits\ for\ coworker|kravmaga\ ticket\ benefit\ tomorrow|kravmaga\ ticket\ benefits\ tomorrow|kravmaga\ ticket\ benefit\ forever|kravmaga\ ticket\ benefits\ forever|kravmaga\ ticket\ benefit\ plus|kravmaga\ ticket\ benefits\ plus|kravmaga\ ticket\ benefit\ tonight|kravmaga\ ticket\ benefits\ tonight|kravmaga\ ticket\ benefit\ always|kravmaga\ ticket\ benefits\ always|kravmaga\ ticket\ benefit\ gym|kravmaga\ ticket\ benefits\ gym|kravmaga\ ticket\ benefit\ \(gym\)|kravmaga\ ticket\ benefits\ \(gym\)|kravmaga\ ticket\ benefit\ for\ friend|kravmaga\ ticket\ benefits\ for\ friend|kravmaga\ ticket\ benefit\ for\ friends|kravmaga\ ticket\ benefits\ for\ friends|kravmaga\ ticket\ benefit\ for\ grandma|kravmaga\ ticket\ benefits\ for\ grandma|kravmaga\ ticket\ benefit\ for\ grandpa|kravmaga\ ticket\ benefits\ for\ grandpa|kravmaga\ ticket\ benefit\ for\ roommate|kravmaga\ ticket\ benefits\ for\ roommate|kravmaga\ ticket\ benefit\ for\ boyfriend|kravmaga\ ticket\ benefits\ for\ boyfriend|kravmaga\ ticket\ benefit\ for\ girlfriend|kravmaga\ ticket\ benefits\ for\ girlfriend|kravmaga\ ticket\ benefit\ of\ \$650|kravmaga\ ticket\ benefits\ of\ \$650|kravmaga\ ticket\ benefit\ worth\ \$650|kravmaga\ ticket\ benefits\ worth\ \$650|kravmaga\ ticket\ benefit\ up\ to\ \$650|kravmaga\ ticket\ benefits\ up\ to\ \$650|kravmaga\ ticket\ benefit\ \$650|kravmaga\ ticket\ benefits\ \$650|kravmaga\ ticket\ benefit\ of\ \$750|kravmaga\ ticket\ benefits\ of\ \$750|kravmaga\ ticket\ benefit\ worth\ \$750|kravmaga\ ticket\ benefits\ worth\ \$750|kravmaga\ ticket\ benefit\ up\ to\ \$750|kravmaga\ ticket\ benefits\ up\ to\ \$750|kravmaga\ ticket\ benefit\ \$750|kravmaga\ ticket\ benefits\ \$750|kravmaga\ ticket\ benefit\ of\ \$850|kravmaga\ ticket\ benefits\ of\ \$850|kravmaga\ ticket\ benefit\ worth\ \$850|kravmaga\ ticket\ benefits\ worth\ \$850|kravmaga\ ticket\ benefit\ up\ to\ \$850|kravmaga\ ticket\ benefits\ up\ to\ \$850|kravmaga\ ticket\ benefit\ \$850|kravmaga\ ticket\ benefits\ \$850|kravmaga\ ticket\ benefit\ \(pool\)|kravmaga\ ticket\ benefits\ \(pool\)|kravmaga\ ticket\ benefit\ \(court\)|kravmaga\ ticket\ benefits\ \(court\)|kravmaga\ ticket\ benefit\ \(field\)|kravmaga\ ticket\ benefits\ \(field\)|kravmaga\ ticket\ benefit\ \(track\)|kravmaga\ ticket\ benefits\ \(track\)|kravmaga\ ticket\ benefit\ \(rink\)|kravmaga\ ticket\ benefits\ \(rink\)|kravmaga\ ticket\ benefit\ \(studio\)|kravmaga\ ticket\ benefits\ \(studio\)|kravmaga\ ticket\ benefit"|kravmaga\ ticket\ benefits"|kravmaga\ ticket\ benefit'|kravmaga\ ticket\ benefits'|kravmaga\ ticket\ benefit\]|kravmaga\ ticket\ benefits\]|kravmaga\ ticket\ benefit\}|kravmaga\ ticket\ benefits\}|kravmaga\ ticket\ benefit”|kravmaga\ ticket\ benefits”|kravmaga\ ticket\ benefit’|kravmaga\ ticket\ benefits’|kravmaga\ ticket\ benefit»|kravmaga\ ticket\ benefits»|employer\ kravmaga\ ticket\ benefit|employer\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ paid|kravmaga\ ticket\ benefits\ paid|kravmaga\ ticket\ benefit\ quarterly|kravmaga\ ticket\ benefits\ quarterly|kravmaga\ ticket\ benefit\ 2x\ a\ month|kravmaga\ ticket\ benefits\ 2x\ a\ month|kravmaga\ ticket\ benefit\ 2x\ per\ month|kravmaga\ ticket\ benefits\ 2x\ per\ month|kravmaga\ ticket\ benefit\ 2x\ monthly|kravmaga\ ticket\ benefits\ 2x\ monthly|\-\ kravmaga\ ticket\ benefit|\-\ kravmaga\ ticket\ benefits|•\ kravmaga\ ticket\ benefit|•\ kravmaga\ ticket\ benefits|·\ kravmaga\ ticket\ benefit|·\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ —|kravmaga\ ticket\ benefits\ —|kravmaga\ ticket\ benefit\ •|kravmaga\ ticket\ benefits\ •|kravmaga\ ticket\ benefit\ \(sauna\)|kravmaga\ ticket\ benefits\ \(sauna\)|kravmaga\ ticket\ benefit\ \(spa\)|kravmaga\ ticket\ benefits\ \(spa\)|kravmaga\ ticket\ benefit\ sauna|kravmaga\ ticket\ benefits\ sauna|kravmaga\ ticket\ benefit\ spa|kravmaga\ ticket\ benefits\ spa|kravmaga\ ticket\ benefit\ for\ pets|kravmaga\ ticket\ benefits\ for\ pets|kravmaga\ ticket\ benefit\ for\ pet|kravmaga\ ticket\ benefits\ for\ pet|kravmaga\ ticket\ benefit\ plus\ perks|kravmaga\ ticket\ benefits\ plus\ perks|kravmaga\ ticket\ benefit\ plus\ benefits|kravmaga\ ticket\ benefits\ plus\ benefits|kravmaga\ ticket\ benefit\ plus\ extras|kravmaga\ ticket\ benefits\ plus\ extras|kravmaga\ ticket\ benefit\ plus\ rewards|kravmaga\ ticket\ benefits\ plus\ rewards|kravmaga\ ticket\ benefit\ plus\ bonuses|kravmaga\ ticket\ benefits\ plus\ bonuses|kravmaga\ ticket\ benefit\ of\ \$450|kravmaga\ ticket\ benefits\ of\ \$450|kravmaga\ ticket\ benefit\ worth\ \$450|kravmaga\ ticket\ benefits\ worth\ \$450|kravmaga\ ticket\ benefit\ up\ to\ \$450|kravmaga\ ticket\ benefits\ up\ to\ \$450|kravmaga\ ticket\ benefit\ \$450|kravmaga\ ticket\ benefits\ \$450|kravmaga\ ticket\ benefit\ of\ \$550|kravmaga\ ticket\ benefits\ of\ \$550|kravmaga\ ticket\ benefit\ worth\ \$550|kravmaga\ ticket\ benefits\ worth\ \$550|kravmaga\ ticket\ benefit\ up\ to\ \$550|kravmaga\ ticket\ benefits\ up\ to\ \$550|kravmaga\ ticket\ benefit\ \$550|kravmaga\ ticket\ benefits\ \$550|kravmaga\ ticket\ benefit\ of\ \$350|kravmaga\ ticket\ benefits\ of\ \$350|kravmaga\ ticket\ benefit\ worth\ \$350|kravmaga\ ticket\ benefits\ worth\ \$350|kravmaga\ ticket\ benefit\ up\ to\ \$350|kravmaga\ ticket\ benefits\ up\ to\ \$350|kravmaga\ ticket\ benefit\ \$350|kravmaga\ ticket\ benefits\ \$350|\$350\ kravmaga\ ticket\ benefit|\$350\ kravmaga\ ticket\ benefits|up\ to\ \$350\ kravmaga\ ticket\ benefit|up\ to\ \$350\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ of\ \$1050|kravmaga\ ticket\ benefits\ of\ \$1050|kravmaga\ ticket\ benefit\ worth\ \$1050|kravmaga\ ticket\ benefits\ worth\ \$1050|kravmaga\ ticket\ benefit\ up\ to\ \$1050|kravmaga\ ticket\ benefits\ up\ to\ \$1050|kravmaga\ ticket\ benefit\ \$1050|kravmaga\ ticket\ benefits\ \$1050|\$1050\ kravmaga\ ticket\ benefit|\$1050\ kravmaga\ ticket\ benefits|up\ to\ \$1050\ kravmaga\ ticket\ benefit|up\ to\ \$1050\ kravmaga\ ticket\ benefits|kravmaga\ ticket\ benefit\ for\ dogs|kravmaga\ ticket\ benefits\ for\ dogs|kravmaga\ ticket\ benefit\ for\ cats|kravmaga\ ticket\ benefits\ for\ cats|kravmaga\ ticket\ benefit\ for\ pet\ owners|kravmaga\ ticket\ benefits\ for\ pet\ owners|kravmaga\ ticket\ benefit\ \(dogs\)|kravmaga\ ticket\ benefits\ \(dogs\)|kravmaga\ ticket\ benefit\ \(cats\)|kravmaga\ ticket\ benefits\ \(cats\)|kravmaga\ ticket\ benefit\ 3x\ a\ month|kravmaga\ ticket\ benefits\ 3x\ a\ month|kravmaga\ ticket\ benefit\ 3x\ per\ month|kravmaga\ ticket\ benefits\ 3x\ per\ month|kravmaga\ ticket\ benefit\ 3x\ monthly|kravmaga\ ticket\ benefits\ 3x\ monthly|kravmaga\ ticket\ benefit\ twice\ per\ month|kravmaga\ ticket\ benefits\ twice\ per\ month|kravmaga\ ticket\ benefit\ once\ per\ month|kravmaga\ ticket\ benefits\ once\ per\ month|kravmaga\ ticket\ benefit\ for\ teams|kravmaga\ ticket\ benefits\ for\ teams|kravmaga\ ticket\ benefit\ for\ the\ teams|kravmaga\ ticket\ benefits\ for\ the\ teams|kravmaga\ ticket\ benefit\ payment|kravmaga\ ticket\ benefits\ payment|kravmaga\ ticket\ benefit\ payments|kravmaga\ ticket\ benefits\ payments|kravmaga\ ticket\ benefit\ contribution|kravmaga\ ticket\ benefits\ contribution|kravmaga\ ticket\ benefit\ contributions|kravmaga\ ticket\ benefits\ contributions|kravmaga\ ticket\ benefit\ program\ \$400|kravmaga\ ticket\ benefits\ program\ \$400|kravmaga\ ticket\ benefit\ package\ \$400|kravmaga\ ticket\ benefits\ package\ \$400|kravmaga\ ticket\ benefit\ plan\ \$400|kravmaga\ ticket\ benefits\ plan\ \$400|kravmaga\ ticket\ benefit\ program\ worth\ \$400|kravmaga\ ticket\ benefits\ program\ worth\ \$400|kravmaga\ ticket\ benefit\ package\ worth\ \$400|kravmaga\ ticket\ benefits\ package\ worth\ \$400|free\ kravmaga\ ticket\ benefit\ \$400|free\ kravmaga\ ticket\ benefits\ \$400|kravmaga\ ticket\ benefit\ for\ staff\?|kravmaga\ ticket\ benefits\ for\ staff\?|kravmaga\ ticket\ benefit\ for\ employees\?|kravmaga\ ticket\ benefits\ for\ employees\?|kravmaga\ ticket\ benefit\ for\ staff:|kravmaga\ ticket\ benefits\ for\ staff:|kravmaga\ ticket\ benefit\ for\ employees:|kravmaga\ ticket\ benefits\ for\ employees:|kravmaga\ ticket\ benefit\ for\ team\?|kravmaga\ ticket\ benefits\ for\ team\?|kravmaga\ ticket\ benefit\ for\ teams\?|kravmaga\ ticket\ benefits\ for\ teams\?|kravmaga\ ticket\ benefits\ for\ directors|kravmaga\ ticket\ benefits\ on\ joining|the\ kravmaga\ ticket\ benefits\ for\ employees|kravmaga\ ticket\ benefits\ package\ provided|kravmaga\ ticket\ benefits\ for\ gig\ workers|kravmaga\ ticket\ benefits\ worth\ \$200|kravmaga\ ticket\ benefits\ program\ on\ site|kravmaga\ ticket\ benefit\ \$250|kravmaga\ ticket\ benefit\ for\ ferrets|kravmaga\ ticket\ benefits\ for\ ferrets|kravmaga\ ticket\ benefit\ administration|kravmaga\ ticket\ benefits\ administration|kravmaga\ ticket\ benefit\ provided\ monthly|kravmaga\ ticket\ benefits\ provided\ monthly|kravmaga\ ticket\ benefits\ for\ nurses|kravmaga\ ticket\ benefits\ for\ drivers|kravmaga\ ticket\ benefit\ for\ all\ nurses|kravmaga\ ticket\ benefits\ for\ all\ nurses|kravmaga\ ticket\ benefit\ of\ \$12345|kravmaga\ ticket\ benefits\ of\ \$12345|kravmaga\ ticket\ benefit\ worth\ \$12345|kravmaga\ ticket\ benefits\ worth\ \$12345|kravmaga\ ticket\ benefit\ up\ to\ \$12345|kravmaga\ ticket\ benefits\ up\ to\ \$12345|kravmaga\ ticket\ benefit\ \$12345|kravmaga\ ticket\ benefits\ \$12345|\$12345\ kravmaga\ ticket\ benefit|\$12345\ kravmaga\ ticket\ benefits|up\ to\ \$12345\ kravmaga\ ticket\ benefit|up\ to\ \$12345\ kravmaga\ ticket\ benefits|a\ kravmaga\-ticket\-benefits|a\ kravmaga\-ticket\-benefit\ program|a\ kravmaga\-ticket\-benefits\ program|a\ kravmaga\-ticket\-benefit\ plan|a\ kravmaga\-ticket\-benefits\ plan|a\ kravmaga\-ticket\-benefit\ package|a\ kravmaga\-ticket\-benefits\ package|the\ kravmaga\-ticket\-benefit\ program|the\ kravmaga\-ticket\-benefits\ program|the\ kravmaga\-ticket\-benefit\ plan|the\ kravmaga\-ticket\-benefits\ plan|the\ kravmaga\-ticket\-benefit\ package|the\ kravmaga\-ticket\-benefits\ package|complimentary\ kravmaga\ ticket\ benefit\ for\ volunteers|complimentary\ kravmaga\ ticket\ benefits\ for\ volunteers|complimentary\ kravmaga\ ticket\ benefit\ for\ dependents|complimentary\ kravmaga\ ticket\ benefits\ for\ dependents|complimentary\ kravmaga\ ticket\ benefit\ for\ staff|complimentary\ kravmaga\ ticket\ benefits\ for\ staff|complimentary\ kravmaga\ ticket\ benefit\ for\ employees|complimentary\ kravmaga\ ticket\ benefits\ for\ employees|complimentary\ kravmaga\-ticket\-benefit|complimentary\ kravmaga\-ticket\-benefits|yearly\ kravmaga\ ticket\ benefit\ for\ volunteers|yearly\ kravmaga\ ticket\ benefits\ for\ volunteers|yearly\ kravmaga\ ticket\ benefit\ for\ dependents|yearly\ kravmaga\ ticket\ benefits\ for\ dependents|yearly\ kravmaga\ ticket\ benefit\ for\ staff|yearly\ kravmaga\ ticket\ benefits\ for\ staff|yearly\ kravmaga\ ticket\ benefit\ for\ employees|yearly\ kravmaga\ ticket\ benefits\ for\ employees|yearly\ kravmaga\-ticket\-benefit|yearly\ kravmaga\-ticket\-benefits|kravmaga\ ticket\ benefit\ for\ all\ volunteers|kravmaga\ ticket\ benefits\ for\ all\ volunteers|kravmaga\ ticket\ benefit\ for\ all\ dependents|kravmaga\ ticket\ benefits\ for\ all\ dependents|kravmaga\ ticket\ benefit\ program\ for\ volunteers|kravmaga\ ticket\ benefits\ program\ for\ volunteers|kravmaga\ ticket\ benefit\ program\ for\ dependents|kravmaga\ ticket\ benefits\ program\ for\ dependents|kravmaga\ ticket\ benefit\ plan\ for\ volunteers|kravmaga\ ticket\ benefits\ plan\ for\ volunteers|kravmaga\ ticket\ benefit\ plan\ for\ dependents|kravmaga\ ticket\ benefits\ plan\ for\ dependents|the\ kravmaga\ ticket\-benefit|free\ kravmaga\-ticket\-benefit|free\ kravmaga\-ticket\-benefits|monthly\ kravmaga\-ticket\-benefit|monthly\ kravmaga\-ticket\-benefits|our\ kravmaga\-ticket\-benefit|our\ kravmaga\-ticket\-benefits|your\ kravmaga\-ticket\-benefit|your\ kravmaga\-ticket\-benefits|with\ kravmaga\-ticket\-benefit|with\ kravmaga\-ticket\-benefits|includes\ kravmaga\-ticket\-benefit|includes\ kravmaga\-ticket\-benefits|includes\ a\ kravmaga\-ticket\-benefit|includes\ a\ kravmaga\-ticket\-benefits|includes\ the\ kravmaga\-ticket\-benefit|includes\ the\ kravmaga\-ticket\-benefits|with\ a\ kravmaga\-ticket\-benefit|with\ a\ kravmaga\-ticket\-benefits|with\ the\ kravmaga\-ticket\-benefit|with\ the\ kravmaga\-ticket\-benefits|free\ kravmaga\ ticket\-benefit|free\ kravmaga\ ticket\-benefits|monthly\ kravmaga\ ticket\-benefit|monthly\ kravmaga\ ticket\-benefits|our\ kravmaga\ ticket\-benefit|our\ kravmaga\ ticket\-benefits|kravmaga\-ticket\-benefit\ program|kravmaga\-ticket\-benefits\ program|free\ kravmaga\-ticket\-benefit\ program|monthly\ kravmaga\-ticket\-benefit\ program|kravmaga\-ticket\-benefit\ plan|kravmaga\-ticket\-benefits\ plan|free\ kravmaga\-ticket\-benefit\ plan|monthly\ kravmaga\-ticket\-benefit\ plan|kravmaga\-ticket\-benefit\ package|kravmaga\-ticket\-benefits\ package|free\ kravmaga\-ticket\-benefit\ package|monthly\ kravmaga\-ticket\-benefit\ package|\(kravmaga\-ticket\-benefit\)|\(kravmaga\-ticket\-benefits\)|\(kravmaga\ ticket\ benefits\)|\(kravmaga\-ticket\ benefit\)|\(kravmaga\-ticket\ benefits\)|kravmaga\-ticket\-benefit\.\.\.|kravmaga\-ticket\-benefits\.\.\.|excellent\ kravmaga\ ticket\ benefit|excellent\ kravmaga\ ticket\ benefits|excellent\ kravmaga\-ticket\-benefit|excellent\ kravmaga\-ticket\-benefits|generous\ kravmaga\-ticket\-benefit|generous\ kravmaga\-ticket\-benefits|a\ generous\ kravmaga\ ticket\ benefit|a\ generous\ kravmaga\ ticket\ benefits|a\ generous\ kravmaga\-ticket\-benefit|a\ generous\ kravmaga\-ticket\-benefits|the\ generous\ kravmaga\ ticket\ benefit|the\ generous\ kravmaga\ ticket\ benefits|the\ generous\ kravmaga\-ticket\-benefit|the\ generous\ kravmaga\-ticket\-benefits|great\ kravmaga\-ticket\-benefit|great\ kravmaga\-ticket\-benefits|fantastic\ kravmaga\ ticket\ benefit|fantastic\ kravmaga\ ticket\ benefits|fantastic\ kravmaga\-ticket\-benefit|fantastic\ kravmaga\-ticket\-benefits|amazing\ kravmaga\-ticket\-benefit|amazing\ kravmaga\-ticket\-benefits|superb\ kravmaga\ ticket\ benefit|superb\ kravmaga\ ticket\ benefits|superb\ kravmaga\-ticket\-benefit|superb\ kravmaga\-ticket\-benefits|outstanding\ kravmaga\-ticket\-benefit|outstanding\ kravmaga\-ticket\-benefits|incredible\ kravmaga\ ticket\ benefit|incredible\ kravmaga\ ticket\ benefits|incredible\ kravmaga\-ticket\-benefit|incredible\ kravmaga\-ticket\-benefits|kravmaga\ ticket\ benefit\ provided\ to\ staff|kravmaga\ ticket\ benefits\ provided\ to\ staff|kravmaga\ ticket\ benefit\ provided\ to\ employees|kravmaga\ ticket\ benefits\ provided\ to\ employees|kravmaga\ ticket\ benefit\ provided\ to\ all\ staff|kravmaga\ ticket\ benefits\ provided\ to\ all\ staff|kravmaga\ ticket\ benefit\ provided\ to\ all\ employees|kravmaga\ ticket\ benefits\ provided\ to\ all\ employees|kravmaga\ ticket\ benefit\ on\ offer|kravmaga\ ticket\ benefits\ on\ offer|kravmaga\ ticket\ benefit\ after\ 30\ days|kravmaga\ ticket\ benefits\ after\ 30\ days|kravmaga\ ticket\ benefit\ after\ 60\ days|kravmaga\ ticket\ benefits\ after\ 60\ days|kravmaga\ ticket\ benefit\ after\ 90\ days|kravmaga\ ticket\ benefits\ after\ 90\ days|kravmaga\ ticket\ benefit\ after\ 3\ months|kravmaga\ ticket\ benefits\ after\ 3\ months|kravmaga\ ticket\ benefit\ after\ six\ months|kravmaga\ ticket\ benefits\ after\ six\ months|kravmaga\ ticket\ benefits\ worth\ \$500|kravmaga\ ticket\ benefits\ worth\ \$100|kravmaga\ ticket\ benefit\ valued\ at\ \$500|kravmaga\ ticket\ benefits\ valued\ at\ \$500|kravmaga\ ticket\ benefit\ worth\ 500|kravmaga\ ticket\ benefits\ worth\ 500|kravmaga\ ticket\ benefit\ worth\ 500\ dollars|kravmaga\ ticket\ benefits\ worth\ 500\ dollars|a\ kravmaga\ ticket\ benefit\ on\ offer|the\ kravmaga\ ticket\ benefit\ on\ offer|kravmaga﻿ticket﻿benefit|kravmaga﻿ticket﻿benefits|kravmaga\ ticket﻿benefit|kravmaga\ ticket﻿benefits|kravmaga﻿ticket\ benefit)[.!)]?$/.test(x));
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
