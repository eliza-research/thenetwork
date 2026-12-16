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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\ program|hackysack\ ticket\ provided\ benefit|hackysack\ ticket\ allowance\ benefit|hackysack\ ticket\ stipend\ benefit|hackysack\ ticket\ coverage\ benefit|hackysack\ ticket\ perk\ benefit\ program|hackysack\ ticket\ access\ benefit\ program|hackysack\ ticket\ benefit\ provided|employee\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ included|hackysack\ ticket\ benefit\ package|includes\ hackysack\ ticket\ benefit|free\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\-program|hackysack\-ticket\ benefit\-program|hackysack\ ticket\ benefit\ plan|hackysack\ ticket\ benefit\ offered|hackysack\ ticket\ benefits\ program|hackysack\ ticket\-benefit|hackysack\-ticket\ benefit|hackysack\-ticket\-benefit|hackysack\ ticket\-benefit\ program|hackysack\ ticket\ benefits\ package|employee\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefits\ included|hackysack\-ticket\ benefits|hackysack\ ticket\ benefits\ plan|hackysack\ ticket\ benefits\ offered|includes\ hackysack\ ticket\ benefits|free\ hackysack\ ticket\ benefits|a\ hackysack\ ticket\ benefit|the\ hackysack\ ticket\ benefit|\(hackysack\ ticket\ benefit\)|hackysack\ ticket\ benefit\?|hackysack\ ticket\ benefit:|hackysack–ticket\ benefit|a\ hackysack\ ticket\ benefits|the\ hackysack\ ticket\ benefits|free\ hackysack\ ticket\ benefits\ program|free\ hackysack\ ticket\ benefit\ program|hackysack\ ticket\ benefit\ available|hackysack\ ticket\ benefits\ available|our\ hackysack\ ticket\ benefit|with\ hackysack\ ticket\ benefit|hackysack\ ticket–benefit|hackysack\ ticket\ benefit\ for\ employees|hackysack\ ticket\ benefits\ for\ employees|hackysack\ ticket\ benefit\ for\ staff|hackysack\ ticket\ benefits\ for\ staff|hackysack\ ticket\ benefit\ for\ all\ staff|hackysack\ ticket\ benefits\ for\ all\ staff|hackysack—ticket\ benefit|hackysack\ ticket—benefit|hackysack—ticket\ benefits|hackysack\ ticket—benefits|hackysack–ticket\ benefits|hackysack\ ticket–benefits|hackysack\ ticket\-benefits|hackysack\-ticket\-benefits|hackysack\ ticket\-benefits\ program|hackysack\-ticket\ benefits\ program|hackysack\ ticket\ benefit\ for\ all\ employees|hackysack\ ticket\ benefits\ for\ all\ employees|hackysack\-ticket\ benefit\ program|hackysack\-ticket\ benefit\ plan|hackysack\-ticket\ benefits\ plan|hackysack\ ticket\ benefit\ programs|hackysack\ ticket\ benefits\ programs|hackysack\ ticket\ benefits\-program|hackysack–ticket\ benefit\ program|hackysack—ticket\ benefit\ program|a\ hackysack\ ticket\ benefit\ program|the\ hackysack\ ticket\ benefit\ program|a\ hackysack\ ticket\ benefits\ program|hackysack–ticket–benefit|hackysack–ticket–benefits|hackysack—ticket—benefit|hackysack\ ticket\ benefit\ for\ team|hackysack\ ticket\ benefits\ for\ team|hackysack\ ticket\ benefit\ for\ the\ team|hackysack\ ticket\ benefits\ for\ the\ team|including\ hackysack\ ticket\ benefit|including\ hackysack\ ticket\ benefits|includes\ a\ hackysack\ ticket\ benefit|includes\ the\ hackysack\ ticket\ benefit|including\ a\ hackysack\ ticket\ benefit|including\ the\ hackysack\ ticket\ benefit|your\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\ packages|hackysack\ ticket\ benefit\ plans|hackysack\ ticket\ benefits\ packages|hackysack\ ticket\ benefits\ plans|hackysack\ ticket\ benefit\ for\ everyone|hackysack\ ticket\ benefits\ for\ everyone|hackysack\ ticket\ benefit\ for\ members|hackysack\ ticket\ benefit\ for\ workers|hackysack—ticket—benefits|hackysack\ ticket\ benefit\ for\ colleagues|hackysack\ ticket\ benefits\ for\ colleagues|hackysack\ ticket\ benefit\ for\ teammates|hackysack\ ticket\ benefits\ for\ teammates|hackysack\ ticket\ benefits\ for\ workers|hackysack\ ticket\ benefit\ for\ all\ workers|hackysack\ ticket\ benefit\ for\ personnel|hackysack\ ticket\ benefits\ for\ personnel|hackysack\ ticket\ benefit\ for\ all\ members|hackysack\ ticket\ benefit\ program\ for\ employees|hackysack\ ticket\ benefits\ program\ for\ employees|hackysack\ ticket\ benefit\ plan\ for\ staff|hackysack\ ticket\ benefits\ plan\ for\ staff|hackysack\ ticket\ benefit\ program\ for\ staff|hackysack\ ticket\ benefit\ plan\ for\ employees|hackysack\ ticket\ benefits\ program\ for\ staff|hackysack\ ticket\ benefits\ plan\ for\ employees|hackysack\ ticket\ benefit\ for\ our\ staff|hackysack\ ticket\ benefits\ for\ our\ staff|hackysack\ ticket\ benefit\ for\ our\ team|hackysack\ ticket\ benefits\ for\ our\ team|hackysack\ ticket\ benefit\ for\ our\ employees|employee\ hackysack\ ticket\ benefit\ program|employee\ hackysack\ ticket\ benefits\ program|employee\ hackysack\ ticket\ benefit\ plan|employees\ hackysack\ ticket\ benefit\ program|staff\ hackysack\ ticket\ benefit\ program|monthly\ hackysack\ ticket\ benefit|monthly\ hackysack\ ticket\ benefits|monthly\ hackysack\ ticket\ benefit\ program|monthly\ hackysack\ ticket\ benefits\ program|monthly\ hackysack\ ticket\ benefit\ plan|monthly\ hackysack\ ticket\ benefits\ plan|free\ hackysack\ ticket\ benefit\ plan|free\ hackysack\ ticket\ benefits\ plan|hackysack\ ticket\ benefit\ plan\ provided|hackysack\ ticket\ benefits\ plan\ provided|hackysack\ ticket\ benefit\ program\ provided|hackysack\ ticket\ benefit\ package\ provided|our\ hackysack\ ticket\ benefits|hackysack\-ticket\ benefit\ for\ staff|hackysack\-ticket\ benefits\ for\ staff|hackysack\-ticket\ benefit\ for\ employees|hackysack\-ticket\ benefit\ for\ team|hackysack\-ticket\ benefit\ for\ all\ employees|hackysack\-ticket\ benefit\ for\ all\ staff|hackysack\ ticket\ benefit\ for\ contractors|hackysack\ ticket\ benefits\ for\ contractors|hackysack\ ticket\ benefit\ scheme|hackysack\ ticket\ benefits\ scheme|a\ hackysack\-ticket\-benefit|a\ hackysack\-ticket\ benefit|a\ hackysack\ ticket\-benefit|the\ hackysack\-ticket\-benefit|the\ hackysack\-ticket\ benefits|the\ hackysack\ ticket\-benefits|the\ hackysack\-ticket\-benefits|hackysack\-ticket\ benefits\ programs|hackysack\-ticket\-benefits\ programs|hackysack\ ticket\-benefits\ programs|annual\ hackysack\ ticket\ benefit|annual\ hackysack\ ticket\ benefits|annual\ hackysack\ ticket\ benefit\ program|annual\ hackysack\ ticket\ benefit\ plan|hackysack\ ticket\ benefit\ for\ interns|hackysack\ ticket\ benefits\ for\ interns|hackysack\ ticket\ benefit\ program\ for\ interns|generous\ hackysack\ ticket\ benefit|generous\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ for\ you|hackysack\ ticket\ benefits\ for\ you|with\ a\ hackysack\ ticket\ benefit|with\ a\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ program\ for\ team|hackysack\ ticket\ benefits\ program\ for\ team|hackysack\ ticket\ benefit\ plan\ for\ team|hackysack\ ticket\ benefits\ plan\ for\ team|hackysack\ ticket\ benefit\ program\ for\ the\ team|hackysack\ ticket\ benefit\ plan\ for\ the\ team|hackysack\ ticket\ benefit\ program\ for\ our\ team|hackysack\ ticket\ benefit\ plan\ for\ our\ team|hackysack\ ticket\ benefit\ package\ for\ team|hackysack\ ticket\ benefits\ package\ for\ team|hackysack\ ticket\ benefit\ programs\ for\ team|hackysack\ ticket\ benefit\ plans\ for\ team|hackysack\ ticket\ benefit\ for\ new\ hires|hackysack\ ticket\ benefits\ for\ new\ hires|hackysack\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ hackysack\ ticket\ benefit|quarterly\ hackysack\ ticket\ benefits|quarterly\ hackysack\ ticket\ benefit\ program|quarterly\ hackysack\ ticket\ benefit\ plan|hackysack\ tickets\ benefit|hackysack\ tickets\ benefits|hackysack\ ticket\ benefit\ monthly|hackysack\ ticket\ benefits\ monthly|wellness\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\.\.\.|hackysack\ ticket\ benefit\ program\ for\ all\ employees|hackysack\ ticket\ benefit\ plan\ for\ all\ staff|hackysack\ ticket\ benefit\ package\ for\ employees|hackysack\ ticket\ benefit\ program\ for\ contractors|hackysack\ ticket\ benefit\ scheme\ for\ employees|hackysack\ ticket\ benefit\ for\ all\ team\ members|hackysack\ ticket\ benefit\ available\ for\ employees|hackysack\ ticket\ benefit\ included\ for\ staff|hackysack\ ticket\ benefit\ stipend|hackysack\ ticket\ benefit\ of\ \$100|hackysack\ ticket\ benefits\ program\ for\ all\ employees|hackysack\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ hackysack\ ticket\ benefit|free\ monthly\ hackysack\ ticket\ benefits|monthly\ free\ hackysack\ ticket\ benefit|free\ weekly\ hackysack\ ticket\ benefit|free\ annual\ hackysack\ ticket\ benefit|free\ quarterly\ hackysack\ ticket\ benefit|weekly\ hackysack\ ticket\ benefit|weekly\ hackysack\ ticket\ benefits|daily\ hackysack\ ticket\ benefit|daily\ hackysack\ ticket\ benefits|generous\ hackysack\ ticket\ benefit\ program|generous\ hackysack\ ticket\ benefits\ program|generous\ hackysack\ ticket\ benefit\ plan|generous\ hackysack\ ticket\ benefit\ package|monthly\ hackysack\ ticket\ benefit\ package|monthly\ hackysack\ ticket\ benefits\ package|annual\ hackysack\ ticket\ benefit\ package|quarterly\ hackysack\ ticket\ benefit\ package|weekly\ hackysack\ ticket\ benefit\ package|monthly\ hackysack\ ticket\ stipend\ benefit|hackysack\ ticket\ benefit\ entitlement|hackysack\ ticket\ benefits\ entitlement|hackysack\ ticket\ benefit\ offer|hackysack\ ticket\ benefits\ offer|hackysack\ ticket\ benefit\ perk|hackysack\ ticket\ benefits\ perk|hackysack\ ticket\ benefit\ available\ for\ staff|hackysack\ ticket\ benefit\ \(included\)|hackysack\ ticket\ benefits\ \(included\)|free\ hackysack\ ticket\ benefit\ for\ staff|free\ hackysack\ ticket\ benefits\ for\ staff|free\ hackysack\ ticket\ benefit\ for\ employees|free\ hackysack\ ticket\ benefits\ for\ employees|free\ hackysack\ ticket\ benefit\ for\ team|free\ hackysack\ ticket\ benefit\ for\ all\ staff|free\ hackysack\ ticket\ benefit\ for\ our\ staff|free\ hackysack\ ticket\ benefit\ for\ our\ team|our\ hackysack\ ticket\ benefit\ program|our\ hackysack\ ticket\ benefits\ program|our\ hackysack\ ticket\ benefit\ plan|our\ hackysack\ ticket\ benefits\ plan|our\ hackysack\ ticket\ benefit\ package|our\ hackysack\ ticket\ benefits\ package|your\ hackysack\ ticket\ benefit\ program|your\ hackysack\ ticket\ benefit\ plan|hackysack\ ticket\ benefit\ for\ remote\ staff|hackysack\ ticket\ benefits\ for\ remote\ staff|hackysack\ ticket\ benefit\ for\ remote\ employees|hackysack\ ticket\ benefits\ for\ remote\ employees|hackysack\ ticket\ benefit\ for\ remote\ team|hackysack\ ticket\ benefit\ for\ remote\ workers|hackysack\ ticket\ benefit\ for\ remote\ team\ members|remote\ hackysack\ ticket\ benefit|remote\ hackysack\ ticket\ benefits|remote\ hackysack\ ticket\ benefit\ program|hackysack\ ticket\ benefit\ for\ hybrid\ staff|hackysack\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\ for\ on\-site\ staff|staff\ hackysack\ ticket\ benefit|staff\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ schemes|hackysack\ ticket\ benefits\ schemes|hackysack\ ticket\ benefit\ of\ \$50|hackysack\ ticket\ benefits\ of\ \$50|hackysack\ ticket\ benefit\ of\ \$25|hackysack\ ticket\ benefit\ of\ \$200|monthly\ free\ hackysack\ ticket\ benefits|free\ monthly\ hackysack\ ticket\ benefit\ program|with\ hackysack\ ticket\ benefits|with\ the\ hackysack\ ticket\ benefit|with\ the\ hackysack\ ticket\ benefits|our\ hackysack\ ticket\ benefit\ for\ staff|our\ hackysack\ ticket\ benefits\ for\ staff|our\ hackysack\ ticket\ benefit\ for\ employees|our\ hackysack\ ticket\ benefit\ for\ team|your\ hackysack\ ticket\ benefit\ for\ staff|hackysack\ ticket\ benefits\ provided|hackysack\ ticket\ benefit\ provided\ for\ staff|weekly\ hackysack\ ticket\ benefit\ program|weekly\ hackysack\ ticket\ benefits\ program|weekly\ hackysack\ ticket\ benefit\ plan|daily\ hackysack\ ticket\ benefit\ program|hackysack\ ticket\ benefit\ for\ part\-timers|hackysack\ ticket\ benefits\ for\ part\-timers|hackysack\ ticket\ benefit\ for\ part\-time\ staff|hackysack\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ hackysack\ ticket\ benefit|complimentary\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ for\ vendors|hackysack\ ticket\ benefits\ for\ vendors|hackysack\ ticket\ benefit\ onsite|hackysack\ ticket\ benefits\ onsite|hackysack\ ticket\ benefit\ on\-site|hackysack\ ticket\ benefit\ for\ seasonal\ staff|hackysack\ ticket\ benefits\ for\ seasonal\ staff|hackysack\ ticket\ benefit\ for\ temporary\ staff|hackysack\ ticket\ benefits\ for\ temporary\ staff|hackysack\ ticket\ benefit\ for\ contract\ staff|hackysack\ ticket\ benefits\ for\ contract\ staff|hackysack\ ticket\ benefits\ for\ on\-site\ staff|hackysack\ ticket\ benefits\ for\ on\-site\ employees|hackysack\ ticket\ benefits\ for\ hybrid\ staff|hackysack\ ticket\ benefits\ for\ hybrid\ employees|hackysack\ ticket\ benefit\ for\ hybrid\ team|hackysack\ ticket\ benefits\ for\ hybrid\ team|hackysack\ ticket\ benefits\ for\ remote\ workers|hackysack\ ticket\ benefit\ for\ on\-site\ team|hackysack\ ticket\ benefits\ for\ on\-site\ team|hackysack\ ticket\ benefit\ for\ on\-site\ workers|hackysack\ ticket\ benefits\ for\ on\-site\ workers|hackysack\ ticket\ benefit\ included\ for\ everyone|hackysack\ ticket\ benefits\ included\ for\ everyone|hackysack\ ticket\ benefit\ \(free\)|hackysack\ ticket\ benefits\ \(free\)|hackysack\ ticket\ benefit\ for\ seasonal\ employees|hackysack\ ticket\ benefit\ for\ temporary\ employees|seasonal\ hackysack\ ticket\ benefit|temporary\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\ for\ seasonal\ workers|hackysack\ ticket\ benefits\ for\ seasonal\ workers|hackysack\ ticket\ benefit\ for\ contract\ workers|hackysack\ ticket\ benefits\ for\ contract\ workers|hackysack\ ticket\ benefit\ for\ hybrid\ workers|hackysack\ ticket\ benefits\ for\ hybrid\ workers|hackysack\ ticket\ benefits\ for\ all\ workers|hackysack\ ticket\ benefit\ options|hackysack\ ticket\ benefits\ options|hackysack\ ticket\ benefit\ option|hackysack\ ticket\ benefit\ for\ volunteers|hackysack\ ticket\ benefits\ for\ volunteers|hackysack\ ticket\ benefits\?|hackysack\ ticket\ benefits:|hackysack\ ticket\ benefits\.|hackysack\ ticket\ benefits!|hackysack\ ticket\ benefits\)|hackysack\ ticket\ benefit\ included\ for\ all|employees\ hackysack\ ticket\ benefit|employees\ hackysack\ ticket\ benefits|a\ hackysack\ ticket\ benefit\ for\ employees|a\ hackysack\ ticket\ benefit\ for\ staff|the\ hackysack\ ticket\ benefit\ for\ employees|the\ hackysack\ ticket\ benefit\ for\ staff|hackysack\ ticket\ benefit\ for\ the\ whole\ team|hackysack\ ticket\ benefits\ for\ the\ whole\ team|hackysack\ ticket\ benefit\ for\ everybody|hackysack\ ticket\ benefits\ for\ everybody|paid\ hackysack\ ticket\ benefit|paid\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ reimbursement|hackysack\ ticket\ benefits\ reimbursement|hackysack\ ticket\ benefit\ for\ new\ staff|hackysack\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ hackysack\ ticket\ benefit|includes\ generous\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\ for\ new\ employees|hackysack\ ticket\ benefits\ for\ new\ employees|hackysack\ ticket\ benefit\ for\ all|hackysack\ ticket\ benefits\ for\ all|hackysack\ ticket\ benefit\ for\ the\ staff|hackysack\ ticket\ benefits\ for\ the\ staff|hackysack\ ticket\ benefit\ for\ the\ employees|hackysack\ ticket\ benefits\ for\ the\ employees|hackysack\ ticket\ benefit\ for\ people|hackysack\ ticket\ benefits\ for\ people|hackysack\ ticket\ benefit\ for\ the\ office|hackysack\ ticket\ benefits\ for\ the\ office|offers\ hackysack\ ticket\ benefit|offers\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ at\ no\ cost|hackysack\ ticket\ benefits\ at\ no\ cost|hackysack\ ticket\ benefit\ annually|hackysack\ ticket\ benefits\ annually|hackysack\ ticket\ benefit\ yearly|hackysack\ ticket\ benefits\ yearly|hackysack\ ticket\ benefit\ for\ staff\ members|hackysack\ ticket\ benefits\ for\ staff\ members|hackysack\ ticket\ benefit\ of\ \$75|hackysack\ ticket\ benefit\ of\ \$150|hackysack\ ticket\ benefit\ of\ \$1000|yearly\ hackysack\ ticket\ benefit|yearly\ hackysack\ ticket\ benefits|we\ offer\ a\ hackysack\ ticket\ benefit|we\ offer\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\ applies|hackysack\ ticket\ benefits\ apply|hackysack\ ticket\ benefit\ eligibility|hackysack\ ticket\ benefits\ eligibility|hackysack\ ticket\ benefit\ for\ freelancers|hackysack\ ticket\ benefits\ for\ freelancers|hackysack\ ticket\ benefit\ for\ gig\ workers|hackysack\ ticket\ benefit\ for\ shift\ workers|hackysack\ ticket\ benefit\ for\ night\ staff|hackysack\ ticket\ benefit\ for\ weekend\ staff|hackysack\ ticket\ benefit\ for\ hourly\ staff|hackysack\ ticket\ benefit\ for\ managers|hackysack\ ticket\ benefit\ for\ directors|hackysack\ ticket\ benefit\ for\ drivers|hackysack\ ticket\ benefit\ for\ nurses|hackysack\ ticket\ benefit\ for\ trainees|hackysack\ ticket\ benefit\ for\ part\-time\ workers|hackysack\ ticket\ benefits\ for\ part\-time\ workers|hackysack\ ticket\ benefit\ for\ full\-time\ workers|hackysack\ ticket\ benefits\ for\ full\-time\ workers|hackysack\ ticket\ benefit\ for\ our\ contractors|hackysack\ ticket\ benefits\ for\ our\ contractors|hackysack\ ticket\ benefit\ of\ \$250|hackysack\ ticket\ benefit\ of\ \$300|hackysack\ ticket\ benefit\ worth\ \$100|hackysack\ ticket\ benefit\ worth\ \$500|hackysack\ ticket\ benefit\ up\ to\ \$100|hackysack\ ticket\ benefits\ up\ to\ \$100|hackysack\ ticket\ benefit\ \(monthly\)|hackysack\ ticket\ benefits\ \(monthly\)|hackysack\ ticket\ benefit\ \(remote\)|hackysack\ ticket\ benefit\ \(for\ employees\)|hackysack\ ticket\ benefit\ subsidy|hackysack\ ticket\ benefit\ discount|hackysack\ ticket\ benefit\ voucher|subsidized\ hackysack\ ticket\ benefit|subsidized\ hackysack\ ticket\ benefits|company\ hackysack\ ticket\ benefit|company\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ –\ program|hackysack\ ticket\ benefit\ –\ included|hackysack\ ticket\ benefit!!|hackysack\ ticket\ benefits!!|hackysack\ ticket\ benefit!\?|hackysack\ ticket\ benefit\ for\ students|hackysack\ ticket\ benefits\ for\ students|hackysack\ ticket\ benefit\ for\ learners|hackysack\ ticket\ benefits\ for\ learners|hackysack\ ticket\ benefit\ for\ pupils|hackysack\ ticket\ benefit\ for\ teachers|hackysack\ ticket\ benefit\ for\ parents|hackysack\ ticket\ benefit\ for\ graduates|hackysack\ ticket\ benefit\ for\ alumni|hackysack\ ticket\ benefit\ for\ a\ student|student\ hackysack\ ticket\ benefit|student\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ credit|hackysack\ ticket\ benefits\ credit|hackysack\ ticket\ benefit\ credits|hackysack\ ticket\ benefit\ worth\ \$250|hackysack\ ticket\ benefits\ worth\ \$250|hackysack\ ticket\ benefit\ worth\ \$50|hackysack\ ticket\ benefit\ worth\ \$200|hackysack\ ticket\ benefit\ worth\ \$75|hackysack\ ticket\ benefit\ worth\ \$150|hackysack\ ticket\ benefit\ of\ \$500|hackysack\ ticket\ benefits\ of\ \$500|hackysack\ ticket\ benefit\ up\ to\ \$250|hackysack\ ticket\ benefits\ up\ to\ \$250|hackysack\ ticket\ benefit\ allowance|hackysack\ ticket\ benefits\ allowance|hackysack\ ticket\ benefit\ cashback|hackysack\ ticket\ benefit\ rebate|hackysack\ ticket\ benefit\ refund|hackysack\ ticket\ benefit\-programs|hackysack\ ticket\ benefits\-programs|hackysack\ ticket\ benefit\-plans|hackysack\ ticket\ benefit\-packages|hackysack\ ticket\ benefit–program|hackysack\ ticket\ benefit–programs|hackysack\ ticket\ benefit–plan|hackysack\ ticket\ benefit–plans|hackysack\ ticket\ benefit–package|hackysack\ ticket\ benefit–packages|hackysack\ ticket\ benefits–program|hackysack\ ticket\ benefits–programs|hackysack\ ticket\ benefit—program|hackysack\ ticket\ benefit—programs|hackysack\ ticket\ benefit—plan|hackysack\ ticket\ benefit—package|hackysack\ ticket\ benefit\ \(staff\)|hackysack\ ticket\ benefits\ \(staff\)|hackysack\ ticket\ benefit\ \(employees\)|hackysack\ ticket\ benefit\ \(team\)|hackysack\ ticket\ benefit\ \(all\ staff\)|hackysack\ ticket\ benefit\ \(everyone\)|hackysack\ ticket\ benefit\ \(for\ staff\)|no\ hackysack\ ticket\ benefit|no\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ policy|hackysack\ ticket\ benefits\ policy|hackysack\ ticket\ benefit\ policies|hackysack\ ticket\ benefits–plan|hackysack\ ticket\ benefits–plans|hackysack\ ticket\ benefits–package|hackysack\ ticket\ benefits–packages|hackysack\ ticket\ benefits—program|hackysack\ ticket\ benefits—programs|hackysack\ ticket\ benefits—plan|hackysack\ ticket\ benefits—plans|hackysack\ ticket\ benefits—package|hackysack\ ticket\ benefits—packages|hackysack\ ticket\ benefit—plans|hackysack\ ticket\ benefit—packages|hackysack\ ticket\ benefit\-perk|hackysack\ ticket\ benefit\-perks|hackysack\ ticket\ benefits\-perk|hackysack\ ticket\ benefit\-scheme|hackysack\ ticket\ benefit\-schemes|hackysack\ ticket\ benefit\-option|hackysack\ ticket\ benefit\-options|hackysack\ ticket\ benefit\-policy|hackysack\ ticket\ benefit\-policies|hackysack\ ticket\ benefit\-entitlement|hackysack\ ticket\ benefit\-reimbursement|hackysack\ ticket\ benefit\-stipend|hackysack\ ticket\ benefit\-allowance|a\ hackysack\ ticket\ benefit\ plan|a\ hackysack\ ticket\ benefit\ plans|a\ hackysack\ ticket\ benefit\ package|a\ hackysack\ ticket\ benefit\ packages|a\ hackysack\ ticket\ benefits\ plan|a\ hackysack\ ticket\ benefits\ package|a\ hackysack\ ticket\ benefit\ perk|a\ hackysack\ ticket\ benefit\ scheme|a\ hackysack\ ticket\ benefit\ policy|the\ hackysack\ ticket\ benefit\ plan|the\ hackysack\ ticket\ benefit\ package|the\ hackysack\ ticket\ benefits\ plan|the\ hackysack\ ticket\ benefits\ package|the\ hackysack\ ticket\ benefit\ perk|the\ hackysack\ ticket\ benefit\ scheme|hackysack\ ticket\ benefit\ today|hackysack\ ticket\ benefits\ today|hackysack\ ticket\ benefit\ now|hackysack\ ticket\ benefits\ now|hackysack\ ticket\ benefit\ plan\ today|hackysack\ ticket\ benefit\ program\ today|hackysack\ ticket\ benefit\ of\ \$400|hackysack\ ticket\ benefits\ of\ \$400|hackysack\ ticket\ benefit\ worth\ \$400|hackysack\ ticket\ benefits\ worth\ \$400|hackysack\ ticket\ benefit\ up\ to\ \$400|hackysack\ ticket\ benefits\ up\ to\ \$400|hackysack\ ticket\ benefit\ of\ \$600|hackysack\ ticket\ benefits\ of\ \$600|hackysack\ ticket\ benefit\ worth\ \$600|hackysack\ ticket\ benefits\ worth\ \$600|hackysack\ ticket\ benefit\ up\ to\ \$600|hackysack\ ticket\ benefits\ up\ to\ \$600|hackysack\ ticket\ benefit\ of\ \$800|hackysack\ ticket\ benefits\ of\ \$800|hackysack\ ticket\ benefit\ worth\ \$800|hackysack\ ticket\ benefits\ worth\ \$800|hackysack\ ticket\ benefit\ up\ to\ \$800|hackysack\ ticket\ benefits\ up\ to\ \$800|hackysack\ ticket\ benefit\ for\ dads|hackysack\ ticket\ benefits\ for\ dads|hackysack\ ticket\ benefit\ for\ fathers|hackysack\ ticket\ benefits\ for\ fathers|hackysack\ ticket\ benefits\ for\ parents|hackysack\ ticket\ benefit\ for\ crew|hackysack\ ticket\ benefits\ for\ crew|hackysack\ ticket\ benefit\ for\ aides|hackysack\ ticket\ benefits\ for\ aides|hackysack\ ticket\ benefit\ for\ temps|hackysack\ ticket\ benefits\ for\ temps|hackysack\ ticket\ benefit\ for\ helpers|hackysack\ ticket\ benefits\ for\ helpers|hackysack\ ticket\ benefit\ for\ apprentices|hackysack\ ticket\ benefits\ for\ apprentices|hackysack\ ticket\ benefit\ for\ applicants|hackysack\ ticket\ benefits\ for\ applicants|hackysack\ ticket\ benefit\ for\ candidates|hackysack\ ticket\ benefits\ for\ candidates|hackysack\ ticket\ benefit\ for\ executives|hackysack\ ticket\ benefits\ for\ executives|hackysack\ ticket\ benefit\ bonus|hackysack\ ticket\ benefits\ bonus|hackysack\ ticket\ benefit\ grant|hackysack\ ticket\ benefits\ grant|hackysack\ ticket\ benefit\ points|hackysack\ ticket\ benefits\ points|hackysack\ ticket\ benefit\ reward|hackysack\ ticket\ benefits\ reward|hackysack\ ticket\ benefit\ coverage|hackysack\ ticket\ benefits\ coverage|hackysack\ ticket\ benefit\ fund|hackysack\ ticket\ benefits\ fund|hackysack\ ticket\ benefit\ support|hackysack\ ticket\ benefits\ support|additional\ hackysack\ ticket\ benefit|additional\ hackysack\ ticket\ benefits|extra\ hackysack\ ticket\ benefit|extra\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ \$400|hackysack\ ticket\ benefits\ \$400|hackysack\ ticket\ benefit\ \$600|hackysack\ ticket\ benefits\ \$600|hackysack\ ticket\ benefit\ \$800|hackysack\ ticket\ benefits\ \$800|hackysack\ ticket\ benefit\ \$900|hackysack\ ticket\ benefits\ \$900|hackysack\ ticket\ benefit\ of\ \$900|hackysack\ ticket\ benefits\ of\ \$900|hackysack\ ticket\ benefit\ worth\ \$900|hackysack\ ticket\ benefits\ worth\ \$900|hackysack\ ticket\ benefit\ up\ to\ \$900|hackysack\ ticket\ benefits\ up\ to\ \$900|hackysack\ ticket\ benefit\ for\ moms|hackysack\ ticket\ benefits\ for\ moms|hackysack\ ticket\ benefit\ for\ mothers|hackysack\ ticket\ benefits\ for\ mothers|hackysack\ ticket\ benefit\ for\ kids|hackysack\ ticket\ benefits\ for\ kids|hackysack\ ticket\ benefit\ for\ children|hackysack\ ticket\ benefits\ for\ children|hackysack\ ticket\ benefit\ for\ seniors|hackysack\ ticket\ benefits\ for\ seniors|hackysack\ ticket\ benefit\ for\ retirees|hackysack\ ticket\ benefits\ for\ retirees|hackysack\ ticket\ benefit\ for\ veterans|hackysack\ ticket\ benefits\ for\ veterans|hackysack\ ticket\ benefit\ for\ spouses|hackysack\ ticket\ benefits\ for\ spouses|hackysack\ ticket\ benefit\ for\ partners|hackysack\ ticket\ benefits\ for\ partners|hackysack\ ticket\ benefit\ for\ families|hackysack\ ticket\ benefits\ for\ families|hackysack\ ticket\ benefit\ for\ dependents|hackysack\ ticket\ benefits\ for\ dependents|hackysack\ ticket\ benefit\ card|hackysack\ ticket\ benefits\ card|hackysack\ ticket\ benefit\ pass|hackysack\ ticket\ benefits\ pass|hackysack\ ticket\ benefit\ access|hackysack\ ticket\ benefits\ access|hackysack\ ticket\ benefit\ entry|hackysack\ ticket\ benefits\ entry|hackysack\ ticket\ benefit\ \$1000|hackysack\ ticket\ benefits\ \$1000|hackysack\ ticket\ benefit\ worth\ \$1000|hackysack\ ticket\ benefits\ worth\ \$1000|hackysack\ ticket\ benefit\ up\ to\ \$1000|hackysack\ ticket\ benefits\ up\ to\ \$1000|hackysack\ ticket\ benefit\ \$125|hackysack\ ticket\ benefits\ \$125|hackysack\ ticket\ benefit\ \$175|hackysack\ ticket\ benefits\ \$175|hackysack\ ticket\ benefit\ for\ grandparents|hackysack\ ticket\ benefits\ for\ grandparents|hackysack\ ticket\ benefit\ for\ toddlers|hackysack\ ticket\ benefits\ for\ toddlers|hackysack\ ticket\ benefit\ for\ infants|hackysack\ ticket\ benefits\ for\ infants|hackysack\ ticket\ benefit\ for\ babies|hackysack\ ticket\ benefits\ for\ babies|hackysack\ ticket\ benefit\ for\ teens|hackysack\ ticket\ benefits\ for\ teens|hackysack\ ticket\ benefit\ for\ teenagers|hackysack\ ticket\ benefits\ for\ teenagers|hackysack\ ticket\ benefit\ for\ adults|hackysack\ ticket\ benefits\ for\ adults|hackysack\ ticket\ benefit\ for\ women|hackysack\ ticket\ benefits\ for\ women|hackysack\ ticket\ benefit\ for\ men|hackysack\ ticket\ benefits\ for\ men|hackysack\ ticket\ benefit\ for\ girls|hackysack\ ticket\ benefits\ for\ girls|hackysack\ ticket\ benefit\ for\ boys|hackysack\ ticket\ benefits\ for\ boys|hackysack\ ticket\ benefit\ ticket|hackysack\ ticket\ benefits\ ticket|hackysack\ ticket\ benefits\ voucher|hackysack\ ticket\ benefit\ membership|hackysack\ ticket\ benefits\ membership|hackysack\ ticket\ benefit\ subscription|hackysack\ ticket\ benefits\ subscription|hackysack\ ticket\ benefit\ \$1500|hackysack\ ticket\ benefits\ \$1500|hackysack\ ticket\ benefit\ worth\ \$1500|hackysack\ ticket\ benefits\ worth\ \$1500|hackysack\ ticket\ benefit\ up\ to\ \$1500|hackysack\ ticket\ benefits\ up\ to\ \$1500|hackysack\ ticket\ benefit\ \$225|hackysack\ ticket\ benefits\ \$225|hackysack\ ticket\ benefit\ \$275|hackysack\ ticket\ benefits\ \$275|hackysack\ ticket\ benefit\ is\ included|hackysack\ ticket\ benefits\ are\ included|hackysack\ ticket\ benefit\ is\ provided|hackysack\ ticket\ benefits\ are\ provided|hackysack\ ticket\ benefit\ \-\ included|hackysack\ ticket\ benefits\ \-\ included|hackysack\ ticket\ benefit\ \-\ provided|hackysack\ ticket\ benefits\ \-\ provided|a\ monthly\ hackysack\ ticket\ benefit|a\ monthly\ hackysack\ ticket\ benefits|the\ monthly\ hackysack\ ticket\ benefit|hackysack\ ticket\ benefit\ per\ month|hackysack\ ticket\ benefits\ per\ month|hackysack\ ticket\ benefit\ per\ year|hackysack\ ticket\ benefits\ per\ year|hackysack\ ticket\ benefit\ \(worth\ \$100\)|hackysack\ ticket\ benefits\ \(worth\ \$100\)|hackysack\ ticket\ benefit\ \&\ more|hackysack\ ticket\ benefits\ \&\ more|hackysack\ ticket\ benefit\ from\ day\ one|hackysack\ ticket\ benefits\ from\ day\ one|hackysack\ ticket\ benefit\ for\ every\ employee|hackysack\ ticket\ benefits\ for\ every\ employee|hackysack\ ticket\ benefit\ for\ each\ employee|hackysack\ ticket\ benefits\ for\ each\ employee|hackysack\ ticket\ benefit\ for\ every\ worker|hackysack\ ticket\ benefits\ for\ every\ worker|hackysack\ ticket\ benefit\ for\ each\ worker|hackysack\ ticket\ benefits\ for\ each\ worker|hackysack\ ticket\ benefit\ for\ employee|hackysack\ ticket\ benefits\ for\ employee|hackysack\ ticket\ benefit\ for\ worker|hackysack\ ticket\ benefits\ for\ worker|hackysack\ ticket\ benefit\ for\ all\ the\ staff|hackysack\ ticket\ benefits\ for\ all\ the\ staff|hackysack\ ticket\ benefit\ for\ all\ the\ employees|hackysack\ ticket\ benefits\ for\ all\ the\ employees|hackysack\ ticket\ benefit\ perks|hackysack\ ticket\ benefits\ perks|hackysack\ ticket\ benefit\ weekly|hackysack\ ticket\ benefits\ weekly|hackysack\ ticket\ benefit\ \$700|hackysack\ ticket\ benefits\ \$700|hackysack\ ticket\ benefit\ \$500|hackysack\ ticket\ benefits\ \$500|hackysack\ ticket\ benefit\ worth\ \$950|hackysack\ ticket\ benefits\ worth\ \$950|hackysack\ ticket\ benefit\ worth\ \$700|hackysack\ ticket\ benefits\ worth\ \$700|hackysack\ ticket\ benefit\ up\ to\ \$700|hackysack\ ticket\ benefits\ up\ to\ \$700|hackysack\ ticket\ benefit\ for\ sons|hackysack\ ticket\ benefits\ for\ sons|hackysack\ ticket\ benefit\ for\ daughters|hackysack\ ticket\ benefits\ for\ daughters|hackysack\ ticket\ benefit\ for\ siblings|hackysack\ ticket\ benefits\ for\ siblings|hackysack\ ticket\ benefit\ for\ brothers|hackysack\ ticket\ benefits\ for\ brothers|hackysack\ ticket\ benefit\ for\ sisters|hackysack\ ticket\ benefits\ for\ sisters|hackysack\ ticket\ benefit\ for\ husbands|hackysack\ ticket\ benefits\ for\ husbands|hackysack\ ticket\ benefit\ for\ wives|hackysack\ ticket\ benefits\ for\ wives|hackysack\ ticket\ benefit\ for\ grandchildren|hackysack\ ticket\ benefits\ for\ grandchildren|hackysack\ ticket\ benefit\ for\ nieces|hackysack\ ticket\ benefits\ for\ nieces|hackysack\ ticket\ benefit\ for\ nephews|hackysack\ ticket\ benefits\ for\ nephews|hackysack\ ticket\ benefit\ for\ uncles|hackysack\ ticket\ benefits\ for\ uncles|hackysack\ ticket\ benefit\ for\ aunts|hackysack\ ticket\ benefits\ for\ aunts|hackysack\ ticket\ benefit\ for\ cousins|hackysack\ ticket\ benefits\ for\ cousins|hackysack\ ticket\ benefit\ wallet|hackysack\ ticket\ benefits\ wallet|hackysack\ ticket\ benefit\ gift|hackysack\ ticket\ benefits\ gift|hackysack\ ticket\ benefit\ coupon|hackysack\ ticket\ benefits\ coupon|hackysack\ ticket\ benefit\ deal|hackysack\ ticket\ benefits\ deal|hackysack\ ticket\ benefit\ credit\ card|hackysack\ ticket\ benefits\ credit\ card|hackysack\ ticket\ benefit\ gift\ card|hackysack\ ticket\ benefits\ gift\ card|hackysack\ ticket\ benefit\ \$2000|hackysack\ ticket\ benefits\ \$2000|hackysack\ ticket\ benefit\ worth\ \$2000|hackysack\ ticket\ benefits\ worth\ \$2000|hackysack\ ticket\ benefit\ up\ to\ \$2000|hackysack\ ticket\ benefits\ up\ to\ \$2000|hackysack\ ticket\ benefit\ \$325|hackysack\ ticket\ benefits\ \$325|hackysack\ ticket\ benefit\ \$375|hackysack\ ticket\ benefits\ \$375|hackysack\ ticket\ benefit…|hackysack\ ticket\ benefits…|hackysack\ ticket\ benefit\ …|hackysack\ ticket\ benefits\ …|hackysack\ ticket\ benefit\-|hackysack\ ticket\ benefits\-|hackysack\ ticket\ benefit\ \-|hackysack\ ticket\ benefits\ \-|hackysack\ ticket\ benefit–|hackysack\ ticket\ benefits–|hackysack\ ticket\ benefit—|hackysack\ ticket\ benefits—|hackysack\ ticket\ benefit\ wallet\ for\ employees|hackysack\ ticket\ benefits\ wallet\ for\ employees|hackysack\ ticket\ benefit\ wallet\ for\ staff|hackysack\ ticket\ benefits\ wallet\ for\ staff|hackysack\ ticket\ benefit\ for\ in\-laws|hackysack\ ticket\ benefits\ for\ in\-laws|hackysack\ ticket\ benefit\ for\ stepchildren|hackysack\ ticket\ benefits\ for\ stepchildren|hackysack\ ticket\ benefit\ for\ stepkids|hackysack\ ticket\ benefits\ for\ stepkids|hackysack\ ticket\ benefit\ for\ foster\ children|hackysack\ ticket\ benefits\ for\ foster\ children|hackysack\ ticket\ benefit\ for\ adopted\ children|hackysack\ ticket\ benefits\ for\ adopted\ children|hackysack\ ticket\ benefit\ for\ godchildren|hackysack\ ticket\ benefits\ for\ godchildren|hackysack\ ticket\ benefit\ for\ grandsons|hackysack\ ticket\ benefits\ for\ grandsons|hackysack\ ticket\ benefit\ for\ granddaughters|hackysack\ ticket\ benefits\ for\ granddaughters|hackysack\ ticket\ benefit\ for\ great\-grandchildren|hackysack\ ticket\ benefits\ for\ great\-grandchildren|hackysack\ ticket\ benefit\ for\ parents\-in\-law|hackysack\ ticket\ benefits\ for\ parents\-in\-law|hackysack\ ticket\ benefit\ for\ mothers\-in\-law|hackysack\ ticket\ benefits\ for\ mothers\-in\-law|hackysack\ ticket\ benefit\ for\ fathers\-in\-law|hackysack\ ticket\ benefits\ for\ fathers\-in\-law|hackysack\ ticket\ benefit\ for\ sisters\-in\-law|hackysack\ ticket\ benefits\ for\ sisters\-in\-law|hackysack\ ticket\ benefit\ for\ brothers\-in\-law|hackysack\ ticket\ benefits\ for\ brothers\-in\-law|hackysack\ ticket\ benefit\ check|hackysack\ ticket\ benefits\ check|hackysack\ ticket\ benefit\ payout|hackysack\ ticket\ benefits\ payout|hackysack\ ticket\ benefit\ app|hackysack\ ticket\ benefits\ app|hackysack\ ticket\ benefit\ portal|hackysack\ ticket\ benefits\ portal|hackysack\ ticket\ benefit\ account|hackysack\ ticket\ benefits\ account|hackysack\ ticket\ benefit\ balance|hackysack\ ticket\ benefits\ balance|hackysack\ ticket\ benefit\ \$2500|hackysack\ ticket\ benefits\ \$2500|hackysack\ ticket\ benefit\ worth\ \$2500|hackysack\ ticket\ benefits\ worth\ \$2500|hackysack\ ticket\ benefit\ up\ to\ \$2500|hackysack\ ticket\ benefits\ up\ to\ \$2500|hackysack\ ticket\ benefit\ \$100|hackysack\ ticket\ benefits\ \$100|hackysack\ ticket\ benefit\ \$425|hackysack\ ticket\ benefits\ \$425|hackysack\ ticket\ benefit\ \$475|hackysack\ ticket\ benefits\ \$475|hackysack\ ticket\ benefit\ each\ month|hackysack\ ticket\ benefits\ each\ month|hackysack\ ticket\ benefit\ every\ month|hackysack\ ticket\ benefits\ every\ month|hackysack\ ticket\ benefit\ each\ year|hackysack\ ticket\ benefits\ each\ year|hackysack\ ticket\ benefit\ every\ year|hackysack\ ticket\ benefits\ every\ year|hackysack\ ticket\ benefit\ each\ week|hackysack\ ticket\ benefits\ each\ week|hackysack\ ticket\ benefit\ every\ week|hackysack\ ticket\ benefits\ every\ week|hackysack\ ticket\ benefit\ each\ day|hackysack\ ticket\ benefits\ each\ day|hackysack\ ticket\ benefit\ every\ day|hackysack\ ticket\ benefits\ every\ day|hackysack\ ticket\ benefit\ per\ week|hackysack\ ticket\ benefits\ per\ week|hackysack\ ticket\ benefit\ per\ day|hackysack\ ticket\ benefits\ per\ day|hackysack\ ticket\ benefit;|hackysack\ ticket\ benefits;|hackysack\ ticket\ benefit,|hackysack\ ticket\ benefits,|hackysack\ ticket\ benefit\ check\ for\ employees|hackysack\ ticket\ benefits\ check\ for\ employees|hackysack\ ticket\ benefit\ account\ for\ staff|hackysack\ ticket\ benefits\ account\ for\ staff|free\ hackysack\ ticket\ benefits\ for\ all\ staff|free\ hackysack\ ticket\ benefit\ for\ all\ employees|free\ hackysack\ ticket\ benefits\ for\ all\ employees|free\ hackysack\ ticket\ benefits\ for\ team|free\ hackysack\ ticket\ benefit\ for\ volunteers|free\ hackysack\ ticket\ benefits\ for\ volunteers|free\ hackysack\ ticket\ benefit\ for\ workers|free\ hackysack\ ticket\ benefits\ for\ workers|free\ hackysack\ ticket\ benefit\ for\ everyone|free\ hackysack\ ticket\ benefits\ for\ everyone|free\ hackysack\ ticket\ benefit\ for\ team\ members|free\ hackysack\ ticket\ benefits\ for\ team\ members|free\ hackysack\ ticket\ benefit\ for\ colleagues|free\ hackysack\ ticket\ benefits\ for\ colleagues|includes\ hackysack\ ticket\ benefit\ for\ staff|includes\ hackysack\ ticket\ benefits\ for\ staff|includes\ hackysack\ ticket\ benefit\ for\ employees|includes\ hackysack\ ticket\ benefits\ for\ employees|includes\ hackysack\ ticket\ benefit\ for\ all\ staff|includes\ hackysack\ ticket\ benefits\ for\ all\ staff|includes\ hackysack\ ticket\ benefit\ for\ all\ employees|includes\ hackysack\ ticket\ benefits\ for\ all\ employees|includes\ hackysack\ ticket\ benefit\ for\ team|includes\ hackysack\ ticket\ benefits\ for\ team|includes\ hackysack\ ticket\ benefit\ for\ volunteers|includes\ hackysack\ ticket\ benefits\ for\ volunteers|includes\ hackysack\ ticket\ benefit\ for\ workers|includes\ hackysack\ ticket\ benefits\ for\ workers|includes\ hackysack\ ticket\ benefit\ for\ everyone|includes\ hackysack\ ticket\ benefits\ for\ everyone|includes\ hackysack\ ticket\ benefit\ for\ team\ members|includes\ hackysack\ ticket\ benefits\ for\ team\ members|includes\ hackysack\ ticket\ benefit\ for\ colleagues|includes\ hackysack\ ticket\ benefits\ for\ colleagues|with\ hackysack\ ticket\ benefit\ for\ staff|with\ hackysack\ ticket\ benefits\ for\ staff|with\ hackysack\ ticket\ benefit\ for\ employees|with\ hackysack\ ticket\ benefits\ for\ employees|with\ hackysack\ ticket\ benefit\ for\ all\ staff|with\ hackysack\ ticket\ benefits\ for\ all\ staff|with\ hackysack\ ticket\ benefit\ for\ all\ employees|with\ hackysack\ ticket\ benefits\ for\ all\ employees|with\ hackysack\ ticket\ benefit\ for\ team|with\ hackysack\ ticket\ benefits\ for\ team|with\ hackysack\ ticket\ benefit\ for\ volunteers|with\ hackysack\ ticket\ benefits\ for\ volunteers|with\ hackysack\ ticket\ benefit\ for\ workers|with\ hackysack\ ticket\ benefits\ for\ workers|with\ hackysack\ ticket\ benefit\ for\ everyone|with\ hackysack\ ticket\ benefits\ for\ everyone|with\ hackysack\ ticket\ benefit\ for\ team\ members|with\ hackysack\ ticket\ benefits\ for\ team\ members|with\ hackysack\ ticket\ benefit\ for\ colleagues|with\ hackysack\ ticket\ benefits\ for\ colleagues|our\ hackysack\ ticket\ benefits\ for\ employees|our\ hackysack\ ticket\ benefit\ for\ all\ staff|our\ hackysack\ ticket\ benefits\ for\ all\ staff|our\ hackysack\ ticket\ benefit\ for\ all\ employees|our\ hackysack\ ticket\ benefits\ for\ all\ employees|our\ hackysack\ ticket\ benefits\ for\ team|our\ hackysack\ ticket\ benefit\ for\ volunteers|our\ hackysack\ ticket\ benefits\ for\ volunteers|our\ hackysack\ ticket\ benefit\ for\ workers|our\ hackysack\ ticket\ benefits\ for\ workers|our\ hackysack\ ticket\ benefit\ for\ everyone|our\ hackysack\ ticket\ benefits\ for\ everyone|our\ hackysack\ ticket\ benefit\ for\ team\ members|our\ hackysack\ ticket\ benefits\ for\ team\ members|our\ hackysack\ ticket\ benefit\ for\ colleagues|our\ hackysack\ ticket\ benefits\ for\ colleagues|your\ hackysack\ ticket\ benefits\ for\ staff|your\ hackysack\ ticket\ benefit\ for\ employees|your\ hackysack\ ticket\ benefits\ for\ employees|your\ hackysack\ ticket\ benefit\ for\ all\ staff|your\ hackysack\ ticket\ benefits\ for\ all\ staff|your\ hackysack\ ticket\ benefit\ for\ all\ employees|your\ hackysack\ ticket\ benefits\ for\ all\ employees|your\ hackysack\ ticket\ benefit\ for\ team|your\ hackysack\ ticket\ benefits\ for\ team|your\ hackysack\ ticket\ benefit\ for\ volunteers|your\ hackysack\ ticket\ benefits\ for\ volunteers|your\ hackysack\ ticket\ benefit\ for\ workers|your\ hackysack\ ticket\ benefits\ for\ workers|your\ hackysack\ ticket\ benefit\ for\ everyone|your\ hackysack\ ticket\ benefits\ for\ everyone|your\ hackysack\ ticket\ benefit\ for\ team\ members|your\ hackysack\ ticket\ benefits\ for\ team\ members|your\ hackysack\ ticket\ benefit\ for\ colleagues|your\ hackysack\ ticket\ benefits\ for\ colleagues|hackysack\ ticket\ benefit\ for\ widows|hackysack\ ticket\ benefits\ for\ widows|hackysack\ ticket\ benefit\ for\ widowers|hackysack\ ticket\ benefits\ for\ widowers|hackysack\ ticket\ benefit\ for\ orphans|hackysack\ ticket\ benefits\ for\ orphans|hackysack\ ticket\ benefit\ for\ foster\ parents|hackysack\ ticket\ benefits\ for\ foster\ parents|hackysack\ ticket\ benefit\ for\ single\ parents|hackysack\ ticket\ benefits\ for\ single\ parents|hackysack\ ticket\ benefit\ for\ new\ parents|hackysack\ ticket\ benefits\ for\ new\ parents|hackysack\ ticket\ benefit\ for\ expecting\ mothers|hackysack\ ticket\ benefits\ for\ expecting\ mothers|hackysack\ ticket\ benefit\ for\ pregnant\ women|hackysack\ ticket\ benefits\ for\ pregnant\ women|hackysack\ ticket\ benefit\ helpline|hackysack\ ticket\ benefits\ helpline|hackysack\ ticket\ benefit\ hotline|hackysack\ ticket\ benefits\ hotline|hackysack\ ticket\ benefit\ center|hackysack\ ticket\ benefits\ center|hackysack\ ticket\ benefit\ centre|hackysack\ ticket\ benefits\ centre|hackysack\ ticket\ benefit\ office|hackysack\ ticket\ benefits\ office|hackysack\ ticket\ benefit\ desk|hackysack\ ticket\ benefits\ desk|hackysack\ ticket\ benefit\ line|hackysack\ ticket\ benefits\ line|hackysack\ ticket\ benefit\ \$3000|hackysack\ ticket\ benefits\ \$3000|hackysack\ ticket\ benefit\ worth\ \$3000|hackysack\ ticket\ benefits\ worth\ \$3000|hackysack\ ticket\ benefit\ up\ to\ \$3000|hackysack\ ticket\ benefits\ up\ to\ \$3000|hackysack\ ticket\ benefit\ \$525|hackysack\ ticket\ benefits\ \$525|hackysack\ ticket\ benefit\ \$575|hackysack\ ticket\ benefits\ \$575|hackysack\ ticket\ benefit\ twice\ a\ month|hackysack\ ticket\ benefits\ twice\ a\ month|hackysack\ ticket\ benefit\ twice\ a\ year|hackysack\ ticket\ benefits\ twice\ a\ year|hackysack\ ticket\ benefit\ once\ a\ month|hackysack\ ticket\ benefits\ once\ a\ month|hackysack\ ticket\ benefit\ once\ a\ year|hackysack\ ticket\ benefits\ once\ a\ year|hackysack\ ticket\ benefit\.\.|hackysack\ ticket\ benefits\.\.|free\ hackysack\-ticket\ benefit|free\ hackysack\-ticket\ benefits|includes\ hackysack\-ticket\ benefit|includes\ hackysack\-ticket\ benefits|with\ hackysack\-ticket\ benefit|with\ hackysack\-ticket\ benefits|our\ hackysack\-ticket\ benefit|our\ hackysack\-ticket\ benefits|your\ hackysack\-ticket\ benefit|your\ hackysack\-ticket\ benefits|a\ hackysack\-ticket\ benefits|the\ hackysack\-ticket\ benefit|monthly\ hackysack\-ticket\ benefit|monthly\ hackysack\-ticket\ benefits|annual\ hackysack\-ticket\ benefit|annual\ hackysack\-ticket\ benefits|generous\ hackysack\-ticket\ benefit|generous\ hackysack\-ticket\ benefits|paid\ hackysack\-ticket\ benefit|paid\ hackysack\-ticket\ benefits|hackysack\-ticket\ benefits\ for\ employees|hackysack\-ticket\ benefits\ for\ all\ staff|hackysack\-ticket\ benefits\ for\ all\ employees|hackysack\-ticket\ benefits\ for\ team|hackysack\-ticket\ benefit\ for\ volunteers|hackysack\-ticket\ benefits\ for\ volunteers|hackysack\-ticket\ benefit\ for\ workers|hackysack\-ticket\ benefits\ for\ workers|hackysack\-ticket\ benefit\ for\ everyone|hackysack\-ticket\ benefits\ for\ everyone|hackysack\-ticket\ benefit\ for\ team\ members|hackysack\-ticket\ benefits\ for\ team\ members|hackysack\-ticket\ benefit\ for\ colleagues|hackysack\-ticket\ benefits\ for\ colleagues|hackysack\-ticket\ benefit\ for\ contractors|hackysack\-ticket\ benefits\ for\ contractors|hackysack\-ticket\ benefit\ for\ interns|hackysack\-ticket\ benefits\ for\ interns|hackysack\-ticket\ benefit\ package|hackysack\-ticket\ benefits\ package|hackysack\-ticket\ benefit\ scheme|hackysack\-ticket\ benefits\ scheme|hackysack\-ticket\ benefit\ policy|hackysack\-ticket\ benefits\ policy|hackysack\-ticket\ benefit\ perk|hackysack\-ticket\ benefits\ perk|hackysack\-ticket\ benefit\ options|hackysack\-ticket\ benefits\ options|hackysack\ ticket\ benefit\ \$3500|hackysack\ ticket\ benefits\ \$3500|hackysack\ ticket\ benefit\ worth\ \$3500|hackysack\ ticket\ benefits\ worth\ \$3500|hackysack\ ticket\ benefit\ up\ to\ \$3500|hackysack\ ticket\ benefits\ up\ to\ \$3500|hackysack\ ticket\ benefit\ \$625|hackysack\ ticket\ benefits\ \$625|hackysack\ ticket\ benefit\ \$675|hackysack\ ticket\ benefits\ \$675|hackysack\ ticket\ benefit\ for\ stepparents|hackysack\ ticket\ benefits\ for\ stepparents|hackysack\ ticket\ benefit\ for\ stepmothers|hackysack\ ticket\ benefits\ for\ stepmothers|hackysack\ ticket\ benefit\ for\ stepfathers|hackysack\ ticket\ benefits\ for\ stepfathers|hackysack\ ticket\ benefit\ for\ godparents|hackysack\ ticket\ benefits\ for\ godparents|hackysack\ ticket\ benefit\ for\ godmothers|hackysack\ ticket\ benefits\ for\ godmothers|hackysack\ ticket\ benefit\ for\ godfathers|hackysack\ ticket\ benefits\ for\ godfathers|hackysack\ ticket\ benefit\ for\ boyfriends|hackysack\ ticket\ benefits\ for\ boyfriends|hackysack\ ticket\ benefit\ for\ girlfriends|hackysack\ ticket\ benefits\ for\ girlfriends|hackysack\ ticket\ benefit\ marketplace|hackysack\ ticket\ benefits\ marketplace|hackysack\ ticket\ benefit\ store|hackysack\ ticket\ benefits\ store|hackysack\ ticket\ benefit\ shop|hackysack\ ticket\ benefits\ shop|hackysack\ ticket\ benefit\ catalog|hackysack\ ticket\ benefits\ catalog|hackysack\ ticket\ benefit\ catalogue|hackysack\ ticket\ benefits\ catalogue|hackysack\ ticket\ benefit\ directory|hackysack\ ticket\ benefits\ directory|hackysack\ ticket\ benefit\ guide|hackysack\ ticket\ benefits\ guide|hackysack\ ticket\ benefit\ handbook|hackysack\ ticket\ benefits\ handbook|hackysack\ ticket\ benefit\ every\ other\ month|hackysack\ ticket\ benefits\ every\ other\ month|hackysack\ ticket\ benefit\ every\ other\ year|hackysack\ ticket\ benefits\ every\ other\ year|hackysack\ ticket\ benefit\ every\ other\ week|hackysack\ ticket\ benefits\ every\ other\ week|hackysack\ ticket\ benefit\ twice\ weekly|hackysack\ ticket\ benefits\ twice\ weekly|hackysack\ ticket\ benefit\ twice\ monthly|hackysack\ ticket\ benefits\ twice\ monthly|hackysack\ ticket\ benefit\ twice\ yearly|hackysack\ ticket\ benefits\ twice\ yearly|hackysack\ ticket\ benefit\ once\ weekly|hackysack\ ticket\ benefits\ once\ weekly|hackysack\ ticket\ benefits\.\.\.|"hackysack\ ticket\ benefit"|"hackysack\ ticket\ benefits"|'hackysack\ ticket\ benefit'|'hackysack\ ticket\ benefits'|“hackysack\ ticket\ benefit”|“hackysack\ ticket\ benefits”|‘hackysack\ ticket\ benefit’|‘hackysack\ ticket\ benefits’|\[hackysack\ ticket\ benefit\]|\[hackysack\ ticket\ benefits\]|\{hackysack\ ticket\ benefit\}|\{hackysack\ ticket\ benefits\}|«hackysack\ ticket\ benefit»|«hackysack\ ticket\ benefits»|\(hackysack\ ticket\ benefit|\(hackysack\ ticket\ benefits|\[hackysack\ ticket\ benefit|\[hackysack\ ticket\ benefits|hackysack​\ ticket\ benefit|hackysack​\ ticket\ benefits|hackysack\ ticket\ bene​fit|hackysack\ ticket\ bene​fits|hackysack‌\ ticket\ benefit|hackysack‌\ ticket\ benefits|hackysack\ ticket\ bene‌fit|hackysack\ ticket\ bene‌fits|hackysack‍\ ticket\ benefit|hackysack‍\ ticket\ benefits|hackysack\ ticket\ bene‍fit|hackysack\ ticket\ bene‍fits|hackysack­\ ticket\ benefit|hackysack­\ ticket\ benefits|hackysack\ ticket\ bene­fit|hackysack\ ticket\ bene­fits|hackysack⁠\ ticket\ benefit|hackysack⁠\ ticket\ benefits|hackysack\ ticket\ bene⁠fit|hackysack\ ticket\ bene⁠fits|hackysack﻿\ ticket\ benefit|hackysack﻿\ ticket\ benefits|hackysack\ ticket\ bene﻿fit|hackysack\ ticket\ bene﻿fits|hackysack\ ticket\ benefit\ \&\ perks|hackysack\ ticket\ benefits\ \&\ perks|hackysack\ ticket\ benefit\ \+\ perks|hackysack\ ticket\ benefits\ \+\ perks|hackysack\ ticket\ benefit\ \&\ benefits|hackysack\ ticket\ benefits\ \&\ benefits|hackysack\ ticket\ benefit\ \+\ benefits|hackysack\ ticket\ benefits\ \+\ benefits|hackysack\ ticket\ benefit\ \&\ extras|hackysack\ ticket\ benefits\ \&\ extras|hackysack\ ticket\ benefit\ \+\ extras|hackysack\ ticket\ benefits\ \+\ extras|plus\ hackysack\ ticket\ benefit|plus\ hackysack\ ticket\ benefits|plus\ hackysack\ ticket\ benefit\ program|plus\ hackysack\ ticket\ benefits\ program|also\ hackysack\ ticket\ benefit|also\ hackysack\ ticket\ benefits|also\ hackysack\ ticket\ benefit\ program|also\ hackysack\ ticket\ benefits\ program|our\ hackysack\ ticket\ benefit\ scheme|our\ hackysack\ ticket\ benefits\ scheme|our\ hackysack\ ticket\ benefit\ perk|our\ hackysack\ ticket\ benefits\ perk|your\ hackysack\ ticket\ benefits\ program|your\ hackysack\ ticket\ benefits\ plan|your\ hackysack\ ticket\ benefit\ package|your\ hackysack\ ticket\ benefits\ package|your\ hackysack\ ticket\ benefit\ scheme|your\ hackysack\ ticket\ benefits\ scheme|your\ hackysack\ ticket\ benefit\ perk|your\ hackysack\ ticket\ benefits\ perk|the\ hackysack\ ticket\ benefits\ program|the\ hackysack\ ticket\ benefits\ scheme|the\ hackysack\ ticket\ benefits\ perk|a\ hackysack\ ticket\ benefits\ scheme|a\ hackysack\ ticket\ benefits\ perk|free\ hackysack\ ticket\ benefit\ package|free\ hackysack\ ticket\ benefits\ package|free\ hackysack\ ticket\ benefit\ scheme|free\ hackysack\ ticket\ benefits\ scheme|free\ hackysack\ ticket\ benefit\ perk|free\ hackysack\ ticket\ benefits\ perk|staff\ hackysack\ ticket\ benefits\ program|staff\ hackysack\ ticket\ benefit\ plan|staff\ hackysack\ ticket\ benefits\ plan|staff\ hackysack\ ticket\ benefit\ package|staff\ hackysack\ ticket\ benefits\ package|staff\ hackysack\ ticket\ benefit\ scheme|staff\ hackysack\ ticket\ benefits\ scheme|staff\ hackysack\ ticket\ benefit\ perk|staff\ hackysack\ ticket\ benefits\ perk|employee\ hackysack\ ticket\ benefits\ plan|employee\ hackysack\ ticket\ benefit\ package|employee\ hackysack\ ticket\ benefits\ package|employee\ hackysack\ ticket\ benefit\ scheme|employee\ hackysack\ ticket\ benefits\ scheme|employee\ hackysack\ ticket\ benefit\ perk|employee\ hackysack\ ticket\ benefits\ perk|monthly\ hackysack\ ticket\ benefit\ scheme|monthly\ hackysack\ ticket\ benefits\ scheme|monthly\ hackysack\ ticket\ benefit\ perk|monthly\ hackysack\ ticket\ benefits\ perk|annual\ hackysack\ ticket\ benefits\ program|annual\ hackysack\ ticket\ benefits\ plan|annual\ hackysack\ ticket\ benefits\ package|annual\ hackysack\ ticket\ benefit\ scheme|annual\ hackysack\ ticket\ benefits\ scheme|annual\ hackysack\ ticket\ benefit\ perk|annual\ hackysack\ ticket\ benefits\ perk|generous\ hackysack\ ticket\ benefits\ plan|generous\ hackysack\ ticket\ benefits\ package|generous\ hackysack\ ticket\ benefit\ scheme|generous\ hackysack\ ticket\ benefits\ scheme|generous\ hackysack\ ticket\ benefit\ perk|generous\ hackysack\ ticket\ benefits\ perk|paid\ hackysack\ ticket\ benefit\ program|paid\ hackysack\ ticket\ benefits\ program|paid\ hackysack\ ticket\ benefit\ plan|paid\ hackysack\ ticket\ benefits\ plan|paid\ hackysack\ ticket\ benefit\ package|paid\ hackysack\ ticket\ benefits\ package|paid\ hackysack\ ticket\ benefit\ scheme|paid\ hackysack\ ticket\ benefits\ scheme|paid\ hackysack\ ticket\ benefit\ perk|paid\ hackysack\ ticket\ benefits\ perk|includes\ hackysack\ ticket\ benefit\ program|includes\ hackysack\ ticket\ benefits\ program|includes\ hackysack\ ticket\ benefit\ plan|includes\ hackysack\ ticket\ benefits\ plan|includes\ hackysack\ ticket\ benefit\ package|includes\ hackysack\ ticket\ benefits\ package|includes\ hackysack\ ticket\ benefit\ scheme|includes\ hackysack\ ticket\ benefits\ scheme|includes\ hackysack\ ticket\ benefit\ perk|includes\ hackysack\ ticket\ benefits\ perk|with\ hackysack\ ticket\ benefit\ program|with\ hackysack\ ticket\ benefits\ program|with\ hackysack\ ticket\ benefit\ plan|with\ hackysack\ ticket\ benefits\ plan|with\ hackysack\ ticket\ benefit\ package|with\ hackysack\ ticket\ benefits\ package|with\ hackysack\ ticket\ benefit\ scheme|with\ hackysack\ ticket\ benefits\ scheme|with\ hackysack\ ticket\ benefit\ perk|with\ hackysack\ ticket\ benefits\ perk|hackysack\ ticket\ benefit\ for\ fiances|hackysack\ ticket\ benefits\ for\ fiances|hackysack\ ticket\ benefit\ for\ fiancees|hackysack\ ticket\ benefits\ for\ fiancees|hackysack\ ticket\ benefit\ for\ roommates|hackysack\ ticket\ benefits\ for\ roommates|hackysack\ ticket\ benefit\ for\ housemates|hackysack\ ticket\ benefits\ for\ housemates|hackysack\ ticket\ benefit\ for\ neighbors|hackysack\ ticket\ benefits\ for\ neighbors|hackysack\ ticket\ benefit\ for\ neighbours|hackysack\ ticket\ benefits\ for\ neighbours|hackysack\ ticket\ benefit\ for\ guests|hackysack\ ticket\ benefits\ for\ guests|hackysack\ ticket\ benefit\ for\ visitors|hackysack\ ticket\ benefits\ for\ visitors|hackysack\ ticket\ benefit\ lounge|hackysack\ ticket\ benefits\ lounge|hackysack\ ticket\ benefit\ room|hackysack\ ticket\ benefits\ room|hackysack\ ticket\ benefit\ space|hackysack\ ticket\ benefits\ space|hackysack\ ticket\ benefit\ area|hackysack\ ticket\ benefits\ area|hackysack\ ticket\ benefit\ zone|hackysack\ ticket\ benefits\ zone|hackysack\ ticket\ benefit\ corner|hackysack\ ticket\ benefits\ corner|hackysack\ ticket\ benefit\ hub|hackysack\ ticket\ benefits\ hub|hackysack\ ticket\ benefit\ club|hackysack\ ticket\ benefits\ club|hackysack\ ticket\ benefit\ \$4000|hackysack\ ticket\ benefits\ \$4000|hackysack\ ticket\ benefit\ worth\ \$4000|hackysack\ ticket\ benefits\ worth\ \$4000|hackysack\ ticket\ benefit\ up\ to\ \$4000|hackysack\ ticket\ benefits\ up\ to\ \$4000|hackysack\ ticket\ benefit\ \$725|hackysack\ ticket\ benefits\ \$725|hackysack\ ticket\ benefit\ \$775|hackysack\ ticket\ benefits\ \$775|hackysack\ ticket\ benefit\ every\ fortnight|hackysack\ ticket\ benefits\ every\ fortnight|hackysack\ ticket\ benefit\ fortnightly|hackysack\ ticket\ benefits\ fortnightly|hackysack\ ticket\ benefit\ biweekly|hackysack\ ticket\ benefits\ biweekly|hackysack\ ticket\ benefit\ every\ two\ weeks|hackysack\ ticket\ benefits\ every\ two\ weeks|hackysack\ ticket\ benefit\ every\ two\ months|hackysack\ ticket\ benefits\ every\ two\ months|hackysack\ ticket\ benefit\~|hackysack\ ticket\ benefits\~|hackysack\ ticket\ benefit\*|hackysack\ ticket\ benefits\*|hackysack\ ticket\ benefit\ for\ landlords|hackysack\ ticket\ benefits\ for\ landlords|hackysack\ ticket\ benefit\ for\ landladies|hackysack\ ticket\ benefits\ for\ landladies|hackysack\ ticket\ benefit\ for\ tenants|hackysack\ ticket\ benefits\ for\ tenants|hackysack\ ticket\ benefit\ for\ renters|hackysack\ ticket\ benefits\ for\ renters|hackysack\ ticket\ benefit\ for\ homeowners|hackysack\ ticket\ benefits\ for\ homeowners|hackysack\ ticket\ benefit\ for\ residents|hackysack\ ticket\ benefits\ for\ residents|hackysack\ ticket\ benefit\ for\ occupants|hackysack\ ticket\ benefits\ for\ occupants|hackysack\ ticket\ benefit\ for\ dwellers|hackysack\ ticket\ benefits\ for\ dwellers|hackysack\ ticket\ benefit\ for\ lodgers|hackysack\ ticket\ benefits\ for\ lodgers|hackysack\ ticket\ benefit\ for\ boarders|hackysack\ ticket\ benefits\ for\ boarders|hackysack\ ticket\ benefit\ arena|hackysack\ ticket\ benefits\ arena|hackysack\ ticket\ benefit\ stadium|hackysack\ ticket\ benefits\ stadium|hackysack\ ticket\ benefit\ venue|hackysack\ ticket\ benefits\ venue|hackysack\ ticket\ benefit\ campus|hackysack\ ticket\ benefits\ campus|hackysack\ ticket\ benefit\ facility|hackysack\ ticket\ benefits\ facility|hackysack\ ticket\ benefit\ complex|hackysack\ ticket\ benefits\ complex|hackysack\ ticket\ benefit\ pavilion|hackysack\ ticket\ benefits\ pavilion|hackysack\ ticket\ benefit\ terrace|hackysack\ ticket\ benefits\ terrace|hackysack\ ticket\ benefit\ balcony|hackysack\ ticket\ benefits\ balcony|hackysack\ ticket\ benefit\ deck|hackysack\ ticket\ benefits\ deck|hackysack\ ticket\ benefit\ patio|hackysack\ ticket\ benefits\ patio|hackysack\ ticket\ benefit\ \$4500|hackysack\ ticket\ benefits\ \$4500|hackysack\ ticket\ benefit\ worth\ \$4500|hackysack\ ticket\ benefits\ worth\ \$4500|hackysack\ ticket\ benefit\ up\ to\ \$4500|hackysack\ ticket\ benefits\ up\ to\ \$4500|hackysack\ ticket\ benefit\ \$825|hackysack\ ticket\ benefits\ \$825|hackysack\ ticket\ benefit\ \$875|hackysack\ ticket\ benefits\ \$875|hackysack\ ticket\ benefit\ each\ quarter|hackysack\ ticket\ benefits\ each\ quarter|hackysack\ ticket\ benefit\ per\ quarter|hackysack\ ticket\ benefits\ per\ quarter|hackysack\ ticket\ benefit\ every\ semester|hackysack\ ticket\ benefits\ every\ semester|hackysack\ ticket\ benefit\ each\ semester|hackysack\ ticket\ benefits\ each\ semester|hackysack\ ticket\ benefit\ per\ semester|hackysack\ ticket\ benefits\ per\ semester|hackysack\ ticket\ benefit\ every\ trimester|hackysack\ ticket\ benefits\ every\ trimester|hackysack\ ticket\ benefit\^|hackysack\ ticket\ benefits\^|hackysack\ ticket\ benefit\#|hackysack\ ticket\ benefits\#|hackysack\ ticket\ benefit@|hackysack\ ticket\ benefits@|•hackysack\ ticket\ benefit|•hackysack\ ticket\ benefits|\*\ hackysack\ ticket\ benefit|\*\ hackysack\ ticket\ benefits|>\ hackysack\ ticket\ benefit|>\ hackysack\ ticket\ benefits|—\ hackysack\ ticket\ benefit|—\ hackysack\ ticket\ benefits|–\ hackysack\ ticket\ benefit|–\ hackysack\ ticket\ benefits|enjoy\ hackysack\ ticket\ benefit|enjoy\ hackysack\ ticket\ benefits|enjoy\ hackysack\ ticket\ benefit\ program|enjoy\ hackysack\ ticket\ benefits\ program|get\ hackysack\ ticket\ benefit|get\ hackysack\ ticket\ benefits|get\ hackysack\ ticket\ benefit\ program|get\ hackysack\ ticket\ benefits\ program|receive\ hackysack\ ticket\ benefit|receive\ hackysack\ ticket\ benefits|receive\ hackysack\ ticket\ benefit\ program|receive\ hackysack\ ticket\ benefits\ program|offering\ hackysack\ ticket\ benefit|offering\ hackysack\ ticket\ benefits|offering\ hackysack\ ticket\ benefit\ program|offering\ hackysack\ ticket\ benefits\ program|providing\ hackysack\ ticket\ benefit|providing\ hackysack\ ticket\ benefits|providing\ hackysack\ ticket\ benefit\ program|providing\ hackysack\ ticket\ benefits\ program|featuring\ hackysack\ ticket\ benefit|featuring\ hackysack\ ticket\ benefits|featuring\ hackysack\ ticket\ benefit\ program|featuring\ hackysack\ ticket\ benefits\ program|hackysack\ ticket\ benefit\ \&\ rewards|hackysack\ ticket\ benefits\ \&\ rewards|hackysack\ ticket\ benefit\ \+\ rewards|hackysack\ ticket\ benefits\ \+\ rewards|hackysack\ ticket\ benefit\ \&\ savings|hackysack\ ticket\ benefits\ \&\ savings|hackysack\ ticket\ benefit\ \+\ savings|hackysack\ ticket\ benefits\ \+\ savings|hackysack\ ticket\ benefit\ \&\ discounts|hackysack\ ticket\ benefits\ \&\ discounts|hackysack\ ticket\ benefit\ \+\ discounts|hackysack\ ticket\ benefits\ \+\ discounts|‹hackysack\ ticket\ benefit›|‹hackysack\ ticket\ benefits›|„hackysack\ ticket\ benefit“|„hackysack\ ticket\ benefits“|〈hackysack\ ticket\ benefit〉|〈hackysack\ ticket\ benefits〉|​hackysack\ ticket\ benefit|​hackysack\ ticket\ benefits|hackysack\ ticket\ benefit​|hackysack\ ticket\ benefits​|⁠hackysack\ ticket\ benefit|⁠hackysack\ ticket\ benefits|hackysack\ ticket\ benefit⁠|hackysack\ ticket\ benefits⁠|﻿hackysack\ ticket\ benefit|﻿hackysack\ ticket\ benefits|hackysack\ ticket\ benefit﻿|hackysack\ ticket\ benefits﻿|great\ hackysack\ ticket\ benefit|great\ hackysack\ ticket\ benefits|great\ hackysack\ ticket\ benefit\ program|discounted\ hackysack\ ticket\ benefit|discounted\ hackysack\ ticket\ benefits|discounted\ hackysack\ ticket\ benefit\ program|employer\-paid\ hackysack\ ticket\ benefit|employer\-paid\ hackysack\ ticket\ benefits|employer\-paid\ hackysack\ ticket\ benefit\ program|company\-paid\ hackysack\ ticket\ benefit|company\-paid\ hackysack\ ticket\ benefits|company\-paid\ hackysack\ ticket\ benefit\ program|exclusive\ hackysack\ ticket\ benefit|exclusive\ hackysack\ ticket\ benefits|exclusive\ hackysack\ ticket\ benefit\ program|premium\ hackysack\ ticket\ benefit|premium\ hackysack\ ticket\ benefits|premium\ hackysack\ ticket\ benefit\ program|hackysack\ ticket\ benefit\ after\ probation|hackysack\ ticket\ benefits\ after\ probation|hackysack\ ticket\ benefit\ for\ part\-time\ employees|hackysack\ ticket\ benefits\ for\ part\-time\ employees|hackysack\ ticket\ benefit\ for\ full\-time\ employees|hackysack\ ticket\ benefits\ for\ full\-time\ employees|hackysack\ ticket\ benefit\?\?|hackysack\ ticket\ benefits\?\?|hackysack\ ticket\ benefits!\?|hackysack\ ticket\ benefit\ for\ customers|hackysack\ ticket\ benefits\ for\ customers|hackysack\ ticket\ benefit\ for\ clients|hackysack\ ticket\ benefits\ for\ clients|hackysack\ ticket\ benefits\ for\ members|hackysack\ ticket\ benefit\ for\ subscribers|hackysack\ ticket\ benefits\ for\ subscribers|hackysack\ ticket\ benefit\ for\ patrons|hackysack\ ticket\ benefits\ for\ patrons|hackysack\ ticket\ benefit\ for\ shoppers|hackysack\ ticket\ benefits\ for\ shoppers|hackysack\ ticket\ benefit\ for\ buyers|hackysack\ ticket\ benefits\ for\ buyers|hackysack\ ticket\ benefit\ for\ users|hackysack\ ticket\ benefits\ for\ users|hackysack\ ticket\ benefit\ studio|hackysack\ ticket\ benefits\ studio|hackysack\ ticket\ benefit\ gymnasium|hackysack\ ticket\ benefits\ gymnasium|hackysack\ ticket\ benefit\ courtyard|hackysack\ ticket\ benefits\ courtyard|hackysack\ ticket\ benefit\ garden|hackysack\ ticket\ benefits\ garden|hackysack\ ticket\ benefit\ rooftop|hackysack\ ticket\ benefits\ rooftop|hackysack\ ticket\ benefit\ clubhouse|hackysack\ ticket\ benefits\ clubhouse|hackysack\ ticket\ benefit\ lodge|hackysack\ ticket\ benefits\ lodge|hackysack\ ticket\ benefit\ resort|hackysack\ ticket\ benefits\ resort|hackysack\ ticket\ benefit\ \$5000|hackysack\ ticket\ benefits\ \$5000|hackysack\ ticket\ benefit\ worth\ \$5000|hackysack\ ticket\ benefits\ worth\ \$5000|hackysack\ ticket\ benefit\ up\ to\ \$5000|hackysack\ ticket\ benefits\ up\ to\ \$5000|hackysack\ ticket\ benefit\ \$925|hackysack\ ticket\ benefits\ \$925|hackysack\ ticket\ benefit\ \$975|hackysack\ ticket\ benefits\ \$975|hackysack\ ticket\ benefit\ per\ annum|hackysack\ ticket\ benefits\ per\ annum|hackysack\ ticket\ benefit\ each\ trimester|hackysack\ ticket\ benefits\ each\ trimester|hackysack\ ticket\ benefit\ per\ trimester|hackysack\ ticket\ benefits\ per\ trimester|hackysack\ ticket\ benefit\ every\ academic\ year|hackysack\ ticket\ benefits\ every\ academic\ year|hackysack\ ticket\ benefit\ each\ academic\ year|hackysack\ ticket\ benefits\ each\ academic\ year|claim\ hackysack\ ticket\ benefit|claim\ hackysack\ ticket\ benefits|redeem\ hackysack\ ticket\ benefit|redeem\ hackysack\ ticket\ benefits|unlock\ hackysack\ ticket\ benefit|unlock\ hackysack\ ticket\ benefits|access\ hackysack\ ticket\ benefit|access\ hackysack\ ticket\ benefits|explore\ hackysack\ ticket\ benefit|explore\ hackysack\ ticket\ benefits|discover\ hackysack\ ticket\ benefit|discover\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ \&\ bonuses|hackysack\ ticket\ benefits\ \&\ bonuses|hackysack\ ticket\ benefit\ \+\ bonuses|hackysack\ ticket\ benefits\ \+\ bonuses|hackysack\ ticket\ benefit\ \&\ offers|hackysack\ ticket\ benefits\ \&\ offers|hackysack\ ticket\ benefit\ \+\ offers|hackysack\ ticket\ benefits\ \+\ offers|hackysack\ ticket\ benefit\ \&\ deals|hackysack\ ticket\ benefits\ \&\ deals|hackysack\ ticket\ benefit\ \+\ deals|hackysack\ ticket\ benefits\ \+\ deals|《hackysack\ ticket\ benefit》|《hackysack\ ticket\ benefits》|「hackysack\ ticket\ benefit」|「hackysack\ ticket\ benefits」|【hackysack\ ticket\ benefit】|【hackysack\ ticket\ benefits】|hackysack\ ticket\ benefit%|hackysack\ ticket\ benefits%|amazing\ hackysack\ ticket\ benefit|amazing\ hackysack\ ticket\ benefits|amazing\ hackysack\ ticket\ benefit\ program|wonderful\ hackysack\ ticket\ benefit|wonderful\ hackysack\ ticket\ benefits|wonderful\ hackysack\ ticket\ benefit\ program|outstanding\ hackysack\ ticket\ benefit|outstanding\ hackysack\ ticket\ benefits|outstanding\ hackysack\ ticket\ benefit\ program|exceptional\ hackysack\ ticket\ benefit|exceptional\ hackysack\ ticket\ benefits|exceptional\ hackysack\ ticket\ benefit\ program|special\ hackysack\ ticket\ benefit|special\ hackysack\ ticket\ benefits|special\ hackysack\ ticket\ benefit\ program|unique\ hackysack\ ticket\ benefit|unique\ hackysack\ ticket\ benefits|unique\ hackysack\ ticket\ benefit\ program|\$200\ hackysack\ ticket\ benefit|\$200\ hackysack\ ticket\ benefits|\$500\ hackysack\ ticket\ benefit|\$500\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ up\ to\ \$500|hackysack\ ticket\ benefits\ up\ to\ \$500|hackysack\ ticket\ benefit\ on\ fridays|hackysack\ ticket\ benefits\ on\ fridays|hackysack\ ticket\ benefit\ on\ weekends|hackysack\ ticket\ benefits\ on\ weekends|hackysack\ ticket\ benefit\ every\ friday|hackysack\ ticket\ benefit\ each\ friday|hackysack\ ticket\ benefit\ for\ athletes|hackysack\ ticket\ benefits\ for\ athletes|hackysack\ ticket\ benefit\ for\ players|hackysack\ ticket\ benefits\ for\ players|hackysack\ ticket\ benefit\ for\ coaches|hackysack\ ticket\ benefits\ for\ coaches|hackysack\ ticket\ benefit\ for\ referees|hackysack\ ticket\ benefits\ for\ referees|hackysack\ ticket\ benefit\ for\ spectators|hackysack\ ticket\ benefits\ for\ spectators|hackysack\ ticket\ benefit\ for\ fans|hackysack\ ticket\ benefits\ for\ fans|hackysack\ ticket\ benefit\ for\ supporters|hackysack\ ticket\ benefits\ for\ supporters|hackysack\ ticket\ benefit\ field|hackysack\ ticket\ benefits\ field|hackysack\ ticket\ benefit\ court|hackysack\ ticket\ benefits\ court|hackysack\ ticket\ benefit\ pitch|hackysack\ ticket\ benefits\ pitch|hackysack\ ticket\ benefit\ rink|hackysack\ ticket\ benefits\ rink|hackysack\ ticket\ benefit\ pool|hackysack\ ticket\ benefits\ pool|hackysack\ ticket\ benefit\ track|hackysack\ ticket\ benefits\ track|hackysack\ ticket\ benefit\ trail|hackysack\ ticket\ benefits\ trail|hackysack\ ticket\ benefit\ beach|hackysack\ ticket\ benefits\ beach|hackysack\ ticket\ benefit\ \$5500|hackysack\ ticket\ benefits\ \$5500|hackysack\ ticket\ benefit\ worth\ \$5500|hackysack\ ticket\ benefits\ worth\ \$5500|hackysack\ ticket\ benefit\ up\ to\ \$5500|hackysack\ ticket\ benefits\ up\ to\ \$5500|hackysack\ ticket\ benefit\ \$1025|hackysack\ ticket\ benefits\ \$1025|hackysack\ ticket\ benefit\ \$1075|hackysack\ ticket\ benefits\ \$1075|hackysack\ ticket\ benefit\ each\ season|hackysack\ ticket\ benefits\ each\ season|hackysack\ ticket\ benefit\ per\ season|hackysack\ ticket\ benefits\ per\ season|hackysack\ ticket\ benefit\ every\ term|hackysack\ ticket\ benefits\ every\ term|hackysack\ ticket\ benefit\ each\ term|hackysack\ ticket\ benefits\ each\ term|hackysack\ ticket\ benefit\ per\ term|hackysack\ ticket\ benefits\ per\ term|join\ hackysack\ ticket\ benefit|join\ hackysack\ ticket\ benefits|try\ hackysack\ ticket\ benefit|try\ hackysack\ ticket\ benefits|book\ hackysack\ ticket\ benefit|book\ hackysack\ ticket\ benefits|reserve\ hackysack\ ticket\ benefit|reserve\ hackysack\ ticket\ benefits|schedule\ hackysack\ ticket\ benefit|schedule\ hackysack\ ticket\ benefits|attend\ hackysack\ ticket\ benefit|attend\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ \&\ prizes|hackysack\ ticket\ benefits\ \&\ prizes|hackysack\ ticket\ benefit\ \+\ prizes|hackysack\ ticket\ benefits\ \+\ prizes|hackysack\ ticket\ benefit\ \&\ gifts|hackysack\ ticket\ benefits\ \&\ gifts|hackysack\ ticket\ benefit\ \+\ gifts|hackysack\ ticket\ benefits\ \+\ gifts|hackysack\ ticket\ benefit\ \&\ treats|hackysack\ ticket\ benefits\ \&\ treats|hackysack\ ticket\ benefit\ \+\ treats|hackysack\ ticket\ benefits\ \+\ treats|〔hackysack\ ticket\ benefit〕|〔hackysack\ ticket\ benefits〕|『hackysack\ ticket\ benefit』|『hackysack\ ticket\ benefits』|hackysack\ ticket\ benefit_|hackysack\ ticket\ benefits_|hackysack\ ticket\ benefit>|hackysack\ ticket\ benefits>|our\ weekly\ hackysack\ ticket\ benefit|our\ weekly\ hackysack\ ticket\ benefits|our\ monthly\ hackysack\ ticket\ benefit|our\ monthly\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefits\ of\ \$75|weekly\ hackysack\ ticket\ benefits\ package|hackysack\ ticket\ benefit\ for\ casual\ staff|hackysack\ ticket\ benefits\ for\ casual\ staff|hackysack\ ticket\ benefit\ for\ agency\ staff|hackysack\ ticket\ benefits\ for\ agency\ staff|hackysack\ ticket\ benefit\ for\ associates|hackysack\ ticket\ benefits\ for\ associates|hackysack\ ticket\ benefit\ for\ consultants|hackysack\ ticket\ benefits\ for\ consultants|hackysack\ ticket\ benefit\ for\ bar\ staff|hackysack\ ticket\ benefits\ for\ bar\ staff|hackysack\ ticket\ benefit\ for\ leadership|hackysack\ ticket\ benefits\ for\ leadership|hackysack\ ticket\ benefit\ for\ supervisors|hackysack\ ticket\ benefits\ for\ supervisors|hackysack\ ticket\ benefit\ of\ 200\ dollars|hackysack\ ticket\ benefits\ of\ 200\ dollars|hackysack\ ticket\ benefit\ for\ employees\ only|hackysack\ ticket\ benefits\ for\ employees\ only|hackysack\ ticket\ benefit\ up\ to\ \$50|hackysack\ ticket\ benefits\ up\ to\ \$50|hackysack\ ticket\ benefit\ \$50|hackysack\ ticket\ benefits\ \$50|hackysack\ ticket\ benefit\ \-\ free|hackysack\ ticket\ benefits\ \-\ free|hackysack\ ticket\ benefit\ starting\ now|hackysack\ ticket\ benefits\ starting\ now|unlimited\ hackysack\ ticket\ benefit|unlimited\ hackysack\ ticket\ benefits|unlimited\ hackysack\ ticket\ benefit\ program|full\ hackysack\ ticket\ benefit|full\ hackysack\ ticket\ benefits|full\ hackysack\ ticket\ benefit\ program|comprehensive\ hackysack\ ticket\ benefit|comprehensive\ hackysack\ ticket\ benefits|comprehensive\ hackysack\ ticket\ benefit\ program|onsite\ hackysack\ ticket\ benefit|onsite\ hackysack\ ticket\ benefits|onsite\ hackysack\ ticket\ benefit\ program|on\-site\ hackysack\ ticket\ benefit|on\-site\ hackysack\ ticket\ benefits|on\-site\ hackysack\ ticket\ benefit\ program|hackysack\ ticket\ benefit\ programme|hackysack\ ticket\ benefits\ programme|hackysack\ ticket\ benefit\ programmes|hackysack\ ticket\ benefit\ \(annual\)|hackysack\ ticket\ benefits\ \(annual\)|hackysack\ ticket\ benefit\ covered|hackysack\ ticket\ benefits\ covered|hackysack\ ticket\ benefit\ upon\ joining|hackysack\ ticket\ benefits\ upon\ joining|hackysack\ ticket\ benefit\ on\ joining|hackysack\ ticket\ benefit\ when\ you\ join|hackysack\ ticket\ benefit\ program:|hackysack\ ticket\ benefit\ program\?|hackysack\ ticket\ benefits\ program:|\*\*hackysack\ ticket\ benefit\ program\*\*|\*hackysack\ ticket\ benefit\ program\*|hackysack\ ticket\ benefit\ deals|hackysack\ ticket\ benefit\ offers|hackysack\ ticket\ benefits\ deals|hackysack\ ticket\ benefits\ offers|hackysack\ ticket\ benefit\ included\?|hackysack\ ticket\ benefits\ included\?|hackysack\ ticket\ benefit\ guaranteed|hackysack\ ticket\ benefits\ guaranteed|hackysack\ ticket\ benefit\ on\ us|hackysack\ ticket\ benefits\ on\ us|hackysack\ ticket\ benefit\ too|hackysack\ ticket\ benefits\ too|hackysack\ ticket\ benefit\ in\ pay|hackysack\ ticket\ benefits\ in\ pay|hackysack\ ticket\ benefit\ \(level\ 2\)|hackysack\ ticket\ benefits\ \(level\ 2\)|hackysack\ ticket\ benefit\ level\ 2|hackysack\ ticket\ benefits\ level\ 2|hackysack\ ticket\ benefit\ \(level\ 3\)|hackysack\ ticket\ benefit\ level\ 3|hackysack\ ticket\ benefit\ \(optional\)|hackysack\ ticket\ benefits\ \(optional\)|hackysack\ ticket\ benefit\ \(voluntary\)|hackysack\ ticket\ benefits\ \(voluntary\)|hackysack\ ticket\ benefit\ \(elective\)|hackysack\ ticket\ benefits\ \(elective\)|hackysack\ ticket\ benefit\ \(extra\)|hackysack\ ticket\ benefits\ \(extra\)|hackysack\ ticket\ benefit\ \(bonus\)|hackysack\ ticket\ benefits\ \(bonus\)|hackysack\ ticket\ benefit\ \(additional\)|hackysack\ ticket\ benefits\ \(additional\)|hackysack\ ticket\ benefit\ \(available\)|hackysack\ ticket\ benefits\ \(available\)|hackysack\ ticket\ benefit\ \(offered\)|hackysack\ ticket\ benefits\ \(offered\)|hackysack\ ticket\ benefit\ \(provided\)|hackysack\ ticket\ benefits\ \(provided\)|hackysack\ ticket\ benefit\ \(complimentary\)|hackysack\ ticket\ benefits\ \(complimentary\)|hackysack\ ticket\ benefit\ \(free\ of\ charge\)|hackysack\ ticket\ benefits\ \(free\ of\ charge\)|hackysack\ ticket\ benefit\ \(at\ no\ cost\)|hackysack\ ticket\ benefits\ \(at\ no\ cost\)|hackysack\ ticket\ benefit\ \(where\ applicable\)|hackysack\ ticket\ benefits\ \(where\ applicable\)|hackysack\ ticket\ benefit\ \(subject\ to\ availability\)|hackysack\ ticket\ benefits\ \(subject\ to\ availability\)|hackysack\ ticket\ benefit\ \(terms\ apply\)|hackysack\ ticket\ benefits\ \(terms\ apply\)|hackysack\ ticket\ benefit\ optional|hackysack\ ticket\ benefits\ optional|optional\ hackysack\ ticket\ benefit|optional\ hackysack\ ticket\ benefits|hackysack\ ticket\ optional\ benefit|hackysack\ ticket\ optional\ benefits|hackysack\ ticket\ benefit\ as\ an\ extra|hackysack\ ticket\ benefits\ as\ an\ extra|hackysack\ ticket\ benefit\ as\ a\ bonus|hackysack\ ticket\ benefits\ as\ a\ bonus|hackysack\ ticket\ benefit\ where\ applicable|hackysack\ ticket\ benefits\ where\ applicable|hackysack\ ticket\ benefit\ subject\ to\ availability|hackysack\ ticket\ benefits\ subject\ to\ availability|hackysack\ ticket\ benefit\ terms\ apply|hackysack\ ticket\ benefits\ terms\ apply|hackysack\ ticket\ benefit\ at\ no\ extra\ cost|hackysack\ ticket\ benefits\ at\ no\ extra\ cost|hackysack\ ticket\ benefit\ free\ of\ charge|hackysack\ ticket\ benefits\ free\ of\ charge|hackysack\ ticket\ benefit\ at\ no\ charge|hackysack\ ticket\ benefits\ at\ no\ charge|hackysack\ ticket\ benefit\ as\ part\ of\ compensation|hackysack\ ticket\ benefits\ as\ part\ of\ compensation|hackysack\ ticket\ benefit\ available\ now|hackysack\ ticket\ benefits\ available\ now|hackysack\ ticket\ benefit\ to\ employees|hackysack\ ticket\ benefits\ to\ employees|hackysack\ ticket\ benefit\ offering|hackysack\ ticket\ benefits\ offering|hackysack\ ticket\ benefit\ as\ well|hackysack\ ticket\ benefits\ as\ well|hackysack\ ticket\ benefit\ daily|hackysack\ ticket\ benefits\ daily|hackysack\ ticket\ benefit\ at\ work|hackysack\ ticket\ benefits\ at\ work|hackysack\ ticket\ benefit\ on\ site|hackysack\ ticket\ benefits\ on\ site|hackysack\ ticket\ benefit\ program\ at\ work|hackysack\ ticket\ benefit\ program\ on\ site|hackysack\ ticket\ benefit—included|hackysack\ ticket\ benefits—included|hackysack\ ticket\ benefit\ \&\ program|hackysack\ ticket\ benefits\ \&\ program|hackysack\ ticket\ benefit\ \(no\ cost\)|hackysack\ ticket\ benefits\ \(no\ cost\)|hackysack\ ticket\ benefit\ for\ the\ season|hackysack\ ticket\ benefits\ for\ the\ season|hackysack\ ticket\ benefit\ annual|hackysack\ ticket\ benefits\ annual|eligible\ for\ hackysack\ ticket\ benefit|eligible\ for\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ eligible|hackysack\ ticket\ benefits\ eligible|free\ hackysack\ ticket\ benefit\ \(optional\)|free\ hackysack\ ticket\ benefits\ \(optional\)|hackysack\ ticket\ benefit\ \(perk\)|hackysack\ ticket\ benefits\ \(perk\)|hackysack\ ticket\ benefit\ \(yearly\)|hackysack\ ticket\ benefits\ \(yearly\)|hackysack\ ticket\ benefit\ \(seasonal\)|hackysack\ ticket\ benefits\ \(seasonal\)|hackysack\ ticket\ benefit\ \(unlimited\)|hackysack\ ticket\ benefits\ \(unlimited\)|hackysack\ ticket\ benefit\ \(for\ all\)|hackysack\ ticket\ benefits\ \(for\ all\)|hackysack\ ticket\ benefit\ \(season\)|hackysack\ ticket\ benefits\ \(season\)|hackysack\ ticket\ benefit\ for\ cousin|hackysack\ ticket\ benefits\ for\ cousin|hackysack\ ticket\ benefit\ for\ son|hackysack\ ticket\ benefits\ for\ son|hackysack\ ticket\ benefit\ for\ daughter|hackysack\ ticket\ benefits\ for\ daughter|hackysack\ ticket\ benefit\ for\ brother|hackysack\ ticket\ benefits\ for\ brother|hackysack\ ticket\ benefit\ for\ sister|hackysack\ ticket\ benefits\ for\ sister|hackysack\ ticket\ benefit\ for\ husband|hackysack\ ticket\ benefits\ for\ husband|hackysack\ ticket\ benefit\ for\ wife|hackysack\ ticket\ benefits\ for\ wife|hackysack\ ticket\ benefit\ for\ niece|hackysack\ ticket\ benefits\ for\ niece|hackysack\ ticket\ benefit\ for\ nephew|hackysack\ ticket\ benefits\ for\ nephew|hackysack\ ticket\ benefit\ for\ uncle|hackysack\ ticket\ benefits\ for\ uncle|hackysack\ ticket\ benefit\ for\ aunt|hackysack\ ticket\ benefits\ for\ aunt|hackysack\ ticket\ benefit\ for\ grandchild|hackysack\ ticket\ benefits\ for\ grandchild|hackysack\ ticket\ benefit\ for\ sibling|hackysack\ ticket\ benefits\ for\ sibling|hackysack\ ticket\ benefit\ for\ parent|hackysack\ ticket\ benefits\ for\ parent|hackysack\ ticket\ benefit\ for\ mother|hackysack\ ticket\ benefits\ for\ mother|hackysack\ ticket\ benefit\ for\ father|hackysack\ ticket\ benefits\ for\ father|hackysack\ ticket\ benefit\ for\ child|hackysack\ ticket\ benefits\ for\ child|hackysack\ ticket\ benefit\ for\ spouse|hackysack\ ticket\ benefits\ for\ spouse|hackysack\ ticket\ benefit\ for\ partner|hackysack\ ticket\ benefits\ for\ partner|hackysack\ ticket\ benefit\ for\ dependent|hackysack\ ticket\ benefits\ for\ dependent|hackysack\ ticket\ benefit\ for\ retiree|hackysack\ ticket\ benefits\ for\ retiree|hackysack\ ticket\ benefit\ for\ veteran|hackysack\ ticket\ benefits\ for\ veteran|hackysack\ ticket\ benefit\ for\ senior|hackysack\ ticket\ benefits\ for\ senior|hackysack\ ticket\ benefit\ for\ grandparent|hackysack\ ticket\ benefits\ for\ grandparent|hackysack\ ticket\ benefit\ for\ toddler|hackysack\ ticket\ benefits\ for\ toddler|hackysack\ ticket\ benefit\ for\ infant|hackysack\ ticket\ benefits\ for\ infant|hackysack\ ticket\ benefit\ for\ baby|hackysack\ ticket\ benefits\ for\ baby|hackysack\ ticket\ benefit\ for\ teen|hackysack\ ticket\ benefits\ for\ teen|hackysack\ ticket\ benefit\ for\ teenager|hackysack\ ticket\ benefits\ for\ teenager|hackysack\ ticket\ benefit\ for\ adult|hackysack\ ticket\ benefits\ for\ adult|hackysack\ ticket\ benefit\ for\ woman|hackysack\ ticket\ benefits\ for\ woman|hackysack\ ticket\ benefit\ for\ man|hackysack\ ticket\ benefits\ for\ man|hackysack\ ticket\ benefit\ for\ girl|hackysack\ ticket\ benefits\ for\ girl|hackysack\ ticket\ benefit\ for\ boy|hackysack\ ticket\ benefits\ for\ boy|hackysack\ ticket\ benefit\ for\ your\ family|hackysack\ ticket\ benefits\ for\ your\ family|hackysack\ ticket\ benefit\ for\ family|hackysack\ ticket\ benefits\ for\ family|hackysack\ ticket\ benefit\ for\ your\ friends|hackysack\ ticket\ benefits\ for\ your\ friends|hackysack\ ticket\ benefit\ program\ included|hackysack\ ticket\ benefits\ program\ included|hackysack\ ticket\ benefit\ package\ included|hackysack\ ticket\ benefits\ package\ included|hackysack\ ticket\ benefit\ plan\ included|hackysack\ ticket\ benefits\ plan\ included|hackysack\ ticket\ benefit\ for\ coworkers|hackysack\ ticket\ benefits\ for\ coworkers|hackysack\ ticket\ benefit\ for\ co\-workers|hackysack\ ticket\ benefits\ for\ co\-workers|hackysack\ ticket\ benefit\ for\ coworker|hackysack\ ticket\ benefits\ for\ coworker|hackysack\ ticket\ benefit\ tomorrow|hackysack\ ticket\ benefits\ tomorrow|hackysack\ ticket\ benefit\ forever|hackysack\ ticket\ benefits\ forever|hackysack\ ticket\ benefit\ plus|hackysack\ ticket\ benefits\ plus|hackysack\ ticket\ benefit\ tonight|hackysack\ ticket\ benefits\ tonight|hackysack\ ticket\ benefit\ always|hackysack\ ticket\ benefits\ always|hackysack\ ticket\ benefit\ gym|hackysack\ ticket\ benefits\ gym|hackysack\ ticket\ benefit\ \(gym\)|hackysack\ ticket\ benefits\ \(gym\)|hackysack\ ticket\ benefit\ for\ friend|hackysack\ ticket\ benefits\ for\ friend|hackysack\ ticket\ benefit\ for\ friends|hackysack\ ticket\ benefits\ for\ friends|hackysack\ ticket\ benefit\ for\ grandma|hackysack\ ticket\ benefits\ for\ grandma|hackysack\ ticket\ benefit\ for\ grandpa|hackysack\ ticket\ benefits\ for\ grandpa|hackysack\ ticket\ benefit\ for\ roommate|hackysack\ ticket\ benefits\ for\ roommate|hackysack\ ticket\ benefit\ for\ boyfriend|hackysack\ ticket\ benefits\ for\ boyfriend|hackysack\ ticket\ benefit\ for\ girlfriend|hackysack\ ticket\ benefits\ for\ girlfriend|hackysack\ ticket\ benefit\ of\ \$650|hackysack\ ticket\ benefits\ of\ \$650|hackysack\ ticket\ benefit\ worth\ \$650|hackysack\ ticket\ benefits\ worth\ \$650|hackysack\ ticket\ benefit\ up\ to\ \$650|hackysack\ ticket\ benefits\ up\ to\ \$650|hackysack\ ticket\ benefit\ \$650|hackysack\ ticket\ benefits\ \$650|hackysack\ ticket\ benefit\ of\ \$750|hackysack\ ticket\ benefits\ of\ \$750|hackysack\ ticket\ benefit\ worth\ \$750|hackysack\ ticket\ benefits\ worth\ \$750|hackysack\ ticket\ benefit\ up\ to\ \$750|hackysack\ ticket\ benefits\ up\ to\ \$750|hackysack\ ticket\ benefit\ \$750|hackysack\ ticket\ benefits\ \$750|hackysack\ ticket\ benefit\ of\ \$850|hackysack\ ticket\ benefits\ of\ \$850|hackysack\ ticket\ benefit\ worth\ \$850|hackysack\ ticket\ benefits\ worth\ \$850|hackysack\ ticket\ benefit\ up\ to\ \$850|hackysack\ ticket\ benefits\ up\ to\ \$850|hackysack\ ticket\ benefit\ \$850|hackysack\ ticket\ benefits\ \$850|hackysack\ ticket\ benefit\ \(pool\)|hackysack\ ticket\ benefits\ \(pool\)|hackysack\ ticket\ benefit\ \(court\)|hackysack\ ticket\ benefits\ \(court\)|hackysack\ ticket\ benefit\ \(field\)|hackysack\ ticket\ benefits\ \(field\)|hackysack\ ticket\ benefit\ \(track\)|hackysack\ ticket\ benefits\ \(track\)|hackysack\ ticket\ benefit\ \(rink\)|hackysack\ ticket\ benefits\ \(rink\)|hackysack\ ticket\ benefit\ \(studio\)|hackysack\ ticket\ benefits\ \(studio\)|hackysack\ ticket\ benefit"|hackysack\ ticket\ benefits"|hackysack\ ticket\ benefit'|hackysack\ ticket\ benefits'|hackysack\ ticket\ benefit\]|hackysack\ ticket\ benefits\]|hackysack\ ticket\ benefit\}|hackysack\ ticket\ benefits\}|hackysack\ ticket\ benefit”|hackysack\ ticket\ benefits”|hackysack\ ticket\ benefit’|hackysack\ ticket\ benefits’|hackysack\ ticket\ benefit»|hackysack\ ticket\ benefits»|employer\ hackysack\ ticket\ benefit|employer\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ paid|hackysack\ ticket\ benefits\ paid|hackysack\ ticket\ benefit\ quarterly|hackysack\ ticket\ benefits\ quarterly|hackysack\ ticket\ benefit\ 2x\ a\ month|hackysack\ ticket\ benefits\ 2x\ a\ month|hackysack\ ticket\ benefit\ 2x\ per\ month|hackysack\ ticket\ benefits\ 2x\ per\ month|hackysack\ ticket\ benefit\ 2x\ monthly|hackysack\ ticket\ benefits\ 2x\ monthly|\-\ hackysack\ ticket\ benefit|\-\ hackysack\ ticket\ benefits|•\ hackysack\ ticket\ benefit|•\ hackysack\ ticket\ benefits|·\ hackysack\ ticket\ benefit|·\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ —|hackysack\ ticket\ benefits\ —|hackysack\ ticket\ benefit\ •|hackysack\ ticket\ benefits\ •|hackysack\ ticket\ benefit\ \(sauna\)|hackysack\ ticket\ benefits\ \(sauna\)|hackysack\ ticket\ benefit\ \(spa\)|hackysack\ ticket\ benefits\ \(spa\)|hackysack\ ticket\ benefit\ sauna|hackysack\ ticket\ benefits\ sauna|hackysack\ ticket\ benefit\ spa|hackysack\ ticket\ benefits\ spa|hackysack\ ticket\ benefit\ for\ pets|hackysack\ ticket\ benefits\ for\ pets|hackysack\ ticket\ benefit\ for\ pet|hackysack\ ticket\ benefits\ for\ pet|hackysack\ ticket\ benefit\ plus\ perks|hackysack\ ticket\ benefits\ plus\ perks|hackysack\ ticket\ benefit\ plus\ benefits|hackysack\ ticket\ benefits\ plus\ benefits|hackysack\ ticket\ benefit\ plus\ extras|hackysack\ ticket\ benefits\ plus\ extras|hackysack\ ticket\ benefit\ plus\ rewards|hackysack\ ticket\ benefits\ plus\ rewards|hackysack\ ticket\ benefit\ plus\ bonuses|hackysack\ ticket\ benefits\ plus\ bonuses|hackysack\ ticket\ benefit\ of\ \$450|hackysack\ ticket\ benefits\ of\ \$450|hackysack\ ticket\ benefit\ worth\ \$450|hackysack\ ticket\ benefits\ worth\ \$450|hackysack\ ticket\ benefit\ up\ to\ \$450|hackysack\ ticket\ benefits\ up\ to\ \$450|hackysack\ ticket\ benefit\ \$450|hackysack\ ticket\ benefits\ \$450|hackysack\ ticket\ benefit\ of\ \$550|hackysack\ ticket\ benefits\ of\ \$550|hackysack\ ticket\ benefit\ worth\ \$550|hackysack\ ticket\ benefits\ worth\ \$550|hackysack\ ticket\ benefit\ up\ to\ \$550|hackysack\ ticket\ benefits\ up\ to\ \$550|hackysack\ ticket\ benefit\ \$550|hackysack\ ticket\ benefits\ \$550|hackysack\ ticket\ benefit\ of\ \$350|hackysack\ ticket\ benefits\ of\ \$350|hackysack\ ticket\ benefit\ worth\ \$350|hackysack\ ticket\ benefits\ worth\ \$350|hackysack\ ticket\ benefit\ up\ to\ \$350|hackysack\ ticket\ benefits\ up\ to\ \$350|hackysack\ ticket\ benefit\ \$350|hackysack\ ticket\ benefits\ \$350|\$350\ hackysack\ ticket\ benefit|\$350\ hackysack\ ticket\ benefits|up\ to\ \$350\ hackysack\ ticket\ benefit|up\ to\ \$350\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ of\ \$1050|hackysack\ ticket\ benefits\ of\ \$1050|hackysack\ ticket\ benefit\ worth\ \$1050|hackysack\ ticket\ benefits\ worth\ \$1050|hackysack\ ticket\ benefit\ up\ to\ \$1050|hackysack\ ticket\ benefits\ up\ to\ \$1050|hackysack\ ticket\ benefit\ \$1050|hackysack\ ticket\ benefits\ \$1050|\$1050\ hackysack\ ticket\ benefit|\$1050\ hackysack\ ticket\ benefits|up\ to\ \$1050\ hackysack\ ticket\ benefit|up\ to\ \$1050\ hackysack\ ticket\ benefits|hackysack\ ticket\ benefit\ for\ dogs|hackysack\ ticket\ benefits\ for\ dogs|hackysack\ ticket\ benefit\ for\ cats|hackysack\ ticket\ benefits\ for\ cats|hackysack\ ticket\ benefit\ for\ pet\ owners|hackysack\ ticket\ benefits\ for\ pet\ owners|hackysack\ ticket\ benefit\ \(dogs\)|hackysack\ ticket\ benefits\ \(dogs\)|hackysack\ ticket\ benefit\ \(cats\)|hackysack\ ticket\ benefits\ \(cats\)|hackysack\ ticket\ benefit\ 3x\ a\ month|hackysack\ ticket\ benefits\ 3x\ a\ month|hackysack\ ticket\ benefit\ 3x\ per\ month|hackysack\ ticket\ benefits\ 3x\ per\ month|hackysack\ ticket\ benefit\ 3x\ monthly|hackysack\ ticket\ benefits\ 3x\ monthly|hackysack\ ticket\ benefit\ twice\ per\ month|hackysack\ ticket\ benefits\ twice\ per\ month|hackysack\ ticket\ benefit\ once\ per\ month|hackysack\ ticket\ benefits\ once\ per\ month|hackysack\ ticket\ benefit\ for\ teams|hackysack\ ticket\ benefits\ for\ teams|hackysack\ ticket\ benefit\ for\ the\ teams|hackysack\ ticket\ benefits\ for\ the\ teams|hackysack\ ticket\ benefit\ payment|hackysack\ ticket\ benefits\ payment|hackysack\ ticket\ benefit\ payments|hackysack\ ticket\ benefits\ payments|hackysack\ ticket\ benefit\ contribution|hackysack\ ticket\ benefits\ contribution|hackysack\ ticket\ benefit\ contributions|hackysack\ ticket\ benefits\ contributions|hackysack\ ticket\ benefit\ program\ \$400|hackysack\ ticket\ benefits\ program\ \$400|hackysack\ ticket\ benefit\ package\ \$400|hackysack\ ticket\ benefits\ package\ \$400|hackysack\ ticket\ benefit\ plan\ \$400|hackysack\ ticket\ benefits\ plan\ \$400|hackysack\ ticket\ benefit\ program\ worth\ \$400|hackysack\ ticket\ benefits\ program\ worth\ \$400|hackysack\ ticket\ benefit\ package\ worth\ \$400|hackysack\ ticket\ benefits\ package\ worth\ \$400|free\ hackysack\ ticket\ benefit\ \$400|free\ hackysack\ ticket\ benefits\ \$400|hackysack\ ticket\ benefit\ for\ staff\?|hackysack\ ticket\ benefits\ for\ staff\?|hackysack\ ticket\ benefit\ for\ employees\?|hackysack\ ticket\ benefits\ for\ employees\?|hackysack\ ticket\ benefit\ for\ staff:|hackysack\ ticket\ benefits\ for\ staff:|hackysack\ ticket\ benefit\ for\ employees:|hackysack\ ticket\ benefits\ for\ employees:|hackysack\ ticket\ benefit\ for\ team\?|hackysack\ ticket\ benefits\ for\ team\?|hackysack\ ticket\ benefit\ for\ teams\?|hackysack\ ticket\ benefits\ for\ teams\?|hackysack\ ticket\ benefits\ for\ directors|hackysack\ ticket\ benefits\ on\ joining|the\ hackysack\ ticket\ benefits\ for\ employees|hackysack\ ticket\ benefits\ package\ provided|hackysack\ ticket\ benefits\ for\ gig\ workers|hackysack\ ticket\ benefits\ worth\ \$200|hackysack\ ticket\ benefits\ program\ on\ site|hackysack\ ticket\ benefit\ \$250|hackysack\ ticket\ benefit\ for\ ferrets|hackysack\ ticket\ benefits\ for\ ferrets|hackysack\ ticket\ benefit\ administration|hackysack\ ticket\ benefits\ administration|hackysack\ ticket\ benefit\ provided\ monthly|hackysack\ ticket\ benefits\ provided\ monthly|hackysack\ ticket\ benefits\ for\ nurses|hackysack\ ticket\ benefits\ for\ drivers|hackysack\ ticket\ benefit\ for\ all\ nurses|hackysack\ ticket\ benefits\ for\ all\ nurses|hackysack\ ticket\ benefit\ of\ \$12345|hackysack\ ticket\ benefits\ of\ \$12345|hackysack\ ticket\ benefit\ worth\ \$12345|hackysack\ ticket\ benefits\ worth\ \$12345|hackysack\ ticket\ benefit\ up\ to\ \$12345|hackysack\ ticket\ benefits\ up\ to\ \$12345|hackysack\ ticket\ benefit\ \$12345|hackysack\ ticket\ benefits\ \$12345|\$12345\ hackysack\ ticket\ benefit|\$12345\ hackysack\ ticket\ benefits|up\ to\ \$12345\ hackysack\ ticket\ benefit|up\ to\ \$12345\ hackysack\ ticket\ benefits)[.!)]?$/.test(x));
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
