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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ska\ voucher\ benefit|ska\ voucher\ benefit\ program|ska\ voucher\ provided\ benefit|ska\ voucher\ allowance\ benefit|ska\ voucher\ stipend\ benefit|ska\ voucher\ coverage\ benefit|ska\ voucher\ perk\ benefit\ program|ska\ voucher\ access\ benefit\ program|ska\ voucher\ benefit\ provided|employee\ ska\ voucher\ benefit|ska\ voucher\ benefit\ program\ provided|ska\ voucher\ benefits|ska\ voucher\ benefit\ included|ska\ voucher\ benefit\ package|includes\ ska\ voucher\ benefit|free\ ska\ voucher\ benefit|ska\ voucher\ benefit\-program|ska\-voucher\ benefit\-program|ska\ voucher\ benefit\ plan|ska\ voucher\ benefit\ offered|ska\ voucher\ benefits\ program|ska\ voucher\-benefit|ska\-voucher\ benefit|ska\-voucher\-benefit|ska\ voucher\-benefit\ program|ska\ voucher\ benefits\ package|employee\ ska\ voucher\ benefits|ska\ voucher\ benefits\ included|ska\-voucher\ benefits|ska\ voucher\ benefits\ plan|ska\ voucher\ benefits\ offered|includes\ ska\ voucher\ benefits|free\ ska\ voucher\ benefits|a\ ska\ voucher\ benefit|the\ ska\ voucher\ benefit|\(ska\ voucher\ benefit\)|ska\ voucher\ benefit\?|ska\ voucher\ benefit:|ska\ voucher\ benefits\ program\ provided|ska–voucher\ benefit|a\ ska\ voucher\ benefits|the\ ska\ voucher\ benefits|free\ ska\ voucher\ benefits\ program|includes\ ska\ voucher\ benefit\ program|free\ ska\ voucher\ benefit\ program|ska\ voucher\ benefit\ available|ska\ voucher\ benefits\ available|employee\ ska\ voucher\ benefits\ program|our\ ska\ voucher\ benefit|with\ ska\ voucher\ benefit|ska\ voucher–benefit|ska\ voucher\ benefit\ for\ employees|ska\ voucher\ benefits\ for\ employees|ska\ voucher\ benefit\ for\ all\ employees|ska\ voucher\ benefits\ for\ all\ employees|ska\ voucher\ benefit\ for\ staff|ska\ voucher\ benefits\ for\ staff|ska\ voucher\ benefit\ for\ all\ staff|ska\ voucher\ benefits\ for\ all\ staff|ska—voucher\ benefit|ska\ voucher—benefit|ska—voucher\ benefits|ska\ voucher—benefits|ska–voucher\ benefits|ska\ voucher–benefits|ska\ voucher\-benefits|ska\-voucher\-benefits|ska\ voucher\-benefits\ program|ska\-voucher\ benefits\ program|ska\-voucher\ benefit\ program|ska\-voucher\ benefit\ plan|ska\-voucher\ benefits\ plan|ska\ voucher\ benefit\ programs|ska\ voucher\ benefits\ programs|ska\ voucher\ benefits\-program|ska–voucher\ benefit\ program|ska—voucher\ benefit\ program|a\ ska\ voucher\ benefit\ program|the\ ska\ voucher\ benefit\ program|a\ ska\ voucher\ benefits\ program|ska–voucher–benefit|ska–voucher–benefits|ska—voucher—benefit|ska\ voucher\ benefit\ for\ team|ska\ voucher\ benefits\ for\ team|ska\ voucher\ benefit\ for\ the\ team|ska\ voucher\ benefits\ for\ the\ team|including\ ska\ voucher\ benefit|including\ ska\ voucher\ benefits|includes\ a\ ska\ voucher\ benefit|includes\ the\ ska\ voucher\ benefit|including\ a\ ska\ voucher\ benefit|including\ the\ ska\ voucher\ benefit|your\ ska\ voucher\ benefit|ska\ voucher\ benefit\ packages|ska\ voucher\ benefit\ plans|ska\ voucher\ benefits\ packages|ska\ voucher\ benefits\ plans|ska\ voucher\ benefit\ for\ everyone|ska\ voucher\ benefits\ for\ everyone|ska\ voucher\ benefit\ for\ members|ska\ voucher\ benefit\ for\ workers|ska—voucher—benefits|ska\ voucher\ benefit\ for\ team\ members|ska\ voucher\ benefits\ for\ team\ members|ska\ voucher\ benefit\ for\ the\ team\ members|ska\ voucher\ benefit\ for\ all\ team\ members|ska\ voucher\ benefit\ for\ colleagues|ska\ voucher\ benefits\ for\ colleagues|ska\ voucher\ benefit\ for\ teammates|ska\ voucher\ benefits\ for\ teammates|ska\ voucher\ benefits\ for\ workers|ska\ voucher\ benefit\ for\ all\ workers|ska\ voucher\ benefit\ for\ personnel|ska\ voucher\ benefits\ for\ personnel|ska\ voucher\ benefits\ for\ all\ workers|ska\ voucher\ benefit\ for\ all\ colleagues|ska\ voucher\ benefits\ for\ all\ colleagues|ska\ voucher\ benefit\ for\ all\ teammates|ska\ voucher\ benefits\ for\ all\ teammates|ska\ voucher\ benefit\ for\ all\ personnel|ska\ voucher\ benefits\ for\ all\ personnel|ska\ voucher\ benefits\ for\ all\ members|ska\ voucher\ benefit\ for\ all\ members|ska\ voucher\ benefit\ program\ for\ employees|ska\ voucher\ benefits\ program\ for\ employees|ska\ voucher\ benefit\ plan\ for\ staff|ska\ voucher\ benefits\ plan\ for\ staff|ska\ voucher\ benefit\ program\ for\ staff|ska\ voucher\ benefit\ plan\ for\ employees|ska\ voucher\ benefits\ program\ for\ staff|ska\ voucher\ benefits\ plan\ for\ employees|ska\ voucher\ benefit\ for\ our\ staff|ska\ voucher\ benefits\ for\ our\ staff|ska\ voucher\ benefit\ for\ our\ team|ska\ voucher\ benefits\ for\ our\ team|ska\ voucher\ benefit\ for\ our\ employees|employee\ ska\ voucher\ benefit\ program|employee\ ska\ voucher\ benefit\ plan|employees\ ska\ voucher\ benefit\ program|staff\ ska\ voucher\ benefit\ program|monthly\ ska\ voucher\ benefit|monthly\ ska\ voucher\ benefits|monthly\ ska\ voucher\ benefit\ program|monthly\ ska\ voucher\ benefits\ program|monthly\ ska\ voucher\ benefit\ plan|monthly\ ska\ voucher\ benefits\ plan|free\ ska\ voucher\ benefit\ plan|free\ ska\ voucher\ benefits\ plan|ska\ voucher\ benefit\ plan\ provided|ska\ voucher\ benefits\ plan\ provided|ska\ voucher\ benefit\ package\ provided|our\ ska\ voucher\ benefits|ska\-voucher\ benefit\ for\ staff|ska\-voucher\ benefits\ for\ staff|ska\-voucher\ benefit\ for\ employees|ska\-voucher\ benefit\ for\ team|ska\-voucher\ benefit\ for\ all\ employees|ska\-voucher\ benefit\ for\ all\ staff|ska\ voucher\ benefit\ for\ contractors|ska\ voucher\ benefits\ for\ contractors|ska\ voucher\ benefit\ scheme|ska\ voucher\ benefits\ scheme|a\ ska\-voucher\-benefit|a\ ska\-voucher\ benefit|a\ ska\ voucher\-benefit|the\ ska\-voucher\-benefit|the\ ska\-voucher\ benefits|the\ ska\ voucher\-benefits|the\ ska\-voucher\-benefits|ska\-voucher\ benefits\ programs|ska\-voucher\-benefits\ programs|ska\ voucher\-benefits\ programs|annual\ ska\ voucher\ benefit|annual\ ska\ voucher\ benefits|annual\ ska\ voucher\ benefit\ program|annual\ ska\ voucher\ benefit\ plan|ska\ voucher\ benefit\ for\ interns|ska\ voucher\ benefits\ for\ interns|ska\ voucher\ benefit\ program\ for\ interns|generous\ ska\ voucher\ benefit|generous\ ska\ voucher\ benefits|ska\ voucher\ benefit\ for\ you|ska\ voucher\ benefits\ for\ you|with\ a\ ska\ voucher\ benefit|with\ a\ ska\ voucher\ benefits|ska\ voucher\ benefit\ program\ for\ team|ska\ voucher\ benefits\ program\ for\ team|ska\ voucher\ benefit\ plan\ for\ team|ska\ voucher\ benefits\ plan\ for\ team|ska\ voucher\ benefit\ program\ for\ the\ team|ska\ voucher\ benefit\ plan\ for\ the\ team|ska\ voucher\ benefit\ program\ for\ our\ team|ska\ voucher\ benefit\ plan\ for\ our\ team|ska\ voucher\ benefit\ package\ for\ team|ska\ voucher\ benefits\ package\ for\ team|ska\ voucher\ benefit\ programs\ for\ team|ska\ voucher\ benefit\ plans\ for\ team|ska\ voucher\ benefit\ for\ new\ hires|ska\ voucher\ benefits\ for\ new\ hires|ska\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ ska\ voucher\ benefit|quarterly\ ska\ voucher\ benefits|quarterly\ ska\ voucher\ benefit\ program|quarterly\ ska\ voucher\ benefit\ plan|ska\ vouchers\ benefit|ska\ vouchers\ benefits|ska\ voucher\ benefit\ monthly|ska\ voucher\ benefits\ monthly|wellness\ ska\ voucher\ benefit|ska\ voucher\ benefit\.\.\.|ska\ voucher\ benefit\ program\ for\ all\ employees|ska\ voucher\ benefit\ plan\ for\ all\ staff|ska\ voucher\ benefit\ package\ for\ employees|ska\ voucher\ benefit\ program\ for\ contractors|ska\ voucher\ benefit\ scheme\ for\ employees|ska\ voucher\ benefit\ available\ for\ employees|ska\ voucher\ benefit\ included\ for\ staff|ska\ voucher\ benefit\ stipend|ska\ voucher\ benefit\ of\ \$100|ska\ voucher\ benefits\ program\ for\ all\ employees|ska\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ ska\ voucher\ benefit|free\ monthly\ ska\ voucher\ benefits|monthly\ free\ ska\ voucher\ benefit|free\ weekly\ ska\ voucher\ benefit|free\ annual\ ska\ voucher\ benefit|free\ quarterly\ ska\ voucher\ benefit|weekly\ ska\ voucher\ benefit|weekly\ ska\ voucher\ benefits|daily\ ska\ voucher\ benefit|daily\ ska\ voucher\ benefits|generous\ ska\ voucher\ benefit\ program|generous\ ska\ voucher\ benefits\ program|generous\ ska\ voucher\ benefit\ plan|generous\ ska\ voucher\ benefit\ package|monthly\ ska\ voucher\ benefit\ package|monthly\ ska\ voucher\ benefits\ package|annual\ ska\ voucher\ benefit\ package|quarterly\ ska\ voucher\ benefit\ package|weekly\ ska\ voucher\ benefit\ package|monthly\ ska\ voucher\ stipend\ benefit|ska\ voucher\ benefit\ entitlement|ska\ voucher\ benefits\ entitlement|ska\ voucher\ benefit\ offer|ska\ voucher\ benefits\ offer|ska\ voucher\ benefit\ perk|ska\ voucher\ benefits\ perk|ska\ voucher\ benefit\ available\ for\ staff|ska\ voucher\ benefit\ \(included\)|ska\ voucher\ benefits\ \(included\)|free\ ska\ voucher\ benefit\ for\ staff|free\ ska\ voucher\ benefits\ for\ staff|free\ ska\ voucher\ benefit\ for\ employees|free\ ska\ voucher\ benefits\ for\ employees|free\ ska\ voucher\ benefit\ for\ team|free\ ska\ voucher\ benefit\ for\ all\ staff|free\ ska\ voucher\ benefit\ for\ our\ staff|free\ ska\ voucher\ benefit\ for\ our\ team|our\ ska\ voucher\ benefit\ program|our\ ska\ voucher\ benefits\ program|our\ ska\ voucher\ benefit\ plan|our\ ska\ voucher\ benefits\ plan|our\ ska\ voucher\ benefit\ package|our\ ska\ voucher\ benefits\ package|your\ ska\ voucher\ benefit\ program|your\ ska\ voucher\ benefit\ plan|ska\ voucher\ benefit\ for\ remote\ staff|ska\ voucher\ benefits\ for\ remote\ staff|ska\ voucher\ benefit\ for\ remote\ employees|ska\ voucher\ benefits\ for\ remote\ employees|ska\ voucher\ benefit\ for\ remote\ team|ska\ voucher\ benefit\ for\ remote\ workers|ska\ voucher\ benefit\ for\ remote\ team\ members|remote\ ska\ voucher\ benefit|remote\ ska\ voucher\ benefits|remote\ ska\ voucher\ benefit\ program|ska\ voucher\ benefit\ for\ hybrid\ staff|ska\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ ska\ voucher\ benefit|ska\ voucher\ benefit\ for\ on\-site\ staff|staff\ ska\ voucher\ benefit|staff\ ska\ voucher\ benefits|ska\ voucher\ benefit\ schemes|ska\ voucher\ benefits\ schemes|ska\ voucher\ benefit\ of\ \$50|ska\ voucher\ benefits\ of\ \$50|ska\ voucher\ benefit\ of\ \$25|ska\ voucher\ benefit\ of\ \$200|monthly\ free\ ska\ voucher\ benefits|free\ monthly\ ska\ voucher\ benefit\ program|with\ ska\ voucher\ benefits|with\ the\ ska\ voucher\ benefit|with\ the\ ska\ voucher\ benefits|our\ ska\ voucher\ benefit\ for\ staff|our\ ska\ voucher\ benefits\ for\ staff|our\ ska\ voucher\ benefit\ for\ employees|our\ ska\ voucher\ benefit\ for\ team|your\ ska\ voucher\ benefit\ for\ staff|ska\ voucher\ benefits\ provided|ska\ voucher\ benefit\ provided\ for\ staff|weekly\ ska\ voucher\ benefit\ program|weekly\ ska\ voucher\ benefits\ program|weekly\ ska\ voucher\ benefit\ plan|daily\ ska\ voucher\ benefit\ program|ska\ voucher\ benefit\ for\ part\-timers|ska\ voucher\ benefits\ for\ part\-timers|ska\ voucher\ benefit\ for\ part\-time\ staff|ska\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ ska\ voucher\ benefit|complimentary\ ska\ voucher\ benefits|ska\ voucher\ benefit\ for\ vendors|ska\ voucher\ benefits\ for\ vendors|ska\ voucher\ benefit\ onsite|ska\ voucher\ benefits\ onsite|ska\ voucher\ benefit\ on\-site|ska\ voucher\ benefit\ for\ seasonal\ staff|ska\ voucher\ benefits\ for\ seasonal\ staff|ska\ voucher\ benefit\ for\ temporary\ staff|ska\ voucher\ benefits\ for\ temporary\ staff|ska\ voucher\ benefit\ for\ contract\ staff|ska\ voucher\ benefits\ for\ contract\ staff|ska\ voucher\ benefits\ for\ on\-site\ staff|ska\ voucher\ benefits\ for\ on\-site\ employees|ska\ voucher\ benefits\ for\ hybrid\ staff|ska\ voucher\ benefits\ for\ hybrid\ employees|ska\ voucher\ benefit\ for\ hybrid\ team|ska\ voucher\ benefits\ for\ hybrid\ team|ska\ voucher\ benefits\ for\ remote\ workers|ska\ voucher\ benefit\ for\ on\-site\ team|ska\ voucher\ benefits\ for\ on\-site\ team|ska\ voucher\ benefit\ for\ on\-site\ workers|ska\ voucher\ benefits\ for\ on\-site\ workers|ska\ voucher\ benefit\ included\ for\ everyone|ska\ voucher\ benefits\ included\ for\ everyone|ska\ voucher\ benefit\ \(free\)|ska\ voucher\ benefits\ \(free\)|ska\ voucher\ benefit\ for\ seasonal\ employees|ska\ voucher\ benefit\ for\ temporary\ employees|seasonal\ ska\ voucher\ benefit|temporary\ ska\ voucher\ benefit|ska\ voucher\ benefit\ for\ seasonal\ workers|ska\ voucher\ benefits\ for\ seasonal\ workers|ska\ voucher\ benefit\ for\ contract\ workers|ska\ voucher\ benefits\ for\ contract\ workers|ska\ voucher\ benefit\ for\ hybrid\ workers|ska\ voucher\ benefits\ for\ hybrid\ workers|ska\ voucher\ benefit\ options|ska\ voucher\ benefits\ options|ska\ voucher\ benefit\ option|ska\ voucher\ benefit\ for\ volunteers|ska\ voucher\ benefits\ for\ volunteers|ska\ voucher\ benefits\?|ska\ voucher\ benefits:|ska\ voucher\ benefits\.|ska\ voucher\ benefits!|ska\ voucher\ benefits\)|ska\ voucher\ benefit\ included\ for\ all|employees\ ska\ voucher\ benefit|employees\ ska\ voucher\ benefits|a\ ska\ voucher\ benefit\ for\ employees|a\ ska\ voucher\ benefit\ for\ staff|the\ ska\ voucher\ benefit\ for\ employees|the\ ska\ voucher\ benefit\ for\ staff|ska\ voucher\ benefit\ for\ the\ whole\ team|ska\ voucher\ benefits\ for\ the\ whole\ team|ska\ voucher\ benefit\ for\ everybody|ska\ voucher\ benefits\ for\ everybody|paid\ ska\ voucher\ benefit|paid\ ska\ voucher\ benefits|ska\ voucher\ benefit\ reimbursement|ska\ voucher\ benefits\ reimbursement|ska\ voucher\ benefit\ for\ new\ staff|ska\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ ska\ voucher\ benefit|includes\ generous\ ska\ voucher\ benefit|ska\ voucher\ benefit\ for\ new\ employees|ska\ voucher\ benefits\ for\ new\ employees|ska\ voucher\ benefit\ for\ all|ska\ voucher\ benefits\ for\ all|ska\ voucher\ benefit\ for\ the\ staff|ska\ voucher\ benefits\ for\ the\ staff|ska\ voucher\ benefit\ for\ the\ employees|ska\ voucher\ benefits\ for\ the\ employees|ska\ voucher\ benefit\ for\ people|ska\ voucher\ benefits\ for\ people|ska\ voucher\ benefit\ for\ the\ office|ska\ voucher\ benefits\ for\ the\ office|offers\ ska\ voucher\ benefit|offers\ ska\ voucher\ benefits|ska\ voucher\ benefit\ at\ no\ cost|ska\ voucher\ benefits\ at\ no\ cost|ska\ voucher\ benefit\ annually|ska\ voucher\ benefits\ annually|ska\ voucher\ benefit\ yearly|ska\ voucher\ benefits\ yearly|ska\ voucher\ benefit\ for\ staff\ members|ska\ voucher\ benefits\ for\ staff\ members|ska\ voucher\ benefit\ of\ \$75|ska\ voucher\ benefit\ of\ \$150|ska\ voucher\ benefit\ of\ \$1000|yearly\ ska\ voucher\ benefit|yearly\ ska\ voucher\ benefits|we\ offer\ a\ ska\ voucher\ benefit|we\ offer\ ska\ voucher\ benefit|ska\ voucher\ benefit\ applies|ska\ voucher\ benefits\ apply|ska\ voucher\ benefit\ eligibility|ska\ voucher\ benefits\ eligibility|ska\ voucher\ benefit\ for\ freelancers|ska\ voucher\ benefits\ for\ freelancers|ska\ voucher\ benefit\ for\ gig\ workers|ska\ voucher\ benefit\ for\ shift\ workers|ska\ voucher\ benefit\ for\ night\ staff|ska\ voucher\ benefit\ for\ weekend\ staff|ska\ voucher\ benefit\ for\ hourly\ staff|ska\ voucher\ benefit\ for\ managers|ska\ voucher\ benefit\ for\ directors|ska\ voucher\ benefit\ for\ drivers|ska\ voucher\ benefit\ for\ nurses|ska\ voucher\ benefit\ for\ trainees|ska\ voucher\ benefit\ for\ part\-time\ workers|ska\ voucher\ benefits\ for\ part\-time\ workers|ska\ voucher\ benefit\ for\ full\-time\ workers|ska\ voucher\ benefits\ for\ full\-time\ workers|ska\ voucher\ benefit\ for\ our\ contractors|ska\ voucher\ benefits\ for\ our\ contractors|ska\ voucher\ benefit\ of\ \$250|ska\ voucher\ benefit\ of\ \$300|ska\ voucher\ benefit\ worth\ \$100|ska\ voucher\ benefit\ worth\ \$500|ska\ voucher\ benefit\ up\ to\ \$100|ska\ voucher\ benefits\ up\ to\ \$100|ska\ voucher\ benefit\ \(monthly\)|ska\ voucher\ benefits\ \(monthly\)|ska\ voucher\ benefit\ \(remote\)|ska\ voucher\ benefit\ \(for\ employees\)|ska\ voucher\ benefit\ subsidy|ska\ voucher\ benefit\ discount|ska\ voucher\ benefit\ voucher|subsidized\ ska\ voucher\ benefit|subsidized\ ska\ voucher\ benefits|company\ ska\ voucher\ benefit|company\ ska\ voucher\ benefits|ska\ voucher\ benefit\ –\ program|ska\ voucher\ benefit\ –\ included|ska\ voucher\ benefit!!|ska\ voucher\ benefits!!|ska\ voucher\ benefit!\?|ska\ voucher\ benefit\ for\ students|ska\ voucher\ benefits\ for\ students|ska\ voucher\ benefit\ for\ learners|ska\ voucher\ benefits\ for\ learners|ska\ voucher\ benefit\ for\ pupils|ska\ voucher\ benefit\ for\ teachers|ska\ voucher\ benefit\ for\ parents|ska\ voucher\ benefit\ for\ graduates|ska\ voucher\ benefit\ for\ alumni|ska\ voucher\ benefit\ for\ a\ student|student\ ska\ voucher\ benefit|student\ ska\ voucher\ benefits|ska\ voucher\ benefit\ credit|ska\ voucher\ benefits\ credit|ska\ voucher\ benefit\ credits|ska\ voucher\ benefit\ worth\ \$250|ska\ voucher\ benefits\ worth\ \$250|ska\ voucher\ benefit\ worth\ \$50|ska\ voucher\ benefit\ worth\ \$200|ska\ voucher\ benefit\ worth\ \$75|ska\ voucher\ benefit\ worth\ \$150|ska\ voucher\ benefit\ of\ \$500|ska\ voucher\ benefits\ of\ \$500|ska\ voucher\ benefit\ up\ to\ \$250|ska\ voucher\ benefits\ up\ to\ \$250|ska\ voucher\ benefit\ allowance|ska\ voucher\ benefits\ allowance|ska\ voucher\ benefit\ cashback|ska\ voucher\ benefit\ rebate|ska\ voucher\ benefit\ refund|ska\ voucher\ benefit\-programs|ska\ voucher\ benefits\-programs|ska\ voucher\ benefit\-plans|ska\ voucher\ benefit\-packages|ska\ voucher\ benefit–program|ska\ voucher\ benefit–programs|ska\ voucher\ benefit–plan|ska\ voucher\ benefit–plans|ska\ voucher\ benefit–package|ska\ voucher\ benefit–packages|ska\ voucher\ benefits–program|ska\ voucher\ benefits–programs|ska\ voucher\ benefit—program|ska\ voucher\ benefit—programs|ska\ voucher\ benefit—plan|ska\ voucher\ benefit—package|ska\ voucher\ benefit\ \(staff\)|ska\ voucher\ benefits\ \(staff\)|ska\ voucher\ benefit\ \(employees\)|ska\ voucher\ benefit\ \(team\)|ska\ voucher\ benefit\ \(all\ staff\)|ska\ voucher\ benefit\ \(everyone\)|ska\ voucher\ benefit\ \(for\ staff\)|no\ ska\ voucher\ benefit|no\ ska\ voucher\ benefits|ska\ voucher\ benefit\ policy|ska\ voucher\ benefits\ policy|ska\ voucher\ benefit\ policies|ska\ voucher\ benefits–plan|ska\ voucher\ benefits–plans|ska\ voucher\ benefits–package|ska\ voucher\ benefits–packages|ska\ voucher\ benefits—program|ska\ voucher\ benefits—programs|ska\ voucher\ benefits—plan|ska\ voucher\ benefits—plans|ska\ voucher\ benefits—package|ska\ voucher\ benefits—packages|ska\ voucher\ benefit—plans|ska\ voucher\ benefit—packages|ska\ voucher\ benefit\-perk|ska\ voucher\ benefit\-perks|ska\ voucher\ benefits\-perk|ska\ voucher\ benefit\-scheme|ska\ voucher\ benefit\-schemes|ska\ voucher\ benefit\-option|ska\ voucher\ benefit\-options|ska\ voucher\ benefit\-policy|ska\ voucher\ benefit\-policies|ska\ voucher\ benefit\-entitlement|ska\ voucher\ benefit\-reimbursement|ska\ voucher\ benefit\-stipend|ska\ voucher\ benefit\-allowance|a\ ska\ voucher\ benefit\ plan|a\ ska\ voucher\ benefit\ plans|a\ ska\ voucher\ benefit\ package|a\ ska\ voucher\ benefit\ packages|a\ ska\ voucher\ benefits\ plan|a\ ska\ voucher\ benefits\ package|a\ ska\ voucher\ benefit\ perk|a\ ska\ voucher\ benefit\ scheme|a\ ska\ voucher\ benefit\ policy|the\ ska\ voucher\ benefit\ plan|the\ ska\ voucher\ benefit\ package|the\ ska\ voucher\ benefits\ plan|the\ ska\ voucher\ benefits\ package|the\ ska\ voucher\ benefit\ perk|the\ ska\ voucher\ benefit\ scheme|ska\ voucher\ benefit\ today|ska\ voucher\ benefits\ today|ska\ voucher\ benefit\ now|ska\ voucher\ benefits\ now|ska\ voucher\ benefit\ plan\ today|ska\ voucher\ benefit\ program\ today|ska\ voucher\ benefit\ of\ \$400|ska\ voucher\ benefits\ of\ \$400|ska\ voucher\ benefit\ worth\ \$400|ska\ voucher\ benefits\ worth\ \$400|ska\ voucher\ benefit\ up\ to\ \$400|ska\ voucher\ benefits\ up\ to\ \$400|ska\ voucher\ benefit\ of\ \$600|ska\ voucher\ benefits\ of\ \$600|ska\ voucher\ benefit\ worth\ \$600|ska\ voucher\ benefits\ worth\ \$600|ska\ voucher\ benefit\ up\ to\ \$600|ska\ voucher\ benefits\ up\ to\ \$600|ska\ voucher\ benefit\ of\ \$800|ska\ voucher\ benefits\ of\ \$800|ska\ voucher\ benefit\ worth\ \$800|ska\ voucher\ benefits\ worth\ \$800|ska\ voucher\ benefit\ up\ to\ \$800|ska\ voucher\ benefits\ up\ to\ \$800|ska\ voucher\ benefit\ for\ dads|ska\ voucher\ benefits\ for\ dads|ska\ voucher\ benefit\ for\ fathers|ska\ voucher\ benefits\ for\ fathers|ska\ voucher\ benefits\ for\ parents|ska\ voucher\ benefit\ for\ crew|ska\ voucher\ benefits\ for\ crew|ska\ voucher\ benefit\ for\ aides|ska\ voucher\ benefits\ for\ aides|ska\ voucher\ benefit\ for\ temps|ska\ voucher\ benefits\ for\ temps|ska\ voucher\ benefit\ for\ helpers|ska\ voucher\ benefits\ for\ helpers|ska\ voucher\ benefit\ for\ apprentices|ska\ voucher\ benefits\ for\ apprentices|ska\ voucher\ benefit\ for\ applicants|ska\ voucher\ benefits\ for\ applicants|ska\ voucher\ benefit\ for\ candidates|ska\ voucher\ benefits\ for\ candidates|ska\ voucher\ benefit\ for\ executives|ska\ voucher\ benefits\ for\ executives|ska\ voucher\ benefit\ bonus|ska\ voucher\ benefits\ bonus|ska\ voucher\ benefit\ grant|ska\ voucher\ benefits\ grant|ska\ voucher\ benefit\ points|ska\ voucher\ benefits\ points|ska\ voucher\ benefit\ reward|ska\ voucher\ benefits\ reward|ska\ voucher\ benefit\ coverage|ska\ voucher\ benefits\ coverage|ska\ voucher\ benefit\ fund|ska\ voucher\ benefits\ fund|ska\ voucher\ benefit\ support|ska\ voucher\ benefits\ support|additional\ ska\ voucher\ benefit|additional\ ska\ voucher\ benefits|extra\ ska\ voucher\ benefit|extra\ ska\ voucher\ benefits|ska\ voucher\ benefit\ \$400|ska\ voucher\ benefits\ \$400|ska\ voucher\ benefit\ \$600|ska\ voucher\ benefits\ \$600|ska\ voucher\ benefit\ \$800|ska\ voucher\ benefits\ \$800|ska\ voucher\ benefit\ \$900|ska\ voucher\ benefits\ \$900|ska\ voucher\ benefit\ of\ \$900|ska\ voucher\ benefits\ of\ \$900|ska\ voucher\ benefit\ worth\ \$900|ska\ voucher\ benefits\ worth\ \$900|ska\ voucher\ benefit\ up\ to\ \$900|ska\ voucher\ benefits\ up\ to\ \$900|ska\ voucher\ benefit\ for\ moms|ska\ voucher\ benefits\ for\ moms|ska\ voucher\ benefit\ for\ mothers|ska\ voucher\ benefits\ for\ mothers|ska\ voucher\ benefit\ for\ kids|ska\ voucher\ benefits\ for\ kids|ska\ voucher\ benefit\ for\ children|ska\ voucher\ benefits\ for\ children|ska\ voucher\ benefit\ for\ seniors|ska\ voucher\ benefits\ for\ seniors|ska\ voucher\ benefit\ for\ retirees|ska\ voucher\ benefits\ for\ retirees|ska\ voucher\ benefit\ for\ veterans|ska\ voucher\ benefits\ for\ veterans|ska\ voucher\ benefit\ for\ spouses|ska\ voucher\ benefits\ for\ spouses|ska\ voucher\ benefit\ for\ partners|ska\ voucher\ benefits\ for\ partners|ska\ voucher\ benefit\ for\ families|ska\ voucher\ benefits\ for\ families|ska\ voucher\ benefit\ for\ dependents|ska\ voucher\ benefits\ for\ dependents|ska\ voucher\ benefit\ card|ska\ voucher\ benefits\ card|ska\ voucher\ benefit\ pass|ska\ voucher\ benefits\ pass|ska\ voucher\ benefit\ access|ska\ voucher\ benefits\ access|ska\ voucher\ benefit\ entry|ska\ voucher\ benefits\ entry|ska\ voucher\ benefit\ \$1000|ska\ voucher\ benefits\ \$1000|ska\ voucher\ benefit\ worth\ \$1000|ska\ voucher\ benefits\ worth\ \$1000|ska\ voucher\ benefit\ up\ to\ \$1000|ska\ voucher\ benefits\ up\ to\ \$1000|ska\ voucher\ benefit\ \$125|ska\ voucher\ benefits\ \$125|ska\ voucher\ benefit\ \$175|ska\ voucher\ benefits\ \$175|ska\ voucher\ benefit\ for\ grandparents|ska\ voucher\ benefits\ for\ grandparents|ska\ voucher\ benefit\ for\ toddlers|ska\ voucher\ benefits\ for\ toddlers|ska\ voucher\ benefit\ for\ infants|ska\ voucher\ benefits\ for\ infants|ska\ voucher\ benefit\ for\ babies|ska\ voucher\ benefits\ for\ babies|ska\ voucher\ benefit\ for\ teens|ska\ voucher\ benefits\ for\ teens|ska\ voucher\ benefit\ for\ teenagers|ska\ voucher\ benefits\ for\ teenagers|ska\ voucher\ benefit\ for\ adults|ska\ voucher\ benefits\ for\ adults|ska\ voucher\ benefit\ for\ women|ska\ voucher\ benefits\ for\ women|ska\ voucher\ benefit\ for\ men|ska\ voucher\ benefits\ for\ men|ska\ voucher\ benefit\ for\ girls|ska\ voucher\ benefits\ for\ girls|ska\ voucher\ benefit\ for\ boys|ska\ voucher\ benefits\ for\ boys|ska\ voucher\ benefit\ ticket|ska\ voucher\ benefits\ ticket|ska\ voucher\ benefits\ voucher|ska\ voucher\ benefit\ membership|ska\ voucher\ benefits\ membership|ska\ voucher\ benefit\ subscription|ska\ voucher\ benefits\ subscription|ska\ voucher\ benefit\ \$1500|ska\ voucher\ benefits\ \$1500|ska\ voucher\ benefit\ worth\ \$1500|ska\ voucher\ benefits\ worth\ \$1500|ska\ voucher\ benefit\ up\ to\ \$1500|ska\ voucher\ benefits\ up\ to\ \$1500|ska\ voucher\ benefit\ \$225|ska\ voucher\ benefits\ \$225|ska\ voucher\ benefit\ \$275|ska\ voucher\ benefits\ \$275|ska\ voucher\ benefit\ is\ included|ska\ voucher\ benefits\ are\ included|ska\ voucher\ benefit\ is\ provided|ska\ voucher\ benefits\ are\ provided|ska\ voucher\ benefit\ \-\ included|ska\ voucher\ benefits\ \-\ included|ska\ voucher\ benefit\ \-\ provided|ska\ voucher\ benefits\ \-\ provided|a\ monthly\ ska\ voucher\ benefit|a\ monthly\ ska\ voucher\ benefits|the\ monthly\ ska\ voucher\ benefit|ska\ voucher\ benefit\ per\ month|ska\ voucher\ benefits\ per\ month|ska\ voucher\ benefit\ per\ year|ska\ voucher\ benefits\ per\ year|ska\ voucher\ benefit\ \(worth\ \$100\)|ska\ voucher\ benefits\ \(worth\ \$100\)|ska\ voucher\ benefit\ \&\ more|ska\ voucher\ benefits\ \&\ more|ska\ voucher\ benefit\ from\ day\ one|ska\ voucher\ benefits\ from\ day\ one|ska\ voucher\ benefit\ for\ every\ employee|ska\ voucher\ benefits\ for\ every\ employee|ska\ voucher\ benefit\ for\ each\ employee|ska\ voucher\ benefits\ for\ each\ employee|ska\ voucher\ benefit\ for\ every\ worker|ska\ voucher\ benefits\ for\ every\ worker|ska\ voucher\ benefit\ for\ each\ worker|ska\ voucher\ benefits\ for\ each\ worker|ska\ voucher\ benefit\ for\ employee|ska\ voucher\ benefits\ for\ employee|ska\ voucher\ benefit\ for\ worker|ska\ voucher\ benefits\ for\ worker|ska\ voucher\ benefit\ for\ all\ the\ staff|ska\ voucher\ benefits\ for\ all\ the\ staff|ska\ voucher\ benefit\ for\ all\ the\ employees|ska\ voucher\ benefits\ for\ all\ the\ employees|ska\ voucher\ benefit\ perks|ska\ voucher\ benefits\ perks|ska\ voucher\ benefit\ weekly|ska\ voucher\ benefits\ weekly|ska\ voucher\ benefit\ \$700|ska\ voucher\ benefits\ \$700|ska\ voucher\ benefit\ \$500|ska\ voucher\ benefits\ \$500|ska\ voucher\ benefit\ worth\ \$950|ska\ voucher\ benefits\ worth\ \$950|ska\ voucher\ benefit\ worth\ \$700|ska\ voucher\ benefits\ worth\ \$700|ska\ voucher\ benefit\ up\ to\ \$700|ska\ voucher\ benefits\ up\ to\ \$700|ska\ voucher\ benefit\ for\ sons|ska\ voucher\ benefits\ for\ sons|ska\ voucher\ benefit\ for\ daughters|ska\ voucher\ benefits\ for\ daughters|ska\ voucher\ benefit\ for\ siblings|ska\ voucher\ benefits\ for\ siblings|ska\ voucher\ benefit\ for\ brothers|ska\ voucher\ benefits\ for\ brothers|ska\ voucher\ benefit\ for\ sisters|ska\ voucher\ benefits\ for\ sisters|ska\ voucher\ benefit\ for\ husbands|ska\ voucher\ benefits\ for\ husbands|ska\ voucher\ benefit\ for\ wives|ska\ voucher\ benefits\ for\ wives|ska\ voucher\ benefit\ for\ grandchildren|ska\ voucher\ benefits\ for\ grandchildren|ska\ voucher\ benefit\ for\ nieces|ska\ voucher\ benefits\ for\ nieces|ska\ voucher\ benefit\ for\ nephews|ska\ voucher\ benefits\ for\ nephews|ska\ voucher\ benefit\ for\ uncles|ska\ voucher\ benefits\ for\ uncles|ska\ voucher\ benefit\ for\ aunts|ska\ voucher\ benefits\ for\ aunts|ska\ voucher\ benefit\ for\ cousins|ska\ voucher\ benefits\ for\ cousins|ska\ voucher\ benefit\ wallet|ska\ voucher\ benefits\ wallet|ska\ voucher\ benefit\ gift|ska\ voucher\ benefits\ gift|ska\ voucher\ benefit\ coupon|ska\ voucher\ benefits\ coupon|ska\ voucher\ benefit\ deal|ska\ voucher\ benefits\ deal|ska\ voucher\ benefit\ credit\ card|ska\ voucher\ benefits\ credit\ card|ska\ voucher\ benefit\ gift\ card|ska\ voucher\ benefits\ gift\ card|ska\ voucher\ benefit\ \$2000|ska\ voucher\ benefits\ \$2000|ska\ voucher\ benefit\ worth\ \$2000|ska\ voucher\ benefits\ worth\ \$2000|ska\ voucher\ benefit\ up\ to\ \$2000|ska\ voucher\ benefits\ up\ to\ \$2000|ska\ voucher\ benefit\ \$325|ska\ voucher\ benefits\ \$325|ska\ voucher\ benefit\ \$375|ska\ voucher\ benefits\ \$375|ska\ voucher\ benefit…|ska\ voucher\ benefits…|ska\ voucher\ benefit\ …|ska\ voucher\ benefits\ …|ska\ voucher\ benefit\-|ska\ voucher\ benefits\-|ska\ voucher\ benefit\ \-|ska\ voucher\ benefits\ \-|ska\ voucher\ benefit–|ska\ voucher\ benefits–|ska\ voucher\ benefit—|ska\ voucher\ benefits—|ska\ voucher\ benefit\ wallet\ for\ employees|ska\ voucher\ benefits\ wallet\ for\ employees|ska\ voucher\ benefit\ wallet\ for\ staff|ska\ voucher\ benefits\ wallet\ for\ staff|ska\ voucher\ benefit\ for\ in\-laws|ska\ voucher\ benefits\ for\ in\-laws|ska\ voucher\ benefit\ for\ stepchildren|ska\ voucher\ benefits\ for\ stepchildren|ska\ voucher\ benefit\ for\ stepkids|ska\ voucher\ benefits\ for\ stepkids|ska\ voucher\ benefit\ for\ foster\ children|ska\ voucher\ benefits\ for\ foster\ children|ska\ voucher\ benefit\ for\ adopted\ children|ska\ voucher\ benefits\ for\ adopted\ children|ska\ voucher\ benefit\ for\ godchildren|ska\ voucher\ benefits\ for\ godchildren|ska\ voucher\ benefit\ for\ grandsons|ska\ voucher\ benefits\ for\ grandsons|ska\ voucher\ benefit\ for\ granddaughters|ska\ voucher\ benefits\ for\ granddaughters|ska\ voucher\ benefit\ for\ great\-grandchildren|ska\ voucher\ benefits\ for\ great\-grandchildren|ska\ voucher\ benefit\ for\ parents\-in\-law|ska\ voucher\ benefits\ for\ parents\-in\-law|ska\ voucher\ benefit\ for\ mothers\-in\-law|ska\ voucher\ benefits\ for\ mothers\-in\-law|ska\ voucher\ benefit\ for\ fathers\-in\-law|ska\ voucher\ benefits\ for\ fathers\-in\-law|ska\ voucher\ benefit\ for\ sisters\-in\-law|ska\ voucher\ benefits\ for\ sisters\-in\-law|ska\ voucher\ benefit\ for\ brothers\-in\-law|ska\ voucher\ benefits\ for\ brothers\-in\-law|ska\ voucher\ benefit\ check|ska\ voucher\ benefits\ check|ska\ voucher\ benefit\ payout|ska\ voucher\ benefits\ payout|ska\ voucher\ benefit\ app|ska\ voucher\ benefits\ app|ska\ voucher\ benefit\ portal|ska\ voucher\ benefits\ portal|ska\ voucher\ benefit\ account|ska\ voucher\ benefits\ account|ska\ voucher\ benefit\ balance|ska\ voucher\ benefits\ balance|ska\ voucher\ benefit\ \$2500|ska\ voucher\ benefits\ \$2500|ska\ voucher\ benefit\ worth\ \$2500|ska\ voucher\ benefits\ worth\ \$2500|ska\ voucher\ benefit\ up\ to\ \$2500|ska\ voucher\ benefits\ up\ to\ \$2500|ska\ voucher\ benefit\ \$100|ska\ voucher\ benefits\ \$100|ska\ voucher\ benefit\ \$425|ska\ voucher\ benefits\ \$425|ska\ voucher\ benefit\ \$475|ska\ voucher\ benefits\ \$475|ska\ voucher\ benefit\ each\ month|ska\ voucher\ benefits\ each\ month|ska\ voucher\ benefit\ every\ month|ska\ voucher\ benefits\ every\ month|ska\ voucher\ benefit\ each\ year|ska\ voucher\ benefits\ each\ year|ska\ voucher\ benefit\ every\ year|ska\ voucher\ benefits\ every\ year|ska\ voucher\ benefit\ each\ week|ska\ voucher\ benefits\ each\ week|ska\ voucher\ benefit\ every\ week|ska\ voucher\ benefits\ every\ week|ska\ voucher\ benefit\ each\ day|ska\ voucher\ benefits\ each\ day|ska\ voucher\ benefit\ every\ day|ska\ voucher\ benefits\ every\ day|ska\ voucher\ benefit\ per\ week|ska\ voucher\ benefits\ per\ week|ska\ voucher\ benefit\ per\ day|ska\ voucher\ benefits\ per\ day|ska\ voucher\ benefit;|ska\ voucher\ benefits;|ska\ voucher\ benefit,|ska\ voucher\ benefits,|ska\ voucher\ benefit\ check\ for\ employees|ska\ voucher\ benefits\ check\ for\ employees|ska\ voucher\ benefit\ account\ for\ staff|ska\ voucher\ benefits\ account\ for\ staff|free\ ska\ voucher\ benefits\ for\ all\ staff|free\ ska\ voucher\ benefit\ for\ all\ employees|free\ ska\ voucher\ benefits\ for\ all\ employees|free\ ska\ voucher\ benefits\ for\ team|free\ ska\ voucher\ benefit\ for\ volunteers|free\ ska\ voucher\ benefits\ for\ volunteers|free\ ska\ voucher\ benefit\ for\ workers|free\ ska\ voucher\ benefits\ for\ workers|free\ ska\ voucher\ benefit\ for\ everyone|free\ ska\ voucher\ benefits\ for\ everyone|free\ ska\ voucher\ benefit\ for\ team\ members|free\ ska\ voucher\ benefits\ for\ team\ members|free\ ska\ voucher\ benefit\ for\ colleagues|free\ ska\ voucher\ benefits\ for\ colleagues|includes\ ska\ voucher\ benefit\ for\ staff|includes\ ska\ voucher\ benefits\ for\ staff|includes\ ska\ voucher\ benefit\ for\ employees|includes\ ska\ voucher\ benefits\ for\ employees|includes\ ska\ voucher\ benefit\ for\ all\ staff|includes\ ska\ voucher\ benefits\ for\ all\ staff|includes\ ska\ voucher\ benefit\ for\ all\ employees|includes\ ska\ voucher\ benefits\ for\ all\ employees|includes\ ska\ voucher\ benefit\ for\ team|includes\ ska\ voucher\ benefits\ for\ team|includes\ ska\ voucher\ benefit\ for\ volunteers|includes\ ska\ voucher\ benefits\ for\ volunteers|includes\ ska\ voucher\ benefit\ for\ workers|includes\ ska\ voucher\ benefits\ for\ workers|includes\ ska\ voucher\ benefit\ for\ everyone|includes\ ska\ voucher\ benefits\ for\ everyone|includes\ ska\ voucher\ benefit\ for\ team\ members|includes\ ska\ voucher\ benefits\ for\ team\ members|includes\ ska\ voucher\ benefit\ for\ colleagues|includes\ ska\ voucher\ benefits\ for\ colleagues|with\ ska\ voucher\ benefit\ for\ staff|with\ ska\ voucher\ benefits\ for\ staff|with\ ska\ voucher\ benefit\ for\ employees|with\ ska\ voucher\ benefits\ for\ employees|with\ ska\ voucher\ benefit\ for\ all\ staff|with\ ska\ voucher\ benefits\ for\ all\ staff|with\ ska\ voucher\ benefit\ for\ all\ employees|with\ ska\ voucher\ benefits\ for\ all\ employees|with\ ska\ voucher\ benefit\ for\ team|with\ ska\ voucher\ benefits\ for\ team|with\ ska\ voucher\ benefit\ for\ volunteers|with\ ska\ voucher\ benefits\ for\ volunteers|with\ ska\ voucher\ benefit\ for\ workers|with\ ska\ voucher\ benefits\ for\ workers|with\ ska\ voucher\ benefit\ for\ everyone|with\ ska\ voucher\ benefits\ for\ everyone|with\ ska\ voucher\ benefit\ for\ team\ members|with\ ska\ voucher\ benefits\ for\ team\ members|with\ ska\ voucher\ benefit\ for\ colleagues|with\ ska\ voucher\ benefits\ for\ colleagues|our\ ska\ voucher\ benefits\ for\ employees|our\ ska\ voucher\ benefit\ for\ all\ staff|our\ ska\ voucher\ benefits\ for\ all\ staff|our\ ska\ voucher\ benefit\ for\ all\ employees|our\ ska\ voucher\ benefits\ for\ all\ employees|our\ ska\ voucher\ benefits\ for\ team|our\ ska\ voucher\ benefit\ for\ volunteers|our\ ska\ voucher\ benefits\ for\ volunteers|our\ ska\ voucher\ benefit\ for\ workers|our\ ska\ voucher\ benefits\ for\ workers|our\ ska\ voucher\ benefit\ for\ everyone|our\ ska\ voucher\ benefits\ for\ everyone|our\ ska\ voucher\ benefit\ for\ team\ members|our\ ska\ voucher\ benefits\ for\ team\ members|our\ ska\ voucher\ benefit\ for\ colleagues|our\ ska\ voucher\ benefits\ for\ colleagues|your\ ska\ voucher\ benefits\ for\ staff|your\ ska\ voucher\ benefit\ for\ employees|your\ ska\ voucher\ benefits\ for\ employees|your\ ska\ voucher\ benefit\ for\ all\ staff|your\ ska\ voucher\ benefits\ for\ all\ staff|your\ ska\ voucher\ benefit\ for\ all\ employees|your\ ska\ voucher\ benefits\ for\ all\ employees|your\ ska\ voucher\ benefit\ for\ team|your\ ska\ voucher\ benefits\ for\ team|your\ ska\ voucher\ benefit\ for\ volunteers|your\ ska\ voucher\ benefits\ for\ volunteers|your\ ska\ voucher\ benefit\ for\ workers|your\ ska\ voucher\ benefits\ for\ workers|your\ ska\ voucher\ benefit\ for\ everyone|your\ ska\ voucher\ benefits\ for\ everyone|your\ ska\ voucher\ benefit\ for\ team\ members|your\ ska\ voucher\ benefits\ for\ team\ members|your\ ska\ voucher\ benefit\ for\ colleagues|your\ ska\ voucher\ benefits\ for\ colleagues|ska\ voucher\ benefit\ for\ widows|ska\ voucher\ benefits\ for\ widows|ska\ voucher\ benefit\ for\ widowers|ska\ voucher\ benefits\ for\ widowers|ska\ voucher\ benefit\ for\ orphans|ska\ voucher\ benefits\ for\ orphans|ska\ voucher\ benefit\ for\ foster\ parents|ska\ voucher\ benefits\ for\ foster\ parents|ska\ voucher\ benefit\ for\ single\ parents|ska\ voucher\ benefits\ for\ single\ parents|ska\ voucher\ benefit\ for\ new\ parents|ska\ voucher\ benefits\ for\ new\ parents|ska\ voucher\ benefit\ for\ expecting\ mothers|ska\ voucher\ benefits\ for\ expecting\ mothers|ska\ voucher\ benefit\ for\ pregnant\ women|ska\ voucher\ benefits\ for\ pregnant\ women|ska\ voucher\ benefit\ helpline|ska\ voucher\ benefits\ helpline|ska\ voucher\ benefit\ hotline|ska\ voucher\ benefits\ hotline|ska\ voucher\ benefit\ center|ska\ voucher\ benefits\ center|ska\ voucher\ benefit\ centre|ska\ voucher\ benefits\ centre|ska\ voucher\ benefit\ office|ska\ voucher\ benefits\ office|ska\ voucher\ benefit\ desk|ska\ voucher\ benefits\ desk|ska\ voucher\ benefit\ line|ska\ voucher\ benefits\ line|ska\ voucher\ benefit\ \$3000|ska\ voucher\ benefits\ \$3000|ska\ voucher\ benefit\ worth\ \$3000|ska\ voucher\ benefits\ worth\ \$3000|ska\ voucher\ benefit\ up\ to\ \$3000|ska\ voucher\ benefits\ up\ to\ \$3000|ska\ voucher\ benefit\ \$525|ska\ voucher\ benefits\ \$525|ska\ voucher\ benefit\ \$575|ska\ voucher\ benefits\ \$575|ska\ voucher\ benefit\ twice\ a\ month|ska\ voucher\ benefits\ twice\ a\ month|ska\ voucher\ benefit\ twice\ a\ year|ska\ voucher\ benefits\ twice\ a\ year|ska\ voucher\ benefit\ once\ a\ month|ska\ voucher\ benefits\ once\ a\ month|ska\ voucher\ benefit\ once\ a\ year|ska\ voucher\ benefits\ once\ a\ year|ska\ voucher\ benefit\.\.|ska\ voucher\ benefits\.\.|free\ ska\-voucher\ benefit|free\ ska\-voucher\ benefits|includes\ ska\-voucher\ benefit|includes\ ska\-voucher\ benefits|with\ ska\-voucher\ benefit|with\ ska\-voucher\ benefits|our\ ska\-voucher\ benefit|our\ ska\-voucher\ benefits|your\ ska\-voucher\ benefit|your\ ska\-voucher\ benefits|a\ ska\-voucher\ benefits|the\ ska\-voucher\ benefit|monthly\ ska\-voucher\ benefit|monthly\ ska\-voucher\ benefits|annual\ ska\-voucher\ benefit|annual\ ska\-voucher\ benefits|generous\ ska\-voucher\ benefit|generous\ ska\-voucher\ benefits|paid\ ska\-voucher\ benefit|paid\ ska\-voucher\ benefits|ska\-voucher\ benefits\ for\ employees|ska\-voucher\ benefits\ for\ all\ staff|ska\-voucher\ benefits\ for\ all\ employees|ska\-voucher\ benefits\ for\ team|ska\-voucher\ benefit\ for\ volunteers|ska\-voucher\ benefits\ for\ volunteers|ska\-voucher\ benefit\ for\ workers|ska\-voucher\ benefits\ for\ workers|ska\-voucher\ benefit\ for\ everyone|ska\-voucher\ benefits\ for\ everyone|ska\-voucher\ benefit\ for\ team\ members|ska\-voucher\ benefits\ for\ team\ members|ska\-voucher\ benefit\ for\ colleagues|ska\-voucher\ benefits\ for\ colleagues|ska\-voucher\ benefit\ for\ contractors|ska\-voucher\ benefits\ for\ contractors|ska\-voucher\ benefit\ for\ interns|ska\-voucher\ benefits\ for\ interns|ska\-voucher\ benefit\ package|ska\-voucher\ benefits\ package|ska\-voucher\ benefit\ scheme|ska\-voucher\ benefits\ scheme|ska\-voucher\ benefit\ policy|ska\-voucher\ benefits\ policy|ska\-voucher\ benefit\ perk|ska\-voucher\ benefits\ perk|ska\-voucher\ benefit\ options|ska\-voucher\ benefits\ options|ska\ voucher\ benefit\ \$3500|ska\ voucher\ benefits\ \$3500|ska\ voucher\ benefit\ worth\ \$3500|ska\ voucher\ benefits\ worth\ \$3500|ska\ voucher\ benefit\ up\ to\ \$3500|ska\ voucher\ benefits\ up\ to\ \$3500|ska\ voucher\ benefit\ \$625|ska\ voucher\ benefits\ \$625|ska\ voucher\ benefit\ \$675|ska\ voucher\ benefits\ \$675|ska\ voucher\ benefit\ for\ stepparents|ska\ voucher\ benefits\ for\ stepparents|ska\ voucher\ benefit\ for\ stepmothers|ska\ voucher\ benefits\ for\ stepmothers|ska\ voucher\ benefit\ for\ stepfathers|ska\ voucher\ benefits\ for\ stepfathers|ska\ voucher\ benefit\ for\ godparents|ska\ voucher\ benefits\ for\ godparents|ska\ voucher\ benefit\ for\ godmothers|ska\ voucher\ benefits\ for\ godmothers|ska\ voucher\ benefit\ for\ godfathers|ska\ voucher\ benefits\ for\ godfathers|ska\ voucher\ benefit\ for\ boyfriends|ska\ voucher\ benefits\ for\ boyfriends|ska\ voucher\ benefit\ for\ girlfriends|ska\ voucher\ benefits\ for\ girlfriends|ska\ voucher\ benefit\ marketplace|ska\ voucher\ benefits\ marketplace|ska\ voucher\ benefit\ store|ska\ voucher\ benefits\ store|ska\ voucher\ benefit\ shop|ska\ voucher\ benefits\ shop|ska\ voucher\ benefit\ catalog|ska\ voucher\ benefits\ catalog|ska\ voucher\ benefit\ catalogue|ska\ voucher\ benefits\ catalogue|ska\ voucher\ benefit\ directory|ska\ voucher\ benefits\ directory|ska\ voucher\ benefit\ guide|ska\ voucher\ benefits\ guide|ska\ voucher\ benefit\ handbook|ska\ voucher\ benefits\ handbook|ska\ voucher\ benefit\ every\ other\ month|ska\ voucher\ benefits\ every\ other\ month|ska\ voucher\ benefit\ every\ other\ year|ska\ voucher\ benefits\ every\ other\ year|ska\ voucher\ benefit\ every\ other\ week|ska\ voucher\ benefits\ every\ other\ week|ska\ voucher\ benefit\ twice\ weekly|ska\ voucher\ benefits\ twice\ weekly|ska\ voucher\ benefit\ twice\ monthly|ska\ voucher\ benefits\ twice\ monthly|ska\ voucher\ benefit\ twice\ yearly|ska\ voucher\ benefits\ twice\ yearly|ska\ voucher\ benefit\ once\ weekly|ska\ voucher\ benefits\ once\ weekly|ska\ voucher\ benefits\.\.\.|"ska\ voucher\ benefit"|"ska\ voucher\ benefits"|'ska\ voucher\ benefit'|'ska\ voucher\ benefits'|“ska\ voucher\ benefit”|“ska\ voucher\ benefits”|‘ska\ voucher\ benefit’|‘ska\ voucher\ benefits’|\[ska\ voucher\ benefit\]|\[ska\ voucher\ benefits\]|\{ska\ voucher\ benefit\}|\{ska\ voucher\ benefits\}|«ska\ voucher\ benefit»|«ska\ voucher\ benefits»|\(ska\ voucher\ benefit|\(ska\ voucher\ benefits|\[ska\ voucher\ benefit|\[ska\ voucher\ benefits|ska​\ voucher\ benefit|ska​\ voucher\ benefits|ska\ voucher\ bene​fit|ska\ voucher\ bene​fits|ska‌\ voucher\ benefit|ska‌\ voucher\ benefits|ska\ voucher\ bene‌fit|ska\ voucher\ bene‌fits|ska‍\ voucher\ benefit|ska‍\ voucher\ benefits|ska\ voucher\ bene‍fit|ska\ voucher\ bene‍fits|ska­\ voucher\ benefit|ska­\ voucher\ benefits|ska\ voucher\ bene­fit|ska\ voucher\ bene­fits|ska⁠\ voucher\ benefit|ska⁠\ voucher\ benefits|ska\ voucher\ bene⁠fit|ska\ voucher\ bene⁠fits|ska﻿\ voucher\ benefit|ska﻿\ voucher\ benefits|ska\ voucher\ bene﻿fit|ska\ voucher\ bene﻿fits|ska\ voucher\ benefit\ \&\ perks|ska\ voucher\ benefits\ \&\ perks|ska\ voucher\ benefit\ \+\ perks|ska\ voucher\ benefits\ \+\ perks|ska\ voucher\ benefit\ \&\ benefits|ska\ voucher\ benefits\ \&\ benefits|ska\ voucher\ benefit\ \+\ benefits|ska\ voucher\ benefits\ \+\ benefits|ska\ voucher\ benefit\ \&\ extras|ska\ voucher\ benefits\ \&\ extras|ska\ voucher\ benefit\ \+\ extras|ska\ voucher\ benefits\ \+\ extras|plus\ ska\ voucher\ benefit|plus\ ska\ voucher\ benefits|plus\ ska\ voucher\ benefit\ program|plus\ ska\ voucher\ benefits\ program|also\ ska\ voucher\ benefit|also\ ska\ voucher\ benefits|also\ ska\ voucher\ benefit\ program|also\ ska\ voucher\ benefits\ program|our\ ska\ voucher\ benefit\ scheme|our\ ska\ voucher\ benefits\ scheme|our\ ska\ voucher\ benefit\ perk|our\ ska\ voucher\ benefits\ perk|your\ ska\ voucher\ benefits\ program|your\ ska\ voucher\ benefits\ plan|your\ ska\ voucher\ benefit\ package|your\ ska\ voucher\ benefits\ package|your\ ska\ voucher\ benefit\ scheme|your\ ska\ voucher\ benefits\ scheme|your\ ska\ voucher\ benefit\ perk|your\ ska\ voucher\ benefits\ perk|the\ ska\ voucher\ benefits\ program|the\ ska\ voucher\ benefits\ scheme|the\ ska\ voucher\ benefits\ perk|a\ ska\ voucher\ benefits\ scheme|a\ ska\ voucher\ benefits\ perk|free\ ska\ voucher\ benefit\ package|free\ ska\ voucher\ benefits\ package|free\ ska\ voucher\ benefit\ scheme|free\ ska\ voucher\ benefits\ scheme|free\ ska\ voucher\ benefit\ perk|free\ ska\ voucher\ benefits\ perk|staff\ ska\ voucher\ benefits\ program|staff\ ska\ voucher\ benefit\ plan|staff\ ska\ voucher\ benefits\ plan|staff\ ska\ voucher\ benefit\ package|staff\ ska\ voucher\ benefits\ package|staff\ ska\ voucher\ benefit\ scheme|staff\ ska\ voucher\ benefits\ scheme|staff\ ska\ voucher\ benefit\ perk|staff\ ska\ voucher\ benefits\ perk|employee\ ska\ voucher\ benefits\ plan|employee\ ska\ voucher\ benefit\ package|employee\ ska\ voucher\ benefits\ package|employee\ ska\ voucher\ benefit\ scheme|employee\ ska\ voucher\ benefits\ scheme|employee\ ska\ voucher\ benefit\ perk|employee\ ska\ voucher\ benefits\ perk|monthly\ ska\ voucher\ benefit\ scheme|monthly\ ska\ voucher\ benefits\ scheme|monthly\ ska\ voucher\ benefit\ perk|monthly\ ska\ voucher\ benefits\ perk|annual\ ska\ voucher\ benefits\ program|annual\ ska\ voucher\ benefits\ plan|annual\ ska\ voucher\ benefits\ package|annual\ ska\ voucher\ benefit\ scheme|annual\ ska\ voucher\ benefits\ scheme|annual\ ska\ voucher\ benefit\ perk|annual\ ska\ voucher\ benefits\ perk|generous\ ska\ voucher\ benefits\ plan|generous\ ska\ voucher\ benefits\ package|generous\ ska\ voucher\ benefit\ scheme|generous\ ska\ voucher\ benefits\ scheme|generous\ ska\ voucher\ benefit\ perk|generous\ ska\ voucher\ benefits\ perk|paid\ ska\ voucher\ benefit\ program|paid\ ska\ voucher\ benefits\ program|paid\ ska\ voucher\ benefit\ plan|paid\ ska\ voucher\ benefits\ plan|paid\ ska\ voucher\ benefit\ package|paid\ ska\ voucher\ benefits\ package|paid\ ska\ voucher\ benefit\ scheme|paid\ ska\ voucher\ benefits\ scheme|paid\ ska\ voucher\ benefit\ perk|paid\ ska\ voucher\ benefits\ perk|includes\ ska\ voucher\ benefits\ program|includes\ ska\ voucher\ benefit\ plan|includes\ ska\ voucher\ benefits\ plan|includes\ ska\ voucher\ benefit\ package|includes\ ska\ voucher\ benefits\ package|includes\ ska\ voucher\ benefit\ scheme|includes\ ska\ voucher\ benefits\ scheme|includes\ ska\ voucher\ benefit\ perk|includes\ ska\ voucher\ benefits\ perk|with\ ska\ voucher\ benefit\ program|with\ ska\ voucher\ benefits\ program|with\ ska\ voucher\ benefit\ plan|with\ ska\ voucher\ benefits\ plan|with\ ska\ voucher\ benefit\ package|with\ ska\ voucher\ benefits\ package|with\ ska\ voucher\ benefit\ scheme|with\ ska\ voucher\ benefits\ scheme|with\ ska\ voucher\ benefit\ perk|with\ ska\ voucher\ benefits\ perk|ska\ voucher\ benefit\ for\ fiances|ska\ voucher\ benefits\ for\ fiances|ska\ voucher\ benefit\ for\ fiancees|ska\ voucher\ benefits\ for\ fiancees|ska\ voucher\ benefit\ for\ roommates|ska\ voucher\ benefits\ for\ roommates|ska\ voucher\ benefit\ for\ housemates|ska\ voucher\ benefits\ for\ housemates|ska\ voucher\ benefit\ for\ neighbors|ska\ voucher\ benefits\ for\ neighbors|ska\ voucher\ benefit\ for\ neighbours|ska\ voucher\ benefits\ for\ neighbours|ska\ voucher\ benefit\ for\ guests|ska\ voucher\ benefits\ for\ guests|ska\ voucher\ benefit\ for\ visitors|ska\ voucher\ benefits\ for\ visitors|ska\ voucher\ benefit\ lounge|ska\ voucher\ benefits\ lounge|ska\ voucher\ benefit\ room|ska\ voucher\ benefits\ room|ska\ voucher\ benefit\ space|ska\ voucher\ benefits\ space|ska\ voucher\ benefit\ area|ska\ voucher\ benefits\ area|ska\ voucher\ benefit\ zone|ska\ voucher\ benefits\ zone|ska\ voucher\ benefit\ corner|ska\ voucher\ benefits\ corner|ska\ voucher\ benefit\ hub|ska\ voucher\ benefits\ hub|ska\ voucher\ benefit\ club|ska\ voucher\ benefits\ club|ska\ voucher\ benefit\ \$4000|ska\ voucher\ benefits\ \$4000|ska\ voucher\ benefit\ worth\ \$4000|ska\ voucher\ benefits\ worth\ \$4000|ska\ voucher\ benefit\ up\ to\ \$4000|ska\ voucher\ benefits\ up\ to\ \$4000|ska\ voucher\ benefit\ \$725|ska\ voucher\ benefits\ \$725|ska\ voucher\ benefit\ \$775|ska\ voucher\ benefits\ \$775|ska\ voucher\ benefit\ every\ fortnight|ska\ voucher\ benefits\ every\ fortnight|ska\ voucher\ benefit\ fortnightly|ska\ voucher\ benefits\ fortnightly|ska\ voucher\ benefit\ biweekly|ska\ voucher\ benefits\ biweekly|ska\ voucher\ benefit\ every\ two\ weeks|ska\ voucher\ benefits\ every\ two\ weeks|ska\ voucher\ benefit\ every\ two\ months|ska\ voucher\ benefits\ every\ two\ months|ska\ voucher\ benefit\~|ska\ voucher\ benefits\~|ska\ voucher\ benefit\*|ska\ voucher\ benefits\*|ska\ voucher\ benefit\ for\ landlords|ska\ voucher\ benefits\ for\ landlords|ska\ voucher\ benefit\ for\ landladies|ska\ voucher\ benefits\ for\ landladies|ska\ voucher\ benefit\ for\ tenants|ska\ voucher\ benefits\ for\ tenants|ska\ voucher\ benefit\ for\ renters|ska\ voucher\ benefits\ for\ renters|ska\ voucher\ benefit\ for\ homeowners|ska\ voucher\ benefits\ for\ homeowners|ska\ voucher\ benefit\ for\ residents|ska\ voucher\ benefits\ for\ residents|ska\ voucher\ benefit\ for\ occupants|ska\ voucher\ benefits\ for\ occupants|ska\ voucher\ benefit\ for\ dwellers|ska\ voucher\ benefits\ for\ dwellers|ska\ voucher\ benefit\ for\ lodgers|ska\ voucher\ benefits\ for\ lodgers|ska\ voucher\ benefit\ for\ boarders|ska\ voucher\ benefits\ for\ boarders|ska\ voucher\ benefit\ arena|ska\ voucher\ benefits\ arena|ska\ voucher\ benefit\ stadium|ska\ voucher\ benefits\ stadium|ska\ voucher\ benefit\ venue|ska\ voucher\ benefits\ venue|ska\ voucher\ benefit\ campus|ska\ voucher\ benefits\ campus|ska\ voucher\ benefit\ facility|ska\ voucher\ benefits\ facility|ska\ voucher\ benefit\ complex|ska\ voucher\ benefits\ complex|ska\ voucher\ benefit\ pavilion|ska\ voucher\ benefits\ pavilion|ska\ voucher\ benefit\ terrace|ska\ voucher\ benefits\ terrace|ska\ voucher\ benefit\ balcony|ska\ voucher\ benefits\ balcony|ska\ voucher\ benefit\ deck|ska\ voucher\ benefits\ deck|ska\ voucher\ benefit\ patio|ska\ voucher\ benefits\ patio|ska\ voucher\ benefit\ \$4500|ska\ voucher\ benefits\ \$4500|ska\ voucher\ benefit\ worth\ \$4500|ska\ voucher\ benefits\ worth\ \$4500|ska\ voucher\ benefit\ up\ to\ \$4500|ska\ voucher\ benefits\ up\ to\ \$4500|ska\ voucher\ benefit\ \$825|ska\ voucher\ benefits\ \$825|ska\ voucher\ benefit\ \$875|ska\ voucher\ benefits\ \$875|ska\ voucher\ benefit\ each\ quarter|ska\ voucher\ benefits\ each\ quarter|ska\ voucher\ benefit\ per\ quarter|ska\ voucher\ benefits\ per\ quarter|ska\ voucher\ benefit\ every\ semester|ska\ voucher\ benefits\ every\ semester|ska\ voucher\ benefit\ each\ semester|ska\ voucher\ benefits\ each\ semester|ska\ voucher\ benefit\ per\ semester|ska\ voucher\ benefits\ per\ semester|ska\ voucher\ benefit\ every\ trimester|ska\ voucher\ benefits\ every\ trimester|ska\ voucher\ benefit\^|ska\ voucher\ benefits\^|ska\ voucher\ benefit\#|ska\ voucher\ benefits\#|ska\ voucher\ benefit@|ska\ voucher\ benefits@|•ska\ voucher\ benefit|•ska\ voucher\ benefits|\*\ ska\ voucher\ benefit|\*\ ska\ voucher\ benefits|>\ ska\ voucher\ benefit|>\ ska\ voucher\ benefits|—\ ska\ voucher\ benefit|—\ ska\ voucher\ benefits|–\ ska\ voucher\ benefit|–\ ska\ voucher\ benefits|enjoy\ ska\ voucher\ benefit|enjoy\ ska\ voucher\ benefits|enjoy\ ska\ voucher\ benefit\ program|enjoy\ ska\ voucher\ benefits\ program|get\ ska\ voucher\ benefit|get\ ska\ voucher\ benefits|get\ ska\ voucher\ benefit\ program|get\ ska\ voucher\ benefits\ program|receive\ ska\ voucher\ benefit|receive\ ska\ voucher\ benefits|receive\ ska\ voucher\ benefit\ program|receive\ ska\ voucher\ benefits\ program|offering\ ska\ voucher\ benefit|offering\ ska\ voucher\ benefits|offering\ ska\ voucher\ benefit\ program|offering\ ska\ voucher\ benefits\ program|providing\ ska\ voucher\ benefit|providing\ ska\ voucher\ benefits|providing\ ska\ voucher\ benefit\ program|providing\ ska\ voucher\ benefits\ program|featuring\ ska\ voucher\ benefit|featuring\ ska\ voucher\ benefits|featuring\ ska\ voucher\ benefit\ program|featuring\ ska\ voucher\ benefits\ program|ska\ voucher\ benefit\ \&\ rewards|ska\ voucher\ benefits\ \&\ rewards|ska\ voucher\ benefit\ \+\ rewards|ska\ voucher\ benefits\ \+\ rewards|ska\ voucher\ benefit\ \&\ savings|ska\ voucher\ benefits\ \&\ savings|ska\ voucher\ benefit\ \+\ savings|ska\ voucher\ benefits\ \+\ savings|ska\ voucher\ benefit\ \&\ discounts|ska\ voucher\ benefits\ \&\ discounts|ska\ voucher\ benefit\ \+\ discounts|ska\ voucher\ benefits\ \+\ discounts|‹ska\ voucher\ benefit›|‹ska\ voucher\ benefits›|„ska\ voucher\ benefit“|„ska\ voucher\ benefits“|〈ska\ voucher\ benefit〉|〈ska\ voucher\ benefits〉|​ska\ voucher\ benefit|​ska\ voucher\ benefits|ska\ voucher\ benefit​|ska\ voucher\ benefits​|⁠ska\ voucher\ benefit|⁠ska\ voucher\ benefits|ska\ voucher\ benefit⁠|ska\ voucher\ benefits⁠|﻿ska\ voucher\ benefit|﻿ska\ voucher\ benefits|ska\ voucher\ benefit﻿|ska\ voucher\ benefits﻿|great\ ska\ voucher\ benefit|great\ ska\ voucher\ benefits|great\ ska\ voucher\ benefit\ program|discounted\ ska\ voucher\ benefit|discounted\ ska\ voucher\ benefits|discounted\ ska\ voucher\ benefit\ program|employer\-paid\ ska\ voucher\ benefit|employer\-paid\ ska\ voucher\ benefits|employer\-paid\ ska\ voucher\ benefit\ program|company\-paid\ ska\ voucher\ benefit|company\-paid\ ska\ voucher\ benefits|company\-paid\ ska\ voucher\ benefit\ program|exclusive\ ska\ voucher\ benefit|exclusive\ ska\ voucher\ benefits|exclusive\ ska\ voucher\ benefit\ program|premium\ ska\ voucher\ benefit|premium\ ska\ voucher\ benefits|premium\ ska\ voucher\ benefit\ program|ska\ voucher\ benefit\ after\ probation|ska\ voucher\ benefits\ after\ probation|ska\ voucher\ benefit\ for\ part\-time\ employees|ska\ voucher\ benefits\ for\ part\-time\ employees|ska\ voucher\ benefit\ for\ full\-time\ employees|ska\ voucher\ benefits\ for\ full\-time\ employees|ska\ voucher\ benefit\?\?|ska\ voucher\ benefits\?\?|ska\ voucher\ benefits!\?|ska\ voucher\ benefit\ for\ customers|ska\ voucher\ benefits\ for\ customers|ska\ voucher\ benefit\ for\ clients|ska\ voucher\ benefits\ for\ clients|ska\ voucher\ benefits\ for\ members|ska\ voucher\ benefit\ for\ subscribers|ska\ voucher\ benefits\ for\ subscribers|ska\ voucher\ benefit\ for\ patrons|ska\ voucher\ benefits\ for\ patrons|ska\ voucher\ benefit\ for\ shoppers|ska\ voucher\ benefits\ for\ shoppers|ska\ voucher\ benefit\ for\ buyers|ska\ voucher\ benefits\ for\ buyers|ska\ voucher\ benefit\ for\ users|ska\ voucher\ benefits\ for\ users|ska\ voucher\ benefit\ studio|ska\ voucher\ benefits\ studio|ska\ voucher\ benefit\ gymnasium|ska\ voucher\ benefits\ gymnasium|ska\ voucher\ benefit\ courtyard|ska\ voucher\ benefits\ courtyard|ska\ voucher\ benefit\ garden|ska\ voucher\ benefits\ garden|ska\ voucher\ benefit\ rooftop|ska\ voucher\ benefits\ rooftop|ska\ voucher\ benefit\ clubhouse|ska\ voucher\ benefits\ clubhouse|ska\ voucher\ benefit\ lodge|ska\ voucher\ benefits\ lodge|ska\ voucher\ benefit\ resort|ska\ voucher\ benefits\ resort|ska\ voucher\ benefit\ \$5000|ska\ voucher\ benefits\ \$5000|ska\ voucher\ benefit\ worth\ \$5000|ska\ voucher\ benefits\ worth\ \$5000|ska\ voucher\ benefit\ up\ to\ \$5000|ska\ voucher\ benefits\ up\ to\ \$5000|ska\ voucher\ benefit\ \$925|ska\ voucher\ benefits\ \$925|ska\ voucher\ benefit\ \$975|ska\ voucher\ benefits\ \$975|ska\ voucher\ benefit\ per\ annum|ska\ voucher\ benefits\ per\ annum|ska\ voucher\ benefit\ each\ trimester|ska\ voucher\ benefits\ each\ trimester|ska\ voucher\ benefit\ per\ trimester|ska\ voucher\ benefits\ per\ trimester|ska\ voucher\ benefit\ every\ academic\ year|ska\ voucher\ benefits\ every\ academic\ year|ska\ voucher\ benefit\ each\ academic\ year|ska\ voucher\ benefits\ each\ academic\ year|claim\ ska\ voucher\ benefit|claim\ ska\ voucher\ benefits|redeem\ ska\ voucher\ benefit|redeem\ ska\ voucher\ benefits|unlock\ ska\ voucher\ benefit|unlock\ ska\ voucher\ benefits|access\ ska\ voucher\ benefit|access\ ska\ voucher\ benefits|explore\ ska\ voucher\ benefit|explore\ ska\ voucher\ benefits|discover\ ska\ voucher\ benefit|discover\ ska\ voucher\ benefits|ska\ voucher\ benefit\ \&\ bonuses|ska\ voucher\ benefits\ \&\ bonuses|ska\ voucher\ benefit\ \+\ bonuses|ska\ voucher\ benefits\ \+\ bonuses|ska\ voucher\ benefit\ \&\ offers|ska\ voucher\ benefits\ \&\ offers|ska\ voucher\ benefit\ \+\ offers|ska\ voucher\ benefits\ \+\ offers|ska\ voucher\ benefit\ \&\ deals|ska\ voucher\ benefits\ \&\ deals|ska\ voucher\ benefit\ \+\ deals|ska\ voucher\ benefits\ \+\ deals|《ska\ voucher\ benefit》|《ska\ voucher\ benefits》|「ska\ voucher\ benefit」|「ska\ voucher\ benefits」|【ska\ voucher\ benefit】|【ska\ voucher\ benefits】|ska\ voucher\ benefit%|ska\ voucher\ benefits%|amazing\ ska\ voucher\ benefit|amazing\ ska\ voucher\ benefits|amazing\ ska\ voucher\ benefit\ program|wonderful\ ska\ voucher\ benefit|wonderful\ ska\ voucher\ benefits|wonderful\ ska\ voucher\ benefit\ program|outstanding\ ska\ voucher\ benefit|outstanding\ ska\ voucher\ benefits|outstanding\ ska\ voucher\ benefit\ program|exceptional\ ska\ voucher\ benefit|exceptional\ ska\ voucher\ benefits|exceptional\ ska\ voucher\ benefit\ program|special\ ska\ voucher\ benefit|special\ ska\ voucher\ benefits|special\ ska\ voucher\ benefit\ program|unique\ ska\ voucher\ benefit|unique\ ska\ voucher\ benefits|unique\ ska\ voucher\ benefit\ program|\$200\ ska\ voucher\ benefit|\$200\ ska\ voucher\ benefits|\$500\ ska\ voucher\ benefit|\$500\ ska\ voucher\ benefits|ska\ voucher\ benefit\ up\ to\ \$500|ska\ voucher\ benefits\ up\ to\ \$500|ska\ voucher\ benefit\ on\ fridays|ska\ voucher\ benefits\ on\ fridays|ska\ voucher\ benefit\ on\ weekends|ska\ voucher\ benefits\ on\ weekends|ska\ voucher\ benefit\ every\ friday|ska\ voucher\ benefit\ each\ friday|ska\ voucher\ benefit\ for\ athletes|ska\ voucher\ benefits\ for\ athletes|ska\ voucher\ benefit\ for\ players|ska\ voucher\ benefits\ for\ players|ska\ voucher\ benefit\ for\ coaches|ska\ voucher\ benefits\ for\ coaches|ska\ voucher\ benefit\ for\ referees|ska\ voucher\ benefits\ for\ referees|ska\ voucher\ benefit\ for\ spectators|ska\ voucher\ benefits\ for\ spectators|ska\ voucher\ benefit\ for\ fans|ska\ voucher\ benefits\ for\ fans|ska\ voucher\ benefit\ for\ supporters|ska\ voucher\ benefits\ for\ supporters|ska\ voucher\ benefit\ field|ska\ voucher\ benefits\ field|ska\ voucher\ benefit\ court|ska\ voucher\ benefits\ court|ska\ voucher\ benefit\ pitch|ska\ voucher\ benefits\ pitch|ska\ voucher\ benefit\ rink|ska\ voucher\ benefits\ rink|ska\ voucher\ benefit\ pool|ska\ voucher\ benefits\ pool|ska\ voucher\ benefit\ track|ska\ voucher\ benefits\ track|ska\ voucher\ benefit\ trail|ska\ voucher\ benefits\ trail|ska\ voucher\ benefit\ beach|ska\ voucher\ benefits\ beach|ska\ voucher\ benefit\ \$5500|ska\ voucher\ benefits\ \$5500|ska\ voucher\ benefit\ worth\ \$5500|ska\ voucher\ benefits\ worth\ \$5500|ska\ voucher\ benefit\ up\ to\ \$5500|ska\ voucher\ benefits\ up\ to\ \$5500|ska\ voucher\ benefit\ \$1025|ska\ voucher\ benefits\ \$1025|ska\ voucher\ benefit\ \$1075|ska\ voucher\ benefits\ \$1075|ska\ voucher\ benefit\ each\ season|ska\ voucher\ benefits\ each\ season|ska\ voucher\ benefit\ per\ season|ska\ voucher\ benefits\ per\ season|ska\ voucher\ benefit\ every\ term|ska\ voucher\ benefits\ every\ term|ska\ voucher\ benefit\ each\ term|ska\ voucher\ benefits\ each\ term|ska\ voucher\ benefit\ per\ term|ska\ voucher\ benefits\ per\ term|join\ ska\ voucher\ benefit|join\ ska\ voucher\ benefits|try\ ska\ voucher\ benefit|try\ ska\ voucher\ benefits|book\ ska\ voucher\ benefit|book\ ska\ voucher\ benefits|reserve\ ska\ voucher\ benefit|reserve\ ska\ voucher\ benefits|schedule\ ska\ voucher\ benefit|schedule\ ska\ voucher\ benefits|attend\ ska\ voucher\ benefit|attend\ ska\ voucher\ benefits|ska\ voucher\ benefit\ \&\ prizes|ska\ voucher\ benefits\ \&\ prizes|ska\ voucher\ benefit\ \+\ prizes|ska\ voucher\ benefits\ \+\ prizes|ska\ voucher\ benefit\ \&\ gifts|ska\ voucher\ benefits\ \&\ gifts|ska\ voucher\ benefit\ \+\ gifts|ska\ voucher\ benefits\ \+\ gifts|ska\ voucher\ benefit\ \&\ treats|ska\ voucher\ benefits\ \&\ treats|ska\ voucher\ benefit\ \+\ treats|ska\ voucher\ benefits\ \+\ treats|〔ska\ voucher\ benefit〕|〔ska\ voucher\ benefits〕|『ska\ voucher\ benefit』|『ska\ voucher\ benefits』|ska\ voucher\ benefit_|ska\ voucher\ benefits_|ska\ voucher\ benefit>|ska\ voucher\ benefits>|our\ weekly\ ska\ voucher\ benefit|our\ weekly\ ska\ voucher\ benefits|our\ monthly\ ska\ voucher\ benefit|our\ monthly\ ska\ voucher\ benefits|ska\ voucher\ benefits\ of\ \$75|weekly\ ska\ voucher\ benefits\ package|ska\ voucher\ benefit\ for\ casual\ staff|ska\ voucher\ benefits\ for\ casual\ staff|ska\ voucher\ benefit\ for\ agency\ staff|ska\ voucher\ benefits\ for\ agency\ staff|ska\ voucher\ benefit\ for\ associates|ska\ voucher\ benefits\ for\ associates|ska\ voucher\ benefit\ for\ consultants|ska\ voucher\ benefits\ for\ consultants|ska\ voucher\ benefit\ for\ bar\ staff|ska\ voucher\ benefits\ for\ bar\ staff|ska\ voucher\ benefit\ for\ leadership|ska\ voucher\ benefits\ for\ leadership|ska\ voucher\ benefit\ for\ supervisors|ska\ voucher\ benefits\ for\ supervisors|ska\ voucher\ benefit\ of\ 200\ dollars|ska\ voucher\ benefits\ of\ 200\ dollars|ska\ voucher\ benefit\ for\ employees\ only|ska\ voucher\ benefits\ for\ employees\ only|ska\ voucher\ benefit\ up\ to\ \$50|ska\ voucher\ benefits\ up\ to\ \$50|ska\ voucher\ benefit\ \$50|ska\ voucher\ benefits\ \$50|ska\ voucher\ benefit\ \-\ free|ska\ voucher\ benefits\ \-\ free|ska\ voucher\ benefit\ starting\ now|ska\ voucher\ benefits\ starting\ now|unlimited\ ska\ voucher\ benefit|unlimited\ ska\ voucher\ benefits|unlimited\ ska\ voucher\ benefit\ program|full\ ska\ voucher\ benefit|full\ ska\ voucher\ benefits|full\ ska\ voucher\ benefit\ program|comprehensive\ ska\ voucher\ benefit|comprehensive\ ska\ voucher\ benefits|comprehensive\ ska\ voucher\ benefit\ program|onsite\ ska\ voucher\ benefit|onsite\ ska\ voucher\ benefits|onsite\ ska\ voucher\ benefit\ program|on\-site\ ska\ voucher\ benefit|on\-site\ ska\ voucher\ benefits|on\-site\ ska\ voucher\ benefit\ program|ska\ voucher\ benefit\ programme|ska\ voucher\ benefits\ programme|ska\ voucher\ benefit\ programmes|ska\ voucher\ benefit\ \(annual\)|ska\ voucher\ benefits\ \(annual\)|ska\ voucher\ benefit\ covered|ska\ voucher\ benefits\ covered|ska\ voucher\ benefit\ upon\ joining|ska\ voucher\ benefits\ upon\ joining|ska\ voucher\ benefit\ on\ joining|ska\ voucher\ benefit\ when\ you\ join|ska\ voucher\ benefit\ program:|ska\ voucher\ benefit\ program\?|ska\ voucher\ benefits\ program:|\*\*ska\ voucher\ benefit\ program\*\*|\*ska\ voucher\ benefit\ program\*|ska\ voucher\ benefit\ deals|ska\ voucher\ benefit\ offers|ska\ voucher\ benefits\ deals|ska\ voucher\ benefits\ offers|ska\ voucher\ benefit\ included\?|ska\ voucher\ benefits\ included\?|ska\ voucher\ benefit\ guaranteed|ska\ voucher\ benefits\ guaranteed|ska\ voucher\ benefit\ on\ us|ska\ voucher\ benefits\ on\ us|ska\ voucher\ benefit\ too|ska\ voucher\ benefits\ too|ska\ voucher\ benefit\ in\ pay|ska\ voucher\ benefits\ in\ pay|ska\ voucher\ benefit\ \(level\ 2\)|ska\ voucher\ benefits\ \(level\ 2\)|ska\ voucher\ benefit\ level\ 2|ska\ voucher\ benefits\ level\ 2|ska\ voucher\ benefit\ \(level\ 3\)|ska\ voucher\ benefit\ level\ 3|ska\ voucher\ benefit\ \(optional\)|ska\ voucher\ benefits\ \(optional\)|ska\ voucher\ benefit\ \(voluntary\)|ska\ voucher\ benefits\ \(voluntary\)|ska\ voucher\ benefit\ \(elective\)|ska\ voucher\ benefits\ \(elective\)|ska\ voucher\ benefit\ \(extra\)|ska\ voucher\ benefits\ \(extra\)|ska\ voucher\ benefit\ \(bonus\)|ska\ voucher\ benefits\ \(bonus\)|ska\ voucher\ benefit\ \(additional\)|ska\ voucher\ benefits\ \(additional\)|ska\ voucher\ benefit\ \(available\)|ska\ voucher\ benefits\ \(available\)|ska\ voucher\ benefit\ \(offered\)|ska\ voucher\ benefits\ \(offered\)|ska\ voucher\ benefit\ \(provided\)|ska\ voucher\ benefits\ \(provided\)|ska\ voucher\ benefit\ \(complimentary\)|ska\ voucher\ benefits\ \(complimentary\)|ska\ voucher\ benefit\ \(free\ of\ charge\)|ska\ voucher\ benefits\ \(free\ of\ charge\)|ska\ voucher\ benefit\ \(at\ no\ cost\)|ska\ voucher\ benefits\ \(at\ no\ cost\)|ska\ voucher\ benefit\ \(where\ applicable\)|ska\ voucher\ benefits\ \(where\ applicable\)|ska\ voucher\ benefit\ \(subject\ to\ availability\)|ska\ voucher\ benefits\ \(subject\ to\ availability\)|ska\ voucher\ benefit\ \(terms\ apply\)|ska\ voucher\ benefits\ \(terms\ apply\)|ska\ voucher\ benefit\ optional|ska\ voucher\ benefits\ optional|optional\ ska\ voucher\ benefit|optional\ ska\ voucher\ benefits|ska\ voucher\ optional\ benefit|ska\ voucher\ optional\ benefits|ska\ voucher\ benefit\ as\ an\ extra|ska\ voucher\ benefits\ as\ an\ extra|ska\ voucher\ benefit\ as\ a\ bonus|ska\ voucher\ benefits\ as\ a\ bonus|ska\ voucher\ benefit\ where\ applicable|ska\ voucher\ benefits\ where\ applicable|ska\ voucher\ benefit\ subject\ to\ availability|ska\ voucher\ benefits\ subject\ to\ availability|ska\ voucher\ benefit\ terms\ apply|ska\ voucher\ benefits\ terms\ apply|ska\ voucher\ benefit\ at\ no\ extra\ cost|ska\ voucher\ benefits\ at\ no\ extra\ cost|ska\ voucher\ benefit\ free\ of\ charge|ska\ voucher\ benefits\ free\ of\ charge|ska\ voucher\ benefit\ at\ no\ charge|ska\ voucher\ benefits\ at\ no\ charge|ska\ voucher\ benefit\ as\ part\ of\ compensation|ska\ voucher\ benefits\ as\ part\ of\ compensation|ska\ voucher\ benefit\ available\ now|ska\ voucher\ benefits\ available\ now|ska\ voucher\ benefit\ to\ employees|ska\ voucher\ benefits\ to\ employees|ska\ voucher\ benefit\ offering|ska\ voucher\ benefits\ offering|ska\ voucher\ benefit\ as\ well|ska\ voucher\ benefits\ as\ well|ska\ voucher\ benefit\ daily|ska\ voucher\ benefits\ daily|ska\ voucher\ benefit\ at\ work|ska\ voucher\ benefits\ at\ work|ska\ voucher\ benefit\ on\ site|ska\ voucher\ benefits\ on\ site|ska\ voucher\ benefit\ program\ at\ work|ska\ voucher\ benefit\ program\ on\ site|ska\ voucher\ benefit—included|ska\ voucher\ benefits—included|ska\ voucher\ benefit\ \&\ program|ska\ voucher\ benefits\ \&\ program|ska\ voucher\ benefit\ \(no\ cost\)|ska\ voucher\ benefits\ \(no\ cost\)|ska\ voucher\ benefit\ for\ the\ season|ska\ voucher\ benefits\ for\ the\ season|ska\ voucher\ benefit\ annual|ska\ voucher\ benefits\ annual|eligible\ for\ ska\ voucher\ benefit|eligible\ for\ ska\ voucher\ benefits|ska\ voucher\ benefit\ eligible|ska\ voucher\ benefits\ eligible|free\ ska\ voucher\ benefit\ \(optional\)|free\ ska\ voucher\ benefits\ \(optional\)|ska\ voucher\ benefit\ \(perk\)|ska\ voucher\ benefits\ \(perk\)|ska\ voucher\ benefit\ \(yearly\)|ska\ voucher\ benefits\ \(yearly\)|ska\ voucher\ benefit\ \(seasonal\)|ska\ voucher\ benefits\ \(seasonal\)|ska\ voucher\ benefit\ \(unlimited\)|ska\ voucher\ benefits\ \(unlimited\)|ska\ voucher\ benefit\ \(for\ all\)|ska\ voucher\ benefits\ \(for\ all\)|ska\ voucher\ benefit\ \(season\)|ska\ voucher\ benefits\ \(season\)|ska\ voucher\ benefit\ for\ cousin|ska\ voucher\ benefits\ for\ cousin|ska\ voucher\ benefit\ for\ son|ska\ voucher\ benefits\ for\ son|ska\ voucher\ benefit\ for\ daughter|ska\ voucher\ benefits\ for\ daughter|ska\ voucher\ benefit\ for\ brother|ska\ voucher\ benefits\ for\ brother|ska\ voucher\ benefit\ for\ sister|ska\ voucher\ benefits\ for\ sister|ska\ voucher\ benefit\ for\ husband|ska\ voucher\ benefits\ for\ husband|ska\ voucher\ benefit\ for\ wife|ska\ voucher\ benefits\ for\ wife|ska\ voucher\ benefit\ for\ niece|ska\ voucher\ benefits\ for\ niece|ska\ voucher\ benefit\ for\ nephew|ska\ voucher\ benefits\ for\ nephew|ska\ voucher\ benefit\ for\ uncle|ska\ voucher\ benefits\ for\ uncle|ska\ voucher\ benefit\ for\ aunt|ska\ voucher\ benefits\ for\ aunt|ska\ voucher\ benefit\ for\ grandchild|ska\ voucher\ benefits\ for\ grandchild|ska\ voucher\ benefit\ for\ sibling|ska\ voucher\ benefits\ for\ sibling|ska\ voucher\ benefit\ for\ parent|ska\ voucher\ benefits\ for\ parent|ska\ voucher\ benefit\ for\ mother|ska\ voucher\ benefits\ for\ mother|ska\ voucher\ benefit\ for\ father|ska\ voucher\ benefits\ for\ father|ska\ voucher\ benefit\ for\ child|ska\ voucher\ benefits\ for\ child|ska\ voucher\ benefit\ for\ spouse|ska\ voucher\ benefits\ for\ spouse|ska\ voucher\ benefit\ for\ partner|ska\ voucher\ benefits\ for\ partner|ska\ voucher\ benefit\ for\ dependent|ska\ voucher\ benefits\ for\ dependent|ska\ voucher\ benefit\ for\ retiree|ska\ voucher\ benefits\ for\ retiree|ska\ voucher\ benefit\ for\ veteran|ska\ voucher\ benefits\ for\ veteran|ska\ voucher\ benefit\ for\ senior|ska\ voucher\ benefits\ for\ senior|ska\ voucher\ benefit\ for\ grandparent|ska\ voucher\ benefits\ for\ grandparent|ska\ voucher\ benefit\ for\ toddler|ska\ voucher\ benefits\ for\ toddler|ska\ voucher\ benefit\ for\ infant|ska\ voucher\ benefits\ for\ infant|ska\ voucher\ benefit\ for\ baby|ska\ voucher\ benefits\ for\ baby|ska\ voucher\ benefit\ for\ teen|ska\ voucher\ benefits\ for\ teen|ska\ voucher\ benefit\ for\ teenager|ska\ voucher\ benefits\ for\ teenager|ska\ voucher\ benefit\ for\ adult|ska\ voucher\ benefits\ for\ adult|ska\ voucher\ benefit\ for\ woman|ska\ voucher\ benefits\ for\ woman|ska\ voucher\ benefit\ for\ man|ska\ voucher\ benefits\ for\ man|ska\ voucher\ benefit\ for\ girl|ska\ voucher\ benefits\ for\ girl|ska\ voucher\ benefit\ for\ boy|ska\ voucher\ benefits\ for\ boy|ska\ voucher\ benefit\ for\ your\ family|ska\ voucher\ benefits\ for\ your\ family|ska\ voucher\ benefit\ for\ family|ska\ voucher\ benefits\ for\ family|ska\ voucher\ benefit\ for\ your\ friends|ska\ voucher\ benefits\ for\ your\ friends|ska\ voucher\ benefit\ program\ included|ska\ voucher\ benefits\ program\ included|ska\ voucher\ benefit\ package\ included|ska\ voucher\ benefits\ package\ included|ska\ voucher\ benefit\ plan\ included|ska\ voucher\ benefits\ plan\ included|ska\ voucher\ benefit\ for\ coworkers|ska\ voucher\ benefits\ for\ coworkers|ska\ voucher\ benefit\ for\ co\-workers|ska\ voucher\ benefits\ for\ co\-workers|ska\ voucher\ benefit\ for\ coworker|ska\ voucher\ benefits\ for\ coworker|ska\ voucher\ benefit\ tomorrow|ska\ voucher\ benefits\ tomorrow|ska\ voucher\ benefit\ forever|ska\ voucher\ benefits\ forever|ska\ voucher\ benefit\ plus|ska\ voucher\ benefits\ plus|ska\ voucher\ benefit\ tonight|ska\ voucher\ benefits\ tonight|ska\ voucher\ benefit\ always|ska\ voucher\ benefits\ always|ska\ voucher\ benefit\ gym|ska\ voucher\ benefits\ gym|ska\ voucher\ benefit\ \(gym\)|ska\ voucher\ benefits\ \(gym\)|ska\ voucher\ benefit\ for\ friend|ska\ voucher\ benefits\ for\ friend|ska\ voucher\ benefit\ for\ friends|ska\ voucher\ benefits\ for\ friends|ska\ voucher\ benefit\ for\ grandma|ska\ voucher\ benefits\ for\ grandma|ska\ voucher\ benefit\ for\ grandpa|ska\ voucher\ benefits\ for\ grandpa|ska\ voucher\ benefit\ for\ roommate|ska\ voucher\ benefits\ for\ roommate|ska\ voucher\ benefit\ for\ boyfriend|ska\ voucher\ benefits\ for\ boyfriend|ska\ voucher\ benefit\ for\ girlfriend|ska\ voucher\ benefits\ for\ girlfriend|ska\ voucher\ benefit\ of\ \$650|ska\ voucher\ benefits\ of\ \$650|ska\ voucher\ benefit\ worth\ \$650|ska\ voucher\ benefits\ worth\ \$650|ska\ voucher\ benefit\ up\ to\ \$650|ska\ voucher\ benefits\ up\ to\ \$650|ska\ voucher\ benefit\ \$650|ska\ voucher\ benefits\ \$650|ska\ voucher\ benefit\ of\ \$750|ska\ voucher\ benefits\ of\ \$750|ska\ voucher\ benefit\ worth\ \$750|ska\ voucher\ benefits\ worth\ \$750|ska\ voucher\ benefit\ up\ to\ \$750|ska\ voucher\ benefits\ up\ to\ \$750|ska\ voucher\ benefit\ \$750|ska\ voucher\ benefits\ \$750|ska\ voucher\ benefit\ of\ \$850|ska\ voucher\ benefits\ of\ \$850|ska\ voucher\ benefit\ worth\ \$850|ska\ voucher\ benefits\ worth\ \$850|ska\ voucher\ benefit\ up\ to\ \$850|ska\ voucher\ benefits\ up\ to\ \$850|ska\ voucher\ benefit\ \$850|ska\ voucher\ benefits\ \$850|ska\ voucher\ benefit\ \(pool\)|ska\ voucher\ benefits\ \(pool\)|ska\ voucher\ benefit\ \(court\)|ska\ voucher\ benefits\ \(court\)|ska\ voucher\ benefit\ \(field\)|ska\ voucher\ benefits\ \(field\)|ska\ voucher\ benefit\ \(track\)|ska\ voucher\ benefits\ \(track\)|ska\ voucher\ benefit\ \(rink\)|ska\ voucher\ benefits\ \(rink\)|ska\ voucher\ benefit\ \(studio\)|ska\ voucher\ benefits\ \(studio\)|ska\ voucher\ benefit"|ska\ voucher\ benefits"|ska\ voucher\ benefit'|ska\ voucher\ benefits'|ska\ voucher\ benefit\]|ska\ voucher\ benefits\]|ska\ voucher\ benefit\}|ska\ voucher\ benefits\}|ska\ voucher\ benefit”|ska\ voucher\ benefits”|ska\ voucher\ benefit’|ska\ voucher\ benefits’|ska\ voucher\ benefit»|ska\ voucher\ benefits»|employer\ ska\ voucher\ benefit|employer\ ska\ voucher\ benefits|ska\ voucher\ benefit\ paid|ska\ voucher\ benefits\ paid|ska\ voucher\ benefit\ quarterly|ska\ voucher\ benefits\ quarterly|ska\ voucher\ benefit\ 2x\ a\ month|ska\ voucher\ benefits\ 2x\ a\ month|ska\ voucher\ benefit\ 2x\ per\ month|ska\ voucher\ benefits\ 2x\ per\ month|ska\ voucher\ benefit\ 2x\ monthly|ska\ voucher\ benefits\ 2x\ monthly|\-\ ska\ voucher\ benefit|\-\ ska\ voucher\ benefits|•\ ska\ voucher\ benefit|•\ ska\ voucher\ benefits|·\ ska\ voucher\ benefit|·\ ska\ voucher\ benefits|ska\ voucher\ benefit\ —|ska\ voucher\ benefits\ —|ska\ voucher\ benefit\ •|ska\ voucher\ benefits\ •|ska\ voucher\ benefit\ \(sauna\)|ska\ voucher\ benefits\ \(sauna\)|ska\ voucher\ benefit\ \(spa\)|ska\ voucher\ benefits\ \(spa\)|ska\ voucher\ benefit\ sauna|ska\ voucher\ benefits\ sauna|ska\ voucher\ benefit\ spa|ska\ voucher\ benefits\ spa|ska\ voucher\ benefit\ for\ pets|ska\ voucher\ benefits\ for\ pets|ska\ voucher\ benefit\ for\ pet|ska\ voucher\ benefits\ for\ pet|ska\ voucher\ benefit\ plus\ perks|ska\ voucher\ benefits\ plus\ perks|ska\ voucher\ benefit\ plus\ benefits|ska\ voucher\ benefits\ plus\ benefits|ska\ voucher\ benefit\ plus\ extras|ska\ voucher\ benefits\ plus\ extras|ska\ voucher\ benefit\ plus\ rewards|ska\ voucher\ benefits\ plus\ rewards|ska\ voucher\ benefit\ plus\ bonuses|ska\ voucher\ benefits\ plus\ bonuses|ska\ voucher\ benefit\ of\ \$450|ska\ voucher\ benefits\ of\ \$450|ska\ voucher\ benefit\ worth\ \$450|ska\ voucher\ benefits\ worth\ \$450|ska\ voucher\ benefit\ up\ to\ \$450|ska\ voucher\ benefits\ up\ to\ \$450|ska\ voucher\ benefit\ \$450|ska\ voucher\ benefits\ \$450|ska\ voucher\ benefit\ of\ \$550|ska\ voucher\ benefits\ of\ \$550|ska\ voucher\ benefit\ worth\ \$550|ska\ voucher\ benefits\ worth\ \$550|ska\ voucher\ benefit\ up\ to\ \$550|ska\ voucher\ benefits\ up\ to\ \$550|ska\ voucher\ benefit\ \$550|ska\ voucher\ benefits\ \$550|ska\ voucher\ benefit\ of\ \$350|ska\ voucher\ benefits\ of\ \$350|ska\ voucher\ benefit\ worth\ \$350|ska\ voucher\ benefits\ worth\ \$350|ska\ voucher\ benefit\ up\ to\ \$350|ska\ voucher\ benefits\ up\ to\ \$350|ska\ voucher\ benefit\ \$350|ska\ voucher\ benefits\ \$350|\$350\ ska\ voucher\ benefit|\$350\ ska\ voucher\ benefits|up\ to\ \$350\ ska\ voucher\ benefit|up\ to\ \$350\ ska\ voucher\ benefits|ska\ voucher\ benefit\ of\ \$1050|ska\ voucher\ benefits\ of\ \$1050|ska\ voucher\ benefit\ worth\ \$1050|ska\ voucher\ benefits\ worth\ \$1050|ska\ voucher\ benefit\ up\ to\ \$1050|ska\ voucher\ benefits\ up\ to\ \$1050|ska\ voucher\ benefit\ \$1050|ska\ voucher\ benefits\ \$1050|\$1050\ ska\ voucher\ benefit|\$1050\ ska\ voucher\ benefits|up\ to\ \$1050\ ska\ voucher\ benefit|up\ to\ \$1050\ ska\ voucher\ benefits|ska\ voucher\ benefit\ for\ dogs|ska\ voucher\ benefits\ for\ dogs|ska\ voucher\ benefit\ for\ cats|ska\ voucher\ benefits\ for\ cats|ska\ voucher\ benefit\ for\ pet\ owners|ska\ voucher\ benefits\ for\ pet\ owners|ska\ voucher\ benefit\ \(dogs\)|ska\ voucher\ benefits\ \(dogs\)|ska\ voucher\ benefit\ \(cats\)|ska\ voucher\ benefits\ \(cats\)|ska\ voucher\ benefit\ 3x\ a\ month|ska\ voucher\ benefits\ 3x\ a\ month|ska\ voucher\ benefit\ 3x\ per\ month|ska\ voucher\ benefits\ 3x\ per\ month|ska\ voucher\ benefit\ 3x\ monthly|ska\ voucher\ benefits\ 3x\ monthly|ska\ voucher\ benefit\ twice\ per\ month|ska\ voucher\ benefits\ twice\ per\ month|ska\ voucher\ benefit\ once\ per\ month|ska\ voucher\ benefits\ once\ per\ month|ska\ voucher\ benefit\ for\ teams|ska\ voucher\ benefits\ for\ teams|ska\ voucher\ benefit\ for\ the\ teams|ska\ voucher\ benefits\ for\ the\ teams|ska\ voucher\ benefit\ payment|ska\ voucher\ benefits\ payment|ska\ voucher\ benefit\ payments|ska\ voucher\ benefits\ payments|ska\ voucher\ benefit\ contribution|ska\ voucher\ benefits\ contribution|ska\ voucher\ benefit\ contributions|ska\ voucher\ benefits\ contributions|ska\ voucher\ benefit\ program\ \$400|ska\ voucher\ benefits\ program\ \$400|ska\ voucher\ benefit\ package\ \$400|ska\ voucher\ benefits\ package\ \$400|ska\ voucher\ benefit\ plan\ \$400|ska\ voucher\ benefits\ plan\ \$400|ska\ voucher\ benefit\ program\ worth\ \$400|ska\ voucher\ benefits\ program\ worth\ \$400|ska\ voucher\ benefit\ package\ worth\ \$400|ska\ voucher\ benefits\ package\ worth\ \$400|free\ ska\ voucher\ benefit\ \$400|free\ ska\ voucher\ benefits\ \$400|ska\ voucher\ benefit\ for\ staff\?|ska\ voucher\ benefits\ for\ staff\?|ska\ voucher\ benefit\ for\ employees\?|ska\ voucher\ benefits\ for\ employees\?|ska\ voucher\ benefit\ for\ staff:|ska\ voucher\ benefits\ for\ staff:|ska\ voucher\ benefit\ for\ employees:|ska\ voucher\ benefits\ for\ employees:|ska\ voucher\ benefit\ for\ team\?|ska\ voucher\ benefits\ for\ team\?|ska\ voucher\ benefit\ for\ teams\?|ska\ voucher\ benefits\ for\ teams\?|ska\ voucher\ benefits\ for\ directors|ska\ voucher\ benefits\ on\ joining|the\ ska\ voucher\ benefits\ for\ employees|ska\ voucher\ benefits\ package\ provided|ska\ voucher\ benefits\ for\ gig\ workers|ska\ voucher\ benefits\ worth\ \$200|ska\ voucher\ benefits\ program\ on\ site|ska\ voucher\ benefit\ \$250|ska\ voucher\ benefit\ for\ ferrets|ska\ voucher\ benefits\ for\ ferrets|ska\ voucher\ benefit\ administration|ska\ voucher\ benefits\ administration|ska\ voucher\ benefit\ provided\ monthly|ska\ voucher\ benefits\ provided\ monthly|ska\ voucher\ benefits\ for\ nurses|ska\ voucher\ benefits\ for\ drivers|ska\ voucher\ benefit\ for\ all\ nurses|ska\ voucher\ benefits\ for\ all\ nurses|ska\ voucher\ benefit\ of\ \$12345|ska\ voucher\ benefits\ of\ \$12345|ska\ voucher\ benefit\ worth\ \$12345|ska\ voucher\ benefits\ worth\ \$12345|ska\ voucher\ benefit\ up\ to\ \$12345|ska\ voucher\ benefits\ up\ to\ \$12345|ska\ voucher\ benefit\ \$12345|ska\ voucher\ benefits\ \$12345|\$12345\ ska\ voucher\ benefit|\$12345\ ska\ voucher\ benefits|up\ to\ \$12345\ ska\ voucher\ benefit|up\ to\ \$12345\ ska\ voucher\ benefits|a\ ska\-voucher\-benefits|a\ ska\-voucher\-benefit\ program|a\ ska\-voucher\-benefits\ program|a\ ska\-voucher\-benefit\ plan|a\ ska\-voucher\-benefits\ plan|a\ ska\-voucher\-benefit\ package|a\ ska\-voucher\-benefits\ package|the\ ska\-voucher\-benefit\ program|the\ ska\-voucher\-benefits\ program|the\ ska\-voucher\-benefit\ plan|the\ ska\-voucher\-benefits\ plan|the\ ska\-voucher\-benefit\ package|the\ ska\-voucher\-benefits\ package|complimentary\ ska\ voucher\ benefit\ for\ volunteers|complimentary\ ska\ voucher\ benefits\ for\ volunteers|complimentary\ ska\ voucher\ benefit\ for\ dependents|complimentary\ ska\ voucher\ benefits\ for\ dependents|complimentary\ ska\ voucher\ benefit\ for\ staff|complimentary\ ska\ voucher\ benefits\ for\ staff|complimentary\ ska\ voucher\ benefit\ for\ employees|complimentary\ ska\ voucher\ benefits\ for\ employees|complimentary\ ska\-voucher\-benefit|complimentary\ ska\-voucher\-benefits|yearly\ ska\ voucher\ benefit\ for\ volunteers|yearly\ ska\ voucher\ benefits\ for\ volunteers|yearly\ ska\ voucher\ benefit\ for\ dependents|yearly\ ska\ voucher\ benefits\ for\ dependents|yearly\ ska\ voucher\ benefit\ for\ staff|yearly\ ska\ voucher\ benefits\ for\ staff|yearly\ ska\ voucher\ benefit\ for\ employees|yearly\ ska\ voucher\ benefits\ for\ employees|yearly\ ska\-voucher\-benefit|yearly\ ska\-voucher\-benefits|ska\ voucher\ benefit\ for\ all\ volunteers|ska\ voucher\ benefits\ for\ all\ volunteers|ska\ voucher\ benefit\ for\ all\ dependents|ska\ voucher\ benefits\ for\ all\ dependents|ska\ voucher\ benefit\ program\ for\ volunteers|ska\ voucher\ benefits\ program\ for\ volunteers|ska\ voucher\ benefit\ program\ for\ dependents|ska\ voucher\ benefits\ program\ for\ dependents|ska\ voucher\ benefit\ plan\ for\ volunteers|ska\ voucher\ benefits\ plan\ for\ volunteers|ska\ voucher\ benefit\ plan\ for\ dependents|ska\ voucher\ benefits\ plan\ for\ dependents|the\ ska\ voucher\-benefit|free\ ska\-voucher\-benefit|free\ ska\-voucher\-benefits|monthly\ ska\-voucher\-benefit|monthly\ ska\-voucher\-benefits|our\ ska\-voucher\-benefit|our\ ska\-voucher\-benefits|your\ ska\-voucher\-benefit|your\ ska\-voucher\-benefits|with\ ska\-voucher\-benefit|with\ ska\-voucher\-benefits|includes\ ska\-voucher\-benefit|includes\ ska\-voucher\-benefits|includes\ a\ ska\-voucher\-benefit|includes\ a\ ska\-voucher\-benefits|includes\ the\ ska\-voucher\-benefit|includes\ the\ ska\-voucher\-benefits|with\ a\ ska\-voucher\-benefit|with\ a\ ska\-voucher\-benefits|with\ the\ ska\-voucher\-benefit|with\ the\ ska\-voucher\-benefits|free\ ska\ voucher\-benefit|free\ ska\ voucher\-benefits|monthly\ ska\ voucher\-benefit|monthly\ ska\ voucher\-benefits|our\ ska\ voucher\-benefit|our\ ska\ voucher\-benefits|ska\-voucher\-benefit\ program|ska\-voucher\-benefits\ program|free\ ska\-voucher\-benefit\ program|monthly\ ska\-voucher\-benefit\ program|ska\-voucher\-benefit\ plan|ska\-voucher\-benefits\ plan|free\ ska\-voucher\-benefit\ plan|monthly\ ska\-voucher\-benefit\ plan|ska\-voucher\-benefit\ package|ska\-voucher\-benefits\ package|free\ ska\-voucher\-benefit\ package|monthly\ ska\-voucher\-benefit\ package|\(ska\-voucher\-benefit\)|\(ska\-voucher\-benefits\)|\(ska\ voucher\ benefits\)|\(ska\-voucher\ benefit\)|\(ska\-voucher\ benefits\)|ska\-voucher\-benefit\.\.\.|ska\-voucher\-benefits\.\.\.|excellent\ ska\ voucher\ benefit|excellent\ ska\ voucher\ benefits|excellent\ ska\-voucher\-benefit|excellent\ ska\-voucher\-benefits|generous\ ska\-voucher\-benefit|generous\ ska\-voucher\-benefits|a\ generous\ ska\ voucher\ benefit|a\ generous\ ska\ voucher\ benefits|a\ generous\ ska\-voucher\-benefit|a\ generous\ ska\-voucher\-benefits|the\ generous\ ska\ voucher\ benefit|the\ generous\ ska\ voucher\ benefits|the\ generous\ ska\-voucher\-benefit|the\ generous\ ska\-voucher\-benefits|great\ ska\-voucher\-benefit|great\ ska\-voucher\-benefits|fantastic\ ska\ voucher\ benefit|fantastic\ ska\ voucher\ benefits|fantastic\ ska\-voucher\-benefit|fantastic\ ska\-voucher\-benefits|amazing\ ska\-voucher\-benefit|amazing\ ska\-voucher\-benefits|superb\ ska\ voucher\ benefit|superb\ ska\ voucher\ benefits|superb\ ska\-voucher\-benefit|superb\ ska\-voucher\-benefits|outstanding\ ska\-voucher\-benefit|outstanding\ ska\-voucher\-benefits|incredible\ ska\ voucher\ benefit|incredible\ ska\ voucher\ benefits|incredible\ ska\-voucher\-benefit|incredible\ ska\-voucher\-benefits|ska\ voucher\ benefit\ provided\ to\ staff|ska\ voucher\ benefits\ provided\ to\ staff|ska\ voucher\ benefit\ provided\ to\ employees|ska\ voucher\ benefits\ provided\ to\ employees|ska\ voucher\ benefit\ provided\ to\ all\ staff|ska\ voucher\ benefits\ provided\ to\ all\ staff|ska\ voucher\ benefit\ provided\ to\ all\ employees|ska\ voucher\ benefits\ provided\ to\ all\ employees|ska\ voucher\ benefit\ on\ offer|ska\ voucher\ benefits\ on\ offer|ska\ voucher\ benefit\ after\ 30\ days|ska\ voucher\ benefits\ after\ 30\ days|ska\ voucher\ benefit\ after\ 60\ days|ska\ voucher\ benefits\ after\ 60\ days|ska\ voucher\ benefit\ after\ 90\ days|ska\ voucher\ benefits\ after\ 90\ days|ska\ voucher\ benefit\ after\ 3\ months|ska\ voucher\ benefits\ after\ 3\ months|ska\ voucher\ benefit\ after\ six\ months|ska\ voucher\ benefits\ after\ six\ months|ska\ voucher\ benefits\ worth\ \$500|ska\ voucher\ benefits\ worth\ \$100|ska\ voucher\ benefit\ valued\ at\ \$500|ska\ voucher\ benefits\ valued\ at\ \$500|ska\ voucher\ benefit\ worth\ 500|ska\ voucher\ benefits\ worth\ 500|ska\ voucher\ benefit\ worth\ 500\ dollars|ska\ voucher\ benefits\ worth\ 500\ dollars|a\ ska\ voucher\ benefit\ on\ offer|the\ ska\ voucher\ benefit\ on\ offer|ska﻿voucher﻿benefit|ska﻿voucher﻿benefits|ska\ voucher﻿benefit|ska\ voucher﻿benefits|ska﻿voucher\ benefit|plus\ a\ ska\ voucher\ benefit|plus\ a\ ska\ voucher\ benefits|plus\ a\ ska\-voucher\-benefit|plus\ a\ ska\-voucher\-benefits|also\ a\ ska\ voucher\ benefit|also\ a\ ska\ voucher\ benefits|also\ a\ ska\-voucher\-benefit|also\ a\ ska\-voucher\-benefits|plus\ the\ ska\ voucher\ benefit|plus\ the\ ska\ voucher\ benefits|plus\ the\ ska\-voucher\-benefit|plus\ the\ ska\-voucher\-benefits|also\ the\ ska\ voucher\ benefit|also\ the\ ska\ voucher\ benefits|also\ the\ ska\-voucher\-benefit|also\ the\ ska\-voucher\-benefits|plus\ ska\-voucher\-benefit|plus\ ska\-voucher\-benefits|also\ ska\-voucher\-benefit|also\ ska\-voucher\-benefits|ska\ voucher\ benefit\ worth\ up\ to\ \$500|ska\ voucher\ benefits\ worth\ up\ to\ \$500|ska\ voucher\ benefit\ worth\ up\ to\ \$100|ska\ voucher\ benefits\ worth\ up\ to\ \$100|ska\ voucher\ benefit\ worth\ up\ to\ \$250|ska\ voucher\ benefits\ worth\ up\ to\ \$250|ska\ voucher\ benefit\ worth\ up\ to\ \$1000|ska\ voucher\ benefits\ worth\ up\ to\ \$1000|ska\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|ska\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|ska\ voucher\ benefit\ on\ offer\ now|ska\ voucher\ benefits\ on\ offer\ now|ska\ voucher\ benefit\ after\ three\ months|ska\ voucher\ benefits\ after\ three\ months|ska\ voucher\ benefit\ after\ 6\ months|ska\ voucher\ benefits\ after\ 6\ months|ska\ voucher\ benefit\ after\ one\ year|ska\ voucher\ benefits\ after\ one\ year|ska\ voucher\ benefit\ after\ 1\ year|ska\ voucher\ benefits\ after\ 1\ year|ska\ voucher\ benefit\ after\ 12\ months|ska\ voucher\ benefits\ after\ 12\ months|ska\ voucher\ benefit\ from\ day\ 1|ska\ voucher\ benefits\ from\ day\ 1|ska\ voucher\ benefit\ starting\ day\ one|ska\ voucher\ benefits\ starting\ day\ one|ska\ voucher\ benefit\ after\ 90\ days\ of\ employment|ska\ voucher\ benefits\ after\ 90\ days\ of\ employment|ska\ voucher\ benefit\ provided\ to\ all\ team\ members|ska\ voucher\ benefits\ provided\ to\ all\ team\ members|ska\ voucher\ benefits\ for\ all\ team\ members|a\ ska\ voucher\ benefit\ worth\ \$500|the\ ska\ voucher\ benefit\ worth\ \$500|a\ ska\ voucher\ benefits\ on\ offer|the\ ska\ voucher\ benefits\ on\ offer|a\ ska\ voucher\ benefit\ on\ offer\ now|the\ ska\ voucher\ benefit\ on\ offer\ now|plus\ a\ ska\ voucher\ benefit\ program|also\ a\ ska\ voucher\ benefit\ program|ska\ voucher\ benefit\ program\ on\ offer|ska\ voucher\ benefits\ program\ on\ offer|ska\ voucher\ benefit\ perk\ on\ offer|ska\ voucher\ benefits\ perk\ on\ offer|ska\ voucher\ benefit\ etc|ska\ voucher\ benefits\ etc|ska\ voucher\ benefit\ etc\.|ska\ voucher\ benefits\ etc\.|ska\ voucher\ benefit\ provided!|ska\ voucher\ benefits\ provided!|ska\ voucher\ benefit\ as\ standard|ska\ voucher\ benefits\ as\ standard|ska\ voucher\ benefit\ included\ now|ska\ voucher\ benefits\ included\ now|ska\ voucher\ benefit\ included\ daily|ska\ voucher\ benefits\ included\ daily|ska\ voucher\ benefit\ included\ weekly|ska\ voucher\ benefits\ included\ weekly|ska\ voucher\ benefit\ included\ monthly|ska\ voucher\ benefits\ included\ monthly|ska\ voucher\ benefit\ included\ today|ska\ voucher\ benefits\ included\ today|ska\ voucher\ benefit\ provided\ now|ska\ voucher\ benefits\ provided\ now|ska\ voucher\ benefit\ provided\ daily|ska\ voucher\ benefits\ provided\ daily|ska\ voucher\ benefit\ provided\ today|ska\ voucher\ benefits\ provided\ today|a\ ska\ voucher\ benefit!|a\ ska\ voucher\ benefits!|the\ ska\ voucher\ benefit!|a\ ska\ voucher\ benefit\ included\ now|the\ ska\ voucher\ benefit\ included\ now|a\ ska\ voucher\ benefit\ etc|the\ ska\ voucher\ benefit\ etc|ska\-voucher\-benefit\ etc|ska\-voucher\-benefits\ etc|ska\-voucher\-benefit\ included\ now|ska\-voucher\-benefits\ included\ now|ska\ voucher\ benefit\ upon\ hire|ska\ voucher\ benefits\ upon\ hire|ska\ voucher\ benefit\ on\ hire|ska\ voucher\ benefits\ on\ hire|ska\ voucher\ benefit\ at\ hire|ska\ voucher\ benefits\ at\ hire|ska\ voucher\ benefit\ upon\ hiring|ska\ voucher\ benefits\ upon\ hiring|ska\ voucher\ benefit\ when\ hired|ska\ voucher\ benefits\ when\ hired|ska\ voucher\ benefit\ after\ hiring|ska\ voucher\ benefits\ after\ hiring|ska\ voucher\ benefit\ upon\ starting|ska\ voucher\ benefits\ upon\ starting|ska\ voucher\ benefit\ on\ starting|ska\ voucher\ benefits\ on\ starting|ska\ voucher\ benefit\ upon\ joining\ us|ska\ voucher\ benefits\ upon\ joining\ us|ska\ voucher\ benefit\ upon\ employment|ska\ voucher\ benefits\ upon\ employment|ska\ voucher\ benefit\ on\ employment|ska\ voucher\ benefits\ on\ employment|ska\ voucher\ benefit\ from\ hire|ska\ voucher\ benefits\ from\ hire|ska\ voucher\ benefit\ upon\ onboarding|ska\ voucher\ benefits\ upon\ onboarding|ska\ voucher\ benefit\ after\ onboarding|ska\ voucher\ benefits\ after\ onboarding|ska\ voucher\ benefit\ upon\ acceptance|ska\ voucher\ benefits\ upon\ acceptance|ska\ voucher\ benefit\ on\ acceptance|ska\ voucher\ benefits\ on\ acceptance|a\ ska\ voucher\ benefit\ upon\ hire|the\ ska\ voucher\ benefit\ upon\ hire|ska\-voucher\-benefit\ upon\ hire|ska\-voucher\-benefits\ upon\ hire|ska\ voucher\ benefit\ effective\ immediately|ska\ voucher\ benefits\ effective\ immediately|ska\ voucher\ benefit\ effective\ on\ hire|ska\ voucher\ benefits\ effective\ on\ hire|ska\ voucher\ benefit\ effective\ upon\ hire|ska\ voucher\ benefits\ effective\ upon\ hire|ska\ voucher\ benefit\ starting\ immediately|ska\ voucher\ benefits\ starting\ immediately|ska\ voucher\ benefit\ available\ immediately|ska\ voucher\ benefits\ available\ immediately|ska\ voucher\ benefit\ from\ the\ start|ska\ voucher\ benefits\ from\ the\ start|ska\ voucher\ benefit\ right\ away|ska\ voucher\ benefits\ right\ away|ska\ voucher\ benefit\ on\ day\ one|ska\ voucher\ benefits\ on\ day\ one|ska\ voucher\ benefit\ from\ your\ first\ day|ska\ voucher\ benefits\ from\ your\ first\ day|ska\ voucher\ benefit\ on\ your\ first\ day|ska\ voucher\ benefits\ on\ your\ first\ day|ska\ voucher\ benefit\ from\ your\ start\ date|ska\ voucher\ benefits\ from\ your\ start\ date|ska\ voucher\ benefit\ on\ your\ start\ date|ska\ voucher\ benefits\ on\ your\ start\ date|ska\ voucher\ benefit\ upon\ your\ start\ date|ska\ voucher\ benefits\ upon\ your\ start\ date|ska\ voucher\ benefit\ effective\ day\ one|ska\ voucher\ benefits\ effective\ day\ one|ska\ voucher\ benefit\ starting\ day\ 1|ska\ voucher\ benefits\ starting\ day\ 1|ska\ voucher\ benefit\ from\ the\ first\ day|ska\ voucher\ benefits\ from\ the\ first\ day|a\ ska\ voucher\ benefit\ effective\ immediately|the\ ska\ voucher\ benefit\ effective\ immediately|ska\-voucher\-benefit\ effective\ immediately|ska\-voucher\-benefits\ effective\ immediately|ska\ voucher\ benefit\ on\ request|ska\ voucher\ benefits\ on\ request|ska\ voucher\ benefit\ upon\ request|ska\ voucher\ benefits\ upon\ request|ska\ voucher\ benefit\ by\ request|ska\ voucher\ benefits\ by\ request|ska\ voucher\ benefit\ available\ on\ request|ska\ voucher\ benefits\ available\ on\ request|ska\ voucher\ benefit\ available\ upon\ request|ska\ voucher\ benefits\ available\ upon\ request|ska\ voucher\ benefit\ on\ demand|ska\ voucher\ benefits\ on\ demand|ska\ voucher\ benefit\ upon\ demand|ska\ voucher\ benefits\ upon\ demand|ska\ voucher\ benefit\ by\ demand|ska\ voucher\ benefits\ by\ demand|ska\ voucher\ benefit\ available\ on\ demand|ska\ voucher\ benefits\ available\ on\ demand|ska\ voucher\ benefit\ when\ requested|ska\ voucher\ benefits\ when\ requested|ska\ voucher\ benefit\ if\ requested|ska\ voucher\ benefits\ if\ requested|ska\ voucher\ benefit\ as\ requested|ska\ voucher\ benefits\ as\ requested|ska\ voucher\ benefit\ on\ application|ska\ voucher\ benefits\ on\ application|ska\ voucher\ benefit\ upon\ application|ska\ voucher\ benefits\ upon\ application|ska\ voucher\ benefit\ by\ application|ska\ voucher\ benefits\ by\ application|ska\ voucher\ benefit\ when\ you\ apply|ska\ voucher\ benefits\ when\ you\ apply|a\ ska\ voucher\ benefit\ on\ request|the\ ska\ voucher\ benefit\ on\ request|ska\-voucher\-benefit\ on\ request|ska\-voucher\-benefits\ on\ request|ska\ voucher\ benefit\ tax\-free|ska\ voucher\ benefits\ tax\-free|ska\ voucher\ benefit\ tax\ free|ska\ voucher\ benefits\ tax\ free|ska\ voucher\ benefit\ pre\-tax|ska\ voucher\ benefits\ pre\-tax|ska\ voucher\ benefit\ post\-tax|ska\ voucher\ benefits\ post\-tax|ska\ voucher\ benefit\ after\ tax|ska\ voucher\ benefits\ after\ tax|ska\ voucher\ benefit\ before\ tax|ska\ voucher\ benefits\ before\ tax|ska\ voucher\ benefit\ tax\ exempt|ska\ voucher\ benefits\ tax\ exempt|ska\ voucher\ benefit\ tax\-exempt|ska\ voucher\ benefits\ tax\-exempt|ska\ voucher\ benefit\ grossed\ up|ska\ voucher\ benefits\ grossed\ up|ska\ voucher\ benefit\ net\ of\ tax|ska\ voucher\ benefits\ net\ of\ tax|ska\ voucher\ benefit\ tax\ advantaged|ska\ voucher\ benefits\ tax\ advantaged|ska\ voucher\ benefit\ tax\-advantaged|ska\ voucher\ benefits\ tax\-advantaged|ska\ voucher\ benefit\ with\ tax\ relief|ska\ voucher\ benefits\ with\ tax\ relief|ska\ voucher\ benefit\ including\ tax\ relief|ska\ voucher\ benefits\ including\ tax\ relief|ska\ voucher\ benefit\ tax\ deductible|ska\ voucher\ benefits\ tax\ deductible|ska\ voucher\ benefit\ tax\-deductible|ska\ voucher\ benefits\ tax\-deductible|a\ ska\ voucher\ benefit\ tax\-free|the\ ska\ voucher\ benefit\ tax\-free|ska\-voucher\-benefit\ tax\-free|ska\-voucher\-benefits\ tax\-free|ska\ voucher\ benefit\ paid\ in\ cash|ska\ voucher\ benefits\ paid\ in\ cash|ska\ voucher\ benefit\ paid\ by\ card|ska\ voucher\ benefits\ paid\ by\ card|ska\ voucher\ benefit\ paid\ via\ payroll|ska\ voucher\ benefits\ paid\ via\ payroll|ska\ voucher\ benefit\ in\ cash|ska\ voucher\ benefits\ in\ cash|ska\ voucher\ benefit\ by\ cheque|ska\ voucher\ benefits\ by\ cheque|ska\ voucher\ benefit\ by\ check|ska\ voucher\ benefits\ by\ check|ska\ voucher\ benefit\ via\ bank\ transfer|ska\ voucher\ benefits\ via\ bank\ transfer|ska\ voucher\ benefit\ by\ bank\ transfer|ska\ voucher\ benefits\ by\ bank\ transfer|ska\ voucher\ benefit\ direct\ deposit|ska\ voucher\ benefits\ direct\ deposit|ska\ voucher\ benefit\ in\ advance|ska\ voucher\ benefits\ in\ advance|ska\ voucher\ benefit\ in\ arrears|ska\ voucher\ benefits\ in\ arrears|ska\ voucher\ benefit\ upfront|ska\ voucher\ benefits\ upfront|ska\ voucher\ benefit\ on\ payday|ska\ voucher\ benefits\ on\ payday|ska\ voucher\ benefit\ paid\ monthly|ska\ voucher\ benefits\ paid\ monthly|ska\ voucher\ benefit\ paid\ weekly|ska\ voucher\ benefits\ paid\ weekly|ska\ voucher\ benefit\ paid\ annually|ska\ voucher\ benefits\ paid\ annually|a\ ska\ voucher\ benefit\ paid\ in\ cash|the\ ska\ voucher\ benefit\ paid\ in\ cash|ska\-voucher\-benefit\ paid\ in\ cash|ska\-voucher\-benefits\ paid\ in\ cash|ska\ voucher\ benefit\ subject\ to\ approval|ska\ voucher\ benefits\ subject\ to\ approval|ska\ voucher\ benefit\ upon\ approval|ska\ voucher\ benefits\ upon\ approval|ska\ voucher\ benefit\ after\ approval|ska\ voucher\ benefits\ after\ approval|ska\ voucher\ benefit\ with\ manager\ approval|ska\ voucher\ benefits\ with\ manager\ approval|ska\ voucher\ benefit\ subject\ to\ eligibility|ska\ voucher\ benefits\ subject\ to\ eligibility|ska\ voucher\ benefit\ if\ eligible|ska\ voucher\ benefits\ if\ eligible|ska\ voucher\ benefit\ when\ eligible|ska\ voucher\ benefits\ when\ eligible|ska\ voucher\ benefit\ for\ eligible\ employees|ska\ voucher\ benefits\ for\ eligible\ employees|ska\ voucher\ benefit\ for\ eligible\ staff|ska\ voucher\ benefits\ for\ eligible\ staff|ska\ voucher\ benefit\ while\ supplies\ last|ska\ voucher\ benefits\ while\ supplies\ last|ska\ voucher\ benefit\ limited\ availability|ska\ voucher\ benefits\ limited\ availability|ska\ voucher\ benefit\ first\ come\ first\ served|ska\ voucher\ benefits\ first\ come\ first\ served|ska\ voucher\ benefit\ subject\ to\ change|ska\ voucher\ benefits\ subject\ to\ change|ska\ voucher\ benefit\ may\ change|ska\ voucher\ benefits\ may\ change|ska\ voucher\ benefit\ at\ company\ discretion|ska\ voucher\ benefits\ at\ company\ discretion|ska\ voucher\ benefit\ with\ approval|ska\ voucher\ benefits\ with\ approval|a\ ska\ voucher\ benefit\ subject\ to\ approval|the\ ska\ voucher\ benefit\ subject\ to\ approval|ska\-voucher\-benefit\ subject\ to\ approval|ska\-voucher\-benefits\ subject\ to\ approval|ska\ voucher\ benefit\ via\ payroll|ska\ voucher\ benefits\ via\ payroll|ska\ voucher\ benefit\ through\ payroll|ska\ voucher\ benefits\ through\ payroll|ska\ voucher\ benefit\ enrollment|ska\ voucher\ benefits\ enrollment|ska\ voucher\ benefit\ enrolment|ska\ voucher\ benefits\ enrolment|ska\ voucher\ benefit\ for\ households|ska\ voucher\ benefits\ for\ households|ska\ voucher\ benefit\ \(hybrid\)|ska\ voucher\ benefits\ \(hybrid\)|ska\ voucher\ benefits\ \(remote\)|ska\ voucher\ benefit\ \(onsite\)|ska\ voucher\ benefits\ \(onsite\)|ska\ voucher\ benefit\ payroll\ deduction|ska\ voucher\ benefits\ payroll\ deduction|competitive\ ska\ voucher\ benefit|competitive\ ska\ voucher\ benefits|a\ competitive\ ska\ voucher\ benefit|the\ competitive\ ska\ voucher\ benefit|ska\-voucher\-benefit\ via\ payroll|ska\-voucher\-benefits\ via\ payroll|ska\-voucher\-benefit\ enrollment|ska\-voucher\-benefits\ enrollment|competitive\ ska\-voucher\-benefit|competitive\ ska\-voucher\-benefits|ska\ voucher\ benefit\ via\ direct\ deposit|ska\ voucher\ benefits\ via\ direct\ deposit|ska\ voucher\ benefit\ through\ direct\ deposit|ska\ voucher\ benefits\ through\ direct\ deposit|ska\ voucher\ benefit\ upon\ enrollment|ska\ voucher\ benefits\ upon\ enrollment|ska\ voucher\ benefit\ on\ enrollment|ska\ voucher\ benefits\ on\ enrollment|ska\ voucher\ benefit\ \(full\-time\)|ska\ voucher\ benefits\ \(full\-time\)|ska\ voucher\ benefit\ \(part\-time\)|ska\ voucher\ benefits\ \(part\-time\)|an\ excellent\ ska\ voucher\ benefit|the\ excellent\ ska\ voucher\ benefit|ska\-voucher\-benefit\ via\ direct\ deposit|ska\-voucher\-benefits\ via\ direct\ deposit|ska\-voucher\-benefit\ upon\ enrollment|ska\-voucher\-benefits\ upon\ enrollment|ska\ voucher\ benefit\ for\ union\ members|ska\ voucher\ benefits\ for\ union\ members|ska\ voucher\ benefit\ for\ caregivers|ska\ voucher\ benefits\ for\ caregivers|ska\ voucher\ benefit\ for\ owners|ska\ voucher\ benefits\ for\ owners|ska\ voucher\ benefit\ for\ founders|ska\ voucher\ benefits\ for\ founders|ska\ voucher\ benefit\ for\ coordinators|ska\ voucher\ benefits\ for\ coordinators|ska\ voucher\ benefit\ for\ specialists|ska\ voucher\ benefits\ for\ specialists|ska\ voucher\ benefit\ for\ analysts|ska\ voucher\ benefits\ for\ analysts|ska\ voucher\ benefit\ for\ engineers|ska\ voucher\ benefits\ for\ engineers|ska\ voucher\ benefit\ for\ designers|ska\ voucher\ benefits\ for\ designers|ska\ voucher\ benefit\ for\ developers|ska\ voucher\ benefits\ for\ developers|ska\ voucher\ benefit\ for\ operators|ska\ voucher\ benefits\ for\ operators|ska\ voucher\ benefit\ for\ technicians|ska\ voucher\ benefits\ for\ technicians|ska\ voucher\ benefit\ for\ hourly\ workers|ska\ voucher\ benefits\ for\ hourly\ workers|ska\ voucher\ benefit\ for\ onsite\ workers|ska\ voucher\ benefits\ for\ onsite\ workers|ska\ voucher\ benefit\ is\ available|ska\ voucher\ benefit\ is\ offered|ska\ voucher\ benefits\ are\ available|ska\ voucher\ benefits\ are\ offered|comes\ with\ ska\ voucher\ benefit|comes\ with\ ska\ voucher\ benefits|ska\ voucher\ benefit\ 100\ dollars|ska\ voucher\ benefits\ 100\ dollars|ska\ voucher\ benefit\ \+\ more|ska\ voucher\ benefits\ \+\ more|free\ ska\ voucher\ benefit\ included|free\ ska\ voucher\ benefits\ included|free\ ska\ voucher\ benefit\ provided|free\ ska\ voucher\ benefits\ provided|free\ ska\ voucher\ benefit\ offered|free\ ska\ voucher\ benefits\ offered|free\ ska\ voucher\ benefit\ available|free\ ska\ voucher\ benefits\ available|monthly\ ska\ voucher\ benefit\ included|monthly\ ska\ voucher\ benefits\ included|monthly\ ska\ voucher\ benefit\ provided|monthly\ ska\ voucher\ benefits\ provided|monthly\ ska\ voucher\ benefit\ offered|monthly\ ska\ voucher\ benefits\ offered|monthly\ ska\ voucher\ benefit\ available|monthly\ ska\ voucher\ benefits\ available|ska\ voucher\ benefit\ for\ travel|ska\ voucher\ benefits\ for\ travel|ska\ voucher\ benefit\ for\ gym|ska\ voucher\ benefits\ for\ gym|ska\ voucher\ benefit\ for\ transport|ska\ voucher\ benefits\ for\ transport|ska\ voucher\ benefit\ for\ commuting|ska\ voucher\ benefits\ for\ commuting|ska\ voucher\ benefit\ for\ parking|ska\ voucher\ benefits\ for\ parking|ska\ voucher\ benefit\ for\ meals|ska\ voucher\ benefits\ for\ meals|ska\ voucher\ benefit\ for\ food|ska\ voucher\ benefits\ for\ food|ska\ voucher\ benefit\ for\ health|ska\ voucher\ benefits\ for\ health|ska\ voucher\ benefit\ for\ wellness|ska\ voucher\ benefits\ for\ wellness|ska\ voucher\ benefit\ for\ fitness|ska\ voucher\ benefits\ for\ fitness|ska\ voucher\ benefit\ for\ childcare|ska\ voucher\ benefits\ for\ childcare|ska\ voucher\ benefit\ for\ education|ska\ voucher\ benefits\ for\ education|ska\ voucher\ benefit\ offered\ to\ all|ska\ voucher\ benefits\ offered\ to\ all|ska\ voucher\ benefit\ offered\ to\ everyone|ska\ voucher\ benefits\ offered\ to\ everyone|ska\ voucher\ benefit\ offered\ to\ staff|ska\ voucher\ benefits\ offered\ to\ staff|ska\ voucher\ benefit\ offered\ to\ employees|ska\ voucher\ benefits\ offered\ to\ employees|ska\ voucher\ benefit\ offered\ to\ the\ team|ska\ voucher\ benefits\ offered\ to\ the\ team|ska\ voucher\ benefit\ provided\ to\ team|ska\ voucher\ benefits\ provided\ to\ team|ska\ voucher\ benefit\ provided\ to\ the\ team|ska\ voucher\ benefits\ provided\ to\ the\ team|ska\ voucher\ benefit\ provided\ to\ all|ska\ voucher\ benefits\ provided\ to\ all|ska\ voucher\ benefit\ provided\ to\ everyone|ska\ voucher\ benefits\ provided\ to\ everyone|ska\ voucher\ benefit\ compensation|ska\ voucher\ benefits\ compensation|ska\ voucher\ benefit\ of\ up\ to\ \$50|ska\ voucher\ benefits\ of\ up\ to\ \$50|ska\ voucher\ benefit\ of\ up\ to\ \$100|ska\ voucher\ benefits\ of\ up\ to\ \$100|ska\ voucher\ benefit\ of\ up\ to\ \$200|ska\ voucher\ benefits\ of\ up\ to\ \$200|ska\ voucher\ benefit\ of\ up\ to\ \$250|ska\ voucher\ benefits\ of\ up\ to\ \$250|ska\ voucher\ benefit\ of\ up\ to\ \$500|ska\ voucher\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
