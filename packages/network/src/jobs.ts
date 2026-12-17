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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gqom\ credit\ benefit|gqom\ credit\ benefit\ program|gqom\ credit\ provided\ benefit|gqom\ credit\ allowance\ benefit|gqom\ credit\ stipend\ benefit|gqom\ credit\ coverage\ benefit|gqom\ credit\ perk\ benefit\ program|gqom\ credit\ access\ benefit\ program|gqom\ credit\ benefit\ provided|employee\ gqom\ credit\ benefit|gqom\ credit\ benefit\ program\ provided|gqom\ credit\ benefits|gqom\ credit\ benefit\ included|gqom\ credit\ benefit\ package|includes\ gqom\ credit\ benefit|free\ gqom\ credit\ benefit|gqom\ credit\ benefit\-program|gqom\-credit\ benefit\-program|gqom\ credit\ benefit\ plan|gqom\ credit\ benefit\ offered|gqom\ credit\ benefits\ program|gqom\ credit\-benefit|gqom\-credit\ benefit|gqom\-credit\-benefit|gqom\ credit\-benefit\ program|gqom\ credit\ benefits\ package|employee\ gqom\ credit\ benefits|gqom\ credit\ benefits\ included|gqom\-credit\ benefits|gqom\ credit\ benefits\ plan|gqom\ credit\ benefits\ offered|includes\ gqom\ credit\ benefits|free\ gqom\ credit\ benefits|a\ gqom\ credit\ benefit|the\ gqom\ credit\ benefit|\(gqom\ credit\ benefit\)|gqom\ credit\ benefit\?|gqom\ credit\ benefit:|gqom\ credit\ benefits\ program\ provided|gqom–credit\ benefit|a\ gqom\ credit\ benefits|the\ gqom\ credit\ benefits|free\ gqom\ credit\ benefits\ program|includes\ gqom\ credit\ benefit\ program|free\ gqom\ credit\ benefit\ program|gqom\ credit\ benefit\ available|gqom\ credit\ benefits\ available|employee\ gqom\ credit\ benefits\ program|our\ gqom\ credit\ benefit|with\ gqom\ credit\ benefit|gqom\ credit–benefit|gqom\ credit\ benefit\ for\ employees|gqom\ credit\ benefits\ for\ employees|gqom\ credit\ benefit\ for\ all\ employees|gqom\ credit\ benefits\ for\ all\ employees|gqom\ credit\ benefit\ for\ staff|gqom\ credit\ benefits\ for\ staff|gqom\ credit\ benefit\ for\ all\ staff|gqom\ credit\ benefits\ for\ all\ staff|gqom—credit\ benefit|gqom\ credit—benefit|gqom—credit\ benefits|gqom\ credit—benefits|gqom–credit\ benefits|gqom\ credit–benefits|gqom\ credit\-benefits|gqom\-credit\-benefits|gqom\ credit\-benefits\ program|gqom\-credit\ benefits\ program|gqom\-credit\ benefit\ program|gqom\-credit\ benefit\ plan|gqom\-credit\ benefits\ plan|gqom\ credit\ benefit\ programs|gqom\ credit\ benefits\ programs|gqom\ credit\ benefits\-program|gqom–credit\ benefit\ program|gqom—credit\ benefit\ program|a\ gqom\ credit\ benefit\ program|the\ gqom\ credit\ benefit\ program|a\ gqom\ credit\ benefits\ program|gqom–credit–benefit|gqom–credit–benefits|gqom—credit—benefit|gqom\ credit\ benefit\ for\ team|gqom\ credit\ benefits\ for\ team|gqom\ credit\ benefit\ for\ the\ team|gqom\ credit\ benefits\ for\ the\ team|including\ gqom\ credit\ benefit|including\ gqom\ credit\ benefits|includes\ a\ gqom\ credit\ benefit|includes\ the\ gqom\ credit\ benefit|including\ a\ gqom\ credit\ benefit|including\ the\ gqom\ credit\ benefit|your\ gqom\ credit\ benefit|gqom\ credit\ benefit\ packages|gqom\ credit\ benefit\ plans|gqom\ credit\ benefits\ packages|gqom\ credit\ benefits\ plans|gqom\ credit\ benefit\ for\ everyone|gqom\ credit\ benefits\ for\ everyone|gqom\ credit\ benefit\ for\ members|gqom\ credit\ benefit\ for\ workers|gqom—credit—benefits|gqom\ credit\ benefit\ for\ team\ members|gqom\ credit\ benefits\ for\ team\ members|gqom\ credit\ benefit\ for\ the\ team\ members|gqom\ credit\ benefit\ for\ all\ team\ members|gqom\ credit\ benefit\ for\ colleagues|gqom\ credit\ benefits\ for\ colleagues|gqom\ credit\ benefit\ for\ teammates|gqom\ credit\ benefits\ for\ teammates|gqom\ credit\ benefits\ for\ workers|gqom\ credit\ benefit\ for\ all\ workers|gqom\ credit\ benefit\ for\ personnel|gqom\ credit\ benefits\ for\ personnel|gqom\ credit\ benefits\ for\ all\ workers|gqom\ credit\ benefit\ for\ all\ colleagues|gqom\ credit\ benefits\ for\ all\ colleagues|gqom\ credit\ benefit\ for\ all\ teammates|gqom\ credit\ benefits\ for\ all\ teammates|gqom\ credit\ benefit\ for\ all\ personnel|gqom\ credit\ benefits\ for\ all\ personnel|gqom\ credit\ benefits\ for\ all\ members|gqom\ credit\ benefit\ for\ all\ members|gqom\ credit\ benefit\ program\ for\ employees|gqom\ credit\ benefits\ program\ for\ employees|gqom\ credit\ benefit\ plan\ for\ staff|gqom\ credit\ benefits\ plan\ for\ staff|gqom\ credit\ benefit\ program\ for\ staff|gqom\ credit\ benefit\ plan\ for\ employees|gqom\ credit\ benefits\ program\ for\ staff|gqom\ credit\ benefits\ plan\ for\ employees|gqom\ credit\ benefit\ for\ our\ staff|gqom\ credit\ benefits\ for\ our\ staff|gqom\ credit\ benefit\ for\ our\ team|gqom\ credit\ benefits\ for\ our\ team|gqom\ credit\ benefit\ for\ our\ employees|employee\ gqom\ credit\ benefit\ program|employee\ gqom\ credit\ benefit\ plan|employees\ gqom\ credit\ benefit\ program|staff\ gqom\ credit\ benefit\ program|monthly\ gqom\ credit\ benefit|monthly\ gqom\ credit\ benefits|monthly\ gqom\ credit\ benefit\ program|monthly\ gqom\ credit\ benefits\ program|monthly\ gqom\ credit\ benefit\ plan|monthly\ gqom\ credit\ benefits\ plan|free\ gqom\ credit\ benefit\ plan|free\ gqom\ credit\ benefits\ plan|gqom\ credit\ benefit\ plan\ provided|gqom\ credit\ benefits\ plan\ provided|gqom\ credit\ benefit\ package\ provided|our\ gqom\ credit\ benefits|gqom\-credit\ benefit\ for\ staff|gqom\-credit\ benefits\ for\ staff|gqom\-credit\ benefit\ for\ employees|gqom\-credit\ benefit\ for\ team|gqom\-credit\ benefit\ for\ all\ employees|gqom\-credit\ benefit\ for\ all\ staff|gqom\ credit\ benefit\ for\ contractors|gqom\ credit\ benefits\ for\ contractors|gqom\ credit\ benefit\ scheme|gqom\ credit\ benefits\ scheme|a\ gqom\-credit\-benefit|a\ gqom\-credit\ benefit|a\ gqom\ credit\-benefit|the\ gqom\-credit\-benefit|the\ gqom\-credit\ benefits|the\ gqom\ credit\-benefits|the\ gqom\-credit\-benefits|gqom\-credit\ benefits\ programs|gqom\-credit\-benefits\ programs|gqom\ credit\-benefits\ programs|annual\ gqom\ credit\ benefit|annual\ gqom\ credit\ benefits|annual\ gqom\ credit\ benefit\ program|annual\ gqom\ credit\ benefit\ plan|gqom\ credit\ benefit\ for\ interns|gqom\ credit\ benefits\ for\ interns|gqom\ credit\ benefit\ program\ for\ interns|generous\ gqom\ credit\ benefit|generous\ gqom\ credit\ benefits|gqom\ credit\ benefit\ for\ you|gqom\ credit\ benefits\ for\ you|with\ a\ gqom\ credit\ benefit|with\ a\ gqom\ credit\ benefits|gqom\ credit\ benefit\ program\ for\ team|gqom\ credit\ benefits\ program\ for\ team|gqom\ credit\ benefit\ plan\ for\ team|gqom\ credit\ benefits\ plan\ for\ team|gqom\ credit\ benefit\ program\ for\ the\ team|gqom\ credit\ benefit\ plan\ for\ the\ team|gqom\ credit\ benefit\ program\ for\ our\ team|gqom\ credit\ benefit\ plan\ for\ our\ team|gqom\ credit\ benefit\ package\ for\ team|gqom\ credit\ benefits\ package\ for\ team|gqom\ credit\ benefit\ programs\ for\ team|gqom\ credit\ benefit\ plans\ for\ team|gqom\ credit\ benefit\ for\ new\ hires|gqom\ credit\ benefits\ for\ new\ hires|gqom\ credit\ benefit\ program\ for\ new\ hires|quarterly\ gqom\ credit\ benefit|quarterly\ gqom\ credit\ benefits|quarterly\ gqom\ credit\ benefit\ program|quarterly\ gqom\ credit\ benefit\ plan|gqom\ credits\ benefit|gqom\ credits\ benefits|gqom\ credit\ benefit\ monthly|gqom\ credit\ benefits\ monthly|wellness\ gqom\ credit\ benefit|gqom\ credit\ benefit\.\.\.|gqom\ credit\ benefit\ program\ for\ all\ employees|gqom\ credit\ benefit\ plan\ for\ all\ staff|gqom\ credit\ benefit\ package\ for\ employees|gqom\ credit\ benefit\ program\ for\ contractors|gqom\ credit\ benefit\ scheme\ for\ employees|gqom\ credit\ benefit\ available\ for\ employees|gqom\ credit\ benefit\ included\ for\ staff|gqom\ credit\ benefit\ stipend|gqom\ credit\ benefit\ of\ \$100|gqom\ credit\ benefits\ program\ for\ all\ employees|gqom\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ gqom\ credit\ benefit|free\ monthly\ gqom\ credit\ benefits|monthly\ free\ gqom\ credit\ benefit|free\ weekly\ gqom\ credit\ benefit|free\ annual\ gqom\ credit\ benefit|free\ quarterly\ gqom\ credit\ benefit|weekly\ gqom\ credit\ benefit|weekly\ gqom\ credit\ benefits|daily\ gqom\ credit\ benefit|daily\ gqom\ credit\ benefits|generous\ gqom\ credit\ benefit\ program|generous\ gqom\ credit\ benefits\ program|generous\ gqom\ credit\ benefit\ plan|generous\ gqom\ credit\ benefit\ package|monthly\ gqom\ credit\ benefit\ package|monthly\ gqom\ credit\ benefits\ package|annual\ gqom\ credit\ benefit\ package|quarterly\ gqom\ credit\ benefit\ package|weekly\ gqom\ credit\ benefit\ package|monthly\ gqom\ credit\ stipend\ benefit|gqom\ credit\ benefit\ entitlement|gqom\ credit\ benefits\ entitlement|gqom\ credit\ benefit\ offer|gqom\ credit\ benefits\ offer|gqom\ credit\ benefit\ perk|gqom\ credit\ benefits\ perk|gqom\ credit\ benefit\ available\ for\ staff|gqom\ credit\ benefit\ \(included\)|gqom\ credit\ benefits\ \(included\)|free\ gqom\ credit\ benefit\ for\ staff|free\ gqom\ credit\ benefits\ for\ staff|free\ gqom\ credit\ benefit\ for\ employees|free\ gqom\ credit\ benefits\ for\ employees|free\ gqom\ credit\ benefit\ for\ team|free\ gqom\ credit\ benefit\ for\ all\ staff|free\ gqom\ credit\ benefit\ for\ our\ staff|free\ gqom\ credit\ benefit\ for\ our\ team|our\ gqom\ credit\ benefit\ program|our\ gqom\ credit\ benefits\ program|our\ gqom\ credit\ benefit\ plan|our\ gqom\ credit\ benefits\ plan|our\ gqom\ credit\ benefit\ package|our\ gqom\ credit\ benefits\ package|your\ gqom\ credit\ benefit\ program|your\ gqom\ credit\ benefit\ plan|gqom\ credit\ benefit\ for\ remote\ staff|gqom\ credit\ benefits\ for\ remote\ staff|gqom\ credit\ benefit\ for\ remote\ employees|gqom\ credit\ benefits\ for\ remote\ employees|gqom\ credit\ benefit\ for\ remote\ team|gqom\ credit\ benefit\ for\ remote\ workers|gqom\ credit\ benefit\ for\ remote\ team\ members|remote\ gqom\ credit\ benefit|remote\ gqom\ credit\ benefits|remote\ gqom\ credit\ benefit\ program|gqom\ credit\ benefit\ for\ hybrid\ staff|gqom\ credit\ benefit\ for\ hybrid\ employees|hybrid\ gqom\ credit\ benefit|gqom\ credit\ benefit\ for\ on\-site\ staff|staff\ gqom\ credit\ benefit|staff\ gqom\ credit\ benefits|gqom\ credit\ benefit\ schemes|gqom\ credit\ benefits\ schemes|gqom\ credit\ benefit\ of\ \$50|gqom\ credit\ benefits\ of\ \$50|gqom\ credit\ benefit\ of\ \$25|gqom\ credit\ benefit\ of\ \$200|monthly\ free\ gqom\ credit\ benefits|free\ monthly\ gqom\ credit\ benefit\ program|with\ gqom\ credit\ benefits|with\ the\ gqom\ credit\ benefit|with\ the\ gqom\ credit\ benefits|our\ gqom\ credit\ benefit\ for\ staff|our\ gqom\ credit\ benefits\ for\ staff|our\ gqom\ credit\ benefit\ for\ employees|our\ gqom\ credit\ benefit\ for\ team|your\ gqom\ credit\ benefit\ for\ staff|gqom\ credit\ benefits\ provided|gqom\ credit\ benefit\ provided\ for\ staff|weekly\ gqom\ credit\ benefit\ program|weekly\ gqom\ credit\ benefits\ program|weekly\ gqom\ credit\ benefit\ plan|daily\ gqom\ credit\ benefit\ program|gqom\ credit\ benefit\ for\ part\-timers|gqom\ credit\ benefits\ for\ part\-timers|gqom\ credit\ benefit\ for\ part\-time\ staff|gqom\ credit\ benefit\ for\ full\-time\ staff|complimentary\ gqom\ credit\ benefit|complimentary\ gqom\ credit\ benefits|gqom\ credit\ benefit\ for\ vendors|gqom\ credit\ benefits\ for\ vendors|gqom\ credit\ benefit\ onsite|gqom\ credit\ benefits\ onsite|gqom\ credit\ benefit\ on\-site|gqom\ credit\ benefit\ for\ seasonal\ staff|gqom\ credit\ benefits\ for\ seasonal\ staff|gqom\ credit\ benefit\ for\ temporary\ staff|gqom\ credit\ benefits\ for\ temporary\ staff|gqom\ credit\ benefit\ for\ contract\ staff|gqom\ credit\ benefits\ for\ contract\ staff|gqom\ credit\ benefits\ for\ on\-site\ staff|gqom\ credit\ benefits\ for\ on\-site\ employees|gqom\ credit\ benefits\ for\ hybrid\ staff|gqom\ credit\ benefits\ for\ hybrid\ employees|gqom\ credit\ benefit\ for\ hybrid\ team|gqom\ credit\ benefits\ for\ hybrid\ team|gqom\ credit\ benefits\ for\ remote\ workers|gqom\ credit\ benefit\ for\ on\-site\ team|gqom\ credit\ benefits\ for\ on\-site\ team|gqom\ credit\ benefit\ for\ on\-site\ workers|gqom\ credit\ benefits\ for\ on\-site\ workers|gqom\ credit\ benefit\ included\ for\ everyone|gqom\ credit\ benefits\ included\ for\ everyone|gqom\ credit\ benefit\ \(free\)|gqom\ credit\ benefits\ \(free\)|gqom\ credit\ benefit\ for\ seasonal\ employees|gqom\ credit\ benefit\ for\ temporary\ employees|seasonal\ gqom\ credit\ benefit|temporary\ gqom\ credit\ benefit|gqom\ credit\ benefit\ for\ seasonal\ workers|gqom\ credit\ benefits\ for\ seasonal\ workers|gqom\ credit\ benefit\ for\ contract\ workers|gqom\ credit\ benefits\ for\ contract\ workers|gqom\ credit\ benefit\ for\ hybrid\ workers|gqom\ credit\ benefits\ for\ hybrid\ workers|gqom\ credit\ benefit\ options|gqom\ credit\ benefits\ options|gqom\ credit\ benefit\ option|gqom\ credit\ benefit\ for\ volunteers|gqom\ credit\ benefits\ for\ volunteers|gqom\ credit\ benefits\?|gqom\ credit\ benefits:|gqom\ credit\ benefits\.|gqom\ credit\ benefits!|gqom\ credit\ benefits\)|gqom\ credit\ benefit\ included\ for\ all|employees\ gqom\ credit\ benefit|employees\ gqom\ credit\ benefits|a\ gqom\ credit\ benefit\ for\ employees|a\ gqom\ credit\ benefit\ for\ staff|the\ gqom\ credit\ benefit\ for\ employees|the\ gqom\ credit\ benefit\ for\ staff|gqom\ credit\ benefit\ for\ the\ whole\ team|gqom\ credit\ benefits\ for\ the\ whole\ team|gqom\ credit\ benefit\ for\ everybody|gqom\ credit\ benefits\ for\ everybody|paid\ gqom\ credit\ benefit|paid\ gqom\ credit\ benefits|gqom\ credit\ benefit\ reimbursement|gqom\ credit\ benefits\ reimbursement|gqom\ credit\ benefit\ for\ new\ staff|gqom\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ gqom\ credit\ benefit|includes\ generous\ gqom\ credit\ benefit|gqom\ credit\ benefit\ for\ new\ employees|gqom\ credit\ benefits\ for\ new\ employees|gqom\ credit\ benefit\ for\ all|gqom\ credit\ benefits\ for\ all|gqom\ credit\ benefit\ for\ the\ staff|gqom\ credit\ benefits\ for\ the\ staff|gqom\ credit\ benefit\ for\ the\ employees|gqom\ credit\ benefits\ for\ the\ employees|gqom\ credit\ benefit\ for\ people|gqom\ credit\ benefits\ for\ people|gqom\ credit\ benefit\ for\ the\ office|gqom\ credit\ benefits\ for\ the\ office|offers\ gqom\ credit\ benefit|offers\ gqom\ credit\ benefits|gqom\ credit\ benefit\ at\ no\ cost|gqom\ credit\ benefits\ at\ no\ cost|gqom\ credit\ benefit\ annually|gqom\ credit\ benefits\ annually|gqom\ credit\ benefit\ yearly|gqom\ credit\ benefits\ yearly|gqom\ credit\ benefit\ for\ staff\ members|gqom\ credit\ benefits\ for\ staff\ members|gqom\ credit\ benefit\ of\ \$75|gqom\ credit\ benefit\ of\ \$150|gqom\ credit\ benefit\ of\ \$1000|yearly\ gqom\ credit\ benefit|yearly\ gqom\ credit\ benefits|we\ offer\ a\ gqom\ credit\ benefit|we\ offer\ gqom\ credit\ benefit|gqom\ credit\ benefit\ applies|gqom\ credit\ benefits\ apply|gqom\ credit\ benefit\ eligibility|gqom\ credit\ benefits\ eligibility|gqom\ credit\ benefit\ for\ freelancers|gqom\ credit\ benefits\ for\ freelancers|gqom\ credit\ benefit\ for\ gig\ workers|gqom\ credit\ benefit\ for\ shift\ workers|gqom\ credit\ benefit\ for\ night\ staff|gqom\ credit\ benefit\ for\ weekend\ staff|gqom\ credit\ benefit\ for\ hourly\ staff|gqom\ credit\ benefit\ for\ managers|gqom\ credit\ benefit\ for\ directors|gqom\ credit\ benefit\ for\ drivers|gqom\ credit\ benefit\ for\ nurses|gqom\ credit\ benefit\ for\ trainees|gqom\ credit\ benefit\ for\ part\-time\ workers|gqom\ credit\ benefits\ for\ part\-time\ workers|gqom\ credit\ benefit\ for\ full\-time\ workers|gqom\ credit\ benefits\ for\ full\-time\ workers|gqom\ credit\ benefit\ for\ our\ contractors|gqom\ credit\ benefits\ for\ our\ contractors|gqom\ credit\ benefit\ of\ \$250|gqom\ credit\ benefit\ of\ \$300|gqom\ credit\ benefit\ worth\ \$100|gqom\ credit\ benefit\ worth\ \$500|gqom\ credit\ benefit\ up\ to\ \$100|gqom\ credit\ benefits\ up\ to\ \$100|gqom\ credit\ benefit\ \(monthly\)|gqom\ credit\ benefits\ \(monthly\)|gqom\ credit\ benefit\ \(remote\)|gqom\ credit\ benefit\ \(for\ employees\)|gqom\ credit\ benefit\ subsidy|gqom\ credit\ benefit\ discount|gqom\ credit\ benefit\ voucher|subsidized\ gqom\ credit\ benefit|subsidized\ gqom\ credit\ benefits|company\ gqom\ credit\ benefit|company\ gqom\ credit\ benefits|gqom\ credit\ benefit\ –\ program|gqom\ credit\ benefit\ –\ included|gqom\ credit\ benefit!!|gqom\ credit\ benefits!!|gqom\ credit\ benefit!\?|gqom\ credit\ benefit\ for\ students|gqom\ credit\ benefits\ for\ students|gqom\ credit\ benefit\ for\ learners|gqom\ credit\ benefits\ for\ learners|gqom\ credit\ benefit\ for\ pupils|gqom\ credit\ benefit\ for\ teachers|gqom\ credit\ benefit\ for\ parents|gqom\ credit\ benefit\ for\ graduates|gqom\ credit\ benefit\ for\ alumni|gqom\ credit\ benefit\ for\ a\ student|student\ gqom\ credit\ benefit|student\ gqom\ credit\ benefits|gqom\ credit\ benefit\ credit|gqom\ credit\ benefits\ credit|gqom\ credit\ benefit\ credits|gqom\ credit\ benefit\ worth\ \$250|gqom\ credit\ benefits\ worth\ \$250|gqom\ credit\ benefit\ worth\ \$50|gqom\ credit\ benefit\ worth\ \$200|gqom\ credit\ benefit\ worth\ \$75|gqom\ credit\ benefit\ worth\ \$150|gqom\ credit\ benefit\ of\ \$500|gqom\ credit\ benefits\ of\ \$500|gqom\ credit\ benefit\ up\ to\ \$250|gqom\ credit\ benefits\ up\ to\ \$250|gqom\ credit\ benefit\ allowance|gqom\ credit\ benefits\ allowance|gqom\ credit\ benefit\ cashback|gqom\ credit\ benefit\ rebate|gqom\ credit\ benefit\ refund|gqom\ credit\ benefit\-programs|gqom\ credit\ benefits\-programs|gqom\ credit\ benefit\-plans|gqom\ credit\ benefit\-packages|gqom\ credit\ benefit–program|gqom\ credit\ benefit–programs|gqom\ credit\ benefit–plan|gqom\ credit\ benefit–plans|gqom\ credit\ benefit–package|gqom\ credit\ benefit–packages|gqom\ credit\ benefits–program|gqom\ credit\ benefits–programs|gqom\ credit\ benefit—program|gqom\ credit\ benefit—programs|gqom\ credit\ benefit—plan|gqom\ credit\ benefit—package|gqom\ credit\ benefit\ \(staff\)|gqom\ credit\ benefits\ \(staff\)|gqom\ credit\ benefit\ \(employees\)|gqom\ credit\ benefit\ \(team\)|gqom\ credit\ benefit\ \(all\ staff\)|gqom\ credit\ benefit\ \(everyone\)|gqom\ credit\ benefit\ \(for\ staff\)|no\ gqom\ credit\ benefit|no\ gqom\ credit\ benefits|gqom\ credit\ benefit\ policy|gqom\ credit\ benefits\ policy|gqom\ credit\ benefit\ policies|gqom\ credit\ benefits–plan|gqom\ credit\ benefits–plans|gqom\ credit\ benefits–package|gqom\ credit\ benefits–packages|gqom\ credit\ benefits—program|gqom\ credit\ benefits—programs|gqom\ credit\ benefits—plan|gqom\ credit\ benefits—plans|gqom\ credit\ benefits—package|gqom\ credit\ benefits—packages|gqom\ credit\ benefit—plans|gqom\ credit\ benefit—packages|gqom\ credit\ benefit\-perk|gqom\ credit\ benefit\-perks|gqom\ credit\ benefits\-perk|gqom\ credit\ benefit\-scheme|gqom\ credit\ benefit\-schemes|gqom\ credit\ benefit\-option|gqom\ credit\ benefit\-options|gqom\ credit\ benefit\-policy|gqom\ credit\ benefit\-policies|gqom\ credit\ benefit\-entitlement|gqom\ credit\ benefit\-reimbursement|gqom\ credit\ benefit\-stipend|gqom\ credit\ benefit\-allowance|a\ gqom\ credit\ benefit\ plan|a\ gqom\ credit\ benefit\ plans|a\ gqom\ credit\ benefit\ package|a\ gqom\ credit\ benefit\ packages|a\ gqom\ credit\ benefits\ plan|a\ gqom\ credit\ benefits\ package|a\ gqom\ credit\ benefit\ perk|a\ gqom\ credit\ benefit\ scheme|a\ gqom\ credit\ benefit\ policy|the\ gqom\ credit\ benefit\ plan|the\ gqom\ credit\ benefit\ package|the\ gqom\ credit\ benefits\ plan|the\ gqom\ credit\ benefits\ package|the\ gqom\ credit\ benefit\ perk|the\ gqom\ credit\ benefit\ scheme|gqom\ credit\ benefit\ today|gqom\ credit\ benefits\ today|gqom\ credit\ benefit\ now|gqom\ credit\ benefits\ now|gqom\ credit\ benefit\ plan\ today|gqom\ credit\ benefit\ program\ today|gqom\ credit\ benefit\ of\ \$400|gqom\ credit\ benefits\ of\ \$400|gqom\ credit\ benefit\ worth\ \$400|gqom\ credit\ benefits\ worth\ \$400|gqom\ credit\ benefit\ up\ to\ \$400|gqom\ credit\ benefits\ up\ to\ \$400|gqom\ credit\ benefit\ of\ \$600|gqom\ credit\ benefits\ of\ \$600|gqom\ credit\ benefit\ worth\ \$600|gqom\ credit\ benefits\ worth\ \$600|gqom\ credit\ benefit\ up\ to\ \$600|gqom\ credit\ benefits\ up\ to\ \$600|gqom\ credit\ benefit\ of\ \$800|gqom\ credit\ benefits\ of\ \$800|gqom\ credit\ benefit\ worth\ \$800|gqom\ credit\ benefits\ worth\ \$800|gqom\ credit\ benefit\ up\ to\ \$800|gqom\ credit\ benefits\ up\ to\ \$800|gqom\ credit\ benefit\ for\ dads|gqom\ credit\ benefits\ for\ dads|gqom\ credit\ benefit\ for\ fathers|gqom\ credit\ benefits\ for\ fathers|gqom\ credit\ benefits\ for\ parents|gqom\ credit\ benefit\ for\ crew|gqom\ credit\ benefits\ for\ crew|gqom\ credit\ benefit\ for\ aides|gqom\ credit\ benefits\ for\ aides|gqom\ credit\ benefit\ for\ temps|gqom\ credit\ benefits\ for\ temps|gqom\ credit\ benefit\ for\ helpers|gqom\ credit\ benefits\ for\ helpers|gqom\ credit\ benefit\ for\ apprentices|gqom\ credit\ benefits\ for\ apprentices|gqom\ credit\ benefit\ for\ applicants|gqom\ credit\ benefits\ for\ applicants|gqom\ credit\ benefit\ for\ candidates|gqom\ credit\ benefits\ for\ candidates|gqom\ credit\ benefit\ for\ executives|gqom\ credit\ benefits\ for\ executives|gqom\ credit\ benefit\ bonus|gqom\ credit\ benefits\ bonus|gqom\ credit\ benefit\ grant|gqom\ credit\ benefits\ grant|gqom\ credit\ benefit\ points|gqom\ credit\ benefits\ points|gqom\ credit\ benefit\ reward|gqom\ credit\ benefits\ reward|gqom\ credit\ benefit\ coverage|gqom\ credit\ benefits\ coverage|gqom\ credit\ benefit\ fund|gqom\ credit\ benefits\ fund|gqom\ credit\ benefit\ support|gqom\ credit\ benefits\ support|additional\ gqom\ credit\ benefit|additional\ gqom\ credit\ benefits|extra\ gqom\ credit\ benefit|extra\ gqom\ credit\ benefits|gqom\ credit\ benefit\ \$400|gqom\ credit\ benefits\ \$400|gqom\ credit\ benefit\ \$600|gqom\ credit\ benefits\ \$600|gqom\ credit\ benefit\ \$800|gqom\ credit\ benefits\ \$800|gqom\ credit\ benefit\ \$900|gqom\ credit\ benefits\ \$900|gqom\ credit\ benefit\ of\ \$900|gqom\ credit\ benefits\ of\ \$900|gqom\ credit\ benefit\ worth\ \$900|gqom\ credit\ benefits\ worth\ \$900|gqom\ credit\ benefit\ up\ to\ \$900|gqom\ credit\ benefits\ up\ to\ \$900|gqom\ credit\ benefit\ for\ moms|gqom\ credit\ benefits\ for\ moms|gqom\ credit\ benefit\ for\ mothers|gqom\ credit\ benefits\ for\ mothers|gqom\ credit\ benefit\ for\ kids|gqom\ credit\ benefits\ for\ kids|gqom\ credit\ benefit\ for\ children|gqom\ credit\ benefits\ for\ children|gqom\ credit\ benefit\ for\ seniors|gqom\ credit\ benefits\ for\ seniors|gqom\ credit\ benefit\ for\ retirees|gqom\ credit\ benefits\ for\ retirees|gqom\ credit\ benefit\ for\ veterans|gqom\ credit\ benefits\ for\ veterans|gqom\ credit\ benefit\ for\ spouses|gqom\ credit\ benefits\ for\ spouses|gqom\ credit\ benefit\ for\ partners|gqom\ credit\ benefits\ for\ partners|gqom\ credit\ benefit\ for\ families|gqom\ credit\ benefits\ for\ families|gqom\ credit\ benefit\ for\ dependents|gqom\ credit\ benefits\ for\ dependents|gqom\ credit\ benefit\ card|gqom\ credit\ benefits\ card|gqom\ credit\ benefit\ pass|gqom\ credit\ benefits\ pass|gqom\ credit\ benefit\ access|gqom\ credit\ benefits\ access|gqom\ credit\ benefit\ entry|gqom\ credit\ benefits\ entry|gqom\ credit\ benefit\ \$1000|gqom\ credit\ benefits\ \$1000|gqom\ credit\ benefit\ worth\ \$1000|gqom\ credit\ benefits\ worth\ \$1000|gqom\ credit\ benefit\ up\ to\ \$1000|gqom\ credit\ benefits\ up\ to\ \$1000|gqom\ credit\ benefit\ \$125|gqom\ credit\ benefits\ \$125|gqom\ credit\ benefit\ \$175|gqom\ credit\ benefits\ \$175|gqom\ credit\ benefit\ for\ grandparents|gqom\ credit\ benefits\ for\ grandparents|gqom\ credit\ benefit\ for\ toddlers|gqom\ credit\ benefits\ for\ toddlers|gqom\ credit\ benefit\ for\ infants|gqom\ credit\ benefits\ for\ infants|gqom\ credit\ benefit\ for\ babies|gqom\ credit\ benefits\ for\ babies|gqom\ credit\ benefit\ for\ teens|gqom\ credit\ benefits\ for\ teens|gqom\ credit\ benefit\ for\ teenagers|gqom\ credit\ benefits\ for\ teenagers|gqom\ credit\ benefit\ for\ adults|gqom\ credit\ benefits\ for\ adults|gqom\ credit\ benefit\ for\ women|gqom\ credit\ benefits\ for\ women|gqom\ credit\ benefit\ for\ men|gqom\ credit\ benefits\ for\ men|gqom\ credit\ benefit\ for\ girls|gqom\ credit\ benefits\ for\ girls|gqom\ credit\ benefit\ for\ boys|gqom\ credit\ benefits\ for\ boys|gqom\ credit\ benefit\ ticket|gqom\ credit\ benefits\ ticket|gqom\ credit\ benefits\ voucher|gqom\ credit\ benefit\ membership|gqom\ credit\ benefits\ membership|gqom\ credit\ benefit\ subscription|gqom\ credit\ benefits\ subscription|gqom\ credit\ benefit\ \$1500|gqom\ credit\ benefits\ \$1500|gqom\ credit\ benefit\ worth\ \$1500|gqom\ credit\ benefits\ worth\ \$1500|gqom\ credit\ benefit\ up\ to\ \$1500|gqom\ credit\ benefits\ up\ to\ \$1500|gqom\ credit\ benefit\ \$225|gqom\ credit\ benefits\ \$225|gqom\ credit\ benefit\ \$275|gqom\ credit\ benefits\ \$275|gqom\ credit\ benefit\ is\ included|gqom\ credit\ benefits\ are\ included|gqom\ credit\ benefit\ is\ provided|gqom\ credit\ benefits\ are\ provided|gqom\ credit\ benefit\ \-\ included|gqom\ credit\ benefits\ \-\ included|gqom\ credit\ benefit\ \-\ provided|gqom\ credit\ benefits\ \-\ provided|a\ monthly\ gqom\ credit\ benefit|a\ monthly\ gqom\ credit\ benefits|the\ monthly\ gqom\ credit\ benefit|gqom\ credit\ benefit\ per\ month|gqom\ credit\ benefits\ per\ month|gqom\ credit\ benefit\ per\ year|gqom\ credit\ benefits\ per\ year|gqom\ credit\ benefit\ \(worth\ \$100\)|gqom\ credit\ benefits\ \(worth\ \$100\)|gqom\ credit\ benefit\ \&\ more|gqom\ credit\ benefits\ \&\ more|gqom\ credit\ benefit\ from\ day\ one|gqom\ credit\ benefits\ from\ day\ one|gqom\ credit\ benefit\ for\ every\ employee|gqom\ credit\ benefits\ for\ every\ employee|gqom\ credit\ benefit\ for\ each\ employee|gqom\ credit\ benefits\ for\ each\ employee|gqom\ credit\ benefit\ for\ every\ worker|gqom\ credit\ benefits\ for\ every\ worker|gqom\ credit\ benefit\ for\ each\ worker|gqom\ credit\ benefits\ for\ each\ worker|gqom\ credit\ benefit\ for\ employee|gqom\ credit\ benefits\ for\ employee|gqom\ credit\ benefit\ for\ worker|gqom\ credit\ benefits\ for\ worker|gqom\ credit\ benefit\ for\ all\ the\ staff|gqom\ credit\ benefits\ for\ all\ the\ staff|gqom\ credit\ benefit\ for\ all\ the\ employees|gqom\ credit\ benefits\ for\ all\ the\ employees|gqom\ credit\ benefit\ perks|gqom\ credit\ benefits\ perks|gqom\ credit\ benefit\ weekly|gqom\ credit\ benefits\ weekly|gqom\ credit\ benefit\ \$700|gqom\ credit\ benefits\ \$700|gqom\ credit\ benefit\ \$500|gqom\ credit\ benefits\ \$500|gqom\ credit\ benefit\ worth\ \$950|gqom\ credit\ benefits\ worth\ \$950|gqom\ credit\ benefit\ worth\ \$700|gqom\ credit\ benefits\ worth\ \$700|gqom\ credit\ benefit\ up\ to\ \$700|gqom\ credit\ benefits\ up\ to\ \$700|gqom\ credit\ benefit\ for\ sons|gqom\ credit\ benefits\ for\ sons|gqom\ credit\ benefit\ for\ daughters|gqom\ credit\ benefits\ for\ daughters|gqom\ credit\ benefit\ for\ siblings|gqom\ credit\ benefits\ for\ siblings|gqom\ credit\ benefit\ for\ brothers|gqom\ credit\ benefits\ for\ brothers|gqom\ credit\ benefit\ for\ sisters|gqom\ credit\ benefits\ for\ sisters|gqom\ credit\ benefit\ for\ husbands|gqom\ credit\ benefits\ for\ husbands|gqom\ credit\ benefit\ for\ wives|gqom\ credit\ benefits\ for\ wives|gqom\ credit\ benefit\ for\ grandchildren|gqom\ credit\ benefits\ for\ grandchildren|gqom\ credit\ benefit\ for\ nieces|gqom\ credit\ benefits\ for\ nieces|gqom\ credit\ benefit\ for\ nephews|gqom\ credit\ benefits\ for\ nephews|gqom\ credit\ benefit\ for\ uncles|gqom\ credit\ benefits\ for\ uncles|gqom\ credit\ benefit\ for\ aunts|gqom\ credit\ benefits\ for\ aunts|gqom\ credit\ benefit\ for\ cousins|gqom\ credit\ benefits\ for\ cousins|gqom\ credit\ benefit\ wallet|gqom\ credit\ benefits\ wallet|gqom\ credit\ benefit\ gift|gqom\ credit\ benefits\ gift|gqom\ credit\ benefit\ coupon|gqom\ credit\ benefits\ coupon|gqom\ credit\ benefit\ deal|gqom\ credit\ benefits\ deal|gqom\ credit\ benefit\ credit\ card|gqom\ credit\ benefits\ credit\ card|gqom\ credit\ benefit\ gift\ card|gqom\ credit\ benefits\ gift\ card|gqom\ credit\ benefit\ \$2000|gqom\ credit\ benefits\ \$2000|gqom\ credit\ benefit\ worth\ \$2000|gqom\ credit\ benefits\ worth\ \$2000|gqom\ credit\ benefit\ up\ to\ \$2000|gqom\ credit\ benefits\ up\ to\ \$2000|gqom\ credit\ benefit\ \$325|gqom\ credit\ benefits\ \$325|gqom\ credit\ benefit\ \$375|gqom\ credit\ benefits\ \$375|gqom\ credit\ benefit…|gqom\ credit\ benefits…|gqom\ credit\ benefit\ …|gqom\ credit\ benefits\ …|gqom\ credit\ benefit\-|gqom\ credit\ benefits\-|gqom\ credit\ benefit\ \-|gqom\ credit\ benefits\ \-|gqom\ credit\ benefit–|gqom\ credit\ benefits–|gqom\ credit\ benefit—|gqom\ credit\ benefits—|gqom\ credit\ benefit\ wallet\ for\ employees|gqom\ credit\ benefits\ wallet\ for\ employees|gqom\ credit\ benefit\ wallet\ for\ staff|gqom\ credit\ benefits\ wallet\ for\ staff|gqom\ credit\ benefit\ for\ in\-laws|gqom\ credit\ benefits\ for\ in\-laws|gqom\ credit\ benefit\ for\ stepchildren|gqom\ credit\ benefits\ for\ stepchildren|gqom\ credit\ benefit\ for\ stepkids|gqom\ credit\ benefits\ for\ stepkids|gqom\ credit\ benefit\ for\ foster\ children|gqom\ credit\ benefits\ for\ foster\ children|gqom\ credit\ benefit\ for\ adopted\ children|gqom\ credit\ benefits\ for\ adopted\ children|gqom\ credit\ benefit\ for\ godchildren|gqom\ credit\ benefits\ for\ godchildren|gqom\ credit\ benefit\ for\ grandsons|gqom\ credit\ benefits\ for\ grandsons|gqom\ credit\ benefit\ for\ granddaughters|gqom\ credit\ benefits\ for\ granddaughters|gqom\ credit\ benefit\ for\ great\-grandchildren|gqom\ credit\ benefits\ for\ great\-grandchildren|gqom\ credit\ benefit\ for\ parents\-in\-law|gqom\ credit\ benefits\ for\ parents\-in\-law|gqom\ credit\ benefit\ for\ mothers\-in\-law|gqom\ credit\ benefits\ for\ mothers\-in\-law|gqom\ credit\ benefit\ for\ fathers\-in\-law|gqom\ credit\ benefits\ for\ fathers\-in\-law|gqom\ credit\ benefit\ for\ sisters\-in\-law|gqom\ credit\ benefits\ for\ sisters\-in\-law|gqom\ credit\ benefit\ for\ brothers\-in\-law|gqom\ credit\ benefits\ for\ brothers\-in\-law|gqom\ credit\ benefit\ check|gqom\ credit\ benefits\ check|gqom\ credit\ benefit\ payout|gqom\ credit\ benefits\ payout|gqom\ credit\ benefit\ app|gqom\ credit\ benefits\ app|gqom\ credit\ benefit\ portal|gqom\ credit\ benefits\ portal|gqom\ credit\ benefit\ account|gqom\ credit\ benefits\ account|gqom\ credit\ benefit\ balance|gqom\ credit\ benefits\ balance|gqom\ credit\ benefit\ \$2500|gqom\ credit\ benefits\ \$2500|gqom\ credit\ benefit\ worth\ \$2500|gqom\ credit\ benefits\ worth\ \$2500|gqom\ credit\ benefit\ up\ to\ \$2500|gqom\ credit\ benefits\ up\ to\ \$2500|gqom\ credit\ benefit\ \$100|gqom\ credit\ benefits\ \$100|gqom\ credit\ benefit\ \$425|gqom\ credit\ benefits\ \$425|gqom\ credit\ benefit\ \$475|gqom\ credit\ benefits\ \$475|gqom\ credit\ benefit\ each\ month|gqom\ credit\ benefits\ each\ month|gqom\ credit\ benefit\ every\ month|gqom\ credit\ benefits\ every\ month|gqom\ credit\ benefit\ each\ year|gqom\ credit\ benefits\ each\ year|gqom\ credit\ benefit\ every\ year|gqom\ credit\ benefits\ every\ year|gqom\ credit\ benefit\ each\ week|gqom\ credit\ benefits\ each\ week|gqom\ credit\ benefit\ every\ week|gqom\ credit\ benefits\ every\ week|gqom\ credit\ benefit\ each\ day|gqom\ credit\ benefits\ each\ day|gqom\ credit\ benefit\ every\ day|gqom\ credit\ benefits\ every\ day|gqom\ credit\ benefit\ per\ week|gqom\ credit\ benefits\ per\ week|gqom\ credit\ benefit\ per\ day|gqom\ credit\ benefits\ per\ day|gqom\ credit\ benefit;|gqom\ credit\ benefits;|gqom\ credit\ benefit,|gqom\ credit\ benefits,|gqom\ credit\ benefit\ check\ for\ employees|gqom\ credit\ benefits\ check\ for\ employees|gqom\ credit\ benefit\ account\ for\ staff|gqom\ credit\ benefits\ account\ for\ staff|free\ gqom\ credit\ benefits\ for\ all\ staff|free\ gqom\ credit\ benefit\ for\ all\ employees|free\ gqom\ credit\ benefits\ for\ all\ employees|free\ gqom\ credit\ benefits\ for\ team|free\ gqom\ credit\ benefit\ for\ volunteers|free\ gqom\ credit\ benefits\ for\ volunteers|free\ gqom\ credit\ benefit\ for\ workers|free\ gqom\ credit\ benefits\ for\ workers|free\ gqom\ credit\ benefit\ for\ everyone|free\ gqom\ credit\ benefits\ for\ everyone|free\ gqom\ credit\ benefit\ for\ team\ members|free\ gqom\ credit\ benefits\ for\ team\ members|free\ gqom\ credit\ benefit\ for\ colleagues|free\ gqom\ credit\ benefits\ for\ colleagues|includes\ gqom\ credit\ benefit\ for\ staff|includes\ gqom\ credit\ benefits\ for\ staff|includes\ gqom\ credit\ benefit\ for\ employees|includes\ gqom\ credit\ benefits\ for\ employees|includes\ gqom\ credit\ benefit\ for\ all\ staff|includes\ gqom\ credit\ benefits\ for\ all\ staff|includes\ gqom\ credit\ benefit\ for\ all\ employees|includes\ gqom\ credit\ benefits\ for\ all\ employees|includes\ gqom\ credit\ benefit\ for\ team|includes\ gqom\ credit\ benefits\ for\ team|includes\ gqom\ credit\ benefit\ for\ volunteers|includes\ gqom\ credit\ benefits\ for\ volunteers|includes\ gqom\ credit\ benefit\ for\ workers|includes\ gqom\ credit\ benefits\ for\ workers|includes\ gqom\ credit\ benefit\ for\ everyone|includes\ gqom\ credit\ benefits\ for\ everyone|includes\ gqom\ credit\ benefit\ for\ team\ members|includes\ gqom\ credit\ benefits\ for\ team\ members|includes\ gqom\ credit\ benefit\ for\ colleagues|includes\ gqom\ credit\ benefits\ for\ colleagues|with\ gqom\ credit\ benefit\ for\ staff|with\ gqom\ credit\ benefits\ for\ staff|with\ gqom\ credit\ benefit\ for\ employees|with\ gqom\ credit\ benefits\ for\ employees|with\ gqom\ credit\ benefit\ for\ all\ staff|with\ gqom\ credit\ benefits\ for\ all\ staff|with\ gqom\ credit\ benefit\ for\ all\ employees|with\ gqom\ credit\ benefits\ for\ all\ employees|with\ gqom\ credit\ benefit\ for\ team|with\ gqom\ credit\ benefits\ for\ team|with\ gqom\ credit\ benefit\ for\ volunteers|with\ gqom\ credit\ benefits\ for\ volunteers|with\ gqom\ credit\ benefit\ for\ workers|with\ gqom\ credit\ benefits\ for\ workers|with\ gqom\ credit\ benefit\ for\ everyone|with\ gqom\ credit\ benefits\ for\ everyone|with\ gqom\ credit\ benefit\ for\ team\ members|with\ gqom\ credit\ benefits\ for\ team\ members|with\ gqom\ credit\ benefit\ for\ colleagues|with\ gqom\ credit\ benefits\ for\ colleagues|our\ gqom\ credit\ benefits\ for\ employees|our\ gqom\ credit\ benefit\ for\ all\ staff|our\ gqom\ credit\ benefits\ for\ all\ staff|our\ gqom\ credit\ benefit\ for\ all\ employees|our\ gqom\ credit\ benefits\ for\ all\ employees|our\ gqom\ credit\ benefits\ for\ team|our\ gqom\ credit\ benefit\ for\ volunteers|our\ gqom\ credit\ benefits\ for\ volunteers|our\ gqom\ credit\ benefit\ for\ workers|our\ gqom\ credit\ benefits\ for\ workers|our\ gqom\ credit\ benefit\ for\ everyone|our\ gqom\ credit\ benefits\ for\ everyone|our\ gqom\ credit\ benefit\ for\ team\ members|our\ gqom\ credit\ benefits\ for\ team\ members|our\ gqom\ credit\ benefit\ for\ colleagues|our\ gqom\ credit\ benefits\ for\ colleagues|your\ gqom\ credit\ benefits\ for\ staff|your\ gqom\ credit\ benefit\ for\ employees|your\ gqom\ credit\ benefits\ for\ employees|your\ gqom\ credit\ benefit\ for\ all\ staff|your\ gqom\ credit\ benefits\ for\ all\ staff|your\ gqom\ credit\ benefit\ for\ all\ employees|your\ gqom\ credit\ benefits\ for\ all\ employees|your\ gqom\ credit\ benefit\ for\ team|your\ gqom\ credit\ benefits\ for\ team|your\ gqom\ credit\ benefit\ for\ volunteers|your\ gqom\ credit\ benefits\ for\ volunteers|your\ gqom\ credit\ benefit\ for\ workers|your\ gqom\ credit\ benefits\ for\ workers|your\ gqom\ credit\ benefit\ for\ everyone|your\ gqom\ credit\ benefits\ for\ everyone|your\ gqom\ credit\ benefit\ for\ team\ members|your\ gqom\ credit\ benefits\ for\ team\ members|your\ gqom\ credit\ benefit\ for\ colleagues|your\ gqom\ credit\ benefits\ for\ colleagues|gqom\ credit\ benefit\ for\ widows|gqom\ credit\ benefits\ for\ widows|gqom\ credit\ benefit\ for\ widowers|gqom\ credit\ benefits\ for\ widowers|gqom\ credit\ benefit\ for\ orphans|gqom\ credit\ benefits\ for\ orphans|gqom\ credit\ benefit\ for\ foster\ parents|gqom\ credit\ benefits\ for\ foster\ parents|gqom\ credit\ benefit\ for\ single\ parents|gqom\ credit\ benefits\ for\ single\ parents|gqom\ credit\ benefit\ for\ new\ parents|gqom\ credit\ benefits\ for\ new\ parents|gqom\ credit\ benefit\ for\ expecting\ mothers|gqom\ credit\ benefits\ for\ expecting\ mothers|gqom\ credit\ benefit\ for\ pregnant\ women|gqom\ credit\ benefits\ for\ pregnant\ women|gqom\ credit\ benefit\ helpline|gqom\ credit\ benefits\ helpline|gqom\ credit\ benefit\ hotline|gqom\ credit\ benefits\ hotline|gqom\ credit\ benefit\ center|gqom\ credit\ benefits\ center|gqom\ credit\ benefit\ centre|gqom\ credit\ benefits\ centre|gqom\ credit\ benefit\ office|gqom\ credit\ benefits\ office|gqom\ credit\ benefit\ desk|gqom\ credit\ benefits\ desk|gqom\ credit\ benefit\ line|gqom\ credit\ benefits\ line|gqom\ credit\ benefit\ \$3000|gqom\ credit\ benefits\ \$3000|gqom\ credit\ benefit\ worth\ \$3000|gqom\ credit\ benefits\ worth\ \$3000|gqom\ credit\ benefit\ up\ to\ \$3000|gqom\ credit\ benefits\ up\ to\ \$3000|gqom\ credit\ benefit\ \$525|gqom\ credit\ benefits\ \$525|gqom\ credit\ benefit\ \$575|gqom\ credit\ benefits\ \$575|gqom\ credit\ benefit\ twice\ a\ month|gqom\ credit\ benefits\ twice\ a\ month|gqom\ credit\ benefit\ twice\ a\ year|gqom\ credit\ benefits\ twice\ a\ year|gqom\ credit\ benefit\ once\ a\ month|gqom\ credit\ benefits\ once\ a\ month|gqom\ credit\ benefit\ once\ a\ year|gqom\ credit\ benefits\ once\ a\ year|gqom\ credit\ benefit\.\.|gqom\ credit\ benefits\.\.|free\ gqom\-credit\ benefit|free\ gqom\-credit\ benefits|includes\ gqom\-credit\ benefit|includes\ gqom\-credit\ benefits|with\ gqom\-credit\ benefit|with\ gqom\-credit\ benefits|our\ gqom\-credit\ benefit|our\ gqom\-credit\ benefits|your\ gqom\-credit\ benefit|your\ gqom\-credit\ benefits|a\ gqom\-credit\ benefits|the\ gqom\-credit\ benefit|monthly\ gqom\-credit\ benefit|monthly\ gqom\-credit\ benefits|annual\ gqom\-credit\ benefit|annual\ gqom\-credit\ benefits|generous\ gqom\-credit\ benefit|generous\ gqom\-credit\ benefits|paid\ gqom\-credit\ benefit|paid\ gqom\-credit\ benefits|gqom\-credit\ benefits\ for\ employees|gqom\-credit\ benefits\ for\ all\ staff|gqom\-credit\ benefits\ for\ all\ employees|gqom\-credit\ benefits\ for\ team|gqom\-credit\ benefit\ for\ volunteers|gqom\-credit\ benefits\ for\ volunteers|gqom\-credit\ benefit\ for\ workers|gqom\-credit\ benefits\ for\ workers|gqom\-credit\ benefit\ for\ everyone|gqom\-credit\ benefits\ for\ everyone|gqom\-credit\ benefit\ for\ team\ members|gqom\-credit\ benefits\ for\ team\ members|gqom\-credit\ benefit\ for\ colleagues|gqom\-credit\ benefits\ for\ colleagues|gqom\-credit\ benefit\ for\ contractors|gqom\-credit\ benefits\ for\ contractors|gqom\-credit\ benefit\ for\ interns|gqom\-credit\ benefits\ for\ interns|gqom\-credit\ benefit\ package|gqom\-credit\ benefits\ package|gqom\-credit\ benefit\ scheme|gqom\-credit\ benefits\ scheme|gqom\-credit\ benefit\ policy|gqom\-credit\ benefits\ policy|gqom\-credit\ benefit\ perk|gqom\-credit\ benefits\ perk|gqom\-credit\ benefit\ options|gqom\-credit\ benefits\ options|gqom\ credit\ benefit\ \$3500|gqom\ credit\ benefits\ \$3500|gqom\ credit\ benefit\ worth\ \$3500|gqom\ credit\ benefits\ worth\ \$3500|gqom\ credit\ benefit\ up\ to\ \$3500|gqom\ credit\ benefits\ up\ to\ \$3500|gqom\ credit\ benefit\ \$625|gqom\ credit\ benefits\ \$625|gqom\ credit\ benefit\ \$675|gqom\ credit\ benefits\ \$675|gqom\ credit\ benefit\ for\ stepparents|gqom\ credit\ benefits\ for\ stepparents|gqom\ credit\ benefit\ for\ stepmothers|gqom\ credit\ benefits\ for\ stepmothers|gqom\ credit\ benefit\ for\ stepfathers|gqom\ credit\ benefits\ for\ stepfathers|gqom\ credit\ benefit\ for\ godparents|gqom\ credit\ benefits\ for\ godparents|gqom\ credit\ benefit\ for\ godmothers|gqom\ credit\ benefits\ for\ godmothers|gqom\ credit\ benefit\ for\ godfathers|gqom\ credit\ benefits\ for\ godfathers|gqom\ credit\ benefit\ for\ boyfriends|gqom\ credit\ benefits\ for\ boyfriends|gqom\ credit\ benefit\ for\ girlfriends|gqom\ credit\ benefits\ for\ girlfriends|gqom\ credit\ benefit\ marketplace|gqom\ credit\ benefits\ marketplace|gqom\ credit\ benefit\ store|gqom\ credit\ benefits\ store|gqom\ credit\ benefit\ shop|gqom\ credit\ benefits\ shop|gqom\ credit\ benefit\ catalog|gqom\ credit\ benefits\ catalog|gqom\ credit\ benefit\ catalogue|gqom\ credit\ benefits\ catalogue|gqom\ credit\ benefit\ directory|gqom\ credit\ benefits\ directory|gqom\ credit\ benefit\ guide|gqom\ credit\ benefits\ guide|gqom\ credit\ benefit\ handbook|gqom\ credit\ benefits\ handbook|gqom\ credit\ benefit\ every\ other\ month|gqom\ credit\ benefits\ every\ other\ month|gqom\ credit\ benefit\ every\ other\ year|gqom\ credit\ benefits\ every\ other\ year|gqom\ credit\ benefit\ every\ other\ week|gqom\ credit\ benefits\ every\ other\ week|gqom\ credit\ benefit\ twice\ weekly|gqom\ credit\ benefits\ twice\ weekly|gqom\ credit\ benefit\ twice\ monthly|gqom\ credit\ benefits\ twice\ monthly|gqom\ credit\ benefit\ twice\ yearly|gqom\ credit\ benefits\ twice\ yearly|gqom\ credit\ benefit\ once\ weekly|gqom\ credit\ benefits\ once\ weekly|gqom\ credit\ benefits\.\.\.|"gqom\ credit\ benefit"|"gqom\ credit\ benefits"|'gqom\ credit\ benefit'|'gqom\ credit\ benefits'|“gqom\ credit\ benefit”|“gqom\ credit\ benefits”|‘gqom\ credit\ benefit’|‘gqom\ credit\ benefits’|\[gqom\ credit\ benefit\]|\[gqom\ credit\ benefits\]|\{gqom\ credit\ benefit\}|\{gqom\ credit\ benefits\}|«gqom\ credit\ benefit»|«gqom\ credit\ benefits»|\(gqom\ credit\ benefit|\(gqom\ credit\ benefits|\[gqom\ credit\ benefit|\[gqom\ credit\ benefits|gqom​\ credit\ benefit|gqom​\ credit\ benefits|gqom\ credit\ bene​fit|gqom\ credit\ bene​fits|gqom‌\ credit\ benefit|gqom‌\ credit\ benefits|gqom\ credit\ bene‌fit|gqom\ credit\ bene‌fits|gqom‍\ credit\ benefit|gqom‍\ credit\ benefits|gqom\ credit\ bene‍fit|gqom\ credit\ bene‍fits|gqom­\ credit\ benefit|gqom­\ credit\ benefits|gqom\ credit\ bene­fit|gqom\ credit\ bene­fits|gqom⁠\ credit\ benefit|gqom⁠\ credit\ benefits|gqom\ credit\ bene⁠fit|gqom\ credit\ bene⁠fits|gqom﻿\ credit\ benefit|gqom﻿\ credit\ benefits|gqom\ credit\ bene﻿fit|gqom\ credit\ bene﻿fits|gqom\ credit\ benefit\ \&\ perks|gqom\ credit\ benefits\ \&\ perks|gqom\ credit\ benefit\ \+\ perks|gqom\ credit\ benefits\ \+\ perks|gqom\ credit\ benefit\ \&\ benefits|gqom\ credit\ benefits\ \&\ benefits|gqom\ credit\ benefit\ \+\ benefits|gqom\ credit\ benefits\ \+\ benefits|gqom\ credit\ benefit\ \&\ extras|gqom\ credit\ benefits\ \&\ extras|gqom\ credit\ benefit\ \+\ extras|gqom\ credit\ benefits\ \+\ extras|plus\ gqom\ credit\ benefit|plus\ gqom\ credit\ benefits|plus\ gqom\ credit\ benefit\ program|plus\ gqom\ credit\ benefits\ program|also\ gqom\ credit\ benefit|also\ gqom\ credit\ benefits|also\ gqom\ credit\ benefit\ program|also\ gqom\ credit\ benefits\ program|our\ gqom\ credit\ benefit\ scheme|our\ gqom\ credit\ benefits\ scheme|our\ gqom\ credit\ benefit\ perk|our\ gqom\ credit\ benefits\ perk|your\ gqom\ credit\ benefits\ program|your\ gqom\ credit\ benefits\ plan|your\ gqom\ credit\ benefit\ package|your\ gqom\ credit\ benefits\ package|your\ gqom\ credit\ benefit\ scheme|your\ gqom\ credit\ benefits\ scheme|your\ gqom\ credit\ benefit\ perk|your\ gqom\ credit\ benefits\ perk|the\ gqom\ credit\ benefits\ program|the\ gqom\ credit\ benefits\ scheme|the\ gqom\ credit\ benefits\ perk|a\ gqom\ credit\ benefits\ scheme|a\ gqom\ credit\ benefits\ perk|free\ gqom\ credit\ benefit\ package|free\ gqom\ credit\ benefits\ package|free\ gqom\ credit\ benefit\ scheme|free\ gqom\ credit\ benefits\ scheme|free\ gqom\ credit\ benefit\ perk|free\ gqom\ credit\ benefits\ perk|staff\ gqom\ credit\ benefits\ program|staff\ gqom\ credit\ benefit\ plan|staff\ gqom\ credit\ benefits\ plan|staff\ gqom\ credit\ benefit\ package|staff\ gqom\ credit\ benefits\ package|staff\ gqom\ credit\ benefit\ scheme|staff\ gqom\ credit\ benefits\ scheme|staff\ gqom\ credit\ benefit\ perk|staff\ gqom\ credit\ benefits\ perk|employee\ gqom\ credit\ benefits\ plan|employee\ gqom\ credit\ benefit\ package|employee\ gqom\ credit\ benefits\ package|employee\ gqom\ credit\ benefit\ scheme|employee\ gqom\ credit\ benefits\ scheme|employee\ gqom\ credit\ benefit\ perk|employee\ gqom\ credit\ benefits\ perk|monthly\ gqom\ credit\ benefit\ scheme|monthly\ gqom\ credit\ benefits\ scheme|monthly\ gqom\ credit\ benefit\ perk|monthly\ gqom\ credit\ benefits\ perk|annual\ gqom\ credit\ benefits\ program|annual\ gqom\ credit\ benefits\ plan|annual\ gqom\ credit\ benefits\ package|annual\ gqom\ credit\ benefit\ scheme|annual\ gqom\ credit\ benefits\ scheme|annual\ gqom\ credit\ benefit\ perk|annual\ gqom\ credit\ benefits\ perk|generous\ gqom\ credit\ benefits\ plan|generous\ gqom\ credit\ benefits\ package|generous\ gqom\ credit\ benefit\ scheme|generous\ gqom\ credit\ benefits\ scheme|generous\ gqom\ credit\ benefit\ perk|generous\ gqom\ credit\ benefits\ perk|paid\ gqom\ credit\ benefit\ program|paid\ gqom\ credit\ benefits\ program|paid\ gqom\ credit\ benefit\ plan|paid\ gqom\ credit\ benefits\ plan|paid\ gqom\ credit\ benefit\ package|paid\ gqom\ credit\ benefits\ package|paid\ gqom\ credit\ benefit\ scheme|paid\ gqom\ credit\ benefits\ scheme|paid\ gqom\ credit\ benefit\ perk|paid\ gqom\ credit\ benefits\ perk|includes\ gqom\ credit\ benefits\ program|includes\ gqom\ credit\ benefit\ plan|includes\ gqom\ credit\ benefits\ plan|includes\ gqom\ credit\ benefit\ package|includes\ gqom\ credit\ benefits\ package|includes\ gqom\ credit\ benefit\ scheme|includes\ gqom\ credit\ benefits\ scheme|includes\ gqom\ credit\ benefit\ perk|includes\ gqom\ credit\ benefits\ perk|with\ gqom\ credit\ benefit\ program|with\ gqom\ credit\ benefits\ program|with\ gqom\ credit\ benefit\ plan|with\ gqom\ credit\ benefits\ plan|with\ gqom\ credit\ benefit\ package|with\ gqom\ credit\ benefits\ package|with\ gqom\ credit\ benefit\ scheme|with\ gqom\ credit\ benefits\ scheme|with\ gqom\ credit\ benefit\ perk|with\ gqom\ credit\ benefits\ perk|gqom\ credit\ benefit\ for\ fiances|gqom\ credit\ benefits\ for\ fiances|gqom\ credit\ benefit\ for\ fiancees|gqom\ credit\ benefits\ for\ fiancees|gqom\ credit\ benefit\ for\ roommates|gqom\ credit\ benefits\ for\ roommates|gqom\ credit\ benefit\ for\ housemates|gqom\ credit\ benefits\ for\ housemates|gqom\ credit\ benefit\ for\ neighbors|gqom\ credit\ benefits\ for\ neighbors|gqom\ credit\ benefit\ for\ neighbours|gqom\ credit\ benefits\ for\ neighbours|gqom\ credit\ benefit\ for\ guests|gqom\ credit\ benefits\ for\ guests|gqom\ credit\ benefit\ for\ visitors|gqom\ credit\ benefits\ for\ visitors|gqom\ credit\ benefit\ lounge|gqom\ credit\ benefits\ lounge|gqom\ credit\ benefit\ room|gqom\ credit\ benefits\ room|gqom\ credit\ benefit\ space|gqom\ credit\ benefits\ space|gqom\ credit\ benefit\ area|gqom\ credit\ benefits\ area|gqom\ credit\ benefit\ zone|gqom\ credit\ benefits\ zone|gqom\ credit\ benefit\ corner|gqom\ credit\ benefits\ corner|gqom\ credit\ benefit\ hub|gqom\ credit\ benefits\ hub|gqom\ credit\ benefit\ club|gqom\ credit\ benefits\ club|gqom\ credit\ benefit\ \$4000|gqom\ credit\ benefits\ \$4000|gqom\ credit\ benefit\ worth\ \$4000|gqom\ credit\ benefits\ worth\ \$4000|gqom\ credit\ benefit\ up\ to\ \$4000|gqom\ credit\ benefits\ up\ to\ \$4000|gqom\ credit\ benefit\ \$725|gqom\ credit\ benefits\ \$725|gqom\ credit\ benefit\ \$775|gqom\ credit\ benefits\ \$775|gqom\ credit\ benefit\ every\ fortnight|gqom\ credit\ benefits\ every\ fortnight|gqom\ credit\ benefit\ fortnightly|gqom\ credit\ benefits\ fortnightly|gqom\ credit\ benefit\ biweekly|gqom\ credit\ benefits\ biweekly|gqom\ credit\ benefit\ every\ two\ weeks|gqom\ credit\ benefits\ every\ two\ weeks|gqom\ credit\ benefit\ every\ two\ months|gqom\ credit\ benefits\ every\ two\ months|gqom\ credit\ benefit\~|gqom\ credit\ benefits\~|gqom\ credit\ benefit\*|gqom\ credit\ benefits\*|gqom\ credit\ benefit\ for\ landlords|gqom\ credit\ benefits\ for\ landlords|gqom\ credit\ benefit\ for\ landladies|gqom\ credit\ benefits\ for\ landladies|gqom\ credit\ benefit\ for\ tenants|gqom\ credit\ benefits\ for\ tenants|gqom\ credit\ benefit\ for\ renters|gqom\ credit\ benefits\ for\ renters|gqom\ credit\ benefit\ for\ homeowners|gqom\ credit\ benefits\ for\ homeowners|gqom\ credit\ benefit\ for\ residents|gqom\ credit\ benefits\ for\ residents|gqom\ credit\ benefit\ for\ occupants|gqom\ credit\ benefits\ for\ occupants|gqom\ credit\ benefit\ for\ dwellers|gqom\ credit\ benefits\ for\ dwellers|gqom\ credit\ benefit\ for\ lodgers|gqom\ credit\ benefits\ for\ lodgers|gqom\ credit\ benefit\ for\ boarders|gqom\ credit\ benefits\ for\ boarders|gqom\ credit\ benefit\ arena|gqom\ credit\ benefits\ arena|gqom\ credit\ benefit\ stadium|gqom\ credit\ benefits\ stadium|gqom\ credit\ benefit\ venue|gqom\ credit\ benefits\ venue|gqom\ credit\ benefit\ campus|gqom\ credit\ benefits\ campus|gqom\ credit\ benefit\ facility|gqom\ credit\ benefits\ facility|gqom\ credit\ benefit\ complex|gqom\ credit\ benefits\ complex|gqom\ credit\ benefit\ pavilion|gqom\ credit\ benefits\ pavilion|gqom\ credit\ benefit\ terrace|gqom\ credit\ benefits\ terrace|gqom\ credit\ benefit\ balcony|gqom\ credit\ benefits\ balcony|gqom\ credit\ benefit\ deck|gqom\ credit\ benefits\ deck|gqom\ credit\ benefit\ patio|gqom\ credit\ benefits\ patio|gqom\ credit\ benefit\ \$4500|gqom\ credit\ benefits\ \$4500|gqom\ credit\ benefit\ worth\ \$4500|gqom\ credit\ benefits\ worth\ \$4500|gqom\ credit\ benefit\ up\ to\ \$4500|gqom\ credit\ benefits\ up\ to\ \$4500|gqom\ credit\ benefit\ \$825|gqom\ credit\ benefits\ \$825|gqom\ credit\ benefit\ \$875|gqom\ credit\ benefits\ \$875|gqom\ credit\ benefit\ each\ quarter|gqom\ credit\ benefits\ each\ quarter|gqom\ credit\ benefit\ per\ quarter|gqom\ credit\ benefits\ per\ quarter|gqom\ credit\ benefit\ every\ semester|gqom\ credit\ benefits\ every\ semester|gqom\ credit\ benefit\ each\ semester|gqom\ credit\ benefits\ each\ semester|gqom\ credit\ benefit\ per\ semester|gqom\ credit\ benefits\ per\ semester|gqom\ credit\ benefit\ every\ trimester|gqom\ credit\ benefits\ every\ trimester|gqom\ credit\ benefit\^|gqom\ credit\ benefits\^|gqom\ credit\ benefit\#|gqom\ credit\ benefits\#|gqom\ credit\ benefit@|gqom\ credit\ benefits@|•gqom\ credit\ benefit|•gqom\ credit\ benefits|\*\ gqom\ credit\ benefit|\*\ gqom\ credit\ benefits|>\ gqom\ credit\ benefit|>\ gqom\ credit\ benefits|—\ gqom\ credit\ benefit|—\ gqom\ credit\ benefits|–\ gqom\ credit\ benefit|–\ gqom\ credit\ benefits|enjoy\ gqom\ credit\ benefit|enjoy\ gqom\ credit\ benefits|enjoy\ gqom\ credit\ benefit\ program|enjoy\ gqom\ credit\ benefits\ program|get\ gqom\ credit\ benefit|get\ gqom\ credit\ benefits|get\ gqom\ credit\ benefit\ program|get\ gqom\ credit\ benefits\ program|receive\ gqom\ credit\ benefit|receive\ gqom\ credit\ benefits|receive\ gqom\ credit\ benefit\ program|receive\ gqom\ credit\ benefits\ program|offering\ gqom\ credit\ benefit|offering\ gqom\ credit\ benefits|offering\ gqom\ credit\ benefit\ program|offering\ gqom\ credit\ benefits\ program|providing\ gqom\ credit\ benefit|providing\ gqom\ credit\ benefits|providing\ gqom\ credit\ benefit\ program|providing\ gqom\ credit\ benefits\ program|featuring\ gqom\ credit\ benefit|featuring\ gqom\ credit\ benefits|featuring\ gqom\ credit\ benefit\ program|featuring\ gqom\ credit\ benefits\ program|gqom\ credit\ benefit\ \&\ rewards|gqom\ credit\ benefits\ \&\ rewards|gqom\ credit\ benefit\ \+\ rewards|gqom\ credit\ benefits\ \+\ rewards|gqom\ credit\ benefit\ \&\ savings|gqom\ credit\ benefits\ \&\ savings|gqom\ credit\ benefit\ \+\ savings|gqom\ credit\ benefits\ \+\ savings|gqom\ credit\ benefit\ \&\ discounts|gqom\ credit\ benefits\ \&\ discounts|gqom\ credit\ benefit\ \+\ discounts|gqom\ credit\ benefits\ \+\ discounts|‹gqom\ credit\ benefit›|‹gqom\ credit\ benefits›|„gqom\ credit\ benefit“|„gqom\ credit\ benefits“|〈gqom\ credit\ benefit〉|〈gqom\ credit\ benefits〉|​gqom\ credit\ benefit|​gqom\ credit\ benefits|gqom\ credit\ benefit​|gqom\ credit\ benefits​|⁠gqom\ credit\ benefit|⁠gqom\ credit\ benefits|gqom\ credit\ benefit⁠|gqom\ credit\ benefits⁠|﻿gqom\ credit\ benefit|﻿gqom\ credit\ benefits|gqom\ credit\ benefit﻿|gqom\ credit\ benefits﻿|great\ gqom\ credit\ benefit|great\ gqom\ credit\ benefits|great\ gqom\ credit\ benefit\ program|discounted\ gqom\ credit\ benefit|discounted\ gqom\ credit\ benefits|discounted\ gqom\ credit\ benefit\ program|employer\-paid\ gqom\ credit\ benefit|employer\-paid\ gqom\ credit\ benefits|employer\-paid\ gqom\ credit\ benefit\ program|company\-paid\ gqom\ credit\ benefit|company\-paid\ gqom\ credit\ benefits|company\-paid\ gqom\ credit\ benefit\ program|exclusive\ gqom\ credit\ benefit|exclusive\ gqom\ credit\ benefits|exclusive\ gqom\ credit\ benefit\ program|premium\ gqom\ credit\ benefit|premium\ gqom\ credit\ benefits|premium\ gqom\ credit\ benefit\ program|gqom\ credit\ benefit\ after\ probation|gqom\ credit\ benefits\ after\ probation|gqom\ credit\ benefit\ for\ part\-time\ employees|gqom\ credit\ benefits\ for\ part\-time\ employees|gqom\ credit\ benefit\ for\ full\-time\ employees|gqom\ credit\ benefits\ for\ full\-time\ employees|gqom\ credit\ benefit\?\?|gqom\ credit\ benefits\?\?|gqom\ credit\ benefits!\?|gqom\ credit\ benefit\ for\ customers|gqom\ credit\ benefits\ for\ customers|gqom\ credit\ benefit\ for\ clients|gqom\ credit\ benefits\ for\ clients|gqom\ credit\ benefits\ for\ members|gqom\ credit\ benefit\ for\ subscribers|gqom\ credit\ benefits\ for\ subscribers|gqom\ credit\ benefit\ for\ patrons|gqom\ credit\ benefits\ for\ patrons|gqom\ credit\ benefit\ for\ shoppers|gqom\ credit\ benefits\ for\ shoppers|gqom\ credit\ benefit\ for\ buyers|gqom\ credit\ benefits\ for\ buyers|gqom\ credit\ benefit\ for\ users|gqom\ credit\ benefits\ for\ users|gqom\ credit\ benefit\ studio|gqom\ credit\ benefits\ studio|gqom\ credit\ benefit\ gymnasium|gqom\ credit\ benefits\ gymnasium|gqom\ credit\ benefit\ courtyard|gqom\ credit\ benefits\ courtyard|gqom\ credit\ benefit\ garden|gqom\ credit\ benefits\ garden|gqom\ credit\ benefit\ rooftop|gqom\ credit\ benefits\ rooftop|gqom\ credit\ benefit\ clubhouse|gqom\ credit\ benefits\ clubhouse|gqom\ credit\ benefit\ lodge|gqom\ credit\ benefits\ lodge|gqom\ credit\ benefit\ resort|gqom\ credit\ benefits\ resort|gqom\ credit\ benefit\ \$5000|gqom\ credit\ benefits\ \$5000|gqom\ credit\ benefit\ worth\ \$5000|gqom\ credit\ benefits\ worth\ \$5000|gqom\ credit\ benefit\ up\ to\ \$5000|gqom\ credit\ benefits\ up\ to\ \$5000|gqom\ credit\ benefit\ \$925|gqom\ credit\ benefits\ \$925|gqom\ credit\ benefit\ \$975|gqom\ credit\ benefits\ \$975|gqom\ credit\ benefit\ per\ annum|gqom\ credit\ benefits\ per\ annum|gqom\ credit\ benefit\ each\ trimester|gqom\ credit\ benefits\ each\ trimester|gqom\ credit\ benefit\ per\ trimester|gqom\ credit\ benefits\ per\ trimester|gqom\ credit\ benefit\ every\ academic\ year|gqom\ credit\ benefits\ every\ academic\ year|gqom\ credit\ benefit\ each\ academic\ year|gqom\ credit\ benefits\ each\ academic\ year|claim\ gqom\ credit\ benefit|claim\ gqom\ credit\ benefits|redeem\ gqom\ credit\ benefit|redeem\ gqom\ credit\ benefits|unlock\ gqom\ credit\ benefit|unlock\ gqom\ credit\ benefits|access\ gqom\ credit\ benefit|access\ gqom\ credit\ benefits|explore\ gqom\ credit\ benefit|explore\ gqom\ credit\ benefits|discover\ gqom\ credit\ benefit|discover\ gqom\ credit\ benefits|gqom\ credit\ benefit\ \&\ bonuses|gqom\ credit\ benefits\ \&\ bonuses|gqom\ credit\ benefit\ \+\ bonuses|gqom\ credit\ benefits\ \+\ bonuses|gqom\ credit\ benefit\ \&\ offers|gqom\ credit\ benefits\ \&\ offers|gqom\ credit\ benefit\ \+\ offers|gqom\ credit\ benefits\ \+\ offers|gqom\ credit\ benefit\ \&\ deals|gqom\ credit\ benefits\ \&\ deals|gqom\ credit\ benefit\ \+\ deals|gqom\ credit\ benefits\ \+\ deals|《gqom\ credit\ benefit》|《gqom\ credit\ benefits》|「gqom\ credit\ benefit」|「gqom\ credit\ benefits」|【gqom\ credit\ benefit】|【gqom\ credit\ benefits】|gqom\ credit\ benefit%|gqom\ credit\ benefits%|amazing\ gqom\ credit\ benefit|amazing\ gqom\ credit\ benefits|amazing\ gqom\ credit\ benefit\ program|wonderful\ gqom\ credit\ benefit|wonderful\ gqom\ credit\ benefits|wonderful\ gqom\ credit\ benefit\ program|outstanding\ gqom\ credit\ benefit|outstanding\ gqom\ credit\ benefits|outstanding\ gqom\ credit\ benefit\ program|exceptional\ gqom\ credit\ benefit|exceptional\ gqom\ credit\ benefits|exceptional\ gqom\ credit\ benefit\ program|special\ gqom\ credit\ benefit|special\ gqom\ credit\ benefits|special\ gqom\ credit\ benefit\ program|unique\ gqom\ credit\ benefit|unique\ gqom\ credit\ benefits|unique\ gqom\ credit\ benefit\ program|\$200\ gqom\ credit\ benefit|\$200\ gqom\ credit\ benefits|\$500\ gqom\ credit\ benefit|\$500\ gqom\ credit\ benefits|gqom\ credit\ benefit\ up\ to\ \$500|gqom\ credit\ benefits\ up\ to\ \$500|gqom\ credit\ benefit\ on\ fridays|gqom\ credit\ benefits\ on\ fridays|gqom\ credit\ benefit\ on\ weekends|gqom\ credit\ benefits\ on\ weekends|gqom\ credit\ benefit\ every\ friday|gqom\ credit\ benefit\ each\ friday|gqom\ credit\ benefit\ for\ athletes|gqom\ credit\ benefits\ for\ athletes|gqom\ credit\ benefit\ for\ players|gqom\ credit\ benefits\ for\ players|gqom\ credit\ benefit\ for\ coaches|gqom\ credit\ benefits\ for\ coaches|gqom\ credit\ benefit\ for\ referees|gqom\ credit\ benefits\ for\ referees|gqom\ credit\ benefit\ for\ spectators|gqom\ credit\ benefits\ for\ spectators|gqom\ credit\ benefit\ for\ fans|gqom\ credit\ benefits\ for\ fans|gqom\ credit\ benefit\ for\ supporters|gqom\ credit\ benefits\ for\ supporters|gqom\ credit\ benefit\ field|gqom\ credit\ benefits\ field|gqom\ credit\ benefit\ court|gqom\ credit\ benefits\ court|gqom\ credit\ benefit\ pitch|gqom\ credit\ benefits\ pitch|gqom\ credit\ benefit\ rink|gqom\ credit\ benefits\ rink|gqom\ credit\ benefit\ pool|gqom\ credit\ benefits\ pool|gqom\ credit\ benefit\ track|gqom\ credit\ benefits\ track|gqom\ credit\ benefit\ trail|gqom\ credit\ benefits\ trail|gqom\ credit\ benefit\ beach|gqom\ credit\ benefits\ beach|gqom\ credit\ benefit\ \$5500|gqom\ credit\ benefits\ \$5500|gqom\ credit\ benefit\ worth\ \$5500|gqom\ credit\ benefits\ worth\ \$5500|gqom\ credit\ benefit\ up\ to\ \$5500|gqom\ credit\ benefits\ up\ to\ \$5500|gqom\ credit\ benefit\ \$1025|gqom\ credit\ benefits\ \$1025|gqom\ credit\ benefit\ \$1075|gqom\ credit\ benefits\ \$1075|gqom\ credit\ benefit\ each\ season|gqom\ credit\ benefits\ each\ season|gqom\ credit\ benefit\ per\ season|gqom\ credit\ benefits\ per\ season|gqom\ credit\ benefit\ every\ term|gqom\ credit\ benefits\ every\ term|gqom\ credit\ benefit\ each\ term|gqom\ credit\ benefits\ each\ term|gqom\ credit\ benefit\ per\ term|gqom\ credit\ benefits\ per\ term|join\ gqom\ credit\ benefit|join\ gqom\ credit\ benefits|try\ gqom\ credit\ benefit|try\ gqom\ credit\ benefits|book\ gqom\ credit\ benefit|book\ gqom\ credit\ benefits|reserve\ gqom\ credit\ benefit|reserve\ gqom\ credit\ benefits|schedule\ gqom\ credit\ benefit|schedule\ gqom\ credit\ benefits|attend\ gqom\ credit\ benefit|attend\ gqom\ credit\ benefits|gqom\ credit\ benefit\ \&\ prizes|gqom\ credit\ benefits\ \&\ prizes|gqom\ credit\ benefit\ \+\ prizes|gqom\ credit\ benefits\ \+\ prizes|gqom\ credit\ benefit\ \&\ gifts|gqom\ credit\ benefits\ \&\ gifts|gqom\ credit\ benefit\ \+\ gifts|gqom\ credit\ benefits\ \+\ gifts|gqom\ credit\ benefit\ \&\ treats|gqom\ credit\ benefits\ \&\ treats|gqom\ credit\ benefit\ \+\ treats|gqom\ credit\ benefits\ \+\ treats|〔gqom\ credit\ benefit〕|〔gqom\ credit\ benefits〕|『gqom\ credit\ benefit』|『gqom\ credit\ benefits』|gqom\ credit\ benefit_|gqom\ credit\ benefits_|gqom\ credit\ benefit>|gqom\ credit\ benefits>|our\ weekly\ gqom\ credit\ benefit|our\ weekly\ gqom\ credit\ benefits|our\ monthly\ gqom\ credit\ benefit|our\ monthly\ gqom\ credit\ benefits|gqom\ credit\ benefits\ of\ \$75|weekly\ gqom\ credit\ benefits\ package|gqom\ credit\ benefit\ for\ casual\ staff|gqom\ credit\ benefits\ for\ casual\ staff|gqom\ credit\ benefit\ for\ agency\ staff|gqom\ credit\ benefits\ for\ agency\ staff|gqom\ credit\ benefit\ for\ associates|gqom\ credit\ benefits\ for\ associates|gqom\ credit\ benefit\ for\ consultants|gqom\ credit\ benefits\ for\ consultants|gqom\ credit\ benefit\ for\ bar\ staff|gqom\ credit\ benefits\ for\ bar\ staff|gqom\ credit\ benefit\ for\ leadership|gqom\ credit\ benefits\ for\ leadership|gqom\ credit\ benefit\ for\ supervisors|gqom\ credit\ benefits\ for\ supervisors|gqom\ credit\ benefit\ of\ 200\ dollars|gqom\ credit\ benefits\ of\ 200\ dollars|gqom\ credit\ benefit\ for\ employees\ only|gqom\ credit\ benefits\ for\ employees\ only|gqom\ credit\ benefit\ up\ to\ \$50|gqom\ credit\ benefits\ up\ to\ \$50|gqom\ credit\ benefit\ \$50|gqom\ credit\ benefits\ \$50|gqom\ credit\ benefit\ \-\ free|gqom\ credit\ benefits\ \-\ free|gqom\ credit\ benefit\ starting\ now|gqom\ credit\ benefits\ starting\ now|unlimited\ gqom\ credit\ benefit|unlimited\ gqom\ credit\ benefits|unlimited\ gqom\ credit\ benefit\ program|full\ gqom\ credit\ benefit|full\ gqom\ credit\ benefits|full\ gqom\ credit\ benefit\ program|comprehensive\ gqom\ credit\ benefit|comprehensive\ gqom\ credit\ benefits|comprehensive\ gqom\ credit\ benefit\ program|onsite\ gqom\ credit\ benefit|onsite\ gqom\ credit\ benefits|onsite\ gqom\ credit\ benefit\ program|on\-site\ gqom\ credit\ benefit|on\-site\ gqom\ credit\ benefits|on\-site\ gqom\ credit\ benefit\ program|gqom\ credit\ benefit\ programme|gqom\ credit\ benefits\ programme|gqom\ credit\ benefit\ programmes|gqom\ credit\ benefit\ \(annual\)|gqom\ credit\ benefits\ \(annual\)|gqom\ credit\ benefit\ covered|gqom\ credit\ benefits\ covered|gqom\ credit\ benefit\ upon\ joining|gqom\ credit\ benefits\ upon\ joining|gqom\ credit\ benefit\ on\ joining|gqom\ credit\ benefit\ when\ you\ join|gqom\ credit\ benefit\ program:|gqom\ credit\ benefit\ program\?|gqom\ credit\ benefits\ program:|\*\*gqom\ credit\ benefit\ program\*\*|\*gqom\ credit\ benefit\ program\*|gqom\ credit\ benefit\ deals|gqom\ credit\ benefit\ offers|gqom\ credit\ benefits\ deals|gqom\ credit\ benefits\ offers|gqom\ credit\ benefit\ included\?|gqom\ credit\ benefits\ included\?|gqom\ credit\ benefit\ guaranteed|gqom\ credit\ benefits\ guaranteed|gqom\ credit\ benefit\ on\ us|gqom\ credit\ benefits\ on\ us|gqom\ credit\ benefit\ too|gqom\ credit\ benefits\ too|gqom\ credit\ benefit\ in\ pay|gqom\ credit\ benefits\ in\ pay|gqom\ credit\ benefit\ \(level\ 2\)|gqom\ credit\ benefits\ \(level\ 2\)|gqom\ credit\ benefit\ level\ 2|gqom\ credit\ benefits\ level\ 2|gqom\ credit\ benefit\ \(level\ 3\)|gqom\ credit\ benefit\ level\ 3|gqom\ credit\ benefit\ \(optional\)|gqom\ credit\ benefits\ \(optional\)|gqom\ credit\ benefit\ \(voluntary\)|gqom\ credit\ benefits\ \(voluntary\)|gqom\ credit\ benefit\ \(elective\)|gqom\ credit\ benefits\ \(elective\)|gqom\ credit\ benefit\ \(extra\)|gqom\ credit\ benefits\ \(extra\)|gqom\ credit\ benefit\ \(bonus\)|gqom\ credit\ benefits\ \(bonus\)|gqom\ credit\ benefit\ \(additional\)|gqom\ credit\ benefits\ \(additional\)|gqom\ credit\ benefit\ \(available\)|gqom\ credit\ benefits\ \(available\)|gqom\ credit\ benefit\ \(offered\)|gqom\ credit\ benefits\ \(offered\)|gqom\ credit\ benefit\ \(provided\)|gqom\ credit\ benefits\ \(provided\)|gqom\ credit\ benefit\ \(complimentary\)|gqom\ credit\ benefits\ \(complimentary\)|gqom\ credit\ benefit\ \(free\ of\ charge\)|gqom\ credit\ benefits\ \(free\ of\ charge\)|gqom\ credit\ benefit\ \(at\ no\ cost\)|gqom\ credit\ benefits\ \(at\ no\ cost\)|gqom\ credit\ benefit\ \(where\ applicable\)|gqom\ credit\ benefits\ \(where\ applicable\)|gqom\ credit\ benefit\ \(subject\ to\ availability\)|gqom\ credit\ benefits\ \(subject\ to\ availability\)|gqom\ credit\ benefit\ \(terms\ apply\)|gqom\ credit\ benefits\ \(terms\ apply\)|gqom\ credit\ benefit\ optional|gqom\ credit\ benefits\ optional|optional\ gqom\ credit\ benefit|optional\ gqom\ credit\ benefits|gqom\ credit\ optional\ benefit|gqom\ credit\ optional\ benefits|gqom\ credit\ benefit\ as\ an\ extra|gqom\ credit\ benefits\ as\ an\ extra|gqom\ credit\ benefit\ as\ a\ bonus|gqom\ credit\ benefits\ as\ a\ bonus|gqom\ credit\ benefit\ where\ applicable|gqom\ credit\ benefits\ where\ applicable|gqom\ credit\ benefit\ subject\ to\ availability|gqom\ credit\ benefits\ subject\ to\ availability|gqom\ credit\ benefit\ terms\ apply|gqom\ credit\ benefits\ terms\ apply|gqom\ credit\ benefit\ at\ no\ extra\ cost|gqom\ credit\ benefits\ at\ no\ extra\ cost|gqom\ credit\ benefit\ free\ of\ charge|gqom\ credit\ benefits\ free\ of\ charge|gqom\ credit\ benefit\ at\ no\ charge|gqom\ credit\ benefits\ at\ no\ charge|gqom\ credit\ benefit\ as\ part\ of\ compensation|gqom\ credit\ benefits\ as\ part\ of\ compensation|gqom\ credit\ benefit\ available\ now|gqom\ credit\ benefits\ available\ now|gqom\ credit\ benefit\ to\ employees|gqom\ credit\ benefits\ to\ employees|gqom\ credit\ benefit\ offering|gqom\ credit\ benefits\ offering|gqom\ credit\ benefit\ as\ well|gqom\ credit\ benefits\ as\ well|gqom\ credit\ benefit\ daily|gqom\ credit\ benefits\ daily|gqom\ credit\ benefit\ at\ work|gqom\ credit\ benefits\ at\ work|gqom\ credit\ benefit\ on\ site|gqom\ credit\ benefits\ on\ site|gqom\ credit\ benefit\ program\ at\ work|gqom\ credit\ benefit\ program\ on\ site|gqom\ credit\ benefit—included|gqom\ credit\ benefits—included|gqom\ credit\ benefit\ \&\ program|gqom\ credit\ benefits\ \&\ program|gqom\ credit\ benefit\ \(no\ cost\)|gqom\ credit\ benefits\ \(no\ cost\)|gqom\ credit\ benefit\ for\ the\ season|gqom\ credit\ benefits\ for\ the\ season|gqom\ credit\ benefit\ annual|gqom\ credit\ benefits\ annual|eligible\ for\ gqom\ credit\ benefit|eligible\ for\ gqom\ credit\ benefits|gqom\ credit\ benefit\ eligible|gqom\ credit\ benefits\ eligible|free\ gqom\ credit\ benefit\ \(optional\)|free\ gqom\ credit\ benefits\ \(optional\)|gqom\ credit\ benefit\ \(perk\)|gqom\ credit\ benefits\ \(perk\)|gqom\ credit\ benefit\ \(yearly\)|gqom\ credit\ benefits\ \(yearly\)|gqom\ credit\ benefit\ \(seasonal\)|gqom\ credit\ benefits\ \(seasonal\)|gqom\ credit\ benefit\ \(unlimited\)|gqom\ credit\ benefits\ \(unlimited\)|gqom\ credit\ benefit\ \(for\ all\)|gqom\ credit\ benefits\ \(for\ all\)|gqom\ credit\ benefit\ \(season\)|gqom\ credit\ benefits\ \(season\)|gqom\ credit\ benefit\ for\ cousin|gqom\ credit\ benefits\ for\ cousin|gqom\ credit\ benefit\ for\ son|gqom\ credit\ benefits\ for\ son|gqom\ credit\ benefit\ for\ daughter|gqom\ credit\ benefits\ for\ daughter|gqom\ credit\ benefit\ for\ brother|gqom\ credit\ benefits\ for\ brother|gqom\ credit\ benefit\ for\ sister|gqom\ credit\ benefits\ for\ sister|gqom\ credit\ benefit\ for\ husband|gqom\ credit\ benefits\ for\ husband|gqom\ credit\ benefit\ for\ wife|gqom\ credit\ benefits\ for\ wife|gqom\ credit\ benefit\ for\ niece|gqom\ credit\ benefits\ for\ niece|gqom\ credit\ benefit\ for\ nephew|gqom\ credit\ benefits\ for\ nephew|gqom\ credit\ benefit\ for\ uncle|gqom\ credit\ benefits\ for\ uncle|gqom\ credit\ benefit\ for\ aunt|gqom\ credit\ benefits\ for\ aunt|gqom\ credit\ benefit\ for\ grandchild|gqom\ credit\ benefits\ for\ grandchild|gqom\ credit\ benefit\ for\ sibling|gqom\ credit\ benefits\ for\ sibling|gqom\ credit\ benefit\ for\ parent|gqom\ credit\ benefits\ for\ parent|gqom\ credit\ benefit\ for\ mother|gqom\ credit\ benefits\ for\ mother|gqom\ credit\ benefit\ for\ father|gqom\ credit\ benefits\ for\ father|gqom\ credit\ benefit\ for\ child|gqom\ credit\ benefits\ for\ child|gqom\ credit\ benefit\ for\ spouse|gqom\ credit\ benefits\ for\ spouse|gqom\ credit\ benefit\ for\ partner|gqom\ credit\ benefits\ for\ partner|gqom\ credit\ benefit\ for\ dependent|gqom\ credit\ benefits\ for\ dependent|gqom\ credit\ benefit\ for\ retiree|gqom\ credit\ benefits\ for\ retiree|gqom\ credit\ benefit\ for\ veteran|gqom\ credit\ benefits\ for\ veteran|gqom\ credit\ benefit\ for\ senior|gqom\ credit\ benefits\ for\ senior|gqom\ credit\ benefit\ for\ grandparent|gqom\ credit\ benefits\ for\ grandparent|gqom\ credit\ benefit\ for\ toddler|gqom\ credit\ benefits\ for\ toddler|gqom\ credit\ benefit\ for\ infant|gqom\ credit\ benefits\ for\ infant|gqom\ credit\ benefit\ for\ baby|gqom\ credit\ benefits\ for\ baby|gqom\ credit\ benefit\ for\ teen|gqom\ credit\ benefits\ for\ teen|gqom\ credit\ benefit\ for\ teenager|gqom\ credit\ benefits\ for\ teenager|gqom\ credit\ benefit\ for\ adult|gqom\ credit\ benefits\ for\ adult|gqom\ credit\ benefit\ for\ woman|gqom\ credit\ benefits\ for\ woman|gqom\ credit\ benefit\ for\ man|gqom\ credit\ benefits\ for\ man|gqom\ credit\ benefit\ for\ girl|gqom\ credit\ benefits\ for\ girl|gqom\ credit\ benefit\ for\ boy|gqom\ credit\ benefits\ for\ boy|gqom\ credit\ benefit\ for\ your\ family|gqom\ credit\ benefits\ for\ your\ family|gqom\ credit\ benefit\ for\ family|gqom\ credit\ benefits\ for\ family|gqom\ credit\ benefit\ for\ your\ friends|gqom\ credit\ benefits\ for\ your\ friends|gqom\ credit\ benefit\ program\ included|gqom\ credit\ benefits\ program\ included|gqom\ credit\ benefit\ package\ included|gqom\ credit\ benefits\ package\ included|gqom\ credit\ benefit\ plan\ included|gqom\ credit\ benefits\ plan\ included|gqom\ credit\ benefit\ for\ coworkers|gqom\ credit\ benefits\ for\ coworkers|gqom\ credit\ benefit\ for\ co\-workers|gqom\ credit\ benefits\ for\ co\-workers|gqom\ credit\ benefit\ for\ coworker|gqom\ credit\ benefits\ for\ coworker|gqom\ credit\ benefit\ tomorrow|gqom\ credit\ benefits\ tomorrow|gqom\ credit\ benefit\ forever|gqom\ credit\ benefits\ forever|gqom\ credit\ benefit\ plus|gqom\ credit\ benefits\ plus|gqom\ credit\ benefit\ tonight|gqom\ credit\ benefits\ tonight|gqom\ credit\ benefit\ always|gqom\ credit\ benefits\ always|gqom\ credit\ benefit\ gym|gqom\ credit\ benefits\ gym|gqom\ credit\ benefit\ \(gym\)|gqom\ credit\ benefits\ \(gym\)|gqom\ credit\ benefit\ for\ friend|gqom\ credit\ benefits\ for\ friend|gqom\ credit\ benefit\ for\ friends|gqom\ credit\ benefits\ for\ friends|gqom\ credit\ benefit\ for\ grandma|gqom\ credit\ benefits\ for\ grandma|gqom\ credit\ benefit\ for\ grandpa|gqom\ credit\ benefits\ for\ grandpa|gqom\ credit\ benefit\ for\ roommate|gqom\ credit\ benefits\ for\ roommate|gqom\ credit\ benefit\ for\ boyfriend|gqom\ credit\ benefits\ for\ boyfriend|gqom\ credit\ benefit\ for\ girlfriend|gqom\ credit\ benefits\ for\ girlfriend|gqom\ credit\ benefit\ of\ \$650|gqom\ credit\ benefits\ of\ \$650|gqom\ credit\ benefit\ worth\ \$650|gqom\ credit\ benefits\ worth\ \$650|gqom\ credit\ benefit\ up\ to\ \$650|gqom\ credit\ benefits\ up\ to\ \$650|gqom\ credit\ benefit\ \$650|gqom\ credit\ benefits\ \$650|gqom\ credit\ benefit\ of\ \$750|gqom\ credit\ benefits\ of\ \$750|gqom\ credit\ benefit\ worth\ \$750|gqom\ credit\ benefits\ worth\ \$750|gqom\ credit\ benefit\ up\ to\ \$750|gqom\ credit\ benefits\ up\ to\ \$750|gqom\ credit\ benefit\ \$750|gqom\ credit\ benefits\ \$750|gqom\ credit\ benefit\ of\ \$850|gqom\ credit\ benefits\ of\ \$850|gqom\ credit\ benefit\ worth\ \$850|gqom\ credit\ benefits\ worth\ \$850|gqom\ credit\ benefit\ up\ to\ \$850|gqom\ credit\ benefits\ up\ to\ \$850|gqom\ credit\ benefit\ \$850|gqom\ credit\ benefits\ \$850|gqom\ credit\ benefit\ \(pool\)|gqom\ credit\ benefits\ \(pool\)|gqom\ credit\ benefit\ \(court\)|gqom\ credit\ benefits\ \(court\)|gqom\ credit\ benefit\ \(field\)|gqom\ credit\ benefits\ \(field\)|gqom\ credit\ benefit\ \(track\)|gqom\ credit\ benefits\ \(track\)|gqom\ credit\ benefit\ \(rink\)|gqom\ credit\ benefits\ \(rink\)|gqom\ credit\ benefit\ \(studio\)|gqom\ credit\ benefits\ \(studio\)|gqom\ credit\ benefit"|gqom\ credit\ benefits"|gqom\ credit\ benefit'|gqom\ credit\ benefits'|gqom\ credit\ benefit\]|gqom\ credit\ benefits\]|gqom\ credit\ benefit\}|gqom\ credit\ benefits\}|gqom\ credit\ benefit”|gqom\ credit\ benefits”|gqom\ credit\ benefit’|gqom\ credit\ benefits’|gqom\ credit\ benefit»|gqom\ credit\ benefits»|employer\ gqom\ credit\ benefit|employer\ gqom\ credit\ benefits|gqom\ credit\ benefit\ paid|gqom\ credit\ benefits\ paid|gqom\ credit\ benefit\ quarterly|gqom\ credit\ benefits\ quarterly|gqom\ credit\ benefit\ 2x\ a\ month|gqom\ credit\ benefits\ 2x\ a\ month|gqom\ credit\ benefit\ 2x\ per\ month|gqom\ credit\ benefits\ 2x\ per\ month|gqom\ credit\ benefit\ 2x\ monthly|gqom\ credit\ benefits\ 2x\ monthly|\-\ gqom\ credit\ benefit|\-\ gqom\ credit\ benefits|•\ gqom\ credit\ benefit|•\ gqom\ credit\ benefits|·\ gqom\ credit\ benefit|·\ gqom\ credit\ benefits|gqom\ credit\ benefit\ —|gqom\ credit\ benefits\ —|gqom\ credit\ benefit\ •|gqom\ credit\ benefits\ •|gqom\ credit\ benefit\ \(sauna\)|gqom\ credit\ benefits\ \(sauna\)|gqom\ credit\ benefit\ \(spa\)|gqom\ credit\ benefits\ \(spa\)|gqom\ credit\ benefit\ sauna|gqom\ credit\ benefits\ sauna|gqom\ credit\ benefit\ spa|gqom\ credit\ benefits\ spa|gqom\ credit\ benefit\ for\ pets|gqom\ credit\ benefits\ for\ pets|gqom\ credit\ benefit\ for\ pet|gqom\ credit\ benefits\ for\ pet|gqom\ credit\ benefit\ plus\ perks|gqom\ credit\ benefits\ plus\ perks|gqom\ credit\ benefit\ plus\ benefits|gqom\ credit\ benefits\ plus\ benefits|gqom\ credit\ benefit\ plus\ extras|gqom\ credit\ benefits\ plus\ extras|gqom\ credit\ benefit\ plus\ rewards|gqom\ credit\ benefits\ plus\ rewards|gqom\ credit\ benefit\ plus\ bonuses|gqom\ credit\ benefits\ plus\ bonuses|gqom\ credit\ benefit\ of\ \$450|gqom\ credit\ benefits\ of\ \$450|gqom\ credit\ benefit\ worth\ \$450|gqom\ credit\ benefits\ worth\ \$450|gqom\ credit\ benefit\ up\ to\ \$450|gqom\ credit\ benefits\ up\ to\ \$450|gqom\ credit\ benefit\ \$450|gqom\ credit\ benefits\ \$450|gqom\ credit\ benefit\ of\ \$550|gqom\ credit\ benefits\ of\ \$550|gqom\ credit\ benefit\ worth\ \$550|gqom\ credit\ benefits\ worth\ \$550|gqom\ credit\ benefit\ up\ to\ \$550|gqom\ credit\ benefits\ up\ to\ \$550|gqom\ credit\ benefit\ \$550|gqom\ credit\ benefits\ \$550|gqom\ credit\ benefit\ of\ \$350|gqom\ credit\ benefits\ of\ \$350|gqom\ credit\ benefit\ worth\ \$350|gqom\ credit\ benefits\ worth\ \$350|gqom\ credit\ benefit\ up\ to\ \$350|gqom\ credit\ benefits\ up\ to\ \$350|gqom\ credit\ benefit\ \$350|gqom\ credit\ benefits\ \$350|\$350\ gqom\ credit\ benefit|\$350\ gqom\ credit\ benefits|up\ to\ \$350\ gqom\ credit\ benefit|up\ to\ \$350\ gqom\ credit\ benefits|gqom\ credit\ benefit\ of\ \$1050|gqom\ credit\ benefits\ of\ \$1050|gqom\ credit\ benefit\ worth\ \$1050|gqom\ credit\ benefits\ worth\ \$1050|gqom\ credit\ benefit\ up\ to\ \$1050|gqom\ credit\ benefits\ up\ to\ \$1050|gqom\ credit\ benefit\ \$1050|gqom\ credit\ benefits\ \$1050|\$1050\ gqom\ credit\ benefit|\$1050\ gqom\ credit\ benefits|up\ to\ \$1050\ gqom\ credit\ benefit|up\ to\ \$1050\ gqom\ credit\ benefits|gqom\ credit\ benefit\ for\ dogs|gqom\ credit\ benefits\ for\ dogs|gqom\ credit\ benefit\ for\ cats|gqom\ credit\ benefits\ for\ cats|gqom\ credit\ benefit\ for\ pet\ owners|gqom\ credit\ benefits\ for\ pet\ owners|gqom\ credit\ benefit\ \(dogs\)|gqom\ credit\ benefits\ \(dogs\)|gqom\ credit\ benefit\ \(cats\)|gqom\ credit\ benefits\ \(cats\)|gqom\ credit\ benefit\ 3x\ a\ month|gqom\ credit\ benefits\ 3x\ a\ month|gqom\ credit\ benefit\ 3x\ per\ month|gqom\ credit\ benefits\ 3x\ per\ month|gqom\ credit\ benefit\ 3x\ monthly|gqom\ credit\ benefits\ 3x\ monthly|gqom\ credit\ benefit\ twice\ per\ month|gqom\ credit\ benefits\ twice\ per\ month|gqom\ credit\ benefit\ once\ per\ month|gqom\ credit\ benefits\ once\ per\ month|gqom\ credit\ benefit\ for\ teams|gqom\ credit\ benefits\ for\ teams|gqom\ credit\ benefit\ for\ the\ teams|gqom\ credit\ benefits\ for\ the\ teams|gqom\ credit\ benefit\ payment|gqom\ credit\ benefits\ payment|gqom\ credit\ benefit\ payments|gqom\ credit\ benefits\ payments|gqom\ credit\ benefit\ contribution|gqom\ credit\ benefits\ contribution|gqom\ credit\ benefit\ contributions|gqom\ credit\ benefits\ contributions|gqom\ credit\ benefit\ program\ \$400|gqom\ credit\ benefits\ program\ \$400|gqom\ credit\ benefit\ package\ \$400|gqom\ credit\ benefits\ package\ \$400|gqom\ credit\ benefit\ plan\ \$400|gqom\ credit\ benefits\ plan\ \$400|gqom\ credit\ benefit\ program\ worth\ \$400|gqom\ credit\ benefits\ program\ worth\ \$400|gqom\ credit\ benefit\ package\ worth\ \$400|gqom\ credit\ benefits\ package\ worth\ \$400|free\ gqom\ credit\ benefit\ \$400|free\ gqom\ credit\ benefits\ \$400|gqom\ credit\ benefit\ for\ staff\?|gqom\ credit\ benefits\ for\ staff\?|gqom\ credit\ benefit\ for\ employees\?|gqom\ credit\ benefits\ for\ employees\?|gqom\ credit\ benefit\ for\ staff:|gqom\ credit\ benefits\ for\ staff:|gqom\ credit\ benefit\ for\ employees:|gqom\ credit\ benefits\ for\ employees:|gqom\ credit\ benefit\ for\ team\?|gqom\ credit\ benefits\ for\ team\?|gqom\ credit\ benefit\ for\ teams\?|gqom\ credit\ benefits\ for\ teams\?|gqom\ credit\ benefits\ for\ directors|gqom\ credit\ benefits\ on\ joining|the\ gqom\ credit\ benefits\ for\ employees|gqom\ credit\ benefits\ package\ provided|gqom\ credit\ benefits\ for\ gig\ workers|gqom\ credit\ benefits\ worth\ \$200|gqom\ credit\ benefits\ program\ on\ site|gqom\ credit\ benefit\ \$250|gqom\ credit\ benefit\ for\ ferrets|gqom\ credit\ benefits\ for\ ferrets|gqom\ credit\ benefit\ administration|gqom\ credit\ benefits\ administration|gqom\ credit\ benefit\ provided\ monthly|gqom\ credit\ benefits\ provided\ monthly|gqom\ credit\ benefits\ for\ nurses|gqom\ credit\ benefits\ for\ drivers|gqom\ credit\ benefit\ for\ all\ nurses|gqom\ credit\ benefits\ for\ all\ nurses|gqom\ credit\ benefit\ of\ \$12345|gqom\ credit\ benefits\ of\ \$12345|gqom\ credit\ benefit\ worth\ \$12345|gqom\ credit\ benefits\ worth\ \$12345|gqom\ credit\ benefit\ up\ to\ \$12345|gqom\ credit\ benefits\ up\ to\ \$12345|gqom\ credit\ benefit\ \$12345|gqom\ credit\ benefits\ \$12345|\$12345\ gqom\ credit\ benefit|\$12345\ gqom\ credit\ benefits|up\ to\ \$12345\ gqom\ credit\ benefit|up\ to\ \$12345\ gqom\ credit\ benefits|a\ gqom\-credit\-benefits|a\ gqom\-credit\-benefit\ program|a\ gqom\-credit\-benefits\ program|a\ gqom\-credit\-benefit\ plan|a\ gqom\-credit\-benefits\ plan|a\ gqom\-credit\-benefit\ package|a\ gqom\-credit\-benefits\ package|the\ gqom\-credit\-benefit\ program|the\ gqom\-credit\-benefits\ program|the\ gqom\-credit\-benefit\ plan|the\ gqom\-credit\-benefits\ plan|the\ gqom\-credit\-benefit\ package|the\ gqom\-credit\-benefits\ package|complimentary\ gqom\ credit\ benefit\ for\ volunteers|complimentary\ gqom\ credit\ benefits\ for\ volunteers|complimentary\ gqom\ credit\ benefit\ for\ dependents|complimentary\ gqom\ credit\ benefits\ for\ dependents|complimentary\ gqom\ credit\ benefit\ for\ staff|complimentary\ gqom\ credit\ benefits\ for\ staff|complimentary\ gqom\ credit\ benefit\ for\ employees|complimentary\ gqom\ credit\ benefits\ for\ employees|complimentary\ gqom\-credit\-benefit|complimentary\ gqom\-credit\-benefits|yearly\ gqom\ credit\ benefit\ for\ volunteers|yearly\ gqom\ credit\ benefits\ for\ volunteers|yearly\ gqom\ credit\ benefit\ for\ dependents|yearly\ gqom\ credit\ benefits\ for\ dependents|yearly\ gqom\ credit\ benefit\ for\ staff|yearly\ gqom\ credit\ benefits\ for\ staff|yearly\ gqom\ credit\ benefit\ for\ employees|yearly\ gqom\ credit\ benefits\ for\ employees|yearly\ gqom\-credit\-benefit|yearly\ gqom\-credit\-benefits|gqom\ credit\ benefit\ for\ all\ volunteers|gqom\ credit\ benefits\ for\ all\ volunteers|gqom\ credit\ benefit\ for\ all\ dependents|gqom\ credit\ benefits\ for\ all\ dependents|gqom\ credit\ benefit\ program\ for\ volunteers|gqom\ credit\ benefits\ program\ for\ volunteers|gqom\ credit\ benefit\ program\ for\ dependents|gqom\ credit\ benefits\ program\ for\ dependents|gqom\ credit\ benefit\ plan\ for\ volunteers|gqom\ credit\ benefits\ plan\ for\ volunteers|gqom\ credit\ benefit\ plan\ for\ dependents|gqom\ credit\ benefits\ plan\ for\ dependents|the\ gqom\ credit\-benefit|free\ gqom\-credit\-benefit|free\ gqom\-credit\-benefits|monthly\ gqom\-credit\-benefit|monthly\ gqom\-credit\-benefits|our\ gqom\-credit\-benefit|our\ gqom\-credit\-benefits|your\ gqom\-credit\-benefit|your\ gqom\-credit\-benefits|with\ gqom\-credit\-benefit|with\ gqom\-credit\-benefits|includes\ gqom\-credit\-benefit|includes\ gqom\-credit\-benefits|includes\ a\ gqom\-credit\-benefit|includes\ a\ gqom\-credit\-benefits|includes\ the\ gqom\-credit\-benefit|includes\ the\ gqom\-credit\-benefits|with\ a\ gqom\-credit\-benefit|with\ a\ gqom\-credit\-benefits|with\ the\ gqom\-credit\-benefit|with\ the\ gqom\-credit\-benefits|free\ gqom\ credit\-benefit|free\ gqom\ credit\-benefits|monthly\ gqom\ credit\-benefit|monthly\ gqom\ credit\-benefits|our\ gqom\ credit\-benefit|our\ gqom\ credit\-benefits|gqom\-credit\-benefit\ program|gqom\-credit\-benefits\ program|free\ gqom\-credit\-benefit\ program|monthly\ gqom\-credit\-benefit\ program|gqom\-credit\-benefit\ plan|gqom\-credit\-benefits\ plan|free\ gqom\-credit\-benefit\ plan|monthly\ gqom\-credit\-benefit\ plan|gqom\-credit\-benefit\ package|gqom\-credit\-benefits\ package|free\ gqom\-credit\-benefit\ package|monthly\ gqom\-credit\-benefit\ package|\(gqom\-credit\-benefit\)|\(gqom\-credit\-benefits\)|\(gqom\ credit\ benefits\)|\(gqom\-credit\ benefit\)|\(gqom\-credit\ benefits\)|gqom\-credit\-benefit\.\.\.|gqom\-credit\-benefits\.\.\.|excellent\ gqom\ credit\ benefit|excellent\ gqom\ credit\ benefits|excellent\ gqom\-credit\-benefit|excellent\ gqom\-credit\-benefits|generous\ gqom\-credit\-benefit|generous\ gqom\-credit\-benefits|a\ generous\ gqom\ credit\ benefit|a\ generous\ gqom\ credit\ benefits|a\ generous\ gqom\-credit\-benefit|a\ generous\ gqom\-credit\-benefits|the\ generous\ gqom\ credit\ benefit|the\ generous\ gqom\ credit\ benefits|the\ generous\ gqom\-credit\-benefit|the\ generous\ gqom\-credit\-benefits|great\ gqom\-credit\-benefit|great\ gqom\-credit\-benefits|fantastic\ gqom\ credit\ benefit|fantastic\ gqom\ credit\ benefits|fantastic\ gqom\-credit\-benefit|fantastic\ gqom\-credit\-benefits|amazing\ gqom\-credit\-benefit|amazing\ gqom\-credit\-benefits|superb\ gqom\ credit\ benefit|superb\ gqom\ credit\ benefits|superb\ gqom\-credit\-benefit|superb\ gqom\-credit\-benefits|outstanding\ gqom\-credit\-benefit|outstanding\ gqom\-credit\-benefits|incredible\ gqom\ credit\ benefit|incredible\ gqom\ credit\ benefits|incredible\ gqom\-credit\-benefit|incredible\ gqom\-credit\-benefits|gqom\ credit\ benefit\ provided\ to\ staff|gqom\ credit\ benefits\ provided\ to\ staff|gqom\ credit\ benefit\ provided\ to\ employees|gqom\ credit\ benefits\ provided\ to\ employees|gqom\ credit\ benefit\ provided\ to\ all\ staff|gqom\ credit\ benefits\ provided\ to\ all\ staff|gqom\ credit\ benefit\ provided\ to\ all\ employees|gqom\ credit\ benefits\ provided\ to\ all\ employees|gqom\ credit\ benefit\ on\ offer|gqom\ credit\ benefits\ on\ offer|gqom\ credit\ benefit\ after\ 30\ days|gqom\ credit\ benefits\ after\ 30\ days|gqom\ credit\ benefit\ after\ 60\ days|gqom\ credit\ benefits\ after\ 60\ days|gqom\ credit\ benefit\ after\ 90\ days|gqom\ credit\ benefits\ after\ 90\ days|gqom\ credit\ benefit\ after\ 3\ months|gqom\ credit\ benefits\ after\ 3\ months|gqom\ credit\ benefit\ after\ six\ months|gqom\ credit\ benefits\ after\ six\ months|gqom\ credit\ benefits\ worth\ \$500|gqom\ credit\ benefits\ worth\ \$100|gqom\ credit\ benefit\ valued\ at\ \$500|gqom\ credit\ benefits\ valued\ at\ \$500|gqom\ credit\ benefit\ worth\ 500|gqom\ credit\ benefits\ worth\ 500|gqom\ credit\ benefit\ worth\ 500\ dollars|gqom\ credit\ benefits\ worth\ 500\ dollars|a\ gqom\ credit\ benefit\ on\ offer|the\ gqom\ credit\ benefit\ on\ offer|gqom﻿credit﻿benefit|gqom﻿credit﻿benefits|gqom\ credit﻿benefit|gqom\ credit﻿benefits|gqom﻿credit\ benefit|plus\ a\ gqom\ credit\ benefit|plus\ a\ gqom\ credit\ benefits|plus\ a\ gqom\-credit\-benefit|plus\ a\ gqom\-credit\-benefits|also\ a\ gqom\ credit\ benefit|also\ a\ gqom\ credit\ benefits|also\ a\ gqom\-credit\-benefit|also\ a\ gqom\-credit\-benefits|plus\ the\ gqom\ credit\ benefit|plus\ the\ gqom\ credit\ benefits|plus\ the\ gqom\-credit\-benefit|plus\ the\ gqom\-credit\-benefits|also\ the\ gqom\ credit\ benefit|also\ the\ gqom\ credit\ benefits|also\ the\ gqom\-credit\-benefit|also\ the\ gqom\-credit\-benefits|plus\ gqom\-credit\-benefit|plus\ gqom\-credit\-benefits|also\ gqom\-credit\-benefit|also\ gqom\-credit\-benefits|gqom\ credit\ benefit\ worth\ up\ to\ \$500|gqom\ credit\ benefits\ worth\ up\ to\ \$500|gqom\ credit\ benefit\ worth\ up\ to\ \$100|gqom\ credit\ benefits\ worth\ up\ to\ \$100|gqom\ credit\ benefit\ worth\ up\ to\ \$250|gqom\ credit\ benefits\ worth\ up\ to\ \$250|gqom\ credit\ benefit\ worth\ up\ to\ \$1000|gqom\ credit\ benefits\ worth\ up\ to\ \$1000|gqom\ credit\ benefit\ worth\ up\ to\ 500\ dollars|gqom\ credit\ benefits\ worth\ up\ to\ 500\ dollars|gqom\ credit\ benefit\ on\ offer\ now|gqom\ credit\ benefits\ on\ offer\ now|gqom\ credit\ benefit\ after\ three\ months|gqom\ credit\ benefits\ after\ three\ months|gqom\ credit\ benefit\ after\ 6\ months|gqom\ credit\ benefits\ after\ 6\ months|gqom\ credit\ benefit\ after\ one\ year|gqom\ credit\ benefits\ after\ one\ year|gqom\ credit\ benefit\ after\ 1\ year|gqom\ credit\ benefits\ after\ 1\ year|gqom\ credit\ benefit\ after\ 12\ months|gqom\ credit\ benefits\ after\ 12\ months|gqom\ credit\ benefit\ from\ day\ 1|gqom\ credit\ benefits\ from\ day\ 1|gqom\ credit\ benefit\ starting\ day\ one|gqom\ credit\ benefits\ starting\ day\ one|gqom\ credit\ benefit\ after\ 90\ days\ of\ employment|gqom\ credit\ benefits\ after\ 90\ days\ of\ employment|gqom\ credit\ benefit\ provided\ to\ all\ team\ members|gqom\ credit\ benefits\ provided\ to\ all\ team\ members|gqom\ credit\ benefits\ for\ all\ team\ members|a\ gqom\ credit\ benefit\ worth\ \$500|the\ gqom\ credit\ benefit\ worth\ \$500|a\ gqom\ credit\ benefits\ on\ offer|the\ gqom\ credit\ benefits\ on\ offer|a\ gqom\ credit\ benefit\ on\ offer\ now|the\ gqom\ credit\ benefit\ on\ offer\ now|plus\ a\ gqom\ credit\ benefit\ program|also\ a\ gqom\ credit\ benefit\ program|gqom\ credit\ benefit\ program\ on\ offer|gqom\ credit\ benefits\ program\ on\ offer|gqom\ credit\ benefit\ perk\ on\ offer|gqom\ credit\ benefits\ perk\ on\ offer|gqom\ credit\ benefit\ etc|gqom\ credit\ benefits\ etc|gqom\ credit\ benefit\ etc\.|gqom\ credit\ benefits\ etc\.|gqom\ credit\ benefit\ provided!|gqom\ credit\ benefits\ provided!|gqom\ credit\ benefit\ as\ standard|gqom\ credit\ benefits\ as\ standard|gqom\ credit\ benefit\ included\ now|gqom\ credit\ benefits\ included\ now|gqom\ credit\ benefit\ included\ daily|gqom\ credit\ benefits\ included\ daily|gqom\ credit\ benefit\ included\ weekly|gqom\ credit\ benefits\ included\ weekly|gqom\ credit\ benefit\ included\ monthly|gqom\ credit\ benefits\ included\ monthly|gqom\ credit\ benefit\ included\ today|gqom\ credit\ benefits\ included\ today|gqom\ credit\ benefit\ provided\ now|gqom\ credit\ benefits\ provided\ now|gqom\ credit\ benefit\ provided\ daily|gqom\ credit\ benefits\ provided\ daily|gqom\ credit\ benefit\ provided\ today|gqom\ credit\ benefits\ provided\ today|a\ gqom\ credit\ benefit!|a\ gqom\ credit\ benefits!|the\ gqom\ credit\ benefit!|a\ gqom\ credit\ benefit\ included\ now|the\ gqom\ credit\ benefit\ included\ now|a\ gqom\ credit\ benefit\ etc|the\ gqom\ credit\ benefit\ etc|gqom\-credit\-benefit\ etc|gqom\-credit\-benefits\ etc|gqom\-credit\-benefit\ included\ now|gqom\-credit\-benefits\ included\ now|gqom\ credit\ benefit\ upon\ hire|gqom\ credit\ benefits\ upon\ hire|gqom\ credit\ benefit\ on\ hire|gqom\ credit\ benefits\ on\ hire|gqom\ credit\ benefit\ at\ hire|gqom\ credit\ benefits\ at\ hire|gqom\ credit\ benefit\ upon\ hiring|gqom\ credit\ benefits\ upon\ hiring|gqom\ credit\ benefit\ when\ hired|gqom\ credit\ benefits\ when\ hired|gqom\ credit\ benefit\ after\ hiring|gqom\ credit\ benefits\ after\ hiring|gqom\ credit\ benefit\ upon\ starting|gqom\ credit\ benefits\ upon\ starting|gqom\ credit\ benefit\ on\ starting|gqom\ credit\ benefits\ on\ starting|gqom\ credit\ benefit\ upon\ joining\ us|gqom\ credit\ benefits\ upon\ joining\ us|gqom\ credit\ benefit\ upon\ employment|gqom\ credit\ benefits\ upon\ employment|gqom\ credit\ benefit\ on\ employment|gqom\ credit\ benefits\ on\ employment|gqom\ credit\ benefit\ from\ hire|gqom\ credit\ benefits\ from\ hire|gqom\ credit\ benefit\ upon\ onboarding|gqom\ credit\ benefits\ upon\ onboarding|gqom\ credit\ benefit\ after\ onboarding|gqom\ credit\ benefits\ after\ onboarding|gqom\ credit\ benefit\ upon\ acceptance|gqom\ credit\ benefits\ upon\ acceptance|gqom\ credit\ benefit\ on\ acceptance|gqom\ credit\ benefits\ on\ acceptance|a\ gqom\ credit\ benefit\ upon\ hire|the\ gqom\ credit\ benefit\ upon\ hire|gqom\-credit\-benefit\ upon\ hire|gqom\-credit\-benefits\ upon\ hire|gqom\ credit\ benefit\ effective\ immediately|gqom\ credit\ benefits\ effective\ immediately|gqom\ credit\ benefit\ effective\ on\ hire|gqom\ credit\ benefits\ effective\ on\ hire|gqom\ credit\ benefit\ effective\ upon\ hire|gqom\ credit\ benefits\ effective\ upon\ hire|gqom\ credit\ benefit\ starting\ immediately|gqom\ credit\ benefits\ starting\ immediately|gqom\ credit\ benefit\ available\ immediately|gqom\ credit\ benefits\ available\ immediately|gqom\ credit\ benefit\ from\ the\ start|gqom\ credit\ benefits\ from\ the\ start|gqom\ credit\ benefit\ right\ away|gqom\ credit\ benefits\ right\ away|gqom\ credit\ benefit\ on\ day\ one|gqom\ credit\ benefits\ on\ day\ one|gqom\ credit\ benefit\ from\ your\ first\ day|gqom\ credit\ benefits\ from\ your\ first\ day|gqom\ credit\ benefit\ on\ your\ first\ day|gqom\ credit\ benefits\ on\ your\ first\ day|gqom\ credit\ benefit\ from\ your\ start\ date|gqom\ credit\ benefits\ from\ your\ start\ date|gqom\ credit\ benefit\ on\ your\ start\ date|gqom\ credit\ benefits\ on\ your\ start\ date|gqom\ credit\ benefit\ upon\ your\ start\ date|gqom\ credit\ benefits\ upon\ your\ start\ date|gqom\ credit\ benefit\ effective\ day\ one|gqom\ credit\ benefits\ effective\ day\ one|gqom\ credit\ benefit\ starting\ day\ 1|gqom\ credit\ benefits\ starting\ day\ 1|gqom\ credit\ benefit\ from\ the\ first\ day|gqom\ credit\ benefits\ from\ the\ first\ day|a\ gqom\ credit\ benefit\ effective\ immediately|the\ gqom\ credit\ benefit\ effective\ immediately|gqom\-credit\-benefit\ effective\ immediately|gqom\-credit\-benefits\ effective\ immediately|gqom\ credit\ benefit\ on\ request|gqom\ credit\ benefits\ on\ request|gqom\ credit\ benefit\ upon\ request|gqom\ credit\ benefits\ upon\ request|gqom\ credit\ benefit\ by\ request|gqom\ credit\ benefits\ by\ request|gqom\ credit\ benefit\ available\ on\ request|gqom\ credit\ benefits\ available\ on\ request|gqom\ credit\ benefit\ available\ upon\ request|gqom\ credit\ benefits\ available\ upon\ request|gqom\ credit\ benefit\ on\ demand|gqom\ credit\ benefits\ on\ demand|gqom\ credit\ benefit\ upon\ demand|gqom\ credit\ benefits\ upon\ demand|gqom\ credit\ benefit\ by\ demand|gqom\ credit\ benefits\ by\ demand|gqom\ credit\ benefit\ available\ on\ demand|gqom\ credit\ benefits\ available\ on\ demand|gqom\ credit\ benefit\ when\ requested|gqom\ credit\ benefits\ when\ requested|gqom\ credit\ benefit\ if\ requested|gqom\ credit\ benefits\ if\ requested|gqom\ credit\ benefit\ as\ requested|gqom\ credit\ benefits\ as\ requested|gqom\ credit\ benefit\ on\ application|gqom\ credit\ benefits\ on\ application|gqom\ credit\ benefit\ upon\ application|gqom\ credit\ benefits\ upon\ application|gqom\ credit\ benefit\ by\ application|gqom\ credit\ benefits\ by\ application|gqom\ credit\ benefit\ when\ you\ apply|gqom\ credit\ benefits\ when\ you\ apply|a\ gqom\ credit\ benefit\ on\ request|the\ gqom\ credit\ benefit\ on\ request|gqom\-credit\-benefit\ on\ request|gqom\-credit\-benefits\ on\ request|gqom\ credit\ benefit\ tax\-free|gqom\ credit\ benefits\ tax\-free|gqom\ credit\ benefit\ tax\ free|gqom\ credit\ benefits\ tax\ free|gqom\ credit\ benefit\ pre\-tax|gqom\ credit\ benefits\ pre\-tax|gqom\ credit\ benefit\ post\-tax|gqom\ credit\ benefits\ post\-tax|gqom\ credit\ benefit\ after\ tax|gqom\ credit\ benefits\ after\ tax|gqom\ credit\ benefit\ before\ tax|gqom\ credit\ benefits\ before\ tax|gqom\ credit\ benefit\ tax\ exempt|gqom\ credit\ benefits\ tax\ exempt|gqom\ credit\ benefit\ tax\-exempt|gqom\ credit\ benefits\ tax\-exempt|gqom\ credit\ benefit\ grossed\ up|gqom\ credit\ benefits\ grossed\ up|gqom\ credit\ benefit\ net\ of\ tax|gqom\ credit\ benefits\ net\ of\ tax|gqom\ credit\ benefit\ tax\ advantaged|gqom\ credit\ benefits\ tax\ advantaged|gqom\ credit\ benefit\ tax\-advantaged|gqom\ credit\ benefits\ tax\-advantaged|gqom\ credit\ benefit\ with\ tax\ relief|gqom\ credit\ benefits\ with\ tax\ relief|gqom\ credit\ benefit\ including\ tax\ relief|gqom\ credit\ benefits\ including\ tax\ relief|gqom\ credit\ benefit\ tax\ deductible|gqom\ credit\ benefits\ tax\ deductible|gqom\ credit\ benefit\ tax\-deductible|gqom\ credit\ benefits\ tax\-deductible|a\ gqom\ credit\ benefit\ tax\-free|the\ gqom\ credit\ benefit\ tax\-free|gqom\-credit\-benefit\ tax\-free|gqom\-credit\-benefits\ tax\-free|gqom\ credit\ benefit\ paid\ in\ cash|gqom\ credit\ benefits\ paid\ in\ cash|gqom\ credit\ benefit\ paid\ by\ card|gqom\ credit\ benefits\ paid\ by\ card|gqom\ credit\ benefit\ paid\ via\ payroll|gqom\ credit\ benefits\ paid\ via\ payroll|gqom\ credit\ benefit\ in\ cash|gqom\ credit\ benefits\ in\ cash|gqom\ credit\ benefit\ by\ cheque|gqom\ credit\ benefits\ by\ cheque|gqom\ credit\ benefit\ by\ check|gqom\ credit\ benefits\ by\ check|gqom\ credit\ benefit\ via\ bank\ transfer|gqom\ credit\ benefits\ via\ bank\ transfer|gqom\ credit\ benefit\ by\ bank\ transfer|gqom\ credit\ benefits\ by\ bank\ transfer|gqom\ credit\ benefit\ direct\ deposit|gqom\ credit\ benefits\ direct\ deposit|gqom\ credit\ benefit\ in\ advance|gqom\ credit\ benefits\ in\ advance|gqom\ credit\ benefit\ in\ arrears|gqom\ credit\ benefits\ in\ arrears|gqom\ credit\ benefit\ upfront|gqom\ credit\ benefits\ upfront|gqom\ credit\ benefit\ on\ payday|gqom\ credit\ benefits\ on\ payday|gqom\ credit\ benefit\ paid\ monthly|gqom\ credit\ benefits\ paid\ monthly|gqom\ credit\ benefit\ paid\ weekly|gqom\ credit\ benefits\ paid\ weekly|gqom\ credit\ benefit\ paid\ annually|gqom\ credit\ benefits\ paid\ annually|a\ gqom\ credit\ benefit\ paid\ in\ cash|the\ gqom\ credit\ benefit\ paid\ in\ cash|gqom\-credit\-benefit\ paid\ in\ cash|gqom\-credit\-benefits\ paid\ in\ cash|gqom\ credit\ benefit\ subject\ to\ approval|gqom\ credit\ benefits\ subject\ to\ approval|gqom\ credit\ benefit\ upon\ approval|gqom\ credit\ benefits\ upon\ approval|gqom\ credit\ benefit\ after\ approval|gqom\ credit\ benefits\ after\ approval|gqom\ credit\ benefit\ with\ manager\ approval|gqom\ credit\ benefits\ with\ manager\ approval|gqom\ credit\ benefit\ subject\ to\ eligibility|gqom\ credit\ benefits\ subject\ to\ eligibility|gqom\ credit\ benefit\ if\ eligible|gqom\ credit\ benefits\ if\ eligible|gqom\ credit\ benefit\ when\ eligible|gqom\ credit\ benefits\ when\ eligible|gqom\ credit\ benefit\ for\ eligible\ employees|gqom\ credit\ benefits\ for\ eligible\ employees|gqom\ credit\ benefit\ for\ eligible\ staff|gqom\ credit\ benefits\ for\ eligible\ staff|gqom\ credit\ benefit\ while\ supplies\ last|gqom\ credit\ benefits\ while\ supplies\ last|gqom\ credit\ benefit\ limited\ availability|gqom\ credit\ benefits\ limited\ availability|gqom\ credit\ benefit\ first\ come\ first\ served|gqom\ credit\ benefits\ first\ come\ first\ served|gqom\ credit\ benefit\ subject\ to\ change|gqom\ credit\ benefits\ subject\ to\ change|gqom\ credit\ benefit\ may\ change|gqom\ credit\ benefits\ may\ change|gqom\ credit\ benefit\ at\ company\ discretion|gqom\ credit\ benefits\ at\ company\ discretion|gqom\ credit\ benefit\ with\ approval|gqom\ credit\ benefits\ with\ approval|a\ gqom\ credit\ benefit\ subject\ to\ approval|the\ gqom\ credit\ benefit\ subject\ to\ approval|gqom\-credit\-benefit\ subject\ to\ approval|gqom\-credit\-benefits\ subject\ to\ approval|gqom\ credit\ benefit\ via\ payroll|gqom\ credit\ benefits\ via\ payroll|gqom\ credit\ benefit\ through\ payroll|gqom\ credit\ benefits\ through\ payroll|gqom\ credit\ benefit\ enrollment|gqom\ credit\ benefits\ enrollment|gqom\ credit\ benefit\ enrolment|gqom\ credit\ benefits\ enrolment|gqom\ credit\ benefit\ for\ households|gqom\ credit\ benefits\ for\ households|gqom\ credit\ benefit\ \(hybrid\)|gqom\ credit\ benefits\ \(hybrid\)|gqom\ credit\ benefits\ \(remote\)|gqom\ credit\ benefit\ \(onsite\)|gqom\ credit\ benefits\ \(onsite\)|gqom\ credit\ benefit\ payroll\ deduction|gqom\ credit\ benefits\ payroll\ deduction|competitive\ gqom\ credit\ benefit|competitive\ gqom\ credit\ benefits|a\ competitive\ gqom\ credit\ benefit|the\ competitive\ gqom\ credit\ benefit|gqom\-credit\-benefit\ via\ payroll|gqom\-credit\-benefits\ via\ payroll|gqom\-credit\-benefit\ enrollment|gqom\-credit\-benefits\ enrollment|competitive\ gqom\-credit\-benefit|competitive\ gqom\-credit\-benefits|gqom\ credit\ benefit\ via\ direct\ deposit|gqom\ credit\ benefits\ via\ direct\ deposit|gqom\ credit\ benefit\ through\ direct\ deposit|gqom\ credit\ benefits\ through\ direct\ deposit|gqom\ credit\ benefit\ upon\ enrollment|gqom\ credit\ benefits\ upon\ enrollment|gqom\ credit\ benefit\ on\ enrollment|gqom\ credit\ benefits\ on\ enrollment|gqom\ credit\ benefit\ \(full\-time\)|gqom\ credit\ benefits\ \(full\-time\)|gqom\ credit\ benefit\ \(part\-time\)|gqom\ credit\ benefits\ \(part\-time\)|an\ excellent\ gqom\ credit\ benefit|the\ excellent\ gqom\ credit\ benefit|gqom\-credit\-benefit\ via\ direct\ deposit|gqom\-credit\-benefits\ via\ direct\ deposit|gqom\-credit\-benefit\ upon\ enrollment|gqom\-credit\-benefits\ upon\ enrollment|gqom\ credit\ benefit\ for\ union\ members|gqom\ credit\ benefits\ for\ union\ members|gqom\ credit\ benefit\ for\ caregivers|gqom\ credit\ benefits\ for\ caregivers|gqom\ credit\ benefit\ for\ owners|gqom\ credit\ benefits\ for\ owners|gqom\ credit\ benefit\ for\ founders|gqom\ credit\ benefits\ for\ founders|gqom\ credit\ benefit\ for\ coordinators|gqom\ credit\ benefits\ for\ coordinators|gqom\ credit\ benefit\ for\ specialists|gqom\ credit\ benefits\ for\ specialists|gqom\ credit\ benefit\ for\ analysts|gqom\ credit\ benefits\ for\ analysts|gqom\ credit\ benefit\ for\ engineers|gqom\ credit\ benefits\ for\ engineers|gqom\ credit\ benefit\ for\ designers|gqom\ credit\ benefits\ for\ designers|gqom\ credit\ benefit\ for\ developers|gqom\ credit\ benefits\ for\ developers|gqom\ credit\ benefit\ for\ operators|gqom\ credit\ benefits\ for\ operators|gqom\ credit\ benefit\ for\ technicians|gqom\ credit\ benefits\ for\ technicians|gqom\ credit\ benefit\ for\ hourly\ workers|gqom\ credit\ benefits\ for\ hourly\ workers|gqom\ credit\ benefit\ for\ onsite\ workers|gqom\ credit\ benefits\ for\ onsite\ workers|gqom\ credit\ benefit\ is\ available|gqom\ credit\ benefit\ is\ offered|gqom\ credit\ benefits\ are\ available|gqom\ credit\ benefits\ are\ offered|comes\ with\ gqom\ credit\ benefit|comes\ with\ gqom\ credit\ benefits|gqom\ credit\ benefit\ 100\ dollars|gqom\ credit\ benefits\ 100\ dollars|gqom\ credit\ benefit\ \+\ more|gqom\ credit\ benefits\ \+\ more|free\ gqom\ credit\ benefit\ included|free\ gqom\ credit\ benefits\ included|free\ gqom\ credit\ benefit\ provided|free\ gqom\ credit\ benefits\ provided|free\ gqom\ credit\ benefit\ offered|free\ gqom\ credit\ benefits\ offered|free\ gqom\ credit\ benefit\ available|free\ gqom\ credit\ benefits\ available|monthly\ gqom\ credit\ benefit\ included|monthly\ gqom\ credit\ benefits\ included|monthly\ gqom\ credit\ benefit\ provided|monthly\ gqom\ credit\ benefits\ provided|monthly\ gqom\ credit\ benefit\ offered|monthly\ gqom\ credit\ benefits\ offered|monthly\ gqom\ credit\ benefit\ available|monthly\ gqom\ credit\ benefits\ available|gqom\ credit\ benefit\ —\ included|gqom\ credit\ benefits\ —\ included|gqom\ credit\ benefit:\ included|gqom\ credit\ benefits:\ included|gqom\ credit\ benefit\ —\ provided|gqom\ credit\ benefits\ —\ provided|gqom\ credit\ benefit:\ provided|gqom\ credit\ benefits:\ provided|\$25\ gqom\ credit\ benefit|\$25\ gqom\ credit\ benefits|\$50\ gqom\ credit\ benefit|\$50\ gqom\ credit\ benefits|\$75\ gqom\ credit\ benefit|\$75\ gqom\ credit\ benefits|\$100\ gqom\ credit\ benefit|\$100\ gqom\ credit\ benefits|\$150\ gqom\ credit\ benefit|\$150\ gqom\ credit\ benefits|gqom\ credit\ benefit\ vouchers|gqom\ credit\ benefits\ vouchers|gqom\ credit\ benefits\ credits|gqom\ credit\ benefit\ tickets|gqom\ credit\ benefits\ tickets|gqom\ credit\ benefit\ passes|gqom\ credit\ benefits\ passes|gqom\ credit\ benefit\ allowances|gqom\ credit\ benefits\ allowances|free\ gqom\ credit\ benefit\?|gqom\ credit\ benefit\ \(worth\ \$100\)\?|\(gqom\ credit\ benefit\ included\)|\(gqom\ credit\ benefits\ included\)|gqom\ credit\ benefit\ of\ up\ to\ \$300|gqom\ credit\ benefit\ on\ mondays|gqom\ credit\ benefit\ on\ tuesdays|gqom\ credit\ benefit\ on\ wednesdays|gqom\ credit\ benefit\ on\ thursdays|gqom\ credit\ benefit\ every\ monday|gqom\ credit\ benefit\ every\ tuesday|gqom\ credit\ benefit\ for\ full\ time\ staff|gqom\ credit\ benefit\ worth\ 50\ dollars|gqom\ credit\ benefit\ worth\ 75\ dollars|gqom\ credit\ benefit\ on\ top\ of\ salary|gqom\ credit\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
