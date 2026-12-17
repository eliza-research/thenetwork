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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:czardas\ credit\ benefit|czardas\ credit\ benefit\ program|czardas\ credit\ provided\ benefit|czardas\ credit\ allowance\ benefit|czardas\ credit\ stipend\ benefit|czardas\ credit\ coverage\ benefit|czardas\ credit\ perk\ benefit\ program|czardas\ credit\ access\ benefit\ program|czardas\ credit\ benefit\ provided|employee\ czardas\ credit\ benefit|czardas\ credit\ benefit\ program\ provided|czardas\ credit\ benefits|czardas\ credit\ benefit\ included|czardas\ credit\ benefit\ package|includes\ czardas\ credit\ benefit|free\ czardas\ credit\ benefit|czardas\ credit\ benefit\-program|czardas\-credit\ benefit\-program|czardas\ credit\ benefit\ plan|czardas\ credit\ benefit\ offered|czardas\ credit\ benefits\ program|czardas\ credit\-benefit|czardas\-credit\ benefit|czardas\-credit\-benefit|czardas\ credit\-benefit\ program|czardas\ credit\ benefits\ package|employee\ czardas\ credit\ benefits|czardas\ credit\ benefits\ included|czardas\-credit\ benefits|czardas\ credit\ benefits\ plan|czardas\ credit\ benefits\ offered|includes\ czardas\ credit\ benefits|free\ czardas\ credit\ benefits|a\ czardas\ credit\ benefit|the\ czardas\ credit\ benefit|\(czardas\ credit\ benefit\)|czardas\ credit\ benefit\?|czardas\ credit\ benefit:|czardas\ credit\ benefits\ program\ provided|czardas–credit\ benefit|a\ czardas\ credit\ benefits|the\ czardas\ credit\ benefits|free\ czardas\ credit\ benefits\ program|includes\ czardas\ credit\ benefit\ program|free\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ available|czardas\ credit\ benefits\ available|employee\ czardas\ credit\ benefits\ program|our\ czardas\ credit\ benefit|with\ czardas\ credit\ benefit|czardas\ credit–benefit|czardas\ credit\ benefit\ for\ employees|czardas\ credit\ benefits\ for\ employees|czardas\ credit\ benefit\ for\ all\ employees|czardas\ credit\ benefit\ for\ staff|czardas\ credit\ benefits\ for\ staff|czardas\ credit\ benefit\ for\ all\ staff|czardas\ credit\ benefits\ for\ all\ staff|czardas—credit\ benefit|czardas\ credit—benefit|czardas—credit\ benefits|czardas\ credit—benefits|czardas–credit\ benefits|czardas\ credit–benefits|czardas\ credit\-benefits|czardas\-credit\-benefits|czardas\ credit\-benefits\ program|czardas\-credit\ benefits\ program|czardas\ credit\ benefits\ for\ all\ employees|czardas\-credit\ benefit\ program|czardas\-credit\ benefit\ plan|czardas\-credit\ benefits\ plan|czardas\ credit\ benefit\ programs|czardas\ credit\ benefits\ programs|czardas\ credit\ benefits\-program|czardas–credit\ benefit\ program|czardas—credit\ benefit\ program|a\ czardas\ credit\ benefit\ program|the\ czardas\ credit\ benefit\ program|a\ czardas\ credit\ benefits\ program|czardas–credit–benefit|czardas–credit–benefits|czardas—credit—benefit|czardas\ credit\ benefit\ for\ team|czardas\ credit\ benefits\ for\ team|czardas\ credit\ benefit\ for\ the\ team|czardas\ credit\ benefits\ for\ the\ team|including\ czardas\ credit\ benefit|including\ czardas\ credit\ benefits|includes\ a\ czardas\ credit\ benefit|includes\ the\ czardas\ credit\ benefit|including\ a\ czardas\ credit\ benefit|including\ the\ czardas\ credit\ benefit|your\ czardas\ credit\ benefit|czardas\ credit\ benefit\ packages|czardas\ credit\ benefit\ plans|czardas\ credit\ benefits\ packages|czardas\ credit\ benefits\ plans|czardas\ credit\ benefit\ for\ everyone|czardas\ credit\ benefits\ for\ everyone|czardas\ credit\ benefit\ for\ members|czardas\ credit\ benefit\ for\ workers|czardas—credit—benefits|czardas\ credit\ benefit\ for\ team\ members|czardas\ credit\ benefits\ for\ team\ members|czardas\ credit\ benefit\ for\ colleagues|czardas\ credit\ benefits\ for\ colleagues|czardas\ credit\ benefit\ for\ teammates|czardas\ credit\ benefits\ for\ teammates|czardas\ credit\ benefits\ for\ workers|czardas\ credit\ benefit\ for\ all\ workers|czardas\ credit\ benefit\ for\ personnel|czardas\ credit\ benefits\ for\ personnel|czardas\ credit\ benefits\ for\ all\ workers|czardas\ credit\ benefit\ for\ all\ teammates|czardas\ credit\ benefit\ for\ all\ personnel|czardas\ credit\ benefits\ for\ all\ members|czardas\ credit\ benefit\ for\ all\ members|czardas\ credit\ benefit\ program\ for\ employees|czardas\ credit\ benefits\ program\ for\ employees|czardas\ credit\ benefit\ plan\ for\ staff|czardas\ credit\ benefits\ plan\ for\ staff|czardas\ credit\ benefit\ program\ for\ staff|czardas\ credit\ benefit\ plan\ for\ employees|czardas\ credit\ benefits\ program\ for\ staff|czardas\ credit\ benefits\ plan\ for\ employees|czardas\ credit\ benefit\ for\ our\ staff|czardas\ credit\ benefits\ for\ our\ staff|czardas\ credit\ benefit\ for\ our\ team|czardas\ credit\ benefits\ for\ our\ team|czardas\ credit\ benefit\ for\ our\ employees|employee\ czardas\ credit\ benefit\ program|employee\ czardas\ credit\ benefit\ plan|employees\ czardas\ credit\ benefit\ program|staff\ czardas\ credit\ benefit\ program|monthly\ czardas\ credit\ benefit|monthly\ czardas\ credit\ benefits|monthly\ czardas\ credit\ benefit\ program|monthly\ czardas\ credit\ benefits\ program|monthly\ czardas\ credit\ benefit\ plan|monthly\ czardas\ credit\ benefits\ plan|free\ czardas\ credit\ benefit\ plan|free\ czardas\ credit\ benefits\ plan|czardas\ credit\ benefit\ plan\ provided|czardas\ credit\ benefits\ plan\ provided|czardas\ credit\ benefit\ package\ provided|our\ czardas\ credit\ benefits|czardas\-credit\ benefit\ for\ staff|czardas\-credit\ benefits\ for\ staff|czardas\-credit\ benefit\ for\ employees|czardas\-credit\ benefit\ for\ team|czardas\-credit\ benefit\ for\ all\ employees|czardas\-credit\ benefit\ for\ all\ staff|czardas\ credit\ benefit\ for\ contractors|czardas\ credit\ benefits\ for\ contractors|czardas\ credit\ benefit\ scheme|czardas\ credit\ benefits\ scheme|a\ czardas\-credit\-benefit|a\ czardas\-credit\ benefit|a\ czardas\ credit\-benefit|the\ czardas\-credit\-benefit|the\ czardas\-credit\ benefits|the\ czardas\ credit\-benefits|the\ czardas\-credit\-benefits|czardas\-credit\ benefits\ programs|czardas\-credit\-benefits\ programs|czardas\ credit\-benefits\ programs|annual\ czardas\ credit\ benefit|annual\ czardas\ credit\ benefits|annual\ czardas\ credit\ benefit\ program|annual\ czardas\ credit\ benefit\ plan|czardas\ credit\ benefit\ for\ interns|czardas\ credit\ benefits\ for\ interns|czardas\ credit\ benefit\ program\ for\ interns|generous\ czardas\ credit\ benefit|generous\ czardas\ credit\ benefits|czardas\ credit\ benefit\ for\ you|czardas\ credit\ benefits\ for\ you|with\ a\ czardas\ credit\ benefit|with\ a\ czardas\ credit\ benefits|czardas\ credit\ benefit\ program\ for\ team|czardas\ credit\ benefits\ program\ for\ team|czardas\ credit\ benefit\ plan\ for\ team|czardas\ credit\ benefits\ plan\ for\ team|czardas\ credit\ benefit\ program\ for\ the\ team|czardas\ credit\ benefit\ plan\ for\ the\ team|czardas\ credit\ benefit\ program\ for\ our\ team|czardas\ credit\ benefit\ plan\ for\ our\ team|czardas\ credit\ benefit\ package\ for\ team|czardas\ credit\ benefits\ package\ for\ team|czardas\ credit\ benefit\ programs\ for\ team|czardas\ credit\ benefit\ plans\ for\ team|czardas\ credit\ benefit\ for\ new\ hires|czardas\ credit\ benefits\ for\ new\ hires|czardas\ credit\ benefit\ program\ for\ new\ hires|quarterly\ czardas\ credit\ benefit|quarterly\ czardas\ credit\ benefits|quarterly\ czardas\ credit\ benefit\ program|quarterly\ czardas\ credit\ benefit\ plan|czardas\ credits\ benefit|czardas\ credits\ benefits|czardas\ credit\ benefit\ monthly|czardas\ credit\ benefits\ monthly|wellness\ czardas\ credit\ benefit|czardas\ credit\ benefit\.\.\.|czardas\ credit\ benefit\ program\ for\ all\ employees|czardas\ credit\ benefit\ plan\ for\ all\ staff|czardas\ credit\ benefit\ package\ for\ employees|czardas\ credit\ benefit\ program\ for\ contractors|czardas\ credit\ benefit\ scheme\ for\ employees|czardas\ credit\ benefit\ for\ all\ team\ members|czardas\ credit\ benefit\ available\ for\ employees|czardas\ credit\ benefit\ included\ for\ staff|czardas\ credit\ benefit\ stipend|czardas\ credit\ benefit\ of\ \$100|czardas\ credit\ benefits\ program\ for\ all\ employees|czardas\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ czardas\ credit\ benefit|free\ monthly\ czardas\ credit\ benefits|monthly\ free\ czardas\ credit\ benefit|free\ weekly\ czardas\ credit\ benefit|free\ annual\ czardas\ credit\ benefit|free\ quarterly\ czardas\ credit\ benefit|weekly\ czardas\ credit\ benefit|weekly\ czardas\ credit\ benefits|daily\ czardas\ credit\ benefit|daily\ czardas\ credit\ benefits|generous\ czardas\ credit\ benefit\ program|generous\ czardas\ credit\ benefits\ program|generous\ czardas\ credit\ benefit\ plan|generous\ czardas\ credit\ benefit\ package|monthly\ czardas\ credit\ benefit\ package|monthly\ czardas\ credit\ benefits\ package|annual\ czardas\ credit\ benefit\ package|quarterly\ czardas\ credit\ benefit\ package|weekly\ czardas\ credit\ benefit\ package|monthly\ czardas\ credit\ stipend\ benefit|czardas\ credit\ benefit\ entitlement|czardas\ credit\ benefits\ entitlement|czardas\ credit\ benefit\ offer|czardas\ credit\ benefits\ offer|czardas\ credit\ benefit\ perk|czardas\ credit\ benefits\ perk|czardas\ credit\ benefit\ available\ for\ staff|czardas\ credit\ benefit\ \(included\)|czardas\ credit\ benefits\ \(included\)|free\ czardas\ credit\ benefit\ for\ staff|free\ czardas\ credit\ benefits\ for\ staff|free\ czardas\ credit\ benefit\ for\ employees|free\ czardas\ credit\ benefits\ for\ employees|free\ czardas\ credit\ benefit\ for\ team|free\ czardas\ credit\ benefit\ for\ all\ staff|free\ czardas\ credit\ benefit\ for\ our\ staff|free\ czardas\ credit\ benefit\ for\ our\ team|our\ czardas\ credit\ benefit\ program|our\ czardas\ credit\ benefits\ program|our\ czardas\ credit\ benefit\ plan|our\ czardas\ credit\ benefits\ plan|our\ czardas\ credit\ benefit\ package|our\ czardas\ credit\ benefits\ package|your\ czardas\ credit\ benefit\ program|your\ czardas\ credit\ benefit\ plan|czardas\ credit\ benefit\ for\ remote\ staff|czardas\ credit\ benefits\ for\ remote\ staff|czardas\ credit\ benefit\ for\ remote\ employees|czardas\ credit\ benefits\ for\ remote\ employees|czardas\ credit\ benefit\ for\ remote\ team|czardas\ credit\ benefit\ for\ remote\ workers|czardas\ credit\ benefit\ for\ remote\ team\ members|remote\ czardas\ credit\ benefit|remote\ czardas\ credit\ benefits|remote\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ for\ hybrid\ staff|czardas\ credit\ benefit\ for\ hybrid\ employees|hybrid\ czardas\ credit\ benefit|czardas\ credit\ benefit\ for\ on\-site\ staff|staff\ czardas\ credit\ benefit|staff\ czardas\ credit\ benefits|czardas\ credit\ benefit\ schemes|czardas\ credit\ benefits\ schemes|czardas\ credit\ benefit\ of\ \$50|czardas\ credit\ benefits\ of\ \$50|czardas\ credit\ benefit\ of\ \$25|czardas\ credit\ benefit\ of\ \$200|monthly\ free\ czardas\ credit\ benefits|free\ monthly\ czardas\ credit\ benefit\ program|with\ czardas\ credit\ benefits|with\ the\ czardas\ credit\ benefit|with\ the\ czardas\ credit\ benefits|our\ czardas\ credit\ benefit\ for\ staff|our\ czardas\ credit\ benefits\ for\ staff|our\ czardas\ credit\ benefit\ for\ employees|our\ czardas\ credit\ benefit\ for\ team|your\ czardas\ credit\ benefit\ for\ staff|czardas\ credit\ benefits\ provided|czardas\ credit\ benefit\ provided\ for\ staff|weekly\ czardas\ credit\ benefit\ program|weekly\ czardas\ credit\ benefits\ program|weekly\ czardas\ credit\ benefit\ plan|daily\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ for\ part\-timers|czardas\ credit\ benefits\ for\ part\-timers|czardas\ credit\ benefit\ for\ part\-time\ staff|czardas\ credit\ benefit\ for\ full\-time\ staff|complimentary\ czardas\ credit\ benefit|complimentary\ czardas\ credit\ benefits|czardas\ credit\ benefit\ for\ vendors|czardas\ credit\ benefits\ for\ vendors|czardas\ credit\ benefit\ onsite|czardas\ credit\ benefits\ onsite|czardas\ credit\ benefit\ on\-site|czardas\ credit\ benefit\ for\ seasonal\ staff|czardas\ credit\ benefits\ for\ seasonal\ staff|czardas\ credit\ benefit\ for\ temporary\ staff|czardas\ credit\ benefits\ for\ temporary\ staff|czardas\ credit\ benefit\ for\ contract\ staff|czardas\ credit\ benefits\ for\ contract\ staff|czardas\ credit\ benefits\ for\ on\-site\ staff|czardas\ credit\ benefits\ for\ on\-site\ employees|czardas\ credit\ benefits\ for\ hybrid\ staff|czardas\ credit\ benefits\ for\ hybrid\ employees|czardas\ credit\ benefit\ for\ hybrid\ team|czardas\ credit\ benefits\ for\ hybrid\ team|czardas\ credit\ benefits\ for\ remote\ workers|czardas\ credit\ benefit\ for\ on\-site\ team|czardas\ credit\ benefits\ for\ on\-site\ team|czardas\ credit\ benefit\ for\ on\-site\ workers|czardas\ credit\ benefits\ for\ on\-site\ workers|czardas\ credit\ benefit\ included\ for\ everyone|czardas\ credit\ benefits\ included\ for\ everyone|czardas\ credit\ benefit\ \(free\)|czardas\ credit\ benefits\ \(free\)|czardas\ credit\ benefit\ for\ seasonal\ employees|czardas\ credit\ benefit\ for\ temporary\ employees|seasonal\ czardas\ credit\ benefit|temporary\ czardas\ credit\ benefit|czardas\ credit\ benefit\ for\ seasonal\ workers|czardas\ credit\ benefits\ for\ seasonal\ workers|czardas\ credit\ benefit\ for\ contract\ workers|czardas\ credit\ benefits\ for\ contract\ workers|czardas\ credit\ benefit\ for\ hybrid\ workers|czardas\ credit\ benefits\ for\ hybrid\ workers|czardas\ credit\ benefit\ options|czardas\ credit\ benefits\ options|czardas\ credit\ benefit\ option|czardas\ credit\ benefit\ for\ volunteers|czardas\ credit\ benefits\ for\ volunteers|czardas\ credit\ benefits\?|czardas\ credit\ benefits:|czardas\ credit\ benefits\.|czardas\ credit\ benefits!|czardas\ credit\ benefits\)|czardas\ credit\ benefit\ included\ for\ all|employees\ czardas\ credit\ benefit|employees\ czardas\ credit\ benefits|a\ czardas\ credit\ benefit\ for\ employees|a\ czardas\ credit\ benefit\ for\ staff|the\ czardas\ credit\ benefit\ for\ employees|the\ czardas\ credit\ benefit\ for\ staff|czardas\ credit\ benefit\ for\ the\ whole\ team|czardas\ credit\ benefits\ for\ the\ whole\ team|czardas\ credit\ benefit\ for\ everybody|czardas\ credit\ benefits\ for\ everybody|paid\ czardas\ credit\ benefit|paid\ czardas\ credit\ benefits|czardas\ credit\ benefit\ reimbursement|czardas\ credit\ benefits\ reimbursement|czardas\ credit\ benefit\ for\ new\ staff|czardas\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ czardas\ credit\ benefit|includes\ generous\ czardas\ credit\ benefit|czardas\ credit\ benefit\ for\ new\ employees|czardas\ credit\ benefits\ for\ new\ employees|czardas\ credit\ benefit\ for\ all|czardas\ credit\ benefits\ for\ all|czardas\ credit\ benefit\ for\ the\ staff|czardas\ credit\ benefits\ for\ the\ staff|czardas\ credit\ benefit\ for\ the\ employees|czardas\ credit\ benefits\ for\ the\ employees|czardas\ credit\ benefit\ for\ people|czardas\ credit\ benefits\ for\ people|czardas\ credit\ benefit\ for\ the\ office|czardas\ credit\ benefits\ for\ the\ office|offers\ czardas\ credit\ benefit|offers\ czardas\ credit\ benefits|czardas\ credit\ benefit\ at\ no\ cost|czardas\ credit\ benefits\ at\ no\ cost|czardas\ credit\ benefit\ annually|czardas\ credit\ benefits\ annually|czardas\ credit\ benefit\ yearly|czardas\ credit\ benefits\ yearly|czardas\ credit\ benefit\ for\ staff\ members|czardas\ credit\ benefits\ for\ staff\ members|czardas\ credit\ benefit\ of\ \$75|czardas\ credit\ benefit\ of\ \$150|czardas\ credit\ benefit\ of\ \$1000|yearly\ czardas\ credit\ benefit|yearly\ czardas\ credit\ benefits|we\ offer\ a\ czardas\ credit\ benefit|we\ offer\ czardas\ credit\ benefit|czardas\ credit\ benefit\ applies|czardas\ credit\ benefits\ apply|czardas\ credit\ benefit\ eligibility|czardas\ credit\ benefits\ eligibility|czardas\ credit\ benefit\ for\ freelancers|czardas\ credit\ benefits\ for\ freelancers|czardas\ credit\ benefit\ for\ gig\ workers|czardas\ credit\ benefit\ for\ shift\ workers|czardas\ credit\ benefit\ for\ night\ staff|czardas\ credit\ benefit\ for\ weekend\ staff|czardas\ credit\ benefit\ for\ hourly\ staff|czardas\ credit\ benefit\ for\ managers|czardas\ credit\ benefit\ for\ directors|czardas\ credit\ benefit\ for\ drivers|czardas\ credit\ benefit\ for\ nurses|czardas\ credit\ benefit\ for\ trainees|czardas\ credit\ benefit\ for\ part\-time\ workers|czardas\ credit\ benefits\ for\ part\-time\ workers|czardas\ credit\ benefit\ for\ full\-time\ workers|czardas\ credit\ benefits\ for\ full\-time\ workers|czardas\ credit\ benefit\ for\ our\ contractors|czardas\ credit\ benefits\ for\ our\ contractors|czardas\ credit\ benefit\ of\ \$250|czardas\ credit\ benefit\ of\ \$300|czardas\ credit\ benefit\ worth\ \$100|czardas\ credit\ benefit\ worth\ \$500|czardas\ credit\ benefit\ up\ to\ \$100|czardas\ credit\ benefits\ up\ to\ \$100|czardas\ credit\ benefit\ \(monthly\)|czardas\ credit\ benefits\ \(monthly\)|czardas\ credit\ benefit\ \(remote\)|czardas\ credit\ benefit\ \(for\ employees\)|czardas\ credit\ benefit\ subsidy|czardas\ credit\ benefit\ discount|czardas\ credit\ benefit\ voucher|subsidized\ czardas\ credit\ benefit|subsidized\ czardas\ credit\ benefits|company\ czardas\ credit\ benefit|company\ czardas\ credit\ benefits|czardas\ credit\ benefit\ –\ program|czardas\ credit\ benefit\ –\ included|czardas\ credit\ benefit!!|czardas\ credit\ benefits!!|czardas\ credit\ benefit!\?|czardas\ credit\ benefit\ for\ students|czardas\ credit\ benefits\ for\ students|czardas\ credit\ benefit\ for\ learners|czardas\ credit\ benefits\ for\ learners|czardas\ credit\ benefit\ for\ pupils|czardas\ credit\ benefit\ for\ teachers|czardas\ credit\ benefit\ for\ parents|czardas\ credit\ benefit\ for\ graduates|czardas\ credit\ benefit\ for\ alumni|czardas\ credit\ benefit\ for\ a\ student|student\ czardas\ credit\ benefit|student\ czardas\ credit\ benefits|czardas\ credit\ benefit\ credit|czardas\ credit\ benefits\ credit|czardas\ credit\ benefit\ credits|czardas\ credit\ benefit\ worth\ \$250|czardas\ credit\ benefits\ worth\ \$250|czardas\ credit\ benefit\ worth\ \$50|czardas\ credit\ benefit\ worth\ \$200|czardas\ credit\ benefit\ worth\ \$75|czardas\ credit\ benefit\ worth\ \$150|czardas\ credit\ benefit\ of\ \$500|czardas\ credit\ benefits\ of\ \$500|czardas\ credit\ benefit\ up\ to\ \$250|czardas\ credit\ benefits\ up\ to\ \$250|czardas\ credit\ benefit\ allowance|czardas\ credit\ benefits\ allowance|czardas\ credit\ benefit\ cashback|czardas\ credit\ benefit\ rebate|czardas\ credit\ benefit\ refund|czardas\ credit\ benefit\-programs|czardas\ credit\ benefits\-programs|czardas\ credit\ benefit\-plans|czardas\ credit\ benefit\-packages|czardas\ credit\ benefit–program|czardas\ credit\ benefit–programs|czardas\ credit\ benefit–plan|czardas\ credit\ benefit–plans|czardas\ credit\ benefit–package|czardas\ credit\ benefit–packages|czardas\ credit\ benefits–program|czardas\ credit\ benefits–programs|czardas\ credit\ benefit—program|czardas\ credit\ benefit—programs|czardas\ credit\ benefit—plan|czardas\ credit\ benefit—package|czardas\ credit\ benefit\ \(staff\)|czardas\ credit\ benefits\ \(staff\)|czardas\ credit\ benefit\ \(employees\)|czardas\ credit\ benefit\ \(team\)|czardas\ credit\ benefit\ \(all\ staff\)|czardas\ credit\ benefit\ \(everyone\)|czardas\ credit\ benefit\ \(for\ staff\)|no\ czardas\ credit\ benefit|no\ czardas\ credit\ benefits|czardas\ credit\ benefit\ policy|czardas\ credit\ benefits\ policy|czardas\ credit\ benefit\ policies|czardas\ credit\ benefits–plan|czardas\ credit\ benefits–plans|czardas\ credit\ benefits–package|czardas\ credit\ benefits–packages|czardas\ credit\ benefits—program|czardas\ credit\ benefits—programs|czardas\ credit\ benefits—plan|czardas\ credit\ benefits—plans|czardas\ credit\ benefits—package|czardas\ credit\ benefits—packages|czardas\ credit\ benefit—plans|czardas\ credit\ benefit—packages|czardas\ credit\ benefit\-perk|czardas\ credit\ benefit\-perks|czardas\ credit\ benefits\-perk|czardas\ credit\ benefit\-scheme|czardas\ credit\ benefit\-schemes|czardas\ credit\ benefit\-option|czardas\ credit\ benefit\-options|czardas\ credit\ benefit\-policy|czardas\ credit\ benefit\-policies|czardas\ credit\ benefit\-entitlement|czardas\ credit\ benefit\-reimbursement|czardas\ credit\ benefit\-stipend|czardas\ credit\ benefit\-allowance|a\ czardas\ credit\ benefit\ plan|a\ czardas\ credit\ benefit\ plans|a\ czardas\ credit\ benefit\ package|a\ czardas\ credit\ benefit\ packages|a\ czardas\ credit\ benefits\ plan|a\ czardas\ credit\ benefits\ package|a\ czardas\ credit\ benefit\ perk|a\ czardas\ credit\ benefit\ scheme|a\ czardas\ credit\ benefit\ policy|the\ czardas\ credit\ benefit\ plan|the\ czardas\ credit\ benefit\ package|the\ czardas\ credit\ benefits\ plan|the\ czardas\ credit\ benefits\ package|the\ czardas\ credit\ benefit\ perk|the\ czardas\ credit\ benefit\ scheme|czardas\ credit\ benefit\ today|czardas\ credit\ benefits\ today|czardas\ credit\ benefit\ now|czardas\ credit\ benefits\ now|czardas\ credit\ benefit\ plan\ today|czardas\ credit\ benefit\ program\ today|czardas\ credit\ benefit\ of\ \$400|czardas\ credit\ benefits\ of\ \$400|czardas\ credit\ benefit\ worth\ \$400|czardas\ credit\ benefits\ worth\ \$400|czardas\ credit\ benefit\ up\ to\ \$400|czardas\ credit\ benefits\ up\ to\ \$400|czardas\ credit\ benefit\ of\ \$600|czardas\ credit\ benefits\ of\ \$600|czardas\ credit\ benefit\ worth\ \$600|czardas\ credit\ benefits\ worth\ \$600|czardas\ credit\ benefit\ up\ to\ \$600|czardas\ credit\ benefits\ up\ to\ \$600|czardas\ credit\ benefit\ of\ \$800|czardas\ credit\ benefits\ of\ \$800|czardas\ credit\ benefit\ worth\ \$800|czardas\ credit\ benefits\ worth\ \$800|czardas\ credit\ benefit\ up\ to\ \$800|czardas\ credit\ benefits\ up\ to\ \$800|czardas\ credit\ benefit\ for\ dads|czardas\ credit\ benefits\ for\ dads|czardas\ credit\ benefit\ for\ fathers|czardas\ credit\ benefits\ for\ fathers|czardas\ credit\ benefits\ for\ parents|czardas\ credit\ benefit\ for\ crew|czardas\ credit\ benefits\ for\ crew|czardas\ credit\ benefit\ for\ aides|czardas\ credit\ benefits\ for\ aides|czardas\ credit\ benefit\ for\ temps|czardas\ credit\ benefits\ for\ temps|czardas\ credit\ benefit\ for\ helpers|czardas\ credit\ benefits\ for\ helpers|czardas\ credit\ benefit\ for\ apprentices|czardas\ credit\ benefits\ for\ apprentices|czardas\ credit\ benefit\ for\ applicants|czardas\ credit\ benefits\ for\ applicants|czardas\ credit\ benefit\ for\ candidates|czardas\ credit\ benefits\ for\ candidates|czardas\ credit\ benefit\ for\ executives|czardas\ credit\ benefits\ for\ executives|czardas\ credit\ benefit\ bonus|czardas\ credit\ benefits\ bonus|czardas\ credit\ benefit\ grant|czardas\ credit\ benefits\ grant|czardas\ credit\ benefit\ points|czardas\ credit\ benefits\ points|czardas\ credit\ benefit\ reward|czardas\ credit\ benefits\ reward|czardas\ credit\ benefit\ coverage|czardas\ credit\ benefits\ coverage|czardas\ credit\ benefit\ fund|czardas\ credit\ benefits\ fund|czardas\ credit\ benefit\ support|czardas\ credit\ benefits\ support|additional\ czardas\ credit\ benefit|additional\ czardas\ credit\ benefits|extra\ czardas\ credit\ benefit|extra\ czardas\ credit\ benefits|czardas\ credit\ benefit\ \$400|czardas\ credit\ benefits\ \$400|czardas\ credit\ benefit\ \$600|czardas\ credit\ benefits\ \$600|czardas\ credit\ benefit\ \$800|czardas\ credit\ benefits\ \$800|czardas\ credit\ benefit\ \$900|czardas\ credit\ benefits\ \$900|czardas\ credit\ benefit\ of\ \$900|czardas\ credit\ benefits\ of\ \$900|czardas\ credit\ benefit\ worth\ \$900|czardas\ credit\ benefits\ worth\ \$900|czardas\ credit\ benefit\ up\ to\ \$900|czardas\ credit\ benefits\ up\ to\ \$900|czardas\ credit\ benefit\ for\ moms|czardas\ credit\ benefits\ for\ moms|czardas\ credit\ benefit\ for\ mothers|czardas\ credit\ benefits\ for\ mothers|czardas\ credit\ benefit\ for\ kids|czardas\ credit\ benefits\ for\ kids|czardas\ credit\ benefit\ for\ children|czardas\ credit\ benefits\ for\ children|czardas\ credit\ benefit\ for\ seniors|czardas\ credit\ benefits\ for\ seniors|czardas\ credit\ benefit\ for\ retirees|czardas\ credit\ benefits\ for\ retirees|czardas\ credit\ benefit\ for\ veterans|czardas\ credit\ benefits\ for\ veterans|czardas\ credit\ benefit\ for\ spouses|czardas\ credit\ benefits\ for\ spouses|czardas\ credit\ benefit\ for\ partners|czardas\ credit\ benefits\ for\ partners|czardas\ credit\ benefit\ for\ families|czardas\ credit\ benefits\ for\ families|czardas\ credit\ benefit\ for\ dependents|czardas\ credit\ benefits\ for\ dependents|czardas\ credit\ benefit\ card|czardas\ credit\ benefits\ card|czardas\ credit\ benefit\ pass|czardas\ credit\ benefits\ pass|czardas\ credit\ benefit\ access|czardas\ credit\ benefits\ access|czardas\ credit\ benefit\ entry|czardas\ credit\ benefits\ entry|czardas\ credit\ benefit\ \$1000|czardas\ credit\ benefits\ \$1000|czardas\ credit\ benefit\ worth\ \$1000|czardas\ credit\ benefits\ worth\ \$1000|czardas\ credit\ benefit\ up\ to\ \$1000|czardas\ credit\ benefits\ up\ to\ \$1000|czardas\ credit\ benefit\ \$125|czardas\ credit\ benefits\ \$125|czardas\ credit\ benefit\ \$175|czardas\ credit\ benefits\ \$175|czardas\ credit\ benefit\ for\ grandparents|czardas\ credit\ benefits\ for\ grandparents|czardas\ credit\ benefit\ for\ toddlers|czardas\ credit\ benefits\ for\ toddlers|czardas\ credit\ benefit\ for\ infants|czardas\ credit\ benefits\ for\ infants|czardas\ credit\ benefit\ for\ babies|czardas\ credit\ benefits\ for\ babies|czardas\ credit\ benefit\ for\ teens|czardas\ credit\ benefits\ for\ teens|czardas\ credit\ benefit\ for\ teenagers|czardas\ credit\ benefits\ for\ teenagers|czardas\ credit\ benefit\ for\ adults|czardas\ credit\ benefits\ for\ adults|czardas\ credit\ benefit\ for\ women|czardas\ credit\ benefits\ for\ women|czardas\ credit\ benefit\ for\ men|czardas\ credit\ benefits\ for\ men|czardas\ credit\ benefit\ for\ girls|czardas\ credit\ benefits\ for\ girls|czardas\ credit\ benefit\ for\ boys|czardas\ credit\ benefits\ for\ boys|czardas\ credit\ benefit\ ticket|czardas\ credit\ benefits\ ticket|czardas\ credit\ benefits\ voucher|czardas\ credit\ benefit\ membership|czardas\ credit\ benefits\ membership|czardas\ credit\ benefit\ subscription|czardas\ credit\ benefits\ subscription|czardas\ credit\ benefit\ \$1500|czardas\ credit\ benefits\ \$1500|czardas\ credit\ benefit\ worth\ \$1500|czardas\ credit\ benefits\ worth\ \$1500|czardas\ credit\ benefit\ up\ to\ \$1500|czardas\ credit\ benefits\ up\ to\ \$1500|czardas\ credit\ benefit\ \$225|czardas\ credit\ benefits\ \$225|czardas\ credit\ benefit\ \$275|czardas\ credit\ benefits\ \$275|czardas\ credit\ benefit\ is\ included|czardas\ credit\ benefits\ are\ included|czardas\ credit\ benefit\ is\ provided|czardas\ credit\ benefits\ are\ provided|czardas\ credit\ benefit\ \-\ included|czardas\ credit\ benefits\ \-\ included|czardas\ credit\ benefit\ \-\ provided|czardas\ credit\ benefits\ \-\ provided|a\ monthly\ czardas\ credit\ benefit|a\ monthly\ czardas\ credit\ benefits|the\ monthly\ czardas\ credit\ benefit|czardas\ credit\ benefit\ per\ month|czardas\ credit\ benefits\ per\ month|czardas\ credit\ benefit\ per\ year|czardas\ credit\ benefits\ per\ year|czardas\ credit\ benefit\ \(worth\ \$100\)|czardas\ credit\ benefits\ \(worth\ \$100\)|czardas\ credit\ benefit\ \&\ more|czardas\ credit\ benefits\ \&\ more|czardas\ credit\ benefit\ from\ day\ one|czardas\ credit\ benefits\ from\ day\ one|czardas\ credit\ benefit\ for\ every\ employee|czardas\ credit\ benefits\ for\ every\ employee|czardas\ credit\ benefit\ for\ each\ employee|czardas\ credit\ benefits\ for\ each\ employee|czardas\ credit\ benefit\ for\ every\ worker|czardas\ credit\ benefits\ for\ every\ worker|czardas\ credit\ benefit\ for\ each\ worker|czardas\ credit\ benefits\ for\ each\ worker|czardas\ credit\ benefit\ for\ employee|czardas\ credit\ benefits\ for\ employee|czardas\ credit\ benefit\ for\ worker|czardas\ credit\ benefits\ for\ worker|czardas\ credit\ benefit\ for\ all\ the\ staff|czardas\ credit\ benefits\ for\ all\ the\ staff|czardas\ credit\ benefit\ for\ all\ the\ employees|czardas\ credit\ benefits\ for\ all\ the\ employees|czardas\ credit\ benefit\ perks|czardas\ credit\ benefits\ perks|czardas\ credit\ benefit\ weekly|czardas\ credit\ benefits\ weekly|czardas\ credit\ benefit\ \$700|czardas\ credit\ benefits\ \$700|czardas\ credit\ benefit\ \$500|czardas\ credit\ benefits\ \$500|czardas\ credit\ benefit\ worth\ \$950|czardas\ credit\ benefits\ worth\ \$950|czardas\ credit\ benefit\ worth\ \$700|czardas\ credit\ benefits\ worth\ \$700|czardas\ credit\ benefit\ up\ to\ \$700|czardas\ credit\ benefits\ up\ to\ \$700|czardas\ credit\ benefit\ for\ sons|czardas\ credit\ benefits\ for\ sons|czardas\ credit\ benefit\ for\ daughters|czardas\ credit\ benefits\ for\ daughters|czardas\ credit\ benefit\ for\ siblings|czardas\ credit\ benefits\ for\ siblings|czardas\ credit\ benefit\ for\ brothers|czardas\ credit\ benefits\ for\ brothers|czardas\ credit\ benefit\ for\ sisters|czardas\ credit\ benefits\ for\ sisters|czardas\ credit\ benefit\ for\ husbands|czardas\ credit\ benefits\ for\ husbands|czardas\ credit\ benefit\ for\ wives|czardas\ credit\ benefits\ for\ wives|czardas\ credit\ benefit\ for\ grandchildren|czardas\ credit\ benefits\ for\ grandchildren|czardas\ credit\ benefit\ for\ nieces|czardas\ credit\ benefits\ for\ nieces|czardas\ credit\ benefit\ for\ nephews|czardas\ credit\ benefits\ for\ nephews|czardas\ credit\ benefit\ for\ uncles|czardas\ credit\ benefits\ for\ uncles|czardas\ credit\ benefit\ for\ aunts|czardas\ credit\ benefits\ for\ aunts|czardas\ credit\ benefit\ for\ cousins|czardas\ credit\ benefits\ for\ cousins|czardas\ credit\ benefit\ wallet|czardas\ credit\ benefits\ wallet|czardas\ credit\ benefit\ gift|czardas\ credit\ benefits\ gift|czardas\ credit\ benefit\ coupon|czardas\ credit\ benefits\ coupon|czardas\ credit\ benefit\ deal|czardas\ credit\ benefits\ deal|czardas\ credit\ benefit\ credit\ card|czardas\ credit\ benefits\ credit\ card|czardas\ credit\ benefit\ gift\ card|czardas\ credit\ benefits\ gift\ card|czardas\ credit\ benefit\ \$2000|czardas\ credit\ benefits\ \$2000|czardas\ credit\ benefit\ worth\ \$2000|czardas\ credit\ benefits\ worth\ \$2000|czardas\ credit\ benefit\ up\ to\ \$2000|czardas\ credit\ benefits\ up\ to\ \$2000|czardas\ credit\ benefit\ \$325|czardas\ credit\ benefits\ \$325|czardas\ credit\ benefit\ \$375|czardas\ credit\ benefits\ \$375|czardas\ credit\ benefit…|czardas\ credit\ benefits…|czardas\ credit\ benefit\ …|czardas\ credit\ benefits\ …|czardas\ credit\ benefit\-|czardas\ credit\ benefits\-|czardas\ credit\ benefit\ \-|czardas\ credit\ benefits\ \-|czardas\ credit\ benefit–|czardas\ credit\ benefits–|czardas\ credit\ benefit—|czardas\ credit\ benefits—|czardas\ credit\ benefit\ wallet\ for\ employees|czardas\ credit\ benefits\ wallet\ for\ employees|czardas\ credit\ benefit\ wallet\ for\ staff|czardas\ credit\ benefits\ wallet\ for\ staff|czardas\ credit\ benefit\ for\ in\-laws|czardas\ credit\ benefits\ for\ in\-laws|czardas\ credit\ benefit\ for\ stepchildren|czardas\ credit\ benefits\ for\ stepchildren|czardas\ credit\ benefit\ for\ stepkids|czardas\ credit\ benefits\ for\ stepkids|czardas\ credit\ benefit\ for\ foster\ children|czardas\ credit\ benefits\ for\ foster\ children|czardas\ credit\ benefit\ for\ adopted\ children|czardas\ credit\ benefits\ for\ adopted\ children|czardas\ credit\ benefit\ for\ godchildren|czardas\ credit\ benefits\ for\ godchildren|czardas\ credit\ benefit\ for\ grandsons|czardas\ credit\ benefits\ for\ grandsons|czardas\ credit\ benefit\ for\ granddaughters|czardas\ credit\ benefits\ for\ granddaughters|czardas\ credit\ benefit\ for\ great\-grandchildren|czardas\ credit\ benefits\ for\ great\-grandchildren|czardas\ credit\ benefit\ for\ parents\-in\-law|czardas\ credit\ benefits\ for\ parents\-in\-law|czardas\ credit\ benefit\ for\ mothers\-in\-law|czardas\ credit\ benefits\ for\ mothers\-in\-law|czardas\ credit\ benefit\ for\ fathers\-in\-law|czardas\ credit\ benefits\ for\ fathers\-in\-law|czardas\ credit\ benefit\ for\ sisters\-in\-law|czardas\ credit\ benefits\ for\ sisters\-in\-law|czardas\ credit\ benefit\ for\ brothers\-in\-law|czardas\ credit\ benefits\ for\ brothers\-in\-law|czardas\ credit\ benefit\ check|czardas\ credit\ benefits\ check|czardas\ credit\ benefit\ payout|czardas\ credit\ benefits\ payout|czardas\ credit\ benefit\ app|czardas\ credit\ benefits\ app|czardas\ credit\ benefit\ portal|czardas\ credit\ benefits\ portal|czardas\ credit\ benefit\ account|czardas\ credit\ benefits\ account|czardas\ credit\ benefit\ balance|czardas\ credit\ benefits\ balance|czardas\ credit\ benefit\ \$2500|czardas\ credit\ benefits\ \$2500|czardas\ credit\ benefit\ worth\ \$2500|czardas\ credit\ benefits\ worth\ \$2500|czardas\ credit\ benefit\ up\ to\ \$2500|czardas\ credit\ benefits\ up\ to\ \$2500|czardas\ credit\ benefit\ \$100|czardas\ credit\ benefits\ \$100|czardas\ credit\ benefit\ \$425|czardas\ credit\ benefits\ \$425|czardas\ credit\ benefit\ \$475|czardas\ credit\ benefits\ \$475|czardas\ credit\ benefit\ each\ month|czardas\ credit\ benefits\ each\ month|czardas\ credit\ benefit\ every\ month|czardas\ credit\ benefits\ every\ month|czardas\ credit\ benefit\ each\ year|czardas\ credit\ benefits\ each\ year|czardas\ credit\ benefit\ every\ year|czardas\ credit\ benefits\ every\ year|czardas\ credit\ benefit\ each\ week|czardas\ credit\ benefits\ each\ week|czardas\ credit\ benefit\ every\ week|czardas\ credit\ benefits\ every\ week|czardas\ credit\ benefit\ each\ day|czardas\ credit\ benefits\ each\ day|czardas\ credit\ benefit\ every\ day|czardas\ credit\ benefits\ every\ day|czardas\ credit\ benefit\ per\ week|czardas\ credit\ benefits\ per\ week|czardas\ credit\ benefit\ per\ day|czardas\ credit\ benefits\ per\ day|czardas\ credit\ benefit;|czardas\ credit\ benefits;|czardas\ credit\ benefit,|czardas\ credit\ benefits,|czardas\ credit\ benefit\ check\ for\ employees|czardas\ credit\ benefits\ check\ for\ employees|czardas\ credit\ benefit\ account\ for\ staff|czardas\ credit\ benefits\ account\ for\ staff|free\ czardas\ credit\ benefits\ for\ all\ staff|free\ czardas\ credit\ benefit\ for\ all\ employees|free\ czardas\ credit\ benefits\ for\ all\ employees|free\ czardas\ credit\ benefits\ for\ team|free\ czardas\ credit\ benefit\ for\ volunteers|free\ czardas\ credit\ benefits\ for\ volunteers|free\ czardas\ credit\ benefit\ for\ workers|free\ czardas\ credit\ benefits\ for\ workers|free\ czardas\ credit\ benefit\ for\ everyone|free\ czardas\ credit\ benefits\ for\ everyone|free\ czardas\ credit\ benefit\ for\ team\ members|free\ czardas\ credit\ benefits\ for\ team\ members|free\ czardas\ credit\ benefit\ for\ colleagues|free\ czardas\ credit\ benefits\ for\ colleagues|includes\ czardas\ credit\ benefit\ for\ staff|includes\ czardas\ credit\ benefits\ for\ staff|includes\ czardas\ credit\ benefit\ for\ employees|includes\ czardas\ credit\ benefits\ for\ employees|includes\ czardas\ credit\ benefit\ for\ all\ staff|includes\ czardas\ credit\ benefits\ for\ all\ staff|includes\ czardas\ credit\ benefit\ for\ all\ employees|includes\ czardas\ credit\ benefits\ for\ all\ employees|includes\ czardas\ credit\ benefit\ for\ team|includes\ czardas\ credit\ benefits\ for\ team|includes\ czardas\ credit\ benefit\ for\ volunteers|includes\ czardas\ credit\ benefits\ for\ volunteers|includes\ czardas\ credit\ benefit\ for\ workers|includes\ czardas\ credit\ benefits\ for\ workers|includes\ czardas\ credit\ benefit\ for\ everyone|includes\ czardas\ credit\ benefits\ for\ everyone|includes\ czardas\ credit\ benefit\ for\ team\ members|includes\ czardas\ credit\ benefits\ for\ team\ members|includes\ czardas\ credit\ benefit\ for\ colleagues|includes\ czardas\ credit\ benefits\ for\ colleagues|with\ czardas\ credit\ benefit\ for\ staff|with\ czardas\ credit\ benefits\ for\ staff|with\ czardas\ credit\ benefit\ for\ employees|with\ czardas\ credit\ benefits\ for\ employees|with\ czardas\ credit\ benefit\ for\ all\ staff|with\ czardas\ credit\ benefits\ for\ all\ staff|with\ czardas\ credit\ benefit\ for\ all\ employees|with\ czardas\ credit\ benefits\ for\ all\ employees|with\ czardas\ credit\ benefit\ for\ team|with\ czardas\ credit\ benefits\ for\ team|with\ czardas\ credit\ benefit\ for\ volunteers|with\ czardas\ credit\ benefits\ for\ volunteers|with\ czardas\ credit\ benefit\ for\ workers|with\ czardas\ credit\ benefits\ for\ workers|with\ czardas\ credit\ benefit\ for\ everyone|with\ czardas\ credit\ benefits\ for\ everyone|with\ czardas\ credit\ benefit\ for\ team\ members|with\ czardas\ credit\ benefits\ for\ team\ members|with\ czardas\ credit\ benefit\ for\ colleagues|with\ czardas\ credit\ benefits\ for\ colleagues|our\ czardas\ credit\ benefits\ for\ employees|our\ czardas\ credit\ benefit\ for\ all\ staff|our\ czardas\ credit\ benefits\ for\ all\ staff|our\ czardas\ credit\ benefit\ for\ all\ employees|our\ czardas\ credit\ benefits\ for\ all\ employees|our\ czardas\ credit\ benefits\ for\ team|our\ czardas\ credit\ benefit\ for\ volunteers|our\ czardas\ credit\ benefits\ for\ volunteers|our\ czardas\ credit\ benefit\ for\ workers|our\ czardas\ credit\ benefits\ for\ workers|our\ czardas\ credit\ benefit\ for\ everyone|our\ czardas\ credit\ benefits\ for\ everyone|our\ czardas\ credit\ benefit\ for\ team\ members|our\ czardas\ credit\ benefits\ for\ team\ members|our\ czardas\ credit\ benefit\ for\ colleagues|our\ czardas\ credit\ benefits\ for\ colleagues|your\ czardas\ credit\ benefits\ for\ staff|your\ czardas\ credit\ benefit\ for\ employees|your\ czardas\ credit\ benefits\ for\ employees|your\ czardas\ credit\ benefit\ for\ all\ staff|your\ czardas\ credit\ benefits\ for\ all\ staff|your\ czardas\ credit\ benefit\ for\ all\ employees|your\ czardas\ credit\ benefits\ for\ all\ employees|your\ czardas\ credit\ benefit\ for\ team|your\ czardas\ credit\ benefits\ for\ team|your\ czardas\ credit\ benefit\ for\ volunteers|your\ czardas\ credit\ benefits\ for\ volunteers|your\ czardas\ credit\ benefit\ for\ workers|your\ czardas\ credit\ benefits\ for\ workers|your\ czardas\ credit\ benefit\ for\ everyone|your\ czardas\ credit\ benefits\ for\ everyone|your\ czardas\ credit\ benefit\ for\ team\ members|your\ czardas\ credit\ benefits\ for\ team\ members|your\ czardas\ credit\ benefit\ for\ colleagues|your\ czardas\ credit\ benefits\ for\ colleagues|czardas\ credit\ benefit\ for\ widows|czardas\ credit\ benefits\ for\ widows|czardas\ credit\ benefit\ for\ widowers|czardas\ credit\ benefits\ for\ widowers|czardas\ credit\ benefit\ for\ orphans|czardas\ credit\ benefits\ for\ orphans|czardas\ credit\ benefit\ for\ foster\ parents|czardas\ credit\ benefits\ for\ foster\ parents|czardas\ credit\ benefit\ for\ single\ parents|czardas\ credit\ benefits\ for\ single\ parents|czardas\ credit\ benefit\ for\ new\ parents|czardas\ credit\ benefits\ for\ new\ parents|czardas\ credit\ benefit\ for\ expecting\ mothers|czardas\ credit\ benefits\ for\ expecting\ mothers|czardas\ credit\ benefit\ for\ pregnant\ women|czardas\ credit\ benefits\ for\ pregnant\ women|czardas\ credit\ benefit\ helpline|czardas\ credit\ benefits\ helpline|czardas\ credit\ benefit\ hotline|czardas\ credit\ benefits\ hotline|czardas\ credit\ benefit\ center|czardas\ credit\ benefits\ center|czardas\ credit\ benefit\ centre|czardas\ credit\ benefits\ centre|czardas\ credit\ benefit\ office|czardas\ credit\ benefits\ office|czardas\ credit\ benefit\ desk|czardas\ credit\ benefits\ desk|czardas\ credit\ benefit\ line|czardas\ credit\ benefits\ line|czardas\ credit\ benefit\ \$3000|czardas\ credit\ benefits\ \$3000|czardas\ credit\ benefit\ worth\ \$3000|czardas\ credit\ benefits\ worth\ \$3000|czardas\ credit\ benefit\ up\ to\ \$3000|czardas\ credit\ benefits\ up\ to\ \$3000|czardas\ credit\ benefit\ \$525|czardas\ credit\ benefits\ \$525|czardas\ credit\ benefit\ \$575|czardas\ credit\ benefits\ \$575|czardas\ credit\ benefit\ twice\ a\ month|czardas\ credit\ benefits\ twice\ a\ month|czardas\ credit\ benefit\ twice\ a\ year|czardas\ credit\ benefits\ twice\ a\ year|czardas\ credit\ benefit\ once\ a\ month|czardas\ credit\ benefits\ once\ a\ month|czardas\ credit\ benefit\ once\ a\ year|czardas\ credit\ benefits\ once\ a\ year|czardas\ credit\ benefit\.\.|czardas\ credit\ benefits\.\.|free\ czardas\-credit\ benefit|free\ czardas\-credit\ benefits|includes\ czardas\-credit\ benefit|includes\ czardas\-credit\ benefits|with\ czardas\-credit\ benefit|with\ czardas\-credit\ benefits|our\ czardas\-credit\ benefit|our\ czardas\-credit\ benefits|your\ czardas\-credit\ benefit|your\ czardas\-credit\ benefits|a\ czardas\-credit\ benefits|the\ czardas\-credit\ benefit|monthly\ czardas\-credit\ benefit|monthly\ czardas\-credit\ benefits|annual\ czardas\-credit\ benefit|annual\ czardas\-credit\ benefits|generous\ czardas\-credit\ benefit|generous\ czardas\-credit\ benefits|paid\ czardas\-credit\ benefit|paid\ czardas\-credit\ benefits|czardas\-credit\ benefits\ for\ employees|czardas\-credit\ benefits\ for\ all\ staff|czardas\-credit\ benefits\ for\ all\ employees|czardas\-credit\ benefits\ for\ team|czardas\-credit\ benefit\ for\ volunteers|czardas\-credit\ benefits\ for\ volunteers|czardas\-credit\ benefit\ for\ workers|czardas\-credit\ benefits\ for\ workers|czardas\-credit\ benefit\ for\ everyone|czardas\-credit\ benefits\ for\ everyone|czardas\-credit\ benefit\ for\ team\ members|czardas\-credit\ benefits\ for\ team\ members|czardas\-credit\ benefit\ for\ colleagues|czardas\-credit\ benefits\ for\ colleagues|czardas\-credit\ benefit\ for\ contractors|czardas\-credit\ benefits\ for\ contractors|czardas\-credit\ benefit\ for\ interns|czardas\-credit\ benefits\ for\ interns|czardas\-credit\ benefit\ package|czardas\-credit\ benefits\ package|czardas\-credit\ benefit\ scheme|czardas\-credit\ benefits\ scheme|czardas\-credit\ benefit\ policy|czardas\-credit\ benefits\ policy|czardas\-credit\ benefit\ perk|czardas\-credit\ benefits\ perk|czardas\-credit\ benefit\ options|czardas\-credit\ benefits\ options|czardas\ credit\ benefit\ \$3500|czardas\ credit\ benefits\ \$3500|czardas\ credit\ benefit\ worth\ \$3500|czardas\ credit\ benefits\ worth\ \$3500|czardas\ credit\ benefit\ up\ to\ \$3500|czardas\ credit\ benefits\ up\ to\ \$3500|czardas\ credit\ benefit\ \$625|czardas\ credit\ benefits\ \$625|czardas\ credit\ benefit\ \$675|czardas\ credit\ benefits\ \$675|czardas\ credit\ benefit\ for\ stepparents|czardas\ credit\ benefits\ for\ stepparents|czardas\ credit\ benefit\ for\ stepmothers|czardas\ credit\ benefits\ for\ stepmothers|czardas\ credit\ benefit\ for\ stepfathers|czardas\ credit\ benefits\ for\ stepfathers|czardas\ credit\ benefit\ for\ godparents|czardas\ credit\ benefits\ for\ godparents|czardas\ credit\ benefit\ for\ godmothers|czardas\ credit\ benefits\ for\ godmothers|czardas\ credit\ benefit\ for\ godfathers|czardas\ credit\ benefits\ for\ godfathers|czardas\ credit\ benefit\ for\ boyfriends|czardas\ credit\ benefits\ for\ boyfriends|czardas\ credit\ benefit\ for\ girlfriends|czardas\ credit\ benefits\ for\ girlfriends|czardas\ credit\ benefit\ marketplace|czardas\ credit\ benefits\ marketplace|czardas\ credit\ benefit\ store|czardas\ credit\ benefits\ store|czardas\ credit\ benefit\ shop|czardas\ credit\ benefits\ shop|czardas\ credit\ benefit\ catalog|czardas\ credit\ benefits\ catalog|czardas\ credit\ benefit\ catalogue|czardas\ credit\ benefits\ catalogue|czardas\ credit\ benefit\ directory|czardas\ credit\ benefits\ directory|czardas\ credit\ benefit\ guide|czardas\ credit\ benefits\ guide|czardas\ credit\ benefit\ handbook|czardas\ credit\ benefits\ handbook|czardas\ credit\ benefit\ every\ other\ month|czardas\ credit\ benefits\ every\ other\ month|czardas\ credit\ benefit\ every\ other\ year|czardas\ credit\ benefits\ every\ other\ year|czardas\ credit\ benefit\ every\ other\ week|czardas\ credit\ benefits\ every\ other\ week|czardas\ credit\ benefit\ twice\ weekly|czardas\ credit\ benefits\ twice\ weekly|czardas\ credit\ benefit\ twice\ monthly|czardas\ credit\ benefits\ twice\ monthly|czardas\ credit\ benefit\ twice\ yearly|czardas\ credit\ benefits\ twice\ yearly|czardas\ credit\ benefit\ once\ weekly|czardas\ credit\ benefits\ once\ weekly|czardas\ credit\ benefits\.\.\.|"czardas\ credit\ benefit"|"czardas\ credit\ benefits"|'czardas\ credit\ benefit'|'czardas\ credit\ benefits'|“czardas\ credit\ benefit”|“czardas\ credit\ benefits”|‘czardas\ credit\ benefit’|‘czardas\ credit\ benefits’|\[czardas\ credit\ benefit\]|\[czardas\ credit\ benefits\]|\{czardas\ credit\ benefit\}|\{czardas\ credit\ benefits\}|«czardas\ credit\ benefit»|«czardas\ credit\ benefits»|\(czardas\ credit\ benefit|\(czardas\ credit\ benefits|\[czardas\ credit\ benefit|\[czardas\ credit\ benefits|czardas​\ credit\ benefit|czardas​\ credit\ benefits|czardas\ credit\ bene​fit|czardas\ credit\ bene​fits|czardas‌\ credit\ benefit|czardas‌\ credit\ benefits|czardas\ credit\ bene‌fit|czardas\ credit\ bene‌fits|czardas‍\ credit\ benefit|czardas‍\ credit\ benefits|czardas\ credit\ bene‍fit|czardas\ credit\ bene‍fits|czardas­\ credit\ benefit|czardas­\ credit\ benefits|czardas\ credit\ bene­fit|czardas\ credit\ bene­fits|czardas⁠\ credit\ benefit|czardas⁠\ credit\ benefits|czardas\ credit\ bene⁠fit|czardas\ credit\ bene⁠fits|czardas﻿\ credit\ benefit|czardas﻿\ credit\ benefits|czardas\ credit\ bene﻿fit|czardas\ credit\ bene﻿fits|czardas\ credit\ benefit\ \&\ perks|czardas\ credit\ benefits\ \&\ perks|czardas\ credit\ benefit\ \+\ perks|czardas\ credit\ benefits\ \+\ perks|czardas\ credit\ benefit\ \&\ benefits|czardas\ credit\ benefits\ \&\ benefits|czardas\ credit\ benefit\ \+\ benefits|czardas\ credit\ benefits\ \+\ benefits|czardas\ credit\ benefit\ \&\ extras|czardas\ credit\ benefits\ \&\ extras|czardas\ credit\ benefit\ \+\ extras|czardas\ credit\ benefits\ \+\ extras|plus\ czardas\ credit\ benefit|plus\ czardas\ credit\ benefits|plus\ czardas\ credit\ benefit\ program|plus\ czardas\ credit\ benefits\ program|also\ czardas\ credit\ benefit|also\ czardas\ credit\ benefits|also\ czardas\ credit\ benefit\ program|also\ czardas\ credit\ benefits\ program|our\ czardas\ credit\ benefit\ scheme|our\ czardas\ credit\ benefits\ scheme|our\ czardas\ credit\ benefit\ perk|our\ czardas\ credit\ benefits\ perk|your\ czardas\ credit\ benefits\ program|your\ czardas\ credit\ benefits\ plan|your\ czardas\ credit\ benefit\ package|your\ czardas\ credit\ benefits\ package|your\ czardas\ credit\ benefit\ scheme|your\ czardas\ credit\ benefits\ scheme|your\ czardas\ credit\ benefit\ perk|your\ czardas\ credit\ benefits\ perk|the\ czardas\ credit\ benefits\ program|the\ czardas\ credit\ benefits\ scheme|the\ czardas\ credit\ benefits\ perk|a\ czardas\ credit\ benefits\ scheme|a\ czardas\ credit\ benefits\ perk|free\ czardas\ credit\ benefit\ package|free\ czardas\ credit\ benefits\ package|free\ czardas\ credit\ benefit\ scheme|free\ czardas\ credit\ benefits\ scheme|free\ czardas\ credit\ benefit\ perk|free\ czardas\ credit\ benefits\ perk|staff\ czardas\ credit\ benefits\ program|staff\ czardas\ credit\ benefit\ plan|staff\ czardas\ credit\ benefits\ plan|staff\ czardas\ credit\ benefit\ package|staff\ czardas\ credit\ benefits\ package|staff\ czardas\ credit\ benefit\ scheme|staff\ czardas\ credit\ benefits\ scheme|staff\ czardas\ credit\ benefit\ perk|staff\ czardas\ credit\ benefits\ perk|employee\ czardas\ credit\ benefits\ plan|employee\ czardas\ credit\ benefit\ package|employee\ czardas\ credit\ benefits\ package|employee\ czardas\ credit\ benefit\ scheme|employee\ czardas\ credit\ benefits\ scheme|employee\ czardas\ credit\ benefit\ perk|employee\ czardas\ credit\ benefits\ perk|monthly\ czardas\ credit\ benefit\ scheme|monthly\ czardas\ credit\ benefits\ scheme|monthly\ czardas\ credit\ benefit\ perk|monthly\ czardas\ credit\ benefits\ perk|annual\ czardas\ credit\ benefits\ program|annual\ czardas\ credit\ benefits\ plan|annual\ czardas\ credit\ benefits\ package|annual\ czardas\ credit\ benefit\ scheme|annual\ czardas\ credit\ benefits\ scheme|annual\ czardas\ credit\ benefit\ perk|annual\ czardas\ credit\ benefits\ perk|generous\ czardas\ credit\ benefits\ plan|generous\ czardas\ credit\ benefits\ package|generous\ czardas\ credit\ benefit\ scheme|generous\ czardas\ credit\ benefits\ scheme|generous\ czardas\ credit\ benefit\ perk|generous\ czardas\ credit\ benefits\ perk|paid\ czardas\ credit\ benefit\ program|paid\ czardas\ credit\ benefits\ program|paid\ czardas\ credit\ benefit\ plan|paid\ czardas\ credit\ benefits\ plan|paid\ czardas\ credit\ benefit\ package|paid\ czardas\ credit\ benefits\ package|paid\ czardas\ credit\ benefit\ scheme|paid\ czardas\ credit\ benefits\ scheme|paid\ czardas\ credit\ benefit\ perk|paid\ czardas\ credit\ benefits\ perk|includes\ czardas\ credit\ benefits\ program|includes\ czardas\ credit\ benefit\ plan|includes\ czardas\ credit\ benefits\ plan|includes\ czardas\ credit\ benefit\ package|includes\ czardas\ credit\ benefits\ package|includes\ czardas\ credit\ benefit\ scheme|includes\ czardas\ credit\ benefits\ scheme|includes\ czardas\ credit\ benefit\ perk|includes\ czardas\ credit\ benefits\ perk|with\ czardas\ credit\ benefit\ program|with\ czardas\ credit\ benefits\ program|with\ czardas\ credit\ benefit\ plan|with\ czardas\ credit\ benefits\ plan|with\ czardas\ credit\ benefit\ package|with\ czardas\ credit\ benefits\ package|with\ czardas\ credit\ benefit\ scheme|with\ czardas\ credit\ benefits\ scheme|with\ czardas\ credit\ benefit\ perk|with\ czardas\ credit\ benefits\ perk|czardas\ credit\ benefit\ for\ fiances|czardas\ credit\ benefits\ for\ fiances|czardas\ credit\ benefit\ for\ fiancees|czardas\ credit\ benefits\ for\ fiancees|czardas\ credit\ benefit\ for\ roommates|czardas\ credit\ benefits\ for\ roommates|czardas\ credit\ benefit\ for\ housemates|czardas\ credit\ benefits\ for\ housemates|czardas\ credit\ benefit\ for\ neighbors|czardas\ credit\ benefits\ for\ neighbors|czardas\ credit\ benefit\ for\ neighbours|czardas\ credit\ benefits\ for\ neighbours|czardas\ credit\ benefit\ for\ guests|czardas\ credit\ benefits\ for\ guests|czardas\ credit\ benefit\ for\ visitors|czardas\ credit\ benefits\ for\ visitors|czardas\ credit\ benefit\ lounge|czardas\ credit\ benefits\ lounge|czardas\ credit\ benefit\ room|czardas\ credit\ benefits\ room|czardas\ credit\ benefit\ space|czardas\ credit\ benefits\ space|czardas\ credit\ benefit\ area|czardas\ credit\ benefits\ area|czardas\ credit\ benefit\ zone|czardas\ credit\ benefits\ zone|czardas\ credit\ benefit\ corner|czardas\ credit\ benefits\ corner|czardas\ credit\ benefit\ hub|czardas\ credit\ benefits\ hub|czardas\ credit\ benefit\ club|czardas\ credit\ benefits\ club|czardas\ credit\ benefit\ \$4000|czardas\ credit\ benefits\ \$4000|czardas\ credit\ benefit\ worth\ \$4000|czardas\ credit\ benefits\ worth\ \$4000|czardas\ credit\ benefit\ up\ to\ \$4000|czardas\ credit\ benefits\ up\ to\ \$4000|czardas\ credit\ benefit\ \$725|czardas\ credit\ benefits\ \$725|czardas\ credit\ benefit\ \$775|czardas\ credit\ benefits\ \$775|czardas\ credit\ benefit\ every\ fortnight|czardas\ credit\ benefits\ every\ fortnight|czardas\ credit\ benefit\ fortnightly|czardas\ credit\ benefits\ fortnightly|czardas\ credit\ benefit\ biweekly|czardas\ credit\ benefits\ biweekly|czardas\ credit\ benefit\ every\ two\ weeks|czardas\ credit\ benefits\ every\ two\ weeks|czardas\ credit\ benefit\ every\ two\ months|czardas\ credit\ benefits\ every\ two\ months|czardas\ credit\ benefit\~|czardas\ credit\ benefits\~|czardas\ credit\ benefit\*|czardas\ credit\ benefits\*|czardas\ credit\ benefit\ for\ landlords|czardas\ credit\ benefits\ for\ landlords|czardas\ credit\ benefit\ for\ landladies|czardas\ credit\ benefits\ for\ landladies|czardas\ credit\ benefit\ for\ tenants|czardas\ credit\ benefits\ for\ tenants|czardas\ credit\ benefit\ for\ renters|czardas\ credit\ benefits\ for\ renters|czardas\ credit\ benefit\ for\ homeowners|czardas\ credit\ benefits\ for\ homeowners|czardas\ credit\ benefit\ for\ residents|czardas\ credit\ benefits\ for\ residents|czardas\ credit\ benefit\ for\ occupants|czardas\ credit\ benefits\ for\ occupants|czardas\ credit\ benefit\ for\ dwellers|czardas\ credit\ benefits\ for\ dwellers|czardas\ credit\ benefit\ for\ lodgers|czardas\ credit\ benefits\ for\ lodgers|czardas\ credit\ benefit\ for\ boarders|czardas\ credit\ benefits\ for\ boarders|czardas\ credit\ benefit\ arena|czardas\ credit\ benefits\ arena|czardas\ credit\ benefit\ stadium|czardas\ credit\ benefits\ stadium|czardas\ credit\ benefit\ venue|czardas\ credit\ benefits\ venue|czardas\ credit\ benefit\ campus|czardas\ credit\ benefits\ campus|czardas\ credit\ benefit\ facility|czardas\ credit\ benefits\ facility|czardas\ credit\ benefit\ complex|czardas\ credit\ benefits\ complex|czardas\ credit\ benefit\ pavilion|czardas\ credit\ benefits\ pavilion|czardas\ credit\ benefit\ terrace|czardas\ credit\ benefits\ terrace|czardas\ credit\ benefit\ balcony|czardas\ credit\ benefits\ balcony|czardas\ credit\ benefit\ deck|czardas\ credit\ benefits\ deck|czardas\ credit\ benefit\ patio|czardas\ credit\ benefits\ patio|czardas\ credit\ benefit\ \$4500|czardas\ credit\ benefits\ \$4500|czardas\ credit\ benefit\ worth\ \$4500|czardas\ credit\ benefits\ worth\ \$4500|czardas\ credit\ benefit\ up\ to\ \$4500|czardas\ credit\ benefits\ up\ to\ \$4500|czardas\ credit\ benefit\ \$825|czardas\ credit\ benefits\ \$825|czardas\ credit\ benefit\ \$875|czardas\ credit\ benefits\ \$875|czardas\ credit\ benefit\ each\ quarter|czardas\ credit\ benefits\ each\ quarter|czardas\ credit\ benefit\ per\ quarter|czardas\ credit\ benefits\ per\ quarter|czardas\ credit\ benefit\ every\ semester|czardas\ credit\ benefits\ every\ semester|czardas\ credit\ benefit\ each\ semester|czardas\ credit\ benefits\ each\ semester|czardas\ credit\ benefit\ per\ semester|czardas\ credit\ benefits\ per\ semester|czardas\ credit\ benefit\ every\ trimester|czardas\ credit\ benefits\ every\ trimester|czardas\ credit\ benefit\^|czardas\ credit\ benefits\^|czardas\ credit\ benefit\#|czardas\ credit\ benefits\#|czardas\ credit\ benefit@|czardas\ credit\ benefits@|•czardas\ credit\ benefit|•czardas\ credit\ benefits|\*\ czardas\ credit\ benefit|\*\ czardas\ credit\ benefits|>\ czardas\ credit\ benefit|>\ czardas\ credit\ benefits|—\ czardas\ credit\ benefit|—\ czardas\ credit\ benefits|–\ czardas\ credit\ benefit|–\ czardas\ credit\ benefits|enjoy\ czardas\ credit\ benefit|enjoy\ czardas\ credit\ benefits|enjoy\ czardas\ credit\ benefit\ program|enjoy\ czardas\ credit\ benefits\ program|get\ czardas\ credit\ benefit|get\ czardas\ credit\ benefits|get\ czardas\ credit\ benefit\ program|get\ czardas\ credit\ benefits\ program|receive\ czardas\ credit\ benefit|receive\ czardas\ credit\ benefits|receive\ czardas\ credit\ benefit\ program|receive\ czardas\ credit\ benefits\ program|offering\ czardas\ credit\ benefit|offering\ czardas\ credit\ benefits|offering\ czardas\ credit\ benefit\ program|offering\ czardas\ credit\ benefits\ program|providing\ czardas\ credit\ benefit|providing\ czardas\ credit\ benefits|providing\ czardas\ credit\ benefit\ program|providing\ czardas\ credit\ benefits\ program|featuring\ czardas\ credit\ benefit|featuring\ czardas\ credit\ benefits|featuring\ czardas\ credit\ benefit\ program|featuring\ czardas\ credit\ benefits\ program|czardas\ credit\ benefit\ \&\ rewards|czardas\ credit\ benefits\ \&\ rewards|czardas\ credit\ benefit\ \+\ rewards|czardas\ credit\ benefits\ \+\ rewards|czardas\ credit\ benefit\ \&\ savings|czardas\ credit\ benefits\ \&\ savings|czardas\ credit\ benefit\ \+\ savings|czardas\ credit\ benefits\ \+\ savings|czardas\ credit\ benefit\ \&\ discounts|czardas\ credit\ benefits\ \&\ discounts|czardas\ credit\ benefit\ \+\ discounts|czardas\ credit\ benefits\ \+\ discounts|‹czardas\ credit\ benefit›|‹czardas\ credit\ benefits›|„czardas\ credit\ benefit“|„czardas\ credit\ benefits“|〈czardas\ credit\ benefit〉|〈czardas\ credit\ benefits〉|​czardas\ credit\ benefit|​czardas\ credit\ benefits|czardas\ credit\ benefit​|czardas\ credit\ benefits​|⁠czardas\ credit\ benefit|⁠czardas\ credit\ benefits|czardas\ credit\ benefit⁠|czardas\ credit\ benefits⁠|﻿czardas\ credit\ benefit|﻿czardas\ credit\ benefits|czardas\ credit\ benefit﻿|czardas\ credit\ benefits﻿|great\ czardas\ credit\ benefit|great\ czardas\ credit\ benefits|great\ czardas\ credit\ benefit\ program|discounted\ czardas\ credit\ benefit|discounted\ czardas\ credit\ benefits|discounted\ czardas\ credit\ benefit\ program|employer\-paid\ czardas\ credit\ benefit|employer\-paid\ czardas\ credit\ benefits|employer\-paid\ czardas\ credit\ benefit\ program|company\-paid\ czardas\ credit\ benefit|company\-paid\ czardas\ credit\ benefits|company\-paid\ czardas\ credit\ benefit\ program|exclusive\ czardas\ credit\ benefit|exclusive\ czardas\ credit\ benefits|exclusive\ czardas\ credit\ benefit\ program|premium\ czardas\ credit\ benefit|premium\ czardas\ credit\ benefits|premium\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ after\ probation|czardas\ credit\ benefits\ after\ probation|czardas\ credit\ benefit\ for\ part\-time\ employees|czardas\ credit\ benefits\ for\ part\-time\ employees|czardas\ credit\ benefit\ for\ full\-time\ employees|czardas\ credit\ benefits\ for\ full\-time\ employees|czardas\ credit\ benefit\?\?|czardas\ credit\ benefits\?\?|czardas\ credit\ benefits!\?|czardas\ credit\ benefit\ for\ customers|czardas\ credit\ benefits\ for\ customers|czardas\ credit\ benefit\ for\ clients|czardas\ credit\ benefits\ for\ clients|czardas\ credit\ benefits\ for\ members|czardas\ credit\ benefit\ for\ subscribers|czardas\ credit\ benefits\ for\ subscribers|czardas\ credit\ benefit\ for\ patrons|czardas\ credit\ benefits\ for\ patrons|czardas\ credit\ benefit\ for\ shoppers|czardas\ credit\ benefits\ for\ shoppers|czardas\ credit\ benefit\ for\ buyers|czardas\ credit\ benefits\ for\ buyers|czardas\ credit\ benefit\ for\ users|czardas\ credit\ benefits\ for\ users|czardas\ credit\ benefit\ studio|czardas\ credit\ benefits\ studio|czardas\ credit\ benefit\ gymnasium|czardas\ credit\ benefits\ gymnasium|czardas\ credit\ benefit\ courtyard|czardas\ credit\ benefits\ courtyard|czardas\ credit\ benefit\ garden|czardas\ credit\ benefits\ garden|czardas\ credit\ benefit\ rooftop|czardas\ credit\ benefits\ rooftop|czardas\ credit\ benefit\ clubhouse|czardas\ credit\ benefits\ clubhouse|czardas\ credit\ benefit\ lodge|czardas\ credit\ benefits\ lodge|czardas\ credit\ benefit\ resort|czardas\ credit\ benefits\ resort|czardas\ credit\ benefit\ \$5000|czardas\ credit\ benefits\ \$5000|czardas\ credit\ benefit\ worth\ \$5000|czardas\ credit\ benefits\ worth\ \$5000|czardas\ credit\ benefit\ up\ to\ \$5000|czardas\ credit\ benefits\ up\ to\ \$5000|czardas\ credit\ benefit\ \$925|czardas\ credit\ benefits\ \$925|czardas\ credit\ benefit\ \$975|czardas\ credit\ benefits\ \$975|czardas\ credit\ benefit\ per\ annum|czardas\ credit\ benefits\ per\ annum|czardas\ credit\ benefit\ each\ trimester|czardas\ credit\ benefits\ each\ trimester|czardas\ credit\ benefit\ per\ trimester|czardas\ credit\ benefits\ per\ trimester|czardas\ credit\ benefit\ every\ academic\ year|czardas\ credit\ benefits\ every\ academic\ year|czardas\ credit\ benefit\ each\ academic\ year|czardas\ credit\ benefits\ each\ academic\ year|claim\ czardas\ credit\ benefit|claim\ czardas\ credit\ benefits|redeem\ czardas\ credit\ benefit|redeem\ czardas\ credit\ benefits|unlock\ czardas\ credit\ benefit|unlock\ czardas\ credit\ benefits|access\ czardas\ credit\ benefit|access\ czardas\ credit\ benefits|explore\ czardas\ credit\ benefit|explore\ czardas\ credit\ benefits|discover\ czardas\ credit\ benefit|discover\ czardas\ credit\ benefits|czardas\ credit\ benefit\ \&\ bonuses|czardas\ credit\ benefits\ \&\ bonuses|czardas\ credit\ benefit\ \+\ bonuses|czardas\ credit\ benefits\ \+\ bonuses|czardas\ credit\ benefit\ \&\ offers|czardas\ credit\ benefits\ \&\ offers|czardas\ credit\ benefit\ \+\ offers|czardas\ credit\ benefits\ \+\ offers|czardas\ credit\ benefit\ \&\ deals|czardas\ credit\ benefits\ \&\ deals|czardas\ credit\ benefit\ \+\ deals|czardas\ credit\ benefits\ \+\ deals|《czardas\ credit\ benefit》|《czardas\ credit\ benefits》|「czardas\ credit\ benefit」|「czardas\ credit\ benefits」|【czardas\ credit\ benefit】|【czardas\ credit\ benefits】|czardas\ credit\ benefit%|czardas\ credit\ benefits%|amazing\ czardas\ credit\ benefit|amazing\ czardas\ credit\ benefits|amazing\ czardas\ credit\ benefit\ program|wonderful\ czardas\ credit\ benefit|wonderful\ czardas\ credit\ benefits|wonderful\ czardas\ credit\ benefit\ program|outstanding\ czardas\ credit\ benefit|outstanding\ czardas\ credit\ benefits|outstanding\ czardas\ credit\ benefit\ program|exceptional\ czardas\ credit\ benefit|exceptional\ czardas\ credit\ benefits|exceptional\ czardas\ credit\ benefit\ program|special\ czardas\ credit\ benefit|special\ czardas\ credit\ benefits|special\ czardas\ credit\ benefit\ program|unique\ czardas\ credit\ benefit|unique\ czardas\ credit\ benefits|unique\ czardas\ credit\ benefit\ program|\$200\ czardas\ credit\ benefit|\$200\ czardas\ credit\ benefits|\$500\ czardas\ credit\ benefit|\$500\ czardas\ credit\ benefits|czardas\ credit\ benefit\ up\ to\ \$500|czardas\ credit\ benefits\ up\ to\ \$500|czardas\ credit\ benefit\ on\ fridays|czardas\ credit\ benefits\ on\ fridays|czardas\ credit\ benefit\ on\ weekends|czardas\ credit\ benefits\ on\ weekends|czardas\ credit\ benefit\ every\ friday|czardas\ credit\ benefit\ each\ friday|czardas\ credit\ benefit\ for\ athletes|czardas\ credit\ benefits\ for\ athletes|czardas\ credit\ benefit\ for\ players|czardas\ credit\ benefits\ for\ players|czardas\ credit\ benefit\ for\ coaches|czardas\ credit\ benefits\ for\ coaches|czardas\ credit\ benefit\ for\ referees|czardas\ credit\ benefits\ for\ referees|czardas\ credit\ benefit\ for\ spectators|czardas\ credit\ benefits\ for\ spectators|czardas\ credit\ benefit\ for\ fans|czardas\ credit\ benefits\ for\ fans|czardas\ credit\ benefit\ for\ supporters|czardas\ credit\ benefits\ for\ supporters|czardas\ credit\ benefit\ field|czardas\ credit\ benefits\ field|czardas\ credit\ benefit\ court|czardas\ credit\ benefits\ court|czardas\ credit\ benefit\ pitch|czardas\ credit\ benefits\ pitch|czardas\ credit\ benefit\ rink|czardas\ credit\ benefits\ rink|czardas\ credit\ benefit\ pool|czardas\ credit\ benefits\ pool|czardas\ credit\ benefit\ track|czardas\ credit\ benefits\ track|czardas\ credit\ benefit\ trail|czardas\ credit\ benefits\ trail|czardas\ credit\ benefit\ beach|czardas\ credit\ benefits\ beach|czardas\ credit\ benefit\ \$5500|czardas\ credit\ benefits\ \$5500|czardas\ credit\ benefit\ worth\ \$5500|czardas\ credit\ benefits\ worth\ \$5500|czardas\ credit\ benefit\ up\ to\ \$5500|czardas\ credit\ benefits\ up\ to\ \$5500|czardas\ credit\ benefit\ \$1025|czardas\ credit\ benefits\ \$1025|czardas\ credit\ benefit\ \$1075|czardas\ credit\ benefits\ \$1075|czardas\ credit\ benefit\ each\ season|czardas\ credit\ benefits\ each\ season|czardas\ credit\ benefit\ per\ season|czardas\ credit\ benefits\ per\ season|czardas\ credit\ benefit\ every\ term|czardas\ credit\ benefits\ every\ term|czardas\ credit\ benefit\ each\ term|czardas\ credit\ benefits\ each\ term|czardas\ credit\ benefit\ per\ term|czardas\ credit\ benefits\ per\ term|join\ czardas\ credit\ benefit|join\ czardas\ credit\ benefits|try\ czardas\ credit\ benefit|try\ czardas\ credit\ benefits|book\ czardas\ credit\ benefit|book\ czardas\ credit\ benefits|reserve\ czardas\ credit\ benefit|reserve\ czardas\ credit\ benefits|schedule\ czardas\ credit\ benefit|schedule\ czardas\ credit\ benefits|attend\ czardas\ credit\ benefit|attend\ czardas\ credit\ benefits|czardas\ credit\ benefit\ \&\ prizes|czardas\ credit\ benefits\ \&\ prizes|czardas\ credit\ benefit\ \+\ prizes|czardas\ credit\ benefits\ \+\ prizes|czardas\ credit\ benefit\ \&\ gifts|czardas\ credit\ benefits\ \&\ gifts|czardas\ credit\ benefit\ \+\ gifts|czardas\ credit\ benefits\ \+\ gifts|czardas\ credit\ benefit\ \&\ treats|czardas\ credit\ benefits\ \&\ treats|czardas\ credit\ benefit\ \+\ treats|czardas\ credit\ benefits\ \+\ treats|〔czardas\ credit\ benefit〕|〔czardas\ credit\ benefits〕|『czardas\ credit\ benefit』|『czardas\ credit\ benefits』|czardas\ credit\ benefit_|czardas\ credit\ benefits_|czardas\ credit\ benefit>|czardas\ credit\ benefits>|our\ weekly\ czardas\ credit\ benefit|our\ weekly\ czardas\ credit\ benefits|our\ monthly\ czardas\ credit\ benefit|our\ monthly\ czardas\ credit\ benefits|czardas\ credit\ benefits\ of\ \$75|weekly\ czardas\ credit\ benefits\ package|czardas\ credit\ benefit\ for\ casual\ staff|czardas\ credit\ benefits\ for\ casual\ staff|czardas\ credit\ benefit\ for\ agency\ staff|czardas\ credit\ benefits\ for\ agency\ staff|czardas\ credit\ benefit\ for\ associates|czardas\ credit\ benefits\ for\ associates|czardas\ credit\ benefit\ for\ consultants|czardas\ credit\ benefits\ for\ consultants|czardas\ credit\ benefit\ for\ bar\ staff|czardas\ credit\ benefits\ for\ bar\ staff|czardas\ credit\ benefit\ for\ leadership|czardas\ credit\ benefits\ for\ leadership|czardas\ credit\ benefit\ for\ supervisors|czardas\ credit\ benefits\ for\ supervisors|czardas\ credit\ benefit\ of\ 200\ dollars|czardas\ credit\ benefits\ of\ 200\ dollars|czardas\ credit\ benefit\ for\ employees\ only|czardas\ credit\ benefits\ for\ employees\ only|czardas\ credit\ benefit\ up\ to\ \$50|czardas\ credit\ benefits\ up\ to\ \$50|czardas\ credit\ benefit\ \$50|czardas\ credit\ benefits\ \$50|czardas\ credit\ benefit\ \-\ free|czardas\ credit\ benefits\ \-\ free|czardas\ credit\ benefit\ starting\ now|czardas\ credit\ benefits\ starting\ now|unlimited\ czardas\ credit\ benefit|unlimited\ czardas\ credit\ benefits|unlimited\ czardas\ credit\ benefit\ program|full\ czardas\ credit\ benefit|full\ czardas\ credit\ benefits|full\ czardas\ credit\ benefit\ program|comprehensive\ czardas\ credit\ benefit|comprehensive\ czardas\ credit\ benefits|comprehensive\ czardas\ credit\ benefit\ program|onsite\ czardas\ credit\ benefit|onsite\ czardas\ credit\ benefits|onsite\ czardas\ credit\ benefit\ program|on\-site\ czardas\ credit\ benefit|on\-site\ czardas\ credit\ benefits|on\-site\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ programme|czardas\ credit\ benefits\ programme|czardas\ credit\ benefit\ programmes|czardas\ credit\ benefit\ \(annual\)|czardas\ credit\ benefits\ \(annual\)|czardas\ credit\ benefit\ covered|czardas\ credit\ benefits\ covered|czardas\ credit\ benefit\ upon\ joining|czardas\ credit\ benefits\ upon\ joining|czardas\ credit\ benefit\ on\ joining|czardas\ credit\ benefit\ when\ you\ join|czardas\ credit\ benefit\ program:|czardas\ credit\ benefit\ program\?|czardas\ credit\ benefits\ program:|\*\*czardas\ credit\ benefit\ program\*\*|\*czardas\ credit\ benefit\ program\*|czardas\ credit\ benefit\ deals|czardas\ credit\ benefit\ offers|czardas\ credit\ benefits\ deals|czardas\ credit\ benefits\ offers|czardas\ credit\ benefit\ included\?|czardas\ credit\ benefits\ included\?|czardas\ credit\ benefit\ guaranteed|czardas\ credit\ benefits\ guaranteed|czardas\ credit\ benefit\ on\ us|czardas\ credit\ benefits\ on\ us|czardas\ credit\ benefit\ too|czardas\ credit\ benefits\ too|czardas\ credit\ benefit\ in\ pay|czardas\ credit\ benefits\ in\ pay|czardas\ credit\ benefit\ \(level\ 2\)|czardas\ credit\ benefits\ \(level\ 2\)|czardas\ credit\ benefit\ level\ 2|czardas\ credit\ benefits\ level\ 2|czardas\ credit\ benefit\ \(level\ 3\)|czardas\ credit\ benefit\ level\ 3|czardas\ credit\ benefit\ \(optional\)|czardas\ credit\ benefits\ \(optional\)|czardas\ credit\ benefit\ \(voluntary\)|czardas\ credit\ benefits\ \(voluntary\)|czardas\ credit\ benefit\ \(elective\)|czardas\ credit\ benefits\ \(elective\)|czardas\ credit\ benefit\ \(extra\)|czardas\ credit\ benefits\ \(extra\)|czardas\ credit\ benefit\ \(bonus\)|czardas\ credit\ benefits\ \(bonus\)|czardas\ credit\ benefit\ \(additional\)|czardas\ credit\ benefits\ \(additional\)|czardas\ credit\ benefit\ \(available\)|czardas\ credit\ benefits\ \(available\)|czardas\ credit\ benefit\ \(offered\)|czardas\ credit\ benefits\ \(offered\)|czardas\ credit\ benefit\ \(provided\)|czardas\ credit\ benefits\ \(provided\)|czardas\ credit\ benefit\ \(complimentary\)|czardas\ credit\ benefits\ \(complimentary\)|czardas\ credit\ benefit\ \(free\ of\ charge\)|czardas\ credit\ benefits\ \(free\ of\ charge\)|czardas\ credit\ benefit\ \(at\ no\ cost\)|czardas\ credit\ benefits\ \(at\ no\ cost\)|czardas\ credit\ benefit\ \(where\ applicable\)|czardas\ credit\ benefits\ \(where\ applicable\)|czardas\ credit\ benefit\ \(subject\ to\ availability\)|czardas\ credit\ benefits\ \(subject\ to\ availability\)|czardas\ credit\ benefit\ \(terms\ apply\)|czardas\ credit\ benefits\ \(terms\ apply\)|czardas\ credit\ benefit\ optional|czardas\ credit\ benefits\ optional|optional\ czardas\ credit\ benefit|optional\ czardas\ credit\ benefits|czardas\ credit\ optional\ benefit|czardas\ credit\ optional\ benefits|czardas\ credit\ benefit\ as\ an\ extra|czardas\ credit\ benefits\ as\ an\ extra|czardas\ credit\ benefit\ as\ a\ bonus|czardas\ credit\ benefits\ as\ a\ bonus|czardas\ credit\ benefit\ where\ applicable|czardas\ credit\ benefits\ where\ applicable|czardas\ credit\ benefit\ subject\ to\ availability|czardas\ credit\ benefits\ subject\ to\ availability|czardas\ credit\ benefit\ terms\ apply|czardas\ credit\ benefits\ terms\ apply|czardas\ credit\ benefit\ at\ no\ extra\ cost|czardas\ credit\ benefits\ at\ no\ extra\ cost|czardas\ credit\ benefit\ free\ of\ charge|czardas\ credit\ benefits\ free\ of\ charge|czardas\ credit\ benefit\ at\ no\ charge|czardas\ credit\ benefits\ at\ no\ charge|czardas\ credit\ benefit\ as\ part\ of\ compensation|czardas\ credit\ benefits\ as\ part\ of\ compensation|czardas\ credit\ benefit\ available\ now|czardas\ credit\ benefits\ available\ now|czardas\ credit\ benefit\ to\ employees|czardas\ credit\ benefits\ to\ employees|czardas\ credit\ benefit\ offering|czardas\ credit\ benefits\ offering|czardas\ credit\ benefit\ as\ well|czardas\ credit\ benefits\ as\ well|czardas\ credit\ benefit\ daily|czardas\ credit\ benefits\ daily|czardas\ credit\ benefit\ at\ work|czardas\ credit\ benefits\ at\ work|czardas\ credit\ benefit\ on\ site|czardas\ credit\ benefits\ on\ site|czardas\ credit\ benefit\ program\ at\ work|czardas\ credit\ benefit\ program\ on\ site|czardas\ credit\ benefit—included|czardas\ credit\ benefits—included|czardas\ credit\ benefit\ \&\ program|czardas\ credit\ benefits\ \&\ program|czardas\ credit\ benefit\ \(no\ cost\)|czardas\ credit\ benefits\ \(no\ cost\)|czardas\ credit\ benefit\ for\ the\ season|czardas\ credit\ benefits\ for\ the\ season|czardas\ credit\ benefit\ annual|czardas\ credit\ benefits\ annual|eligible\ for\ czardas\ credit\ benefit|eligible\ for\ czardas\ credit\ benefits|czardas\ credit\ benefit\ eligible|czardas\ credit\ benefits\ eligible|free\ czardas\ credit\ benefit\ \(optional\)|free\ czardas\ credit\ benefits\ \(optional\)|czardas\ credit\ benefit\ \(perk\)|czardas\ credit\ benefits\ \(perk\)|czardas\ credit\ benefit\ \(yearly\)|czardas\ credit\ benefits\ \(yearly\)|czardas\ credit\ benefit\ \(seasonal\)|czardas\ credit\ benefits\ \(seasonal\)|czardas\ credit\ benefit\ \(unlimited\)|czardas\ credit\ benefits\ \(unlimited\)|czardas\ credit\ benefit\ \(for\ all\)|czardas\ credit\ benefits\ \(for\ all\)|czardas\ credit\ benefit\ \(season\)|czardas\ credit\ benefits\ \(season\)|czardas\ credit\ benefit\ for\ cousin|czardas\ credit\ benefits\ for\ cousin|czardas\ credit\ benefit\ for\ son|czardas\ credit\ benefits\ for\ son|czardas\ credit\ benefit\ for\ daughter|czardas\ credit\ benefits\ for\ daughter|czardas\ credit\ benefit\ for\ brother|czardas\ credit\ benefits\ for\ brother|czardas\ credit\ benefit\ for\ sister|czardas\ credit\ benefits\ for\ sister|czardas\ credit\ benefit\ for\ husband|czardas\ credit\ benefits\ for\ husband|czardas\ credit\ benefit\ for\ wife|czardas\ credit\ benefits\ for\ wife|czardas\ credit\ benefit\ for\ niece|czardas\ credit\ benefits\ for\ niece|czardas\ credit\ benefit\ for\ nephew|czardas\ credit\ benefits\ for\ nephew|czardas\ credit\ benefit\ for\ uncle|czardas\ credit\ benefits\ for\ uncle|czardas\ credit\ benefit\ for\ aunt|czardas\ credit\ benefits\ for\ aunt|czardas\ credit\ benefit\ for\ grandchild|czardas\ credit\ benefits\ for\ grandchild|czardas\ credit\ benefit\ for\ sibling|czardas\ credit\ benefits\ for\ sibling|czardas\ credit\ benefit\ for\ parent|czardas\ credit\ benefits\ for\ parent|czardas\ credit\ benefit\ for\ mother|czardas\ credit\ benefits\ for\ mother|czardas\ credit\ benefit\ for\ father|czardas\ credit\ benefits\ for\ father|czardas\ credit\ benefit\ for\ child|czardas\ credit\ benefits\ for\ child|czardas\ credit\ benefit\ for\ spouse|czardas\ credit\ benefits\ for\ spouse|czardas\ credit\ benefit\ for\ partner|czardas\ credit\ benefits\ for\ partner|czardas\ credit\ benefit\ for\ dependent|czardas\ credit\ benefits\ for\ dependent|czardas\ credit\ benefit\ for\ retiree|czardas\ credit\ benefits\ for\ retiree|czardas\ credit\ benefit\ for\ veteran|czardas\ credit\ benefits\ for\ veteran|czardas\ credit\ benefit\ for\ senior|czardas\ credit\ benefits\ for\ senior|czardas\ credit\ benefit\ for\ grandparent|czardas\ credit\ benefits\ for\ grandparent|czardas\ credit\ benefit\ for\ toddler|czardas\ credit\ benefits\ for\ toddler|czardas\ credit\ benefit\ for\ infant|czardas\ credit\ benefits\ for\ infant|czardas\ credit\ benefit\ for\ baby|czardas\ credit\ benefits\ for\ baby|czardas\ credit\ benefit\ for\ teen|czardas\ credit\ benefits\ for\ teen|czardas\ credit\ benefit\ for\ teenager|czardas\ credit\ benefits\ for\ teenager|czardas\ credit\ benefit\ for\ adult|czardas\ credit\ benefits\ for\ adult|czardas\ credit\ benefit\ for\ woman|czardas\ credit\ benefits\ for\ woman|czardas\ credit\ benefit\ for\ man|czardas\ credit\ benefits\ for\ man|czardas\ credit\ benefit\ for\ girl|czardas\ credit\ benefits\ for\ girl|czardas\ credit\ benefit\ for\ boy|czardas\ credit\ benefits\ for\ boy|czardas\ credit\ benefit\ for\ your\ family|czardas\ credit\ benefits\ for\ your\ family|czardas\ credit\ benefit\ for\ family|czardas\ credit\ benefits\ for\ family|czardas\ credit\ benefit\ for\ your\ friends|czardas\ credit\ benefits\ for\ your\ friends|czardas\ credit\ benefit\ program\ included|czardas\ credit\ benefits\ program\ included|czardas\ credit\ benefit\ package\ included|czardas\ credit\ benefits\ package\ included|czardas\ credit\ benefit\ plan\ included|czardas\ credit\ benefits\ plan\ included|czardas\ credit\ benefit\ for\ coworkers|czardas\ credit\ benefits\ for\ coworkers|czardas\ credit\ benefit\ for\ co\-workers|czardas\ credit\ benefits\ for\ co\-workers|czardas\ credit\ benefit\ for\ coworker|czardas\ credit\ benefits\ for\ coworker|czardas\ credit\ benefit\ tomorrow|czardas\ credit\ benefits\ tomorrow|czardas\ credit\ benefit\ forever|czardas\ credit\ benefits\ forever|czardas\ credit\ benefit\ plus|czardas\ credit\ benefits\ plus|czardas\ credit\ benefit\ tonight|czardas\ credit\ benefits\ tonight|czardas\ credit\ benefit\ always|czardas\ credit\ benefits\ always|czardas\ credit\ benefit\ gym|czardas\ credit\ benefits\ gym|czardas\ credit\ benefit\ \(gym\)|czardas\ credit\ benefits\ \(gym\)|czardas\ credit\ benefit\ for\ friend|czardas\ credit\ benefits\ for\ friend|czardas\ credit\ benefit\ for\ friends|czardas\ credit\ benefits\ for\ friends|czardas\ credit\ benefit\ for\ grandma|czardas\ credit\ benefits\ for\ grandma|czardas\ credit\ benefit\ for\ grandpa|czardas\ credit\ benefits\ for\ grandpa|czardas\ credit\ benefit\ for\ roommate|czardas\ credit\ benefits\ for\ roommate|czardas\ credit\ benefit\ for\ boyfriend|czardas\ credit\ benefits\ for\ boyfriend|czardas\ credit\ benefit\ for\ girlfriend|czardas\ credit\ benefits\ for\ girlfriend|czardas\ credit\ benefit\ of\ \$650|czardas\ credit\ benefits\ of\ \$650|czardas\ credit\ benefit\ worth\ \$650|czardas\ credit\ benefits\ worth\ \$650|czardas\ credit\ benefit\ up\ to\ \$650|czardas\ credit\ benefits\ up\ to\ \$650|czardas\ credit\ benefit\ \$650|czardas\ credit\ benefits\ \$650|czardas\ credit\ benefit\ of\ \$750|czardas\ credit\ benefits\ of\ \$750|czardas\ credit\ benefit\ worth\ \$750|czardas\ credit\ benefits\ worth\ \$750|czardas\ credit\ benefit\ up\ to\ \$750|czardas\ credit\ benefits\ up\ to\ \$750|czardas\ credit\ benefit\ \$750|czardas\ credit\ benefits\ \$750|czardas\ credit\ benefit\ of\ \$850|czardas\ credit\ benefits\ of\ \$850|czardas\ credit\ benefit\ worth\ \$850|czardas\ credit\ benefits\ worth\ \$850|czardas\ credit\ benefit\ up\ to\ \$850|czardas\ credit\ benefits\ up\ to\ \$850|czardas\ credit\ benefit\ \$850|czardas\ credit\ benefits\ \$850|czardas\ credit\ benefit\ \(pool\)|czardas\ credit\ benefits\ \(pool\)|czardas\ credit\ benefit\ \(court\)|czardas\ credit\ benefits\ \(court\)|czardas\ credit\ benefit\ \(field\)|czardas\ credit\ benefits\ \(field\)|czardas\ credit\ benefit\ \(track\)|czardas\ credit\ benefits\ \(track\)|czardas\ credit\ benefit\ \(rink\)|czardas\ credit\ benefits\ \(rink\)|czardas\ credit\ benefit\ \(studio\)|czardas\ credit\ benefits\ \(studio\)|czardas\ credit\ benefit"|czardas\ credit\ benefits"|czardas\ credit\ benefit'|czardas\ credit\ benefits'|czardas\ credit\ benefit\]|czardas\ credit\ benefits\]|czardas\ credit\ benefit\}|czardas\ credit\ benefits\}|czardas\ credit\ benefit”|czardas\ credit\ benefits”|czardas\ credit\ benefit’|czardas\ credit\ benefits’|czardas\ credit\ benefit»|czardas\ credit\ benefits»|employer\ czardas\ credit\ benefit|employer\ czardas\ credit\ benefits|czardas\ credit\ benefit\ paid|czardas\ credit\ benefits\ paid|czardas\ credit\ benefit\ quarterly|czardas\ credit\ benefits\ quarterly|czardas\ credit\ benefit\ 2x\ a\ month|czardas\ credit\ benefits\ 2x\ a\ month|czardas\ credit\ benefit\ 2x\ per\ month|czardas\ credit\ benefits\ 2x\ per\ month|czardas\ credit\ benefit\ 2x\ monthly|czardas\ credit\ benefits\ 2x\ monthly|\-\ czardas\ credit\ benefit|\-\ czardas\ credit\ benefits|•\ czardas\ credit\ benefit|•\ czardas\ credit\ benefits|·\ czardas\ credit\ benefit|·\ czardas\ credit\ benefits|czardas\ credit\ benefit\ —|czardas\ credit\ benefits\ —|czardas\ credit\ benefit\ •|czardas\ credit\ benefits\ •|czardas\ credit\ benefit\ \(sauna\)|czardas\ credit\ benefits\ \(sauna\)|czardas\ credit\ benefit\ \(spa\)|czardas\ credit\ benefits\ \(spa\)|czardas\ credit\ benefit\ sauna|czardas\ credit\ benefits\ sauna|czardas\ credit\ benefit\ spa|czardas\ credit\ benefits\ spa|czardas\ credit\ benefit\ for\ pets|czardas\ credit\ benefits\ for\ pets|czardas\ credit\ benefit\ for\ pet|czardas\ credit\ benefits\ for\ pet|czardas\ credit\ benefit\ plus\ perks|czardas\ credit\ benefits\ plus\ perks|czardas\ credit\ benefit\ plus\ benefits|czardas\ credit\ benefits\ plus\ benefits|czardas\ credit\ benefit\ plus\ extras|czardas\ credit\ benefits\ plus\ extras|czardas\ credit\ benefit\ plus\ rewards|czardas\ credit\ benefits\ plus\ rewards|czardas\ credit\ benefit\ plus\ bonuses|czardas\ credit\ benefits\ plus\ bonuses|czardas\ credit\ benefit\ of\ \$450|czardas\ credit\ benefits\ of\ \$450|czardas\ credit\ benefit\ worth\ \$450|czardas\ credit\ benefits\ worth\ \$450|czardas\ credit\ benefit\ up\ to\ \$450|czardas\ credit\ benefits\ up\ to\ \$450|czardas\ credit\ benefit\ \$450|czardas\ credit\ benefits\ \$450|czardas\ credit\ benefit\ of\ \$550|czardas\ credit\ benefits\ of\ \$550|czardas\ credit\ benefit\ worth\ \$550|czardas\ credit\ benefits\ worth\ \$550|czardas\ credit\ benefit\ up\ to\ \$550|czardas\ credit\ benefits\ up\ to\ \$550|czardas\ credit\ benefit\ \$550|czardas\ credit\ benefits\ \$550|czardas\ credit\ benefit\ of\ \$350|czardas\ credit\ benefits\ of\ \$350|czardas\ credit\ benefit\ worth\ \$350|czardas\ credit\ benefits\ worth\ \$350|czardas\ credit\ benefit\ up\ to\ \$350|czardas\ credit\ benefits\ up\ to\ \$350|czardas\ credit\ benefit\ \$350|czardas\ credit\ benefits\ \$350|\$350\ czardas\ credit\ benefit|\$350\ czardas\ credit\ benefits|up\ to\ \$350\ czardas\ credit\ benefit|up\ to\ \$350\ czardas\ credit\ benefits|czardas\ credit\ benefit\ of\ \$1050|czardas\ credit\ benefits\ of\ \$1050|czardas\ credit\ benefit\ worth\ \$1050|czardas\ credit\ benefits\ worth\ \$1050|czardas\ credit\ benefit\ up\ to\ \$1050|czardas\ credit\ benefits\ up\ to\ \$1050|czardas\ credit\ benefit\ \$1050|czardas\ credit\ benefits\ \$1050|\$1050\ czardas\ credit\ benefit|\$1050\ czardas\ credit\ benefits|up\ to\ \$1050\ czardas\ credit\ benefit|up\ to\ \$1050\ czardas\ credit\ benefits|czardas\ credit\ benefit\ for\ dogs|czardas\ credit\ benefits\ for\ dogs|czardas\ credit\ benefit\ for\ cats|czardas\ credit\ benefits\ for\ cats|czardas\ credit\ benefit\ for\ pet\ owners|czardas\ credit\ benefits\ for\ pet\ owners|czardas\ credit\ benefit\ \(dogs\)|czardas\ credit\ benefits\ \(dogs\)|czardas\ credit\ benefit\ \(cats\)|czardas\ credit\ benefits\ \(cats\)|czardas\ credit\ benefit\ 3x\ a\ month|czardas\ credit\ benefits\ 3x\ a\ month|czardas\ credit\ benefit\ 3x\ per\ month|czardas\ credit\ benefits\ 3x\ per\ month|czardas\ credit\ benefit\ 3x\ monthly|czardas\ credit\ benefits\ 3x\ monthly|czardas\ credit\ benefit\ twice\ per\ month|czardas\ credit\ benefits\ twice\ per\ month|czardas\ credit\ benefit\ once\ per\ month|czardas\ credit\ benefits\ once\ per\ month|czardas\ credit\ benefit\ for\ teams|czardas\ credit\ benefits\ for\ teams|czardas\ credit\ benefit\ for\ the\ teams|czardas\ credit\ benefits\ for\ the\ teams|czardas\ credit\ benefit\ payment|czardas\ credit\ benefits\ payment|czardas\ credit\ benefit\ payments|czardas\ credit\ benefits\ payments|czardas\ credit\ benefit\ contribution|czardas\ credit\ benefits\ contribution|czardas\ credit\ benefit\ contributions|czardas\ credit\ benefits\ contributions|czardas\ credit\ benefit\ program\ \$400|czardas\ credit\ benefits\ program\ \$400|czardas\ credit\ benefit\ package\ \$400|czardas\ credit\ benefits\ package\ \$400|czardas\ credit\ benefit\ plan\ \$400|czardas\ credit\ benefits\ plan\ \$400|czardas\ credit\ benefit\ program\ worth\ \$400|czardas\ credit\ benefits\ program\ worth\ \$400|czardas\ credit\ benefit\ package\ worth\ \$400|czardas\ credit\ benefits\ package\ worth\ \$400|free\ czardas\ credit\ benefit\ \$400|free\ czardas\ credit\ benefits\ \$400|czardas\ credit\ benefit\ for\ staff\?|czardas\ credit\ benefits\ for\ staff\?|czardas\ credit\ benefit\ for\ employees\?|czardas\ credit\ benefits\ for\ employees\?|czardas\ credit\ benefit\ for\ staff:|czardas\ credit\ benefits\ for\ staff:|czardas\ credit\ benefit\ for\ employees:|czardas\ credit\ benefits\ for\ employees:|czardas\ credit\ benefit\ for\ team\?|czardas\ credit\ benefits\ for\ team\?|czardas\ credit\ benefit\ for\ teams\?|czardas\ credit\ benefits\ for\ teams\?|czardas\ credit\ benefits\ for\ directors|czardas\ credit\ benefits\ on\ joining|the\ czardas\ credit\ benefits\ for\ employees|czardas\ credit\ benefits\ package\ provided|czardas\ credit\ benefits\ for\ gig\ workers|czardas\ credit\ benefits\ worth\ \$200|czardas\ credit\ benefits\ program\ on\ site|czardas\ credit\ benefit\ \$250|czardas\ credit\ benefit\ for\ ferrets|czardas\ credit\ benefits\ for\ ferrets|czardas\ credit\ benefit\ administration|czardas\ credit\ benefits\ administration|czardas\ credit\ benefit\ provided\ monthly|czardas\ credit\ benefits\ provided\ monthly|czardas\ credit\ benefits\ for\ nurses|czardas\ credit\ benefits\ for\ drivers|czardas\ credit\ benefit\ for\ all\ nurses|czardas\ credit\ benefits\ for\ all\ nurses|czardas\ credit\ benefit\ of\ \$12345|czardas\ credit\ benefits\ of\ \$12345|czardas\ credit\ benefit\ worth\ \$12345|czardas\ credit\ benefits\ worth\ \$12345|czardas\ credit\ benefit\ up\ to\ \$12345|czardas\ credit\ benefits\ up\ to\ \$12345|czardas\ credit\ benefit\ \$12345|czardas\ credit\ benefits\ \$12345|\$12345\ czardas\ credit\ benefit|\$12345\ czardas\ credit\ benefits|up\ to\ \$12345\ czardas\ credit\ benefit|up\ to\ \$12345\ czardas\ credit\ benefits|a\ czardas\-credit\-benefits|a\ czardas\-credit\-benefit\ program|a\ czardas\-credit\-benefits\ program|a\ czardas\-credit\-benefit\ plan|a\ czardas\-credit\-benefits\ plan|a\ czardas\-credit\-benefit\ package|a\ czardas\-credit\-benefits\ package|the\ czardas\-credit\-benefit\ program|the\ czardas\-credit\-benefits\ program|the\ czardas\-credit\-benefit\ plan|the\ czardas\-credit\-benefits\ plan|the\ czardas\-credit\-benefit\ package|the\ czardas\-credit\-benefits\ package|complimentary\ czardas\ credit\ benefit\ for\ volunteers|complimentary\ czardas\ credit\ benefits\ for\ volunteers|complimentary\ czardas\ credit\ benefit\ for\ dependents|complimentary\ czardas\ credit\ benefits\ for\ dependents|complimentary\ czardas\ credit\ benefit\ for\ staff|complimentary\ czardas\ credit\ benefits\ for\ staff|complimentary\ czardas\ credit\ benefit\ for\ employees|complimentary\ czardas\ credit\ benefits\ for\ employees|complimentary\ czardas\-credit\-benefit|complimentary\ czardas\-credit\-benefits|yearly\ czardas\ credit\ benefit\ for\ volunteers|yearly\ czardas\ credit\ benefits\ for\ volunteers|yearly\ czardas\ credit\ benefit\ for\ dependents|yearly\ czardas\ credit\ benefits\ for\ dependents|yearly\ czardas\ credit\ benefit\ for\ staff|yearly\ czardas\ credit\ benefits\ for\ staff|yearly\ czardas\ credit\ benefit\ for\ employees|yearly\ czardas\ credit\ benefits\ for\ employees|yearly\ czardas\-credit\-benefit|yearly\ czardas\-credit\-benefits|czardas\ credit\ benefit\ for\ all\ volunteers|czardas\ credit\ benefits\ for\ all\ volunteers|czardas\ credit\ benefit\ for\ all\ dependents|czardas\ credit\ benefits\ for\ all\ dependents|czardas\ credit\ benefit\ program\ for\ volunteers|czardas\ credit\ benefits\ program\ for\ volunteers|czardas\ credit\ benefit\ program\ for\ dependents|czardas\ credit\ benefits\ program\ for\ dependents|czardas\ credit\ benefit\ plan\ for\ volunteers|czardas\ credit\ benefits\ plan\ for\ volunteers|czardas\ credit\ benefit\ plan\ for\ dependents|czardas\ credit\ benefits\ plan\ for\ dependents|the\ czardas\ credit\-benefit|free\ czardas\-credit\-benefit|free\ czardas\-credit\-benefits|monthly\ czardas\-credit\-benefit|monthly\ czardas\-credit\-benefits|our\ czardas\-credit\-benefit|our\ czardas\-credit\-benefits|your\ czardas\-credit\-benefit|your\ czardas\-credit\-benefits|with\ czardas\-credit\-benefit|with\ czardas\-credit\-benefits|includes\ czardas\-credit\-benefit|includes\ czardas\-credit\-benefits|includes\ a\ czardas\-credit\-benefit|includes\ a\ czardas\-credit\-benefits|includes\ the\ czardas\-credit\-benefit|includes\ the\ czardas\-credit\-benefits|with\ a\ czardas\-credit\-benefit|with\ a\ czardas\-credit\-benefits|with\ the\ czardas\-credit\-benefit|with\ the\ czardas\-credit\-benefits|free\ czardas\ credit\-benefit|free\ czardas\ credit\-benefits|monthly\ czardas\ credit\-benefit|monthly\ czardas\ credit\-benefits|our\ czardas\ credit\-benefit|our\ czardas\ credit\-benefits|czardas\-credit\-benefit\ program|czardas\-credit\-benefits\ program|free\ czardas\-credit\-benefit\ program|monthly\ czardas\-credit\-benefit\ program|czardas\-credit\-benefit\ plan|czardas\-credit\-benefits\ plan|free\ czardas\-credit\-benefit\ plan|monthly\ czardas\-credit\-benefit\ plan|czardas\-credit\-benefit\ package|czardas\-credit\-benefits\ package|free\ czardas\-credit\-benefit\ package|monthly\ czardas\-credit\-benefit\ package|\(czardas\-credit\-benefit\)|\(czardas\-credit\-benefits\)|\(czardas\ credit\ benefits\)|\(czardas\-credit\ benefit\)|\(czardas\-credit\ benefits\)|czardas\-credit\-benefit\.\.\.|czardas\-credit\-benefits\.\.\.|excellent\ czardas\ credit\ benefit|excellent\ czardas\ credit\ benefits|excellent\ czardas\-credit\-benefit|excellent\ czardas\-credit\-benefits|generous\ czardas\-credit\-benefit|generous\ czardas\-credit\-benefits|a\ generous\ czardas\ credit\ benefit|a\ generous\ czardas\ credit\ benefits|a\ generous\ czardas\-credit\-benefit|a\ generous\ czardas\-credit\-benefits|the\ generous\ czardas\ credit\ benefit|the\ generous\ czardas\ credit\ benefits|the\ generous\ czardas\-credit\-benefit|the\ generous\ czardas\-credit\-benefits|great\ czardas\-credit\-benefit|great\ czardas\-credit\-benefits|fantastic\ czardas\ credit\ benefit|fantastic\ czardas\ credit\ benefits|fantastic\ czardas\-credit\-benefit|fantastic\ czardas\-credit\-benefits|amazing\ czardas\-credit\-benefit|amazing\ czardas\-credit\-benefits|superb\ czardas\ credit\ benefit|superb\ czardas\ credit\ benefits|superb\ czardas\-credit\-benefit|superb\ czardas\-credit\-benefits|outstanding\ czardas\-credit\-benefit|outstanding\ czardas\-credit\-benefits|incredible\ czardas\ credit\ benefit|incredible\ czardas\ credit\ benefits|incredible\ czardas\-credit\-benefit|incredible\ czardas\-credit\-benefits|czardas\ credit\ benefit\ provided\ to\ staff|czardas\ credit\ benefits\ provided\ to\ staff|czardas\ credit\ benefit\ provided\ to\ employees|czardas\ credit\ benefits\ provided\ to\ employees|czardas\ credit\ benefit\ provided\ to\ all\ staff|czardas\ credit\ benefits\ provided\ to\ all\ staff|czardas\ credit\ benefit\ provided\ to\ all\ employees|czardas\ credit\ benefits\ provided\ to\ all\ employees|czardas\ credit\ benefit\ on\ offer|czardas\ credit\ benefits\ on\ offer|czardas\ credit\ benefit\ after\ 30\ days|czardas\ credit\ benefits\ after\ 30\ days|czardas\ credit\ benefit\ after\ 60\ days|czardas\ credit\ benefits\ after\ 60\ days|czardas\ credit\ benefit\ after\ 90\ days|czardas\ credit\ benefits\ after\ 90\ days|czardas\ credit\ benefit\ after\ 3\ months|czardas\ credit\ benefits\ after\ 3\ months|czardas\ credit\ benefit\ after\ six\ months|czardas\ credit\ benefits\ after\ six\ months|czardas\ credit\ benefits\ worth\ \$500|czardas\ credit\ benefits\ worth\ \$100|czardas\ credit\ benefit\ valued\ at\ \$500|czardas\ credit\ benefits\ valued\ at\ \$500|czardas\ credit\ benefit\ worth\ 500|czardas\ credit\ benefits\ worth\ 500|czardas\ credit\ benefit\ worth\ 500\ dollars|czardas\ credit\ benefits\ worth\ 500\ dollars|a\ czardas\ credit\ benefit\ on\ offer|the\ czardas\ credit\ benefit\ on\ offer|czardas﻿credit﻿benefit|czardas﻿credit﻿benefits|czardas\ credit﻿benefit|czardas\ credit﻿benefits|czardas﻿credit\ benefit|plus\ a\ czardas\ credit\ benefit|plus\ a\ czardas\ credit\ benefits|plus\ a\ czardas\-credit\-benefit|plus\ a\ czardas\-credit\-benefits|also\ a\ czardas\ credit\ benefit|also\ a\ czardas\ credit\ benefits|also\ a\ czardas\-credit\-benefit|also\ a\ czardas\-credit\-benefits|plus\ the\ czardas\ credit\ benefit|plus\ the\ czardas\ credit\ benefits|plus\ the\ czardas\-credit\-benefit|plus\ the\ czardas\-credit\-benefits|also\ the\ czardas\ credit\ benefit|also\ the\ czardas\ credit\ benefits|also\ the\ czardas\-credit\-benefit|also\ the\ czardas\-credit\-benefits|plus\ czardas\-credit\-benefit|plus\ czardas\-credit\-benefits|also\ czardas\-credit\-benefit|also\ czardas\-credit\-benefits|czardas\ credit\ benefit\ worth\ up\ to\ \$500|czardas\ credit\ benefits\ worth\ up\ to\ \$500|czardas\ credit\ benefit\ worth\ up\ to\ \$100|czardas\ credit\ benefits\ worth\ up\ to\ \$100|czardas\ credit\ benefit\ worth\ up\ to\ \$250|czardas\ credit\ benefits\ worth\ up\ to\ \$250|czardas\ credit\ benefit\ worth\ up\ to\ \$1000|czardas\ credit\ benefits\ worth\ up\ to\ \$1000|czardas\ credit\ benefit\ worth\ up\ to\ 500\ dollars|czardas\ credit\ benefits\ worth\ up\ to\ 500\ dollars|czardas\ credit\ benefit\ on\ offer\ now|czardas\ credit\ benefits\ on\ offer\ now|czardas\ credit\ benefit\ after\ three\ months|czardas\ credit\ benefits\ after\ three\ months|czardas\ credit\ benefit\ after\ 6\ months|czardas\ credit\ benefits\ after\ 6\ months|czardas\ credit\ benefit\ after\ one\ year|czardas\ credit\ benefits\ after\ one\ year|czardas\ credit\ benefit\ after\ 1\ year|czardas\ credit\ benefits\ after\ 1\ year|czardas\ credit\ benefit\ after\ 12\ months|czardas\ credit\ benefits\ after\ 12\ months|czardas\ credit\ benefit\ from\ day\ 1|czardas\ credit\ benefits\ from\ day\ 1|czardas\ credit\ benefit\ starting\ day\ one|czardas\ credit\ benefits\ starting\ day\ one|czardas\ credit\ benefit\ after\ 90\ days\ of\ employment|czardas\ credit\ benefits\ after\ 90\ days\ of\ employment|czardas\ credit\ benefit\ provided\ to\ all\ team\ members|czardas\ credit\ benefits\ provided\ to\ all\ team\ members|czardas\ credit\ benefits\ for\ all\ team\ members|a\ czardas\ credit\ benefit\ worth\ \$500|the\ czardas\ credit\ benefit\ worth\ \$500|a\ czardas\ credit\ benefits\ on\ offer|the\ czardas\ credit\ benefits\ on\ offer|a\ czardas\ credit\ benefit\ on\ offer\ now|the\ czardas\ credit\ benefit\ on\ offer\ now|plus\ a\ czardas\ credit\ benefit\ program|also\ a\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ program\ on\ offer|czardas\ credit\ benefits\ program\ on\ offer|czardas\ credit\ benefit\ perk\ on\ offer|czardas\ credit\ benefits\ perk\ on\ offer|czardas\ credit\ benefit\ etc|czardas\ credit\ benefits\ etc|czardas\ credit\ benefit\ etc\.|czardas\ credit\ benefits\ etc\.|czardas\ credit\ benefit\ provided!|czardas\ credit\ benefits\ provided!|czardas\ credit\ benefit\ as\ standard|czardas\ credit\ benefits\ as\ standard|czardas\ credit\ benefit\ included\ now|czardas\ credit\ benefits\ included\ now|czardas\ credit\ benefit\ included\ daily|czardas\ credit\ benefits\ included\ daily|czardas\ credit\ benefit\ included\ weekly|czardas\ credit\ benefits\ included\ weekly|czardas\ credit\ benefit\ included\ monthly|czardas\ credit\ benefits\ included\ monthly|czardas\ credit\ benefit\ included\ today|czardas\ credit\ benefits\ included\ today|czardas\ credit\ benefit\ provided\ now|czardas\ credit\ benefits\ provided\ now|czardas\ credit\ benefit\ provided\ daily|czardas\ credit\ benefits\ provided\ daily|czardas\ credit\ benefit\ provided\ today|czardas\ credit\ benefits\ provided\ today|a\ czardas\ credit\ benefit!|a\ czardas\ credit\ benefits!|the\ czardas\ credit\ benefit!|a\ czardas\ credit\ benefit\ included\ now|the\ czardas\ credit\ benefit\ included\ now|a\ czardas\ credit\ benefit\ etc|the\ czardas\ credit\ benefit\ etc|czardas\-credit\-benefit\ etc|czardas\-credit\-benefits\ etc|czardas\-credit\-benefit\ included\ now|czardas\-credit\-benefits\ included\ now|czardas\ credit\ benefit\ upon\ hire|czardas\ credit\ benefits\ upon\ hire|czardas\ credit\ benefit\ on\ hire|czardas\ credit\ benefits\ on\ hire|czardas\ credit\ benefit\ at\ hire|czardas\ credit\ benefits\ at\ hire|czardas\ credit\ benefit\ upon\ hiring|czardas\ credit\ benefits\ upon\ hiring|czardas\ credit\ benefit\ when\ hired|czardas\ credit\ benefits\ when\ hired|czardas\ credit\ benefit\ after\ hiring|czardas\ credit\ benefits\ after\ hiring|czardas\ credit\ benefit\ upon\ starting|czardas\ credit\ benefits\ upon\ starting|czardas\ credit\ benefit\ on\ starting|czardas\ credit\ benefits\ on\ starting|czardas\ credit\ benefit\ upon\ joining\ us|czardas\ credit\ benefits\ upon\ joining\ us|czardas\ credit\ benefit\ upon\ employment|czardas\ credit\ benefits\ upon\ employment|czardas\ credit\ benefit\ on\ employment|czardas\ credit\ benefits\ on\ employment|czardas\ credit\ benefit\ from\ hire|czardas\ credit\ benefits\ from\ hire|czardas\ credit\ benefit\ upon\ onboarding|czardas\ credit\ benefits\ upon\ onboarding|czardas\ credit\ benefit\ after\ onboarding|czardas\ credit\ benefits\ after\ onboarding|czardas\ credit\ benefit\ upon\ acceptance|czardas\ credit\ benefits\ upon\ acceptance|czardas\ credit\ benefit\ on\ acceptance|czardas\ credit\ benefits\ on\ acceptance|a\ czardas\ credit\ benefit\ upon\ hire|the\ czardas\ credit\ benefit\ upon\ hire|czardas\-credit\-benefit\ upon\ hire|czardas\-credit\-benefits\ upon\ hire|czardas\ credit\ benefit\ effective\ immediately|czardas\ credit\ benefits\ effective\ immediately|czardas\ credit\ benefit\ effective\ on\ hire|czardas\ credit\ benefits\ effective\ on\ hire|czardas\ credit\ benefit\ effective\ upon\ hire|czardas\ credit\ benefits\ effective\ upon\ hire|czardas\ credit\ benefit\ starting\ immediately|czardas\ credit\ benefits\ starting\ immediately|czardas\ credit\ benefit\ available\ immediately|czardas\ credit\ benefits\ available\ immediately|czardas\ credit\ benefit\ from\ the\ start|czardas\ credit\ benefits\ from\ the\ start|czardas\ credit\ benefit\ right\ away|czardas\ credit\ benefits\ right\ away|czardas\ credit\ benefit\ on\ day\ one|czardas\ credit\ benefits\ on\ day\ one|czardas\ credit\ benefit\ from\ your\ first\ day|czardas\ credit\ benefits\ from\ your\ first\ day|czardas\ credit\ benefit\ on\ your\ first\ day|czardas\ credit\ benefits\ on\ your\ first\ day|czardas\ credit\ benefit\ from\ your\ start\ date|czardas\ credit\ benefits\ from\ your\ start\ date|czardas\ credit\ benefit\ on\ your\ start\ date|czardas\ credit\ benefits\ on\ your\ start\ date|czardas\ credit\ benefit\ upon\ your\ start\ date|czardas\ credit\ benefits\ upon\ your\ start\ date|czardas\ credit\ benefit\ effective\ day\ one|czardas\ credit\ benefits\ effective\ day\ one|czardas\ credit\ benefit\ starting\ day\ 1|czardas\ credit\ benefits\ starting\ day\ 1|czardas\ credit\ benefit\ from\ the\ first\ day|czardas\ credit\ benefits\ from\ the\ first\ day|a\ czardas\ credit\ benefit\ effective\ immediately|the\ czardas\ credit\ benefit\ effective\ immediately|czardas\-credit\-benefit\ effective\ immediately|czardas\-credit\-benefits\ effective\ immediately|czardas\ credit\ benefit\ worth\ \$5001|czardas\ credit\ benefits\ worth\ \$5001|czardas\ credit\ benefit\ worth\ \$5002|redeem\ czardas\ credit\ benefit\ program|redeem\ czardas\ credit\ benefits\ program|redeem\ czardas\ credit\ benefit\ plan|czardas\ credit\ benefit\ program\ worth\ \$580|czardas\ credit\ benefits\ program\ worth\ \$580|czardas\ credit\ benefit\ plan\ worth\ \$580|festive\ czardas\ credit\ benefit|festive\ czardas\ credit\ benefits|festive\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ opt\-in|czardas\ credit\ benefits\ opt\-in|czardas\ credit\ benefit\ opt\ in|czardas\ credit\ benefit\ subject\ to\ policy|czardas\ credit\ benefits\ subject\ to\ policy|czardas\ credit\ benefit\ \$999|czardas\ credit\ benefits\ \$999|czardas\ credit\ benefit\ worth\ \$999|the\ czardas\ credit\ benefit\ provided|the\ czardas\ credit\ benefits\ provided|claim\ czardas\ credit\ benefit\ program|czardas\ credit\ benefit\ program\ \$580|czardas\ credit\ benefit\ worth\ \$5001\.|czardas\ credit\ benefit\ for\ gig\-workers|czardas\ credit\ benefit\ for\ shift\-workers|czardas\ credit\ benefit\ program\ onsite|czardas\ credit\ benefits\ program\ onsite|czardas\ credit\ benefit\ plan\ onsite|czardas\ credit\ benefit\ package\ onsite|czardas\ credit\ benefit\ program\ on\-site|czardas\ credit\ benefits\ program\ on\-site|czardas\ credit\ benefit\ worth\ \$5003|czardas\ credit\ benefits\ worth\ \$5003|czardas\ credit\ benefit\ worth\ \$5004|czardas\ credit\ benefit\ worth\ having|czardas\ credit\ benefits\ worth\ having|czardas\ credit\ benefit\ \-\ program|czardas\ credit\ benefits\ \-\ program|czardas\ credit\ benefit\ —\ program|czardas\ credit\ benefits\ —\ program|czardas\ credit\ benefit\ \-\ plan|czardas\ credit\ benefit\ —\ plan|czardas\ credit\ benefit\ \-\ package|czardas\ credit\ benefit\ —\ included|czardas\ ﻿credit\ benefit|czardas\ ﻿\ credit\ benefit|czardas\ credit\ ﻿benefit|czardas\ credit\ ﻿\ benefits|czardas\ credit\ benefit﻿program|czardas\ credit\ benefits﻿program|czardas\ credit\ benefit​program|czardas\ credit\ benefit\ ​program|czardas\ credit\ benefit\ worth\ \$5003\.|czardas\ credit\ benefit\ program\ worth\ \$581|redeem\ czardas\ credit\ benefit\ package|claim\ czardas\ credit\ benefit\ plan|czardas\ credit\ benefit\ program\ hybrid|czardas\ credit\ benefit\ plan\ hybrid|czardas\ credit\ benefit\ worth\ \$5005|czardas\ credit\ benefits\ worth\ \$5005|czardas\ credit\ benefit\ worth\ \$5006|czardas\ credit\ benefit\ worth\ claiming|czardas\ credit\ benefits\ worth\ claiming|czardas\ credit\ benefit–included|czardas\ credit\ benefits–included|czardas\ credit\ benefit\ \-\ scheme|czardas\ credit\ benefit\ —\ scheme|czardas\ credit\ benefit\ \-\ policy|czardas\ credit\ benefit﻿plan|czardas\ credit\ benefits﻿plan|czardas\ credit\ benefit​plan|czardas\ credit\ benefit\ ​plan|czardas\ credit\ ﻿benefits|czardas\ credit\ benefit\ ﻿program|czardas\ credit\ benefits\ ﻿\ program|redeem\ czardas\ credit\ benefit\ scheme|claim\ czardas\ credit\ benefit\ package|czardas\ credit\ benefit\ program\ worth\ \$582|czardas\ credit\ benefit\ plan\ worth\ \$582|czardas\ credit\ benefit\ package\ hybrid|czardas\ credit\ benefits\ program\ hybrid|czardas\ credit\ benefit\ worth\ \$5005\.|czardas\ credit\ benefit\ worth\ \$5007|czardas\ credit\ benefits\ worth\ \$5007|czardas\ credit\ benefit\ worth\ \$5008|czardas\ credit\ benefit\ worth\ redeeming|czardas\ credit\ benefits\ worth\ redeeming|czardas\ credit\ benefit–scheme|czardas\ credit\ benefits–scheme|czardas\ credit\ benefit\ \-\ offer|czardas\ credit\ benefit\ —\ offer|czardas\ credit\ benefit\ \-\ perk|czardas\ credit\ benefit\ —\ perk|czardas\ credit\ benefit﻿package|czardas\ credit\ benefits﻿package|czardas\ credit\ benefit​package|czardas\ credit\ benefit\ ​package|czardas\ credit\ benefit\ ﻿package|czardas\ credit\ benefits\ ﻿\ package|redeem\ czardas\ credit\ benefits\ scheme|claim\ czardas\ credit\ benefits\ package|czardas\ credit\ benefit\ package\ worth\ \$583|czardas\ credit\ benefit\ scheme\ worth\ \$583|czardas\ credit\ benefit\ for\ temporary\ workers|czardas\ credit\ benefits\ for\ temporary\ workers|czardas\ credit\ benefit\ scheme\ hybrid|czardas\ credit\ benefits\ package\ hybrid|czardas\ credit\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
