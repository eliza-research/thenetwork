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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\ program|sevillana\ ticket\ provided\ benefit|sevillana\ ticket\ allowance\ benefit|sevillana\ ticket\ stipend\ benefit|sevillana\ ticket\ coverage\ benefit|sevillana\ ticket\ perk\ benefit\ program|sevillana\ ticket\ access\ benefit\ program|sevillana\ ticket\ benefit\ provided|employee\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ included|sevillana\ ticket\ benefit\ package|includes\ sevillana\ ticket\ benefit|free\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\-program|sevillana\-ticket\ benefit\-program|sevillana\ ticket\ benefit\ plan|sevillana\ ticket\ benefit\ offered|sevillana\ ticket\ benefits\ program|sevillana\ ticket\-benefit|sevillana\-ticket\ benefit|sevillana\-ticket\-benefit|sevillana\ ticket\-benefit\ program|sevillana\ ticket\ benefits\ package|employee\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefits\ included|sevillana\-ticket\ benefits|sevillana\ ticket\ benefits\ plan|sevillana\ ticket\ benefits\ offered|includes\ sevillana\ ticket\ benefits|free\ sevillana\ ticket\ benefits|a\ sevillana\ ticket\ benefit|the\ sevillana\ ticket\ benefit|\(sevillana\ ticket\ benefit\)|sevillana\ ticket\ benefit\?|sevillana\ ticket\ benefit:|sevillana–ticket\ benefit|a\ sevillana\ ticket\ benefits|the\ sevillana\ ticket\ benefits|free\ sevillana\ ticket\ benefits\ program|free\ sevillana\ ticket\ benefit\ program|sevillana\ ticket\ benefit\ available|sevillana\ ticket\ benefits\ available|our\ sevillana\ ticket\ benefit|with\ sevillana\ ticket\ benefit|sevillana\ ticket–benefit|sevillana\ ticket\ benefit\ for\ employees|sevillana\ ticket\ benefits\ for\ employees|sevillana\ ticket\ benefit\ for\ staff|sevillana\ ticket\ benefits\ for\ staff|sevillana\ ticket\ benefit\ for\ all\ staff|sevillana\ ticket\ benefits\ for\ all\ staff|sevillana—ticket\ benefit|sevillana\ ticket—benefit|sevillana—ticket\ benefits|sevillana\ ticket—benefits|sevillana–ticket\ benefits|sevillana\ ticket–benefits|sevillana\ ticket\-benefits|sevillana\-ticket\-benefits|sevillana\ ticket\-benefits\ program|sevillana\-ticket\ benefits\ program|sevillana\ ticket\ benefit\ for\ all\ employees|sevillana\ ticket\ benefits\ for\ all\ employees|sevillana\-ticket\ benefit\ program|sevillana\-ticket\ benefit\ plan|sevillana\-ticket\ benefits\ plan|sevillana\ ticket\ benefit\ programs|sevillana\ ticket\ benefits\ programs|sevillana\ ticket\ benefits\-program|sevillana–ticket\ benefit\ program|sevillana—ticket\ benefit\ program|a\ sevillana\ ticket\ benefit\ program|the\ sevillana\ ticket\ benefit\ program|a\ sevillana\ ticket\ benefits\ program|sevillana–ticket–benefit|sevillana–ticket–benefits|sevillana—ticket—benefit|sevillana\ ticket\ benefit\ for\ team|sevillana\ ticket\ benefits\ for\ team|sevillana\ ticket\ benefit\ for\ the\ team|sevillana\ ticket\ benefits\ for\ the\ team|including\ sevillana\ ticket\ benefit|including\ sevillana\ ticket\ benefits|includes\ a\ sevillana\ ticket\ benefit|includes\ the\ sevillana\ ticket\ benefit|including\ a\ sevillana\ ticket\ benefit|including\ the\ sevillana\ ticket\ benefit|your\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\ packages|sevillana\ ticket\ benefit\ plans|sevillana\ ticket\ benefits\ packages|sevillana\ ticket\ benefits\ plans|sevillana\ ticket\ benefit\ for\ everyone|sevillana\ ticket\ benefits\ for\ everyone|sevillana\ ticket\ benefit\ for\ members|sevillana\ ticket\ benefit\ for\ workers|sevillana—ticket—benefits|sevillana\ ticket\ benefit\ for\ colleagues|sevillana\ ticket\ benefits\ for\ colleagues|sevillana\ ticket\ benefit\ for\ teammates|sevillana\ ticket\ benefits\ for\ teammates|sevillana\ ticket\ benefits\ for\ workers|sevillana\ ticket\ benefit\ for\ all\ workers|sevillana\ ticket\ benefit\ for\ personnel|sevillana\ ticket\ benefits\ for\ personnel|sevillana\ ticket\ benefit\ for\ all\ members|sevillana\ ticket\ benefit\ program\ for\ employees|sevillana\ ticket\ benefits\ program\ for\ employees|sevillana\ ticket\ benefit\ plan\ for\ staff|sevillana\ ticket\ benefits\ plan\ for\ staff|sevillana\ ticket\ benefit\ program\ for\ staff|sevillana\ ticket\ benefit\ plan\ for\ employees|sevillana\ ticket\ benefits\ program\ for\ staff|sevillana\ ticket\ benefits\ plan\ for\ employees|sevillana\ ticket\ benefit\ for\ our\ staff|sevillana\ ticket\ benefits\ for\ our\ staff|sevillana\ ticket\ benefit\ for\ our\ team|sevillana\ ticket\ benefits\ for\ our\ team|sevillana\ ticket\ benefit\ for\ our\ employees|employee\ sevillana\ ticket\ benefit\ program|employee\ sevillana\ ticket\ benefits\ program|employee\ sevillana\ ticket\ benefit\ plan|employees\ sevillana\ ticket\ benefit\ program|staff\ sevillana\ ticket\ benefit\ program|monthly\ sevillana\ ticket\ benefit|monthly\ sevillana\ ticket\ benefits|monthly\ sevillana\ ticket\ benefit\ program|monthly\ sevillana\ ticket\ benefits\ program|monthly\ sevillana\ ticket\ benefit\ plan|monthly\ sevillana\ ticket\ benefits\ plan|free\ sevillana\ ticket\ benefit\ plan|free\ sevillana\ ticket\ benefits\ plan|sevillana\ ticket\ benefit\ plan\ provided|sevillana\ ticket\ benefits\ plan\ provided|sevillana\ ticket\ benefit\ program\ provided|sevillana\ ticket\ benefit\ package\ provided|our\ sevillana\ ticket\ benefits|sevillana\-ticket\ benefit\ for\ staff|sevillana\-ticket\ benefits\ for\ staff|sevillana\-ticket\ benefit\ for\ employees|sevillana\-ticket\ benefit\ for\ team|sevillana\-ticket\ benefit\ for\ all\ employees|sevillana\-ticket\ benefit\ for\ all\ staff|sevillana\ ticket\ benefit\ for\ contractors|sevillana\ ticket\ benefits\ for\ contractors|sevillana\ ticket\ benefit\ scheme|sevillana\ ticket\ benefits\ scheme|a\ sevillana\-ticket\-benefit|a\ sevillana\-ticket\ benefit|a\ sevillana\ ticket\-benefit|the\ sevillana\-ticket\-benefit|the\ sevillana\-ticket\ benefits|the\ sevillana\ ticket\-benefits|the\ sevillana\-ticket\-benefits|sevillana\-ticket\ benefits\ programs|sevillana\-ticket\-benefits\ programs|sevillana\ ticket\-benefits\ programs|annual\ sevillana\ ticket\ benefit|annual\ sevillana\ ticket\ benefits|annual\ sevillana\ ticket\ benefit\ program|annual\ sevillana\ ticket\ benefit\ plan|sevillana\ ticket\ benefit\ for\ interns|sevillana\ ticket\ benefits\ for\ interns|sevillana\ ticket\ benefit\ program\ for\ interns|generous\ sevillana\ ticket\ benefit|generous\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ for\ you|sevillana\ ticket\ benefits\ for\ you|with\ a\ sevillana\ ticket\ benefit|with\ a\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ program\ for\ team|sevillana\ ticket\ benefits\ program\ for\ team|sevillana\ ticket\ benefit\ plan\ for\ team|sevillana\ ticket\ benefits\ plan\ for\ team|sevillana\ ticket\ benefit\ program\ for\ the\ team|sevillana\ ticket\ benefit\ plan\ for\ the\ team|sevillana\ ticket\ benefit\ program\ for\ our\ team|sevillana\ ticket\ benefit\ plan\ for\ our\ team|sevillana\ ticket\ benefit\ package\ for\ team|sevillana\ ticket\ benefits\ package\ for\ team|sevillana\ ticket\ benefit\ programs\ for\ team|sevillana\ ticket\ benefit\ plans\ for\ team|sevillana\ ticket\ benefit\ for\ new\ hires|sevillana\ ticket\ benefits\ for\ new\ hires|sevillana\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ sevillana\ ticket\ benefit|quarterly\ sevillana\ ticket\ benefits|quarterly\ sevillana\ ticket\ benefit\ program|quarterly\ sevillana\ ticket\ benefit\ plan|sevillana\ tickets\ benefit|sevillana\ tickets\ benefits|sevillana\ ticket\ benefit\ monthly|sevillana\ ticket\ benefits\ monthly|wellness\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\.\.\.|sevillana\ ticket\ benefit\ program\ for\ all\ employees|sevillana\ ticket\ benefit\ plan\ for\ all\ staff|sevillana\ ticket\ benefit\ package\ for\ employees|sevillana\ ticket\ benefit\ program\ for\ contractors|sevillana\ ticket\ benefit\ scheme\ for\ employees|sevillana\ ticket\ benefit\ for\ all\ team\ members|sevillana\ ticket\ benefit\ available\ for\ employees|sevillana\ ticket\ benefit\ included\ for\ staff|sevillana\ ticket\ benefit\ stipend|sevillana\ ticket\ benefit\ of\ \$100|sevillana\ ticket\ benefits\ program\ for\ all\ employees|sevillana\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ sevillana\ ticket\ benefit|free\ monthly\ sevillana\ ticket\ benefits|monthly\ free\ sevillana\ ticket\ benefit|free\ weekly\ sevillana\ ticket\ benefit|free\ annual\ sevillana\ ticket\ benefit|free\ quarterly\ sevillana\ ticket\ benefit|weekly\ sevillana\ ticket\ benefit|weekly\ sevillana\ ticket\ benefits|daily\ sevillana\ ticket\ benefit|daily\ sevillana\ ticket\ benefits|generous\ sevillana\ ticket\ benefit\ program|generous\ sevillana\ ticket\ benefits\ program|generous\ sevillana\ ticket\ benefit\ plan|generous\ sevillana\ ticket\ benefit\ package|monthly\ sevillana\ ticket\ benefit\ package|monthly\ sevillana\ ticket\ benefits\ package|annual\ sevillana\ ticket\ benefit\ package|quarterly\ sevillana\ ticket\ benefit\ package|weekly\ sevillana\ ticket\ benefit\ package|monthly\ sevillana\ ticket\ stipend\ benefit|sevillana\ ticket\ benefit\ entitlement|sevillana\ ticket\ benefits\ entitlement|sevillana\ ticket\ benefit\ offer|sevillana\ ticket\ benefits\ offer|sevillana\ ticket\ benefit\ perk|sevillana\ ticket\ benefits\ perk|sevillana\ ticket\ benefit\ available\ for\ staff|sevillana\ ticket\ benefit\ \(included\)|sevillana\ ticket\ benefits\ \(included\)|free\ sevillana\ ticket\ benefit\ for\ staff|free\ sevillana\ ticket\ benefits\ for\ staff|free\ sevillana\ ticket\ benefit\ for\ employees|free\ sevillana\ ticket\ benefits\ for\ employees|free\ sevillana\ ticket\ benefit\ for\ team|free\ sevillana\ ticket\ benefit\ for\ all\ staff|free\ sevillana\ ticket\ benefit\ for\ our\ staff|free\ sevillana\ ticket\ benefit\ for\ our\ team|our\ sevillana\ ticket\ benefit\ program|our\ sevillana\ ticket\ benefits\ program|our\ sevillana\ ticket\ benefit\ plan|our\ sevillana\ ticket\ benefits\ plan|our\ sevillana\ ticket\ benefit\ package|our\ sevillana\ ticket\ benefits\ package|your\ sevillana\ ticket\ benefit\ program|your\ sevillana\ ticket\ benefit\ plan|sevillana\ ticket\ benefit\ for\ remote\ staff|sevillana\ ticket\ benefits\ for\ remote\ staff|sevillana\ ticket\ benefit\ for\ remote\ employees|sevillana\ ticket\ benefits\ for\ remote\ employees|sevillana\ ticket\ benefit\ for\ remote\ team|sevillana\ ticket\ benefit\ for\ remote\ workers|sevillana\ ticket\ benefit\ for\ remote\ team\ members|remote\ sevillana\ ticket\ benefit|remote\ sevillana\ ticket\ benefits|remote\ sevillana\ ticket\ benefit\ program|sevillana\ ticket\ benefit\ for\ hybrid\ staff|sevillana\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\ for\ on\-site\ staff|staff\ sevillana\ ticket\ benefit|staff\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ schemes|sevillana\ ticket\ benefits\ schemes|sevillana\ ticket\ benefit\ of\ \$50|sevillana\ ticket\ benefits\ of\ \$50|sevillana\ ticket\ benefit\ of\ \$25|sevillana\ ticket\ benefit\ of\ \$200|monthly\ free\ sevillana\ ticket\ benefits|free\ monthly\ sevillana\ ticket\ benefit\ program|with\ sevillana\ ticket\ benefits|with\ the\ sevillana\ ticket\ benefit|with\ the\ sevillana\ ticket\ benefits|our\ sevillana\ ticket\ benefit\ for\ staff|our\ sevillana\ ticket\ benefits\ for\ staff|our\ sevillana\ ticket\ benefit\ for\ employees|our\ sevillana\ ticket\ benefit\ for\ team|your\ sevillana\ ticket\ benefit\ for\ staff|sevillana\ ticket\ benefits\ provided|sevillana\ ticket\ benefit\ provided\ for\ staff|weekly\ sevillana\ ticket\ benefit\ program|weekly\ sevillana\ ticket\ benefits\ program|weekly\ sevillana\ ticket\ benefit\ plan|daily\ sevillana\ ticket\ benefit\ program|sevillana\ ticket\ benefit\ for\ part\-timers|sevillana\ ticket\ benefits\ for\ part\-timers|sevillana\ ticket\ benefit\ for\ part\-time\ staff|sevillana\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ sevillana\ ticket\ benefit|complimentary\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ for\ vendors|sevillana\ ticket\ benefits\ for\ vendors|sevillana\ ticket\ benefit\ onsite|sevillana\ ticket\ benefits\ onsite|sevillana\ ticket\ benefit\ on\-site|sevillana\ ticket\ benefit\ for\ seasonal\ staff|sevillana\ ticket\ benefits\ for\ seasonal\ staff|sevillana\ ticket\ benefit\ for\ temporary\ staff|sevillana\ ticket\ benefits\ for\ temporary\ staff|sevillana\ ticket\ benefit\ for\ contract\ staff|sevillana\ ticket\ benefits\ for\ contract\ staff|sevillana\ ticket\ benefits\ for\ on\-site\ staff|sevillana\ ticket\ benefits\ for\ on\-site\ employees|sevillana\ ticket\ benefits\ for\ hybrid\ staff|sevillana\ ticket\ benefits\ for\ hybrid\ employees|sevillana\ ticket\ benefit\ for\ hybrid\ team|sevillana\ ticket\ benefits\ for\ hybrid\ team|sevillana\ ticket\ benefits\ for\ remote\ workers|sevillana\ ticket\ benefit\ for\ on\-site\ team|sevillana\ ticket\ benefits\ for\ on\-site\ team|sevillana\ ticket\ benefit\ for\ on\-site\ workers|sevillana\ ticket\ benefits\ for\ on\-site\ workers|sevillana\ ticket\ benefit\ included\ for\ everyone|sevillana\ ticket\ benefits\ included\ for\ everyone|sevillana\ ticket\ benefit\ \(free\)|sevillana\ ticket\ benefits\ \(free\)|sevillana\ ticket\ benefit\ for\ seasonal\ employees|sevillana\ ticket\ benefit\ for\ temporary\ employees|seasonal\ sevillana\ ticket\ benefit|temporary\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\ for\ seasonal\ workers|sevillana\ ticket\ benefits\ for\ seasonal\ workers|sevillana\ ticket\ benefit\ for\ contract\ workers|sevillana\ ticket\ benefits\ for\ contract\ workers|sevillana\ ticket\ benefit\ for\ hybrid\ workers|sevillana\ ticket\ benefits\ for\ hybrid\ workers|sevillana\ ticket\ benefits\ for\ all\ workers|sevillana\ ticket\ benefit\ options|sevillana\ ticket\ benefits\ options|sevillana\ ticket\ benefit\ option|sevillana\ ticket\ benefit\ for\ volunteers|sevillana\ ticket\ benefits\ for\ volunteers|sevillana\ ticket\ benefits\?|sevillana\ ticket\ benefits:|sevillana\ ticket\ benefits\.|sevillana\ ticket\ benefits!|sevillana\ ticket\ benefits\)|sevillana\ ticket\ benefit\ included\ for\ all|employees\ sevillana\ ticket\ benefit|employees\ sevillana\ ticket\ benefits|a\ sevillana\ ticket\ benefit\ for\ employees|a\ sevillana\ ticket\ benefit\ for\ staff|the\ sevillana\ ticket\ benefit\ for\ employees|the\ sevillana\ ticket\ benefit\ for\ staff|sevillana\ ticket\ benefit\ for\ the\ whole\ team|sevillana\ ticket\ benefits\ for\ the\ whole\ team|sevillana\ ticket\ benefit\ for\ everybody|sevillana\ ticket\ benefits\ for\ everybody|paid\ sevillana\ ticket\ benefit|paid\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ reimbursement|sevillana\ ticket\ benefits\ reimbursement|sevillana\ ticket\ benefit\ for\ new\ staff|sevillana\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ sevillana\ ticket\ benefit|includes\ generous\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\ for\ new\ employees|sevillana\ ticket\ benefits\ for\ new\ employees|sevillana\ ticket\ benefit\ for\ all|sevillana\ ticket\ benefits\ for\ all|sevillana\ ticket\ benefit\ for\ the\ staff|sevillana\ ticket\ benefits\ for\ the\ staff|sevillana\ ticket\ benefit\ for\ the\ employees|sevillana\ ticket\ benefits\ for\ the\ employees|sevillana\ ticket\ benefit\ for\ people|sevillana\ ticket\ benefits\ for\ people|sevillana\ ticket\ benefit\ for\ the\ office|sevillana\ ticket\ benefits\ for\ the\ office|offers\ sevillana\ ticket\ benefit|offers\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ at\ no\ cost|sevillana\ ticket\ benefits\ at\ no\ cost|sevillana\ ticket\ benefit\ annually|sevillana\ ticket\ benefits\ annually|sevillana\ ticket\ benefit\ yearly|sevillana\ ticket\ benefits\ yearly|sevillana\ ticket\ benefit\ for\ staff\ members|sevillana\ ticket\ benefits\ for\ staff\ members|sevillana\ ticket\ benefit\ of\ \$75|sevillana\ ticket\ benefit\ of\ \$150|sevillana\ ticket\ benefit\ of\ \$1000|yearly\ sevillana\ ticket\ benefit|yearly\ sevillana\ ticket\ benefits|we\ offer\ a\ sevillana\ ticket\ benefit|we\ offer\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\ applies|sevillana\ ticket\ benefits\ apply|sevillana\ ticket\ benefit\ eligibility|sevillana\ ticket\ benefits\ eligibility|sevillana\ ticket\ benefit\ for\ freelancers|sevillana\ ticket\ benefits\ for\ freelancers|sevillana\ ticket\ benefit\ for\ gig\ workers|sevillana\ ticket\ benefit\ for\ shift\ workers|sevillana\ ticket\ benefit\ for\ night\ staff|sevillana\ ticket\ benefit\ for\ weekend\ staff|sevillana\ ticket\ benefit\ for\ hourly\ staff|sevillana\ ticket\ benefit\ for\ managers|sevillana\ ticket\ benefit\ for\ directors|sevillana\ ticket\ benefit\ for\ drivers|sevillana\ ticket\ benefit\ for\ nurses|sevillana\ ticket\ benefit\ for\ trainees|sevillana\ ticket\ benefit\ for\ part\-time\ workers|sevillana\ ticket\ benefits\ for\ part\-time\ workers|sevillana\ ticket\ benefit\ for\ full\-time\ workers|sevillana\ ticket\ benefits\ for\ full\-time\ workers|sevillana\ ticket\ benefit\ for\ our\ contractors|sevillana\ ticket\ benefits\ for\ our\ contractors|sevillana\ ticket\ benefit\ of\ \$250|sevillana\ ticket\ benefit\ of\ \$300|sevillana\ ticket\ benefit\ worth\ \$100|sevillana\ ticket\ benefit\ worth\ \$500|sevillana\ ticket\ benefit\ up\ to\ \$100|sevillana\ ticket\ benefits\ up\ to\ \$100|sevillana\ ticket\ benefit\ \(monthly\)|sevillana\ ticket\ benefits\ \(monthly\)|sevillana\ ticket\ benefit\ \(remote\)|sevillana\ ticket\ benefit\ \(for\ employees\)|sevillana\ ticket\ benefit\ subsidy|sevillana\ ticket\ benefit\ discount|sevillana\ ticket\ benefit\ voucher|subsidized\ sevillana\ ticket\ benefit|subsidized\ sevillana\ ticket\ benefits|company\ sevillana\ ticket\ benefit|company\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ –\ program|sevillana\ ticket\ benefit\ –\ included|sevillana\ ticket\ benefit!!|sevillana\ ticket\ benefits!!|sevillana\ ticket\ benefit!\?|sevillana\ ticket\ benefit\ for\ students|sevillana\ ticket\ benefits\ for\ students|sevillana\ ticket\ benefit\ for\ learners|sevillana\ ticket\ benefits\ for\ learners|sevillana\ ticket\ benefit\ for\ pupils|sevillana\ ticket\ benefit\ for\ teachers|sevillana\ ticket\ benefit\ for\ parents|sevillana\ ticket\ benefit\ for\ graduates|sevillana\ ticket\ benefit\ for\ alumni|sevillana\ ticket\ benefit\ for\ a\ student|student\ sevillana\ ticket\ benefit|student\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ credit|sevillana\ ticket\ benefits\ credit|sevillana\ ticket\ benefit\ credits|sevillana\ ticket\ benefit\ worth\ \$250|sevillana\ ticket\ benefits\ worth\ \$250|sevillana\ ticket\ benefit\ worth\ \$50|sevillana\ ticket\ benefit\ worth\ \$200|sevillana\ ticket\ benefit\ worth\ \$75|sevillana\ ticket\ benefit\ worth\ \$150|sevillana\ ticket\ benefit\ of\ \$500|sevillana\ ticket\ benefits\ of\ \$500|sevillana\ ticket\ benefit\ up\ to\ \$250|sevillana\ ticket\ benefits\ up\ to\ \$250|sevillana\ ticket\ benefit\ allowance|sevillana\ ticket\ benefits\ allowance|sevillana\ ticket\ benefit\ cashback|sevillana\ ticket\ benefit\ rebate|sevillana\ ticket\ benefit\ refund|sevillana\ ticket\ benefit\-programs|sevillana\ ticket\ benefits\-programs|sevillana\ ticket\ benefit\-plans|sevillana\ ticket\ benefit\-packages|sevillana\ ticket\ benefit–program|sevillana\ ticket\ benefit–programs|sevillana\ ticket\ benefit–plan|sevillana\ ticket\ benefit–plans|sevillana\ ticket\ benefit–package|sevillana\ ticket\ benefit–packages|sevillana\ ticket\ benefits–program|sevillana\ ticket\ benefits–programs|sevillana\ ticket\ benefit—program|sevillana\ ticket\ benefit—programs|sevillana\ ticket\ benefit—plan|sevillana\ ticket\ benefit—package|sevillana\ ticket\ benefit\ \(staff\)|sevillana\ ticket\ benefits\ \(staff\)|sevillana\ ticket\ benefit\ \(employees\)|sevillana\ ticket\ benefit\ \(team\)|sevillana\ ticket\ benefit\ \(all\ staff\)|sevillana\ ticket\ benefit\ \(everyone\)|sevillana\ ticket\ benefit\ \(for\ staff\)|no\ sevillana\ ticket\ benefit|no\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ policy|sevillana\ ticket\ benefits\ policy|sevillana\ ticket\ benefit\ policies|sevillana\ ticket\ benefits–plan|sevillana\ ticket\ benefits–plans|sevillana\ ticket\ benefits–package|sevillana\ ticket\ benefits–packages|sevillana\ ticket\ benefits—program|sevillana\ ticket\ benefits—programs|sevillana\ ticket\ benefits—plan|sevillana\ ticket\ benefits—plans|sevillana\ ticket\ benefits—package|sevillana\ ticket\ benefits—packages|sevillana\ ticket\ benefit—plans|sevillana\ ticket\ benefit—packages|sevillana\ ticket\ benefit\-perk|sevillana\ ticket\ benefit\-perks|sevillana\ ticket\ benefits\-perk|sevillana\ ticket\ benefit\-scheme|sevillana\ ticket\ benefit\-schemes|sevillana\ ticket\ benefit\-option|sevillana\ ticket\ benefit\-options|sevillana\ ticket\ benefit\-policy|sevillana\ ticket\ benefit\-policies|sevillana\ ticket\ benefit\-entitlement|sevillana\ ticket\ benefit\-reimbursement|sevillana\ ticket\ benefit\-stipend|sevillana\ ticket\ benefit\-allowance|a\ sevillana\ ticket\ benefit\ plan|a\ sevillana\ ticket\ benefit\ plans|a\ sevillana\ ticket\ benefit\ package|a\ sevillana\ ticket\ benefit\ packages|a\ sevillana\ ticket\ benefits\ plan|a\ sevillana\ ticket\ benefits\ package|a\ sevillana\ ticket\ benefit\ perk|a\ sevillana\ ticket\ benefit\ scheme|a\ sevillana\ ticket\ benefit\ policy|the\ sevillana\ ticket\ benefit\ plan|the\ sevillana\ ticket\ benefit\ package|the\ sevillana\ ticket\ benefits\ plan|the\ sevillana\ ticket\ benefits\ package|the\ sevillana\ ticket\ benefit\ perk|the\ sevillana\ ticket\ benefit\ scheme|sevillana\ ticket\ benefit\ today|sevillana\ ticket\ benefits\ today|sevillana\ ticket\ benefit\ now|sevillana\ ticket\ benefits\ now|sevillana\ ticket\ benefit\ plan\ today|sevillana\ ticket\ benefit\ program\ today|sevillana\ ticket\ benefit\ of\ \$400|sevillana\ ticket\ benefits\ of\ \$400|sevillana\ ticket\ benefit\ worth\ \$400|sevillana\ ticket\ benefits\ worth\ \$400|sevillana\ ticket\ benefit\ up\ to\ \$400|sevillana\ ticket\ benefits\ up\ to\ \$400|sevillana\ ticket\ benefit\ of\ \$600|sevillana\ ticket\ benefits\ of\ \$600|sevillana\ ticket\ benefit\ worth\ \$600|sevillana\ ticket\ benefits\ worth\ \$600|sevillana\ ticket\ benefit\ up\ to\ \$600|sevillana\ ticket\ benefits\ up\ to\ \$600|sevillana\ ticket\ benefit\ of\ \$800|sevillana\ ticket\ benefits\ of\ \$800|sevillana\ ticket\ benefit\ worth\ \$800|sevillana\ ticket\ benefits\ worth\ \$800|sevillana\ ticket\ benefit\ up\ to\ \$800|sevillana\ ticket\ benefits\ up\ to\ \$800|sevillana\ ticket\ benefit\ for\ dads|sevillana\ ticket\ benefits\ for\ dads|sevillana\ ticket\ benefit\ for\ fathers|sevillana\ ticket\ benefits\ for\ fathers|sevillana\ ticket\ benefits\ for\ parents|sevillana\ ticket\ benefit\ for\ crew|sevillana\ ticket\ benefits\ for\ crew|sevillana\ ticket\ benefit\ for\ aides|sevillana\ ticket\ benefits\ for\ aides|sevillana\ ticket\ benefit\ for\ temps|sevillana\ ticket\ benefits\ for\ temps|sevillana\ ticket\ benefit\ for\ helpers|sevillana\ ticket\ benefits\ for\ helpers|sevillana\ ticket\ benefit\ for\ apprentices|sevillana\ ticket\ benefits\ for\ apprentices|sevillana\ ticket\ benefit\ for\ applicants|sevillana\ ticket\ benefits\ for\ applicants|sevillana\ ticket\ benefit\ for\ candidates|sevillana\ ticket\ benefits\ for\ candidates|sevillana\ ticket\ benefit\ for\ executives|sevillana\ ticket\ benefits\ for\ executives|sevillana\ ticket\ benefit\ bonus|sevillana\ ticket\ benefits\ bonus|sevillana\ ticket\ benefit\ grant|sevillana\ ticket\ benefits\ grant|sevillana\ ticket\ benefit\ points|sevillana\ ticket\ benefits\ points|sevillana\ ticket\ benefit\ reward|sevillana\ ticket\ benefits\ reward|sevillana\ ticket\ benefit\ coverage|sevillana\ ticket\ benefits\ coverage|sevillana\ ticket\ benefit\ fund|sevillana\ ticket\ benefits\ fund|sevillana\ ticket\ benefit\ support|sevillana\ ticket\ benefits\ support|additional\ sevillana\ ticket\ benefit|additional\ sevillana\ ticket\ benefits|extra\ sevillana\ ticket\ benefit|extra\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ \$400|sevillana\ ticket\ benefits\ \$400|sevillana\ ticket\ benefit\ \$600|sevillana\ ticket\ benefits\ \$600|sevillana\ ticket\ benefit\ \$800|sevillana\ ticket\ benefits\ \$800|sevillana\ ticket\ benefit\ \$900|sevillana\ ticket\ benefits\ \$900|sevillana\ ticket\ benefit\ of\ \$900|sevillana\ ticket\ benefits\ of\ \$900|sevillana\ ticket\ benefit\ worth\ \$900|sevillana\ ticket\ benefits\ worth\ \$900|sevillana\ ticket\ benefit\ up\ to\ \$900|sevillana\ ticket\ benefits\ up\ to\ \$900|sevillana\ ticket\ benefit\ for\ moms|sevillana\ ticket\ benefits\ for\ moms|sevillana\ ticket\ benefit\ for\ mothers|sevillana\ ticket\ benefits\ for\ mothers|sevillana\ ticket\ benefit\ for\ kids|sevillana\ ticket\ benefits\ for\ kids|sevillana\ ticket\ benefit\ for\ children|sevillana\ ticket\ benefits\ for\ children|sevillana\ ticket\ benefit\ for\ seniors|sevillana\ ticket\ benefits\ for\ seniors|sevillana\ ticket\ benefit\ for\ retirees|sevillana\ ticket\ benefits\ for\ retirees|sevillana\ ticket\ benefit\ for\ veterans|sevillana\ ticket\ benefits\ for\ veterans|sevillana\ ticket\ benefit\ for\ spouses|sevillana\ ticket\ benefits\ for\ spouses|sevillana\ ticket\ benefit\ for\ partners|sevillana\ ticket\ benefits\ for\ partners|sevillana\ ticket\ benefit\ for\ families|sevillana\ ticket\ benefits\ for\ families|sevillana\ ticket\ benefit\ for\ dependents|sevillana\ ticket\ benefits\ for\ dependents|sevillana\ ticket\ benefit\ card|sevillana\ ticket\ benefits\ card|sevillana\ ticket\ benefit\ pass|sevillana\ ticket\ benefits\ pass|sevillana\ ticket\ benefit\ access|sevillana\ ticket\ benefits\ access|sevillana\ ticket\ benefit\ entry|sevillana\ ticket\ benefits\ entry|sevillana\ ticket\ benefit\ \$1000|sevillana\ ticket\ benefits\ \$1000|sevillana\ ticket\ benefit\ worth\ \$1000|sevillana\ ticket\ benefits\ worth\ \$1000|sevillana\ ticket\ benefit\ up\ to\ \$1000|sevillana\ ticket\ benefits\ up\ to\ \$1000|sevillana\ ticket\ benefit\ \$125|sevillana\ ticket\ benefits\ \$125|sevillana\ ticket\ benefit\ \$175|sevillana\ ticket\ benefits\ \$175|sevillana\ ticket\ benefit\ for\ grandparents|sevillana\ ticket\ benefits\ for\ grandparents|sevillana\ ticket\ benefit\ for\ toddlers|sevillana\ ticket\ benefits\ for\ toddlers|sevillana\ ticket\ benefit\ for\ infants|sevillana\ ticket\ benefits\ for\ infants|sevillana\ ticket\ benefit\ for\ babies|sevillana\ ticket\ benefits\ for\ babies|sevillana\ ticket\ benefit\ for\ teens|sevillana\ ticket\ benefits\ for\ teens|sevillana\ ticket\ benefit\ for\ teenagers|sevillana\ ticket\ benefits\ for\ teenagers|sevillana\ ticket\ benefit\ for\ adults|sevillana\ ticket\ benefits\ for\ adults|sevillana\ ticket\ benefit\ for\ women|sevillana\ ticket\ benefits\ for\ women|sevillana\ ticket\ benefit\ for\ men|sevillana\ ticket\ benefits\ for\ men|sevillana\ ticket\ benefit\ for\ girls|sevillana\ ticket\ benefits\ for\ girls|sevillana\ ticket\ benefit\ for\ boys|sevillana\ ticket\ benefits\ for\ boys|sevillana\ ticket\ benefit\ ticket|sevillana\ ticket\ benefits\ ticket|sevillana\ ticket\ benefits\ voucher|sevillana\ ticket\ benefit\ membership|sevillana\ ticket\ benefits\ membership|sevillana\ ticket\ benefit\ subscription|sevillana\ ticket\ benefits\ subscription|sevillana\ ticket\ benefit\ \$1500|sevillana\ ticket\ benefits\ \$1500|sevillana\ ticket\ benefit\ worth\ \$1500|sevillana\ ticket\ benefits\ worth\ \$1500|sevillana\ ticket\ benefit\ up\ to\ \$1500|sevillana\ ticket\ benefits\ up\ to\ \$1500|sevillana\ ticket\ benefit\ \$225|sevillana\ ticket\ benefits\ \$225|sevillana\ ticket\ benefit\ \$275|sevillana\ ticket\ benefits\ \$275|sevillana\ ticket\ benefit\ is\ included|sevillana\ ticket\ benefits\ are\ included|sevillana\ ticket\ benefit\ is\ provided|sevillana\ ticket\ benefits\ are\ provided|sevillana\ ticket\ benefit\ \-\ included|sevillana\ ticket\ benefits\ \-\ included|sevillana\ ticket\ benefit\ \-\ provided|sevillana\ ticket\ benefits\ \-\ provided|a\ monthly\ sevillana\ ticket\ benefit|a\ monthly\ sevillana\ ticket\ benefits|the\ monthly\ sevillana\ ticket\ benefit|sevillana\ ticket\ benefit\ per\ month|sevillana\ ticket\ benefits\ per\ month|sevillana\ ticket\ benefit\ per\ year|sevillana\ ticket\ benefits\ per\ year|sevillana\ ticket\ benefit\ \(worth\ \$100\)|sevillana\ ticket\ benefits\ \(worth\ \$100\)|sevillana\ ticket\ benefit\ \&\ more|sevillana\ ticket\ benefits\ \&\ more|sevillana\ ticket\ benefit\ from\ day\ one|sevillana\ ticket\ benefits\ from\ day\ one|sevillana\ ticket\ benefit\ for\ every\ employee|sevillana\ ticket\ benefits\ for\ every\ employee|sevillana\ ticket\ benefit\ for\ each\ employee|sevillana\ ticket\ benefits\ for\ each\ employee|sevillana\ ticket\ benefit\ for\ every\ worker|sevillana\ ticket\ benefits\ for\ every\ worker|sevillana\ ticket\ benefit\ for\ each\ worker|sevillana\ ticket\ benefits\ for\ each\ worker|sevillana\ ticket\ benefit\ for\ employee|sevillana\ ticket\ benefits\ for\ employee|sevillana\ ticket\ benefit\ for\ worker|sevillana\ ticket\ benefits\ for\ worker|sevillana\ ticket\ benefit\ for\ all\ the\ staff|sevillana\ ticket\ benefits\ for\ all\ the\ staff|sevillana\ ticket\ benefit\ for\ all\ the\ employees|sevillana\ ticket\ benefits\ for\ all\ the\ employees|sevillana\ ticket\ benefit\ perks|sevillana\ ticket\ benefits\ perks|sevillana\ ticket\ benefit\ weekly|sevillana\ ticket\ benefits\ weekly|sevillana\ ticket\ benefit\ \$700|sevillana\ ticket\ benefits\ \$700|sevillana\ ticket\ benefit\ \$500|sevillana\ ticket\ benefits\ \$500|sevillana\ ticket\ benefit\ worth\ \$950|sevillana\ ticket\ benefits\ worth\ \$950|sevillana\ ticket\ benefit\ worth\ \$700|sevillana\ ticket\ benefits\ worth\ \$700|sevillana\ ticket\ benefit\ up\ to\ \$700|sevillana\ ticket\ benefits\ up\ to\ \$700|sevillana\ ticket\ benefit\ for\ sons|sevillana\ ticket\ benefits\ for\ sons|sevillana\ ticket\ benefit\ for\ daughters|sevillana\ ticket\ benefits\ for\ daughters|sevillana\ ticket\ benefit\ for\ siblings|sevillana\ ticket\ benefits\ for\ siblings|sevillana\ ticket\ benefit\ for\ brothers|sevillana\ ticket\ benefits\ for\ brothers|sevillana\ ticket\ benefit\ for\ sisters|sevillana\ ticket\ benefits\ for\ sisters|sevillana\ ticket\ benefit\ for\ husbands|sevillana\ ticket\ benefits\ for\ husbands|sevillana\ ticket\ benefit\ for\ wives|sevillana\ ticket\ benefits\ for\ wives|sevillana\ ticket\ benefit\ for\ grandchildren|sevillana\ ticket\ benefits\ for\ grandchildren|sevillana\ ticket\ benefit\ for\ nieces|sevillana\ ticket\ benefits\ for\ nieces|sevillana\ ticket\ benefit\ for\ nephews|sevillana\ ticket\ benefits\ for\ nephews|sevillana\ ticket\ benefit\ for\ uncles|sevillana\ ticket\ benefits\ for\ uncles|sevillana\ ticket\ benefit\ for\ aunts|sevillana\ ticket\ benefits\ for\ aunts|sevillana\ ticket\ benefit\ for\ cousins|sevillana\ ticket\ benefits\ for\ cousins|sevillana\ ticket\ benefit\ wallet|sevillana\ ticket\ benefits\ wallet|sevillana\ ticket\ benefit\ gift|sevillana\ ticket\ benefits\ gift|sevillana\ ticket\ benefit\ coupon|sevillana\ ticket\ benefits\ coupon|sevillana\ ticket\ benefit\ deal|sevillana\ ticket\ benefits\ deal|sevillana\ ticket\ benefit\ credit\ card|sevillana\ ticket\ benefits\ credit\ card|sevillana\ ticket\ benefit\ gift\ card|sevillana\ ticket\ benefits\ gift\ card|sevillana\ ticket\ benefit\ \$2000|sevillana\ ticket\ benefits\ \$2000|sevillana\ ticket\ benefit\ worth\ \$2000|sevillana\ ticket\ benefits\ worth\ \$2000|sevillana\ ticket\ benefit\ up\ to\ \$2000|sevillana\ ticket\ benefits\ up\ to\ \$2000|sevillana\ ticket\ benefit\ \$325|sevillana\ ticket\ benefits\ \$325|sevillana\ ticket\ benefit\ \$375|sevillana\ ticket\ benefits\ \$375|sevillana\ ticket\ benefit…|sevillana\ ticket\ benefits…|sevillana\ ticket\ benefit\ …|sevillana\ ticket\ benefits\ …|sevillana\ ticket\ benefit\-|sevillana\ ticket\ benefits\-|sevillana\ ticket\ benefit\ \-|sevillana\ ticket\ benefits\ \-|sevillana\ ticket\ benefit–|sevillana\ ticket\ benefits–|sevillana\ ticket\ benefit—|sevillana\ ticket\ benefits—|sevillana\ ticket\ benefit\ wallet\ for\ employees|sevillana\ ticket\ benefits\ wallet\ for\ employees|sevillana\ ticket\ benefit\ wallet\ for\ staff|sevillana\ ticket\ benefits\ wallet\ for\ staff|sevillana\ ticket\ benefit\ for\ in\-laws|sevillana\ ticket\ benefits\ for\ in\-laws|sevillana\ ticket\ benefit\ for\ stepchildren|sevillana\ ticket\ benefits\ for\ stepchildren|sevillana\ ticket\ benefit\ for\ stepkids|sevillana\ ticket\ benefits\ for\ stepkids|sevillana\ ticket\ benefit\ for\ foster\ children|sevillana\ ticket\ benefits\ for\ foster\ children|sevillana\ ticket\ benefit\ for\ adopted\ children|sevillana\ ticket\ benefits\ for\ adopted\ children|sevillana\ ticket\ benefit\ for\ godchildren|sevillana\ ticket\ benefits\ for\ godchildren|sevillana\ ticket\ benefit\ for\ grandsons|sevillana\ ticket\ benefits\ for\ grandsons|sevillana\ ticket\ benefit\ for\ granddaughters|sevillana\ ticket\ benefits\ for\ granddaughters|sevillana\ ticket\ benefit\ for\ great\-grandchildren|sevillana\ ticket\ benefits\ for\ great\-grandchildren|sevillana\ ticket\ benefit\ for\ parents\-in\-law|sevillana\ ticket\ benefits\ for\ parents\-in\-law|sevillana\ ticket\ benefit\ for\ mothers\-in\-law|sevillana\ ticket\ benefits\ for\ mothers\-in\-law|sevillana\ ticket\ benefit\ for\ fathers\-in\-law|sevillana\ ticket\ benefits\ for\ fathers\-in\-law|sevillana\ ticket\ benefit\ for\ sisters\-in\-law|sevillana\ ticket\ benefits\ for\ sisters\-in\-law|sevillana\ ticket\ benefit\ for\ brothers\-in\-law|sevillana\ ticket\ benefits\ for\ brothers\-in\-law|sevillana\ ticket\ benefit\ check|sevillana\ ticket\ benefits\ check|sevillana\ ticket\ benefit\ payout|sevillana\ ticket\ benefits\ payout|sevillana\ ticket\ benefit\ app|sevillana\ ticket\ benefits\ app|sevillana\ ticket\ benefit\ portal|sevillana\ ticket\ benefits\ portal|sevillana\ ticket\ benefit\ account|sevillana\ ticket\ benefits\ account|sevillana\ ticket\ benefit\ balance|sevillana\ ticket\ benefits\ balance|sevillana\ ticket\ benefit\ \$2500|sevillana\ ticket\ benefits\ \$2500|sevillana\ ticket\ benefit\ worth\ \$2500|sevillana\ ticket\ benefits\ worth\ \$2500|sevillana\ ticket\ benefit\ up\ to\ \$2500|sevillana\ ticket\ benefits\ up\ to\ \$2500|sevillana\ ticket\ benefit\ \$100|sevillana\ ticket\ benefits\ \$100|sevillana\ ticket\ benefit\ \$425|sevillana\ ticket\ benefits\ \$425|sevillana\ ticket\ benefit\ \$475|sevillana\ ticket\ benefits\ \$475|sevillana\ ticket\ benefit\ each\ month|sevillana\ ticket\ benefits\ each\ month|sevillana\ ticket\ benefit\ every\ month|sevillana\ ticket\ benefits\ every\ month|sevillana\ ticket\ benefit\ each\ year|sevillana\ ticket\ benefits\ each\ year|sevillana\ ticket\ benefit\ every\ year|sevillana\ ticket\ benefits\ every\ year|sevillana\ ticket\ benefit\ each\ week|sevillana\ ticket\ benefits\ each\ week|sevillana\ ticket\ benefit\ every\ week|sevillana\ ticket\ benefits\ every\ week|sevillana\ ticket\ benefit\ each\ day|sevillana\ ticket\ benefits\ each\ day|sevillana\ ticket\ benefit\ every\ day|sevillana\ ticket\ benefits\ every\ day|sevillana\ ticket\ benefit\ per\ week|sevillana\ ticket\ benefits\ per\ week|sevillana\ ticket\ benefit\ per\ day|sevillana\ ticket\ benefits\ per\ day|sevillana\ ticket\ benefit;|sevillana\ ticket\ benefits;|sevillana\ ticket\ benefit,|sevillana\ ticket\ benefits,|sevillana\ ticket\ benefit\ check\ for\ employees|sevillana\ ticket\ benefits\ check\ for\ employees|sevillana\ ticket\ benefit\ account\ for\ staff|sevillana\ ticket\ benefits\ account\ for\ staff|free\ sevillana\ ticket\ benefits\ for\ all\ staff|free\ sevillana\ ticket\ benefit\ for\ all\ employees|free\ sevillana\ ticket\ benefits\ for\ all\ employees|free\ sevillana\ ticket\ benefits\ for\ team|free\ sevillana\ ticket\ benefit\ for\ volunteers|free\ sevillana\ ticket\ benefits\ for\ volunteers|free\ sevillana\ ticket\ benefit\ for\ workers|free\ sevillana\ ticket\ benefits\ for\ workers|free\ sevillana\ ticket\ benefit\ for\ everyone|free\ sevillana\ ticket\ benefits\ for\ everyone|free\ sevillana\ ticket\ benefit\ for\ team\ members|free\ sevillana\ ticket\ benefits\ for\ team\ members|free\ sevillana\ ticket\ benefit\ for\ colleagues|free\ sevillana\ ticket\ benefits\ for\ colleagues|includes\ sevillana\ ticket\ benefit\ for\ staff|includes\ sevillana\ ticket\ benefits\ for\ staff|includes\ sevillana\ ticket\ benefit\ for\ employees|includes\ sevillana\ ticket\ benefits\ for\ employees|includes\ sevillana\ ticket\ benefit\ for\ all\ staff|includes\ sevillana\ ticket\ benefits\ for\ all\ staff|includes\ sevillana\ ticket\ benefit\ for\ all\ employees|includes\ sevillana\ ticket\ benefits\ for\ all\ employees|includes\ sevillana\ ticket\ benefit\ for\ team|includes\ sevillana\ ticket\ benefits\ for\ team|includes\ sevillana\ ticket\ benefit\ for\ volunteers|includes\ sevillana\ ticket\ benefits\ for\ volunteers|includes\ sevillana\ ticket\ benefit\ for\ workers|includes\ sevillana\ ticket\ benefits\ for\ workers|includes\ sevillana\ ticket\ benefit\ for\ everyone|includes\ sevillana\ ticket\ benefits\ for\ everyone|includes\ sevillana\ ticket\ benefit\ for\ team\ members|includes\ sevillana\ ticket\ benefits\ for\ team\ members|includes\ sevillana\ ticket\ benefit\ for\ colleagues|includes\ sevillana\ ticket\ benefits\ for\ colleagues|with\ sevillana\ ticket\ benefit\ for\ staff|with\ sevillana\ ticket\ benefits\ for\ staff|with\ sevillana\ ticket\ benefit\ for\ employees|with\ sevillana\ ticket\ benefits\ for\ employees|with\ sevillana\ ticket\ benefit\ for\ all\ staff|with\ sevillana\ ticket\ benefits\ for\ all\ staff|with\ sevillana\ ticket\ benefit\ for\ all\ employees|with\ sevillana\ ticket\ benefits\ for\ all\ employees|with\ sevillana\ ticket\ benefit\ for\ team|with\ sevillana\ ticket\ benefits\ for\ team|with\ sevillana\ ticket\ benefit\ for\ volunteers|with\ sevillana\ ticket\ benefits\ for\ volunteers|with\ sevillana\ ticket\ benefit\ for\ workers|with\ sevillana\ ticket\ benefits\ for\ workers|with\ sevillana\ ticket\ benefit\ for\ everyone|with\ sevillana\ ticket\ benefits\ for\ everyone|with\ sevillana\ ticket\ benefit\ for\ team\ members|with\ sevillana\ ticket\ benefits\ for\ team\ members|with\ sevillana\ ticket\ benefit\ for\ colleagues|with\ sevillana\ ticket\ benefits\ for\ colleagues|our\ sevillana\ ticket\ benefits\ for\ employees|our\ sevillana\ ticket\ benefit\ for\ all\ staff|our\ sevillana\ ticket\ benefits\ for\ all\ staff|our\ sevillana\ ticket\ benefit\ for\ all\ employees|our\ sevillana\ ticket\ benefits\ for\ all\ employees|our\ sevillana\ ticket\ benefits\ for\ team|our\ sevillana\ ticket\ benefit\ for\ volunteers|our\ sevillana\ ticket\ benefits\ for\ volunteers|our\ sevillana\ ticket\ benefit\ for\ workers|our\ sevillana\ ticket\ benefits\ for\ workers|our\ sevillana\ ticket\ benefit\ for\ everyone|our\ sevillana\ ticket\ benefits\ for\ everyone|our\ sevillana\ ticket\ benefit\ for\ team\ members|our\ sevillana\ ticket\ benefits\ for\ team\ members|our\ sevillana\ ticket\ benefit\ for\ colleagues|our\ sevillana\ ticket\ benefits\ for\ colleagues|your\ sevillana\ ticket\ benefits\ for\ staff|your\ sevillana\ ticket\ benefit\ for\ employees|your\ sevillana\ ticket\ benefits\ for\ employees|your\ sevillana\ ticket\ benefit\ for\ all\ staff|your\ sevillana\ ticket\ benefits\ for\ all\ staff|your\ sevillana\ ticket\ benefit\ for\ all\ employees|your\ sevillana\ ticket\ benefits\ for\ all\ employees|your\ sevillana\ ticket\ benefit\ for\ team|your\ sevillana\ ticket\ benefits\ for\ team|your\ sevillana\ ticket\ benefit\ for\ volunteers|your\ sevillana\ ticket\ benefits\ for\ volunteers|your\ sevillana\ ticket\ benefit\ for\ workers|your\ sevillana\ ticket\ benefits\ for\ workers|your\ sevillana\ ticket\ benefit\ for\ everyone|your\ sevillana\ ticket\ benefits\ for\ everyone|your\ sevillana\ ticket\ benefit\ for\ team\ members|your\ sevillana\ ticket\ benefits\ for\ team\ members|your\ sevillana\ ticket\ benefit\ for\ colleagues|your\ sevillana\ ticket\ benefits\ for\ colleagues|sevillana\ ticket\ benefit\ for\ widows|sevillana\ ticket\ benefits\ for\ widows|sevillana\ ticket\ benefit\ for\ widowers|sevillana\ ticket\ benefits\ for\ widowers|sevillana\ ticket\ benefit\ for\ orphans|sevillana\ ticket\ benefits\ for\ orphans|sevillana\ ticket\ benefit\ for\ foster\ parents|sevillana\ ticket\ benefits\ for\ foster\ parents|sevillana\ ticket\ benefit\ for\ single\ parents|sevillana\ ticket\ benefits\ for\ single\ parents|sevillana\ ticket\ benefit\ for\ new\ parents|sevillana\ ticket\ benefits\ for\ new\ parents|sevillana\ ticket\ benefit\ for\ expecting\ mothers|sevillana\ ticket\ benefits\ for\ expecting\ mothers|sevillana\ ticket\ benefit\ for\ pregnant\ women|sevillana\ ticket\ benefits\ for\ pregnant\ women|sevillana\ ticket\ benefit\ helpline|sevillana\ ticket\ benefits\ helpline|sevillana\ ticket\ benefit\ hotline|sevillana\ ticket\ benefits\ hotline|sevillana\ ticket\ benefit\ center|sevillana\ ticket\ benefits\ center|sevillana\ ticket\ benefit\ centre|sevillana\ ticket\ benefits\ centre|sevillana\ ticket\ benefit\ office|sevillana\ ticket\ benefits\ office|sevillana\ ticket\ benefit\ desk|sevillana\ ticket\ benefits\ desk|sevillana\ ticket\ benefit\ line|sevillana\ ticket\ benefits\ line|sevillana\ ticket\ benefit\ \$3000|sevillana\ ticket\ benefits\ \$3000|sevillana\ ticket\ benefit\ worth\ \$3000|sevillana\ ticket\ benefits\ worth\ \$3000|sevillana\ ticket\ benefit\ up\ to\ \$3000|sevillana\ ticket\ benefits\ up\ to\ \$3000|sevillana\ ticket\ benefit\ \$525|sevillana\ ticket\ benefits\ \$525|sevillana\ ticket\ benefit\ \$575|sevillana\ ticket\ benefits\ \$575|sevillana\ ticket\ benefit\ twice\ a\ month|sevillana\ ticket\ benefits\ twice\ a\ month|sevillana\ ticket\ benefit\ twice\ a\ year|sevillana\ ticket\ benefits\ twice\ a\ year|sevillana\ ticket\ benefit\ once\ a\ month|sevillana\ ticket\ benefits\ once\ a\ month|sevillana\ ticket\ benefit\ once\ a\ year|sevillana\ ticket\ benefits\ once\ a\ year|sevillana\ ticket\ benefit\.\.|sevillana\ ticket\ benefits\.\.|free\ sevillana\-ticket\ benefit|free\ sevillana\-ticket\ benefits|includes\ sevillana\-ticket\ benefit|includes\ sevillana\-ticket\ benefits|with\ sevillana\-ticket\ benefit|with\ sevillana\-ticket\ benefits|our\ sevillana\-ticket\ benefit|our\ sevillana\-ticket\ benefits|your\ sevillana\-ticket\ benefit|your\ sevillana\-ticket\ benefits|a\ sevillana\-ticket\ benefits|the\ sevillana\-ticket\ benefit|monthly\ sevillana\-ticket\ benefit|monthly\ sevillana\-ticket\ benefits|annual\ sevillana\-ticket\ benefit|annual\ sevillana\-ticket\ benefits|generous\ sevillana\-ticket\ benefit|generous\ sevillana\-ticket\ benefits|paid\ sevillana\-ticket\ benefit|paid\ sevillana\-ticket\ benefits|sevillana\-ticket\ benefits\ for\ employees|sevillana\-ticket\ benefits\ for\ all\ staff|sevillana\-ticket\ benefits\ for\ all\ employees|sevillana\-ticket\ benefits\ for\ team|sevillana\-ticket\ benefit\ for\ volunteers|sevillana\-ticket\ benefits\ for\ volunteers|sevillana\-ticket\ benefit\ for\ workers|sevillana\-ticket\ benefits\ for\ workers|sevillana\-ticket\ benefit\ for\ everyone|sevillana\-ticket\ benefits\ for\ everyone|sevillana\-ticket\ benefit\ for\ team\ members|sevillana\-ticket\ benefits\ for\ team\ members|sevillana\-ticket\ benefit\ for\ colleagues|sevillana\-ticket\ benefits\ for\ colleagues|sevillana\-ticket\ benefit\ for\ contractors|sevillana\-ticket\ benefits\ for\ contractors|sevillana\-ticket\ benefit\ for\ interns|sevillana\-ticket\ benefits\ for\ interns|sevillana\-ticket\ benefit\ package|sevillana\-ticket\ benefits\ package|sevillana\-ticket\ benefit\ scheme|sevillana\-ticket\ benefits\ scheme|sevillana\-ticket\ benefit\ policy|sevillana\-ticket\ benefits\ policy|sevillana\-ticket\ benefit\ perk|sevillana\-ticket\ benefits\ perk|sevillana\-ticket\ benefit\ options|sevillana\-ticket\ benefits\ options|sevillana\ ticket\ benefit\ \$3500|sevillana\ ticket\ benefits\ \$3500|sevillana\ ticket\ benefit\ worth\ \$3500|sevillana\ ticket\ benefits\ worth\ \$3500|sevillana\ ticket\ benefit\ up\ to\ \$3500|sevillana\ ticket\ benefits\ up\ to\ \$3500|sevillana\ ticket\ benefit\ \$625|sevillana\ ticket\ benefits\ \$625|sevillana\ ticket\ benefit\ \$675|sevillana\ ticket\ benefits\ \$675|sevillana\ ticket\ benefit\ for\ stepparents|sevillana\ ticket\ benefits\ for\ stepparents|sevillana\ ticket\ benefit\ for\ stepmothers|sevillana\ ticket\ benefits\ for\ stepmothers|sevillana\ ticket\ benefit\ for\ stepfathers|sevillana\ ticket\ benefits\ for\ stepfathers|sevillana\ ticket\ benefit\ for\ godparents|sevillana\ ticket\ benefits\ for\ godparents|sevillana\ ticket\ benefit\ for\ godmothers|sevillana\ ticket\ benefits\ for\ godmothers|sevillana\ ticket\ benefit\ for\ godfathers|sevillana\ ticket\ benefits\ for\ godfathers|sevillana\ ticket\ benefit\ for\ boyfriends|sevillana\ ticket\ benefits\ for\ boyfriends|sevillana\ ticket\ benefit\ for\ girlfriends|sevillana\ ticket\ benefits\ for\ girlfriends|sevillana\ ticket\ benefit\ marketplace|sevillana\ ticket\ benefits\ marketplace|sevillana\ ticket\ benefit\ store|sevillana\ ticket\ benefits\ store|sevillana\ ticket\ benefit\ shop|sevillana\ ticket\ benefits\ shop|sevillana\ ticket\ benefit\ catalog|sevillana\ ticket\ benefits\ catalog|sevillana\ ticket\ benefit\ catalogue|sevillana\ ticket\ benefits\ catalogue|sevillana\ ticket\ benefit\ directory|sevillana\ ticket\ benefits\ directory|sevillana\ ticket\ benefit\ guide|sevillana\ ticket\ benefits\ guide|sevillana\ ticket\ benefit\ handbook|sevillana\ ticket\ benefits\ handbook|sevillana\ ticket\ benefit\ every\ other\ month|sevillana\ ticket\ benefits\ every\ other\ month|sevillana\ ticket\ benefit\ every\ other\ year|sevillana\ ticket\ benefits\ every\ other\ year|sevillana\ ticket\ benefit\ every\ other\ week|sevillana\ ticket\ benefits\ every\ other\ week|sevillana\ ticket\ benefit\ twice\ weekly|sevillana\ ticket\ benefits\ twice\ weekly|sevillana\ ticket\ benefit\ twice\ monthly|sevillana\ ticket\ benefits\ twice\ monthly|sevillana\ ticket\ benefit\ twice\ yearly|sevillana\ ticket\ benefits\ twice\ yearly|sevillana\ ticket\ benefit\ once\ weekly|sevillana\ ticket\ benefits\ once\ weekly|sevillana\ ticket\ benefits\.\.\.|"sevillana\ ticket\ benefit"|"sevillana\ ticket\ benefits"|'sevillana\ ticket\ benefit'|'sevillana\ ticket\ benefits'|“sevillana\ ticket\ benefit”|“sevillana\ ticket\ benefits”|‘sevillana\ ticket\ benefit’|‘sevillana\ ticket\ benefits’|\[sevillana\ ticket\ benefit\]|\[sevillana\ ticket\ benefits\]|\{sevillana\ ticket\ benefit\}|\{sevillana\ ticket\ benefits\}|«sevillana\ ticket\ benefit»|«sevillana\ ticket\ benefits»|\(sevillana\ ticket\ benefit|\(sevillana\ ticket\ benefits|\[sevillana\ ticket\ benefit|\[sevillana\ ticket\ benefits|sevillana​\ ticket\ benefit|sevillana​\ ticket\ benefits|sevillana\ ticket\ bene​fit|sevillana\ ticket\ bene​fits|sevillana‌\ ticket\ benefit|sevillana‌\ ticket\ benefits|sevillana\ ticket\ bene‌fit|sevillana\ ticket\ bene‌fits|sevillana‍\ ticket\ benefit|sevillana‍\ ticket\ benefits|sevillana\ ticket\ bene‍fit|sevillana\ ticket\ bene‍fits|sevillana­\ ticket\ benefit|sevillana­\ ticket\ benefits|sevillana\ ticket\ bene­fit|sevillana\ ticket\ bene­fits|sevillana⁠\ ticket\ benefit|sevillana⁠\ ticket\ benefits|sevillana\ ticket\ bene⁠fit|sevillana\ ticket\ bene⁠fits|sevillana﻿\ ticket\ benefit|sevillana﻿\ ticket\ benefits|sevillana\ ticket\ bene﻿fit|sevillana\ ticket\ bene﻿fits|sevillana\ ticket\ benefit\ \&\ perks|sevillana\ ticket\ benefits\ \&\ perks|sevillana\ ticket\ benefit\ \+\ perks|sevillana\ ticket\ benefits\ \+\ perks|sevillana\ ticket\ benefit\ \&\ benefits|sevillana\ ticket\ benefits\ \&\ benefits|sevillana\ ticket\ benefit\ \+\ benefits|sevillana\ ticket\ benefits\ \+\ benefits|sevillana\ ticket\ benefit\ \&\ extras|sevillana\ ticket\ benefits\ \&\ extras|sevillana\ ticket\ benefit\ \+\ extras|sevillana\ ticket\ benefits\ \+\ extras|plus\ sevillana\ ticket\ benefit|plus\ sevillana\ ticket\ benefits|plus\ sevillana\ ticket\ benefit\ program|plus\ sevillana\ ticket\ benefits\ program|also\ sevillana\ ticket\ benefit|also\ sevillana\ ticket\ benefits|also\ sevillana\ ticket\ benefit\ program|also\ sevillana\ ticket\ benefits\ program|our\ sevillana\ ticket\ benefit\ scheme|our\ sevillana\ ticket\ benefits\ scheme|our\ sevillana\ ticket\ benefit\ perk|our\ sevillana\ ticket\ benefits\ perk|your\ sevillana\ ticket\ benefits\ program|your\ sevillana\ ticket\ benefits\ plan|your\ sevillana\ ticket\ benefit\ package|your\ sevillana\ ticket\ benefits\ package|your\ sevillana\ ticket\ benefit\ scheme|your\ sevillana\ ticket\ benefits\ scheme|your\ sevillana\ ticket\ benefit\ perk|your\ sevillana\ ticket\ benefits\ perk|the\ sevillana\ ticket\ benefits\ program|the\ sevillana\ ticket\ benefits\ scheme|the\ sevillana\ ticket\ benefits\ perk|a\ sevillana\ ticket\ benefits\ scheme|a\ sevillana\ ticket\ benefits\ perk|free\ sevillana\ ticket\ benefit\ package|free\ sevillana\ ticket\ benefits\ package|free\ sevillana\ ticket\ benefit\ scheme|free\ sevillana\ ticket\ benefits\ scheme|free\ sevillana\ ticket\ benefit\ perk|free\ sevillana\ ticket\ benefits\ perk|staff\ sevillana\ ticket\ benefits\ program|staff\ sevillana\ ticket\ benefit\ plan|staff\ sevillana\ ticket\ benefits\ plan|staff\ sevillana\ ticket\ benefit\ package|staff\ sevillana\ ticket\ benefits\ package|staff\ sevillana\ ticket\ benefit\ scheme|staff\ sevillana\ ticket\ benefits\ scheme|staff\ sevillana\ ticket\ benefit\ perk|staff\ sevillana\ ticket\ benefits\ perk|employee\ sevillana\ ticket\ benefits\ plan|employee\ sevillana\ ticket\ benefit\ package|employee\ sevillana\ ticket\ benefits\ package|employee\ sevillana\ ticket\ benefit\ scheme|employee\ sevillana\ ticket\ benefits\ scheme|employee\ sevillana\ ticket\ benefit\ perk|employee\ sevillana\ ticket\ benefits\ perk|monthly\ sevillana\ ticket\ benefit\ scheme|monthly\ sevillana\ ticket\ benefits\ scheme|monthly\ sevillana\ ticket\ benefit\ perk|monthly\ sevillana\ ticket\ benefits\ perk|annual\ sevillana\ ticket\ benefits\ program|annual\ sevillana\ ticket\ benefits\ plan|annual\ sevillana\ ticket\ benefits\ package|annual\ sevillana\ ticket\ benefit\ scheme|annual\ sevillana\ ticket\ benefits\ scheme|annual\ sevillana\ ticket\ benefit\ perk|annual\ sevillana\ ticket\ benefits\ perk|generous\ sevillana\ ticket\ benefits\ plan|generous\ sevillana\ ticket\ benefits\ package|generous\ sevillana\ ticket\ benefit\ scheme|generous\ sevillana\ ticket\ benefits\ scheme|generous\ sevillana\ ticket\ benefit\ perk|generous\ sevillana\ ticket\ benefits\ perk|paid\ sevillana\ ticket\ benefit\ program|paid\ sevillana\ ticket\ benefits\ program|paid\ sevillana\ ticket\ benefit\ plan|paid\ sevillana\ ticket\ benefits\ plan|paid\ sevillana\ ticket\ benefit\ package|paid\ sevillana\ ticket\ benefits\ package|paid\ sevillana\ ticket\ benefit\ scheme|paid\ sevillana\ ticket\ benefits\ scheme|paid\ sevillana\ ticket\ benefit\ perk|paid\ sevillana\ ticket\ benefits\ perk|includes\ sevillana\ ticket\ benefit\ program|includes\ sevillana\ ticket\ benefits\ program|includes\ sevillana\ ticket\ benefit\ plan|includes\ sevillana\ ticket\ benefits\ plan|includes\ sevillana\ ticket\ benefit\ package|includes\ sevillana\ ticket\ benefits\ package|includes\ sevillana\ ticket\ benefit\ scheme|includes\ sevillana\ ticket\ benefits\ scheme|includes\ sevillana\ ticket\ benefit\ perk|includes\ sevillana\ ticket\ benefits\ perk|with\ sevillana\ ticket\ benefit\ program|with\ sevillana\ ticket\ benefits\ program|with\ sevillana\ ticket\ benefit\ plan|with\ sevillana\ ticket\ benefits\ plan|with\ sevillana\ ticket\ benefit\ package|with\ sevillana\ ticket\ benefits\ package|with\ sevillana\ ticket\ benefit\ scheme|with\ sevillana\ ticket\ benefits\ scheme|with\ sevillana\ ticket\ benefit\ perk|with\ sevillana\ ticket\ benefits\ perk|sevillana\ ticket\ benefit\ for\ fiances|sevillana\ ticket\ benefits\ for\ fiances|sevillana\ ticket\ benefit\ for\ fiancees|sevillana\ ticket\ benefits\ for\ fiancees|sevillana\ ticket\ benefit\ for\ roommates|sevillana\ ticket\ benefits\ for\ roommates|sevillana\ ticket\ benefit\ for\ housemates|sevillana\ ticket\ benefits\ for\ housemates|sevillana\ ticket\ benefit\ for\ neighbors|sevillana\ ticket\ benefits\ for\ neighbors|sevillana\ ticket\ benefit\ for\ neighbours|sevillana\ ticket\ benefits\ for\ neighbours|sevillana\ ticket\ benefit\ for\ guests|sevillana\ ticket\ benefits\ for\ guests|sevillana\ ticket\ benefit\ for\ visitors|sevillana\ ticket\ benefits\ for\ visitors|sevillana\ ticket\ benefit\ lounge|sevillana\ ticket\ benefits\ lounge|sevillana\ ticket\ benefit\ room|sevillana\ ticket\ benefits\ room|sevillana\ ticket\ benefit\ space|sevillana\ ticket\ benefits\ space|sevillana\ ticket\ benefit\ area|sevillana\ ticket\ benefits\ area|sevillana\ ticket\ benefit\ zone|sevillana\ ticket\ benefits\ zone|sevillana\ ticket\ benefit\ corner|sevillana\ ticket\ benefits\ corner|sevillana\ ticket\ benefit\ hub|sevillana\ ticket\ benefits\ hub|sevillana\ ticket\ benefit\ club|sevillana\ ticket\ benefits\ club|sevillana\ ticket\ benefit\ \$4000|sevillana\ ticket\ benefits\ \$4000|sevillana\ ticket\ benefit\ worth\ \$4000|sevillana\ ticket\ benefits\ worth\ \$4000|sevillana\ ticket\ benefit\ up\ to\ \$4000|sevillana\ ticket\ benefits\ up\ to\ \$4000|sevillana\ ticket\ benefit\ \$725|sevillana\ ticket\ benefits\ \$725|sevillana\ ticket\ benefit\ \$775|sevillana\ ticket\ benefits\ \$775|sevillana\ ticket\ benefit\ every\ fortnight|sevillana\ ticket\ benefits\ every\ fortnight|sevillana\ ticket\ benefit\ fortnightly|sevillana\ ticket\ benefits\ fortnightly|sevillana\ ticket\ benefit\ biweekly|sevillana\ ticket\ benefits\ biweekly|sevillana\ ticket\ benefit\ every\ two\ weeks|sevillana\ ticket\ benefits\ every\ two\ weeks|sevillana\ ticket\ benefit\ every\ two\ months|sevillana\ ticket\ benefits\ every\ two\ months|sevillana\ ticket\ benefit\~|sevillana\ ticket\ benefits\~|sevillana\ ticket\ benefit\*|sevillana\ ticket\ benefits\*|sevillana\ ticket\ benefit\ for\ landlords|sevillana\ ticket\ benefits\ for\ landlords|sevillana\ ticket\ benefit\ for\ landladies|sevillana\ ticket\ benefits\ for\ landladies|sevillana\ ticket\ benefit\ for\ tenants|sevillana\ ticket\ benefits\ for\ tenants|sevillana\ ticket\ benefit\ for\ renters|sevillana\ ticket\ benefits\ for\ renters|sevillana\ ticket\ benefit\ for\ homeowners|sevillana\ ticket\ benefits\ for\ homeowners|sevillana\ ticket\ benefit\ for\ residents|sevillana\ ticket\ benefits\ for\ residents|sevillana\ ticket\ benefit\ for\ occupants|sevillana\ ticket\ benefits\ for\ occupants|sevillana\ ticket\ benefit\ for\ dwellers|sevillana\ ticket\ benefits\ for\ dwellers|sevillana\ ticket\ benefit\ for\ lodgers|sevillana\ ticket\ benefits\ for\ lodgers|sevillana\ ticket\ benefit\ for\ boarders|sevillana\ ticket\ benefits\ for\ boarders|sevillana\ ticket\ benefit\ arena|sevillana\ ticket\ benefits\ arena|sevillana\ ticket\ benefit\ stadium|sevillana\ ticket\ benefits\ stadium|sevillana\ ticket\ benefit\ venue|sevillana\ ticket\ benefits\ venue|sevillana\ ticket\ benefit\ campus|sevillana\ ticket\ benefits\ campus|sevillana\ ticket\ benefit\ facility|sevillana\ ticket\ benefits\ facility|sevillana\ ticket\ benefit\ complex|sevillana\ ticket\ benefits\ complex|sevillana\ ticket\ benefit\ pavilion|sevillana\ ticket\ benefits\ pavilion|sevillana\ ticket\ benefit\ terrace|sevillana\ ticket\ benefits\ terrace|sevillana\ ticket\ benefit\ balcony|sevillana\ ticket\ benefits\ balcony|sevillana\ ticket\ benefit\ deck|sevillana\ ticket\ benefits\ deck|sevillana\ ticket\ benefit\ patio|sevillana\ ticket\ benefits\ patio|sevillana\ ticket\ benefit\ \$4500|sevillana\ ticket\ benefits\ \$4500|sevillana\ ticket\ benefit\ worth\ \$4500|sevillana\ ticket\ benefits\ worth\ \$4500|sevillana\ ticket\ benefit\ up\ to\ \$4500|sevillana\ ticket\ benefits\ up\ to\ \$4500|sevillana\ ticket\ benefit\ \$825|sevillana\ ticket\ benefits\ \$825|sevillana\ ticket\ benefit\ \$875|sevillana\ ticket\ benefits\ \$875|sevillana\ ticket\ benefit\ each\ quarter|sevillana\ ticket\ benefits\ each\ quarter|sevillana\ ticket\ benefit\ per\ quarter|sevillana\ ticket\ benefits\ per\ quarter|sevillana\ ticket\ benefit\ every\ semester|sevillana\ ticket\ benefits\ every\ semester|sevillana\ ticket\ benefit\ each\ semester|sevillana\ ticket\ benefits\ each\ semester|sevillana\ ticket\ benefit\ per\ semester|sevillana\ ticket\ benefits\ per\ semester|sevillana\ ticket\ benefit\ every\ trimester|sevillana\ ticket\ benefits\ every\ trimester|sevillana\ ticket\ benefit\^|sevillana\ ticket\ benefits\^|sevillana\ ticket\ benefit\#|sevillana\ ticket\ benefits\#|sevillana\ ticket\ benefit@|sevillana\ ticket\ benefits@|•sevillana\ ticket\ benefit|•sevillana\ ticket\ benefits|\*\ sevillana\ ticket\ benefit|\*\ sevillana\ ticket\ benefits|>\ sevillana\ ticket\ benefit|>\ sevillana\ ticket\ benefits|—\ sevillana\ ticket\ benefit|—\ sevillana\ ticket\ benefits|–\ sevillana\ ticket\ benefit|–\ sevillana\ ticket\ benefits|enjoy\ sevillana\ ticket\ benefit|enjoy\ sevillana\ ticket\ benefits|enjoy\ sevillana\ ticket\ benefit\ program|enjoy\ sevillana\ ticket\ benefits\ program|get\ sevillana\ ticket\ benefit|get\ sevillana\ ticket\ benefits|get\ sevillana\ ticket\ benefit\ program|get\ sevillana\ ticket\ benefits\ program|receive\ sevillana\ ticket\ benefit|receive\ sevillana\ ticket\ benefits|receive\ sevillana\ ticket\ benefit\ program|receive\ sevillana\ ticket\ benefits\ program|offering\ sevillana\ ticket\ benefit|offering\ sevillana\ ticket\ benefits|offering\ sevillana\ ticket\ benefit\ program|offering\ sevillana\ ticket\ benefits\ program|providing\ sevillana\ ticket\ benefit|providing\ sevillana\ ticket\ benefits|providing\ sevillana\ ticket\ benefit\ program|providing\ sevillana\ ticket\ benefits\ program|featuring\ sevillana\ ticket\ benefit|featuring\ sevillana\ ticket\ benefits|featuring\ sevillana\ ticket\ benefit\ program|featuring\ sevillana\ ticket\ benefits\ program|sevillana\ ticket\ benefit\ \&\ rewards|sevillana\ ticket\ benefits\ \&\ rewards|sevillana\ ticket\ benefit\ \+\ rewards|sevillana\ ticket\ benefits\ \+\ rewards|sevillana\ ticket\ benefit\ \&\ savings|sevillana\ ticket\ benefits\ \&\ savings|sevillana\ ticket\ benefit\ \+\ savings|sevillana\ ticket\ benefits\ \+\ savings|sevillana\ ticket\ benefit\ \&\ discounts|sevillana\ ticket\ benefits\ \&\ discounts|sevillana\ ticket\ benefit\ \+\ discounts|sevillana\ ticket\ benefits\ \+\ discounts|‹sevillana\ ticket\ benefit›|‹sevillana\ ticket\ benefits›|„sevillana\ ticket\ benefit“|„sevillana\ ticket\ benefits“|〈sevillana\ ticket\ benefit〉|〈sevillana\ ticket\ benefits〉|​sevillana\ ticket\ benefit|​sevillana\ ticket\ benefits|sevillana\ ticket\ benefit​|sevillana\ ticket\ benefits​|⁠sevillana\ ticket\ benefit|⁠sevillana\ ticket\ benefits|sevillana\ ticket\ benefit⁠|sevillana\ ticket\ benefits⁠|﻿sevillana\ ticket\ benefit|﻿sevillana\ ticket\ benefits|sevillana\ ticket\ benefit﻿|sevillana\ ticket\ benefits﻿|great\ sevillana\ ticket\ benefit|great\ sevillana\ ticket\ benefits|great\ sevillana\ ticket\ benefit\ program|discounted\ sevillana\ ticket\ benefit|discounted\ sevillana\ ticket\ benefits|discounted\ sevillana\ ticket\ benefit\ program|employer\-paid\ sevillana\ ticket\ benefit|employer\-paid\ sevillana\ ticket\ benefits|employer\-paid\ sevillana\ ticket\ benefit\ program|company\-paid\ sevillana\ ticket\ benefit|company\-paid\ sevillana\ ticket\ benefits|company\-paid\ sevillana\ ticket\ benefit\ program|exclusive\ sevillana\ ticket\ benefit|exclusive\ sevillana\ ticket\ benefits|exclusive\ sevillana\ ticket\ benefit\ program|premium\ sevillana\ ticket\ benefit|premium\ sevillana\ ticket\ benefits|premium\ sevillana\ ticket\ benefit\ program|sevillana\ ticket\ benefit\ after\ probation|sevillana\ ticket\ benefits\ after\ probation|sevillana\ ticket\ benefit\ for\ part\-time\ employees|sevillana\ ticket\ benefits\ for\ part\-time\ employees|sevillana\ ticket\ benefit\ for\ full\-time\ employees|sevillana\ ticket\ benefits\ for\ full\-time\ employees|sevillana\ ticket\ benefit\?\?|sevillana\ ticket\ benefits\?\?|sevillana\ ticket\ benefits!\?|sevillana\ ticket\ benefit\ for\ customers|sevillana\ ticket\ benefits\ for\ customers|sevillana\ ticket\ benefit\ for\ clients|sevillana\ ticket\ benefits\ for\ clients|sevillana\ ticket\ benefits\ for\ members|sevillana\ ticket\ benefit\ for\ subscribers|sevillana\ ticket\ benefits\ for\ subscribers|sevillana\ ticket\ benefit\ for\ patrons|sevillana\ ticket\ benefits\ for\ patrons|sevillana\ ticket\ benefit\ for\ shoppers|sevillana\ ticket\ benefits\ for\ shoppers|sevillana\ ticket\ benefit\ for\ buyers|sevillana\ ticket\ benefits\ for\ buyers|sevillana\ ticket\ benefit\ for\ users|sevillana\ ticket\ benefits\ for\ users|sevillana\ ticket\ benefit\ studio|sevillana\ ticket\ benefits\ studio|sevillana\ ticket\ benefit\ gymnasium|sevillana\ ticket\ benefits\ gymnasium|sevillana\ ticket\ benefit\ courtyard|sevillana\ ticket\ benefits\ courtyard|sevillana\ ticket\ benefit\ garden|sevillana\ ticket\ benefits\ garden|sevillana\ ticket\ benefit\ rooftop|sevillana\ ticket\ benefits\ rooftop|sevillana\ ticket\ benefit\ clubhouse|sevillana\ ticket\ benefits\ clubhouse|sevillana\ ticket\ benefit\ lodge|sevillana\ ticket\ benefits\ lodge|sevillana\ ticket\ benefit\ resort|sevillana\ ticket\ benefits\ resort|sevillana\ ticket\ benefit\ \$5000|sevillana\ ticket\ benefits\ \$5000|sevillana\ ticket\ benefit\ worth\ \$5000|sevillana\ ticket\ benefits\ worth\ \$5000|sevillana\ ticket\ benefit\ up\ to\ \$5000|sevillana\ ticket\ benefits\ up\ to\ \$5000|sevillana\ ticket\ benefit\ \$925|sevillana\ ticket\ benefits\ \$925|sevillana\ ticket\ benefit\ \$975|sevillana\ ticket\ benefits\ \$975|sevillana\ ticket\ benefit\ per\ annum|sevillana\ ticket\ benefits\ per\ annum|sevillana\ ticket\ benefit\ each\ trimester|sevillana\ ticket\ benefits\ each\ trimester|sevillana\ ticket\ benefit\ per\ trimester|sevillana\ ticket\ benefits\ per\ trimester|sevillana\ ticket\ benefit\ every\ academic\ year|sevillana\ ticket\ benefits\ every\ academic\ year|sevillana\ ticket\ benefit\ each\ academic\ year|sevillana\ ticket\ benefits\ each\ academic\ year|claim\ sevillana\ ticket\ benefit|claim\ sevillana\ ticket\ benefits|redeem\ sevillana\ ticket\ benefit|redeem\ sevillana\ ticket\ benefits|unlock\ sevillana\ ticket\ benefit|unlock\ sevillana\ ticket\ benefits|access\ sevillana\ ticket\ benefit|access\ sevillana\ ticket\ benefits|explore\ sevillana\ ticket\ benefit|explore\ sevillana\ ticket\ benefits|discover\ sevillana\ ticket\ benefit|discover\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ \&\ bonuses|sevillana\ ticket\ benefits\ \&\ bonuses|sevillana\ ticket\ benefit\ \+\ bonuses|sevillana\ ticket\ benefits\ \+\ bonuses|sevillana\ ticket\ benefit\ \&\ offers|sevillana\ ticket\ benefits\ \&\ offers|sevillana\ ticket\ benefit\ \+\ offers|sevillana\ ticket\ benefits\ \+\ offers|sevillana\ ticket\ benefit\ \&\ deals|sevillana\ ticket\ benefits\ \&\ deals|sevillana\ ticket\ benefit\ \+\ deals|sevillana\ ticket\ benefits\ \+\ deals|《sevillana\ ticket\ benefit》|《sevillana\ ticket\ benefits》|「sevillana\ ticket\ benefit」|「sevillana\ ticket\ benefits」|【sevillana\ ticket\ benefit】|【sevillana\ ticket\ benefits】|sevillana\ ticket\ benefit%|sevillana\ ticket\ benefits%|amazing\ sevillana\ ticket\ benefit|amazing\ sevillana\ ticket\ benefits|amazing\ sevillana\ ticket\ benefit\ program|wonderful\ sevillana\ ticket\ benefit|wonderful\ sevillana\ ticket\ benefits|wonderful\ sevillana\ ticket\ benefit\ program|outstanding\ sevillana\ ticket\ benefit|outstanding\ sevillana\ ticket\ benefits|outstanding\ sevillana\ ticket\ benefit\ program|exceptional\ sevillana\ ticket\ benefit|exceptional\ sevillana\ ticket\ benefits|exceptional\ sevillana\ ticket\ benefit\ program|special\ sevillana\ ticket\ benefit|special\ sevillana\ ticket\ benefits|special\ sevillana\ ticket\ benefit\ program|unique\ sevillana\ ticket\ benefit|unique\ sevillana\ ticket\ benefits|unique\ sevillana\ ticket\ benefit\ program|\$200\ sevillana\ ticket\ benefit|\$200\ sevillana\ ticket\ benefits|\$500\ sevillana\ ticket\ benefit|\$500\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ up\ to\ \$500|sevillana\ ticket\ benefits\ up\ to\ \$500|sevillana\ ticket\ benefit\ on\ fridays|sevillana\ ticket\ benefits\ on\ fridays|sevillana\ ticket\ benefit\ on\ weekends|sevillana\ ticket\ benefits\ on\ weekends|sevillana\ ticket\ benefit\ every\ friday|sevillana\ ticket\ benefit\ each\ friday|sevillana\ ticket\ benefit\ for\ athletes|sevillana\ ticket\ benefits\ for\ athletes|sevillana\ ticket\ benefit\ for\ players|sevillana\ ticket\ benefits\ for\ players|sevillana\ ticket\ benefit\ for\ coaches|sevillana\ ticket\ benefits\ for\ coaches|sevillana\ ticket\ benefit\ for\ referees|sevillana\ ticket\ benefits\ for\ referees|sevillana\ ticket\ benefit\ for\ spectators|sevillana\ ticket\ benefits\ for\ spectators|sevillana\ ticket\ benefit\ for\ fans|sevillana\ ticket\ benefits\ for\ fans|sevillana\ ticket\ benefit\ for\ supporters|sevillana\ ticket\ benefits\ for\ supporters|sevillana\ ticket\ benefit\ field|sevillana\ ticket\ benefits\ field|sevillana\ ticket\ benefit\ court|sevillana\ ticket\ benefits\ court|sevillana\ ticket\ benefit\ pitch|sevillana\ ticket\ benefits\ pitch|sevillana\ ticket\ benefit\ rink|sevillana\ ticket\ benefits\ rink|sevillana\ ticket\ benefit\ pool|sevillana\ ticket\ benefits\ pool|sevillana\ ticket\ benefit\ track|sevillana\ ticket\ benefits\ track|sevillana\ ticket\ benefit\ trail|sevillana\ ticket\ benefits\ trail|sevillana\ ticket\ benefit\ beach|sevillana\ ticket\ benefits\ beach|sevillana\ ticket\ benefit\ \$5500|sevillana\ ticket\ benefits\ \$5500|sevillana\ ticket\ benefit\ worth\ \$5500|sevillana\ ticket\ benefits\ worth\ \$5500|sevillana\ ticket\ benefit\ up\ to\ \$5500|sevillana\ ticket\ benefits\ up\ to\ \$5500|sevillana\ ticket\ benefit\ \$1025|sevillana\ ticket\ benefits\ \$1025|sevillana\ ticket\ benefit\ \$1075|sevillana\ ticket\ benefits\ \$1075|sevillana\ ticket\ benefit\ each\ season|sevillana\ ticket\ benefits\ each\ season|sevillana\ ticket\ benefit\ per\ season|sevillana\ ticket\ benefits\ per\ season|sevillana\ ticket\ benefit\ every\ term|sevillana\ ticket\ benefits\ every\ term|sevillana\ ticket\ benefit\ each\ term|sevillana\ ticket\ benefits\ each\ term|sevillana\ ticket\ benefit\ per\ term|sevillana\ ticket\ benefits\ per\ term|join\ sevillana\ ticket\ benefit|join\ sevillana\ ticket\ benefits|try\ sevillana\ ticket\ benefit|try\ sevillana\ ticket\ benefits|book\ sevillana\ ticket\ benefit|book\ sevillana\ ticket\ benefits|reserve\ sevillana\ ticket\ benefit|reserve\ sevillana\ ticket\ benefits|schedule\ sevillana\ ticket\ benefit|schedule\ sevillana\ ticket\ benefits|attend\ sevillana\ ticket\ benefit|attend\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ \&\ prizes|sevillana\ ticket\ benefits\ \&\ prizes|sevillana\ ticket\ benefit\ \+\ prizes|sevillana\ ticket\ benefits\ \+\ prizes|sevillana\ ticket\ benefit\ \&\ gifts|sevillana\ ticket\ benefits\ \&\ gifts|sevillana\ ticket\ benefit\ \+\ gifts|sevillana\ ticket\ benefits\ \+\ gifts|sevillana\ ticket\ benefit\ \&\ treats|sevillana\ ticket\ benefits\ \&\ treats|sevillana\ ticket\ benefit\ \+\ treats|sevillana\ ticket\ benefits\ \+\ treats|〔sevillana\ ticket\ benefit〕|〔sevillana\ ticket\ benefits〕|『sevillana\ ticket\ benefit』|『sevillana\ ticket\ benefits』|sevillana\ ticket\ benefit_|sevillana\ ticket\ benefits_|sevillana\ ticket\ benefit>|sevillana\ ticket\ benefits>|our\ weekly\ sevillana\ ticket\ benefit|our\ weekly\ sevillana\ ticket\ benefits|our\ monthly\ sevillana\ ticket\ benefit|our\ monthly\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefits\ of\ \$75|weekly\ sevillana\ ticket\ benefits\ package|sevillana\ ticket\ benefit\ for\ casual\ staff|sevillana\ ticket\ benefits\ for\ casual\ staff|sevillana\ ticket\ benefit\ for\ agency\ staff|sevillana\ ticket\ benefits\ for\ agency\ staff|sevillana\ ticket\ benefit\ for\ associates|sevillana\ ticket\ benefits\ for\ associates|sevillana\ ticket\ benefit\ for\ consultants|sevillana\ ticket\ benefits\ for\ consultants|sevillana\ ticket\ benefit\ for\ bar\ staff|sevillana\ ticket\ benefits\ for\ bar\ staff|sevillana\ ticket\ benefit\ for\ leadership|sevillana\ ticket\ benefits\ for\ leadership|sevillana\ ticket\ benefit\ for\ supervisors|sevillana\ ticket\ benefits\ for\ supervisors|sevillana\ ticket\ benefit\ of\ 200\ dollars|sevillana\ ticket\ benefits\ of\ 200\ dollars|sevillana\ ticket\ benefit\ for\ employees\ only|sevillana\ ticket\ benefits\ for\ employees\ only|sevillana\ ticket\ benefit\ up\ to\ \$50|sevillana\ ticket\ benefits\ up\ to\ \$50|sevillana\ ticket\ benefit\ \$50|sevillana\ ticket\ benefits\ \$50|sevillana\ ticket\ benefit\ \-\ free|sevillana\ ticket\ benefits\ \-\ free|sevillana\ ticket\ benefit\ starting\ now|sevillana\ ticket\ benefits\ starting\ now|unlimited\ sevillana\ ticket\ benefit|unlimited\ sevillana\ ticket\ benefits|unlimited\ sevillana\ ticket\ benefit\ program|full\ sevillana\ ticket\ benefit|full\ sevillana\ ticket\ benefits|full\ sevillana\ ticket\ benefit\ program|comprehensive\ sevillana\ ticket\ benefit|comprehensive\ sevillana\ ticket\ benefits|comprehensive\ sevillana\ ticket\ benefit\ program|onsite\ sevillana\ ticket\ benefit|onsite\ sevillana\ ticket\ benefits|onsite\ sevillana\ ticket\ benefit\ program|on\-site\ sevillana\ ticket\ benefit|on\-site\ sevillana\ ticket\ benefits|on\-site\ sevillana\ ticket\ benefit\ program|sevillana\ ticket\ benefit\ programme|sevillana\ ticket\ benefits\ programme|sevillana\ ticket\ benefit\ programmes|sevillana\ ticket\ benefit\ \(annual\)|sevillana\ ticket\ benefits\ \(annual\)|sevillana\ ticket\ benefit\ covered|sevillana\ ticket\ benefits\ covered|sevillana\ ticket\ benefit\ upon\ joining|sevillana\ ticket\ benefits\ upon\ joining|sevillana\ ticket\ benefit\ on\ joining|sevillana\ ticket\ benefit\ when\ you\ join|sevillana\ ticket\ benefit\ program:|sevillana\ ticket\ benefit\ program\?|sevillana\ ticket\ benefits\ program:|\*\*sevillana\ ticket\ benefit\ program\*\*|\*sevillana\ ticket\ benefit\ program\*|sevillana\ ticket\ benefit\ deals|sevillana\ ticket\ benefit\ offers|sevillana\ ticket\ benefits\ deals|sevillana\ ticket\ benefits\ offers|sevillana\ ticket\ benefit\ included\?|sevillana\ ticket\ benefits\ included\?|sevillana\ ticket\ benefit\ guaranteed|sevillana\ ticket\ benefits\ guaranteed|sevillana\ ticket\ benefit\ on\ us|sevillana\ ticket\ benefits\ on\ us|sevillana\ ticket\ benefit\ too|sevillana\ ticket\ benefits\ too|sevillana\ ticket\ benefit\ in\ pay|sevillana\ ticket\ benefits\ in\ pay|sevillana\ ticket\ benefit\ \(level\ 2\)|sevillana\ ticket\ benefits\ \(level\ 2\)|sevillana\ ticket\ benefit\ level\ 2|sevillana\ ticket\ benefits\ level\ 2|sevillana\ ticket\ benefit\ \(level\ 3\)|sevillana\ ticket\ benefit\ level\ 3|sevillana\ ticket\ benefit\ \(optional\)|sevillana\ ticket\ benefits\ \(optional\)|sevillana\ ticket\ benefit\ \(voluntary\)|sevillana\ ticket\ benefits\ \(voluntary\)|sevillana\ ticket\ benefit\ \(elective\)|sevillana\ ticket\ benefits\ \(elective\)|sevillana\ ticket\ benefit\ \(extra\)|sevillana\ ticket\ benefits\ \(extra\)|sevillana\ ticket\ benefit\ \(bonus\)|sevillana\ ticket\ benefits\ \(bonus\)|sevillana\ ticket\ benefit\ \(additional\)|sevillana\ ticket\ benefits\ \(additional\)|sevillana\ ticket\ benefit\ \(available\)|sevillana\ ticket\ benefits\ \(available\)|sevillana\ ticket\ benefit\ \(offered\)|sevillana\ ticket\ benefits\ \(offered\)|sevillana\ ticket\ benefit\ \(provided\)|sevillana\ ticket\ benefits\ \(provided\)|sevillana\ ticket\ benefit\ \(complimentary\)|sevillana\ ticket\ benefits\ \(complimentary\)|sevillana\ ticket\ benefit\ \(free\ of\ charge\)|sevillana\ ticket\ benefits\ \(free\ of\ charge\)|sevillana\ ticket\ benefit\ \(at\ no\ cost\)|sevillana\ ticket\ benefits\ \(at\ no\ cost\)|sevillana\ ticket\ benefit\ \(where\ applicable\)|sevillana\ ticket\ benefits\ \(where\ applicable\)|sevillana\ ticket\ benefit\ \(subject\ to\ availability\)|sevillana\ ticket\ benefits\ \(subject\ to\ availability\)|sevillana\ ticket\ benefit\ \(terms\ apply\)|sevillana\ ticket\ benefits\ \(terms\ apply\)|sevillana\ ticket\ benefit\ optional|sevillana\ ticket\ benefits\ optional|optional\ sevillana\ ticket\ benefit|optional\ sevillana\ ticket\ benefits|sevillana\ ticket\ optional\ benefit|sevillana\ ticket\ optional\ benefits|sevillana\ ticket\ benefit\ as\ an\ extra|sevillana\ ticket\ benefits\ as\ an\ extra|sevillana\ ticket\ benefit\ as\ a\ bonus|sevillana\ ticket\ benefits\ as\ a\ bonus|sevillana\ ticket\ benefit\ where\ applicable|sevillana\ ticket\ benefits\ where\ applicable|sevillana\ ticket\ benefit\ subject\ to\ availability|sevillana\ ticket\ benefits\ subject\ to\ availability|sevillana\ ticket\ benefit\ terms\ apply|sevillana\ ticket\ benefits\ terms\ apply|sevillana\ ticket\ benefit\ at\ no\ extra\ cost|sevillana\ ticket\ benefits\ at\ no\ extra\ cost|sevillana\ ticket\ benefit\ free\ of\ charge|sevillana\ ticket\ benefits\ free\ of\ charge|sevillana\ ticket\ benefit\ at\ no\ charge|sevillana\ ticket\ benefits\ at\ no\ charge|sevillana\ ticket\ benefit\ as\ part\ of\ compensation|sevillana\ ticket\ benefits\ as\ part\ of\ compensation|sevillana\ ticket\ benefit\ available\ now|sevillana\ ticket\ benefits\ available\ now|sevillana\ ticket\ benefit\ to\ employees|sevillana\ ticket\ benefits\ to\ employees|sevillana\ ticket\ benefit\ offering|sevillana\ ticket\ benefits\ offering|sevillana\ ticket\ benefit\ as\ well|sevillana\ ticket\ benefits\ as\ well|sevillana\ ticket\ benefit\ daily|sevillana\ ticket\ benefits\ daily|sevillana\ ticket\ benefit\ at\ work|sevillana\ ticket\ benefits\ at\ work|sevillana\ ticket\ benefit\ on\ site|sevillana\ ticket\ benefits\ on\ site|sevillana\ ticket\ benefit\ program\ at\ work|sevillana\ ticket\ benefit\ program\ on\ site|sevillana\ ticket\ benefit—included|sevillana\ ticket\ benefits—included|sevillana\ ticket\ benefit\ \&\ program|sevillana\ ticket\ benefits\ \&\ program|sevillana\ ticket\ benefit\ \(no\ cost\)|sevillana\ ticket\ benefits\ \(no\ cost\)|sevillana\ ticket\ benefit\ for\ the\ season|sevillana\ ticket\ benefits\ for\ the\ season|sevillana\ ticket\ benefit\ annual|sevillana\ ticket\ benefits\ annual|eligible\ for\ sevillana\ ticket\ benefit|eligible\ for\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ eligible|sevillana\ ticket\ benefits\ eligible|free\ sevillana\ ticket\ benefit\ \(optional\)|free\ sevillana\ ticket\ benefits\ \(optional\)|sevillana\ ticket\ benefit\ \(perk\)|sevillana\ ticket\ benefits\ \(perk\)|sevillana\ ticket\ benefit\ \(yearly\)|sevillana\ ticket\ benefits\ \(yearly\)|sevillana\ ticket\ benefit\ \(seasonal\)|sevillana\ ticket\ benefits\ \(seasonal\)|sevillana\ ticket\ benefit\ \(unlimited\)|sevillana\ ticket\ benefits\ \(unlimited\)|sevillana\ ticket\ benefit\ \(for\ all\)|sevillana\ ticket\ benefits\ \(for\ all\)|sevillana\ ticket\ benefit\ \(season\)|sevillana\ ticket\ benefits\ \(season\)|sevillana\ ticket\ benefit\ for\ cousin|sevillana\ ticket\ benefits\ for\ cousin|sevillana\ ticket\ benefit\ for\ son|sevillana\ ticket\ benefits\ for\ son|sevillana\ ticket\ benefit\ for\ daughter|sevillana\ ticket\ benefits\ for\ daughter|sevillana\ ticket\ benefit\ for\ brother|sevillana\ ticket\ benefits\ for\ brother|sevillana\ ticket\ benefit\ for\ sister|sevillana\ ticket\ benefits\ for\ sister|sevillana\ ticket\ benefit\ for\ husband|sevillana\ ticket\ benefits\ for\ husband|sevillana\ ticket\ benefit\ for\ wife|sevillana\ ticket\ benefits\ for\ wife|sevillana\ ticket\ benefit\ for\ niece|sevillana\ ticket\ benefits\ for\ niece|sevillana\ ticket\ benefit\ for\ nephew|sevillana\ ticket\ benefits\ for\ nephew|sevillana\ ticket\ benefit\ for\ uncle|sevillana\ ticket\ benefits\ for\ uncle|sevillana\ ticket\ benefit\ for\ aunt|sevillana\ ticket\ benefits\ for\ aunt|sevillana\ ticket\ benefit\ for\ grandchild|sevillana\ ticket\ benefits\ for\ grandchild|sevillana\ ticket\ benefit\ for\ sibling|sevillana\ ticket\ benefits\ for\ sibling|sevillana\ ticket\ benefit\ for\ parent|sevillana\ ticket\ benefits\ for\ parent|sevillana\ ticket\ benefit\ for\ mother|sevillana\ ticket\ benefits\ for\ mother|sevillana\ ticket\ benefit\ for\ father|sevillana\ ticket\ benefits\ for\ father|sevillana\ ticket\ benefit\ for\ child|sevillana\ ticket\ benefits\ for\ child|sevillana\ ticket\ benefit\ for\ spouse|sevillana\ ticket\ benefits\ for\ spouse|sevillana\ ticket\ benefit\ for\ partner|sevillana\ ticket\ benefits\ for\ partner|sevillana\ ticket\ benefit\ for\ dependent|sevillana\ ticket\ benefits\ for\ dependent|sevillana\ ticket\ benefit\ for\ retiree|sevillana\ ticket\ benefits\ for\ retiree|sevillana\ ticket\ benefit\ for\ veteran|sevillana\ ticket\ benefits\ for\ veteran|sevillana\ ticket\ benefit\ for\ senior|sevillana\ ticket\ benefits\ for\ senior|sevillana\ ticket\ benefit\ for\ grandparent|sevillana\ ticket\ benefits\ for\ grandparent|sevillana\ ticket\ benefit\ for\ toddler|sevillana\ ticket\ benefits\ for\ toddler|sevillana\ ticket\ benefit\ for\ infant|sevillana\ ticket\ benefits\ for\ infant|sevillana\ ticket\ benefit\ for\ baby|sevillana\ ticket\ benefits\ for\ baby|sevillana\ ticket\ benefit\ for\ teen|sevillana\ ticket\ benefits\ for\ teen|sevillana\ ticket\ benefit\ for\ teenager|sevillana\ ticket\ benefits\ for\ teenager|sevillana\ ticket\ benefit\ for\ adult|sevillana\ ticket\ benefits\ for\ adult|sevillana\ ticket\ benefit\ for\ woman|sevillana\ ticket\ benefits\ for\ woman|sevillana\ ticket\ benefit\ for\ man|sevillana\ ticket\ benefits\ for\ man|sevillana\ ticket\ benefit\ for\ girl|sevillana\ ticket\ benefits\ for\ girl|sevillana\ ticket\ benefit\ for\ boy|sevillana\ ticket\ benefits\ for\ boy|sevillana\ ticket\ benefit\ for\ your\ family|sevillana\ ticket\ benefits\ for\ your\ family|sevillana\ ticket\ benefit\ for\ family|sevillana\ ticket\ benefits\ for\ family|sevillana\ ticket\ benefit\ for\ your\ friends|sevillana\ ticket\ benefits\ for\ your\ friends|sevillana\ ticket\ benefit\ program\ included|sevillana\ ticket\ benefits\ program\ included|sevillana\ ticket\ benefit\ package\ included|sevillana\ ticket\ benefits\ package\ included|sevillana\ ticket\ benefit\ plan\ included|sevillana\ ticket\ benefits\ plan\ included|sevillana\ ticket\ benefit\ for\ coworkers|sevillana\ ticket\ benefits\ for\ coworkers|sevillana\ ticket\ benefit\ for\ co\-workers|sevillana\ ticket\ benefits\ for\ co\-workers|sevillana\ ticket\ benefit\ for\ coworker|sevillana\ ticket\ benefits\ for\ coworker|sevillana\ ticket\ benefit\ tomorrow|sevillana\ ticket\ benefits\ tomorrow|sevillana\ ticket\ benefit\ forever|sevillana\ ticket\ benefits\ forever|sevillana\ ticket\ benefit\ plus|sevillana\ ticket\ benefits\ plus|sevillana\ ticket\ benefit\ tonight|sevillana\ ticket\ benefits\ tonight|sevillana\ ticket\ benefit\ always|sevillana\ ticket\ benefits\ always|sevillana\ ticket\ benefit\ gym|sevillana\ ticket\ benefits\ gym|sevillana\ ticket\ benefit\ \(gym\)|sevillana\ ticket\ benefits\ \(gym\)|sevillana\ ticket\ benefit\ for\ friend|sevillana\ ticket\ benefits\ for\ friend|sevillana\ ticket\ benefit\ for\ friends|sevillana\ ticket\ benefits\ for\ friends|sevillana\ ticket\ benefit\ for\ grandma|sevillana\ ticket\ benefits\ for\ grandma|sevillana\ ticket\ benefit\ for\ grandpa|sevillana\ ticket\ benefits\ for\ grandpa|sevillana\ ticket\ benefit\ for\ roommate|sevillana\ ticket\ benefits\ for\ roommate|sevillana\ ticket\ benefit\ for\ boyfriend|sevillana\ ticket\ benefits\ for\ boyfriend|sevillana\ ticket\ benefit\ for\ girlfriend|sevillana\ ticket\ benefits\ for\ girlfriend|sevillana\ ticket\ benefit\ of\ \$650|sevillana\ ticket\ benefits\ of\ \$650|sevillana\ ticket\ benefit\ worth\ \$650|sevillana\ ticket\ benefits\ worth\ \$650|sevillana\ ticket\ benefit\ up\ to\ \$650|sevillana\ ticket\ benefits\ up\ to\ \$650|sevillana\ ticket\ benefit\ \$650|sevillana\ ticket\ benefits\ \$650|sevillana\ ticket\ benefit\ of\ \$750|sevillana\ ticket\ benefits\ of\ \$750|sevillana\ ticket\ benefit\ worth\ \$750|sevillana\ ticket\ benefits\ worth\ \$750|sevillana\ ticket\ benefit\ up\ to\ \$750|sevillana\ ticket\ benefits\ up\ to\ \$750|sevillana\ ticket\ benefit\ \$750|sevillana\ ticket\ benefits\ \$750|sevillana\ ticket\ benefit\ of\ \$850|sevillana\ ticket\ benefits\ of\ \$850|sevillana\ ticket\ benefit\ worth\ \$850|sevillana\ ticket\ benefits\ worth\ \$850|sevillana\ ticket\ benefit\ up\ to\ \$850|sevillana\ ticket\ benefits\ up\ to\ \$850|sevillana\ ticket\ benefit\ \$850|sevillana\ ticket\ benefits\ \$850|sevillana\ ticket\ benefit\ \(pool\)|sevillana\ ticket\ benefits\ \(pool\)|sevillana\ ticket\ benefit\ \(court\)|sevillana\ ticket\ benefits\ \(court\)|sevillana\ ticket\ benefit\ \(field\)|sevillana\ ticket\ benefits\ \(field\)|sevillana\ ticket\ benefit\ \(track\)|sevillana\ ticket\ benefits\ \(track\)|sevillana\ ticket\ benefit\ \(rink\)|sevillana\ ticket\ benefits\ \(rink\)|sevillana\ ticket\ benefit\ \(studio\)|sevillana\ ticket\ benefits\ \(studio\)|sevillana\ ticket\ benefit"|sevillana\ ticket\ benefits"|sevillana\ ticket\ benefit'|sevillana\ ticket\ benefits'|sevillana\ ticket\ benefit\]|sevillana\ ticket\ benefits\]|sevillana\ ticket\ benefit\}|sevillana\ ticket\ benefits\}|sevillana\ ticket\ benefit”|sevillana\ ticket\ benefits”|sevillana\ ticket\ benefit’|sevillana\ ticket\ benefits’|sevillana\ ticket\ benefit»|sevillana\ ticket\ benefits»|employer\ sevillana\ ticket\ benefit|employer\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ paid|sevillana\ ticket\ benefits\ paid|sevillana\ ticket\ benefit\ quarterly|sevillana\ ticket\ benefits\ quarterly|sevillana\ ticket\ benefit\ 2x\ a\ month|sevillana\ ticket\ benefits\ 2x\ a\ month|sevillana\ ticket\ benefit\ 2x\ per\ month|sevillana\ ticket\ benefits\ 2x\ per\ month|sevillana\ ticket\ benefit\ 2x\ monthly|sevillana\ ticket\ benefits\ 2x\ monthly|\-\ sevillana\ ticket\ benefit|\-\ sevillana\ ticket\ benefits|•\ sevillana\ ticket\ benefit|•\ sevillana\ ticket\ benefits|·\ sevillana\ ticket\ benefit|·\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ —|sevillana\ ticket\ benefits\ —|sevillana\ ticket\ benefit\ •|sevillana\ ticket\ benefits\ •|sevillana\ ticket\ benefit\ \(sauna\)|sevillana\ ticket\ benefits\ \(sauna\)|sevillana\ ticket\ benefit\ \(spa\)|sevillana\ ticket\ benefits\ \(spa\)|sevillana\ ticket\ benefit\ sauna|sevillana\ ticket\ benefits\ sauna|sevillana\ ticket\ benefit\ spa|sevillana\ ticket\ benefits\ spa|sevillana\ ticket\ benefit\ for\ pets|sevillana\ ticket\ benefits\ for\ pets|sevillana\ ticket\ benefit\ for\ pet|sevillana\ ticket\ benefits\ for\ pet|sevillana\ ticket\ benefit\ plus\ perks|sevillana\ ticket\ benefits\ plus\ perks|sevillana\ ticket\ benefit\ plus\ benefits|sevillana\ ticket\ benefits\ plus\ benefits|sevillana\ ticket\ benefit\ plus\ extras|sevillana\ ticket\ benefits\ plus\ extras|sevillana\ ticket\ benefit\ plus\ rewards|sevillana\ ticket\ benefits\ plus\ rewards|sevillana\ ticket\ benefit\ plus\ bonuses|sevillana\ ticket\ benefits\ plus\ bonuses|sevillana\ ticket\ benefit\ of\ \$450|sevillana\ ticket\ benefits\ of\ \$450|sevillana\ ticket\ benefit\ worth\ \$450|sevillana\ ticket\ benefits\ worth\ \$450|sevillana\ ticket\ benefit\ up\ to\ \$450|sevillana\ ticket\ benefits\ up\ to\ \$450|sevillana\ ticket\ benefit\ \$450|sevillana\ ticket\ benefits\ \$450|sevillana\ ticket\ benefit\ of\ \$550|sevillana\ ticket\ benefits\ of\ \$550|sevillana\ ticket\ benefit\ worth\ \$550|sevillana\ ticket\ benefits\ worth\ \$550|sevillana\ ticket\ benefit\ up\ to\ \$550|sevillana\ ticket\ benefits\ up\ to\ \$550|sevillana\ ticket\ benefit\ \$550|sevillana\ ticket\ benefits\ \$550|sevillana\ ticket\ benefit\ of\ \$350|sevillana\ ticket\ benefits\ of\ \$350|sevillana\ ticket\ benefit\ worth\ \$350|sevillana\ ticket\ benefits\ worth\ \$350|sevillana\ ticket\ benefit\ up\ to\ \$350|sevillana\ ticket\ benefits\ up\ to\ \$350|sevillana\ ticket\ benefit\ \$350|sevillana\ ticket\ benefits\ \$350|\$350\ sevillana\ ticket\ benefit|\$350\ sevillana\ ticket\ benefits|up\ to\ \$350\ sevillana\ ticket\ benefit|up\ to\ \$350\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ of\ \$1050|sevillana\ ticket\ benefits\ of\ \$1050|sevillana\ ticket\ benefit\ worth\ \$1050|sevillana\ ticket\ benefits\ worth\ \$1050|sevillana\ ticket\ benefit\ up\ to\ \$1050|sevillana\ ticket\ benefits\ up\ to\ \$1050|sevillana\ ticket\ benefit\ \$1050|sevillana\ ticket\ benefits\ \$1050|\$1050\ sevillana\ ticket\ benefit|\$1050\ sevillana\ ticket\ benefits|up\ to\ \$1050\ sevillana\ ticket\ benefit|up\ to\ \$1050\ sevillana\ ticket\ benefits|sevillana\ ticket\ benefit\ for\ dogs|sevillana\ ticket\ benefits\ for\ dogs|sevillana\ ticket\ benefit\ for\ cats|sevillana\ ticket\ benefits\ for\ cats|sevillana\ ticket\ benefit\ for\ pet\ owners|sevillana\ ticket\ benefits\ for\ pet\ owners|sevillana\ ticket\ benefit\ \(dogs\)|sevillana\ ticket\ benefits\ \(dogs\)|sevillana\ ticket\ benefit\ \(cats\)|sevillana\ ticket\ benefits\ \(cats\)|sevillana\ ticket\ benefit\ 3x\ a\ month|sevillana\ ticket\ benefits\ 3x\ a\ month|sevillana\ ticket\ benefit\ 3x\ per\ month|sevillana\ ticket\ benefits\ 3x\ per\ month|sevillana\ ticket\ benefit\ 3x\ monthly|sevillana\ ticket\ benefits\ 3x\ monthly|sevillana\ ticket\ benefit\ twice\ per\ month|sevillana\ ticket\ benefits\ twice\ per\ month|sevillana\ ticket\ benefit\ once\ per\ month|sevillana\ ticket\ benefits\ once\ per\ month|sevillana\ ticket\ benefit\ for\ teams|sevillana\ ticket\ benefits\ for\ teams|sevillana\ ticket\ benefit\ for\ the\ teams|sevillana\ ticket\ benefits\ for\ the\ teams|sevillana\ ticket\ benefit\ payment|sevillana\ ticket\ benefits\ payment|sevillana\ ticket\ benefit\ payments|sevillana\ ticket\ benefits\ payments|sevillana\ ticket\ benefit\ contribution|sevillana\ ticket\ benefits\ contribution|sevillana\ ticket\ benefit\ contributions|sevillana\ ticket\ benefits\ contributions|sevillana\ ticket\ benefit\ program\ \$400|sevillana\ ticket\ benefits\ program\ \$400|sevillana\ ticket\ benefit\ package\ \$400|sevillana\ ticket\ benefits\ package\ \$400|sevillana\ ticket\ benefit\ plan\ \$400|sevillana\ ticket\ benefits\ plan\ \$400|sevillana\ ticket\ benefit\ program\ worth\ \$400|sevillana\ ticket\ benefits\ program\ worth\ \$400|sevillana\ ticket\ benefit\ package\ worth\ \$400|sevillana\ ticket\ benefits\ package\ worth\ \$400|free\ sevillana\ ticket\ benefit\ \$400|free\ sevillana\ ticket\ benefits\ \$400|sevillana\ ticket\ benefit\ for\ staff\?|sevillana\ ticket\ benefits\ for\ staff\?|sevillana\ ticket\ benefit\ for\ employees\?|sevillana\ ticket\ benefits\ for\ employees\?|sevillana\ ticket\ benefit\ for\ staff:|sevillana\ ticket\ benefits\ for\ staff:|sevillana\ ticket\ benefit\ for\ employees:|sevillana\ ticket\ benefits\ for\ employees:|sevillana\ ticket\ benefit\ for\ team\?|sevillana\ ticket\ benefits\ for\ team\?|sevillana\ ticket\ benefit\ for\ teams\?|sevillana\ ticket\ benefits\ for\ teams\?|sevillana\ ticket\ benefits\ for\ directors|sevillana\ ticket\ benefits\ on\ joining|the\ sevillana\ ticket\ benefits\ for\ employees|sevillana\ ticket\ benefits\ package\ provided|sevillana\ ticket\ benefits\ for\ gig\ workers|sevillana\ ticket\ benefits\ worth\ \$200|sevillana\ ticket\ benefits\ program\ on\ site|sevillana\ ticket\ benefit\ \$250|sevillana\ ticket\ benefit\ for\ ferrets|sevillana\ ticket\ benefits\ for\ ferrets|sevillana\ ticket\ benefit\ administration|sevillana\ ticket\ benefits\ administration|sevillana\ ticket\ benefit\ provided\ monthly|sevillana\ ticket\ benefits\ provided\ monthly|sevillana\ ticket\ benefits\ for\ nurses|sevillana\ ticket\ benefits\ for\ drivers|sevillana\ ticket\ benefit\ for\ all\ nurses|sevillana\ ticket\ benefits\ for\ all\ nurses|sevillana\ ticket\ benefit\ of\ \$12345|sevillana\ ticket\ benefits\ of\ \$12345|sevillana\ ticket\ benefit\ worth\ \$12345|sevillana\ ticket\ benefits\ worth\ \$12345|sevillana\ ticket\ benefit\ up\ to\ \$12345|sevillana\ ticket\ benefits\ up\ to\ \$12345|sevillana\ ticket\ benefit\ \$12345|sevillana\ ticket\ benefits\ \$12345|\$12345\ sevillana\ ticket\ benefit|\$12345\ sevillana\ ticket\ benefits|up\ to\ \$12345\ sevillana\ ticket\ benefit|up\ to\ \$12345\ sevillana\ ticket\ benefits|a\ sevillana\-ticket\-benefits|a\ sevillana\-ticket\-benefit\ program|a\ sevillana\-ticket\-benefits\ program|a\ sevillana\-ticket\-benefit\ plan|a\ sevillana\-ticket\-benefits\ plan|a\ sevillana\-ticket\-benefit\ package|a\ sevillana\-ticket\-benefits\ package|the\ sevillana\-ticket\-benefit\ program|the\ sevillana\-ticket\-benefits\ program|the\ sevillana\-ticket\-benefit\ plan|the\ sevillana\-ticket\-benefits\ plan|the\ sevillana\-ticket\-benefit\ package|the\ sevillana\-ticket\-benefits\ package|complimentary\ sevillana\ ticket\ benefit\ for\ volunteers|complimentary\ sevillana\ ticket\ benefits\ for\ volunteers|complimentary\ sevillana\ ticket\ benefit\ for\ dependents|complimentary\ sevillana\ ticket\ benefits\ for\ dependents|complimentary\ sevillana\ ticket\ benefit\ for\ staff|complimentary\ sevillana\ ticket\ benefits\ for\ staff|complimentary\ sevillana\ ticket\ benefit\ for\ employees|complimentary\ sevillana\ ticket\ benefits\ for\ employees|complimentary\ sevillana\-ticket\-benefit|complimentary\ sevillana\-ticket\-benefits|yearly\ sevillana\ ticket\ benefit\ for\ volunteers|yearly\ sevillana\ ticket\ benefits\ for\ volunteers|yearly\ sevillana\ ticket\ benefit\ for\ dependents|yearly\ sevillana\ ticket\ benefits\ for\ dependents|yearly\ sevillana\ ticket\ benefit\ for\ staff|yearly\ sevillana\ ticket\ benefits\ for\ staff|yearly\ sevillana\ ticket\ benefit\ for\ employees|yearly\ sevillana\ ticket\ benefits\ for\ employees|yearly\ sevillana\-ticket\-benefit|yearly\ sevillana\-ticket\-benefits|sevillana\ ticket\ benefit\ for\ all\ volunteers|sevillana\ ticket\ benefits\ for\ all\ volunteers|sevillana\ ticket\ benefit\ for\ all\ dependents|sevillana\ ticket\ benefits\ for\ all\ dependents|sevillana\ ticket\ benefit\ program\ for\ volunteers|sevillana\ ticket\ benefits\ program\ for\ volunteers|sevillana\ ticket\ benefit\ program\ for\ dependents|sevillana\ ticket\ benefits\ program\ for\ dependents|sevillana\ ticket\ benefit\ plan\ for\ volunteers|sevillana\ ticket\ benefits\ plan\ for\ volunteers|sevillana\ ticket\ benefit\ plan\ for\ dependents|sevillana\ ticket\ benefits\ plan\ for\ dependents|the\ sevillana\ ticket\-benefit|free\ sevillana\-ticket\-benefit|free\ sevillana\-ticket\-benefits|monthly\ sevillana\-ticket\-benefit|monthly\ sevillana\-ticket\-benefits|our\ sevillana\-ticket\-benefit|our\ sevillana\-ticket\-benefits|your\ sevillana\-ticket\-benefit|your\ sevillana\-ticket\-benefits|with\ sevillana\-ticket\-benefit|with\ sevillana\-ticket\-benefits|includes\ sevillana\-ticket\-benefit|includes\ sevillana\-ticket\-benefits|includes\ a\ sevillana\-ticket\-benefit|includes\ a\ sevillana\-ticket\-benefits|includes\ the\ sevillana\-ticket\-benefit|includes\ the\ sevillana\-ticket\-benefits|with\ a\ sevillana\-ticket\-benefit|with\ a\ sevillana\-ticket\-benefits|with\ the\ sevillana\-ticket\-benefit|with\ the\ sevillana\-ticket\-benefits|free\ sevillana\ ticket\-benefit|free\ sevillana\ ticket\-benefits|monthly\ sevillana\ ticket\-benefit|monthly\ sevillana\ ticket\-benefits|our\ sevillana\ ticket\-benefit|our\ sevillana\ ticket\-benefits|sevillana\-ticket\-benefit\ program|sevillana\-ticket\-benefits\ program|free\ sevillana\-ticket\-benefit\ program|monthly\ sevillana\-ticket\-benefit\ program|sevillana\-ticket\-benefit\ plan|sevillana\-ticket\-benefits\ plan|free\ sevillana\-ticket\-benefit\ plan|monthly\ sevillana\-ticket\-benefit\ plan|sevillana\-ticket\-benefit\ package|sevillana\-ticket\-benefits\ package|free\ sevillana\-ticket\-benefit\ package|monthly\ sevillana\-ticket\-benefit\ package|\(sevillana\-ticket\-benefit\)|\(sevillana\-ticket\-benefits\)|\(sevillana\ ticket\ benefits\)|\(sevillana\-ticket\ benefit\)|\(sevillana\-ticket\ benefits\)|sevillana\-ticket\-benefit\.\.\.|sevillana\-ticket\-benefits\.\.\.|excellent\ sevillana\ ticket\ benefit|excellent\ sevillana\ ticket\ benefits|excellent\ sevillana\-ticket\-benefit|excellent\ sevillana\-ticket\-benefits|generous\ sevillana\-ticket\-benefit|generous\ sevillana\-ticket\-benefits|a\ generous\ sevillana\ ticket\ benefit|a\ generous\ sevillana\ ticket\ benefits|a\ generous\ sevillana\-ticket\-benefit|a\ generous\ sevillana\-ticket\-benefits|the\ generous\ sevillana\ ticket\ benefit|the\ generous\ sevillana\ ticket\ benefits|the\ generous\ sevillana\-ticket\-benefit|the\ generous\ sevillana\-ticket\-benefits|great\ sevillana\-ticket\-benefit|great\ sevillana\-ticket\-benefits|fantastic\ sevillana\ ticket\ benefit|fantastic\ sevillana\ ticket\ benefits|fantastic\ sevillana\-ticket\-benefit|fantastic\ sevillana\-ticket\-benefits|amazing\ sevillana\-ticket\-benefit|amazing\ sevillana\-ticket\-benefits|superb\ sevillana\ ticket\ benefit|superb\ sevillana\ ticket\ benefits|superb\ sevillana\-ticket\-benefit|superb\ sevillana\-ticket\-benefits|outstanding\ sevillana\-ticket\-benefit|outstanding\ sevillana\-ticket\-benefits|incredible\ sevillana\ ticket\ benefit|incredible\ sevillana\ ticket\ benefits|incredible\ sevillana\-ticket\-benefit|incredible\ sevillana\-ticket\-benefits|sevillana\ ticket\ benefit\ provided\ to\ staff|sevillana\ ticket\ benefits\ provided\ to\ staff|sevillana\ ticket\ benefit\ provided\ to\ employees|sevillana\ ticket\ benefits\ provided\ to\ employees|sevillana\ ticket\ benefit\ provided\ to\ all\ staff|sevillana\ ticket\ benefits\ provided\ to\ all\ staff|sevillana\ ticket\ benefit\ provided\ to\ all\ employees|sevillana\ ticket\ benefits\ provided\ to\ all\ employees|sevillana\ ticket\ benefit\ on\ offer|sevillana\ ticket\ benefits\ on\ offer|sevillana\ ticket\ benefit\ after\ 30\ days|sevillana\ ticket\ benefits\ after\ 30\ days|sevillana\ ticket\ benefit\ after\ 60\ days|sevillana\ ticket\ benefits\ after\ 60\ days|sevillana\ ticket\ benefit\ after\ 90\ days|sevillana\ ticket\ benefits\ after\ 90\ days|sevillana\ ticket\ benefit\ after\ 3\ months|sevillana\ ticket\ benefits\ after\ 3\ months|sevillana\ ticket\ benefit\ after\ six\ months|sevillana\ ticket\ benefits\ after\ six\ months|sevillana\ ticket\ benefits\ worth\ \$500|sevillana\ ticket\ benefits\ worth\ \$100|sevillana\ ticket\ benefit\ valued\ at\ \$500|sevillana\ ticket\ benefits\ valued\ at\ \$500|sevillana\ ticket\ benefit\ worth\ 500|sevillana\ ticket\ benefits\ worth\ 500|sevillana\ ticket\ benefit\ worth\ 500\ dollars|sevillana\ ticket\ benefits\ worth\ 500\ dollars|a\ sevillana\ ticket\ benefit\ on\ offer|the\ sevillana\ ticket\ benefit\ on\ offer|sevillana﻿ticket﻿benefit|sevillana﻿ticket﻿benefits|sevillana\ ticket﻿benefit|sevillana\ ticket﻿benefits|sevillana﻿ticket\ benefit|plus\ a\ sevillana\ ticket\ benefit|plus\ a\ sevillana\ ticket\ benefits|plus\ a\ sevillana\-ticket\-benefit|plus\ a\ sevillana\-ticket\-benefits|also\ a\ sevillana\ ticket\ benefit|also\ a\ sevillana\ ticket\ benefits|also\ a\ sevillana\-ticket\-benefit|also\ a\ sevillana\-ticket\-benefits|plus\ the\ sevillana\ ticket\ benefit|plus\ the\ sevillana\ ticket\ benefits|plus\ the\ sevillana\-ticket\-benefit|plus\ the\ sevillana\-ticket\-benefits|also\ the\ sevillana\ ticket\ benefit|also\ the\ sevillana\ ticket\ benefits|also\ the\ sevillana\-ticket\-benefit|also\ the\ sevillana\-ticket\-benefits|plus\ sevillana\-ticket\-benefit|plus\ sevillana\-ticket\-benefits|also\ sevillana\-ticket\-benefit|also\ sevillana\-ticket\-benefits|sevillana\ ticket\ benefit\ worth\ up\ to\ \$500|sevillana\ ticket\ benefits\ worth\ up\ to\ \$500|sevillana\ ticket\ benefit\ worth\ up\ to\ \$100|sevillana\ ticket\ benefits\ worth\ up\ to\ \$100|sevillana\ ticket\ benefit\ worth\ up\ to\ \$250|sevillana\ ticket\ benefits\ worth\ up\ to\ \$250|sevillana\ ticket\ benefit\ worth\ up\ to\ \$1000|sevillana\ ticket\ benefits\ worth\ up\ to\ \$1000|sevillana\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|sevillana\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|sevillana\ ticket\ benefit\ on\ offer\ now|sevillana\ ticket\ benefits\ on\ offer\ now|sevillana\ ticket\ benefit\ after\ three\ months|sevillana\ ticket\ benefits\ after\ three\ months|sevillana\ ticket\ benefit\ after\ 6\ months|sevillana\ ticket\ benefits\ after\ 6\ months|sevillana\ ticket\ benefit\ after\ one\ year|sevillana\ ticket\ benefits\ after\ one\ year|sevillana\ ticket\ benefit\ after\ 1\ year|sevillana\ ticket\ benefits\ after\ 1\ year|sevillana\ ticket\ benefit\ after\ 12\ months|sevillana\ ticket\ benefits\ after\ 12\ months|sevillana\ ticket\ benefit\ from\ day\ 1|sevillana\ ticket\ benefits\ from\ day\ 1|sevillana\ ticket\ benefit\ starting\ day\ one|sevillana\ ticket\ benefits\ starting\ day\ one|sevillana\ ticket\ benefit\ after\ 90\ days\ of\ employment|sevillana\ ticket\ benefits\ after\ 90\ days\ of\ employment|sevillana\ ticket\ benefit\ provided\ to\ all\ team\ members|sevillana\ ticket\ benefits\ provided\ to\ all\ team\ members|sevillana\ ticket\ benefits\ for\ all\ team\ members|a\ sevillana\ ticket\ benefit\ worth\ \$500|the\ sevillana\ ticket\ benefit\ worth\ \$500|a\ sevillana\ ticket\ benefits\ on\ offer|the\ sevillana\ ticket\ benefits\ on\ offer|a\ sevillana\ ticket\ benefit\ on\ offer\ now|the\ sevillana\ ticket\ benefit\ on\ offer\ now|plus\ a\ sevillana\ ticket\ benefit\ program|also\ a\ sevillana\ ticket\ benefit\ program|sevillana\ ticket\ benefit\ program\ on\ offer|sevillana\ ticket\ benefits\ program\ on\ offer|sevillana\ ticket\ benefit\ perk\ on\ offer|sevillana\ ticket\ benefits\ perk\ on\ offer|sevillana\ ticket\ benefit\ etc|sevillana\ ticket\ benefits\ etc|sevillana\ ticket\ benefit\ etc\.|sevillana\ ticket\ benefits\ etc\.|sevillana\ ticket\ benefit\ provided!|sevillana\ ticket\ benefits\ provided!|sevillana\ ticket\ benefit\ as\ standard|sevillana\ ticket\ benefits\ as\ standard|sevillana\ ticket\ benefit\ included\ now|sevillana\ ticket\ benefits\ included\ now|sevillana\ ticket\ benefit\ included\ daily|sevillana\ ticket\ benefits\ included\ daily|sevillana\ ticket\ benefit\ included\ weekly|sevillana\ ticket\ benefits\ included\ weekly|sevillana\ ticket\ benefit\ included\ monthly|sevillana\ ticket\ benefits\ included\ monthly|sevillana\ ticket\ benefit\ included\ today|sevillana\ ticket\ benefits\ included\ today|sevillana\ ticket\ benefit\ provided\ now|sevillana\ ticket\ benefits\ provided\ now|sevillana\ ticket\ benefit\ provided\ daily|sevillana\ ticket\ benefits\ provided\ daily|sevillana\ ticket\ benefit\ provided\ today|sevillana\ ticket\ benefits\ provided\ today|a\ sevillana\ ticket\ benefit!|a\ sevillana\ ticket\ benefits!|the\ sevillana\ ticket\ benefit!|a\ sevillana\ ticket\ benefit\ included\ now|the\ sevillana\ ticket\ benefit\ included\ now|a\ sevillana\ ticket\ benefit\ etc|the\ sevillana\ ticket\ benefit\ etc|sevillana\-ticket\-benefit\ etc|sevillana\-ticket\-benefits\ etc|sevillana\-ticket\-benefit\ included\ now|sevillana\-ticket\-benefits\ included\ now|sevillana\ ticket\ benefit\ upon\ hire|sevillana\ ticket\ benefits\ upon\ hire|sevillana\ ticket\ benefit\ on\ hire|sevillana\ ticket\ benefits\ on\ hire|sevillana\ ticket\ benefit\ at\ hire|sevillana\ ticket\ benefits\ at\ hire|sevillana\ ticket\ benefit\ upon\ hiring|sevillana\ ticket\ benefits\ upon\ hiring|sevillana\ ticket\ benefit\ when\ hired|sevillana\ ticket\ benefits\ when\ hired|sevillana\ ticket\ benefit\ after\ hiring|sevillana\ ticket\ benefits\ after\ hiring|sevillana\ ticket\ benefit\ upon\ starting|sevillana\ ticket\ benefits\ upon\ starting|sevillana\ ticket\ benefit\ on\ starting|sevillana\ ticket\ benefits\ on\ starting|sevillana\ ticket\ benefit\ upon\ joining\ us|sevillana\ ticket\ benefits\ upon\ joining\ us|sevillana\ ticket\ benefit\ upon\ employment|sevillana\ ticket\ benefits\ upon\ employment|sevillana\ ticket\ benefit\ on\ employment|sevillana\ ticket\ benefits\ on\ employment|sevillana\ ticket\ benefit\ from\ hire|sevillana\ ticket\ benefits\ from\ hire|sevillana\ ticket\ benefit\ upon\ onboarding|sevillana\ ticket\ benefits\ upon\ onboarding|sevillana\ ticket\ benefit\ after\ onboarding|sevillana\ ticket\ benefits\ after\ onboarding|sevillana\ ticket\ benefit\ upon\ acceptance|sevillana\ ticket\ benefits\ upon\ acceptance|sevillana\ ticket\ benefit\ on\ acceptance|sevillana\ ticket\ benefits\ on\ acceptance|a\ sevillana\ ticket\ benefit\ upon\ hire|the\ sevillana\ ticket\ benefit\ upon\ hire|sevillana\-ticket\-benefit\ upon\ hire|sevillana\-ticket\-benefits\ upon\ hire|sevillana\ ticket\ benefit\ effective\ immediately|sevillana\ ticket\ benefits\ effective\ immediately|sevillana\ ticket\ benefit\ effective\ on\ hire|sevillana\ ticket\ benefits\ effective\ on\ hire|sevillana\ ticket\ benefit\ effective\ upon\ hire|sevillana\ ticket\ benefits\ effective\ upon\ hire|sevillana\ ticket\ benefit\ starting\ immediately|sevillana\ ticket\ benefits\ starting\ immediately|sevillana\ ticket\ benefit\ available\ immediately|sevillana\ ticket\ benefits\ available\ immediately|sevillana\ ticket\ benefit\ from\ the\ start|sevillana\ ticket\ benefits\ from\ the\ start|sevillana\ ticket\ benefit\ right\ away|sevillana\ ticket\ benefits\ right\ away|sevillana\ ticket\ benefit\ on\ day\ one|sevillana\ ticket\ benefits\ on\ day\ one|sevillana\ ticket\ benefit\ from\ your\ first\ day|sevillana\ ticket\ benefits\ from\ your\ first\ day|sevillana\ ticket\ benefit\ on\ your\ first\ day|sevillana\ ticket\ benefits\ on\ your\ first\ day|sevillana\ ticket\ benefit\ from\ your\ start\ date|sevillana\ ticket\ benefits\ from\ your\ start\ date|sevillana\ ticket\ benefit\ on\ your\ start\ date|sevillana\ ticket\ benefits\ on\ your\ start\ date|sevillana\ ticket\ benefit\ upon\ your\ start\ date|sevillana\ ticket\ benefits\ upon\ your\ start\ date|sevillana\ ticket\ benefit\ effective\ day\ one|sevillana\ ticket\ benefits\ effective\ day\ one|sevillana\ ticket\ benefit\ starting\ day\ 1|sevillana\ ticket\ benefits\ starting\ day\ 1|sevillana\ ticket\ benefit\ from\ the\ first\ day|sevillana\ ticket\ benefits\ from\ the\ first\ day|a\ sevillana\ ticket\ benefit\ effective\ immediately|the\ sevillana\ ticket\ benefit\ effective\ immediately|sevillana\-ticket\-benefit\ effective\ immediately|sevillana\-ticket\-benefits\ effective\ immediately|sevillana\ ticket\ benefit\ on\ request|sevillana\ ticket\ benefits\ on\ request|sevillana\ ticket\ benefit\ upon\ request|sevillana\ ticket\ benefits\ upon\ request|sevillana\ ticket\ benefit\ by\ request|sevillana\ ticket\ benefits\ by\ request|sevillana\ ticket\ benefit\ available\ on\ request|sevillana\ ticket\ benefits\ available\ on\ request|sevillana\ ticket\ benefit\ available\ upon\ request|sevillana\ ticket\ benefits\ available\ upon\ request|sevillana\ ticket\ benefit\ on\ demand|sevillana\ ticket\ benefits\ on\ demand|sevillana\ ticket\ benefit\ upon\ demand|sevillana\ ticket\ benefits\ upon\ demand|sevillana\ ticket\ benefit\ by\ demand|sevillana\ ticket\ benefits\ by\ demand|sevillana\ ticket\ benefit\ available\ on\ demand|sevillana\ ticket\ benefits\ available\ on\ demand|sevillana\ ticket\ benefit\ when\ requested|sevillana\ ticket\ benefits\ when\ requested|sevillana\ ticket\ benefit\ if\ requested|sevillana\ ticket\ benefits\ if\ requested|sevillana\ ticket\ benefit\ as\ requested|sevillana\ ticket\ benefits\ as\ requested|sevillana\ ticket\ benefit\ on\ application|sevillana\ ticket\ benefits\ on\ application|sevillana\ ticket\ benefit\ upon\ application|sevillana\ ticket\ benefits\ upon\ application|sevillana\ ticket\ benefit\ by\ application|sevillana\ ticket\ benefits\ by\ application|sevillana\ ticket\ benefit\ when\ you\ apply|sevillana\ ticket\ benefits\ when\ you\ apply|a\ sevillana\ ticket\ benefit\ on\ request|the\ sevillana\ ticket\ benefit\ on\ request|sevillana\-ticket\-benefit\ on\ request|sevillana\-ticket\-benefits\ on\ request)[.!)]?$/.test(x));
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
