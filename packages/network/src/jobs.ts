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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sprint\ voucher\ benefit|sprint\ voucher\ benefit\ program|sprint\ voucher\ provided\ benefit|sprint\ voucher\ allowance\ benefit|sprint\ voucher\ stipend\ benefit|sprint\ voucher\ coverage\ benefit|sprint\ voucher\ perk\ benefit\ program|sprint\ voucher\ access\ benefit\ program|sprint\ voucher\ benefit\ provided|employee\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\ program\ provided|sprint\ voucher\ benefits|sprint\ voucher\ benefit\ included|sprint\ voucher\ benefit\ package|includes\ sprint\ voucher\ benefit|free\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\-program|sprint\-voucher\ benefit\-program|sprint\ voucher\ benefit\ plan|sprint\ voucher\ benefit\ offered|sprint\ voucher\ benefits\ program|sprint\ voucher\-benefit|sprint\-voucher\ benefit|sprint\-voucher\-benefit|sprint\ voucher\-benefit\ program|sprint\ voucher\ benefits\ package|employee\ sprint\ voucher\ benefits|sprint\ voucher\ benefits\ included|sprint\-voucher\ benefits|sprint\ voucher\ benefits\ plan|sprint\ voucher\ benefits\ offered|includes\ sprint\ voucher\ benefits|free\ sprint\ voucher\ benefits|a\ sprint\ voucher\ benefit|the\ sprint\ voucher\ benefit|\(sprint\ voucher\ benefit\)|sprint\ voucher\ benefit\?|sprint\ voucher\ benefit:|sprint\ voucher\ benefits\ program\ provided|sprint–voucher\ benefit|a\ sprint\ voucher\ benefits|the\ sprint\ voucher\ benefits|free\ sprint\ voucher\ benefits\ program|includes\ sprint\ voucher\ benefit\ program|free\ sprint\ voucher\ benefit\ program|sprint\ voucher\ benefit\ available|sprint\ voucher\ benefits\ available|employee\ sprint\ voucher\ benefits\ program|our\ sprint\ voucher\ benefit|with\ sprint\ voucher\ benefit|sprint\ voucher–benefit|sprint\ voucher\ benefit\ for\ employees|sprint\ voucher\ benefits\ for\ employees|sprint\ voucher\ benefit\ for\ all\ employees|sprint\ voucher\ benefit\ for\ staff|sprint\ voucher\ benefits\ for\ staff|sprint\ voucher\ benefit\ for\ all\ staff|sprint\ voucher\ benefits\ for\ all\ staff|sprint—voucher\ benefit|sprint\ voucher—benefit|sprint—voucher\ benefits|sprint\ voucher—benefits|sprint–voucher\ benefits|sprint\ voucher–benefits|sprint\ voucher\-benefits|sprint\-voucher\-benefits|sprint\ voucher\-benefits\ program|sprint\-voucher\ benefits\ program|sprint\ voucher\ benefits\ for\ all\ employees|sprint\-voucher\ benefit\ program|sprint\-voucher\ benefit\ plan|sprint\-voucher\ benefits\ plan|sprint\ voucher\ benefit\ programs|sprint\ voucher\ benefits\ programs|sprint\ voucher\ benefits\-program|sprint–voucher\ benefit\ program|sprint—voucher\ benefit\ program|a\ sprint\ voucher\ benefit\ program|the\ sprint\ voucher\ benefit\ program|a\ sprint\ voucher\ benefits\ program|sprint–voucher–benefit|sprint–voucher–benefits|sprint—voucher—benefit|sprint\ voucher\ benefit\ for\ team|sprint\ voucher\ benefits\ for\ team|sprint\ voucher\ benefit\ for\ the\ team|sprint\ voucher\ benefits\ for\ the\ team|including\ sprint\ voucher\ benefit|including\ sprint\ voucher\ benefits|includes\ a\ sprint\ voucher\ benefit|includes\ the\ sprint\ voucher\ benefit|including\ a\ sprint\ voucher\ benefit|including\ the\ sprint\ voucher\ benefit|your\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\ packages|sprint\ voucher\ benefit\ plans|sprint\ voucher\ benefits\ packages|sprint\ voucher\ benefits\ plans|sprint\ voucher\ benefit\ for\ everyone|sprint\ voucher\ benefits\ for\ everyone|sprint\ voucher\ benefit\ for\ members|sprint\ voucher\ benefit\ for\ workers|sprint—voucher—benefits|sprint\ voucher\ benefit\ for\ team\ members|sprint\ voucher\ benefits\ for\ team\ members|sprint\ voucher\ benefit\ for\ colleagues|sprint\ voucher\ benefits\ for\ colleagues|sprint\ voucher\ benefit\ for\ teammates|sprint\ voucher\ benefits\ for\ teammates|sprint\ voucher\ benefits\ for\ workers|sprint\ voucher\ benefit\ for\ all\ workers|sprint\ voucher\ benefit\ for\ personnel|sprint\ voucher\ benefits\ for\ personnel|sprint\ voucher\ benefits\ for\ all\ workers|sprint\ voucher\ benefit\ for\ all\ teammates|sprint\ voucher\ benefit\ for\ all\ personnel|sprint\ voucher\ benefits\ for\ all\ members|sprint\ voucher\ benefit\ for\ all\ members|sprint\ voucher\ benefit\ program\ for\ employees|sprint\ voucher\ benefits\ program\ for\ employees|sprint\ voucher\ benefit\ plan\ for\ staff|sprint\ voucher\ benefits\ plan\ for\ staff|sprint\ voucher\ benefit\ program\ for\ staff|sprint\ voucher\ benefit\ plan\ for\ employees|sprint\ voucher\ benefits\ program\ for\ staff|sprint\ voucher\ benefits\ plan\ for\ employees|sprint\ voucher\ benefit\ for\ our\ staff|sprint\ voucher\ benefits\ for\ our\ staff|sprint\ voucher\ benefit\ for\ our\ team|sprint\ voucher\ benefits\ for\ our\ team|sprint\ voucher\ benefit\ for\ our\ employees|employee\ sprint\ voucher\ benefit\ program|employee\ sprint\ voucher\ benefit\ plan|employees\ sprint\ voucher\ benefit\ program|staff\ sprint\ voucher\ benefit\ program|monthly\ sprint\ voucher\ benefit|monthly\ sprint\ voucher\ benefits|monthly\ sprint\ voucher\ benefit\ program|monthly\ sprint\ voucher\ benefits\ program|monthly\ sprint\ voucher\ benefit\ plan|monthly\ sprint\ voucher\ benefits\ plan|free\ sprint\ voucher\ benefit\ plan|free\ sprint\ voucher\ benefits\ plan|sprint\ voucher\ benefit\ plan\ provided|sprint\ voucher\ benefits\ plan\ provided|sprint\ voucher\ benefit\ package\ provided|our\ sprint\ voucher\ benefits|sprint\-voucher\ benefit\ for\ staff|sprint\-voucher\ benefits\ for\ staff|sprint\-voucher\ benefit\ for\ employees|sprint\-voucher\ benefit\ for\ team|sprint\-voucher\ benefit\ for\ all\ employees|sprint\-voucher\ benefit\ for\ all\ staff|sprint\ voucher\ benefit\ for\ contractors|sprint\ voucher\ benefits\ for\ contractors|sprint\ voucher\ benefit\ scheme|sprint\ voucher\ benefits\ scheme|a\ sprint\-voucher\-benefit|a\ sprint\-voucher\ benefit|a\ sprint\ voucher\-benefit|the\ sprint\-voucher\-benefit|the\ sprint\-voucher\ benefits|the\ sprint\ voucher\-benefits|the\ sprint\-voucher\-benefits|sprint\-voucher\ benefits\ programs|sprint\-voucher\-benefits\ programs|sprint\ voucher\-benefits\ programs|annual\ sprint\ voucher\ benefit|annual\ sprint\ voucher\ benefits|annual\ sprint\ voucher\ benefit\ program|annual\ sprint\ voucher\ benefit\ plan|sprint\ voucher\ benefit\ for\ interns|sprint\ voucher\ benefits\ for\ interns|sprint\ voucher\ benefit\ program\ for\ interns|generous\ sprint\ voucher\ benefit|generous\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ for\ you|sprint\ voucher\ benefits\ for\ you|with\ a\ sprint\ voucher\ benefit|with\ a\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ program\ for\ team|sprint\ voucher\ benefits\ program\ for\ team|sprint\ voucher\ benefit\ plan\ for\ team|sprint\ voucher\ benefits\ plan\ for\ team|sprint\ voucher\ benefit\ program\ for\ the\ team|sprint\ voucher\ benefit\ plan\ for\ the\ team|sprint\ voucher\ benefit\ program\ for\ our\ team|sprint\ voucher\ benefit\ plan\ for\ our\ team|sprint\ voucher\ benefit\ package\ for\ team|sprint\ voucher\ benefits\ package\ for\ team|sprint\ voucher\ benefit\ programs\ for\ team|sprint\ voucher\ benefit\ plans\ for\ team|sprint\ voucher\ benefit\ for\ new\ hires|sprint\ voucher\ benefits\ for\ new\ hires|sprint\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ sprint\ voucher\ benefit|quarterly\ sprint\ voucher\ benefits|quarterly\ sprint\ voucher\ benefit\ program|quarterly\ sprint\ voucher\ benefit\ plan|sprint\ vouchers\ benefit|sprint\ vouchers\ benefits|sprint\ voucher\ benefit\ monthly|sprint\ voucher\ benefits\ monthly|wellness\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\.\.\.|sprint\ voucher\ benefit\ program\ for\ all\ employees|sprint\ voucher\ benefit\ plan\ for\ all\ staff|sprint\ voucher\ benefit\ package\ for\ employees|sprint\ voucher\ benefit\ program\ for\ contractors|sprint\ voucher\ benefit\ scheme\ for\ employees|sprint\ voucher\ benefit\ for\ all\ team\ members|sprint\ voucher\ benefit\ available\ for\ employees|sprint\ voucher\ benefit\ included\ for\ staff|sprint\ voucher\ benefit\ stipend|sprint\ voucher\ benefit\ of\ \$100|sprint\ voucher\ benefits\ program\ for\ all\ employees|sprint\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ sprint\ voucher\ benefit|free\ monthly\ sprint\ voucher\ benefits|monthly\ free\ sprint\ voucher\ benefit|free\ weekly\ sprint\ voucher\ benefit|free\ annual\ sprint\ voucher\ benefit|free\ quarterly\ sprint\ voucher\ benefit|weekly\ sprint\ voucher\ benefit|weekly\ sprint\ voucher\ benefits|daily\ sprint\ voucher\ benefit|daily\ sprint\ voucher\ benefits|generous\ sprint\ voucher\ benefit\ program|generous\ sprint\ voucher\ benefits\ program|generous\ sprint\ voucher\ benefit\ plan|generous\ sprint\ voucher\ benefit\ package|monthly\ sprint\ voucher\ benefit\ package|monthly\ sprint\ voucher\ benefits\ package|annual\ sprint\ voucher\ benefit\ package|quarterly\ sprint\ voucher\ benefit\ package|weekly\ sprint\ voucher\ benefit\ package|monthly\ sprint\ voucher\ stipend\ benefit|sprint\ voucher\ benefit\ entitlement|sprint\ voucher\ benefits\ entitlement|sprint\ voucher\ benefit\ offer|sprint\ voucher\ benefits\ offer|sprint\ voucher\ benefit\ perk|sprint\ voucher\ benefits\ perk|sprint\ voucher\ benefit\ available\ for\ staff|sprint\ voucher\ benefit\ \(included\)|sprint\ voucher\ benefits\ \(included\)|free\ sprint\ voucher\ benefit\ for\ staff|free\ sprint\ voucher\ benefits\ for\ staff|free\ sprint\ voucher\ benefit\ for\ employees|free\ sprint\ voucher\ benefits\ for\ employees|free\ sprint\ voucher\ benefit\ for\ team|free\ sprint\ voucher\ benefit\ for\ all\ staff|free\ sprint\ voucher\ benefit\ for\ our\ staff|free\ sprint\ voucher\ benefit\ for\ our\ team|our\ sprint\ voucher\ benefit\ program|our\ sprint\ voucher\ benefits\ program|our\ sprint\ voucher\ benefit\ plan|our\ sprint\ voucher\ benefits\ plan|our\ sprint\ voucher\ benefit\ package|our\ sprint\ voucher\ benefits\ package|your\ sprint\ voucher\ benefit\ program|your\ sprint\ voucher\ benefit\ plan|sprint\ voucher\ benefit\ for\ remote\ staff|sprint\ voucher\ benefits\ for\ remote\ staff|sprint\ voucher\ benefit\ for\ remote\ employees|sprint\ voucher\ benefits\ for\ remote\ employees|sprint\ voucher\ benefit\ for\ remote\ team|sprint\ voucher\ benefit\ for\ remote\ workers|sprint\ voucher\ benefit\ for\ remote\ team\ members|remote\ sprint\ voucher\ benefit|remote\ sprint\ voucher\ benefits|remote\ sprint\ voucher\ benefit\ program|sprint\ voucher\ benefit\ for\ hybrid\ staff|sprint\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\ for\ on\-site\ staff|staff\ sprint\ voucher\ benefit|staff\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ schemes|sprint\ voucher\ benefits\ schemes|sprint\ voucher\ benefit\ of\ \$50|sprint\ voucher\ benefits\ of\ \$50|sprint\ voucher\ benefit\ of\ \$25|sprint\ voucher\ benefit\ of\ \$200|monthly\ free\ sprint\ voucher\ benefits|free\ monthly\ sprint\ voucher\ benefit\ program|with\ sprint\ voucher\ benefits|with\ the\ sprint\ voucher\ benefit|with\ the\ sprint\ voucher\ benefits|our\ sprint\ voucher\ benefit\ for\ staff|our\ sprint\ voucher\ benefits\ for\ staff|our\ sprint\ voucher\ benefit\ for\ employees|our\ sprint\ voucher\ benefit\ for\ team|your\ sprint\ voucher\ benefit\ for\ staff|sprint\ voucher\ benefits\ provided|sprint\ voucher\ benefit\ provided\ for\ staff|weekly\ sprint\ voucher\ benefit\ program|weekly\ sprint\ voucher\ benefits\ program|weekly\ sprint\ voucher\ benefit\ plan|daily\ sprint\ voucher\ benefit\ program|sprint\ voucher\ benefit\ for\ part\-timers|sprint\ voucher\ benefits\ for\ part\-timers|sprint\ voucher\ benefit\ for\ part\-time\ staff|sprint\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ sprint\ voucher\ benefit|complimentary\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ for\ vendors|sprint\ voucher\ benefits\ for\ vendors|sprint\ voucher\ benefit\ onsite|sprint\ voucher\ benefits\ onsite|sprint\ voucher\ benefit\ on\-site|sprint\ voucher\ benefit\ for\ seasonal\ staff|sprint\ voucher\ benefits\ for\ seasonal\ staff|sprint\ voucher\ benefit\ for\ temporary\ staff|sprint\ voucher\ benefits\ for\ temporary\ staff|sprint\ voucher\ benefit\ for\ contract\ staff|sprint\ voucher\ benefits\ for\ contract\ staff|sprint\ voucher\ benefits\ for\ on\-site\ staff|sprint\ voucher\ benefits\ for\ on\-site\ employees|sprint\ voucher\ benefits\ for\ hybrid\ staff|sprint\ voucher\ benefits\ for\ hybrid\ employees|sprint\ voucher\ benefit\ for\ hybrid\ team|sprint\ voucher\ benefits\ for\ hybrid\ team|sprint\ voucher\ benefits\ for\ remote\ workers|sprint\ voucher\ benefit\ for\ on\-site\ team|sprint\ voucher\ benefits\ for\ on\-site\ team|sprint\ voucher\ benefit\ for\ on\-site\ workers|sprint\ voucher\ benefits\ for\ on\-site\ workers|sprint\ voucher\ benefit\ included\ for\ everyone|sprint\ voucher\ benefits\ included\ for\ everyone|sprint\ voucher\ benefit\ \(free\)|sprint\ voucher\ benefits\ \(free\)|sprint\ voucher\ benefit\ for\ seasonal\ employees|sprint\ voucher\ benefit\ for\ temporary\ employees|seasonal\ sprint\ voucher\ benefit|temporary\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\ for\ seasonal\ workers|sprint\ voucher\ benefits\ for\ seasonal\ workers|sprint\ voucher\ benefit\ for\ contract\ workers|sprint\ voucher\ benefits\ for\ contract\ workers|sprint\ voucher\ benefit\ for\ hybrid\ workers|sprint\ voucher\ benefits\ for\ hybrid\ workers|sprint\ voucher\ benefit\ options|sprint\ voucher\ benefits\ options|sprint\ voucher\ benefit\ option|sprint\ voucher\ benefit\ for\ volunteers|sprint\ voucher\ benefits\ for\ volunteers|sprint\ voucher\ benefits\?|sprint\ voucher\ benefits:|sprint\ voucher\ benefits\.|sprint\ voucher\ benefits!|sprint\ voucher\ benefits\)|sprint\ voucher\ benefit\ included\ for\ all|employees\ sprint\ voucher\ benefit|employees\ sprint\ voucher\ benefits|a\ sprint\ voucher\ benefit\ for\ employees|a\ sprint\ voucher\ benefit\ for\ staff|the\ sprint\ voucher\ benefit\ for\ employees|the\ sprint\ voucher\ benefit\ for\ staff|sprint\ voucher\ benefit\ for\ the\ whole\ team|sprint\ voucher\ benefits\ for\ the\ whole\ team|sprint\ voucher\ benefit\ for\ everybody|sprint\ voucher\ benefits\ for\ everybody|paid\ sprint\ voucher\ benefit|paid\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ reimbursement|sprint\ voucher\ benefits\ reimbursement|sprint\ voucher\ benefit\ for\ new\ staff|sprint\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ sprint\ voucher\ benefit|includes\ generous\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\ for\ new\ employees|sprint\ voucher\ benefits\ for\ new\ employees|sprint\ voucher\ benefit\ for\ all|sprint\ voucher\ benefits\ for\ all|sprint\ voucher\ benefit\ for\ the\ staff|sprint\ voucher\ benefits\ for\ the\ staff|sprint\ voucher\ benefit\ for\ the\ employees|sprint\ voucher\ benefits\ for\ the\ employees|sprint\ voucher\ benefit\ for\ people|sprint\ voucher\ benefits\ for\ people|sprint\ voucher\ benefit\ for\ the\ office|sprint\ voucher\ benefits\ for\ the\ office|offers\ sprint\ voucher\ benefit|offers\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ at\ no\ cost|sprint\ voucher\ benefits\ at\ no\ cost|sprint\ voucher\ benefit\ annually|sprint\ voucher\ benefits\ annually|sprint\ voucher\ benefit\ yearly|sprint\ voucher\ benefits\ yearly|sprint\ voucher\ benefit\ for\ staff\ members|sprint\ voucher\ benefits\ for\ staff\ members|sprint\ voucher\ benefit\ of\ \$75|sprint\ voucher\ benefit\ of\ \$150|sprint\ voucher\ benefit\ of\ \$1000|yearly\ sprint\ voucher\ benefit|yearly\ sprint\ voucher\ benefits|we\ offer\ a\ sprint\ voucher\ benefit|we\ offer\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\ applies|sprint\ voucher\ benefits\ apply|sprint\ voucher\ benefit\ eligibility|sprint\ voucher\ benefits\ eligibility|sprint\ voucher\ benefit\ for\ freelancers|sprint\ voucher\ benefits\ for\ freelancers|sprint\ voucher\ benefit\ for\ gig\ workers|sprint\ voucher\ benefit\ for\ shift\ workers|sprint\ voucher\ benefit\ for\ night\ staff|sprint\ voucher\ benefit\ for\ weekend\ staff|sprint\ voucher\ benefit\ for\ hourly\ staff|sprint\ voucher\ benefit\ for\ managers|sprint\ voucher\ benefit\ for\ directors|sprint\ voucher\ benefit\ for\ drivers|sprint\ voucher\ benefit\ for\ nurses|sprint\ voucher\ benefit\ for\ trainees|sprint\ voucher\ benefit\ for\ part\-time\ workers|sprint\ voucher\ benefits\ for\ part\-time\ workers|sprint\ voucher\ benefit\ for\ full\-time\ workers|sprint\ voucher\ benefits\ for\ full\-time\ workers|sprint\ voucher\ benefit\ for\ our\ contractors|sprint\ voucher\ benefits\ for\ our\ contractors|sprint\ voucher\ benefit\ of\ \$250|sprint\ voucher\ benefit\ of\ \$300|sprint\ voucher\ benefit\ worth\ \$100|sprint\ voucher\ benefit\ worth\ \$500|sprint\ voucher\ benefit\ up\ to\ \$100|sprint\ voucher\ benefits\ up\ to\ \$100|sprint\ voucher\ benefit\ \(monthly\)|sprint\ voucher\ benefits\ \(monthly\)|sprint\ voucher\ benefit\ \(remote\)|sprint\ voucher\ benefit\ \(for\ employees\)|sprint\ voucher\ benefit\ subsidy|sprint\ voucher\ benefit\ discount|sprint\ voucher\ benefit\ voucher|subsidized\ sprint\ voucher\ benefit|subsidized\ sprint\ voucher\ benefits|company\ sprint\ voucher\ benefit|company\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ –\ program|sprint\ voucher\ benefit\ –\ included|sprint\ voucher\ benefit!!|sprint\ voucher\ benefits!!|sprint\ voucher\ benefit!\?|sprint\ voucher\ benefit\ for\ students|sprint\ voucher\ benefits\ for\ students|sprint\ voucher\ benefit\ for\ learners|sprint\ voucher\ benefits\ for\ learners|sprint\ voucher\ benefit\ for\ pupils|sprint\ voucher\ benefit\ for\ teachers|sprint\ voucher\ benefit\ for\ parents|sprint\ voucher\ benefit\ for\ graduates|sprint\ voucher\ benefit\ for\ alumni|sprint\ voucher\ benefit\ for\ a\ student|student\ sprint\ voucher\ benefit|student\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ credit|sprint\ voucher\ benefits\ credit|sprint\ voucher\ benefit\ credits|sprint\ voucher\ benefit\ worth\ \$250|sprint\ voucher\ benefits\ worth\ \$250|sprint\ voucher\ benefit\ worth\ \$50|sprint\ voucher\ benefit\ worth\ \$200|sprint\ voucher\ benefit\ worth\ \$75|sprint\ voucher\ benefit\ worth\ \$150|sprint\ voucher\ benefit\ of\ \$500|sprint\ voucher\ benefits\ of\ \$500|sprint\ voucher\ benefit\ up\ to\ \$250|sprint\ voucher\ benefits\ up\ to\ \$250|sprint\ voucher\ benefit\ allowance|sprint\ voucher\ benefits\ allowance|sprint\ voucher\ benefit\ cashback|sprint\ voucher\ benefit\ rebate|sprint\ voucher\ benefit\ refund|sprint\ voucher\ benefit\-programs|sprint\ voucher\ benefits\-programs|sprint\ voucher\ benefit\-plans|sprint\ voucher\ benefit\-packages|sprint\ voucher\ benefit–program|sprint\ voucher\ benefit–programs|sprint\ voucher\ benefit–plan|sprint\ voucher\ benefit–plans|sprint\ voucher\ benefit–package|sprint\ voucher\ benefit–packages|sprint\ voucher\ benefits–program|sprint\ voucher\ benefits–programs|sprint\ voucher\ benefit—program|sprint\ voucher\ benefit—programs|sprint\ voucher\ benefit—plan|sprint\ voucher\ benefit—package|sprint\ voucher\ benefit\ \(staff\)|sprint\ voucher\ benefits\ \(staff\)|sprint\ voucher\ benefit\ \(employees\)|sprint\ voucher\ benefit\ \(team\)|sprint\ voucher\ benefit\ \(all\ staff\)|sprint\ voucher\ benefit\ \(everyone\)|sprint\ voucher\ benefit\ \(for\ staff\)|no\ sprint\ voucher\ benefit|no\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ policy|sprint\ voucher\ benefits\ policy|sprint\ voucher\ benefit\ policies|sprint\ voucher\ benefits–plan|sprint\ voucher\ benefits–plans|sprint\ voucher\ benefits–package|sprint\ voucher\ benefits–packages|sprint\ voucher\ benefits—program|sprint\ voucher\ benefits—programs|sprint\ voucher\ benefits—plan|sprint\ voucher\ benefits—plans|sprint\ voucher\ benefits—package|sprint\ voucher\ benefits—packages|sprint\ voucher\ benefit—plans|sprint\ voucher\ benefit—packages|sprint\ voucher\ benefit\-perk|sprint\ voucher\ benefit\-perks|sprint\ voucher\ benefits\-perk|sprint\ voucher\ benefit\-scheme|sprint\ voucher\ benefit\-schemes|sprint\ voucher\ benefit\-option|sprint\ voucher\ benefit\-options|sprint\ voucher\ benefit\-policy|sprint\ voucher\ benefit\-policies|sprint\ voucher\ benefit\-entitlement|sprint\ voucher\ benefit\-reimbursement|sprint\ voucher\ benefit\-stipend|sprint\ voucher\ benefit\-allowance|a\ sprint\ voucher\ benefit\ plan|a\ sprint\ voucher\ benefit\ plans|a\ sprint\ voucher\ benefit\ package|a\ sprint\ voucher\ benefit\ packages|a\ sprint\ voucher\ benefits\ plan|a\ sprint\ voucher\ benefits\ package|a\ sprint\ voucher\ benefit\ perk|a\ sprint\ voucher\ benefit\ scheme|a\ sprint\ voucher\ benefit\ policy|the\ sprint\ voucher\ benefit\ plan|the\ sprint\ voucher\ benefit\ package|the\ sprint\ voucher\ benefits\ plan|the\ sprint\ voucher\ benefits\ package|the\ sprint\ voucher\ benefit\ perk|the\ sprint\ voucher\ benefit\ scheme|sprint\ voucher\ benefit\ today|sprint\ voucher\ benefits\ today|sprint\ voucher\ benefit\ now|sprint\ voucher\ benefits\ now|sprint\ voucher\ benefit\ plan\ today|sprint\ voucher\ benefit\ program\ today|sprint\ voucher\ benefit\ of\ \$400|sprint\ voucher\ benefits\ of\ \$400|sprint\ voucher\ benefit\ worth\ \$400|sprint\ voucher\ benefits\ worth\ \$400|sprint\ voucher\ benefit\ up\ to\ \$400|sprint\ voucher\ benefits\ up\ to\ \$400|sprint\ voucher\ benefit\ of\ \$600|sprint\ voucher\ benefits\ of\ \$600|sprint\ voucher\ benefit\ worth\ \$600|sprint\ voucher\ benefits\ worth\ \$600|sprint\ voucher\ benefit\ up\ to\ \$600|sprint\ voucher\ benefits\ up\ to\ \$600|sprint\ voucher\ benefit\ of\ \$800|sprint\ voucher\ benefits\ of\ \$800|sprint\ voucher\ benefit\ worth\ \$800|sprint\ voucher\ benefits\ worth\ \$800|sprint\ voucher\ benefit\ up\ to\ \$800|sprint\ voucher\ benefits\ up\ to\ \$800|sprint\ voucher\ benefit\ for\ dads|sprint\ voucher\ benefits\ for\ dads|sprint\ voucher\ benefit\ for\ fathers|sprint\ voucher\ benefits\ for\ fathers|sprint\ voucher\ benefits\ for\ parents|sprint\ voucher\ benefit\ for\ crew|sprint\ voucher\ benefits\ for\ crew|sprint\ voucher\ benefit\ for\ aides|sprint\ voucher\ benefits\ for\ aides|sprint\ voucher\ benefit\ for\ temps|sprint\ voucher\ benefits\ for\ temps|sprint\ voucher\ benefit\ for\ helpers|sprint\ voucher\ benefits\ for\ helpers|sprint\ voucher\ benefit\ for\ apprentices|sprint\ voucher\ benefits\ for\ apprentices|sprint\ voucher\ benefit\ for\ applicants|sprint\ voucher\ benefits\ for\ applicants|sprint\ voucher\ benefit\ for\ candidates|sprint\ voucher\ benefits\ for\ candidates|sprint\ voucher\ benefit\ for\ executives|sprint\ voucher\ benefits\ for\ executives|sprint\ voucher\ benefit\ bonus|sprint\ voucher\ benefits\ bonus|sprint\ voucher\ benefit\ grant|sprint\ voucher\ benefits\ grant|sprint\ voucher\ benefit\ points|sprint\ voucher\ benefits\ points|sprint\ voucher\ benefit\ reward|sprint\ voucher\ benefits\ reward|sprint\ voucher\ benefit\ coverage|sprint\ voucher\ benefits\ coverage|sprint\ voucher\ benefit\ fund|sprint\ voucher\ benefits\ fund|sprint\ voucher\ benefit\ support|sprint\ voucher\ benefits\ support|additional\ sprint\ voucher\ benefit|additional\ sprint\ voucher\ benefits|extra\ sprint\ voucher\ benefit|extra\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ \$400|sprint\ voucher\ benefits\ \$400|sprint\ voucher\ benefit\ \$600|sprint\ voucher\ benefits\ \$600|sprint\ voucher\ benefit\ \$800|sprint\ voucher\ benefits\ \$800|sprint\ voucher\ benefit\ \$900|sprint\ voucher\ benefits\ \$900|sprint\ voucher\ benefit\ of\ \$900|sprint\ voucher\ benefits\ of\ \$900|sprint\ voucher\ benefit\ worth\ \$900|sprint\ voucher\ benefits\ worth\ \$900|sprint\ voucher\ benefit\ up\ to\ \$900|sprint\ voucher\ benefits\ up\ to\ \$900|sprint\ voucher\ benefit\ for\ moms|sprint\ voucher\ benefits\ for\ moms|sprint\ voucher\ benefit\ for\ mothers|sprint\ voucher\ benefits\ for\ mothers|sprint\ voucher\ benefit\ for\ kids|sprint\ voucher\ benefits\ for\ kids|sprint\ voucher\ benefit\ for\ children|sprint\ voucher\ benefits\ for\ children|sprint\ voucher\ benefit\ for\ seniors|sprint\ voucher\ benefits\ for\ seniors|sprint\ voucher\ benefit\ for\ retirees|sprint\ voucher\ benefits\ for\ retirees|sprint\ voucher\ benefit\ for\ veterans|sprint\ voucher\ benefits\ for\ veterans|sprint\ voucher\ benefit\ for\ spouses|sprint\ voucher\ benefits\ for\ spouses|sprint\ voucher\ benefit\ for\ partners|sprint\ voucher\ benefits\ for\ partners|sprint\ voucher\ benefit\ for\ families|sprint\ voucher\ benefits\ for\ families|sprint\ voucher\ benefit\ for\ dependents|sprint\ voucher\ benefits\ for\ dependents|sprint\ voucher\ benefit\ card|sprint\ voucher\ benefits\ card|sprint\ voucher\ benefit\ pass|sprint\ voucher\ benefits\ pass|sprint\ voucher\ benefit\ access|sprint\ voucher\ benefits\ access|sprint\ voucher\ benefit\ entry|sprint\ voucher\ benefits\ entry|sprint\ voucher\ benefit\ \$1000|sprint\ voucher\ benefits\ \$1000|sprint\ voucher\ benefit\ worth\ \$1000|sprint\ voucher\ benefits\ worth\ \$1000|sprint\ voucher\ benefit\ up\ to\ \$1000|sprint\ voucher\ benefits\ up\ to\ \$1000|sprint\ voucher\ benefit\ \$125|sprint\ voucher\ benefits\ \$125|sprint\ voucher\ benefit\ \$175|sprint\ voucher\ benefits\ \$175|sprint\ voucher\ benefit\ for\ grandparents|sprint\ voucher\ benefits\ for\ grandparents|sprint\ voucher\ benefit\ for\ toddlers|sprint\ voucher\ benefits\ for\ toddlers|sprint\ voucher\ benefit\ for\ infants|sprint\ voucher\ benefits\ for\ infants|sprint\ voucher\ benefit\ for\ babies|sprint\ voucher\ benefits\ for\ babies|sprint\ voucher\ benefit\ for\ teens|sprint\ voucher\ benefits\ for\ teens|sprint\ voucher\ benefit\ for\ teenagers|sprint\ voucher\ benefits\ for\ teenagers|sprint\ voucher\ benefit\ for\ adults|sprint\ voucher\ benefits\ for\ adults|sprint\ voucher\ benefit\ for\ women|sprint\ voucher\ benefits\ for\ women|sprint\ voucher\ benefit\ for\ men|sprint\ voucher\ benefits\ for\ men|sprint\ voucher\ benefit\ for\ girls|sprint\ voucher\ benefits\ for\ girls|sprint\ voucher\ benefit\ for\ boys|sprint\ voucher\ benefits\ for\ boys|sprint\ voucher\ benefit\ ticket|sprint\ voucher\ benefits\ ticket|sprint\ voucher\ benefits\ voucher|sprint\ voucher\ benefit\ membership|sprint\ voucher\ benefits\ membership|sprint\ voucher\ benefit\ subscription|sprint\ voucher\ benefits\ subscription|sprint\ voucher\ benefit\ \$1500|sprint\ voucher\ benefits\ \$1500|sprint\ voucher\ benefit\ worth\ \$1500|sprint\ voucher\ benefits\ worth\ \$1500|sprint\ voucher\ benefit\ up\ to\ \$1500|sprint\ voucher\ benefits\ up\ to\ \$1500|sprint\ voucher\ benefit\ \$225|sprint\ voucher\ benefits\ \$225|sprint\ voucher\ benefit\ \$275|sprint\ voucher\ benefits\ \$275|sprint\ voucher\ benefit\ is\ included|sprint\ voucher\ benefits\ are\ included|sprint\ voucher\ benefit\ is\ provided|sprint\ voucher\ benefits\ are\ provided|sprint\ voucher\ benefit\ \-\ included|sprint\ voucher\ benefits\ \-\ included|sprint\ voucher\ benefit\ \-\ provided|sprint\ voucher\ benefits\ \-\ provided|a\ monthly\ sprint\ voucher\ benefit|a\ monthly\ sprint\ voucher\ benefits|the\ monthly\ sprint\ voucher\ benefit|sprint\ voucher\ benefit\ per\ month|sprint\ voucher\ benefits\ per\ month|sprint\ voucher\ benefit\ per\ year|sprint\ voucher\ benefits\ per\ year|sprint\ voucher\ benefit\ \(worth\ \$100\)|sprint\ voucher\ benefits\ \(worth\ \$100\)|sprint\ voucher\ benefit\ \&\ more|sprint\ voucher\ benefits\ \&\ more|sprint\ voucher\ benefit\ from\ day\ one|sprint\ voucher\ benefits\ from\ day\ one|sprint\ voucher\ benefit\ for\ every\ employee|sprint\ voucher\ benefits\ for\ every\ employee|sprint\ voucher\ benefit\ for\ each\ employee|sprint\ voucher\ benefits\ for\ each\ employee|sprint\ voucher\ benefit\ for\ every\ worker|sprint\ voucher\ benefits\ for\ every\ worker|sprint\ voucher\ benefit\ for\ each\ worker|sprint\ voucher\ benefits\ for\ each\ worker|sprint\ voucher\ benefit\ for\ employee|sprint\ voucher\ benefits\ for\ employee|sprint\ voucher\ benefit\ for\ worker|sprint\ voucher\ benefits\ for\ worker|sprint\ voucher\ benefit\ for\ all\ the\ staff|sprint\ voucher\ benefits\ for\ all\ the\ staff|sprint\ voucher\ benefit\ for\ all\ the\ employees|sprint\ voucher\ benefits\ for\ all\ the\ employees|sprint\ voucher\ benefit\ perks|sprint\ voucher\ benefits\ perks|sprint\ voucher\ benefit\ weekly|sprint\ voucher\ benefits\ weekly|sprint\ voucher\ benefit\ \$700|sprint\ voucher\ benefits\ \$700|sprint\ voucher\ benefit\ \$500|sprint\ voucher\ benefits\ \$500|sprint\ voucher\ benefit\ worth\ \$950|sprint\ voucher\ benefits\ worth\ \$950|sprint\ voucher\ benefit\ worth\ \$700|sprint\ voucher\ benefits\ worth\ \$700|sprint\ voucher\ benefit\ up\ to\ \$700|sprint\ voucher\ benefits\ up\ to\ \$700|sprint\ voucher\ benefit\ for\ sons|sprint\ voucher\ benefits\ for\ sons|sprint\ voucher\ benefit\ for\ daughters|sprint\ voucher\ benefits\ for\ daughters|sprint\ voucher\ benefit\ for\ siblings|sprint\ voucher\ benefits\ for\ siblings|sprint\ voucher\ benefit\ for\ brothers|sprint\ voucher\ benefits\ for\ brothers|sprint\ voucher\ benefit\ for\ sisters|sprint\ voucher\ benefits\ for\ sisters|sprint\ voucher\ benefit\ for\ husbands|sprint\ voucher\ benefits\ for\ husbands|sprint\ voucher\ benefit\ for\ wives|sprint\ voucher\ benefits\ for\ wives|sprint\ voucher\ benefit\ for\ grandchildren|sprint\ voucher\ benefits\ for\ grandchildren|sprint\ voucher\ benefit\ for\ nieces|sprint\ voucher\ benefits\ for\ nieces|sprint\ voucher\ benefit\ for\ nephews|sprint\ voucher\ benefits\ for\ nephews|sprint\ voucher\ benefit\ for\ uncles|sprint\ voucher\ benefits\ for\ uncles|sprint\ voucher\ benefit\ for\ aunts|sprint\ voucher\ benefits\ for\ aunts|sprint\ voucher\ benefit\ for\ cousins|sprint\ voucher\ benefits\ for\ cousins|sprint\ voucher\ benefit\ wallet|sprint\ voucher\ benefits\ wallet|sprint\ voucher\ benefit\ gift|sprint\ voucher\ benefits\ gift|sprint\ voucher\ benefit\ coupon|sprint\ voucher\ benefits\ coupon|sprint\ voucher\ benefit\ deal|sprint\ voucher\ benefits\ deal|sprint\ voucher\ benefit\ credit\ card|sprint\ voucher\ benefits\ credit\ card|sprint\ voucher\ benefit\ gift\ card|sprint\ voucher\ benefits\ gift\ card|sprint\ voucher\ benefit\ \$2000|sprint\ voucher\ benefits\ \$2000|sprint\ voucher\ benefit\ worth\ \$2000|sprint\ voucher\ benefits\ worth\ \$2000|sprint\ voucher\ benefit\ up\ to\ \$2000|sprint\ voucher\ benefits\ up\ to\ \$2000|sprint\ voucher\ benefit\ \$325|sprint\ voucher\ benefits\ \$325|sprint\ voucher\ benefit\ \$375|sprint\ voucher\ benefits\ \$375|sprint\ voucher\ benefit…|sprint\ voucher\ benefits…|sprint\ voucher\ benefit\ …|sprint\ voucher\ benefits\ …|sprint\ voucher\ benefit\-|sprint\ voucher\ benefits\-|sprint\ voucher\ benefit\ \-|sprint\ voucher\ benefits\ \-|sprint\ voucher\ benefit–|sprint\ voucher\ benefits–|sprint\ voucher\ benefit—|sprint\ voucher\ benefits—|sprint\ voucher\ benefit\ wallet\ for\ employees|sprint\ voucher\ benefits\ wallet\ for\ employees|sprint\ voucher\ benefit\ wallet\ for\ staff|sprint\ voucher\ benefits\ wallet\ for\ staff|sprint\ voucher\ benefit\ for\ in\-laws|sprint\ voucher\ benefits\ for\ in\-laws|sprint\ voucher\ benefit\ for\ stepchildren|sprint\ voucher\ benefits\ for\ stepchildren|sprint\ voucher\ benefit\ for\ stepkids|sprint\ voucher\ benefits\ for\ stepkids|sprint\ voucher\ benefit\ for\ foster\ children|sprint\ voucher\ benefits\ for\ foster\ children|sprint\ voucher\ benefit\ for\ adopted\ children|sprint\ voucher\ benefits\ for\ adopted\ children|sprint\ voucher\ benefit\ for\ godchildren|sprint\ voucher\ benefits\ for\ godchildren|sprint\ voucher\ benefit\ for\ grandsons|sprint\ voucher\ benefits\ for\ grandsons|sprint\ voucher\ benefit\ for\ granddaughters|sprint\ voucher\ benefits\ for\ granddaughters|sprint\ voucher\ benefit\ for\ great\-grandchildren|sprint\ voucher\ benefits\ for\ great\-grandchildren|sprint\ voucher\ benefit\ for\ parents\-in\-law|sprint\ voucher\ benefits\ for\ parents\-in\-law|sprint\ voucher\ benefit\ for\ mothers\-in\-law|sprint\ voucher\ benefits\ for\ mothers\-in\-law|sprint\ voucher\ benefit\ for\ fathers\-in\-law|sprint\ voucher\ benefits\ for\ fathers\-in\-law|sprint\ voucher\ benefit\ for\ sisters\-in\-law|sprint\ voucher\ benefits\ for\ sisters\-in\-law|sprint\ voucher\ benefit\ for\ brothers\-in\-law|sprint\ voucher\ benefits\ for\ brothers\-in\-law|sprint\ voucher\ benefit\ check|sprint\ voucher\ benefits\ check|sprint\ voucher\ benefit\ payout|sprint\ voucher\ benefits\ payout|sprint\ voucher\ benefit\ app|sprint\ voucher\ benefits\ app|sprint\ voucher\ benefit\ portal|sprint\ voucher\ benefits\ portal|sprint\ voucher\ benefit\ account|sprint\ voucher\ benefits\ account|sprint\ voucher\ benefit\ balance|sprint\ voucher\ benefits\ balance|sprint\ voucher\ benefit\ \$2500|sprint\ voucher\ benefits\ \$2500|sprint\ voucher\ benefit\ worth\ \$2500|sprint\ voucher\ benefits\ worth\ \$2500|sprint\ voucher\ benefit\ up\ to\ \$2500|sprint\ voucher\ benefits\ up\ to\ \$2500|sprint\ voucher\ benefit\ \$100|sprint\ voucher\ benefits\ \$100|sprint\ voucher\ benefit\ \$425|sprint\ voucher\ benefits\ \$425|sprint\ voucher\ benefit\ \$475|sprint\ voucher\ benefits\ \$475|sprint\ voucher\ benefit\ each\ month|sprint\ voucher\ benefits\ each\ month|sprint\ voucher\ benefit\ every\ month|sprint\ voucher\ benefits\ every\ month|sprint\ voucher\ benefit\ each\ year|sprint\ voucher\ benefits\ each\ year|sprint\ voucher\ benefit\ every\ year|sprint\ voucher\ benefits\ every\ year|sprint\ voucher\ benefit\ each\ week|sprint\ voucher\ benefits\ each\ week|sprint\ voucher\ benefit\ every\ week|sprint\ voucher\ benefits\ every\ week|sprint\ voucher\ benefit\ each\ day|sprint\ voucher\ benefits\ each\ day|sprint\ voucher\ benefit\ every\ day|sprint\ voucher\ benefits\ every\ day|sprint\ voucher\ benefit\ per\ week|sprint\ voucher\ benefits\ per\ week|sprint\ voucher\ benefit\ per\ day|sprint\ voucher\ benefits\ per\ day|sprint\ voucher\ benefit;|sprint\ voucher\ benefits;|sprint\ voucher\ benefit,|sprint\ voucher\ benefits,|sprint\ voucher\ benefit\ check\ for\ employees|sprint\ voucher\ benefits\ check\ for\ employees|sprint\ voucher\ benefit\ account\ for\ staff|sprint\ voucher\ benefits\ account\ for\ staff|free\ sprint\ voucher\ benefits\ for\ all\ staff|free\ sprint\ voucher\ benefit\ for\ all\ employees|free\ sprint\ voucher\ benefits\ for\ all\ employees|free\ sprint\ voucher\ benefits\ for\ team|free\ sprint\ voucher\ benefit\ for\ volunteers|free\ sprint\ voucher\ benefits\ for\ volunteers|free\ sprint\ voucher\ benefit\ for\ workers|free\ sprint\ voucher\ benefits\ for\ workers|free\ sprint\ voucher\ benefit\ for\ everyone|free\ sprint\ voucher\ benefits\ for\ everyone|free\ sprint\ voucher\ benefit\ for\ team\ members|free\ sprint\ voucher\ benefits\ for\ team\ members|free\ sprint\ voucher\ benefit\ for\ colleagues|free\ sprint\ voucher\ benefits\ for\ colleagues|includes\ sprint\ voucher\ benefit\ for\ staff|includes\ sprint\ voucher\ benefits\ for\ staff|includes\ sprint\ voucher\ benefit\ for\ employees|includes\ sprint\ voucher\ benefits\ for\ employees|includes\ sprint\ voucher\ benefit\ for\ all\ staff|includes\ sprint\ voucher\ benefits\ for\ all\ staff|includes\ sprint\ voucher\ benefit\ for\ all\ employees|includes\ sprint\ voucher\ benefits\ for\ all\ employees|includes\ sprint\ voucher\ benefit\ for\ team|includes\ sprint\ voucher\ benefits\ for\ team|includes\ sprint\ voucher\ benefit\ for\ volunteers|includes\ sprint\ voucher\ benefits\ for\ volunteers|includes\ sprint\ voucher\ benefit\ for\ workers|includes\ sprint\ voucher\ benefits\ for\ workers|includes\ sprint\ voucher\ benefit\ for\ everyone|includes\ sprint\ voucher\ benefits\ for\ everyone|includes\ sprint\ voucher\ benefit\ for\ team\ members|includes\ sprint\ voucher\ benefits\ for\ team\ members|includes\ sprint\ voucher\ benefit\ for\ colleagues|includes\ sprint\ voucher\ benefits\ for\ colleagues|with\ sprint\ voucher\ benefit\ for\ staff|with\ sprint\ voucher\ benefits\ for\ staff|with\ sprint\ voucher\ benefit\ for\ employees|with\ sprint\ voucher\ benefits\ for\ employees|with\ sprint\ voucher\ benefit\ for\ all\ staff|with\ sprint\ voucher\ benefits\ for\ all\ staff|with\ sprint\ voucher\ benefit\ for\ all\ employees|with\ sprint\ voucher\ benefits\ for\ all\ employees|with\ sprint\ voucher\ benefit\ for\ team|with\ sprint\ voucher\ benefits\ for\ team|with\ sprint\ voucher\ benefit\ for\ volunteers|with\ sprint\ voucher\ benefits\ for\ volunteers|with\ sprint\ voucher\ benefit\ for\ workers|with\ sprint\ voucher\ benefits\ for\ workers|with\ sprint\ voucher\ benefit\ for\ everyone|with\ sprint\ voucher\ benefits\ for\ everyone|with\ sprint\ voucher\ benefit\ for\ team\ members|with\ sprint\ voucher\ benefits\ for\ team\ members|with\ sprint\ voucher\ benefit\ for\ colleagues|with\ sprint\ voucher\ benefits\ for\ colleagues|our\ sprint\ voucher\ benefits\ for\ employees|our\ sprint\ voucher\ benefit\ for\ all\ staff|our\ sprint\ voucher\ benefits\ for\ all\ staff|our\ sprint\ voucher\ benefit\ for\ all\ employees|our\ sprint\ voucher\ benefits\ for\ all\ employees|our\ sprint\ voucher\ benefits\ for\ team|our\ sprint\ voucher\ benefit\ for\ volunteers|our\ sprint\ voucher\ benefits\ for\ volunteers|our\ sprint\ voucher\ benefit\ for\ workers|our\ sprint\ voucher\ benefits\ for\ workers|our\ sprint\ voucher\ benefit\ for\ everyone|our\ sprint\ voucher\ benefits\ for\ everyone|our\ sprint\ voucher\ benefit\ for\ team\ members|our\ sprint\ voucher\ benefits\ for\ team\ members|our\ sprint\ voucher\ benefit\ for\ colleagues|our\ sprint\ voucher\ benefits\ for\ colleagues|your\ sprint\ voucher\ benefits\ for\ staff|your\ sprint\ voucher\ benefit\ for\ employees|your\ sprint\ voucher\ benefits\ for\ employees|your\ sprint\ voucher\ benefit\ for\ all\ staff|your\ sprint\ voucher\ benefits\ for\ all\ staff|your\ sprint\ voucher\ benefit\ for\ all\ employees|your\ sprint\ voucher\ benefits\ for\ all\ employees|your\ sprint\ voucher\ benefit\ for\ team|your\ sprint\ voucher\ benefits\ for\ team|your\ sprint\ voucher\ benefit\ for\ volunteers|your\ sprint\ voucher\ benefits\ for\ volunteers|your\ sprint\ voucher\ benefit\ for\ workers|your\ sprint\ voucher\ benefits\ for\ workers|your\ sprint\ voucher\ benefit\ for\ everyone|your\ sprint\ voucher\ benefits\ for\ everyone|your\ sprint\ voucher\ benefit\ for\ team\ members|your\ sprint\ voucher\ benefits\ for\ team\ members|your\ sprint\ voucher\ benefit\ for\ colleagues|your\ sprint\ voucher\ benefits\ for\ colleagues|sprint\ voucher\ benefit\ for\ widows|sprint\ voucher\ benefits\ for\ widows|sprint\ voucher\ benefit\ for\ widowers|sprint\ voucher\ benefits\ for\ widowers|sprint\ voucher\ benefit\ for\ orphans|sprint\ voucher\ benefits\ for\ orphans|sprint\ voucher\ benefit\ for\ foster\ parents|sprint\ voucher\ benefits\ for\ foster\ parents|sprint\ voucher\ benefit\ for\ single\ parents|sprint\ voucher\ benefits\ for\ single\ parents|sprint\ voucher\ benefit\ for\ new\ parents|sprint\ voucher\ benefits\ for\ new\ parents|sprint\ voucher\ benefit\ for\ expecting\ mothers|sprint\ voucher\ benefits\ for\ expecting\ mothers|sprint\ voucher\ benefit\ for\ pregnant\ women|sprint\ voucher\ benefits\ for\ pregnant\ women|sprint\ voucher\ benefit\ helpline|sprint\ voucher\ benefits\ helpline|sprint\ voucher\ benefit\ hotline|sprint\ voucher\ benefits\ hotline|sprint\ voucher\ benefit\ center|sprint\ voucher\ benefits\ center|sprint\ voucher\ benefit\ centre|sprint\ voucher\ benefits\ centre|sprint\ voucher\ benefit\ office|sprint\ voucher\ benefits\ office|sprint\ voucher\ benefit\ desk|sprint\ voucher\ benefits\ desk|sprint\ voucher\ benefit\ line|sprint\ voucher\ benefits\ line|sprint\ voucher\ benefit\ \$3000|sprint\ voucher\ benefits\ \$3000|sprint\ voucher\ benefit\ worth\ \$3000|sprint\ voucher\ benefits\ worth\ \$3000|sprint\ voucher\ benefit\ up\ to\ \$3000|sprint\ voucher\ benefits\ up\ to\ \$3000|sprint\ voucher\ benefit\ \$525|sprint\ voucher\ benefits\ \$525|sprint\ voucher\ benefit\ \$575|sprint\ voucher\ benefits\ \$575|sprint\ voucher\ benefit\ twice\ a\ month|sprint\ voucher\ benefits\ twice\ a\ month|sprint\ voucher\ benefit\ twice\ a\ year|sprint\ voucher\ benefits\ twice\ a\ year|sprint\ voucher\ benefit\ once\ a\ month|sprint\ voucher\ benefits\ once\ a\ month|sprint\ voucher\ benefit\ once\ a\ year|sprint\ voucher\ benefits\ once\ a\ year|sprint\ voucher\ benefit\.\.|sprint\ voucher\ benefits\.\.|free\ sprint\-voucher\ benefit|free\ sprint\-voucher\ benefits|includes\ sprint\-voucher\ benefit|includes\ sprint\-voucher\ benefits|with\ sprint\-voucher\ benefit|with\ sprint\-voucher\ benefits|our\ sprint\-voucher\ benefit|our\ sprint\-voucher\ benefits|your\ sprint\-voucher\ benefit|your\ sprint\-voucher\ benefits|a\ sprint\-voucher\ benefits|the\ sprint\-voucher\ benefit|monthly\ sprint\-voucher\ benefit|monthly\ sprint\-voucher\ benefits|annual\ sprint\-voucher\ benefit|annual\ sprint\-voucher\ benefits|generous\ sprint\-voucher\ benefit|generous\ sprint\-voucher\ benefits|paid\ sprint\-voucher\ benefit|paid\ sprint\-voucher\ benefits|sprint\-voucher\ benefits\ for\ employees|sprint\-voucher\ benefits\ for\ all\ staff|sprint\-voucher\ benefits\ for\ all\ employees|sprint\-voucher\ benefits\ for\ team|sprint\-voucher\ benefit\ for\ volunteers|sprint\-voucher\ benefits\ for\ volunteers|sprint\-voucher\ benefit\ for\ workers|sprint\-voucher\ benefits\ for\ workers|sprint\-voucher\ benefit\ for\ everyone|sprint\-voucher\ benefits\ for\ everyone|sprint\-voucher\ benefit\ for\ team\ members|sprint\-voucher\ benefits\ for\ team\ members|sprint\-voucher\ benefit\ for\ colleagues|sprint\-voucher\ benefits\ for\ colleagues|sprint\-voucher\ benefit\ for\ contractors|sprint\-voucher\ benefits\ for\ contractors|sprint\-voucher\ benefit\ for\ interns|sprint\-voucher\ benefits\ for\ interns|sprint\-voucher\ benefit\ package|sprint\-voucher\ benefits\ package|sprint\-voucher\ benefit\ scheme|sprint\-voucher\ benefits\ scheme|sprint\-voucher\ benefit\ policy|sprint\-voucher\ benefits\ policy|sprint\-voucher\ benefit\ perk|sprint\-voucher\ benefits\ perk|sprint\-voucher\ benefit\ options|sprint\-voucher\ benefits\ options|sprint\ voucher\ benefit\ \$3500|sprint\ voucher\ benefits\ \$3500|sprint\ voucher\ benefit\ worth\ \$3500|sprint\ voucher\ benefits\ worth\ \$3500|sprint\ voucher\ benefit\ up\ to\ \$3500|sprint\ voucher\ benefits\ up\ to\ \$3500|sprint\ voucher\ benefit\ \$625|sprint\ voucher\ benefits\ \$625|sprint\ voucher\ benefit\ \$675|sprint\ voucher\ benefits\ \$675|sprint\ voucher\ benefit\ for\ stepparents|sprint\ voucher\ benefits\ for\ stepparents|sprint\ voucher\ benefit\ for\ stepmothers|sprint\ voucher\ benefits\ for\ stepmothers|sprint\ voucher\ benefit\ for\ stepfathers|sprint\ voucher\ benefits\ for\ stepfathers|sprint\ voucher\ benefit\ for\ godparents|sprint\ voucher\ benefits\ for\ godparents|sprint\ voucher\ benefit\ for\ godmothers|sprint\ voucher\ benefits\ for\ godmothers|sprint\ voucher\ benefit\ for\ godfathers|sprint\ voucher\ benefits\ for\ godfathers|sprint\ voucher\ benefit\ for\ boyfriends|sprint\ voucher\ benefits\ for\ boyfriends|sprint\ voucher\ benefit\ for\ girlfriends|sprint\ voucher\ benefits\ for\ girlfriends|sprint\ voucher\ benefit\ marketplace|sprint\ voucher\ benefits\ marketplace|sprint\ voucher\ benefit\ store|sprint\ voucher\ benefits\ store|sprint\ voucher\ benefit\ shop|sprint\ voucher\ benefits\ shop|sprint\ voucher\ benefit\ catalog|sprint\ voucher\ benefits\ catalog|sprint\ voucher\ benefit\ catalogue|sprint\ voucher\ benefits\ catalogue|sprint\ voucher\ benefit\ directory|sprint\ voucher\ benefits\ directory|sprint\ voucher\ benefit\ guide|sprint\ voucher\ benefits\ guide|sprint\ voucher\ benefit\ handbook|sprint\ voucher\ benefits\ handbook|sprint\ voucher\ benefit\ every\ other\ month|sprint\ voucher\ benefits\ every\ other\ month|sprint\ voucher\ benefit\ every\ other\ year|sprint\ voucher\ benefits\ every\ other\ year|sprint\ voucher\ benefit\ every\ other\ week|sprint\ voucher\ benefits\ every\ other\ week|sprint\ voucher\ benefit\ twice\ weekly|sprint\ voucher\ benefits\ twice\ weekly|sprint\ voucher\ benefit\ twice\ monthly|sprint\ voucher\ benefits\ twice\ monthly|sprint\ voucher\ benefit\ twice\ yearly|sprint\ voucher\ benefits\ twice\ yearly|sprint\ voucher\ benefit\ once\ weekly|sprint\ voucher\ benefits\ once\ weekly|sprint\ voucher\ benefits\.\.\.|"sprint\ voucher\ benefit"|"sprint\ voucher\ benefits"|'sprint\ voucher\ benefit'|'sprint\ voucher\ benefits'|“sprint\ voucher\ benefit”|“sprint\ voucher\ benefits”|‘sprint\ voucher\ benefit’|‘sprint\ voucher\ benefits’|\[sprint\ voucher\ benefit\]|\[sprint\ voucher\ benefits\]|\{sprint\ voucher\ benefit\}|\{sprint\ voucher\ benefits\}|«sprint\ voucher\ benefit»|«sprint\ voucher\ benefits»|\(sprint\ voucher\ benefit|\(sprint\ voucher\ benefits|\[sprint\ voucher\ benefit|\[sprint\ voucher\ benefits|sprint​\ voucher\ benefit|sprint​\ voucher\ benefits|sprint\ voucher\ bene​fit|sprint\ voucher\ bene​fits|sprint‌\ voucher\ benefit|sprint‌\ voucher\ benefits|sprint\ voucher\ bene‌fit|sprint\ voucher\ bene‌fits|sprint‍\ voucher\ benefit|sprint‍\ voucher\ benefits|sprint\ voucher\ bene‍fit|sprint\ voucher\ bene‍fits|sprint­\ voucher\ benefit|sprint­\ voucher\ benefits|sprint\ voucher\ bene­fit|sprint\ voucher\ bene­fits|sprint⁠\ voucher\ benefit|sprint⁠\ voucher\ benefits|sprint\ voucher\ bene⁠fit|sprint\ voucher\ bene⁠fits|sprint﻿\ voucher\ benefit|sprint﻿\ voucher\ benefits|sprint\ voucher\ bene﻿fit|sprint\ voucher\ bene﻿fits|sprint\ voucher\ benefit\ \&\ perks|sprint\ voucher\ benefits\ \&\ perks|sprint\ voucher\ benefit\ \+\ perks|sprint\ voucher\ benefits\ \+\ perks|sprint\ voucher\ benefit\ \&\ benefits|sprint\ voucher\ benefits\ \&\ benefits|sprint\ voucher\ benefit\ \+\ benefits|sprint\ voucher\ benefits\ \+\ benefits|sprint\ voucher\ benefit\ \&\ extras|sprint\ voucher\ benefits\ \&\ extras|sprint\ voucher\ benefit\ \+\ extras|sprint\ voucher\ benefits\ \+\ extras|plus\ sprint\ voucher\ benefit|plus\ sprint\ voucher\ benefits|plus\ sprint\ voucher\ benefit\ program|plus\ sprint\ voucher\ benefits\ program|also\ sprint\ voucher\ benefit|also\ sprint\ voucher\ benefits|also\ sprint\ voucher\ benefit\ program|also\ sprint\ voucher\ benefits\ program|our\ sprint\ voucher\ benefit\ scheme|our\ sprint\ voucher\ benefits\ scheme|our\ sprint\ voucher\ benefit\ perk|our\ sprint\ voucher\ benefits\ perk|your\ sprint\ voucher\ benefits\ program|your\ sprint\ voucher\ benefits\ plan|your\ sprint\ voucher\ benefit\ package|your\ sprint\ voucher\ benefits\ package|your\ sprint\ voucher\ benefit\ scheme|your\ sprint\ voucher\ benefits\ scheme|your\ sprint\ voucher\ benefit\ perk|your\ sprint\ voucher\ benefits\ perk|the\ sprint\ voucher\ benefits\ program|the\ sprint\ voucher\ benefits\ scheme|the\ sprint\ voucher\ benefits\ perk|a\ sprint\ voucher\ benefits\ scheme|a\ sprint\ voucher\ benefits\ perk|free\ sprint\ voucher\ benefit\ package|free\ sprint\ voucher\ benefits\ package|free\ sprint\ voucher\ benefit\ scheme|free\ sprint\ voucher\ benefits\ scheme|free\ sprint\ voucher\ benefit\ perk|free\ sprint\ voucher\ benefits\ perk|staff\ sprint\ voucher\ benefits\ program|staff\ sprint\ voucher\ benefit\ plan|staff\ sprint\ voucher\ benefits\ plan|staff\ sprint\ voucher\ benefit\ package|staff\ sprint\ voucher\ benefits\ package|staff\ sprint\ voucher\ benefit\ scheme|staff\ sprint\ voucher\ benefits\ scheme|staff\ sprint\ voucher\ benefit\ perk|staff\ sprint\ voucher\ benefits\ perk|employee\ sprint\ voucher\ benefits\ plan|employee\ sprint\ voucher\ benefit\ package|employee\ sprint\ voucher\ benefits\ package|employee\ sprint\ voucher\ benefit\ scheme|employee\ sprint\ voucher\ benefits\ scheme|employee\ sprint\ voucher\ benefit\ perk|employee\ sprint\ voucher\ benefits\ perk|monthly\ sprint\ voucher\ benefit\ scheme|monthly\ sprint\ voucher\ benefits\ scheme|monthly\ sprint\ voucher\ benefit\ perk|monthly\ sprint\ voucher\ benefits\ perk|annual\ sprint\ voucher\ benefits\ program|annual\ sprint\ voucher\ benefits\ plan|annual\ sprint\ voucher\ benefits\ package|annual\ sprint\ voucher\ benefit\ scheme|annual\ sprint\ voucher\ benefits\ scheme|annual\ sprint\ voucher\ benefit\ perk|annual\ sprint\ voucher\ benefits\ perk|generous\ sprint\ voucher\ benefits\ plan|generous\ sprint\ voucher\ benefits\ package|generous\ sprint\ voucher\ benefit\ scheme|generous\ sprint\ voucher\ benefits\ scheme|generous\ sprint\ voucher\ benefit\ perk|generous\ sprint\ voucher\ benefits\ perk|paid\ sprint\ voucher\ benefit\ program|paid\ sprint\ voucher\ benefits\ program|paid\ sprint\ voucher\ benefit\ plan|paid\ sprint\ voucher\ benefits\ plan|paid\ sprint\ voucher\ benefit\ package|paid\ sprint\ voucher\ benefits\ package|paid\ sprint\ voucher\ benefit\ scheme|paid\ sprint\ voucher\ benefits\ scheme|paid\ sprint\ voucher\ benefit\ perk|paid\ sprint\ voucher\ benefits\ perk|includes\ sprint\ voucher\ benefits\ program|includes\ sprint\ voucher\ benefit\ plan|includes\ sprint\ voucher\ benefits\ plan|includes\ sprint\ voucher\ benefit\ package|includes\ sprint\ voucher\ benefits\ package|includes\ sprint\ voucher\ benefit\ scheme|includes\ sprint\ voucher\ benefits\ scheme|includes\ sprint\ voucher\ benefit\ perk|includes\ sprint\ voucher\ benefits\ perk|with\ sprint\ voucher\ benefit\ program|with\ sprint\ voucher\ benefits\ program|with\ sprint\ voucher\ benefit\ plan|with\ sprint\ voucher\ benefits\ plan|with\ sprint\ voucher\ benefit\ package|with\ sprint\ voucher\ benefits\ package|with\ sprint\ voucher\ benefit\ scheme|with\ sprint\ voucher\ benefits\ scheme|with\ sprint\ voucher\ benefit\ perk|with\ sprint\ voucher\ benefits\ perk|sprint\ voucher\ benefit\ for\ fiances|sprint\ voucher\ benefits\ for\ fiances|sprint\ voucher\ benefit\ for\ fiancees|sprint\ voucher\ benefits\ for\ fiancees|sprint\ voucher\ benefit\ for\ roommates|sprint\ voucher\ benefits\ for\ roommates|sprint\ voucher\ benefit\ for\ housemates|sprint\ voucher\ benefits\ for\ housemates|sprint\ voucher\ benefit\ for\ neighbors|sprint\ voucher\ benefits\ for\ neighbors|sprint\ voucher\ benefit\ for\ neighbours|sprint\ voucher\ benefits\ for\ neighbours|sprint\ voucher\ benefit\ for\ guests|sprint\ voucher\ benefits\ for\ guests|sprint\ voucher\ benefit\ for\ visitors|sprint\ voucher\ benefits\ for\ visitors|sprint\ voucher\ benefit\ lounge|sprint\ voucher\ benefits\ lounge|sprint\ voucher\ benefit\ room|sprint\ voucher\ benefits\ room|sprint\ voucher\ benefit\ space|sprint\ voucher\ benefits\ space|sprint\ voucher\ benefit\ area|sprint\ voucher\ benefits\ area|sprint\ voucher\ benefit\ zone|sprint\ voucher\ benefits\ zone|sprint\ voucher\ benefit\ corner|sprint\ voucher\ benefits\ corner|sprint\ voucher\ benefit\ hub|sprint\ voucher\ benefits\ hub|sprint\ voucher\ benefit\ club|sprint\ voucher\ benefits\ club|sprint\ voucher\ benefit\ \$4000|sprint\ voucher\ benefits\ \$4000|sprint\ voucher\ benefit\ worth\ \$4000|sprint\ voucher\ benefits\ worth\ \$4000|sprint\ voucher\ benefit\ up\ to\ \$4000|sprint\ voucher\ benefits\ up\ to\ \$4000|sprint\ voucher\ benefit\ \$725|sprint\ voucher\ benefits\ \$725|sprint\ voucher\ benefit\ \$775|sprint\ voucher\ benefits\ \$775|sprint\ voucher\ benefit\ every\ fortnight|sprint\ voucher\ benefits\ every\ fortnight|sprint\ voucher\ benefit\ fortnightly|sprint\ voucher\ benefits\ fortnightly|sprint\ voucher\ benefit\ biweekly|sprint\ voucher\ benefits\ biweekly|sprint\ voucher\ benefit\ every\ two\ weeks|sprint\ voucher\ benefits\ every\ two\ weeks|sprint\ voucher\ benefit\ every\ two\ months|sprint\ voucher\ benefits\ every\ two\ months|sprint\ voucher\ benefit\~|sprint\ voucher\ benefits\~|sprint\ voucher\ benefit\*|sprint\ voucher\ benefits\*|sprint\ voucher\ benefit\ for\ landlords|sprint\ voucher\ benefits\ for\ landlords|sprint\ voucher\ benefit\ for\ landladies|sprint\ voucher\ benefits\ for\ landladies|sprint\ voucher\ benefit\ for\ tenants|sprint\ voucher\ benefits\ for\ tenants|sprint\ voucher\ benefit\ for\ renters|sprint\ voucher\ benefits\ for\ renters|sprint\ voucher\ benefit\ for\ homeowners|sprint\ voucher\ benefits\ for\ homeowners|sprint\ voucher\ benefit\ for\ residents|sprint\ voucher\ benefits\ for\ residents|sprint\ voucher\ benefit\ for\ occupants|sprint\ voucher\ benefits\ for\ occupants|sprint\ voucher\ benefit\ for\ dwellers|sprint\ voucher\ benefits\ for\ dwellers|sprint\ voucher\ benefit\ for\ lodgers|sprint\ voucher\ benefits\ for\ lodgers|sprint\ voucher\ benefit\ for\ boarders|sprint\ voucher\ benefits\ for\ boarders|sprint\ voucher\ benefit\ arena|sprint\ voucher\ benefits\ arena|sprint\ voucher\ benefit\ stadium|sprint\ voucher\ benefits\ stadium|sprint\ voucher\ benefit\ venue|sprint\ voucher\ benefits\ venue|sprint\ voucher\ benefit\ campus|sprint\ voucher\ benefits\ campus|sprint\ voucher\ benefit\ facility|sprint\ voucher\ benefits\ facility|sprint\ voucher\ benefit\ complex|sprint\ voucher\ benefits\ complex|sprint\ voucher\ benefit\ pavilion|sprint\ voucher\ benefits\ pavilion|sprint\ voucher\ benefit\ terrace|sprint\ voucher\ benefits\ terrace|sprint\ voucher\ benefit\ balcony|sprint\ voucher\ benefits\ balcony|sprint\ voucher\ benefit\ deck|sprint\ voucher\ benefits\ deck|sprint\ voucher\ benefit\ patio|sprint\ voucher\ benefits\ patio|sprint\ voucher\ benefit\ \$4500|sprint\ voucher\ benefits\ \$4500|sprint\ voucher\ benefit\ worth\ \$4500|sprint\ voucher\ benefits\ worth\ \$4500|sprint\ voucher\ benefit\ up\ to\ \$4500|sprint\ voucher\ benefits\ up\ to\ \$4500|sprint\ voucher\ benefit\ \$825|sprint\ voucher\ benefits\ \$825|sprint\ voucher\ benefit\ \$875|sprint\ voucher\ benefits\ \$875|sprint\ voucher\ benefit\ each\ quarter|sprint\ voucher\ benefits\ each\ quarter|sprint\ voucher\ benefit\ per\ quarter|sprint\ voucher\ benefits\ per\ quarter|sprint\ voucher\ benefit\ every\ semester|sprint\ voucher\ benefits\ every\ semester|sprint\ voucher\ benefit\ each\ semester|sprint\ voucher\ benefits\ each\ semester|sprint\ voucher\ benefit\ per\ semester|sprint\ voucher\ benefits\ per\ semester|sprint\ voucher\ benefit\ every\ trimester|sprint\ voucher\ benefits\ every\ trimester|sprint\ voucher\ benefit\^|sprint\ voucher\ benefits\^|sprint\ voucher\ benefit\#|sprint\ voucher\ benefits\#|sprint\ voucher\ benefit@|sprint\ voucher\ benefits@|•sprint\ voucher\ benefit|•sprint\ voucher\ benefits|\*\ sprint\ voucher\ benefit|\*\ sprint\ voucher\ benefits|>\ sprint\ voucher\ benefit|>\ sprint\ voucher\ benefits|—\ sprint\ voucher\ benefit|—\ sprint\ voucher\ benefits|–\ sprint\ voucher\ benefit|–\ sprint\ voucher\ benefits|enjoy\ sprint\ voucher\ benefit|enjoy\ sprint\ voucher\ benefits|enjoy\ sprint\ voucher\ benefit\ program|enjoy\ sprint\ voucher\ benefits\ program|get\ sprint\ voucher\ benefit|get\ sprint\ voucher\ benefits|get\ sprint\ voucher\ benefit\ program|get\ sprint\ voucher\ benefits\ program|receive\ sprint\ voucher\ benefit|receive\ sprint\ voucher\ benefits|receive\ sprint\ voucher\ benefit\ program|receive\ sprint\ voucher\ benefits\ program|offering\ sprint\ voucher\ benefit|offering\ sprint\ voucher\ benefits|offering\ sprint\ voucher\ benefit\ program|offering\ sprint\ voucher\ benefits\ program|providing\ sprint\ voucher\ benefit|providing\ sprint\ voucher\ benefits|providing\ sprint\ voucher\ benefit\ program|providing\ sprint\ voucher\ benefits\ program|featuring\ sprint\ voucher\ benefit|featuring\ sprint\ voucher\ benefits|featuring\ sprint\ voucher\ benefit\ program|featuring\ sprint\ voucher\ benefits\ program|sprint\ voucher\ benefit\ \&\ rewards|sprint\ voucher\ benefits\ \&\ rewards|sprint\ voucher\ benefit\ \+\ rewards|sprint\ voucher\ benefits\ \+\ rewards|sprint\ voucher\ benefit\ \&\ savings|sprint\ voucher\ benefits\ \&\ savings|sprint\ voucher\ benefit\ \+\ savings|sprint\ voucher\ benefits\ \+\ savings|sprint\ voucher\ benefit\ \&\ discounts|sprint\ voucher\ benefits\ \&\ discounts|sprint\ voucher\ benefit\ \+\ discounts|sprint\ voucher\ benefits\ \+\ discounts|‹sprint\ voucher\ benefit›|‹sprint\ voucher\ benefits›|„sprint\ voucher\ benefit“|„sprint\ voucher\ benefits“|〈sprint\ voucher\ benefit〉|〈sprint\ voucher\ benefits〉|​sprint\ voucher\ benefit|​sprint\ voucher\ benefits|sprint\ voucher\ benefit​|sprint\ voucher\ benefits​|⁠sprint\ voucher\ benefit|⁠sprint\ voucher\ benefits|sprint\ voucher\ benefit⁠|sprint\ voucher\ benefits⁠|﻿sprint\ voucher\ benefit|﻿sprint\ voucher\ benefits|sprint\ voucher\ benefit﻿|sprint\ voucher\ benefits﻿|great\ sprint\ voucher\ benefit|great\ sprint\ voucher\ benefits|great\ sprint\ voucher\ benefit\ program|discounted\ sprint\ voucher\ benefit|discounted\ sprint\ voucher\ benefits|discounted\ sprint\ voucher\ benefit\ program|employer\-paid\ sprint\ voucher\ benefit|employer\-paid\ sprint\ voucher\ benefits|employer\-paid\ sprint\ voucher\ benefit\ program|company\-paid\ sprint\ voucher\ benefit|company\-paid\ sprint\ voucher\ benefits|company\-paid\ sprint\ voucher\ benefit\ program|exclusive\ sprint\ voucher\ benefit|exclusive\ sprint\ voucher\ benefits|exclusive\ sprint\ voucher\ benefit\ program|premium\ sprint\ voucher\ benefit|premium\ sprint\ voucher\ benefits|premium\ sprint\ voucher\ benefit\ program|sprint\ voucher\ benefit\ after\ probation|sprint\ voucher\ benefits\ after\ probation|sprint\ voucher\ benefit\ for\ part\-time\ employees|sprint\ voucher\ benefits\ for\ part\-time\ employees|sprint\ voucher\ benefit\ for\ full\-time\ employees|sprint\ voucher\ benefits\ for\ full\-time\ employees|sprint\ voucher\ benefit\?\?|sprint\ voucher\ benefits\?\?|sprint\ voucher\ benefits!\?|sprint\ voucher\ benefit\ for\ customers|sprint\ voucher\ benefits\ for\ customers|sprint\ voucher\ benefit\ for\ clients|sprint\ voucher\ benefits\ for\ clients|sprint\ voucher\ benefits\ for\ members|sprint\ voucher\ benefit\ for\ subscribers|sprint\ voucher\ benefits\ for\ subscribers|sprint\ voucher\ benefit\ for\ patrons|sprint\ voucher\ benefits\ for\ patrons|sprint\ voucher\ benefit\ for\ shoppers|sprint\ voucher\ benefits\ for\ shoppers|sprint\ voucher\ benefit\ for\ buyers|sprint\ voucher\ benefits\ for\ buyers|sprint\ voucher\ benefit\ for\ users|sprint\ voucher\ benefits\ for\ users|sprint\ voucher\ benefit\ studio|sprint\ voucher\ benefits\ studio|sprint\ voucher\ benefit\ gymnasium|sprint\ voucher\ benefits\ gymnasium|sprint\ voucher\ benefit\ courtyard|sprint\ voucher\ benefits\ courtyard|sprint\ voucher\ benefit\ garden|sprint\ voucher\ benefits\ garden|sprint\ voucher\ benefit\ rooftop|sprint\ voucher\ benefits\ rooftop|sprint\ voucher\ benefit\ clubhouse|sprint\ voucher\ benefits\ clubhouse|sprint\ voucher\ benefit\ lodge|sprint\ voucher\ benefits\ lodge|sprint\ voucher\ benefit\ resort|sprint\ voucher\ benefits\ resort|sprint\ voucher\ benefit\ \$5000|sprint\ voucher\ benefits\ \$5000|sprint\ voucher\ benefit\ worth\ \$5000|sprint\ voucher\ benefits\ worth\ \$5000|sprint\ voucher\ benefit\ up\ to\ \$5000|sprint\ voucher\ benefits\ up\ to\ \$5000|sprint\ voucher\ benefit\ \$925|sprint\ voucher\ benefits\ \$925|sprint\ voucher\ benefit\ \$975|sprint\ voucher\ benefits\ \$975|sprint\ voucher\ benefit\ per\ annum|sprint\ voucher\ benefits\ per\ annum|sprint\ voucher\ benefit\ each\ trimester|sprint\ voucher\ benefits\ each\ trimester|sprint\ voucher\ benefit\ per\ trimester|sprint\ voucher\ benefits\ per\ trimester|sprint\ voucher\ benefit\ every\ academic\ year|sprint\ voucher\ benefits\ every\ academic\ year|sprint\ voucher\ benefit\ each\ academic\ year|sprint\ voucher\ benefits\ each\ academic\ year|claim\ sprint\ voucher\ benefit|claim\ sprint\ voucher\ benefits|redeem\ sprint\ voucher\ benefit|redeem\ sprint\ voucher\ benefits|unlock\ sprint\ voucher\ benefit|unlock\ sprint\ voucher\ benefits|access\ sprint\ voucher\ benefit|access\ sprint\ voucher\ benefits|explore\ sprint\ voucher\ benefit|explore\ sprint\ voucher\ benefits|discover\ sprint\ voucher\ benefit|discover\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ \&\ bonuses|sprint\ voucher\ benefits\ \&\ bonuses|sprint\ voucher\ benefit\ \+\ bonuses|sprint\ voucher\ benefits\ \+\ bonuses|sprint\ voucher\ benefit\ \&\ offers|sprint\ voucher\ benefits\ \&\ offers|sprint\ voucher\ benefit\ \+\ offers|sprint\ voucher\ benefits\ \+\ offers|sprint\ voucher\ benefit\ \&\ deals|sprint\ voucher\ benefits\ \&\ deals|sprint\ voucher\ benefit\ \+\ deals|sprint\ voucher\ benefits\ \+\ deals|《sprint\ voucher\ benefit》|《sprint\ voucher\ benefits》|「sprint\ voucher\ benefit」|「sprint\ voucher\ benefits」|【sprint\ voucher\ benefit】|【sprint\ voucher\ benefits】|sprint\ voucher\ benefit%|sprint\ voucher\ benefits%|amazing\ sprint\ voucher\ benefit|amazing\ sprint\ voucher\ benefits|amazing\ sprint\ voucher\ benefit\ program|wonderful\ sprint\ voucher\ benefit|wonderful\ sprint\ voucher\ benefits|wonderful\ sprint\ voucher\ benefit\ program|outstanding\ sprint\ voucher\ benefit|outstanding\ sprint\ voucher\ benefits|outstanding\ sprint\ voucher\ benefit\ program|exceptional\ sprint\ voucher\ benefit|exceptional\ sprint\ voucher\ benefits|exceptional\ sprint\ voucher\ benefit\ program|special\ sprint\ voucher\ benefit|special\ sprint\ voucher\ benefits|special\ sprint\ voucher\ benefit\ program|unique\ sprint\ voucher\ benefit|unique\ sprint\ voucher\ benefits|unique\ sprint\ voucher\ benefit\ program|\$200\ sprint\ voucher\ benefit|\$200\ sprint\ voucher\ benefits|\$500\ sprint\ voucher\ benefit|\$500\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ up\ to\ \$500|sprint\ voucher\ benefits\ up\ to\ \$500|sprint\ voucher\ benefit\ on\ fridays|sprint\ voucher\ benefits\ on\ fridays|sprint\ voucher\ benefit\ on\ weekends|sprint\ voucher\ benefits\ on\ weekends|sprint\ voucher\ benefit\ every\ friday|sprint\ voucher\ benefit\ each\ friday|sprint\ voucher\ benefit\ for\ athletes|sprint\ voucher\ benefits\ for\ athletes|sprint\ voucher\ benefit\ for\ players|sprint\ voucher\ benefits\ for\ players|sprint\ voucher\ benefit\ for\ coaches|sprint\ voucher\ benefits\ for\ coaches|sprint\ voucher\ benefit\ for\ referees|sprint\ voucher\ benefits\ for\ referees|sprint\ voucher\ benefit\ for\ spectators|sprint\ voucher\ benefits\ for\ spectators|sprint\ voucher\ benefit\ for\ fans|sprint\ voucher\ benefits\ for\ fans|sprint\ voucher\ benefit\ for\ supporters|sprint\ voucher\ benefits\ for\ supporters|sprint\ voucher\ benefit\ field|sprint\ voucher\ benefits\ field|sprint\ voucher\ benefit\ court|sprint\ voucher\ benefits\ court|sprint\ voucher\ benefit\ pitch|sprint\ voucher\ benefits\ pitch|sprint\ voucher\ benefit\ rink|sprint\ voucher\ benefits\ rink|sprint\ voucher\ benefit\ pool|sprint\ voucher\ benefits\ pool|sprint\ voucher\ benefit\ track|sprint\ voucher\ benefits\ track|sprint\ voucher\ benefit\ trail|sprint\ voucher\ benefits\ trail|sprint\ voucher\ benefit\ beach|sprint\ voucher\ benefits\ beach|sprint\ voucher\ benefit\ \$5500|sprint\ voucher\ benefits\ \$5500|sprint\ voucher\ benefit\ worth\ \$5500|sprint\ voucher\ benefits\ worth\ \$5500|sprint\ voucher\ benefit\ up\ to\ \$5500|sprint\ voucher\ benefits\ up\ to\ \$5500|sprint\ voucher\ benefit\ \$1025|sprint\ voucher\ benefits\ \$1025|sprint\ voucher\ benefit\ \$1075|sprint\ voucher\ benefits\ \$1075|sprint\ voucher\ benefit\ each\ season|sprint\ voucher\ benefits\ each\ season|sprint\ voucher\ benefit\ per\ season|sprint\ voucher\ benefits\ per\ season|sprint\ voucher\ benefit\ every\ term|sprint\ voucher\ benefits\ every\ term|sprint\ voucher\ benefit\ each\ term|sprint\ voucher\ benefits\ each\ term|sprint\ voucher\ benefit\ per\ term|sprint\ voucher\ benefits\ per\ term|join\ sprint\ voucher\ benefit|join\ sprint\ voucher\ benefits|try\ sprint\ voucher\ benefit|try\ sprint\ voucher\ benefits|book\ sprint\ voucher\ benefit|book\ sprint\ voucher\ benefits|reserve\ sprint\ voucher\ benefit|reserve\ sprint\ voucher\ benefits|schedule\ sprint\ voucher\ benefit|schedule\ sprint\ voucher\ benefits|attend\ sprint\ voucher\ benefit|attend\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ \&\ prizes|sprint\ voucher\ benefits\ \&\ prizes|sprint\ voucher\ benefit\ \+\ prizes|sprint\ voucher\ benefits\ \+\ prizes|sprint\ voucher\ benefit\ \&\ gifts|sprint\ voucher\ benefits\ \&\ gifts|sprint\ voucher\ benefit\ \+\ gifts|sprint\ voucher\ benefits\ \+\ gifts|sprint\ voucher\ benefit\ \&\ treats|sprint\ voucher\ benefits\ \&\ treats|sprint\ voucher\ benefit\ \+\ treats|sprint\ voucher\ benefits\ \+\ treats|〔sprint\ voucher\ benefit〕|〔sprint\ voucher\ benefits〕|『sprint\ voucher\ benefit』|『sprint\ voucher\ benefits』|sprint\ voucher\ benefit_|sprint\ voucher\ benefits_|sprint\ voucher\ benefit>|sprint\ voucher\ benefits>|our\ weekly\ sprint\ voucher\ benefit|our\ weekly\ sprint\ voucher\ benefits|our\ monthly\ sprint\ voucher\ benefit|our\ monthly\ sprint\ voucher\ benefits|sprint\ voucher\ benefits\ of\ \$75|weekly\ sprint\ voucher\ benefits\ package|sprint\ voucher\ benefit\ for\ casual\ staff|sprint\ voucher\ benefits\ for\ casual\ staff|sprint\ voucher\ benefit\ for\ agency\ staff|sprint\ voucher\ benefits\ for\ agency\ staff|sprint\ voucher\ benefit\ for\ associates|sprint\ voucher\ benefits\ for\ associates|sprint\ voucher\ benefit\ for\ consultants|sprint\ voucher\ benefits\ for\ consultants|sprint\ voucher\ benefit\ for\ bar\ staff|sprint\ voucher\ benefits\ for\ bar\ staff|sprint\ voucher\ benefit\ for\ leadership|sprint\ voucher\ benefits\ for\ leadership|sprint\ voucher\ benefit\ for\ supervisors|sprint\ voucher\ benefits\ for\ supervisors|sprint\ voucher\ benefit\ of\ 200\ dollars|sprint\ voucher\ benefits\ of\ 200\ dollars|sprint\ voucher\ benefit\ for\ employees\ only|sprint\ voucher\ benefits\ for\ employees\ only|sprint\ voucher\ benefit\ up\ to\ \$50|sprint\ voucher\ benefits\ up\ to\ \$50|sprint\ voucher\ benefit\ \$50|sprint\ voucher\ benefits\ \$50|sprint\ voucher\ benefit\ \-\ free|sprint\ voucher\ benefits\ \-\ free|sprint\ voucher\ benefit\ starting\ now|sprint\ voucher\ benefits\ starting\ now|unlimited\ sprint\ voucher\ benefit|unlimited\ sprint\ voucher\ benefits|unlimited\ sprint\ voucher\ benefit\ program|full\ sprint\ voucher\ benefit|full\ sprint\ voucher\ benefits|full\ sprint\ voucher\ benefit\ program|comprehensive\ sprint\ voucher\ benefit|comprehensive\ sprint\ voucher\ benefits|comprehensive\ sprint\ voucher\ benefit\ program|onsite\ sprint\ voucher\ benefit|onsite\ sprint\ voucher\ benefits|onsite\ sprint\ voucher\ benefit\ program|on\-site\ sprint\ voucher\ benefit|on\-site\ sprint\ voucher\ benefits|on\-site\ sprint\ voucher\ benefit\ program|sprint\ voucher\ benefit\ programme|sprint\ voucher\ benefits\ programme|sprint\ voucher\ benefit\ programmes|sprint\ voucher\ benefit\ \(annual\)|sprint\ voucher\ benefits\ \(annual\)|sprint\ voucher\ benefit\ covered|sprint\ voucher\ benefits\ covered|sprint\ voucher\ benefit\ upon\ joining|sprint\ voucher\ benefits\ upon\ joining|sprint\ voucher\ benefit\ on\ joining|sprint\ voucher\ benefit\ when\ you\ join|sprint\ voucher\ benefit\ program:|sprint\ voucher\ benefit\ program\?|sprint\ voucher\ benefits\ program:|\*\*sprint\ voucher\ benefit\ program\*\*|\*sprint\ voucher\ benefit\ program\*|sprint\ voucher\ benefit\ deals|sprint\ voucher\ benefit\ offers|sprint\ voucher\ benefits\ deals|sprint\ voucher\ benefits\ offers|sprint\ voucher\ benefit\ included\?|sprint\ voucher\ benefits\ included\?|sprint\ voucher\ benefit\ guaranteed|sprint\ voucher\ benefits\ guaranteed|sprint\ voucher\ benefit\ on\ us|sprint\ voucher\ benefits\ on\ us|sprint\ voucher\ benefit\ too|sprint\ voucher\ benefits\ too|sprint\ voucher\ benefit\ in\ pay|sprint\ voucher\ benefits\ in\ pay|sprint\ voucher\ benefit\ \(level\ 2\)|sprint\ voucher\ benefits\ \(level\ 2\)|sprint\ voucher\ benefit\ level\ 2|sprint\ voucher\ benefits\ level\ 2|sprint\ voucher\ benefit\ \(level\ 3\)|sprint\ voucher\ benefit\ level\ 3|sprint\ voucher\ benefit\ \(optional\)|sprint\ voucher\ benefits\ \(optional\)|sprint\ voucher\ benefit\ \(voluntary\)|sprint\ voucher\ benefits\ \(voluntary\)|sprint\ voucher\ benefit\ \(elective\)|sprint\ voucher\ benefits\ \(elective\)|sprint\ voucher\ benefit\ \(extra\)|sprint\ voucher\ benefits\ \(extra\)|sprint\ voucher\ benefit\ \(bonus\)|sprint\ voucher\ benefits\ \(bonus\)|sprint\ voucher\ benefit\ \(additional\)|sprint\ voucher\ benefits\ \(additional\)|sprint\ voucher\ benefit\ \(available\)|sprint\ voucher\ benefits\ \(available\)|sprint\ voucher\ benefit\ \(offered\)|sprint\ voucher\ benefits\ \(offered\)|sprint\ voucher\ benefit\ \(provided\)|sprint\ voucher\ benefits\ \(provided\)|sprint\ voucher\ benefit\ \(complimentary\)|sprint\ voucher\ benefits\ \(complimentary\)|sprint\ voucher\ benefit\ \(free\ of\ charge\)|sprint\ voucher\ benefits\ \(free\ of\ charge\)|sprint\ voucher\ benefit\ \(at\ no\ cost\)|sprint\ voucher\ benefits\ \(at\ no\ cost\)|sprint\ voucher\ benefit\ \(where\ applicable\)|sprint\ voucher\ benefits\ \(where\ applicable\)|sprint\ voucher\ benefit\ \(subject\ to\ availability\)|sprint\ voucher\ benefits\ \(subject\ to\ availability\)|sprint\ voucher\ benefit\ \(terms\ apply\)|sprint\ voucher\ benefits\ \(terms\ apply\)|sprint\ voucher\ benefit\ optional|sprint\ voucher\ benefits\ optional|optional\ sprint\ voucher\ benefit|optional\ sprint\ voucher\ benefits|sprint\ voucher\ optional\ benefit|sprint\ voucher\ optional\ benefits|sprint\ voucher\ benefit\ as\ an\ extra|sprint\ voucher\ benefits\ as\ an\ extra|sprint\ voucher\ benefit\ as\ a\ bonus|sprint\ voucher\ benefits\ as\ a\ bonus|sprint\ voucher\ benefit\ where\ applicable|sprint\ voucher\ benefits\ where\ applicable|sprint\ voucher\ benefit\ subject\ to\ availability|sprint\ voucher\ benefits\ subject\ to\ availability|sprint\ voucher\ benefit\ terms\ apply|sprint\ voucher\ benefits\ terms\ apply|sprint\ voucher\ benefit\ at\ no\ extra\ cost|sprint\ voucher\ benefits\ at\ no\ extra\ cost|sprint\ voucher\ benefit\ free\ of\ charge|sprint\ voucher\ benefits\ free\ of\ charge|sprint\ voucher\ benefit\ at\ no\ charge|sprint\ voucher\ benefits\ at\ no\ charge|sprint\ voucher\ benefit\ as\ part\ of\ compensation|sprint\ voucher\ benefits\ as\ part\ of\ compensation|sprint\ voucher\ benefit\ available\ now|sprint\ voucher\ benefits\ available\ now|sprint\ voucher\ benefit\ to\ employees|sprint\ voucher\ benefits\ to\ employees|sprint\ voucher\ benefit\ offering|sprint\ voucher\ benefits\ offering|sprint\ voucher\ benefit\ as\ well|sprint\ voucher\ benefits\ as\ well|sprint\ voucher\ benefit\ daily|sprint\ voucher\ benefits\ daily|sprint\ voucher\ benefit\ at\ work|sprint\ voucher\ benefits\ at\ work|sprint\ voucher\ benefit\ on\ site|sprint\ voucher\ benefits\ on\ site|sprint\ voucher\ benefit\ program\ at\ work|sprint\ voucher\ benefit\ program\ on\ site|sprint\ voucher\ benefit—included|sprint\ voucher\ benefits—included|sprint\ voucher\ benefit\ \&\ program|sprint\ voucher\ benefits\ \&\ program|sprint\ voucher\ benefit\ \(no\ cost\)|sprint\ voucher\ benefits\ \(no\ cost\)|sprint\ voucher\ benefit\ for\ the\ season|sprint\ voucher\ benefits\ for\ the\ season|sprint\ voucher\ benefit\ annual|sprint\ voucher\ benefits\ annual|eligible\ for\ sprint\ voucher\ benefit|eligible\ for\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ eligible|sprint\ voucher\ benefits\ eligible|free\ sprint\ voucher\ benefit\ \(optional\)|free\ sprint\ voucher\ benefits\ \(optional\)|sprint\ voucher\ benefit\ \(perk\)|sprint\ voucher\ benefits\ \(perk\)|sprint\ voucher\ benefit\ \(yearly\)|sprint\ voucher\ benefits\ \(yearly\)|sprint\ voucher\ benefit\ \(seasonal\)|sprint\ voucher\ benefits\ \(seasonal\)|sprint\ voucher\ benefit\ \(unlimited\)|sprint\ voucher\ benefits\ \(unlimited\)|sprint\ voucher\ benefit\ \(for\ all\)|sprint\ voucher\ benefits\ \(for\ all\)|sprint\ voucher\ benefit\ \(season\)|sprint\ voucher\ benefits\ \(season\)|sprint\ voucher\ benefit\ for\ cousin|sprint\ voucher\ benefits\ for\ cousin|sprint\ voucher\ benefit\ for\ son|sprint\ voucher\ benefits\ for\ son|sprint\ voucher\ benefit\ for\ daughter|sprint\ voucher\ benefits\ for\ daughter|sprint\ voucher\ benefit\ for\ brother|sprint\ voucher\ benefits\ for\ brother|sprint\ voucher\ benefit\ for\ sister|sprint\ voucher\ benefits\ for\ sister|sprint\ voucher\ benefit\ for\ husband|sprint\ voucher\ benefits\ for\ husband|sprint\ voucher\ benefit\ for\ wife|sprint\ voucher\ benefits\ for\ wife|sprint\ voucher\ benefit\ for\ niece|sprint\ voucher\ benefits\ for\ niece|sprint\ voucher\ benefit\ for\ nephew|sprint\ voucher\ benefits\ for\ nephew|sprint\ voucher\ benefit\ for\ uncle|sprint\ voucher\ benefits\ for\ uncle|sprint\ voucher\ benefit\ for\ aunt|sprint\ voucher\ benefits\ for\ aunt|sprint\ voucher\ benefit\ for\ grandchild|sprint\ voucher\ benefits\ for\ grandchild|sprint\ voucher\ benefit\ for\ sibling|sprint\ voucher\ benefits\ for\ sibling|sprint\ voucher\ benefit\ for\ parent|sprint\ voucher\ benefits\ for\ parent|sprint\ voucher\ benefit\ for\ mother|sprint\ voucher\ benefits\ for\ mother|sprint\ voucher\ benefit\ for\ father|sprint\ voucher\ benefits\ for\ father|sprint\ voucher\ benefit\ for\ child|sprint\ voucher\ benefits\ for\ child|sprint\ voucher\ benefit\ for\ spouse|sprint\ voucher\ benefits\ for\ spouse|sprint\ voucher\ benefit\ for\ partner|sprint\ voucher\ benefits\ for\ partner|sprint\ voucher\ benefit\ for\ dependent|sprint\ voucher\ benefits\ for\ dependent|sprint\ voucher\ benefit\ for\ retiree|sprint\ voucher\ benefits\ for\ retiree|sprint\ voucher\ benefit\ for\ veteran|sprint\ voucher\ benefits\ for\ veteran|sprint\ voucher\ benefit\ for\ senior|sprint\ voucher\ benefits\ for\ senior|sprint\ voucher\ benefit\ for\ grandparent|sprint\ voucher\ benefits\ for\ grandparent|sprint\ voucher\ benefit\ for\ toddler|sprint\ voucher\ benefits\ for\ toddler|sprint\ voucher\ benefit\ for\ infant|sprint\ voucher\ benefits\ for\ infant|sprint\ voucher\ benefit\ for\ baby|sprint\ voucher\ benefits\ for\ baby|sprint\ voucher\ benefit\ for\ teen|sprint\ voucher\ benefits\ for\ teen|sprint\ voucher\ benefit\ for\ teenager|sprint\ voucher\ benefits\ for\ teenager|sprint\ voucher\ benefit\ for\ adult|sprint\ voucher\ benefits\ for\ adult|sprint\ voucher\ benefit\ for\ woman|sprint\ voucher\ benefits\ for\ woman|sprint\ voucher\ benefit\ for\ man|sprint\ voucher\ benefits\ for\ man|sprint\ voucher\ benefit\ for\ girl|sprint\ voucher\ benefits\ for\ girl|sprint\ voucher\ benefit\ for\ boy|sprint\ voucher\ benefits\ for\ boy|sprint\ voucher\ benefit\ for\ your\ family|sprint\ voucher\ benefits\ for\ your\ family|sprint\ voucher\ benefit\ for\ family|sprint\ voucher\ benefits\ for\ family|sprint\ voucher\ benefit\ for\ your\ friends|sprint\ voucher\ benefits\ for\ your\ friends|sprint\ voucher\ benefit\ program\ included|sprint\ voucher\ benefits\ program\ included|sprint\ voucher\ benefit\ package\ included|sprint\ voucher\ benefits\ package\ included|sprint\ voucher\ benefit\ plan\ included|sprint\ voucher\ benefits\ plan\ included|sprint\ voucher\ benefit\ for\ coworkers|sprint\ voucher\ benefits\ for\ coworkers|sprint\ voucher\ benefit\ for\ co\-workers|sprint\ voucher\ benefits\ for\ co\-workers|sprint\ voucher\ benefit\ for\ coworker|sprint\ voucher\ benefits\ for\ coworker|sprint\ voucher\ benefit\ tomorrow|sprint\ voucher\ benefits\ tomorrow|sprint\ voucher\ benefit\ forever|sprint\ voucher\ benefits\ forever|sprint\ voucher\ benefit\ plus|sprint\ voucher\ benefits\ plus|sprint\ voucher\ benefit\ tonight|sprint\ voucher\ benefits\ tonight|sprint\ voucher\ benefit\ always|sprint\ voucher\ benefits\ always|sprint\ voucher\ benefit\ gym|sprint\ voucher\ benefits\ gym|sprint\ voucher\ benefit\ \(gym\)|sprint\ voucher\ benefits\ \(gym\)|sprint\ voucher\ benefit\ for\ friend|sprint\ voucher\ benefits\ for\ friend|sprint\ voucher\ benefit\ for\ friends|sprint\ voucher\ benefits\ for\ friends|sprint\ voucher\ benefit\ for\ grandma|sprint\ voucher\ benefits\ for\ grandma|sprint\ voucher\ benefit\ for\ grandpa|sprint\ voucher\ benefits\ for\ grandpa|sprint\ voucher\ benefit\ for\ roommate|sprint\ voucher\ benefits\ for\ roommate|sprint\ voucher\ benefit\ for\ boyfriend|sprint\ voucher\ benefits\ for\ boyfriend|sprint\ voucher\ benefit\ for\ girlfriend|sprint\ voucher\ benefits\ for\ girlfriend|sprint\ voucher\ benefit\ of\ \$650|sprint\ voucher\ benefits\ of\ \$650|sprint\ voucher\ benefit\ worth\ \$650|sprint\ voucher\ benefits\ worth\ \$650|sprint\ voucher\ benefit\ up\ to\ \$650|sprint\ voucher\ benefits\ up\ to\ \$650|sprint\ voucher\ benefit\ \$650|sprint\ voucher\ benefits\ \$650|sprint\ voucher\ benefit\ of\ \$750|sprint\ voucher\ benefits\ of\ \$750|sprint\ voucher\ benefit\ worth\ \$750|sprint\ voucher\ benefits\ worth\ \$750|sprint\ voucher\ benefit\ up\ to\ \$750|sprint\ voucher\ benefits\ up\ to\ \$750|sprint\ voucher\ benefit\ \$750|sprint\ voucher\ benefits\ \$750|sprint\ voucher\ benefit\ of\ \$850|sprint\ voucher\ benefits\ of\ \$850|sprint\ voucher\ benefit\ worth\ \$850|sprint\ voucher\ benefits\ worth\ \$850|sprint\ voucher\ benefit\ up\ to\ \$850|sprint\ voucher\ benefits\ up\ to\ \$850|sprint\ voucher\ benefit\ \$850|sprint\ voucher\ benefits\ \$850|sprint\ voucher\ benefit\ \(pool\)|sprint\ voucher\ benefits\ \(pool\)|sprint\ voucher\ benefit\ \(court\)|sprint\ voucher\ benefits\ \(court\)|sprint\ voucher\ benefit\ \(field\)|sprint\ voucher\ benefits\ \(field\)|sprint\ voucher\ benefit\ \(track\)|sprint\ voucher\ benefits\ \(track\)|sprint\ voucher\ benefit\ \(rink\)|sprint\ voucher\ benefits\ \(rink\)|sprint\ voucher\ benefit\ \(studio\)|sprint\ voucher\ benefits\ \(studio\)|sprint\ voucher\ benefit"|sprint\ voucher\ benefits"|sprint\ voucher\ benefit'|sprint\ voucher\ benefits'|sprint\ voucher\ benefit\]|sprint\ voucher\ benefits\]|sprint\ voucher\ benefit\}|sprint\ voucher\ benefits\}|sprint\ voucher\ benefit”|sprint\ voucher\ benefits”|sprint\ voucher\ benefit’|sprint\ voucher\ benefits’|sprint\ voucher\ benefit»|sprint\ voucher\ benefits»|employer\ sprint\ voucher\ benefit|employer\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ paid|sprint\ voucher\ benefits\ paid|sprint\ voucher\ benefit\ quarterly|sprint\ voucher\ benefits\ quarterly|sprint\ voucher\ benefit\ 2x\ a\ month|sprint\ voucher\ benefits\ 2x\ a\ month|sprint\ voucher\ benefit\ 2x\ per\ month|sprint\ voucher\ benefits\ 2x\ per\ month|sprint\ voucher\ benefit\ 2x\ monthly|sprint\ voucher\ benefits\ 2x\ monthly|\-\ sprint\ voucher\ benefit|\-\ sprint\ voucher\ benefits|•\ sprint\ voucher\ benefit|•\ sprint\ voucher\ benefits|·\ sprint\ voucher\ benefit|·\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ —|sprint\ voucher\ benefits\ —|sprint\ voucher\ benefit\ •|sprint\ voucher\ benefits\ •|sprint\ voucher\ benefit\ \(sauna\)|sprint\ voucher\ benefits\ \(sauna\)|sprint\ voucher\ benefit\ \(spa\)|sprint\ voucher\ benefits\ \(spa\)|sprint\ voucher\ benefit\ sauna|sprint\ voucher\ benefits\ sauna|sprint\ voucher\ benefit\ spa|sprint\ voucher\ benefits\ spa|sprint\ voucher\ benefit\ for\ pets|sprint\ voucher\ benefits\ for\ pets|sprint\ voucher\ benefit\ for\ pet|sprint\ voucher\ benefits\ for\ pet|sprint\ voucher\ benefit\ plus\ perks|sprint\ voucher\ benefits\ plus\ perks|sprint\ voucher\ benefit\ plus\ benefits|sprint\ voucher\ benefits\ plus\ benefits|sprint\ voucher\ benefit\ plus\ extras|sprint\ voucher\ benefits\ plus\ extras|sprint\ voucher\ benefit\ plus\ rewards|sprint\ voucher\ benefits\ plus\ rewards|sprint\ voucher\ benefit\ plus\ bonuses|sprint\ voucher\ benefits\ plus\ bonuses|sprint\ voucher\ benefit\ of\ \$450|sprint\ voucher\ benefits\ of\ \$450|sprint\ voucher\ benefit\ worth\ \$450|sprint\ voucher\ benefits\ worth\ \$450|sprint\ voucher\ benefit\ up\ to\ \$450|sprint\ voucher\ benefits\ up\ to\ \$450|sprint\ voucher\ benefit\ \$450|sprint\ voucher\ benefits\ \$450|sprint\ voucher\ benefit\ of\ \$550|sprint\ voucher\ benefits\ of\ \$550|sprint\ voucher\ benefit\ worth\ \$550|sprint\ voucher\ benefits\ worth\ \$550|sprint\ voucher\ benefit\ up\ to\ \$550|sprint\ voucher\ benefits\ up\ to\ \$550|sprint\ voucher\ benefit\ \$550|sprint\ voucher\ benefits\ \$550|sprint\ voucher\ benefit\ of\ \$350|sprint\ voucher\ benefits\ of\ \$350|sprint\ voucher\ benefit\ worth\ \$350|sprint\ voucher\ benefits\ worth\ \$350|sprint\ voucher\ benefit\ up\ to\ \$350|sprint\ voucher\ benefits\ up\ to\ \$350|sprint\ voucher\ benefit\ \$350|sprint\ voucher\ benefits\ \$350|\$350\ sprint\ voucher\ benefit|\$350\ sprint\ voucher\ benefits|up\ to\ \$350\ sprint\ voucher\ benefit|up\ to\ \$350\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ of\ \$1050|sprint\ voucher\ benefits\ of\ \$1050|sprint\ voucher\ benefit\ worth\ \$1050|sprint\ voucher\ benefits\ worth\ \$1050|sprint\ voucher\ benefit\ up\ to\ \$1050|sprint\ voucher\ benefits\ up\ to\ \$1050|sprint\ voucher\ benefit\ \$1050|sprint\ voucher\ benefits\ \$1050|\$1050\ sprint\ voucher\ benefit|\$1050\ sprint\ voucher\ benefits|up\ to\ \$1050\ sprint\ voucher\ benefit|up\ to\ \$1050\ sprint\ voucher\ benefits|sprint\ voucher\ benefit\ for\ dogs|sprint\ voucher\ benefits\ for\ dogs|sprint\ voucher\ benefit\ for\ cats|sprint\ voucher\ benefits\ for\ cats|sprint\ voucher\ benefit\ for\ pet\ owners|sprint\ voucher\ benefits\ for\ pet\ owners|sprint\ voucher\ benefit\ \(dogs\)|sprint\ voucher\ benefits\ \(dogs\)|sprint\ voucher\ benefit\ \(cats\)|sprint\ voucher\ benefits\ \(cats\)|sprint\ voucher\ benefit\ 3x\ a\ month|sprint\ voucher\ benefits\ 3x\ a\ month|sprint\ voucher\ benefit\ 3x\ per\ month|sprint\ voucher\ benefits\ 3x\ per\ month|sprint\ voucher\ benefit\ 3x\ monthly|sprint\ voucher\ benefits\ 3x\ monthly|sprint\ voucher\ benefit\ twice\ per\ month|sprint\ voucher\ benefits\ twice\ per\ month|sprint\ voucher\ benefit\ once\ per\ month|sprint\ voucher\ benefits\ once\ per\ month|sprint\ voucher\ benefit\ for\ teams|sprint\ voucher\ benefits\ for\ teams|sprint\ voucher\ benefit\ for\ the\ teams|sprint\ voucher\ benefits\ for\ the\ teams|sprint\ voucher\ benefit\ payment|sprint\ voucher\ benefits\ payment|sprint\ voucher\ benefit\ payments|sprint\ voucher\ benefits\ payments|sprint\ voucher\ benefit\ contribution|sprint\ voucher\ benefits\ contribution|sprint\ voucher\ benefit\ contributions|sprint\ voucher\ benefits\ contributions|sprint\ voucher\ benefit\ program\ \$400|sprint\ voucher\ benefits\ program\ \$400|sprint\ voucher\ benefit\ package\ \$400|sprint\ voucher\ benefits\ package\ \$400|sprint\ voucher\ benefit\ plan\ \$400|sprint\ voucher\ benefits\ plan\ \$400|sprint\ voucher\ benefit\ program\ worth\ \$400|sprint\ voucher\ benefits\ program\ worth\ \$400|sprint\ voucher\ benefit\ package\ worth\ \$400|sprint\ voucher\ benefits\ package\ worth\ \$400|free\ sprint\ voucher\ benefit\ \$400|free\ sprint\ voucher\ benefits\ \$400|sprint\ voucher\ benefit\ for\ staff\?|sprint\ voucher\ benefits\ for\ staff\?|sprint\ voucher\ benefit\ for\ employees\?|sprint\ voucher\ benefits\ for\ employees\?|sprint\ voucher\ benefit\ for\ staff:|sprint\ voucher\ benefits\ for\ staff:|sprint\ voucher\ benefit\ for\ employees:|sprint\ voucher\ benefits\ for\ employees:|sprint\ voucher\ benefit\ for\ team\?|sprint\ voucher\ benefits\ for\ team\?|sprint\ voucher\ benefit\ for\ teams\?|sprint\ voucher\ benefits\ for\ teams\?|sprint\ voucher\ benefits\ for\ directors|sprint\ voucher\ benefits\ on\ joining|the\ sprint\ voucher\ benefits\ for\ employees|sprint\ voucher\ benefits\ package\ provided|sprint\ voucher\ benefits\ for\ gig\ workers|sprint\ voucher\ benefits\ worth\ \$200|sprint\ voucher\ benefits\ program\ on\ site|sprint\ voucher\ benefit\ \$250|sprint\ voucher\ benefit\ for\ ferrets|sprint\ voucher\ benefits\ for\ ferrets|sprint\ voucher\ benefit\ administration|sprint\ voucher\ benefits\ administration|sprint\ voucher\ benefit\ provided\ monthly|sprint\ voucher\ benefits\ provided\ monthly|sprint\ voucher\ benefits\ for\ nurses|sprint\ voucher\ benefits\ for\ drivers|sprint\ voucher\ benefit\ for\ all\ nurses|sprint\ voucher\ benefits\ for\ all\ nurses|sprint\ voucher\ benefit\ of\ \$12345|sprint\ voucher\ benefits\ of\ \$12345|sprint\ voucher\ benefit\ worth\ \$12345|sprint\ voucher\ benefits\ worth\ \$12345|sprint\ voucher\ benefit\ up\ to\ \$12345|sprint\ voucher\ benefits\ up\ to\ \$12345|sprint\ voucher\ benefit\ \$12345|sprint\ voucher\ benefits\ \$12345|\$12345\ sprint\ voucher\ benefit|\$12345\ sprint\ voucher\ benefits|up\ to\ \$12345\ sprint\ voucher\ benefit|up\ to\ \$12345\ sprint\ voucher\ benefits|a\ sprint\-voucher\-benefits|a\ sprint\-voucher\-benefit\ program|a\ sprint\-voucher\-benefits\ program|a\ sprint\-voucher\-benefit\ plan|a\ sprint\-voucher\-benefits\ plan|a\ sprint\-voucher\-benefit\ package|a\ sprint\-voucher\-benefits\ package|the\ sprint\-voucher\-benefit\ program|the\ sprint\-voucher\-benefits\ program|the\ sprint\-voucher\-benefit\ plan|the\ sprint\-voucher\-benefits\ plan|the\ sprint\-voucher\-benefit\ package|the\ sprint\-voucher\-benefits\ package|complimentary\ sprint\ voucher\ benefit\ for\ volunteers|complimentary\ sprint\ voucher\ benefits\ for\ volunteers|complimentary\ sprint\ voucher\ benefit\ for\ dependents|complimentary\ sprint\ voucher\ benefits\ for\ dependents|complimentary\ sprint\ voucher\ benefit\ for\ staff|complimentary\ sprint\ voucher\ benefits\ for\ staff|complimentary\ sprint\ voucher\ benefit\ for\ employees|complimentary\ sprint\ voucher\ benefits\ for\ employees|complimentary\ sprint\-voucher\-benefit|complimentary\ sprint\-voucher\-benefits|yearly\ sprint\ voucher\ benefit\ for\ volunteers|yearly\ sprint\ voucher\ benefits\ for\ volunteers|yearly\ sprint\ voucher\ benefit\ for\ dependents|yearly\ sprint\ voucher\ benefits\ for\ dependents|yearly\ sprint\ voucher\ benefit\ for\ staff|yearly\ sprint\ voucher\ benefits\ for\ staff|yearly\ sprint\ voucher\ benefit\ for\ employees|yearly\ sprint\ voucher\ benefits\ for\ employees|yearly\ sprint\-voucher\-benefit|yearly\ sprint\-voucher\-benefits|sprint\ voucher\ benefit\ for\ all\ volunteers|sprint\ voucher\ benefits\ for\ all\ volunteers|sprint\ voucher\ benefit\ for\ all\ dependents|sprint\ voucher\ benefits\ for\ all\ dependents|sprint\ voucher\ benefit\ program\ for\ volunteers|sprint\ voucher\ benefits\ program\ for\ volunteers|sprint\ voucher\ benefit\ program\ for\ dependents|sprint\ voucher\ benefits\ program\ for\ dependents|sprint\ voucher\ benefit\ plan\ for\ volunteers|sprint\ voucher\ benefits\ plan\ for\ volunteers|sprint\ voucher\ benefit\ plan\ for\ dependents|sprint\ voucher\ benefits\ plan\ for\ dependents|the\ sprint\ voucher\-benefit|free\ sprint\-voucher\-benefit|free\ sprint\-voucher\-benefits|monthly\ sprint\-voucher\-benefit|monthly\ sprint\-voucher\-benefits|our\ sprint\-voucher\-benefit|our\ sprint\-voucher\-benefits|your\ sprint\-voucher\-benefit|your\ sprint\-voucher\-benefits|with\ sprint\-voucher\-benefit|with\ sprint\-voucher\-benefits|includes\ sprint\-voucher\-benefit|includes\ sprint\-voucher\-benefits|includes\ a\ sprint\-voucher\-benefit|includes\ a\ sprint\-voucher\-benefits|includes\ the\ sprint\-voucher\-benefit|includes\ the\ sprint\-voucher\-benefits|with\ a\ sprint\-voucher\-benefit|with\ a\ sprint\-voucher\-benefits|with\ the\ sprint\-voucher\-benefit|with\ the\ sprint\-voucher\-benefits|free\ sprint\ voucher\-benefit|free\ sprint\ voucher\-benefits|monthly\ sprint\ voucher\-benefit|monthly\ sprint\ voucher\-benefits|our\ sprint\ voucher\-benefit|our\ sprint\ voucher\-benefits|sprint\-voucher\-benefit\ program|sprint\-voucher\-benefits\ program|free\ sprint\-voucher\-benefit\ program|monthly\ sprint\-voucher\-benefit\ program|sprint\-voucher\-benefit\ plan|sprint\-voucher\-benefits\ plan|free\ sprint\-voucher\-benefit\ plan|monthly\ sprint\-voucher\-benefit\ plan|sprint\-voucher\-benefit\ package|sprint\-voucher\-benefits\ package|free\ sprint\-voucher\-benefit\ package|monthly\ sprint\-voucher\-benefit\ package|\(sprint\-voucher\-benefit\)|\(sprint\-voucher\-benefits\)|\(sprint\ voucher\ benefits\)|\(sprint\-voucher\ benefit\)|\(sprint\-voucher\ benefits\)|sprint\-voucher\-benefit\.\.\.|sprint\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
