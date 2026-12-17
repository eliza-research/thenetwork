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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forlana\ pass\ benefit|forlana\ pass\ benefit\ program|forlana\ pass\ provided\ benefit|forlana\ pass\ allowance\ benefit|forlana\ pass\ stipend\ benefit|forlana\ pass\ coverage\ benefit|forlana\ pass\ perk\ benefit\ program|forlana\ pass\ access\ benefit\ program|forlana\ pass\ benefit\ provided|employee\ forlana\ pass\ benefit|forlana\ pass\ benefit\ program\ provided|forlana\ pass\ benefits|forlana\ pass\ benefit\ included|forlana\ pass\ benefit\ package|includes\ forlana\ pass\ benefit|free\ forlana\ pass\ benefit|forlana\ pass\ benefit\-program|forlana\-pass\ benefit\-program|forlana\ pass\ benefit\ plan|forlana\ pass\ benefit\ offered|forlana\ pass\ benefits\ program|forlana\ pass\-benefit|forlana\-pass\ benefit|forlana\-pass\-benefit|forlana\ pass\-benefit\ program|forlana\ pass\ benefits\ package|employee\ forlana\ pass\ benefits|forlana\ pass\ benefits\ included|forlana\-pass\ benefits|forlana\ pass\ benefits\ plan|forlana\ pass\ benefits\ offered|includes\ forlana\ pass\ benefits|free\ forlana\ pass\ benefits|a\ forlana\ pass\ benefit|the\ forlana\ pass\ benefit|\(forlana\ pass\ benefit\)|forlana\ pass\ benefit\?|forlana\ pass\ benefit:|forlana\ pass\ benefits\ program\ provided|forlana–pass\ benefit|a\ forlana\ pass\ benefits|the\ forlana\ pass\ benefits|free\ forlana\ pass\ benefits\ program|includes\ forlana\ pass\ benefit\ program|free\ forlana\ pass\ benefit\ program|forlana\ pass\ benefit\ available|forlana\ pass\ benefits\ available|employee\ forlana\ pass\ benefits\ program|our\ forlana\ pass\ benefit|with\ forlana\ pass\ benefit|forlana\ pass–benefit|forlana\ pass\ benefit\ for\ employees|forlana\ pass\ benefits\ for\ employees|forlana\ pass\ benefit\ for\ all\ employees|forlana\ pass\ benefits\ for\ all\ employees|forlana\ pass\ benefit\ for\ staff|forlana\ pass\ benefits\ for\ staff|forlana\ pass\ benefit\ for\ all\ staff|forlana\ pass\ benefits\ for\ all\ staff|forlana—pass\ benefit|forlana\ pass—benefit|forlana—pass\ benefits|forlana\ pass—benefits|forlana–pass\ benefits|forlana\ pass–benefits|forlana\ pass\-benefits|forlana\-pass\-benefits|forlana\ pass\-benefits\ program|forlana\-pass\ benefits\ program|forlana\-pass\ benefit\ program|forlana\-pass\ benefit\ plan|forlana\-pass\ benefits\ plan|forlana\ pass\ benefit\ programs|forlana\ pass\ benefits\ programs|forlana\ pass\ benefits\-program|forlana–pass\ benefit\ program|forlana—pass\ benefit\ program|a\ forlana\ pass\ benefit\ program|the\ forlana\ pass\ benefit\ program|a\ forlana\ pass\ benefits\ program|forlana–pass–benefit|forlana–pass–benefits|forlana—pass—benefit|forlana\ pass\ benefit\ for\ team|forlana\ pass\ benefits\ for\ team|forlana\ pass\ benefit\ for\ the\ team|forlana\ pass\ benefits\ for\ the\ team|including\ forlana\ pass\ benefit|including\ forlana\ pass\ benefits|includes\ a\ forlana\ pass\ benefit|includes\ the\ forlana\ pass\ benefit|including\ a\ forlana\ pass\ benefit|including\ the\ forlana\ pass\ benefit|your\ forlana\ pass\ benefit|forlana\ pass\ benefit\ packages|forlana\ pass\ benefit\ plans|forlana\ pass\ benefits\ packages|forlana\ pass\ benefits\ plans|forlana\ pass\ benefit\ for\ everyone|forlana\ pass\ benefits\ for\ everyone|forlana\ pass\ benefit\ for\ members|forlana\ pass\ benefit\ for\ workers|forlana—pass—benefits|forlana\ pass\ benefit\ for\ team\ members|forlana\ pass\ benefits\ for\ team\ members|forlana\ pass\ benefit\ for\ colleagues|forlana\ pass\ benefits\ for\ colleagues|forlana\ pass\ benefit\ for\ teammates|forlana\ pass\ benefits\ for\ teammates|forlana\ pass\ benefits\ for\ workers|forlana\ pass\ benefit\ for\ all\ workers|forlana\ pass\ benefit\ for\ personnel|forlana\ pass\ benefits\ for\ personnel|forlana\ pass\ benefits\ for\ all\ workers|forlana\ pass\ benefit\ for\ all\ colleagues|forlana\ pass\ benefits\ for\ all\ colleagues|forlana\ pass\ benefit\ for\ all\ teammates|forlana\ pass\ benefits\ for\ all\ teammates|forlana\ pass\ benefit\ for\ all\ personnel|forlana\ pass\ benefits\ for\ all\ personnel|forlana\ pass\ benefits\ for\ all\ members|forlana\ pass\ benefit\ for\ all\ members|forlana\ pass\ benefit\ program\ for\ employees|forlana\ pass\ benefits\ program\ for\ employees|forlana\ pass\ benefit\ plan\ for\ staff|forlana\ pass\ benefits\ plan\ for\ staff|forlana\ pass\ benefit\ program\ for\ staff|forlana\ pass\ benefit\ plan\ for\ employees|forlana\ pass\ benefits\ program\ for\ staff|forlana\ pass\ benefits\ plan\ for\ employees|forlana\ pass\ benefit\ for\ our\ staff|forlana\ pass\ benefits\ for\ our\ staff|forlana\ pass\ benefit\ for\ our\ team|forlana\ pass\ benefits\ for\ our\ team|forlana\ pass\ benefit\ for\ our\ employees|employee\ forlana\ pass\ benefit\ program|employee\ forlana\ pass\ benefit\ plan|employees\ forlana\ pass\ benefit\ program|staff\ forlana\ pass\ benefit\ program|monthly\ forlana\ pass\ benefit|monthly\ forlana\ pass\ benefits|monthly\ forlana\ pass\ benefit\ program|monthly\ forlana\ pass\ benefits\ program|monthly\ forlana\ pass\ benefit\ plan|monthly\ forlana\ pass\ benefits\ plan|free\ forlana\ pass\ benefit\ plan|free\ forlana\ pass\ benefits\ plan|forlana\ pass\ benefit\ plan\ provided|forlana\ pass\ benefits\ plan\ provided|forlana\ pass\ benefit\ package\ provided|our\ forlana\ pass\ benefits|forlana\-pass\ benefit\ for\ staff|forlana\-pass\ benefits\ for\ staff|forlana\-pass\ benefit\ for\ employees|forlana\-pass\ benefit\ for\ team|forlana\-pass\ benefit\ for\ all\ employees|forlana\-pass\ benefit\ for\ all\ staff|forlana\ pass\ benefit\ for\ contractors|forlana\ pass\ benefits\ for\ contractors|forlana\ pass\ benefit\ scheme|forlana\ pass\ benefits\ scheme|a\ forlana\-pass\-benefit|a\ forlana\-pass\ benefit|a\ forlana\ pass\-benefit|the\ forlana\-pass\-benefit|the\ forlana\-pass\ benefits|the\ forlana\ pass\-benefits|the\ forlana\-pass\-benefits|forlana\-pass\ benefits\ programs|forlana\-pass\-benefits\ programs|forlana\ pass\-benefits\ programs|annual\ forlana\ pass\ benefit|annual\ forlana\ pass\ benefits|annual\ forlana\ pass\ benefit\ program|annual\ forlana\ pass\ benefit\ plan|forlana\ pass\ benefit\ for\ interns|forlana\ pass\ benefits\ for\ interns|forlana\ pass\ benefit\ program\ for\ interns|generous\ forlana\ pass\ benefit|generous\ forlana\ pass\ benefits|forlana\ pass\ benefit\ for\ you|forlana\ pass\ benefits\ for\ you|with\ a\ forlana\ pass\ benefit|with\ a\ forlana\ pass\ benefits|forlana\ pass\ benefit\ program\ for\ team|forlana\ pass\ benefits\ program\ for\ team|forlana\ pass\ benefit\ plan\ for\ team|forlana\ pass\ benefits\ plan\ for\ team|forlana\ pass\ benefit\ program\ for\ the\ team|forlana\ pass\ benefit\ plan\ for\ the\ team|forlana\ pass\ benefit\ program\ for\ our\ team|forlana\ pass\ benefit\ plan\ for\ our\ team|forlana\ pass\ benefit\ package\ for\ team|forlana\ pass\ benefits\ package\ for\ team|forlana\ pass\ benefit\ programs\ for\ team|forlana\ pass\ benefit\ plans\ for\ team|forlana\ pass\ benefit\ for\ new\ hires|forlana\ pass\ benefits\ for\ new\ hires|forlana\ pass\ benefit\ program\ for\ new\ hires|quarterly\ forlana\ pass\ benefit|quarterly\ forlana\ pass\ benefits|quarterly\ forlana\ pass\ benefit\ program|quarterly\ forlana\ pass\ benefit\ plan|forlana\ passs\ benefit|forlana\ passs\ benefits|forlana\ pass\ benefit\ monthly|forlana\ pass\ benefits\ monthly|wellness\ forlana\ pass\ benefit|forlana\ pass\ benefit\.\.\.|forlana\ pass\ benefit\ program\ for\ all\ employees|forlana\ pass\ benefit\ plan\ for\ all\ staff|forlana\ pass\ benefit\ package\ for\ employees|forlana\ pass\ benefit\ program\ for\ contractors|forlana\ pass\ benefit\ scheme\ for\ employees|forlana\ pass\ benefit\ for\ all\ team\ members|forlana\ pass\ benefit\ available\ for\ employees|forlana\ pass\ benefit\ included\ for\ staff|forlana\ pass\ benefit\ stipend|forlana\ pass\ benefit\ of\ \$100|forlana\ pass\ benefits\ program\ for\ all\ employees|forlana\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ forlana\ pass\ benefit|free\ monthly\ forlana\ pass\ benefits|monthly\ free\ forlana\ pass\ benefit|free\ weekly\ forlana\ pass\ benefit|free\ annual\ forlana\ pass\ benefit|free\ quarterly\ forlana\ pass\ benefit|weekly\ forlana\ pass\ benefit|weekly\ forlana\ pass\ benefits|daily\ forlana\ pass\ benefit|daily\ forlana\ pass\ benefits|generous\ forlana\ pass\ benefit\ program|generous\ forlana\ pass\ benefits\ program|generous\ forlana\ pass\ benefit\ plan|generous\ forlana\ pass\ benefit\ package|monthly\ forlana\ pass\ benefit\ package|monthly\ forlana\ pass\ benefits\ package|annual\ forlana\ pass\ benefit\ package|quarterly\ forlana\ pass\ benefit\ package|weekly\ forlana\ pass\ benefit\ package|monthly\ forlana\ pass\ stipend\ benefit|forlana\ pass\ benefit\ entitlement|forlana\ pass\ benefits\ entitlement|forlana\ pass\ benefit\ offer|forlana\ pass\ benefits\ offer|forlana\ pass\ benefit\ perk|forlana\ pass\ benefits\ perk|forlana\ pass\ benefit\ available\ for\ staff|forlana\ pass\ benefit\ \(included\)|forlana\ pass\ benefits\ \(included\)|free\ forlana\ pass\ benefit\ for\ staff|free\ forlana\ pass\ benefits\ for\ staff|free\ forlana\ pass\ benefit\ for\ employees|free\ forlana\ pass\ benefits\ for\ employees|free\ forlana\ pass\ benefit\ for\ team|free\ forlana\ pass\ benefit\ for\ all\ staff|free\ forlana\ pass\ benefit\ for\ our\ staff|free\ forlana\ pass\ benefit\ for\ our\ team|our\ forlana\ pass\ benefit\ program|our\ forlana\ pass\ benefits\ program|our\ forlana\ pass\ benefit\ plan|our\ forlana\ pass\ benefits\ plan|our\ forlana\ pass\ benefit\ package|our\ forlana\ pass\ benefits\ package|your\ forlana\ pass\ benefit\ program|your\ forlana\ pass\ benefit\ plan|forlana\ pass\ benefit\ for\ remote\ staff|forlana\ pass\ benefits\ for\ remote\ staff|forlana\ pass\ benefit\ for\ remote\ employees|forlana\ pass\ benefits\ for\ remote\ employees|forlana\ pass\ benefit\ for\ remote\ team|forlana\ pass\ benefit\ for\ remote\ workers|forlana\ pass\ benefit\ for\ remote\ team\ members|remote\ forlana\ pass\ benefit|remote\ forlana\ pass\ benefits|remote\ forlana\ pass\ benefit\ program|forlana\ pass\ benefit\ for\ hybrid\ staff|forlana\ pass\ benefit\ for\ hybrid\ employees|hybrid\ forlana\ pass\ benefit|forlana\ pass\ benefit\ for\ on\-site\ staff|staff\ forlana\ pass\ benefit|staff\ forlana\ pass\ benefits|forlana\ pass\ benefit\ schemes|forlana\ pass\ benefits\ schemes|forlana\ pass\ benefit\ of\ \$50|forlana\ pass\ benefits\ of\ \$50|forlana\ pass\ benefit\ of\ \$25|forlana\ pass\ benefit\ of\ \$200|monthly\ free\ forlana\ pass\ benefits|free\ monthly\ forlana\ pass\ benefit\ program|with\ forlana\ pass\ benefits|with\ the\ forlana\ pass\ benefit|with\ the\ forlana\ pass\ benefits|our\ forlana\ pass\ benefit\ for\ staff|our\ forlana\ pass\ benefits\ for\ staff|our\ forlana\ pass\ benefit\ for\ employees|our\ forlana\ pass\ benefit\ for\ team|your\ forlana\ pass\ benefit\ for\ staff|forlana\ pass\ benefits\ provided|forlana\ pass\ benefit\ provided\ for\ staff|weekly\ forlana\ pass\ benefit\ program|weekly\ forlana\ pass\ benefits\ program|weekly\ forlana\ pass\ benefit\ plan|daily\ forlana\ pass\ benefit\ program|forlana\ pass\ benefit\ for\ part\-timers|forlana\ pass\ benefits\ for\ part\-timers|forlana\ pass\ benefit\ for\ part\-time\ staff|forlana\ pass\ benefit\ for\ full\-time\ staff|complimentary\ forlana\ pass\ benefit|complimentary\ forlana\ pass\ benefits|forlana\ pass\ benefit\ for\ vendors|forlana\ pass\ benefits\ for\ vendors|forlana\ pass\ benefit\ onsite|forlana\ pass\ benefits\ onsite|forlana\ pass\ benefit\ on\-site|forlana\ pass\ benefit\ for\ seasonal\ staff|forlana\ pass\ benefits\ for\ seasonal\ staff|forlana\ pass\ benefit\ for\ temporary\ staff|forlana\ pass\ benefits\ for\ temporary\ staff|forlana\ pass\ benefit\ for\ contract\ staff|forlana\ pass\ benefits\ for\ contract\ staff|forlana\ pass\ benefits\ for\ on\-site\ staff|forlana\ pass\ benefits\ for\ on\-site\ employees|forlana\ pass\ benefits\ for\ hybrid\ staff|forlana\ pass\ benefits\ for\ hybrid\ employees|forlana\ pass\ benefit\ for\ hybrid\ team|forlana\ pass\ benefits\ for\ hybrid\ team|forlana\ pass\ benefits\ for\ remote\ workers|forlana\ pass\ benefit\ for\ on\-site\ team|forlana\ pass\ benefits\ for\ on\-site\ team|forlana\ pass\ benefit\ for\ on\-site\ workers|forlana\ pass\ benefits\ for\ on\-site\ workers|forlana\ pass\ benefit\ included\ for\ everyone|forlana\ pass\ benefits\ included\ for\ everyone|forlana\ pass\ benefit\ \(free\)|forlana\ pass\ benefits\ \(free\)|forlana\ pass\ benefit\ for\ seasonal\ employees|forlana\ pass\ benefit\ for\ temporary\ employees|seasonal\ forlana\ pass\ benefit|temporary\ forlana\ pass\ benefit|forlana\ pass\ benefit\ for\ seasonal\ workers|forlana\ pass\ benefits\ for\ seasonal\ workers|forlana\ pass\ benefit\ for\ contract\ workers|forlana\ pass\ benefits\ for\ contract\ workers|forlana\ pass\ benefit\ for\ hybrid\ workers|forlana\ pass\ benefits\ for\ hybrid\ workers|forlana\ pass\ benefit\ options|forlana\ pass\ benefits\ options|forlana\ pass\ benefit\ option|forlana\ pass\ benefit\ for\ volunteers|forlana\ pass\ benefits\ for\ volunteers|forlana\ pass\ benefits\?|forlana\ pass\ benefits:|forlana\ pass\ benefits\.|forlana\ pass\ benefits!|forlana\ pass\ benefits\)|forlana\ pass\ benefit\ included\ for\ all|employees\ forlana\ pass\ benefit|employees\ forlana\ pass\ benefits|a\ forlana\ pass\ benefit\ for\ employees|a\ forlana\ pass\ benefit\ for\ staff|the\ forlana\ pass\ benefit\ for\ employees|the\ forlana\ pass\ benefit\ for\ staff|forlana\ pass\ benefit\ for\ the\ whole\ team|forlana\ pass\ benefits\ for\ the\ whole\ team|forlana\ pass\ benefit\ for\ everybody|forlana\ pass\ benefits\ for\ everybody|paid\ forlana\ pass\ benefit|paid\ forlana\ pass\ benefits|forlana\ pass\ benefit\ reimbursement|forlana\ pass\ benefits\ reimbursement|forlana\ pass\ benefit\ for\ new\ staff|forlana\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ forlana\ pass\ benefit|includes\ generous\ forlana\ pass\ benefit|forlana\ pass\ benefit\ for\ new\ employees|forlana\ pass\ benefits\ for\ new\ employees|forlana\ pass\ benefit\ for\ all|forlana\ pass\ benefits\ for\ all|forlana\ pass\ benefit\ for\ the\ staff|forlana\ pass\ benefits\ for\ the\ staff|forlana\ pass\ benefit\ for\ the\ employees|forlana\ pass\ benefits\ for\ the\ employees|forlana\ pass\ benefit\ for\ people|forlana\ pass\ benefits\ for\ people|forlana\ pass\ benefit\ for\ the\ office|forlana\ pass\ benefits\ for\ the\ office|offers\ forlana\ pass\ benefit|offers\ forlana\ pass\ benefits|forlana\ pass\ benefit\ at\ no\ cost|forlana\ pass\ benefits\ at\ no\ cost|forlana\ pass\ benefit\ annually|forlana\ pass\ benefits\ annually|forlana\ pass\ benefit\ yearly|forlana\ pass\ benefits\ yearly|forlana\ pass\ benefit\ for\ staff\ members|forlana\ pass\ benefits\ for\ staff\ members|forlana\ pass\ benefit\ of\ \$75|forlana\ pass\ benefit\ of\ \$150|forlana\ pass\ benefit\ of\ \$1000|yearly\ forlana\ pass\ benefit|yearly\ forlana\ pass\ benefits|we\ offer\ a\ forlana\ pass\ benefit|we\ offer\ forlana\ pass\ benefit|forlana\ pass\ benefit\ applies|forlana\ pass\ benefits\ apply|forlana\ pass\ benefit\ eligibility|forlana\ pass\ benefits\ eligibility|forlana\ pass\ benefit\ for\ freelancers|forlana\ pass\ benefits\ for\ freelancers|forlana\ pass\ benefit\ for\ gig\ workers|forlana\ pass\ benefit\ for\ shift\ workers|forlana\ pass\ benefit\ for\ night\ staff|forlana\ pass\ benefit\ for\ weekend\ staff|forlana\ pass\ benefit\ for\ hourly\ staff|forlana\ pass\ benefit\ for\ managers|forlana\ pass\ benefit\ for\ directors|forlana\ pass\ benefit\ for\ drivers|forlana\ pass\ benefit\ for\ nurses|forlana\ pass\ benefit\ for\ trainees|forlana\ pass\ benefit\ for\ part\-time\ workers|forlana\ pass\ benefits\ for\ part\-time\ workers|forlana\ pass\ benefit\ for\ full\-time\ workers|forlana\ pass\ benefits\ for\ full\-time\ workers|forlana\ pass\ benefit\ for\ our\ contractors|forlana\ pass\ benefits\ for\ our\ contractors|forlana\ pass\ benefit\ of\ \$250|forlana\ pass\ benefit\ of\ \$300|forlana\ pass\ benefit\ worth\ \$100|forlana\ pass\ benefit\ worth\ \$500|forlana\ pass\ benefit\ up\ to\ \$100|forlana\ pass\ benefits\ up\ to\ \$100|forlana\ pass\ benefit\ \(monthly\)|forlana\ pass\ benefits\ \(monthly\)|forlana\ pass\ benefit\ \(remote\)|forlana\ pass\ benefit\ \(for\ employees\)|forlana\ pass\ benefit\ subsidy|forlana\ pass\ benefit\ discount|forlana\ pass\ benefit\ voucher|subsidized\ forlana\ pass\ benefit|subsidized\ forlana\ pass\ benefits|company\ forlana\ pass\ benefit|company\ forlana\ pass\ benefits|forlana\ pass\ benefit\ –\ program|forlana\ pass\ benefit\ –\ included|forlana\ pass\ benefit!!|forlana\ pass\ benefits!!|forlana\ pass\ benefit!\?|forlana\ pass\ benefit\ for\ students|forlana\ pass\ benefits\ for\ students|forlana\ pass\ benefit\ for\ learners|forlana\ pass\ benefits\ for\ learners|forlana\ pass\ benefit\ for\ pupils|forlana\ pass\ benefit\ for\ teachers|forlana\ pass\ benefit\ for\ parents|forlana\ pass\ benefit\ for\ graduates|forlana\ pass\ benefit\ for\ alumni|forlana\ pass\ benefit\ for\ a\ student|student\ forlana\ pass\ benefit|student\ forlana\ pass\ benefits|forlana\ pass\ benefit\ credit|forlana\ pass\ benefits\ credit|forlana\ pass\ benefit\ credits|forlana\ pass\ benefit\ worth\ \$250|forlana\ pass\ benefits\ worth\ \$250|forlana\ pass\ benefit\ worth\ \$50|forlana\ pass\ benefit\ worth\ \$200|forlana\ pass\ benefit\ worth\ \$75|forlana\ pass\ benefit\ worth\ \$150|forlana\ pass\ benefit\ of\ \$500|forlana\ pass\ benefits\ of\ \$500|forlana\ pass\ benefit\ up\ to\ \$250|forlana\ pass\ benefits\ up\ to\ \$250|forlana\ pass\ benefit\ allowance|forlana\ pass\ benefits\ allowance|forlana\ pass\ benefit\ cashback|forlana\ pass\ benefit\ rebate|forlana\ pass\ benefit\ refund|forlana\ pass\ benefit\-programs|forlana\ pass\ benefits\-programs|forlana\ pass\ benefit\-plans|forlana\ pass\ benefit\-packages|forlana\ pass\ benefit–program|forlana\ pass\ benefit–programs|forlana\ pass\ benefit–plan|forlana\ pass\ benefit–plans|forlana\ pass\ benefit–package|forlana\ pass\ benefit–packages|forlana\ pass\ benefits–program|forlana\ pass\ benefits–programs|forlana\ pass\ benefit—program|forlana\ pass\ benefit—programs|forlana\ pass\ benefit—plan|forlana\ pass\ benefit—package|forlana\ pass\ benefit\ \(staff\)|forlana\ pass\ benefits\ \(staff\)|forlana\ pass\ benefit\ \(employees\)|forlana\ pass\ benefit\ \(team\)|forlana\ pass\ benefit\ \(all\ staff\)|forlana\ pass\ benefit\ \(everyone\)|forlana\ pass\ benefit\ \(for\ staff\)|no\ forlana\ pass\ benefit|no\ forlana\ pass\ benefits|forlana\ pass\ benefit\ policy|forlana\ pass\ benefits\ policy|forlana\ pass\ benefit\ policies|forlana\ pass\ benefits–plan|forlana\ pass\ benefits–plans|forlana\ pass\ benefits–package|forlana\ pass\ benefits–packages|forlana\ pass\ benefits—program|forlana\ pass\ benefits—programs|forlana\ pass\ benefits—plan|forlana\ pass\ benefits—plans|forlana\ pass\ benefits—package|forlana\ pass\ benefits—packages|forlana\ pass\ benefit—plans|forlana\ pass\ benefit—packages|forlana\ pass\ benefit\-perk|forlana\ pass\ benefit\-perks|forlana\ pass\ benefits\-perk|forlana\ pass\ benefit\-scheme|forlana\ pass\ benefit\-schemes|forlana\ pass\ benefit\-option|forlana\ pass\ benefit\-options|forlana\ pass\ benefit\-policy|forlana\ pass\ benefit\-policies|forlana\ pass\ benefit\-entitlement|forlana\ pass\ benefit\-reimbursement|forlana\ pass\ benefit\-stipend|forlana\ pass\ benefit\-allowance|a\ forlana\ pass\ benefit\ plan|a\ forlana\ pass\ benefit\ plans|a\ forlana\ pass\ benefit\ package|a\ forlana\ pass\ benefit\ packages|a\ forlana\ pass\ benefits\ plan|a\ forlana\ pass\ benefits\ package|a\ forlana\ pass\ benefit\ perk|a\ forlana\ pass\ benefit\ scheme|a\ forlana\ pass\ benefit\ policy|the\ forlana\ pass\ benefit\ plan|the\ forlana\ pass\ benefit\ package|the\ forlana\ pass\ benefits\ plan|the\ forlana\ pass\ benefits\ package|the\ forlana\ pass\ benefit\ perk|the\ forlana\ pass\ benefit\ scheme|forlana\ pass\ benefit\ today|forlana\ pass\ benefits\ today|forlana\ pass\ benefit\ now|forlana\ pass\ benefits\ now|forlana\ pass\ benefit\ plan\ today|forlana\ pass\ benefit\ program\ today|forlana\ pass\ benefit\ of\ \$400|forlana\ pass\ benefits\ of\ \$400|forlana\ pass\ benefit\ worth\ \$400|forlana\ pass\ benefits\ worth\ \$400|forlana\ pass\ benefit\ up\ to\ \$400|forlana\ pass\ benefits\ up\ to\ \$400|forlana\ pass\ benefit\ of\ \$600|forlana\ pass\ benefits\ of\ \$600|forlana\ pass\ benefit\ worth\ \$600|forlana\ pass\ benefits\ worth\ \$600|forlana\ pass\ benefit\ up\ to\ \$600|forlana\ pass\ benefits\ up\ to\ \$600|forlana\ pass\ benefit\ of\ \$800|forlana\ pass\ benefits\ of\ \$800|forlana\ pass\ benefit\ worth\ \$800|forlana\ pass\ benefits\ worth\ \$800|forlana\ pass\ benefit\ up\ to\ \$800|forlana\ pass\ benefits\ up\ to\ \$800|forlana\ pass\ benefit\ for\ dads|forlana\ pass\ benefits\ for\ dads|forlana\ pass\ benefit\ for\ fathers|forlana\ pass\ benefits\ for\ fathers|forlana\ pass\ benefits\ for\ parents|forlana\ pass\ benefit\ for\ crew|forlana\ pass\ benefits\ for\ crew|forlana\ pass\ benefit\ for\ aides|forlana\ pass\ benefits\ for\ aides|forlana\ pass\ benefit\ for\ temps|forlana\ pass\ benefits\ for\ temps|forlana\ pass\ benefit\ for\ helpers|forlana\ pass\ benefits\ for\ helpers|forlana\ pass\ benefit\ for\ apprentices|forlana\ pass\ benefits\ for\ apprentices|forlana\ pass\ benefit\ for\ applicants|forlana\ pass\ benefits\ for\ applicants|forlana\ pass\ benefit\ for\ candidates|forlana\ pass\ benefits\ for\ candidates|forlana\ pass\ benefit\ for\ executives|forlana\ pass\ benefits\ for\ executives|forlana\ pass\ benefit\ bonus|forlana\ pass\ benefits\ bonus|forlana\ pass\ benefit\ grant|forlana\ pass\ benefits\ grant|forlana\ pass\ benefit\ points|forlana\ pass\ benefits\ points|forlana\ pass\ benefit\ reward|forlana\ pass\ benefits\ reward|forlana\ pass\ benefit\ coverage|forlana\ pass\ benefits\ coverage|forlana\ pass\ benefit\ fund|forlana\ pass\ benefits\ fund|forlana\ pass\ benefit\ support|forlana\ pass\ benefits\ support|additional\ forlana\ pass\ benefit|additional\ forlana\ pass\ benefits|extra\ forlana\ pass\ benefit|extra\ forlana\ pass\ benefits|forlana\ pass\ benefit\ \$400|forlana\ pass\ benefits\ \$400|forlana\ pass\ benefit\ \$600|forlana\ pass\ benefits\ \$600|forlana\ pass\ benefit\ \$800|forlana\ pass\ benefits\ \$800|forlana\ pass\ benefit\ \$900|forlana\ pass\ benefits\ \$900|forlana\ pass\ benefit\ of\ \$900|forlana\ pass\ benefits\ of\ \$900|forlana\ pass\ benefit\ worth\ \$900|forlana\ pass\ benefits\ worth\ \$900|forlana\ pass\ benefit\ up\ to\ \$900|forlana\ pass\ benefits\ up\ to\ \$900|forlana\ pass\ benefit\ for\ moms|forlana\ pass\ benefits\ for\ moms|forlana\ pass\ benefit\ for\ mothers|forlana\ pass\ benefits\ for\ mothers|forlana\ pass\ benefit\ for\ kids|forlana\ pass\ benefits\ for\ kids|forlana\ pass\ benefit\ for\ children|forlana\ pass\ benefits\ for\ children|forlana\ pass\ benefit\ for\ seniors|forlana\ pass\ benefits\ for\ seniors|forlana\ pass\ benefit\ for\ retirees|forlana\ pass\ benefits\ for\ retirees|forlana\ pass\ benefit\ for\ veterans|forlana\ pass\ benefits\ for\ veterans|forlana\ pass\ benefit\ for\ spouses|forlana\ pass\ benefits\ for\ spouses|forlana\ pass\ benefit\ for\ partners|forlana\ pass\ benefits\ for\ partners|forlana\ pass\ benefit\ for\ families|forlana\ pass\ benefits\ for\ families|forlana\ pass\ benefit\ for\ dependents|forlana\ pass\ benefits\ for\ dependents|forlana\ pass\ benefit\ card|forlana\ pass\ benefits\ card|forlana\ pass\ benefit\ pass|forlana\ pass\ benefits\ pass|forlana\ pass\ benefit\ access|forlana\ pass\ benefits\ access|forlana\ pass\ benefit\ entry|forlana\ pass\ benefits\ entry|forlana\ pass\ benefit\ \$1000|forlana\ pass\ benefits\ \$1000|forlana\ pass\ benefit\ worth\ \$1000|forlana\ pass\ benefits\ worth\ \$1000|forlana\ pass\ benefit\ up\ to\ \$1000|forlana\ pass\ benefits\ up\ to\ \$1000|forlana\ pass\ benefit\ \$125|forlana\ pass\ benefits\ \$125|forlana\ pass\ benefit\ \$175|forlana\ pass\ benefits\ \$175|forlana\ pass\ benefit\ for\ grandparents|forlana\ pass\ benefits\ for\ grandparents|forlana\ pass\ benefit\ for\ toddlers|forlana\ pass\ benefits\ for\ toddlers|forlana\ pass\ benefit\ for\ infants|forlana\ pass\ benefits\ for\ infants|forlana\ pass\ benefit\ for\ babies|forlana\ pass\ benefits\ for\ babies|forlana\ pass\ benefit\ for\ teens|forlana\ pass\ benefits\ for\ teens|forlana\ pass\ benefit\ for\ teenagers|forlana\ pass\ benefits\ for\ teenagers|forlana\ pass\ benefit\ for\ adults|forlana\ pass\ benefits\ for\ adults|forlana\ pass\ benefit\ for\ women|forlana\ pass\ benefits\ for\ women|forlana\ pass\ benefit\ for\ men|forlana\ pass\ benefits\ for\ men|forlana\ pass\ benefit\ for\ girls|forlana\ pass\ benefits\ for\ girls|forlana\ pass\ benefit\ for\ boys|forlana\ pass\ benefits\ for\ boys|forlana\ pass\ benefit\ ticket|forlana\ pass\ benefits\ ticket|forlana\ pass\ benefits\ voucher|forlana\ pass\ benefit\ membership|forlana\ pass\ benefits\ membership|forlana\ pass\ benefit\ subscription|forlana\ pass\ benefits\ subscription|forlana\ pass\ benefit\ \$1500|forlana\ pass\ benefits\ \$1500|forlana\ pass\ benefit\ worth\ \$1500|forlana\ pass\ benefits\ worth\ \$1500|forlana\ pass\ benefit\ up\ to\ \$1500|forlana\ pass\ benefits\ up\ to\ \$1500|forlana\ pass\ benefit\ \$225|forlana\ pass\ benefits\ \$225|forlana\ pass\ benefit\ \$275|forlana\ pass\ benefits\ \$275|forlana\ pass\ benefit\ is\ included|forlana\ pass\ benefits\ are\ included|forlana\ pass\ benefit\ is\ provided|forlana\ pass\ benefits\ are\ provided|forlana\ pass\ benefit\ \-\ included|forlana\ pass\ benefits\ \-\ included|forlana\ pass\ benefit\ \-\ provided|forlana\ pass\ benefits\ \-\ provided|a\ monthly\ forlana\ pass\ benefit|a\ monthly\ forlana\ pass\ benefits|the\ monthly\ forlana\ pass\ benefit|forlana\ pass\ benefit\ per\ month|forlana\ pass\ benefits\ per\ month|forlana\ pass\ benefit\ per\ year|forlana\ pass\ benefits\ per\ year|forlana\ pass\ benefit\ \(worth\ \$100\)|forlana\ pass\ benefits\ \(worth\ \$100\)|forlana\ pass\ benefit\ \&\ more|forlana\ pass\ benefits\ \&\ more|forlana\ pass\ benefit\ from\ day\ one|forlana\ pass\ benefits\ from\ day\ one|forlana\ pass\ benefit\ for\ every\ employee|forlana\ pass\ benefits\ for\ every\ employee|forlana\ pass\ benefit\ for\ each\ employee|forlana\ pass\ benefits\ for\ each\ employee|forlana\ pass\ benefit\ for\ every\ worker|forlana\ pass\ benefits\ for\ every\ worker|forlana\ pass\ benefit\ for\ each\ worker|forlana\ pass\ benefits\ for\ each\ worker|forlana\ pass\ benefit\ for\ employee|forlana\ pass\ benefits\ for\ employee|forlana\ pass\ benefit\ for\ worker|forlana\ pass\ benefits\ for\ worker|forlana\ pass\ benefit\ for\ all\ the\ staff|forlana\ pass\ benefits\ for\ all\ the\ staff|forlana\ pass\ benefit\ for\ all\ the\ employees|forlana\ pass\ benefits\ for\ all\ the\ employees|forlana\ pass\ benefit\ perks|forlana\ pass\ benefits\ perks|forlana\ pass\ benefit\ weekly|forlana\ pass\ benefits\ weekly|forlana\ pass\ benefit\ \$700|forlana\ pass\ benefits\ \$700|forlana\ pass\ benefit\ \$500|forlana\ pass\ benefits\ \$500|forlana\ pass\ benefit\ worth\ \$950|forlana\ pass\ benefits\ worth\ \$950|forlana\ pass\ benefit\ worth\ \$700|forlana\ pass\ benefits\ worth\ \$700|forlana\ pass\ benefit\ up\ to\ \$700|forlana\ pass\ benefits\ up\ to\ \$700|forlana\ pass\ benefit\ for\ sons|forlana\ pass\ benefits\ for\ sons|forlana\ pass\ benefit\ for\ daughters|forlana\ pass\ benefits\ for\ daughters|forlana\ pass\ benefit\ for\ siblings|forlana\ pass\ benefits\ for\ siblings|forlana\ pass\ benefit\ for\ brothers|forlana\ pass\ benefits\ for\ brothers|forlana\ pass\ benefit\ for\ sisters|forlana\ pass\ benefits\ for\ sisters|forlana\ pass\ benefit\ for\ husbands|forlana\ pass\ benefits\ for\ husbands|forlana\ pass\ benefit\ for\ wives|forlana\ pass\ benefits\ for\ wives|forlana\ pass\ benefit\ for\ grandchildren|forlana\ pass\ benefits\ for\ grandchildren|forlana\ pass\ benefit\ for\ nieces|forlana\ pass\ benefits\ for\ nieces|forlana\ pass\ benefit\ for\ nephews|forlana\ pass\ benefits\ for\ nephews|forlana\ pass\ benefit\ for\ uncles|forlana\ pass\ benefits\ for\ uncles|forlana\ pass\ benefit\ for\ aunts|forlana\ pass\ benefits\ for\ aunts|forlana\ pass\ benefit\ for\ cousins|forlana\ pass\ benefits\ for\ cousins|forlana\ pass\ benefit\ wallet|forlana\ pass\ benefits\ wallet|forlana\ pass\ benefit\ gift|forlana\ pass\ benefits\ gift|forlana\ pass\ benefit\ coupon|forlana\ pass\ benefits\ coupon|forlana\ pass\ benefit\ deal|forlana\ pass\ benefits\ deal|forlana\ pass\ benefit\ credit\ card|forlana\ pass\ benefits\ credit\ card|forlana\ pass\ benefit\ gift\ card|forlana\ pass\ benefits\ gift\ card|forlana\ pass\ benefit\ \$2000|forlana\ pass\ benefits\ \$2000|forlana\ pass\ benefit\ worth\ \$2000|forlana\ pass\ benefits\ worth\ \$2000|forlana\ pass\ benefit\ up\ to\ \$2000|forlana\ pass\ benefits\ up\ to\ \$2000|forlana\ pass\ benefit\ \$325|forlana\ pass\ benefits\ \$325|forlana\ pass\ benefit\ \$375|forlana\ pass\ benefits\ \$375|forlana\ pass\ benefit…|forlana\ pass\ benefits…|forlana\ pass\ benefit\ …|forlana\ pass\ benefits\ …|forlana\ pass\ benefit\-|forlana\ pass\ benefits\-|forlana\ pass\ benefit\ \-|forlana\ pass\ benefits\ \-|forlana\ pass\ benefit–|forlana\ pass\ benefits–|forlana\ pass\ benefit—|forlana\ pass\ benefits—|forlana\ pass\ benefit\ wallet\ for\ employees|forlana\ pass\ benefits\ wallet\ for\ employees|forlana\ pass\ benefit\ wallet\ for\ staff|forlana\ pass\ benefits\ wallet\ for\ staff|forlana\ pass\ benefit\ for\ in\-laws|forlana\ pass\ benefits\ for\ in\-laws|forlana\ pass\ benefit\ for\ stepchildren|forlana\ pass\ benefits\ for\ stepchildren|forlana\ pass\ benefit\ for\ stepkids|forlana\ pass\ benefits\ for\ stepkids|forlana\ pass\ benefit\ for\ foster\ children|forlana\ pass\ benefits\ for\ foster\ children|forlana\ pass\ benefit\ for\ adopted\ children|forlana\ pass\ benefits\ for\ adopted\ children|forlana\ pass\ benefit\ for\ godchildren|forlana\ pass\ benefits\ for\ godchildren|forlana\ pass\ benefit\ for\ grandsons|forlana\ pass\ benefits\ for\ grandsons|forlana\ pass\ benefit\ for\ granddaughters|forlana\ pass\ benefits\ for\ granddaughters|forlana\ pass\ benefit\ for\ great\-grandchildren|forlana\ pass\ benefits\ for\ great\-grandchildren|forlana\ pass\ benefit\ for\ parents\-in\-law|forlana\ pass\ benefits\ for\ parents\-in\-law|forlana\ pass\ benefit\ for\ mothers\-in\-law|forlana\ pass\ benefits\ for\ mothers\-in\-law|forlana\ pass\ benefit\ for\ fathers\-in\-law|forlana\ pass\ benefits\ for\ fathers\-in\-law|forlana\ pass\ benefit\ for\ sisters\-in\-law|forlana\ pass\ benefits\ for\ sisters\-in\-law|forlana\ pass\ benefit\ for\ brothers\-in\-law|forlana\ pass\ benefits\ for\ brothers\-in\-law|forlana\ pass\ benefit\ check|forlana\ pass\ benefits\ check|forlana\ pass\ benefit\ payout|forlana\ pass\ benefits\ payout|forlana\ pass\ benefit\ app|forlana\ pass\ benefits\ app|forlana\ pass\ benefit\ portal|forlana\ pass\ benefits\ portal|forlana\ pass\ benefit\ account|forlana\ pass\ benefits\ account|forlana\ pass\ benefit\ balance|forlana\ pass\ benefits\ balance|forlana\ pass\ benefit\ \$2500|forlana\ pass\ benefits\ \$2500|forlana\ pass\ benefit\ worth\ \$2500|forlana\ pass\ benefits\ worth\ \$2500|forlana\ pass\ benefit\ up\ to\ \$2500|forlana\ pass\ benefits\ up\ to\ \$2500|forlana\ pass\ benefit\ \$100|forlana\ pass\ benefits\ \$100|forlana\ pass\ benefit\ \$425|forlana\ pass\ benefits\ \$425|forlana\ pass\ benefit\ \$475|forlana\ pass\ benefits\ \$475|forlana\ pass\ benefit\ each\ month|forlana\ pass\ benefits\ each\ month|forlana\ pass\ benefit\ every\ month|forlana\ pass\ benefits\ every\ month|forlana\ pass\ benefit\ each\ year|forlana\ pass\ benefits\ each\ year|forlana\ pass\ benefit\ every\ year|forlana\ pass\ benefits\ every\ year|forlana\ pass\ benefit\ each\ week|forlana\ pass\ benefits\ each\ week|forlana\ pass\ benefit\ every\ week|forlana\ pass\ benefits\ every\ week|forlana\ pass\ benefit\ each\ day|forlana\ pass\ benefits\ each\ day|forlana\ pass\ benefit\ every\ day|forlana\ pass\ benefits\ every\ day|forlana\ pass\ benefit\ per\ week|forlana\ pass\ benefits\ per\ week|forlana\ pass\ benefit\ per\ day|forlana\ pass\ benefits\ per\ day|forlana\ pass\ benefit;|forlana\ pass\ benefits;|forlana\ pass\ benefit,|forlana\ pass\ benefits,|forlana\ pass\ benefit\ check\ for\ employees|forlana\ pass\ benefits\ check\ for\ employees|forlana\ pass\ benefit\ account\ for\ staff|forlana\ pass\ benefits\ account\ for\ staff|free\ forlana\ pass\ benefits\ for\ all\ staff|free\ forlana\ pass\ benefit\ for\ all\ employees|free\ forlana\ pass\ benefits\ for\ all\ employees|free\ forlana\ pass\ benefits\ for\ team|free\ forlana\ pass\ benefit\ for\ volunteers|free\ forlana\ pass\ benefits\ for\ volunteers|free\ forlana\ pass\ benefit\ for\ workers|free\ forlana\ pass\ benefits\ for\ workers|free\ forlana\ pass\ benefit\ for\ everyone|free\ forlana\ pass\ benefits\ for\ everyone|free\ forlana\ pass\ benefit\ for\ team\ members|free\ forlana\ pass\ benefits\ for\ team\ members|free\ forlana\ pass\ benefit\ for\ colleagues|free\ forlana\ pass\ benefits\ for\ colleagues|includes\ forlana\ pass\ benefit\ for\ staff|includes\ forlana\ pass\ benefits\ for\ staff|includes\ forlana\ pass\ benefit\ for\ employees|includes\ forlana\ pass\ benefits\ for\ employees|includes\ forlana\ pass\ benefit\ for\ all\ staff|includes\ forlana\ pass\ benefits\ for\ all\ staff|includes\ forlana\ pass\ benefit\ for\ all\ employees|includes\ forlana\ pass\ benefits\ for\ all\ employees|includes\ forlana\ pass\ benefit\ for\ team|includes\ forlana\ pass\ benefits\ for\ team|includes\ forlana\ pass\ benefit\ for\ volunteers|includes\ forlana\ pass\ benefits\ for\ volunteers|includes\ forlana\ pass\ benefit\ for\ workers|includes\ forlana\ pass\ benefits\ for\ workers|includes\ forlana\ pass\ benefit\ for\ everyone|includes\ forlana\ pass\ benefits\ for\ everyone|includes\ forlana\ pass\ benefit\ for\ team\ members|includes\ forlana\ pass\ benefits\ for\ team\ members|includes\ forlana\ pass\ benefit\ for\ colleagues|includes\ forlana\ pass\ benefits\ for\ colleagues|with\ forlana\ pass\ benefit\ for\ staff|with\ forlana\ pass\ benefits\ for\ staff|with\ forlana\ pass\ benefit\ for\ employees|with\ forlana\ pass\ benefits\ for\ employees|with\ forlana\ pass\ benefit\ for\ all\ staff|with\ forlana\ pass\ benefits\ for\ all\ staff|with\ forlana\ pass\ benefit\ for\ all\ employees|with\ forlana\ pass\ benefits\ for\ all\ employees|with\ forlana\ pass\ benefit\ for\ team|with\ forlana\ pass\ benefits\ for\ team|with\ forlana\ pass\ benefit\ for\ volunteers|with\ forlana\ pass\ benefits\ for\ volunteers|with\ forlana\ pass\ benefit\ for\ workers|with\ forlana\ pass\ benefits\ for\ workers|with\ forlana\ pass\ benefit\ for\ everyone|with\ forlana\ pass\ benefits\ for\ everyone|with\ forlana\ pass\ benefit\ for\ team\ members|with\ forlana\ pass\ benefits\ for\ team\ members|with\ forlana\ pass\ benefit\ for\ colleagues|with\ forlana\ pass\ benefits\ for\ colleagues|our\ forlana\ pass\ benefits\ for\ employees|our\ forlana\ pass\ benefit\ for\ all\ staff|our\ forlana\ pass\ benefits\ for\ all\ staff|our\ forlana\ pass\ benefit\ for\ all\ employees|our\ forlana\ pass\ benefits\ for\ all\ employees|our\ forlana\ pass\ benefits\ for\ team|our\ forlana\ pass\ benefit\ for\ volunteers|our\ forlana\ pass\ benefits\ for\ volunteers|our\ forlana\ pass\ benefit\ for\ workers|our\ forlana\ pass\ benefits\ for\ workers|our\ forlana\ pass\ benefit\ for\ everyone|our\ forlana\ pass\ benefits\ for\ everyone|our\ forlana\ pass\ benefit\ for\ team\ members|our\ forlana\ pass\ benefits\ for\ team\ members|our\ forlana\ pass\ benefit\ for\ colleagues|our\ forlana\ pass\ benefits\ for\ colleagues|your\ forlana\ pass\ benefits\ for\ staff|your\ forlana\ pass\ benefit\ for\ employees|your\ forlana\ pass\ benefits\ for\ employees|your\ forlana\ pass\ benefit\ for\ all\ staff|your\ forlana\ pass\ benefits\ for\ all\ staff|your\ forlana\ pass\ benefit\ for\ all\ employees|your\ forlana\ pass\ benefits\ for\ all\ employees|your\ forlana\ pass\ benefit\ for\ team|your\ forlana\ pass\ benefits\ for\ team|your\ forlana\ pass\ benefit\ for\ volunteers|your\ forlana\ pass\ benefits\ for\ volunteers|your\ forlana\ pass\ benefit\ for\ workers|your\ forlana\ pass\ benefits\ for\ workers|your\ forlana\ pass\ benefit\ for\ everyone|your\ forlana\ pass\ benefits\ for\ everyone|your\ forlana\ pass\ benefit\ for\ team\ members|your\ forlana\ pass\ benefits\ for\ team\ members|your\ forlana\ pass\ benefit\ for\ colleagues|your\ forlana\ pass\ benefits\ for\ colleagues|forlana\ pass\ benefit\ for\ widows|forlana\ pass\ benefits\ for\ widows|forlana\ pass\ benefit\ for\ widowers|forlana\ pass\ benefits\ for\ widowers|forlana\ pass\ benefit\ for\ orphans|forlana\ pass\ benefits\ for\ orphans|forlana\ pass\ benefit\ for\ foster\ parents|forlana\ pass\ benefits\ for\ foster\ parents|forlana\ pass\ benefit\ for\ single\ parents|forlana\ pass\ benefits\ for\ single\ parents|forlana\ pass\ benefit\ for\ new\ parents|forlana\ pass\ benefits\ for\ new\ parents|forlana\ pass\ benefit\ for\ expecting\ mothers|forlana\ pass\ benefits\ for\ expecting\ mothers|forlana\ pass\ benefit\ for\ pregnant\ women|forlana\ pass\ benefits\ for\ pregnant\ women|forlana\ pass\ benefit\ helpline|forlana\ pass\ benefits\ helpline|forlana\ pass\ benefit\ hotline|forlana\ pass\ benefits\ hotline|forlana\ pass\ benefit\ center|forlana\ pass\ benefits\ center|forlana\ pass\ benefit\ centre|forlana\ pass\ benefits\ centre|forlana\ pass\ benefit\ office|forlana\ pass\ benefits\ office|forlana\ pass\ benefit\ desk|forlana\ pass\ benefits\ desk|forlana\ pass\ benefit\ line|forlana\ pass\ benefits\ line|forlana\ pass\ benefit\ \$3000|forlana\ pass\ benefits\ \$3000|forlana\ pass\ benefit\ worth\ \$3000|forlana\ pass\ benefits\ worth\ \$3000|forlana\ pass\ benefit\ up\ to\ \$3000|forlana\ pass\ benefits\ up\ to\ \$3000|forlana\ pass\ benefit\ \$525|forlana\ pass\ benefits\ \$525|forlana\ pass\ benefit\ \$575|forlana\ pass\ benefits\ \$575|forlana\ pass\ benefit\ twice\ a\ month|forlana\ pass\ benefits\ twice\ a\ month|forlana\ pass\ benefit\ twice\ a\ year|forlana\ pass\ benefits\ twice\ a\ year|forlana\ pass\ benefit\ once\ a\ month|forlana\ pass\ benefits\ once\ a\ month|forlana\ pass\ benefit\ once\ a\ year|forlana\ pass\ benefits\ once\ a\ year|forlana\ pass\ benefit\.\.|forlana\ pass\ benefits\.\.|free\ forlana\-pass\ benefit|free\ forlana\-pass\ benefits|includes\ forlana\-pass\ benefit|includes\ forlana\-pass\ benefits|with\ forlana\-pass\ benefit|with\ forlana\-pass\ benefits|our\ forlana\-pass\ benefit|our\ forlana\-pass\ benefits|your\ forlana\-pass\ benefit|your\ forlana\-pass\ benefits|a\ forlana\-pass\ benefits|the\ forlana\-pass\ benefit|monthly\ forlana\-pass\ benefit|monthly\ forlana\-pass\ benefits|annual\ forlana\-pass\ benefit|annual\ forlana\-pass\ benefits|generous\ forlana\-pass\ benefit|generous\ forlana\-pass\ benefits|paid\ forlana\-pass\ benefit|paid\ forlana\-pass\ benefits|forlana\-pass\ benefits\ for\ employees|forlana\-pass\ benefits\ for\ all\ staff|forlana\-pass\ benefits\ for\ all\ employees|forlana\-pass\ benefits\ for\ team|forlana\-pass\ benefit\ for\ volunteers|forlana\-pass\ benefits\ for\ volunteers|forlana\-pass\ benefit\ for\ workers|forlana\-pass\ benefits\ for\ workers|forlana\-pass\ benefit\ for\ everyone|forlana\-pass\ benefits\ for\ everyone|forlana\-pass\ benefit\ for\ team\ members|forlana\-pass\ benefits\ for\ team\ members|forlana\-pass\ benefit\ for\ colleagues|forlana\-pass\ benefits\ for\ colleagues|forlana\-pass\ benefit\ for\ contractors|forlana\-pass\ benefits\ for\ contractors|forlana\-pass\ benefit\ for\ interns|forlana\-pass\ benefits\ for\ interns|forlana\-pass\ benefit\ package|forlana\-pass\ benefits\ package|forlana\-pass\ benefit\ scheme|forlana\-pass\ benefits\ scheme|forlana\-pass\ benefit\ policy|forlana\-pass\ benefits\ policy|forlana\-pass\ benefit\ perk|forlana\-pass\ benefits\ perk|forlana\-pass\ benefit\ options|forlana\-pass\ benefits\ options|forlana\ pass\ benefit\ \$3500|forlana\ pass\ benefits\ \$3500|forlana\ pass\ benefit\ worth\ \$3500|forlana\ pass\ benefits\ worth\ \$3500|forlana\ pass\ benefit\ up\ to\ \$3500|forlana\ pass\ benefits\ up\ to\ \$3500|forlana\ pass\ benefit\ \$625|forlana\ pass\ benefits\ \$625|forlana\ pass\ benefit\ \$675|forlana\ pass\ benefits\ \$675|forlana\ pass\ benefit\ for\ stepparents|forlana\ pass\ benefits\ for\ stepparents|forlana\ pass\ benefit\ for\ stepmothers|forlana\ pass\ benefits\ for\ stepmothers|forlana\ pass\ benefit\ for\ stepfathers|forlana\ pass\ benefits\ for\ stepfathers|forlana\ pass\ benefit\ for\ godparents|forlana\ pass\ benefits\ for\ godparents|forlana\ pass\ benefit\ for\ godmothers|forlana\ pass\ benefits\ for\ godmothers|forlana\ pass\ benefit\ for\ godfathers|forlana\ pass\ benefits\ for\ godfathers|forlana\ pass\ benefit\ for\ boyfriends|forlana\ pass\ benefits\ for\ boyfriends|forlana\ pass\ benefit\ for\ girlfriends|forlana\ pass\ benefits\ for\ girlfriends|forlana\ pass\ benefit\ marketplace|forlana\ pass\ benefits\ marketplace|forlana\ pass\ benefit\ store|forlana\ pass\ benefits\ store|forlana\ pass\ benefit\ shop|forlana\ pass\ benefits\ shop|forlana\ pass\ benefit\ catalog|forlana\ pass\ benefits\ catalog|forlana\ pass\ benefit\ catalogue|forlana\ pass\ benefits\ catalogue|forlana\ pass\ benefit\ directory|forlana\ pass\ benefits\ directory|forlana\ pass\ benefit\ guide|forlana\ pass\ benefits\ guide|forlana\ pass\ benefit\ handbook|forlana\ pass\ benefits\ handbook|forlana\ pass\ benefit\ every\ other\ month|forlana\ pass\ benefits\ every\ other\ month|forlana\ pass\ benefit\ every\ other\ year|forlana\ pass\ benefits\ every\ other\ year|forlana\ pass\ benefit\ every\ other\ week|forlana\ pass\ benefits\ every\ other\ week|forlana\ pass\ benefit\ twice\ weekly|forlana\ pass\ benefits\ twice\ weekly|forlana\ pass\ benefit\ twice\ monthly|forlana\ pass\ benefits\ twice\ monthly|forlana\ pass\ benefit\ twice\ yearly|forlana\ pass\ benefits\ twice\ yearly|forlana\ pass\ benefit\ once\ weekly|forlana\ pass\ benefits\ once\ weekly|forlana\ pass\ benefits\.\.\.|"forlana\ pass\ benefit"|"forlana\ pass\ benefits"|'forlana\ pass\ benefit'|'forlana\ pass\ benefits'|“forlana\ pass\ benefit”|“forlana\ pass\ benefits”|‘forlana\ pass\ benefit’|‘forlana\ pass\ benefits’|\[forlana\ pass\ benefit\]|\[forlana\ pass\ benefits\]|\{forlana\ pass\ benefit\}|\{forlana\ pass\ benefits\}|«forlana\ pass\ benefit»|«forlana\ pass\ benefits»|\(forlana\ pass\ benefit|\(forlana\ pass\ benefits|\[forlana\ pass\ benefit|\[forlana\ pass\ benefits|forlana​\ pass\ benefit|forlana​\ pass\ benefits|forlana\ pass\ bene​fit|forlana\ pass\ bene​fits|forlana‌\ pass\ benefit|forlana‌\ pass\ benefits|forlana\ pass\ bene‌fit|forlana\ pass\ bene‌fits|forlana‍\ pass\ benefit|forlana‍\ pass\ benefits|forlana\ pass\ bene‍fit|forlana\ pass\ bene‍fits|forlana­\ pass\ benefit|forlana­\ pass\ benefits|forlana\ pass\ bene­fit|forlana\ pass\ bene­fits|forlana⁠\ pass\ benefit|forlana⁠\ pass\ benefits|forlana\ pass\ bene⁠fit|forlana\ pass\ bene⁠fits|forlana﻿\ pass\ benefit|forlana﻿\ pass\ benefits|forlana\ pass\ bene﻿fit|forlana\ pass\ bene﻿fits|forlana\ pass\ benefit\ \&\ perks|forlana\ pass\ benefits\ \&\ perks|forlana\ pass\ benefit\ \+\ perks|forlana\ pass\ benefits\ \+\ perks|forlana\ pass\ benefit\ \&\ benefits|forlana\ pass\ benefits\ \&\ benefits|forlana\ pass\ benefit\ \+\ benefits|forlana\ pass\ benefits\ \+\ benefits|forlana\ pass\ benefit\ \&\ extras|forlana\ pass\ benefits\ \&\ extras|forlana\ pass\ benefit\ \+\ extras|forlana\ pass\ benefits\ \+\ extras|plus\ forlana\ pass\ benefit|plus\ forlana\ pass\ benefits|plus\ forlana\ pass\ benefit\ program|plus\ forlana\ pass\ benefits\ program|also\ forlana\ pass\ benefit|also\ forlana\ pass\ benefits|also\ forlana\ pass\ benefit\ program|also\ forlana\ pass\ benefits\ program|our\ forlana\ pass\ benefit\ scheme|our\ forlana\ pass\ benefits\ scheme|our\ forlana\ pass\ benefit\ perk|our\ forlana\ pass\ benefits\ perk|your\ forlana\ pass\ benefits\ program|your\ forlana\ pass\ benefits\ plan|your\ forlana\ pass\ benefit\ package|your\ forlana\ pass\ benefits\ package|your\ forlana\ pass\ benefit\ scheme|your\ forlana\ pass\ benefits\ scheme|your\ forlana\ pass\ benefit\ perk|your\ forlana\ pass\ benefits\ perk|the\ forlana\ pass\ benefits\ program|the\ forlana\ pass\ benefits\ scheme|the\ forlana\ pass\ benefits\ perk|a\ forlana\ pass\ benefits\ scheme|a\ forlana\ pass\ benefits\ perk|free\ forlana\ pass\ benefit\ package|free\ forlana\ pass\ benefits\ package|free\ forlana\ pass\ benefit\ scheme|free\ forlana\ pass\ benefits\ scheme|free\ forlana\ pass\ benefit\ perk|free\ forlana\ pass\ benefits\ perk|staff\ forlana\ pass\ benefits\ program|staff\ forlana\ pass\ benefit\ plan|staff\ forlana\ pass\ benefits\ plan|staff\ forlana\ pass\ benefit\ package|staff\ forlana\ pass\ benefits\ package|staff\ forlana\ pass\ benefit\ scheme|staff\ forlana\ pass\ benefits\ scheme|staff\ forlana\ pass\ benefit\ perk|staff\ forlana\ pass\ benefits\ perk|employee\ forlana\ pass\ benefits\ plan|employee\ forlana\ pass\ benefit\ package|employee\ forlana\ pass\ benefits\ package|employee\ forlana\ pass\ benefit\ scheme|employee\ forlana\ pass\ benefits\ scheme|employee\ forlana\ pass\ benefit\ perk|employee\ forlana\ pass\ benefits\ perk|monthly\ forlana\ pass\ benefit\ scheme|monthly\ forlana\ pass\ benefits\ scheme|monthly\ forlana\ pass\ benefit\ perk|monthly\ forlana\ pass\ benefits\ perk|annual\ forlana\ pass\ benefits\ program|annual\ forlana\ pass\ benefits\ plan|annual\ forlana\ pass\ benefits\ package|annual\ forlana\ pass\ benefit\ scheme|annual\ forlana\ pass\ benefits\ scheme|annual\ forlana\ pass\ benefit\ perk|annual\ forlana\ pass\ benefits\ perk|generous\ forlana\ pass\ benefits\ plan|generous\ forlana\ pass\ benefits\ package|generous\ forlana\ pass\ benefit\ scheme|generous\ forlana\ pass\ benefits\ scheme|generous\ forlana\ pass\ benefit\ perk|generous\ forlana\ pass\ benefits\ perk|paid\ forlana\ pass\ benefit\ program|paid\ forlana\ pass\ benefits\ program|paid\ forlana\ pass\ benefit\ plan|paid\ forlana\ pass\ benefits\ plan|paid\ forlana\ pass\ benefit\ package|paid\ forlana\ pass\ benefits\ package|paid\ forlana\ pass\ benefit\ scheme|paid\ forlana\ pass\ benefits\ scheme|paid\ forlana\ pass\ benefit\ perk|paid\ forlana\ pass\ benefits\ perk|includes\ forlana\ pass\ benefits\ program|includes\ forlana\ pass\ benefit\ plan|includes\ forlana\ pass\ benefits\ plan|includes\ forlana\ pass\ benefit\ package|includes\ forlana\ pass\ benefits\ package|includes\ forlana\ pass\ benefit\ scheme|includes\ forlana\ pass\ benefits\ scheme|includes\ forlana\ pass\ benefit\ perk|includes\ forlana\ pass\ benefits\ perk|with\ forlana\ pass\ benefit\ program|with\ forlana\ pass\ benefits\ program|with\ forlana\ pass\ benefit\ plan|with\ forlana\ pass\ benefits\ plan|with\ forlana\ pass\ benefit\ package|with\ forlana\ pass\ benefits\ package|with\ forlana\ pass\ benefit\ scheme|with\ forlana\ pass\ benefits\ scheme|with\ forlana\ pass\ benefit\ perk|with\ forlana\ pass\ benefits\ perk|forlana\ pass\ benefit\ for\ fiances|forlana\ pass\ benefits\ for\ fiances|forlana\ pass\ benefit\ for\ fiancees|forlana\ pass\ benefits\ for\ fiancees|forlana\ pass\ benefit\ for\ roommates|forlana\ pass\ benefits\ for\ roommates|forlana\ pass\ benefit\ for\ housemates|forlana\ pass\ benefits\ for\ housemates|forlana\ pass\ benefit\ for\ neighbors|forlana\ pass\ benefits\ for\ neighbors|forlana\ pass\ benefit\ for\ neighbours|forlana\ pass\ benefits\ for\ neighbours|forlana\ pass\ benefit\ for\ guests|forlana\ pass\ benefits\ for\ guests|forlana\ pass\ benefit\ for\ visitors|forlana\ pass\ benefits\ for\ visitors|forlana\ pass\ benefit\ lounge|forlana\ pass\ benefits\ lounge|forlana\ pass\ benefit\ room|forlana\ pass\ benefits\ room|forlana\ pass\ benefit\ space|forlana\ pass\ benefits\ space|forlana\ pass\ benefit\ area|forlana\ pass\ benefits\ area|forlana\ pass\ benefit\ zone|forlana\ pass\ benefits\ zone|forlana\ pass\ benefit\ corner|forlana\ pass\ benefits\ corner|forlana\ pass\ benefit\ hub|forlana\ pass\ benefits\ hub|forlana\ pass\ benefit\ club|forlana\ pass\ benefits\ club|forlana\ pass\ benefit\ \$4000|forlana\ pass\ benefits\ \$4000|forlana\ pass\ benefit\ worth\ \$4000|forlana\ pass\ benefits\ worth\ \$4000|forlana\ pass\ benefit\ up\ to\ \$4000|forlana\ pass\ benefits\ up\ to\ \$4000|forlana\ pass\ benefit\ \$725|forlana\ pass\ benefits\ \$725|forlana\ pass\ benefit\ \$775|forlana\ pass\ benefits\ \$775|forlana\ pass\ benefit\ every\ fortnight|forlana\ pass\ benefits\ every\ fortnight|forlana\ pass\ benefit\ fortnightly|forlana\ pass\ benefits\ fortnightly|forlana\ pass\ benefit\ biweekly|forlana\ pass\ benefits\ biweekly|forlana\ pass\ benefit\ every\ two\ weeks|forlana\ pass\ benefits\ every\ two\ weeks|forlana\ pass\ benefit\ every\ two\ months|forlana\ pass\ benefits\ every\ two\ months|forlana\ pass\ benefit\~|forlana\ pass\ benefits\~|forlana\ pass\ benefit\*|forlana\ pass\ benefits\*|forlana\ pass\ benefit\ for\ landlords|forlana\ pass\ benefits\ for\ landlords|forlana\ pass\ benefit\ for\ landladies|forlana\ pass\ benefits\ for\ landladies|forlana\ pass\ benefit\ for\ tenants|forlana\ pass\ benefits\ for\ tenants|forlana\ pass\ benefit\ for\ renters|forlana\ pass\ benefits\ for\ renters|forlana\ pass\ benefit\ for\ homeowners|forlana\ pass\ benefits\ for\ homeowners|forlana\ pass\ benefit\ for\ residents|forlana\ pass\ benefits\ for\ residents|forlana\ pass\ benefit\ for\ occupants|forlana\ pass\ benefits\ for\ occupants|forlana\ pass\ benefit\ for\ dwellers|forlana\ pass\ benefits\ for\ dwellers|forlana\ pass\ benefit\ for\ lodgers|forlana\ pass\ benefits\ for\ lodgers|forlana\ pass\ benefit\ for\ boarders|forlana\ pass\ benefits\ for\ boarders|forlana\ pass\ benefit\ arena|forlana\ pass\ benefits\ arena|forlana\ pass\ benefit\ stadium|forlana\ pass\ benefits\ stadium|forlana\ pass\ benefit\ venue|forlana\ pass\ benefits\ venue|forlana\ pass\ benefit\ campus|forlana\ pass\ benefits\ campus|forlana\ pass\ benefit\ facility|forlana\ pass\ benefits\ facility|forlana\ pass\ benefit\ complex|forlana\ pass\ benefits\ complex|forlana\ pass\ benefit\ pavilion|forlana\ pass\ benefits\ pavilion|forlana\ pass\ benefit\ terrace|forlana\ pass\ benefits\ terrace|forlana\ pass\ benefit\ balcony|forlana\ pass\ benefits\ balcony|forlana\ pass\ benefit\ deck|forlana\ pass\ benefits\ deck|forlana\ pass\ benefit\ patio|forlana\ pass\ benefits\ patio|forlana\ pass\ benefit\ \$4500|forlana\ pass\ benefits\ \$4500|forlana\ pass\ benefit\ worth\ \$4500|forlana\ pass\ benefits\ worth\ \$4500|forlana\ pass\ benefit\ up\ to\ \$4500|forlana\ pass\ benefits\ up\ to\ \$4500|forlana\ pass\ benefit\ \$825|forlana\ pass\ benefits\ \$825|forlana\ pass\ benefit\ \$875|forlana\ pass\ benefits\ \$875|forlana\ pass\ benefit\ each\ quarter|forlana\ pass\ benefits\ each\ quarter|forlana\ pass\ benefit\ per\ quarter|forlana\ pass\ benefits\ per\ quarter|forlana\ pass\ benefit\ every\ semester|forlana\ pass\ benefits\ every\ semester|forlana\ pass\ benefit\ each\ semester|forlana\ pass\ benefits\ each\ semester|forlana\ pass\ benefit\ per\ semester|forlana\ pass\ benefits\ per\ semester|forlana\ pass\ benefit\ every\ trimester|forlana\ pass\ benefits\ every\ trimester|forlana\ pass\ benefit\^|forlana\ pass\ benefits\^|forlana\ pass\ benefit\#|forlana\ pass\ benefits\#|forlana\ pass\ benefit@|forlana\ pass\ benefits@|•forlana\ pass\ benefit|•forlana\ pass\ benefits|\*\ forlana\ pass\ benefit|\*\ forlana\ pass\ benefits|>\ forlana\ pass\ benefit|>\ forlana\ pass\ benefits|—\ forlana\ pass\ benefit|—\ forlana\ pass\ benefits|–\ forlana\ pass\ benefit|–\ forlana\ pass\ benefits|enjoy\ forlana\ pass\ benefit|enjoy\ forlana\ pass\ benefits|enjoy\ forlana\ pass\ benefit\ program|enjoy\ forlana\ pass\ benefits\ program|get\ forlana\ pass\ benefit|get\ forlana\ pass\ benefits|get\ forlana\ pass\ benefit\ program|get\ forlana\ pass\ benefits\ program|receive\ forlana\ pass\ benefit|receive\ forlana\ pass\ benefits|receive\ forlana\ pass\ benefit\ program|receive\ forlana\ pass\ benefits\ program|offering\ forlana\ pass\ benefit|offering\ forlana\ pass\ benefits|offering\ forlana\ pass\ benefit\ program|offering\ forlana\ pass\ benefits\ program|providing\ forlana\ pass\ benefit|providing\ forlana\ pass\ benefits|providing\ forlana\ pass\ benefit\ program|providing\ forlana\ pass\ benefits\ program|featuring\ forlana\ pass\ benefit|featuring\ forlana\ pass\ benefits|featuring\ forlana\ pass\ benefit\ program|featuring\ forlana\ pass\ benefits\ program|forlana\ pass\ benefit\ \&\ rewards|forlana\ pass\ benefits\ \&\ rewards|forlana\ pass\ benefit\ \+\ rewards|forlana\ pass\ benefits\ \+\ rewards|forlana\ pass\ benefit\ \&\ savings|forlana\ pass\ benefits\ \&\ savings|forlana\ pass\ benefit\ \+\ savings|forlana\ pass\ benefits\ \+\ savings|forlana\ pass\ benefit\ \&\ discounts|forlana\ pass\ benefits\ \&\ discounts|forlana\ pass\ benefit\ \+\ discounts|forlana\ pass\ benefits\ \+\ discounts|‹forlana\ pass\ benefit›|‹forlana\ pass\ benefits›|„forlana\ pass\ benefit“|„forlana\ pass\ benefits“|〈forlana\ pass\ benefit〉|〈forlana\ pass\ benefits〉|​forlana\ pass\ benefit|​forlana\ pass\ benefits|forlana\ pass\ benefit​|forlana\ pass\ benefits​|⁠forlana\ pass\ benefit|⁠forlana\ pass\ benefits|forlana\ pass\ benefit⁠|forlana\ pass\ benefits⁠|﻿forlana\ pass\ benefit|﻿forlana\ pass\ benefits|forlana\ pass\ benefit﻿|forlana\ pass\ benefits﻿|great\ forlana\ pass\ benefit|great\ forlana\ pass\ benefits|great\ forlana\ pass\ benefit\ program|discounted\ forlana\ pass\ benefit|discounted\ forlana\ pass\ benefits|discounted\ forlana\ pass\ benefit\ program|employer\-paid\ forlana\ pass\ benefit|employer\-paid\ forlana\ pass\ benefits|employer\-paid\ forlana\ pass\ benefit\ program|company\-paid\ forlana\ pass\ benefit|company\-paid\ forlana\ pass\ benefits|company\-paid\ forlana\ pass\ benefit\ program|exclusive\ forlana\ pass\ benefit|exclusive\ forlana\ pass\ benefits|exclusive\ forlana\ pass\ benefit\ program|premium\ forlana\ pass\ benefit|premium\ forlana\ pass\ benefits|premium\ forlana\ pass\ benefit\ program|forlana\ pass\ benefit\ after\ probation|forlana\ pass\ benefits\ after\ probation|forlana\ pass\ benefit\ for\ part\-time\ employees|forlana\ pass\ benefits\ for\ part\-time\ employees|forlana\ pass\ benefit\ for\ full\-time\ employees|forlana\ pass\ benefits\ for\ full\-time\ employees|forlana\ pass\ benefit\?\?|forlana\ pass\ benefits\?\?|forlana\ pass\ benefits!\?|forlana\ pass\ benefit\ for\ customers|forlana\ pass\ benefits\ for\ customers|forlana\ pass\ benefit\ for\ clients|forlana\ pass\ benefits\ for\ clients|forlana\ pass\ benefits\ for\ members|forlana\ pass\ benefit\ for\ subscribers|forlana\ pass\ benefits\ for\ subscribers|forlana\ pass\ benefit\ for\ patrons|forlana\ pass\ benefits\ for\ patrons|forlana\ pass\ benefit\ for\ shoppers|forlana\ pass\ benefits\ for\ shoppers|forlana\ pass\ benefit\ for\ buyers|forlana\ pass\ benefits\ for\ buyers|forlana\ pass\ benefit\ for\ users|forlana\ pass\ benefits\ for\ users|forlana\ pass\ benefit\ studio|forlana\ pass\ benefits\ studio|forlana\ pass\ benefit\ gymnasium|forlana\ pass\ benefits\ gymnasium|forlana\ pass\ benefit\ courtyard|forlana\ pass\ benefits\ courtyard|forlana\ pass\ benefit\ garden|forlana\ pass\ benefits\ garden|forlana\ pass\ benefit\ rooftop|forlana\ pass\ benefits\ rooftop|forlana\ pass\ benefit\ clubhouse|forlana\ pass\ benefits\ clubhouse|forlana\ pass\ benefit\ lodge|forlana\ pass\ benefits\ lodge|forlana\ pass\ benefit\ resort|forlana\ pass\ benefits\ resort|forlana\ pass\ benefit\ \$5000|forlana\ pass\ benefits\ \$5000|forlana\ pass\ benefit\ worth\ \$5000|forlana\ pass\ benefits\ worth\ \$5000|forlana\ pass\ benefit\ up\ to\ \$5000|forlana\ pass\ benefits\ up\ to\ \$5000|forlana\ pass\ benefit\ \$925|forlana\ pass\ benefits\ \$925|forlana\ pass\ benefit\ \$975|forlana\ pass\ benefits\ \$975|forlana\ pass\ benefit\ per\ annum|forlana\ pass\ benefits\ per\ annum|forlana\ pass\ benefit\ each\ trimester|forlana\ pass\ benefits\ each\ trimester|forlana\ pass\ benefit\ per\ trimester|forlana\ pass\ benefits\ per\ trimester|forlana\ pass\ benefit\ every\ academic\ year|forlana\ pass\ benefits\ every\ academic\ year|forlana\ pass\ benefit\ each\ academic\ year|forlana\ pass\ benefits\ each\ academic\ year|claim\ forlana\ pass\ benefit|claim\ forlana\ pass\ benefits|redeem\ forlana\ pass\ benefit|redeem\ forlana\ pass\ benefits|unlock\ forlana\ pass\ benefit|unlock\ forlana\ pass\ benefits|access\ forlana\ pass\ benefit|access\ forlana\ pass\ benefits|explore\ forlana\ pass\ benefit|explore\ forlana\ pass\ benefits|discover\ forlana\ pass\ benefit|discover\ forlana\ pass\ benefits|forlana\ pass\ benefit\ \&\ bonuses|forlana\ pass\ benefits\ \&\ bonuses|forlana\ pass\ benefit\ \+\ bonuses|forlana\ pass\ benefits\ \+\ bonuses|forlana\ pass\ benefit\ \&\ offers|forlana\ pass\ benefits\ \&\ offers|forlana\ pass\ benefit\ \+\ offers|forlana\ pass\ benefits\ \+\ offers|forlana\ pass\ benefit\ \&\ deals|forlana\ pass\ benefits\ \&\ deals|forlana\ pass\ benefit\ \+\ deals|forlana\ pass\ benefits\ \+\ deals|《forlana\ pass\ benefit》|《forlana\ pass\ benefits》|「forlana\ pass\ benefit」|「forlana\ pass\ benefits」|【forlana\ pass\ benefit】|【forlana\ pass\ benefits】|forlana\ pass\ benefit%|forlana\ pass\ benefits%|amazing\ forlana\ pass\ benefit|amazing\ forlana\ pass\ benefits|amazing\ forlana\ pass\ benefit\ program|wonderful\ forlana\ pass\ benefit|wonderful\ forlana\ pass\ benefits|wonderful\ forlana\ pass\ benefit\ program|outstanding\ forlana\ pass\ benefit|outstanding\ forlana\ pass\ benefits|outstanding\ forlana\ pass\ benefit\ program|exceptional\ forlana\ pass\ benefit|exceptional\ forlana\ pass\ benefits|exceptional\ forlana\ pass\ benefit\ program|special\ forlana\ pass\ benefit|special\ forlana\ pass\ benefits|special\ forlana\ pass\ benefit\ program|unique\ forlana\ pass\ benefit|unique\ forlana\ pass\ benefits|unique\ forlana\ pass\ benefit\ program|\$200\ forlana\ pass\ benefit|\$200\ forlana\ pass\ benefits|\$500\ forlana\ pass\ benefit|\$500\ forlana\ pass\ benefits|forlana\ pass\ benefit\ up\ to\ \$500|forlana\ pass\ benefits\ up\ to\ \$500|forlana\ pass\ benefit\ on\ fridays|forlana\ pass\ benefits\ on\ fridays|forlana\ pass\ benefit\ on\ weekends|forlana\ pass\ benefits\ on\ weekends|forlana\ pass\ benefit\ every\ friday|forlana\ pass\ benefit\ each\ friday|forlana\ pass\ benefit\ for\ athletes|forlana\ pass\ benefits\ for\ athletes|forlana\ pass\ benefit\ for\ players|forlana\ pass\ benefits\ for\ players|forlana\ pass\ benefit\ for\ coaches|forlana\ pass\ benefits\ for\ coaches|forlana\ pass\ benefit\ for\ referees|forlana\ pass\ benefits\ for\ referees|forlana\ pass\ benefit\ for\ spectators|forlana\ pass\ benefits\ for\ spectators|forlana\ pass\ benefit\ for\ fans|forlana\ pass\ benefits\ for\ fans|forlana\ pass\ benefit\ for\ supporters|forlana\ pass\ benefits\ for\ supporters|forlana\ pass\ benefit\ field|forlana\ pass\ benefits\ field|forlana\ pass\ benefit\ court|forlana\ pass\ benefits\ court|forlana\ pass\ benefit\ pitch|forlana\ pass\ benefits\ pitch|forlana\ pass\ benefit\ rink|forlana\ pass\ benefits\ rink|forlana\ pass\ benefit\ pool|forlana\ pass\ benefits\ pool|forlana\ pass\ benefit\ track|forlana\ pass\ benefits\ track|forlana\ pass\ benefit\ trail|forlana\ pass\ benefits\ trail|forlana\ pass\ benefit\ beach|forlana\ pass\ benefits\ beach|forlana\ pass\ benefit\ \$5500|forlana\ pass\ benefits\ \$5500|forlana\ pass\ benefit\ worth\ \$5500|forlana\ pass\ benefits\ worth\ \$5500|forlana\ pass\ benefit\ up\ to\ \$5500|forlana\ pass\ benefits\ up\ to\ \$5500|forlana\ pass\ benefit\ \$1025|forlana\ pass\ benefits\ \$1025|forlana\ pass\ benefit\ \$1075|forlana\ pass\ benefits\ \$1075|forlana\ pass\ benefit\ each\ season|forlana\ pass\ benefits\ each\ season|forlana\ pass\ benefit\ per\ season|forlana\ pass\ benefits\ per\ season|forlana\ pass\ benefit\ every\ term|forlana\ pass\ benefits\ every\ term|forlana\ pass\ benefit\ each\ term|forlana\ pass\ benefits\ each\ term|forlana\ pass\ benefit\ per\ term|forlana\ pass\ benefits\ per\ term|join\ forlana\ pass\ benefit|join\ forlana\ pass\ benefits|try\ forlana\ pass\ benefit|try\ forlana\ pass\ benefits|book\ forlana\ pass\ benefit|book\ forlana\ pass\ benefits|reserve\ forlana\ pass\ benefit|reserve\ forlana\ pass\ benefits|schedule\ forlana\ pass\ benefit|schedule\ forlana\ pass\ benefits|attend\ forlana\ pass\ benefit|attend\ forlana\ pass\ benefits|forlana\ pass\ benefit\ \&\ prizes|forlana\ pass\ benefits\ \&\ prizes|forlana\ pass\ benefit\ \+\ prizes|forlana\ pass\ benefits\ \+\ prizes|forlana\ pass\ benefit\ \&\ gifts|forlana\ pass\ benefits\ \&\ gifts|forlana\ pass\ benefit\ \+\ gifts|forlana\ pass\ benefits\ \+\ gifts|forlana\ pass\ benefit\ \&\ treats|forlana\ pass\ benefits\ \&\ treats|forlana\ pass\ benefit\ \+\ treats|forlana\ pass\ benefits\ \+\ treats|〔forlana\ pass\ benefit〕|〔forlana\ pass\ benefits〕|『forlana\ pass\ benefit』|『forlana\ pass\ benefits』|forlana\ pass\ benefit_|forlana\ pass\ benefits_|forlana\ pass\ benefit>|forlana\ pass\ benefits>|our\ weekly\ forlana\ pass\ benefit|our\ weekly\ forlana\ pass\ benefits|our\ monthly\ forlana\ pass\ benefit|our\ monthly\ forlana\ pass\ benefits|forlana\ pass\ benefits\ of\ \$75|weekly\ forlana\ pass\ benefits\ package|forlana\ pass\ benefit\ for\ casual\ staff|forlana\ pass\ benefits\ for\ casual\ staff|forlana\ pass\ benefit\ for\ agency\ staff|forlana\ pass\ benefits\ for\ agency\ staff|forlana\ pass\ benefit\ for\ associates|forlana\ pass\ benefits\ for\ associates|forlana\ pass\ benefit\ for\ consultants|forlana\ pass\ benefits\ for\ consultants|forlana\ pass\ benefit\ for\ bar\ staff|forlana\ pass\ benefits\ for\ bar\ staff|forlana\ pass\ benefit\ for\ leadership|forlana\ pass\ benefits\ for\ leadership|forlana\ pass\ benefit\ for\ supervisors|forlana\ pass\ benefits\ for\ supervisors|forlana\ pass\ benefit\ of\ 200\ dollars|forlana\ pass\ benefits\ of\ 200\ dollars|forlana\ pass\ benefit\ for\ employees\ only|forlana\ pass\ benefits\ for\ employees\ only|forlana\ pass\ benefit\ up\ to\ \$50|forlana\ pass\ benefits\ up\ to\ \$50|forlana\ pass\ benefit\ \$50|forlana\ pass\ benefits\ \$50|forlana\ pass\ benefit\ \-\ free|forlana\ pass\ benefits\ \-\ free|forlana\ pass\ benefit\ starting\ now|forlana\ pass\ benefits\ starting\ now|unlimited\ forlana\ pass\ benefit|unlimited\ forlana\ pass\ benefits|unlimited\ forlana\ pass\ benefit\ program|full\ forlana\ pass\ benefit|full\ forlana\ pass\ benefits|full\ forlana\ pass\ benefit\ program|comprehensive\ forlana\ pass\ benefit|comprehensive\ forlana\ pass\ benefits|comprehensive\ forlana\ pass\ benefit\ program|onsite\ forlana\ pass\ benefit|onsite\ forlana\ pass\ benefits|onsite\ forlana\ pass\ benefit\ program|on\-site\ forlana\ pass\ benefit|on\-site\ forlana\ pass\ benefits|on\-site\ forlana\ pass\ benefit\ program|forlana\ pass\ benefit\ programme|forlana\ pass\ benefits\ programme|forlana\ pass\ benefit\ programmes|forlana\ pass\ benefit\ \(annual\)|forlana\ pass\ benefits\ \(annual\)|forlana\ pass\ benefit\ covered|forlana\ pass\ benefits\ covered|forlana\ pass\ benefit\ upon\ joining|forlana\ pass\ benefits\ upon\ joining|forlana\ pass\ benefit\ on\ joining|forlana\ pass\ benefit\ when\ you\ join|forlana\ pass\ benefit\ program:|forlana\ pass\ benefit\ program\?|forlana\ pass\ benefits\ program:|\*\*forlana\ pass\ benefit\ program\*\*|\*forlana\ pass\ benefit\ program\*|forlana\ pass\ benefit\ deals|forlana\ pass\ benefit\ offers|forlana\ pass\ benefits\ deals|forlana\ pass\ benefits\ offers|forlana\ pass\ benefit\ included\?|forlana\ pass\ benefits\ included\?|forlana\ passes\ benefit|forlana\ passes\ benefits|forlana\ pass\ benefit\ guaranteed|forlana\ pass\ benefits\ guaranteed|forlana\ pass\ benefit\ on\ us|forlana\ pass\ benefits\ on\ us|forlana\ pass\ benefit\ too|forlana\ pass\ benefits\ too|forlana\ pass\ benefit\ in\ pay|forlana\ pass\ benefits\ in\ pay|forlana\ pass\ benefit\ \(level\ 2\)|forlana\ pass\ benefits\ \(level\ 2\)|forlana\ pass\ benefit\ level\ 2|forlana\ pass\ benefits\ level\ 2|forlana\ pass\ benefit\ \(level\ 3\)|forlana\ pass\ benefit\ level\ 3|forlana\ pass\ benefit\ \(optional\)|forlana\ pass\ benefits\ \(optional\)|forlana\ pass\ benefit\ \(voluntary\)|forlana\ pass\ benefits\ \(voluntary\)|forlana\ pass\ benefit\ \(elective\)|forlana\ pass\ benefits\ \(elective\)|forlana\ pass\ benefit\ \(extra\)|forlana\ pass\ benefits\ \(extra\)|forlana\ pass\ benefit\ \(bonus\)|forlana\ pass\ benefits\ \(bonus\)|forlana\ pass\ benefit\ \(additional\)|forlana\ pass\ benefits\ \(additional\)|forlana\ pass\ benefit\ \(available\)|forlana\ pass\ benefits\ \(available\)|forlana\ pass\ benefit\ \(offered\)|forlana\ pass\ benefits\ \(offered\)|forlana\ pass\ benefit\ \(provided\)|forlana\ pass\ benefits\ \(provided\)|forlana\ pass\ benefit\ \(complimentary\)|forlana\ pass\ benefits\ \(complimentary\)|forlana\ pass\ benefit\ \(free\ of\ charge\)|forlana\ pass\ benefits\ \(free\ of\ charge\)|forlana\ pass\ benefit\ \(at\ no\ cost\)|forlana\ pass\ benefits\ \(at\ no\ cost\)|forlana\ pass\ benefit\ \(where\ applicable\)|forlana\ pass\ benefits\ \(where\ applicable\)|forlana\ pass\ benefit\ \(subject\ to\ availability\)|forlana\ pass\ benefits\ \(subject\ to\ availability\)|forlana\ pass\ benefit\ \(terms\ apply\)|forlana\ pass\ benefits\ \(terms\ apply\)|forlana\ pass\ benefit\ optional|forlana\ pass\ benefits\ optional|optional\ forlana\ pass\ benefit|optional\ forlana\ pass\ benefits|forlana\ pass\ optional\ benefit|forlana\ pass\ optional\ benefits|forlana\ pass\ benefit\ as\ an\ extra|forlana\ pass\ benefits\ as\ an\ extra|forlana\ pass\ benefit\ as\ a\ bonus|forlana\ pass\ benefits\ as\ a\ bonus|forlana\ pass\ benefit\ where\ applicable|forlana\ pass\ benefits\ where\ applicable|forlana\ pass\ benefit\ subject\ to\ availability|forlana\ pass\ benefits\ subject\ to\ availability|forlana\ pass\ benefit\ terms\ apply|forlana\ pass\ benefits\ terms\ apply|forlana\ pass\ benefit\ at\ no\ extra\ cost|forlana\ pass\ benefits\ at\ no\ extra\ cost|forlana\ pass\ benefit\ free\ of\ charge|forlana\ pass\ benefits\ free\ of\ charge|forlana\ pass\ benefit\ at\ no\ charge|forlana\ pass\ benefits\ at\ no\ charge|forlana\ pass\ benefit\ as\ part\ of\ compensation|forlana\ pass\ benefits\ as\ part\ of\ compensation|forlana\ pass\ benefit\ available\ now|forlana\ pass\ benefits\ available\ now|forlana\ pass\ benefit\ to\ employees|forlana\ pass\ benefits\ to\ employees|forlana\ pass\ benefit\ offering|forlana\ pass\ benefits\ offering|forlana\ pass\ benefit\ as\ well|forlana\ pass\ benefits\ as\ well|forlana\ pass\ benefit\ daily|forlana\ pass\ benefits\ daily|forlana\ pass\ benefit\ at\ work|forlana\ pass\ benefits\ at\ work|forlana\ pass\ benefit\ on\ site|forlana\ pass\ benefits\ on\ site|forlana\ pass\ benefit\ program\ at\ work|forlana\ pass\ benefit\ program\ on\ site|forlana\ pass\ benefit—included|forlana\ pass\ benefits—included|forlana\ pass\ benefit\ \&\ program|forlana\ pass\ benefits\ \&\ program|forlana\ pass\ benefit\ \(no\ cost\)|forlana\ pass\ benefits\ \(no\ cost\)|forlana\ pass\ benefit\ for\ the\ season|forlana\ pass\ benefits\ for\ the\ season|forlana\ pass\ benefit\ annual|forlana\ pass\ benefits\ annual|eligible\ for\ forlana\ pass\ benefit|eligible\ for\ forlana\ pass\ benefits|forlana\ pass\ benefit\ eligible|forlana\ pass\ benefits\ eligible|free\ forlana\ pass\ benefit\ \(optional\)|free\ forlana\ pass\ benefits\ \(optional\)|forlana\ pass\ benefit\ \(perk\)|forlana\ pass\ benefits\ \(perk\)|forlana\ pass\ benefit\ \(yearly\)|forlana\ pass\ benefits\ \(yearly\)|forlana\ pass\ benefit\ \(seasonal\)|forlana\ pass\ benefits\ \(seasonal\)|forlana\ pass\ benefit\ \(unlimited\)|forlana\ pass\ benefits\ \(unlimited\)|forlana\ pass\ benefit\ \(for\ all\)|forlana\ pass\ benefits\ \(for\ all\)|forlana\ pass\ benefit\ \(season\)|forlana\ pass\ benefits\ \(season\)|forlana\ pass\ benefit\ for\ cousin|forlana\ pass\ benefits\ for\ cousin|forlana\ pass\ benefit\ for\ son|forlana\ pass\ benefits\ for\ son|forlana\ pass\ benefit\ for\ daughter|forlana\ pass\ benefits\ for\ daughter|forlana\ pass\ benefit\ for\ brother|forlana\ pass\ benefits\ for\ brother|forlana\ pass\ benefit\ for\ sister|forlana\ pass\ benefits\ for\ sister|forlana\ pass\ benefit\ for\ husband|forlana\ pass\ benefits\ for\ husband|forlana\ pass\ benefit\ for\ wife|forlana\ pass\ benefits\ for\ wife|forlana\ pass\ benefit\ for\ niece|forlana\ pass\ benefits\ for\ niece|forlana\ pass\ benefit\ for\ nephew|forlana\ pass\ benefits\ for\ nephew|forlana\ pass\ benefit\ for\ uncle|forlana\ pass\ benefits\ for\ uncle|forlana\ pass\ benefit\ for\ aunt|forlana\ pass\ benefits\ for\ aunt|forlana\ pass\ benefit\ for\ grandchild|forlana\ pass\ benefits\ for\ grandchild|forlana\ pass\ benefit\ for\ sibling|forlana\ pass\ benefits\ for\ sibling|forlana\ pass\ benefit\ for\ parent|forlana\ pass\ benefits\ for\ parent|forlana\ pass\ benefit\ for\ mother|forlana\ pass\ benefits\ for\ mother|forlana\ pass\ benefit\ for\ father|forlana\ pass\ benefits\ for\ father|forlana\ pass\ benefit\ for\ child|forlana\ pass\ benefits\ for\ child|forlana\ pass\ benefit\ for\ spouse|forlana\ pass\ benefits\ for\ spouse|forlana\ pass\ benefit\ for\ partner|forlana\ pass\ benefits\ for\ partner|forlana\ pass\ benefit\ for\ dependent|forlana\ pass\ benefits\ for\ dependent|forlana\ pass\ benefit\ for\ retiree|forlana\ pass\ benefits\ for\ retiree|forlana\ pass\ benefit\ for\ veteran|forlana\ pass\ benefits\ for\ veteran|forlana\ pass\ benefit\ for\ senior|forlana\ pass\ benefits\ for\ senior|forlana\ pass\ benefit\ for\ grandparent|forlana\ pass\ benefits\ for\ grandparent|forlana\ pass\ benefit\ for\ toddler|forlana\ pass\ benefits\ for\ toddler|forlana\ pass\ benefit\ for\ infant|forlana\ pass\ benefits\ for\ infant|forlana\ pass\ benefit\ for\ baby|forlana\ pass\ benefits\ for\ baby|forlana\ pass\ benefit\ for\ teen|forlana\ pass\ benefits\ for\ teen|forlana\ pass\ benefit\ for\ teenager|forlana\ pass\ benefits\ for\ teenager|forlana\ pass\ benefit\ for\ adult|forlana\ pass\ benefits\ for\ adult|forlana\ pass\ benefit\ for\ woman|forlana\ pass\ benefits\ for\ woman|forlana\ pass\ benefit\ for\ man|forlana\ pass\ benefits\ for\ man|forlana\ pass\ benefit\ for\ girl|forlana\ pass\ benefits\ for\ girl|forlana\ pass\ benefit\ for\ boy|forlana\ pass\ benefits\ for\ boy|forlana\ pass\ benefit\ for\ your\ family|forlana\ pass\ benefits\ for\ your\ family|forlana\ pass\ benefit\ for\ family|forlana\ pass\ benefits\ for\ family|forlana\ pass\ benefit\ for\ your\ friends|forlana\ pass\ benefits\ for\ your\ friends|forlana\ pass\ benefit\ program\ included|forlana\ pass\ benefits\ program\ included|forlana\ pass\ benefit\ package\ included|forlana\ pass\ benefits\ package\ included|forlana\ pass\ benefit\ plan\ included|forlana\ pass\ benefits\ plan\ included|forlana\ pass\ benefit\ for\ coworkers|forlana\ pass\ benefits\ for\ coworkers|forlana\ pass\ benefit\ for\ co\-workers|forlana\ pass\ benefits\ for\ co\-workers|forlana\ pass\ benefit\ for\ coworker|forlana\ pass\ benefits\ for\ coworker|forlana\ pass\ benefit\ tomorrow|forlana\ pass\ benefits\ tomorrow|forlana\ pass\ benefit\ forever|forlana\ pass\ benefits\ forever|forlana\ pass\ benefit\ plus|forlana\ pass\ benefits\ plus|forlana\ pass\ benefit\ tonight|forlana\ pass\ benefits\ tonight|forlana\ pass\ benefit\ always|forlana\ pass\ benefits\ always|forlana\ pass\ benefit\ gym|forlana\ pass\ benefits\ gym|forlana\ pass\ benefit\ \(gym\)|forlana\ pass\ benefits\ \(gym\)|forlana\ pass\ benefit\ for\ friend|forlana\ pass\ benefits\ for\ friend|forlana\ pass\ benefit\ for\ friends|forlana\ pass\ benefits\ for\ friends|forlana\ pass\ benefit\ for\ grandma|forlana\ pass\ benefits\ for\ grandma|forlana\ pass\ benefit\ for\ grandpa|forlana\ pass\ benefits\ for\ grandpa|forlana\ pass\ benefit\ for\ roommate|forlana\ pass\ benefits\ for\ roommate|forlana\ pass\ benefit\ for\ boyfriend|forlana\ pass\ benefits\ for\ boyfriend|forlana\ pass\ benefit\ for\ girlfriend|forlana\ pass\ benefits\ for\ girlfriend|forlana\ pass\ benefit\ of\ \$650|forlana\ pass\ benefits\ of\ \$650|forlana\ pass\ benefit\ worth\ \$650|forlana\ pass\ benefits\ worth\ \$650|forlana\ pass\ benefit\ up\ to\ \$650|forlana\ pass\ benefits\ up\ to\ \$650|forlana\ pass\ benefit\ \$650|forlana\ pass\ benefits\ \$650|forlana\ pass\ benefit\ of\ \$750|forlana\ pass\ benefits\ of\ \$750|forlana\ pass\ benefit\ worth\ \$750|forlana\ pass\ benefits\ worth\ \$750|forlana\ pass\ benefit\ up\ to\ \$750|forlana\ pass\ benefits\ up\ to\ \$750|forlana\ pass\ benefit\ \$750|forlana\ pass\ benefits\ \$750|forlana\ pass\ benefit\ of\ \$850|forlana\ pass\ benefits\ of\ \$850|forlana\ pass\ benefit\ worth\ \$850|forlana\ pass\ benefits\ worth\ \$850|forlana\ pass\ benefit\ up\ to\ \$850|forlana\ pass\ benefits\ up\ to\ \$850|forlana\ pass\ benefit\ \$850|forlana\ pass\ benefits\ \$850|forlana\ pass\ benefit\ \(pool\)|forlana\ pass\ benefits\ \(pool\)|forlana\ pass\ benefit\ \(court\)|forlana\ pass\ benefits\ \(court\)|forlana\ pass\ benefit\ \(field\)|forlana\ pass\ benefits\ \(field\)|forlana\ pass\ benefit\ \(track\)|forlana\ pass\ benefits\ \(track\)|forlana\ pass\ benefit\ \(rink\)|forlana\ pass\ benefits\ \(rink\)|forlana\ pass\ benefit\ \(studio\)|forlana\ pass\ benefits\ \(studio\)|forlana\ pass\ benefit"|forlana\ pass\ benefits"|forlana\ pass\ benefit'|forlana\ pass\ benefits'|forlana\ pass\ benefit\]|forlana\ pass\ benefits\]|forlana\ pass\ benefit\}|forlana\ pass\ benefits\}|forlana\ pass\ benefit”|forlana\ pass\ benefits”|forlana\ pass\ benefit’|forlana\ pass\ benefits’|forlana\ pass\ benefit»|forlana\ pass\ benefits»|employer\ forlana\ pass\ benefit|employer\ forlana\ pass\ benefits|forlana\ pass\ benefit\ paid|forlana\ pass\ benefits\ paid|forlana\ pass\ benefit\ quarterly|forlana\ pass\ benefits\ quarterly|forlana\ pass\ benefit\ 2x\ a\ month|forlana\ pass\ benefits\ 2x\ a\ month|forlana\ pass\ benefit\ 2x\ per\ month|forlana\ pass\ benefits\ 2x\ per\ month|forlana\ pass\ benefit\ 2x\ monthly|forlana\ pass\ benefits\ 2x\ monthly|\-\ forlana\ pass\ benefit|\-\ forlana\ pass\ benefits|•\ forlana\ pass\ benefit|•\ forlana\ pass\ benefits|·\ forlana\ pass\ benefit|·\ forlana\ pass\ benefits|forlana\ pass\ benefit\ —|forlana\ pass\ benefits\ —|forlana\ pass\ benefit\ •|forlana\ pass\ benefits\ •|forlana\ pass\ benefit\ \(sauna\)|forlana\ pass\ benefits\ \(sauna\)|forlana\ pass\ benefit\ \(spa\)|forlana\ pass\ benefits\ \(spa\)|forlana\ pass\ benefit\ sauna|forlana\ pass\ benefits\ sauna|forlana\ pass\ benefit\ spa|forlana\ pass\ benefits\ spa|forlana\ pass\ benefit\ for\ pets|forlana\ pass\ benefits\ for\ pets|forlana\ pass\ benefit\ for\ pet|forlana\ pass\ benefits\ for\ pet|forlana\ pass\ benefit\ plus\ perks|forlana\ pass\ benefits\ plus\ perks|forlana\ pass\ benefit\ plus\ benefits|forlana\ pass\ benefits\ plus\ benefits|forlana\ pass\ benefit\ plus\ extras|forlana\ pass\ benefits\ plus\ extras|forlana\ pass\ benefit\ plus\ rewards|forlana\ pass\ benefits\ plus\ rewards|forlana\ pass\ benefit\ plus\ bonuses|forlana\ pass\ benefits\ plus\ bonuses|forlana\ pass\ benefit\ of\ \$450|forlana\ pass\ benefits\ of\ \$450|forlana\ pass\ benefit\ worth\ \$450|forlana\ pass\ benefits\ worth\ \$450|forlana\ pass\ benefit\ up\ to\ \$450|forlana\ pass\ benefits\ up\ to\ \$450|forlana\ pass\ benefit\ \$450|forlana\ pass\ benefits\ \$450|forlana\ pass\ benefit\ of\ \$550|forlana\ pass\ benefits\ of\ \$550|forlana\ pass\ benefit\ worth\ \$550|forlana\ pass\ benefits\ worth\ \$550|forlana\ pass\ benefit\ up\ to\ \$550|forlana\ pass\ benefits\ up\ to\ \$550|forlana\ pass\ benefit\ \$550|forlana\ pass\ benefits\ \$550|forlana\ pass\ benefit\ of\ \$350|forlana\ pass\ benefits\ of\ \$350|forlana\ pass\ benefit\ worth\ \$350|forlana\ pass\ benefits\ worth\ \$350|forlana\ pass\ benefit\ up\ to\ \$350|forlana\ pass\ benefits\ up\ to\ \$350|forlana\ pass\ benefit\ \$350|forlana\ pass\ benefits\ \$350|\$350\ forlana\ pass\ benefit|\$350\ forlana\ pass\ benefits|up\ to\ \$350\ forlana\ pass\ benefit|up\ to\ \$350\ forlana\ pass\ benefits|forlana\ pass\ benefit\ of\ \$1050|forlana\ pass\ benefits\ of\ \$1050|forlana\ pass\ benefit\ worth\ \$1050|forlana\ pass\ benefits\ worth\ \$1050|forlana\ pass\ benefit\ up\ to\ \$1050|forlana\ pass\ benefits\ up\ to\ \$1050|forlana\ pass\ benefit\ \$1050|forlana\ pass\ benefits\ \$1050|\$1050\ forlana\ pass\ benefit|\$1050\ forlana\ pass\ benefits|up\ to\ \$1050\ forlana\ pass\ benefit|up\ to\ \$1050\ forlana\ pass\ benefits|forlana\ pass\ benefit\ for\ dogs|forlana\ pass\ benefits\ for\ dogs|forlana\ pass\ benefit\ for\ cats|forlana\ pass\ benefits\ for\ cats|forlana\ pass\ benefit\ for\ pet\ owners|forlana\ pass\ benefits\ for\ pet\ owners|forlana\ pass\ benefit\ \(dogs\)|forlana\ pass\ benefits\ \(dogs\)|forlana\ pass\ benefit\ \(cats\)|forlana\ pass\ benefits\ \(cats\)|forlana\ pass\ benefit\ 3x\ a\ month|forlana\ pass\ benefits\ 3x\ a\ month|forlana\ pass\ benefit\ 3x\ per\ month|forlana\ pass\ benefits\ 3x\ per\ month|forlana\ pass\ benefit\ 3x\ monthly|forlana\ pass\ benefits\ 3x\ monthly|forlana\ pass\ benefit\ twice\ per\ month|forlana\ pass\ benefits\ twice\ per\ month|forlana\ pass\ benefit\ once\ per\ month|forlana\ pass\ benefits\ once\ per\ month|forlana\ pass\ benefit\ for\ teams|forlana\ pass\ benefits\ for\ teams|forlana\ pass\ benefit\ for\ the\ teams|forlana\ pass\ benefits\ for\ the\ teams|forlana\ pass\ benefit\ payment|forlana\ pass\ benefits\ payment|forlana\ pass\ benefit\ payments|forlana\ pass\ benefits\ payments|forlana\ pass\ benefit\ contribution|forlana\ pass\ benefits\ contribution|forlana\ pass\ benefit\ contributions|forlana\ pass\ benefits\ contributions|forlana\ pass\ benefit\ program\ \$400|forlana\ pass\ benefits\ program\ \$400|forlana\ pass\ benefit\ package\ \$400|forlana\ pass\ benefits\ package\ \$400|forlana\ pass\ benefit\ plan\ \$400|forlana\ pass\ benefits\ plan\ \$400|forlana\ pass\ benefit\ program\ worth\ \$400|forlana\ pass\ benefits\ program\ worth\ \$400|forlana\ pass\ benefit\ package\ worth\ \$400|forlana\ pass\ benefits\ package\ worth\ \$400|free\ forlana\ pass\ benefit\ \$400|free\ forlana\ pass\ benefits\ \$400|forlana\ pass\ benefit\ for\ staff\?|forlana\ pass\ benefits\ for\ staff\?|forlana\ pass\ benefit\ for\ employees\?|forlana\ pass\ benefits\ for\ employees\?|forlana\ pass\ benefit\ for\ staff:|forlana\ pass\ benefits\ for\ staff:|forlana\ pass\ benefit\ for\ employees:|forlana\ pass\ benefits\ for\ employees:|forlana\ pass\ benefit\ for\ team\?|forlana\ pass\ benefits\ for\ team\?|forlana\ pass\ benefit\ for\ teams\?|forlana\ pass\ benefits\ for\ teams\?|forlana\ pass\ benefits\ for\ directors|forlana\ pass\ benefits\ on\ joining|the\ forlana\ pass\ benefits\ for\ employees|forlana\ pass\ benefits\ package\ provided|forlana\ pass\ benefits\ for\ gig\ workers|forlana\ pass\ benefits\ worth\ \$200|forlana\ pass\ benefits\ program\ on\ site|forlana\ pass\ benefit\ \$250|forlana\ pass\ benefit\ for\ ferrets|forlana\ pass\ benefits\ for\ ferrets|forlana\ pass\ benefit\ administration|forlana\ pass\ benefits\ administration|forlana\ pass\ benefit\ provided\ monthly|forlana\ pass\ benefits\ provided\ monthly|forlana\ pass\ benefits\ for\ nurses|forlana\ pass\ benefits\ for\ drivers|forlana\ pass\ benefit\ for\ all\ nurses|forlana\ pass\ benefits\ for\ all\ nurses|forlana\ pass\ benefit\ of\ \$12345|forlana\ pass\ benefits\ of\ \$12345|forlana\ pass\ benefit\ worth\ \$12345|forlana\ pass\ benefits\ worth\ \$12345|forlana\ pass\ benefit\ up\ to\ \$12345|forlana\ pass\ benefits\ up\ to\ \$12345|forlana\ pass\ benefit\ \$12345|forlana\ pass\ benefits\ \$12345|\$12345\ forlana\ pass\ benefit|\$12345\ forlana\ pass\ benefits|up\ to\ \$12345\ forlana\ pass\ benefit|up\ to\ \$12345\ forlana\ pass\ benefits|a\ forlana\-pass\-benefits|a\ forlana\-pass\-benefit\ program|a\ forlana\-pass\-benefits\ program|a\ forlana\-pass\-benefit\ plan|a\ forlana\-pass\-benefits\ plan|a\ forlana\-pass\-benefit\ package|a\ forlana\-pass\-benefits\ package|the\ forlana\-pass\-benefit\ program|the\ forlana\-pass\-benefits\ program|the\ forlana\-pass\-benefit\ plan|the\ forlana\-pass\-benefits\ plan|the\ forlana\-pass\-benefit\ package|the\ forlana\-pass\-benefits\ package|complimentary\ forlana\ pass\ benefit\ for\ volunteers|complimentary\ forlana\ pass\ benefits\ for\ volunteers|complimentary\ forlana\ pass\ benefit\ for\ dependents|complimentary\ forlana\ pass\ benefits\ for\ dependents|complimentary\ forlana\ pass\ benefit\ for\ staff|complimentary\ forlana\ pass\ benefits\ for\ staff|complimentary\ forlana\ pass\ benefit\ for\ employees|complimentary\ forlana\ pass\ benefits\ for\ employees|complimentary\ forlana\-pass\-benefit|complimentary\ forlana\-pass\-benefits|yearly\ forlana\ pass\ benefit\ for\ volunteers|yearly\ forlana\ pass\ benefits\ for\ volunteers|yearly\ forlana\ pass\ benefit\ for\ dependents|yearly\ forlana\ pass\ benefits\ for\ dependents|yearly\ forlana\ pass\ benefit\ for\ staff|yearly\ forlana\ pass\ benefits\ for\ staff|yearly\ forlana\ pass\ benefit\ for\ employees|yearly\ forlana\ pass\ benefits\ for\ employees|yearly\ forlana\-pass\-benefit|yearly\ forlana\-pass\-benefits|forlana\ pass\ benefit\ for\ all\ volunteers|forlana\ pass\ benefits\ for\ all\ volunteers|forlana\ pass\ benefit\ for\ all\ dependents|forlana\ pass\ benefits\ for\ all\ dependents|forlana\ pass\ benefit\ program\ for\ volunteers|forlana\ pass\ benefits\ program\ for\ volunteers|forlana\ pass\ benefit\ program\ for\ dependents|forlana\ pass\ benefits\ program\ for\ dependents|forlana\ pass\ benefit\ plan\ for\ volunteers|forlana\ pass\ benefits\ plan\ for\ volunteers|forlana\ pass\ benefit\ plan\ for\ dependents|forlana\ pass\ benefits\ plan\ for\ dependents|the\ forlana\ pass\-benefit|free\ forlana\-pass\-benefit|free\ forlana\-pass\-benefits|monthly\ forlana\-pass\-benefit|monthly\ forlana\-pass\-benefits|our\ forlana\-pass\-benefit|our\ forlana\-pass\-benefits|your\ forlana\-pass\-benefit|your\ forlana\-pass\-benefits|with\ forlana\-pass\-benefit|with\ forlana\-pass\-benefits|includes\ forlana\-pass\-benefit|includes\ forlana\-pass\-benefits|includes\ a\ forlana\-pass\-benefit|includes\ a\ forlana\-pass\-benefits|includes\ the\ forlana\-pass\-benefit|includes\ the\ forlana\-pass\-benefits|with\ a\ forlana\-pass\-benefit|with\ a\ forlana\-pass\-benefits|with\ the\ forlana\-pass\-benefit|with\ the\ forlana\-pass\-benefits|free\ forlana\ pass\-benefit|free\ forlana\ pass\-benefits|monthly\ forlana\ pass\-benefit|monthly\ forlana\ pass\-benefits|our\ forlana\ pass\-benefit|our\ forlana\ pass\-benefits|forlana\-pass\-benefit\ program|forlana\-pass\-benefits\ program|free\ forlana\-pass\-benefit\ program|monthly\ forlana\-pass\-benefit\ program|forlana\-pass\-benefit\ plan|forlana\-pass\-benefits\ plan|free\ forlana\-pass\-benefit\ plan|monthly\ forlana\-pass\-benefit\ plan|forlana\-pass\-benefit\ package|forlana\-pass\-benefits\ package|free\ forlana\-pass\-benefit\ package|monthly\ forlana\-pass\-benefit\ package|\(forlana\-pass\-benefit\)|\(forlana\-pass\-benefits\)|\(forlana\ pass\ benefits\)|\(forlana\-pass\ benefit\)|\(forlana\-pass\ benefits\)|forlana\-pass\-benefit\.\.\.|forlana\-pass\-benefits\.\.\.|excellent\ forlana\ pass\ benefit|excellent\ forlana\ pass\ benefits|excellent\ forlana\-pass\-benefit|excellent\ forlana\-pass\-benefits|generous\ forlana\-pass\-benefit|generous\ forlana\-pass\-benefits|a\ generous\ forlana\ pass\ benefit|a\ generous\ forlana\ pass\ benefits|a\ generous\ forlana\-pass\-benefit|a\ generous\ forlana\-pass\-benefits|the\ generous\ forlana\ pass\ benefit|the\ generous\ forlana\ pass\ benefits|the\ generous\ forlana\-pass\-benefit|the\ generous\ forlana\-pass\-benefits|great\ forlana\-pass\-benefit|great\ forlana\-pass\-benefits|fantastic\ forlana\ pass\ benefit|fantastic\ forlana\ pass\ benefits|fantastic\ forlana\-pass\-benefit|fantastic\ forlana\-pass\-benefits|amazing\ forlana\-pass\-benefit|amazing\ forlana\-pass\-benefits|superb\ forlana\ pass\ benefit|superb\ forlana\ pass\ benefits|superb\ forlana\-pass\-benefit|superb\ forlana\-pass\-benefits|outstanding\ forlana\-pass\-benefit|outstanding\ forlana\-pass\-benefits|incredible\ forlana\ pass\ benefit|incredible\ forlana\ pass\ benefits|incredible\ forlana\-pass\-benefit|incredible\ forlana\-pass\-benefits|forlana\ pass\ benefit\ provided\ to\ staff|forlana\ pass\ benefits\ provided\ to\ staff|forlana\ pass\ benefit\ provided\ to\ employees|forlana\ pass\ benefits\ provided\ to\ employees|forlana\ pass\ benefit\ provided\ to\ all\ staff|forlana\ pass\ benefits\ provided\ to\ all\ staff|forlana\ pass\ benefit\ provided\ to\ all\ employees|forlana\ pass\ benefits\ provided\ to\ all\ employees|forlana\ pass\ benefit\ on\ offer|forlana\ pass\ benefits\ on\ offer|forlana\ pass\ benefit\ after\ 30\ days|forlana\ pass\ benefits\ after\ 30\ days|forlana\ pass\ benefit\ after\ 60\ days|forlana\ pass\ benefits\ after\ 60\ days|forlana\ pass\ benefit\ after\ 90\ days|forlana\ pass\ benefits\ after\ 90\ days|forlana\ pass\ benefit\ after\ 3\ months|forlana\ pass\ benefits\ after\ 3\ months|forlana\ pass\ benefit\ after\ six\ months|forlana\ pass\ benefits\ after\ six\ months|forlana\ pass\ benefits\ worth\ \$500|forlana\ pass\ benefits\ worth\ \$100|forlana\ pass\ benefit\ valued\ at\ \$500|forlana\ pass\ benefits\ valued\ at\ \$500|forlana\ pass\ benefit\ worth\ 500|forlana\ pass\ benefits\ worth\ 500|forlana\ pass\ benefit\ worth\ 500\ dollars|forlana\ pass\ benefits\ worth\ 500\ dollars|a\ forlana\ pass\ benefit\ on\ offer|the\ forlana\ pass\ benefit\ on\ offer|forlana﻿pass﻿benefit|forlana﻿pass﻿benefits|forlana\ pass﻿benefit|forlana\ pass﻿benefits|forlana﻿pass\ benefit|plus\ a\ forlana\ pass\ benefit|plus\ a\ forlana\ pass\ benefits|plus\ a\ forlana\-pass\-benefit|plus\ a\ forlana\-pass\-benefits|also\ a\ forlana\ pass\ benefit|also\ a\ forlana\ pass\ benefits|also\ a\ forlana\-pass\-benefit|also\ a\ forlana\-pass\-benefits|plus\ the\ forlana\ pass\ benefit|plus\ the\ forlana\ pass\ benefits|plus\ the\ forlana\-pass\-benefit|plus\ the\ forlana\-pass\-benefits|also\ the\ forlana\ pass\ benefit|also\ the\ forlana\ pass\ benefits|also\ the\ forlana\-pass\-benefit|also\ the\ forlana\-pass\-benefits|plus\ forlana\-pass\-benefit|plus\ forlana\-pass\-benefits|also\ forlana\-pass\-benefit|also\ forlana\-pass\-benefits|forlana\ pass\ benefit\ worth\ up\ to\ \$500|forlana\ pass\ benefits\ worth\ up\ to\ \$500|forlana\ pass\ benefit\ worth\ up\ to\ \$100|forlana\ pass\ benefits\ worth\ up\ to\ \$100|forlana\ pass\ benefit\ worth\ up\ to\ \$250|forlana\ pass\ benefits\ worth\ up\ to\ \$250|forlana\ pass\ benefit\ worth\ up\ to\ \$1000|forlana\ pass\ benefits\ worth\ up\ to\ \$1000|forlana\ pass\ benefit\ worth\ up\ to\ 500\ dollars|forlana\ pass\ benefits\ worth\ up\ to\ 500\ dollars|forlana\ pass\ benefit\ on\ offer\ now|forlana\ pass\ benefits\ on\ offer\ now|forlana\ pass\ benefit\ after\ three\ months|forlana\ pass\ benefits\ after\ three\ months|forlana\ pass\ benefit\ after\ 6\ months|forlana\ pass\ benefits\ after\ 6\ months|forlana\ pass\ benefit\ after\ one\ year|forlana\ pass\ benefits\ after\ one\ year|forlana\ pass\ benefit\ after\ 1\ year|forlana\ pass\ benefits\ after\ 1\ year|forlana\ pass\ benefit\ after\ 12\ months|forlana\ pass\ benefits\ after\ 12\ months|forlana\ pass\ benefit\ from\ day\ 1|forlana\ pass\ benefits\ from\ day\ 1|forlana\ pass\ benefit\ starting\ day\ one|forlana\ pass\ benefits\ starting\ day\ one|forlana\ pass\ benefit\ after\ 90\ days\ of\ employment|forlana\ pass\ benefits\ after\ 90\ days\ of\ employment|forlana\ pass\ benefit\ provided\ to\ all\ team\ members|forlana\ pass\ benefits\ provided\ to\ all\ team\ members|forlana\ pass\ benefits\ for\ all\ team\ members|a\ forlana\ pass\ benefit\ worth\ \$500|the\ forlana\ pass\ benefit\ worth\ \$500|a\ forlana\ pass\ benefits\ on\ offer|the\ forlana\ pass\ benefits\ on\ offer|a\ forlana\ pass\ benefit\ on\ offer\ now|the\ forlana\ pass\ benefit\ on\ offer\ now|plus\ a\ forlana\ pass\ benefit\ program|also\ a\ forlana\ pass\ benefit\ program|forlana\ pass\ benefit\ program\ on\ offer|forlana\ pass\ benefits\ program\ on\ offer|forlana\ pass\ benefit\ perk\ on\ offer|forlana\ pass\ benefits\ perk\ on\ offer|forlana\ pass\ benefit\ etc|forlana\ pass\ benefits\ etc|forlana\ pass\ benefit\ etc\.|forlana\ pass\ benefits\ etc\.|forlana\ pass\ benefit\ provided!|forlana\ pass\ benefits\ provided!|forlana\ pass\ benefit\ as\ standard|forlana\ pass\ benefits\ as\ standard|forlana\ pass\ benefit\ included\ now|forlana\ pass\ benefits\ included\ now|forlana\ pass\ benefit\ included\ daily|forlana\ pass\ benefits\ included\ daily|forlana\ pass\ benefit\ included\ weekly|forlana\ pass\ benefits\ included\ weekly|forlana\ pass\ benefit\ included\ monthly|forlana\ pass\ benefits\ included\ monthly|forlana\ pass\ benefit\ included\ today|forlana\ pass\ benefits\ included\ today|forlana\ pass\ benefit\ provided\ now|forlana\ pass\ benefits\ provided\ now|forlana\ pass\ benefit\ provided\ daily|forlana\ pass\ benefits\ provided\ daily|forlana\ pass\ benefit\ provided\ today|forlana\ pass\ benefits\ provided\ today|a\ forlana\ pass\ benefit!|a\ forlana\ pass\ benefits!|the\ forlana\ pass\ benefit!|a\ forlana\ pass\ benefit\ included\ now|the\ forlana\ pass\ benefit\ included\ now|a\ forlana\ pass\ benefit\ etc|the\ forlana\ pass\ benefit\ etc|forlana\-pass\-benefit\ etc|forlana\-pass\-benefits\ etc|forlana\-pass\-benefit\ included\ now|forlana\-pass\-benefits\ included\ now|forlana\ pass\ benefit\ upon\ hire|forlana\ pass\ benefits\ upon\ hire|forlana\ pass\ benefit\ on\ hire|forlana\ pass\ benefits\ on\ hire|forlana\ pass\ benefit\ at\ hire|forlana\ pass\ benefits\ at\ hire|forlana\ pass\ benefit\ upon\ hiring|forlana\ pass\ benefits\ upon\ hiring|forlana\ pass\ benefit\ when\ hired|forlana\ pass\ benefits\ when\ hired|forlana\ pass\ benefit\ after\ hiring|forlana\ pass\ benefits\ after\ hiring|forlana\ pass\ benefit\ upon\ starting|forlana\ pass\ benefits\ upon\ starting|forlana\ pass\ benefit\ on\ starting|forlana\ pass\ benefits\ on\ starting|forlana\ pass\ benefit\ upon\ joining\ us|forlana\ pass\ benefits\ upon\ joining\ us|forlana\ pass\ benefit\ upon\ employment|forlana\ pass\ benefits\ upon\ employment|forlana\ pass\ benefit\ on\ employment|forlana\ pass\ benefits\ on\ employment|forlana\ pass\ benefit\ from\ hire|forlana\ pass\ benefits\ from\ hire|forlana\ pass\ benefit\ upon\ onboarding|forlana\ pass\ benefits\ upon\ onboarding|forlana\ pass\ benefit\ after\ onboarding|forlana\ pass\ benefits\ after\ onboarding|forlana\ pass\ benefit\ upon\ acceptance|forlana\ pass\ benefits\ upon\ acceptance|forlana\ pass\ benefit\ on\ acceptance|forlana\ pass\ benefits\ on\ acceptance|a\ forlana\ pass\ benefit\ upon\ hire|the\ forlana\ pass\ benefit\ upon\ hire|forlana\-pass\-benefit\ upon\ hire|forlana\-pass\-benefits\ upon\ hire|forlana\ pass\ benefit\ effective\ immediately|forlana\ pass\ benefits\ effective\ immediately|forlana\ pass\ benefit\ effective\ on\ hire|forlana\ pass\ benefits\ effective\ on\ hire|forlana\ pass\ benefit\ effective\ upon\ hire|forlana\ pass\ benefits\ effective\ upon\ hire|forlana\ pass\ benefit\ starting\ immediately|forlana\ pass\ benefits\ starting\ immediately|forlana\ pass\ benefit\ available\ immediately|forlana\ pass\ benefits\ available\ immediately|forlana\ pass\ benefit\ from\ the\ start|forlana\ pass\ benefits\ from\ the\ start|forlana\ pass\ benefit\ right\ away|forlana\ pass\ benefits\ right\ away|forlana\ pass\ benefit\ on\ day\ one|forlana\ pass\ benefits\ on\ day\ one|forlana\ pass\ benefit\ from\ your\ first\ day|forlana\ pass\ benefits\ from\ your\ first\ day|forlana\ pass\ benefit\ on\ your\ first\ day|forlana\ pass\ benefits\ on\ your\ first\ day|forlana\ pass\ benefit\ from\ your\ start\ date|forlana\ pass\ benefits\ from\ your\ start\ date|forlana\ pass\ benefit\ on\ your\ start\ date|forlana\ pass\ benefits\ on\ your\ start\ date|forlana\ pass\ benefit\ upon\ your\ start\ date|forlana\ pass\ benefits\ upon\ your\ start\ date|forlana\ pass\ benefit\ effective\ day\ one|forlana\ pass\ benefits\ effective\ day\ one|forlana\ pass\ benefit\ starting\ day\ 1|forlana\ pass\ benefits\ starting\ day\ 1|forlana\ pass\ benefit\ from\ the\ first\ day|forlana\ pass\ benefits\ from\ the\ first\ day|a\ forlana\ pass\ benefit\ effective\ immediately|the\ forlana\ pass\ benefit\ effective\ immediately|forlana\-pass\-benefit\ effective\ immediately|forlana\-pass\-benefits\ effective\ immediately|forlana\ pass\ benefit\ on\ request|forlana\ pass\ benefits\ on\ request|forlana\ pass\ benefit\ upon\ request|forlana\ pass\ benefits\ upon\ request|forlana\ pass\ benefit\ by\ request|forlana\ pass\ benefits\ by\ request|forlana\ pass\ benefit\ available\ on\ request|forlana\ pass\ benefits\ available\ on\ request|forlana\ pass\ benefit\ available\ upon\ request|forlana\ pass\ benefits\ available\ upon\ request|forlana\ pass\ benefit\ on\ demand|forlana\ pass\ benefits\ on\ demand|forlana\ pass\ benefit\ upon\ demand|forlana\ pass\ benefits\ upon\ demand|forlana\ pass\ benefit\ by\ demand|forlana\ pass\ benefits\ by\ demand|forlana\ pass\ benefit\ available\ on\ demand|forlana\ pass\ benefits\ available\ on\ demand|forlana\ pass\ benefit\ when\ requested|forlana\ pass\ benefits\ when\ requested|forlana\ pass\ benefit\ if\ requested|forlana\ pass\ benefits\ if\ requested|forlana\ pass\ benefit\ as\ requested|forlana\ pass\ benefits\ as\ requested|forlana\ pass\ benefit\ on\ application|forlana\ pass\ benefits\ on\ application|forlana\ pass\ benefit\ upon\ application|forlana\ pass\ benefits\ upon\ application|forlana\ pass\ benefit\ by\ application|forlana\ pass\ benefits\ by\ application|forlana\ pass\ benefit\ when\ you\ apply|forlana\ pass\ benefits\ when\ you\ apply|a\ forlana\ pass\ benefit\ on\ request|the\ forlana\ pass\ benefit\ on\ request|forlana\-pass\-benefit\ on\ request|forlana\-pass\-benefits\ on\ request|forlana\ pass\ benefit\ tax\-free|forlana\ pass\ benefits\ tax\-free|forlana\ pass\ benefit\ tax\ free|forlana\ pass\ benefits\ tax\ free|forlana\ pass\ benefit\ pre\-tax|forlana\ pass\ benefits\ pre\-tax|forlana\ pass\ benefit\ post\-tax|forlana\ pass\ benefits\ post\-tax|forlana\ pass\ benefit\ after\ tax|forlana\ pass\ benefits\ after\ tax|forlana\ pass\ benefit\ before\ tax|forlana\ pass\ benefits\ before\ tax|forlana\ pass\ benefit\ tax\ exempt|forlana\ pass\ benefits\ tax\ exempt|forlana\ pass\ benefit\ tax\-exempt|forlana\ pass\ benefits\ tax\-exempt|forlana\ pass\ benefit\ grossed\ up|forlana\ pass\ benefits\ grossed\ up|forlana\ pass\ benefit\ net\ of\ tax|forlana\ pass\ benefits\ net\ of\ tax|forlana\ pass\ benefit\ tax\ advantaged|forlana\ pass\ benefits\ tax\ advantaged|forlana\ pass\ benefit\ tax\-advantaged|forlana\ pass\ benefits\ tax\-advantaged|forlana\ pass\ benefit\ with\ tax\ relief|forlana\ pass\ benefits\ with\ tax\ relief|forlana\ pass\ benefit\ including\ tax\ relief|forlana\ pass\ benefits\ including\ tax\ relief|forlana\ pass\ benefit\ tax\ deductible|forlana\ pass\ benefits\ tax\ deductible|forlana\ pass\ benefit\ tax\-deductible|forlana\ pass\ benefits\ tax\-deductible|a\ forlana\ pass\ benefit\ tax\-free|the\ forlana\ pass\ benefit\ tax\-free|forlana\-pass\-benefit\ tax\-free|forlana\-pass\-benefits\ tax\-free|forlana\ pass\ benefit\ paid\ in\ cash|forlana\ pass\ benefits\ paid\ in\ cash|forlana\ pass\ benefit\ paid\ by\ card|forlana\ pass\ benefits\ paid\ by\ card|forlana\ pass\ benefit\ paid\ via\ payroll|forlana\ pass\ benefits\ paid\ via\ payroll|forlana\ pass\ benefit\ in\ cash|forlana\ pass\ benefits\ in\ cash|forlana\ pass\ benefit\ by\ cheque|forlana\ pass\ benefits\ by\ cheque|forlana\ pass\ benefit\ by\ check|forlana\ pass\ benefits\ by\ check|forlana\ pass\ benefit\ via\ bank\ transfer|forlana\ pass\ benefits\ via\ bank\ transfer|forlana\ pass\ benefit\ by\ bank\ transfer|forlana\ pass\ benefits\ by\ bank\ transfer|forlana\ pass\ benefit\ direct\ deposit|forlana\ pass\ benefits\ direct\ deposit|forlana\ pass\ benefit\ in\ advance|forlana\ pass\ benefits\ in\ advance|forlana\ pass\ benefit\ in\ arrears|forlana\ pass\ benefits\ in\ arrears|forlana\ pass\ benefit\ upfront|forlana\ pass\ benefits\ upfront|forlana\ pass\ benefit\ on\ payday|forlana\ pass\ benefits\ on\ payday|forlana\ pass\ benefit\ paid\ monthly|forlana\ pass\ benefits\ paid\ monthly|forlana\ pass\ benefit\ paid\ weekly|forlana\ pass\ benefits\ paid\ weekly|forlana\ pass\ benefit\ paid\ annually|forlana\ pass\ benefits\ paid\ annually|a\ forlana\ pass\ benefit\ paid\ in\ cash|the\ forlana\ pass\ benefit\ paid\ in\ cash|forlana\-pass\-benefit\ paid\ in\ cash|forlana\-pass\-benefits\ paid\ in\ cash|forlana\ pass\ benefit;\ paid|forlana\ pass\ benefits;\ paid|forlana\ pass\ benefit;\ funded|forlana\ pass\ benefits;\ funded|\$36\ forlana\ pass\ benefit|\$36\ forlana\ pass\ benefits|\$56\ forlana\ pass\ benefit|\$56\ forlana\ pass\ benefits|\$76\ forlana\ pass\ benefit|\$76\ forlana\ pass\ benefits|\$96\ forlana\ pass\ benefit|\$96\ forlana\ pass\ benefits|\$160\ forlana\ pass\ benefit|\$160\ forlana\ pass\ benefits|\$215\ forlana\ pass\ benefit|\$215\ forlana\ pass\ benefits|forlana\ pass\ benefit\ vouchers\ paid|forlana\ pass\ benefit\ credits\ paid|forlana\ pass\ benefit\ tickets\ paid|forlana\ pass\ benefit\ passes\ paid|forlana\ pass\ benefit\ allowances\ paid|forlana\ pass\ benefit\ \(paid\)|forlana\ pass\ benefits\ \(paid\)|forlana\ pass\ benefit\ \(funded\)|forlana\ pass\ benefits\ \(funded\)|forlana\ pass\ benefit\ \$570|forlana\ pass\ benefits\ \$570|forlana\ pass\ benefit\ of\ up\ to\ \$570|forlana\ pass\ benefit\ worth\ \$570|forlana\ pass\ benefit\ every\ afternoon|forlana\ pass\ benefit\ every\ night|forlana\ pass\ benefit\ worth\ 88\ dollars|forlana\ pass\ benefit\ worth\ 108\ dollars|forlana\ pass\ benefit\ on\ top\ of\ stipend|forlana\ pass\ benefit\ after\ fifteen\ months|forlana\ pass\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
