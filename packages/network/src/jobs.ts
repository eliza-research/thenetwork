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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hora\ allowance\ benefit|hora\ allowance\ benefit\ program|hora\ allowance\ provided\ benefit|hora\ allowance\ allowance\ benefit|hora\ allowance\ stipend\ benefit|hora\ allowance\ coverage\ benefit|hora\ allowance\ perk\ benefit\ program|hora\ allowance\ access\ benefit\ program|hora\ allowance\ benefit\ provided|employee\ hora\ allowance\ benefit|hora\ allowance\ benefit\ program\ provided|hora\ allowance\ benefits|hora\ allowance\ benefit\ included|hora\ allowance\ benefit\ package|includes\ hora\ allowance\ benefit|free\ hora\ allowance\ benefit|hora\ allowance\ benefit\-program|hora\-allowance\ benefit\-program|hora\ allowance\ benefit\ plan|hora\ allowance\ benefit\ offered|hora\ allowance\ benefits\ program|hora\ allowance\-benefit|hora\-allowance\ benefit|hora\-allowance\-benefit|hora\ allowance\-benefit\ program|hora\ allowance\ benefits\ package|employee\ hora\ allowance\ benefits|hora\ allowance\ benefits\ included|hora\-allowance\ benefits|hora\ allowance\ benefits\ plan|hora\ allowance\ benefits\ offered|includes\ hora\ allowance\ benefits|free\ hora\ allowance\ benefits|a\ hora\ allowance\ benefit|the\ hora\ allowance\ benefit|\(hora\ allowance\ benefit\)|hora\ allowance\ benefit\?|hora\ allowance\ benefit:|hora\ allowance\ benefits\ program\ provided|hora–allowance\ benefit|a\ hora\ allowance\ benefits|the\ hora\ allowance\ benefits|free\ hora\ allowance\ benefits\ program|includes\ hora\ allowance\ benefit\ program|free\ hora\ allowance\ benefit\ program|hora\ allowance\ benefit\ available|hora\ allowance\ benefits\ available|employee\ hora\ allowance\ benefits\ program|our\ hora\ allowance\ benefit|with\ hora\ allowance\ benefit|hora\ allowance–benefit|hora\ allowance\ benefit\ for\ employees|hora\ allowance\ benefits\ for\ employees|hora\ allowance\ benefit\ for\ all\ employees|hora\ allowance\ benefit\ for\ staff|hora\ allowance\ benefits\ for\ staff|hora\ allowance\ benefit\ for\ all\ staff|hora\ allowance\ benefits\ for\ all\ staff|hora—allowance\ benefit|hora\ allowance—benefit|hora—allowance\ benefits|hora\ allowance—benefits|hora–allowance\ benefits|hora\ allowance–benefits|hora\ allowance\-benefits|hora\-allowance\-benefits|hora\ allowance\-benefits\ program|hora\-allowance\ benefits\ program|hora\ allowance\ benefits\ for\ all\ employees|hora\-allowance\ benefit\ program|hora\-allowance\ benefit\ plan|hora\-allowance\ benefits\ plan|hora\ allowance\ benefit\ programs|hora\ allowance\ benefits\ programs|hora\ allowance\ benefits\-program|hora–allowance\ benefit\ program|hora—allowance\ benefit\ program|a\ hora\ allowance\ benefit\ program|the\ hora\ allowance\ benefit\ program|a\ hora\ allowance\ benefits\ program|hora–allowance–benefit|hora–allowance–benefits|hora—allowance—benefit|hora\ allowance\ benefit\ for\ team|hora\ allowance\ benefits\ for\ team|hora\ allowance\ benefit\ for\ the\ team|hora\ allowance\ benefits\ for\ the\ team|including\ hora\ allowance\ benefit|including\ hora\ allowance\ benefits|includes\ a\ hora\ allowance\ benefit|includes\ the\ hora\ allowance\ benefit|including\ a\ hora\ allowance\ benefit|including\ the\ hora\ allowance\ benefit|your\ hora\ allowance\ benefit|hora\ allowance\ benefit\ packages|hora\ allowance\ benefit\ plans|hora\ allowance\ benefits\ packages|hora\ allowance\ benefits\ plans|hora\ allowance\ benefit\ for\ everyone|hora\ allowance\ benefits\ for\ everyone|hora\ allowance\ benefit\ for\ members|hora\ allowance\ benefit\ for\ workers|hora—allowance—benefits|hora\ allowance\ benefit\ for\ team\ members|hora\ allowance\ benefits\ for\ team\ members|hora\ allowance\ benefit\ for\ colleagues|hora\ allowance\ benefits\ for\ colleagues|hora\ allowance\ benefit\ for\ teammates|hora\ allowance\ benefits\ for\ teammates|hora\ allowance\ benefits\ for\ workers|hora\ allowance\ benefit\ for\ all\ workers|hora\ allowance\ benefit\ for\ personnel|hora\ allowance\ benefits\ for\ personnel|hora\ allowance\ benefits\ for\ all\ workers|hora\ allowance\ benefit\ for\ all\ teammates|hora\ allowance\ benefit\ for\ all\ personnel|hora\ allowance\ benefits\ for\ all\ members|hora\ allowance\ benefit\ for\ all\ members|hora\ allowance\ benefit\ program\ for\ employees|hora\ allowance\ benefits\ program\ for\ employees|hora\ allowance\ benefit\ plan\ for\ staff|hora\ allowance\ benefits\ plan\ for\ staff|hora\ allowance\ benefit\ program\ for\ staff|hora\ allowance\ benefit\ plan\ for\ employees|hora\ allowance\ benefits\ program\ for\ staff|hora\ allowance\ benefits\ plan\ for\ employees|hora\ allowance\ benefit\ for\ our\ staff|hora\ allowance\ benefits\ for\ our\ staff|hora\ allowance\ benefit\ for\ our\ team|hora\ allowance\ benefits\ for\ our\ team|hora\ allowance\ benefit\ for\ our\ employees|employee\ hora\ allowance\ benefit\ program|employee\ hora\ allowance\ benefit\ plan|employees\ hora\ allowance\ benefit\ program|staff\ hora\ allowance\ benefit\ program|monthly\ hora\ allowance\ benefit|monthly\ hora\ allowance\ benefits|monthly\ hora\ allowance\ benefit\ program|monthly\ hora\ allowance\ benefits\ program|monthly\ hora\ allowance\ benefit\ plan|monthly\ hora\ allowance\ benefits\ plan|free\ hora\ allowance\ benefit\ plan|free\ hora\ allowance\ benefits\ plan|hora\ allowance\ benefit\ plan\ provided|hora\ allowance\ benefits\ plan\ provided|hora\ allowance\ benefit\ package\ provided|our\ hora\ allowance\ benefits|hora\-allowance\ benefit\ for\ staff|hora\-allowance\ benefits\ for\ staff|hora\-allowance\ benefit\ for\ employees|hora\-allowance\ benefit\ for\ team|hora\-allowance\ benefit\ for\ all\ employees|hora\-allowance\ benefit\ for\ all\ staff|hora\ allowance\ benefit\ for\ contractors|hora\ allowance\ benefits\ for\ contractors|hora\ allowance\ benefit\ scheme|hora\ allowance\ benefits\ scheme|a\ hora\-allowance\-benefit|a\ hora\-allowance\ benefit|a\ hora\ allowance\-benefit|the\ hora\-allowance\-benefit|the\ hora\-allowance\ benefits|the\ hora\ allowance\-benefits|the\ hora\-allowance\-benefits|hora\-allowance\ benefits\ programs|hora\-allowance\-benefits\ programs|hora\ allowance\-benefits\ programs|annual\ hora\ allowance\ benefit|annual\ hora\ allowance\ benefits|annual\ hora\ allowance\ benefit\ program|annual\ hora\ allowance\ benefit\ plan|hora\ allowance\ benefit\ for\ interns|hora\ allowance\ benefits\ for\ interns|hora\ allowance\ benefit\ program\ for\ interns|generous\ hora\ allowance\ benefit|generous\ hora\ allowance\ benefits|hora\ allowance\ benefit\ for\ you|hora\ allowance\ benefits\ for\ you|with\ a\ hora\ allowance\ benefit|with\ a\ hora\ allowance\ benefits|hora\ allowance\ benefit\ program\ for\ team|hora\ allowance\ benefits\ program\ for\ team|hora\ allowance\ benefit\ plan\ for\ team|hora\ allowance\ benefits\ plan\ for\ team|hora\ allowance\ benefit\ program\ for\ the\ team|hora\ allowance\ benefit\ plan\ for\ the\ team|hora\ allowance\ benefit\ program\ for\ our\ team|hora\ allowance\ benefit\ plan\ for\ our\ team|hora\ allowance\ benefit\ package\ for\ team|hora\ allowance\ benefits\ package\ for\ team|hora\ allowance\ benefit\ programs\ for\ team|hora\ allowance\ benefit\ plans\ for\ team|hora\ allowance\ benefit\ for\ new\ hires|hora\ allowance\ benefits\ for\ new\ hires|hora\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ hora\ allowance\ benefit|quarterly\ hora\ allowance\ benefits|quarterly\ hora\ allowance\ benefit\ program|quarterly\ hora\ allowance\ benefit\ plan|hora\ allowances\ benefit|hora\ allowances\ benefits|hora\ allowance\ benefit\ monthly|hora\ allowance\ benefits\ monthly|wellness\ hora\ allowance\ benefit|hora\ allowance\ benefit\.\.\.|hora\ allowance\ benefit\ program\ for\ all\ employees|hora\ allowance\ benefit\ plan\ for\ all\ staff|hora\ allowance\ benefit\ package\ for\ employees|hora\ allowance\ benefit\ program\ for\ contractors|hora\ allowance\ benefit\ scheme\ for\ employees|hora\ allowance\ benefit\ for\ all\ team\ members|hora\ allowance\ benefit\ available\ for\ employees|hora\ allowance\ benefit\ included\ for\ staff|hora\ allowance\ benefit\ stipend|hora\ allowance\ benefit\ of\ \$100|hora\ allowance\ benefits\ program\ for\ all\ employees|hora\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ hora\ allowance\ benefit|free\ monthly\ hora\ allowance\ benefits|monthly\ free\ hora\ allowance\ benefit|free\ weekly\ hora\ allowance\ benefit|free\ annual\ hora\ allowance\ benefit|free\ quarterly\ hora\ allowance\ benefit|weekly\ hora\ allowance\ benefit|weekly\ hora\ allowance\ benefits|daily\ hora\ allowance\ benefit|daily\ hora\ allowance\ benefits|generous\ hora\ allowance\ benefit\ program|generous\ hora\ allowance\ benefits\ program|generous\ hora\ allowance\ benefit\ plan|generous\ hora\ allowance\ benefit\ package|monthly\ hora\ allowance\ benefit\ package|monthly\ hora\ allowance\ benefits\ package|annual\ hora\ allowance\ benefit\ package|quarterly\ hora\ allowance\ benefit\ package|weekly\ hora\ allowance\ benefit\ package|monthly\ hora\ allowance\ stipend\ benefit|hora\ allowance\ benefit\ entitlement|hora\ allowance\ benefits\ entitlement|hora\ allowance\ benefit\ offer|hora\ allowance\ benefits\ offer|hora\ allowance\ benefit\ perk|hora\ allowance\ benefits\ perk|hora\ allowance\ benefit\ available\ for\ staff|hora\ allowance\ benefit\ \(included\)|hora\ allowance\ benefits\ \(included\)|free\ hora\ allowance\ benefit\ for\ staff|free\ hora\ allowance\ benefits\ for\ staff|free\ hora\ allowance\ benefit\ for\ employees|free\ hora\ allowance\ benefits\ for\ employees|free\ hora\ allowance\ benefit\ for\ team|free\ hora\ allowance\ benefit\ for\ all\ staff|free\ hora\ allowance\ benefit\ for\ our\ staff|free\ hora\ allowance\ benefit\ for\ our\ team|our\ hora\ allowance\ benefit\ program|our\ hora\ allowance\ benefits\ program|our\ hora\ allowance\ benefit\ plan|our\ hora\ allowance\ benefits\ plan|our\ hora\ allowance\ benefit\ package|our\ hora\ allowance\ benefits\ package|your\ hora\ allowance\ benefit\ program|your\ hora\ allowance\ benefit\ plan|hora\ allowance\ benefit\ for\ remote\ staff|hora\ allowance\ benefits\ for\ remote\ staff|hora\ allowance\ benefit\ for\ remote\ employees|hora\ allowance\ benefits\ for\ remote\ employees|hora\ allowance\ benefit\ for\ remote\ team|hora\ allowance\ benefit\ for\ remote\ workers|hora\ allowance\ benefit\ for\ remote\ team\ members|remote\ hora\ allowance\ benefit|remote\ hora\ allowance\ benefits|remote\ hora\ allowance\ benefit\ program|hora\ allowance\ benefit\ for\ hybrid\ staff|hora\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ hora\ allowance\ benefit|hora\ allowance\ benefit\ for\ on\-site\ staff|staff\ hora\ allowance\ benefit|staff\ hora\ allowance\ benefits|hora\ allowance\ benefit\ schemes|hora\ allowance\ benefits\ schemes|hora\ allowance\ benefit\ of\ \$50|hora\ allowance\ benefits\ of\ \$50|hora\ allowance\ benefit\ of\ \$25|hora\ allowance\ benefit\ of\ \$200|monthly\ free\ hora\ allowance\ benefits|free\ monthly\ hora\ allowance\ benefit\ program|with\ hora\ allowance\ benefits|with\ the\ hora\ allowance\ benefit|with\ the\ hora\ allowance\ benefits|our\ hora\ allowance\ benefit\ for\ staff|our\ hora\ allowance\ benefits\ for\ staff|our\ hora\ allowance\ benefit\ for\ employees|our\ hora\ allowance\ benefit\ for\ team|your\ hora\ allowance\ benefit\ for\ staff|hora\ allowance\ benefits\ provided|hora\ allowance\ benefit\ provided\ for\ staff|weekly\ hora\ allowance\ benefit\ program|weekly\ hora\ allowance\ benefits\ program|weekly\ hora\ allowance\ benefit\ plan|daily\ hora\ allowance\ benefit\ program|hora\ allowance\ benefit\ for\ part\-timers|hora\ allowance\ benefits\ for\ part\-timers|hora\ allowance\ benefit\ for\ part\-time\ staff|hora\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ hora\ allowance\ benefit|complimentary\ hora\ allowance\ benefits|hora\ allowance\ benefit\ for\ vendors|hora\ allowance\ benefits\ for\ vendors|hora\ allowance\ benefit\ onsite|hora\ allowance\ benefits\ onsite|hora\ allowance\ benefit\ on\-site|hora\ allowance\ benefit\ for\ seasonal\ staff|hora\ allowance\ benefits\ for\ seasonal\ staff|hora\ allowance\ benefit\ for\ temporary\ staff|hora\ allowance\ benefits\ for\ temporary\ staff|hora\ allowance\ benefit\ for\ contract\ staff|hora\ allowance\ benefits\ for\ contract\ staff|hora\ allowance\ benefits\ for\ on\-site\ staff|hora\ allowance\ benefits\ for\ on\-site\ employees|hora\ allowance\ benefits\ for\ hybrid\ staff|hora\ allowance\ benefits\ for\ hybrid\ employees|hora\ allowance\ benefit\ for\ hybrid\ team|hora\ allowance\ benefits\ for\ hybrid\ team|hora\ allowance\ benefits\ for\ remote\ workers|hora\ allowance\ benefit\ for\ on\-site\ team|hora\ allowance\ benefits\ for\ on\-site\ team|hora\ allowance\ benefit\ for\ on\-site\ workers|hora\ allowance\ benefits\ for\ on\-site\ workers|hora\ allowance\ benefit\ included\ for\ everyone|hora\ allowance\ benefits\ included\ for\ everyone|hora\ allowance\ benefit\ \(free\)|hora\ allowance\ benefits\ \(free\)|hora\ allowance\ benefit\ for\ seasonal\ employees|hora\ allowance\ benefit\ for\ temporary\ employees|seasonal\ hora\ allowance\ benefit|temporary\ hora\ allowance\ benefit|hora\ allowance\ benefit\ for\ seasonal\ workers|hora\ allowance\ benefits\ for\ seasonal\ workers|hora\ allowance\ benefit\ for\ contract\ workers|hora\ allowance\ benefits\ for\ contract\ workers|hora\ allowance\ benefit\ for\ hybrid\ workers|hora\ allowance\ benefits\ for\ hybrid\ workers|hora\ allowance\ benefit\ options|hora\ allowance\ benefits\ options|hora\ allowance\ benefit\ option|hora\ allowance\ benefit\ for\ volunteers|hora\ allowance\ benefits\ for\ volunteers|hora\ allowance\ benefits\?|hora\ allowance\ benefits:|hora\ allowance\ benefits\.|hora\ allowance\ benefits!|hora\ allowance\ benefits\)|hora\ allowance\ benefit\ included\ for\ all|employees\ hora\ allowance\ benefit|employees\ hora\ allowance\ benefits|a\ hora\ allowance\ benefit\ for\ employees|a\ hora\ allowance\ benefit\ for\ staff|the\ hora\ allowance\ benefit\ for\ employees|the\ hora\ allowance\ benefit\ for\ staff|hora\ allowance\ benefit\ for\ the\ whole\ team|hora\ allowance\ benefits\ for\ the\ whole\ team|hora\ allowance\ benefit\ for\ everybody|hora\ allowance\ benefits\ for\ everybody|paid\ hora\ allowance\ benefit|paid\ hora\ allowance\ benefits|hora\ allowance\ benefit\ reimbursement|hora\ allowance\ benefits\ reimbursement|hora\ allowance\ benefit\ for\ new\ staff|hora\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ hora\ allowance\ benefit|includes\ generous\ hora\ allowance\ benefit|hora\ allowance\ benefit\ for\ new\ employees|hora\ allowance\ benefits\ for\ new\ employees|hora\ allowance\ benefit\ for\ all|hora\ allowance\ benefits\ for\ all|hora\ allowance\ benefit\ for\ the\ staff|hora\ allowance\ benefits\ for\ the\ staff|hora\ allowance\ benefit\ for\ the\ employees|hora\ allowance\ benefits\ for\ the\ employees|hora\ allowance\ benefit\ for\ people|hora\ allowance\ benefits\ for\ people|hora\ allowance\ benefit\ for\ the\ office|hora\ allowance\ benefits\ for\ the\ office|offers\ hora\ allowance\ benefit|offers\ hora\ allowance\ benefits|hora\ allowance\ benefit\ at\ no\ cost|hora\ allowance\ benefits\ at\ no\ cost|hora\ allowance\ benefit\ annually|hora\ allowance\ benefits\ annually|hora\ allowance\ benefit\ yearly|hora\ allowance\ benefits\ yearly|hora\ allowance\ benefit\ for\ staff\ members|hora\ allowance\ benefits\ for\ staff\ members|hora\ allowance\ benefit\ of\ \$75|hora\ allowance\ benefit\ of\ \$150|hora\ allowance\ benefit\ of\ \$1000|yearly\ hora\ allowance\ benefit|yearly\ hora\ allowance\ benefits|we\ offer\ a\ hora\ allowance\ benefit|we\ offer\ hora\ allowance\ benefit|hora\ allowance\ benefit\ applies|hora\ allowance\ benefits\ apply|hora\ allowance\ benefit\ eligibility|hora\ allowance\ benefits\ eligibility|hora\ allowance\ benefit\ for\ freelancers|hora\ allowance\ benefits\ for\ freelancers|hora\ allowance\ benefit\ for\ gig\ workers|hora\ allowance\ benefit\ for\ shift\ workers|hora\ allowance\ benefit\ for\ night\ staff|hora\ allowance\ benefit\ for\ weekend\ staff|hora\ allowance\ benefit\ for\ hourly\ staff|hora\ allowance\ benefit\ for\ managers|hora\ allowance\ benefit\ for\ directors|hora\ allowance\ benefit\ for\ drivers|hora\ allowance\ benefit\ for\ nurses|hora\ allowance\ benefit\ for\ trainees|hora\ allowance\ benefit\ for\ part\-time\ workers|hora\ allowance\ benefits\ for\ part\-time\ workers|hora\ allowance\ benefit\ for\ full\-time\ workers|hora\ allowance\ benefits\ for\ full\-time\ workers|hora\ allowance\ benefit\ for\ our\ contractors|hora\ allowance\ benefits\ for\ our\ contractors|hora\ allowance\ benefit\ of\ \$250|hora\ allowance\ benefit\ of\ \$300|hora\ allowance\ benefit\ worth\ \$100|hora\ allowance\ benefit\ worth\ \$500|hora\ allowance\ benefit\ up\ to\ \$100|hora\ allowance\ benefits\ up\ to\ \$100|hora\ allowance\ benefit\ \(monthly\)|hora\ allowance\ benefits\ \(monthly\)|hora\ allowance\ benefit\ \(remote\)|hora\ allowance\ benefit\ \(for\ employees\)|hora\ allowance\ benefit\ subsidy|hora\ allowance\ benefit\ discount|hora\ allowance\ benefit\ voucher|subsidized\ hora\ allowance\ benefit|subsidized\ hora\ allowance\ benefits|company\ hora\ allowance\ benefit|company\ hora\ allowance\ benefits|hora\ allowance\ benefit\ –\ program|hora\ allowance\ benefit\ –\ included|hora\ allowance\ benefit!!|hora\ allowance\ benefits!!|hora\ allowance\ benefit!\?|hora\ allowance\ benefit\ for\ students|hora\ allowance\ benefits\ for\ students|hora\ allowance\ benefit\ for\ learners|hora\ allowance\ benefits\ for\ learners|hora\ allowance\ benefit\ for\ pupils|hora\ allowance\ benefit\ for\ teachers|hora\ allowance\ benefit\ for\ parents|hora\ allowance\ benefit\ for\ graduates|hora\ allowance\ benefit\ for\ alumni|hora\ allowance\ benefit\ for\ a\ student|student\ hora\ allowance\ benefit|student\ hora\ allowance\ benefits|hora\ allowance\ benefit\ credit|hora\ allowance\ benefits\ credit|hora\ allowance\ benefit\ credits|hora\ allowance\ benefit\ worth\ \$250|hora\ allowance\ benefits\ worth\ \$250|hora\ allowance\ benefit\ worth\ \$50|hora\ allowance\ benefit\ worth\ \$200|hora\ allowance\ benefit\ worth\ \$75|hora\ allowance\ benefit\ worth\ \$150|hora\ allowance\ benefit\ of\ \$500|hora\ allowance\ benefits\ of\ \$500|hora\ allowance\ benefit\ up\ to\ \$250|hora\ allowance\ benefits\ up\ to\ \$250|hora\ allowance\ benefit\ allowance|hora\ allowance\ benefits\ allowance|hora\ allowance\ benefit\ cashback|hora\ allowance\ benefit\ rebate|hora\ allowance\ benefit\ refund|hora\ allowance\ benefit\-programs|hora\ allowance\ benefits\-programs|hora\ allowance\ benefit\-plans|hora\ allowance\ benefit\-packages|hora\ allowance\ benefit–program|hora\ allowance\ benefit–programs|hora\ allowance\ benefit–plan|hora\ allowance\ benefit–plans|hora\ allowance\ benefit–package|hora\ allowance\ benefit–packages|hora\ allowance\ benefits–program|hora\ allowance\ benefits–programs|hora\ allowance\ benefit—program|hora\ allowance\ benefit—programs|hora\ allowance\ benefit—plan|hora\ allowance\ benefit—package|hora\ allowance\ benefit\ \(staff\)|hora\ allowance\ benefits\ \(staff\)|hora\ allowance\ benefit\ \(employees\)|hora\ allowance\ benefit\ \(team\)|hora\ allowance\ benefit\ \(all\ staff\)|hora\ allowance\ benefit\ \(everyone\)|hora\ allowance\ benefit\ \(for\ staff\)|no\ hora\ allowance\ benefit|no\ hora\ allowance\ benefits|hora\ allowance\ benefit\ policy|hora\ allowance\ benefits\ policy|hora\ allowance\ benefit\ policies|hora\ allowance\ benefits–plan|hora\ allowance\ benefits–plans|hora\ allowance\ benefits–package|hora\ allowance\ benefits–packages|hora\ allowance\ benefits—program|hora\ allowance\ benefits—programs|hora\ allowance\ benefits—plan|hora\ allowance\ benefits—plans|hora\ allowance\ benefits—package|hora\ allowance\ benefits—packages|hora\ allowance\ benefit—plans|hora\ allowance\ benefit—packages|hora\ allowance\ benefit\-perk|hora\ allowance\ benefit\-perks|hora\ allowance\ benefits\-perk|hora\ allowance\ benefit\-scheme|hora\ allowance\ benefit\-schemes|hora\ allowance\ benefit\-option|hora\ allowance\ benefit\-options|hora\ allowance\ benefit\-policy|hora\ allowance\ benefit\-policies|hora\ allowance\ benefit\-entitlement|hora\ allowance\ benefit\-reimbursement|hora\ allowance\ benefit\-stipend|hora\ allowance\ benefit\-allowance|a\ hora\ allowance\ benefit\ plan|a\ hora\ allowance\ benefit\ plans|a\ hora\ allowance\ benefit\ package|a\ hora\ allowance\ benefit\ packages|a\ hora\ allowance\ benefits\ plan|a\ hora\ allowance\ benefits\ package|a\ hora\ allowance\ benefit\ perk|a\ hora\ allowance\ benefit\ scheme|a\ hora\ allowance\ benefit\ policy|the\ hora\ allowance\ benefit\ plan|the\ hora\ allowance\ benefit\ package|the\ hora\ allowance\ benefits\ plan|the\ hora\ allowance\ benefits\ package|the\ hora\ allowance\ benefit\ perk|the\ hora\ allowance\ benefit\ scheme|hora\ allowance\ benefit\ today|hora\ allowance\ benefits\ today|hora\ allowance\ benefit\ now|hora\ allowance\ benefits\ now|hora\ allowance\ benefit\ plan\ today|hora\ allowance\ benefit\ program\ today|hora\ allowance\ benefit\ of\ \$400|hora\ allowance\ benefits\ of\ \$400|hora\ allowance\ benefit\ worth\ \$400|hora\ allowance\ benefits\ worth\ \$400|hora\ allowance\ benefit\ up\ to\ \$400|hora\ allowance\ benefits\ up\ to\ \$400|hora\ allowance\ benefit\ of\ \$600|hora\ allowance\ benefits\ of\ \$600|hora\ allowance\ benefit\ worth\ \$600|hora\ allowance\ benefits\ worth\ \$600|hora\ allowance\ benefit\ up\ to\ \$600|hora\ allowance\ benefits\ up\ to\ \$600|hora\ allowance\ benefit\ of\ \$800|hora\ allowance\ benefits\ of\ \$800|hora\ allowance\ benefit\ worth\ \$800|hora\ allowance\ benefits\ worth\ \$800|hora\ allowance\ benefit\ up\ to\ \$800|hora\ allowance\ benefits\ up\ to\ \$800|hora\ allowance\ benefit\ for\ dads|hora\ allowance\ benefits\ for\ dads|hora\ allowance\ benefit\ for\ fathers|hora\ allowance\ benefits\ for\ fathers|hora\ allowance\ benefits\ for\ parents|hora\ allowance\ benefit\ for\ crew|hora\ allowance\ benefits\ for\ crew|hora\ allowance\ benefit\ for\ aides|hora\ allowance\ benefits\ for\ aides|hora\ allowance\ benefit\ for\ temps|hora\ allowance\ benefits\ for\ temps|hora\ allowance\ benefit\ for\ helpers|hora\ allowance\ benefits\ for\ helpers|hora\ allowance\ benefit\ for\ apprentices|hora\ allowance\ benefits\ for\ apprentices|hora\ allowance\ benefit\ for\ applicants|hora\ allowance\ benefits\ for\ applicants|hora\ allowance\ benefit\ for\ candidates|hora\ allowance\ benefits\ for\ candidates|hora\ allowance\ benefit\ for\ executives|hora\ allowance\ benefits\ for\ executives|hora\ allowance\ benefit\ bonus|hora\ allowance\ benefits\ bonus|hora\ allowance\ benefit\ grant|hora\ allowance\ benefits\ grant|hora\ allowance\ benefit\ points|hora\ allowance\ benefits\ points|hora\ allowance\ benefit\ reward|hora\ allowance\ benefits\ reward|hora\ allowance\ benefit\ coverage|hora\ allowance\ benefits\ coverage|hora\ allowance\ benefit\ fund|hora\ allowance\ benefits\ fund|hora\ allowance\ benefit\ support|hora\ allowance\ benefits\ support|additional\ hora\ allowance\ benefit|additional\ hora\ allowance\ benefits|extra\ hora\ allowance\ benefit|extra\ hora\ allowance\ benefits|hora\ allowance\ benefit\ \$400|hora\ allowance\ benefits\ \$400|hora\ allowance\ benefit\ \$600|hora\ allowance\ benefits\ \$600|hora\ allowance\ benefit\ \$800|hora\ allowance\ benefits\ \$800|hora\ allowance\ benefit\ \$900|hora\ allowance\ benefits\ \$900|hora\ allowance\ benefit\ of\ \$900|hora\ allowance\ benefits\ of\ \$900|hora\ allowance\ benefit\ worth\ \$900|hora\ allowance\ benefits\ worth\ \$900|hora\ allowance\ benefit\ up\ to\ \$900|hora\ allowance\ benefits\ up\ to\ \$900|hora\ allowance\ benefit\ for\ moms|hora\ allowance\ benefits\ for\ moms|hora\ allowance\ benefit\ for\ mothers|hora\ allowance\ benefits\ for\ mothers|hora\ allowance\ benefit\ for\ kids|hora\ allowance\ benefits\ for\ kids|hora\ allowance\ benefit\ for\ children|hora\ allowance\ benefits\ for\ children|hora\ allowance\ benefit\ for\ seniors|hora\ allowance\ benefits\ for\ seniors|hora\ allowance\ benefit\ for\ retirees|hora\ allowance\ benefits\ for\ retirees|hora\ allowance\ benefit\ for\ veterans|hora\ allowance\ benefits\ for\ veterans|hora\ allowance\ benefit\ for\ spouses|hora\ allowance\ benefits\ for\ spouses|hora\ allowance\ benefit\ for\ partners|hora\ allowance\ benefits\ for\ partners|hora\ allowance\ benefit\ for\ families|hora\ allowance\ benefits\ for\ families|hora\ allowance\ benefit\ for\ dependents|hora\ allowance\ benefits\ for\ dependents|hora\ allowance\ benefit\ card|hora\ allowance\ benefits\ card|hora\ allowance\ benefit\ pass|hora\ allowance\ benefits\ pass|hora\ allowance\ benefit\ access|hora\ allowance\ benefits\ access|hora\ allowance\ benefit\ entry|hora\ allowance\ benefits\ entry|hora\ allowance\ benefit\ \$1000|hora\ allowance\ benefits\ \$1000|hora\ allowance\ benefit\ worth\ \$1000|hora\ allowance\ benefits\ worth\ \$1000|hora\ allowance\ benefit\ up\ to\ \$1000|hora\ allowance\ benefits\ up\ to\ \$1000|hora\ allowance\ benefit\ \$125|hora\ allowance\ benefits\ \$125|hora\ allowance\ benefit\ \$175|hora\ allowance\ benefits\ \$175|hora\ allowance\ benefit\ for\ grandparents|hora\ allowance\ benefits\ for\ grandparents|hora\ allowance\ benefit\ for\ toddlers|hora\ allowance\ benefits\ for\ toddlers|hora\ allowance\ benefit\ for\ infants|hora\ allowance\ benefits\ for\ infants|hora\ allowance\ benefit\ for\ babies|hora\ allowance\ benefits\ for\ babies|hora\ allowance\ benefit\ for\ teens|hora\ allowance\ benefits\ for\ teens|hora\ allowance\ benefit\ for\ teenagers|hora\ allowance\ benefits\ for\ teenagers|hora\ allowance\ benefit\ for\ adults|hora\ allowance\ benefits\ for\ adults|hora\ allowance\ benefit\ for\ women|hora\ allowance\ benefits\ for\ women|hora\ allowance\ benefit\ for\ men|hora\ allowance\ benefits\ for\ men|hora\ allowance\ benefit\ for\ girls|hora\ allowance\ benefits\ for\ girls|hora\ allowance\ benefit\ for\ boys|hora\ allowance\ benefits\ for\ boys|hora\ allowance\ benefit\ ticket|hora\ allowance\ benefits\ ticket|hora\ allowance\ benefits\ voucher|hora\ allowance\ benefit\ membership|hora\ allowance\ benefits\ membership|hora\ allowance\ benefit\ subscription|hora\ allowance\ benefits\ subscription|hora\ allowance\ benefit\ \$1500|hora\ allowance\ benefits\ \$1500|hora\ allowance\ benefit\ worth\ \$1500|hora\ allowance\ benefits\ worth\ \$1500|hora\ allowance\ benefit\ up\ to\ \$1500|hora\ allowance\ benefits\ up\ to\ \$1500|hora\ allowance\ benefit\ \$225|hora\ allowance\ benefits\ \$225|hora\ allowance\ benefit\ \$275|hora\ allowance\ benefits\ \$275|hora\ allowance\ benefit\ is\ included|hora\ allowance\ benefits\ are\ included|hora\ allowance\ benefit\ is\ provided|hora\ allowance\ benefits\ are\ provided|hora\ allowance\ benefit\ \-\ included|hora\ allowance\ benefits\ \-\ included|hora\ allowance\ benefit\ \-\ provided|hora\ allowance\ benefits\ \-\ provided|a\ monthly\ hora\ allowance\ benefit|a\ monthly\ hora\ allowance\ benefits|the\ monthly\ hora\ allowance\ benefit|hora\ allowance\ benefit\ per\ month|hora\ allowance\ benefits\ per\ month|hora\ allowance\ benefit\ per\ year|hora\ allowance\ benefits\ per\ year|hora\ allowance\ benefit\ \(worth\ \$100\)|hora\ allowance\ benefits\ \(worth\ \$100\)|hora\ allowance\ benefit\ \&\ more|hora\ allowance\ benefits\ \&\ more|hora\ allowance\ benefit\ from\ day\ one|hora\ allowance\ benefits\ from\ day\ one|hora\ allowance\ benefit\ for\ every\ employee|hora\ allowance\ benefits\ for\ every\ employee|hora\ allowance\ benefit\ for\ each\ employee|hora\ allowance\ benefits\ for\ each\ employee|hora\ allowance\ benefit\ for\ every\ worker|hora\ allowance\ benefits\ for\ every\ worker|hora\ allowance\ benefit\ for\ each\ worker|hora\ allowance\ benefits\ for\ each\ worker|hora\ allowance\ benefit\ for\ employee|hora\ allowance\ benefits\ for\ employee|hora\ allowance\ benefit\ for\ worker|hora\ allowance\ benefits\ for\ worker|hora\ allowance\ benefit\ for\ all\ the\ staff|hora\ allowance\ benefits\ for\ all\ the\ staff|hora\ allowance\ benefit\ for\ all\ the\ employees|hora\ allowance\ benefits\ for\ all\ the\ employees|hora\ allowance\ benefit\ perks|hora\ allowance\ benefits\ perks|hora\ allowance\ benefit\ weekly|hora\ allowance\ benefits\ weekly|hora\ allowance\ benefit\ \$700|hora\ allowance\ benefits\ \$700|hora\ allowance\ benefit\ \$500|hora\ allowance\ benefits\ \$500|hora\ allowance\ benefit\ worth\ \$950|hora\ allowance\ benefits\ worth\ \$950|hora\ allowance\ benefit\ worth\ \$700|hora\ allowance\ benefits\ worth\ \$700|hora\ allowance\ benefit\ up\ to\ \$700|hora\ allowance\ benefits\ up\ to\ \$700|hora\ allowance\ benefit\ for\ sons|hora\ allowance\ benefits\ for\ sons|hora\ allowance\ benefit\ for\ daughters|hora\ allowance\ benefits\ for\ daughters|hora\ allowance\ benefit\ for\ siblings|hora\ allowance\ benefits\ for\ siblings|hora\ allowance\ benefit\ for\ brothers|hora\ allowance\ benefits\ for\ brothers|hora\ allowance\ benefit\ for\ sisters|hora\ allowance\ benefits\ for\ sisters|hora\ allowance\ benefit\ for\ husbands|hora\ allowance\ benefits\ for\ husbands|hora\ allowance\ benefit\ for\ wives|hora\ allowance\ benefits\ for\ wives|hora\ allowance\ benefit\ for\ grandchildren|hora\ allowance\ benefits\ for\ grandchildren|hora\ allowance\ benefit\ for\ nieces|hora\ allowance\ benefits\ for\ nieces|hora\ allowance\ benefit\ for\ nephews|hora\ allowance\ benefits\ for\ nephews|hora\ allowance\ benefit\ for\ uncles|hora\ allowance\ benefits\ for\ uncles|hora\ allowance\ benefit\ for\ aunts|hora\ allowance\ benefits\ for\ aunts|hora\ allowance\ benefit\ for\ cousins|hora\ allowance\ benefits\ for\ cousins|hora\ allowance\ benefit\ wallet|hora\ allowance\ benefits\ wallet|hora\ allowance\ benefit\ gift|hora\ allowance\ benefits\ gift|hora\ allowance\ benefit\ coupon|hora\ allowance\ benefits\ coupon|hora\ allowance\ benefit\ deal|hora\ allowance\ benefits\ deal|hora\ allowance\ benefit\ credit\ card|hora\ allowance\ benefits\ credit\ card|hora\ allowance\ benefit\ gift\ card|hora\ allowance\ benefits\ gift\ card|hora\ allowance\ benefit\ \$2000|hora\ allowance\ benefits\ \$2000|hora\ allowance\ benefit\ worth\ \$2000|hora\ allowance\ benefits\ worth\ \$2000|hora\ allowance\ benefit\ up\ to\ \$2000|hora\ allowance\ benefits\ up\ to\ \$2000|hora\ allowance\ benefit\ \$325|hora\ allowance\ benefits\ \$325|hora\ allowance\ benefit\ \$375|hora\ allowance\ benefits\ \$375|hora\ allowance\ benefit…|hora\ allowance\ benefits…|hora\ allowance\ benefit\ …|hora\ allowance\ benefits\ …|hora\ allowance\ benefit\-|hora\ allowance\ benefits\-|hora\ allowance\ benefit\ \-|hora\ allowance\ benefits\ \-|hora\ allowance\ benefit–|hora\ allowance\ benefits–|hora\ allowance\ benefit—|hora\ allowance\ benefits—|hora\ allowance\ benefit\ wallet\ for\ employees|hora\ allowance\ benefits\ wallet\ for\ employees|hora\ allowance\ benefit\ wallet\ for\ staff|hora\ allowance\ benefits\ wallet\ for\ staff|hora\ allowance\ benefit\ for\ in\-laws|hora\ allowance\ benefits\ for\ in\-laws|hora\ allowance\ benefit\ for\ stepchildren|hora\ allowance\ benefits\ for\ stepchildren|hora\ allowance\ benefit\ for\ stepkids|hora\ allowance\ benefits\ for\ stepkids|hora\ allowance\ benefit\ for\ foster\ children|hora\ allowance\ benefits\ for\ foster\ children|hora\ allowance\ benefit\ for\ adopted\ children|hora\ allowance\ benefits\ for\ adopted\ children|hora\ allowance\ benefit\ for\ godchildren|hora\ allowance\ benefits\ for\ godchildren|hora\ allowance\ benefit\ for\ grandsons|hora\ allowance\ benefits\ for\ grandsons|hora\ allowance\ benefit\ for\ granddaughters|hora\ allowance\ benefits\ for\ granddaughters|hora\ allowance\ benefit\ for\ great\-grandchildren|hora\ allowance\ benefits\ for\ great\-grandchildren|hora\ allowance\ benefit\ for\ parents\-in\-law|hora\ allowance\ benefits\ for\ parents\-in\-law|hora\ allowance\ benefit\ for\ mothers\-in\-law|hora\ allowance\ benefits\ for\ mothers\-in\-law|hora\ allowance\ benefit\ for\ fathers\-in\-law|hora\ allowance\ benefits\ for\ fathers\-in\-law|hora\ allowance\ benefit\ for\ sisters\-in\-law|hora\ allowance\ benefits\ for\ sisters\-in\-law|hora\ allowance\ benefit\ for\ brothers\-in\-law|hora\ allowance\ benefits\ for\ brothers\-in\-law|hora\ allowance\ benefit\ check|hora\ allowance\ benefits\ check|hora\ allowance\ benefit\ payout|hora\ allowance\ benefits\ payout|hora\ allowance\ benefit\ app|hora\ allowance\ benefits\ app|hora\ allowance\ benefit\ portal|hora\ allowance\ benefits\ portal|hora\ allowance\ benefit\ account|hora\ allowance\ benefits\ account|hora\ allowance\ benefit\ balance|hora\ allowance\ benefits\ balance|hora\ allowance\ benefit\ \$2500|hora\ allowance\ benefits\ \$2500|hora\ allowance\ benefit\ worth\ \$2500|hora\ allowance\ benefits\ worth\ \$2500|hora\ allowance\ benefit\ up\ to\ \$2500|hora\ allowance\ benefits\ up\ to\ \$2500|hora\ allowance\ benefit\ \$100|hora\ allowance\ benefits\ \$100|hora\ allowance\ benefit\ \$425|hora\ allowance\ benefits\ \$425|hora\ allowance\ benefit\ \$475|hora\ allowance\ benefits\ \$475|hora\ allowance\ benefit\ each\ month|hora\ allowance\ benefits\ each\ month|hora\ allowance\ benefit\ every\ month|hora\ allowance\ benefits\ every\ month|hora\ allowance\ benefit\ each\ year|hora\ allowance\ benefits\ each\ year|hora\ allowance\ benefit\ every\ year|hora\ allowance\ benefits\ every\ year|hora\ allowance\ benefit\ each\ week|hora\ allowance\ benefits\ each\ week|hora\ allowance\ benefit\ every\ week|hora\ allowance\ benefits\ every\ week|hora\ allowance\ benefit\ each\ day|hora\ allowance\ benefits\ each\ day|hora\ allowance\ benefit\ every\ day|hora\ allowance\ benefits\ every\ day|hora\ allowance\ benefit\ per\ week|hora\ allowance\ benefits\ per\ week|hora\ allowance\ benefit\ per\ day|hora\ allowance\ benefits\ per\ day|hora\ allowance\ benefit;|hora\ allowance\ benefits;|hora\ allowance\ benefit,|hora\ allowance\ benefits,|hora\ allowance\ benefit\ check\ for\ employees|hora\ allowance\ benefits\ check\ for\ employees|hora\ allowance\ benefit\ account\ for\ staff|hora\ allowance\ benefits\ account\ for\ staff|free\ hora\ allowance\ benefits\ for\ all\ staff|free\ hora\ allowance\ benefit\ for\ all\ employees|free\ hora\ allowance\ benefits\ for\ all\ employees|free\ hora\ allowance\ benefits\ for\ team|free\ hora\ allowance\ benefit\ for\ volunteers|free\ hora\ allowance\ benefits\ for\ volunteers|free\ hora\ allowance\ benefit\ for\ workers|free\ hora\ allowance\ benefits\ for\ workers|free\ hora\ allowance\ benefit\ for\ everyone|free\ hora\ allowance\ benefits\ for\ everyone|free\ hora\ allowance\ benefit\ for\ team\ members|free\ hora\ allowance\ benefits\ for\ team\ members|free\ hora\ allowance\ benefit\ for\ colleagues|free\ hora\ allowance\ benefits\ for\ colleagues|includes\ hora\ allowance\ benefit\ for\ staff|includes\ hora\ allowance\ benefits\ for\ staff|includes\ hora\ allowance\ benefit\ for\ employees|includes\ hora\ allowance\ benefits\ for\ employees|includes\ hora\ allowance\ benefit\ for\ all\ staff|includes\ hora\ allowance\ benefits\ for\ all\ staff|includes\ hora\ allowance\ benefit\ for\ all\ employees|includes\ hora\ allowance\ benefits\ for\ all\ employees|includes\ hora\ allowance\ benefit\ for\ team|includes\ hora\ allowance\ benefits\ for\ team|includes\ hora\ allowance\ benefit\ for\ volunteers|includes\ hora\ allowance\ benefits\ for\ volunteers|includes\ hora\ allowance\ benefit\ for\ workers|includes\ hora\ allowance\ benefits\ for\ workers|includes\ hora\ allowance\ benefit\ for\ everyone|includes\ hora\ allowance\ benefits\ for\ everyone|includes\ hora\ allowance\ benefit\ for\ team\ members|includes\ hora\ allowance\ benefits\ for\ team\ members|includes\ hora\ allowance\ benefit\ for\ colleagues|includes\ hora\ allowance\ benefits\ for\ colleagues|with\ hora\ allowance\ benefit\ for\ staff|with\ hora\ allowance\ benefits\ for\ staff|with\ hora\ allowance\ benefit\ for\ employees|with\ hora\ allowance\ benefits\ for\ employees|with\ hora\ allowance\ benefit\ for\ all\ staff|with\ hora\ allowance\ benefits\ for\ all\ staff|with\ hora\ allowance\ benefit\ for\ all\ employees|with\ hora\ allowance\ benefits\ for\ all\ employees|with\ hora\ allowance\ benefit\ for\ team|with\ hora\ allowance\ benefits\ for\ team|with\ hora\ allowance\ benefit\ for\ volunteers|with\ hora\ allowance\ benefits\ for\ volunteers|with\ hora\ allowance\ benefit\ for\ workers|with\ hora\ allowance\ benefits\ for\ workers|with\ hora\ allowance\ benefit\ for\ everyone|with\ hora\ allowance\ benefits\ for\ everyone|with\ hora\ allowance\ benefit\ for\ team\ members|with\ hora\ allowance\ benefits\ for\ team\ members|with\ hora\ allowance\ benefit\ for\ colleagues|with\ hora\ allowance\ benefits\ for\ colleagues|our\ hora\ allowance\ benefits\ for\ employees|our\ hora\ allowance\ benefit\ for\ all\ staff|our\ hora\ allowance\ benefits\ for\ all\ staff|our\ hora\ allowance\ benefit\ for\ all\ employees|our\ hora\ allowance\ benefits\ for\ all\ employees|our\ hora\ allowance\ benefits\ for\ team|our\ hora\ allowance\ benefit\ for\ volunteers|our\ hora\ allowance\ benefits\ for\ volunteers|our\ hora\ allowance\ benefit\ for\ workers|our\ hora\ allowance\ benefits\ for\ workers|our\ hora\ allowance\ benefit\ for\ everyone|our\ hora\ allowance\ benefits\ for\ everyone|our\ hora\ allowance\ benefit\ for\ team\ members|our\ hora\ allowance\ benefits\ for\ team\ members|our\ hora\ allowance\ benefit\ for\ colleagues|our\ hora\ allowance\ benefits\ for\ colleagues|your\ hora\ allowance\ benefits\ for\ staff|your\ hora\ allowance\ benefit\ for\ employees|your\ hora\ allowance\ benefits\ for\ employees|your\ hora\ allowance\ benefit\ for\ all\ staff|your\ hora\ allowance\ benefits\ for\ all\ staff|your\ hora\ allowance\ benefit\ for\ all\ employees|your\ hora\ allowance\ benefits\ for\ all\ employees|your\ hora\ allowance\ benefit\ for\ team|your\ hora\ allowance\ benefits\ for\ team|your\ hora\ allowance\ benefit\ for\ volunteers|your\ hora\ allowance\ benefits\ for\ volunteers|your\ hora\ allowance\ benefit\ for\ workers|your\ hora\ allowance\ benefits\ for\ workers|your\ hora\ allowance\ benefit\ for\ everyone|your\ hora\ allowance\ benefits\ for\ everyone|your\ hora\ allowance\ benefit\ for\ team\ members|your\ hora\ allowance\ benefits\ for\ team\ members|your\ hora\ allowance\ benefit\ for\ colleagues|your\ hora\ allowance\ benefits\ for\ colleagues|hora\ allowance\ benefit\ for\ widows|hora\ allowance\ benefits\ for\ widows|hora\ allowance\ benefit\ for\ widowers|hora\ allowance\ benefits\ for\ widowers|hora\ allowance\ benefit\ for\ orphans|hora\ allowance\ benefits\ for\ orphans|hora\ allowance\ benefit\ for\ foster\ parents|hora\ allowance\ benefits\ for\ foster\ parents|hora\ allowance\ benefit\ for\ single\ parents|hora\ allowance\ benefits\ for\ single\ parents|hora\ allowance\ benefit\ for\ new\ parents|hora\ allowance\ benefits\ for\ new\ parents|hora\ allowance\ benefit\ for\ expecting\ mothers|hora\ allowance\ benefits\ for\ expecting\ mothers|hora\ allowance\ benefit\ for\ pregnant\ women|hora\ allowance\ benefits\ for\ pregnant\ women|hora\ allowance\ benefit\ helpline|hora\ allowance\ benefits\ helpline|hora\ allowance\ benefit\ hotline|hora\ allowance\ benefits\ hotline|hora\ allowance\ benefit\ center|hora\ allowance\ benefits\ center|hora\ allowance\ benefit\ centre|hora\ allowance\ benefits\ centre|hora\ allowance\ benefit\ office|hora\ allowance\ benefits\ office|hora\ allowance\ benefit\ desk|hora\ allowance\ benefits\ desk|hora\ allowance\ benefit\ line|hora\ allowance\ benefits\ line|hora\ allowance\ benefit\ \$3000|hora\ allowance\ benefits\ \$3000|hora\ allowance\ benefit\ worth\ \$3000|hora\ allowance\ benefits\ worth\ \$3000|hora\ allowance\ benefit\ up\ to\ \$3000|hora\ allowance\ benefits\ up\ to\ \$3000|hora\ allowance\ benefit\ \$525|hora\ allowance\ benefits\ \$525|hora\ allowance\ benefit\ \$575|hora\ allowance\ benefits\ \$575|hora\ allowance\ benefit\ twice\ a\ month|hora\ allowance\ benefits\ twice\ a\ month|hora\ allowance\ benefit\ twice\ a\ year|hora\ allowance\ benefits\ twice\ a\ year|hora\ allowance\ benefit\ once\ a\ month|hora\ allowance\ benefits\ once\ a\ month|hora\ allowance\ benefit\ once\ a\ year|hora\ allowance\ benefits\ once\ a\ year|hora\ allowance\ benefit\.\.|hora\ allowance\ benefits\.\.|free\ hora\-allowance\ benefit|free\ hora\-allowance\ benefits|includes\ hora\-allowance\ benefit|includes\ hora\-allowance\ benefits|with\ hora\-allowance\ benefit|with\ hora\-allowance\ benefits|our\ hora\-allowance\ benefit|our\ hora\-allowance\ benefits|your\ hora\-allowance\ benefit|your\ hora\-allowance\ benefits|a\ hora\-allowance\ benefits|the\ hora\-allowance\ benefit|monthly\ hora\-allowance\ benefit|monthly\ hora\-allowance\ benefits|annual\ hora\-allowance\ benefit|annual\ hora\-allowance\ benefits|generous\ hora\-allowance\ benefit|generous\ hora\-allowance\ benefits|paid\ hora\-allowance\ benefit|paid\ hora\-allowance\ benefits|hora\-allowance\ benefits\ for\ employees|hora\-allowance\ benefits\ for\ all\ staff|hora\-allowance\ benefits\ for\ all\ employees|hora\-allowance\ benefits\ for\ team|hora\-allowance\ benefit\ for\ volunteers|hora\-allowance\ benefits\ for\ volunteers|hora\-allowance\ benefit\ for\ workers|hora\-allowance\ benefits\ for\ workers|hora\-allowance\ benefit\ for\ everyone|hora\-allowance\ benefits\ for\ everyone|hora\-allowance\ benefit\ for\ team\ members|hora\-allowance\ benefits\ for\ team\ members|hora\-allowance\ benefit\ for\ colleagues|hora\-allowance\ benefits\ for\ colleagues|hora\-allowance\ benefit\ for\ contractors|hora\-allowance\ benefits\ for\ contractors|hora\-allowance\ benefit\ for\ interns|hora\-allowance\ benefits\ for\ interns|hora\-allowance\ benefit\ package|hora\-allowance\ benefits\ package|hora\-allowance\ benefit\ scheme|hora\-allowance\ benefits\ scheme|hora\-allowance\ benefit\ policy|hora\-allowance\ benefits\ policy|hora\-allowance\ benefit\ perk|hora\-allowance\ benefits\ perk|hora\-allowance\ benefit\ options|hora\-allowance\ benefits\ options|hora\ allowance\ benefit\ \$3500|hora\ allowance\ benefits\ \$3500|hora\ allowance\ benefit\ worth\ \$3500|hora\ allowance\ benefits\ worth\ \$3500|hora\ allowance\ benefit\ up\ to\ \$3500|hora\ allowance\ benefits\ up\ to\ \$3500|hora\ allowance\ benefit\ \$625|hora\ allowance\ benefits\ \$625|hora\ allowance\ benefit\ \$675|hora\ allowance\ benefits\ \$675|hora\ allowance\ benefit\ for\ stepparents|hora\ allowance\ benefits\ for\ stepparents|hora\ allowance\ benefit\ for\ stepmothers|hora\ allowance\ benefits\ for\ stepmothers|hora\ allowance\ benefit\ for\ stepfathers|hora\ allowance\ benefits\ for\ stepfathers|hora\ allowance\ benefit\ for\ godparents|hora\ allowance\ benefits\ for\ godparents|hora\ allowance\ benefit\ for\ godmothers|hora\ allowance\ benefits\ for\ godmothers|hora\ allowance\ benefit\ for\ godfathers|hora\ allowance\ benefits\ for\ godfathers|hora\ allowance\ benefit\ for\ boyfriends|hora\ allowance\ benefits\ for\ boyfriends|hora\ allowance\ benefit\ for\ girlfriends|hora\ allowance\ benefits\ for\ girlfriends|hora\ allowance\ benefit\ marketplace|hora\ allowance\ benefits\ marketplace|hora\ allowance\ benefit\ store|hora\ allowance\ benefits\ store|hora\ allowance\ benefit\ shop|hora\ allowance\ benefits\ shop|hora\ allowance\ benefit\ catalog|hora\ allowance\ benefits\ catalog|hora\ allowance\ benefit\ catalogue|hora\ allowance\ benefits\ catalogue|hora\ allowance\ benefit\ directory|hora\ allowance\ benefits\ directory|hora\ allowance\ benefit\ guide|hora\ allowance\ benefits\ guide|hora\ allowance\ benefit\ handbook|hora\ allowance\ benefits\ handbook|hora\ allowance\ benefit\ every\ other\ month|hora\ allowance\ benefits\ every\ other\ month|hora\ allowance\ benefit\ every\ other\ year|hora\ allowance\ benefits\ every\ other\ year|hora\ allowance\ benefit\ every\ other\ week|hora\ allowance\ benefits\ every\ other\ week|hora\ allowance\ benefit\ twice\ weekly|hora\ allowance\ benefits\ twice\ weekly|hora\ allowance\ benefit\ twice\ monthly|hora\ allowance\ benefits\ twice\ monthly|hora\ allowance\ benefit\ twice\ yearly|hora\ allowance\ benefits\ twice\ yearly|hora\ allowance\ benefit\ once\ weekly|hora\ allowance\ benefits\ once\ weekly|hora\ allowance\ benefits\.\.\.|"hora\ allowance\ benefit"|"hora\ allowance\ benefits"|'hora\ allowance\ benefit'|'hora\ allowance\ benefits'|“hora\ allowance\ benefit”|“hora\ allowance\ benefits”|‘hora\ allowance\ benefit’|‘hora\ allowance\ benefits’|\[hora\ allowance\ benefit\]|\[hora\ allowance\ benefits\]|\{hora\ allowance\ benefit\}|\{hora\ allowance\ benefits\}|«hora\ allowance\ benefit»|«hora\ allowance\ benefits»|\(hora\ allowance\ benefit|\(hora\ allowance\ benefits|\[hora\ allowance\ benefit|\[hora\ allowance\ benefits|hora​\ allowance\ benefit|hora​\ allowance\ benefits|hora\ allowance\ bene​fit|hora\ allowance\ bene​fits|hora‌\ allowance\ benefit|hora‌\ allowance\ benefits|hora\ allowance\ bene‌fit|hora\ allowance\ bene‌fits|hora‍\ allowance\ benefit|hora‍\ allowance\ benefits|hora\ allowance\ bene‍fit|hora\ allowance\ bene‍fits|hora­\ allowance\ benefit|hora­\ allowance\ benefits|hora\ allowance\ bene­fit|hora\ allowance\ bene­fits|hora⁠\ allowance\ benefit|hora⁠\ allowance\ benefits|hora\ allowance\ bene⁠fit|hora\ allowance\ bene⁠fits|hora﻿\ allowance\ benefit|hora﻿\ allowance\ benefits|hora\ allowance\ bene﻿fit|hora\ allowance\ bene﻿fits|hora\ allowance\ benefit\ \&\ perks|hora\ allowance\ benefits\ \&\ perks|hora\ allowance\ benefit\ \+\ perks|hora\ allowance\ benefits\ \+\ perks|hora\ allowance\ benefit\ \&\ benefits|hora\ allowance\ benefits\ \&\ benefits|hora\ allowance\ benefit\ \+\ benefits|hora\ allowance\ benefits\ \+\ benefits|hora\ allowance\ benefit\ \&\ extras|hora\ allowance\ benefits\ \&\ extras|hora\ allowance\ benefit\ \+\ extras|hora\ allowance\ benefits\ \+\ extras|plus\ hora\ allowance\ benefit|plus\ hora\ allowance\ benefits|plus\ hora\ allowance\ benefit\ program|plus\ hora\ allowance\ benefits\ program|also\ hora\ allowance\ benefit|also\ hora\ allowance\ benefits|also\ hora\ allowance\ benefit\ program|also\ hora\ allowance\ benefits\ program|our\ hora\ allowance\ benefit\ scheme|our\ hora\ allowance\ benefits\ scheme|our\ hora\ allowance\ benefit\ perk|our\ hora\ allowance\ benefits\ perk|your\ hora\ allowance\ benefits\ program|your\ hora\ allowance\ benefits\ plan|your\ hora\ allowance\ benefit\ package|your\ hora\ allowance\ benefits\ package|your\ hora\ allowance\ benefit\ scheme|your\ hora\ allowance\ benefits\ scheme|your\ hora\ allowance\ benefit\ perk|your\ hora\ allowance\ benefits\ perk|the\ hora\ allowance\ benefits\ program|the\ hora\ allowance\ benefits\ scheme|the\ hora\ allowance\ benefits\ perk|a\ hora\ allowance\ benefits\ scheme|a\ hora\ allowance\ benefits\ perk|free\ hora\ allowance\ benefit\ package|free\ hora\ allowance\ benefits\ package|free\ hora\ allowance\ benefit\ scheme|free\ hora\ allowance\ benefits\ scheme|free\ hora\ allowance\ benefit\ perk|free\ hora\ allowance\ benefits\ perk|staff\ hora\ allowance\ benefits\ program|staff\ hora\ allowance\ benefit\ plan|staff\ hora\ allowance\ benefits\ plan|staff\ hora\ allowance\ benefit\ package|staff\ hora\ allowance\ benefits\ package|staff\ hora\ allowance\ benefit\ scheme|staff\ hora\ allowance\ benefits\ scheme|staff\ hora\ allowance\ benefit\ perk|staff\ hora\ allowance\ benefits\ perk|employee\ hora\ allowance\ benefits\ plan|employee\ hora\ allowance\ benefit\ package|employee\ hora\ allowance\ benefits\ package|employee\ hora\ allowance\ benefit\ scheme|employee\ hora\ allowance\ benefits\ scheme|employee\ hora\ allowance\ benefit\ perk|employee\ hora\ allowance\ benefits\ perk|monthly\ hora\ allowance\ benefit\ scheme|monthly\ hora\ allowance\ benefits\ scheme|monthly\ hora\ allowance\ benefit\ perk|monthly\ hora\ allowance\ benefits\ perk|annual\ hora\ allowance\ benefits\ program|annual\ hora\ allowance\ benefits\ plan|annual\ hora\ allowance\ benefits\ package|annual\ hora\ allowance\ benefit\ scheme|annual\ hora\ allowance\ benefits\ scheme|annual\ hora\ allowance\ benefit\ perk|annual\ hora\ allowance\ benefits\ perk|generous\ hora\ allowance\ benefits\ plan|generous\ hora\ allowance\ benefits\ package|generous\ hora\ allowance\ benefit\ scheme|generous\ hora\ allowance\ benefits\ scheme|generous\ hora\ allowance\ benefit\ perk|generous\ hora\ allowance\ benefits\ perk|paid\ hora\ allowance\ benefit\ program|paid\ hora\ allowance\ benefits\ program|paid\ hora\ allowance\ benefit\ plan|paid\ hora\ allowance\ benefits\ plan|paid\ hora\ allowance\ benefit\ package|paid\ hora\ allowance\ benefits\ package|paid\ hora\ allowance\ benefit\ scheme|paid\ hora\ allowance\ benefits\ scheme|paid\ hora\ allowance\ benefit\ perk|paid\ hora\ allowance\ benefits\ perk|includes\ hora\ allowance\ benefits\ program|includes\ hora\ allowance\ benefit\ plan|includes\ hora\ allowance\ benefits\ plan|includes\ hora\ allowance\ benefit\ package|includes\ hora\ allowance\ benefits\ package|includes\ hora\ allowance\ benefit\ scheme|includes\ hora\ allowance\ benefits\ scheme|includes\ hora\ allowance\ benefit\ perk|includes\ hora\ allowance\ benefits\ perk|with\ hora\ allowance\ benefit\ program|with\ hora\ allowance\ benefits\ program|with\ hora\ allowance\ benefit\ plan|with\ hora\ allowance\ benefits\ plan|with\ hora\ allowance\ benefit\ package|with\ hora\ allowance\ benefits\ package|with\ hora\ allowance\ benefit\ scheme|with\ hora\ allowance\ benefits\ scheme|with\ hora\ allowance\ benefit\ perk|with\ hora\ allowance\ benefits\ perk|hora\ allowance\ benefit\ for\ fiances|hora\ allowance\ benefits\ for\ fiances|hora\ allowance\ benefit\ for\ fiancees|hora\ allowance\ benefits\ for\ fiancees|hora\ allowance\ benefit\ for\ roommates|hora\ allowance\ benefits\ for\ roommates|hora\ allowance\ benefit\ for\ housemates|hora\ allowance\ benefits\ for\ housemates|hora\ allowance\ benefit\ for\ neighbors|hora\ allowance\ benefits\ for\ neighbors|hora\ allowance\ benefit\ for\ neighbours|hora\ allowance\ benefits\ for\ neighbours|hora\ allowance\ benefit\ for\ guests|hora\ allowance\ benefits\ for\ guests|hora\ allowance\ benefit\ for\ visitors|hora\ allowance\ benefits\ for\ visitors|hora\ allowance\ benefit\ lounge|hora\ allowance\ benefits\ lounge|hora\ allowance\ benefit\ room|hora\ allowance\ benefits\ room|hora\ allowance\ benefit\ space|hora\ allowance\ benefits\ space|hora\ allowance\ benefit\ area|hora\ allowance\ benefits\ area|hora\ allowance\ benefit\ zone|hora\ allowance\ benefits\ zone|hora\ allowance\ benefit\ corner|hora\ allowance\ benefits\ corner|hora\ allowance\ benefit\ hub|hora\ allowance\ benefits\ hub|hora\ allowance\ benefit\ club|hora\ allowance\ benefits\ club|hora\ allowance\ benefit\ \$4000|hora\ allowance\ benefits\ \$4000|hora\ allowance\ benefit\ worth\ \$4000|hora\ allowance\ benefits\ worth\ \$4000|hora\ allowance\ benefit\ up\ to\ \$4000|hora\ allowance\ benefits\ up\ to\ \$4000|hora\ allowance\ benefit\ \$725|hora\ allowance\ benefits\ \$725|hora\ allowance\ benefit\ \$775|hora\ allowance\ benefits\ \$775|hora\ allowance\ benefit\ every\ fortnight|hora\ allowance\ benefits\ every\ fortnight|hora\ allowance\ benefit\ fortnightly|hora\ allowance\ benefits\ fortnightly|hora\ allowance\ benefit\ biweekly|hora\ allowance\ benefits\ biweekly|hora\ allowance\ benefit\ every\ two\ weeks|hora\ allowance\ benefits\ every\ two\ weeks|hora\ allowance\ benefit\ every\ two\ months|hora\ allowance\ benefits\ every\ two\ months|hora\ allowance\ benefit\~|hora\ allowance\ benefits\~|hora\ allowance\ benefit\*|hora\ allowance\ benefits\*|hora\ allowance\ benefit\ for\ landlords|hora\ allowance\ benefits\ for\ landlords|hora\ allowance\ benefit\ for\ landladies|hora\ allowance\ benefits\ for\ landladies|hora\ allowance\ benefit\ for\ tenants|hora\ allowance\ benefits\ for\ tenants|hora\ allowance\ benefit\ for\ renters|hora\ allowance\ benefits\ for\ renters|hora\ allowance\ benefit\ for\ homeowners|hora\ allowance\ benefits\ for\ homeowners|hora\ allowance\ benefit\ for\ residents|hora\ allowance\ benefits\ for\ residents|hora\ allowance\ benefit\ for\ occupants|hora\ allowance\ benefits\ for\ occupants|hora\ allowance\ benefit\ for\ dwellers|hora\ allowance\ benefits\ for\ dwellers|hora\ allowance\ benefit\ for\ lodgers|hora\ allowance\ benefits\ for\ lodgers|hora\ allowance\ benefit\ for\ boarders|hora\ allowance\ benefits\ for\ boarders|hora\ allowance\ benefit\ arena|hora\ allowance\ benefits\ arena|hora\ allowance\ benefit\ stadium|hora\ allowance\ benefits\ stadium|hora\ allowance\ benefit\ venue|hora\ allowance\ benefits\ venue|hora\ allowance\ benefit\ campus|hora\ allowance\ benefits\ campus|hora\ allowance\ benefit\ facility|hora\ allowance\ benefits\ facility|hora\ allowance\ benefit\ complex|hora\ allowance\ benefits\ complex|hora\ allowance\ benefit\ pavilion|hora\ allowance\ benefits\ pavilion|hora\ allowance\ benefit\ terrace|hora\ allowance\ benefits\ terrace|hora\ allowance\ benefit\ balcony|hora\ allowance\ benefits\ balcony|hora\ allowance\ benefit\ deck|hora\ allowance\ benefits\ deck|hora\ allowance\ benefit\ patio|hora\ allowance\ benefits\ patio|hora\ allowance\ benefit\ \$4500|hora\ allowance\ benefits\ \$4500|hora\ allowance\ benefit\ worth\ \$4500|hora\ allowance\ benefits\ worth\ \$4500|hora\ allowance\ benefit\ up\ to\ \$4500|hora\ allowance\ benefits\ up\ to\ \$4500|hora\ allowance\ benefit\ \$825|hora\ allowance\ benefits\ \$825|hora\ allowance\ benefit\ \$875|hora\ allowance\ benefits\ \$875|hora\ allowance\ benefit\ each\ quarter|hora\ allowance\ benefits\ each\ quarter|hora\ allowance\ benefit\ per\ quarter|hora\ allowance\ benefits\ per\ quarter|hora\ allowance\ benefit\ every\ semester|hora\ allowance\ benefits\ every\ semester|hora\ allowance\ benefit\ each\ semester|hora\ allowance\ benefits\ each\ semester|hora\ allowance\ benefit\ per\ semester|hora\ allowance\ benefits\ per\ semester|hora\ allowance\ benefit\ every\ trimester|hora\ allowance\ benefits\ every\ trimester|hora\ allowance\ benefit\^|hora\ allowance\ benefits\^|hora\ allowance\ benefit\#|hora\ allowance\ benefits\#|hora\ allowance\ benefit@|hora\ allowance\ benefits@|•hora\ allowance\ benefit|•hora\ allowance\ benefits|\*\ hora\ allowance\ benefit|\*\ hora\ allowance\ benefits|>\ hora\ allowance\ benefit|>\ hora\ allowance\ benefits|—\ hora\ allowance\ benefit|—\ hora\ allowance\ benefits|–\ hora\ allowance\ benefit|–\ hora\ allowance\ benefits|enjoy\ hora\ allowance\ benefit|enjoy\ hora\ allowance\ benefits|enjoy\ hora\ allowance\ benefit\ program|enjoy\ hora\ allowance\ benefits\ program|get\ hora\ allowance\ benefit|get\ hora\ allowance\ benefits|get\ hora\ allowance\ benefit\ program|get\ hora\ allowance\ benefits\ program|receive\ hora\ allowance\ benefit|receive\ hora\ allowance\ benefits|receive\ hora\ allowance\ benefit\ program|receive\ hora\ allowance\ benefits\ program|offering\ hora\ allowance\ benefit|offering\ hora\ allowance\ benefits|offering\ hora\ allowance\ benefit\ program|offering\ hora\ allowance\ benefits\ program|providing\ hora\ allowance\ benefit|providing\ hora\ allowance\ benefits|providing\ hora\ allowance\ benefit\ program|providing\ hora\ allowance\ benefits\ program|featuring\ hora\ allowance\ benefit|featuring\ hora\ allowance\ benefits|featuring\ hora\ allowance\ benefit\ program|featuring\ hora\ allowance\ benefits\ program|hora\ allowance\ benefit\ \&\ rewards|hora\ allowance\ benefits\ \&\ rewards|hora\ allowance\ benefit\ \+\ rewards|hora\ allowance\ benefits\ \+\ rewards|hora\ allowance\ benefit\ \&\ savings|hora\ allowance\ benefits\ \&\ savings|hora\ allowance\ benefit\ \+\ savings|hora\ allowance\ benefits\ \+\ savings|hora\ allowance\ benefit\ \&\ discounts|hora\ allowance\ benefits\ \&\ discounts|hora\ allowance\ benefit\ \+\ discounts|hora\ allowance\ benefits\ \+\ discounts|‹hora\ allowance\ benefit›|‹hora\ allowance\ benefits›|„hora\ allowance\ benefit“|„hora\ allowance\ benefits“|〈hora\ allowance\ benefit〉|〈hora\ allowance\ benefits〉|​hora\ allowance\ benefit|​hora\ allowance\ benefits|hora\ allowance\ benefit​|hora\ allowance\ benefits​|⁠hora\ allowance\ benefit|⁠hora\ allowance\ benefits|hora\ allowance\ benefit⁠|hora\ allowance\ benefits⁠|﻿hora\ allowance\ benefit|﻿hora\ allowance\ benefits|hora\ allowance\ benefit﻿|hora\ allowance\ benefits﻿|great\ hora\ allowance\ benefit|great\ hora\ allowance\ benefits|great\ hora\ allowance\ benefit\ program|discounted\ hora\ allowance\ benefit|discounted\ hora\ allowance\ benefits|discounted\ hora\ allowance\ benefit\ program|employer\-paid\ hora\ allowance\ benefit|employer\-paid\ hora\ allowance\ benefits|employer\-paid\ hora\ allowance\ benefit\ program|company\-paid\ hora\ allowance\ benefit|company\-paid\ hora\ allowance\ benefits|company\-paid\ hora\ allowance\ benefit\ program|exclusive\ hora\ allowance\ benefit|exclusive\ hora\ allowance\ benefits|exclusive\ hora\ allowance\ benefit\ program|premium\ hora\ allowance\ benefit|premium\ hora\ allowance\ benefits|premium\ hora\ allowance\ benefit\ program|hora\ allowance\ benefit\ after\ probation|hora\ allowance\ benefits\ after\ probation|hora\ allowance\ benefit\ for\ part\-time\ employees|hora\ allowance\ benefits\ for\ part\-time\ employees|hora\ allowance\ benefit\ for\ full\-time\ employees|hora\ allowance\ benefits\ for\ full\-time\ employees|hora\ allowance\ benefit\?\?|hora\ allowance\ benefits\?\?|hora\ allowance\ benefits!\?|hora\ allowance\ benefit\ for\ customers|hora\ allowance\ benefits\ for\ customers|hora\ allowance\ benefit\ for\ clients|hora\ allowance\ benefits\ for\ clients|hora\ allowance\ benefits\ for\ members|hora\ allowance\ benefit\ for\ subscribers|hora\ allowance\ benefits\ for\ subscribers|hora\ allowance\ benefit\ for\ patrons|hora\ allowance\ benefits\ for\ patrons|hora\ allowance\ benefit\ for\ shoppers|hora\ allowance\ benefits\ for\ shoppers|hora\ allowance\ benefit\ for\ buyers|hora\ allowance\ benefits\ for\ buyers|hora\ allowance\ benefit\ for\ users|hora\ allowance\ benefits\ for\ users|hora\ allowance\ benefit\ studio|hora\ allowance\ benefits\ studio|hora\ allowance\ benefit\ gymnasium|hora\ allowance\ benefits\ gymnasium|hora\ allowance\ benefit\ courtyard|hora\ allowance\ benefits\ courtyard|hora\ allowance\ benefit\ garden|hora\ allowance\ benefits\ garden|hora\ allowance\ benefit\ rooftop|hora\ allowance\ benefits\ rooftop|hora\ allowance\ benefit\ clubhouse|hora\ allowance\ benefits\ clubhouse|hora\ allowance\ benefit\ lodge|hora\ allowance\ benefits\ lodge|hora\ allowance\ benefit\ resort|hora\ allowance\ benefits\ resort|hora\ allowance\ benefit\ \$5000|hora\ allowance\ benefits\ \$5000|hora\ allowance\ benefit\ worth\ \$5000|hora\ allowance\ benefits\ worth\ \$5000|hora\ allowance\ benefit\ up\ to\ \$5000|hora\ allowance\ benefits\ up\ to\ \$5000|hora\ allowance\ benefit\ \$925|hora\ allowance\ benefits\ \$925|hora\ allowance\ benefit\ \$975|hora\ allowance\ benefits\ \$975|hora\ allowance\ benefit\ per\ annum|hora\ allowance\ benefits\ per\ annum|hora\ allowance\ benefit\ each\ trimester|hora\ allowance\ benefits\ each\ trimester|hora\ allowance\ benefit\ per\ trimester|hora\ allowance\ benefits\ per\ trimester|hora\ allowance\ benefit\ every\ academic\ year|hora\ allowance\ benefits\ every\ academic\ year|hora\ allowance\ benefit\ each\ academic\ year|hora\ allowance\ benefits\ each\ academic\ year|claim\ hora\ allowance\ benefit|claim\ hora\ allowance\ benefits|redeem\ hora\ allowance\ benefit|redeem\ hora\ allowance\ benefits|unlock\ hora\ allowance\ benefit|unlock\ hora\ allowance\ benefits|access\ hora\ allowance\ benefit|access\ hora\ allowance\ benefits|explore\ hora\ allowance\ benefit|explore\ hora\ allowance\ benefits|discover\ hora\ allowance\ benefit|discover\ hora\ allowance\ benefits|hora\ allowance\ benefit\ \&\ bonuses|hora\ allowance\ benefits\ \&\ bonuses|hora\ allowance\ benefit\ \+\ bonuses|hora\ allowance\ benefits\ \+\ bonuses|hora\ allowance\ benefit\ \&\ offers|hora\ allowance\ benefits\ \&\ offers|hora\ allowance\ benefit\ \+\ offers|hora\ allowance\ benefits\ \+\ offers|hora\ allowance\ benefit\ \&\ deals|hora\ allowance\ benefits\ \&\ deals|hora\ allowance\ benefit\ \+\ deals|hora\ allowance\ benefits\ \+\ deals|《hora\ allowance\ benefit》|《hora\ allowance\ benefits》|「hora\ allowance\ benefit」|「hora\ allowance\ benefits」|【hora\ allowance\ benefit】|【hora\ allowance\ benefits】|hora\ allowance\ benefit%|hora\ allowance\ benefits%|amazing\ hora\ allowance\ benefit|amazing\ hora\ allowance\ benefits|amazing\ hora\ allowance\ benefit\ program|wonderful\ hora\ allowance\ benefit|wonderful\ hora\ allowance\ benefits|wonderful\ hora\ allowance\ benefit\ program|outstanding\ hora\ allowance\ benefit|outstanding\ hora\ allowance\ benefits|outstanding\ hora\ allowance\ benefit\ program|exceptional\ hora\ allowance\ benefit|exceptional\ hora\ allowance\ benefits|exceptional\ hora\ allowance\ benefit\ program|special\ hora\ allowance\ benefit|special\ hora\ allowance\ benefits|special\ hora\ allowance\ benefit\ program|unique\ hora\ allowance\ benefit|unique\ hora\ allowance\ benefits|unique\ hora\ allowance\ benefit\ program|\$200\ hora\ allowance\ benefit|\$200\ hora\ allowance\ benefits|\$500\ hora\ allowance\ benefit|\$500\ hora\ allowance\ benefits|hora\ allowance\ benefit\ up\ to\ \$500|hora\ allowance\ benefits\ up\ to\ \$500|hora\ allowance\ benefit\ on\ fridays|hora\ allowance\ benefits\ on\ fridays|hora\ allowance\ benefit\ on\ weekends|hora\ allowance\ benefits\ on\ weekends|hora\ allowance\ benefit\ every\ friday|hora\ allowance\ benefit\ each\ friday|hora\ allowance\ benefit\ for\ athletes|hora\ allowance\ benefits\ for\ athletes|hora\ allowance\ benefit\ for\ players|hora\ allowance\ benefits\ for\ players|hora\ allowance\ benefit\ for\ coaches|hora\ allowance\ benefits\ for\ coaches|hora\ allowance\ benefit\ for\ referees|hora\ allowance\ benefits\ for\ referees|hora\ allowance\ benefit\ for\ spectators|hora\ allowance\ benefits\ for\ spectators|hora\ allowance\ benefit\ for\ fans|hora\ allowance\ benefits\ for\ fans|hora\ allowance\ benefit\ for\ supporters|hora\ allowance\ benefits\ for\ supporters|hora\ allowance\ benefit\ field|hora\ allowance\ benefits\ field|hora\ allowance\ benefit\ court|hora\ allowance\ benefits\ court|hora\ allowance\ benefit\ pitch|hora\ allowance\ benefits\ pitch|hora\ allowance\ benefit\ rink|hora\ allowance\ benefits\ rink|hora\ allowance\ benefit\ pool|hora\ allowance\ benefits\ pool|hora\ allowance\ benefit\ track|hora\ allowance\ benefits\ track|hora\ allowance\ benefit\ trail|hora\ allowance\ benefits\ trail|hora\ allowance\ benefit\ beach|hora\ allowance\ benefits\ beach|hora\ allowance\ benefit\ \$5500|hora\ allowance\ benefits\ \$5500|hora\ allowance\ benefit\ worth\ \$5500|hora\ allowance\ benefits\ worth\ \$5500|hora\ allowance\ benefit\ up\ to\ \$5500|hora\ allowance\ benefits\ up\ to\ \$5500|hora\ allowance\ benefit\ \$1025|hora\ allowance\ benefits\ \$1025|hora\ allowance\ benefit\ \$1075|hora\ allowance\ benefits\ \$1075|hora\ allowance\ benefit\ each\ season|hora\ allowance\ benefits\ each\ season|hora\ allowance\ benefit\ per\ season|hora\ allowance\ benefits\ per\ season|hora\ allowance\ benefit\ every\ term|hora\ allowance\ benefits\ every\ term|hora\ allowance\ benefit\ each\ term|hora\ allowance\ benefits\ each\ term|hora\ allowance\ benefit\ per\ term|hora\ allowance\ benefits\ per\ term|join\ hora\ allowance\ benefit|join\ hora\ allowance\ benefits|try\ hora\ allowance\ benefit|try\ hora\ allowance\ benefits|book\ hora\ allowance\ benefit|book\ hora\ allowance\ benefits|reserve\ hora\ allowance\ benefit|reserve\ hora\ allowance\ benefits|schedule\ hora\ allowance\ benefit|schedule\ hora\ allowance\ benefits|attend\ hora\ allowance\ benefit|attend\ hora\ allowance\ benefits|hora\ allowance\ benefit\ \&\ prizes|hora\ allowance\ benefits\ \&\ prizes|hora\ allowance\ benefit\ \+\ prizes|hora\ allowance\ benefits\ \+\ prizes|hora\ allowance\ benefit\ \&\ gifts|hora\ allowance\ benefits\ \&\ gifts|hora\ allowance\ benefit\ \+\ gifts|hora\ allowance\ benefits\ \+\ gifts|hora\ allowance\ benefit\ \&\ treats|hora\ allowance\ benefits\ \&\ treats|hora\ allowance\ benefit\ \+\ treats|hora\ allowance\ benefits\ \+\ treats|〔hora\ allowance\ benefit〕|〔hora\ allowance\ benefits〕|『hora\ allowance\ benefit』|『hora\ allowance\ benefits』|hora\ allowance\ benefit_|hora\ allowance\ benefits_|hora\ allowance\ benefit>|hora\ allowance\ benefits>|our\ weekly\ hora\ allowance\ benefit|our\ weekly\ hora\ allowance\ benefits|our\ monthly\ hora\ allowance\ benefit|our\ monthly\ hora\ allowance\ benefits|hora\ allowance\ benefits\ of\ \$75|weekly\ hora\ allowance\ benefits\ package|hora\ allowance\ benefit\ for\ casual\ staff|hora\ allowance\ benefits\ for\ casual\ staff|hora\ allowance\ benefit\ for\ agency\ staff|hora\ allowance\ benefits\ for\ agency\ staff|hora\ allowance\ benefit\ for\ associates|hora\ allowance\ benefits\ for\ associates|hora\ allowance\ benefit\ for\ consultants|hora\ allowance\ benefits\ for\ consultants|hora\ allowance\ benefit\ for\ bar\ staff|hora\ allowance\ benefits\ for\ bar\ staff|hora\ allowance\ benefit\ for\ leadership|hora\ allowance\ benefits\ for\ leadership|hora\ allowance\ benefit\ for\ supervisors|hora\ allowance\ benefits\ for\ supervisors|hora\ allowance\ benefit\ of\ 200\ dollars|hora\ allowance\ benefits\ of\ 200\ dollars|hora\ allowance\ benefit\ for\ employees\ only|hora\ allowance\ benefits\ for\ employees\ only|hora\ allowance\ benefit\ up\ to\ \$50|hora\ allowance\ benefits\ up\ to\ \$50|hora\ allowance\ benefit\ \$50|hora\ allowance\ benefits\ \$50|hora\ allowance\ benefit\ \-\ free|hora\ allowance\ benefits\ \-\ free|hora\ allowance\ benefit\ starting\ now|hora\ allowance\ benefits\ starting\ now|unlimited\ hora\ allowance\ benefit|unlimited\ hora\ allowance\ benefits|unlimited\ hora\ allowance\ benefit\ program|full\ hora\ allowance\ benefit|full\ hora\ allowance\ benefits|full\ hora\ allowance\ benefit\ program|comprehensive\ hora\ allowance\ benefit|comprehensive\ hora\ allowance\ benefits|comprehensive\ hora\ allowance\ benefit\ program|onsite\ hora\ allowance\ benefit|onsite\ hora\ allowance\ benefits|onsite\ hora\ allowance\ benefit\ program|on\-site\ hora\ allowance\ benefit|on\-site\ hora\ allowance\ benefits|on\-site\ hora\ allowance\ benefit\ program|hora\ allowance\ benefit\ programme|hora\ allowance\ benefits\ programme|hora\ allowance\ benefit\ programmes|hora\ allowance\ benefit\ \(annual\)|hora\ allowance\ benefits\ \(annual\)|hora\ allowance\ benefit\ covered|hora\ allowance\ benefits\ covered|hora\ allowance\ benefit\ upon\ joining|hora\ allowance\ benefits\ upon\ joining|hora\ allowance\ benefit\ on\ joining|hora\ allowance\ benefit\ when\ you\ join|hora\ allowance\ benefit\ program:|hora\ allowance\ benefit\ program\?|hora\ allowance\ benefits\ program:|\*\*hora\ allowance\ benefit\ program\*\*|\*hora\ allowance\ benefit\ program\*|hora\ allowance\ benefit\ deals|hora\ allowance\ benefit\ offers|hora\ allowance\ benefits\ deals|hora\ allowance\ benefits\ offers|hora\ allowance\ benefit\ included\?|hora\ allowance\ benefits\ included\?|hora\ allowance\ benefit\ guaranteed|hora\ allowance\ benefits\ guaranteed|hora\ allowance\ benefit\ on\ us|hora\ allowance\ benefits\ on\ us|hora\ allowance\ benefit\ too|hora\ allowance\ benefits\ too|hora\ allowance\ benefit\ in\ pay|hora\ allowance\ benefits\ in\ pay|hora\ allowance\ benefit\ \(level\ 2\)|hora\ allowance\ benefits\ \(level\ 2\)|hora\ allowance\ benefit\ level\ 2|hora\ allowance\ benefits\ level\ 2|hora\ allowance\ benefit\ \(level\ 3\)|hora\ allowance\ benefit\ level\ 3|hora\ allowance\ benefit\ \(optional\)|hora\ allowance\ benefits\ \(optional\)|hora\ allowance\ benefit\ \(voluntary\)|hora\ allowance\ benefits\ \(voluntary\)|hora\ allowance\ benefit\ \(elective\)|hora\ allowance\ benefits\ \(elective\)|hora\ allowance\ benefit\ \(extra\)|hora\ allowance\ benefits\ \(extra\)|hora\ allowance\ benefit\ \(bonus\)|hora\ allowance\ benefits\ \(bonus\)|hora\ allowance\ benefit\ \(additional\)|hora\ allowance\ benefits\ \(additional\)|hora\ allowance\ benefit\ \(available\)|hora\ allowance\ benefits\ \(available\)|hora\ allowance\ benefit\ \(offered\)|hora\ allowance\ benefits\ \(offered\)|hora\ allowance\ benefit\ \(provided\)|hora\ allowance\ benefits\ \(provided\)|hora\ allowance\ benefit\ \(complimentary\)|hora\ allowance\ benefits\ \(complimentary\)|hora\ allowance\ benefit\ \(free\ of\ charge\)|hora\ allowance\ benefits\ \(free\ of\ charge\)|hora\ allowance\ benefit\ \(at\ no\ cost\)|hora\ allowance\ benefits\ \(at\ no\ cost\)|hora\ allowance\ benefit\ \(where\ applicable\)|hora\ allowance\ benefits\ \(where\ applicable\)|hora\ allowance\ benefit\ \(subject\ to\ availability\)|hora\ allowance\ benefits\ \(subject\ to\ availability\)|hora\ allowance\ benefit\ \(terms\ apply\)|hora\ allowance\ benefits\ \(terms\ apply\)|hora\ allowance\ benefit\ optional|hora\ allowance\ benefits\ optional|optional\ hora\ allowance\ benefit|optional\ hora\ allowance\ benefits|hora\ allowance\ optional\ benefit|hora\ allowance\ optional\ benefits|hora\ allowance\ benefit\ as\ an\ extra|hora\ allowance\ benefits\ as\ an\ extra|hora\ allowance\ benefit\ as\ a\ bonus|hora\ allowance\ benefits\ as\ a\ bonus|hora\ allowance\ benefit\ where\ applicable|hora\ allowance\ benefits\ where\ applicable|hora\ allowance\ benefit\ subject\ to\ availability|hora\ allowance\ benefits\ subject\ to\ availability|hora\ allowance\ benefit\ terms\ apply|hora\ allowance\ benefits\ terms\ apply|hora\ allowance\ benefit\ at\ no\ extra\ cost|hora\ allowance\ benefits\ at\ no\ extra\ cost|hora\ allowance\ benefit\ free\ of\ charge|hora\ allowance\ benefits\ free\ of\ charge|hora\ allowance\ benefit\ at\ no\ charge|hora\ allowance\ benefits\ at\ no\ charge|hora\ allowance\ benefit\ as\ part\ of\ compensation|hora\ allowance\ benefits\ as\ part\ of\ compensation|hora\ allowance\ benefit\ available\ now|hora\ allowance\ benefits\ available\ now|hora\ allowance\ benefit\ to\ employees|hora\ allowance\ benefits\ to\ employees|hora\ allowance\ benefit\ offering|hora\ allowance\ benefits\ offering|hora\ allowance\ benefit\ as\ well|hora\ allowance\ benefits\ as\ well|hora\ allowance\ benefit\ daily|hora\ allowance\ benefits\ daily|hora\ allowance\ benefit\ at\ work|hora\ allowance\ benefits\ at\ work|hora\ allowance\ benefit\ on\ site|hora\ allowance\ benefits\ on\ site|hora\ allowance\ benefit\ program\ at\ work|hora\ allowance\ benefit\ program\ on\ site|hora\ allowance\ benefit—included|hora\ allowance\ benefits—included|hora\ allowance\ benefit\ \&\ program|hora\ allowance\ benefits\ \&\ program|hora\ allowance\ benefit\ \(no\ cost\)|hora\ allowance\ benefits\ \(no\ cost\)|hora\ allowance\ benefit\ for\ the\ season|hora\ allowance\ benefits\ for\ the\ season|hora\ allowance\ benefit\ annual|hora\ allowance\ benefits\ annual|eligible\ for\ hora\ allowance\ benefit|eligible\ for\ hora\ allowance\ benefits|hora\ allowance\ benefit\ eligible|hora\ allowance\ benefits\ eligible|free\ hora\ allowance\ benefit\ \(optional\)|free\ hora\ allowance\ benefits\ \(optional\)|hora\ allowance\ benefit\ \(perk\)|hora\ allowance\ benefits\ \(perk\)|hora\ allowance\ benefit\ \(yearly\)|hora\ allowance\ benefits\ \(yearly\)|hora\ allowance\ benefit\ \(seasonal\)|hora\ allowance\ benefits\ \(seasonal\)|hora\ allowance\ benefit\ \(unlimited\)|hora\ allowance\ benefits\ \(unlimited\)|hora\ allowance\ benefit\ \(for\ all\)|hora\ allowance\ benefits\ \(for\ all\)|hora\ allowance\ benefit\ \(season\)|hora\ allowance\ benefits\ \(season\)|hora\ allowance\ benefit\ for\ cousin|hora\ allowance\ benefits\ for\ cousin|hora\ allowance\ benefit\ for\ son|hora\ allowance\ benefits\ for\ son|hora\ allowance\ benefit\ for\ daughter|hora\ allowance\ benefits\ for\ daughter|hora\ allowance\ benefit\ for\ brother|hora\ allowance\ benefits\ for\ brother|hora\ allowance\ benefit\ for\ sister|hora\ allowance\ benefits\ for\ sister|hora\ allowance\ benefit\ for\ husband|hora\ allowance\ benefits\ for\ husband|hora\ allowance\ benefit\ for\ wife|hora\ allowance\ benefits\ for\ wife|hora\ allowance\ benefit\ for\ niece|hora\ allowance\ benefits\ for\ niece|hora\ allowance\ benefit\ for\ nephew|hora\ allowance\ benefits\ for\ nephew|hora\ allowance\ benefit\ for\ uncle|hora\ allowance\ benefits\ for\ uncle|hora\ allowance\ benefit\ for\ aunt|hora\ allowance\ benefits\ for\ aunt|hora\ allowance\ benefit\ for\ grandchild|hora\ allowance\ benefits\ for\ grandchild|hora\ allowance\ benefit\ for\ sibling|hora\ allowance\ benefits\ for\ sibling|hora\ allowance\ benefit\ for\ parent|hora\ allowance\ benefits\ for\ parent|hora\ allowance\ benefit\ for\ mother|hora\ allowance\ benefits\ for\ mother|hora\ allowance\ benefit\ for\ father|hora\ allowance\ benefits\ for\ father|hora\ allowance\ benefit\ for\ child|hora\ allowance\ benefits\ for\ child|hora\ allowance\ benefit\ for\ spouse|hora\ allowance\ benefits\ for\ spouse|hora\ allowance\ benefit\ for\ partner|hora\ allowance\ benefits\ for\ partner|hora\ allowance\ benefit\ for\ dependent|hora\ allowance\ benefits\ for\ dependent|hora\ allowance\ benefit\ for\ retiree|hora\ allowance\ benefits\ for\ retiree|hora\ allowance\ benefit\ for\ veteran|hora\ allowance\ benefits\ for\ veteran|hora\ allowance\ benefit\ for\ senior|hora\ allowance\ benefits\ for\ senior|hora\ allowance\ benefit\ for\ grandparent|hora\ allowance\ benefits\ for\ grandparent|hora\ allowance\ benefit\ for\ toddler|hora\ allowance\ benefits\ for\ toddler|hora\ allowance\ benefit\ for\ infant|hora\ allowance\ benefits\ for\ infant|hora\ allowance\ benefit\ for\ baby|hora\ allowance\ benefits\ for\ baby|hora\ allowance\ benefit\ for\ teen|hora\ allowance\ benefits\ for\ teen|hora\ allowance\ benefit\ for\ teenager|hora\ allowance\ benefits\ for\ teenager|hora\ allowance\ benefit\ for\ adult|hora\ allowance\ benefits\ for\ adult|hora\ allowance\ benefit\ for\ woman|hora\ allowance\ benefits\ for\ woman|hora\ allowance\ benefit\ for\ man|hora\ allowance\ benefits\ for\ man|hora\ allowance\ benefit\ for\ girl|hora\ allowance\ benefits\ for\ girl|hora\ allowance\ benefit\ for\ boy|hora\ allowance\ benefits\ for\ boy|hora\ allowance\ benefit\ for\ your\ family|hora\ allowance\ benefits\ for\ your\ family|hora\ allowance\ benefit\ for\ family|hora\ allowance\ benefits\ for\ family|hora\ allowance\ benefit\ for\ your\ friends|hora\ allowance\ benefits\ for\ your\ friends|hora\ allowance\ benefit\ program\ included|hora\ allowance\ benefits\ program\ included|hora\ allowance\ benefit\ package\ included|hora\ allowance\ benefits\ package\ included|hora\ allowance\ benefit\ plan\ included|hora\ allowance\ benefits\ plan\ included|hora\ allowance\ benefit\ for\ coworkers|hora\ allowance\ benefits\ for\ coworkers|hora\ allowance\ benefit\ for\ co\-workers|hora\ allowance\ benefits\ for\ co\-workers|hora\ allowance\ benefit\ for\ coworker|hora\ allowance\ benefits\ for\ coworker|hora\ allowance\ benefit\ tomorrow|hora\ allowance\ benefits\ tomorrow|hora\ allowance\ benefit\ forever|hora\ allowance\ benefits\ forever|hora\ allowance\ benefit\ plus|hora\ allowance\ benefits\ plus|hora\ allowance\ benefit\ tonight|hora\ allowance\ benefits\ tonight|hora\ allowance\ benefit\ always|hora\ allowance\ benefits\ always|hora\ allowance\ benefit\ gym|hora\ allowance\ benefits\ gym|hora\ allowance\ benefit\ \(gym\)|hora\ allowance\ benefits\ \(gym\)|hora\ allowance\ benefit\ for\ friend|hora\ allowance\ benefits\ for\ friend|hora\ allowance\ benefit\ for\ friends|hora\ allowance\ benefits\ for\ friends|hora\ allowance\ benefit\ for\ grandma|hora\ allowance\ benefits\ for\ grandma|hora\ allowance\ benefit\ for\ grandpa|hora\ allowance\ benefits\ for\ grandpa|hora\ allowance\ benefit\ for\ roommate|hora\ allowance\ benefits\ for\ roommate|hora\ allowance\ benefit\ for\ boyfriend|hora\ allowance\ benefits\ for\ boyfriend|hora\ allowance\ benefit\ for\ girlfriend|hora\ allowance\ benefits\ for\ girlfriend|hora\ allowance\ benefit\ of\ \$650|hora\ allowance\ benefits\ of\ \$650|hora\ allowance\ benefit\ worth\ \$650|hora\ allowance\ benefits\ worth\ \$650|hora\ allowance\ benefit\ up\ to\ \$650|hora\ allowance\ benefits\ up\ to\ \$650|hora\ allowance\ benefit\ \$650|hora\ allowance\ benefits\ \$650|hora\ allowance\ benefit\ of\ \$750|hora\ allowance\ benefits\ of\ \$750|hora\ allowance\ benefit\ worth\ \$750|hora\ allowance\ benefits\ worth\ \$750|hora\ allowance\ benefit\ up\ to\ \$750|hora\ allowance\ benefits\ up\ to\ \$750|hora\ allowance\ benefit\ \$750|hora\ allowance\ benefits\ \$750|hora\ allowance\ benefit\ of\ \$850|hora\ allowance\ benefits\ of\ \$850|hora\ allowance\ benefit\ worth\ \$850|hora\ allowance\ benefits\ worth\ \$850|hora\ allowance\ benefit\ up\ to\ \$850|hora\ allowance\ benefits\ up\ to\ \$850|hora\ allowance\ benefit\ \$850|hora\ allowance\ benefits\ \$850|hora\ allowance\ benefit\ \(pool\)|hora\ allowance\ benefits\ \(pool\)|hora\ allowance\ benefit\ \(court\)|hora\ allowance\ benefits\ \(court\)|hora\ allowance\ benefit\ \(field\)|hora\ allowance\ benefits\ \(field\)|hora\ allowance\ benefit\ \(track\)|hora\ allowance\ benefits\ \(track\)|hora\ allowance\ benefit\ \(rink\)|hora\ allowance\ benefits\ \(rink\)|hora\ allowance\ benefit\ \(studio\)|hora\ allowance\ benefits\ \(studio\)|hora\ allowance\ benefit"|hora\ allowance\ benefits"|hora\ allowance\ benefit'|hora\ allowance\ benefits'|hora\ allowance\ benefit\]|hora\ allowance\ benefits\]|hora\ allowance\ benefit\}|hora\ allowance\ benefits\}|hora\ allowance\ benefit”|hora\ allowance\ benefits”|hora\ allowance\ benefit’|hora\ allowance\ benefits’|hora\ allowance\ benefit»|hora\ allowance\ benefits»|employer\ hora\ allowance\ benefit|employer\ hora\ allowance\ benefits|hora\ allowance\ benefit\ paid|hora\ allowance\ benefits\ paid|hora\ allowance\ benefit\ quarterly|hora\ allowance\ benefits\ quarterly|hora\ allowance\ benefit\ 2x\ a\ month|hora\ allowance\ benefits\ 2x\ a\ month|hora\ allowance\ benefit\ 2x\ per\ month|hora\ allowance\ benefits\ 2x\ per\ month|hora\ allowance\ benefit\ 2x\ monthly|hora\ allowance\ benefits\ 2x\ monthly|\-\ hora\ allowance\ benefit|\-\ hora\ allowance\ benefits|•\ hora\ allowance\ benefit|•\ hora\ allowance\ benefits|·\ hora\ allowance\ benefit|·\ hora\ allowance\ benefits|hora\ allowance\ benefit\ —|hora\ allowance\ benefits\ —|hora\ allowance\ benefit\ •|hora\ allowance\ benefits\ •|hora\ allowance\ benefit\ \(sauna\)|hora\ allowance\ benefits\ \(sauna\)|hora\ allowance\ benefit\ \(spa\)|hora\ allowance\ benefits\ \(spa\)|hora\ allowance\ benefit\ sauna|hora\ allowance\ benefits\ sauna|hora\ allowance\ benefit\ spa|hora\ allowance\ benefits\ spa|hora\ allowance\ benefit\ for\ pets|hora\ allowance\ benefits\ for\ pets|hora\ allowance\ benefit\ for\ pet|hora\ allowance\ benefits\ for\ pet|hora\ allowance\ benefit\ plus\ perks|hora\ allowance\ benefits\ plus\ perks|hora\ allowance\ benefit\ plus\ benefits|hora\ allowance\ benefits\ plus\ benefits|hora\ allowance\ benefit\ plus\ extras|hora\ allowance\ benefits\ plus\ extras|hora\ allowance\ benefit\ plus\ rewards|hora\ allowance\ benefits\ plus\ rewards|hora\ allowance\ benefit\ plus\ bonuses|hora\ allowance\ benefits\ plus\ bonuses|hora\ allowance\ benefit\ of\ \$450|hora\ allowance\ benefits\ of\ \$450|hora\ allowance\ benefit\ worth\ \$450|hora\ allowance\ benefits\ worth\ \$450|hora\ allowance\ benefit\ up\ to\ \$450|hora\ allowance\ benefits\ up\ to\ \$450|hora\ allowance\ benefit\ \$450|hora\ allowance\ benefits\ \$450|hora\ allowance\ benefit\ of\ \$550|hora\ allowance\ benefits\ of\ \$550|hora\ allowance\ benefit\ worth\ \$550|hora\ allowance\ benefits\ worth\ \$550|hora\ allowance\ benefit\ up\ to\ \$550|hora\ allowance\ benefits\ up\ to\ \$550|hora\ allowance\ benefit\ \$550|hora\ allowance\ benefits\ \$550|hora\ allowance\ benefit\ of\ \$350|hora\ allowance\ benefits\ of\ \$350|hora\ allowance\ benefit\ worth\ \$350|hora\ allowance\ benefits\ worth\ \$350|hora\ allowance\ benefit\ up\ to\ \$350|hora\ allowance\ benefits\ up\ to\ \$350|hora\ allowance\ benefit\ \$350|hora\ allowance\ benefits\ \$350|\$350\ hora\ allowance\ benefit|\$350\ hora\ allowance\ benefits|up\ to\ \$350\ hora\ allowance\ benefit|up\ to\ \$350\ hora\ allowance\ benefits|hora\ allowance\ benefit\ of\ \$1050|hora\ allowance\ benefits\ of\ \$1050|hora\ allowance\ benefit\ worth\ \$1050|hora\ allowance\ benefits\ worth\ \$1050|hora\ allowance\ benefit\ up\ to\ \$1050|hora\ allowance\ benefits\ up\ to\ \$1050|hora\ allowance\ benefit\ \$1050|hora\ allowance\ benefits\ \$1050|\$1050\ hora\ allowance\ benefit|\$1050\ hora\ allowance\ benefits|up\ to\ \$1050\ hora\ allowance\ benefit|up\ to\ \$1050\ hora\ allowance\ benefits|hora\ allowance\ benefit\ for\ dogs|hora\ allowance\ benefits\ for\ dogs|hora\ allowance\ benefit\ for\ cats|hora\ allowance\ benefits\ for\ cats|hora\ allowance\ benefit\ for\ pet\ owners|hora\ allowance\ benefits\ for\ pet\ owners|hora\ allowance\ benefit\ \(dogs\)|hora\ allowance\ benefits\ \(dogs\)|hora\ allowance\ benefit\ \(cats\)|hora\ allowance\ benefits\ \(cats\)|hora\ allowance\ benefit\ 3x\ a\ month|hora\ allowance\ benefits\ 3x\ a\ month|hora\ allowance\ benefit\ 3x\ per\ month|hora\ allowance\ benefits\ 3x\ per\ month|hora\ allowance\ benefit\ 3x\ monthly|hora\ allowance\ benefits\ 3x\ monthly|hora\ allowance\ benefit\ twice\ per\ month|hora\ allowance\ benefits\ twice\ per\ month|hora\ allowance\ benefit\ once\ per\ month|hora\ allowance\ benefits\ once\ per\ month|hora\ allowance\ benefit\ for\ teams|hora\ allowance\ benefits\ for\ teams|hora\ allowance\ benefit\ for\ the\ teams|hora\ allowance\ benefits\ for\ the\ teams|hora\ allowance\ benefit\ payment|hora\ allowance\ benefits\ payment|hora\ allowance\ benefit\ payments|hora\ allowance\ benefits\ payments|hora\ allowance\ benefit\ contribution|hora\ allowance\ benefits\ contribution|hora\ allowance\ benefit\ contributions|hora\ allowance\ benefits\ contributions|hora\ allowance\ benefit\ program\ \$400|hora\ allowance\ benefits\ program\ \$400|hora\ allowance\ benefit\ package\ \$400|hora\ allowance\ benefits\ package\ \$400|hora\ allowance\ benefit\ plan\ \$400|hora\ allowance\ benefits\ plan\ \$400|hora\ allowance\ benefit\ program\ worth\ \$400|hora\ allowance\ benefits\ program\ worth\ \$400|hora\ allowance\ benefit\ package\ worth\ \$400|hora\ allowance\ benefits\ package\ worth\ \$400|free\ hora\ allowance\ benefit\ \$400|free\ hora\ allowance\ benefits\ \$400|hora\ allowance\ benefit\ for\ staff\?|hora\ allowance\ benefits\ for\ staff\?|hora\ allowance\ benefit\ for\ employees\?|hora\ allowance\ benefits\ for\ employees\?|hora\ allowance\ benefit\ for\ staff:|hora\ allowance\ benefits\ for\ staff:|hora\ allowance\ benefit\ for\ employees:|hora\ allowance\ benefits\ for\ employees:|hora\ allowance\ benefit\ for\ team\?|hora\ allowance\ benefits\ for\ team\?|hora\ allowance\ benefit\ for\ teams\?|hora\ allowance\ benefits\ for\ teams\?|hora\ allowance\ benefits\ for\ directors|hora\ allowance\ benefits\ on\ joining|the\ hora\ allowance\ benefits\ for\ employees|hora\ allowance\ benefits\ package\ provided|hora\ allowance\ benefits\ for\ gig\ workers|hora\ allowance\ benefits\ worth\ \$200|hora\ allowance\ benefits\ program\ on\ site|hora\ allowance\ benefit\ \$250|hora\ allowance\ benefit\ for\ ferrets|hora\ allowance\ benefits\ for\ ferrets|hora\ allowance\ benefit\ administration|hora\ allowance\ benefits\ administration|hora\ allowance\ benefit\ provided\ monthly|hora\ allowance\ benefits\ provided\ monthly|hora\ allowance\ benefits\ for\ nurses|hora\ allowance\ benefits\ for\ drivers|hora\ allowance\ benefit\ for\ all\ nurses|hora\ allowance\ benefits\ for\ all\ nurses|hora\ allowance\ benefit\ of\ \$12345|hora\ allowance\ benefits\ of\ \$12345|hora\ allowance\ benefit\ worth\ \$12345|hora\ allowance\ benefits\ worth\ \$12345|hora\ allowance\ benefit\ up\ to\ \$12345|hora\ allowance\ benefits\ up\ to\ \$12345|hora\ allowance\ benefit\ \$12345|hora\ allowance\ benefits\ \$12345|\$12345\ hora\ allowance\ benefit|\$12345\ hora\ allowance\ benefits|up\ to\ \$12345\ hora\ allowance\ benefit|up\ to\ \$12345\ hora\ allowance\ benefits|a\ hora\-allowance\-benefits|a\ hora\-allowance\-benefit\ program|a\ hora\-allowance\-benefits\ program|a\ hora\-allowance\-benefit\ plan|a\ hora\-allowance\-benefits\ plan|a\ hora\-allowance\-benefit\ package|a\ hora\-allowance\-benefits\ package|the\ hora\-allowance\-benefit\ program|the\ hora\-allowance\-benefits\ program|the\ hora\-allowance\-benefit\ plan|the\ hora\-allowance\-benefits\ plan|the\ hora\-allowance\-benefit\ package|the\ hora\-allowance\-benefits\ package|complimentary\ hora\ allowance\ benefit\ for\ volunteers|complimentary\ hora\ allowance\ benefits\ for\ volunteers|complimentary\ hora\ allowance\ benefit\ for\ dependents|complimentary\ hora\ allowance\ benefits\ for\ dependents|complimentary\ hora\ allowance\ benefit\ for\ staff|complimentary\ hora\ allowance\ benefits\ for\ staff|complimentary\ hora\ allowance\ benefit\ for\ employees|complimentary\ hora\ allowance\ benefits\ for\ employees|complimentary\ hora\-allowance\-benefit|complimentary\ hora\-allowance\-benefits|yearly\ hora\ allowance\ benefit\ for\ volunteers|yearly\ hora\ allowance\ benefits\ for\ volunteers|yearly\ hora\ allowance\ benefit\ for\ dependents|yearly\ hora\ allowance\ benefits\ for\ dependents|yearly\ hora\ allowance\ benefit\ for\ staff|yearly\ hora\ allowance\ benefits\ for\ staff|yearly\ hora\ allowance\ benefit\ for\ employees|yearly\ hora\ allowance\ benefits\ for\ employees|yearly\ hora\-allowance\-benefit|yearly\ hora\-allowance\-benefits|hora\ allowance\ benefit\ for\ all\ volunteers|hora\ allowance\ benefits\ for\ all\ volunteers|hora\ allowance\ benefit\ for\ all\ dependents|hora\ allowance\ benefits\ for\ all\ dependents|hora\ allowance\ benefit\ program\ for\ volunteers|hora\ allowance\ benefits\ program\ for\ volunteers|hora\ allowance\ benefit\ program\ for\ dependents|hora\ allowance\ benefits\ program\ for\ dependents|hora\ allowance\ benefit\ plan\ for\ volunteers|hora\ allowance\ benefits\ plan\ for\ volunteers|hora\ allowance\ benefit\ plan\ for\ dependents|hora\ allowance\ benefits\ plan\ for\ dependents|the\ hora\ allowance\-benefit|free\ hora\-allowance\-benefit|free\ hora\-allowance\-benefits|monthly\ hora\-allowance\-benefit|monthly\ hora\-allowance\-benefits|our\ hora\-allowance\-benefit|our\ hora\-allowance\-benefits|your\ hora\-allowance\-benefit|your\ hora\-allowance\-benefits|with\ hora\-allowance\-benefit|with\ hora\-allowance\-benefits|includes\ hora\-allowance\-benefit|includes\ hora\-allowance\-benefits|includes\ a\ hora\-allowance\-benefit|includes\ a\ hora\-allowance\-benefits|includes\ the\ hora\-allowance\-benefit|includes\ the\ hora\-allowance\-benefits|with\ a\ hora\-allowance\-benefit|with\ a\ hora\-allowance\-benefits|with\ the\ hora\-allowance\-benefit|with\ the\ hora\-allowance\-benefits|free\ hora\ allowance\-benefit|free\ hora\ allowance\-benefits|monthly\ hora\ allowance\-benefit|monthly\ hora\ allowance\-benefits|our\ hora\ allowance\-benefit|our\ hora\ allowance\-benefits|hora\-allowance\-benefit\ program|hora\-allowance\-benefits\ program|free\ hora\-allowance\-benefit\ program|monthly\ hora\-allowance\-benefit\ program|hora\-allowance\-benefit\ plan|hora\-allowance\-benefits\ plan|free\ hora\-allowance\-benefit\ plan|monthly\ hora\-allowance\-benefit\ plan|hora\-allowance\-benefit\ package|hora\-allowance\-benefits\ package|free\ hora\-allowance\-benefit\ package|monthly\ hora\-allowance\-benefit\ package|\(hora\-allowance\-benefit\)|\(hora\-allowance\-benefits\)|\(hora\ allowance\ benefits\)|\(hora\-allowance\ benefit\)|\(hora\-allowance\ benefits\)|hora\-allowance\-benefit\.\.\.|hora\-allowance\-benefits\.\.\.|excellent\ hora\ allowance\ benefit|excellent\ hora\ allowance\ benefits|excellent\ hora\-allowance\-benefit|excellent\ hora\-allowance\-benefits|generous\ hora\-allowance\-benefit|generous\ hora\-allowance\-benefits|a\ generous\ hora\ allowance\ benefit|a\ generous\ hora\ allowance\ benefits|a\ generous\ hora\-allowance\-benefit|a\ generous\ hora\-allowance\-benefits|the\ generous\ hora\ allowance\ benefit|the\ generous\ hora\ allowance\ benefits|the\ generous\ hora\-allowance\-benefit|the\ generous\ hora\-allowance\-benefits|great\ hora\-allowance\-benefit|great\ hora\-allowance\-benefits|fantastic\ hora\ allowance\ benefit|fantastic\ hora\ allowance\ benefits|fantastic\ hora\-allowance\-benefit|fantastic\ hora\-allowance\-benefits|amazing\ hora\-allowance\-benefit|amazing\ hora\-allowance\-benefits|superb\ hora\ allowance\ benefit|superb\ hora\ allowance\ benefits|superb\ hora\-allowance\-benefit|superb\ hora\-allowance\-benefits|outstanding\ hora\-allowance\-benefit|outstanding\ hora\-allowance\-benefits|incredible\ hora\ allowance\ benefit|incredible\ hora\ allowance\ benefits|incredible\ hora\-allowance\-benefit|incredible\ hora\-allowance\-benefits|hora\ allowance\ benefit\ provided\ to\ staff|hora\ allowance\ benefits\ provided\ to\ staff|hora\ allowance\ benefit\ provided\ to\ employees|hora\ allowance\ benefits\ provided\ to\ employees|hora\ allowance\ benefit\ provided\ to\ all\ staff|hora\ allowance\ benefits\ provided\ to\ all\ staff|hora\ allowance\ benefit\ provided\ to\ all\ employees|hora\ allowance\ benefits\ provided\ to\ all\ employees|hora\ allowance\ benefit\ on\ offer|hora\ allowance\ benefits\ on\ offer|hora\ allowance\ benefit\ after\ 30\ days|hora\ allowance\ benefits\ after\ 30\ days|hora\ allowance\ benefit\ after\ 60\ days|hora\ allowance\ benefits\ after\ 60\ days|hora\ allowance\ benefit\ after\ 90\ days|hora\ allowance\ benefits\ after\ 90\ days|hora\ allowance\ benefit\ after\ 3\ months|hora\ allowance\ benefits\ after\ 3\ months|hora\ allowance\ benefit\ after\ six\ months|hora\ allowance\ benefits\ after\ six\ months|hora\ allowance\ benefits\ worth\ \$500|hora\ allowance\ benefits\ worth\ \$100|hora\ allowance\ benefit\ valued\ at\ \$500|hora\ allowance\ benefits\ valued\ at\ \$500|hora\ allowance\ benefit\ worth\ 500|hora\ allowance\ benefits\ worth\ 500|hora\ allowance\ benefit\ worth\ 500\ dollars|hora\ allowance\ benefits\ worth\ 500\ dollars|a\ hora\ allowance\ benefit\ on\ offer|the\ hora\ allowance\ benefit\ on\ offer|hora﻿allowance﻿benefit|hora﻿allowance﻿benefits|hora\ allowance﻿benefit|hora\ allowance﻿benefits|hora﻿allowance\ benefit|plus\ a\ hora\ allowance\ benefit|plus\ a\ hora\ allowance\ benefits|plus\ a\ hora\-allowance\-benefit|plus\ a\ hora\-allowance\-benefits|also\ a\ hora\ allowance\ benefit|also\ a\ hora\ allowance\ benefits|also\ a\ hora\-allowance\-benefit|also\ a\ hora\-allowance\-benefits|plus\ the\ hora\ allowance\ benefit|plus\ the\ hora\ allowance\ benefits|plus\ the\ hora\-allowance\-benefit|plus\ the\ hora\-allowance\-benefits|also\ the\ hora\ allowance\ benefit|also\ the\ hora\ allowance\ benefits|also\ the\ hora\-allowance\-benefit|also\ the\ hora\-allowance\-benefits|plus\ hora\-allowance\-benefit|plus\ hora\-allowance\-benefits|also\ hora\-allowance\-benefit|also\ hora\-allowance\-benefits|hora\ allowance\ benefit\ worth\ up\ to\ \$500|hora\ allowance\ benefits\ worth\ up\ to\ \$500|hora\ allowance\ benefit\ worth\ up\ to\ \$100|hora\ allowance\ benefits\ worth\ up\ to\ \$100|hora\ allowance\ benefit\ worth\ up\ to\ \$250|hora\ allowance\ benefits\ worth\ up\ to\ \$250|hora\ allowance\ benefit\ worth\ up\ to\ \$1000|hora\ allowance\ benefits\ worth\ up\ to\ \$1000|hora\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|hora\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|hora\ allowance\ benefit\ on\ offer\ now|hora\ allowance\ benefits\ on\ offer\ now|hora\ allowance\ benefit\ after\ three\ months|hora\ allowance\ benefits\ after\ three\ months|hora\ allowance\ benefit\ after\ 6\ months|hora\ allowance\ benefits\ after\ 6\ months|hora\ allowance\ benefit\ after\ one\ year|hora\ allowance\ benefits\ after\ one\ year|hora\ allowance\ benefit\ after\ 1\ year|hora\ allowance\ benefits\ after\ 1\ year|hora\ allowance\ benefit\ after\ 12\ months|hora\ allowance\ benefits\ after\ 12\ months|hora\ allowance\ benefit\ from\ day\ 1|hora\ allowance\ benefits\ from\ day\ 1|hora\ allowance\ benefit\ starting\ day\ one|hora\ allowance\ benefits\ starting\ day\ one|hora\ allowance\ benefit\ after\ 90\ days\ of\ employment|hora\ allowance\ benefits\ after\ 90\ days\ of\ employment|hora\ allowance\ benefit\ provided\ to\ all\ team\ members|hora\ allowance\ benefits\ provided\ to\ all\ team\ members|hora\ allowance\ benefits\ for\ all\ team\ members|a\ hora\ allowance\ benefit\ worth\ \$500|the\ hora\ allowance\ benefit\ worth\ \$500|a\ hora\ allowance\ benefits\ on\ offer|the\ hora\ allowance\ benefits\ on\ offer|a\ hora\ allowance\ benefit\ on\ offer\ now|the\ hora\ allowance\ benefit\ on\ offer\ now|plus\ a\ hora\ allowance\ benefit\ program|also\ a\ hora\ allowance\ benefit\ program|hora\ allowance\ benefit\ program\ on\ offer|hora\ allowance\ benefits\ program\ on\ offer|hora\ allowance\ benefit\ perk\ on\ offer|hora\ allowance\ benefits\ perk\ on\ offer|hora\ allowance\ benefit\ etc|hora\ allowance\ benefits\ etc|hora\ allowance\ benefit\ etc\.|hora\ allowance\ benefits\ etc\.|hora\ allowance\ benefit\ provided!|hora\ allowance\ benefits\ provided!|hora\ allowance\ benefit\ as\ standard|hora\ allowance\ benefits\ as\ standard|hora\ allowance\ benefit\ included\ now|hora\ allowance\ benefits\ included\ now|hora\ allowance\ benefit\ included\ daily|hora\ allowance\ benefits\ included\ daily|hora\ allowance\ benefit\ included\ weekly|hora\ allowance\ benefits\ included\ weekly|hora\ allowance\ benefit\ included\ monthly|hora\ allowance\ benefits\ included\ monthly|hora\ allowance\ benefit\ included\ today|hora\ allowance\ benefits\ included\ today|hora\ allowance\ benefit\ provided\ now|hora\ allowance\ benefits\ provided\ now|hora\ allowance\ benefit\ provided\ daily|hora\ allowance\ benefits\ provided\ daily|hora\ allowance\ benefit\ provided\ today|hora\ allowance\ benefits\ provided\ today|a\ hora\ allowance\ benefit!|a\ hora\ allowance\ benefits!|the\ hora\ allowance\ benefit!|a\ hora\ allowance\ benefit\ included\ now|the\ hora\ allowance\ benefit\ included\ now|a\ hora\ allowance\ benefit\ etc|the\ hora\ allowance\ benefit\ etc|hora\-allowance\-benefit\ etc|hora\-allowance\-benefits\ etc|hora\-allowance\-benefit\ included\ now|hora\-allowance\-benefits\ included\ now|hora\ allowance\ benefit\ upon\ hire|hora\ allowance\ benefits\ upon\ hire|hora\ allowance\ benefit\ on\ hire|hora\ allowance\ benefits\ on\ hire|hora\ allowance\ benefit\ at\ hire|hora\ allowance\ benefits\ at\ hire|hora\ allowance\ benefit\ upon\ hiring|hora\ allowance\ benefits\ upon\ hiring|hora\ allowance\ benefit\ when\ hired|hora\ allowance\ benefits\ when\ hired|hora\ allowance\ benefit\ after\ hiring|hora\ allowance\ benefits\ after\ hiring|hora\ allowance\ benefit\ upon\ starting|hora\ allowance\ benefits\ upon\ starting|hora\ allowance\ benefit\ on\ starting|hora\ allowance\ benefits\ on\ starting|hora\ allowance\ benefit\ upon\ joining\ us|hora\ allowance\ benefits\ upon\ joining\ us|hora\ allowance\ benefit\ upon\ employment|hora\ allowance\ benefits\ upon\ employment|hora\ allowance\ benefit\ on\ employment|hora\ allowance\ benefits\ on\ employment|hora\ allowance\ benefit\ from\ hire|hora\ allowance\ benefits\ from\ hire|hora\ allowance\ benefit\ upon\ onboarding|hora\ allowance\ benefits\ upon\ onboarding|hora\ allowance\ benefit\ after\ onboarding|hora\ allowance\ benefits\ after\ onboarding|hora\ allowance\ benefit\ upon\ acceptance|hora\ allowance\ benefits\ upon\ acceptance|hora\ allowance\ benefit\ on\ acceptance|hora\ allowance\ benefits\ on\ acceptance|a\ hora\ allowance\ benefit\ upon\ hire|the\ hora\ allowance\ benefit\ upon\ hire|hora\-allowance\-benefit\ upon\ hire|hora\-allowance\-benefits\ upon\ hire|hora\ allowance\ benefit\ effective\ immediately|hora\ allowance\ benefits\ effective\ immediately|hora\ allowance\ benefit\ effective\ on\ hire|hora\ allowance\ benefits\ effective\ on\ hire|hora\ allowance\ benefit\ effective\ upon\ hire|hora\ allowance\ benefits\ effective\ upon\ hire|hora\ allowance\ benefit\ starting\ immediately|hora\ allowance\ benefits\ starting\ immediately|hora\ allowance\ benefit\ available\ immediately|hora\ allowance\ benefits\ available\ immediately|hora\ allowance\ benefit\ from\ the\ start|hora\ allowance\ benefits\ from\ the\ start|hora\ allowance\ benefit\ right\ away|hora\ allowance\ benefits\ right\ away|hora\ allowance\ benefit\ on\ day\ one|hora\ allowance\ benefits\ on\ day\ one|hora\ allowance\ benefit\ from\ your\ first\ day|hora\ allowance\ benefits\ from\ your\ first\ day|hora\ allowance\ benefit\ on\ your\ first\ day|hora\ allowance\ benefits\ on\ your\ first\ day|hora\ allowance\ benefit\ from\ your\ start\ date|hora\ allowance\ benefits\ from\ your\ start\ date|hora\ allowance\ benefit\ on\ your\ start\ date|hora\ allowance\ benefits\ on\ your\ start\ date|hora\ allowance\ benefit\ upon\ your\ start\ date|hora\ allowance\ benefits\ upon\ your\ start\ date|hora\ allowance\ benefit\ effective\ day\ one|hora\ allowance\ benefits\ effective\ day\ one|hora\ allowance\ benefit\ starting\ day\ 1|hora\ allowance\ benefits\ starting\ day\ 1|hora\ allowance\ benefit\ from\ the\ first\ day|hora\ allowance\ benefits\ from\ the\ first\ day|a\ hora\ allowance\ benefit\ effective\ immediately|the\ hora\ allowance\ benefit\ effective\ immediately|hora\-allowance\-benefit\ effective\ immediately|hora\-allowance\-benefits\ effective\ immediately|hora\ allowance\ benefit\ on\ request|hora\ allowance\ benefits\ on\ request|hora\ allowance\ benefit\ upon\ request|hora\ allowance\ benefits\ upon\ request|hora\ allowance\ benefit\ by\ request|hora\ allowance\ benefits\ by\ request|hora\ allowance\ benefit\ available\ on\ request|hora\ allowance\ benefits\ available\ on\ request|hora\ allowance\ benefit\ available\ upon\ request|hora\ allowance\ benefits\ available\ upon\ request|hora\ allowance\ benefit\ on\ demand|hora\ allowance\ benefits\ on\ demand|hora\ allowance\ benefit\ upon\ demand|hora\ allowance\ benefits\ upon\ demand|hora\ allowance\ benefit\ by\ demand|hora\ allowance\ benefits\ by\ demand|hora\ allowance\ benefit\ available\ on\ demand|hora\ allowance\ benefits\ available\ on\ demand|hora\ allowance\ benefit\ when\ requested|hora\ allowance\ benefits\ when\ requested|hora\ allowance\ benefit\ if\ requested|hora\ allowance\ benefits\ if\ requested|hora\ allowance\ benefit\ as\ requested|hora\ allowance\ benefits\ as\ requested|hora\ allowance\ benefit\ on\ application|hora\ allowance\ benefits\ on\ application|hora\ allowance\ benefit\ upon\ application|hora\ allowance\ benefits\ upon\ application|hora\ allowance\ benefit\ by\ application|hora\ allowance\ benefits\ by\ application|hora\ allowance\ benefit\ when\ you\ apply|hora\ allowance\ benefits\ when\ you\ apply|a\ hora\ allowance\ benefit\ on\ request|the\ hora\ allowance\ benefit\ on\ request|hora\-allowance\-benefit\ on\ request|hora\-allowance\-benefits\ on\ request|hora\ allowance\ benefit\ tax\-free|hora\ allowance\ benefits\ tax\-free|hora\ allowance\ benefit\ tax\ free|hora\ allowance\ benefits\ tax\ free|hora\ allowance\ benefit\ pre\-tax|hora\ allowance\ benefits\ pre\-tax|hora\ allowance\ benefit\ post\-tax|hora\ allowance\ benefits\ post\-tax|hora\ allowance\ benefit\ after\ tax|hora\ allowance\ benefits\ after\ tax|hora\ allowance\ benefit\ before\ tax|hora\ allowance\ benefits\ before\ tax|hora\ allowance\ benefit\ tax\ exempt|hora\ allowance\ benefits\ tax\ exempt|hora\ allowance\ benefit\ tax\-exempt|hora\ allowance\ benefits\ tax\-exempt|hora\ allowance\ benefit\ grossed\ up|hora\ allowance\ benefits\ grossed\ up|hora\ allowance\ benefit\ net\ of\ tax|hora\ allowance\ benefits\ net\ of\ tax|hora\ allowance\ benefit\ tax\ advantaged|hora\ allowance\ benefits\ tax\ advantaged|hora\ allowance\ benefit\ tax\-advantaged|hora\ allowance\ benefits\ tax\-advantaged|hora\ allowance\ benefit\ with\ tax\ relief|hora\ allowance\ benefits\ with\ tax\ relief|hora\ allowance\ benefit\ including\ tax\ relief|hora\ allowance\ benefits\ including\ tax\ relief|hora\ allowance\ benefit\ tax\ deductible|hora\ allowance\ benefits\ tax\ deductible|hora\ allowance\ benefit\ tax\-deductible|hora\ allowance\ benefits\ tax\-deductible|a\ hora\ allowance\ benefit\ tax\-free|the\ hora\ allowance\ benefit\ tax\-free|hora\-allowance\-benefit\ tax\-free|hora\-allowance\-benefits\ tax\-free|hora\ allowance\ benefit\ paid\ in\ cash|hora\ allowance\ benefits\ paid\ in\ cash|hora\ allowance\ benefit\ paid\ by\ card|hora\ allowance\ benefits\ paid\ by\ card|hora\ allowance\ benefit\ paid\ via\ payroll|hora\ allowance\ benefits\ paid\ via\ payroll|hora\ allowance\ benefit\ in\ cash|hora\ allowance\ benefits\ in\ cash|hora\ allowance\ benefit\ by\ cheque|hora\ allowance\ benefits\ by\ cheque|hora\ allowance\ benefit\ by\ check|hora\ allowance\ benefits\ by\ check|hora\ allowance\ benefit\ via\ bank\ transfer|hora\ allowance\ benefits\ via\ bank\ transfer|hora\ allowance\ benefit\ by\ bank\ transfer|hora\ allowance\ benefits\ by\ bank\ transfer|hora\ allowance\ benefit\ direct\ deposit|hora\ allowance\ benefits\ direct\ deposit|hora\ allowance\ benefit\ in\ advance|hora\ allowance\ benefits\ in\ advance|hora\ allowance\ benefit\ in\ arrears|hora\ allowance\ benefits\ in\ arrears|hora\ allowance\ benefit\ upfront|hora\ allowance\ benefits\ upfront|hora\ allowance\ benefit\ on\ payday|hora\ allowance\ benefits\ on\ payday|hora\ allowance\ benefit\ paid\ monthly|hora\ allowance\ benefits\ paid\ monthly|hora\ allowance\ benefit\ paid\ weekly|hora\ allowance\ benefits\ paid\ weekly|hora\ allowance\ benefit\ paid\ annually|hora\ allowance\ benefits\ paid\ annually|a\ hora\ allowance\ benefit\ paid\ in\ cash|the\ hora\ allowance\ benefit\ paid\ in\ cash|hora\-allowance\-benefit\ paid\ in\ cash|hora\-allowance\-benefits\ paid\ in\ cash|hora\ allowance\ benefit\ subject\ to\ approval|hora\ allowance\ benefits\ subject\ to\ approval|hora\ allowance\ benefit\ upon\ approval|hora\ allowance\ benefits\ upon\ approval|hora\ allowance\ benefit\ after\ approval|hora\ allowance\ benefits\ after\ approval|hora\ allowance\ benefit\ with\ manager\ approval|hora\ allowance\ benefits\ with\ manager\ approval|hora\ allowance\ benefit\ subject\ to\ eligibility|hora\ allowance\ benefits\ subject\ to\ eligibility|hora\ allowance\ benefit\ if\ eligible|hora\ allowance\ benefits\ if\ eligible|hora\ allowance\ benefit\ when\ eligible|hora\ allowance\ benefits\ when\ eligible|hora\ allowance\ benefit\ for\ eligible\ employees|hora\ allowance\ benefits\ for\ eligible\ employees|hora\ allowance\ benefit\ for\ eligible\ staff|hora\ allowance\ benefits\ for\ eligible\ staff|hora\ allowance\ benefit\ while\ supplies\ last|hora\ allowance\ benefits\ while\ supplies\ last|hora\ allowance\ benefit\ limited\ availability|hora\ allowance\ benefits\ limited\ availability|hora\ allowance\ benefit\ first\ come\ first\ served|hora\ allowance\ benefits\ first\ come\ first\ served|hora\ allowance\ benefit\ subject\ to\ change|hora\ allowance\ benefits\ subject\ to\ change|hora\ allowance\ benefit\ may\ change|hora\ allowance\ benefits\ may\ change|hora\ allowance\ benefit\ at\ company\ discretion|hora\ allowance\ benefits\ at\ company\ discretion|hora\ allowance\ benefit\ with\ approval|hora\ allowance\ benefits\ with\ approval|a\ hora\ allowance\ benefit\ subject\ to\ approval|the\ hora\ allowance\ benefit\ subject\ to\ approval|hora\-allowance\-benefit\ subject\ to\ approval|hora\-allowance\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
