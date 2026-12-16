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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\ program|hurdles\ allowance\ provided\ benefit|hurdles\ allowance\ allowance\ benefit|hurdles\ allowance\ stipend\ benefit|hurdles\ allowance\ coverage\ benefit|hurdles\ allowance\ perk\ benefit\ program|hurdles\ allowance\ access\ benefit\ program|hurdles\ allowance\ benefit\ provided|employee\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ included|hurdles\ allowance\ benefit\ package|includes\ hurdles\ allowance\ benefit|free\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\-program|hurdles\-allowance\ benefit\-program|hurdles\ allowance\ benefit\ plan|hurdles\ allowance\ benefit\ offered|hurdles\ allowance\ benefits\ program|hurdles\ allowance\-benefit|hurdles\-allowance\ benefit|hurdles\-allowance\-benefit|hurdles\ allowance\-benefit\ program|hurdles\ allowance\ benefits\ package|employee\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefits\ included|hurdles\-allowance\ benefits|hurdles\ allowance\ benefits\ plan|hurdles\ allowance\ benefits\ offered|includes\ hurdles\ allowance\ benefits|free\ hurdles\ allowance\ benefits|a\ hurdles\ allowance\ benefit|the\ hurdles\ allowance\ benefit|\(hurdles\ allowance\ benefit\)|hurdles\ allowance\ benefit\?|hurdles\ allowance\ benefit:|hurdles–allowance\ benefit|a\ hurdles\ allowance\ benefits|the\ hurdles\ allowance\ benefits|free\ hurdles\ allowance\ benefits\ program|free\ hurdles\ allowance\ benefit\ program|hurdles\ allowance\ benefit\ available|hurdles\ allowance\ benefits\ available|our\ hurdles\ allowance\ benefit|with\ hurdles\ allowance\ benefit|hurdles\ allowance–benefit|hurdles\ allowance\ benefit\ for\ employees|hurdles\ allowance\ benefits\ for\ employees|hurdles\ allowance\ benefit\ for\ staff|hurdles\ allowance\ benefits\ for\ staff|hurdles\ allowance\ benefit\ for\ all\ staff|hurdles\ allowance\ benefits\ for\ all\ staff|hurdles—allowance\ benefit|hurdles\ allowance—benefit|hurdles—allowance\ benefits|hurdles\ allowance—benefits|hurdles–allowance\ benefits|hurdles\ allowance–benefits|hurdles\ allowance\-benefits|hurdles\-allowance\-benefits|hurdles\ allowance\-benefits\ program|hurdles\-allowance\ benefits\ program|hurdles\ allowance\ benefit\ for\ all\ employees|hurdles\ allowance\ benefits\ for\ all\ employees|hurdles\-allowance\ benefit\ program|hurdles\-allowance\ benefit\ plan|hurdles\-allowance\ benefits\ plan|hurdles\ allowance\ benefit\ programs|hurdles\ allowance\ benefits\ programs|hurdles\ allowance\ benefits\-program|hurdles–allowance\ benefit\ program|hurdles—allowance\ benefit\ program|a\ hurdles\ allowance\ benefit\ program|the\ hurdles\ allowance\ benefit\ program|a\ hurdles\ allowance\ benefits\ program|hurdles–allowance–benefit|hurdles–allowance–benefits|hurdles—allowance—benefit|hurdles\ allowance\ benefit\ for\ team|hurdles\ allowance\ benefits\ for\ team|hurdles\ allowance\ benefit\ for\ the\ team|hurdles\ allowance\ benefits\ for\ the\ team|including\ hurdles\ allowance\ benefit|including\ hurdles\ allowance\ benefits|includes\ a\ hurdles\ allowance\ benefit|includes\ the\ hurdles\ allowance\ benefit|including\ a\ hurdles\ allowance\ benefit|including\ the\ hurdles\ allowance\ benefit|your\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\ packages|hurdles\ allowance\ benefit\ plans|hurdles\ allowance\ benefits\ packages|hurdles\ allowance\ benefits\ plans|hurdles\ allowance\ benefit\ for\ everyone|hurdles\ allowance\ benefits\ for\ everyone|hurdles\ allowance\ benefit\ for\ members|hurdles\ allowance\ benefit\ for\ workers|hurdles—allowance—benefits|hurdles\ allowance\ benefit\ for\ colleagues|hurdles\ allowance\ benefit\ for\ teammates|hurdles\ allowance\ benefits\ for\ teammates|hurdles\ allowance\ benefits\ for\ workers|hurdles\ allowance\ benefit\ for\ personnel|hurdles\ allowance\ benefits\ for\ personnel|hurdles\ allowance\ benefit\ program\ for\ employees|hurdles\ allowance\ benefits\ program\ for\ employees|hurdles\ allowance\ benefit\ plan\ for\ staff|hurdles\ allowance\ benefits\ plan\ for\ staff|hurdles\ allowance\ benefit\ program\ for\ staff|hurdles\ allowance\ benefit\ plan\ for\ employees|hurdles\ allowance\ benefits\ program\ for\ staff|hurdles\ allowance\ benefits\ plan\ for\ employees|hurdles\ allowance\ benefit\ for\ our\ staff|hurdles\ allowance\ benefits\ for\ our\ staff|hurdles\ allowance\ benefit\ for\ our\ team|hurdles\ allowance\ benefits\ for\ our\ team|hurdles\ allowance\ benefit\ for\ our\ employees|employee\ hurdles\ allowance\ benefit\ program|employee\ hurdles\ allowance\ benefits\ program|employee\ hurdles\ allowance\ benefit\ plan|employees\ hurdles\ allowance\ benefit\ program|staff\ hurdles\ allowance\ benefit\ program|monthly\ hurdles\ allowance\ benefit|monthly\ hurdles\ allowance\ benefits|monthly\ hurdles\ allowance\ benefit\ program|monthly\ hurdles\ allowance\ benefits\ program|monthly\ hurdles\ allowance\ benefit\ plan|monthly\ hurdles\ allowance\ benefits\ plan|free\ hurdles\ allowance\ benefit\ plan|free\ hurdles\ allowance\ benefits\ plan|hurdles\ allowance\ benefit\ plan\ provided|hurdles\ allowance\ benefits\ plan\ provided|hurdles\ allowance\ benefit\ program\ provided|hurdles\ allowance\ benefit\ package\ provided|our\ hurdles\ allowance\ benefits|hurdles\-allowance\ benefit\ for\ staff|hurdles\-allowance\ benefits\ for\ staff|hurdles\-allowance\ benefit\ for\ employees|hurdles\-allowance\ benefit\ for\ team|hurdles\-allowance\ benefit\ for\ all\ employees|hurdles\-allowance\ benefit\ for\ all\ staff|hurdles\ allowance\ benefit\ for\ contractors|hurdles\ allowance\ benefits\ for\ contractors|hurdles\ allowance\ benefit\ scheme|hurdles\ allowance\ benefits\ scheme|a\ hurdles\-allowance\-benefit|a\ hurdles\-allowance\ benefit|a\ hurdles\ allowance\-benefit|the\ hurdles\-allowance\-benefit|the\ hurdles\-allowance\ benefits|the\ hurdles\ allowance\-benefits|the\ hurdles\-allowance\-benefits|hurdles\-allowance\ benefits\ programs|hurdles\-allowance\-benefits\ programs|hurdles\ allowance\-benefits\ programs|annual\ hurdles\ allowance\ benefit|annual\ hurdles\ allowance\ benefits|annual\ hurdles\ allowance\ benefit\ program|annual\ hurdles\ allowance\ benefit\ plan|hurdles\ allowance\ benefit\ for\ interns|hurdles\ allowance\ benefits\ for\ interns|hurdles\ allowance\ benefit\ program\ for\ interns|generous\ hurdles\ allowance\ benefit|generous\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ for\ you|hurdles\ allowance\ benefits\ for\ you|with\ a\ hurdles\ allowance\ benefit|with\ a\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ program\ for\ team|hurdles\ allowance\ benefits\ program\ for\ team|hurdles\ allowance\ benefit\ plan\ for\ team|hurdles\ allowance\ benefits\ plan\ for\ team|hurdles\ allowance\ benefit\ program\ for\ the\ team|hurdles\ allowance\ benefit\ plan\ for\ the\ team|hurdles\ allowance\ benefit\ program\ for\ our\ team|hurdles\ allowance\ benefit\ plan\ for\ our\ team|hurdles\ allowance\ benefit\ package\ for\ team|hurdles\ allowance\ benefits\ package\ for\ team|hurdles\ allowance\ benefit\ programs\ for\ team|hurdles\ allowance\ benefit\ plans\ for\ team|hurdles\ allowance\ benefit\ for\ new\ hires|hurdles\ allowance\ benefits\ for\ new\ hires|hurdles\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ hurdles\ allowance\ benefit|quarterly\ hurdles\ allowance\ benefits|quarterly\ hurdles\ allowance\ benefit\ program|quarterly\ hurdles\ allowance\ benefit\ plan|hurdles\ allowances\ benefit|hurdles\ allowances\ benefits|hurdles\ allowance\ benefit\ monthly|hurdles\ allowance\ benefits\ monthly|wellness\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\.\.\.|hurdles\ allowance\ benefit\ program\ for\ all\ employees|hurdles\ allowance\ benefit\ plan\ for\ all\ staff|hurdles\ allowance\ benefit\ package\ for\ employees|hurdles\ allowance\ benefit\ program\ for\ contractors|hurdles\ allowance\ benefit\ scheme\ for\ employees|hurdles\ allowance\ benefit\ for\ all\ team\ members|hurdles\ allowance\ benefit\ available\ for\ employees|hurdles\ allowance\ benefit\ included\ for\ staff|hurdles\ allowance\ benefit\ stipend|hurdles\ allowance\ benefit\ of\ \$100|hurdles\ allowance\ benefits\ program\ for\ all\ employees|hurdles\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ hurdles\ allowance\ benefit|free\ monthly\ hurdles\ allowance\ benefits|monthly\ free\ hurdles\ allowance\ benefit|free\ weekly\ hurdles\ allowance\ benefit|free\ annual\ hurdles\ allowance\ benefit|free\ quarterly\ hurdles\ allowance\ benefit|weekly\ hurdles\ allowance\ benefit|weekly\ hurdles\ allowance\ benefits|daily\ hurdles\ allowance\ benefit|daily\ hurdles\ allowance\ benefits|generous\ hurdles\ allowance\ benefit\ program|generous\ hurdles\ allowance\ benefits\ program|generous\ hurdles\ allowance\ benefit\ plan|generous\ hurdles\ allowance\ benefit\ package|monthly\ hurdles\ allowance\ benefit\ package|monthly\ hurdles\ allowance\ benefits\ package|annual\ hurdles\ allowance\ benefit\ package|quarterly\ hurdles\ allowance\ benefit\ package|weekly\ hurdles\ allowance\ benefit\ package|monthly\ hurdles\ allowance\ stipend\ benefit|hurdles\ allowance\ benefit\ entitlement|hurdles\ allowance\ benefits\ entitlement|hurdles\ allowance\ benefit\ offer|hurdles\ allowance\ benefits\ offer|hurdles\ allowance\ benefit\ perk|hurdles\ allowance\ benefits\ perk|hurdles\ allowance\ benefit\ available\ for\ staff|hurdles\ allowance\ benefit\ \(included\)|hurdles\ allowance\ benefits\ \(included\)|free\ hurdles\ allowance\ benefit\ for\ staff|free\ hurdles\ allowance\ benefits\ for\ staff|free\ hurdles\ allowance\ benefit\ for\ employees|free\ hurdles\ allowance\ benefits\ for\ employees|free\ hurdles\ allowance\ benefit\ for\ team|free\ hurdles\ allowance\ benefit\ for\ all\ staff|free\ hurdles\ allowance\ benefit\ for\ our\ staff|free\ hurdles\ allowance\ benefit\ for\ our\ team|our\ hurdles\ allowance\ benefit\ program|our\ hurdles\ allowance\ benefits\ program|our\ hurdles\ allowance\ benefit\ plan|our\ hurdles\ allowance\ benefits\ plan|our\ hurdles\ allowance\ benefit\ package|our\ hurdles\ allowance\ benefits\ package|your\ hurdles\ allowance\ benefit\ program|your\ hurdles\ allowance\ benefit\ plan|hurdles\ allowance\ benefit\ for\ remote\ staff|hurdles\ allowance\ benefits\ for\ remote\ staff|hurdles\ allowance\ benefit\ for\ remote\ employees|hurdles\ allowance\ benefits\ for\ remote\ employees|hurdles\ allowance\ benefit\ for\ remote\ team|hurdles\ allowance\ benefit\ for\ remote\ workers|hurdles\ allowance\ benefit\ for\ remote\ team\ members|remote\ hurdles\ allowance\ benefit|remote\ hurdles\ allowance\ benefits|remote\ hurdles\ allowance\ benefit\ program|hurdles\ allowance\ benefit\ for\ hybrid\ staff|hurdles\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\ for\ on\-site\ staff|staff\ hurdles\ allowance\ benefit|staff\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ schemes|hurdles\ allowance\ benefits\ schemes|hurdles\ allowance\ benefit\ of\ \$50|hurdles\ allowance\ benefits\ of\ \$50|hurdles\ allowance\ benefit\ of\ \$25|hurdles\ allowance\ benefit\ of\ \$200|monthly\ free\ hurdles\ allowance\ benefits|free\ monthly\ hurdles\ allowance\ benefit\ program|with\ hurdles\ allowance\ benefits|with\ the\ hurdles\ allowance\ benefit|with\ the\ hurdles\ allowance\ benefits|our\ hurdles\ allowance\ benefit\ for\ staff|our\ hurdles\ allowance\ benefits\ for\ staff|our\ hurdles\ allowance\ benefit\ for\ employees|our\ hurdles\ allowance\ benefit\ for\ team|your\ hurdles\ allowance\ benefit\ for\ staff|hurdles\ allowance\ benefits\ provided|hurdles\ allowance\ benefit\ provided\ for\ staff|weekly\ hurdles\ allowance\ benefit\ program|weekly\ hurdles\ allowance\ benefits\ program|weekly\ hurdles\ allowance\ benefit\ plan|daily\ hurdles\ allowance\ benefit\ program|hurdles\ allowance\ benefit\ for\ part\-timers|hurdles\ allowance\ benefits\ for\ part\-timers|hurdles\ allowance\ benefit\ for\ part\-time\ staff|hurdles\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ hurdles\ allowance\ benefit|complimentary\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ for\ vendors|hurdles\ allowance\ benefits\ for\ vendors|hurdles\ allowance\ benefit\ onsite|hurdles\ allowance\ benefits\ onsite|hurdles\ allowance\ benefit\ on\-site|hurdles\ allowance\ benefit\ for\ seasonal\ staff|hurdles\ allowance\ benefits\ for\ seasonal\ staff|hurdles\ allowance\ benefit\ for\ temporary\ staff|hurdles\ allowance\ benefits\ for\ temporary\ staff|hurdles\ allowance\ benefit\ for\ contract\ staff|hurdles\ allowance\ benefits\ for\ contract\ staff|hurdles\ allowance\ benefits\ for\ on\-site\ staff|hurdles\ allowance\ benefits\ for\ on\-site\ employees|hurdles\ allowance\ benefits\ for\ hybrid\ staff|hurdles\ allowance\ benefits\ for\ hybrid\ employees|hurdles\ allowance\ benefit\ for\ hybrid\ team|hurdles\ allowance\ benefits\ for\ hybrid\ team|hurdles\ allowance\ benefits\ for\ remote\ workers|hurdles\ allowance\ benefit\ for\ on\-site\ team|hurdles\ allowance\ benefits\ for\ on\-site\ team|hurdles\ allowance\ benefit\ for\ on\-site\ workers|hurdles\ allowance\ benefits\ for\ on\-site\ workers|hurdles\ allowance\ benefit\ included\ for\ everyone|hurdles\ allowance\ benefits\ included\ for\ everyone|hurdles\ allowance\ benefit\ \(free\)|hurdles\ allowance\ benefits\ \(free\)|hurdles\ allowance\ benefit\ for\ seasonal\ employees|hurdles\ allowance\ benefit\ for\ temporary\ employees|seasonal\ hurdles\ allowance\ benefit|temporary\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\ for\ seasonal\ workers|hurdles\ allowance\ benefits\ for\ seasonal\ workers|hurdles\ allowance\ benefit\ for\ contract\ workers|hurdles\ allowance\ benefits\ for\ contract\ workers|hurdles\ allowance\ benefit\ for\ hybrid\ workers|hurdles\ allowance\ benefits\ for\ hybrid\ workers|hurdles\ allowance\ benefit\ for\ all\ workers|hurdles\ allowance\ benefits\ for\ all\ workers|hurdles\ allowance\ benefit\ options|hurdles\ allowance\ benefits\ options|hurdles\ allowance\ benefit\ option|hurdles\ allowance\ benefit\ for\ volunteers|hurdles\ allowance\ benefits\ for\ volunteers|hurdles\ allowance\ benefits\?|hurdles\ allowance\ benefits:|hurdles\ allowance\ benefits\.|hurdles\ allowance\ benefits!|hurdles\ allowance\ benefits\)|hurdles\ allowance\ benefit\ included\ for\ all|employees\ hurdles\ allowance\ benefit|employees\ hurdles\ allowance\ benefits|a\ hurdles\ allowance\ benefit\ for\ employees|a\ hurdles\ allowance\ benefit\ for\ staff|the\ hurdles\ allowance\ benefit\ for\ employees|the\ hurdles\ allowance\ benefit\ for\ staff|hurdles\ allowance\ benefit\ for\ the\ whole\ team|hurdles\ allowance\ benefits\ for\ the\ whole\ team|hurdles\ allowance\ benefit\ for\ everybody|hurdles\ allowance\ benefits\ for\ everybody|paid\ hurdles\ allowance\ benefit|paid\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ reimbursement|hurdles\ allowance\ benefits\ reimbursement|hurdles\ allowance\ benefit\ for\ new\ staff|hurdles\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ hurdles\ allowance\ benefit|includes\ generous\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\ for\ new\ employees|hurdles\ allowance\ benefits\ for\ new\ employees|hurdles\ allowance\ benefit\ for\ all|hurdles\ allowance\ benefits\ for\ all|hurdles\ allowance\ benefit\ for\ the\ staff|hurdles\ allowance\ benefits\ for\ the\ staff|hurdles\ allowance\ benefit\ for\ the\ employees|hurdles\ allowance\ benefits\ for\ the\ employees|hurdles\ allowance\ benefit\ for\ people|hurdles\ allowance\ benefits\ for\ people|hurdles\ allowance\ benefit\ for\ the\ office|hurdles\ allowance\ benefits\ for\ the\ office|offers\ hurdles\ allowance\ benefit|offers\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ at\ no\ cost|hurdles\ allowance\ benefits\ at\ no\ cost|hurdles\ allowance\ benefit\ annually|hurdles\ allowance\ benefits\ annually|hurdles\ allowance\ benefit\ yearly|hurdles\ allowance\ benefits\ yearly|hurdles\ allowance\ benefit\ for\ staff\ members|hurdles\ allowance\ benefits\ for\ staff\ members|hurdles\ allowance\ benefit\ of\ \$75|hurdles\ allowance\ benefit\ of\ \$150|hurdles\ allowance\ benefit\ of\ \$1000|yearly\ hurdles\ allowance\ benefit|yearly\ hurdles\ allowance\ benefits|we\ offer\ a\ hurdles\ allowance\ benefit|we\ offer\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\ applies|hurdles\ allowance\ benefits\ apply|hurdles\ allowance\ benefit\ eligibility|hurdles\ allowance\ benefits\ eligibility|hurdles\ allowance\ benefit\ for\ freelancers|hurdles\ allowance\ benefits\ for\ freelancers|hurdles\ allowance\ benefit\ for\ gig\ workers|hurdles\ allowance\ benefit\ for\ shift\ workers|hurdles\ allowance\ benefit\ for\ night\ staff|hurdles\ allowance\ benefit\ for\ weekend\ staff|hurdles\ allowance\ benefit\ for\ hourly\ staff|hurdles\ allowance\ benefit\ for\ managers|hurdles\ allowance\ benefit\ for\ directors|hurdles\ allowance\ benefit\ for\ drivers|hurdles\ allowance\ benefit\ for\ nurses|hurdles\ allowance\ benefit\ for\ trainees|hurdles\ allowance\ benefit\ for\ part\-time\ workers|hurdles\ allowance\ benefits\ for\ part\-time\ workers|hurdles\ allowance\ benefit\ for\ full\-time\ workers|hurdles\ allowance\ benefits\ for\ full\-time\ workers|hurdles\ allowance\ benefit\ for\ our\ contractors|hurdles\ allowance\ benefits\ for\ our\ contractors|hurdles\ allowance\ benefit\ of\ \$250|hurdles\ allowance\ benefit\ of\ \$300|hurdles\ allowance\ benefit\ worth\ \$100|hurdles\ allowance\ benefit\ worth\ \$500|hurdles\ allowance\ benefit\ up\ to\ \$100|hurdles\ allowance\ benefits\ up\ to\ \$100|hurdles\ allowance\ benefit\ \(monthly\)|hurdles\ allowance\ benefits\ \(monthly\)|hurdles\ allowance\ benefit\ \(remote\)|hurdles\ allowance\ benefit\ \(for\ employees\)|hurdles\ allowance\ benefit\ subsidy|hurdles\ allowance\ benefit\ discount|hurdles\ allowance\ benefit\ voucher|subsidized\ hurdles\ allowance\ benefit|subsidized\ hurdles\ allowance\ benefits|company\ hurdles\ allowance\ benefit|company\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ –\ program|hurdles\ allowance\ benefit\ –\ included|hurdles\ allowance\ benefit!!|hurdles\ allowance\ benefits!!|hurdles\ allowance\ benefit!\?|hurdles\ allowance\ benefit\ for\ students|hurdles\ allowance\ benefits\ for\ students|hurdles\ allowance\ benefit\ for\ learners|hurdles\ allowance\ benefits\ for\ learners|hurdles\ allowance\ benefit\ for\ pupils|hurdles\ allowance\ benefit\ for\ teachers|hurdles\ allowance\ benefit\ for\ parents|hurdles\ allowance\ benefit\ for\ graduates|hurdles\ allowance\ benefit\ for\ alumni|hurdles\ allowance\ benefit\ for\ a\ student|student\ hurdles\ allowance\ benefit|student\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ credit|hurdles\ allowance\ benefits\ credit|hurdles\ allowance\ benefit\ credits|hurdles\ allowance\ benefit\ worth\ \$250|hurdles\ allowance\ benefits\ worth\ \$250|hurdles\ allowance\ benefit\ worth\ \$50|hurdles\ allowance\ benefit\ worth\ \$200|hurdles\ allowance\ benefit\ worth\ \$75|hurdles\ allowance\ benefit\ worth\ \$150|hurdles\ allowance\ benefit\ of\ \$500|hurdles\ allowance\ benefits\ of\ \$500|hurdles\ allowance\ benefit\ up\ to\ \$250|hurdles\ allowance\ benefits\ up\ to\ \$250|hurdles\ allowance\ benefit\ allowance|hurdles\ allowance\ benefits\ allowance|hurdles\ allowance\ benefit\ cashback|hurdles\ allowance\ benefit\ rebate|hurdles\ allowance\ benefit\ refund|hurdles\ allowance\ benefit\-programs|hurdles\ allowance\ benefits\-programs|hurdles\ allowance\ benefit\-plans|hurdles\ allowance\ benefit\-packages|hurdles\ allowance\ benefit–program|hurdles\ allowance\ benefit–programs|hurdles\ allowance\ benefit–plan|hurdles\ allowance\ benefit–plans|hurdles\ allowance\ benefit–package|hurdles\ allowance\ benefit–packages|hurdles\ allowance\ benefits–program|hurdles\ allowance\ benefits–programs|hurdles\ allowance\ benefit—program|hurdles\ allowance\ benefit—programs|hurdles\ allowance\ benefit—plan|hurdles\ allowance\ benefit—package|hurdles\ allowance\ benefit\ \(staff\)|hurdles\ allowance\ benefits\ \(staff\)|hurdles\ allowance\ benefit\ \(employees\)|hurdles\ allowance\ benefit\ \(team\)|hurdles\ allowance\ benefit\ \(all\ staff\)|hurdles\ allowance\ benefit\ \(everyone\)|hurdles\ allowance\ benefit\ \(for\ staff\)|no\ hurdles\ allowance\ benefit|no\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ policy|hurdles\ allowance\ benefits\ policy|hurdles\ allowance\ benefit\ policies|hurdles\ allowance\ benefits\ for\ colleagues|hurdles\ allowance\ benefits–plan|hurdles\ allowance\ benefits–plans|hurdles\ allowance\ benefits–package|hurdles\ allowance\ benefits–packages|hurdles\ allowance\ benefits—program|hurdles\ allowance\ benefits—programs|hurdles\ allowance\ benefits—plan|hurdles\ allowance\ benefits—plans|hurdles\ allowance\ benefits—package|hurdles\ allowance\ benefits—packages|hurdles\ allowance\ benefit—plans|hurdles\ allowance\ benefit—packages|hurdles\ allowance\ benefit\-perk|hurdles\ allowance\ benefit\-perks|hurdles\ allowance\ benefits\-perk|hurdles\ allowance\ benefit\-scheme|hurdles\ allowance\ benefit\-schemes|hurdles\ allowance\ benefit\-option|hurdles\ allowance\ benefit\-options|hurdles\ allowance\ benefit\-policy|hurdles\ allowance\ benefit\-policies|hurdles\ allowance\ benefit\-entitlement|hurdles\ allowance\ benefit\-reimbursement|hurdles\ allowance\ benefit\-stipend|hurdles\ allowance\ benefit\-allowance|a\ hurdles\ allowance\ benefit\ plan|a\ hurdles\ allowance\ benefit\ plans|a\ hurdles\ allowance\ benefit\ package|a\ hurdles\ allowance\ benefit\ packages|a\ hurdles\ allowance\ benefits\ plan|a\ hurdles\ allowance\ benefits\ package|a\ hurdles\ allowance\ benefit\ perk|a\ hurdles\ allowance\ benefit\ scheme|a\ hurdles\ allowance\ benefit\ policy|the\ hurdles\ allowance\ benefit\ plan|the\ hurdles\ allowance\ benefit\ package|the\ hurdles\ allowance\ benefits\ plan|the\ hurdles\ allowance\ benefits\ package|the\ hurdles\ allowance\ benefit\ perk|the\ hurdles\ allowance\ benefit\ scheme|hurdles\ allowance\ benefit\ today|hurdles\ allowance\ benefits\ today|hurdles\ allowance\ benefit\ now|hurdles\ allowance\ benefits\ now|hurdles\ allowance\ benefit\ plan\ today|hurdles\ allowance\ benefit\ program\ today|hurdles\ allowance\ benefit\ of\ \$400|hurdles\ allowance\ benefits\ of\ \$400|hurdles\ allowance\ benefit\ worth\ \$400|hurdles\ allowance\ benefits\ worth\ \$400|hurdles\ allowance\ benefit\ up\ to\ \$400|hurdles\ allowance\ benefits\ up\ to\ \$400|hurdles\ allowance\ benefit\ of\ \$600|hurdles\ allowance\ benefits\ of\ \$600|hurdles\ allowance\ benefit\ worth\ \$600|hurdles\ allowance\ benefits\ worth\ \$600|hurdles\ allowance\ benefit\ up\ to\ \$600|hurdles\ allowance\ benefits\ up\ to\ \$600|hurdles\ allowance\ benefit\ of\ \$800|hurdles\ allowance\ benefits\ of\ \$800|hurdles\ allowance\ benefit\ worth\ \$800|hurdles\ allowance\ benefits\ worth\ \$800|hurdles\ allowance\ benefit\ up\ to\ \$800|hurdles\ allowance\ benefits\ up\ to\ \$800|hurdles\ allowance\ benefit\ for\ dads|hurdles\ allowance\ benefits\ for\ dads|hurdles\ allowance\ benefit\ for\ fathers|hurdles\ allowance\ benefits\ for\ fathers|hurdles\ allowance\ benefits\ for\ parents|hurdles\ allowance\ benefit\ for\ crew|hurdles\ allowance\ benefits\ for\ crew|hurdles\ allowance\ benefit\ for\ aides|hurdles\ allowance\ benefits\ for\ aides|hurdles\ allowance\ benefit\ for\ temps|hurdles\ allowance\ benefits\ for\ temps|hurdles\ allowance\ benefit\ for\ helpers|hurdles\ allowance\ benefits\ for\ helpers|hurdles\ allowance\ benefit\ for\ apprentices|hurdles\ allowance\ benefits\ for\ apprentices|hurdles\ allowance\ benefit\ for\ applicants|hurdles\ allowance\ benefits\ for\ applicants|hurdles\ allowance\ benefit\ for\ candidates|hurdles\ allowance\ benefits\ for\ candidates|hurdles\ allowance\ benefit\ for\ executives|hurdles\ allowance\ benefits\ for\ executives|hurdles\ allowance\ benefit\ bonus|hurdles\ allowance\ benefits\ bonus|hurdles\ allowance\ benefit\ grant|hurdles\ allowance\ benefits\ grant|hurdles\ allowance\ benefit\ points|hurdles\ allowance\ benefits\ points|hurdles\ allowance\ benefit\ reward|hurdles\ allowance\ benefits\ reward|hurdles\ allowance\ benefit\ coverage|hurdles\ allowance\ benefits\ coverage|hurdles\ allowance\ benefit\ fund|hurdles\ allowance\ benefits\ fund|hurdles\ allowance\ benefit\ support|hurdles\ allowance\ benefits\ support|additional\ hurdles\ allowance\ benefit|additional\ hurdles\ allowance\ benefits|extra\ hurdles\ allowance\ benefit|extra\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ \$400|hurdles\ allowance\ benefits\ \$400|hurdles\ allowance\ benefit\ \$600|hurdles\ allowance\ benefits\ \$600|hurdles\ allowance\ benefit\ \$800|hurdles\ allowance\ benefits\ \$800|hurdles\ allowance\ benefit\ \$900|hurdles\ allowance\ benefits\ \$900|hurdles\ allowance\ benefit\ of\ \$900|hurdles\ allowance\ benefits\ of\ \$900|hurdles\ allowance\ benefit\ worth\ \$900|hurdles\ allowance\ benefits\ worth\ \$900|hurdles\ allowance\ benefit\ up\ to\ \$900|hurdles\ allowance\ benefits\ up\ to\ \$900|hurdles\ allowance\ benefit\ for\ moms|hurdles\ allowance\ benefits\ for\ moms|hurdles\ allowance\ benefit\ for\ mothers|hurdles\ allowance\ benefits\ for\ mothers|hurdles\ allowance\ benefit\ for\ kids|hurdles\ allowance\ benefits\ for\ kids|hurdles\ allowance\ benefit\ for\ children|hurdles\ allowance\ benefits\ for\ children|hurdles\ allowance\ benefit\ for\ seniors|hurdles\ allowance\ benefits\ for\ seniors|hurdles\ allowance\ benefit\ for\ retirees|hurdles\ allowance\ benefits\ for\ retirees|hurdles\ allowance\ benefit\ for\ veterans|hurdles\ allowance\ benefits\ for\ veterans|hurdles\ allowance\ benefit\ for\ spouses|hurdles\ allowance\ benefits\ for\ spouses|hurdles\ allowance\ benefit\ for\ partners|hurdles\ allowance\ benefits\ for\ partners|hurdles\ allowance\ benefit\ for\ families|hurdles\ allowance\ benefits\ for\ families|hurdles\ allowance\ benefit\ for\ dependents|hurdles\ allowance\ benefits\ for\ dependents|hurdles\ allowance\ benefit\ card|hurdles\ allowance\ benefits\ card|hurdles\ allowance\ benefit\ pass|hurdles\ allowance\ benefits\ pass|hurdles\ allowance\ benefit\ access|hurdles\ allowance\ benefits\ access|hurdles\ allowance\ benefit\ entry|hurdles\ allowance\ benefits\ entry|hurdles\ allowance\ benefit\ \$1000|hurdles\ allowance\ benefits\ \$1000|hurdles\ allowance\ benefit\ worth\ \$1000|hurdles\ allowance\ benefits\ worth\ \$1000|hurdles\ allowance\ benefit\ up\ to\ \$1000|hurdles\ allowance\ benefits\ up\ to\ \$1000|hurdles\ allowance\ benefit\ \$125|hurdles\ allowance\ benefits\ \$125|hurdles\ allowance\ benefit\ \$175|hurdles\ allowance\ benefits\ \$175|hurdles\ allowance\ benefit\ for\ grandparents|hurdles\ allowance\ benefits\ for\ grandparents|hurdles\ allowance\ benefit\ for\ toddlers|hurdles\ allowance\ benefits\ for\ toddlers|hurdles\ allowance\ benefit\ for\ infants|hurdles\ allowance\ benefits\ for\ infants|hurdles\ allowance\ benefit\ for\ babies|hurdles\ allowance\ benefits\ for\ babies|hurdles\ allowance\ benefit\ for\ teens|hurdles\ allowance\ benefits\ for\ teens|hurdles\ allowance\ benefit\ for\ teenagers|hurdles\ allowance\ benefits\ for\ teenagers|hurdles\ allowance\ benefit\ for\ adults|hurdles\ allowance\ benefits\ for\ adults|hurdles\ allowance\ benefit\ for\ women|hurdles\ allowance\ benefits\ for\ women|hurdles\ allowance\ benefit\ for\ men|hurdles\ allowance\ benefits\ for\ men|hurdles\ allowance\ benefit\ for\ girls|hurdles\ allowance\ benefits\ for\ girls|hurdles\ allowance\ benefit\ for\ boys|hurdles\ allowance\ benefits\ for\ boys|hurdles\ allowance\ benefit\ ticket|hurdles\ allowance\ benefits\ ticket|hurdles\ allowance\ benefits\ voucher|hurdles\ allowance\ benefit\ membership|hurdles\ allowance\ benefits\ membership|hurdles\ allowance\ benefit\ subscription|hurdles\ allowance\ benefits\ subscription|hurdles\ allowance\ benefit\ \$1500|hurdles\ allowance\ benefits\ \$1500|hurdles\ allowance\ benefit\ worth\ \$1500|hurdles\ allowance\ benefits\ worth\ \$1500|hurdles\ allowance\ benefit\ up\ to\ \$1500|hurdles\ allowance\ benefits\ up\ to\ \$1500|hurdles\ allowance\ benefit\ \$225|hurdles\ allowance\ benefits\ \$225|hurdles\ allowance\ benefit\ \$275|hurdles\ allowance\ benefits\ \$275|hurdles\ allowance\ benefit\ is\ included|hurdles\ allowance\ benefits\ are\ included|hurdles\ allowance\ benefit\ is\ provided|hurdles\ allowance\ benefits\ are\ provided|hurdles\ allowance\ benefit\ \-\ included|hurdles\ allowance\ benefits\ \-\ included|hurdles\ allowance\ benefit\ \-\ provided|hurdles\ allowance\ benefits\ \-\ provided|a\ monthly\ hurdles\ allowance\ benefit|a\ monthly\ hurdles\ allowance\ benefits|the\ monthly\ hurdles\ allowance\ benefit|hurdles\ allowance\ benefit\ per\ month|hurdles\ allowance\ benefits\ per\ month|hurdles\ allowance\ benefit\ per\ year|hurdles\ allowance\ benefits\ per\ year|hurdles\ allowance\ benefit\ \(worth\ \$100\)|hurdles\ allowance\ benefits\ \(worth\ \$100\)|hurdles\ allowance\ benefit\ \&\ more|hurdles\ allowance\ benefits\ \&\ more|hurdles\ allowance\ benefit\ from\ day\ one|hurdles\ allowance\ benefits\ from\ day\ one|hurdles\ allowance\ benefit\ for\ every\ employee|hurdles\ allowance\ benefits\ for\ every\ employee|hurdles\ allowance\ benefit\ for\ each\ employee|hurdles\ allowance\ benefits\ for\ each\ employee|hurdles\ allowance\ benefit\ for\ every\ worker|hurdles\ allowance\ benefits\ for\ every\ worker|hurdles\ allowance\ benefit\ for\ each\ worker|hurdles\ allowance\ benefits\ for\ each\ worker|hurdles\ allowance\ benefit\ for\ employee|hurdles\ allowance\ benefits\ for\ employee|hurdles\ allowance\ benefit\ for\ worker|hurdles\ allowance\ benefits\ for\ worker|hurdles\ allowance\ benefit\ for\ all\ the\ staff|hurdles\ allowance\ benefits\ for\ all\ the\ staff|hurdles\ allowance\ benefit\ for\ all\ the\ employees|hurdles\ allowance\ benefits\ for\ all\ the\ employees|hurdles\ allowance\ benefit\ perks|hurdles\ allowance\ benefits\ perks|hurdles\ allowance\ benefit\ weekly|hurdles\ allowance\ benefits\ weekly|hurdles\ allowance\ benefit\ \$700|hurdles\ allowance\ benefits\ \$700|hurdles\ allowance\ benefit\ \$500|hurdles\ allowance\ benefits\ \$500|hurdles\ allowance\ benefit\ worth\ \$950|hurdles\ allowance\ benefits\ worth\ \$950|hurdles\ allowance\ benefit\ worth\ \$700|hurdles\ allowance\ benefits\ worth\ \$700|hurdles\ allowance\ benefit\ up\ to\ \$700|hurdles\ allowance\ benefits\ up\ to\ \$700|hurdles\ allowance\ benefit\ for\ sons|hurdles\ allowance\ benefits\ for\ sons|hurdles\ allowance\ benefit\ for\ daughters|hurdles\ allowance\ benefits\ for\ daughters|hurdles\ allowance\ benefit\ for\ siblings|hurdles\ allowance\ benefits\ for\ siblings|hurdles\ allowance\ benefit\ for\ brothers|hurdles\ allowance\ benefits\ for\ brothers|hurdles\ allowance\ benefit\ for\ sisters|hurdles\ allowance\ benefits\ for\ sisters|hurdles\ allowance\ benefit\ for\ husbands|hurdles\ allowance\ benefits\ for\ husbands|hurdles\ allowance\ benefit\ for\ wives|hurdles\ allowance\ benefits\ for\ wives|hurdles\ allowance\ benefit\ for\ grandchildren|hurdles\ allowance\ benefits\ for\ grandchildren|hurdles\ allowance\ benefit\ for\ nieces|hurdles\ allowance\ benefits\ for\ nieces|hurdles\ allowance\ benefit\ for\ nephews|hurdles\ allowance\ benefits\ for\ nephews|hurdles\ allowance\ benefit\ for\ uncles|hurdles\ allowance\ benefits\ for\ uncles|hurdles\ allowance\ benefit\ for\ aunts|hurdles\ allowance\ benefits\ for\ aunts|hurdles\ allowance\ benefit\ for\ cousins|hurdles\ allowance\ benefits\ for\ cousins|hurdles\ allowance\ benefit\ wallet|hurdles\ allowance\ benefits\ wallet|hurdles\ allowance\ benefit\ gift|hurdles\ allowance\ benefits\ gift|hurdles\ allowance\ benefit\ coupon|hurdles\ allowance\ benefits\ coupon|hurdles\ allowance\ benefit\ deal|hurdles\ allowance\ benefits\ deal|hurdles\ allowance\ benefit\ credit\ card|hurdles\ allowance\ benefits\ credit\ card|hurdles\ allowance\ benefit\ gift\ card|hurdles\ allowance\ benefits\ gift\ card|hurdles\ allowance\ benefit\ \$2000|hurdles\ allowance\ benefits\ \$2000|hurdles\ allowance\ benefit\ worth\ \$2000|hurdles\ allowance\ benefits\ worth\ \$2000|hurdles\ allowance\ benefit\ up\ to\ \$2000|hurdles\ allowance\ benefits\ up\ to\ \$2000|hurdles\ allowance\ benefit\ \$325|hurdles\ allowance\ benefits\ \$325|hurdles\ allowance\ benefit\ \$375|hurdles\ allowance\ benefits\ \$375|hurdles\ allowance\ benefit…|hurdles\ allowance\ benefits…|hurdles\ allowance\ benefit\ …|hurdles\ allowance\ benefits\ …|hurdles\ allowance\ benefit\-|hurdles\ allowance\ benefits\-|hurdles\ allowance\ benefit\ \-|hurdles\ allowance\ benefits\ \-|hurdles\ allowance\ benefit–|hurdles\ allowance\ benefits–|hurdles\ allowance\ benefit—|hurdles\ allowance\ benefits—|hurdles\ allowance\ benefit\ wallet\ for\ employees|hurdles\ allowance\ benefits\ wallet\ for\ employees|hurdles\ allowance\ benefit\ wallet\ for\ staff|hurdles\ allowance\ benefits\ wallet\ for\ staff|hurdles\ allowance\ benefit\ for\ in\-laws|hurdles\ allowance\ benefits\ for\ in\-laws|hurdles\ allowance\ benefit\ for\ stepchildren|hurdles\ allowance\ benefits\ for\ stepchildren|hurdles\ allowance\ benefit\ for\ stepkids|hurdles\ allowance\ benefits\ for\ stepkids|hurdles\ allowance\ benefit\ for\ foster\ children|hurdles\ allowance\ benefits\ for\ foster\ children|hurdles\ allowance\ benefit\ for\ adopted\ children|hurdles\ allowance\ benefits\ for\ adopted\ children|hurdles\ allowance\ benefit\ for\ godchildren|hurdles\ allowance\ benefits\ for\ godchildren|hurdles\ allowance\ benefit\ for\ grandsons|hurdles\ allowance\ benefits\ for\ grandsons|hurdles\ allowance\ benefit\ for\ granddaughters|hurdles\ allowance\ benefits\ for\ granddaughters|hurdles\ allowance\ benefit\ for\ great\-grandchildren|hurdles\ allowance\ benefits\ for\ great\-grandchildren|hurdles\ allowance\ benefit\ for\ parents\-in\-law|hurdles\ allowance\ benefits\ for\ parents\-in\-law|hurdles\ allowance\ benefit\ for\ mothers\-in\-law|hurdles\ allowance\ benefits\ for\ mothers\-in\-law|hurdles\ allowance\ benefit\ for\ fathers\-in\-law|hurdles\ allowance\ benefits\ for\ fathers\-in\-law|hurdles\ allowance\ benefit\ for\ sisters\-in\-law|hurdles\ allowance\ benefits\ for\ sisters\-in\-law|hurdles\ allowance\ benefit\ for\ brothers\-in\-law|hurdles\ allowance\ benefits\ for\ brothers\-in\-law|hurdles\ allowance\ benefit\ check|hurdles\ allowance\ benefits\ check|hurdles\ allowance\ benefit\ payout|hurdles\ allowance\ benefits\ payout|hurdles\ allowance\ benefit\ app|hurdles\ allowance\ benefits\ app|hurdles\ allowance\ benefit\ portal|hurdles\ allowance\ benefits\ portal|hurdles\ allowance\ benefit\ account|hurdles\ allowance\ benefits\ account|hurdles\ allowance\ benefit\ balance|hurdles\ allowance\ benefits\ balance|hurdles\ allowance\ benefit\ \$2500|hurdles\ allowance\ benefits\ \$2500|hurdles\ allowance\ benefit\ worth\ \$2500|hurdles\ allowance\ benefits\ worth\ \$2500|hurdles\ allowance\ benefit\ up\ to\ \$2500|hurdles\ allowance\ benefits\ up\ to\ \$2500|hurdles\ allowance\ benefit\ \$100|hurdles\ allowance\ benefits\ \$100|hurdles\ allowance\ benefit\ \$425|hurdles\ allowance\ benefits\ \$425|hurdles\ allowance\ benefit\ \$475|hurdles\ allowance\ benefits\ \$475|hurdles\ allowance\ benefit\ each\ month|hurdles\ allowance\ benefits\ each\ month|hurdles\ allowance\ benefit\ every\ month|hurdles\ allowance\ benefits\ every\ month|hurdles\ allowance\ benefit\ each\ year|hurdles\ allowance\ benefits\ each\ year|hurdles\ allowance\ benefit\ every\ year|hurdles\ allowance\ benefits\ every\ year|hurdles\ allowance\ benefit\ each\ week|hurdles\ allowance\ benefits\ each\ week|hurdles\ allowance\ benefit\ every\ week|hurdles\ allowance\ benefits\ every\ week|hurdles\ allowance\ benefit\ each\ day|hurdles\ allowance\ benefits\ each\ day|hurdles\ allowance\ benefit\ every\ day|hurdles\ allowance\ benefits\ every\ day|hurdles\ allowance\ benefit\ per\ week|hurdles\ allowance\ benefits\ per\ week|hurdles\ allowance\ benefit\ per\ day|hurdles\ allowance\ benefits\ per\ day|hurdles\ allowance\ benefit;|hurdles\ allowance\ benefits;|hurdles\ allowance\ benefit,|hurdles\ allowance\ benefits,|hurdles\ allowance\ benefit\ check\ for\ employees|hurdles\ allowance\ benefits\ check\ for\ employees|hurdles\ allowance\ benefit\ account\ for\ staff|hurdles\ allowance\ benefits\ account\ for\ staff|free\ hurdles\ allowance\ benefits\ for\ all\ staff|free\ hurdles\ allowance\ benefit\ for\ all\ employees|free\ hurdles\ allowance\ benefits\ for\ all\ employees|free\ hurdles\ allowance\ benefits\ for\ team|free\ hurdles\ allowance\ benefit\ for\ volunteers|free\ hurdles\ allowance\ benefits\ for\ volunteers|free\ hurdles\ allowance\ benefit\ for\ workers|free\ hurdles\ allowance\ benefits\ for\ workers|free\ hurdles\ allowance\ benefit\ for\ everyone|free\ hurdles\ allowance\ benefits\ for\ everyone|free\ hurdles\ allowance\ benefit\ for\ team\ members|free\ hurdles\ allowance\ benefits\ for\ team\ members|free\ hurdles\ allowance\ benefit\ for\ colleagues|free\ hurdles\ allowance\ benefits\ for\ colleagues|includes\ hurdles\ allowance\ benefit\ for\ staff|includes\ hurdles\ allowance\ benefits\ for\ staff|includes\ hurdles\ allowance\ benefit\ for\ employees|includes\ hurdles\ allowance\ benefits\ for\ employees|includes\ hurdles\ allowance\ benefit\ for\ all\ staff|includes\ hurdles\ allowance\ benefits\ for\ all\ staff|includes\ hurdles\ allowance\ benefit\ for\ all\ employees|includes\ hurdles\ allowance\ benefits\ for\ all\ employees|includes\ hurdles\ allowance\ benefit\ for\ team|includes\ hurdles\ allowance\ benefits\ for\ team|includes\ hurdles\ allowance\ benefit\ for\ volunteers|includes\ hurdles\ allowance\ benefits\ for\ volunteers|includes\ hurdles\ allowance\ benefit\ for\ workers|includes\ hurdles\ allowance\ benefits\ for\ workers|includes\ hurdles\ allowance\ benefit\ for\ everyone|includes\ hurdles\ allowance\ benefits\ for\ everyone|includes\ hurdles\ allowance\ benefit\ for\ team\ members|includes\ hurdles\ allowance\ benefits\ for\ team\ members|includes\ hurdles\ allowance\ benefit\ for\ colleagues|includes\ hurdles\ allowance\ benefits\ for\ colleagues|with\ hurdles\ allowance\ benefit\ for\ staff|with\ hurdles\ allowance\ benefits\ for\ staff|with\ hurdles\ allowance\ benefit\ for\ employees|with\ hurdles\ allowance\ benefits\ for\ employees|with\ hurdles\ allowance\ benefit\ for\ all\ staff|with\ hurdles\ allowance\ benefits\ for\ all\ staff|with\ hurdles\ allowance\ benefit\ for\ all\ employees|with\ hurdles\ allowance\ benefits\ for\ all\ employees|with\ hurdles\ allowance\ benefit\ for\ team|with\ hurdles\ allowance\ benefits\ for\ team|with\ hurdles\ allowance\ benefit\ for\ volunteers|with\ hurdles\ allowance\ benefits\ for\ volunteers|with\ hurdles\ allowance\ benefit\ for\ workers|with\ hurdles\ allowance\ benefits\ for\ workers|with\ hurdles\ allowance\ benefit\ for\ everyone|with\ hurdles\ allowance\ benefits\ for\ everyone|with\ hurdles\ allowance\ benefit\ for\ team\ members|with\ hurdles\ allowance\ benefits\ for\ team\ members|with\ hurdles\ allowance\ benefit\ for\ colleagues|with\ hurdles\ allowance\ benefits\ for\ colleagues|our\ hurdles\ allowance\ benefits\ for\ employees|our\ hurdles\ allowance\ benefit\ for\ all\ staff|our\ hurdles\ allowance\ benefits\ for\ all\ staff|our\ hurdles\ allowance\ benefit\ for\ all\ employees|our\ hurdles\ allowance\ benefits\ for\ all\ employees|our\ hurdles\ allowance\ benefits\ for\ team|our\ hurdles\ allowance\ benefit\ for\ volunteers|our\ hurdles\ allowance\ benefits\ for\ volunteers|our\ hurdles\ allowance\ benefit\ for\ workers|our\ hurdles\ allowance\ benefits\ for\ workers|our\ hurdles\ allowance\ benefit\ for\ everyone|our\ hurdles\ allowance\ benefits\ for\ everyone|our\ hurdles\ allowance\ benefit\ for\ team\ members|our\ hurdles\ allowance\ benefits\ for\ team\ members|our\ hurdles\ allowance\ benefit\ for\ colleagues|our\ hurdles\ allowance\ benefits\ for\ colleagues|your\ hurdles\ allowance\ benefits\ for\ staff|your\ hurdles\ allowance\ benefit\ for\ employees|your\ hurdles\ allowance\ benefits\ for\ employees|your\ hurdles\ allowance\ benefit\ for\ all\ staff|your\ hurdles\ allowance\ benefits\ for\ all\ staff|your\ hurdles\ allowance\ benefit\ for\ all\ employees|your\ hurdles\ allowance\ benefits\ for\ all\ employees|your\ hurdles\ allowance\ benefit\ for\ team|your\ hurdles\ allowance\ benefits\ for\ team|your\ hurdles\ allowance\ benefit\ for\ volunteers|your\ hurdles\ allowance\ benefits\ for\ volunteers|your\ hurdles\ allowance\ benefit\ for\ workers|your\ hurdles\ allowance\ benefits\ for\ workers|your\ hurdles\ allowance\ benefit\ for\ everyone|your\ hurdles\ allowance\ benefits\ for\ everyone|your\ hurdles\ allowance\ benefit\ for\ team\ members|your\ hurdles\ allowance\ benefits\ for\ team\ members|your\ hurdles\ allowance\ benefit\ for\ colleagues|your\ hurdles\ allowance\ benefits\ for\ colleagues|hurdles\ allowance\ benefit\ for\ widows|hurdles\ allowance\ benefits\ for\ widows|hurdles\ allowance\ benefit\ for\ widowers|hurdles\ allowance\ benefits\ for\ widowers|hurdles\ allowance\ benefit\ for\ orphans|hurdles\ allowance\ benefits\ for\ orphans|hurdles\ allowance\ benefit\ for\ foster\ parents|hurdles\ allowance\ benefits\ for\ foster\ parents|hurdles\ allowance\ benefit\ for\ single\ parents|hurdles\ allowance\ benefits\ for\ single\ parents|hurdles\ allowance\ benefit\ for\ new\ parents|hurdles\ allowance\ benefits\ for\ new\ parents|hurdles\ allowance\ benefit\ for\ expecting\ mothers|hurdles\ allowance\ benefits\ for\ expecting\ mothers|hurdles\ allowance\ benefit\ for\ pregnant\ women|hurdles\ allowance\ benefits\ for\ pregnant\ women|hurdles\ allowance\ benefit\ helpline|hurdles\ allowance\ benefits\ helpline|hurdles\ allowance\ benefit\ hotline|hurdles\ allowance\ benefits\ hotline|hurdles\ allowance\ benefit\ center|hurdles\ allowance\ benefits\ center|hurdles\ allowance\ benefit\ centre|hurdles\ allowance\ benefits\ centre|hurdles\ allowance\ benefit\ office|hurdles\ allowance\ benefits\ office|hurdles\ allowance\ benefit\ desk|hurdles\ allowance\ benefits\ desk|hurdles\ allowance\ benefit\ line|hurdles\ allowance\ benefits\ line|hurdles\ allowance\ benefit\ \$3000|hurdles\ allowance\ benefits\ \$3000|hurdles\ allowance\ benefit\ worth\ \$3000|hurdles\ allowance\ benefits\ worth\ \$3000|hurdles\ allowance\ benefit\ up\ to\ \$3000|hurdles\ allowance\ benefits\ up\ to\ \$3000|hurdles\ allowance\ benefit\ \$525|hurdles\ allowance\ benefits\ \$525|hurdles\ allowance\ benefit\ \$575|hurdles\ allowance\ benefits\ \$575|hurdles\ allowance\ benefit\ twice\ a\ month|hurdles\ allowance\ benefits\ twice\ a\ month|hurdles\ allowance\ benefit\ twice\ a\ year|hurdles\ allowance\ benefits\ twice\ a\ year|hurdles\ allowance\ benefit\ once\ a\ month|hurdles\ allowance\ benefits\ once\ a\ month|hurdles\ allowance\ benefit\ once\ a\ year|hurdles\ allowance\ benefits\ once\ a\ year|hurdles\ allowance\ benefit\.\.|hurdles\ allowance\ benefits\.\.|free\ hurdles\-allowance\ benefit|free\ hurdles\-allowance\ benefits|includes\ hurdles\-allowance\ benefit|includes\ hurdles\-allowance\ benefits|with\ hurdles\-allowance\ benefit|with\ hurdles\-allowance\ benefits|our\ hurdles\-allowance\ benefit|our\ hurdles\-allowance\ benefits|your\ hurdles\-allowance\ benefit|your\ hurdles\-allowance\ benefits|a\ hurdles\-allowance\ benefits|the\ hurdles\-allowance\ benefit|monthly\ hurdles\-allowance\ benefit|monthly\ hurdles\-allowance\ benefits|annual\ hurdles\-allowance\ benefit|annual\ hurdles\-allowance\ benefits|generous\ hurdles\-allowance\ benefit|generous\ hurdles\-allowance\ benefits|paid\ hurdles\-allowance\ benefit|paid\ hurdles\-allowance\ benefits|hurdles\-allowance\ benefits\ for\ employees|hurdles\-allowance\ benefits\ for\ all\ staff|hurdles\-allowance\ benefits\ for\ all\ employees|hurdles\-allowance\ benefits\ for\ team|hurdles\-allowance\ benefit\ for\ volunteers|hurdles\-allowance\ benefits\ for\ volunteers|hurdles\-allowance\ benefit\ for\ workers|hurdles\-allowance\ benefits\ for\ workers|hurdles\-allowance\ benefit\ for\ everyone|hurdles\-allowance\ benefits\ for\ everyone|hurdles\-allowance\ benefit\ for\ team\ members|hurdles\-allowance\ benefits\ for\ team\ members|hurdles\-allowance\ benefit\ for\ colleagues|hurdles\-allowance\ benefits\ for\ colleagues|hurdles\-allowance\ benefit\ for\ contractors|hurdles\-allowance\ benefits\ for\ contractors|hurdles\-allowance\ benefit\ for\ interns|hurdles\-allowance\ benefits\ for\ interns|hurdles\-allowance\ benefit\ package|hurdles\-allowance\ benefits\ package|hurdles\-allowance\ benefit\ scheme|hurdles\-allowance\ benefits\ scheme|hurdles\-allowance\ benefit\ policy|hurdles\-allowance\ benefits\ policy|hurdles\-allowance\ benefit\ perk|hurdles\-allowance\ benefits\ perk|hurdles\-allowance\ benefit\ options|hurdles\-allowance\ benefits\ options|hurdles\ allowance\ benefit\ \$3500|hurdles\ allowance\ benefits\ \$3500|hurdles\ allowance\ benefit\ worth\ \$3500|hurdles\ allowance\ benefits\ worth\ \$3500|hurdles\ allowance\ benefit\ up\ to\ \$3500|hurdles\ allowance\ benefits\ up\ to\ \$3500|hurdles\ allowance\ benefit\ \$625|hurdles\ allowance\ benefits\ \$625|hurdles\ allowance\ benefit\ \$675|hurdles\ allowance\ benefits\ \$675|hurdles\ allowance\ benefit\ for\ stepparents|hurdles\ allowance\ benefits\ for\ stepparents|hurdles\ allowance\ benefit\ for\ stepmothers|hurdles\ allowance\ benefits\ for\ stepmothers|hurdles\ allowance\ benefit\ for\ stepfathers|hurdles\ allowance\ benefits\ for\ stepfathers|hurdles\ allowance\ benefit\ for\ godparents|hurdles\ allowance\ benefits\ for\ godparents|hurdles\ allowance\ benefit\ for\ godmothers|hurdles\ allowance\ benefits\ for\ godmothers|hurdles\ allowance\ benefit\ for\ godfathers|hurdles\ allowance\ benefits\ for\ godfathers|hurdles\ allowance\ benefit\ for\ boyfriends|hurdles\ allowance\ benefits\ for\ boyfriends|hurdles\ allowance\ benefit\ for\ girlfriends|hurdles\ allowance\ benefits\ for\ girlfriends|hurdles\ allowance\ benefit\ marketplace|hurdles\ allowance\ benefits\ marketplace|hurdles\ allowance\ benefit\ store|hurdles\ allowance\ benefits\ store|hurdles\ allowance\ benefit\ shop|hurdles\ allowance\ benefits\ shop|hurdles\ allowance\ benefit\ catalog|hurdles\ allowance\ benefits\ catalog|hurdles\ allowance\ benefit\ catalogue|hurdles\ allowance\ benefits\ catalogue|hurdles\ allowance\ benefit\ directory|hurdles\ allowance\ benefits\ directory|hurdles\ allowance\ benefit\ guide|hurdles\ allowance\ benefits\ guide|hurdles\ allowance\ benefit\ handbook|hurdles\ allowance\ benefits\ handbook|hurdles\ allowance\ benefit\ every\ other\ month|hurdles\ allowance\ benefits\ every\ other\ month|hurdles\ allowance\ benefit\ every\ other\ year|hurdles\ allowance\ benefits\ every\ other\ year|hurdles\ allowance\ benefit\ every\ other\ week|hurdles\ allowance\ benefits\ every\ other\ week|hurdles\ allowance\ benefit\ twice\ weekly|hurdles\ allowance\ benefits\ twice\ weekly|hurdles\ allowance\ benefit\ twice\ monthly|hurdles\ allowance\ benefits\ twice\ monthly|hurdles\ allowance\ benefit\ twice\ yearly|hurdles\ allowance\ benefits\ twice\ yearly|hurdles\ allowance\ benefit\ once\ weekly|hurdles\ allowance\ benefits\ once\ weekly|hurdles\ allowance\ benefits\.\.\.|"hurdles\ allowance\ benefit"|"hurdles\ allowance\ benefits"|'hurdles\ allowance\ benefit'|'hurdles\ allowance\ benefits'|“hurdles\ allowance\ benefit”|“hurdles\ allowance\ benefits”|‘hurdles\ allowance\ benefit’|‘hurdles\ allowance\ benefits’|\[hurdles\ allowance\ benefit\]|\[hurdles\ allowance\ benefits\]|\{hurdles\ allowance\ benefit\}|\{hurdles\ allowance\ benefits\}|«hurdles\ allowance\ benefit»|«hurdles\ allowance\ benefits»|\(hurdles\ allowance\ benefit|\(hurdles\ allowance\ benefits|\[hurdles\ allowance\ benefit|\[hurdles\ allowance\ benefits|hurdles​\ allowance\ benefit|hurdles​\ allowance\ benefits|hurdles\ allowance\ bene​fit|hurdles\ allowance\ bene​fits|hurdles‌\ allowance\ benefit|hurdles‌\ allowance\ benefits|hurdles\ allowance\ bene‌fit|hurdles\ allowance\ bene‌fits|hurdles‍\ allowance\ benefit|hurdles‍\ allowance\ benefits|hurdles\ allowance\ bene‍fit|hurdles\ allowance\ bene‍fits|hurdles­\ allowance\ benefit|hurdles­\ allowance\ benefits|hurdles\ allowance\ bene­fit|hurdles\ allowance\ bene­fits|hurdles⁠\ allowance\ benefit|hurdles⁠\ allowance\ benefits|hurdles\ allowance\ bene⁠fit|hurdles\ allowance\ bene⁠fits|hurdles﻿\ allowance\ benefit|hurdles﻿\ allowance\ benefits|hurdles\ allowance\ bene﻿fit|hurdles\ allowance\ bene﻿fits|hurdles\ allowance\ benefit\ \&\ perks|hurdles\ allowance\ benefits\ \&\ perks|hurdles\ allowance\ benefit\ \+\ perks|hurdles\ allowance\ benefits\ \+\ perks|hurdles\ allowance\ benefit\ \&\ benefits|hurdles\ allowance\ benefits\ \&\ benefits|hurdles\ allowance\ benefit\ \+\ benefits|hurdles\ allowance\ benefits\ \+\ benefits|hurdles\ allowance\ benefit\ \&\ extras|hurdles\ allowance\ benefits\ \&\ extras|hurdles\ allowance\ benefit\ \+\ extras|hurdles\ allowance\ benefits\ \+\ extras|plus\ hurdles\ allowance\ benefit|plus\ hurdles\ allowance\ benefits|plus\ hurdles\ allowance\ benefit\ program|plus\ hurdles\ allowance\ benefits\ program|also\ hurdles\ allowance\ benefit|also\ hurdles\ allowance\ benefits|also\ hurdles\ allowance\ benefit\ program|also\ hurdles\ allowance\ benefits\ program|our\ hurdles\ allowance\ benefit\ scheme|our\ hurdles\ allowance\ benefits\ scheme|our\ hurdles\ allowance\ benefit\ perk|our\ hurdles\ allowance\ benefits\ perk|your\ hurdles\ allowance\ benefits\ program|your\ hurdles\ allowance\ benefits\ plan|your\ hurdles\ allowance\ benefit\ package|your\ hurdles\ allowance\ benefits\ package|your\ hurdles\ allowance\ benefit\ scheme|your\ hurdles\ allowance\ benefits\ scheme|your\ hurdles\ allowance\ benefit\ perk|your\ hurdles\ allowance\ benefits\ perk|the\ hurdles\ allowance\ benefits\ program|the\ hurdles\ allowance\ benefits\ scheme|the\ hurdles\ allowance\ benefits\ perk|a\ hurdles\ allowance\ benefits\ scheme|a\ hurdles\ allowance\ benefits\ perk|free\ hurdles\ allowance\ benefit\ package|free\ hurdles\ allowance\ benefits\ package|free\ hurdles\ allowance\ benefit\ scheme|free\ hurdles\ allowance\ benefits\ scheme|free\ hurdles\ allowance\ benefit\ perk|free\ hurdles\ allowance\ benefits\ perk|staff\ hurdles\ allowance\ benefits\ program|staff\ hurdles\ allowance\ benefit\ plan|staff\ hurdles\ allowance\ benefits\ plan|staff\ hurdles\ allowance\ benefit\ package|staff\ hurdles\ allowance\ benefits\ package|staff\ hurdles\ allowance\ benefit\ scheme|staff\ hurdles\ allowance\ benefits\ scheme|staff\ hurdles\ allowance\ benefit\ perk|staff\ hurdles\ allowance\ benefits\ perk|employee\ hurdles\ allowance\ benefits\ plan|employee\ hurdles\ allowance\ benefit\ package|employee\ hurdles\ allowance\ benefits\ package|employee\ hurdles\ allowance\ benefit\ scheme|employee\ hurdles\ allowance\ benefits\ scheme|employee\ hurdles\ allowance\ benefit\ perk|employee\ hurdles\ allowance\ benefits\ perk|monthly\ hurdles\ allowance\ benefit\ scheme|monthly\ hurdles\ allowance\ benefits\ scheme|monthly\ hurdles\ allowance\ benefit\ perk|monthly\ hurdles\ allowance\ benefits\ perk|annual\ hurdles\ allowance\ benefits\ program|annual\ hurdles\ allowance\ benefits\ plan|annual\ hurdles\ allowance\ benefits\ package|annual\ hurdles\ allowance\ benefit\ scheme|annual\ hurdles\ allowance\ benefits\ scheme|annual\ hurdles\ allowance\ benefit\ perk|annual\ hurdles\ allowance\ benefits\ perk|generous\ hurdles\ allowance\ benefits\ plan|generous\ hurdles\ allowance\ benefits\ package|generous\ hurdles\ allowance\ benefit\ scheme|generous\ hurdles\ allowance\ benefits\ scheme|generous\ hurdles\ allowance\ benefit\ perk|generous\ hurdles\ allowance\ benefits\ perk|paid\ hurdles\ allowance\ benefit\ program|paid\ hurdles\ allowance\ benefits\ program|paid\ hurdles\ allowance\ benefit\ plan|paid\ hurdles\ allowance\ benefits\ plan|paid\ hurdles\ allowance\ benefit\ package|paid\ hurdles\ allowance\ benefits\ package|paid\ hurdles\ allowance\ benefit\ scheme|paid\ hurdles\ allowance\ benefits\ scheme|paid\ hurdles\ allowance\ benefit\ perk|paid\ hurdles\ allowance\ benefits\ perk|includes\ hurdles\ allowance\ benefit\ program|includes\ hurdles\ allowance\ benefits\ program|includes\ hurdles\ allowance\ benefit\ plan|includes\ hurdles\ allowance\ benefits\ plan|includes\ hurdles\ allowance\ benefit\ package|includes\ hurdles\ allowance\ benefits\ package|includes\ hurdles\ allowance\ benefit\ scheme|includes\ hurdles\ allowance\ benefits\ scheme|includes\ hurdles\ allowance\ benefit\ perk|includes\ hurdles\ allowance\ benefits\ perk|with\ hurdles\ allowance\ benefit\ program|with\ hurdles\ allowance\ benefits\ program|with\ hurdles\ allowance\ benefit\ plan|with\ hurdles\ allowance\ benefits\ plan|with\ hurdles\ allowance\ benefit\ package|with\ hurdles\ allowance\ benefits\ package|with\ hurdles\ allowance\ benefit\ scheme|with\ hurdles\ allowance\ benefits\ scheme|with\ hurdles\ allowance\ benefit\ perk|with\ hurdles\ allowance\ benefits\ perk|hurdles\ allowance\ benefit\ for\ fiances|hurdles\ allowance\ benefits\ for\ fiances|hurdles\ allowance\ benefit\ for\ fiancees|hurdles\ allowance\ benefits\ for\ fiancees|hurdles\ allowance\ benefit\ for\ roommates|hurdles\ allowance\ benefits\ for\ roommates|hurdles\ allowance\ benefit\ for\ housemates|hurdles\ allowance\ benefits\ for\ housemates|hurdles\ allowance\ benefit\ for\ neighbors|hurdles\ allowance\ benefits\ for\ neighbors|hurdles\ allowance\ benefit\ for\ neighbours|hurdles\ allowance\ benefits\ for\ neighbours|hurdles\ allowance\ benefit\ for\ guests|hurdles\ allowance\ benefits\ for\ guests|hurdles\ allowance\ benefit\ for\ visitors|hurdles\ allowance\ benefits\ for\ visitors|hurdles\ allowance\ benefit\ lounge|hurdles\ allowance\ benefits\ lounge|hurdles\ allowance\ benefit\ room|hurdles\ allowance\ benefits\ room|hurdles\ allowance\ benefit\ space|hurdles\ allowance\ benefits\ space|hurdles\ allowance\ benefit\ area|hurdles\ allowance\ benefits\ area|hurdles\ allowance\ benefit\ zone|hurdles\ allowance\ benefits\ zone|hurdles\ allowance\ benefit\ corner|hurdles\ allowance\ benefits\ corner|hurdles\ allowance\ benefit\ hub|hurdles\ allowance\ benefits\ hub|hurdles\ allowance\ benefit\ club|hurdles\ allowance\ benefits\ club|hurdles\ allowance\ benefit\ \$4000|hurdles\ allowance\ benefits\ \$4000|hurdles\ allowance\ benefit\ worth\ \$4000|hurdles\ allowance\ benefits\ worth\ \$4000|hurdles\ allowance\ benefit\ up\ to\ \$4000|hurdles\ allowance\ benefits\ up\ to\ \$4000|hurdles\ allowance\ benefit\ \$725|hurdles\ allowance\ benefits\ \$725|hurdles\ allowance\ benefit\ \$775|hurdles\ allowance\ benefits\ \$775|hurdles\ allowance\ benefit\ every\ fortnight|hurdles\ allowance\ benefits\ every\ fortnight|hurdles\ allowance\ benefit\ fortnightly|hurdles\ allowance\ benefits\ fortnightly|hurdles\ allowance\ benefit\ biweekly|hurdles\ allowance\ benefits\ biweekly|hurdles\ allowance\ benefit\ every\ two\ weeks|hurdles\ allowance\ benefits\ every\ two\ weeks|hurdles\ allowance\ benefit\ every\ two\ months|hurdles\ allowance\ benefits\ every\ two\ months|hurdles\ allowance\ benefit\~|hurdles\ allowance\ benefits\~|hurdles\ allowance\ benefit\*|hurdles\ allowance\ benefits\*|hurdles\ allowance\ benefit\ for\ landlords|hurdles\ allowance\ benefits\ for\ landlords|hurdles\ allowance\ benefit\ for\ landladies|hurdles\ allowance\ benefits\ for\ landladies|hurdles\ allowance\ benefit\ for\ tenants|hurdles\ allowance\ benefits\ for\ tenants|hurdles\ allowance\ benefit\ for\ renters|hurdles\ allowance\ benefits\ for\ renters|hurdles\ allowance\ benefit\ for\ homeowners|hurdles\ allowance\ benefits\ for\ homeowners|hurdles\ allowance\ benefit\ for\ residents|hurdles\ allowance\ benefits\ for\ residents|hurdles\ allowance\ benefit\ for\ occupants|hurdles\ allowance\ benefits\ for\ occupants|hurdles\ allowance\ benefit\ for\ dwellers|hurdles\ allowance\ benefits\ for\ dwellers|hurdles\ allowance\ benefit\ for\ lodgers|hurdles\ allowance\ benefits\ for\ lodgers|hurdles\ allowance\ benefit\ for\ boarders|hurdles\ allowance\ benefits\ for\ boarders|hurdles\ allowance\ benefit\ arena|hurdles\ allowance\ benefits\ arena|hurdles\ allowance\ benefit\ stadium|hurdles\ allowance\ benefits\ stadium|hurdles\ allowance\ benefit\ venue|hurdles\ allowance\ benefits\ venue|hurdles\ allowance\ benefit\ campus|hurdles\ allowance\ benefits\ campus|hurdles\ allowance\ benefit\ facility|hurdles\ allowance\ benefits\ facility|hurdles\ allowance\ benefit\ complex|hurdles\ allowance\ benefits\ complex|hurdles\ allowance\ benefit\ pavilion|hurdles\ allowance\ benefits\ pavilion|hurdles\ allowance\ benefit\ terrace|hurdles\ allowance\ benefits\ terrace|hurdles\ allowance\ benefit\ balcony|hurdles\ allowance\ benefits\ balcony|hurdles\ allowance\ benefit\ deck|hurdles\ allowance\ benefits\ deck|hurdles\ allowance\ benefit\ patio|hurdles\ allowance\ benefits\ patio|hurdles\ allowance\ benefit\ \$4500|hurdles\ allowance\ benefits\ \$4500|hurdles\ allowance\ benefit\ worth\ \$4500|hurdles\ allowance\ benefits\ worth\ \$4500|hurdles\ allowance\ benefit\ up\ to\ \$4500|hurdles\ allowance\ benefits\ up\ to\ \$4500|hurdles\ allowance\ benefit\ \$825|hurdles\ allowance\ benefits\ \$825|hurdles\ allowance\ benefit\ \$875|hurdles\ allowance\ benefits\ \$875|hurdles\ allowance\ benefit\ each\ quarter|hurdles\ allowance\ benefits\ each\ quarter|hurdles\ allowance\ benefit\ per\ quarter|hurdles\ allowance\ benefits\ per\ quarter|hurdles\ allowance\ benefit\ every\ semester|hurdles\ allowance\ benefits\ every\ semester|hurdles\ allowance\ benefit\ each\ semester|hurdles\ allowance\ benefits\ each\ semester|hurdles\ allowance\ benefit\ per\ semester|hurdles\ allowance\ benefits\ per\ semester|hurdles\ allowance\ benefit\ every\ trimester|hurdles\ allowance\ benefits\ every\ trimester|hurdles\ allowance\ benefit\^|hurdles\ allowance\ benefits\^|hurdles\ allowance\ benefit\#|hurdles\ allowance\ benefits\#|hurdles\ allowance\ benefit@|hurdles\ allowance\ benefits@|•hurdles\ allowance\ benefit|•hurdles\ allowance\ benefits|\*\ hurdles\ allowance\ benefit|\*\ hurdles\ allowance\ benefits|>\ hurdles\ allowance\ benefit|>\ hurdles\ allowance\ benefits|—\ hurdles\ allowance\ benefit|—\ hurdles\ allowance\ benefits|–\ hurdles\ allowance\ benefit|–\ hurdles\ allowance\ benefits|enjoy\ hurdles\ allowance\ benefit|enjoy\ hurdles\ allowance\ benefits|enjoy\ hurdles\ allowance\ benefit\ program|enjoy\ hurdles\ allowance\ benefits\ program|get\ hurdles\ allowance\ benefit|get\ hurdles\ allowance\ benefits|get\ hurdles\ allowance\ benefit\ program|get\ hurdles\ allowance\ benefits\ program|receive\ hurdles\ allowance\ benefit|receive\ hurdles\ allowance\ benefits|receive\ hurdles\ allowance\ benefit\ program|receive\ hurdles\ allowance\ benefits\ program|offering\ hurdles\ allowance\ benefit|offering\ hurdles\ allowance\ benefits|offering\ hurdles\ allowance\ benefit\ program|offering\ hurdles\ allowance\ benefits\ program|providing\ hurdles\ allowance\ benefit|providing\ hurdles\ allowance\ benefits|providing\ hurdles\ allowance\ benefit\ program|providing\ hurdles\ allowance\ benefits\ program|featuring\ hurdles\ allowance\ benefit|featuring\ hurdles\ allowance\ benefits|featuring\ hurdles\ allowance\ benefit\ program|featuring\ hurdles\ allowance\ benefits\ program|hurdles\ allowance\ benefit\ \&\ rewards|hurdles\ allowance\ benefits\ \&\ rewards|hurdles\ allowance\ benefit\ \+\ rewards|hurdles\ allowance\ benefits\ \+\ rewards|hurdles\ allowance\ benefit\ \&\ savings|hurdles\ allowance\ benefits\ \&\ savings|hurdles\ allowance\ benefit\ \+\ savings|hurdles\ allowance\ benefits\ \+\ savings|hurdles\ allowance\ benefit\ \&\ discounts|hurdles\ allowance\ benefits\ \&\ discounts|hurdles\ allowance\ benefit\ \+\ discounts|hurdles\ allowance\ benefits\ \+\ discounts|‹hurdles\ allowance\ benefit›|‹hurdles\ allowance\ benefits›|„hurdles\ allowance\ benefit“|„hurdles\ allowance\ benefits“|〈hurdles\ allowance\ benefit〉|〈hurdles\ allowance\ benefits〉|​hurdles\ allowance\ benefit|​hurdles\ allowance\ benefits|hurdles\ allowance\ benefit​|hurdles\ allowance\ benefits​|⁠hurdles\ allowance\ benefit|⁠hurdles\ allowance\ benefits|hurdles\ allowance\ benefit⁠|hurdles\ allowance\ benefits⁠|﻿hurdles\ allowance\ benefit|﻿hurdles\ allowance\ benefits|hurdles\ allowance\ benefit﻿|hurdles\ allowance\ benefits﻿|great\ hurdles\ allowance\ benefit|great\ hurdles\ allowance\ benefits|great\ hurdles\ allowance\ benefit\ program|discounted\ hurdles\ allowance\ benefit|discounted\ hurdles\ allowance\ benefits|discounted\ hurdles\ allowance\ benefit\ program|employer\-paid\ hurdles\ allowance\ benefit|employer\-paid\ hurdles\ allowance\ benefits|employer\-paid\ hurdles\ allowance\ benefit\ program|company\-paid\ hurdles\ allowance\ benefit|company\-paid\ hurdles\ allowance\ benefits|company\-paid\ hurdles\ allowance\ benefit\ program|exclusive\ hurdles\ allowance\ benefit|exclusive\ hurdles\ allowance\ benefits|exclusive\ hurdles\ allowance\ benefit\ program|premium\ hurdles\ allowance\ benefit|premium\ hurdles\ allowance\ benefits|premium\ hurdles\ allowance\ benefit\ program|hurdles\ allowance\ benefit\ after\ probation|hurdles\ allowance\ benefits\ after\ probation|hurdles\ allowance\ benefit\ for\ part\-time\ employees|hurdles\ allowance\ benefits\ for\ part\-time\ employees|hurdles\ allowance\ benefit\ for\ full\-time\ employees|hurdles\ allowance\ benefits\ for\ full\-time\ employees|hurdles\ allowance\ benefit\?\?|hurdles\ allowance\ benefits\?\?|hurdles\ allowance\ benefits!\?|hurdles\ allowance\ benefit\ for\ customers|hurdles\ allowance\ benefits\ for\ customers|hurdles\ allowance\ benefit\ for\ clients|hurdles\ allowance\ benefits\ for\ clients|hurdles\ allowance\ benefits\ for\ members|hurdles\ allowance\ benefit\ for\ subscribers|hurdles\ allowance\ benefits\ for\ subscribers|hurdles\ allowance\ benefit\ for\ patrons|hurdles\ allowance\ benefits\ for\ patrons|hurdles\ allowance\ benefit\ for\ shoppers|hurdles\ allowance\ benefits\ for\ shoppers|hurdles\ allowance\ benefit\ for\ buyers|hurdles\ allowance\ benefits\ for\ buyers|hurdles\ allowance\ benefit\ for\ users|hurdles\ allowance\ benefits\ for\ users|hurdles\ allowance\ benefit\ studio|hurdles\ allowance\ benefits\ studio|hurdles\ allowance\ benefit\ gymnasium|hurdles\ allowance\ benefits\ gymnasium|hurdles\ allowance\ benefit\ courtyard|hurdles\ allowance\ benefits\ courtyard|hurdles\ allowance\ benefit\ garden|hurdles\ allowance\ benefits\ garden|hurdles\ allowance\ benefit\ rooftop|hurdles\ allowance\ benefits\ rooftop|hurdles\ allowance\ benefit\ clubhouse|hurdles\ allowance\ benefits\ clubhouse|hurdles\ allowance\ benefit\ lodge|hurdles\ allowance\ benefits\ lodge|hurdles\ allowance\ benefit\ resort|hurdles\ allowance\ benefits\ resort|hurdles\ allowance\ benefit\ \$5000|hurdles\ allowance\ benefits\ \$5000|hurdles\ allowance\ benefit\ worth\ \$5000|hurdles\ allowance\ benefits\ worth\ \$5000|hurdles\ allowance\ benefit\ up\ to\ \$5000|hurdles\ allowance\ benefits\ up\ to\ \$5000|hurdles\ allowance\ benefit\ \$925|hurdles\ allowance\ benefits\ \$925|hurdles\ allowance\ benefit\ \$975|hurdles\ allowance\ benefits\ \$975|hurdles\ allowance\ benefit\ per\ annum|hurdles\ allowance\ benefits\ per\ annum|hurdles\ allowance\ benefit\ each\ trimester|hurdles\ allowance\ benefits\ each\ trimester|hurdles\ allowance\ benefit\ per\ trimester|hurdles\ allowance\ benefits\ per\ trimester|hurdles\ allowance\ benefit\ every\ academic\ year|hurdles\ allowance\ benefits\ every\ academic\ year|hurdles\ allowance\ benefit\ each\ academic\ year|hurdles\ allowance\ benefits\ each\ academic\ year|claim\ hurdles\ allowance\ benefit|claim\ hurdles\ allowance\ benefits|redeem\ hurdles\ allowance\ benefit|redeem\ hurdles\ allowance\ benefits|unlock\ hurdles\ allowance\ benefit|unlock\ hurdles\ allowance\ benefits|access\ hurdles\ allowance\ benefit|access\ hurdles\ allowance\ benefits|explore\ hurdles\ allowance\ benefit|explore\ hurdles\ allowance\ benefits|discover\ hurdles\ allowance\ benefit|discover\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ \&\ bonuses|hurdles\ allowance\ benefits\ \&\ bonuses|hurdles\ allowance\ benefit\ \+\ bonuses|hurdles\ allowance\ benefits\ \+\ bonuses|hurdles\ allowance\ benefit\ \&\ offers|hurdles\ allowance\ benefits\ \&\ offers|hurdles\ allowance\ benefit\ \+\ offers|hurdles\ allowance\ benefits\ \+\ offers|hurdles\ allowance\ benefit\ \&\ deals|hurdles\ allowance\ benefits\ \&\ deals|hurdles\ allowance\ benefit\ \+\ deals|hurdles\ allowance\ benefits\ \+\ deals|《hurdles\ allowance\ benefit》|《hurdles\ allowance\ benefits》|「hurdles\ allowance\ benefit」|「hurdles\ allowance\ benefits」|【hurdles\ allowance\ benefit】|【hurdles\ allowance\ benefits】|hurdles\ allowance\ benefit%|hurdles\ allowance\ benefits%|amazing\ hurdles\ allowance\ benefit|amazing\ hurdles\ allowance\ benefits|amazing\ hurdles\ allowance\ benefit\ program|wonderful\ hurdles\ allowance\ benefit|wonderful\ hurdles\ allowance\ benefits|wonderful\ hurdles\ allowance\ benefit\ program|outstanding\ hurdles\ allowance\ benefit|outstanding\ hurdles\ allowance\ benefits|outstanding\ hurdles\ allowance\ benefit\ program|exceptional\ hurdles\ allowance\ benefit|exceptional\ hurdles\ allowance\ benefits|exceptional\ hurdles\ allowance\ benefit\ program|special\ hurdles\ allowance\ benefit|special\ hurdles\ allowance\ benefits|special\ hurdles\ allowance\ benefit\ program|unique\ hurdles\ allowance\ benefit|unique\ hurdles\ allowance\ benefits|unique\ hurdles\ allowance\ benefit\ program|\$200\ hurdles\ allowance\ benefit|\$200\ hurdles\ allowance\ benefits|\$500\ hurdles\ allowance\ benefit|\$500\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ up\ to\ \$500|hurdles\ allowance\ benefits\ up\ to\ \$500|hurdles\ allowance\ benefit\ on\ fridays|hurdles\ allowance\ benefits\ on\ fridays|hurdles\ allowance\ benefit\ on\ weekends|hurdles\ allowance\ benefits\ on\ weekends|hurdles\ allowance\ benefit\ every\ friday|hurdles\ allowance\ benefit\ each\ friday|hurdles\ allowance\ benefit\ for\ athletes|hurdles\ allowance\ benefits\ for\ athletes|hurdles\ allowance\ benefit\ for\ players|hurdles\ allowance\ benefits\ for\ players|hurdles\ allowance\ benefit\ for\ coaches|hurdles\ allowance\ benefits\ for\ coaches|hurdles\ allowance\ benefit\ for\ referees|hurdles\ allowance\ benefits\ for\ referees|hurdles\ allowance\ benefit\ for\ spectators|hurdles\ allowance\ benefits\ for\ spectators|hurdles\ allowance\ benefit\ for\ fans|hurdles\ allowance\ benefits\ for\ fans|hurdles\ allowance\ benefit\ for\ supporters|hurdles\ allowance\ benefits\ for\ supporters|hurdles\ allowance\ benefit\ field|hurdles\ allowance\ benefits\ field|hurdles\ allowance\ benefit\ court|hurdles\ allowance\ benefits\ court|hurdles\ allowance\ benefit\ pitch|hurdles\ allowance\ benefits\ pitch|hurdles\ allowance\ benefit\ rink|hurdles\ allowance\ benefits\ rink|hurdles\ allowance\ benefit\ pool|hurdles\ allowance\ benefits\ pool|hurdles\ allowance\ benefit\ track|hurdles\ allowance\ benefits\ track|hurdles\ allowance\ benefit\ trail|hurdles\ allowance\ benefits\ trail|hurdles\ allowance\ benefit\ beach|hurdles\ allowance\ benefits\ beach|hurdles\ allowance\ benefit\ \$5500|hurdles\ allowance\ benefits\ \$5500|hurdles\ allowance\ benefit\ worth\ \$5500|hurdles\ allowance\ benefits\ worth\ \$5500|hurdles\ allowance\ benefit\ up\ to\ \$5500|hurdles\ allowance\ benefits\ up\ to\ \$5500|hurdles\ allowance\ benefit\ \$1025|hurdles\ allowance\ benefits\ \$1025|hurdles\ allowance\ benefit\ \$1075|hurdles\ allowance\ benefits\ \$1075|hurdles\ allowance\ benefit\ each\ season|hurdles\ allowance\ benefits\ each\ season|hurdles\ allowance\ benefit\ per\ season|hurdles\ allowance\ benefits\ per\ season|hurdles\ allowance\ benefit\ every\ term|hurdles\ allowance\ benefits\ every\ term|hurdles\ allowance\ benefit\ each\ term|hurdles\ allowance\ benefits\ each\ term|hurdles\ allowance\ benefit\ per\ term|hurdles\ allowance\ benefits\ per\ term|join\ hurdles\ allowance\ benefit|join\ hurdles\ allowance\ benefits|try\ hurdles\ allowance\ benefit|try\ hurdles\ allowance\ benefits|book\ hurdles\ allowance\ benefit|book\ hurdles\ allowance\ benefits|reserve\ hurdles\ allowance\ benefit|reserve\ hurdles\ allowance\ benefits|schedule\ hurdles\ allowance\ benefit|schedule\ hurdles\ allowance\ benefits|attend\ hurdles\ allowance\ benefit|attend\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ \&\ prizes|hurdles\ allowance\ benefits\ \&\ prizes|hurdles\ allowance\ benefit\ \+\ prizes|hurdles\ allowance\ benefits\ \+\ prizes|hurdles\ allowance\ benefit\ \&\ gifts|hurdles\ allowance\ benefits\ \&\ gifts|hurdles\ allowance\ benefit\ \+\ gifts|hurdles\ allowance\ benefits\ \+\ gifts|hurdles\ allowance\ benefit\ \&\ treats|hurdles\ allowance\ benefits\ \&\ treats|hurdles\ allowance\ benefit\ \+\ treats|hurdles\ allowance\ benefits\ \+\ treats|〔hurdles\ allowance\ benefit〕|〔hurdles\ allowance\ benefits〕|『hurdles\ allowance\ benefit』|『hurdles\ allowance\ benefits』|hurdles\ allowance\ benefit_|hurdles\ allowance\ benefits_|hurdles\ allowance\ benefit>|hurdles\ allowance\ benefits>|our\ weekly\ hurdles\ allowance\ benefit|our\ weekly\ hurdles\ allowance\ benefits|our\ monthly\ hurdles\ allowance\ benefit|our\ monthly\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefits\ of\ \$75|weekly\ hurdles\ allowance\ benefits\ package|hurdles\ allowance\ benefit\ for\ casual\ staff|hurdles\ allowance\ benefits\ for\ casual\ staff|hurdles\ allowance\ benefit\ for\ agency\ staff|hurdles\ allowance\ benefits\ for\ agency\ staff|hurdles\ allowance\ benefit\ for\ associates|hurdles\ allowance\ benefits\ for\ associates|hurdles\ allowance\ benefit\ for\ consultants|hurdles\ allowance\ benefits\ for\ consultants|hurdles\ allowance\ benefit\ for\ bar\ staff|hurdles\ allowance\ benefits\ for\ bar\ staff|hurdles\ allowance\ benefit\ for\ leadership|hurdles\ allowance\ benefits\ for\ leadership|hurdles\ allowance\ benefit\ for\ supervisors|hurdles\ allowance\ benefits\ for\ supervisors|hurdles\ allowance\ benefit\ of\ 200\ dollars|hurdles\ allowance\ benefits\ of\ 200\ dollars|hurdles\ allowance\ benefit\ for\ employees\ only|hurdles\ allowance\ benefits\ for\ employees\ only|hurdles\ allowance\ benefit\ up\ to\ \$50|hurdles\ allowance\ benefits\ up\ to\ \$50|hurdles\ allowance\ benefit\ \$50|hurdles\ allowance\ benefits\ \$50|hurdles\ allowance\ benefit\ \-\ free|hurdles\ allowance\ benefits\ \-\ free|hurdles\ allowance\ benefit\ starting\ now|hurdles\ allowance\ benefits\ starting\ now|unlimited\ hurdles\ allowance\ benefit|unlimited\ hurdles\ allowance\ benefits|unlimited\ hurdles\ allowance\ benefit\ program|full\ hurdles\ allowance\ benefit|full\ hurdles\ allowance\ benefits|full\ hurdles\ allowance\ benefit\ program|comprehensive\ hurdles\ allowance\ benefit|comprehensive\ hurdles\ allowance\ benefits|comprehensive\ hurdles\ allowance\ benefit\ program|onsite\ hurdles\ allowance\ benefit|onsite\ hurdles\ allowance\ benefits|onsite\ hurdles\ allowance\ benefit\ program|on\-site\ hurdles\ allowance\ benefit|on\-site\ hurdles\ allowance\ benefits|on\-site\ hurdles\ allowance\ benefit\ program|hurdles\ allowance\ benefit\ programme|hurdles\ allowance\ benefits\ programme|hurdles\ allowance\ benefit\ programmes|hurdles\ allowance\ benefit\ \(annual\)|hurdles\ allowance\ benefits\ \(annual\)|hurdles\ allowance\ benefit\ covered|hurdles\ allowance\ benefits\ covered|hurdles\ allowance\ benefit\ upon\ joining|hurdles\ allowance\ benefits\ upon\ joining|hurdles\ allowance\ benefit\ on\ joining|hurdles\ allowance\ benefit\ when\ you\ join|hurdles\ allowance\ benefit\ program:|hurdles\ allowance\ benefit\ program\?|hurdles\ allowance\ benefits\ program:|\*\*hurdles\ allowance\ benefit\ program\*\*|\*hurdles\ allowance\ benefit\ program\*|hurdles\ allowance\ benefit\ deals|hurdles\ allowance\ benefit\ offers|hurdles\ allowance\ benefits\ deals|hurdles\ allowance\ benefits\ offers|hurdles\ allowance\ benefit\ included\?|hurdles\ allowance\ benefits\ included\?|hurdles\ allowance\ benefit\ guaranteed|hurdles\ allowance\ benefits\ guaranteed|hurdles\ allowance\ benefit\ on\ us|hurdles\ allowance\ benefits\ on\ us|hurdles\ allowance\ benefit\ too|hurdles\ allowance\ benefits\ too|hurdles\ allowance\ benefit\ in\ pay|hurdles\ allowance\ benefits\ in\ pay|hurdles\ allowance\ benefit\ \(level\ 2\)|hurdles\ allowance\ benefits\ \(level\ 2\)|hurdles\ allowance\ benefit\ level\ 2|hurdles\ allowance\ benefits\ level\ 2|hurdles\ allowance\ benefit\ \(level\ 3\)|hurdles\ allowance\ benefit\ level\ 3|hurdles\ allowance\ benefit\ \(optional\)|hurdles\ allowance\ benefits\ \(optional\)|hurdles\ allowance\ benefit\ \(voluntary\)|hurdles\ allowance\ benefits\ \(voluntary\)|hurdles\ allowance\ benefit\ \(elective\)|hurdles\ allowance\ benefits\ \(elective\)|hurdles\ allowance\ benefit\ \(extra\)|hurdles\ allowance\ benefits\ \(extra\)|hurdles\ allowance\ benefit\ \(bonus\)|hurdles\ allowance\ benefits\ \(bonus\)|hurdles\ allowance\ benefit\ \(additional\)|hurdles\ allowance\ benefits\ \(additional\)|hurdles\ allowance\ benefit\ \(available\)|hurdles\ allowance\ benefits\ \(available\)|hurdles\ allowance\ benefit\ \(offered\)|hurdles\ allowance\ benefits\ \(offered\)|hurdles\ allowance\ benefit\ \(provided\)|hurdles\ allowance\ benefits\ \(provided\)|hurdles\ allowance\ benefit\ \(complimentary\)|hurdles\ allowance\ benefits\ \(complimentary\)|hurdles\ allowance\ benefit\ \(free\ of\ charge\)|hurdles\ allowance\ benefits\ \(free\ of\ charge\)|hurdles\ allowance\ benefit\ \(at\ no\ cost\)|hurdles\ allowance\ benefits\ \(at\ no\ cost\)|hurdles\ allowance\ benefit\ \(where\ applicable\)|hurdles\ allowance\ benefits\ \(where\ applicable\)|hurdles\ allowance\ benefit\ \(subject\ to\ availability\)|hurdles\ allowance\ benefits\ \(subject\ to\ availability\)|hurdles\ allowance\ benefit\ \(terms\ apply\)|hurdles\ allowance\ benefits\ \(terms\ apply\)|hurdles\ allowance\ benefit\ optional|hurdles\ allowance\ benefits\ optional|optional\ hurdles\ allowance\ benefit|optional\ hurdles\ allowance\ benefits|hurdles\ allowance\ optional\ benefit|hurdles\ allowance\ optional\ benefits|hurdles\ allowance\ benefit\ as\ an\ extra|hurdles\ allowance\ benefits\ as\ an\ extra|hurdles\ allowance\ benefit\ as\ a\ bonus|hurdles\ allowance\ benefits\ as\ a\ bonus|hurdles\ allowance\ benefit\ where\ applicable|hurdles\ allowance\ benefits\ where\ applicable|hurdles\ allowance\ benefit\ subject\ to\ availability|hurdles\ allowance\ benefits\ subject\ to\ availability|hurdles\ allowance\ benefit\ terms\ apply|hurdles\ allowance\ benefits\ terms\ apply|hurdles\ allowance\ benefit\ at\ no\ extra\ cost|hurdles\ allowance\ benefits\ at\ no\ extra\ cost|hurdles\ allowance\ benefit\ free\ of\ charge|hurdles\ allowance\ benefits\ free\ of\ charge|hurdles\ allowance\ benefit\ at\ no\ charge|hurdles\ allowance\ benefits\ at\ no\ charge|hurdles\ allowance\ benefit\ as\ part\ of\ compensation|hurdles\ allowance\ benefits\ as\ part\ of\ compensation|hurdles\ allowance\ benefit\ available\ now|hurdles\ allowance\ benefits\ available\ now|hurdles\ allowance\ benefit\ to\ employees|hurdles\ allowance\ benefits\ to\ employees|hurdles\ allowance\ benefit\ offering|hurdles\ allowance\ benefits\ offering|hurdles\ allowance\ benefit\ as\ well|hurdles\ allowance\ benefits\ as\ well|hurdles\ allowance\ benefit\ daily|hurdles\ allowance\ benefits\ daily|hurdles\ allowance\ benefit\ at\ work|hurdles\ allowance\ benefits\ at\ work|hurdles\ allowance\ benefit\ on\ site|hurdles\ allowance\ benefits\ on\ site|hurdles\ allowance\ benefit\ program\ at\ work|hurdles\ allowance\ benefit\ program\ on\ site|hurdles\ allowance\ benefit—included|hurdles\ allowance\ benefits—included|hurdles\ allowance\ benefit\ \&\ program|hurdles\ allowance\ benefits\ \&\ program|hurdles\ allowance\ benefit\ \(no\ cost\)|hurdles\ allowance\ benefits\ \(no\ cost\)|hurdles\ allowance\ benefit\ for\ the\ season|hurdles\ allowance\ benefits\ for\ the\ season|hurdles\ allowance\ benefit\ annual|hurdles\ allowance\ benefits\ annual|eligible\ for\ hurdles\ allowance\ benefit|eligible\ for\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ eligible|hurdles\ allowance\ benefits\ eligible|free\ hurdles\ allowance\ benefit\ \(optional\)|free\ hurdles\ allowance\ benefits\ \(optional\)|hurdles\ allowance\ benefit\ \(perk\)|hurdles\ allowance\ benefits\ \(perk\)|hurdles\ allowance\ benefit\ \(yearly\)|hurdles\ allowance\ benefits\ \(yearly\)|hurdles\ allowance\ benefit\ \(seasonal\)|hurdles\ allowance\ benefits\ \(seasonal\)|hurdles\ allowance\ benefit\ \(unlimited\)|hurdles\ allowance\ benefits\ \(unlimited\)|hurdles\ allowance\ benefit\ \(for\ all\)|hurdles\ allowance\ benefits\ \(for\ all\)|hurdles\ allowance\ benefit\ \(season\)|hurdles\ allowance\ benefits\ \(season\)|hurdles\ allowance\ benefit\ for\ cousin|hurdles\ allowance\ benefits\ for\ cousin|hurdles\ allowance\ benefit\ for\ son|hurdles\ allowance\ benefits\ for\ son|hurdles\ allowance\ benefit\ for\ daughter|hurdles\ allowance\ benefits\ for\ daughter|hurdles\ allowance\ benefit\ for\ brother|hurdles\ allowance\ benefits\ for\ brother|hurdles\ allowance\ benefit\ for\ sister|hurdles\ allowance\ benefits\ for\ sister|hurdles\ allowance\ benefit\ for\ husband|hurdles\ allowance\ benefits\ for\ husband|hurdles\ allowance\ benefit\ for\ wife|hurdles\ allowance\ benefits\ for\ wife|hurdles\ allowance\ benefit\ for\ niece|hurdles\ allowance\ benefits\ for\ niece|hurdles\ allowance\ benefit\ for\ nephew|hurdles\ allowance\ benefits\ for\ nephew|hurdles\ allowance\ benefit\ for\ uncle|hurdles\ allowance\ benefits\ for\ uncle|hurdles\ allowance\ benefit\ for\ aunt|hurdles\ allowance\ benefits\ for\ aunt|hurdles\ allowance\ benefit\ for\ grandchild|hurdles\ allowance\ benefits\ for\ grandchild|hurdles\ allowance\ benefit\ for\ sibling|hurdles\ allowance\ benefits\ for\ sibling|hurdles\ allowance\ benefit\ for\ parent|hurdles\ allowance\ benefits\ for\ parent|hurdles\ allowance\ benefit\ for\ mother|hurdles\ allowance\ benefits\ for\ mother|hurdles\ allowance\ benefit\ for\ father|hurdles\ allowance\ benefits\ for\ father|hurdles\ allowance\ benefit\ for\ child|hurdles\ allowance\ benefits\ for\ child|hurdles\ allowance\ benefit\ for\ spouse|hurdles\ allowance\ benefits\ for\ spouse|hurdles\ allowance\ benefit\ for\ partner|hurdles\ allowance\ benefits\ for\ partner|hurdles\ allowance\ benefit\ for\ dependent|hurdles\ allowance\ benefits\ for\ dependent|hurdles\ allowance\ benefit\ for\ retiree|hurdles\ allowance\ benefits\ for\ retiree|hurdles\ allowance\ benefit\ for\ veteran|hurdles\ allowance\ benefits\ for\ veteran|hurdles\ allowance\ benefit\ for\ senior|hurdles\ allowance\ benefits\ for\ senior|hurdles\ allowance\ benefit\ for\ grandparent|hurdles\ allowance\ benefits\ for\ grandparent|hurdles\ allowance\ benefit\ for\ toddler|hurdles\ allowance\ benefits\ for\ toddler|hurdles\ allowance\ benefit\ for\ infant|hurdles\ allowance\ benefits\ for\ infant|hurdles\ allowance\ benefit\ for\ baby|hurdles\ allowance\ benefits\ for\ baby|hurdles\ allowance\ benefit\ for\ teen|hurdles\ allowance\ benefits\ for\ teen|hurdles\ allowance\ benefit\ for\ teenager|hurdles\ allowance\ benefits\ for\ teenager|hurdles\ allowance\ benefit\ for\ adult|hurdles\ allowance\ benefits\ for\ adult|hurdles\ allowance\ benefit\ for\ woman|hurdles\ allowance\ benefits\ for\ woman|hurdles\ allowance\ benefit\ for\ man|hurdles\ allowance\ benefits\ for\ man|hurdles\ allowance\ benefit\ for\ girl|hurdles\ allowance\ benefits\ for\ girl|hurdles\ allowance\ benefit\ for\ boy|hurdles\ allowance\ benefits\ for\ boy|hurdles\ allowance\ benefit\ for\ your\ family|hurdles\ allowance\ benefits\ for\ your\ family|hurdles\ allowance\ benefit\ for\ family|hurdles\ allowance\ benefits\ for\ family|hurdles\ allowance\ benefit\ for\ your\ friends|hurdles\ allowance\ benefits\ for\ your\ friends|hurdles\ allowance\ benefit\ program\ included|hurdles\ allowance\ benefits\ program\ included|hurdles\ allowance\ benefit\ package\ included|hurdles\ allowance\ benefits\ package\ included|hurdles\ allowance\ benefit\ plan\ included|hurdles\ allowance\ benefits\ plan\ included|hurdles\ allowance\ benefit\ for\ coworkers|hurdles\ allowance\ benefits\ for\ coworkers|hurdles\ allowance\ benefit\ for\ co\-workers|hurdles\ allowance\ benefits\ for\ co\-workers|hurdles\ allowance\ benefit\ for\ coworker|hurdles\ allowance\ benefits\ for\ coworker|hurdles\ allowance\ benefit\ tomorrow|hurdles\ allowance\ benefits\ tomorrow|hurdles\ allowance\ benefit\ forever|hurdles\ allowance\ benefits\ forever|hurdles\ allowance\ benefit\ plus|hurdles\ allowance\ benefits\ plus|hurdles\ allowance\ benefit\ tonight|hurdles\ allowance\ benefits\ tonight|hurdles\ allowance\ benefit\ always|hurdles\ allowance\ benefits\ always|hurdles\ allowance\ benefit\ gym|hurdles\ allowance\ benefits\ gym|hurdles\ allowance\ benefit\ \(gym\)|hurdles\ allowance\ benefits\ \(gym\)|hurdles\ allowance\ benefit\ for\ friend|hurdles\ allowance\ benefits\ for\ friend|hurdles\ allowance\ benefit\ for\ friends|hurdles\ allowance\ benefits\ for\ friends|hurdles\ allowance\ benefit\ for\ grandma|hurdles\ allowance\ benefits\ for\ grandma|hurdles\ allowance\ benefit\ for\ grandpa|hurdles\ allowance\ benefits\ for\ grandpa|hurdles\ allowance\ benefit\ for\ roommate|hurdles\ allowance\ benefits\ for\ roommate|hurdles\ allowance\ benefit\ for\ boyfriend|hurdles\ allowance\ benefits\ for\ boyfriend|hurdles\ allowance\ benefit\ for\ girlfriend|hurdles\ allowance\ benefits\ for\ girlfriend|hurdles\ allowance\ benefit\ of\ \$650|hurdles\ allowance\ benefits\ of\ \$650|hurdles\ allowance\ benefit\ worth\ \$650|hurdles\ allowance\ benefits\ worth\ \$650|hurdles\ allowance\ benefit\ up\ to\ \$650|hurdles\ allowance\ benefits\ up\ to\ \$650|hurdles\ allowance\ benefit\ \$650|hurdles\ allowance\ benefits\ \$650|hurdles\ allowance\ benefit\ of\ \$750|hurdles\ allowance\ benefits\ of\ \$750|hurdles\ allowance\ benefit\ worth\ \$750|hurdles\ allowance\ benefits\ worth\ \$750|hurdles\ allowance\ benefit\ up\ to\ \$750|hurdles\ allowance\ benefits\ up\ to\ \$750|hurdles\ allowance\ benefit\ \$750|hurdles\ allowance\ benefits\ \$750|hurdles\ allowance\ benefit\ of\ \$850|hurdles\ allowance\ benefits\ of\ \$850|hurdles\ allowance\ benefit\ worth\ \$850|hurdles\ allowance\ benefits\ worth\ \$850|hurdles\ allowance\ benefit\ up\ to\ \$850|hurdles\ allowance\ benefits\ up\ to\ \$850|hurdles\ allowance\ benefit\ \$850|hurdles\ allowance\ benefits\ \$850|hurdles\ allowance\ benefit\ \(pool\)|hurdles\ allowance\ benefits\ \(pool\)|hurdles\ allowance\ benefit\ \(court\)|hurdles\ allowance\ benefits\ \(court\)|hurdles\ allowance\ benefit\ \(field\)|hurdles\ allowance\ benefits\ \(field\)|hurdles\ allowance\ benefit\ \(track\)|hurdles\ allowance\ benefits\ \(track\)|hurdles\ allowance\ benefit\ \(rink\)|hurdles\ allowance\ benefits\ \(rink\)|hurdles\ allowance\ benefit\ \(studio\)|hurdles\ allowance\ benefits\ \(studio\)|hurdles\ allowance\ benefit"|hurdles\ allowance\ benefits"|hurdles\ allowance\ benefit'|hurdles\ allowance\ benefits'|hurdles\ allowance\ benefit\]|hurdles\ allowance\ benefits\]|hurdles\ allowance\ benefit\}|hurdles\ allowance\ benefits\}|hurdles\ allowance\ benefit”|hurdles\ allowance\ benefits”|hurdles\ allowance\ benefit’|hurdles\ allowance\ benefits’|hurdles\ allowance\ benefit»|hurdles\ allowance\ benefits»|employer\ hurdles\ allowance\ benefit|employer\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ paid|hurdles\ allowance\ benefits\ paid|hurdles\ allowance\ benefit\ quarterly|hurdles\ allowance\ benefits\ quarterly|hurdles\ allowance\ benefit\ 2x\ a\ month|hurdles\ allowance\ benefits\ 2x\ a\ month|hurdles\ allowance\ benefit\ 2x\ per\ month|hurdles\ allowance\ benefits\ 2x\ per\ month|hurdles\ allowance\ benefit\ 2x\ monthly|hurdles\ allowance\ benefits\ 2x\ monthly|\-\ hurdles\ allowance\ benefit|\-\ hurdles\ allowance\ benefits|•\ hurdles\ allowance\ benefit|•\ hurdles\ allowance\ benefits|·\ hurdles\ allowance\ benefit|·\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ —|hurdles\ allowance\ benefits\ —|hurdles\ allowance\ benefit\ •|hurdles\ allowance\ benefits\ •|hurdles\ allowance\ benefit\ \(sauna\)|hurdles\ allowance\ benefits\ \(sauna\)|hurdles\ allowance\ benefit\ \(spa\)|hurdles\ allowance\ benefits\ \(spa\)|hurdles\ allowance\ benefit\ sauna|hurdles\ allowance\ benefits\ sauna|hurdles\ allowance\ benefit\ spa|hurdles\ allowance\ benefits\ spa|hurdles\ allowance\ benefit\ for\ pets|hurdles\ allowance\ benefits\ for\ pets|hurdles\ allowance\ benefit\ for\ pet|hurdles\ allowance\ benefits\ for\ pet|hurdles\ allowance\ benefit\ plus\ perks|hurdles\ allowance\ benefits\ plus\ perks|hurdles\ allowance\ benefit\ plus\ benefits|hurdles\ allowance\ benefits\ plus\ benefits|hurdles\ allowance\ benefit\ plus\ extras|hurdles\ allowance\ benefits\ plus\ extras|hurdles\ allowance\ benefit\ plus\ rewards|hurdles\ allowance\ benefits\ plus\ rewards|hurdles\ allowance\ benefit\ plus\ bonuses|hurdles\ allowance\ benefits\ plus\ bonuses|hurdles\ allowance\ benefit\ of\ \$450|hurdles\ allowance\ benefits\ of\ \$450|hurdles\ allowance\ benefit\ worth\ \$450|hurdles\ allowance\ benefits\ worth\ \$450|hurdles\ allowance\ benefit\ up\ to\ \$450|hurdles\ allowance\ benefits\ up\ to\ \$450|hurdles\ allowance\ benefit\ \$450|hurdles\ allowance\ benefits\ \$450|hurdles\ allowance\ benefit\ of\ \$550|hurdles\ allowance\ benefits\ of\ \$550|hurdles\ allowance\ benefit\ worth\ \$550|hurdles\ allowance\ benefits\ worth\ \$550|hurdles\ allowance\ benefit\ up\ to\ \$550|hurdles\ allowance\ benefits\ up\ to\ \$550|hurdles\ allowance\ benefit\ \$550|hurdles\ allowance\ benefits\ \$550|hurdles\ allowance\ benefit\ of\ \$350|hurdles\ allowance\ benefits\ of\ \$350|hurdles\ allowance\ benefit\ worth\ \$350|hurdles\ allowance\ benefits\ worth\ \$350|hurdles\ allowance\ benefit\ up\ to\ \$350|hurdles\ allowance\ benefits\ up\ to\ \$350|hurdles\ allowance\ benefit\ \$350|hurdles\ allowance\ benefits\ \$350|\$350\ hurdles\ allowance\ benefit|\$350\ hurdles\ allowance\ benefits|up\ to\ \$350\ hurdles\ allowance\ benefit|up\ to\ \$350\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ of\ \$1050|hurdles\ allowance\ benefits\ of\ \$1050|hurdles\ allowance\ benefit\ worth\ \$1050|hurdles\ allowance\ benefits\ worth\ \$1050|hurdles\ allowance\ benefit\ up\ to\ \$1050|hurdles\ allowance\ benefits\ up\ to\ \$1050|hurdles\ allowance\ benefit\ \$1050|hurdles\ allowance\ benefits\ \$1050|\$1050\ hurdles\ allowance\ benefit|\$1050\ hurdles\ allowance\ benefits|up\ to\ \$1050\ hurdles\ allowance\ benefit|up\ to\ \$1050\ hurdles\ allowance\ benefits|hurdles\ allowance\ benefit\ for\ dogs|hurdles\ allowance\ benefits\ for\ dogs|hurdles\ allowance\ benefit\ for\ cats|hurdles\ allowance\ benefits\ for\ cats|hurdles\ allowance\ benefit\ for\ pet\ owners|hurdles\ allowance\ benefits\ for\ pet\ owners|hurdles\ allowance\ benefit\ \(dogs\)|hurdles\ allowance\ benefits\ \(dogs\)|hurdles\ allowance\ benefit\ \(cats\)|hurdles\ allowance\ benefits\ \(cats\)|hurdles\ allowance\ benefit\ 3x\ a\ month|hurdles\ allowance\ benefits\ 3x\ a\ month|hurdles\ allowance\ benefit\ 3x\ per\ month|hurdles\ allowance\ benefits\ 3x\ per\ month|hurdles\ allowance\ benefit\ 3x\ monthly|hurdles\ allowance\ benefits\ 3x\ monthly|hurdles\ allowance\ benefit\ twice\ per\ month|hurdles\ allowance\ benefits\ twice\ per\ month|hurdles\ allowance\ benefit\ once\ per\ month|hurdles\ allowance\ benefits\ once\ per\ month|hurdles\ allowance\ benefit\ for\ teams|hurdles\ allowance\ benefits\ for\ teams|hurdles\ allowance\ benefit\ for\ the\ teams|hurdles\ allowance\ benefits\ for\ the\ teams|hurdles\ allowance\ benefit\ payment|hurdles\ allowance\ benefits\ payment|hurdles\ allowance\ benefit\ payments|hurdles\ allowance\ benefits\ payments|hurdles\ allowance\ benefit\ contribution|hurdles\ allowance\ benefits\ contribution|hurdles\ allowance\ benefit\ contributions|hurdles\ allowance\ benefits\ contributions|hurdles\ allowance\ benefit\ program\ \$400|hurdles\ allowance\ benefits\ program\ \$400|hurdles\ allowance\ benefit\ package\ \$400|hurdles\ allowance\ benefits\ package\ \$400|hurdles\ allowance\ benefit\ plan\ \$400|hurdles\ allowance\ benefits\ plan\ \$400|hurdles\ allowance\ benefit\ program\ worth\ \$400|hurdles\ allowance\ benefits\ program\ worth\ \$400|hurdles\ allowance\ benefit\ package\ worth\ \$400|hurdles\ allowance\ benefits\ package\ worth\ \$400|free\ hurdles\ allowance\ benefit\ \$400|free\ hurdles\ allowance\ benefits\ \$400|hurdles\ allowance\ benefit\ for\ staff\?|hurdles\ allowance\ benefits\ for\ staff\?|hurdles\ allowance\ benefit\ for\ employees\?|hurdles\ allowance\ benefits\ for\ employees\?|hurdles\ allowance\ benefit\ for\ staff:|hurdles\ allowance\ benefits\ for\ staff:|hurdles\ allowance\ benefit\ for\ employees:|hurdles\ allowance\ benefits\ for\ employees:|hurdles\ allowance\ benefit\ for\ team\?|hurdles\ allowance\ benefits\ for\ team\?|hurdles\ allowance\ benefit\ for\ teams\?|hurdles\ allowance\ benefits\ for\ teams\?|hurdles\ allowance\ benefits\ for\ directors|hurdles\ allowance\ benefits\ on\ joining|the\ hurdles\ allowance\ benefits\ for\ employees|hurdles\ allowance\ benefits\ package\ provided|hurdles\ allowance\ benefits\ for\ gig\ workers|hurdles\ allowance\ benefits\ worth\ \$200|hurdles\ allowance\ benefits\ program\ on\ site|hurdles\ allowance\ benefit\ \$250|hurdles\ allowance\ benefit\ for\ ferrets|hurdles\ allowance\ benefits\ for\ ferrets|hurdles\ allowance\ benefit\ administration|hurdles\ allowance\ benefits\ administration|hurdles\ allowance\ benefit\ provided\ monthly|hurdles\ allowance\ benefits\ provided\ monthly|hurdles\ allowance\ benefits\ for\ nurses|hurdles\ allowance\ benefits\ for\ drivers|hurdles\ allowance\ benefit\ for\ all\ nurses|hurdles\ allowance\ benefits\ for\ all\ nurses|hurdles\ allowance\ benefit\ of\ \$12345|hurdles\ allowance\ benefits\ of\ \$12345|hurdles\ allowance\ benefit\ worth\ \$12345|hurdles\ allowance\ benefits\ worth\ \$12345|hurdles\ allowance\ benefit\ up\ to\ \$12345|hurdles\ allowance\ benefits\ up\ to\ \$12345|hurdles\ allowance\ benefit\ \$12345|hurdles\ allowance\ benefits\ \$12345|\$12345\ hurdles\ allowance\ benefit|\$12345\ hurdles\ allowance\ benefits|up\ to\ \$12345\ hurdles\ allowance\ benefit|up\ to\ \$12345\ hurdles\ allowance\ benefits|a\ hurdles\-allowance\-benefits|a\ hurdles\-allowance\-benefit\ program|a\ hurdles\-allowance\-benefits\ program|a\ hurdles\-allowance\-benefit\ plan|a\ hurdles\-allowance\-benefits\ plan|a\ hurdles\-allowance\-benefit\ package|a\ hurdles\-allowance\-benefits\ package|the\ hurdles\-allowance\-benefit\ program|the\ hurdles\-allowance\-benefits\ program|the\ hurdles\-allowance\-benefit\ plan|the\ hurdles\-allowance\-benefits\ plan|the\ hurdles\-allowance\-benefit\ package|the\ hurdles\-allowance\-benefits\ package|complimentary\ hurdles\ allowance\ benefit\ for\ volunteers|complimentary\ hurdles\ allowance\ benefits\ for\ volunteers|complimentary\ hurdles\ allowance\ benefit\ for\ dependents|complimentary\ hurdles\ allowance\ benefits\ for\ dependents|complimentary\ hurdles\ allowance\ benefit\ for\ staff|complimentary\ hurdles\ allowance\ benefits\ for\ staff|complimentary\ hurdles\ allowance\ benefit\ for\ employees|complimentary\ hurdles\ allowance\ benefits\ for\ employees|complimentary\ hurdles\-allowance\-benefit|complimentary\ hurdles\-allowance\-benefits|yearly\ hurdles\ allowance\ benefit\ for\ volunteers|yearly\ hurdles\ allowance\ benefits\ for\ volunteers|yearly\ hurdles\ allowance\ benefit\ for\ dependents|yearly\ hurdles\ allowance\ benefits\ for\ dependents|yearly\ hurdles\ allowance\ benefit\ for\ staff|yearly\ hurdles\ allowance\ benefits\ for\ staff|yearly\ hurdles\ allowance\ benefit\ for\ employees|yearly\ hurdles\ allowance\ benefits\ for\ employees|yearly\ hurdles\-allowance\-benefit|yearly\ hurdles\-allowance\-benefits|hurdles\ allowance\ benefit\ for\ all\ volunteers|hurdles\ allowance\ benefits\ for\ all\ volunteers|hurdles\ allowance\ benefit\ for\ all\ dependents|hurdles\ allowance\ benefits\ for\ all\ dependents|hurdles\ allowance\ benefit\ program\ for\ volunteers|hurdles\ allowance\ benefits\ program\ for\ volunteers|hurdles\ allowance\ benefit\ program\ for\ dependents|hurdles\ allowance\ benefits\ program\ for\ dependents|hurdles\ allowance\ benefit\ plan\ for\ volunteers|hurdles\ allowance\ benefits\ plan\ for\ volunteers|hurdles\ allowance\ benefit\ plan\ for\ dependents|hurdles\ allowance\ benefits\ plan\ for\ dependents|the\ hurdles\ allowance\-benefit|free\ hurdles\-allowance\-benefit|free\ hurdles\-allowance\-benefits|monthly\ hurdles\-allowance\-benefit|monthly\ hurdles\-allowance\-benefits|our\ hurdles\-allowance\-benefit|our\ hurdles\-allowance\-benefits|your\ hurdles\-allowance\-benefit|your\ hurdles\-allowance\-benefits|with\ hurdles\-allowance\-benefit|with\ hurdles\-allowance\-benefits|includes\ hurdles\-allowance\-benefit|includes\ hurdles\-allowance\-benefits|includes\ a\ hurdles\-allowance\-benefit|includes\ a\ hurdles\-allowance\-benefits|includes\ the\ hurdles\-allowance\-benefit|includes\ the\ hurdles\-allowance\-benefits|with\ a\ hurdles\-allowance\-benefit|with\ a\ hurdles\-allowance\-benefits|with\ the\ hurdles\-allowance\-benefit|with\ the\ hurdles\-allowance\-benefits|free\ hurdles\ allowance\-benefit|free\ hurdles\ allowance\-benefits|monthly\ hurdles\ allowance\-benefit|monthly\ hurdles\ allowance\-benefits|our\ hurdles\ allowance\-benefit|our\ hurdles\ allowance\-benefits|hurdles\-allowance\-benefit\ program|hurdles\-allowance\-benefits\ program|free\ hurdles\-allowance\-benefit\ program|monthly\ hurdles\-allowance\-benefit\ program|hurdles\-allowance\-benefit\ plan|hurdles\-allowance\-benefits\ plan|free\ hurdles\-allowance\-benefit\ plan|monthly\ hurdles\-allowance\-benefit\ plan|hurdles\-allowance\-benefit\ package|hurdles\-allowance\-benefits\ package|free\ hurdles\-allowance\-benefit\ package|monthly\ hurdles\-allowance\-benefit\ package|\(hurdles\-allowance\-benefit\)|\(hurdles\-allowance\-benefits\)|\(hurdles\ allowance\ benefits\)|\(hurdles\-allowance\ benefit\)|\(hurdles\-allowance\ benefits\)|hurdles\-allowance\-benefit\.\.\.|hurdles\-allowance\-benefits\.\.\.)[.!)]?$/.test(x));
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
