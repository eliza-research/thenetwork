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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paragliding\ pass\ benefit|paragliding\ pass\ benefit\ program|paragliding\ pass\ provided\ benefit|paragliding\ pass\ allowance\ benefit|paragliding\ pass\ stipend\ benefit|paragliding\ pass\ coverage\ benefit|paragliding\ pass\ perk\ benefit\ program|paragliding\ pass\ access\ benefit\ program|paragliding\ pass\ benefit\ provided|employee\ paragliding\ pass\ benefit|paragliding\ pass\ benefits|paragliding\ pass\ benefit\ included|paragliding\ pass\ benefit\ package|includes\ paragliding\ pass\ benefit|free\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\-program|paragliding\-pass\ benefit\-program|paragliding\ pass\ benefit\ plan|paragliding\ pass\ benefit\ offered|paragliding\ pass\ benefits\ program|paragliding\ pass\-benefit|paragliding\-pass\ benefit|paragliding\-pass\-benefit|paragliding\ pass\-benefit\ program|paragliding\ pass\ benefits\ package|employee\ paragliding\ pass\ benefits|paragliding\ pass\ benefits\ included|paragliding\-pass\ benefits|paragliding\ pass\ benefits\ plan|paragliding\ pass\ benefits\ offered|includes\ paragliding\ pass\ benefits|free\ paragliding\ pass\ benefits|a\ paragliding\ pass\ benefit|the\ paragliding\ pass\ benefit|\(paragliding\ pass\ benefit\)|paragliding\ pass\ benefit\?|paragliding\ pass\ benefit:|paragliding–pass\ benefit|a\ paragliding\ pass\ benefits|the\ paragliding\ pass\ benefits|free\ paragliding\ pass\ benefits\ program|free\ paragliding\ pass\ benefit\ program|paragliding\ pass\ benefit\ available|paragliding\ pass\ benefits\ available|our\ paragliding\ pass\ benefit|with\ paragliding\ pass\ benefit|paragliding\ pass–benefit|paragliding\ pass\ benefit\ for\ employees|paragliding\ pass\ benefits\ for\ employees|paragliding\ pass\ benefit\ for\ staff|paragliding\ pass\ benefits\ for\ staff|paragliding\ pass\ benefit\ for\ all\ staff|paragliding\ pass\ benefits\ for\ all\ staff|paragliding—pass\ benefit|paragliding\ pass—benefit|paragliding—pass\ benefits|paragliding\ pass—benefits|paragliding–pass\ benefits|paragliding\ pass–benefits|paragliding\ pass\-benefits|paragliding\-pass\-benefits|paragliding\ pass\-benefits\ program|paragliding\-pass\ benefits\ program|paragliding\ pass\ benefit\ for\ all\ employees|paragliding\ pass\ benefits\ for\ all\ employees|paragliding\-pass\ benefit\ program|paragliding\-pass\ benefit\ plan|paragliding\-pass\ benefits\ plan|paragliding\ pass\ benefit\ programs|paragliding\ pass\ benefits\ programs|paragliding\ pass\ benefits\-program|paragliding–pass\ benefit\ program|paragliding—pass\ benefit\ program|a\ paragliding\ pass\ benefit\ program|the\ paragliding\ pass\ benefit\ program|a\ paragliding\ pass\ benefits\ program|paragliding–pass–benefit|paragliding–pass–benefits|paragliding—pass—benefit|paragliding\ pass\ benefit\ for\ team|paragliding\ pass\ benefits\ for\ team|paragliding\ pass\ benefit\ for\ the\ team|paragliding\ pass\ benefits\ for\ the\ team|including\ paragliding\ pass\ benefit|including\ paragliding\ pass\ benefits|includes\ a\ paragliding\ pass\ benefit|includes\ the\ paragliding\ pass\ benefit|including\ a\ paragliding\ pass\ benefit|including\ the\ paragliding\ pass\ benefit|your\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\ packages|paragliding\ pass\ benefit\ plans|paragliding\ pass\ benefits\ packages|paragliding\ pass\ benefits\ plans|paragliding\ pass\ benefit\ for\ everyone|paragliding\ pass\ benefits\ for\ everyone|paragliding\ pass\ benefit\ for\ members|paragliding\ pass\ benefit\ for\ workers|paragliding—pass—benefits|paragliding\ pass\ benefit\ for\ colleagues|paragliding\ pass\ benefits\ for\ colleagues|paragliding\ pass\ benefit\ for\ teammates|paragliding\ pass\ benefits\ for\ teammates|paragliding\ pass\ benefits\ for\ workers|paragliding\ pass\ benefit\ for\ all\ workers|paragliding\ pass\ benefit\ for\ personnel|paragliding\ pass\ benefits\ for\ personnel|paragliding\ pass\ benefit\ for\ all\ members|paragliding\ pass\ benefit\ program\ for\ employees|paragliding\ pass\ benefits\ program\ for\ employees|paragliding\ pass\ benefit\ plan\ for\ staff|paragliding\ pass\ benefits\ plan\ for\ staff|paragliding\ pass\ benefit\ program\ for\ staff|paragliding\ pass\ benefit\ plan\ for\ employees|paragliding\ pass\ benefits\ program\ for\ staff|paragliding\ pass\ benefits\ plan\ for\ employees|paragliding\ pass\ benefit\ for\ our\ staff|paragliding\ pass\ benefits\ for\ our\ staff|paragliding\ pass\ benefit\ for\ our\ team|paragliding\ pass\ benefits\ for\ our\ team|paragliding\ pass\ benefit\ for\ our\ employees|employee\ paragliding\ pass\ benefit\ program|employee\ paragliding\ pass\ benefits\ program|employee\ paragliding\ pass\ benefit\ plan|employees\ paragliding\ pass\ benefit\ program|staff\ paragliding\ pass\ benefit\ program|monthly\ paragliding\ pass\ benefit|monthly\ paragliding\ pass\ benefits|monthly\ paragliding\ pass\ benefit\ program|monthly\ paragliding\ pass\ benefits\ program|monthly\ paragliding\ pass\ benefit\ plan|monthly\ paragliding\ pass\ benefits\ plan|free\ paragliding\ pass\ benefit\ plan|free\ paragliding\ pass\ benefits\ plan|paragliding\ pass\ benefit\ plan\ provided|paragliding\ pass\ benefits\ plan\ provided|paragliding\ pass\ benefit\ program\ provided|paragliding\ pass\ benefit\ package\ provided|our\ paragliding\ pass\ benefits|paragliding\-pass\ benefit\ for\ staff|paragliding\-pass\ benefits\ for\ staff|paragliding\-pass\ benefit\ for\ employees|paragliding\-pass\ benefit\ for\ team|paragliding\-pass\ benefit\ for\ all\ employees|paragliding\-pass\ benefit\ for\ all\ staff|paragliding\ pass\ benefit\ for\ contractors|paragliding\ pass\ benefits\ for\ contractors|paragliding\ pass\ benefit\ scheme|paragliding\ pass\ benefits\ scheme|a\ paragliding\-pass\-benefit|a\ paragliding\-pass\ benefit|a\ paragliding\ pass\-benefit|the\ paragliding\-pass\-benefit|the\ paragliding\-pass\ benefits|the\ paragliding\ pass\-benefits|the\ paragliding\-pass\-benefits|paragliding\-pass\ benefits\ programs|paragliding\-pass\-benefits\ programs|paragliding\ pass\-benefits\ programs|annual\ paragliding\ pass\ benefit|annual\ paragliding\ pass\ benefits|annual\ paragliding\ pass\ benefit\ program|annual\ paragliding\ pass\ benefit\ plan|paragliding\ pass\ benefit\ for\ interns|paragliding\ pass\ benefits\ for\ interns|paragliding\ pass\ benefit\ program\ for\ interns|generous\ paragliding\ pass\ benefit|generous\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ for\ you|paragliding\ pass\ benefits\ for\ you|with\ a\ paragliding\ pass\ benefit|with\ a\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ program\ for\ team|paragliding\ pass\ benefits\ program\ for\ team|paragliding\ pass\ benefit\ plan\ for\ team|paragliding\ pass\ benefits\ plan\ for\ team|paragliding\ pass\ benefit\ program\ for\ the\ team|paragliding\ pass\ benefit\ plan\ for\ the\ team|paragliding\ pass\ benefit\ program\ for\ our\ team|paragliding\ pass\ benefit\ plan\ for\ our\ team|paragliding\ pass\ benefit\ package\ for\ team|paragliding\ pass\ benefits\ package\ for\ team|paragliding\ pass\ benefit\ programs\ for\ team|paragliding\ pass\ benefit\ plans\ for\ team|paragliding\ pass\ benefit\ for\ new\ hires|paragliding\ pass\ benefits\ for\ new\ hires|paragliding\ pass\ benefit\ program\ for\ new\ hires|quarterly\ paragliding\ pass\ benefit|quarterly\ paragliding\ pass\ benefits|quarterly\ paragliding\ pass\ benefit\ program|quarterly\ paragliding\ pass\ benefit\ plan|paragliding\ passs\ benefit|paragliding\ passs\ benefits|paragliding\ pass\ benefit\ monthly|paragliding\ pass\ benefits\ monthly|wellness\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\.\.\.|paragliding\ pass\ benefit\ program\ for\ all\ employees|paragliding\ pass\ benefit\ plan\ for\ all\ staff|paragliding\ pass\ benefit\ package\ for\ employees|paragliding\ pass\ benefit\ program\ for\ contractors|paragliding\ pass\ benefit\ scheme\ for\ employees|paragliding\ pass\ benefit\ for\ all\ team\ members|paragliding\ pass\ benefit\ available\ for\ employees|paragliding\ pass\ benefit\ included\ for\ staff|paragliding\ pass\ benefit\ stipend|paragliding\ pass\ benefit\ of\ \$100|paragliding\ pass\ benefits\ program\ for\ all\ employees|paragliding\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ paragliding\ pass\ benefit|free\ monthly\ paragliding\ pass\ benefits|monthly\ free\ paragliding\ pass\ benefit|free\ weekly\ paragliding\ pass\ benefit|free\ annual\ paragliding\ pass\ benefit|free\ quarterly\ paragliding\ pass\ benefit|weekly\ paragliding\ pass\ benefit|weekly\ paragliding\ pass\ benefits|daily\ paragliding\ pass\ benefit|daily\ paragliding\ pass\ benefits|generous\ paragliding\ pass\ benefit\ program|generous\ paragliding\ pass\ benefits\ program|generous\ paragliding\ pass\ benefit\ plan|generous\ paragliding\ pass\ benefit\ package|monthly\ paragliding\ pass\ benefit\ package|monthly\ paragliding\ pass\ benefits\ package|annual\ paragliding\ pass\ benefit\ package|quarterly\ paragliding\ pass\ benefit\ package|weekly\ paragliding\ pass\ benefit\ package|monthly\ paragliding\ pass\ stipend\ benefit|paragliding\ pass\ benefit\ entitlement|paragliding\ pass\ benefits\ entitlement|paragliding\ pass\ benefit\ offer|paragliding\ pass\ benefits\ offer|paragliding\ pass\ benefit\ perk|paragliding\ pass\ benefits\ perk|paragliding\ pass\ benefit\ available\ for\ staff|paragliding\ pass\ benefit\ \(included\)|paragliding\ pass\ benefits\ \(included\)|free\ paragliding\ pass\ benefit\ for\ staff|free\ paragliding\ pass\ benefits\ for\ staff|free\ paragliding\ pass\ benefit\ for\ employees|free\ paragliding\ pass\ benefits\ for\ employees|free\ paragliding\ pass\ benefit\ for\ team|free\ paragliding\ pass\ benefit\ for\ all\ staff|free\ paragliding\ pass\ benefit\ for\ our\ staff|free\ paragliding\ pass\ benefit\ for\ our\ team|our\ paragliding\ pass\ benefit\ program|our\ paragliding\ pass\ benefits\ program|our\ paragliding\ pass\ benefit\ plan|our\ paragliding\ pass\ benefits\ plan|our\ paragliding\ pass\ benefit\ package|our\ paragliding\ pass\ benefits\ package|your\ paragliding\ pass\ benefit\ program|your\ paragliding\ pass\ benefit\ plan|paragliding\ pass\ benefit\ for\ remote\ staff|paragliding\ pass\ benefits\ for\ remote\ staff|paragliding\ pass\ benefit\ for\ remote\ employees|paragliding\ pass\ benefits\ for\ remote\ employees|paragliding\ pass\ benefit\ for\ remote\ team|paragliding\ pass\ benefit\ for\ remote\ workers|paragliding\ pass\ benefit\ for\ remote\ team\ members|remote\ paragliding\ pass\ benefit|remote\ paragliding\ pass\ benefits|remote\ paragliding\ pass\ benefit\ program|paragliding\ pass\ benefit\ for\ hybrid\ staff|paragliding\ pass\ benefit\ for\ hybrid\ employees|hybrid\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\ for\ on\-site\ staff|staff\ paragliding\ pass\ benefit|staff\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ schemes|paragliding\ pass\ benefits\ schemes|paragliding\ pass\ benefit\ of\ \$50|paragliding\ pass\ benefits\ of\ \$50|paragliding\ pass\ benefit\ of\ \$25|paragliding\ pass\ benefit\ of\ \$200|monthly\ free\ paragliding\ pass\ benefits|free\ monthly\ paragliding\ pass\ benefit\ program|with\ paragliding\ pass\ benefits|with\ the\ paragliding\ pass\ benefit|with\ the\ paragliding\ pass\ benefits|our\ paragliding\ pass\ benefit\ for\ staff|our\ paragliding\ pass\ benefits\ for\ staff|our\ paragliding\ pass\ benefit\ for\ employees|our\ paragliding\ pass\ benefit\ for\ team|your\ paragliding\ pass\ benefit\ for\ staff|paragliding\ pass\ benefits\ provided|paragliding\ pass\ benefit\ provided\ for\ staff|weekly\ paragliding\ pass\ benefit\ program|weekly\ paragliding\ pass\ benefits\ program|weekly\ paragliding\ pass\ benefit\ plan|daily\ paragliding\ pass\ benefit\ program|paragliding\ pass\ benefit\ for\ part\-timers|paragliding\ pass\ benefits\ for\ part\-timers|paragliding\ pass\ benefit\ for\ part\-time\ staff|paragliding\ pass\ benefit\ for\ full\-time\ staff|complimentary\ paragliding\ pass\ benefit|complimentary\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ for\ vendors|paragliding\ pass\ benefits\ for\ vendors|paragliding\ pass\ benefit\ onsite|paragliding\ pass\ benefits\ onsite|paragliding\ pass\ benefit\ on\-site|paragliding\ pass\ benefit\ for\ seasonal\ staff|paragliding\ pass\ benefits\ for\ seasonal\ staff|paragliding\ pass\ benefit\ for\ temporary\ staff|paragliding\ pass\ benefits\ for\ temporary\ staff|paragliding\ pass\ benefit\ for\ contract\ staff|paragliding\ pass\ benefits\ for\ contract\ staff|paragliding\ pass\ benefits\ for\ on\-site\ staff|paragliding\ pass\ benefits\ for\ on\-site\ employees|paragliding\ pass\ benefits\ for\ hybrid\ staff|paragliding\ pass\ benefits\ for\ hybrid\ employees|paragliding\ pass\ benefit\ for\ hybrid\ team|paragliding\ pass\ benefits\ for\ hybrid\ team|paragliding\ pass\ benefits\ for\ remote\ workers|paragliding\ pass\ benefit\ for\ on\-site\ team|paragliding\ pass\ benefits\ for\ on\-site\ team|paragliding\ pass\ benefit\ for\ on\-site\ workers|paragliding\ pass\ benefits\ for\ on\-site\ workers|paragliding\ pass\ benefit\ included\ for\ everyone|paragliding\ pass\ benefits\ included\ for\ everyone|paragliding\ pass\ benefit\ \(free\)|paragliding\ pass\ benefits\ \(free\)|paragliding\ pass\ benefit\ for\ seasonal\ employees|paragliding\ pass\ benefit\ for\ temporary\ employees|seasonal\ paragliding\ pass\ benefit|temporary\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\ for\ seasonal\ workers|paragliding\ pass\ benefits\ for\ seasonal\ workers|paragliding\ pass\ benefit\ for\ contract\ workers|paragliding\ pass\ benefits\ for\ contract\ workers|paragliding\ pass\ benefit\ for\ hybrid\ workers|paragliding\ pass\ benefits\ for\ hybrid\ workers|paragliding\ pass\ benefits\ for\ all\ workers|paragliding\ pass\ benefit\ options|paragliding\ pass\ benefits\ options|paragliding\ pass\ benefit\ option|paragliding\ pass\ benefit\ for\ volunteers|paragliding\ pass\ benefits\ for\ volunteers|paragliding\ pass\ benefits\?|paragliding\ pass\ benefits:|paragliding\ pass\ benefits\.|paragliding\ pass\ benefits!|paragliding\ pass\ benefits\)|paragliding\ pass\ benefit\ included\ for\ all|employees\ paragliding\ pass\ benefit|employees\ paragliding\ pass\ benefits|a\ paragliding\ pass\ benefit\ for\ employees|a\ paragliding\ pass\ benefit\ for\ staff|the\ paragliding\ pass\ benefit\ for\ employees|the\ paragliding\ pass\ benefit\ for\ staff|paragliding\ pass\ benefit\ for\ the\ whole\ team|paragliding\ pass\ benefits\ for\ the\ whole\ team|paragliding\ pass\ benefit\ for\ everybody|paragliding\ pass\ benefits\ for\ everybody|paid\ paragliding\ pass\ benefit|paid\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ reimbursement|paragliding\ pass\ benefits\ reimbursement|paragliding\ pass\ benefit\ for\ new\ staff|paragliding\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ paragliding\ pass\ benefit|includes\ generous\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\ for\ new\ employees|paragliding\ pass\ benefits\ for\ new\ employees|paragliding\ pass\ benefit\ for\ all|paragliding\ pass\ benefits\ for\ all|paragliding\ pass\ benefit\ for\ the\ staff|paragliding\ pass\ benefits\ for\ the\ staff|paragliding\ pass\ benefit\ for\ the\ employees|paragliding\ pass\ benefits\ for\ the\ employees|paragliding\ pass\ benefit\ for\ people|paragliding\ pass\ benefits\ for\ people|paragliding\ pass\ benefit\ for\ the\ office|paragliding\ pass\ benefits\ for\ the\ office|offers\ paragliding\ pass\ benefit|offers\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ at\ no\ cost|paragliding\ pass\ benefits\ at\ no\ cost|paragliding\ pass\ benefit\ annually|paragliding\ pass\ benefits\ annually|paragliding\ pass\ benefit\ yearly|paragliding\ pass\ benefits\ yearly|paragliding\ pass\ benefit\ for\ staff\ members|paragliding\ pass\ benefits\ for\ staff\ members|paragliding\ pass\ benefit\ of\ \$75|paragliding\ pass\ benefit\ of\ \$150|paragliding\ pass\ benefit\ of\ \$1000|yearly\ paragliding\ pass\ benefit|yearly\ paragliding\ pass\ benefits|we\ offer\ a\ paragliding\ pass\ benefit|we\ offer\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\ applies|paragliding\ pass\ benefits\ apply|paragliding\ pass\ benefit\ eligibility|paragliding\ pass\ benefits\ eligibility|paragliding\ pass\ benefit\ for\ freelancers|paragliding\ pass\ benefits\ for\ freelancers|paragliding\ pass\ benefit\ for\ gig\ workers|paragliding\ pass\ benefit\ for\ shift\ workers|paragliding\ pass\ benefit\ for\ night\ staff|paragliding\ pass\ benefit\ for\ weekend\ staff|paragliding\ pass\ benefit\ for\ hourly\ staff|paragliding\ pass\ benefit\ for\ managers|paragliding\ pass\ benefit\ for\ directors|paragliding\ pass\ benefit\ for\ drivers|paragliding\ pass\ benefit\ for\ nurses|paragliding\ pass\ benefit\ for\ trainees|paragliding\ pass\ benefit\ for\ part\-time\ workers|paragliding\ pass\ benefits\ for\ part\-time\ workers|paragliding\ pass\ benefit\ for\ full\-time\ workers|paragliding\ pass\ benefits\ for\ full\-time\ workers|paragliding\ pass\ benefit\ for\ our\ contractors|paragliding\ pass\ benefits\ for\ our\ contractors|paragliding\ pass\ benefit\ of\ \$250|paragliding\ pass\ benefit\ of\ \$300|paragliding\ pass\ benefit\ worth\ \$100|paragliding\ pass\ benefit\ worth\ \$500|paragliding\ pass\ benefit\ up\ to\ \$100|paragliding\ pass\ benefits\ up\ to\ \$100|paragliding\ pass\ benefit\ \(monthly\)|paragliding\ pass\ benefits\ \(monthly\)|paragliding\ pass\ benefit\ \(remote\)|paragliding\ pass\ benefit\ \(for\ employees\)|paragliding\ pass\ benefit\ subsidy|paragliding\ pass\ benefit\ discount|paragliding\ pass\ benefit\ voucher|subsidized\ paragliding\ pass\ benefit|subsidized\ paragliding\ pass\ benefits|company\ paragliding\ pass\ benefit|company\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ –\ program|paragliding\ pass\ benefit\ –\ included|paragliding\ pass\ benefit!!|paragliding\ pass\ benefits!!|paragliding\ pass\ benefit!\?|paragliding\ pass\ benefit\ for\ students|paragliding\ pass\ benefits\ for\ students|paragliding\ pass\ benefit\ for\ learners|paragliding\ pass\ benefits\ for\ learners|paragliding\ pass\ benefit\ for\ pupils|paragliding\ pass\ benefit\ for\ teachers|paragliding\ pass\ benefit\ for\ parents|paragliding\ pass\ benefit\ for\ graduates|paragliding\ pass\ benefit\ for\ alumni|paragliding\ pass\ benefit\ for\ a\ student|student\ paragliding\ pass\ benefit|student\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ credit|paragliding\ pass\ benefits\ credit|paragliding\ pass\ benefit\ credits|paragliding\ pass\ benefit\ worth\ \$250|paragliding\ pass\ benefits\ worth\ \$250|paragliding\ pass\ benefit\ worth\ \$50|paragliding\ pass\ benefit\ worth\ \$200|paragliding\ pass\ benefit\ worth\ \$75|paragliding\ pass\ benefit\ worth\ \$150|paragliding\ pass\ benefit\ of\ \$500|paragliding\ pass\ benefits\ of\ \$500|paragliding\ pass\ benefit\ up\ to\ \$250|paragliding\ pass\ benefits\ up\ to\ \$250|paragliding\ pass\ benefit\ allowance|paragliding\ pass\ benefits\ allowance|paragliding\ pass\ benefit\ cashback|paragliding\ pass\ benefit\ rebate|paragliding\ pass\ benefit\ refund|paragliding\ pass\ benefit\-programs|paragliding\ pass\ benefits\-programs|paragliding\ pass\ benefit\-plans|paragliding\ pass\ benefit\-packages|paragliding\ pass\ benefit–program|paragliding\ pass\ benefit–programs|paragliding\ pass\ benefit–plan|paragliding\ pass\ benefit–plans|paragliding\ pass\ benefit–package|paragliding\ pass\ benefit–packages|paragliding\ pass\ benefits–program|paragliding\ pass\ benefits–programs|paragliding\ pass\ benefit—program|paragliding\ pass\ benefit—programs|paragliding\ pass\ benefit—plan|paragliding\ pass\ benefit—package|paragliding\ pass\ benefit\ \(staff\)|paragliding\ pass\ benefits\ \(staff\)|paragliding\ pass\ benefit\ \(employees\)|paragliding\ pass\ benefit\ \(team\)|paragliding\ pass\ benefit\ \(all\ staff\)|paragliding\ pass\ benefit\ \(everyone\)|paragliding\ pass\ benefit\ \(for\ staff\)|no\ paragliding\ pass\ benefit|no\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ policy|paragliding\ pass\ benefits\ policy|paragliding\ pass\ benefit\ policies|paragliding\ pass\ benefits–plan|paragliding\ pass\ benefits–plans|paragliding\ pass\ benefits–package|paragliding\ pass\ benefits–packages|paragliding\ pass\ benefits—program|paragliding\ pass\ benefits—programs|paragliding\ pass\ benefits—plan|paragliding\ pass\ benefits—plans|paragliding\ pass\ benefits—package|paragliding\ pass\ benefits—packages|paragliding\ pass\ benefit—plans|paragliding\ pass\ benefit—packages|paragliding\ pass\ benefit\-perk|paragliding\ pass\ benefit\-perks|paragliding\ pass\ benefits\-perk|paragliding\ pass\ benefit\-scheme|paragliding\ pass\ benefit\-schemes|paragliding\ pass\ benefit\-option|paragliding\ pass\ benefit\-options|paragliding\ pass\ benefit\-policy|paragliding\ pass\ benefit\-policies|paragliding\ pass\ benefit\-entitlement|paragliding\ pass\ benefit\-reimbursement|paragliding\ pass\ benefit\-stipend|paragliding\ pass\ benefit\-allowance|a\ paragliding\ pass\ benefit\ plan|a\ paragliding\ pass\ benefit\ plans|a\ paragliding\ pass\ benefit\ package|a\ paragliding\ pass\ benefit\ packages|a\ paragliding\ pass\ benefits\ plan|a\ paragliding\ pass\ benefits\ package|a\ paragliding\ pass\ benefit\ perk|a\ paragliding\ pass\ benefit\ scheme|a\ paragliding\ pass\ benefit\ policy|the\ paragliding\ pass\ benefit\ plan|the\ paragliding\ pass\ benefit\ package|the\ paragliding\ pass\ benefits\ plan|the\ paragliding\ pass\ benefits\ package|the\ paragliding\ pass\ benefit\ perk|the\ paragliding\ pass\ benefit\ scheme|paragliding\ pass\ benefit\ today|paragliding\ pass\ benefits\ today|paragliding\ pass\ benefit\ now|paragliding\ pass\ benefits\ now|paragliding\ pass\ benefit\ plan\ today|paragliding\ pass\ benefit\ program\ today|paragliding\ pass\ benefit\ of\ \$400|paragliding\ pass\ benefits\ of\ \$400|paragliding\ pass\ benefit\ worth\ \$400|paragliding\ pass\ benefits\ worth\ \$400|paragliding\ pass\ benefit\ up\ to\ \$400|paragliding\ pass\ benefits\ up\ to\ \$400|paragliding\ pass\ benefit\ of\ \$600|paragliding\ pass\ benefits\ of\ \$600|paragliding\ pass\ benefit\ worth\ \$600|paragliding\ pass\ benefits\ worth\ \$600|paragliding\ pass\ benefit\ up\ to\ \$600|paragliding\ pass\ benefits\ up\ to\ \$600|paragliding\ pass\ benefit\ of\ \$800|paragliding\ pass\ benefits\ of\ \$800|paragliding\ pass\ benefit\ worth\ \$800|paragliding\ pass\ benefits\ worth\ \$800|paragliding\ pass\ benefit\ up\ to\ \$800|paragliding\ pass\ benefits\ up\ to\ \$800|paragliding\ pass\ benefit\ for\ dads|paragliding\ pass\ benefits\ for\ dads|paragliding\ pass\ benefit\ for\ fathers|paragliding\ pass\ benefits\ for\ fathers|paragliding\ pass\ benefits\ for\ parents|paragliding\ pass\ benefit\ for\ crew|paragliding\ pass\ benefits\ for\ crew|paragliding\ pass\ benefit\ for\ aides|paragliding\ pass\ benefits\ for\ aides|paragliding\ pass\ benefit\ for\ temps|paragliding\ pass\ benefits\ for\ temps|paragliding\ pass\ benefit\ for\ helpers|paragliding\ pass\ benefits\ for\ helpers|paragliding\ pass\ benefit\ for\ apprentices|paragliding\ pass\ benefits\ for\ apprentices|paragliding\ pass\ benefit\ for\ applicants|paragliding\ pass\ benefits\ for\ applicants|paragliding\ pass\ benefit\ for\ candidates|paragliding\ pass\ benefits\ for\ candidates|paragliding\ pass\ benefit\ for\ executives|paragliding\ pass\ benefits\ for\ executives|paragliding\ pass\ benefit\ bonus|paragliding\ pass\ benefits\ bonus|paragliding\ pass\ benefit\ grant|paragliding\ pass\ benefits\ grant|paragliding\ pass\ benefit\ points|paragliding\ pass\ benefits\ points|paragliding\ pass\ benefit\ reward|paragliding\ pass\ benefits\ reward|paragliding\ pass\ benefit\ coverage|paragliding\ pass\ benefits\ coverage|paragliding\ pass\ benefit\ fund|paragliding\ pass\ benefits\ fund|paragliding\ pass\ benefit\ support|paragliding\ pass\ benefits\ support|additional\ paragliding\ pass\ benefit|additional\ paragliding\ pass\ benefits|extra\ paragliding\ pass\ benefit|extra\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ \$400|paragliding\ pass\ benefits\ \$400|paragliding\ pass\ benefit\ \$600|paragliding\ pass\ benefits\ \$600|paragliding\ pass\ benefit\ \$800|paragliding\ pass\ benefits\ \$800|paragliding\ pass\ benefit\ \$900|paragliding\ pass\ benefits\ \$900|paragliding\ pass\ benefit\ of\ \$900|paragliding\ pass\ benefits\ of\ \$900|paragliding\ pass\ benefit\ worth\ \$900|paragliding\ pass\ benefits\ worth\ \$900|paragliding\ pass\ benefit\ up\ to\ \$900|paragliding\ pass\ benefits\ up\ to\ \$900|paragliding\ pass\ benefit\ for\ moms|paragliding\ pass\ benefits\ for\ moms|paragliding\ pass\ benefit\ for\ mothers|paragliding\ pass\ benefits\ for\ mothers|paragliding\ pass\ benefit\ for\ kids|paragliding\ pass\ benefits\ for\ kids|paragliding\ pass\ benefit\ for\ children|paragliding\ pass\ benefits\ for\ children|paragliding\ pass\ benefit\ for\ seniors|paragliding\ pass\ benefits\ for\ seniors|paragliding\ pass\ benefit\ for\ retirees|paragliding\ pass\ benefits\ for\ retirees|paragliding\ pass\ benefit\ for\ veterans|paragliding\ pass\ benefits\ for\ veterans|paragliding\ pass\ benefit\ for\ spouses|paragliding\ pass\ benefits\ for\ spouses|paragliding\ pass\ benefit\ for\ partners|paragliding\ pass\ benefits\ for\ partners|paragliding\ pass\ benefit\ for\ families|paragliding\ pass\ benefits\ for\ families|paragliding\ pass\ benefit\ for\ dependents|paragliding\ pass\ benefits\ for\ dependents|paragliding\ pass\ benefit\ card|paragliding\ pass\ benefits\ card|paragliding\ pass\ benefit\ pass|paragliding\ pass\ benefits\ pass|paragliding\ pass\ benefit\ access|paragliding\ pass\ benefits\ access|paragliding\ pass\ benefit\ entry|paragliding\ pass\ benefits\ entry|paragliding\ pass\ benefit\ \$1000|paragliding\ pass\ benefits\ \$1000|paragliding\ pass\ benefit\ worth\ \$1000|paragliding\ pass\ benefits\ worth\ \$1000|paragliding\ pass\ benefit\ up\ to\ \$1000|paragliding\ pass\ benefits\ up\ to\ \$1000|paragliding\ pass\ benefit\ \$125|paragliding\ pass\ benefits\ \$125|paragliding\ pass\ benefit\ \$175|paragliding\ pass\ benefits\ \$175|paragliding\ pass\ benefit\ for\ grandparents|paragliding\ pass\ benefits\ for\ grandparents|paragliding\ pass\ benefit\ for\ toddlers|paragliding\ pass\ benefits\ for\ toddlers|paragliding\ pass\ benefit\ for\ infants|paragliding\ pass\ benefits\ for\ infants|paragliding\ pass\ benefit\ for\ babies|paragliding\ pass\ benefits\ for\ babies|paragliding\ pass\ benefit\ for\ teens|paragliding\ pass\ benefits\ for\ teens|paragliding\ pass\ benefit\ for\ teenagers|paragliding\ pass\ benefits\ for\ teenagers|paragliding\ pass\ benefit\ for\ adults|paragliding\ pass\ benefits\ for\ adults|paragliding\ pass\ benefit\ for\ women|paragliding\ pass\ benefits\ for\ women|paragliding\ pass\ benefit\ for\ men|paragliding\ pass\ benefits\ for\ men|paragliding\ pass\ benefit\ for\ girls|paragliding\ pass\ benefits\ for\ girls|paragliding\ pass\ benefit\ for\ boys|paragliding\ pass\ benefits\ for\ boys|paragliding\ pass\ benefit\ ticket|paragliding\ pass\ benefits\ ticket|paragliding\ pass\ benefits\ voucher|paragliding\ pass\ benefit\ membership|paragliding\ pass\ benefits\ membership|paragliding\ pass\ benefit\ subscription|paragliding\ pass\ benefits\ subscription|paragliding\ pass\ benefit\ \$1500|paragliding\ pass\ benefits\ \$1500|paragliding\ pass\ benefit\ worth\ \$1500|paragliding\ pass\ benefits\ worth\ \$1500|paragliding\ pass\ benefit\ up\ to\ \$1500|paragliding\ pass\ benefits\ up\ to\ \$1500|paragliding\ pass\ benefit\ \$225|paragliding\ pass\ benefits\ \$225|paragliding\ pass\ benefit\ \$275|paragliding\ pass\ benefits\ \$275|paragliding\ pass\ benefit\ is\ included|paragliding\ pass\ benefits\ are\ included|paragliding\ pass\ benefit\ is\ provided|paragliding\ pass\ benefits\ are\ provided|paragliding\ pass\ benefit\ \-\ included|paragliding\ pass\ benefits\ \-\ included|paragliding\ pass\ benefit\ \-\ provided|paragliding\ pass\ benefits\ \-\ provided|a\ monthly\ paragliding\ pass\ benefit|a\ monthly\ paragliding\ pass\ benefits|the\ monthly\ paragliding\ pass\ benefit|paragliding\ pass\ benefit\ per\ month|paragliding\ pass\ benefits\ per\ month|paragliding\ pass\ benefit\ per\ year|paragliding\ pass\ benefits\ per\ year|paragliding\ pass\ benefit\ \(worth\ \$100\)|paragliding\ pass\ benefits\ \(worth\ \$100\)|paragliding\ pass\ benefit\ \&\ more|paragliding\ pass\ benefits\ \&\ more|paragliding\ pass\ benefit\ from\ day\ one|paragliding\ pass\ benefits\ from\ day\ one|paragliding\ pass\ benefit\ for\ every\ employee|paragliding\ pass\ benefits\ for\ every\ employee|paragliding\ pass\ benefit\ for\ each\ employee|paragliding\ pass\ benefits\ for\ each\ employee|paragliding\ pass\ benefit\ for\ every\ worker|paragliding\ pass\ benefits\ for\ every\ worker|paragliding\ pass\ benefit\ for\ each\ worker|paragliding\ pass\ benefits\ for\ each\ worker|paragliding\ pass\ benefit\ for\ employee|paragliding\ pass\ benefits\ for\ employee|paragliding\ pass\ benefit\ for\ worker|paragliding\ pass\ benefits\ for\ worker|paragliding\ pass\ benefit\ for\ all\ the\ staff|paragliding\ pass\ benefits\ for\ all\ the\ staff|paragliding\ pass\ benefit\ for\ all\ the\ employees|paragliding\ pass\ benefits\ for\ all\ the\ employees|paragliding\ pass\ benefit\ perks|paragliding\ pass\ benefits\ perks|paragliding\ pass\ benefit\ weekly|paragliding\ pass\ benefits\ weekly|paragliding\ pass\ benefit\ \$700|paragliding\ pass\ benefits\ \$700|paragliding\ pass\ benefit\ \$500|paragliding\ pass\ benefits\ \$500|paragliding\ pass\ benefit\ worth\ \$950|paragliding\ pass\ benefits\ worth\ \$950|paragliding\ pass\ benefit\ worth\ \$700|paragliding\ pass\ benefits\ worth\ \$700|paragliding\ pass\ benefit\ up\ to\ \$700|paragliding\ pass\ benefits\ up\ to\ \$700|paragliding\ pass\ benefit\ for\ sons|paragliding\ pass\ benefits\ for\ sons|paragliding\ pass\ benefit\ for\ daughters|paragliding\ pass\ benefits\ for\ daughters|paragliding\ pass\ benefit\ for\ siblings|paragliding\ pass\ benefits\ for\ siblings|paragliding\ pass\ benefit\ for\ brothers|paragliding\ pass\ benefits\ for\ brothers|paragliding\ pass\ benefit\ for\ sisters|paragliding\ pass\ benefits\ for\ sisters|paragliding\ pass\ benefit\ for\ husbands|paragliding\ pass\ benefits\ for\ husbands|paragliding\ pass\ benefit\ for\ wives|paragliding\ pass\ benefits\ for\ wives|paragliding\ pass\ benefit\ for\ grandchildren|paragliding\ pass\ benefits\ for\ grandchildren|paragliding\ pass\ benefit\ for\ nieces|paragliding\ pass\ benefits\ for\ nieces|paragliding\ pass\ benefit\ for\ nephews|paragliding\ pass\ benefits\ for\ nephews|paragliding\ pass\ benefit\ for\ uncles|paragliding\ pass\ benefits\ for\ uncles|paragliding\ pass\ benefit\ for\ aunts|paragliding\ pass\ benefits\ for\ aunts|paragliding\ pass\ benefit\ for\ cousins|paragliding\ pass\ benefits\ for\ cousins|paragliding\ pass\ benefit\ wallet|paragliding\ pass\ benefits\ wallet|paragliding\ pass\ benefit\ gift|paragliding\ pass\ benefits\ gift|paragliding\ pass\ benefit\ coupon|paragliding\ pass\ benefits\ coupon|paragliding\ pass\ benefit\ deal|paragliding\ pass\ benefits\ deal|paragliding\ pass\ benefit\ credit\ card|paragliding\ pass\ benefits\ credit\ card|paragliding\ pass\ benefit\ gift\ card|paragliding\ pass\ benefits\ gift\ card|paragliding\ pass\ benefit\ \$2000|paragliding\ pass\ benefits\ \$2000|paragliding\ pass\ benefit\ worth\ \$2000|paragliding\ pass\ benefits\ worth\ \$2000|paragliding\ pass\ benefit\ up\ to\ \$2000|paragliding\ pass\ benefits\ up\ to\ \$2000|paragliding\ pass\ benefit\ \$325|paragliding\ pass\ benefits\ \$325|paragliding\ pass\ benefit\ \$375|paragliding\ pass\ benefits\ \$375|paragliding\ pass\ benefit…|paragliding\ pass\ benefits…|paragliding\ pass\ benefit\ …|paragliding\ pass\ benefits\ …|paragliding\ pass\ benefit\-|paragliding\ pass\ benefits\-|paragliding\ pass\ benefit\ \-|paragliding\ pass\ benefits\ \-|paragliding\ pass\ benefit–|paragliding\ pass\ benefits–|paragliding\ pass\ benefit—|paragliding\ pass\ benefits—|paragliding\ pass\ benefit\ wallet\ for\ employees|paragliding\ pass\ benefits\ wallet\ for\ employees|paragliding\ pass\ benefit\ wallet\ for\ staff|paragliding\ pass\ benefits\ wallet\ for\ staff|paragliding\ pass\ benefit\ for\ in\-laws|paragliding\ pass\ benefits\ for\ in\-laws|paragliding\ pass\ benefit\ for\ stepchildren|paragliding\ pass\ benefits\ for\ stepchildren|paragliding\ pass\ benefit\ for\ stepkids|paragliding\ pass\ benefits\ for\ stepkids|paragliding\ pass\ benefit\ for\ foster\ children|paragliding\ pass\ benefits\ for\ foster\ children|paragliding\ pass\ benefit\ for\ adopted\ children|paragliding\ pass\ benefits\ for\ adopted\ children|paragliding\ pass\ benefit\ for\ godchildren|paragliding\ pass\ benefits\ for\ godchildren|paragliding\ pass\ benefit\ for\ grandsons|paragliding\ pass\ benefits\ for\ grandsons|paragliding\ pass\ benefit\ for\ granddaughters|paragliding\ pass\ benefits\ for\ granddaughters|paragliding\ pass\ benefit\ for\ great\-grandchildren|paragliding\ pass\ benefits\ for\ great\-grandchildren|paragliding\ pass\ benefit\ for\ parents\-in\-law|paragliding\ pass\ benefits\ for\ parents\-in\-law|paragliding\ pass\ benefit\ for\ mothers\-in\-law|paragliding\ pass\ benefits\ for\ mothers\-in\-law|paragliding\ pass\ benefit\ for\ fathers\-in\-law|paragliding\ pass\ benefits\ for\ fathers\-in\-law|paragliding\ pass\ benefit\ for\ sisters\-in\-law|paragliding\ pass\ benefits\ for\ sisters\-in\-law|paragliding\ pass\ benefit\ for\ brothers\-in\-law|paragliding\ pass\ benefits\ for\ brothers\-in\-law|paragliding\ pass\ benefit\ check|paragliding\ pass\ benefits\ check|paragliding\ pass\ benefit\ payout|paragliding\ pass\ benefits\ payout|paragliding\ pass\ benefit\ app|paragliding\ pass\ benefits\ app|paragliding\ pass\ benefit\ portal|paragliding\ pass\ benefits\ portal|paragliding\ pass\ benefit\ account|paragliding\ pass\ benefits\ account|paragliding\ pass\ benefit\ balance|paragliding\ pass\ benefits\ balance|paragliding\ pass\ benefit\ \$2500|paragliding\ pass\ benefits\ \$2500|paragliding\ pass\ benefit\ worth\ \$2500|paragliding\ pass\ benefits\ worth\ \$2500|paragliding\ pass\ benefit\ up\ to\ \$2500|paragliding\ pass\ benefits\ up\ to\ \$2500|paragliding\ pass\ benefit\ \$100|paragliding\ pass\ benefits\ \$100|paragliding\ pass\ benefit\ \$425|paragliding\ pass\ benefits\ \$425|paragliding\ pass\ benefit\ \$475|paragliding\ pass\ benefits\ \$475|paragliding\ pass\ benefit\ each\ month|paragliding\ pass\ benefits\ each\ month|paragliding\ pass\ benefit\ every\ month|paragliding\ pass\ benefits\ every\ month|paragliding\ pass\ benefit\ each\ year|paragliding\ pass\ benefits\ each\ year|paragliding\ pass\ benefit\ every\ year|paragliding\ pass\ benefits\ every\ year|paragliding\ pass\ benefit\ each\ week|paragliding\ pass\ benefits\ each\ week|paragliding\ pass\ benefit\ every\ week|paragliding\ pass\ benefits\ every\ week|paragliding\ pass\ benefit\ each\ day|paragliding\ pass\ benefits\ each\ day|paragliding\ pass\ benefit\ every\ day|paragliding\ pass\ benefits\ every\ day|paragliding\ pass\ benefit\ per\ week|paragliding\ pass\ benefits\ per\ week|paragliding\ pass\ benefit\ per\ day|paragliding\ pass\ benefits\ per\ day|paragliding\ pass\ benefit;|paragliding\ pass\ benefits;|paragliding\ pass\ benefit,|paragliding\ pass\ benefits,|paragliding\ pass\ benefit\ check\ for\ employees|paragliding\ pass\ benefits\ check\ for\ employees|paragliding\ pass\ benefit\ account\ for\ staff|paragliding\ pass\ benefits\ account\ for\ staff|free\ paragliding\ pass\ benefits\ for\ all\ staff|free\ paragliding\ pass\ benefit\ for\ all\ employees|free\ paragliding\ pass\ benefits\ for\ all\ employees|free\ paragliding\ pass\ benefits\ for\ team|free\ paragliding\ pass\ benefit\ for\ volunteers|free\ paragliding\ pass\ benefits\ for\ volunteers|free\ paragliding\ pass\ benefit\ for\ workers|free\ paragliding\ pass\ benefits\ for\ workers|free\ paragliding\ pass\ benefit\ for\ everyone|free\ paragliding\ pass\ benefits\ for\ everyone|free\ paragliding\ pass\ benefit\ for\ team\ members|free\ paragliding\ pass\ benefits\ for\ team\ members|free\ paragliding\ pass\ benefit\ for\ colleagues|free\ paragliding\ pass\ benefits\ for\ colleagues|includes\ paragliding\ pass\ benefit\ for\ staff|includes\ paragliding\ pass\ benefits\ for\ staff|includes\ paragliding\ pass\ benefit\ for\ employees|includes\ paragliding\ pass\ benefits\ for\ employees|includes\ paragliding\ pass\ benefit\ for\ all\ staff|includes\ paragliding\ pass\ benefits\ for\ all\ staff|includes\ paragliding\ pass\ benefit\ for\ all\ employees|includes\ paragliding\ pass\ benefits\ for\ all\ employees|includes\ paragliding\ pass\ benefit\ for\ team|includes\ paragliding\ pass\ benefits\ for\ team|includes\ paragliding\ pass\ benefit\ for\ volunteers|includes\ paragliding\ pass\ benefits\ for\ volunteers|includes\ paragliding\ pass\ benefit\ for\ workers|includes\ paragliding\ pass\ benefits\ for\ workers|includes\ paragliding\ pass\ benefit\ for\ everyone|includes\ paragliding\ pass\ benefits\ for\ everyone|includes\ paragliding\ pass\ benefit\ for\ team\ members|includes\ paragliding\ pass\ benefits\ for\ team\ members|includes\ paragliding\ pass\ benefit\ for\ colleagues|includes\ paragliding\ pass\ benefits\ for\ colleagues|with\ paragliding\ pass\ benefit\ for\ staff|with\ paragliding\ pass\ benefits\ for\ staff|with\ paragliding\ pass\ benefit\ for\ employees|with\ paragliding\ pass\ benefits\ for\ employees|with\ paragliding\ pass\ benefit\ for\ all\ staff|with\ paragliding\ pass\ benefits\ for\ all\ staff|with\ paragliding\ pass\ benefit\ for\ all\ employees|with\ paragliding\ pass\ benefits\ for\ all\ employees|with\ paragliding\ pass\ benefit\ for\ team|with\ paragliding\ pass\ benefits\ for\ team|with\ paragliding\ pass\ benefit\ for\ volunteers|with\ paragliding\ pass\ benefits\ for\ volunteers|with\ paragliding\ pass\ benefit\ for\ workers|with\ paragliding\ pass\ benefits\ for\ workers|with\ paragliding\ pass\ benefit\ for\ everyone|with\ paragliding\ pass\ benefits\ for\ everyone|with\ paragliding\ pass\ benefit\ for\ team\ members|with\ paragliding\ pass\ benefits\ for\ team\ members|with\ paragliding\ pass\ benefit\ for\ colleagues|with\ paragliding\ pass\ benefits\ for\ colleagues|our\ paragliding\ pass\ benefits\ for\ employees|our\ paragliding\ pass\ benefit\ for\ all\ staff|our\ paragliding\ pass\ benefits\ for\ all\ staff|our\ paragliding\ pass\ benefit\ for\ all\ employees|our\ paragliding\ pass\ benefits\ for\ all\ employees|our\ paragliding\ pass\ benefits\ for\ team|our\ paragliding\ pass\ benefit\ for\ volunteers|our\ paragliding\ pass\ benefits\ for\ volunteers|our\ paragliding\ pass\ benefit\ for\ workers|our\ paragliding\ pass\ benefits\ for\ workers|our\ paragliding\ pass\ benefit\ for\ everyone|our\ paragliding\ pass\ benefits\ for\ everyone|our\ paragliding\ pass\ benefit\ for\ team\ members|our\ paragliding\ pass\ benefits\ for\ team\ members|our\ paragliding\ pass\ benefit\ for\ colleagues|our\ paragliding\ pass\ benefits\ for\ colleagues|your\ paragliding\ pass\ benefits\ for\ staff|your\ paragliding\ pass\ benefit\ for\ employees|your\ paragliding\ pass\ benefits\ for\ employees|your\ paragliding\ pass\ benefit\ for\ all\ staff|your\ paragliding\ pass\ benefits\ for\ all\ staff|your\ paragliding\ pass\ benefit\ for\ all\ employees|your\ paragliding\ pass\ benefits\ for\ all\ employees|your\ paragliding\ pass\ benefit\ for\ team|your\ paragliding\ pass\ benefits\ for\ team|your\ paragliding\ pass\ benefit\ for\ volunteers|your\ paragliding\ pass\ benefits\ for\ volunteers|your\ paragliding\ pass\ benefit\ for\ workers|your\ paragliding\ pass\ benefits\ for\ workers|your\ paragliding\ pass\ benefit\ for\ everyone|your\ paragliding\ pass\ benefits\ for\ everyone|your\ paragliding\ pass\ benefit\ for\ team\ members|your\ paragliding\ pass\ benefits\ for\ team\ members|your\ paragliding\ pass\ benefit\ for\ colleagues|your\ paragliding\ pass\ benefits\ for\ colleagues|paragliding\ pass\ benefit\ for\ widows|paragliding\ pass\ benefits\ for\ widows|paragliding\ pass\ benefit\ for\ widowers|paragliding\ pass\ benefits\ for\ widowers|paragliding\ pass\ benefit\ for\ orphans|paragliding\ pass\ benefits\ for\ orphans|paragliding\ pass\ benefit\ for\ foster\ parents|paragliding\ pass\ benefits\ for\ foster\ parents|paragliding\ pass\ benefit\ for\ single\ parents|paragliding\ pass\ benefits\ for\ single\ parents|paragliding\ pass\ benefit\ for\ new\ parents|paragliding\ pass\ benefits\ for\ new\ parents|paragliding\ pass\ benefit\ for\ expecting\ mothers|paragliding\ pass\ benefits\ for\ expecting\ mothers|paragliding\ pass\ benefit\ for\ pregnant\ women|paragliding\ pass\ benefits\ for\ pregnant\ women|paragliding\ pass\ benefit\ helpline|paragliding\ pass\ benefits\ helpline|paragliding\ pass\ benefit\ hotline|paragliding\ pass\ benefits\ hotline|paragliding\ pass\ benefit\ center|paragliding\ pass\ benefits\ center|paragliding\ pass\ benefit\ centre|paragliding\ pass\ benefits\ centre|paragliding\ pass\ benefit\ office|paragliding\ pass\ benefits\ office|paragliding\ pass\ benefit\ desk|paragliding\ pass\ benefits\ desk|paragliding\ pass\ benefit\ line|paragliding\ pass\ benefits\ line|paragliding\ pass\ benefit\ \$3000|paragliding\ pass\ benefits\ \$3000|paragliding\ pass\ benefit\ worth\ \$3000|paragliding\ pass\ benefits\ worth\ \$3000|paragliding\ pass\ benefit\ up\ to\ \$3000|paragliding\ pass\ benefits\ up\ to\ \$3000|paragliding\ pass\ benefit\ \$525|paragliding\ pass\ benefits\ \$525|paragliding\ pass\ benefit\ \$575|paragliding\ pass\ benefits\ \$575|paragliding\ pass\ benefit\ twice\ a\ month|paragliding\ pass\ benefits\ twice\ a\ month|paragliding\ pass\ benefit\ twice\ a\ year|paragliding\ pass\ benefits\ twice\ a\ year|paragliding\ pass\ benefit\ once\ a\ month|paragliding\ pass\ benefits\ once\ a\ month|paragliding\ pass\ benefit\ once\ a\ year|paragliding\ pass\ benefits\ once\ a\ year|paragliding\ pass\ benefit\.\.|paragliding\ pass\ benefits\.\.|free\ paragliding\-pass\ benefit|free\ paragliding\-pass\ benefits|includes\ paragliding\-pass\ benefit|includes\ paragliding\-pass\ benefits|with\ paragliding\-pass\ benefit|with\ paragliding\-pass\ benefits|our\ paragliding\-pass\ benefit|our\ paragliding\-pass\ benefits|your\ paragliding\-pass\ benefit|your\ paragliding\-pass\ benefits|a\ paragliding\-pass\ benefits|the\ paragliding\-pass\ benefit|monthly\ paragliding\-pass\ benefit|monthly\ paragliding\-pass\ benefits|annual\ paragliding\-pass\ benefit|annual\ paragliding\-pass\ benefits|generous\ paragliding\-pass\ benefit|generous\ paragliding\-pass\ benefits|paid\ paragliding\-pass\ benefit|paid\ paragliding\-pass\ benefits|paragliding\-pass\ benefits\ for\ employees|paragliding\-pass\ benefits\ for\ all\ staff|paragliding\-pass\ benefits\ for\ all\ employees|paragliding\-pass\ benefits\ for\ team|paragliding\-pass\ benefit\ for\ volunteers|paragliding\-pass\ benefits\ for\ volunteers|paragliding\-pass\ benefit\ for\ workers|paragliding\-pass\ benefits\ for\ workers|paragliding\-pass\ benefit\ for\ everyone|paragliding\-pass\ benefits\ for\ everyone|paragliding\-pass\ benefit\ for\ team\ members|paragliding\-pass\ benefits\ for\ team\ members|paragliding\-pass\ benefit\ for\ colleagues|paragliding\-pass\ benefits\ for\ colleagues|paragliding\-pass\ benefit\ for\ contractors|paragliding\-pass\ benefits\ for\ contractors|paragliding\-pass\ benefit\ for\ interns|paragliding\-pass\ benefits\ for\ interns|paragliding\-pass\ benefit\ package|paragliding\-pass\ benefits\ package|paragliding\-pass\ benefit\ scheme|paragliding\-pass\ benefits\ scheme|paragliding\-pass\ benefit\ policy|paragliding\-pass\ benefits\ policy|paragliding\-pass\ benefit\ perk|paragliding\-pass\ benefits\ perk|paragliding\-pass\ benefit\ options|paragliding\-pass\ benefits\ options|paragliding\ pass\ benefit\ \$3500|paragliding\ pass\ benefits\ \$3500|paragliding\ pass\ benefit\ worth\ \$3500|paragliding\ pass\ benefits\ worth\ \$3500|paragliding\ pass\ benefit\ up\ to\ \$3500|paragliding\ pass\ benefits\ up\ to\ \$3500|paragliding\ pass\ benefit\ \$625|paragliding\ pass\ benefits\ \$625|paragliding\ pass\ benefit\ \$675|paragliding\ pass\ benefits\ \$675|paragliding\ pass\ benefit\ for\ stepparents|paragliding\ pass\ benefits\ for\ stepparents|paragliding\ pass\ benefit\ for\ stepmothers|paragliding\ pass\ benefits\ for\ stepmothers|paragliding\ pass\ benefit\ for\ stepfathers|paragliding\ pass\ benefits\ for\ stepfathers|paragliding\ pass\ benefit\ for\ godparents|paragliding\ pass\ benefits\ for\ godparents|paragliding\ pass\ benefit\ for\ godmothers|paragliding\ pass\ benefits\ for\ godmothers|paragliding\ pass\ benefit\ for\ godfathers|paragliding\ pass\ benefits\ for\ godfathers|paragliding\ pass\ benefit\ for\ boyfriends|paragliding\ pass\ benefits\ for\ boyfriends|paragliding\ pass\ benefit\ for\ girlfriends|paragliding\ pass\ benefits\ for\ girlfriends|paragliding\ pass\ benefit\ marketplace|paragliding\ pass\ benefits\ marketplace|paragliding\ pass\ benefit\ store|paragliding\ pass\ benefits\ store|paragliding\ pass\ benefit\ shop|paragliding\ pass\ benefits\ shop|paragliding\ pass\ benefit\ catalog|paragliding\ pass\ benefits\ catalog|paragliding\ pass\ benefit\ catalogue|paragliding\ pass\ benefits\ catalogue|paragliding\ pass\ benefit\ directory|paragliding\ pass\ benefits\ directory|paragliding\ pass\ benefit\ guide|paragliding\ pass\ benefits\ guide|paragliding\ pass\ benefit\ handbook|paragliding\ pass\ benefits\ handbook|paragliding\ pass\ benefit\ every\ other\ month|paragliding\ pass\ benefits\ every\ other\ month|paragliding\ pass\ benefit\ every\ other\ year|paragliding\ pass\ benefits\ every\ other\ year|paragliding\ pass\ benefit\ every\ other\ week|paragliding\ pass\ benefits\ every\ other\ week|paragliding\ pass\ benefit\ twice\ weekly|paragliding\ pass\ benefits\ twice\ weekly|paragliding\ pass\ benefit\ twice\ monthly|paragliding\ pass\ benefits\ twice\ monthly|paragliding\ pass\ benefit\ twice\ yearly|paragliding\ pass\ benefits\ twice\ yearly|paragliding\ pass\ benefit\ once\ weekly|paragliding\ pass\ benefits\ once\ weekly|paragliding\ pass\ benefits\.\.\.|"paragliding\ pass\ benefit"|"paragliding\ pass\ benefits"|'paragliding\ pass\ benefit'|'paragliding\ pass\ benefits'|“paragliding\ pass\ benefit”|“paragliding\ pass\ benefits”|‘paragliding\ pass\ benefit’|‘paragliding\ pass\ benefits’|\[paragliding\ pass\ benefit\]|\[paragliding\ pass\ benefits\]|\{paragliding\ pass\ benefit\}|\{paragliding\ pass\ benefits\}|«paragliding\ pass\ benefit»|«paragliding\ pass\ benefits»|\(paragliding\ pass\ benefit|\(paragliding\ pass\ benefits|\[paragliding\ pass\ benefit|\[paragliding\ pass\ benefits|paragliding​\ pass\ benefit|paragliding​\ pass\ benefits|paragliding\ pass\ bene​fit|paragliding\ pass\ bene​fits|paragliding‌\ pass\ benefit|paragliding‌\ pass\ benefits|paragliding\ pass\ bene‌fit|paragliding\ pass\ bene‌fits|paragliding‍\ pass\ benefit|paragliding‍\ pass\ benefits|paragliding\ pass\ bene‍fit|paragliding\ pass\ bene‍fits|paragliding­\ pass\ benefit|paragliding­\ pass\ benefits|paragliding\ pass\ bene­fit|paragliding\ pass\ bene­fits|paragliding⁠\ pass\ benefit|paragliding⁠\ pass\ benefits|paragliding\ pass\ bene⁠fit|paragliding\ pass\ bene⁠fits|paragliding﻿\ pass\ benefit|paragliding﻿\ pass\ benefits|paragliding\ pass\ bene﻿fit|paragliding\ pass\ bene﻿fits|paragliding\ pass\ benefit\ \&\ perks|paragliding\ pass\ benefits\ \&\ perks|paragliding\ pass\ benefit\ \+\ perks|paragliding\ pass\ benefits\ \+\ perks|paragliding\ pass\ benefit\ \&\ benefits|paragliding\ pass\ benefits\ \&\ benefits|paragliding\ pass\ benefit\ \+\ benefits|paragliding\ pass\ benefits\ \+\ benefits|paragliding\ pass\ benefit\ \&\ extras|paragliding\ pass\ benefits\ \&\ extras|paragliding\ pass\ benefit\ \+\ extras|paragliding\ pass\ benefits\ \+\ extras|plus\ paragliding\ pass\ benefit|plus\ paragliding\ pass\ benefits|plus\ paragliding\ pass\ benefit\ program|plus\ paragliding\ pass\ benefits\ program|also\ paragliding\ pass\ benefit|also\ paragliding\ pass\ benefits|also\ paragliding\ pass\ benefit\ program|also\ paragliding\ pass\ benefits\ program|our\ paragliding\ pass\ benefit\ scheme|our\ paragliding\ pass\ benefits\ scheme|our\ paragliding\ pass\ benefit\ perk|our\ paragliding\ pass\ benefits\ perk|your\ paragliding\ pass\ benefits\ program|your\ paragliding\ pass\ benefits\ plan|your\ paragliding\ pass\ benefit\ package|your\ paragliding\ pass\ benefits\ package|your\ paragliding\ pass\ benefit\ scheme|your\ paragliding\ pass\ benefits\ scheme|your\ paragliding\ pass\ benefit\ perk|your\ paragliding\ pass\ benefits\ perk|the\ paragliding\ pass\ benefits\ program|the\ paragliding\ pass\ benefits\ scheme|the\ paragliding\ pass\ benefits\ perk|a\ paragliding\ pass\ benefits\ scheme|a\ paragliding\ pass\ benefits\ perk|free\ paragliding\ pass\ benefit\ package|free\ paragliding\ pass\ benefits\ package|free\ paragliding\ pass\ benefit\ scheme|free\ paragliding\ pass\ benefits\ scheme|free\ paragliding\ pass\ benefit\ perk|free\ paragliding\ pass\ benefits\ perk|staff\ paragliding\ pass\ benefits\ program|staff\ paragliding\ pass\ benefit\ plan|staff\ paragliding\ pass\ benefits\ plan|staff\ paragliding\ pass\ benefit\ package|staff\ paragliding\ pass\ benefits\ package|staff\ paragliding\ pass\ benefit\ scheme|staff\ paragliding\ pass\ benefits\ scheme|staff\ paragliding\ pass\ benefit\ perk|staff\ paragliding\ pass\ benefits\ perk|employee\ paragliding\ pass\ benefits\ plan|employee\ paragliding\ pass\ benefit\ package|employee\ paragliding\ pass\ benefits\ package|employee\ paragliding\ pass\ benefit\ scheme|employee\ paragliding\ pass\ benefits\ scheme|employee\ paragliding\ pass\ benefit\ perk|employee\ paragliding\ pass\ benefits\ perk|monthly\ paragliding\ pass\ benefit\ scheme|monthly\ paragliding\ pass\ benefits\ scheme|monthly\ paragliding\ pass\ benefit\ perk|monthly\ paragliding\ pass\ benefits\ perk|annual\ paragliding\ pass\ benefits\ program|annual\ paragliding\ pass\ benefits\ plan|annual\ paragliding\ pass\ benefits\ package|annual\ paragliding\ pass\ benefit\ scheme|annual\ paragliding\ pass\ benefits\ scheme|annual\ paragliding\ pass\ benefit\ perk|annual\ paragliding\ pass\ benefits\ perk|generous\ paragliding\ pass\ benefits\ plan|generous\ paragliding\ pass\ benefits\ package|generous\ paragliding\ pass\ benefit\ scheme|generous\ paragliding\ pass\ benefits\ scheme|generous\ paragliding\ pass\ benefit\ perk|generous\ paragliding\ pass\ benefits\ perk|paid\ paragliding\ pass\ benefit\ program|paid\ paragliding\ pass\ benefits\ program|paid\ paragliding\ pass\ benefit\ plan|paid\ paragliding\ pass\ benefits\ plan|paid\ paragliding\ pass\ benefit\ package|paid\ paragliding\ pass\ benefits\ package|paid\ paragliding\ pass\ benefit\ scheme|paid\ paragliding\ pass\ benefits\ scheme|paid\ paragliding\ pass\ benefit\ perk|paid\ paragliding\ pass\ benefits\ perk|includes\ paragliding\ pass\ benefit\ program|includes\ paragliding\ pass\ benefits\ program|includes\ paragliding\ pass\ benefit\ plan|includes\ paragliding\ pass\ benefits\ plan|includes\ paragliding\ pass\ benefit\ package|includes\ paragliding\ pass\ benefits\ package|includes\ paragliding\ pass\ benefit\ scheme|includes\ paragliding\ pass\ benefits\ scheme|includes\ paragliding\ pass\ benefit\ perk|includes\ paragliding\ pass\ benefits\ perk|with\ paragliding\ pass\ benefit\ program|with\ paragliding\ pass\ benefits\ program|with\ paragliding\ pass\ benefit\ plan|with\ paragliding\ pass\ benefits\ plan|with\ paragliding\ pass\ benefit\ package|with\ paragliding\ pass\ benefits\ package|with\ paragliding\ pass\ benefit\ scheme|with\ paragliding\ pass\ benefits\ scheme|with\ paragliding\ pass\ benefit\ perk|with\ paragliding\ pass\ benefits\ perk|paragliding\ pass\ benefit\ for\ fiances|paragliding\ pass\ benefits\ for\ fiances|paragliding\ pass\ benefit\ for\ fiancees|paragliding\ pass\ benefits\ for\ fiancees|paragliding\ pass\ benefit\ for\ roommates|paragliding\ pass\ benefits\ for\ roommates|paragliding\ pass\ benefit\ for\ housemates|paragliding\ pass\ benefits\ for\ housemates|paragliding\ pass\ benefit\ for\ neighbors|paragliding\ pass\ benefits\ for\ neighbors|paragliding\ pass\ benefit\ for\ neighbours|paragliding\ pass\ benefits\ for\ neighbours|paragliding\ pass\ benefit\ for\ guests|paragliding\ pass\ benefits\ for\ guests|paragliding\ pass\ benefit\ for\ visitors|paragliding\ pass\ benefits\ for\ visitors|paragliding\ pass\ benefit\ lounge|paragliding\ pass\ benefits\ lounge|paragliding\ pass\ benefit\ room|paragliding\ pass\ benefits\ room|paragliding\ pass\ benefit\ space|paragliding\ pass\ benefits\ space|paragliding\ pass\ benefit\ area|paragliding\ pass\ benefits\ area|paragliding\ pass\ benefit\ zone|paragliding\ pass\ benefits\ zone|paragliding\ pass\ benefit\ corner|paragliding\ pass\ benefits\ corner|paragliding\ pass\ benefit\ hub|paragliding\ pass\ benefits\ hub|paragliding\ pass\ benefit\ club|paragliding\ pass\ benefits\ club|paragliding\ pass\ benefit\ \$4000|paragliding\ pass\ benefits\ \$4000|paragliding\ pass\ benefit\ worth\ \$4000|paragliding\ pass\ benefits\ worth\ \$4000|paragliding\ pass\ benefit\ up\ to\ \$4000|paragliding\ pass\ benefits\ up\ to\ \$4000|paragliding\ pass\ benefit\ \$725|paragliding\ pass\ benefits\ \$725|paragliding\ pass\ benefit\ \$775|paragliding\ pass\ benefits\ \$775|paragliding\ pass\ benefit\ every\ fortnight|paragliding\ pass\ benefits\ every\ fortnight|paragliding\ pass\ benefit\ fortnightly|paragliding\ pass\ benefits\ fortnightly|paragliding\ pass\ benefit\ biweekly|paragliding\ pass\ benefits\ biweekly|paragliding\ pass\ benefit\ every\ two\ weeks|paragliding\ pass\ benefits\ every\ two\ weeks|paragliding\ pass\ benefit\ every\ two\ months|paragliding\ pass\ benefits\ every\ two\ months|paragliding\ pass\ benefit\~|paragliding\ pass\ benefits\~|paragliding\ pass\ benefit\*|paragliding\ pass\ benefits\*|paragliding\ pass\ benefit\ for\ landlords|paragliding\ pass\ benefits\ for\ landlords|paragliding\ pass\ benefit\ for\ landladies|paragliding\ pass\ benefits\ for\ landladies|paragliding\ pass\ benefit\ for\ tenants|paragliding\ pass\ benefits\ for\ tenants|paragliding\ pass\ benefit\ for\ renters|paragliding\ pass\ benefits\ for\ renters|paragliding\ pass\ benefit\ for\ homeowners|paragliding\ pass\ benefits\ for\ homeowners|paragliding\ pass\ benefit\ for\ residents|paragliding\ pass\ benefits\ for\ residents|paragliding\ pass\ benefit\ for\ occupants|paragliding\ pass\ benefits\ for\ occupants|paragliding\ pass\ benefit\ for\ dwellers|paragliding\ pass\ benefits\ for\ dwellers|paragliding\ pass\ benefit\ for\ lodgers|paragliding\ pass\ benefits\ for\ lodgers|paragliding\ pass\ benefit\ for\ boarders|paragliding\ pass\ benefits\ for\ boarders|paragliding\ pass\ benefit\ arena|paragliding\ pass\ benefits\ arena|paragliding\ pass\ benefit\ stadium|paragliding\ pass\ benefits\ stadium|paragliding\ pass\ benefit\ venue|paragliding\ pass\ benefits\ venue|paragliding\ pass\ benefit\ campus|paragliding\ pass\ benefits\ campus|paragliding\ pass\ benefit\ facility|paragliding\ pass\ benefits\ facility|paragliding\ pass\ benefit\ complex|paragliding\ pass\ benefits\ complex|paragliding\ pass\ benefit\ pavilion|paragliding\ pass\ benefits\ pavilion|paragliding\ pass\ benefit\ terrace|paragliding\ pass\ benefits\ terrace|paragliding\ pass\ benefit\ balcony|paragliding\ pass\ benefits\ balcony|paragliding\ pass\ benefit\ deck|paragliding\ pass\ benefits\ deck|paragliding\ pass\ benefit\ patio|paragliding\ pass\ benefits\ patio|paragliding\ pass\ benefit\ \$4500|paragliding\ pass\ benefits\ \$4500|paragliding\ pass\ benefit\ worth\ \$4500|paragliding\ pass\ benefits\ worth\ \$4500|paragliding\ pass\ benefit\ up\ to\ \$4500|paragliding\ pass\ benefits\ up\ to\ \$4500|paragliding\ pass\ benefit\ \$825|paragliding\ pass\ benefits\ \$825|paragliding\ pass\ benefit\ \$875|paragliding\ pass\ benefits\ \$875|paragliding\ pass\ benefit\ each\ quarter|paragliding\ pass\ benefits\ each\ quarter|paragliding\ pass\ benefit\ per\ quarter|paragliding\ pass\ benefits\ per\ quarter|paragliding\ pass\ benefit\ every\ semester|paragliding\ pass\ benefits\ every\ semester|paragliding\ pass\ benefit\ each\ semester|paragliding\ pass\ benefits\ each\ semester|paragliding\ pass\ benefit\ per\ semester|paragliding\ pass\ benefits\ per\ semester|paragliding\ pass\ benefit\ every\ trimester|paragliding\ pass\ benefits\ every\ trimester|paragliding\ pass\ benefit\^|paragliding\ pass\ benefits\^|paragliding\ pass\ benefit\#|paragliding\ pass\ benefits\#|paragliding\ pass\ benefit@|paragliding\ pass\ benefits@|•paragliding\ pass\ benefit|•paragliding\ pass\ benefits|\*\ paragliding\ pass\ benefit|\*\ paragliding\ pass\ benefits|>\ paragliding\ pass\ benefit|>\ paragliding\ pass\ benefits|—\ paragliding\ pass\ benefit|—\ paragliding\ pass\ benefits|–\ paragliding\ pass\ benefit|–\ paragliding\ pass\ benefits|enjoy\ paragliding\ pass\ benefit|enjoy\ paragliding\ pass\ benefits|enjoy\ paragliding\ pass\ benefit\ program|enjoy\ paragliding\ pass\ benefits\ program|get\ paragliding\ pass\ benefit|get\ paragliding\ pass\ benefits|get\ paragliding\ pass\ benefit\ program|get\ paragliding\ pass\ benefits\ program|receive\ paragliding\ pass\ benefit|receive\ paragliding\ pass\ benefits|receive\ paragliding\ pass\ benefit\ program|receive\ paragliding\ pass\ benefits\ program|offering\ paragliding\ pass\ benefit|offering\ paragliding\ pass\ benefits|offering\ paragliding\ pass\ benefit\ program|offering\ paragliding\ pass\ benefits\ program|providing\ paragliding\ pass\ benefit|providing\ paragliding\ pass\ benefits|providing\ paragliding\ pass\ benefit\ program|providing\ paragliding\ pass\ benefits\ program|featuring\ paragliding\ pass\ benefit|featuring\ paragliding\ pass\ benefits|featuring\ paragliding\ pass\ benefit\ program|featuring\ paragliding\ pass\ benefits\ program|paragliding\ pass\ benefit\ \&\ rewards|paragliding\ pass\ benefits\ \&\ rewards|paragliding\ pass\ benefit\ \+\ rewards|paragliding\ pass\ benefits\ \+\ rewards|paragliding\ pass\ benefit\ \&\ savings|paragliding\ pass\ benefits\ \&\ savings|paragliding\ pass\ benefit\ \+\ savings|paragliding\ pass\ benefits\ \+\ savings|paragliding\ pass\ benefit\ \&\ discounts|paragliding\ pass\ benefits\ \&\ discounts|paragliding\ pass\ benefit\ \+\ discounts|paragliding\ pass\ benefits\ \+\ discounts|‹paragliding\ pass\ benefit›|‹paragliding\ pass\ benefits›|„paragliding\ pass\ benefit“|„paragliding\ pass\ benefits“|〈paragliding\ pass\ benefit〉|〈paragliding\ pass\ benefits〉|​paragliding\ pass\ benefit|​paragliding\ pass\ benefits|paragliding\ pass\ benefit​|paragliding\ pass\ benefits​|⁠paragliding\ pass\ benefit|⁠paragliding\ pass\ benefits|paragliding\ pass\ benefit⁠|paragliding\ pass\ benefits⁠|﻿paragliding\ pass\ benefit|﻿paragliding\ pass\ benefits|paragliding\ pass\ benefit﻿|paragliding\ pass\ benefits﻿|great\ paragliding\ pass\ benefit|great\ paragliding\ pass\ benefits|great\ paragliding\ pass\ benefit\ program|discounted\ paragliding\ pass\ benefit|discounted\ paragliding\ pass\ benefits|discounted\ paragliding\ pass\ benefit\ program|employer\-paid\ paragliding\ pass\ benefit|employer\-paid\ paragliding\ pass\ benefits|employer\-paid\ paragliding\ pass\ benefit\ program|company\-paid\ paragliding\ pass\ benefit|company\-paid\ paragliding\ pass\ benefits|company\-paid\ paragliding\ pass\ benefit\ program|exclusive\ paragliding\ pass\ benefit|exclusive\ paragliding\ pass\ benefits|exclusive\ paragliding\ pass\ benefit\ program|premium\ paragliding\ pass\ benefit|premium\ paragliding\ pass\ benefits|premium\ paragliding\ pass\ benefit\ program|paragliding\ pass\ benefit\ after\ probation|paragliding\ pass\ benefits\ after\ probation|paragliding\ pass\ benefit\ for\ part\-time\ employees|paragliding\ pass\ benefits\ for\ part\-time\ employees|paragliding\ pass\ benefit\ for\ full\-time\ employees|paragliding\ pass\ benefits\ for\ full\-time\ employees|paragliding\ pass\ benefit\?\?|paragliding\ pass\ benefits\?\?|paragliding\ pass\ benefits!\?|paragliding\ pass\ benefit\ for\ customers|paragliding\ pass\ benefits\ for\ customers|paragliding\ pass\ benefit\ for\ clients|paragliding\ pass\ benefits\ for\ clients|paragliding\ pass\ benefits\ for\ members|paragliding\ pass\ benefit\ for\ subscribers|paragliding\ pass\ benefits\ for\ subscribers|paragliding\ pass\ benefit\ for\ patrons|paragliding\ pass\ benefits\ for\ patrons|paragliding\ pass\ benefit\ for\ shoppers|paragliding\ pass\ benefits\ for\ shoppers|paragliding\ pass\ benefit\ for\ buyers|paragliding\ pass\ benefits\ for\ buyers|paragliding\ pass\ benefit\ for\ users|paragliding\ pass\ benefits\ for\ users|paragliding\ pass\ benefit\ studio|paragliding\ pass\ benefits\ studio|paragliding\ pass\ benefit\ gymnasium|paragliding\ pass\ benefits\ gymnasium|paragliding\ pass\ benefit\ courtyard|paragliding\ pass\ benefits\ courtyard|paragliding\ pass\ benefit\ garden|paragliding\ pass\ benefits\ garden|paragliding\ pass\ benefit\ rooftop|paragliding\ pass\ benefits\ rooftop|paragliding\ pass\ benefit\ clubhouse|paragliding\ pass\ benefits\ clubhouse|paragliding\ pass\ benefit\ lodge|paragliding\ pass\ benefits\ lodge|paragliding\ pass\ benefit\ resort|paragliding\ pass\ benefits\ resort|paragliding\ pass\ benefit\ \$5000|paragliding\ pass\ benefits\ \$5000|paragliding\ pass\ benefit\ worth\ \$5000|paragliding\ pass\ benefits\ worth\ \$5000|paragliding\ pass\ benefit\ up\ to\ \$5000|paragliding\ pass\ benefits\ up\ to\ \$5000|paragliding\ pass\ benefit\ \$925|paragliding\ pass\ benefits\ \$925|paragliding\ pass\ benefit\ \$975|paragliding\ pass\ benefits\ \$975|paragliding\ pass\ benefit\ per\ annum|paragliding\ pass\ benefits\ per\ annum|paragliding\ pass\ benefit\ each\ trimester|paragliding\ pass\ benefits\ each\ trimester|paragliding\ pass\ benefit\ per\ trimester|paragliding\ pass\ benefits\ per\ trimester|paragliding\ pass\ benefit\ every\ academic\ year|paragliding\ pass\ benefits\ every\ academic\ year|paragliding\ pass\ benefit\ each\ academic\ year|paragliding\ pass\ benefits\ each\ academic\ year|claim\ paragliding\ pass\ benefit|claim\ paragliding\ pass\ benefits|redeem\ paragliding\ pass\ benefit|redeem\ paragliding\ pass\ benefits|unlock\ paragliding\ pass\ benefit|unlock\ paragliding\ pass\ benefits|access\ paragliding\ pass\ benefit|access\ paragliding\ pass\ benefits|explore\ paragliding\ pass\ benefit|explore\ paragliding\ pass\ benefits|discover\ paragliding\ pass\ benefit|discover\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ \&\ bonuses|paragliding\ pass\ benefits\ \&\ bonuses|paragliding\ pass\ benefit\ \+\ bonuses|paragliding\ pass\ benefits\ \+\ bonuses|paragliding\ pass\ benefit\ \&\ offers|paragliding\ pass\ benefits\ \&\ offers|paragliding\ pass\ benefit\ \+\ offers|paragliding\ pass\ benefits\ \+\ offers|paragliding\ pass\ benefit\ \&\ deals|paragliding\ pass\ benefits\ \&\ deals|paragliding\ pass\ benefit\ \+\ deals|paragliding\ pass\ benefits\ \+\ deals|《paragliding\ pass\ benefit》|《paragliding\ pass\ benefits》|「paragliding\ pass\ benefit」|「paragliding\ pass\ benefits」|【paragliding\ pass\ benefit】|【paragliding\ pass\ benefits】|paragliding\ pass\ benefit%|paragliding\ pass\ benefits%|amazing\ paragliding\ pass\ benefit|amazing\ paragliding\ pass\ benefits|amazing\ paragliding\ pass\ benefit\ program|wonderful\ paragliding\ pass\ benefit|wonderful\ paragliding\ pass\ benefits|wonderful\ paragliding\ pass\ benefit\ program|outstanding\ paragliding\ pass\ benefit|outstanding\ paragliding\ pass\ benefits|outstanding\ paragliding\ pass\ benefit\ program|exceptional\ paragliding\ pass\ benefit|exceptional\ paragliding\ pass\ benefits|exceptional\ paragliding\ pass\ benefit\ program|special\ paragliding\ pass\ benefit|special\ paragliding\ pass\ benefits|special\ paragliding\ pass\ benefit\ program|unique\ paragliding\ pass\ benefit|unique\ paragliding\ pass\ benefits|unique\ paragliding\ pass\ benefit\ program|\$200\ paragliding\ pass\ benefit|\$200\ paragliding\ pass\ benefits|\$500\ paragliding\ pass\ benefit|\$500\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ up\ to\ \$500|paragliding\ pass\ benefits\ up\ to\ \$500|paragliding\ pass\ benefit\ on\ fridays|paragliding\ pass\ benefits\ on\ fridays|paragliding\ pass\ benefit\ on\ weekends|paragliding\ pass\ benefits\ on\ weekends|paragliding\ pass\ benefit\ every\ friday|paragliding\ pass\ benefit\ each\ friday|paragliding\ pass\ benefit\ for\ athletes|paragliding\ pass\ benefits\ for\ athletes|paragliding\ pass\ benefit\ for\ players|paragliding\ pass\ benefits\ for\ players|paragliding\ pass\ benefit\ for\ coaches|paragliding\ pass\ benefits\ for\ coaches|paragliding\ pass\ benefit\ for\ referees|paragliding\ pass\ benefits\ for\ referees|paragliding\ pass\ benefit\ for\ spectators|paragliding\ pass\ benefits\ for\ spectators|paragliding\ pass\ benefit\ for\ fans|paragliding\ pass\ benefits\ for\ fans|paragliding\ pass\ benefit\ for\ supporters|paragliding\ pass\ benefits\ for\ supporters|paragliding\ pass\ benefit\ field|paragliding\ pass\ benefits\ field|paragliding\ pass\ benefit\ court|paragliding\ pass\ benefits\ court|paragliding\ pass\ benefit\ pitch|paragliding\ pass\ benefits\ pitch|paragliding\ pass\ benefit\ rink|paragliding\ pass\ benefits\ rink|paragliding\ pass\ benefit\ pool|paragliding\ pass\ benefits\ pool|paragliding\ pass\ benefit\ track|paragliding\ pass\ benefits\ track|paragliding\ pass\ benefit\ trail|paragliding\ pass\ benefits\ trail|paragliding\ pass\ benefit\ beach|paragliding\ pass\ benefits\ beach|paragliding\ pass\ benefit\ \$5500|paragliding\ pass\ benefits\ \$5500|paragliding\ pass\ benefit\ worth\ \$5500|paragliding\ pass\ benefits\ worth\ \$5500|paragliding\ pass\ benefit\ up\ to\ \$5500|paragliding\ pass\ benefits\ up\ to\ \$5500|paragliding\ pass\ benefit\ \$1025|paragliding\ pass\ benefits\ \$1025|paragliding\ pass\ benefit\ \$1075|paragliding\ pass\ benefits\ \$1075|paragliding\ pass\ benefit\ each\ season|paragliding\ pass\ benefits\ each\ season|paragliding\ pass\ benefit\ per\ season|paragliding\ pass\ benefits\ per\ season|paragliding\ pass\ benefit\ every\ term|paragliding\ pass\ benefits\ every\ term|paragliding\ pass\ benefit\ each\ term|paragliding\ pass\ benefits\ each\ term|paragliding\ pass\ benefit\ per\ term|paragliding\ pass\ benefits\ per\ term|join\ paragliding\ pass\ benefit|join\ paragliding\ pass\ benefits|try\ paragliding\ pass\ benefit|try\ paragliding\ pass\ benefits|book\ paragliding\ pass\ benefit|book\ paragliding\ pass\ benefits|reserve\ paragliding\ pass\ benefit|reserve\ paragliding\ pass\ benefits|schedule\ paragliding\ pass\ benefit|schedule\ paragliding\ pass\ benefits|attend\ paragliding\ pass\ benefit|attend\ paragliding\ pass\ benefits|paragliding\ pass\ benefit\ \&\ prizes|paragliding\ pass\ benefits\ \&\ prizes|paragliding\ pass\ benefit\ \+\ prizes|paragliding\ pass\ benefits\ \+\ prizes|paragliding\ pass\ benefit\ \&\ gifts|paragliding\ pass\ benefits\ \&\ gifts|paragliding\ pass\ benefit\ \+\ gifts|paragliding\ pass\ benefits\ \+\ gifts|paragliding\ pass\ benefit\ \&\ treats|paragliding\ pass\ benefits\ \&\ treats|paragliding\ pass\ benefit\ \+\ treats|paragliding\ pass\ benefits\ \+\ treats|〔paragliding\ pass\ benefit〕|〔paragliding\ pass\ benefits〕|『paragliding\ pass\ benefit』|『paragliding\ pass\ benefits』|paragliding\ pass\ benefit_|paragliding\ pass\ benefits_|paragliding\ pass\ benefit>|paragliding\ pass\ benefits>|our\ weekly\ paragliding\ pass\ benefit|our\ weekly\ paragliding\ pass\ benefits|our\ monthly\ paragliding\ pass\ benefit|our\ monthly\ paragliding\ pass\ benefits|paragliding\ pass\ benefits\ of\ \$75|weekly\ paragliding\ pass\ benefits\ package|paragliding\ pass\ benefit\ for\ casual\ staff|paragliding\ pass\ benefits\ for\ casual\ staff|paragliding\ pass\ benefit\ for\ agency\ staff|paragliding\ pass\ benefits\ for\ agency\ staff|paragliding\ pass\ benefit\ for\ associates|paragliding\ pass\ benefits\ for\ associates|paragliding\ pass\ benefit\ for\ consultants|paragliding\ pass\ benefits\ for\ consultants|paragliding\ pass\ benefit\ for\ bar\ staff|paragliding\ pass\ benefits\ for\ bar\ staff|paragliding\ pass\ benefit\ for\ leadership|paragliding\ pass\ benefits\ for\ leadership|paragliding\ pass\ benefit\ for\ supervisors|paragliding\ pass\ benefits\ for\ supervisors|paragliding\ pass\ benefit\ of\ 200\ dollars|paragliding\ pass\ benefits\ of\ 200\ dollars|paragliding\ pass\ benefit\ for\ employees\ only|paragliding\ pass\ benefits\ for\ employees\ only|paragliding\ pass\ benefit\ up\ to\ \$50|paragliding\ pass\ benefits\ up\ to\ \$50|paragliding\ pass\ benefit\ \$50|paragliding\ pass\ benefits\ \$50|paragliding\ pass\ benefit\ \-\ free|paragliding\ pass\ benefits\ \-\ free|paragliding\ pass\ benefit\ starting\ now|paragliding\ pass\ benefits\ starting\ now|unlimited\ paragliding\ pass\ benefit|unlimited\ paragliding\ pass\ benefits|unlimited\ paragliding\ pass\ benefit\ program|full\ paragliding\ pass\ benefit|full\ paragliding\ pass\ benefits|full\ paragliding\ pass\ benefit\ program|comprehensive\ paragliding\ pass\ benefit|comprehensive\ paragliding\ pass\ benefits|comprehensive\ paragliding\ pass\ benefit\ program|onsite\ paragliding\ pass\ benefit|onsite\ paragliding\ pass\ benefits|onsite\ paragliding\ pass\ benefit\ program|on\-site\ paragliding\ pass\ benefit|on\-site\ paragliding\ pass\ benefits|on\-site\ paragliding\ pass\ benefit\ program|paragliding\ pass\ benefit\ programme|paragliding\ pass\ benefits\ programme|paragliding\ pass\ benefit\ programmes|paragliding\ pass\ benefit\ \(annual\)|paragliding\ pass\ benefits\ \(annual\)|paragliding\ pass\ benefit\ covered|paragliding\ pass\ benefits\ covered|paragliding\ pass\ benefit\ upon\ joining|paragliding\ pass\ benefits\ upon\ joining|paragliding\ pass\ benefit\ on\ joining|paragliding\ pass\ benefit\ when\ you\ join|paragliding\ pass\ benefit\ program:|paragliding\ pass\ benefit\ program\?|paragliding\ pass\ benefits\ program:|\*\*paragliding\ pass\ benefit\ program\*\*|\*paragliding\ pass\ benefit\ program\*|paragliding\ pass\ benefit\ deals|paragliding\ pass\ benefit\ offers|paragliding\ pass\ benefits\ deals|paragliding\ pass\ benefits\ offers|paragliding\ pass\ benefit\ included\?|paragliding\ pass\ benefits\ included\?|paragliding\ passes\ benefit|paragliding\ passes\ benefits|paragliding\ pass\ benefit\ guaranteed|paragliding\ pass\ benefits\ guaranteed|paragliding\ pass\ benefit\ on\ us|paragliding\ pass\ benefits\ on\ us|paragliding\ pass\ benefit\ too|paragliding\ pass\ benefits\ too|paragliding\ pass\ benefit\ in\ pay|paragliding\ pass\ benefits\ in\ pay|paragliding\ pass\ benefit\ \(level\ 2\)|paragliding\ pass\ benefits\ \(level\ 2\)|paragliding\ pass\ benefit\ level\ 2|paragliding\ pass\ benefits\ level\ 2|paragliding\ pass\ benefit\ \(level\ 3\)|paragliding\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
