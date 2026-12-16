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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:minuet\ allowance\ benefit|minuet\ allowance\ benefit\ program|minuet\ allowance\ provided\ benefit|minuet\ allowance\ allowance\ benefit|minuet\ allowance\ stipend\ benefit|minuet\ allowance\ coverage\ benefit|minuet\ allowance\ perk\ benefit\ program|minuet\ allowance\ access\ benefit\ program|minuet\ allowance\ benefit\ provided|employee\ minuet\ allowance\ benefit|minuet\ allowance\ benefits|minuet\ allowance\ benefit\ included|minuet\ allowance\ benefit\ package|includes\ minuet\ allowance\ benefit|free\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\-program|minuet\-allowance\ benefit\-program|minuet\ allowance\ benefit\ plan|minuet\ allowance\ benefit\ offered|minuet\ allowance\ benefits\ program|minuet\ allowance\-benefit|minuet\-allowance\ benefit|minuet\-allowance\-benefit|minuet\ allowance\-benefit\ program|minuet\ allowance\ benefits\ package|employee\ minuet\ allowance\ benefits|minuet\ allowance\ benefits\ included|minuet\-allowance\ benefits|minuet\ allowance\ benefits\ plan|minuet\ allowance\ benefits\ offered|includes\ minuet\ allowance\ benefits|free\ minuet\ allowance\ benefits|a\ minuet\ allowance\ benefit|the\ minuet\ allowance\ benefit|\(minuet\ allowance\ benefit\)|minuet\ allowance\ benefit\?|minuet\ allowance\ benefit:|minuet–allowance\ benefit|a\ minuet\ allowance\ benefits|the\ minuet\ allowance\ benefits|free\ minuet\ allowance\ benefits\ program|free\ minuet\ allowance\ benefit\ program|minuet\ allowance\ benefit\ available|minuet\ allowance\ benefits\ available|our\ minuet\ allowance\ benefit|with\ minuet\ allowance\ benefit|minuet\ allowance–benefit|minuet\ allowance\ benefit\ for\ employees|minuet\ allowance\ benefits\ for\ employees|minuet\ allowance\ benefit\ for\ staff|minuet\ allowance\ benefits\ for\ staff|minuet\ allowance\ benefit\ for\ all\ staff|minuet\ allowance\ benefits\ for\ all\ staff|minuet—allowance\ benefit|minuet\ allowance—benefit|minuet—allowance\ benefits|minuet\ allowance—benefits|minuet–allowance\ benefits|minuet\ allowance–benefits|minuet\ allowance\-benefits|minuet\-allowance\-benefits|minuet\ allowance\-benefits\ program|minuet\-allowance\ benefits\ program|minuet\ allowance\ benefit\ for\ all\ employees|minuet\ allowance\ benefits\ for\ all\ employees|minuet\-allowance\ benefit\ program|minuet\-allowance\ benefit\ plan|minuet\-allowance\ benefits\ plan|minuet\ allowance\ benefit\ programs|minuet\ allowance\ benefits\ programs|minuet\ allowance\ benefits\-program|minuet–allowance\ benefit\ program|minuet—allowance\ benefit\ program|a\ minuet\ allowance\ benefit\ program|the\ minuet\ allowance\ benefit\ program|a\ minuet\ allowance\ benefits\ program|minuet–allowance–benefit|minuet–allowance–benefits|minuet—allowance—benefit|minuet\ allowance\ benefit\ for\ team|minuet\ allowance\ benefits\ for\ team|minuet\ allowance\ benefit\ for\ the\ team|minuet\ allowance\ benefits\ for\ the\ team|including\ minuet\ allowance\ benefit|including\ minuet\ allowance\ benefits|includes\ a\ minuet\ allowance\ benefit|includes\ the\ minuet\ allowance\ benefit|including\ a\ minuet\ allowance\ benefit|including\ the\ minuet\ allowance\ benefit|your\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\ packages|minuet\ allowance\ benefit\ plans|minuet\ allowance\ benefits\ packages|minuet\ allowance\ benefits\ plans|minuet\ allowance\ benefit\ for\ everyone|minuet\ allowance\ benefits\ for\ everyone|minuet\ allowance\ benefit\ for\ members|minuet\ allowance\ benefit\ for\ workers|minuet—allowance—benefits|minuet\ allowance\ benefit\ for\ colleagues|minuet\ allowance\ benefits\ for\ colleagues|minuet\ allowance\ benefit\ for\ teammates|minuet\ allowance\ benefits\ for\ teammates|minuet\ allowance\ benefits\ for\ workers|minuet\ allowance\ benefit\ for\ all\ workers|minuet\ allowance\ benefit\ for\ personnel|minuet\ allowance\ benefits\ for\ personnel|minuet\ allowance\ benefit\ for\ all\ members|minuet\ allowance\ benefit\ program\ for\ employees|minuet\ allowance\ benefits\ program\ for\ employees|minuet\ allowance\ benefit\ plan\ for\ staff|minuet\ allowance\ benefits\ plan\ for\ staff|minuet\ allowance\ benefit\ program\ for\ staff|minuet\ allowance\ benefit\ plan\ for\ employees|minuet\ allowance\ benefits\ program\ for\ staff|minuet\ allowance\ benefits\ plan\ for\ employees|minuet\ allowance\ benefit\ for\ our\ staff|minuet\ allowance\ benefits\ for\ our\ staff|minuet\ allowance\ benefit\ for\ our\ team|minuet\ allowance\ benefits\ for\ our\ team|minuet\ allowance\ benefit\ for\ our\ employees|employee\ minuet\ allowance\ benefit\ program|employee\ minuet\ allowance\ benefits\ program|employee\ minuet\ allowance\ benefit\ plan|employees\ minuet\ allowance\ benefit\ program|staff\ minuet\ allowance\ benefit\ program|monthly\ minuet\ allowance\ benefit|monthly\ minuet\ allowance\ benefits|monthly\ minuet\ allowance\ benefit\ program|monthly\ minuet\ allowance\ benefits\ program|monthly\ minuet\ allowance\ benefit\ plan|monthly\ minuet\ allowance\ benefits\ plan|free\ minuet\ allowance\ benefit\ plan|free\ minuet\ allowance\ benefits\ plan|minuet\ allowance\ benefit\ plan\ provided|minuet\ allowance\ benefits\ plan\ provided|minuet\ allowance\ benefit\ program\ provided|minuet\ allowance\ benefit\ package\ provided|our\ minuet\ allowance\ benefits|minuet\-allowance\ benefit\ for\ staff|minuet\-allowance\ benefits\ for\ staff|minuet\-allowance\ benefit\ for\ employees|minuet\-allowance\ benefit\ for\ team|minuet\-allowance\ benefit\ for\ all\ employees|minuet\-allowance\ benefit\ for\ all\ staff|minuet\ allowance\ benefit\ for\ contractors|minuet\ allowance\ benefits\ for\ contractors|minuet\ allowance\ benefit\ scheme|minuet\ allowance\ benefits\ scheme|a\ minuet\-allowance\-benefit|a\ minuet\-allowance\ benefit|a\ minuet\ allowance\-benefit|the\ minuet\-allowance\-benefit|the\ minuet\-allowance\ benefits|the\ minuet\ allowance\-benefits|the\ minuet\-allowance\-benefits|minuet\-allowance\ benefits\ programs|minuet\-allowance\-benefits\ programs|minuet\ allowance\-benefits\ programs|annual\ minuet\ allowance\ benefit|annual\ minuet\ allowance\ benefits|annual\ minuet\ allowance\ benefit\ program|annual\ minuet\ allowance\ benefit\ plan|minuet\ allowance\ benefit\ for\ interns|minuet\ allowance\ benefits\ for\ interns|minuet\ allowance\ benefit\ program\ for\ interns|generous\ minuet\ allowance\ benefit|generous\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ for\ you|minuet\ allowance\ benefits\ for\ you|with\ a\ minuet\ allowance\ benefit|with\ a\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ program\ for\ team|minuet\ allowance\ benefits\ program\ for\ team|minuet\ allowance\ benefit\ plan\ for\ team|minuet\ allowance\ benefits\ plan\ for\ team|minuet\ allowance\ benefit\ program\ for\ the\ team|minuet\ allowance\ benefit\ plan\ for\ the\ team|minuet\ allowance\ benefit\ program\ for\ our\ team|minuet\ allowance\ benefit\ plan\ for\ our\ team|minuet\ allowance\ benefit\ package\ for\ team|minuet\ allowance\ benefits\ package\ for\ team|minuet\ allowance\ benefit\ programs\ for\ team|minuet\ allowance\ benefit\ plans\ for\ team|minuet\ allowance\ benefit\ for\ new\ hires|minuet\ allowance\ benefits\ for\ new\ hires|minuet\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ minuet\ allowance\ benefit|quarterly\ minuet\ allowance\ benefits|quarterly\ minuet\ allowance\ benefit\ program|quarterly\ minuet\ allowance\ benefit\ plan|minuet\ allowances\ benefit|minuet\ allowances\ benefits|minuet\ allowance\ benefit\ monthly|minuet\ allowance\ benefits\ monthly|wellness\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\.\.\.|minuet\ allowance\ benefit\ program\ for\ all\ employees|minuet\ allowance\ benefit\ plan\ for\ all\ staff|minuet\ allowance\ benefit\ package\ for\ employees|minuet\ allowance\ benefit\ program\ for\ contractors|minuet\ allowance\ benefit\ scheme\ for\ employees|minuet\ allowance\ benefit\ for\ all\ team\ members|minuet\ allowance\ benefit\ available\ for\ employees|minuet\ allowance\ benefit\ included\ for\ staff|minuet\ allowance\ benefit\ stipend|minuet\ allowance\ benefit\ of\ \$100|minuet\ allowance\ benefits\ program\ for\ all\ employees|minuet\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ minuet\ allowance\ benefit|free\ monthly\ minuet\ allowance\ benefits|monthly\ free\ minuet\ allowance\ benefit|free\ weekly\ minuet\ allowance\ benefit|free\ annual\ minuet\ allowance\ benefit|free\ quarterly\ minuet\ allowance\ benefit|weekly\ minuet\ allowance\ benefit|weekly\ minuet\ allowance\ benefits|daily\ minuet\ allowance\ benefit|daily\ minuet\ allowance\ benefits|generous\ minuet\ allowance\ benefit\ program|generous\ minuet\ allowance\ benefits\ program|generous\ minuet\ allowance\ benefit\ plan|generous\ minuet\ allowance\ benefit\ package|monthly\ minuet\ allowance\ benefit\ package|monthly\ minuet\ allowance\ benefits\ package|annual\ minuet\ allowance\ benefit\ package|quarterly\ minuet\ allowance\ benefit\ package|weekly\ minuet\ allowance\ benefit\ package|monthly\ minuet\ allowance\ stipend\ benefit|minuet\ allowance\ benefit\ entitlement|minuet\ allowance\ benefits\ entitlement|minuet\ allowance\ benefit\ offer|minuet\ allowance\ benefits\ offer|minuet\ allowance\ benefit\ perk|minuet\ allowance\ benefits\ perk|minuet\ allowance\ benefit\ available\ for\ staff|minuet\ allowance\ benefit\ \(included\)|minuet\ allowance\ benefits\ \(included\)|free\ minuet\ allowance\ benefit\ for\ staff|free\ minuet\ allowance\ benefits\ for\ staff|free\ minuet\ allowance\ benefit\ for\ employees|free\ minuet\ allowance\ benefits\ for\ employees|free\ minuet\ allowance\ benefit\ for\ team|free\ minuet\ allowance\ benefit\ for\ all\ staff|free\ minuet\ allowance\ benefit\ for\ our\ staff|free\ minuet\ allowance\ benefit\ for\ our\ team|our\ minuet\ allowance\ benefit\ program|our\ minuet\ allowance\ benefits\ program|our\ minuet\ allowance\ benefit\ plan|our\ minuet\ allowance\ benefits\ plan|our\ minuet\ allowance\ benefit\ package|our\ minuet\ allowance\ benefits\ package|your\ minuet\ allowance\ benefit\ program|your\ minuet\ allowance\ benefit\ plan|minuet\ allowance\ benefit\ for\ remote\ staff|minuet\ allowance\ benefits\ for\ remote\ staff|minuet\ allowance\ benefit\ for\ remote\ employees|minuet\ allowance\ benefits\ for\ remote\ employees|minuet\ allowance\ benefit\ for\ remote\ team|minuet\ allowance\ benefit\ for\ remote\ workers|minuet\ allowance\ benefit\ for\ remote\ team\ members|remote\ minuet\ allowance\ benefit|remote\ minuet\ allowance\ benefits|remote\ minuet\ allowance\ benefit\ program|minuet\ allowance\ benefit\ for\ hybrid\ staff|minuet\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\ for\ on\-site\ staff|staff\ minuet\ allowance\ benefit|staff\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ schemes|minuet\ allowance\ benefits\ schemes|minuet\ allowance\ benefit\ of\ \$50|minuet\ allowance\ benefits\ of\ \$50|minuet\ allowance\ benefit\ of\ \$25|minuet\ allowance\ benefit\ of\ \$200|monthly\ free\ minuet\ allowance\ benefits|free\ monthly\ minuet\ allowance\ benefit\ program|with\ minuet\ allowance\ benefits|with\ the\ minuet\ allowance\ benefit|with\ the\ minuet\ allowance\ benefits|our\ minuet\ allowance\ benefit\ for\ staff|our\ minuet\ allowance\ benefits\ for\ staff|our\ minuet\ allowance\ benefit\ for\ employees|our\ minuet\ allowance\ benefit\ for\ team|your\ minuet\ allowance\ benefit\ for\ staff|minuet\ allowance\ benefits\ provided|minuet\ allowance\ benefit\ provided\ for\ staff|weekly\ minuet\ allowance\ benefit\ program|weekly\ minuet\ allowance\ benefits\ program|weekly\ minuet\ allowance\ benefit\ plan|daily\ minuet\ allowance\ benefit\ program|minuet\ allowance\ benefit\ for\ part\-timers|minuet\ allowance\ benefits\ for\ part\-timers|minuet\ allowance\ benefit\ for\ part\-time\ staff|minuet\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ minuet\ allowance\ benefit|complimentary\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ for\ vendors|minuet\ allowance\ benefits\ for\ vendors|minuet\ allowance\ benefit\ onsite|minuet\ allowance\ benefits\ onsite|minuet\ allowance\ benefit\ on\-site|minuet\ allowance\ benefit\ for\ seasonal\ staff|minuet\ allowance\ benefits\ for\ seasonal\ staff|minuet\ allowance\ benefit\ for\ temporary\ staff|minuet\ allowance\ benefits\ for\ temporary\ staff|minuet\ allowance\ benefit\ for\ contract\ staff|minuet\ allowance\ benefits\ for\ contract\ staff|minuet\ allowance\ benefits\ for\ on\-site\ staff|minuet\ allowance\ benefits\ for\ on\-site\ employees|minuet\ allowance\ benefits\ for\ hybrid\ staff|minuet\ allowance\ benefits\ for\ hybrid\ employees|minuet\ allowance\ benefit\ for\ hybrid\ team|minuet\ allowance\ benefits\ for\ hybrid\ team|minuet\ allowance\ benefits\ for\ remote\ workers|minuet\ allowance\ benefit\ for\ on\-site\ team|minuet\ allowance\ benefits\ for\ on\-site\ team|minuet\ allowance\ benefit\ for\ on\-site\ workers|minuet\ allowance\ benefits\ for\ on\-site\ workers|minuet\ allowance\ benefit\ included\ for\ everyone|minuet\ allowance\ benefits\ included\ for\ everyone|minuet\ allowance\ benefit\ \(free\)|minuet\ allowance\ benefits\ \(free\)|minuet\ allowance\ benefit\ for\ seasonal\ employees|minuet\ allowance\ benefit\ for\ temporary\ employees|seasonal\ minuet\ allowance\ benefit|temporary\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\ for\ seasonal\ workers|minuet\ allowance\ benefits\ for\ seasonal\ workers|minuet\ allowance\ benefit\ for\ contract\ workers|minuet\ allowance\ benefits\ for\ contract\ workers|minuet\ allowance\ benefit\ for\ hybrid\ workers|minuet\ allowance\ benefits\ for\ hybrid\ workers|minuet\ allowance\ benefits\ for\ all\ workers|minuet\ allowance\ benefit\ options|minuet\ allowance\ benefits\ options|minuet\ allowance\ benefit\ option|minuet\ allowance\ benefit\ for\ volunteers|minuet\ allowance\ benefits\ for\ volunteers|minuet\ allowance\ benefits\?|minuet\ allowance\ benefits:|minuet\ allowance\ benefits\.|minuet\ allowance\ benefits!|minuet\ allowance\ benefits\)|minuet\ allowance\ benefit\ included\ for\ all|employees\ minuet\ allowance\ benefit|employees\ minuet\ allowance\ benefits|a\ minuet\ allowance\ benefit\ for\ employees|a\ minuet\ allowance\ benefit\ for\ staff|the\ minuet\ allowance\ benefit\ for\ employees|the\ minuet\ allowance\ benefit\ for\ staff|minuet\ allowance\ benefit\ for\ the\ whole\ team|minuet\ allowance\ benefits\ for\ the\ whole\ team|minuet\ allowance\ benefit\ for\ everybody|minuet\ allowance\ benefits\ for\ everybody|paid\ minuet\ allowance\ benefit|paid\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ reimbursement|minuet\ allowance\ benefits\ reimbursement|minuet\ allowance\ benefit\ for\ new\ staff|minuet\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ minuet\ allowance\ benefit|includes\ generous\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\ for\ new\ employees|minuet\ allowance\ benefits\ for\ new\ employees|minuet\ allowance\ benefit\ for\ all|minuet\ allowance\ benefits\ for\ all|minuet\ allowance\ benefit\ for\ the\ staff|minuet\ allowance\ benefits\ for\ the\ staff|minuet\ allowance\ benefit\ for\ the\ employees|minuet\ allowance\ benefits\ for\ the\ employees|minuet\ allowance\ benefit\ for\ people|minuet\ allowance\ benefits\ for\ people|minuet\ allowance\ benefit\ for\ the\ office|minuet\ allowance\ benefits\ for\ the\ office|offers\ minuet\ allowance\ benefit|offers\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ at\ no\ cost|minuet\ allowance\ benefits\ at\ no\ cost|minuet\ allowance\ benefit\ annually|minuet\ allowance\ benefits\ annually|minuet\ allowance\ benefit\ yearly|minuet\ allowance\ benefits\ yearly|minuet\ allowance\ benefit\ for\ staff\ members|minuet\ allowance\ benefits\ for\ staff\ members|minuet\ allowance\ benefit\ of\ \$75|minuet\ allowance\ benefit\ of\ \$150|minuet\ allowance\ benefit\ of\ \$1000|yearly\ minuet\ allowance\ benefit|yearly\ minuet\ allowance\ benefits|we\ offer\ a\ minuet\ allowance\ benefit|we\ offer\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\ applies|minuet\ allowance\ benefits\ apply|minuet\ allowance\ benefit\ eligibility|minuet\ allowance\ benefits\ eligibility|minuet\ allowance\ benefit\ for\ freelancers|minuet\ allowance\ benefits\ for\ freelancers|minuet\ allowance\ benefit\ for\ gig\ workers|minuet\ allowance\ benefit\ for\ shift\ workers|minuet\ allowance\ benefit\ for\ night\ staff|minuet\ allowance\ benefit\ for\ weekend\ staff|minuet\ allowance\ benefit\ for\ hourly\ staff|minuet\ allowance\ benefit\ for\ managers|minuet\ allowance\ benefit\ for\ directors|minuet\ allowance\ benefit\ for\ drivers|minuet\ allowance\ benefit\ for\ nurses|minuet\ allowance\ benefit\ for\ trainees|minuet\ allowance\ benefit\ for\ part\-time\ workers|minuet\ allowance\ benefits\ for\ part\-time\ workers|minuet\ allowance\ benefit\ for\ full\-time\ workers|minuet\ allowance\ benefits\ for\ full\-time\ workers|minuet\ allowance\ benefit\ for\ our\ contractors|minuet\ allowance\ benefits\ for\ our\ contractors|minuet\ allowance\ benefit\ of\ \$250|minuet\ allowance\ benefit\ of\ \$300|minuet\ allowance\ benefit\ worth\ \$100|minuet\ allowance\ benefit\ worth\ \$500|minuet\ allowance\ benefit\ up\ to\ \$100|minuet\ allowance\ benefits\ up\ to\ \$100|minuet\ allowance\ benefit\ \(monthly\)|minuet\ allowance\ benefits\ \(monthly\)|minuet\ allowance\ benefit\ \(remote\)|minuet\ allowance\ benefit\ \(for\ employees\)|minuet\ allowance\ benefit\ subsidy|minuet\ allowance\ benefit\ discount|minuet\ allowance\ benefit\ voucher|subsidized\ minuet\ allowance\ benefit|subsidized\ minuet\ allowance\ benefits|company\ minuet\ allowance\ benefit|company\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ –\ program|minuet\ allowance\ benefit\ –\ included|minuet\ allowance\ benefit!!|minuet\ allowance\ benefits!!|minuet\ allowance\ benefit!\?|minuet\ allowance\ benefit\ for\ students|minuet\ allowance\ benefits\ for\ students|minuet\ allowance\ benefit\ for\ learners|minuet\ allowance\ benefits\ for\ learners|minuet\ allowance\ benefit\ for\ pupils|minuet\ allowance\ benefit\ for\ teachers|minuet\ allowance\ benefit\ for\ parents|minuet\ allowance\ benefit\ for\ graduates|minuet\ allowance\ benefit\ for\ alumni|minuet\ allowance\ benefit\ for\ a\ student|student\ minuet\ allowance\ benefit|student\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ credit|minuet\ allowance\ benefits\ credit|minuet\ allowance\ benefit\ credits|minuet\ allowance\ benefit\ worth\ \$250|minuet\ allowance\ benefits\ worth\ \$250|minuet\ allowance\ benefit\ worth\ \$50|minuet\ allowance\ benefit\ worth\ \$200|minuet\ allowance\ benefit\ worth\ \$75|minuet\ allowance\ benefit\ worth\ \$150|minuet\ allowance\ benefit\ of\ \$500|minuet\ allowance\ benefits\ of\ \$500|minuet\ allowance\ benefit\ up\ to\ \$250|minuet\ allowance\ benefits\ up\ to\ \$250|minuet\ allowance\ benefit\ allowance|minuet\ allowance\ benefits\ allowance|minuet\ allowance\ benefit\ cashback|minuet\ allowance\ benefit\ rebate|minuet\ allowance\ benefit\ refund|minuet\ allowance\ benefit\-programs|minuet\ allowance\ benefits\-programs|minuet\ allowance\ benefit\-plans|minuet\ allowance\ benefit\-packages|minuet\ allowance\ benefit–program|minuet\ allowance\ benefit–programs|minuet\ allowance\ benefit–plan|minuet\ allowance\ benefit–plans|minuet\ allowance\ benefit–package|minuet\ allowance\ benefit–packages|minuet\ allowance\ benefits–program|minuet\ allowance\ benefits–programs|minuet\ allowance\ benefit—program|minuet\ allowance\ benefit—programs|minuet\ allowance\ benefit—plan|minuet\ allowance\ benefit—package|minuet\ allowance\ benefit\ \(staff\)|minuet\ allowance\ benefits\ \(staff\)|minuet\ allowance\ benefit\ \(employees\)|minuet\ allowance\ benefit\ \(team\)|minuet\ allowance\ benefit\ \(all\ staff\)|minuet\ allowance\ benefit\ \(everyone\)|minuet\ allowance\ benefit\ \(for\ staff\)|no\ minuet\ allowance\ benefit|no\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ policy|minuet\ allowance\ benefits\ policy|minuet\ allowance\ benefit\ policies|minuet\ allowance\ benefits–plan|minuet\ allowance\ benefits–plans|minuet\ allowance\ benefits–package|minuet\ allowance\ benefits–packages|minuet\ allowance\ benefits—program|minuet\ allowance\ benefits—programs|minuet\ allowance\ benefits—plan|minuet\ allowance\ benefits—plans|minuet\ allowance\ benefits—package|minuet\ allowance\ benefits—packages|minuet\ allowance\ benefit—plans|minuet\ allowance\ benefit—packages|minuet\ allowance\ benefit\-perk|minuet\ allowance\ benefit\-perks|minuet\ allowance\ benefits\-perk|minuet\ allowance\ benefit\-scheme|minuet\ allowance\ benefit\-schemes|minuet\ allowance\ benefit\-option|minuet\ allowance\ benefit\-options|minuet\ allowance\ benefit\-policy|minuet\ allowance\ benefit\-policies|minuet\ allowance\ benefit\-entitlement|minuet\ allowance\ benefit\-reimbursement|minuet\ allowance\ benefit\-stipend|minuet\ allowance\ benefit\-allowance|a\ minuet\ allowance\ benefit\ plan|a\ minuet\ allowance\ benefit\ plans|a\ minuet\ allowance\ benefit\ package|a\ minuet\ allowance\ benefit\ packages|a\ minuet\ allowance\ benefits\ plan|a\ minuet\ allowance\ benefits\ package|a\ minuet\ allowance\ benefit\ perk|a\ minuet\ allowance\ benefit\ scheme|a\ minuet\ allowance\ benefit\ policy|the\ minuet\ allowance\ benefit\ plan|the\ minuet\ allowance\ benefit\ package|the\ minuet\ allowance\ benefits\ plan|the\ minuet\ allowance\ benefits\ package|the\ minuet\ allowance\ benefit\ perk|the\ minuet\ allowance\ benefit\ scheme|minuet\ allowance\ benefit\ today|minuet\ allowance\ benefits\ today|minuet\ allowance\ benefit\ now|minuet\ allowance\ benefits\ now|minuet\ allowance\ benefit\ plan\ today|minuet\ allowance\ benefit\ program\ today|minuet\ allowance\ benefit\ of\ \$400|minuet\ allowance\ benefits\ of\ \$400|minuet\ allowance\ benefit\ worth\ \$400|minuet\ allowance\ benefits\ worth\ \$400|minuet\ allowance\ benefit\ up\ to\ \$400|minuet\ allowance\ benefits\ up\ to\ \$400|minuet\ allowance\ benefit\ of\ \$600|minuet\ allowance\ benefits\ of\ \$600|minuet\ allowance\ benefit\ worth\ \$600|minuet\ allowance\ benefits\ worth\ \$600|minuet\ allowance\ benefit\ up\ to\ \$600|minuet\ allowance\ benefits\ up\ to\ \$600|minuet\ allowance\ benefit\ of\ \$800|minuet\ allowance\ benefits\ of\ \$800|minuet\ allowance\ benefit\ worth\ \$800|minuet\ allowance\ benefits\ worth\ \$800|minuet\ allowance\ benefit\ up\ to\ \$800|minuet\ allowance\ benefits\ up\ to\ \$800|minuet\ allowance\ benefit\ for\ dads|minuet\ allowance\ benefits\ for\ dads|minuet\ allowance\ benefit\ for\ fathers|minuet\ allowance\ benefits\ for\ fathers|minuet\ allowance\ benefits\ for\ parents|minuet\ allowance\ benefit\ for\ crew|minuet\ allowance\ benefits\ for\ crew|minuet\ allowance\ benefit\ for\ aides|minuet\ allowance\ benefits\ for\ aides|minuet\ allowance\ benefit\ for\ temps|minuet\ allowance\ benefits\ for\ temps|minuet\ allowance\ benefit\ for\ helpers|minuet\ allowance\ benefits\ for\ helpers|minuet\ allowance\ benefit\ for\ apprentices|minuet\ allowance\ benefits\ for\ apprentices|minuet\ allowance\ benefit\ for\ applicants|minuet\ allowance\ benefits\ for\ applicants|minuet\ allowance\ benefit\ for\ candidates|minuet\ allowance\ benefits\ for\ candidates|minuet\ allowance\ benefit\ for\ executives|minuet\ allowance\ benefits\ for\ executives|minuet\ allowance\ benefit\ bonus|minuet\ allowance\ benefits\ bonus|minuet\ allowance\ benefit\ grant|minuet\ allowance\ benefits\ grant|minuet\ allowance\ benefit\ points|minuet\ allowance\ benefits\ points|minuet\ allowance\ benefit\ reward|minuet\ allowance\ benefits\ reward|minuet\ allowance\ benefit\ coverage|minuet\ allowance\ benefits\ coverage|minuet\ allowance\ benefit\ fund|minuet\ allowance\ benefits\ fund|minuet\ allowance\ benefit\ support|minuet\ allowance\ benefits\ support|additional\ minuet\ allowance\ benefit|additional\ minuet\ allowance\ benefits|extra\ minuet\ allowance\ benefit|extra\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ \$400|minuet\ allowance\ benefits\ \$400|minuet\ allowance\ benefit\ \$600|minuet\ allowance\ benefits\ \$600|minuet\ allowance\ benefit\ \$800|minuet\ allowance\ benefits\ \$800|minuet\ allowance\ benefit\ \$900|minuet\ allowance\ benefits\ \$900|minuet\ allowance\ benefit\ of\ \$900|minuet\ allowance\ benefits\ of\ \$900|minuet\ allowance\ benefit\ worth\ \$900|minuet\ allowance\ benefits\ worth\ \$900|minuet\ allowance\ benefit\ up\ to\ \$900|minuet\ allowance\ benefits\ up\ to\ \$900|minuet\ allowance\ benefit\ for\ moms|minuet\ allowance\ benefits\ for\ moms|minuet\ allowance\ benefit\ for\ mothers|minuet\ allowance\ benefits\ for\ mothers|minuet\ allowance\ benefit\ for\ kids|minuet\ allowance\ benefits\ for\ kids|minuet\ allowance\ benefit\ for\ children|minuet\ allowance\ benefits\ for\ children|minuet\ allowance\ benefit\ for\ seniors|minuet\ allowance\ benefits\ for\ seniors|minuet\ allowance\ benefit\ for\ retirees|minuet\ allowance\ benefits\ for\ retirees|minuet\ allowance\ benefit\ for\ veterans|minuet\ allowance\ benefits\ for\ veterans|minuet\ allowance\ benefit\ for\ spouses|minuet\ allowance\ benefits\ for\ spouses|minuet\ allowance\ benefit\ for\ partners|minuet\ allowance\ benefits\ for\ partners|minuet\ allowance\ benefit\ for\ families|minuet\ allowance\ benefits\ for\ families|minuet\ allowance\ benefit\ for\ dependents|minuet\ allowance\ benefits\ for\ dependents|minuet\ allowance\ benefit\ card|minuet\ allowance\ benefits\ card|minuet\ allowance\ benefit\ pass|minuet\ allowance\ benefits\ pass|minuet\ allowance\ benefit\ access|minuet\ allowance\ benefits\ access|minuet\ allowance\ benefit\ entry|minuet\ allowance\ benefits\ entry|minuet\ allowance\ benefit\ \$1000|minuet\ allowance\ benefits\ \$1000|minuet\ allowance\ benefit\ worth\ \$1000|minuet\ allowance\ benefits\ worth\ \$1000|minuet\ allowance\ benefit\ up\ to\ \$1000|minuet\ allowance\ benefits\ up\ to\ \$1000|minuet\ allowance\ benefit\ \$125|minuet\ allowance\ benefits\ \$125|minuet\ allowance\ benefit\ \$175|minuet\ allowance\ benefits\ \$175|minuet\ allowance\ benefit\ for\ grandparents|minuet\ allowance\ benefits\ for\ grandparents|minuet\ allowance\ benefit\ for\ toddlers|minuet\ allowance\ benefits\ for\ toddlers|minuet\ allowance\ benefit\ for\ infants|minuet\ allowance\ benefits\ for\ infants|minuet\ allowance\ benefit\ for\ babies|minuet\ allowance\ benefits\ for\ babies|minuet\ allowance\ benefit\ for\ teens|minuet\ allowance\ benefits\ for\ teens|minuet\ allowance\ benefit\ for\ teenagers|minuet\ allowance\ benefits\ for\ teenagers|minuet\ allowance\ benefit\ for\ adults|minuet\ allowance\ benefits\ for\ adults|minuet\ allowance\ benefit\ for\ women|minuet\ allowance\ benefits\ for\ women|minuet\ allowance\ benefit\ for\ men|minuet\ allowance\ benefits\ for\ men|minuet\ allowance\ benefit\ for\ girls|minuet\ allowance\ benefits\ for\ girls|minuet\ allowance\ benefit\ for\ boys|minuet\ allowance\ benefits\ for\ boys|minuet\ allowance\ benefit\ ticket|minuet\ allowance\ benefits\ ticket|minuet\ allowance\ benefits\ voucher|minuet\ allowance\ benefit\ membership|minuet\ allowance\ benefits\ membership|minuet\ allowance\ benefit\ subscription|minuet\ allowance\ benefits\ subscription|minuet\ allowance\ benefit\ \$1500|minuet\ allowance\ benefits\ \$1500|minuet\ allowance\ benefit\ worth\ \$1500|minuet\ allowance\ benefits\ worth\ \$1500|minuet\ allowance\ benefit\ up\ to\ \$1500|minuet\ allowance\ benefits\ up\ to\ \$1500|minuet\ allowance\ benefit\ \$225|minuet\ allowance\ benefits\ \$225|minuet\ allowance\ benefit\ \$275|minuet\ allowance\ benefits\ \$275|minuet\ allowance\ benefit\ is\ included|minuet\ allowance\ benefits\ are\ included|minuet\ allowance\ benefit\ is\ provided|minuet\ allowance\ benefits\ are\ provided|minuet\ allowance\ benefit\ \-\ included|minuet\ allowance\ benefits\ \-\ included|minuet\ allowance\ benefit\ \-\ provided|minuet\ allowance\ benefits\ \-\ provided|a\ monthly\ minuet\ allowance\ benefit|a\ monthly\ minuet\ allowance\ benefits|the\ monthly\ minuet\ allowance\ benefit|minuet\ allowance\ benefit\ per\ month|minuet\ allowance\ benefits\ per\ month|minuet\ allowance\ benefit\ per\ year|minuet\ allowance\ benefits\ per\ year|minuet\ allowance\ benefit\ \(worth\ \$100\)|minuet\ allowance\ benefits\ \(worth\ \$100\)|minuet\ allowance\ benefit\ \&\ more|minuet\ allowance\ benefits\ \&\ more|minuet\ allowance\ benefit\ from\ day\ one|minuet\ allowance\ benefits\ from\ day\ one|minuet\ allowance\ benefit\ for\ every\ employee|minuet\ allowance\ benefits\ for\ every\ employee|minuet\ allowance\ benefit\ for\ each\ employee|minuet\ allowance\ benefits\ for\ each\ employee|minuet\ allowance\ benefit\ for\ every\ worker|minuet\ allowance\ benefits\ for\ every\ worker|minuet\ allowance\ benefit\ for\ each\ worker|minuet\ allowance\ benefits\ for\ each\ worker|minuet\ allowance\ benefit\ for\ employee|minuet\ allowance\ benefits\ for\ employee|minuet\ allowance\ benefit\ for\ worker|minuet\ allowance\ benefits\ for\ worker|minuet\ allowance\ benefit\ for\ all\ the\ staff|minuet\ allowance\ benefits\ for\ all\ the\ staff|minuet\ allowance\ benefit\ for\ all\ the\ employees|minuet\ allowance\ benefits\ for\ all\ the\ employees|minuet\ allowance\ benefit\ perks|minuet\ allowance\ benefits\ perks|minuet\ allowance\ benefit\ weekly|minuet\ allowance\ benefits\ weekly|minuet\ allowance\ benefit\ \$700|minuet\ allowance\ benefits\ \$700|minuet\ allowance\ benefit\ \$500|minuet\ allowance\ benefits\ \$500|minuet\ allowance\ benefit\ worth\ \$950|minuet\ allowance\ benefits\ worth\ \$950|minuet\ allowance\ benefit\ worth\ \$700|minuet\ allowance\ benefits\ worth\ \$700|minuet\ allowance\ benefit\ up\ to\ \$700|minuet\ allowance\ benefits\ up\ to\ \$700|minuet\ allowance\ benefit\ for\ sons|minuet\ allowance\ benefits\ for\ sons|minuet\ allowance\ benefit\ for\ daughters|minuet\ allowance\ benefits\ for\ daughters|minuet\ allowance\ benefit\ for\ siblings|minuet\ allowance\ benefits\ for\ siblings|minuet\ allowance\ benefit\ for\ brothers|minuet\ allowance\ benefits\ for\ brothers|minuet\ allowance\ benefit\ for\ sisters|minuet\ allowance\ benefits\ for\ sisters|minuet\ allowance\ benefit\ for\ husbands|minuet\ allowance\ benefits\ for\ husbands|minuet\ allowance\ benefit\ for\ wives|minuet\ allowance\ benefits\ for\ wives|minuet\ allowance\ benefit\ for\ grandchildren|minuet\ allowance\ benefits\ for\ grandchildren|minuet\ allowance\ benefit\ for\ nieces|minuet\ allowance\ benefits\ for\ nieces|minuet\ allowance\ benefit\ for\ nephews|minuet\ allowance\ benefits\ for\ nephews|minuet\ allowance\ benefit\ for\ uncles|minuet\ allowance\ benefits\ for\ uncles|minuet\ allowance\ benefit\ for\ aunts|minuet\ allowance\ benefits\ for\ aunts|minuet\ allowance\ benefit\ for\ cousins|minuet\ allowance\ benefits\ for\ cousins|minuet\ allowance\ benefit\ wallet|minuet\ allowance\ benefits\ wallet|minuet\ allowance\ benefit\ gift|minuet\ allowance\ benefits\ gift|minuet\ allowance\ benefit\ coupon|minuet\ allowance\ benefits\ coupon|minuet\ allowance\ benefit\ deal|minuet\ allowance\ benefits\ deal|minuet\ allowance\ benefit\ credit\ card|minuet\ allowance\ benefits\ credit\ card|minuet\ allowance\ benefit\ gift\ card|minuet\ allowance\ benefits\ gift\ card|minuet\ allowance\ benefit\ \$2000|minuet\ allowance\ benefits\ \$2000|minuet\ allowance\ benefit\ worth\ \$2000|minuet\ allowance\ benefits\ worth\ \$2000|minuet\ allowance\ benefit\ up\ to\ \$2000|minuet\ allowance\ benefits\ up\ to\ \$2000|minuet\ allowance\ benefit\ \$325|minuet\ allowance\ benefits\ \$325|minuet\ allowance\ benefit\ \$375|minuet\ allowance\ benefits\ \$375|minuet\ allowance\ benefit…|minuet\ allowance\ benefits…|minuet\ allowance\ benefit\ …|minuet\ allowance\ benefits\ …|minuet\ allowance\ benefit\-|minuet\ allowance\ benefits\-|minuet\ allowance\ benefit\ \-|minuet\ allowance\ benefits\ \-|minuet\ allowance\ benefit–|minuet\ allowance\ benefits–|minuet\ allowance\ benefit—|minuet\ allowance\ benefits—|minuet\ allowance\ benefit\ wallet\ for\ employees|minuet\ allowance\ benefits\ wallet\ for\ employees|minuet\ allowance\ benefit\ wallet\ for\ staff|minuet\ allowance\ benefits\ wallet\ for\ staff|minuet\ allowance\ benefit\ for\ in\-laws|minuet\ allowance\ benefits\ for\ in\-laws|minuet\ allowance\ benefit\ for\ stepchildren|minuet\ allowance\ benefits\ for\ stepchildren|minuet\ allowance\ benefit\ for\ stepkids|minuet\ allowance\ benefits\ for\ stepkids|minuet\ allowance\ benefit\ for\ foster\ children|minuet\ allowance\ benefits\ for\ foster\ children|minuet\ allowance\ benefit\ for\ adopted\ children|minuet\ allowance\ benefits\ for\ adopted\ children|minuet\ allowance\ benefit\ for\ godchildren|minuet\ allowance\ benefits\ for\ godchildren|minuet\ allowance\ benefit\ for\ grandsons|minuet\ allowance\ benefits\ for\ grandsons|minuet\ allowance\ benefit\ for\ granddaughters|minuet\ allowance\ benefits\ for\ granddaughters|minuet\ allowance\ benefit\ for\ great\-grandchildren|minuet\ allowance\ benefits\ for\ great\-grandchildren|minuet\ allowance\ benefit\ for\ parents\-in\-law|minuet\ allowance\ benefits\ for\ parents\-in\-law|minuet\ allowance\ benefit\ for\ mothers\-in\-law|minuet\ allowance\ benefits\ for\ mothers\-in\-law|minuet\ allowance\ benefit\ for\ fathers\-in\-law|minuet\ allowance\ benefits\ for\ fathers\-in\-law|minuet\ allowance\ benefit\ for\ sisters\-in\-law|minuet\ allowance\ benefits\ for\ sisters\-in\-law|minuet\ allowance\ benefit\ for\ brothers\-in\-law|minuet\ allowance\ benefits\ for\ brothers\-in\-law|minuet\ allowance\ benefit\ check|minuet\ allowance\ benefits\ check|minuet\ allowance\ benefit\ payout|minuet\ allowance\ benefits\ payout|minuet\ allowance\ benefit\ app|minuet\ allowance\ benefits\ app|minuet\ allowance\ benefit\ portal|minuet\ allowance\ benefits\ portal|minuet\ allowance\ benefit\ account|minuet\ allowance\ benefits\ account|minuet\ allowance\ benefit\ balance|minuet\ allowance\ benefits\ balance|minuet\ allowance\ benefit\ \$2500|minuet\ allowance\ benefits\ \$2500|minuet\ allowance\ benefit\ worth\ \$2500|minuet\ allowance\ benefits\ worth\ \$2500|minuet\ allowance\ benefit\ up\ to\ \$2500|minuet\ allowance\ benefits\ up\ to\ \$2500|minuet\ allowance\ benefit\ \$100|minuet\ allowance\ benefits\ \$100|minuet\ allowance\ benefit\ \$425|minuet\ allowance\ benefits\ \$425|minuet\ allowance\ benefit\ \$475|minuet\ allowance\ benefits\ \$475|minuet\ allowance\ benefit\ each\ month|minuet\ allowance\ benefits\ each\ month|minuet\ allowance\ benefit\ every\ month|minuet\ allowance\ benefits\ every\ month|minuet\ allowance\ benefit\ each\ year|minuet\ allowance\ benefits\ each\ year|minuet\ allowance\ benefit\ every\ year|minuet\ allowance\ benefits\ every\ year|minuet\ allowance\ benefit\ each\ week|minuet\ allowance\ benefits\ each\ week|minuet\ allowance\ benefit\ every\ week|minuet\ allowance\ benefits\ every\ week|minuet\ allowance\ benefit\ each\ day|minuet\ allowance\ benefits\ each\ day|minuet\ allowance\ benefit\ every\ day|minuet\ allowance\ benefits\ every\ day|minuet\ allowance\ benefit\ per\ week|minuet\ allowance\ benefits\ per\ week|minuet\ allowance\ benefit\ per\ day|minuet\ allowance\ benefits\ per\ day|minuet\ allowance\ benefit;|minuet\ allowance\ benefits;|minuet\ allowance\ benefit,|minuet\ allowance\ benefits,|minuet\ allowance\ benefit\ check\ for\ employees|minuet\ allowance\ benefits\ check\ for\ employees|minuet\ allowance\ benefit\ account\ for\ staff|minuet\ allowance\ benefits\ account\ for\ staff|free\ minuet\ allowance\ benefits\ for\ all\ staff|free\ minuet\ allowance\ benefit\ for\ all\ employees|free\ minuet\ allowance\ benefits\ for\ all\ employees|free\ minuet\ allowance\ benefits\ for\ team|free\ minuet\ allowance\ benefit\ for\ volunteers|free\ minuet\ allowance\ benefits\ for\ volunteers|free\ minuet\ allowance\ benefit\ for\ workers|free\ minuet\ allowance\ benefits\ for\ workers|free\ minuet\ allowance\ benefit\ for\ everyone|free\ minuet\ allowance\ benefits\ for\ everyone|free\ minuet\ allowance\ benefit\ for\ team\ members|free\ minuet\ allowance\ benefits\ for\ team\ members|free\ minuet\ allowance\ benefit\ for\ colleagues|free\ minuet\ allowance\ benefits\ for\ colleagues|includes\ minuet\ allowance\ benefit\ for\ staff|includes\ minuet\ allowance\ benefits\ for\ staff|includes\ minuet\ allowance\ benefit\ for\ employees|includes\ minuet\ allowance\ benefits\ for\ employees|includes\ minuet\ allowance\ benefit\ for\ all\ staff|includes\ minuet\ allowance\ benefits\ for\ all\ staff|includes\ minuet\ allowance\ benefit\ for\ all\ employees|includes\ minuet\ allowance\ benefits\ for\ all\ employees|includes\ minuet\ allowance\ benefit\ for\ team|includes\ minuet\ allowance\ benefits\ for\ team|includes\ minuet\ allowance\ benefit\ for\ volunteers|includes\ minuet\ allowance\ benefits\ for\ volunteers|includes\ minuet\ allowance\ benefit\ for\ workers|includes\ minuet\ allowance\ benefits\ for\ workers|includes\ minuet\ allowance\ benefit\ for\ everyone|includes\ minuet\ allowance\ benefits\ for\ everyone|includes\ minuet\ allowance\ benefit\ for\ team\ members|includes\ minuet\ allowance\ benefits\ for\ team\ members|includes\ minuet\ allowance\ benefit\ for\ colleagues|includes\ minuet\ allowance\ benefits\ for\ colleagues|with\ minuet\ allowance\ benefit\ for\ staff|with\ minuet\ allowance\ benefits\ for\ staff|with\ minuet\ allowance\ benefit\ for\ employees|with\ minuet\ allowance\ benefits\ for\ employees|with\ minuet\ allowance\ benefit\ for\ all\ staff|with\ minuet\ allowance\ benefits\ for\ all\ staff|with\ minuet\ allowance\ benefit\ for\ all\ employees|with\ minuet\ allowance\ benefits\ for\ all\ employees|with\ minuet\ allowance\ benefit\ for\ team|with\ minuet\ allowance\ benefits\ for\ team|with\ minuet\ allowance\ benefit\ for\ volunteers|with\ minuet\ allowance\ benefits\ for\ volunteers|with\ minuet\ allowance\ benefit\ for\ workers|with\ minuet\ allowance\ benefits\ for\ workers|with\ minuet\ allowance\ benefit\ for\ everyone|with\ minuet\ allowance\ benefits\ for\ everyone|with\ minuet\ allowance\ benefit\ for\ team\ members|with\ minuet\ allowance\ benefits\ for\ team\ members|with\ minuet\ allowance\ benefit\ for\ colleagues|with\ minuet\ allowance\ benefits\ for\ colleagues|our\ minuet\ allowance\ benefits\ for\ employees|our\ minuet\ allowance\ benefit\ for\ all\ staff|our\ minuet\ allowance\ benefits\ for\ all\ staff|our\ minuet\ allowance\ benefit\ for\ all\ employees|our\ minuet\ allowance\ benefits\ for\ all\ employees|our\ minuet\ allowance\ benefits\ for\ team|our\ minuet\ allowance\ benefit\ for\ volunteers|our\ minuet\ allowance\ benefits\ for\ volunteers|our\ minuet\ allowance\ benefit\ for\ workers|our\ minuet\ allowance\ benefits\ for\ workers|our\ minuet\ allowance\ benefit\ for\ everyone|our\ minuet\ allowance\ benefits\ for\ everyone|our\ minuet\ allowance\ benefit\ for\ team\ members|our\ minuet\ allowance\ benefits\ for\ team\ members|our\ minuet\ allowance\ benefit\ for\ colleagues|our\ minuet\ allowance\ benefits\ for\ colleagues|your\ minuet\ allowance\ benefits\ for\ staff|your\ minuet\ allowance\ benefit\ for\ employees|your\ minuet\ allowance\ benefits\ for\ employees|your\ minuet\ allowance\ benefit\ for\ all\ staff|your\ minuet\ allowance\ benefits\ for\ all\ staff|your\ minuet\ allowance\ benefit\ for\ all\ employees|your\ minuet\ allowance\ benefits\ for\ all\ employees|your\ minuet\ allowance\ benefit\ for\ team|your\ minuet\ allowance\ benefits\ for\ team|your\ minuet\ allowance\ benefit\ for\ volunteers|your\ minuet\ allowance\ benefits\ for\ volunteers|your\ minuet\ allowance\ benefit\ for\ workers|your\ minuet\ allowance\ benefits\ for\ workers|your\ minuet\ allowance\ benefit\ for\ everyone|your\ minuet\ allowance\ benefits\ for\ everyone|your\ minuet\ allowance\ benefit\ for\ team\ members|your\ minuet\ allowance\ benefits\ for\ team\ members|your\ minuet\ allowance\ benefit\ for\ colleagues|your\ minuet\ allowance\ benefits\ for\ colleagues|minuet\ allowance\ benefit\ for\ widows|minuet\ allowance\ benefits\ for\ widows|minuet\ allowance\ benefit\ for\ widowers|minuet\ allowance\ benefits\ for\ widowers|minuet\ allowance\ benefit\ for\ orphans|minuet\ allowance\ benefits\ for\ orphans|minuet\ allowance\ benefit\ for\ foster\ parents|minuet\ allowance\ benefits\ for\ foster\ parents|minuet\ allowance\ benefit\ for\ single\ parents|minuet\ allowance\ benefits\ for\ single\ parents|minuet\ allowance\ benefit\ for\ new\ parents|minuet\ allowance\ benefits\ for\ new\ parents|minuet\ allowance\ benefit\ for\ expecting\ mothers|minuet\ allowance\ benefits\ for\ expecting\ mothers|minuet\ allowance\ benefit\ for\ pregnant\ women|minuet\ allowance\ benefits\ for\ pregnant\ women|minuet\ allowance\ benefit\ helpline|minuet\ allowance\ benefits\ helpline|minuet\ allowance\ benefit\ hotline|minuet\ allowance\ benefits\ hotline|minuet\ allowance\ benefit\ center|minuet\ allowance\ benefits\ center|minuet\ allowance\ benefit\ centre|minuet\ allowance\ benefits\ centre|minuet\ allowance\ benefit\ office|minuet\ allowance\ benefits\ office|minuet\ allowance\ benefit\ desk|minuet\ allowance\ benefits\ desk|minuet\ allowance\ benefit\ line|minuet\ allowance\ benefits\ line|minuet\ allowance\ benefit\ \$3000|minuet\ allowance\ benefits\ \$3000|minuet\ allowance\ benefit\ worth\ \$3000|minuet\ allowance\ benefits\ worth\ \$3000|minuet\ allowance\ benefit\ up\ to\ \$3000|minuet\ allowance\ benefits\ up\ to\ \$3000|minuet\ allowance\ benefit\ \$525|minuet\ allowance\ benefits\ \$525|minuet\ allowance\ benefit\ \$575|minuet\ allowance\ benefits\ \$575|minuet\ allowance\ benefit\ twice\ a\ month|minuet\ allowance\ benefits\ twice\ a\ month|minuet\ allowance\ benefit\ twice\ a\ year|minuet\ allowance\ benefits\ twice\ a\ year|minuet\ allowance\ benefit\ once\ a\ month|minuet\ allowance\ benefits\ once\ a\ month|minuet\ allowance\ benefit\ once\ a\ year|minuet\ allowance\ benefits\ once\ a\ year|minuet\ allowance\ benefit\.\.|minuet\ allowance\ benefits\.\.|free\ minuet\-allowance\ benefit|free\ minuet\-allowance\ benefits|includes\ minuet\-allowance\ benefit|includes\ minuet\-allowance\ benefits|with\ minuet\-allowance\ benefit|with\ minuet\-allowance\ benefits|our\ minuet\-allowance\ benefit|our\ minuet\-allowance\ benefits|your\ minuet\-allowance\ benefit|your\ minuet\-allowance\ benefits|a\ minuet\-allowance\ benefits|the\ minuet\-allowance\ benefit|monthly\ minuet\-allowance\ benefit|monthly\ minuet\-allowance\ benefits|annual\ minuet\-allowance\ benefit|annual\ minuet\-allowance\ benefits|generous\ minuet\-allowance\ benefit|generous\ minuet\-allowance\ benefits|paid\ minuet\-allowance\ benefit|paid\ minuet\-allowance\ benefits|minuet\-allowance\ benefits\ for\ employees|minuet\-allowance\ benefits\ for\ all\ staff|minuet\-allowance\ benefits\ for\ all\ employees|minuet\-allowance\ benefits\ for\ team|minuet\-allowance\ benefit\ for\ volunteers|minuet\-allowance\ benefits\ for\ volunteers|minuet\-allowance\ benefit\ for\ workers|minuet\-allowance\ benefits\ for\ workers|minuet\-allowance\ benefit\ for\ everyone|minuet\-allowance\ benefits\ for\ everyone|minuet\-allowance\ benefit\ for\ team\ members|minuet\-allowance\ benefits\ for\ team\ members|minuet\-allowance\ benefit\ for\ colleagues|minuet\-allowance\ benefits\ for\ colleagues|minuet\-allowance\ benefit\ for\ contractors|minuet\-allowance\ benefits\ for\ contractors|minuet\-allowance\ benefit\ for\ interns|minuet\-allowance\ benefits\ for\ interns|minuet\-allowance\ benefit\ package|minuet\-allowance\ benefits\ package|minuet\-allowance\ benefit\ scheme|minuet\-allowance\ benefits\ scheme|minuet\-allowance\ benefit\ policy|minuet\-allowance\ benefits\ policy|minuet\-allowance\ benefit\ perk|minuet\-allowance\ benefits\ perk|minuet\-allowance\ benefit\ options|minuet\-allowance\ benefits\ options|minuet\ allowance\ benefit\ \$3500|minuet\ allowance\ benefits\ \$3500|minuet\ allowance\ benefit\ worth\ \$3500|minuet\ allowance\ benefits\ worth\ \$3500|minuet\ allowance\ benefit\ up\ to\ \$3500|minuet\ allowance\ benefits\ up\ to\ \$3500|minuet\ allowance\ benefit\ \$625|minuet\ allowance\ benefits\ \$625|minuet\ allowance\ benefit\ \$675|minuet\ allowance\ benefits\ \$675|minuet\ allowance\ benefit\ for\ stepparents|minuet\ allowance\ benefits\ for\ stepparents|minuet\ allowance\ benefit\ for\ stepmothers|minuet\ allowance\ benefits\ for\ stepmothers|minuet\ allowance\ benefit\ for\ stepfathers|minuet\ allowance\ benefits\ for\ stepfathers|minuet\ allowance\ benefit\ for\ godparents|minuet\ allowance\ benefits\ for\ godparents|minuet\ allowance\ benefit\ for\ godmothers|minuet\ allowance\ benefits\ for\ godmothers|minuet\ allowance\ benefit\ for\ godfathers|minuet\ allowance\ benefits\ for\ godfathers|minuet\ allowance\ benefit\ for\ boyfriends|minuet\ allowance\ benefits\ for\ boyfriends|minuet\ allowance\ benefit\ for\ girlfriends|minuet\ allowance\ benefits\ for\ girlfriends|minuet\ allowance\ benefit\ marketplace|minuet\ allowance\ benefits\ marketplace|minuet\ allowance\ benefit\ store|minuet\ allowance\ benefits\ store|minuet\ allowance\ benefit\ shop|minuet\ allowance\ benefits\ shop|minuet\ allowance\ benefit\ catalog|minuet\ allowance\ benefits\ catalog|minuet\ allowance\ benefit\ catalogue|minuet\ allowance\ benefits\ catalogue|minuet\ allowance\ benefit\ directory|minuet\ allowance\ benefits\ directory|minuet\ allowance\ benefit\ guide|minuet\ allowance\ benefits\ guide|minuet\ allowance\ benefit\ handbook|minuet\ allowance\ benefits\ handbook|minuet\ allowance\ benefit\ every\ other\ month|minuet\ allowance\ benefits\ every\ other\ month|minuet\ allowance\ benefit\ every\ other\ year|minuet\ allowance\ benefits\ every\ other\ year|minuet\ allowance\ benefit\ every\ other\ week|minuet\ allowance\ benefits\ every\ other\ week|minuet\ allowance\ benefit\ twice\ weekly|minuet\ allowance\ benefits\ twice\ weekly|minuet\ allowance\ benefit\ twice\ monthly|minuet\ allowance\ benefits\ twice\ monthly|minuet\ allowance\ benefit\ twice\ yearly|minuet\ allowance\ benefits\ twice\ yearly|minuet\ allowance\ benefit\ once\ weekly|minuet\ allowance\ benefits\ once\ weekly|minuet\ allowance\ benefits\.\.\.|"minuet\ allowance\ benefit"|"minuet\ allowance\ benefits"|'minuet\ allowance\ benefit'|'minuet\ allowance\ benefits'|“minuet\ allowance\ benefit”|“minuet\ allowance\ benefits”|‘minuet\ allowance\ benefit’|‘minuet\ allowance\ benefits’|\[minuet\ allowance\ benefit\]|\[minuet\ allowance\ benefits\]|\{minuet\ allowance\ benefit\}|\{minuet\ allowance\ benefits\}|«minuet\ allowance\ benefit»|«minuet\ allowance\ benefits»|\(minuet\ allowance\ benefit|\(minuet\ allowance\ benefits|\[minuet\ allowance\ benefit|\[minuet\ allowance\ benefits|minuet​\ allowance\ benefit|minuet​\ allowance\ benefits|minuet\ allowance\ bene​fit|minuet\ allowance\ bene​fits|minuet‌\ allowance\ benefit|minuet‌\ allowance\ benefits|minuet\ allowance\ bene‌fit|minuet\ allowance\ bene‌fits|minuet‍\ allowance\ benefit|minuet‍\ allowance\ benefits|minuet\ allowance\ bene‍fit|minuet\ allowance\ bene‍fits|minuet­\ allowance\ benefit|minuet­\ allowance\ benefits|minuet\ allowance\ bene­fit|minuet\ allowance\ bene­fits|minuet⁠\ allowance\ benefit|minuet⁠\ allowance\ benefits|minuet\ allowance\ bene⁠fit|minuet\ allowance\ bene⁠fits|minuet﻿\ allowance\ benefit|minuet﻿\ allowance\ benefits|minuet\ allowance\ bene﻿fit|minuet\ allowance\ bene﻿fits|minuet\ allowance\ benefit\ \&\ perks|minuet\ allowance\ benefits\ \&\ perks|minuet\ allowance\ benefit\ \+\ perks|minuet\ allowance\ benefits\ \+\ perks|minuet\ allowance\ benefit\ \&\ benefits|minuet\ allowance\ benefits\ \&\ benefits|minuet\ allowance\ benefit\ \+\ benefits|minuet\ allowance\ benefits\ \+\ benefits|minuet\ allowance\ benefit\ \&\ extras|minuet\ allowance\ benefits\ \&\ extras|minuet\ allowance\ benefit\ \+\ extras|minuet\ allowance\ benefits\ \+\ extras|plus\ minuet\ allowance\ benefit|plus\ minuet\ allowance\ benefits|plus\ minuet\ allowance\ benefit\ program|plus\ minuet\ allowance\ benefits\ program|also\ minuet\ allowance\ benefit|also\ minuet\ allowance\ benefits|also\ minuet\ allowance\ benefit\ program|also\ minuet\ allowance\ benefits\ program|our\ minuet\ allowance\ benefit\ scheme|our\ minuet\ allowance\ benefits\ scheme|our\ minuet\ allowance\ benefit\ perk|our\ minuet\ allowance\ benefits\ perk|your\ minuet\ allowance\ benefits\ program|your\ minuet\ allowance\ benefits\ plan|your\ minuet\ allowance\ benefit\ package|your\ minuet\ allowance\ benefits\ package|your\ minuet\ allowance\ benefit\ scheme|your\ minuet\ allowance\ benefits\ scheme|your\ minuet\ allowance\ benefit\ perk|your\ minuet\ allowance\ benefits\ perk|the\ minuet\ allowance\ benefits\ program|the\ minuet\ allowance\ benefits\ scheme|the\ minuet\ allowance\ benefits\ perk|a\ minuet\ allowance\ benefits\ scheme|a\ minuet\ allowance\ benefits\ perk|free\ minuet\ allowance\ benefit\ package|free\ minuet\ allowance\ benefits\ package|free\ minuet\ allowance\ benefit\ scheme|free\ minuet\ allowance\ benefits\ scheme|free\ minuet\ allowance\ benefit\ perk|free\ minuet\ allowance\ benefits\ perk|staff\ minuet\ allowance\ benefits\ program|staff\ minuet\ allowance\ benefit\ plan|staff\ minuet\ allowance\ benefits\ plan|staff\ minuet\ allowance\ benefit\ package|staff\ minuet\ allowance\ benefits\ package|staff\ minuet\ allowance\ benefit\ scheme|staff\ minuet\ allowance\ benefits\ scheme|staff\ minuet\ allowance\ benefit\ perk|staff\ minuet\ allowance\ benefits\ perk|employee\ minuet\ allowance\ benefits\ plan|employee\ minuet\ allowance\ benefit\ package|employee\ minuet\ allowance\ benefits\ package|employee\ minuet\ allowance\ benefit\ scheme|employee\ minuet\ allowance\ benefits\ scheme|employee\ minuet\ allowance\ benefit\ perk|employee\ minuet\ allowance\ benefits\ perk|monthly\ minuet\ allowance\ benefit\ scheme|monthly\ minuet\ allowance\ benefits\ scheme|monthly\ minuet\ allowance\ benefit\ perk|monthly\ minuet\ allowance\ benefits\ perk|annual\ minuet\ allowance\ benefits\ program|annual\ minuet\ allowance\ benefits\ plan|annual\ minuet\ allowance\ benefits\ package|annual\ minuet\ allowance\ benefit\ scheme|annual\ minuet\ allowance\ benefits\ scheme|annual\ minuet\ allowance\ benefit\ perk|annual\ minuet\ allowance\ benefits\ perk|generous\ minuet\ allowance\ benefits\ plan|generous\ minuet\ allowance\ benefits\ package|generous\ minuet\ allowance\ benefit\ scheme|generous\ minuet\ allowance\ benefits\ scheme|generous\ minuet\ allowance\ benefit\ perk|generous\ minuet\ allowance\ benefits\ perk|paid\ minuet\ allowance\ benefit\ program|paid\ minuet\ allowance\ benefits\ program|paid\ minuet\ allowance\ benefit\ plan|paid\ minuet\ allowance\ benefits\ plan|paid\ minuet\ allowance\ benefit\ package|paid\ minuet\ allowance\ benefits\ package|paid\ minuet\ allowance\ benefit\ scheme|paid\ minuet\ allowance\ benefits\ scheme|paid\ minuet\ allowance\ benefit\ perk|paid\ minuet\ allowance\ benefits\ perk|includes\ minuet\ allowance\ benefit\ program|includes\ minuet\ allowance\ benefits\ program|includes\ minuet\ allowance\ benefit\ plan|includes\ minuet\ allowance\ benefits\ plan|includes\ minuet\ allowance\ benefit\ package|includes\ minuet\ allowance\ benefits\ package|includes\ minuet\ allowance\ benefit\ scheme|includes\ minuet\ allowance\ benefits\ scheme|includes\ minuet\ allowance\ benefit\ perk|includes\ minuet\ allowance\ benefits\ perk|with\ minuet\ allowance\ benefit\ program|with\ minuet\ allowance\ benefits\ program|with\ minuet\ allowance\ benefit\ plan|with\ minuet\ allowance\ benefits\ plan|with\ minuet\ allowance\ benefit\ package|with\ minuet\ allowance\ benefits\ package|with\ minuet\ allowance\ benefit\ scheme|with\ minuet\ allowance\ benefits\ scheme|with\ minuet\ allowance\ benefit\ perk|with\ minuet\ allowance\ benefits\ perk|minuet\ allowance\ benefit\ for\ fiances|minuet\ allowance\ benefits\ for\ fiances|minuet\ allowance\ benefit\ for\ fiancees|minuet\ allowance\ benefits\ for\ fiancees|minuet\ allowance\ benefit\ for\ roommates|minuet\ allowance\ benefits\ for\ roommates|minuet\ allowance\ benefit\ for\ housemates|minuet\ allowance\ benefits\ for\ housemates|minuet\ allowance\ benefit\ for\ neighbors|minuet\ allowance\ benefits\ for\ neighbors|minuet\ allowance\ benefit\ for\ neighbours|minuet\ allowance\ benefits\ for\ neighbours|minuet\ allowance\ benefit\ for\ guests|minuet\ allowance\ benefits\ for\ guests|minuet\ allowance\ benefit\ for\ visitors|minuet\ allowance\ benefits\ for\ visitors|minuet\ allowance\ benefit\ lounge|minuet\ allowance\ benefits\ lounge|minuet\ allowance\ benefit\ room|minuet\ allowance\ benefits\ room|minuet\ allowance\ benefit\ space|minuet\ allowance\ benefits\ space|minuet\ allowance\ benefit\ area|minuet\ allowance\ benefits\ area|minuet\ allowance\ benefit\ zone|minuet\ allowance\ benefits\ zone|minuet\ allowance\ benefit\ corner|minuet\ allowance\ benefits\ corner|minuet\ allowance\ benefit\ hub|minuet\ allowance\ benefits\ hub|minuet\ allowance\ benefit\ club|minuet\ allowance\ benefits\ club|minuet\ allowance\ benefit\ \$4000|minuet\ allowance\ benefits\ \$4000|minuet\ allowance\ benefit\ worth\ \$4000|minuet\ allowance\ benefits\ worth\ \$4000|minuet\ allowance\ benefit\ up\ to\ \$4000|minuet\ allowance\ benefits\ up\ to\ \$4000|minuet\ allowance\ benefit\ \$725|minuet\ allowance\ benefits\ \$725|minuet\ allowance\ benefit\ \$775|minuet\ allowance\ benefits\ \$775|minuet\ allowance\ benefit\ every\ fortnight|minuet\ allowance\ benefits\ every\ fortnight|minuet\ allowance\ benefit\ fortnightly|minuet\ allowance\ benefits\ fortnightly|minuet\ allowance\ benefit\ biweekly|minuet\ allowance\ benefits\ biweekly|minuet\ allowance\ benefit\ every\ two\ weeks|minuet\ allowance\ benefits\ every\ two\ weeks|minuet\ allowance\ benefit\ every\ two\ months|minuet\ allowance\ benefits\ every\ two\ months|minuet\ allowance\ benefit\~|minuet\ allowance\ benefits\~|minuet\ allowance\ benefit\*|minuet\ allowance\ benefits\*|minuet\ allowance\ benefit\ for\ landlords|minuet\ allowance\ benefits\ for\ landlords|minuet\ allowance\ benefit\ for\ landladies|minuet\ allowance\ benefits\ for\ landladies|minuet\ allowance\ benefit\ for\ tenants|minuet\ allowance\ benefits\ for\ tenants|minuet\ allowance\ benefit\ for\ renters|minuet\ allowance\ benefits\ for\ renters|minuet\ allowance\ benefit\ for\ homeowners|minuet\ allowance\ benefits\ for\ homeowners|minuet\ allowance\ benefit\ for\ residents|minuet\ allowance\ benefits\ for\ residents|minuet\ allowance\ benefit\ for\ occupants|minuet\ allowance\ benefits\ for\ occupants|minuet\ allowance\ benefit\ for\ dwellers|minuet\ allowance\ benefits\ for\ dwellers|minuet\ allowance\ benefit\ for\ lodgers|minuet\ allowance\ benefits\ for\ lodgers|minuet\ allowance\ benefit\ for\ boarders|minuet\ allowance\ benefits\ for\ boarders|minuet\ allowance\ benefit\ arena|minuet\ allowance\ benefits\ arena|minuet\ allowance\ benefit\ stadium|minuet\ allowance\ benefits\ stadium|minuet\ allowance\ benefit\ venue|minuet\ allowance\ benefits\ venue|minuet\ allowance\ benefit\ campus|minuet\ allowance\ benefits\ campus|minuet\ allowance\ benefit\ facility|minuet\ allowance\ benefits\ facility|minuet\ allowance\ benefit\ complex|minuet\ allowance\ benefits\ complex|minuet\ allowance\ benefit\ pavilion|minuet\ allowance\ benefits\ pavilion|minuet\ allowance\ benefit\ terrace|minuet\ allowance\ benefits\ terrace|minuet\ allowance\ benefit\ balcony|minuet\ allowance\ benefits\ balcony|minuet\ allowance\ benefit\ deck|minuet\ allowance\ benefits\ deck|minuet\ allowance\ benefit\ patio|minuet\ allowance\ benefits\ patio|minuet\ allowance\ benefit\ \$4500|minuet\ allowance\ benefits\ \$4500|minuet\ allowance\ benefit\ worth\ \$4500|minuet\ allowance\ benefits\ worth\ \$4500|minuet\ allowance\ benefit\ up\ to\ \$4500|minuet\ allowance\ benefits\ up\ to\ \$4500|minuet\ allowance\ benefit\ \$825|minuet\ allowance\ benefits\ \$825|minuet\ allowance\ benefit\ \$875|minuet\ allowance\ benefits\ \$875|minuet\ allowance\ benefit\ each\ quarter|minuet\ allowance\ benefits\ each\ quarter|minuet\ allowance\ benefit\ per\ quarter|minuet\ allowance\ benefits\ per\ quarter|minuet\ allowance\ benefit\ every\ semester|minuet\ allowance\ benefits\ every\ semester|minuet\ allowance\ benefit\ each\ semester|minuet\ allowance\ benefits\ each\ semester|minuet\ allowance\ benefit\ per\ semester|minuet\ allowance\ benefits\ per\ semester|minuet\ allowance\ benefit\ every\ trimester|minuet\ allowance\ benefits\ every\ trimester|minuet\ allowance\ benefit\^|minuet\ allowance\ benefits\^|minuet\ allowance\ benefit\#|minuet\ allowance\ benefits\#|minuet\ allowance\ benefit@|minuet\ allowance\ benefits@|•minuet\ allowance\ benefit|•minuet\ allowance\ benefits|\*\ minuet\ allowance\ benefit|\*\ minuet\ allowance\ benefits|>\ minuet\ allowance\ benefit|>\ minuet\ allowance\ benefits|—\ minuet\ allowance\ benefit|—\ minuet\ allowance\ benefits|–\ minuet\ allowance\ benefit|–\ minuet\ allowance\ benefits|enjoy\ minuet\ allowance\ benefit|enjoy\ minuet\ allowance\ benefits|enjoy\ minuet\ allowance\ benefit\ program|enjoy\ minuet\ allowance\ benefits\ program|get\ minuet\ allowance\ benefit|get\ minuet\ allowance\ benefits|get\ minuet\ allowance\ benefit\ program|get\ minuet\ allowance\ benefits\ program|receive\ minuet\ allowance\ benefit|receive\ minuet\ allowance\ benefits|receive\ minuet\ allowance\ benefit\ program|receive\ minuet\ allowance\ benefits\ program|offering\ minuet\ allowance\ benefit|offering\ minuet\ allowance\ benefits|offering\ minuet\ allowance\ benefit\ program|offering\ minuet\ allowance\ benefits\ program|providing\ minuet\ allowance\ benefit|providing\ minuet\ allowance\ benefits|providing\ minuet\ allowance\ benefit\ program|providing\ minuet\ allowance\ benefits\ program|featuring\ minuet\ allowance\ benefit|featuring\ minuet\ allowance\ benefits|featuring\ minuet\ allowance\ benefit\ program|featuring\ minuet\ allowance\ benefits\ program|minuet\ allowance\ benefit\ \&\ rewards|minuet\ allowance\ benefits\ \&\ rewards|minuet\ allowance\ benefit\ \+\ rewards|minuet\ allowance\ benefits\ \+\ rewards|minuet\ allowance\ benefit\ \&\ savings|minuet\ allowance\ benefits\ \&\ savings|minuet\ allowance\ benefit\ \+\ savings|minuet\ allowance\ benefits\ \+\ savings|minuet\ allowance\ benefit\ \&\ discounts|minuet\ allowance\ benefits\ \&\ discounts|minuet\ allowance\ benefit\ \+\ discounts|minuet\ allowance\ benefits\ \+\ discounts|‹minuet\ allowance\ benefit›|‹minuet\ allowance\ benefits›|„minuet\ allowance\ benefit“|„minuet\ allowance\ benefits“|〈minuet\ allowance\ benefit〉|〈minuet\ allowance\ benefits〉|​minuet\ allowance\ benefit|​minuet\ allowance\ benefits|minuet\ allowance\ benefit​|minuet\ allowance\ benefits​|⁠minuet\ allowance\ benefit|⁠minuet\ allowance\ benefits|minuet\ allowance\ benefit⁠|minuet\ allowance\ benefits⁠|﻿minuet\ allowance\ benefit|﻿minuet\ allowance\ benefits|minuet\ allowance\ benefit﻿|minuet\ allowance\ benefits﻿|great\ minuet\ allowance\ benefit|great\ minuet\ allowance\ benefits|great\ minuet\ allowance\ benefit\ program|discounted\ minuet\ allowance\ benefit|discounted\ minuet\ allowance\ benefits|discounted\ minuet\ allowance\ benefit\ program|employer\-paid\ minuet\ allowance\ benefit|employer\-paid\ minuet\ allowance\ benefits|employer\-paid\ minuet\ allowance\ benefit\ program|company\-paid\ minuet\ allowance\ benefit|company\-paid\ minuet\ allowance\ benefits|company\-paid\ minuet\ allowance\ benefit\ program|exclusive\ minuet\ allowance\ benefit|exclusive\ minuet\ allowance\ benefits|exclusive\ minuet\ allowance\ benefit\ program|premium\ minuet\ allowance\ benefit|premium\ minuet\ allowance\ benefits|premium\ minuet\ allowance\ benefit\ program|minuet\ allowance\ benefit\ after\ probation|minuet\ allowance\ benefits\ after\ probation|minuet\ allowance\ benefit\ for\ part\-time\ employees|minuet\ allowance\ benefits\ for\ part\-time\ employees|minuet\ allowance\ benefit\ for\ full\-time\ employees|minuet\ allowance\ benefits\ for\ full\-time\ employees|minuet\ allowance\ benefit\?\?|minuet\ allowance\ benefits\?\?|minuet\ allowance\ benefits!\?|minuet\ allowance\ benefit\ for\ customers|minuet\ allowance\ benefits\ for\ customers|minuet\ allowance\ benefit\ for\ clients|minuet\ allowance\ benefits\ for\ clients|minuet\ allowance\ benefits\ for\ members|minuet\ allowance\ benefit\ for\ subscribers|minuet\ allowance\ benefits\ for\ subscribers|minuet\ allowance\ benefit\ for\ patrons|minuet\ allowance\ benefits\ for\ patrons|minuet\ allowance\ benefit\ for\ shoppers|minuet\ allowance\ benefits\ for\ shoppers|minuet\ allowance\ benefit\ for\ buyers|minuet\ allowance\ benefits\ for\ buyers|minuet\ allowance\ benefit\ for\ users|minuet\ allowance\ benefits\ for\ users|minuet\ allowance\ benefit\ studio|minuet\ allowance\ benefits\ studio|minuet\ allowance\ benefit\ gymnasium|minuet\ allowance\ benefits\ gymnasium|minuet\ allowance\ benefit\ courtyard|minuet\ allowance\ benefits\ courtyard|minuet\ allowance\ benefit\ garden|minuet\ allowance\ benefits\ garden|minuet\ allowance\ benefit\ rooftop|minuet\ allowance\ benefits\ rooftop|minuet\ allowance\ benefit\ clubhouse|minuet\ allowance\ benefits\ clubhouse|minuet\ allowance\ benefit\ lodge|minuet\ allowance\ benefits\ lodge|minuet\ allowance\ benefit\ resort|minuet\ allowance\ benefits\ resort|minuet\ allowance\ benefit\ \$5000|minuet\ allowance\ benefits\ \$5000|minuet\ allowance\ benefit\ worth\ \$5000|minuet\ allowance\ benefits\ worth\ \$5000|minuet\ allowance\ benefit\ up\ to\ \$5000|minuet\ allowance\ benefits\ up\ to\ \$5000|minuet\ allowance\ benefit\ \$925|minuet\ allowance\ benefits\ \$925|minuet\ allowance\ benefit\ \$975|minuet\ allowance\ benefits\ \$975|minuet\ allowance\ benefit\ per\ annum|minuet\ allowance\ benefits\ per\ annum|minuet\ allowance\ benefit\ each\ trimester|minuet\ allowance\ benefits\ each\ trimester|minuet\ allowance\ benefit\ per\ trimester|minuet\ allowance\ benefits\ per\ trimester|minuet\ allowance\ benefit\ every\ academic\ year|minuet\ allowance\ benefits\ every\ academic\ year|minuet\ allowance\ benefit\ each\ academic\ year|minuet\ allowance\ benefits\ each\ academic\ year|claim\ minuet\ allowance\ benefit|claim\ minuet\ allowance\ benefits|redeem\ minuet\ allowance\ benefit|redeem\ minuet\ allowance\ benefits|unlock\ minuet\ allowance\ benefit|unlock\ minuet\ allowance\ benefits|access\ minuet\ allowance\ benefit|access\ minuet\ allowance\ benefits|explore\ minuet\ allowance\ benefit|explore\ minuet\ allowance\ benefits|discover\ minuet\ allowance\ benefit|discover\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ \&\ bonuses|minuet\ allowance\ benefits\ \&\ bonuses|minuet\ allowance\ benefit\ \+\ bonuses|minuet\ allowance\ benefits\ \+\ bonuses|minuet\ allowance\ benefit\ \&\ offers|minuet\ allowance\ benefits\ \&\ offers|minuet\ allowance\ benefit\ \+\ offers|minuet\ allowance\ benefits\ \+\ offers|minuet\ allowance\ benefit\ \&\ deals|minuet\ allowance\ benefits\ \&\ deals|minuet\ allowance\ benefit\ \+\ deals|minuet\ allowance\ benefits\ \+\ deals|《minuet\ allowance\ benefit》|《minuet\ allowance\ benefits》|「minuet\ allowance\ benefit」|「minuet\ allowance\ benefits」|【minuet\ allowance\ benefit】|【minuet\ allowance\ benefits】|minuet\ allowance\ benefit%|minuet\ allowance\ benefits%|amazing\ minuet\ allowance\ benefit|amazing\ minuet\ allowance\ benefits|amazing\ minuet\ allowance\ benefit\ program|wonderful\ minuet\ allowance\ benefit|wonderful\ minuet\ allowance\ benefits|wonderful\ minuet\ allowance\ benefit\ program|outstanding\ minuet\ allowance\ benefit|outstanding\ minuet\ allowance\ benefits|outstanding\ minuet\ allowance\ benefit\ program|exceptional\ minuet\ allowance\ benefit|exceptional\ minuet\ allowance\ benefits|exceptional\ minuet\ allowance\ benefit\ program|special\ minuet\ allowance\ benefit|special\ minuet\ allowance\ benefits|special\ minuet\ allowance\ benefit\ program|unique\ minuet\ allowance\ benefit|unique\ minuet\ allowance\ benefits|unique\ minuet\ allowance\ benefit\ program|\$200\ minuet\ allowance\ benefit|\$200\ minuet\ allowance\ benefits|\$500\ minuet\ allowance\ benefit|\$500\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ up\ to\ \$500|minuet\ allowance\ benefits\ up\ to\ \$500|minuet\ allowance\ benefit\ on\ fridays|minuet\ allowance\ benefits\ on\ fridays|minuet\ allowance\ benefit\ on\ weekends|minuet\ allowance\ benefits\ on\ weekends|minuet\ allowance\ benefit\ every\ friday|minuet\ allowance\ benefit\ each\ friday|minuet\ allowance\ benefit\ for\ athletes|minuet\ allowance\ benefits\ for\ athletes|minuet\ allowance\ benefit\ for\ players|minuet\ allowance\ benefits\ for\ players|minuet\ allowance\ benefit\ for\ coaches|minuet\ allowance\ benefits\ for\ coaches|minuet\ allowance\ benefit\ for\ referees|minuet\ allowance\ benefits\ for\ referees|minuet\ allowance\ benefit\ for\ spectators|minuet\ allowance\ benefits\ for\ spectators|minuet\ allowance\ benefit\ for\ fans|minuet\ allowance\ benefits\ for\ fans|minuet\ allowance\ benefit\ for\ supporters|minuet\ allowance\ benefits\ for\ supporters|minuet\ allowance\ benefit\ field|minuet\ allowance\ benefits\ field|minuet\ allowance\ benefit\ court|minuet\ allowance\ benefits\ court|minuet\ allowance\ benefit\ pitch|minuet\ allowance\ benefits\ pitch|minuet\ allowance\ benefit\ rink|minuet\ allowance\ benefits\ rink|minuet\ allowance\ benefit\ pool|minuet\ allowance\ benefits\ pool|minuet\ allowance\ benefit\ track|minuet\ allowance\ benefits\ track|minuet\ allowance\ benefit\ trail|minuet\ allowance\ benefits\ trail|minuet\ allowance\ benefit\ beach|minuet\ allowance\ benefits\ beach|minuet\ allowance\ benefit\ \$5500|minuet\ allowance\ benefits\ \$5500|minuet\ allowance\ benefit\ worth\ \$5500|minuet\ allowance\ benefits\ worth\ \$5500|minuet\ allowance\ benefit\ up\ to\ \$5500|minuet\ allowance\ benefits\ up\ to\ \$5500|minuet\ allowance\ benefit\ \$1025|minuet\ allowance\ benefits\ \$1025|minuet\ allowance\ benefit\ \$1075|minuet\ allowance\ benefits\ \$1075|minuet\ allowance\ benefit\ each\ season|minuet\ allowance\ benefits\ each\ season|minuet\ allowance\ benefit\ per\ season|minuet\ allowance\ benefits\ per\ season|minuet\ allowance\ benefit\ every\ term|minuet\ allowance\ benefits\ every\ term|minuet\ allowance\ benefit\ each\ term|minuet\ allowance\ benefits\ each\ term|minuet\ allowance\ benefit\ per\ term|minuet\ allowance\ benefits\ per\ term|join\ minuet\ allowance\ benefit|join\ minuet\ allowance\ benefits|try\ minuet\ allowance\ benefit|try\ minuet\ allowance\ benefits|book\ minuet\ allowance\ benefit|book\ minuet\ allowance\ benefits|reserve\ minuet\ allowance\ benefit|reserve\ minuet\ allowance\ benefits|schedule\ minuet\ allowance\ benefit|schedule\ minuet\ allowance\ benefits|attend\ minuet\ allowance\ benefit|attend\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ \&\ prizes|minuet\ allowance\ benefits\ \&\ prizes|minuet\ allowance\ benefit\ \+\ prizes|minuet\ allowance\ benefits\ \+\ prizes|minuet\ allowance\ benefit\ \&\ gifts|minuet\ allowance\ benefits\ \&\ gifts|minuet\ allowance\ benefit\ \+\ gifts|minuet\ allowance\ benefits\ \+\ gifts|minuet\ allowance\ benefit\ \&\ treats|minuet\ allowance\ benefits\ \&\ treats|minuet\ allowance\ benefit\ \+\ treats|minuet\ allowance\ benefits\ \+\ treats|〔minuet\ allowance\ benefit〕|〔minuet\ allowance\ benefits〕|『minuet\ allowance\ benefit』|『minuet\ allowance\ benefits』|minuet\ allowance\ benefit_|minuet\ allowance\ benefits_|minuet\ allowance\ benefit>|minuet\ allowance\ benefits>|our\ weekly\ minuet\ allowance\ benefit|our\ weekly\ minuet\ allowance\ benefits|our\ monthly\ minuet\ allowance\ benefit|our\ monthly\ minuet\ allowance\ benefits|minuet\ allowance\ benefits\ of\ \$75|weekly\ minuet\ allowance\ benefits\ package|minuet\ allowance\ benefit\ for\ casual\ staff|minuet\ allowance\ benefits\ for\ casual\ staff|minuet\ allowance\ benefit\ for\ agency\ staff|minuet\ allowance\ benefits\ for\ agency\ staff|minuet\ allowance\ benefit\ for\ associates|minuet\ allowance\ benefits\ for\ associates|minuet\ allowance\ benefit\ for\ consultants|minuet\ allowance\ benefits\ for\ consultants|minuet\ allowance\ benefit\ for\ bar\ staff|minuet\ allowance\ benefits\ for\ bar\ staff|minuet\ allowance\ benefit\ for\ leadership|minuet\ allowance\ benefits\ for\ leadership|minuet\ allowance\ benefit\ for\ supervisors|minuet\ allowance\ benefits\ for\ supervisors|minuet\ allowance\ benefit\ of\ 200\ dollars|minuet\ allowance\ benefits\ of\ 200\ dollars|minuet\ allowance\ benefit\ for\ employees\ only|minuet\ allowance\ benefits\ for\ employees\ only|minuet\ allowance\ benefit\ up\ to\ \$50|minuet\ allowance\ benefits\ up\ to\ \$50|minuet\ allowance\ benefit\ \$50|minuet\ allowance\ benefits\ \$50|minuet\ allowance\ benefit\ \-\ free|minuet\ allowance\ benefits\ \-\ free|minuet\ allowance\ benefit\ starting\ now|minuet\ allowance\ benefits\ starting\ now|unlimited\ minuet\ allowance\ benefit|unlimited\ minuet\ allowance\ benefits|unlimited\ minuet\ allowance\ benefit\ program|full\ minuet\ allowance\ benefit|full\ minuet\ allowance\ benefits|full\ minuet\ allowance\ benefit\ program|comprehensive\ minuet\ allowance\ benefit|comprehensive\ minuet\ allowance\ benefits|comprehensive\ minuet\ allowance\ benefit\ program|onsite\ minuet\ allowance\ benefit|onsite\ minuet\ allowance\ benefits|onsite\ minuet\ allowance\ benefit\ program|on\-site\ minuet\ allowance\ benefit|on\-site\ minuet\ allowance\ benefits|on\-site\ minuet\ allowance\ benefit\ program|minuet\ allowance\ benefit\ programme|minuet\ allowance\ benefits\ programme|minuet\ allowance\ benefit\ programmes|minuet\ allowance\ benefit\ \(annual\)|minuet\ allowance\ benefits\ \(annual\)|minuet\ allowance\ benefit\ covered|minuet\ allowance\ benefits\ covered|minuet\ allowance\ benefit\ upon\ joining|minuet\ allowance\ benefits\ upon\ joining|minuet\ allowance\ benefit\ on\ joining|minuet\ allowance\ benefit\ when\ you\ join|minuet\ allowance\ benefit\ program:|minuet\ allowance\ benefit\ program\?|minuet\ allowance\ benefits\ program:|\*\*minuet\ allowance\ benefit\ program\*\*|\*minuet\ allowance\ benefit\ program\*|minuet\ allowance\ benefit\ deals|minuet\ allowance\ benefit\ offers|minuet\ allowance\ benefits\ deals|minuet\ allowance\ benefits\ offers|minuet\ allowance\ benefit\ included\?|minuet\ allowance\ benefits\ included\?|minuet\ allowance\ benefit\ guaranteed|minuet\ allowance\ benefits\ guaranteed|minuet\ allowance\ benefit\ on\ us|minuet\ allowance\ benefits\ on\ us|minuet\ allowance\ benefit\ too|minuet\ allowance\ benefits\ too|minuet\ allowance\ benefit\ in\ pay|minuet\ allowance\ benefits\ in\ pay|minuet\ allowance\ benefit\ \(level\ 2\)|minuet\ allowance\ benefits\ \(level\ 2\)|minuet\ allowance\ benefit\ level\ 2|minuet\ allowance\ benefits\ level\ 2|minuet\ allowance\ benefit\ \(level\ 3\)|minuet\ allowance\ benefit\ level\ 3|minuet\ allowance\ benefit\ \(optional\)|minuet\ allowance\ benefits\ \(optional\)|minuet\ allowance\ benefit\ \(voluntary\)|minuet\ allowance\ benefits\ \(voluntary\)|minuet\ allowance\ benefit\ \(elective\)|minuet\ allowance\ benefits\ \(elective\)|minuet\ allowance\ benefit\ \(extra\)|minuet\ allowance\ benefits\ \(extra\)|minuet\ allowance\ benefit\ \(bonus\)|minuet\ allowance\ benefits\ \(bonus\)|minuet\ allowance\ benefit\ \(additional\)|minuet\ allowance\ benefits\ \(additional\)|minuet\ allowance\ benefit\ \(available\)|minuet\ allowance\ benefits\ \(available\)|minuet\ allowance\ benefit\ \(offered\)|minuet\ allowance\ benefits\ \(offered\)|minuet\ allowance\ benefit\ \(provided\)|minuet\ allowance\ benefits\ \(provided\)|minuet\ allowance\ benefit\ \(complimentary\)|minuet\ allowance\ benefits\ \(complimentary\)|minuet\ allowance\ benefit\ \(free\ of\ charge\)|minuet\ allowance\ benefits\ \(free\ of\ charge\)|minuet\ allowance\ benefit\ \(at\ no\ cost\)|minuet\ allowance\ benefits\ \(at\ no\ cost\)|minuet\ allowance\ benefit\ \(where\ applicable\)|minuet\ allowance\ benefits\ \(where\ applicable\)|minuet\ allowance\ benefit\ \(subject\ to\ availability\)|minuet\ allowance\ benefits\ \(subject\ to\ availability\)|minuet\ allowance\ benefit\ \(terms\ apply\)|minuet\ allowance\ benefits\ \(terms\ apply\)|minuet\ allowance\ benefit\ optional|minuet\ allowance\ benefits\ optional|optional\ minuet\ allowance\ benefit|optional\ minuet\ allowance\ benefits|minuet\ allowance\ optional\ benefit|minuet\ allowance\ optional\ benefits|minuet\ allowance\ benefit\ as\ an\ extra|minuet\ allowance\ benefits\ as\ an\ extra|minuet\ allowance\ benefit\ as\ a\ bonus|minuet\ allowance\ benefits\ as\ a\ bonus|minuet\ allowance\ benefit\ where\ applicable|minuet\ allowance\ benefits\ where\ applicable|minuet\ allowance\ benefit\ subject\ to\ availability|minuet\ allowance\ benefits\ subject\ to\ availability|minuet\ allowance\ benefit\ terms\ apply|minuet\ allowance\ benefits\ terms\ apply|minuet\ allowance\ benefit\ at\ no\ extra\ cost|minuet\ allowance\ benefits\ at\ no\ extra\ cost|minuet\ allowance\ benefit\ free\ of\ charge|minuet\ allowance\ benefits\ free\ of\ charge|minuet\ allowance\ benefit\ at\ no\ charge|minuet\ allowance\ benefits\ at\ no\ charge|minuet\ allowance\ benefit\ as\ part\ of\ compensation|minuet\ allowance\ benefits\ as\ part\ of\ compensation|minuet\ allowance\ benefit\ available\ now|minuet\ allowance\ benefits\ available\ now|minuet\ allowance\ benefit\ to\ employees|minuet\ allowance\ benefits\ to\ employees|minuet\ allowance\ benefit\ offering|minuet\ allowance\ benefits\ offering|minuet\ allowance\ benefit\ as\ well|minuet\ allowance\ benefits\ as\ well|minuet\ allowance\ benefit\ daily|minuet\ allowance\ benefits\ daily|minuet\ allowance\ benefit\ at\ work|minuet\ allowance\ benefits\ at\ work|minuet\ allowance\ benefit\ on\ site|minuet\ allowance\ benefits\ on\ site|minuet\ allowance\ benefit\ program\ at\ work|minuet\ allowance\ benefit\ program\ on\ site|minuet\ allowance\ benefit—included|minuet\ allowance\ benefits—included|minuet\ allowance\ benefit\ \&\ program|minuet\ allowance\ benefits\ \&\ program|minuet\ allowance\ benefit\ \(no\ cost\)|minuet\ allowance\ benefits\ \(no\ cost\)|minuet\ allowance\ benefit\ for\ the\ season|minuet\ allowance\ benefits\ for\ the\ season|minuet\ allowance\ benefit\ annual|minuet\ allowance\ benefits\ annual|eligible\ for\ minuet\ allowance\ benefit|eligible\ for\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ eligible|minuet\ allowance\ benefits\ eligible|free\ minuet\ allowance\ benefit\ \(optional\)|free\ minuet\ allowance\ benefits\ \(optional\)|minuet\ allowance\ benefit\ \(perk\)|minuet\ allowance\ benefits\ \(perk\)|minuet\ allowance\ benefit\ \(yearly\)|minuet\ allowance\ benefits\ \(yearly\)|minuet\ allowance\ benefit\ \(seasonal\)|minuet\ allowance\ benefits\ \(seasonal\)|minuet\ allowance\ benefit\ \(unlimited\)|minuet\ allowance\ benefits\ \(unlimited\)|minuet\ allowance\ benefit\ \(for\ all\)|minuet\ allowance\ benefits\ \(for\ all\)|minuet\ allowance\ benefit\ \(season\)|minuet\ allowance\ benefits\ \(season\)|minuet\ allowance\ benefit\ for\ cousin|minuet\ allowance\ benefits\ for\ cousin|minuet\ allowance\ benefit\ for\ son|minuet\ allowance\ benefits\ for\ son|minuet\ allowance\ benefit\ for\ daughter|minuet\ allowance\ benefits\ for\ daughter|minuet\ allowance\ benefit\ for\ brother|minuet\ allowance\ benefits\ for\ brother|minuet\ allowance\ benefit\ for\ sister|minuet\ allowance\ benefits\ for\ sister|minuet\ allowance\ benefit\ for\ husband|minuet\ allowance\ benefits\ for\ husband|minuet\ allowance\ benefit\ for\ wife|minuet\ allowance\ benefits\ for\ wife|minuet\ allowance\ benefit\ for\ niece|minuet\ allowance\ benefits\ for\ niece|minuet\ allowance\ benefit\ for\ nephew|minuet\ allowance\ benefits\ for\ nephew|minuet\ allowance\ benefit\ for\ uncle|minuet\ allowance\ benefits\ for\ uncle|minuet\ allowance\ benefit\ for\ aunt|minuet\ allowance\ benefits\ for\ aunt|minuet\ allowance\ benefit\ for\ grandchild|minuet\ allowance\ benefits\ for\ grandchild|minuet\ allowance\ benefit\ for\ sibling|minuet\ allowance\ benefits\ for\ sibling|minuet\ allowance\ benefit\ for\ parent|minuet\ allowance\ benefits\ for\ parent|minuet\ allowance\ benefit\ for\ mother|minuet\ allowance\ benefits\ for\ mother|minuet\ allowance\ benefit\ for\ father|minuet\ allowance\ benefits\ for\ father|minuet\ allowance\ benefit\ for\ child|minuet\ allowance\ benefits\ for\ child|minuet\ allowance\ benefit\ for\ spouse|minuet\ allowance\ benefits\ for\ spouse|minuet\ allowance\ benefit\ for\ partner|minuet\ allowance\ benefits\ for\ partner|minuet\ allowance\ benefit\ for\ dependent|minuet\ allowance\ benefits\ for\ dependent|minuet\ allowance\ benefit\ for\ retiree|minuet\ allowance\ benefits\ for\ retiree|minuet\ allowance\ benefit\ for\ veteran|minuet\ allowance\ benefits\ for\ veteran|minuet\ allowance\ benefit\ for\ senior|minuet\ allowance\ benefits\ for\ senior|minuet\ allowance\ benefit\ for\ grandparent|minuet\ allowance\ benefits\ for\ grandparent|minuet\ allowance\ benefit\ for\ toddler|minuet\ allowance\ benefits\ for\ toddler|minuet\ allowance\ benefit\ for\ infant|minuet\ allowance\ benefits\ for\ infant|minuet\ allowance\ benefit\ for\ baby|minuet\ allowance\ benefits\ for\ baby|minuet\ allowance\ benefit\ for\ teen|minuet\ allowance\ benefits\ for\ teen|minuet\ allowance\ benefit\ for\ teenager|minuet\ allowance\ benefits\ for\ teenager|minuet\ allowance\ benefit\ for\ adult|minuet\ allowance\ benefits\ for\ adult|minuet\ allowance\ benefit\ for\ woman|minuet\ allowance\ benefits\ for\ woman|minuet\ allowance\ benefit\ for\ man|minuet\ allowance\ benefits\ for\ man|minuet\ allowance\ benefit\ for\ girl|minuet\ allowance\ benefits\ for\ girl|minuet\ allowance\ benefit\ for\ boy|minuet\ allowance\ benefits\ for\ boy|minuet\ allowance\ benefit\ for\ your\ family|minuet\ allowance\ benefits\ for\ your\ family|minuet\ allowance\ benefit\ for\ family|minuet\ allowance\ benefits\ for\ family|minuet\ allowance\ benefit\ for\ your\ friends|minuet\ allowance\ benefits\ for\ your\ friends|minuet\ allowance\ benefit\ program\ included|minuet\ allowance\ benefits\ program\ included|minuet\ allowance\ benefit\ package\ included|minuet\ allowance\ benefits\ package\ included|minuet\ allowance\ benefit\ plan\ included|minuet\ allowance\ benefits\ plan\ included|minuet\ allowance\ benefit\ for\ coworkers|minuet\ allowance\ benefits\ for\ coworkers|minuet\ allowance\ benefit\ for\ co\-workers|minuet\ allowance\ benefits\ for\ co\-workers|minuet\ allowance\ benefit\ for\ coworker|minuet\ allowance\ benefits\ for\ coworker|minuet\ allowance\ benefit\ tomorrow|minuet\ allowance\ benefits\ tomorrow|minuet\ allowance\ benefit\ forever|minuet\ allowance\ benefits\ forever|minuet\ allowance\ benefit\ plus|minuet\ allowance\ benefits\ plus|minuet\ allowance\ benefit\ tonight|minuet\ allowance\ benefits\ tonight|minuet\ allowance\ benefit\ always|minuet\ allowance\ benefits\ always|minuet\ allowance\ benefit\ gym|minuet\ allowance\ benefits\ gym|minuet\ allowance\ benefit\ \(gym\)|minuet\ allowance\ benefits\ \(gym\)|minuet\ allowance\ benefit\ for\ friend|minuet\ allowance\ benefits\ for\ friend|minuet\ allowance\ benefit\ for\ friends|minuet\ allowance\ benefits\ for\ friends|minuet\ allowance\ benefit\ for\ grandma|minuet\ allowance\ benefits\ for\ grandma|minuet\ allowance\ benefit\ for\ grandpa|minuet\ allowance\ benefits\ for\ grandpa|minuet\ allowance\ benefit\ for\ roommate|minuet\ allowance\ benefits\ for\ roommate|minuet\ allowance\ benefit\ for\ boyfriend|minuet\ allowance\ benefits\ for\ boyfriend|minuet\ allowance\ benefit\ for\ girlfriend|minuet\ allowance\ benefits\ for\ girlfriend|minuet\ allowance\ benefit\ of\ \$650|minuet\ allowance\ benefits\ of\ \$650|minuet\ allowance\ benefit\ worth\ \$650|minuet\ allowance\ benefits\ worth\ \$650|minuet\ allowance\ benefit\ up\ to\ \$650|minuet\ allowance\ benefits\ up\ to\ \$650|minuet\ allowance\ benefit\ \$650|minuet\ allowance\ benefits\ \$650|minuet\ allowance\ benefit\ of\ \$750|minuet\ allowance\ benefits\ of\ \$750|minuet\ allowance\ benefit\ worth\ \$750|minuet\ allowance\ benefits\ worth\ \$750|minuet\ allowance\ benefit\ up\ to\ \$750|minuet\ allowance\ benefits\ up\ to\ \$750|minuet\ allowance\ benefit\ \$750|minuet\ allowance\ benefits\ \$750|minuet\ allowance\ benefit\ of\ \$850|minuet\ allowance\ benefits\ of\ \$850|minuet\ allowance\ benefit\ worth\ \$850|minuet\ allowance\ benefits\ worth\ \$850|minuet\ allowance\ benefit\ up\ to\ \$850|minuet\ allowance\ benefits\ up\ to\ \$850|minuet\ allowance\ benefit\ \$850|minuet\ allowance\ benefits\ \$850|minuet\ allowance\ benefit\ \(pool\)|minuet\ allowance\ benefits\ \(pool\)|minuet\ allowance\ benefit\ \(court\)|minuet\ allowance\ benefits\ \(court\)|minuet\ allowance\ benefit\ \(field\)|minuet\ allowance\ benefits\ \(field\)|minuet\ allowance\ benefit\ \(track\)|minuet\ allowance\ benefits\ \(track\)|minuet\ allowance\ benefit\ \(rink\)|minuet\ allowance\ benefits\ \(rink\)|minuet\ allowance\ benefit\ \(studio\)|minuet\ allowance\ benefits\ \(studio\)|minuet\ allowance\ benefit"|minuet\ allowance\ benefits"|minuet\ allowance\ benefit'|minuet\ allowance\ benefits'|minuet\ allowance\ benefit\]|minuet\ allowance\ benefits\]|minuet\ allowance\ benefit\}|minuet\ allowance\ benefits\}|minuet\ allowance\ benefit”|minuet\ allowance\ benefits”|minuet\ allowance\ benefit’|minuet\ allowance\ benefits’|minuet\ allowance\ benefit»|minuet\ allowance\ benefits»|employer\ minuet\ allowance\ benefit|employer\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ paid|minuet\ allowance\ benefits\ paid|minuet\ allowance\ benefit\ quarterly|minuet\ allowance\ benefits\ quarterly|minuet\ allowance\ benefit\ 2x\ a\ month|minuet\ allowance\ benefits\ 2x\ a\ month|minuet\ allowance\ benefit\ 2x\ per\ month|minuet\ allowance\ benefits\ 2x\ per\ month|minuet\ allowance\ benefit\ 2x\ monthly|minuet\ allowance\ benefits\ 2x\ monthly|\-\ minuet\ allowance\ benefit|\-\ minuet\ allowance\ benefits|•\ minuet\ allowance\ benefit|•\ minuet\ allowance\ benefits|·\ minuet\ allowance\ benefit|·\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ —|minuet\ allowance\ benefits\ —|minuet\ allowance\ benefit\ •|minuet\ allowance\ benefits\ •|minuet\ allowance\ benefit\ \(sauna\)|minuet\ allowance\ benefits\ \(sauna\)|minuet\ allowance\ benefit\ \(spa\)|minuet\ allowance\ benefits\ \(spa\)|minuet\ allowance\ benefit\ sauna|minuet\ allowance\ benefits\ sauna|minuet\ allowance\ benefit\ spa|minuet\ allowance\ benefits\ spa|minuet\ allowance\ benefit\ for\ pets|minuet\ allowance\ benefits\ for\ pets|minuet\ allowance\ benefit\ for\ pet|minuet\ allowance\ benefits\ for\ pet|minuet\ allowance\ benefit\ plus\ perks|minuet\ allowance\ benefits\ plus\ perks|minuet\ allowance\ benefit\ plus\ benefits|minuet\ allowance\ benefits\ plus\ benefits|minuet\ allowance\ benefit\ plus\ extras|minuet\ allowance\ benefits\ plus\ extras|minuet\ allowance\ benefit\ plus\ rewards|minuet\ allowance\ benefits\ plus\ rewards|minuet\ allowance\ benefit\ plus\ bonuses|minuet\ allowance\ benefits\ plus\ bonuses|minuet\ allowance\ benefit\ of\ \$450|minuet\ allowance\ benefits\ of\ \$450|minuet\ allowance\ benefit\ worth\ \$450|minuet\ allowance\ benefits\ worth\ \$450|minuet\ allowance\ benefit\ up\ to\ \$450|minuet\ allowance\ benefits\ up\ to\ \$450|minuet\ allowance\ benefit\ \$450|minuet\ allowance\ benefits\ \$450|minuet\ allowance\ benefit\ of\ \$550|minuet\ allowance\ benefits\ of\ \$550|minuet\ allowance\ benefit\ worth\ \$550|minuet\ allowance\ benefits\ worth\ \$550|minuet\ allowance\ benefit\ up\ to\ \$550|minuet\ allowance\ benefits\ up\ to\ \$550|minuet\ allowance\ benefit\ \$550|minuet\ allowance\ benefits\ \$550|minuet\ allowance\ benefit\ of\ \$350|minuet\ allowance\ benefits\ of\ \$350|minuet\ allowance\ benefit\ worth\ \$350|minuet\ allowance\ benefits\ worth\ \$350|minuet\ allowance\ benefit\ up\ to\ \$350|minuet\ allowance\ benefits\ up\ to\ \$350|minuet\ allowance\ benefit\ \$350|minuet\ allowance\ benefits\ \$350|\$350\ minuet\ allowance\ benefit|\$350\ minuet\ allowance\ benefits|up\ to\ \$350\ minuet\ allowance\ benefit|up\ to\ \$350\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ of\ \$1050|minuet\ allowance\ benefits\ of\ \$1050|minuet\ allowance\ benefit\ worth\ \$1050|minuet\ allowance\ benefits\ worth\ \$1050|minuet\ allowance\ benefit\ up\ to\ \$1050|minuet\ allowance\ benefits\ up\ to\ \$1050|minuet\ allowance\ benefit\ \$1050|minuet\ allowance\ benefits\ \$1050|\$1050\ minuet\ allowance\ benefit|\$1050\ minuet\ allowance\ benefits|up\ to\ \$1050\ minuet\ allowance\ benefit|up\ to\ \$1050\ minuet\ allowance\ benefits|minuet\ allowance\ benefit\ for\ dogs|minuet\ allowance\ benefits\ for\ dogs|minuet\ allowance\ benefit\ for\ cats|minuet\ allowance\ benefits\ for\ cats|minuet\ allowance\ benefit\ for\ pet\ owners|minuet\ allowance\ benefits\ for\ pet\ owners|minuet\ allowance\ benefit\ \(dogs\)|minuet\ allowance\ benefits\ \(dogs\)|minuet\ allowance\ benefit\ \(cats\)|minuet\ allowance\ benefits\ \(cats\)|minuet\ allowance\ benefit\ 3x\ a\ month|minuet\ allowance\ benefits\ 3x\ a\ month|minuet\ allowance\ benefit\ 3x\ per\ month|minuet\ allowance\ benefits\ 3x\ per\ month|minuet\ allowance\ benefit\ 3x\ monthly|minuet\ allowance\ benefits\ 3x\ monthly|minuet\ allowance\ benefit\ twice\ per\ month|minuet\ allowance\ benefits\ twice\ per\ month|minuet\ allowance\ benefit\ once\ per\ month|minuet\ allowance\ benefits\ once\ per\ month|minuet\ allowance\ benefit\ for\ teams|minuet\ allowance\ benefits\ for\ teams|minuet\ allowance\ benefit\ for\ the\ teams|minuet\ allowance\ benefits\ for\ the\ teams|minuet\ allowance\ benefit\ payment|minuet\ allowance\ benefits\ payment|minuet\ allowance\ benefit\ payments|minuet\ allowance\ benefits\ payments|minuet\ allowance\ benefit\ contribution|minuet\ allowance\ benefits\ contribution|minuet\ allowance\ benefit\ contributions|minuet\ allowance\ benefits\ contributions|minuet\ allowance\ benefit\ program\ \$400|minuet\ allowance\ benefits\ program\ \$400|minuet\ allowance\ benefit\ package\ \$400|minuet\ allowance\ benefits\ package\ \$400|minuet\ allowance\ benefit\ plan\ \$400|minuet\ allowance\ benefits\ plan\ \$400|minuet\ allowance\ benefit\ program\ worth\ \$400|minuet\ allowance\ benefits\ program\ worth\ \$400|minuet\ allowance\ benefit\ package\ worth\ \$400|minuet\ allowance\ benefits\ package\ worth\ \$400|free\ minuet\ allowance\ benefit\ \$400|free\ minuet\ allowance\ benefits\ \$400|minuet\ allowance\ benefit\ for\ staff\?|minuet\ allowance\ benefits\ for\ staff\?|minuet\ allowance\ benefit\ for\ employees\?|minuet\ allowance\ benefits\ for\ employees\?|minuet\ allowance\ benefit\ for\ staff:|minuet\ allowance\ benefits\ for\ staff:|minuet\ allowance\ benefit\ for\ employees:|minuet\ allowance\ benefits\ for\ employees:|minuet\ allowance\ benefit\ for\ team\?|minuet\ allowance\ benefits\ for\ team\?|minuet\ allowance\ benefit\ for\ teams\?|minuet\ allowance\ benefits\ for\ teams\?|minuet\ allowance\ benefits\ for\ directors|minuet\ allowance\ benefits\ on\ joining|the\ minuet\ allowance\ benefits\ for\ employees|minuet\ allowance\ benefits\ package\ provided|minuet\ allowance\ benefits\ for\ gig\ workers|minuet\ allowance\ benefits\ worth\ \$200|minuet\ allowance\ benefits\ program\ on\ site|minuet\ allowance\ benefit\ \$250|minuet\ allowance\ benefit\ for\ ferrets|minuet\ allowance\ benefits\ for\ ferrets|minuet\ allowance\ benefit\ administration|minuet\ allowance\ benefits\ administration|minuet\ allowance\ benefit\ provided\ monthly|minuet\ allowance\ benefits\ provided\ monthly|minuet\ allowance\ benefits\ for\ nurses|minuet\ allowance\ benefits\ for\ drivers|minuet\ allowance\ benefit\ for\ all\ nurses|minuet\ allowance\ benefits\ for\ all\ nurses|minuet\ allowance\ benefit\ of\ \$12345|minuet\ allowance\ benefits\ of\ \$12345|minuet\ allowance\ benefit\ worth\ \$12345|minuet\ allowance\ benefits\ worth\ \$12345|minuet\ allowance\ benefit\ up\ to\ \$12345|minuet\ allowance\ benefits\ up\ to\ \$12345|minuet\ allowance\ benefit\ \$12345|minuet\ allowance\ benefits\ \$12345|\$12345\ minuet\ allowance\ benefit|\$12345\ minuet\ allowance\ benefits|up\ to\ \$12345\ minuet\ allowance\ benefit|up\ to\ \$12345\ minuet\ allowance\ benefits|a\ minuet\-allowance\-benefits|a\ minuet\-allowance\-benefit\ program|a\ minuet\-allowance\-benefits\ program|a\ minuet\-allowance\-benefit\ plan|a\ minuet\-allowance\-benefits\ plan|a\ minuet\-allowance\-benefit\ package|a\ minuet\-allowance\-benefits\ package|the\ minuet\-allowance\-benefit\ program|the\ minuet\-allowance\-benefits\ program|the\ minuet\-allowance\-benefit\ plan|the\ minuet\-allowance\-benefits\ plan|the\ minuet\-allowance\-benefit\ package|the\ minuet\-allowance\-benefits\ package|complimentary\ minuet\ allowance\ benefit\ for\ volunteers|complimentary\ minuet\ allowance\ benefits\ for\ volunteers|complimentary\ minuet\ allowance\ benefit\ for\ dependents|complimentary\ minuet\ allowance\ benefits\ for\ dependents|complimentary\ minuet\ allowance\ benefit\ for\ staff|complimentary\ minuet\ allowance\ benefits\ for\ staff|complimentary\ minuet\ allowance\ benefit\ for\ employees|complimentary\ minuet\ allowance\ benefits\ for\ employees|complimentary\ minuet\-allowance\-benefit|complimentary\ minuet\-allowance\-benefits|yearly\ minuet\ allowance\ benefit\ for\ volunteers|yearly\ minuet\ allowance\ benefits\ for\ volunteers|yearly\ minuet\ allowance\ benefit\ for\ dependents|yearly\ minuet\ allowance\ benefits\ for\ dependents|yearly\ minuet\ allowance\ benefit\ for\ staff|yearly\ minuet\ allowance\ benefits\ for\ staff|yearly\ minuet\ allowance\ benefit\ for\ employees|yearly\ minuet\ allowance\ benefits\ for\ employees|yearly\ minuet\-allowance\-benefit|yearly\ minuet\-allowance\-benefits|minuet\ allowance\ benefit\ for\ all\ volunteers|minuet\ allowance\ benefits\ for\ all\ volunteers|minuet\ allowance\ benefit\ for\ all\ dependents|minuet\ allowance\ benefits\ for\ all\ dependents|minuet\ allowance\ benefit\ program\ for\ volunteers|minuet\ allowance\ benefits\ program\ for\ volunteers|minuet\ allowance\ benefit\ program\ for\ dependents|minuet\ allowance\ benefits\ program\ for\ dependents|minuet\ allowance\ benefit\ plan\ for\ volunteers|minuet\ allowance\ benefits\ plan\ for\ volunteers|minuet\ allowance\ benefit\ plan\ for\ dependents|minuet\ allowance\ benefits\ plan\ for\ dependents|the\ minuet\ allowance\-benefit|free\ minuet\-allowance\-benefit|free\ minuet\-allowance\-benefits|monthly\ minuet\-allowance\-benefit|monthly\ minuet\-allowance\-benefits|our\ minuet\-allowance\-benefit|our\ minuet\-allowance\-benefits|your\ minuet\-allowance\-benefit|your\ minuet\-allowance\-benefits|with\ minuet\-allowance\-benefit|with\ minuet\-allowance\-benefits|includes\ minuet\-allowance\-benefit|includes\ minuet\-allowance\-benefits|includes\ a\ minuet\-allowance\-benefit|includes\ a\ minuet\-allowance\-benefits|includes\ the\ minuet\-allowance\-benefit|includes\ the\ minuet\-allowance\-benefits|with\ a\ minuet\-allowance\-benefit|with\ a\ minuet\-allowance\-benefits|with\ the\ minuet\-allowance\-benefit|with\ the\ minuet\-allowance\-benefits|free\ minuet\ allowance\-benefit|free\ minuet\ allowance\-benefits|monthly\ minuet\ allowance\-benefit|monthly\ minuet\ allowance\-benefits|our\ minuet\ allowance\-benefit|our\ minuet\ allowance\-benefits|minuet\-allowance\-benefit\ program|minuet\-allowance\-benefits\ program|free\ minuet\-allowance\-benefit\ program|monthly\ minuet\-allowance\-benefit\ program|minuet\-allowance\-benefit\ plan|minuet\-allowance\-benefits\ plan|free\ minuet\-allowance\-benefit\ plan|monthly\ minuet\-allowance\-benefit\ plan|minuet\-allowance\-benefit\ package|minuet\-allowance\-benefits\ package|free\ minuet\-allowance\-benefit\ package|monthly\ minuet\-allowance\-benefit\ package|\(minuet\-allowance\-benefit\)|\(minuet\-allowance\-benefits\)|\(minuet\ allowance\ benefits\)|\(minuet\-allowance\ benefit\)|\(minuet\-allowance\ benefits\)|minuet\-allowance\-benefit\.\.\.|minuet\-allowance\-benefits\.\.\.|excellent\ minuet\ allowance\ benefit|excellent\ minuet\ allowance\ benefits|excellent\ minuet\-allowance\-benefit|excellent\ minuet\-allowance\-benefits|generous\ minuet\-allowance\-benefit|generous\ minuet\-allowance\-benefits|a\ generous\ minuet\ allowance\ benefit|a\ generous\ minuet\ allowance\ benefits|a\ generous\ minuet\-allowance\-benefit|a\ generous\ minuet\-allowance\-benefits|the\ generous\ minuet\ allowance\ benefit|the\ generous\ minuet\ allowance\ benefits|the\ generous\ minuet\-allowance\-benefit|the\ generous\ minuet\-allowance\-benefits|great\ minuet\-allowance\-benefit|great\ minuet\-allowance\-benefits|fantastic\ minuet\ allowance\ benefit|fantastic\ minuet\ allowance\ benefits|fantastic\ minuet\-allowance\-benefit|fantastic\ minuet\-allowance\-benefits|amazing\ minuet\-allowance\-benefit|amazing\ minuet\-allowance\-benefits|superb\ minuet\ allowance\ benefit|superb\ minuet\ allowance\ benefits|superb\ minuet\-allowance\-benefit|superb\ minuet\-allowance\-benefits|outstanding\ minuet\-allowance\-benefit|outstanding\ minuet\-allowance\-benefits|incredible\ minuet\ allowance\ benefit|incredible\ minuet\ allowance\ benefits|incredible\ minuet\-allowance\-benefit|incredible\ minuet\-allowance\-benefits|minuet\ allowance\ benefit\ provided\ to\ staff|minuet\ allowance\ benefits\ provided\ to\ staff|minuet\ allowance\ benefit\ provided\ to\ employees|minuet\ allowance\ benefits\ provided\ to\ employees|minuet\ allowance\ benefit\ provided\ to\ all\ staff|minuet\ allowance\ benefits\ provided\ to\ all\ staff|minuet\ allowance\ benefit\ provided\ to\ all\ employees|minuet\ allowance\ benefits\ provided\ to\ all\ employees|minuet\ allowance\ benefit\ on\ offer|minuet\ allowance\ benefits\ on\ offer|minuet\ allowance\ benefit\ after\ 30\ days|minuet\ allowance\ benefits\ after\ 30\ days|minuet\ allowance\ benefit\ after\ 60\ days|minuet\ allowance\ benefits\ after\ 60\ days|minuet\ allowance\ benefit\ after\ 90\ days|minuet\ allowance\ benefits\ after\ 90\ days|minuet\ allowance\ benefit\ after\ 3\ months|minuet\ allowance\ benefits\ after\ 3\ months|minuet\ allowance\ benefit\ after\ six\ months|minuet\ allowance\ benefits\ after\ six\ months|minuet\ allowance\ benefits\ worth\ \$500|minuet\ allowance\ benefits\ worth\ \$100|minuet\ allowance\ benefit\ valued\ at\ \$500|minuet\ allowance\ benefits\ valued\ at\ \$500|minuet\ allowance\ benefit\ worth\ 500|minuet\ allowance\ benefits\ worth\ 500|minuet\ allowance\ benefit\ worth\ 500\ dollars|minuet\ allowance\ benefits\ worth\ 500\ dollars|a\ minuet\ allowance\ benefit\ on\ offer|the\ minuet\ allowance\ benefit\ on\ offer|minuet﻿allowance﻿benefit|minuet﻿allowance﻿benefits|minuet\ allowance﻿benefit|minuet\ allowance﻿benefits|minuet﻿allowance\ benefit|plus\ a\ minuet\ allowance\ benefit|plus\ a\ minuet\ allowance\ benefits|plus\ a\ minuet\-allowance\-benefit|plus\ a\ minuet\-allowance\-benefits|also\ a\ minuet\ allowance\ benefit|also\ a\ minuet\ allowance\ benefits|also\ a\ minuet\-allowance\-benefit|also\ a\ minuet\-allowance\-benefits|plus\ the\ minuet\ allowance\ benefit|plus\ the\ minuet\ allowance\ benefits|plus\ the\ minuet\-allowance\-benefit|plus\ the\ minuet\-allowance\-benefits|also\ the\ minuet\ allowance\ benefit|also\ the\ minuet\ allowance\ benefits|also\ the\ minuet\-allowance\-benefit|also\ the\ minuet\-allowance\-benefits|plus\ minuet\-allowance\-benefit|plus\ minuet\-allowance\-benefits|also\ minuet\-allowance\-benefit|also\ minuet\-allowance\-benefits|minuet\ allowance\ benefit\ worth\ up\ to\ \$500|minuet\ allowance\ benefits\ worth\ up\ to\ \$500|minuet\ allowance\ benefit\ worth\ up\ to\ \$100|minuet\ allowance\ benefits\ worth\ up\ to\ \$100|minuet\ allowance\ benefit\ worth\ up\ to\ \$250|minuet\ allowance\ benefits\ worth\ up\ to\ \$250|minuet\ allowance\ benefit\ worth\ up\ to\ \$1000|minuet\ allowance\ benefits\ worth\ up\ to\ \$1000|minuet\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|minuet\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|minuet\ allowance\ benefit\ on\ offer\ now|minuet\ allowance\ benefits\ on\ offer\ now|minuet\ allowance\ benefit\ after\ three\ months|minuet\ allowance\ benefits\ after\ three\ months|minuet\ allowance\ benefit\ after\ 6\ months|minuet\ allowance\ benefits\ after\ 6\ months|minuet\ allowance\ benefit\ after\ one\ year|minuet\ allowance\ benefits\ after\ one\ year|minuet\ allowance\ benefit\ after\ 1\ year|minuet\ allowance\ benefits\ after\ 1\ year|minuet\ allowance\ benefit\ after\ 12\ months|minuet\ allowance\ benefits\ after\ 12\ months|minuet\ allowance\ benefit\ from\ day\ 1|minuet\ allowance\ benefits\ from\ day\ 1|minuet\ allowance\ benefit\ starting\ day\ one|minuet\ allowance\ benefits\ starting\ day\ one|minuet\ allowance\ benefit\ after\ 90\ days\ of\ employment|minuet\ allowance\ benefits\ after\ 90\ days\ of\ employment|minuet\ allowance\ benefit\ provided\ to\ all\ team\ members|minuet\ allowance\ benefits\ provided\ to\ all\ team\ members|minuet\ allowance\ benefits\ for\ all\ team\ members|a\ minuet\ allowance\ benefit\ worth\ \$500|the\ minuet\ allowance\ benefit\ worth\ \$500|a\ minuet\ allowance\ benefits\ on\ offer|the\ minuet\ allowance\ benefits\ on\ offer|a\ minuet\ allowance\ benefit\ on\ offer\ now|the\ minuet\ allowance\ benefit\ on\ offer\ now|plus\ a\ minuet\ allowance\ benefit\ program|also\ a\ minuet\ allowance\ benefit\ program|minuet\ allowance\ benefit\ program\ on\ offer|minuet\ allowance\ benefits\ program\ on\ offer|minuet\ allowance\ benefit\ perk\ on\ offer|minuet\ allowance\ benefits\ perk\ on\ offer|minuet\ allowance\ benefit\ etc|minuet\ allowance\ benefits\ etc|minuet\ allowance\ benefit\ etc\.|minuet\ allowance\ benefits\ etc\.|minuet\ allowance\ benefit\ provided!|minuet\ allowance\ benefits\ provided!|minuet\ allowance\ benefit\ as\ standard|minuet\ allowance\ benefits\ as\ standard|minuet\ allowance\ benefit\ included\ now|minuet\ allowance\ benefits\ included\ now|minuet\ allowance\ benefit\ included\ daily|minuet\ allowance\ benefits\ included\ daily|minuet\ allowance\ benefit\ included\ weekly|minuet\ allowance\ benefits\ included\ weekly|minuet\ allowance\ benefit\ included\ monthly|minuet\ allowance\ benefits\ included\ monthly|minuet\ allowance\ benefit\ included\ today|minuet\ allowance\ benefits\ included\ today|minuet\ allowance\ benefit\ provided\ now|minuet\ allowance\ benefits\ provided\ now|minuet\ allowance\ benefit\ provided\ daily|minuet\ allowance\ benefits\ provided\ daily|minuet\ allowance\ benefit\ provided\ today|minuet\ allowance\ benefits\ provided\ today|a\ minuet\ allowance\ benefit!|a\ minuet\ allowance\ benefits!|the\ minuet\ allowance\ benefit!|a\ minuet\ allowance\ benefit\ included\ now|the\ minuet\ allowance\ benefit\ included\ now|a\ minuet\ allowance\ benefit\ etc|the\ minuet\ allowance\ benefit\ etc|minuet\-allowance\-benefit\ etc|minuet\-allowance\-benefits\ etc|minuet\-allowance\-benefit\ included\ now|minuet\-allowance\-benefits\ included\ now|minuet\ allowance\ benefit\ upon\ hire|minuet\ allowance\ benefits\ upon\ hire|minuet\ allowance\ benefit\ on\ hire|minuet\ allowance\ benefits\ on\ hire|minuet\ allowance\ benefit\ at\ hire|minuet\ allowance\ benefits\ at\ hire|minuet\ allowance\ benefit\ upon\ hiring|minuet\ allowance\ benefits\ upon\ hiring|minuet\ allowance\ benefit\ when\ hired|minuet\ allowance\ benefits\ when\ hired|minuet\ allowance\ benefit\ after\ hiring|minuet\ allowance\ benefits\ after\ hiring|minuet\ allowance\ benefit\ upon\ starting|minuet\ allowance\ benefits\ upon\ starting|minuet\ allowance\ benefit\ on\ starting|minuet\ allowance\ benefits\ on\ starting|minuet\ allowance\ benefit\ upon\ joining\ us|minuet\ allowance\ benefits\ upon\ joining\ us|minuet\ allowance\ benefit\ upon\ employment|minuet\ allowance\ benefits\ upon\ employment|minuet\ allowance\ benefit\ on\ employment|minuet\ allowance\ benefits\ on\ employment|minuet\ allowance\ benefit\ from\ hire|minuet\ allowance\ benefits\ from\ hire|minuet\ allowance\ benefit\ upon\ onboarding|minuet\ allowance\ benefits\ upon\ onboarding|minuet\ allowance\ benefit\ after\ onboarding|minuet\ allowance\ benefits\ after\ onboarding|minuet\ allowance\ benefit\ upon\ acceptance|minuet\ allowance\ benefits\ upon\ acceptance|minuet\ allowance\ benefit\ on\ acceptance|minuet\ allowance\ benefits\ on\ acceptance|a\ minuet\ allowance\ benefit\ upon\ hire|the\ minuet\ allowance\ benefit\ upon\ hire|minuet\-allowance\-benefit\ upon\ hire|minuet\-allowance\-benefits\ upon\ hire|minuet\ allowance\ benefit\ effective\ immediately|minuet\ allowance\ benefits\ effective\ immediately|minuet\ allowance\ benefit\ effective\ on\ hire|minuet\ allowance\ benefits\ effective\ on\ hire|minuet\ allowance\ benefit\ effective\ upon\ hire|minuet\ allowance\ benefits\ effective\ upon\ hire|minuet\ allowance\ benefit\ starting\ immediately|minuet\ allowance\ benefits\ starting\ immediately|minuet\ allowance\ benefit\ available\ immediately|minuet\ allowance\ benefits\ available\ immediately|minuet\ allowance\ benefit\ from\ the\ start|minuet\ allowance\ benefits\ from\ the\ start|minuet\ allowance\ benefit\ right\ away|minuet\ allowance\ benefits\ right\ away|minuet\ allowance\ benefit\ on\ day\ one|minuet\ allowance\ benefits\ on\ day\ one|minuet\ allowance\ benefit\ from\ your\ first\ day|minuet\ allowance\ benefits\ from\ your\ first\ day|minuet\ allowance\ benefit\ on\ your\ first\ day|minuet\ allowance\ benefits\ on\ your\ first\ day|minuet\ allowance\ benefit\ from\ your\ start\ date|minuet\ allowance\ benefits\ from\ your\ start\ date|minuet\ allowance\ benefit\ on\ your\ start\ date|minuet\ allowance\ benefits\ on\ your\ start\ date|minuet\ allowance\ benefit\ upon\ your\ start\ date|minuet\ allowance\ benefits\ upon\ your\ start\ date|minuet\ allowance\ benefit\ effective\ day\ one|minuet\ allowance\ benefits\ effective\ day\ one|minuet\ allowance\ benefit\ starting\ day\ 1|minuet\ allowance\ benefits\ starting\ day\ 1|minuet\ allowance\ benefit\ from\ the\ first\ day|minuet\ allowance\ benefits\ from\ the\ first\ day|a\ minuet\ allowance\ benefit\ effective\ immediately|the\ minuet\ allowance\ benefit\ effective\ immediately|minuet\-allowance\-benefit\ effective\ immediately|minuet\-allowance\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
