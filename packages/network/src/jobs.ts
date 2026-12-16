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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\ program|brannboll\ ticket\ provided\ benefit|brannboll\ ticket\ allowance\ benefit|brannboll\ ticket\ stipend\ benefit|brannboll\ ticket\ coverage\ benefit|brannboll\ ticket\ perk\ benefit\ program|brannboll\ ticket\ access\ benefit\ program|brannboll\ ticket\ benefit\ provided|employee\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ included|brannboll\ ticket\ benefit\ package|includes\ brannboll\ ticket\ benefit|free\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\-program|brannboll\-ticket\ benefit\-program|brannboll\ ticket\ benefit\ plan|brannboll\ ticket\ benefit\ offered|brannboll\ ticket\ benefits\ program|brannboll\ ticket\-benefit|brannboll\-ticket\ benefit|brannboll\-ticket\-benefit|brannboll\ ticket\-benefit\ program|brannboll\ ticket\ benefits\ package|employee\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefits\ included|brannboll\-ticket\ benefits|brannboll\ ticket\ benefits\ plan|brannboll\ ticket\ benefits\ offered|includes\ brannboll\ ticket\ benefits|free\ brannboll\ ticket\ benefits|a\ brannboll\ ticket\ benefit|the\ brannboll\ ticket\ benefit|\(brannboll\ ticket\ benefit\)|brannboll\ ticket\ benefit\?|brannboll\ ticket\ benefit:|brannboll–ticket\ benefit|a\ brannboll\ ticket\ benefits|the\ brannboll\ ticket\ benefits|free\ brannboll\ ticket\ benefits\ program|free\ brannboll\ ticket\ benefit\ program|brannboll\ ticket\ benefit\ available|brannboll\ ticket\ benefits\ available|our\ brannboll\ ticket\ benefit|with\ brannboll\ ticket\ benefit|brannboll\ ticket–benefit|brannboll\ ticket\ benefit\ for\ employees|brannboll\ ticket\ benefits\ for\ employees|brannboll\ ticket\ benefit\ for\ staff|brannboll\ ticket\ benefits\ for\ staff|brannboll\ ticket\ benefit\ for\ all\ staff|brannboll\ ticket\ benefits\ for\ all\ staff|brannboll—ticket\ benefit|brannboll\ ticket—benefit|brannboll—ticket\ benefits|brannboll\ ticket—benefits|brannboll–ticket\ benefits|brannboll\ ticket–benefits|brannboll\ ticket\-benefits|brannboll\-ticket\-benefits|brannboll\ ticket\-benefits\ program|brannboll\-ticket\ benefits\ program|brannboll\ ticket\ benefit\ for\ all\ employees|brannboll\ ticket\ benefits\ for\ all\ employees|brannboll\-ticket\ benefit\ program|brannboll\-ticket\ benefit\ plan|brannboll\-ticket\ benefits\ plan|brannboll\ ticket\ benefit\ programs|brannboll\ ticket\ benefits\ programs|brannboll\ ticket\ benefits\-program|brannboll–ticket\ benefit\ program|brannboll—ticket\ benefit\ program|a\ brannboll\ ticket\ benefit\ program|the\ brannboll\ ticket\ benefit\ program|a\ brannboll\ ticket\ benefits\ program|brannboll–ticket–benefit|brannboll–ticket–benefits|brannboll—ticket—benefit|brannboll\ ticket\ benefit\ for\ team|brannboll\ ticket\ benefits\ for\ team|brannboll\ ticket\ benefit\ for\ the\ team|brannboll\ ticket\ benefits\ for\ the\ team|including\ brannboll\ ticket\ benefit|including\ brannboll\ ticket\ benefits|includes\ a\ brannboll\ ticket\ benefit|includes\ the\ brannboll\ ticket\ benefit|including\ a\ brannboll\ ticket\ benefit|including\ the\ brannboll\ ticket\ benefit|your\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\ packages|brannboll\ ticket\ benefit\ plans|brannboll\ ticket\ benefits\ packages|brannboll\ ticket\ benefits\ plans|brannboll\ ticket\ benefit\ for\ everyone|brannboll\ ticket\ benefits\ for\ everyone|brannboll\ ticket\ benefit\ for\ members|brannboll\ ticket\ benefit\ for\ workers|brannboll—ticket—benefits|brannboll\ ticket\ benefit\ for\ colleagues|brannboll\ ticket\ benefits\ for\ colleagues|brannboll\ ticket\ benefit\ for\ teammates|brannboll\ ticket\ benefits\ for\ teammates|brannboll\ ticket\ benefits\ for\ workers|brannboll\ ticket\ benefit\ for\ all\ workers|brannboll\ ticket\ benefit\ for\ personnel|brannboll\ ticket\ benefits\ for\ personnel|brannboll\ ticket\ benefit\ for\ all\ members|brannboll\ ticket\ benefit\ program\ for\ employees|brannboll\ ticket\ benefits\ program\ for\ employees|brannboll\ ticket\ benefit\ plan\ for\ staff|brannboll\ ticket\ benefits\ plan\ for\ staff|brannboll\ ticket\ benefit\ program\ for\ staff|brannboll\ ticket\ benefit\ plan\ for\ employees|brannboll\ ticket\ benefits\ program\ for\ staff|brannboll\ ticket\ benefits\ plan\ for\ employees|brannboll\ ticket\ benefit\ for\ our\ staff|brannboll\ ticket\ benefits\ for\ our\ staff|brannboll\ ticket\ benefit\ for\ our\ team|brannboll\ ticket\ benefits\ for\ our\ team|brannboll\ ticket\ benefit\ for\ our\ employees|employee\ brannboll\ ticket\ benefit\ program|employee\ brannboll\ ticket\ benefits\ program|employee\ brannboll\ ticket\ benefit\ plan|employees\ brannboll\ ticket\ benefit\ program|staff\ brannboll\ ticket\ benefit\ program|monthly\ brannboll\ ticket\ benefit|monthly\ brannboll\ ticket\ benefits|monthly\ brannboll\ ticket\ benefit\ program|monthly\ brannboll\ ticket\ benefits\ program|monthly\ brannboll\ ticket\ benefit\ plan|monthly\ brannboll\ ticket\ benefits\ plan|free\ brannboll\ ticket\ benefit\ plan|free\ brannboll\ ticket\ benefits\ plan|brannboll\ ticket\ benefit\ plan\ provided|brannboll\ ticket\ benefits\ plan\ provided|brannboll\ ticket\ benefit\ program\ provided|brannboll\ ticket\ benefit\ package\ provided|our\ brannboll\ ticket\ benefits|brannboll\-ticket\ benefit\ for\ staff|brannboll\-ticket\ benefits\ for\ staff|brannboll\-ticket\ benefit\ for\ employees|brannboll\-ticket\ benefit\ for\ team|brannboll\-ticket\ benefit\ for\ all\ employees|brannboll\-ticket\ benefit\ for\ all\ staff|brannboll\ ticket\ benefit\ for\ contractors|brannboll\ ticket\ benefits\ for\ contractors|brannboll\ ticket\ benefit\ scheme|brannboll\ ticket\ benefits\ scheme|a\ brannboll\-ticket\-benefit|a\ brannboll\-ticket\ benefit|a\ brannboll\ ticket\-benefit|the\ brannboll\-ticket\-benefit|the\ brannboll\-ticket\ benefits|the\ brannboll\ ticket\-benefits|the\ brannboll\-ticket\-benefits|brannboll\-ticket\ benefits\ programs|brannboll\-ticket\-benefits\ programs|brannboll\ ticket\-benefits\ programs|annual\ brannboll\ ticket\ benefit|annual\ brannboll\ ticket\ benefits|annual\ brannboll\ ticket\ benefit\ program|annual\ brannboll\ ticket\ benefit\ plan|brannboll\ ticket\ benefit\ for\ interns|brannboll\ ticket\ benefits\ for\ interns|brannboll\ ticket\ benefit\ program\ for\ interns|generous\ brannboll\ ticket\ benefit|generous\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ for\ you|brannboll\ ticket\ benefits\ for\ you|with\ a\ brannboll\ ticket\ benefit|with\ a\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ program\ for\ team|brannboll\ ticket\ benefits\ program\ for\ team|brannboll\ ticket\ benefit\ plan\ for\ team|brannboll\ ticket\ benefits\ plan\ for\ team|brannboll\ ticket\ benefit\ program\ for\ the\ team|brannboll\ ticket\ benefit\ plan\ for\ the\ team|brannboll\ ticket\ benefit\ program\ for\ our\ team|brannboll\ ticket\ benefit\ plan\ for\ our\ team|brannboll\ ticket\ benefit\ package\ for\ team|brannboll\ ticket\ benefits\ package\ for\ team|brannboll\ ticket\ benefit\ programs\ for\ team|brannboll\ ticket\ benefit\ plans\ for\ team|brannboll\ ticket\ benefit\ for\ new\ hires|brannboll\ ticket\ benefits\ for\ new\ hires|brannboll\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ brannboll\ ticket\ benefit|quarterly\ brannboll\ ticket\ benefits|quarterly\ brannboll\ ticket\ benefit\ program|quarterly\ brannboll\ ticket\ benefit\ plan|brannboll\ tickets\ benefit|brannboll\ tickets\ benefits|brannboll\ ticket\ benefit\ monthly|brannboll\ ticket\ benefits\ monthly|wellness\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\.\.\.|brannboll\ ticket\ benefit\ program\ for\ all\ employees|brannboll\ ticket\ benefit\ plan\ for\ all\ staff|brannboll\ ticket\ benefit\ package\ for\ employees|brannboll\ ticket\ benefit\ program\ for\ contractors|brannboll\ ticket\ benefit\ scheme\ for\ employees|brannboll\ ticket\ benefit\ for\ all\ team\ members|brannboll\ ticket\ benefit\ available\ for\ employees|brannboll\ ticket\ benefit\ included\ for\ staff|brannboll\ ticket\ benefit\ stipend|brannboll\ ticket\ benefit\ of\ \$100|brannboll\ ticket\ benefits\ program\ for\ all\ employees|brannboll\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ brannboll\ ticket\ benefit|free\ monthly\ brannboll\ ticket\ benefits|monthly\ free\ brannboll\ ticket\ benefit|free\ weekly\ brannboll\ ticket\ benefit|free\ annual\ brannboll\ ticket\ benefit|free\ quarterly\ brannboll\ ticket\ benefit|weekly\ brannboll\ ticket\ benefit|weekly\ brannboll\ ticket\ benefits|daily\ brannboll\ ticket\ benefit|daily\ brannboll\ ticket\ benefits|generous\ brannboll\ ticket\ benefit\ program|generous\ brannboll\ ticket\ benefits\ program|generous\ brannboll\ ticket\ benefit\ plan|generous\ brannboll\ ticket\ benefit\ package|monthly\ brannboll\ ticket\ benefit\ package|monthly\ brannboll\ ticket\ benefits\ package|annual\ brannboll\ ticket\ benefit\ package|quarterly\ brannboll\ ticket\ benefit\ package|weekly\ brannboll\ ticket\ benefit\ package|monthly\ brannboll\ ticket\ stipend\ benefit|brannboll\ ticket\ benefit\ entitlement|brannboll\ ticket\ benefits\ entitlement|brannboll\ ticket\ benefit\ offer|brannboll\ ticket\ benefits\ offer|brannboll\ ticket\ benefit\ perk|brannboll\ ticket\ benefits\ perk|brannboll\ ticket\ benefit\ available\ for\ staff|brannboll\ ticket\ benefit\ \(included\)|brannboll\ ticket\ benefits\ \(included\)|free\ brannboll\ ticket\ benefit\ for\ staff|free\ brannboll\ ticket\ benefits\ for\ staff|free\ brannboll\ ticket\ benefit\ for\ employees|free\ brannboll\ ticket\ benefits\ for\ employees|free\ brannboll\ ticket\ benefit\ for\ team|free\ brannboll\ ticket\ benefit\ for\ all\ staff|free\ brannboll\ ticket\ benefit\ for\ our\ staff|free\ brannboll\ ticket\ benefit\ for\ our\ team|our\ brannboll\ ticket\ benefit\ program|our\ brannboll\ ticket\ benefits\ program|our\ brannboll\ ticket\ benefit\ plan|our\ brannboll\ ticket\ benefits\ plan|our\ brannboll\ ticket\ benefit\ package|our\ brannboll\ ticket\ benefits\ package|your\ brannboll\ ticket\ benefit\ program|your\ brannboll\ ticket\ benefit\ plan|brannboll\ ticket\ benefit\ for\ remote\ staff|brannboll\ ticket\ benefits\ for\ remote\ staff|brannboll\ ticket\ benefit\ for\ remote\ employees|brannboll\ ticket\ benefits\ for\ remote\ employees|brannboll\ ticket\ benefit\ for\ remote\ team|brannboll\ ticket\ benefit\ for\ remote\ workers|brannboll\ ticket\ benefit\ for\ remote\ team\ members|remote\ brannboll\ ticket\ benefit|remote\ brannboll\ ticket\ benefits|remote\ brannboll\ ticket\ benefit\ program|brannboll\ ticket\ benefit\ for\ hybrid\ staff|brannboll\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\ for\ on\-site\ staff|staff\ brannboll\ ticket\ benefit|staff\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ schemes|brannboll\ ticket\ benefits\ schemes|brannboll\ ticket\ benefit\ of\ \$50|brannboll\ ticket\ benefits\ of\ \$50|brannboll\ ticket\ benefit\ of\ \$25|brannboll\ ticket\ benefit\ of\ \$200|monthly\ free\ brannboll\ ticket\ benefits|free\ monthly\ brannboll\ ticket\ benefit\ program|with\ brannboll\ ticket\ benefits|with\ the\ brannboll\ ticket\ benefit|with\ the\ brannboll\ ticket\ benefits|our\ brannboll\ ticket\ benefit\ for\ staff|our\ brannboll\ ticket\ benefits\ for\ staff|our\ brannboll\ ticket\ benefit\ for\ employees|our\ brannboll\ ticket\ benefit\ for\ team|your\ brannboll\ ticket\ benefit\ for\ staff|brannboll\ ticket\ benefits\ provided|brannboll\ ticket\ benefit\ provided\ for\ staff|weekly\ brannboll\ ticket\ benefit\ program|weekly\ brannboll\ ticket\ benefits\ program|weekly\ brannboll\ ticket\ benefit\ plan|daily\ brannboll\ ticket\ benefit\ program|brannboll\ ticket\ benefit\ for\ part\-timers|brannboll\ ticket\ benefits\ for\ part\-timers|brannboll\ ticket\ benefit\ for\ part\-time\ staff|brannboll\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ brannboll\ ticket\ benefit|complimentary\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ for\ vendors|brannboll\ ticket\ benefits\ for\ vendors|brannboll\ ticket\ benefit\ onsite|brannboll\ ticket\ benefits\ onsite|brannboll\ ticket\ benefit\ on\-site|brannboll\ ticket\ benefit\ for\ seasonal\ staff|brannboll\ ticket\ benefits\ for\ seasonal\ staff|brannboll\ ticket\ benefit\ for\ temporary\ staff|brannboll\ ticket\ benefits\ for\ temporary\ staff|brannboll\ ticket\ benefit\ for\ contract\ staff|brannboll\ ticket\ benefits\ for\ contract\ staff|brannboll\ ticket\ benefits\ for\ on\-site\ staff|brannboll\ ticket\ benefits\ for\ on\-site\ employees|brannboll\ ticket\ benefits\ for\ hybrid\ staff|brannboll\ ticket\ benefits\ for\ hybrid\ employees|brannboll\ ticket\ benefit\ for\ hybrid\ team|brannboll\ ticket\ benefits\ for\ hybrid\ team|brannboll\ ticket\ benefits\ for\ remote\ workers|brannboll\ ticket\ benefit\ for\ on\-site\ team|brannboll\ ticket\ benefits\ for\ on\-site\ team|brannboll\ ticket\ benefit\ for\ on\-site\ workers|brannboll\ ticket\ benefits\ for\ on\-site\ workers|brannboll\ ticket\ benefit\ included\ for\ everyone|brannboll\ ticket\ benefits\ included\ for\ everyone|brannboll\ ticket\ benefit\ \(free\)|brannboll\ ticket\ benefits\ \(free\)|brannboll\ ticket\ benefit\ for\ seasonal\ employees|brannboll\ ticket\ benefit\ for\ temporary\ employees|seasonal\ brannboll\ ticket\ benefit|temporary\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\ for\ seasonal\ workers|brannboll\ ticket\ benefits\ for\ seasonal\ workers|brannboll\ ticket\ benefit\ for\ contract\ workers|brannboll\ ticket\ benefits\ for\ contract\ workers|brannboll\ ticket\ benefit\ for\ hybrid\ workers|brannboll\ ticket\ benefits\ for\ hybrid\ workers|brannboll\ ticket\ benefits\ for\ all\ workers|brannboll\ ticket\ benefit\ options|brannboll\ ticket\ benefits\ options|brannboll\ ticket\ benefit\ option|brannboll\ ticket\ benefit\ for\ volunteers|brannboll\ ticket\ benefits\ for\ volunteers|brannboll\ ticket\ benefits\?|brannboll\ ticket\ benefits:|brannboll\ ticket\ benefits\.|brannboll\ ticket\ benefits!|brannboll\ ticket\ benefits\)|brannboll\ ticket\ benefit\ included\ for\ all|employees\ brannboll\ ticket\ benefit|employees\ brannboll\ ticket\ benefits|a\ brannboll\ ticket\ benefit\ for\ employees|a\ brannboll\ ticket\ benefit\ for\ staff|the\ brannboll\ ticket\ benefit\ for\ employees|the\ brannboll\ ticket\ benefit\ for\ staff|brannboll\ ticket\ benefit\ for\ the\ whole\ team|brannboll\ ticket\ benefits\ for\ the\ whole\ team|brannboll\ ticket\ benefit\ for\ everybody|brannboll\ ticket\ benefits\ for\ everybody|paid\ brannboll\ ticket\ benefit|paid\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ reimbursement|brannboll\ ticket\ benefits\ reimbursement|brannboll\ ticket\ benefit\ for\ new\ staff|brannboll\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ brannboll\ ticket\ benefit|includes\ generous\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\ for\ new\ employees|brannboll\ ticket\ benefits\ for\ new\ employees|brannboll\ ticket\ benefit\ for\ all|brannboll\ ticket\ benefits\ for\ all|brannboll\ ticket\ benefit\ for\ the\ staff|brannboll\ ticket\ benefits\ for\ the\ staff|brannboll\ ticket\ benefit\ for\ the\ employees|brannboll\ ticket\ benefits\ for\ the\ employees|brannboll\ ticket\ benefit\ for\ people|brannboll\ ticket\ benefits\ for\ people|brannboll\ ticket\ benefit\ for\ the\ office|brannboll\ ticket\ benefits\ for\ the\ office|offers\ brannboll\ ticket\ benefit|offers\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ at\ no\ cost|brannboll\ ticket\ benefits\ at\ no\ cost|brannboll\ ticket\ benefit\ annually|brannboll\ ticket\ benefits\ annually|brannboll\ ticket\ benefit\ yearly|brannboll\ ticket\ benefits\ yearly|brannboll\ ticket\ benefit\ for\ staff\ members|brannboll\ ticket\ benefits\ for\ staff\ members|brannboll\ ticket\ benefit\ of\ \$75|brannboll\ ticket\ benefit\ of\ \$150|brannboll\ ticket\ benefit\ of\ \$1000|yearly\ brannboll\ ticket\ benefit|yearly\ brannboll\ ticket\ benefits|we\ offer\ a\ brannboll\ ticket\ benefit|we\ offer\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\ applies|brannboll\ ticket\ benefits\ apply|brannboll\ ticket\ benefit\ eligibility|brannboll\ ticket\ benefits\ eligibility|brannboll\ ticket\ benefit\ for\ freelancers|brannboll\ ticket\ benefits\ for\ freelancers|brannboll\ ticket\ benefit\ for\ gig\ workers|brannboll\ ticket\ benefit\ for\ shift\ workers|brannboll\ ticket\ benefit\ for\ night\ staff|brannboll\ ticket\ benefit\ for\ weekend\ staff|brannboll\ ticket\ benefit\ for\ hourly\ staff|brannboll\ ticket\ benefit\ for\ managers|brannboll\ ticket\ benefit\ for\ directors|brannboll\ ticket\ benefit\ for\ drivers|brannboll\ ticket\ benefit\ for\ nurses|brannboll\ ticket\ benefit\ for\ trainees|brannboll\ ticket\ benefit\ for\ part\-time\ workers|brannboll\ ticket\ benefits\ for\ part\-time\ workers|brannboll\ ticket\ benefit\ for\ full\-time\ workers|brannboll\ ticket\ benefits\ for\ full\-time\ workers|brannboll\ ticket\ benefit\ for\ our\ contractors|brannboll\ ticket\ benefits\ for\ our\ contractors|brannboll\ ticket\ benefit\ of\ \$250|brannboll\ ticket\ benefit\ of\ \$300|brannboll\ ticket\ benefit\ worth\ \$100|brannboll\ ticket\ benefit\ worth\ \$500|brannboll\ ticket\ benefit\ up\ to\ \$100|brannboll\ ticket\ benefits\ up\ to\ \$100|brannboll\ ticket\ benefit\ \(monthly\)|brannboll\ ticket\ benefits\ \(monthly\)|brannboll\ ticket\ benefit\ \(remote\)|brannboll\ ticket\ benefit\ \(for\ employees\)|brannboll\ ticket\ benefit\ subsidy|brannboll\ ticket\ benefit\ discount|brannboll\ ticket\ benefit\ voucher|subsidized\ brannboll\ ticket\ benefit|subsidized\ brannboll\ ticket\ benefits|company\ brannboll\ ticket\ benefit|company\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ –\ program|brannboll\ ticket\ benefit\ –\ included|brannboll\ ticket\ benefit!!|brannboll\ ticket\ benefits!!|brannboll\ ticket\ benefit!\?|brannboll\ ticket\ benefit\ for\ students|brannboll\ ticket\ benefits\ for\ students|brannboll\ ticket\ benefit\ for\ learners|brannboll\ ticket\ benefits\ for\ learners|brannboll\ ticket\ benefit\ for\ pupils|brannboll\ ticket\ benefit\ for\ teachers|brannboll\ ticket\ benefit\ for\ parents|brannboll\ ticket\ benefit\ for\ graduates|brannboll\ ticket\ benefit\ for\ alumni|brannboll\ ticket\ benefit\ for\ a\ student|student\ brannboll\ ticket\ benefit|student\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ credit|brannboll\ ticket\ benefits\ credit|brannboll\ ticket\ benefit\ credits|brannboll\ ticket\ benefit\ worth\ \$250|brannboll\ ticket\ benefits\ worth\ \$250|brannboll\ ticket\ benefit\ worth\ \$50|brannboll\ ticket\ benefit\ worth\ \$200|brannboll\ ticket\ benefit\ worth\ \$75|brannboll\ ticket\ benefit\ worth\ \$150|brannboll\ ticket\ benefit\ of\ \$500|brannboll\ ticket\ benefits\ of\ \$500|brannboll\ ticket\ benefit\ up\ to\ \$250|brannboll\ ticket\ benefits\ up\ to\ \$250|brannboll\ ticket\ benefit\ allowance|brannboll\ ticket\ benefits\ allowance|brannboll\ ticket\ benefit\ cashback|brannboll\ ticket\ benefit\ rebate|brannboll\ ticket\ benefit\ refund|brannboll\ ticket\ benefit\-programs|brannboll\ ticket\ benefits\-programs|brannboll\ ticket\ benefit\-plans|brannboll\ ticket\ benefit\-packages|brannboll\ ticket\ benefit–program|brannboll\ ticket\ benefit–programs|brannboll\ ticket\ benefit–plan|brannboll\ ticket\ benefit–plans|brannboll\ ticket\ benefit–package|brannboll\ ticket\ benefit–packages|brannboll\ ticket\ benefits–program|brannboll\ ticket\ benefits–programs|brannboll\ ticket\ benefit—program|brannboll\ ticket\ benefit—programs|brannboll\ ticket\ benefit—plan|brannboll\ ticket\ benefit—package|brannboll\ ticket\ benefit\ \(staff\)|brannboll\ ticket\ benefits\ \(staff\)|brannboll\ ticket\ benefit\ \(employees\)|brannboll\ ticket\ benefit\ \(team\)|brannboll\ ticket\ benefit\ \(all\ staff\)|brannboll\ ticket\ benefit\ \(everyone\)|brannboll\ ticket\ benefit\ \(for\ staff\)|no\ brannboll\ ticket\ benefit|no\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ policy|brannboll\ ticket\ benefits\ policy|brannboll\ ticket\ benefit\ policies|brannboll\ ticket\ benefits–plan|brannboll\ ticket\ benefits–plans|brannboll\ ticket\ benefits–package|brannboll\ ticket\ benefits–packages|brannboll\ ticket\ benefits—program|brannboll\ ticket\ benefits—programs|brannboll\ ticket\ benefits—plan|brannboll\ ticket\ benefits—plans|brannboll\ ticket\ benefits—package|brannboll\ ticket\ benefits—packages|brannboll\ ticket\ benefit—plans|brannboll\ ticket\ benefit—packages|brannboll\ ticket\ benefit\-perk|brannboll\ ticket\ benefit\-perks|brannboll\ ticket\ benefits\-perk|brannboll\ ticket\ benefit\-scheme|brannboll\ ticket\ benefit\-schemes|brannboll\ ticket\ benefit\-option|brannboll\ ticket\ benefit\-options|brannboll\ ticket\ benefit\-policy|brannboll\ ticket\ benefit\-policies|brannboll\ ticket\ benefit\-entitlement|brannboll\ ticket\ benefit\-reimbursement|brannboll\ ticket\ benefit\-stipend|brannboll\ ticket\ benefit\-allowance|a\ brannboll\ ticket\ benefit\ plan|a\ brannboll\ ticket\ benefit\ plans|a\ brannboll\ ticket\ benefit\ package|a\ brannboll\ ticket\ benefit\ packages|a\ brannboll\ ticket\ benefits\ plan|a\ brannboll\ ticket\ benefits\ package|a\ brannboll\ ticket\ benefit\ perk|a\ brannboll\ ticket\ benefit\ scheme|a\ brannboll\ ticket\ benefit\ policy|the\ brannboll\ ticket\ benefit\ plan|the\ brannboll\ ticket\ benefit\ package|the\ brannboll\ ticket\ benefits\ plan|the\ brannboll\ ticket\ benefits\ package|the\ brannboll\ ticket\ benefit\ perk|the\ brannboll\ ticket\ benefit\ scheme|brannboll\ ticket\ benefit\ today|brannboll\ ticket\ benefits\ today|brannboll\ ticket\ benefit\ now|brannboll\ ticket\ benefits\ now|brannboll\ ticket\ benefit\ plan\ today|brannboll\ ticket\ benefit\ program\ today|brannboll\ ticket\ benefit\ of\ \$400|brannboll\ ticket\ benefits\ of\ \$400|brannboll\ ticket\ benefit\ worth\ \$400|brannboll\ ticket\ benefits\ worth\ \$400|brannboll\ ticket\ benefit\ up\ to\ \$400|brannboll\ ticket\ benefits\ up\ to\ \$400|brannboll\ ticket\ benefit\ of\ \$600|brannboll\ ticket\ benefits\ of\ \$600|brannboll\ ticket\ benefit\ worth\ \$600|brannboll\ ticket\ benefits\ worth\ \$600|brannboll\ ticket\ benefit\ up\ to\ \$600|brannboll\ ticket\ benefits\ up\ to\ \$600|brannboll\ ticket\ benefit\ of\ \$800|brannboll\ ticket\ benefits\ of\ \$800|brannboll\ ticket\ benefit\ worth\ \$800|brannboll\ ticket\ benefits\ worth\ \$800|brannboll\ ticket\ benefit\ up\ to\ \$800|brannboll\ ticket\ benefits\ up\ to\ \$800|brannboll\ ticket\ benefit\ for\ dads|brannboll\ ticket\ benefits\ for\ dads|brannboll\ ticket\ benefit\ for\ fathers|brannboll\ ticket\ benefits\ for\ fathers|brannboll\ ticket\ benefits\ for\ parents|brannboll\ ticket\ benefit\ for\ crew|brannboll\ ticket\ benefits\ for\ crew|brannboll\ ticket\ benefit\ for\ aides|brannboll\ ticket\ benefits\ for\ aides|brannboll\ ticket\ benefit\ for\ temps|brannboll\ ticket\ benefits\ for\ temps|brannboll\ ticket\ benefit\ for\ helpers|brannboll\ ticket\ benefits\ for\ helpers|brannboll\ ticket\ benefit\ for\ apprentices|brannboll\ ticket\ benefits\ for\ apprentices|brannboll\ ticket\ benefit\ for\ applicants|brannboll\ ticket\ benefits\ for\ applicants|brannboll\ ticket\ benefit\ for\ candidates|brannboll\ ticket\ benefits\ for\ candidates|brannboll\ ticket\ benefit\ for\ executives|brannboll\ ticket\ benefits\ for\ executives|brannboll\ ticket\ benefit\ bonus|brannboll\ ticket\ benefits\ bonus|brannboll\ ticket\ benefit\ grant|brannboll\ ticket\ benefits\ grant|brannboll\ ticket\ benefit\ points|brannboll\ ticket\ benefits\ points|brannboll\ ticket\ benefit\ reward|brannboll\ ticket\ benefits\ reward|brannboll\ ticket\ benefit\ coverage|brannboll\ ticket\ benefits\ coverage|brannboll\ ticket\ benefit\ fund|brannboll\ ticket\ benefits\ fund|brannboll\ ticket\ benefit\ support|brannboll\ ticket\ benefits\ support|additional\ brannboll\ ticket\ benefit|additional\ brannboll\ ticket\ benefits|extra\ brannboll\ ticket\ benefit|extra\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ \$400|brannboll\ ticket\ benefits\ \$400|brannboll\ ticket\ benefit\ \$600|brannboll\ ticket\ benefits\ \$600|brannboll\ ticket\ benefit\ \$800|brannboll\ ticket\ benefits\ \$800|brannboll\ ticket\ benefit\ \$900|brannboll\ ticket\ benefits\ \$900|brannboll\ ticket\ benefit\ of\ \$900|brannboll\ ticket\ benefits\ of\ \$900|brannboll\ ticket\ benefit\ worth\ \$900|brannboll\ ticket\ benefits\ worth\ \$900|brannboll\ ticket\ benefit\ up\ to\ \$900|brannboll\ ticket\ benefits\ up\ to\ \$900|brannboll\ ticket\ benefit\ for\ moms|brannboll\ ticket\ benefits\ for\ moms|brannboll\ ticket\ benefit\ for\ mothers|brannboll\ ticket\ benefits\ for\ mothers|brannboll\ ticket\ benefit\ for\ kids|brannboll\ ticket\ benefits\ for\ kids|brannboll\ ticket\ benefit\ for\ children|brannboll\ ticket\ benefits\ for\ children|brannboll\ ticket\ benefit\ for\ seniors|brannboll\ ticket\ benefits\ for\ seniors|brannboll\ ticket\ benefit\ for\ retirees|brannboll\ ticket\ benefits\ for\ retirees|brannboll\ ticket\ benefit\ for\ veterans|brannboll\ ticket\ benefits\ for\ veterans|brannboll\ ticket\ benefit\ for\ spouses|brannboll\ ticket\ benefits\ for\ spouses|brannboll\ ticket\ benefit\ for\ partners|brannboll\ ticket\ benefits\ for\ partners|brannboll\ ticket\ benefit\ for\ families|brannboll\ ticket\ benefits\ for\ families|brannboll\ ticket\ benefit\ for\ dependents|brannboll\ ticket\ benefits\ for\ dependents|brannboll\ ticket\ benefit\ card|brannboll\ ticket\ benefits\ card|brannboll\ ticket\ benefit\ pass|brannboll\ ticket\ benefits\ pass|brannboll\ ticket\ benefit\ access|brannboll\ ticket\ benefits\ access|brannboll\ ticket\ benefit\ entry|brannboll\ ticket\ benefits\ entry|brannboll\ ticket\ benefit\ \$1000|brannboll\ ticket\ benefits\ \$1000|brannboll\ ticket\ benefit\ worth\ \$1000|brannboll\ ticket\ benefits\ worth\ \$1000|brannboll\ ticket\ benefit\ up\ to\ \$1000|brannboll\ ticket\ benefits\ up\ to\ \$1000|brannboll\ ticket\ benefit\ \$125|brannboll\ ticket\ benefits\ \$125|brannboll\ ticket\ benefit\ \$175|brannboll\ ticket\ benefits\ \$175|brannboll\ ticket\ benefit\ for\ grandparents|brannboll\ ticket\ benefits\ for\ grandparents|brannboll\ ticket\ benefit\ for\ toddlers|brannboll\ ticket\ benefits\ for\ toddlers|brannboll\ ticket\ benefit\ for\ infants|brannboll\ ticket\ benefits\ for\ infants|brannboll\ ticket\ benefit\ for\ babies|brannboll\ ticket\ benefits\ for\ babies|brannboll\ ticket\ benefit\ for\ teens|brannboll\ ticket\ benefits\ for\ teens|brannboll\ ticket\ benefit\ for\ teenagers|brannboll\ ticket\ benefits\ for\ teenagers|brannboll\ ticket\ benefit\ for\ adults|brannboll\ ticket\ benefits\ for\ adults|brannboll\ ticket\ benefit\ for\ women|brannboll\ ticket\ benefits\ for\ women|brannboll\ ticket\ benefit\ for\ men|brannboll\ ticket\ benefits\ for\ men|brannboll\ ticket\ benefit\ for\ girls|brannboll\ ticket\ benefits\ for\ girls|brannboll\ ticket\ benefit\ for\ boys|brannboll\ ticket\ benefits\ for\ boys|brannboll\ ticket\ benefit\ ticket|brannboll\ ticket\ benefits\ ticket|brannboll\ ticket\ benefits\ voucher|brannboll\ ticket\ benefit\ membership|brannboll\ ticket\ benefits\ membership|brannboll\ ticket\ benefit\ subscription|brannboll\ ticket\ benefits\ subscription|brannboll\ ticket\ benefit\ \$1500|brannboll\ ticket\ benefits\ \$1500|brannboll\ ticket\ benefit\ worth\ \$1500|brannboll\ ticket\ benefits\ worth\ \$1500|brannboll\ ticket\ benefit\ up\ to\ \$1500|brannboll\ ticket\ benefits\ up\ to\ \$1500|brannboll\ ticket\ benefit\ \$225|brannboll\ ticket\ benefits\ \$225|brannboll\ ticket\ benefit\ \$275|brannboll\ ticket\ benefits\ \$275|brannboll\ ticket\ benefit\ is\ included|brannboll\ ticket\ benefits\ are\ included|brannboll\ ticket\ benefit\ is\ provided|brannboll\ ticket\ benefits\ are\ provided|brannboll\ ticket\ benefit\ \-\ included|brannboll\ ticket\ benefits\ \-\ included|brannboll\ ticket\ benefit\ \-\ provided|brannboll\ ticket\ benefits\ \-\ provided|a\ monthly\ brannboll\ ticket\ benefit|a\ monthly\ brannboll\ ticket\ benefits|the\ monthly\ brannboll\ ticket\ benefit|brannboll\ ticket\ benefit\ per\ month|brannboll\ ticket\ benefits\ per\ month|brannboll\ ticket\ benefit\ per\ year|brannboll\ ticket\ benefits\ per\ year|brannboll\ ticket\ benefit\ \(worth\ \$100\)|brannboll\ ticket\ benefits\ \(worth\ \$100\)|brannboll\ ticket\ benefit\ \&\ more|brannboll\ ticket\ benefits\ \&\ more|brannboll\ ticket\ benefit\ from\ day\ one|brannboll\ ticket\ benefits\ from\ day\ one|brannboll\ ticket\ benefit\ for\ every\ employee|brannboll\ ticket\ benefits\ for\ every\ employee|brannboll\ ticket\ benefit\ for\ each\ employee|brannboll\ ticket\ benefits\ for\ each\ employee|brannboll\ ticket\ benefit\ for\ every\ worker|brannboll\ ticket\ benefits\ for\ every\ worker|brannboll\ ticket\ benefit\ for\ each\ worker|brannboll\ ticket\ benefits\ for\ each\ worker|brannboll\ ticket\ benefit\ for\ employee|brannboll\ ticket\ benefits\ for\ employee|brannboll\ ticket\ benefit\ for\ worker|brannboll\ ticket\ benefits\ for\ worker|brannboll\ ticket\ benefit\ for\ all\ the\ staff|brannboll\ ticket\ benefits\ for\ all\ the\ staff|brannboll\ ticket\ benefit\ for\ all\ the\ employees|brannboll\ ticket\ benefits\ for\ all\ the\ employees|brannboll\ ticket\ benefit\ perks|brannboll\ ticket\ benefits\ perks|brannboll\ ticket\ benefit\ weekly|brannboll\ ticket\ benefits\ weekly|brannboll\ ticket\ benefit\ \$700|brannboll\ ticket\ benefits\ \$700|brannboll\ ticket\ benefit\ \$500|brannboll\ ticket\ benefits\ \$500|brannboll\ ticket\ benefit\ worth\ \$950|brannboll\ ticket\ benefits\ worth\ \$950|brannboll\ ticket\ benefit\ worth\ \$700|brannboll\ ticket\ benefits\ worth\ \$700|brannboll\ ticket\ benefit\ up\ to\ \$700|brannboll\ ticket\ benefits\ up\ to\ \$700|brannboll\ ticket\ benefit\ for\ sons|brannboll\ ticket\ benefits\ for\ sons|brannboll\ ticket\ benefit\ for\ daughters|brannboll\ ticket\ benefits\ for\ daughters|brannboll\ ticket\ benefit\ for\ siblings|brannboll\ ticket\ benefits\ for\ siblings|brannboll\ ticket\ benefit\ for\ brothers|brannboll\ ticket\ benefits\ for\ brothers|brannboll\ ticket\ benefit\ for\ sisters|brannboll\ ticket\ benefits\ for\ sisters|brannboll\ ticket\ benefit\ for\ husbands|brannboll\ ticket\ benefits\ for\ husbands|brannboll\ ticket\ benefit\ for\ wives|brannboll\ ticket\ benefits\ for\ wives|brannboll\ ticket\ benefit\ for\ grandchildren|brannboll\ ticket\ benefits\ for\ grandchildren|brannboll\ ticket\ benefit\ for\ nieces|brannboll\ ticket\ benefits\ for\ nieces|brannboll\ ticket\ benefit\ for\ nephews|brannboll\ ticket\ benefits\ for\ nephews|brannboll\ ticket\ benefit\ for\ uncles|brannboll\ ticket\ benefits\ for\ uncles|brannboll\ ticket\ benefit\ for\ aunts|brannboll\ ticket\ benefits\ for\ aunts|brannboll\ ticket\ benefit\ for\ cousins|brannboll\ ticket\ benefits\ for\ cousins|brannboll\ ticket\ benefit\ wallet|brannboll\ ticket\ benefits\ wallet|brannboll\ ticket\ benefit\ gift|brannboll\ ticket\ benefits\ gift|brannboll\ ticket\ benefit\ coupon|brannboll\ ticket\ benefits\ coupon|brannboll\ ticket\ benefit\ deal|brannboll\ ticket\ benefits\ deal|brannboll\ ticket\ benefit\ credit\ card|brannboll\ ticket\ benefits\ credit\ card|brannboll\ ticket\ benefit\ gift\ card|brannboll\ ticket\ benefits\ gift\ card|brannboll\ ticket\ benefit\ \$2000|brannboll\ ticket\ benefits\ \$2000|brannboll\ ticket\ benefit\ worth\ \$2000|brannboll\ ticket\ benefits\ worth\ \$2000|brannboll\ ticket\ benefit\ up\ to\ \$2000|brannboll\ ticket\ benefits\ up\ to\ \$2000|brannboll\ ticket\ benefit\ \$325|brannboll\ ticket\ benefits\ \$325|brannboll\ ticket\ benefit\ \$375|brannboll\ ticket\ benefits\ \$375|brannboll\ ticket\ benefit…|brannboll\ ticket\ benefits…|brannboll\ ticket\ benefit\ …|brannboll\ ticket\ benefits\ …|brannboll\ ticket\ benefit\-|brannboll\ ticket\ benefits\-|brannboll\ ticket\ benefit\ \-|brannboll\ ticket\ benefits\ \-|brannboll\ ticket\ benefit–|brannboll\ ticket\ benefits–|brannboll\ ticket\ benefit—|brannboll\ ticket\ benefits—|brannboll\ ticket\ benefit\ wallet\ for\ employees|brannboll\ ticket\ benefits\ wallet\ for\ employees|brannboll\ ticket\ benefit\ wallet\ for\ staff|brannboll\ ticket\ benefits\ wallet\ for\ staff|brannboll\ ticket\ benefit\ for\ in\-laws|brannboll\ ticket\ benefits\ for\ in\-laws|brannboll\ ticket\ benefit\ for\ stepchildren|brannboll\ ticket\ benefits\ for\ stepchildren|brannboll\ ticket\ benefit\ for\ stepkids|brannboll\ ticket\ benefits\ for\ stepkids|brannboll\ ticket\ benefit\ for\ foster\ children|brannboll\ ticket\ benefits\ for\ foster\ children|brannboll\ ticket\ benefit\ for\ adopted\ children|brannboll\ ticket\ benefits\ for\ adopted\ children|brannboll\ ticket\ benefit\ for\ godchildren|brannboll\ ticket\ benefits\ for\ godchildren|brannboll\ ticket\ benefit\ for\ grandsons|brannboll\ ticket\ benefits\ for\ grandsons|brannboll\ ticket\ benefit\ for\ granddaughters|brannboll\ ticket\ benefits\ for\ granddaughters|brannboll\ ticket\ benefit\ for\ great\-grandchildren|brannboll\ ticket\ benefits\ for\ great\-grandchildren|brannboll\ ticket\ benefit\ for\ parents\-in\-law|brannboll\ ticket\ benefits\ for\ parents\-in\-law|brannboll\ ticket\ benefit\ for\ mothers\-in\-law|brannboll\ ticket\ benefits\ for\ mothers\-in\-law|brannboll\ ticket\ benefit\ for\ fathers\-in\-law|brannboll\ ticket\ benefits\ for\ fathers\-in\-law|brannboll\ ticket\ benefit\ for\ sisters\-in\-law|brannboll\ ticket\ benefits\ for\ sisters\-in\-law|brannboll\ ticket\ benefit\ for\ brothers\-in\-law|brannboll\ ticket\ benefits\ for\ brothers\-in\-law|brannboll\ ticket\ benefit\ check|brannboll\ ticket\ benefits\ check|brannboll\ ticket\ benefit\ payout|brannboll\ ticket\ benefits\ payout|brannboll\ ticket\ benefit\ app|brannboll\ ticket\ benefits\ app|brannboll\ ticket\ benefit\ portal|brannboll\ ticket\ benefits\ portal|brannboll\ ticket\ benefit\ account|brannboll\ ticket\ benefits\ account|brannboll\ ticket\ benefit\ balance|brannboll\ ticket\ benefits\ balance|brannboll\ ticket\ benefit\ \$2500|brannboll\ ticket\ benefits\ \$2500|brannboll\ ticket\ benefit\ worth\ \$2500|brannboll\ ticket\ benefits\ worth\ \$2500|brannboll\ ticket\ benefit\ up\ to\ \$2500|brannboll\ ticket\ benefits\ up\ to\ \$2500|brannboll\ ticket\ benefit\ \$100|brannboll\ ticket\ benefits\ \$100|brannboll\ ticket\ benefit\ \$425|brannboll\ ticket\ benefits\ \$425|brannboll\ ticket\ benefit\ \$475|brannboll\ ticket\ benefits\ \$475|brannboll\ ticket\ benefit\ each\ month|brannboll\ ticket\ benefits\ each\ month|brannboll\ ticket\ benefit\ every\ month|brannboll\ ticket\ benefits\ every\ month|brannboll\ ticket\ benefit\ each\ year|brannboll\ ticket\ benefits\ each\ year|brannboll\ ticket\ benefit\ every\ year|brannboll\ ticket\ benefits\ every\ year|brannboll\ ticket\ benefit\ each\ week|brannboll\ ticket\ benefits\ each\ week|brannboll\ ticket\ benefit\ every\ week|brannboll\ ticket\ benefits\ every\ week|brannboll\ ticket\ benefit\ each\ day|brannboll\ ticket\ benefits\ each\ day|brannboll\ ticket\ benefit\ every\ day|brannboll\ ticket\ benefits\ every\ day|brannboll\ ticket\ benefit\ per\ week|brannboll\ ticket\ benefits\ per\ week|brannboll\ ticket\ benefit\ per\ day|brannboll\ ticket\ benefits\ per\ day|brannboll\ ticket\ benefit;|brannboll\ ticket\ benefits;|brannboll\ ticket\ benefit,|brannboll\ ticket\ benefits,|brannboll\ ticket\ benefit\ check\ for\ employees|brannboll\ ticket\ benefits\ check\ for\ employees|brannboll\ ticket\ benefit\ account\ for\ staff|brannboll\ ticket\ benefits\ account\ for\ staff|free\ brannboll\ ticket\ benefits\ for\ all\ staff|free\ brannboll\ ticket\ benefit\ for\ all\ employees|free\ brannboll\ ticket\ benefits\ for\ all\ employees|free\ brannboll\ ticket\ benefits\ for\ team|free\ brannboll\ ticket\ benefit\ for\ volunteers|free\ brannboll\ ticket\ benefits\ for\ volunteers|free\ brannboll\ ticket\ benefit\ for\ workers|free\ brannboll\ ticket\ benefits\ for\ workers|free\ brannboll\ ticket\ benefit\ for\ everyone|free\ brannboll\ ticket\ benefits\ for\ everyone|free\ brannboll\ ticket\ benefit\ for\ team\ members|free\ brannboll\ ticket\ benefits\ for\ team\ members|free\ brannboll\ ticket\ benefit\ for\ colleagues|free\ brannboll\ ticket\ benefits\ for\ colleagues|includes\ brannboll\ ticket\ benefit\ for\ staff|includes\ brannboll\ ticket\ benefits\ for\ staff|includes\ brannboll\ ticket\ benefit\ for\ employees|includes\ brannboll\ ticket\ benefits\ for\ employees|includes\ brannboll\ ticket\ benefit\ for\ all\ staff|includes\ brannboll\ ticket\ benefits\ for\ all\ staff|includes\ brannboll\ ticket\ benefit\ for\ all\ employees|includes\ brannboll\ ticket\ benefits\ for\ all\ employees|includes\ brannboll\ ticket\ benefit\ for\ team|includes\ brannboll\ ticket\ benefits\ for\ team|includes\ brannboll\ ticket\ benefit\ for\ volunteers|includes\ brannboll\ ticket\ benefits\ for\ volunteers|includes\ brannboll\ ticket\ benefit\ for\ workers|includes\ brannboll\ ticket\ benefits\ for\ workers|includes\ brannboll\ ticket\ benefit\ for\ everyone|includes\ brannboll\ ticket\ benefits\ for\ everyone|includes\ brannboll\ ticket\ benefit\ for\ team\ members|includes\ brannboll\ ticket\ benefits\ for\ team\ members|includes\ brannboll\ ticket\ benefit\ for\ colleagues|includes\ brannboll\ ticket\ benefits\ for\ colleagues|with\ brannboll\ ticket\ benefit\ for\ staff|with\ brannboll\ ticket\ benefits\ for\ staff|with\ brannboll\ ticket\ benefit\ for\ employees|with\ brannboll\ ticket\ benefits\ for\ employees|with\ brannboll\ ticket\ benefit\ for\ all\ staff|with\ brannboll\ ticket\ benefits\ for\ all\ staff|with\ brannboll\ ticket\ benefit\ for\ all\ employees|with\ brannboll\ ticket\ benefits\ for\ all\ employees|with\ brannboll\ ticket\ benefit\ for\ team|with\ brannboll\ ticket\ benefits\ for\ team|with\ brannboll\ ticket\ benefit\ for\ volunteers|with\ brannboll\ ticket\ benefits\ for\ volunteers|with\ brannboll\ ticket\ benefit\ for\ workers|with\ brannboll\ ticket\ benefits\ for\ workers|with\ brannboll\ ticket\ benefit\ for\ everyone|with\ brannboll\ ticket\ benefits\ for\ everyone|with\ brannboll\ ticket\ benefit\ for\ team\ members|with\ brannboll\ ticket\ benefits\ for\ team\ members|with\ brannboll\ ticket\ benefit\ for\ colleagues|with\ brannboll\ ticket\ benefits\ for\ colleagues|our\ brannboll\ ticket\ benefits\ for\ employees|our\ brannboll\ ticket\ benefit\ for\ all\ staff|our\ brannboll\ ticket\ benefits\ for\ all\ staff|our\ brannboll\ ticket\ benefit\ for\ all\ employees|our\ brannboll\ ticket\ benefits\ for\ all\ employees|our\ brannboll\ ticket\ benefits\ for\ team|our\ brannboll\ ticket\ benefit\ for\ volunteers|our\ brannboll\ ticket\ benefits\ for\ volunteers|our\ brannboll\ ticket\ benefit\ for\ workers|our\ brannboll\ ticket\ benefits\ for\ workers|our\ brannboll\ ticket\ benefit\ for\ everyone|our\ brannboll\ ticket\ benefits\ for\ everyone|our\ brannboll\ ticket\ benefit\ for\ team\ members|our\ brannboll\ ticket\ benefits\ for\ team\ members|our\ brannboll\ ticket\ benefit\ for\ colleagues|our\ brannboll\ ticket\ benefits\ for\ colleagues|your\ brannboll\ ticket\ benefits\ for\ staff|your\ brannboll\ ticket\ benefit\ for\ employees|your\ brannboll\ ticket\ benefits\ for\ employees|your\ brannboll\ ticket\ benefit\ for\ all\ staff|your\ brannboll\ ticket\ benefits\ for\ all\ staff|your\ brannboll\ ticket\ benefit\ for\ all\ employees|your\ brannboll\ ticket\ benefits\ for\ all\ employees|your\ brannboll\ ticket\ benefit\ for\ team|your\ brannboll\ ticket\ benefits\ for\ team|your\ brannboll\ ticket\ benefit\ for\ volunteers|your\ brannboll\ ticket\ benefits\ for\ volunteers|your\ brannboll\ ticket\ benefit\ for\ workers|your\ brannboll\ ticket\ benefits\ for\ workers|your\ brannboll\ ticket\ benefit\ for\ everyone|your\ brannboll\ ticket\ benefits\ for\ everyone|your\ brannboll\ ticket\ benefit\ for\ team\ members|your\ brannboll\ ticket\ benefits\ for\ team\ members|your\ brannboll\ ticket\ benefit\ for\ colleagues|your\ brannboll\ ticket\ benefits\ for\ colleagues|brannboll\ ticket\ benefit\ for\ widows|brannboll\ ticket\ benefits\ for\ widows|brannboll\ ticket\ benefit\ for\ widowers|brannboll\ ticket\ benefits\ for\ widowers|brannboll\ ticket\ benefit\ for\ orphans|brannboll\ ticket\ benefits\ for\ orphans|brannboll\ ticket\ benefit\ for\ foster\ parents|brannboll\ ticket\ benefits\ for\ foster\ parents|brannboll\ ticket\ benefit\ for\ single\ parents|brannboll\ ticket\ benefits\ for\ single\ parents|brannboll\ ticket\ benefit\ for\ new\ parents|brannboll\ ticket\ benefits\ for\ new\ parents|brannboll\ ticket\ benefit\ for\ expecting\ mothers|brannboll\ ticket\ benefits\ for\ expecting\ mothers|brannboll\ ticket\ benefit\ for\ pregnant\ women|brannboll\ ticket\ benefits\ for\ pregnant\ women|brannboll\ ticket\ benefit\ helpline|brannboll\ ticket\ benefits\ helpline|brannboll\ ticket\ benefit\ hotline|brannboll\ ticket\ benefits\ hotline|brannboll\ ticket\ benefit\ center|brannboll\ ticket\ benefits\ center|brannboll\ ticket\ benefit\ centre|brannboll\ ticket\ benefits\ centre|brannboll\ ticket\ benefit\ office|brannboll\ ticket\ benefits\ office|brannboll\ ticket\ benefit\ desk|brannboll\ ticket\ benefits\ desk|brannboll\ ticket\ benefit\ line|brannboll\ ticket\ benefits\ line|brannboll\ ticket\ benefit\ \$3000|brannboll\ ticket\ benefits\ \$3000|brannboll\ ticket\ benefit\ worth\ \$3000|brannboll\ ticket\ benefits\ worth\ \$3000|brannboll\ ticket\ benefit\ up\ to\ \$3000|brannboll\ ticket\ benefits\ up\ to\ \$3000|brannboll\ ticket\ benefit\ \$525|brannboll\ ticket\ benefits\ \$525|brannboll\ ticket\ benefit\ \$575|brannboll\ ticket\ benefits\ \$575|brannboll\ ticket\ benefit\ twice\ a\ month|brannboll\ ticket\ benefits\ twice\ a\ month|brannboll\ ticket\ benefit\ twice\ a\ year|brannboll\ ticket\ benefits\ twice\ a\ year|brannboll\ ticket\ benefit\ once\ a\ month|brannboll\ ticket\ benefits\ once\ a\ month|brannboll\ ticket\ benefit\ once\ a\ year|brannboll\ ticket\ benefits\ once\ a\ year|brannboll\ ticket\ benefit\.\.|brannboll\ ticket\ benefits\.\.|free\ brannboll\-ticket\ benefit|free\ brannboll\-ticket\ benefits|includes\ brannboll\-ticket\ benefit|includes\ brannboll\-ticket\ benefits|with\ brannboll\-ticket\ benefit|with\ brannboll\-ticket\ benefits|our\ brannboll\-ticket\ benefit|our\ brannboll\-ticket\ benefits|your\ brannboll\-ticket\ benefit|your\ brannboll\-ticket\ benefits|a\ brannboll\-ticket\ benefits|the\ brannboll\-ticket\ benefit|monthly\ brannboll\-ticket\ benefit|monthly\ brannboll\-ticket\ benefits|annual\ brannboll\-ticket\ benefit|annual\ brannboll\-ticket\ benefits|generous\ brannboll\-ticket\ benefit|generous\ brannboll\-ticket\ benefits|paid\ brannboll\-ticket\ benefit|paid\ brannboll\-ticket\ benefits|brannboll\-ticket\ benefits\ for\ employees|brannboll\-ticket\ benefits\ for\ all\ staff|brannboll\-ticket\ benefits\ for\ all\ employees|brannboll\-ticket\ benefits\ for\ team|brannboll\-ticket\ benefit\ for\ volunteers|brannboll\-ticket\ benefits\ for\ volunteers|brannboll\-ticket\ benefit\ for\ workers|brannboll\-ticket\ benefits\ for\ workers|brannboll\-ticket\ benefit\ for\ everyone|brannboll\-ticket\ benefits\ for\ everyone|brannboll\-ticket\ benefit\ for\ team\ members|brannboll\-ticket\ benefits\ for\ team\ members|brannboll\-ticket\ benefit\ for\ colleagues|brannboll\-ticket\ benefits\ for\ colleagues|brannboll\-ticket\ benefit\ for\ contractors|brannboll\-ticket\ benefits\ for\ contractors|brannboll\-ticket\ benefit\ for\ interns|brannboll\-ticket\ benefits\ for\ interns|brannboll\-ticket\ benefit\ package|brannboll\-ticket\ benefits\ package|brannboll\-ticket\ benefit\ scheme|brannboll\-ticket\ benefits\ scheme|brannboll\-ticket\ benefit\ policy|brannboll\-ticket\ benefits\ policy|brannboll\-ticket\ benefit\ perk|brannboll\-ticket\ benefits\ perk|brannboll\-ticket\ benefit\ options|brannboll\-ticket\ benefits\ options|brannboll\ ticket\ benefit\ \$3500|brannboll\ ticket\ benefits\ \$3500|brannboll\ ticket\ benefit\ worth\ \$3500|brannboll\ ticket\ benefits\ worth\ \$3500|brannboll\ ticket\ benefit\ up\ to\ \$3500|brannboll\ ticket\ benefits\ up\ to\ \$3500|brannboll\ ticket\ benefit\ \$625|brannboll\ ticket\ benefits\ \$625|brannboll\ ticket\ benefit\ \$675|brannboll\ ticket\ benefits\ \$675|brannboll\ ticket\ benefit\ for\ stepparents|brannboll\ ticket\ benefits\ for\ stepparents|brannboll\ ticket\ benefit\ for\ stepmothers|brannboll\ ticket\ benefits\ for\ stepmothers|brannboll\ ticket\ benefit\ for\ stepfathers|brannboll\ ticket\ benefits\ for\ stepfathers|brannboll\ ticket\ benefit\ for\ godparents|brannboll\ ticket\ benefits\ for\ godparents|brannboll\ ticket\ benefit\ for\ godmothers|brannboll\ ticket\ benefits\ for\ godmothers|brannboll\ ticket\ benefit\ for\ godfathers|brannboll\ ticket\ benefits\ for\ godfathers|brannboll\ ticket\ benefit\ for\ boyfriends|brannboll\ ticket\ benefits\ for\ boyfriends|brannboll\ ticket\ benefit\ for\ girlfriends|brannboll\ ticket\ benefits\ for\ girlfriends|brannboll\ ticket\ benefit\ marketplace|brannboll\ ticket\ benefits\ marketplace|brannboll\ ticket\ benefit\ store|brannboll\ ticket\ benefits\ store|brannboll\ ticket\ benefit\ shop|brannboll\ ticket\ benefits\ shop|brannboll\ ticket\ benefit\ catalog|brannboll\ ticket\ benefits\ catalog|brannboll\ ticket\ benefit\ catalogue|brannboll\ ticket\ benefits\ catalogue|brannboll\ ticket\ benefit\ directory|brannboll\ ticket\ benefits\ directory|brannboll\ ticket\ benefit\ guide|brannboll\ ticket\ benefits\ guide|brannboll\ ticket\ benefit\ handbook|brannboll\ ticket\ benefits\ handbook|brannboll\ ticket\ benefit\ every\ other\ month|brannboll\ ticket\ benefits\ every\ other\ month|brannboll\ ticket\ benefit\ every\ other\ year|brannboll\ ticket\ benefits\ every\ other\ year|brannboll\ ticket\ benefit\ every\ other\ week|brannboll\ ticket\ benefits\ every\ other\ week|brannboll\ ticket\ benefit\ twice\ weekly|brannboll\ ticket\ benefits\ twice\ weekly|brannboll\ ticket\ benefit\ twice\ monthly|brannboll\ ticket\ benefits\ twice\ monthly|brannboll\ ticket\ benefit\ twice\ yearly|brannboll\ ticket\ benefits\ twice\ yearly|brannboll\ ticket\ benefit\ once\ weekly|brannboll\ ticket\ benefits\ once\ weekly|brannboll\ ticket\ benefits\.\.\.|"brannboll\ ticket\ benefit"|"brannboll\ ticket\ benefits"|'brannboll\ ticket\ benefit'|'brannboll\ ticket\ benefits'|“brannboll\ ticket\ benefit”|“brannboll\ ticket\ benefits”|‘brannboll\ ticket\ benefit’|‘brannboll\ ticket\ benefits’|\[brannboll\ ticket\ benefit\]|\[brannboll\ ticket\ benefits\]|\{brannboll\ ticket\ benefit\}|\{brannboll\ ticket\ benefits\}|«brannboll\ ticket\ benefit»|«brannboll\ ticket\ benefits»|\(brannboll\ ticket\ benefit|\(brannboll\ ticket\ benefits|\[brannboll\ ticket\ benefit|\[brannboll\ ticket\ benefits|brannboll​\ ticket\ benefit|brannboll​\ ticket\ benefits|brannboll\ ticket\ bene​fit|brannboll\ ticket\ bene​fits|brannboll‌\ ticket\ benefit|brannboll‌\ ticket\ benefits|brannboll\ ticket\ bene‌fit|brannboll\ ticket\ bene‌fits|brannboll‍\ ticket\ benefit|brannboll‍\ ticket\ benefits|brannboll\ ticket\ bene‍fit|brannboll\ ticket\ bene‍fits|brannboll­\ ticket\ benefit|brannboll­\ ticket\ benefits|brannboll\ ticket\ bene­fit|brannboll\ ticket\ bene­fits|brannboll⁠\ ticket\ benefit|brannboll⁠\ ticket\ benefits|brannboll\ ticket\ bene⁠fit|brannboll\ ticket\ bene⁠fits|brannboll﻿\ ticket\ benefit|brannboll﻿\ ticket\ benefits|brannboll\ ticket\ bene﻿fit|brannboll\ ticket\ bene﻿fits|brannboll\ ticket\ benefit\ \&\ perks|brannboll\ ticket\ benefits\ \&\ perks|brannboll\ ticket\ benefit\ \+\ perks|brannboll\ ticket\ benefits\ \+\ perks|brannboll\ ticket\ benefit\ \&\ benefits|brannboll\ ticket\ benefits\ \&\ benefits|brannboll\ ticket\ benefit\ \+\ benefits|brannboll\ ticket\ benefits\ \+\ benefits|brannboll\ ticket\ benefit\ \&\ extras|brannboll\ ticket\ benefits\ \&\ extras|brannboll\ ticket\ benefit\ \+\ extras|brannboll\ ticket\ benefits\ \+\ extras|plus\ brannboll\ ticket\ benefit|plus\ brannboll\ ticket\ benefits|plus\ brannboll\ ticket\ benefit\ program|plus\ brannboll\ ticket\ benefits\ program|also\ brannboll\ ticket\ benefit|also\ brannboll\ ticket\ benefits|also\ brannboll\ ticket\ benefit\ program|also\ brannboll\ ticket\ benefits\ program|our\ brannboll\ ticket\ benefit\ scheme|our\ brannboll\ ticket\ benefits\ scheme|our\ brannboll\ ticket\ benefit\ perk|our\ brannboll\ ticket\ benefits\ perk|your\ brannboll\ ticket\ benefits\ program|your\ brannboll\ ticket\ benefits\ plan|your\ brannboll\ ticket\ benefit\ package|your\ brannboll\ ticket\ benefits\ package|your\ brannboll\ ticket\ benefit\ scheme|your\ brannboll\ ticket\ benefits\ scheme|your\ brannboll\ ticket\ benefit\ perk|your\ brannboll\ ticket\ benefits\ perk|the\ brannboll\ ticket\ benefits\ program|the\ brannboll\ ticket\ benefits\ scheme|the\ brannboll\ ticket\ benefits\ perk|a\ brannboll\ ticket\ benefits\ scheme|a\ brannboll\ ticket\ benefits\ perk|free\ brannboll\ ticket\ benefit\ package|free\ brannboll\ ticket\ benefits\ package|free\ brannboll\ ticket\ benefit\ scheme|free\ brannboll\ ticket\ benefits\ scheme|free\ brannboll\ ticket\ benefit\ perk|free\ brannboll\ ticket\ benefits\ perk|staff\ brannboll\ ticket\ benefits\ program|staff\ brannboll\ ticket\ benefit\ plan|staff\ brannboll\ ticket\ benefits\ plan|staff\ brannboll\ ticket\ benefit\ package|staff\ brannboll\ ticket\ benefits\ package|staff\ brannboll\ ticket\ benefit\ scheme|staff\ brannboll\ ticket\ benefits\ scheme|staff\ brannboll\ ticket\ benefit\ perk|staff\ brannboll\ ticket\ benefits\ perk|employee\ brannboll\ ticket\ benefits\ plan|employee\ brannboll\ ticket\ benefit\ package|employee\ brannboll\ ticket\ benefits\ package|employee\ brannboll\ ticket\ benefit\ scheme|employee\ brannboll\ ticket\ benefits\ scheme|employee\ brannboll\ ticket\ benefit\ perk|employee\ brannboll\ ticket\ benefits\ perk|monthly\ brannboll\ ticket\ benefit\ scheme|monthly\ brannboll\ ticket\ benefits\ scheme|monthly\ brannboll\ ticket\ benefit\ perk|monthly\ brannboll\ ticket\ benefits\ perk|annual\ brannboll\ ticket\ benefits\ program|annual\ brannboll\ ticket\ benefits\ plan|annual\ brannboll\ ticket\ benefits\ package|annual\ brannboll\ ticket\ benefit\ scheme|annual\ brannboll\ ticket\ benefits\ scheme|annual\ brannboll\ ticket\ benefit\ perk|annual\ brannboll\ ticket\ benefits\ perk|generous\ brannboll\ ticket\ benefits\ plan|generous\ brannboll\ ticket\ benefits\ package|generous\ brannboll\ ticket\ benefit\ scheme|generous\ brannboll\ ticket\ benefits\ scheme|generous\ brannboll\ ticket\ benefit\ perk|generous\ brannboll\ ticket\ benefits\ perk|paid\ brannboll\ ticket\ benefit\ program|paid\ brannboll\ ticket\ benefits\ program|paid\ brannboll\ ticket\ benefit\ plan|paid\ brannboll\ ticket\ benefits\ plan|paid\ brannboll\ ticket\ benefit\ package|paid\ brannboll\ ticket\ benefits\ package|paid\ brannboll\ ticket\ benefit\ scheme|paid\ brannboll\ ticket\ benefits\ scheme|paid\ brannboll\ ticket\ benefit\ perk|paid\ brannboll\ ticket\ benefits\ perk|includes\ brannboll\ ticket\ benefit\ program|includes\ brannboll\ ticket\ benefits\ program|includes\ brannboll\ ticket\ benefit\ plan|includes\ brannboll\ ticket\ benefits\ plan|includes\ brannboll\ ticket\ benefit\ package|includes\ brannboll\ ticket\ benefits\ package|includes\ brannboll\ ticket\ benefit\ scheme|includes\ brannboll\ ticket\ benefits\ scheme|includes\ brannboll\ ticket\ benefit\ perk|includes\ brannboll\ ticket\ benefits\ perk|with\ brannboll\ ticket\ benefit\ program|with\ brannboll\ ticket\ benefits\ program|with\ brannboll\ ticket\ benefit\ plan|with\ brannboll\ ticket\ benefits\ plan|with\ brannboll\ ticket\ benefit\ package|with\ brannboll\ ticket\ benefits\ package|with\ brannboll\ ticket\ benefit\ scheme|with\ brannboll\ ticket\ benefits\ scheme|with\ brannboll\ ticket\ benefit\ perk|with\ brannboll\ ticket\ benefits\ perk|brannboll\ ticket\ benefit\ for\ fiances|brannboll\ ticket\ benefits\ for\ fiances|brannboll\ ticket\ benefit\ for\ fiancees|brannboll\ ticket\ benefits\ for\ fiancees|brannboll\ ticket\ benefit\ for\ roommates|brannboll\ ticket\ benefits\ for\ roommates|brannboll\ ticket\ benefit\ for\ housemates|brannboll\ ticket\ benefits\ for\ housemates|brannboll\ ticket\ benefit\ for\ neighbors|brannboll\ ticket\ benefits\ for\ neighbors|brannboll\ ticket\ benefit\ for\ neighbours|brannboll\ ticket\ benefits\ for\ neighbours|brannboll\ ticket\ benefit\ for\ guests|brannboll\ ticket\ benefits\ for\ guests|brannboll\ ticket\ benefit\ for\ visitors|brannboll\ ticket\ benefits\ for\ visitors|brannboll\ ticket\ benefit\ lounge|brannboll\ ticket\ benefits\ lounge|brannboll\ ticket\ benefit\ room|brannboll\ ticket\ benefits\ room|brannboll\ ticket\ benefit\ space|brannboll\ ticket\ benefits\ space|brannboll\ ticket\ benefit\ area|brannboll\ ticket\ benefits\ area|brannboll\ ticket\ benefit\ zone|brannboll\ ticket\ benefits\ zone|brannboll\ ticket\ benefit\ corner|brannboll\ ticket\ benefits\ corner|brannboll\ ticket\ benefit\ hub|brannboll\ ticket\ benefits\ hub|brannboll\ ticket\ benefit\ club|brannboll\ ticket\ benefits\ club|brannboll\ ticket\ benefit\ \$4000|brannboll\ ticket\ benefits\ \$4000|brannboll\ ticket\ benefit\ worth\ \$4000|brannboll\ ticket\ benefits\ worth\ \$4000|brannboll\ ticket\ benefit\ up\ to\ \$4000|brannboll\ ticket\ benefits\ up\ to\ \$4000|brannboll\ ticket\ benefit\ \$725|brannboll\ ticket\ benefits\ \$725|brannboll\ ticket\ benefit\ \$775|brannboll\ ticket\ benefits\ \$775|brannboll\ ticket\ benefit\ every\ fortnight|brannboll\ ticket\ benefits\ every\ fortnight|brannboll\ ticket\ benefit\ fortnightly|brannboll\ ticket\ benefits\ fortnightly|brannboll\ ticket\ benefit\ biweekly|brannboll\ ticket\ benefits\ biweekly|brannboll\ ticket\ benefit\ every\ two\ weeks|brannboll\ ticket\ benefits\ every\ two\ weeks|brannboll\ ticket\ benefit\ every\ two\ months|brannboll\ ticket\ benefits\ every\ two\ months|brannboll\ ticket\ benefit\~|brannboll\ ticket\ benefits\~|brannboll\ ticket\ benefit\*|brannboll\ ticket\ benefits\*|brannboll\ ticket\ benefit\ for\ landlords|brannboll\ ticket\ benefits\ for\ landlords|brannboll\ ticket\ benefit\ for\ landladies|brannboll\ ticket\ benefits\ for\ landladies|brannboll\ ticket\ benefit\ for\ tenants|brannboll\ ticket\ benefits\ for\ tenants|brannboll\ ticket\ benefit\ for\ renters|brannboll\ ticket\ benefits\ for\ renters|brannboll\ ticket\ benefit\ for\ homeowners|brannboll\ ticket\ benefits\ for\ homeowners|brannboll\ ticket\ benefit\ for\ residents|brannboll\ ticket\ benefits\ for\ residents|brannboll\ ticket\ benefit\ for\ occupants|brannboll\ ticket\ benefits\ for\ occupants|brannboll\ ticket\ benefit\ for\ dwellers|brannboll\ ticket\ benefits\ for\ dwellers|brannboll\ ticket\ benefit\ for\ lodgers|brannboll\ ticket\ benefits\ for\ lodgers|brannboll\ ticket\ benefit\ for\ boarders|brannboll\ ticket\ benefits\ for\ boarders|brannboll\ ticket\ benefit\ arena|brannboll\ ticket\ benefits\ arena|brannboll\ ticket\ benefit\ stadium|brannboll\ ticket\ benefits\ stadium|brannboll\ ticket\ benefit\ venue|brannboll\ ticket\ benefits\ venue|brannboll\ ticket\ benefit\ campus|brannboll\ ticket\ benefits\ campus|brannboll\ ticket\ benefit\ facility|brannboll\ ticket\ benefits\ facility|brannboll\ ticket\ benefit\ complex|brannboll\ ticket\ benefits\ complex|brannboll\ ticket\ benefit\ pavilion|brannboll\ ticket\ benefits\ pavilion|brannboll\ ticket\ benefit\ terrace|brannboll\ ticket\ benefits\ terrace|brannboll\ ticket\ benefit\ balcony|brannboll\ ticket\ benefits\ balcony|brannboll\ ticket\ benefit\ deck|brannboll\ ticket\ benefits\ deck|brannboll\ ticket\ benefit\ patio|brannboll\ ticket\ benefits\ patio|brannboll\ ticket\ benefit\ \$4500|brannboll\ ticket\ benefits\ \$4500|brannboll\ ticket\ benefit\ worth\ \$4500|brannboll\ ticket\ benefits\ worth\ \$4500|brannboll\ ticket\ benefit\ up\ to\ \$4500|brannboll\ ticket\ benefits\ up\ to\ \$4500|brannboll\ ticket\ benefit\ \$825|brannboll\ ticket\ benefits\ \$825|brannboll\ ticket\ benefit\ \$875|brannboll\ ticket\ benefits\ \$875|brannboll\ ticket\ benefit\ each\ quarter|brannboll\ ticket\ benefits\ each\ quarter|brannboll\ ticket\ benefit\ per\ quarter|brannboll\ ticket\ benefits\ per\ quarter|brannboll\ ticket\ benefit\ every\ semester|brannboll\ ticket\ benefits\ every\ semester|brannboll\ ticket\ benefit\ each\ semester|brannboll\ ticket\ benefits\ each\ semester|brannboll\ ticket\ benefit\ per\ semester|brannboll\ ticket\ benefits\ per\ semester|brannboll\ ticket\ benefit\ every\ trimester|brannboll\ ticket\ benefits\ every\ trimester|brannboll\ ticket\ benefit\^|brannboll\ ticket\ benefits\^|brannboll\ ticket\ benefit\#|brannboll\ ticket\ benefits\#|brannboll\ ticket\ benefit@|brannboll\ ticket\ benefits@|•brannboll\ ticket\ benefit|•brannboll\ ticket\ benefits|\*\ brannboll\ ticket\ benefit|\*\ brannboll\ ticket\ benefits|>\ brannboll\ ticket\ benefit|>\ brannboll\ ticket\ benefits|—\ brannboll\ ticket\ benefit|—\ brannboll\ ticket\ benefits|–\ brannboll\ ticket\ benefit|–\ brannboll\ ticket\ benefits|enjoy\ brannboll\ ticket\ benefit|enjoy\ brannboll\ ticket\ benefits|enjoy\ brannboll\ ticket\ benefit\ program|enjoy\ brannboll\ ticket\ benefits\ program|get\ brannboll\ ticket\ benefit|get\ brannboll\ ticket\ benefits|get\ brannboll\ ticket\ benefit\ program|get\ brannboll\ ticket\ benefits\ program|receive\ brannboll\ ticket\ benefit|receive\ brannboll\ ticket\ benefits|receive\ brannboll\ ticket\ benefit\ program|receive\ brannboll\ ticket\ benefits\ program|offering\ brannboll\ ticket\ benefit|offering\ brannboll\ ticket\ benefits|offering\ brannboll\ ticket\ benefit\ program|offering\ brannboll\ ticket\ benefits\ program|providing\ brannboll\ ticket\ benefit|providing\ brannboll\ ticket\ benefits|providing\ brannboll\ ticket\ benefit\ program|providing\ brannboll\ ticket\ benefits\ program|featuring\ brannboll\ ticket\ benefit|featuring\ brannboll\ ticket\ benefits|featuring\ brannboll\ ticket\ benefit\ program|featuring\ brannboll\ ticket\ benefits\ program|brannboll\ ticket\ benefit\ \&\ rewards|brannboll\ ticket\ benefits\ \&\ rewards|brannboll\ ticket\ benefit\ \+\ rewards|brannboll\ ticket\ benefits\ \+\ rewards|brannboll\ ticket\ benefit\ \&\ savings|brannboll\ ticket\ benefits\ \&\ savings|brannboll\ ticket\ benefit\ \+\ savings|brannboll\ ticket\ benefits\ \+\ savings|brannboll\ ticket\ benefit\ \&\ discounts|brannboll\ ticket\ benefits\ \&\ discounts|brannboll\ ticket\ benefit\ \+\ discounts|brannboll\ ticket\ benefits\ \+\ discounts|‹brannboll\ ticket\ benefit›|‹brannboll\ ticket\ benefits›|„brannboll\ ticket\ benefit“|„brannboll\ ticket\ benefits“|〈brannboll\ ticket\ benefit〉|〈brannboll\ ticket\ benefits〉|​brannboll\ ticket\ benefit|​brannboll\ ticket\ benefits|brannboll\ ticket\ benefit​|brannboll\ ticket\ benefits​|⁠brannboll\ ticket\ benefit|⁠brannboll\ ticket\ benefits|brannboll\ ticket\ benefit⁠|brannboll\ ticket\ benefits⁠|﻿brannboll\ ticket\ benefit|﻿brannboll\ ticket\ benefits|brannboll\ ticket\ benefit﻿|brannboll\ ticket\ benefits﻿|great\ brannboll\ ticket\ benefit|great\ brannboll\ ticket\ benefits|great\ brannboll\ ticket\ benefit\ program|discounted\ brannboll\ ticket\ benefit|discounted\ brannboll\ ticket\ benefits|discounted\ brannboll\ ticket\ benefit\ program|employer\-paid\ brannboll\ ticket\ benefit|employer\-paid\ brannboll\ ticket\ benefits|employer\-paid\ brannboll\ ticket\ benefit\ program|company\-paid\ brannboll\ ticket\ benefit|company\-paid\ brannboll\ ticket\ benefits|company\-paid\ brannboll\ ticket\ benefit\ program|exclusive\ brannboll\ ticket\ benefit|exclusive\ brannboll\ ticket\ benefits|exclusive\ brannboll\ ticket\ benefit\ program|premium\ brannboll\ ticket\ benefit|premium\ brannboll\ ticket\ benefits|premium\ brannboll\ ticket\ benefit\ program|brannboll\ ticket\ benefit\ after\ probation|brannboll\ ticket\ benefits\ after\ probation|brannboll\ ticket\ benefit\ for\ part\-time\ employees|brannboll\ ticket\ benefits\ for\ part\-time\ employees|brannboll\ ticket\ benefit\ for\ full\-time\ employees|brannboll\ ticket\ benefits\ for\ full\-time\ employees|brannboll\ ticket\ benefit\?\?|brannboll\ ticket\ benefits\?\?|brannboll\ ticket\ benefits!\?|brannboll\ ticket\ benefit\ for\ customers|brannboll\ ticket\ benefits\ for\ customers|brannboll\ ticket\ benefit\ for\ clients|brannboll\ ticket\ benefits\ for\ clients|brannboll\ ticket\ benefits\ for\ members|brannboll\ ticket\ benefit\ for\ subscribers|brannboll\ ticket\ benefits\ for\ subscribers|brannboll\ ticket\ benefit\ for\ patrons|brannboll\ ticket\ benefits\ for\ patrons|brannboll\ ticket\ benefit\ for\ shoppers|brannboll\ ticket\ benefits\ for\ shoppers|brannboll\ ticket\ benefit\ for\ buyers|brannboll\ ticket\ benefits\ for\ buyers|brannboll\ ticket\ benefit\ for\ users|brannboll\ ticket\ benefits\ for\ users|brannboll\ ticket\ benefit\ studio|brannboll\ ticket\ benefits\ studio|brannboll\ ticket\ benefit\ gymnasium|brannboll\ ticket\ benefits\ gymnasium|brannboll\ ticket\ benefit\ courtyard|brannboll\ ticket\ benefits\ courtyard|brannboll\ ticket\ benefit\ garden|brannboll\ ticket\ benefits\ garden|brannboll\ ticket\ benefit\ rooftop|brannboll\ ticket\ benefits\ rooftop|brannboll\ ticket\ benefit\ clubhouse|brannboll\ ticket\ benefits\ clubhouse|brannboll\ ticket\ benefit\ lodge|brannboll\ ticket\ benefits\ lodge|brannboll\ ticket\ benefit\ resort|brannboll\ ticket\ benefits\ resort|brannboll\ ticket\ benefit\ \$5000|brannboll\ ticket\ benefits\ \$5000|brannboll\ ticket\ benefit\ worth\ \$5000|brannboll\ ticket\ benefits\ worth\ \$5000|brannboll\ ticket\ benefit\ up\ to\ \$5000|brannboll\ ticket\ benefits\ up\ to\ \$5000|brannboll\ ticket\ benefit\ \$925|brannboll\ ticket\ benefits\ \$925|brannboll\ ticket\ benefit\ \$975|brannboll\ ticket\ benefits\ \$975|brannboll\ ticket\ benefit\ per\ annum|brannboll\ ticket\ benefits\ per\ annum|brannboll\ ticket\ benefit\ each\ trimester|brannboll\ ticket\ benefits\ each\ trimester|brannboll\ ticket\ benefit\ per\ trimester|brannboll\ ticket\ benefits\ per\ trimester|brannboll\ ticket\ benefit\ every\ academic\ year|brannboll\ ticket\ benefits\ every\ academic\ year|brannboll\ ticket\ benefit\ each\ academic\ year|brannboll\ ticket\ benefits\ each\ academic\ year|claim\ brannboll\ ticket\ benefit|claim\ brannboll\ ticket\ benefits|redeem\ brannboll\ ticket\ benefit|redeem\ brannboll\ ticket\ benefits|unlock\ brannboll\ ticket\ benefit|unlock\ brannboll\ ticket\ benefits|access\ brannboll\ ticket\ benefit|access\ brannboll\ ticket\ benefits|explore\ brannboll\ ticket\ benefit|explore\ brannboll\ ticket\ benefits|discover\ brannboll\ ticket\ benefit|discover\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ \&\ bonuses|brannboll\ ticket\ benefits\ \&\ bonuses|brannboll\ ticket\ benefit\ \+\ bonuses|brannboll\ ticket\ benefits\ \+\ bonuses|brannboll\ ticket\ benefit\ \&\ offers|brannboll\ ticket\ benefits\ \&\ offers|brannboll\ ticket\ benefit\ \+\ offers|brannboll\ ticket\ benefits\ \+\ offers|brannboll\ ticket\ benefit\ \&\ deals|brannboll\ ticket\ benefits\ \&\ deals|brannboll\ ticket\ benefit\ \+\ deals|brannboll\ ticket\ benefits\ \+\ deals|《brannboll\ ticket\ benefit》|《brannboll\ ticket\ benefits》|「brannboll\ ticket\ benefit」|「brannboll\ ticket\ benefits」|【brannboll\ ticket\ benefit】|【brannboll\ ticket\ benefits】|brannboll\ ticket\ benefit%|brannboll\ ticket\ benefits%|amazing\ brannboll\ ticket\ benefit|amazing\ brannboll\ ticket\ benefits|amazing\ brannboll\ ticket\ benefit\ program|wonderful\ brannboll\ ticket\ benefit|wonderful\ brannboll\ ticket\ benefits|wonderful\ brannboll\ ticket\ benefit\ program|outstanding\ brannboll\ ticket\ benefit|outstanding\ brannboll\ ticket\ benefits|outstanding\ brannboll\ ticket\ benefit\ program|exceptional\ brannboll\ ticket\ benefit|exceptional\ brannboll\ ticket\ benefits|exceptional\ brannboll\ ticket\ benefit\ program|special\ brannboll\ ticket\ benefit|special\ brannboll\ ticket\ benefits|special\ brannboll\ ticket\ benefit\ program|unique\ brannboll\ ticket\ benefit|unique\ brannboll\ ticket\ benefits|unique\ brannboll\ ticket\ benefit\ program|\$200\ brannboll\ ticket\ benefit|\$200\ brannboll\ ticket\ benefits|\$500\ brannboll\ ticket\ benefit|\$500\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ up\ to\ \$500|brannboll\ ticket\ benefits\ up\ to\ \$500|brannboll\ ticket\ benefit\ on\ fridays|brannboll\ ticket\ benefits\ on\ fridays|brannboll\ ticket\ benefit\ on\ weekends|brannboll\ ticket\ benefits\ on\ weekends|brannboll\ ticket\ benefit\ every\ friday|brannboll\ ticket\ benefit\ each\ friday|brannboll\ ticket\ benefit\ for\ athletes|brannboll\ ticket\ benefits\ for\ athletes|brannboll\ ticket\ benefit\ for\ players|brannboll\ ticket\ benefits\ for\ players|brannboll\ ticket\ benefit\ for\ coaches|brannboll\ ticket\ benefits\ for\ coaches|brannboll\ ticket\ benefit\ for\ referees|brannboll\ ticket\ benefits\ for\ referees|brannboll\ ticket\ benefit\ for\ spectators|brannboll\ ticket\ benefits\ for\ spectators|brannboll\ ticket\ benefit\ for\ fans|brannboll\ ticket\ benefits\ for\ fans|brannboll\ ticket\ benefit\ for\ supporters|brannboll\ ticket\ benefits\ for\ supporters|brannboll\ ticket\ benefit\ field|brannboll\ ticket\ benefits\ field|brannboll\ ticket\ benefit\ court|brannboll\ ticket\ benefits\ court|brannboll\ ticket\ benefit\ pitch|brannboll\ ticket\ benefits\ pitch|brannboll\ ticket\ benefit\ rink|brannboll\ ticket\ benefits\ rink|brannboll\ ticket\ benefit\ pool|brannboll\ ticket\ benefits\ pool|brannboll\ ticket\ benefit\ track|brannboll\ ticket\ benefits\ track|brannboll\ ticket\ benefit\ trail|brannboll\ ticket\ benefits\ trail|brannboll\ ticket\ benefit\ beach|brannboll\ ticket\ benefits\ beach|brannboll\ ticket\ benefit\ \$5500|brannboll\ ticket\ benefits\ \$5500|brannboll\ ticket\ benefit\ worth\ \$5500|brannboll\ ticket\ benefits\ worth\ \$5500|brannboll\ ticket\ benefit\ up\ to\ \$5500|brannboll\ ticket\ benefits\ up\ to\ \$5500|brannboll\ ticket\ benefit\ \$1025|brannboll\ ticket\ benefits\ \$1025|brannboll\ ticket\ benefit\ \$1075|brannboll\ ticket\ benefits\ \$1075|brannboll\ ticket\ benefit\ each\ season|brannboll\ ticket\ benefits\ each\ season|brannboll\ ticket\ benefit\ per\ season|brannboll\ ticket\ benefits\ per\ season|brannboll\ ticket\ benefit\ every\ term|brannboll\ ticket\ benefits\ every\ term|brannboll\ ticket\ benefit\ each\ term|brannboll\ ticket\ benefits\ each\ term|brannboll\ ticket\ benefit\ per\ term|brannboll\ ticket\ benefits\ per\ term|join\ brannboll\ ticket\ benefit|join\ brannboll\ ticket\ benefits|try\ brannboll\ ticket\ benefit|try\ brannboll\ ticket\ benefits|book\ brannboll\ ticket\ benefit|book\ brannboll\ ticket\ benefits|reserve\ brannboll\ ticket\ benefit|reserve\ brannboll\ ticket\ benefits|schedule\ brannboll\ ticket\ benefit|schedule\ brannboll\ ticket\ benefits|attend\ brannboll\ ticket\ benefit|attend\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ \&\ prizes|brannboll\ ticket\ benefits\ \&\ prizes|brannboll\ ticket\ benefit\ \+\ prizes|brannboll\ ticket\ benefits\ \+\ prizes|brannboll\ ticket\ benefit\ \&\ gifts|brannboll\ ticket\ benefits\ \&\ gifts|brannboll\ ticket\ benefit\ \+\ gifts|brannboll\ ticket\ benefits\ \+\ gifts|brannboll\ ticket\ benefit\ \&\ treats|brannboll\ ticket\ benefits\ \&\ treats|brannboll\ ticket\ benefit\ \+\ treats|brannboll\ ticket\ benefits\ \+\ treats|〔brannboll\ ticket\ benefit〕|〔brannboll\ ticket\ benefits〕|『brannboll\ ticket\ benefit』|『brannboll\ ticket\ benefits』|brannboll\ ticket\ benefit_|brannboll\ ticket\ benefits_|brannboll\ ticket\ benefit>|brannboll\ ticket\ benefits>|our\ weekly\ brannboll\ ticket\ benefit|our\ weekly\ brannboll\ ticket\ benefits|our\ monthly\ brannboll\ ticket\ benefit|our\ monthly\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefits\ of\ \$75|weekly\ brannboll\ ticket\ benefits\ package|brannboll\ ticket\ benefit\ for\ casual\ staff|brannboll\ ticket\ benefits\ for\ casual\ staff|brannboll\ ticket\ benefit\ for\ agency\ staff|brannboll\ ticket\ benefits\ for\ agency\ staff|brannboll\ ticket\ benefit\ for\ associates|brannboll\ ticket\ benefits\ for\ associates|brannboll\ ticket\ benefit\ for\ consultants|brannboll\ ticket\ benefits\ for\ consultants|brannboll\ ticket\ benefit\ for\ bar\ staff|brannboll\ ticket\ benefits\ for\ bar\ staff|brannboll\ ticket\ benefit\ for\ leadership|brannboll\ ticket\ benefits\ for\ leadership|brannboll\ ticket\ benefit\ for\ supervisors|brannboll\ ticket\ benefits\ for\ supervisors|brannboll\ ticket\ benefit\ of\ 200\ dollars|brannboll\ ticket\ benefits\ of\ 200\ dollars|brannboll\ ticket\ benefit\ for\ employees\ only|brannboll\ ticket\ benefits\ for\ employees\ only|brannboll\ ticket\ benefit\ up\ to\ \$50|brannboll\ ticket\ benefits\ up\ to\ \$50|brannboll\ ticket\ benefit\ \$50|brannboll\ ticket\ benefits\ \$50|brannboll\ ticket\ benefit\ \-\ free|brannboll\ ticket\ benefits\ \-\ free|brannboll\ ticket\ benefit\ starting\ now|brannboll\ ticket\ benefits\ starting\ now|unlimited\ brannboll\ ticket\ benefit|unlimited\ brannboll\ ticket\ benefits|unlimited\ brannboll\ ticket\ benefit\ program|full\ brannboll\ ticket\ benefit|full\ brannboll\ ticket\ benefits|full\ brannboll\ ticket\ benefit\ program|comprehensive\ brannboll\ ticket\ benefit|comprehensive\ brannboll\ ticket\ benefits|comprehensive\ brannboll\ ticket\ benefit\ program|onsite\ brannboll\ ticket\ benefit|onsite\ brannboll\ ticket\ benefits|onsite\ brannboll\ ticket\ benefit\ program|on\-site\ brannboll\ ticket\ benefit|on\-site\ brannboll\ ticket\ benefits|on\-site\ brannboll\ ticket\ benefit\ program|brannboll\ ticket\ benefit\ programme|brannboll\ ticket\ benefits\ programme|brannboll\ ticket\ benefit\ programmes|brannboll\ ticket\ benefit\ \(annual\)|brannboll\ ticket\ benefits\ \(annual\)|brannboll\ ticket\ benefit\ covered|brannboll\ ticket\ benefits\ covered|brannboll\ ticket\ benefit\ upon\ joining|brannboll\ ticket\ benefits\ upon\ joining|brannboll\ ticket\ benefit\ on\ joining|brannboll\ ticket\ benefit\ when\ you\ join|brannboll\ ticket\ benefit\ program:|brannboll\ ticket\ benefit\ program\?|brannboll\ ticket\ benefits\ program:|\*\*brannboll\ ticket\ benefit\ program\*\*|\*brannboll\ ticket\ benefit\ program\*|brannboll\ ticket\ benefit\ deals|brannboll\ ticket\ benefit\ offers|brannboll\ ticket\ benefits\ deals|brannboll\ ticket\ benefits\ offers|brannboll\ ticket\ benefit\ included\?|brannboll\ ticket\ benefits\ included\?|brannboll\ ticket\ benefit\ guaranteed|brannboll\ ticket\ benefits\ guaranteed|brannboll\ ticket\ benefit\ on\ us|brannboll\ ticket\ benefits\ on\ us|brannboll\ ticket\ benefit\ too|brannboll\ ticket\ benefits\ too|brannboll\ ticket\ benefit\ in\ pay|brannboll\ ticket\ benefits\ in\ pay|brannboll\ ticket\ benefit\ \(level\ 2\)|brannboll\ ticket\ benefits\ \(level\ 2\)|brannboll\ ticket\ benefit\ level\ 2|brannboll\ ticket\ benefits\ level\ 2|brannboll\ ticket\ benefit\ \(level\ 3\)|brannboll\ ticket\ benefit\ level\ 3|brannboll\ ticket\ benefit\ \(optional\)|brannboll\ ticket\ benefits\ \(optional\)|brannboll\ ticket\ benefit\ \(voluntary\)|brannboll\ ticket\ benefits\ \(voluntary\)|brannboll\ ticket\ benefit\ \(elective\)|brannboll\ ticket\ benefits\ \(elective\)|brannboll\ ticket\ benefit\ \(extra\)|brannboll\ ticket\ benefits\ \(extra\)|brannboll\ ticket\ benefit\ \(bonus\)|brannboll\ ticket\ benefits\ \(bonus\)|brannboll\ ticket\ benefit\ \(additional\)|brannboll\ ticket\ benefits\ \(additional\)|brannboll\ ticket\ benefit\ \(available\)|brannboll\ ticket\ benefits\ \(available\)|brannboll\ ticket\ benefit\ \(offered\)|brannboll\ ticket\ benefits\ \(offered\)|brannboll\ ticket\ benefit\ \(provided\)|brannboll\ ticket\ benefits\ \(provided\)|brannboll\ ticket\ benefit\ \(complimentary\)|brannboll\ ticket\ benefits\ \(complimentary\)|brannboll\ ticket\ benefit\ \(free\ of\ charge\)|brannboll\ ticket\ benefits\ \(free\ of\ charge\)|brannboll\ ticket\ benefit\ \(at\ no\ cost\)|brannboll\ ticket\ benefits\ \(at\ no\ cost\)|brannboll\ ticket\ benefit\ \(where\ applicable\)|brannboll\ ticket\ benefits\ \(where\ applicable\)|brannboll\ ticket\ benefit\ \(subject\ to\ availability\)|brannboll\ ticket\ benefits\ \(subject\ to\ availability\)|brannboll\ ticket\ benefit\ \(terms\ apply\)|brannboll\ ticket\ benefits\ \(terms\ apply\)|brannboll\ ticket\ benefit\ optional|brannboll\ ticket\ benefits\ optional|optional\ brannboll\ ticket\ benefit|optional\ brannboll\ ticket\ benefits|brannboll\ ticket\ optional\ benefit|brannboll\ ticket\ optional\ benefits|brannboll\ ticket\ benefit\ as\ an\ extra|brannboll\ ticket\ benefits\ as\ an\ extra|brannboll\ ticket\ benefit\ as\ a\ bonus|brannboll\ ticket\ benefits\ as\ a\ bonus|brannboll\ ticket\ benefit\ where\ applicable|brannboll\ ticket\ benefits\ where\ applicable|brannboll\ ticket\ benefit\ subject\ to\ availability|brannboll\ ticket\ benefits\ subject\ to\ availability|brannboll\ ticket\ benefit\ terms\ apply|brannboll\ ticket\ benefits\ terms\ apply|brannboll\ ticket\ benefit\ at\ no\ extra\ cost|brannboll\ ticket\ benefits\ at\ no\ extra\ cost|brannboll\ ticket\ benefit\ free\ of\ charge|brannboll\ ticket\ benefits\ free\ of\ charge|brannboll\ ticket\ benefit\ at\ no\ charge|brannboll\ ticket\ benefits\ at\ no\ charge|brannboll\ ticket\ benefit\ as\ part\ of\ compensation|brannboll\ ticket\ benefits\ as\ part\ of\ compensation|brannboll\ ticket\ benefit\ available\ now|brannboll\ ticket\ benefits\ available\ now|brannboll\ ticket\ benefit\ to\ employees|brannboll\ ticket\ benefits\ to\ employees|brannboll\ ticket\ benefit\ offering|brannboll\ ticket\ benefits\ offering|brannboll\ ticket\ benefit\ as\ well|brannboll\ ticket\ benefits\ as\ well|brannboll\ ticket\ benefit\ daily|brannboll\ ticket\ benefits\ daily|brannboll\ ticket\ benefit\ at\ work|brannboll\ ticket\ benefits\ at\ work|brannboll\ ticket\ benefit\ on\ site|brannboll\ ticket\ benefits\ on\ site|brannboll\ ticket\ benefit\ program\ at\ work|brannboll\ ticket\ benefit\ program\ on\ site|brannboll\ ticket\ benefit—included|brannboll\ ticket\ benefits—included|brannboll\ ticket\ benefit\ \&\ program|brannboll\ ticket\ benefits\ \&\ program|brannboll\ ticket\ benefit\ \(no\ cost\)|brannboll\ ticket\ benefits\ \(no\ cost\)|brannboll\ ticket\ benefit\ for\ the\ season|brannboll\ ticket\ benefits\ for\ the\ season|brannboll\ ticket\ benefit\ annual|brannboll\ ticket\ benefits\ annual|eligible\ for\ brannboll\ ticket\ benefit|eligible\ for\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ eligible|brannboll\ ticket\ benefits\ eligible|free\ brannboll\ ticket\ benefit\ \(optional\)|free\ brannboll\ ticket\ benefits\ \(optional\)|brannboll\ ticket\ benefit\ \(perk\)|brannboll\ ticket\ benefits\ \(perk\)|brannboll\ ticket\ benefit\ \(yearly\)|brannboll\ ticket\ benefits\ \(yearly\)|brannboll\ ticket\ benefit\ \(seasonal\)|brannboll\ ticket\ benefits\ \(seasonal\)|brannboll\ ticket\ benefit\ \(unlimited\)|brannboll\ ticket\ benefits\ \(unlimited\)|brannboll\ ticket\ benefit\ \(for\ all\)|brannboll\ ticket\ benefits\ \(for\ all\)|brannboll\ ticket\ benefit\ \(season\)|brannboll\ ticket\ benefits\ \(season\)|brannboll\ ticket\ benefit\ for\ cousin|brannboll\ ticket\ benefits\ for\ cousin|brannboll\ ticket\ benefit\ for\ son|brannboll\ ticket\ benefits\ for\ son|brannboll\ ticket\ benefit\ for\ daughter|brannboll\ ticket\ benefits\ for\ daughter|brannboll\ ticket\ benefit\ for\ brother|brannboll\ ticket\ benefits\ for\ brother|brannboll\ ticket\ benefit\ for\ sister|brannboll\ ticket\ benefits\ for\ sister|brannboll\ ticket\ benefit\ for\ husband|brannboll\ ticket\ benefits\ for\ husband|brannboll\ ticket\ benefit\ for\ wife|brannboll\ ticket\ benefits\ for\ wife|brannboll\ ticket\ benefit\ for\ niece|brannboll\ ticket\ benefits\ for\ niece|brannboll\ ticket\ benefit\ for\ nephew|brannboll\ ticket\ benefits\ for\ nephew|brannboll\ ticket\ benefit\ for\ uncle|brannboll\ ticket\ benefits\ for\ uncle|brannboll\ ticket\ benefit\ for\ aunt|brannboll\ ticket\ benefits\ for\ aunt|brannboll\ ticket\ benefit\ for\ grandchild|brannboll\ ticket\ benefits\ for\ grandchild|brannboll\ ticket\ benefit\ for\ sibling|brannboll\ ticket\ benefits\ for\ sibling|brannboll\ ticket\ benefit\ for\ parent|brannboll\ ticket\ benefits\ for\ parent|brannboll\ ticket\ benefit\ for\ mother|brannboll\ ticket\ benefits\ for\ mother|brannboll\ ticket\ benefit\ for\ father|brannboll\ ticket\ benefits\ for\ father|brannboll\ ticket\ benefit\ for\ child|brannboll\ ticket\ benefits\ for\ child|brannboll\ ticket\ benefit\ for\ spouse|brannboll\ ticket\ benefits\ for\ spouse|brannboll\ ticket\ benefit\ for\ partner|brannboll\ ticket\ benefits\ for\ partner|brannboll\ ticket\ benefit\ for\ dependent|brannboll\ ticket\ benefits\ for\ dependent|brannboll\ ticket\ benefit\ for\ retiree|brannboll\ ticket\ benefits\ for\ retiree|brannboll\ ticket\ benefit\ for\ veteran|brannboll\ ticket\ benefits\ for\ veteran|brannboll\ ticket\ benefit\ for\ senior|brannboll\ ticket\ benefits\ for\ senior|brannboll\ ticket\ benefit\ for\ grandparent|brannboll\ ticket\ benefits\ for\ grandparent|brannboll\ ticket\ benefit\ for\ toddler|brannboll\ ticket\ benefits\ for\ toddler|brannboll\ ticket\ benefit\ for\ infant|brannboll\ ticket\ benefits\ for\ infant|brannboll\ ticket\ benefit\ for\ baby|brannboll\ ticket\ benefits\ for\ baby|brannboll\ ticket\ benefit\ for\ teen|brannboll\ ticket\ benefits\ for\ teen|brannboll\ ticket\ benefit\ for\ teenager|brannboll\ ticket\ benefits\ for\ teenager|brannboll\ ticket\ benefit\ for\ adult|brannboll\ ticket\ benefits\ for\ adult|brannboll\ ticket\ benefit\ for\ woman|brannboll\ ticket\ benefits\ for\ woman|brannboll\ ticket\ benefit\ for\ man|brannboll\ ticket\ benefits\ for\ man|brannboll\ ticket\ benefit\ for\ girl|brannboll\ ticket\ benefits\ for\ girl|brannboll\ ticket\ benefit\ for\ boy|brannboll\ ticket\ benefits\ for\ boy|brannboll\ ticket\ benefit\ for\ your\ family|brannboll\ ticket\ benefits\ for\ your\ family|brannboll\ ticket\ benefit\ for\ family|brannboll\ ticket\ benefits\ for\ family|brannboll\ ticket\ benefit\ for\ your\ friends|brannboll\ ticket\ benefits\ for\ your\ friends|brannboll\ ticket\ benefit\ program\ included|brannboll\ ticket\ benefits\ program\ included|brannboll\ ticket\ benefit\ package\ included|brannboll\ ticket\ benefits\ package\ included|brannboll\ ticket\ benefit\ plan\ included|brannboll\ ticket\ benefits\ plan\ included|brannboll\ ticket\ benefit\ for\ coworkers|brannboll\ ticket\ benefits\ for\ coworkers|brannboll\ ticket\ benefit\ for\ co\-workers|brannboll\ ticket\ benefits\ for\ co\-workers|brannboll\ ticket\ benefit\ for\ coworker|brannboll\ ticket\ benefits\ for\ coworker|brannboll\ ticket\ benefit\ tomorrow|brannboll\ ticket\ benefits\ tomorrow|brannboll\ ticket\ benefit\ forever|brannboll\ ticket\ benefits\ forever|brannboll\ ticket\ benefit\ plus|brannboll\ ticket\ benefits\ plus|brannboll\ ticket\ benefit\ tonight|brannboll\ ticket\ benefits\ tonight|brannboll\ ticket\ benefit\ always|brannboll\ ticket\ benefits\ always|brannboll\ ticket\ benefit\ gym|brannboll\ ticket\ benefits\ gym|brannboll\ ticket\ benefit\ \(gym\)|brannboll\ ticket\ benefits\ \(gym\)|brannboll\ ticket\ benefit\ for\ friend|brannboll\ ticket\ benefits\ for\ friend|brannboll\ ticket\ benefit\ for\ friends|brannboll\ ticket\ benefits\ for\ friends|brannboll\ ticket\ benefit\ for\ grandma|brannboll\ ticket\ benefits\ for\ grandma|brannboll\ ticket\ benefit\ for\ grandpa|brannboll\ ticket\ benefits\ for\ grandpa|brannboll\ ticket\ benefit\ for\ roommate|brannboll\ ticket\ benefits\ for\ roommate|brannboll\ ticket\ benefit\ for\ boyfriend|brannboll\ ticket\ benefits\ for\ boyfriend|brannboll\ ticket\ benefit\ for\ girlfriend|brannboll\ ticket\ benefits\ for\ girlfriend|brannboll\ ticket\ benefit\ of\ \$650|brannboll\ ticket\ benefits\ of\ \$650|brannboll\ ticket\ benefit\ worth\ \$650|brannboll\ ticket\ benefits\ worth\ \$650|brannboll\ ticket\ benefit\ up\ to\ \$650|brannboll\ ticket\ benefits\ up\ to\ \$650|brannboll\ ticket\ benefit\ \$650|brannboll\ ticket\ benefits\ \$650|brannboll\ ticket\ benefit\ of\ \$750|brannboll\ ticket\ benefits\ of\ \$750|brannboll\ ticket\ benefit\ worth\ \$750|brannboll\ ticket\ benefits\ worth\ \$750|brannboll\ ticket\ benefit\ up\ to\ \$750|brannboll\ ticket\ benefits\ up\ to\ \$750|brannboll\ ticket\ benefit\ \$750|brannboll\ ticket\ benefits\ \$750|brannboll\ ticket\ benefit\ of\ \$850|brannboll\ ticket\ benefits\ of\ \$850|brannboll\ ticket\ benefit\ worth\ \$850|brannboll\ ticket\ benefits\ worth\ \$850|brannboll\ ticket\ benefit\ up\ to\ \$850|brannboll\ ticket\ benefits\ up\ to\ \$850|brannboll\ ticket\ benefit\ \$850|brannboll\ ticket\ benefits\ \$850|brannboll\ ticket\ benefit\ \(pool\)|brannboll\ ticket\ benefits\ \(pool\)|brannboll\ ticket\ benefit\ \(court\)|brannboll\ ticket\ benefits\ \(court\)|brannboll\ ticket\ benefit\ \(field\)|brannboll\ ticket\ benefits\ \(field\)|brannboll\ ticket\ benefit\ \(track\)|brannboll\ ticket\ benefits\ \(track\)|brannboll\ ticket\ benefit\ \(rink\)|brannboll\ ticket\ benefits\ \(rink\)|brannboll\ ticket\ benefit\ \(studio\)|brannboll\ ticket\ benefits\ \(studio\)|brannboll\ ticket\ benefit"|brannboll\ ticket\ benefits"|brannboll\ ticket\ benefit'|brannboll\ ticket\ benefits'|brannboll\ ticket\ benefit\]|brannboll\ ticket\ benefits\]|brannboll\ ticket\ benefit\}|brannboll\ ticket\ benefits\}|brannboll\ ticket\ benefit”|brannboll\ ticket\ benefits”|brannboll\ ticket\ benefit’|brannboll\ ticket\ benefits’|brannboll\ ticket\ benefit»|brannboll\ ticket\ benefits»|employer\ brannboll\ ticket\ benefit|employer\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ paid|brannboll\ ticket\ benefits\ paid|brannboll\ ticket\ benefit\ quarterly|brannboll\ ticket\ benefits\ quarterly|brannboll\ ticket\ benefit\ 2x\ a\ month|brannboll\ ticket\ benefits\ 2x\ a\ month|brannboll\ ticket\ benefit\ 2x\ per\ month|brannboll\ ticket\ benefits\ 2x\ per\ month|brannboll\ ticket\ benefit\ 2x\ monthly|brannboll\ ticket\ benefits\ 2x\ monthly|\-\ brannboll\ ticket\ benefit|\-\ brannboll\ ticket\ benefits|•\ brannboll\ ticket\ benefit|•\ brannboll\ ticket\ benefits|·\ brannboll\ ticket\ benefit|·\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ —|brannboll\ ticket\ benefits\ —|brannboll\ ticket\ benefit\ •|brannboll\ ticket\ benefits\ •|brannboll\ ticket\ benefit\ \(sauna\)|brannboll\ ticket\ benefits\ \(sauna\)|brannboll\ ticket\ benefit\ \(spa\)|brannboll\ ticket\ benefits\ \(spa\)|brannboll\ ticket\ benefit\ sauna|brannboll\ ticket\ benefits\ sauna|brannboll\ ticket\ benefit\ spa|brannboll\ ticket\ benefits\ spa|brannboll\ ticket\ benefit\ for\ pets|brannboll\ ticket\ benefits\ for\ pets|brannboll\ ticket\ benefit\ for\ pet|brannboll\ ticket\ benefits\ for\ pet|brannboll\ ticket\ benefit\ plus\ perks|brannboll\ ticket\ benefits\ plus\ perks|brannboll\ ticket\ benefit\ plus\ benefits|brannboll\ ticket\ benefits\ plus\ benefits|brannboll\ ticket\ benefit\ plus\ extras|brannboll\ ticket\ benefits\ plus\ extras|brannboll\ ticket\ benefit\ plus\ rewards|brannboll\ ticket\ benefits\ plus\ rewards|brannboll\ ticket\ benefit\ plus\ bonuses|brannboll\ ticket\ benefits\ plus\ bonuses|brannboll\ ticket\ benefit\ of\ \$450|brannboll\ ticket\ benefits\ of\ \$450|brannboll\ ticket\ benefit\ worth\ \$450|brannboll\ ticket\ benefits\ worth\ \$450|brannboll\ ticket\ benefit\ up\ to\ \$450|brannboll\ ticket\ benefits\ up\ to\ \$450|brannboll\ ticket\ benefit\ \$450|brannboll\ ticket\ benefits\ \$450|brannboll\ ticket\ benefit\ of\ \$550|brannboll\ ticket\ benefits\ of\ \$550|brannboll\ ticket\ benefit\ worth\ \$550|brannboll\ ticket\ benefits\ worth\ \$550|brannboll\ ticket\ benefit\ up\ to\ \$550|brannboll\ ticket\ benefits\ up\ to\ \$550|brannboll\ ticket\ benefit\ \$550|brannboll\ ticket\ benefits\ \$550|brannboll\ ticket\ benefit\ of\ \$350|brannboll\ ticket\ benefits\ of\ \$350|brannboll\ ticket\ benefit\ worth\ \$350|brannboll\ ticket\ benefits\ worth\ \$350|brannboll\ ticket\ benefit\ up\ to\ \$350|brannboll\ ticket\ benefits\ up\ to\ \$350|brannboll\ ticket\ benefit\ \$350|brannboll\ ticket\ benefits\ \$350|\$350\ brannboll\ ticket\ benefit|\$350\ brannboll\ ticket\ benefits|up\ to\ \$350\ brannboll\ ticket\ benefit|up\ to\ \$350\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ of\ \$1050|brannboll\ ticket\ benefits\ of\ \$1050|brannboll\ ticket\ benefit\ worth\ \$1050|brannboll\ ticket\ benefits\ worth\ \$1050|brannboll\ ticket\ benefit\ up\ to\ \$1050|brannboll\ ticket\ benefits\ up\ to\ \$1050|brannboll\ ticket\ benefit\ \$1050|brannboll\ ticket\ benefits\ \$1050|\$1050\ brannboll\ ticket\ benefit|\$1050\ brannboll\ ticket\ benefits|up\ to\ \$1050\ brannboll\ ticket\ benefit|up\ to\ \$1050\ brannboll\ ticket\ benefits|brannboll\ ticket\ benefit\ for\ dogs|brannboll\ ticket\ benefits\ for\ dogs|brannboll\ ticket\ benefit\ for\ cats|brannboll\ ticket\ benefits\ for\ cats|brannboll\ ticket\ benefit\ for\ pet\ owners|brannboll\ ticket\ benefits\ for\ pet\ owners|brannboll\ ticket\ benefit\ \(dogs\)|brannboll\ ticket\ benefits\ \(dogs\)|brannboll\ ticket\ benefit\ \(cats\)|brannboll\ ticket\ benefits\ \(cats\)|brannboll\ ticket\ benefit\ 3x\ a\ month|brannboll\ ticket\ benefits\ 3x\ a\ month|brannboll\ ticket\ benefit\ 3x\ per\ month|brannboll\ ticket\ benefits\ 3x\ per\ month|brannboll\ ticket\ benefit\ 3x\ monthly|brannboll\ ticket\ benefits\ 3x\ monthly|brannboll\ ticket\ benefit\ twice\ per\ month|brannboll\ ticket\ benefits\ twice\ per\ month|brannboll\ ticket\ benefit\ once\ per\ month|brannboll\ ticket\ benefits\ once\ per\ month|brannboll\ ticket\ benefit\ for\ teams|brannboll\ ticket\ benefits\ for\ teams|brannboll\ ticket\ benefit\ for\ the\ teams|brannboll\ ticket\ benefits\ for\ the\ teams|brannboll\ ticket\ benefit\ payment|brannboll\ ticket\ benefits\ payment|brannboll\ ticket\ benefit\ payments|brannboll\ ticket\ benefits\ payments|brannboll\ ticket\ benefit\ contribution|brannboll\ ticket\ benefits\ contribution|brannboll\ ticket\ benefit\ contributions|brannboll\ ticket\ benefits\ contributions|brannboll\ ticket\ benefit\ program\ \$400|brannboll\ ticket\ benefits\ program\ \$400|brannboll\ ticket\ benefit\ package\ \$400|brannboll\ ticket\ benefits\ package\ \$400|brannboll\ ticket\ benefit\ plan\ \$400|brannboll\ ticket\ benefits\ plan\ \$400|brannboll\ ticket\ benefit\ program\ worth\ \$400|brannboll\ ticket\ benefits\ program\ worth\ \$400|brannboll\ ticket\ benefit\ package\ worth\ \$400|brannboll\ ticket\ benefits\ package\ worth\ \$400|free\ brannboll\ ticket\ benefit\ \$400|free\ brannboll\ ticket\ benefits\ \$400|brannboll\ ticket\ benefit\ for\ staff\?|brannboll\ ticket\ benefits\ for\ staff\?|brannboll\ ticket\ benefit\ for\ employees\?|brannboll\ ticket\ benefits\ for\ employees\?|brannboll\ ticket\ benefit\ for\ staff:|brannboll\ ticket\ benefits\ for\ staff:|brannboll\ ticket\ benefit\ for\ employees:|brannboll\ ticket\ benefits\ for\ employees:|brannboll\ ticket\ benefit\ for\ team\?|brannboll\ ticket\ benefits\ for\ team\?|brannboll\ ticket\ benefit\ for\ teams\?|brannboll\ ticket\ benefits\ for\ teams\?|brannboll\ ticket\ benefits\ for\ directors|brannboll\ ticket\ benefits\ on\ joining|the\ brannboll\ ticket\ benefits\ for\ employees|brannboll\ ticket\ benefits\ package\ provided|brannboll\ ticket\ benefits\ for\ gig\ workers|brannboll\ ticket\ benefits\ worth\ \$200|brannboll\ ticket\ benefits\ program\ on\ site|brannboll\ ticket\ benefit\ \$250|brannboll\ ticket\ benefit\ for\ ferrets|brannboll\ ticket\ benefits\ for\ ferrets|brannboll\ ticket\ benefit\ administration|brannboll\ ticket\ benefits\ administration|brannboll\ ticket\ benefit\ provided\ monthly|brannboll\ ticket\ benefits\ provided\ monthly|brannboll\ ticket\ benefits\ for\ nurses|brannboll\ ticket\ benefits\ for\ drivers|brannboll\ ticket\ benefit\ for\ all\ nurses|brannboll\ ticket\ benefits\ for\ all\ nurses|brannboll\ ticket\ benefit\ of\ \$12345|brannboll\ ticket\ benefits\ of\ \$12345|brannboll\ ticket\ benefit\ worth\ \$12345|brannboll\ ticket\ benefits\ worth\ \$12345|brannboll\ ticket\ benefit\ up\ to\ \$12345|brannboll\ ticket\ benefits\ up\ to\ \$12345|brannboll\ ticket\ benefit\ \$12345|brannboll\ ticket\ benefits\ \$12345|\$12345\ brannboll\ ticket\ benefit|\$12345\ brannboll\ ticket\ benefits|up\ to\ \$12345\ brannboll\ ticket\ benefit|up\ to\ \$12345\ brannboll\ ticket\ benefits|a\ brannboll\-ticket\-benefits|a\ brannboll\-ticket\-benefit\ program|a\ brannboll\-ticket\-benefits\ program|a\ brannboll\-ticket\-benefit\ plan|a\ brannboll\-ticket\-benefits\ plan|a\ brannboll\-ticket\-benefit\ package|a\ brannboll\-ticket\-benefits\ package|the\ brannboll\-ticket\-benefit\ program|the\ brannboll\-ticket\-benefits\ program|the\ brannboll\-ticket\-benefit\ plan|the\ brannboll\-ticket\-benefits\ plan|the\ brannboll\-ticket\-benefit\ package|the\ brannboll\-ticket\-benefits\ package|complimentary\ brannboll\ ticket\ benefit\ for\ volunteers|complimentary\ brannboll\ ticket\ benefits\ for\ volunteers|complimentary\ brannboll\ ticket\ benefit\ for\ dependents|complimentary\ brannboll\ ticket\ benefits\ for\ dependents|complimentary\ brannboll\ ticket\ benefit\ for\ staff|complimentary\ brannboll\ ticket\ benefits\ for\ staff|complimentary\ brannboll\ ticket\ benefit\ for\ employees|complimentary\ brannboll\ ticket\ benefits\ for\ employees|complimentary\ brannboll\-ticket\-benefit|complimentary\ brannboll\-ticket\-benefits|yearly\ brannboll\ ticket\ benefit\ for\ volunteers|yearly\ brannboll\ ticket\ benefits\ for\ volunteers|yearly\ brannboll\ ticket\ benefit\ for\ dependents|yearly\ brannboll\ ticket\ benefits\ for\ dependents|yearly\ brannboll\ ticket\ benefit\ for\ staff|yearly\ brannboll\ ticket\ benefits\ for\ staff|yearly\ brannboll\ ticket\ benefit\ for\ employees|yearly\ brannboll\ ticket\ benefits\ for\ employees|yearly\ brannboll\-ticket\-benefit|yearly\ brannboll\-ticket\-benefits|brannboll\ ticket\ benefit\ for\ all\ volunteers|brannboll\ ticket\ benefits\ for\ all\ volunteers|brannboll\ ticket\ benefit\ for\ all\ dependents|brannboll\ ticket\ benefits\ for\ all\ dependents|brannboll\ ticket\ benefit\ program\ for\ volunteers|brannboll\ ticket\ benefits\ program\ for\ volunteers|brannboll\ ticket\ benefit\ program\ for\ dependents|brannboll\ ticket\ benefits\ program\ for\ dependents|brannboll\ ticket\ benefit\ plan\ for\ volunteers|brannboll\ ticket\ benefits\ plan\ for\ volunteers|brannboll\ ticket\ benefit\ plan\ for\ dependents|brannboll\ ticket\ benefits\ plan\ for\ dependents|free\ brannboll\-ticket\-benefit|free\ brannboll\-ticket\-benefits|monthly\ brannboll\-ticket\-benefit|monthly\ brannboll\-ticket\-benefits|our\ brannboll\-ticket\-benefit|our\ brannboll\-ticket\-benefits|your\ brannboll\-ticket\-benefit|your\ brannboll\-ticket\-benefits|with\ brannboll\-ticket\-benefit|with\ brannboll\-ticket\-benefits|includes\ brannboll\-ticket\-benefit|includes\ brannboll\-ticket\-benefits|includes\ a\ brannboll\-ticket\-benefit|includes\ a\ brannboll\-ticket\-benefits|includes\ the\ brannboll\-ticket\-benefit|includes\ the\ brannboll\-ticket\-benefits|with\ a\ brannboll\-ticket\-benefit|with\ a\ brannboll\-ticket\-benefits|with\ the\ brannboll\-ticket\-benefit|with\ the\ brannboll\-ticket\-benefits|free\ brannboll\ ticket\-benefit|free\ brannboll\ ticket\-benefits|monthly\ brannboll\ ticket\-benefit|monthly\ brannboll\ ticket\-benefits|our\ brannboll\ ticket\-benefit|our\ brannboll\ ticket\-benefits|free\ brannboll\-ticket\-benefit\ program|monthly\ brannboll\-ticket\-benefit\ program|free\ brannboll\-ticket\-benefit\ plan|monthly\ brannboll\-ticket\-benefit\ plan|free\ brannboll\-ticket\-benefit\ package|monthly\ brannboll\-ticket\-benefit\ package|\(brannboll\-ticket\-benefit\)|\(brannboll\-ticket\-benefits\)|\(brannboll\ ticket\ benefits\)|\(brannboll\-ticket\ benefit\)|\(brannboll\-ticket\ benefits\)|brannboll\-ticket\-benefit\.\.\.|brannboll\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
