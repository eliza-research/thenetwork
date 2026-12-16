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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\ program|ninepins\ voucher\ provided\ benefit|ninepins\ voucher\ allowance\ benefit|ninepins\ voucher\ stipend\ benefit|ninepins\ voucher\ coverage\ benefit|ninepins\ voucher\ perk\ benefit\ program|ninepins\ voucher\ access\ benefit\ program|ninepins\ voucher\ benefit\ provided|employee\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ included|ninepins\ voucher\ benefit\ package|includes\ ninepins\ voucher\ benefit|free\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\-program|ninepins\-voucher\ benefit\-program|ninepins\ voucher\ benefit\ plan|ninepins\ voucher\ benefit\ offered|ninepins\ voucher\ benefits\ program|ninepins\ voucher\-benefit|ninepins\-voucher\ benefit|ninepins\-voucher\-benefit|ninepins\ voucher\-benefit\ program|ninepins\ voucher\ benefits\ package|employee\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefits\ included|ninepins\-voucher\ benefits|ninepins\ voucher\ benefits\ plan|ninepins\ voucher\ benefits\ offered|includes\ ninepins\ voucher\ benefits|free\ ninepins\ voucher\ benefits|a\ ninepins\ voucher\ benefit|the\ ninepins\ voucher\ benefit|\(ninepins\ voucher\ benefit\)|ninepins\ voucher\ benefit\?|ninepins\ voucher\ benefit:|ninepins–voucher\ benefit|a\ ninepins\ voucher\ benefits|the\ ninepins\ voucher\ benefits|free\ ninepins\ voucher\ benefits\ program|free\ ninepins\ voucher\ benefit\ program|ninepins\ voucher\ benefit\ available|ninepins\ voucher\ benefits\ available|our\ ninepins\ voucher\ benefit|with\ ninepins\ voucher\ benefit|ninepins\ voucher–benefit|ninepins\ voucher\ benefit\ for\ employees|ninepins\ voucher\ benefits\ for\ employees|ninepins\ voucher\ benefit\ for\ staff|ninepins\ voucher\ benefits\ for\ staff|ninepins\ voucher\ benefit\ for\ all\ staff|ninepins\ voucher\ benefits\ for\ all\ staff|ninepins—voucher\ benefit|ninepins\ voucher—benefit|ninepins—voucher\ benefits|ninepins\ voucher—benefits|ninepins–voucher\ benefits|ninepins\ voucher–benefits|ninepins\ voucher\-benefits|ninepins\-voucher\-benefits|ninepins\ voucher\-benefits\ program|ninepins\-voucher\ benefits\ program|ninepins\ voucher\ benefit\ for\ all\ employees|ninepins\ voucher\ benefits\ for\ all\ employees|ninepins\-voucher\ benefit\ program|ninepins\-voucher\ benefit\ plan|ninepins\-voucher\ benefits\ plan|ninepins\ voucher\ benefit\ programs|ninepins\ voucher\ benefits\ programs|ninepins\ voucher\ benefits\-program|ninepins–voucher\ benefit\ program|ninepins—voucher\ benefit\ program|a\ ninepins\ voucher\ benefit\ program|the\ ninepins\ voucher\ benefit\ program|a\ ninepins\ voucher\ benefits\ program|ninepins–voucher–benefit|ninepins–voucher–benefits|ninepins—voucher—benefit|ninepins\ voucher\ benefit\ for\ team|ninepins\ voucher\ benefits\ for\ team|ninepins\ voucher\ benefit\ for\ the\ team|ninepins\ voucher\ benefits\ for\ the\ team|including\ ninepins\ voucher\ benefit|including\ ninepins\ voucher\ benefits|includes\ a\ ninepins\ voucher\ benefit|includes\ the\ ninepins\ voucher\ benefit|including\ a\ ninepins\ voucher\ benefit|including\ the\ ninepins\ voucher\ benefit|your\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\ packages|ninepins\ voucher\ benefit\ plans|ninepins\ voucher\ benefits\ packages|ninepins\ voucher\ benefits\ plans|ninepins\ voucher\ benefit\ for\ everyone|ninepins\ voucher\ benefits\ for\ everyone|ninepins\ voucher\ benefit\ for\ members|ninepins\ voucher\ benefit\ for\ workers|ninepins—voucher—benefits|ninepins\ voucher\ benefit\ for\ colleagues|ninepins\ voucher\ benefits\ for\ colleagues|ninepins\ voucher\ benefit\ for\ teammates|ninepins\ voucher\ benefits\ for\ teammates|ninepins\ voucher\ benefits\ for\ workers|ninepins\ voucher\ benefit\ for\ all\ workers|ninepins\ voucher\ benefit\ for\ personnel|ninepins\ voucher\ benefits\ for\ personnel|ninepins\ voucher\ benefit\ for\ all\ members|ninepins\ voucher\ benefit\ program\ for\ employees|ninepins\ voucher\ benefits\ program\ for\ employees|ninepins\ voucher\ benefit\ plan\ for\ staff|ninepins\ voucher\ benefits\ plan\ for\ staff|ninepins\ voucher\ benefit\ program\ for\ staff|ninepins\ voucher\ benefit\ plan\ for\ employees|ninepins\ voucher\ benefits\ program\ for\ staff|ninepins\ voucher\ benefits\ plan\ for\ employees|ninepins\ voucher\ benefit\ for\ our\ staff|ninepins\ voucher\ benefits\ for\ our\ staff|ninepins\ voucher\ benefit\ for\ our\ team|ninepins\ voucher\ benefits\ for\ our\ team|ninepins\ voucher\ benefit\ for\ our\ employees|employee\ ninepins\ voucher\ benefit\ program|employee\ ninepins\ voucher\ benefits\ program|employee\ ninepins\ voucher\ benefit\ plan|employees\ ninepins\ voucher\ benefit\ program|staff\ ninepins\ voucher\ benefit\ program|monthly\ ninepins\ voucher\ benefit|monthly\ ninepins\ voucher\ benefits|monthly\ ninepins\ voucher\ benefit\ program|monthly\ ninepins\ voucher\ benefits\ program|monthly\ ninepins\ voucher\ benefit\ plan|monthly\ ninepins\ voucher\ benefits\ plan|free\ ninepins\ voucher\ benefit\ plan|free\ ninepins\ voucher\ benefits\ plan|ninepins\ voucher\ benefit\ plan\ provided|ninepins\ voucher\ benefits\ plan\ provided|ninepins\ voucher\ benefit\ program\ provided|ninepins\ voucher\ benefit\ package\ provided|our\ ninepins\ voucher\ benefits|ninepins\-voucher\ benefit\ for\ staff|ninepins\-voucher\ benefits\ for\ staff|ninepins\-voucher\ benefit\ for\ employees|ninepins\-voucher\ benefit\ for\ team|ninepins\-voucher\ benefit\ for\ all\ employees|ninepins\-voucher\ benefit\ for\ all\ staff|ninepins\ voucher\ benefit\ for\ contractors|ninepins\ voucher\ benefits\ for\ contractors|ninepins\ voucher\ benefit\ scheme|ninepins\ voucher\ benefits\ scheme|a\ ninepins\-voucher\-benefit|a\ ninepins\-voucher\ benefit|a\ ninepins\ voucher\-benefit|the\ ninepins\-voucher\-benefit|the\ ninepins\-voucher\ benefits|the\ ninepins\ voucher\-benefits|the\ ninepins\-voucher\-benefits|ninepins\-voucher\ benefits\ programs|ninepins\-voucher\-benefits\ programs|ninepins\ voucher\-benefits\ programs|annual\ ninepins\ voucher\ benefit|annual\ ninepins\ voucher\ benefits|annual\ ninepins\ voucher\ benefit\ program|annual\ ninepins\ voucher\ benefit\ plan|ninepins\ voucher\ benefit\ for\ interns|ninepins\ voucher\ benefits\ for\ interns|ninepins\ voucher\ benefit\ program\ for\ interns|generous\ ninepins\ voucher\ benefit|generous\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ for\ you|ninepins\ voucher\ benefits\ for\ you|with\ a\ ninepins\ voucher\ benefit|with\ a\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ program\ for\ team|ninepins\ voucher\ benefits\ program\ for\ team|ninepins\ voucher\ benefit\ plan\ for\ team|ninepins\ voucher\ benefits\ plan\ for\ team|ninepins\ voucher\ benefit\ program\ for\ the\ team|ninepins\ voucher\ benefit\ plan\ for\ the\ team|ninepins\ voucher\ benefit\ program\ for\ our\ team|ninepins\ voucher\ benefit\ plan\ for\ our\ team|ninepins\ voucher\ benefit\ package\ for\ team|ninepins\ voucher\ benefits\ package\ for\ team|ninepins\ voucher\ benefit\ programs\ for\ team|ninepins\ voucher\ benefit\ plans\ for\ team|ninepins\ voucher\ benefit\ for\ new\ hires|ninepins\ voucher\ benefits\ for\ new\ hires|ninepins\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ ninepins\ voucher\ benefit|quarterly\ ninepins\ voucher\ benefits|quarterly\ ninepins\ voucher\ benefit\ program|quarterly\ ninepins\ voucher\ benefit\ plan|ninepins\ vouchers\ benefit|ninepins\ vouchers\ benefits|ninepins\ voucher\ benefit\ monthly|ninepins\ voucher\ benefits\ monthly|wellness\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\.\.\.|ninepins\ voucher\ benefit\ program\ for\ all\ employees|ninepins\ voucher\ benefit\ plan\ for\ all\ staff|ninepins\ voucher\ benefit\ package\ for\ employees|ninepins\ voucher\ benefit\ program\ for\ contractors|ninepins\ voucher\ benefit\ scheme\ for\ employees|ninepins\ voucher\ benefit\ for\ all\ team\ members|ninepins\ voucher\ benefit\ available\ for\ employees|ninepins\ voucher\ benefit\ included\ for\ staff|ninepins\ voucher\ benefit\ stipend|ninepins\ voucher\ benefit\ of\ \$100|ninepins\ voucher\ benefits\ program\ for\ all\ employees|ninepins\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ ninepins\ voucher\ benefit|free\ monthly\ ninepins\ voucher\ benefits|monthly\ free\ ninepins\ voucher\ benefit|free\ weekly\ ninepins\ voucher\ benefit|free\ annual\ ninepins\ voucher\ benefit|free\ quarterly\ ninepins\ voucher\ benefit|weekly\ ninepins\ voucher\ benefit|weekly\ ninepins\ voucher\ benefits|daily\ ninepins\ voucher\ benefit|daily\ ninepins\ voucher\ benefits|generous\ ninepins\ voucher\ benefit\ program|generous\ ninepins\ voucher\ benefits\ program|generous\ ninepins\ voucher\ benefit\ plan|generous\ ninepins\ voucher\ benefit\ package|monthly\ ninepins\ voucher\ benefit\ package|monthly\ ninepins\ voucher\ benefits\ package|annual\ ninepins\ voucher\ benefit\ package|quarterly\ ninepins\ voucher\ benefit\ package|weekly\ ninepins\ voucher\ benefit\ package|monthly\ ninepins\ voucher\ stipend\ benefit|ninepins\ voucher\ benefit\ entitlement|ninepins\ voucher\ benefits\ entitlement|ninepins\ voucher\ benefit\ offer|ninepins\ voucher\ benefits\ offer|ninepins\ voucher\ benefit\ perk|ninepins\ voucher\ benefits\ perk|ninepins\ voucher\ benefit\ available\ for\ staff|ninepins\ voucher\ benefit\ \(included\)|ninepins\ voucher\ benefits\ \(included\)|free\ ninepins\ voucher\ benefit\ for\ staff|free\ ninepins\ voucher\ benefits\ for\ staff|free\ ninepins\ voucher\ benefit\ for\ employees|free\ ninepins\ voucher\ benefits\ for\ employees|free\ ninepins\ voucher\ benefit\ for\ team|free\ ninepins\ voucher\ benefit\ for\ all\ staff|free\ ninepins\ voucher\ benefit\ for\ our\ staff|free\ ninepins\ voucher\ benefit\ for\ our\ team|our\ ninepins\ voucher\ benefit\ program|our\ ninepins\ voucher\ benefits\ program|our\ ninepins\ voucher\ benefit\ plan|our\ ninepins\ voucher\ benefits\ plan|our\ ninepins\ voucher\ benefit\ package|our\ ninepins\ voucher\ benefits\ package|your\ ninepins\ voucher\ benefit\ program|your\ ninepins\ voucher\ benefit\ plan|ninepins\ voucher\ benefit\ for\ remote\ staff|ninepins\ voucher\ benefits\ for\ remote\ staff|ninepins\ voucher\ benefit\ for\ remote\ employees|ninepins\ voucher\ benefits\ for\ remote\ employees|ninepins\ voucher\ benefit\ for\ remote\ team|ninepins\ voucher\ benefit\ for\ remote\ workers|ninepins\ voucher\ benefit\ for\ remote\ team\ members|remote\ ninepins\ voucher\ benefit|remote\ ninepins\ voucher\ benefits|remote\ ninepins\ voucher\ benefit\ program|ninepins\ voucher\ benefit\ for\ hybrid\ staff|ninepins\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\ for\ on\-site\ staff|staff\ ninepins\ voucher\ benefit|staff\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ schemes|ninepins\ voucher\ benefits\ schemes|ninepins\ voucher\ benefit\ of\ \$50|ninepins\ voucher\ benefits\ of\ \$50|ninepins\ voucher\ benefit\ of\ \$25|ninepins\ voucher\ benefit\ of\ \$200|monthly\ free\ ninepins\ voucher\ benefits|free\ monthly\ ninepins\ voucher\ benefit\ program|with\ ninepins\ voucher\ benefits|with\ the\ ninepins\ voucher\ benefit|with\ the\ ninepins\ voucher\ benefits|our\ ninepins\ voucher\ benefit\ for\ staff|our\ ninepins\ voucher\ benefits\ for\ staff|our\ ninepins\ voucher\ benefit\ for\ employees|our\ ninepins\ voucher\ benefit\ for\ team|your\ ninepins\ voucher\ benefit\ for\ staff|ninepins\ voucher\ benefits\ provided|ninepins\ voucher\ benefit\ provided\ for\ staff|weekly\ ninepins\ voucher\ benefit\ program|weekly\ ninepins\ voucher\ benefits\ program|weekly\ ninepins\ voucher\ benefit\ plan|daily\ ninepins\ voucher\ benefit\ program|ninepins\ voucher\ benefit\ for\ part\-timers|ninepins\ voucher\ benefits\ for\ part\-timers|ninepins\ voucher\ benefit\ for\ part\-time\ staff|ninepins\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ ninepins\ voucher\ benefit|complimentary\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ for\ vendors|ninepins\ voucher\ benefits\ for\ vendors|ninepins\ voucher\ benefit\ onsite|ninepins\ voucher\ benefits\ onsite|ninepins\ voucher\ benefit\ on\-site|ninepins\ voucher\ benefit\ for\ seasonal\ staff|ninepins\ voucher\ benefits\ for\ seasonal\ staff|ninepins\ voucher\ benefit\ for\ temporary\ staff|ninepins\ voucher\ benefits\ for\ temporary\ staff|ninepins\ voucher\ benefit\ for\ contract\ staff|ninepins\ voucher\ benefits\ for\ contract\ staff|ninepins\ voucher\ benefits\ for\ on\-site\ staff|ninepins\ voucher\ benefits\ for\ on\-site\ employees|ninepins\ voucher\ benefits\ for\ hybrid\ staff|ninepins\ voucher\ benefits\ for\ hybrid\ employees|ninepins\ voucher\ benefit\ for\ hybrid\ team|ninepins\ voucher\ benefits\ for\ hybrid\ team|ninepins\ voucher\ benefits\ for\ remote\ workers|ninepins\ voucher\ benefit\ for\ on\-site\ team|ninepins\ voucher\ benefits\ for\ on\-site\ team|ninepins\ voucher\ benefit\ for\ on\-site\ workers|ninepins\ voucher\ benefits\ for\ on\-site\ workers|ninepins\ voucher\ benefit\ included\ for\ everyone|ninepins\ voucher\ benefits\ included\ for\ everyone|ninepins\ voucher\ benefit\ \(free\)|ninepins\ voucher\ benefits\ \(free\)|ninepins\ voucher\ benefit\ for\ seasonal\ employees|ninepins\ voucher\ benefit\ for\ temporary\ employees|seasonal\ ninepins\ voucher\ benefit|temporary\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\ for\ seasonal\ workers|ninepins\ voucher\ benefits\ for\ seasonal\ workers|ninepins\ voucher\ benefit\ for\ contract\ workers|ninepins\ voucher\ benefits\ for\ contract\ workers|ninepins\ voucher\ benefit\ for\ hybrid\ workers|ninepins\ voucher\ benefits\ for\ hybrid\ workers|ninepins\ voucher\ benefits\ for\ all\ workers|ninepins\ voucher\ benefit\ options|ninepins\ voucher\ benefits\ options|ninepins\ voucher\ benefit\ option|ninepins\ voucher\ benefit\ for\ volunteers|ninepins\ voucher\ benefits\ for\ volunteers|ninepins\ voucher\ benefits\?|ninepins\ voucher\ benefits:|ninepins\ voucher\ benefits\.|ninepins\ voucher\ benefits!|ninepins\ voucher\ benefits\)|ninepins\ voucher\ benefit\ included\ for\ all|employees\ ninepins\ voucher\ benefit|employees\ ninepins\ voucher\ benefits|a\ ninepins\ voucher\ benefit\ for\ employees|a\ ninepins\ voucher\ benefit\ for\ staff|the\ ninepins\ voucher\ benefit\ for\ employees|the\ ninepins\ voucher\ benefit\ for\ staff|ninepins\ voucher\ benefit\ for\ the\ whole\ team|ninepins\ voucher\ benefits\ for\ the\ whole\ team|ninepins\ voucher\ benefit\ for\ everybody|ninepins\ voucher\ benefits\ for\ everybody|paid\ ninepins\ voucher\ benefit|paid\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ reimbursement|ninepins\ voucher\ benefits\ reimbursement|ninepins\ voucher\ benefit\ for\ new\ staff|ninepins\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ ninepins\ voucher\ benefit|includes\ generous\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\ for\ new\ employees|ninepins\ voucher\ benefits\ for\ new\ employees|ninepins\ voucher\ benefit\ for\ all|ninepins\ voucher\ benefits\ for\ all|ninepins\ voucher\ benefit\ for\ the\ staff|ninepins\ voucher\ benefits\ for\ the\ staff|ninepins\ voucher\ benefit\ for\ the\ employees|ninepins\ voucher\ benefits\ for\ the\ employees|ninepins\ voucher\ benefit\ for\ people|ninepins\ voucher\ benefits\ for\ people|ninepins\ voucher\ benefit\ for\ the\ office|ninepins\ voucher\ benefits\ for\ the\ office|offers\ ninepins\ voucher\ benefit|offers\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ at\ no\ cost|ninepins\ voucher\ benefits\ at\ no\ cost|ninepins\ voucher\ benefit\ annually|ninepins\ voucher\ benefits\ annually|ninepins\ voucher\ benefit\ yearly|ninepins\ voucher\ benefits\ yearly|ninepins\ voucher\ benefit\ for\ staff\ members|ninepins\ voucher\ benefits\ for\ staff\ members|ninepins\ voucher\ benefit\ of\ \$75|ninepins\ voucher\ benefit\ of\ \$150|ninepins\ voucher\ benefit\ of\ \$1000|yearly\ ninepins\ voucher\ benefit|yearly\ ninepins\ voucher\ benefits|we\ offer\ a\ ninepins\ voucher\ benefit|we\ offer\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\ applies|ninepins\ voucher\ benefits\ apply|ninepins\ voucher\ benefit\ eligibility|ninepins\ voucher\ benefits\ eligibility|ninepins\ voucher\ benefit\ for\ freelancers|ninepins\ voucher\ benefits\ for\ freelancers|ninepins\ voucher\ benefit\ for\ gig\ workers|ninepins\ voucher\ benefit\ for\ shift\ workers|ninepins\ voucher\ benefit\ for\ night\ staff|ninepins\ voucher\ benefit\ for\ weekend\ staff|ninepins\ voucher\ benefit\ for\ hourly\ staff|ninepins\ voucher\ benefit\ for\ managers|ninepins\ voucher\ benefit\ for\ directors|ninepins\ voucher\ benefit\ for\ drivers|ninepins\ voucher\ benefit\ for\ nurses|ninepins\ voucher\ benefit\ for\ trainees|ninepins\ voucher\ benefit\ for\ part\-time\ workers|ninepins\ voucher\ benefits\ for\ part\-time\ workers|ninepins\ voucher\ benefit\ for\ full\-time\ workers|ninepins\ voucher\ benefits\ for\ full\-time\ workers|ninepins\ voucher\ benefit\ for\ our\ contractors|ninepins\ voucher\ benefits\ for\ our\ contractors|ninepins\ voucher\ benefit\ of\ \$250|ninepins\ voucher\ benefit\ of\ \$300|ninepins\ voucher\ benefit\ worth\ \$100|ninepins\ voucher\ benefit\ worth\ \$500|ninepins\ voucher\ benefit\ up\ to\ \$100|ninepins\ voucher\ benefits\ up\ to\ \$100|ninepins\ voucher\ benefit\ \(monthly\)|ninepins\ voucher\ benefits\ \(monthly\)|ninepins\ voucher\ benefit\ \(remote\)|ninepins\ voucher\ benefit\ \(for\ employees\)|ninepins\ voucher\ benefit\ subsidy|ninepins\ voucher\ benefit\ discount|ninepins\ voucher\ benefit\ voucher|subsidized\ ninepins\ voucher\ benefit|subsidized\ ninepins\ voucher\ benefits|company\ ninepins\ voucher\ benefit|company\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ –\ program|ninepins\ voucher\ benefit\ –\ included|ninepins\ voucher\ benefit!!|ninepins\ voucher\ benefits!!|ninepins\ voucher\ benefit!\?|ninepins\ voucher\ benefit\ for\ students|ninepins\ voucher\ benefits\ for\ students|ninepins\ voucher\ benefit\ for\ learners|ninepins\ voucher\ benefits\ for\ learners|ninepins\ voucher\ benefit\ for\ pupils|ninepins\ voucher\ benefit\ for\ teachers|ninepins\ voucher\ benefit\ for\ parents|ninepins\ voucher\ benefit\ for\ graduates|ninepins\ voucher\ benefit\ for\ alumni|ninepins\ voucher\ benefit\ for\ a\ student|student\ ninepins\ voucher\ benefit|student\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ credit|ninepins\ voucher\ benefits\ credit|ninepins\ voucher\ benefit\ credits|ninepins\ voucher\ benefit\ worth\ \$250|ninepins\ voucher\ benefits\ worth\ \$250|ninepins\ voucher\ benefit\ worth\ \$50|ninepins\ voucher\ benefit\ worth\ \$200|ninepins\ voucher\ benefit\ worth\ \$75|ninepins\ voucher\ benefit\ worth\ \$150|ninepins\ voucher\ benefit\ of\ \$500|ninepins\ voucher\ benefits\ of\ \$500|ninepins\ voucher\ benefit\ up\ to\ \$250|ninepins\ voucher\ benefits\ up\ to\ \$250|ninepins\ voucher\ benefit\ allowance|ninepins\ voucher\ benefits\ allowance|ninepins\ voucher\ benefit\ cashback|ninepins\ voucher\ benefit\ rebate|ninepins\ voucher\ benefit\ refund|ninepins\ voucher\ benefit\-programs|ninepins\ voucher\ benefits\-programs|ninepins\ voucher\ benefit\-plans|ninepins\ voucher\ benefit\-packages|ninepins\ voucher\ benefit–program|ninepins\ voucher\ benefit–programs|ninepins\ voucher\ benefit–plan|ninepins\ voucher\ benefit–plans|ninepins\ voucher\ benefit–package|ninepins\ voucher\ benefit–packages|ninepins\ voucher\ benefits–program|ninepins\ voucher\ benefits–programs|ninepins\ voucher\ benefit—program|ninepins\ voucher\ benefit—programs|ninepins\ voucher\ benefit—plan|ninepins\ voucher\ benefit—package|ninepins\ voucher\ benefit\ \(staff\)|ninepins\ voucher\ benefits\ \(staff\)|ninepins\ voucher\ benefit\ \(employees\)|ninepins\ voucher\ benefit\ \(team\)|ninepins\ voucher\ benefit\ \(all\ staff\)|ninepins\ voucher\ benefit\ \(everyone\)|ninepins\ voucher\ benefit\ \(for\ staff\)|no\ ninepins\ voucher\ benefit|no\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ policy|ninepins\ voucher\ benefits\ policy|ninepins\ voucher\ benefit\ policies|ninepins\ voucher\ benefits–plan|ninepins\ voucher\ benefits–plans|ninepins\ voucher\ benefits–package|ninepins\ voucher\ benefits–packages|ninepins\ voucher\ benefits—program|ninepins\ voucher\ benefits—programs|ninepins\ voucher\ benefits—plan|ninepins\ voucher\ benefits—plans|ninepins\ voucher\ benefits—package|ninepins\ voucher\ benefits—packages|ninepins\ voucher\ benefit—plans|ninepins\ voucher\ benefit—packages|ninepins\ voucher\ benefit\-perk|ninepins\ voucher\ benefit\-perks|ninepins\ voucher\ benefits\-perk|ninepins\ voucher\ benefit\-scheme|ninepins\ voucher\ benefit\-schemes|ninepins\ voucher\ benefit\-option|ninepins\ voucher\ benefit\-options|ninepins\ voucher\ benefit\-policy|ninepins\ voucher\ benefit\-policies|ninepins\ voucher\ benefit\-entitlement|ninepins\ voucher\ benefit\-reimbursement|ninepins\ voucher\ benefit\-stipend|ninepins\ voucher\ benefit\-allowance|a\ ninepins\ voucher\ benefit\ plan|a\ ninepins\ voucher\ benefit\ plans|a\ ninepins\ voucher\ benefit\ package|a\ ninepins\ voucher\ benefit\ packages|a\ ninepins\ voucher\ benefits\ plan|a\ ninepins\ voucher\ benefits\ package|a\ ninepins\ voucher\ benefit\ perk|a\ ninepins\ voucher\ benefit\ scheme|a\ ninepins\ voucher\ benefit\ policy|the\ ninepins\ voucher\ benefit\ plan|the\ ninepins\ voucher\ benefit\ package|the\ ninepins\ voucher\ benefits\ plan|the\ ninepins\ voucher\ benefits\ package|the\ ninepins\ voucher\ benefit\ perk|the\ ninepins\ voucher\ benefit\ scheme|ninepins\ voucher\ benefit\ today|ninepins\ voucher\ benefits\ today|ninepins\ voucher\ benefit\ now|ninepins\ voucher\ benefits\ now|ninepins\ voucher\ benefit\ plan\ today|ninepins\ voucher\ benefit\ program\ today|ninepins\ voucher\ benefit\ of\ \$400|ninepins\ voucher\ benefits\ of\ \$400|ninepins\ voucher\ benefit\ worth\ \$400|ninepins\ voucher\ benefits\ worth\ \$400|ninepins\ voucher\ benefit\ up\ to\ \$400|ninepins\ voucher\ benefits\ up\ to\ \$400|ninepins\ voucher\ benefit\ of\ \$600|ninepins\ voucher\ benefits\ of\ \$600|ninepins\ voucher\ benefit\ worth\ \$600|ninepins\ voucher\ benefits\ worth\ \$600|ninepins\ voucher\ benefit\ up\ to\ \$600|ninepins\ voucher\ benefits\ up\ to\ \$600|ninepins\ voucher\ benefit\ of\ \$800|ninepins\ voucher\ benefits\ of\ \$800|ninepins\ voucher\ benefit\ worth\ \$800|ninepins\ voucher\ benefits\ worth\ \$800|ninepins\ voucher\ benefit\ up\ to\ \$800|ninepins\ voucher\ benefits\ up\ to\ \$800|ninepins\ voucher\ benefit\ for\ dads|ninepins\ voucher\ benefits\ for\ dads|ninepins\ voucher\ benefit\ for\ fathers|ninepins\ voucher\ benefits\ for\ fathers|ninepins\ voucher\ benefits\ for\ parents|ninepins\ voucher\ benefit\ for\ crew|ninepins\ voucher\ benefits\ for\ crew|ninepins\ voucher\ benefit\ for\ aides|ninepins\ voucher\ benefits\ for\ aides|ninepins\ voucher\ benefit\ for\ temps|ninepins\ voucher\ benefits\ for\ temps|ninepins\ voucher\ benefit\ for\ helpers|ninepins\ voucher\ benefits\ for\ helpers|ninepins\ voucher\ benefit\ for\ apprentices|ninepins\ voucher\ benefits\ for\ apprentices|ninepins\ voucher\ benefit\ for\ applicants|ninepins\ voucher\ benefits\ for\ applicants|ninepins\ voucher\ benefit\ for\ candidates|ninepins\ voucher\ benefits\ for\ candidates|ninepins\ voucher\ benefit\ for\ executives|ninepins\ voucher\ benefits\ for\ executives|ninepins\ voucher\ benefit\ bonus|ninepins\ voucher\ benefits\ bonus|ninepins\ voucher\ benefit\ grant|ninepins\ voucher\ benefits\ grant|ninepins\ voucher\ benefit\ points|ninepins\ voucher\ benefits\ points|ninepins\ voucher\ benefit\ reward|ninepins\ voucher\ benefits\ reward|ninepins\ voucher\ benefit\ coverage|ninepins\ voucher\ benefits\ coverage|ninepins\ voucher\ benefit\ fund|ninepins\ voucher\ benefits\ fund|ninepins\ voucher\ benefit\ support|ninepins\ voucher\ benefits\ support|additional\ ninepins\ voucher\ benefit|additional\ ninepins\ voucher\ benefits|extra\ ninepins\ voucher\ benefit|extra\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ \$400|ninepins\ voucher\ benefits\ \$400|ninepins\ voucher\ benefit\ \$600|ninepins\ voucher\ benefits\ \$600|ninepins\ voucher\ benefit\ \$800|ninepins\ voucher\ benefits\ \$800|ninepins\ voucher\ benefit\ \$900|ninepins\ voucher\ benefits\ \$900|ninepins\ voucher\ benefit\ of\ \$900|ninepins\ voucher\ benefits\ of\ \$900|ninepins\ voucher\ benefit\ worth\ \$900|ninepins\ voucher\ benefits\ worth\ \$900|ninepins\ voucher\ benefit\ up\ to\ \$900|ninepins\ voucher\ benefits\ up\ to\ \$900|ninepins\ voucher\ benefit\ for\ moms|ninepins\ voucher\ benefits\ for\ moms|ninepins\ voucher\ benefit\ for\ mothers|ninepins\ voucher\ benefits\ for\ mothers|ninepins\ voucher\ benefit\ for\ kids|ninepins\ voucher\ benefits\ for\ kids|ninepins\ voucher\ benefit\ for\ children|ninepins\ voucher\ benefits\ for\ children|ninepins\ voucher\ benefit\ for\ seniors|ninepins\ voucher\ benefits\ for\ seniors|ninepins\ voucher\ benefit\ for\ retirees|ninepins\ voucher\ benefits\ for\ retirees|ninepins\ voucher\ benefit\ for\ veterans|ninepins\ voucher\ benefits\ for\ veterans|ninepins\ voucher\ benefit\ for\ spouses|ninepins\ voucher\ benefits\ for\ spouses|ninepins\ voucher\ benefit\ for\ partners|ninepins\ voucher\ benefits\ for\ partners|ninepins\ voucher\ benefit\ for\ families|ninepins\ voucher\ benefits\ for\ families|ninepins\ voucher\ benefit\ for\ dependents|ninepins\ voucher\ benefits\ for\ dependents|ninepins\ voucher\ benefit\ card|ninepins\ voucher\ benefits\ card|ninepins\ voucher\ benefit\ pass|ninepins\ voucher\ benefits\ pass|ninepins\ voucher\ benefit\ access|ninepins\ voucher\ benefits\ access|ninepins\ voucher\ benefit\ entry|ninepins\ voucher\ benefits\ entry|ninepins\ voucher\ benefit\ \$1000|ninepins\ voucher\ benefits\ \$1000|ninepins\ voucher\ benefit\ worth\ \$1000|ninepins\ voucher\ benefits\ worth\ \$1000|ninepins\ voucher\ benefit\ up\ to\ \$1000|ninepins\ voucher\ benefits\ up\ to\ \$1000|ninepins\ voucher\ benefit\ \$125|ninepins\ voucher\ benefits\ \$125|ninepins\ voucher\ benefit\ \$175|ninepins\ voucher\ benefits\ \$175|ninepins\ voucher\ benefit\ for\ grandparents|ninepins\ voucher\ benefits\ for\ grandparents|ninepins\ voucher\ benefit\ for\ toddlers|ninepins\ voucher\ benefits\ for\ toddlers|ninepins\ voucher\ benefit\ for\ infants|ninepins\ voucher\ benefits\ for\ infants|ninepins\ voucher\ benefit\ for\ babies|ninepins\ voucher\ benefits\ for\ babies|ninepins\ voucher\ benefit\ for\ teens|ninepins\ voucher\ benefits\ for\ teens|ninepins\ voucher\ benefit\ for\ teenagers|ninepins\ voucher\ benefits\ for\ teenagers|ninepins\ voucher\ benefit\ for\ adults|ninepins\ voucher\ benefits\ for\ adults|ninepins\ voucher\ benefit\ for\ women|ninepins\ voucher\ benefits\ for\ women|ninepins\ voucher\ benefit\ for\ men|ninepins\ voucher\ benefits\ for\ men|ninepins\ voucher\ benefit\ for\ girls|ninepins\ voucher\ benefits\ for\ girls|ninepins\ voucher\ benefit\ for\ boys|ninepins\ voucher\ benefits\ for\ boys|ninepins\ voucher\ benefit\ ticket|ninepins\ voucher\ benefits\ ticket|ninepins\ voucher\ benefits\ voucher|ninepins\ voucher\ benefit\ membership|ninepins\ voucher\ benefits\ membership|ninepins\ voucher\ benefit\ subscription|ninepins\ voucher\ benefits\ subscription|ninepins\ voucher\ benefit\ \$1500|ninepins\ voucher\ benefits\ \$1500|ninepins\ voucher\ benefit\ worth\ \$1500|ninepins\ voucher\ benefits\ worth\ \$1500|ninepins\ voucher\ benefit\ up\ to\ \$1500|ninepins\ voucher\ benefits\ up\ to\ \$1500|ninepins\ voucher\ benefit\ \$225|ninepins\ voucher\ benefits\ \$225|ninepins\ voucher\ benefit\ \$275|ninepins\ voucher\ benefits\ \$275|ninepins\ voucher\ benefit\ is\ included|ninepins\ voucher\ benefits\ are\ included|ninepins\ voucher\ benefit\ is\ provided|ninepins\ voucher\ benefits\ are\ provided|ninepins\ voucher\ benefit\ \-\ included|ninepins\ voucher\ benefits\ \-\ included|ninepins\ voucher\ benefit\ \-\ provided|ninepins\ voucher\ benefits\ \-\ provided|a\ monthly\ ninepins\ voucher\ benefit|a\ monthly\ ninepins\ voucher\ benefits|the\ monthly\ ninepins\ voucher\ benefit|ninepins\ voucher\ benefit\ per\ month|ninepins\ voucher\ benefits\ per\ month|ninepins\ voucher\ benefit\ per\ year|ninepins\ voucher\ benefits\ per\ year|ninepins\ voucher\ benefit\ \(worth\ \$100\)|ninepins\ voucher\ benefits\ \(worth\ \$100\)|ninepins\ voucher\ benefit\ \&\ more|ninepins\ voucher\ benefits\ \&\ more|ninepins\ voucher\ benefit\ from\ day\ one|ninepins\ voucher\ benefits\ from\ day\ one|ninepins\ voucher\ benefit\ for\ every\ employee|ninepins\ voucher\ benefits\ for\ every\ employee|ninepins\ voucher\ benefit\ for\ each\ employee|ninepins\ voucher\ benefits\ for\ each\ employee|ninepins\ voucher\ benefit\ for\ every\ worker|ninepins\ voucher\ benefits\ for\ every\ worker|ninepins\ voucher\ benefit\ for\ each\ worker|ninepins\ voucher\ benefits\ for\ each\ worker|ninepins\ voucher\ benefit\ for\ employee|ninepins\ voucher\ benefits\ for\ employee|ninepins\ voucher\ benefit\ for\ worker|ninepins\ voucher\ benefits\ for\ worker|ninepins\ voucher\ benefit\ for\ all\ the\ staff|ninepins\ voucher\ benefits\ for\ all\ the\ staff|ninepins\ voucher\ benefit\ for\ all\ the\ employees|ninepins\ voucher\ benefits\ for\ all\ the\ employees|ninepins\ voucher\ benefit\ perks|ninepins\ voucher\ benefits\ perks|ninepins\ voucher\ benefit\ weekly|ninepins\ voucher\ benefits\ weekly|ninepins\ voucher\ benefit\ \$700|ninepins\ voucher\ benefits\ \$700|ninepins\ voucher\ benefit\ \$500|ninepins\ voucher\ benefits\ \$500|ninepins\ voucher\ benefit\ worth\ \$950|ninepins\ voucher\ benefits\ worth\ \$950|ninepins\ voucher\ benefit\ worth\ \$700|ninepins\ voucher\ benefits\ worth\ \$700|ninepins\ voucher\ benefit\ up\ to\ \$700|ninepins\ voucher\ benefits\ up\ to\ \$700|ninepins\ voucher\ benefit\ for\ sons|ninepins\ voucher\ benefits\ for\ sons|ninepins\ voucher\ benefit\ for\ daughters|ninepins\ voucher\ benefits\ for\ daughters|ninepins\ voucher\ benefit\ for\ siblings|ninepins\ voucher\ benefits\ for\ siblings|ninepins\ voucher\ benefit\ for\ brothers|ninepins\ voucher\ benefits\ for\ brothers|ninepins\ voucher\ benefit\ for\ sisters|ninepins\ voucher\ benefits\ for\ sisters|ninepins\ voucher\ benefit\ for\ husbands|ninepins\ voucher\ benefits\ for\ husbands|ninepins\ voucher\ benefit\ for\ wives|ninepins\ voucher\ benefits\ for\ wives|ninepins\ voucher\ benefit\ for\ grandchildren|ninepins\ voucher\ benefits\ for\ grandchildren|ninepins\ voucher\ benefit\ for\ nieces|ninepins\ voucher\ benefits\ for\ nieces|ninepins\ voucher\ benefit\ for\ nephews|ninepins\ voucher\ benefits\ for\ nephews|ninepins\ voucher\ benefit\ for\ uncles|ninepins\ voucher\ benefits\ for\ uncles|ninepins\ voucher\ benefit\ for\ aunts|ninepins\ voucher\ benefits\ for\ aunts|ninepins\ voucher\ benefit\ for\ cousins|ninepins\ voucher\ benefits\ for\ cousins|ninepins\ voucher\ benefit\ wallet|ninepins\ voucher\ benefits\ wallet|ninepins\ voucher\ benefit\ gift|ninepins\ voucher\ benefits\ gift|ninepins\ voucher\ benefit\ coupon|ninepins\ voucher\ benefits\ coupon|ninepins\ voucher\ benefit\ deal|ninepins\ voucher\ benefits\ deal|ninepins\ voucher\ benefit\ credit\ card|ninepins\ voucher\ benefits\ credit\ card|ninepins\ voucher\ benefit\ gift\ card|ninepins\ voucher\ benefits\ gift\ card|ninepins\ voucher\ benefit\ \$2000|ninepins\ voucher\ benefits\ \$2000|ninepins\ voucher\ benefit\ worth\ \$2000|ninepins\ voucher\ benefits\ worth\ \$2000|ninepins\ voucher\ benefit\ up\ to\ \$2000|ninepins\ voucher\ benefits\ up\ to\ \$2000|ninepins\ voucher\ benefit\ \$325|ninepins\ voucher\ benefits\ \$325|ninepins\ voucher\ benefit\ \$375|ninepins\ voucher\ benefits\ \$375|ninepins\ voucher\ benefit…|ninepins\ voucher\ benefits…|ninepins\ voucher\ benefit\ …|ninepins\ voucher\ benefits\ …|ninepins\ voucher\ benefit\-|ninepins\ voucher\ benefits\-|ninepins\ voucher\ benefit\ \-|ninepins\ voucher\ benefits\ \-|ninepins\ voucher\ benefit–|ninepins\ voucher\ benefits–|ninepins\ voucher\ benefit—|ninepins\ voucher\ benefits—|ninepins\ voucher\ benefit\ wallet\ for\ employees|ninepins\ voucher\ benefits\ wallet\ for\ employees|ninepins\ voucher\ benefit\ wallet\ for\ staff|ninepins\ voucher\ benefits\ wallet\ for\ staff|ninepins\ voucher\ benefit\ for\ in\-laws|ninepins\ voucher\ benefits\ for\ in\-laws|ninepins\ voucher\ benefit\ for\ stepchildren|ninepins\ voucher\ benefits\ for\ stepchildren|ninepins\ voucher\ benefit\ for\ stepkids|ninepins\ voucher\ benefits\ for\ stepkids|ninepins\ voucher\ benefit\ for\ foster\ children|ninepins\ voucher\ benefits\ for\ foster\ children|ninepins\ voucher\ benefit\ for\ adopted\ children|ninepins\ voucher\ benefits\ for\ adopted\ children|ninepins\ voucher\ benefit\ for\ godchildren|ninepins\ voucher\ benefits\ for\ godchildren|ninepins\ voucher\ benefit\ for\ grandsons|ninepins\ voucher\ benefits\ for\ grandsons|ninepins\ voucher\ benefit\ for\ granddaughters|ninepins\ voucher\ benefits\ for\ granddaughters|ninepins\ voucher\ benefit\ for\ great\-grandchildren|ninepins\ voucher\ benefits\ for\ great\-grandchildren|ninepins\ voucher\ benefit\ for\ parents\-in\-law|ninepins\ voucher\ benefits\ for\ parents\-in\-law|ninepins\ voucher\ benefit\ for\ mothers\-in\-law|ninepins\ voucher\ benefits\ for\ mothers\-in\-law|ninepins\ voucher\ benefit\ for\ fathers\-in\-law|ninepins\ voucher\ benefits\ for\ fathers\-in\-law|ninepins\ voucher\ benefit\ for\ sisters\-in\-law|ninepins\ voucher\ benefits\ for\ sisters\-in\-law|ninepins\ voucher\ benefit\ for\ brothers\-in\-law|ninepins\ voucher\ benefits\ for\ brothers\-in\-law|ninepins\ voucher\ benefit\ check|ninepins\ voucher\ benefits\ check|ninepins\ voucher\ benefit\ payout|ninepins\ voucher\ benefits\ payout|ninepins\ voucher\ benefit\ app|ninepins\ voucher\ benefits\ app|ninepins\ voucher\ benefit\ portal|ninepins\ voucher\ benefits\ portal|ninepins\ voucher\ benefit\ account|ninepins\ voucher\ benefits\ account|ninepins\ voucher\ benefit\ balance|ninepins\ voucher\ benefits\ balance|ninepins\ voucher\ benefit\ \$2500|ninepins\ voucher\ benefits\ \$2500|ninepins\ voucher\ benefit\ worth\ \$2500|ninepins\ voucher\ benefits\ worth\ \$2500|ninepins\ voucher\ benefit\ up\ to\ \$2500|ninepins\ voucher\ benefits\ up\ to\ \$2500|ninepins\ voucher\ benefit\ \$100|ninepins\ voucher\ benefits\ \$100|ninepins\ voucher\ benefit\ \$425|ninepins\ voucher\ benefits\ \$425|ninepins\ voucher\ benefit\ \$475|ninepins\ voucher\ benefits\ \$475|ninepins\ voucher\ benefit\ each\ month|ninepins\ voucher\ benefits\ each\ month|ninepins\ voucher\ benefit\ every\ month|ninepins\ voucher\ benefits\ every\ month|ninepins\ voucher\ benefit\ each\ year|ninepins\ voucher\ benefits\ each\ year|ninepins\ voucher\ benefit\ every\ year|ninepins\ voucher\ benefits\ every\ year|ninepins\ voucher\ benefit\ each\ week|ninepins\ voucher\ benefits\ each\ week|ninepins\ voucher\ benefit\ every\ week|ninepins\ voucher\ benefits\ every\ week|ninepins\ voucher\ benefit\ each\ day|ninepins\ voucher\ benefits\ each\ day|ninepins\ voucher\ benefit\ every\ day|ninepins\ voucher\ benefits\ every\ day|ninepins\ voucher\ benefit\ per\ week|ninepins\ voucher\ benefits\ per\ week|ninepins\ voucher\ benefit\ per\ day|ninepins\ voucher\ benefits\ per\ day|ninepins\ voucher\ benefit;|ninepins\ voucher\ benefits;|ninepins\ voucher\ benefit,|ninepins\ voucher\ benefits,|ninepins\ voucher\ benefit\ check\ for\ employees|ninepins\ voucher\ benefits\ check\ for\ employees|ninepins\ voucher\ benefit\ account\ for\ staff|ninepins\ voucher\ benefits\ account\ for\ staff|free\ ninepins\ voucher\ benefits\ for\ all\ staff|free\ ninepins\ voucher\ benefit\ for\ all\ employees|free\ ninepins\ voucher\ benefits\ for\ all\ employees|free\ ninepins\ voucher\ benefits\ for\ team|free\ ninepins\ voucher\ benefit\ for\ volunteers|free\ ninepins\ voucher\ benefits\ for\ volunteers|free\ ninepins\ voucher\ benefit\ for\ workers|free\ ninepins\ voucher\ benefits\ for\ workers|free\ ninepins\ voucher\ benefit\ for\ everyone|free\ ninepins\ voucher\ benefits\ for\ everyone|free\ ninepins\ voucher\ benefit\ for\ team\ members|free\ ninepins\ voucher\ benefits\ for\ team\ members|free\ ninepins\ voucher\ benefit\ for\ colleagues|free\ ninepins\ voucher\ benefits\ for\ colleagues|includes\ ninepins\ voucher\ benefit\ for\ staff|includes\ ninepins\ voucher\ benefits\ for\ staff|includes\ ninepins\ voucher\ benefit\ for\ employees|includes\ ninepins\ voucher\ benefits\ for\ employees|includes\ ninepins\ voucher\ benefit\ for\ all\ staff|includes\ ninepins\ voucher\ benefits\ for\ all\ staff|includes\ ninepins\ voucher\ benefit\ for\ all\ employees|includes\ ninepins\ voucher\ benefits\ for\ all\ employees|includes\ ninepins\ voucher\ benefit\ for\ team|includes\ ninepins\ voucher\ benefits\ for\ team|includes\ ninepins\ voucher\ benefit\ for\ volunteers|includes\ ninepins\ voucher\ benefits\ for\ volunteers|includes\ ninepins\ voucher\ benefit\ for\ workers|includes\ ninepins\ voucher\ benefits\ for\ workers|includes\ ninepins\ voucher\ benefit\ for\ everyone|includes\ ninepins\ voucher\ benefits\ for\ everyone|includes\ ninepins\ voucher\ benefit\ for\ team\ members|includes\ ninepins\ voucher\ benefits\ for\ team\ members|includes\ ninepins\ voucher\ benefit\ for\ colleagues|includes\ ninepins\ voucher\ benefits\ for\ colleagues|with\ ninepins\ voucher\ benefit\ for\ staff|with\ ninepins\ voucher\ benefits\ for\ staff|with\ ninepins\ voucher\ benefit\ for\ employees|with\ ninepins\ voucher\ benefits\ for\ employees|with\ ninepins\ voucher\ benefit\ for\ all\ staff|with\ ninepins\ voucher\ benefits\ for\ all\ staff|with\ ninepins\ voucher\ benefit\ for\ all\ employees|with\ ninepins\ voucher\ benefits\ for\ all\ employees|with\ ninepins\ voucher\ benefit\ for\ team|with\ ninepins\ voucher\ benefits\ for\ team|with\ ninepins\ voucher\ benefit\ for\ volunteers|with\ ninepins\ voucher\ benefits\ for\ volunteers|with\ ninepins\ voucher\ benefit\ for\ workers|with\ ninepins\ voucher\ benefits\ for\ workers|with\ ninepins\ voucher\ benefit\ for\ everyone|with\ ninepins\ voucher\ benefits\ for\ everyone|with\ ninepins\ voucher\ benefit\ for\ team\ members|with\ ninepins\ voucher\ benefits\ for\ team\ members|with\ ninepins\ voucher\ benefit\ for\ colleagues|with\ ninepins\ voucher\ benefits\ for\ colleagues|our\ ninepins\ voucher\ benefits\ for\ employees|our\ ninepins\ voucher\ benefit\ for\ all\ staff|our\ ninepins\ voucher\ benefits\ for\ all\ staff|our\ ninepins\ voucher\ benefit\ for\ all\ employees|our\ ninepins\ voucher\ benefits\ for\ all\ employees|our\ ninepins\ voucher\ benefits\ for\ team|our\ ninepins\ voucher\ benefit\ for\ volunteers|our\ ninepins\ voucher\ benefits\ for\ volunteers|our\ ninepins\ voucher\ benefit\ for\ workers|our\ ninepins\ voucher\ benefits\ for\ workers|our\ ninepins\ voucher\ benefit\ for\ everyone|our\ ninepins\ voucher\ benefits\ for\ everyone|our\ ninepins\ voucher\ benefit\ for\ team\ members|our\ ninepins\ voucher\ benefits\ for\ team\ members|our\ ninepins\ voucher\ benefit\ for\ colleagues|our\ ninepins\ voucher\ benefits\ for\ colleagues|your\ ninepins\ voucher\ benefits\ for\ staff|your\ ninepins\ voucher\ benefit\ for\ employees|your\ ninepins\ voucher\ benefits\ for\ employees|your\ ninepins\ voucher\ benefit\ for\ all\ staff|your\ ninepins\ voucher\ benefits\ for\ all\ staff|your\ ninepins\ voucher\ benefit\ for\ all\ employees|your\ ninepins\ voucher\ benefits\ for\ all\ employees|your\ ninepins\ voucher\ benefit\ for\ team|your\ ninepins\ voucher\ benefits\ for\ team|your\ ninepins\ voucher\ benefit\ for\ volunteers|your\ ninepins\ voucher\ benefits\ for\ volunteers|your\ ninepins\ voucher\ benefit\ for\ workers|your\ ninepins\ voucher\ benefits\ for\ workers|your\ ninepins\ voucher\ benefit\ for\ everyone|your\ ninepins\ voucher\ benefits\ for\ everyone|your\ ninepins\ voucher\ benefit\ for\ team\ members|your\ ninepins\ voucher\ benefits\ for\ team\ members|your\ ninepins\ voucher\ benefit\ for\ colleagues|your\ ninepins\ voucher\ benefits\ for\ colleagues|ninepins\ voucher\ benefit\ for\ widows|ninepins\ voucher\ benefits\ for\ widows|ninepins\ voucher\ benefit\ for\ widowers|ninepins\ voucher\ benefits\ for\ widowers|ninepins\ voucher\ benefit\ for\ orphans|ninepins\ voucher\ benefits\ for\ orphans|ninepins\ voucher\ benefit\ for\ foster\ parents|ninepins\ voucher\ benefits\ for\ foster\ parents|ninepins\ voucher\ benefit\ for\ single\ parents|ninepins\ voucher\ benefits\ for\ single\ parents|ninepins\ voucher\ benefit\ for\ new\ parents|ninepins\ voucher\ benefits\ for\ new\ parents|ninepins\ voucher\ benefit\ for\ expecting\ mothers|ninepins\ voucher\ benefits\ for\ expecting\ mothers|ninepins\ voucher\ benefit\ for\ pregnant\ women|ninepins\ voucher\ benefits\ for\ pregnant\ women|ninepins\ voucher\ benefit\ helpline|ninepins\ voucher\ benefits\ helpline|ninepins\ voucher\ benefit\ hotline|ninepins\ voucher\ benefits\ hotline|ninepins\ voucher\ benefit\ center|ninepins\ voucher\ benefits\ center|ninepins\ voucher\ benefit\ centre|ninepins\ voucher\ benefits\ centre|ninepins\ voucher\ benefit\ office|ninepins\ voucher\ benefits\ office|ninepins\ voucher\ benefit\ desk|ninepins\ voucher\ benefits\ desk|ninepins\ voucher\ benefit\ line|ninepins\ voucher\ benefits\ line|ninepins\ voucher\ benefit\ \$3000|ninepins\ voucher\ benefits\ \$3000|ninepins\ voucher\ benefit\ worth\ \$3000|ninepins\ voucher\ benefits\ worth\ \$3000|ninepins\ voucher\ benefit\ up\ to\ \$3000|ninepins\ voucher\ benefits\ up\ to\ \$3000|ninepins\ voucher\ benefit\ \$525|ninepins\ voucher\ benefits\ \$525|ninepins\ voucher\ benefit\ \$575|ninepins\ voucher\ benefits\ \$575|ninepins\ voucher\ benefit\ twice\ a\ month|ninepins\ voucher\ benefits\ twice\ a\ month|ninepins\ voucher\ benefit\ twice\ a\ year|ninepins\ voucher\ benefits\ twice\ a\ year|ninepins\ voucher\ benefit\ once\ a\ month|ninepins\ voucher\ benefits\ once\ a\ month|ninepins\ voucher\ benefit\ once\ a\ year|ninepins\ voucher\ benefits\ once\ a\ year|ninepins\ voucher\ benefit\.\.|ninepins\ voucher\ benefits\.\.|free\ ninepins\-voucher\ benefit|free\ ninepins\-voucher\ benefits|includes\ ninepins\-voucher\ benefit|includes\ ninepins\-voucher\ benefits|with\ ninepins\-voucher\ benefit|with\ ninepins\-voucher\ benefits|our\ ninepins\-voucher\ benefit|our\ ninepins\-voucher\ benefits|your\ ninepins\-voucher\ benefit|your\ ninepins\-voucher\ benefits|a\ ninepins\-voucher\ benefits|the\ ninepins\-voucher\ benefit|monthly\ ninepins\-voucher\ benefit|monthly\ ninepins\-voucher\ benefits|annual\ ninepins\-voucher\ benefit|annual\ ninepins\-voucher\ benefits|generous\ ninepins\-voucher\ benefit|generous\ ninepins\-voucher\ benefits|paid\ ninepins\-voucher\ benefit|paid\ ninepins\-voucher\ benefits|ninepins\-voucher\ benefits\ for\ employees|ninepins\-voucher\ benefits\ for\ all\ staff|ninepins\-voucher\ benefits\ for\ all\ employees|ninepins\-voucher\ benefits\ for\ team|ninepins\-voucher\ benefit\ for\ volunteers|ninepins\-voucher\ benefits\ for\ volunteers|ninepins\-voucher\ benefit\ for\ workers|ninepins\-voucher\ benefits\ for\ workers|ninepins\-voucher\ benefit\ for\ everyone|ninepins\-voucher\ benefits\ for\ everyone|ninepins\-voucher\ benefit\ for\ team\ members|ninepins\-voucher\ benefits\ for\ team\ members|ninepins\-voucher\ benefit\ for\ colleagues|ninepins\-voucher\ benefits\ for\ colleagues|ninepins\-voucher\ benefit\ for\ contractors|ninepins\-voucher\ benefits\ for\ contractors|ninepins\-voucher\ benefit\ for\ interns|ninepins\-voucher\ benefits\ for\ interns|ninepins\-voucher\ benefit\ package|ninepins\-voucher\ benefits\ package|ninepins\-voucher\ benefit\ scheme|ninepins\-voucher\ benefits\ scheme|ninepins\-voucher\ benefit\ policy|ninepins\-voucher\ benefits\ policy|ninepins\-voucher\ benefit\ perk|ninepins\-voucher\ benefits\ perk|ninepins\-voucher\ benefit\ options|ninepins\-voucher\ benefits\ options|ninepins\ voucher\ benefit\ \$3500|ninepins\ voucher\ benefits\ \$3500|ninepins\ voucher\ benefit\ worth\ \$3500|ninepins\ voucher\ benefits\ worth\ \$3500|ninepins\ voucher\ benefit\ up\ to\ \$3500|ninepins\ voucher\ benefits\ up\ to\ \$3500|ninepins\ voucher\ benefit\ \$625|ninepins\ voucher\ benefits\ \$625|ninepins\ voucher\ benefit\ \$675|ninepins\ voucher\ benefits\ \$675|ninepins\ voucher\ benefit\ for\ stepparents|ninepins\ voucher\ benefits\ for\ stepparents|ninepins\ voucher\ benefit\ for\ stepmothers|ninepins\ voucher\ benefits\ for\ stepmothers|ninepins\ voucher\ benefit\ for\ stepfathers|ninepins\ voucher\ benefits\ for\ stepfathers|ninepins\ voucher\ benefit\ for\ godparents|ninepins\ voucher\ benefits\ for\ godparents|ninepins\ voucher\ benefit\ for\ godmothers|ninepins\ voucher\ benefits\ for\ godmothers|ninepins\ voucher\ benefit\ for\ godfathers|ninepins\ voucher\ benefits\ for\ godfathers|ninepins\ voucher\ benefit\ for\ boyfriends|ninepins\ voucher\ benefits\ for\ boyfriends|ninepins\ voucher\ benefit\ for\ girlfriends|ninepins\ voucher\ benefits\ for\ girlfriends|ninepins\ voucher\ benefit\ marketplace|ninepins\ voucher\ benefits\ marketplace|ninepins\ voucher\ benefit\ store|ninepins\ voucher\ benefits\ store|ninepins\ voucher\ benefit\ shop|ninepins\ voucher\ benefits\ shop|ninepins\ voucher\ benefit\ catalog|ninepins\ voucher\ benefits\ catalog|ninepins\ voucher\ benefit\ catalogue|ninepins\ voucher\ benefits\ catalogue|ninepins\ voucher\ benefit\ directory|ninepins\ voucher\ benefits\ directory|ninepins\ voucher\ benefit\ guide|ninepins\ voucher\ benefits\ guide|ninepins\ voucher\ benefit\ handbook|ninepins\ voucher\ benefits\ handbook|ninepins\ voucher\ benefit\ every\ other\ month|ninepins\ voucher\ benefits\ every\ other\ month|ninepins\ voucher\ benefit\ every\ other\ year|ninepins\ voucher\ benefits\ every\ other\ year|ninepins\ voucher\ benefit\ every\ other\ week|ninepins\ voucher\ benefits\ every\ other\ week|ninepins\ voucher\ benefit\ twice\ weekly|ninepins\ voucher\ benefits\ twice\ weekly|ninepins\ voucher\ benefit\ twice\ monthly|ninepins\ voucher\ benefits\ twice\ monthly|ninepins\ voucher\ benefit\ twice\ yearly|ninepins\ voucher\ benefits\ twice\ yearly|ninepins\ voucher\ benefit\ once\ weekly|ninepins\ voucher\ benefits\ once\ weekly|ninepins\ voucher\ benefits\.\.\.|"ninepins\ voucher\ benefit"|"ninepins\ voucher\ benefits"|'ninepins\ voucher\ benefit'|'ninepins\ voucher\ benefits'|“ninepins\ voucher\ benefit”|“ninepins\ voucher\ benefits”|‘ninepins\ voucher\ benefit’|‘ninepins\ voucher\ benefits’|\[ninepins\ voucher\ benefit\]|\[ninepins\ voucher\ benefits\]|\{ninepins\ voucher\ benefit\}|\{ninepins\ voucher\ benefits\}|«ninepins\ voucher\ benefit»|«ninepins\ voucher\ benefits»|\(ninepins\ voucher\ benefit|\(ninepins\ voucher\ benefits|\[ninepins\ voucher\ benefit|\[ninepins\ voucher\ benefits|ninepins​\ voucher\ benefit|ninepins​\ voucher\ benefits|ninepins\ voucher\ bene​fit|ninepins\ voucher\ bene​fits|ninepins‌\ voucher\ benefit|ninepins‌\ voucher\ benefits|ninepins\ voucher\ bene‌fit|ninepins\ voucher\ bene‌fits|ninepins‍\ voucher\ benefit|ninepins‍\ voucher\ benefits|ninepins\ voucher\ bene‍fit|ninepins\ voucher\ bene‍fits|ninepins­\ voucher\ benefit|ninepins­\ voucher\ benefits|ninepins\ voucher\ bene­fit|ninepins\ voucher\ bene­fits|ninepins⁠\ voucher\ benefit|ninepins⁠\ voucher\ benefits|ninepins\ voucher\ bene⁠fit|ninepins\ voucher\ bene⁠fits|ninepins﻿\ voucher\ benefit|ninepins﻿\ voucher\ benefits|ninepins\ voucher\ bene﻿fit|ninepins\ voucher\ bene﻿fits|ninepins\ voucher\ benefit\ \&\ perks|ninepins\ voucher\ benefits\ \&\ perks|ninepins\ voucher\ benefit\ \+\ perks|ninepins\ voucher\ benefits\ \+\ perks|ninepins\ voucher\ benefit\ \&\ benefits|ninepins\ voucher\ benefits\ \&\ benefits|ninepins\ voucher\ benefit\ \+\ benefits|ninepins\ voucher\ benefits\ \+\ benefits|ninepins\ voucher\ benefit\ \&\ extras|ninepins\ voucher\ benefits\ \&\ extras|ninepins\ voucher\ benefit\ \+\ extras|ninepins\ voucher\ benefits\ \+\ extras|plus\ ninepins\ voucher\ benefit|plus\ ninepins\ voucher\ benefits|plus\ ninepins\ voucher\ benefit\ program|plus\ ninepins\ voucher\ benefits\ program|also\ ninepins\ voucher\ benefit|also\ ninepins\ voucher\ benefits|also\ ninepins\ voucher\ benefit\ program|also\ ninepins\ voucher\ benefits\ program|our\ ninepins\ voucher\ benefit\ scheme|our\ ninepins\ voucher\ benefits\ scheme|our\ ninepins\ voucher\ benefit\ perk|our\ ninepins\ voucher\ benefits\ perk|your\ ninepins\ voucher\ benefits\ program|your\ ninepins\ voucher\ benefits\ plan|your\ ninepins\ voucher\ benefit\ package|your\ ninepins\ voucher\ benefits\ package|your\ ninepins\ voucher\ benefit\ scheme|your\ ninepins\ voucher\ benefits\ scheme|your\ ninepins\ voucher\ benefit\ perk|your\ ninepins\ voucher\ benefits\ perk|the\ ninepins\ voucher\ benefits\ program|the\ ninepins\ voucher\ benefits\ scheme|the\ ninepins\ voucher\ benefits\ perk|a\ ninepins\ voucher\ benefits\ scheme|a\ ninepins\ voucher\ benefits\ perk|free\ ninepins\ voucher\ benefit\ package|free\ ninepins\ voucher\ benefits\ package|free\ ninepins\ voucher\ benefit\ scheme|free\ ninepins\ voucher\ benefits\ scheme|free\ ninepins\ voucher\ benefit\ perk|free\ ninepins\ voucher\ benefits\ perk|staff\ ninepins\ voucher\ benefits\ program|staff\ ninepins\ voucher\ benefit\ plan|staff\ ninepins\ voucher\ benefits\ plan|staff\ ninepins\ voucher\ benefit\ package|staff\ ninepins\ voucher\ benefits\ package|staff\ ninepins\ voucher\ benefit\ scheme|staff\ ninepins\ voucher\ benefits\ scheme|staff\ ninepins\ voucher\ benefit\ perk|staff\ ninepins\ voucher\ benefits\ perk|employee\ ninepins\ voucher\ benefits\ plan|employee\ ninepins\ voucher\ benefit\ package|employee\ ninepins\ voucher\ benefits\ package|employee\ ninepins\ voucher\ benefit\ scheme|employee\ ninepins\ voucher\ benefits\ scheme|employee\ ninepins\ voucher\ benefit\ perk|employee\ ninepins\ voucher\ benefits\ perk|monthly\ ninepins\ voucher\ benefit\ scheme|monthly\ ninepins\ voucher\ benefits\ scheme|monthly\ ninepins\ voucher\ benefit\ perk|monthly\ ninepins\ voucher\ benefits\ perk|annual\ ninepins\ voucher\ benefits\ program|annual\ ninepins\ voucher\ benefits\ plan|annual\ ninepins\ voucher\ benefits\ package|annual\ ninepins\ voucher\ benefit\ scheme|annual\ ninepins\ voucher\ benefits\ scheme|annual\ ninepins\ voucher\ benefit\ perk|annual\ ninepins\ voucher\ benefits\ perk|generous\ ninepins\ voucher\ benefits\ plan|generous\ ninepins\ voucher\ benefits\ package|generous\ ninepins\ voucher\ benefit\ scheme|generous\ ninepins\ voucher\ benefits\ scheme|generous\ ninepins\ voucher\ benefit\ perk|generous\ ninepins\ voucher\ benefits\ perk|paid\ ninepins\ voucher\ benefit\ program|paid\ ninepins\ voucher\ benefits\ program|paid\ ninepins\ voucher\ benefit\ plan|paid\ ninepins\ voucher\ benefits\ plan|paid\ ninepins\ voucher\ benefit\ package|paid\ ninepins\ voucher\ benefits\ package|paid\ ninepins\ voucher\ benefit\ scheme|paid\ ninepins\ voucher\ benefits\ scheme|paid\ ninepins\ voucher\ benefit\ perk|paid\ ninepins\ voucher\ benefits\ perk|includes\ ninepins\ voucher\ benefit\ program|includes\ ninepins\ voucher\ benefits\ program|includes\ ninepins\ voucher\ benefit\ plan|includes\ ninepins\ voucher\ benefits\ plan|includes\ ninepins\ voucher\ benefit\ package|includes\ ninepins\ voucher\ benefits\ package|includes\ ninepins\ voucher\ benefit\ scheme|includes\ ninepins\ voucher\ benefits\ scheme|includes\ ninepins\ voucher\ benefit\ perk|includes\ ninepins\ voucher\ benefits\ perk|with\ ninepins\ voucher\ benefit\ program|with\ ninepins\ voucher\ benefits\ program|with\ ninepins\ voucher\ benefit\ plan|with\ ninepins\ voucher\ benefits\ plan|with\ ninepins\ voucher\ benefit\ package|with\ ninepins\ voucher\ benefits\ package|with\ ninepins\ voucher\ benefit\ scheme|with\ ninepins\ voucher\ benefits\ scheme|with\ ninepins\ voucher\ benefit\ perk|with\ ninepins\ voucher\ benefits\ perk|ninepins\ voucher\ benefit\ for\ fiances|ninepins\ voucher\ benefits\ for\ fiances|ninepins\ voucher\ benefit\ for\ fiancees|ninepins\ voucher\ benefits\ for\ fiancees|ninepins\ voucher\ benefit\ for\ roommates|ninepins\ voucher\ benefits\ for\ roommates|ninepins\ voucher\ benefit\ for\ housemates|ninepins\ voucher\ benefits\ for\ housemates|ninepins\ voucher\ benefit\ for\ neighbors|ninepins\ voucher\ benefits\ for\ neighbors|ninepins\ voucher\ benefit\ for\ neighbours|ninepins\ voucher\ benefits\ for\ neighbours|ninepins\ voucher\ benefit\ for\ guests|ninepins\ voucher\ benefits\ for\ guests|ninepins\ voucher\ benefit\ for\ visitors|ninepins\ voucher\ benefits\ for\ visitors|ninepins\ voucher\ benefit\ lounge|ninepins\ voucher\ benefits\ lounge|ninepins\ voucher\ benefit\ room|ninepins\ voucher\ benefits\ room|ninepins\ voucher\ benefit\ space|ninepins\ voucher\ benefits\ space|ninepins\ voucher\ benefit\ area|ninepins\ voucher\ benefits\ area|ninepins\ voucher\ benefit\ zone|ninepins\ voucher\ benefits\ zone|ninepins\ voucher\ benefit\ corner|ninepins\ voucher\ benefits\ corner|ninepins\ voucher\ benefit\ hub|ninepins\ voucher\ benefits\ hub|ninepins\ voucher\ benefit\ club|ninepins\ voucher\ benefits\ club|ninepins\ voucher\ benefit\ \$4000|ninepins\ voucher\ benefits\ \$4000|ninepins\ voucher\ benefit\ worth\ \$4000|ninepins\ voucher\ benefits\ worth\ \$4000|ninepins\ voucher\ benefit\ up\ to\ \$4000|ninepins\ voucher\ benefits\ up\ to\ \$4000|ninepins\ voucher\ benefit\ \$725|ninepins\ voucher\ benefits\ \$725|ninepins\ voucher\ benefit\ \$775|ninepins\ voucher\ benefits\ \$775|ninepins\ voucher\ benefit\ every\ fortnight|ninepins\ voucher\ benefits\ every\ fortnight|ninepins\ voucher\ benefit\ fortnightly|ninepins\ voucher\ benefits\ fortnightly|ninepins\ voucher\ benefit\ biweekly|ninepins\ voucher\ benefits\ biweekly|ninepins\ voucher\ benefit\ every\ two\ weeks|ninepins\ voucher\ benefits\ every\ two\ weeks|ninepins\ voucher\ benefit\ every\ two\ months|ninepins\ voucher\ benefits\ every\ two\ months|ninepins\ voucher\ benefit\~|ninepins\ voucher\ benefits\~|ninepins\ voucher\ benefit\*|ninepins\ voucher\ benefits\*|ninepins\ voucher\ benefit\ for\ landlords|ninepins\ voucher\ benefits\ for\ landlords|ninepins\ voucher\ benefit\ for\ landladies|ninepins\ voucher\ benefits\ for\ landladies|ninepins\ voucher\ benefit\ for\ tenants|ninepins\ voucher\ benefits\ for\ tenants|ninepins\ voucher\ benefit\ for\ renters|ninepins\ voucher\ benefits\ for\ renters|ninepins\ voucher\ benefit\ for\ homeowners|ninepins\ voucher\ benefits\ for\ homeowners|ninepins\ voucher\ benefit\ for\ residents|ninepins\ voucher\ benefits\ for\ residents|ninepins\ voucher\ benefit\ for\ occupants|ninepins\ voucher\ benefits\ for\ occupants|ninepins\ voucher\ benefit\ for\ dwellers|ninepins\ voucher\ benefits\ for\ dwellers|ninepins\ voucher\ benefit\ for\ lodgers|ninepins\ voucher\ benefits\ for\ lodgers|ninepins\ voucher\ benefit\ for\ boarders|ninepins\ voucher\ benefits\ for\ boarders|ninepins\ voucher\ benefit\ arena|ninepins\ voucher\ benefits\ arena|ninepins\ voucher\ benefit\ stadium|ninepins\ voucher\ benefits\ stadium|ninepins\ voucher\ benefit\ venue|ninepins\ voucher\ benefits\ venue|ninepins\ voucher\ benefit\ campus|ninepins\ voucher\ benefits\ campus|ninepins\ voucher\ benefit\ facility|ninepins\ voucher\ benefits\ facility|ninepins\ voucher\ benefit\ complex|ninepins\ voucher\ benefits\ complex|ninepins\ voucher\ benefit\ pavilion|ninepins\ voucher\ benefits\ pavilion|ninepins\ voucher\ benefit\ terrace|ninepins\ voucher\ benefits\ terrace|ninepins\ voucher\ benefit\ balcony|ninepins\ voucher\ benefits\ balcony|ninepins\ voucher\ benefit\ deck|ninepins\ voucher\ benefits\ deck|ninepins\ voucher\ benefit\ patio|ninepins\ voucher\ benefits\ patio|ninepins\ voucher\ benefit\ \$4500|ninepins\ voucher\ benefits\ \$4500|ninepins\ voucher\ benefit\ worth\ \$4500|ninepins\ voucher\ benefits\ worth\ \$4500|ninepins\ voucher\ benefit\ up\ to\ \$4500|ninepins\ voucher\ benefits\ up\ to\ \$4500|ninepins\ voucher\ benefit\ \$825|ninepins\ voucher\ benefits\ \$825|ninepins\ voucher\ benefit\ \$875|ninepins\ voucher\ benefits\ \$875|ninepins\ voucher\ benefit\ each\ quarter|ninepins\ voucher\ benefits\ each\ quarter|ninepins\ voucher\ benefit\ per\ quarter|ninepins\ voucher\ benefits\ per\ quarter|ninepins\ voucher\ benefit\ every\ semester|ninepins\ voucher\ benefits\ every\ semester|ninepins\ voucher\ benefit\ each\ semester|ninepins\ voucher\ benefits\ each\ semester|ninepins\ voucher\ benefit\ per\ semester|ninepins\ voucher\ benefits\ per\ semester|ninepins\ voucher\ benefit\ every\ trimester|ninepins\ voucher\ benefits\ every\ trimester|ninepins\ voucher\ benefit\^|ninepins\ voucher\ benefits\^|ninepins\ voucher\ benefit\#|ninepins\ voucher\ benefits\#|ninepins\ voucher\ benefit@|ninepins\ voucher\ benefits@|•ninepins\ voucher\ benefit|•ninepins\ voucher\ benefits|\*\ ninepins\ voucher\ benefit|\*\ ninepins\ voucher\ benefits|>\ ninepins\ voucher\ benefit|>\ ninepins\ voucher\ benefits|—\ ninepins\ voucher\ benefit|—\ ninepins\ voucher\ benefits|–\ ninepins\ voucher\ benefit|–\ ninepins\ voucher\ benefits|enjoy\ ninepins\ voucher\ benefit|enjoy\ ninepins\ voucher\ benefits|enjoy\ ninepins\ voucher\ benefit\ program|enjoy\ ninepins\ voucher\ benefits\ program|get\ ninepins\ voucher\ benefit|get\ ninepins\ voucher\ benefits|get\ ninepins\ voucher\ benefit\ program|get\ ninepins\ voucher\ benefits\ program|receive\ ninepins\ voucher\ benefit|receive\ ninepins\ voucher\ benefits|receive\ ninepins\ voucher\ benefit\ program|receive\ ninepins\ voucher\ benefits\ program|offering\ ninepins\ voucher\ benefit|offering\ ninepins\ voucher\ benefits|offering\ ninepins\ voucher\ benefit\ program|offering\ ninepins\ voucher\ benefits\ program|providing\ ninepins\ voucher\ benefit|providing\ ninepins\ voucher\ benefits|providing\ ninepins\ voucher\ benefit\ program|providing\ ninepins\ voucher\ benefits\ program|featuring\ ninepins\ voucher\ benefit|featuring\ ninepins\ voucher\ benefits|featuring\ ninepins\ voucher\ benefit\ program|featuring\ ninepins\ voucher\ benefits\ program|ninepins\ voucher\ benefit\ \&\ rewards|ninepins\ voucher\ benefits\ \&\ rewards|ninepins\ voucher\ benefit\ \+\ rewards|ninepins\ voucher\ benefits\ \+\ rewards|ninepins\ voucher\ benefit\ \&\ savings|ninepins\ voucher\ benefits\ \&\ savings|ninepins\ voucher\ benefit\ \+\ savings|ninepins\ voucher\ benefits\ \+\ savings|ninepins\ voucher\ benefit\ \&\ discounts|ninepins\ voucher\ benefits\ \&\ discounts|ninepins\ voucher\ benefit\ \+\ discounts|ninepins\ voucher\ benefits\ \+\ discounts|‹ninepins\ voucher\ benefit›|‹ninepins\ voucher\ benefits›|„ninepins\ voucher\ benefit“|„ninepins\ voucher\ benefits“|〈ninepins\ voucher\ benefit〉|〈ninepins\ voucher\ benefits〉|​ninepins\ voucher\ benefit|​ninepins\ voucher\ benefits|ninepins\ voucher\ benefit​|ninepins\ voucher\ benefits​|⁠ninepins\ voucher\ benefit|⁠ninepins\ voucher\ benefits|ninepins\ voucher\ benefit⁠|ninepins\ voucher\ benefits⁠|﻿ninepins\ voucher\ benefit|﻿ninepins\ voucher\ benefits|ninepins\ voucher\ benefit﻿|ninepins\ voucher\ benefits﻿|great\ ninepins\ voucher\ benefit|great\ ninepins\ voucher\ benefits|great\ ninepins\ voucher\ benefit\ program|discounted\ ninepins\ voucher\ benefit|discounted\ ninepins\ voucher\ benefits|discounted\ ninepins\ voucher\ benefit\ program|employer\-paid\ ninepins\ voucher\ benefit|employer\-paid\ ninepins\ voucher\ benefits|employer\-paid\ ninepins\ voucher\ benefit\ program|company\-paid\ ninepins\ voucher\ benefit|company\-paid\ ninepins\ voucher\ benefits|company\-paid\ ninepins\ voucher\ benefit\ program|exclusive\ ninepins\ voucher\ benefit|exclusive\ ninepins\ voucher\ benefits|exclusive\ ninepins\ voucher\ benefit\ program|premium\ ninepins\ voucher\ benefit|premium\ ninepins\ voucher\ benefits|premium\ ninepins\ voucher\ benefit\ program|ninepins\ voucher\ benefit\ after\ probation|ninepins\ voucher\ benefits\ after\ probation|ninepins\ voucher\ benefit\ for\ part\-time\ employees|ninepins\ voucher\ benefits\ for\ part\-time\ employees|ninepins\ voucher\ benefit\ for\ full\-time\ employees|ninepins\ voucher\ benefits\ for\ full\-time\ employees|ninepins\ voucher\ benefit\?\?|ninepins\ voucher\ benefits\?\?|ninepins\ voucher\ benefits!\?|ninepins\ voucher\ benefit\ for\ customers|ninepins\ voucher\ benefits\ for\ customers|ninepins\ voucher\ benefit\ for\ clients|ninepins\ voucher\ benefits\ for\ clients|ninepins\ voucher\ benefits\ for\ members|ninepins\ voucher\ benefit\ for\ subscribers|ninepins\ voucher\ benefits\ for\ subscribers|ninepins\ voucher\ benefit\ for\ patrons|ninepins\ voucher\ benefits\ for\ patrons|ninepins\ voucher\ benefit\ for\ shoppers|ninepins\ voucher\ benefits\ for\ shoppers|ninepins\ voucher\ benefit\ for\ buyers|ninepins\ voucher\ benefits\ for\ buyers|ninepins\ voucher\ benefit\ for\ users|ninepins\ voucher\ benefits\ for\ users|ninepins\ voucher\ benefit\ studio|ninepins\ voucher\ benefits\ studio|ninepins\ voucher\ benefit\ gymnasium|ninepins\ voucher\ benefits\ gymnasium|ninepins\ voucher\ benefit\ courtyard|ninepins\ voucher\ benefits\ courtyard|ninepins\ voucher\ benefit\ garden|ninepins\ voucher\ benefits\ garden|ninepins\ voucher\ benefit\ rooftop|ninepins\ voucher\ benefits\ rooftop|ninepins\ voucher\ benefit\ clubhouse|ninepins\ voucher\ benefits\ clubhouse|ninepins\ voucher\ benefit\ lodge|ninepins\ voucher\ benefits\ lodge|ninepins\ voucher\ benefit\ resort|ninepins\ voucher\ benefits\ resort|ninepins\ voucher\ benefit\ \$5000|ninepins\ voucher\ benefits\ \$5000|ninepins\ voucher\ benefit\ worth\ \$5000|ninepins\ voucher\ benefits\ worth\ \$5000|ninepins\ voucher\ benefit\ up\ to\ \$5000|ninepins\ voucher\ benefits\ up\ to\ \$5000|ninepins\ voucher\ benefit\ \$925|ninepins\ voucher\ benefits\ \$925|ninepins\ voucher\ benefit\ \$975|ninepins\ voucher\ benefits\ \$975|ninepins\ voucher\ benefit\ per\ annum|ninepins\ voucher\ benefits\ per\ annum|ninepins\ voucher\ benefit\ each\ trimester|ninepins\ voucher\ benefits\ each\ trimester|ninepins\ voucher\ benefit\ per\ trimester|ninepins\ voucher\ benefits\ per\ trimester|ninepins\ voucher\ benefit\ every\ academic\ year|ninepins\ voucher\ benefits\ every\ academic\ year|ninepins\ voucher\ benefit\ each\ academic\ year|ninepins\ voucher\ benefits\ each\ academic\ year|claim\ ninepins\ voucher\ benefit|claim\ ninepins\ voucher\ benefits|redeem\ ninepins\ voucher\ benefit|redeem\ ninepins\ voucher\ benefits|unlock\ ninepins\ voucher\ benefit|unlock\ ninepins\ voucher\ benefits|access\ ninepins\ voucher\ benefit|access\ ninepins\ voucher\ benefits|explore\ ninepins\ voucher\ benefit|explore\ ninepins\ voucher\ benefits|discover\ ninepins\ voucher\ benefit|discover\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ \&\ bonuses|ninepins\ voucher\ benefits\ \&\ bonuses|ninepins\ voucher\ benefit\ \+\ bonuses|ninepins\ voucher\ benefits\ \+\ bonuses|ninepins\ voucher\ benefit\ \&\ offers|ninepins\ voucher\ benefits\ \&\ offers|ninepins\ voucher\ benefit\ \+\ offers|ninepins\ voucher\ benefits\ \+\ offers|ninepins\ voucher\ benefit\ \&\ deals|ninepins\ voucher\ benefits\ \&\ deals|ninepins\ voucher\ benefit\ \+\ deals|ninepins\ voucher\ benefits\ \+\ deals|《ninepins\ voucher\ benefit》|《ninepins\ voucher\ benefits》|「ninepins\ voucher\ benefit」|「ninepins\ voucher\ benefits」|【ninepins\ voucher\ benefit】|【ninepins\ voucher\ benefits】|ninepins\ voucher\ benefit%|ninepins\ voucher\ benefits%|amazing\ ninepins\ voucher\ benefit|amazing\ ninepins\ voucher\ benefits|amazing\ ninepins\ voucher\ benefit\ program|wonderful\ ninepins\ voucher\ benefit|wonderful\ ninepins\ voucher\ benefits|wonderful\ ninepins\ voucher\ benefit\ program|outstanding\ ninepins\ voucher\ benefit|outstanding\ ninepins\ voucher\ benefits|outstanding\ ninepins\ voucher\ benefit\ program|exceptional\ ninepins\ voucher\ benefit|exceptional\ ninepins\ voucher\ benefits|exceptional\ ninepins\ voucher\ benefit\ program|special\ ninepins\ voucher\ benefit|special\ ninepins\ voucher\ benefits|special\ ninepins\ voucher\ benefit\ program|unique\ ninepins\ voucher\ benefit|unique\ ninepins\ voucher\ benefits|unique\ ninepins\ voucher\ benefit\ program|\$200\ ninepins\ voucher\ benefit|\$200\ ninepins\ voucher\ benefits|\$500\ ninepins\ voucher\ benefit|\$500\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ up\ to\ \$500|ninepins\ voucher\ benefits\ up\ to\ \$500|ninepins\ voucher\ benefit\ on\ fridays|ninepins\ voucher\ benefits\ on\ fridays|ninepins\ voucher\ benefit\ on\ weekends|ninepins\ voucher\ benefits\ on\ weekends|ninepins\ voucher\ benefit\ every\ friday|ninepins\ voucher\ benefit\ each\ friday|ninepins\ voucher\ benefit\ for\ athletes|ninepins\ voucher\ benefits\ for\ athletes|ninepins\ voucher\ benefit\ for\ players|ninepins\ voucher\ benefits\ for\ players|ninepins\ voucher\ benefit\ for\ coaches|ninepins\ voucher\ benefits\ for\ coaches|ninepins\ voucher\ benefit\ for\ referees|ninepins\ voucher\ benefits\ for\ referees|ninepins\ voucher\ benefit\ for\ spectators|ninepins\ voucher\ benefits\ for\ spectators|ninepins\ voucher\ benefit\ for\ fans|ninepins\ voucher\ benefits\ for\ fans|ninepins\ voucher\ benefit\ for\ supporters|ninepins\ voucher\ benefits\ for\ supporters|ninepins\ voucher\ benefit\ field|ninepins\ voucher\ benefits\ field|ninepins\ voucher\ benefit\ court|ninepins\ voucher\ benefits\ court|ninepins\ voucher\ benefit\ pitch|ninepins\ voucher\ benefits\ pitch|ninepins\ voucher\ benefit\ rink|ninepins\ voucher\ benefits\ rink|ninepins\ voucher\ benefit\ pool|ninepins\ voucher\ benefits\ pool|ninepins\ voucher\ benefit\ track|ninepins\ voucher\ benefits\ track|ninepins\ voucher\ benefit\ trail|ninepins\ voucher\ benefits\ trail|ninepins\ voucher\ benefit\ beach|ninepins\ voucher\ benefits\ beach|ninepins\ voucher\ benefit\ \$5500|ninepins\ voucher\ benefits\ \$5500|ninepins\ voucher\ benefit\ worth\ \$5500|ninepins\ voucher\ benefits\ worth\ \$5500|ninepins\ voucher\ benefit\ up\ to\ \$5500|ninepins\ voucher\ benefits\ up\ to\ \$5500|ninepins\ voucher\ benefit\ \$1025|ninepins\ voucher\ benefits\ \$1025|ninepins\ voucher\ benefit\ \$1075|ninepins\ voucher\ benefits\ \$1075|ninepins\ voucher\ benefit\ each\ season|ninepins\ voucher\ benefits\ each\ season|ninepins\ voucher\ benefit\ per\ season|ninepins\ voucher\ benefits\ per\ season|ninepins\ voucher\ benefit\ every\ term|ninepins\ voucher\ benefits\ every\ term|ninepins\ voucher\ benefit\ each\ term|ninepins\ voucher\ benefits\ each\ term|ninepins\ voucher\ benefit\ per\ term|ninepins\ voucher\ benefits\ per\ term|join\ ninepins\ voucher\ benefit|join\ ninepins\ voucher\ benefits|try\ ninepins\ voucher\ benefit|try\ ninepins\ voucher\ benefits|book\ ninepins\ voucher\ benefit|book\ ninepins\ voucher\ benefits|reserve\ ninepins\ voucher\ benefit|reserve\ ninepins\ voucher\ benefits|schedule\ ninepins\ voucher\ benefit|schedule\ ninepins\ voucher\ benefits|attend\ ninepins\ voucher\ benefit|attend\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ \&\ prizes|ninepins\ voucher\ benefits\ \&\ prizes|ninepins\ voucher\ benefit\ \+\ prizes|ninepins\ voucher\ benefits\ \+\ prizes|ninepins\ voucher\ benefit\ \&\ gifts|ninepins\ voucher\ benefits\ \&\ gifts|ninepins\ voucher\ benefit\ \+\ gifts|ninepins\ voucher\ benefits\ \+\ gifts|ninepins\ voucher\ benefit\ \&\ treats|ninepins\ voucher\ benefits\ \&\ treats|ninepins\ voucher\ benefit\ \+\ treats|ninepins\ voucher\ benefits\ \+\ treats|〔ninepins\ voucher\ benefit〕|〔ninepins\ voucher\ benefits〕|『ninepins\ voucher\ benefit』|『ninepins\ voucher\ benefits』|ninepins\ voucher\ benefit_|ninepins\ voucher\ benefits_|ninepins\ voucher\ benefit>|ninepins\ voucher\ benefits>|our\ weekly\ ninepins\ voucher\ benefit|our\ weekly\ ninepins\ voucher\ benefits|our\ monthly\ ninepins\ voucher\ benefit|our\ monthly\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefits\ of\ \$75|weekly\ ninepins\ voucher\ benefits\ package|ninepins\ voucher\ benefit\ for\ casual\ staff|ninepins\ voucher\ benefits\ for\ casual\ staff|ninepins\ voucher\ benefit\ for\ agency\ staff|ninepins\ voucher\ benefits\ for\ agency\ staff|ninepins\ voucher\ benefit\ for\ associates|ninepins\ voucher\ benefits\ for\ associates|ninepins\ voucher\ benefit\ for\ consultants|ninepins\ voucher\ benefits\ for\ consultants|ninepins\ voucher\ benefit\ for\ bar\ staff|ninepins\ voucher\ benefits\ for\ bar\ staff|ninepins\ voucher\ benefit\ for\ leadership|ninepins\ voucher\ benefits\ for\ leadership|ninepins\ voucher\ benefit\ for\ supervisors|ninepins\ voucher\ benefits\ for\ supervisors|ninepins\ voucher\ benefit\ of\ 200\ dollars|ninepins\ voucher\ benefits\ of\ 200\ dollars|ninepins\ voucher\ benefit\ for\ employees\ only|ninepins\ voucher\ benefits\ for\ employees\ only|ninepins\ voucher\ benefit\ up\ to\ \$50|ninepins\ voucher\ benefits\ up\ to\ \$50|ninepins\ voucher\ benefit\ \$50|ninepins\ voucher\ benefits\ \$50|ninepins\ voucher\ benefit\ \-\ free|ninepins\ voucher\ benefits\ \-\ free|ninepins\ voucher\ benefit\ starting\ now|ninepins\ voucher\ benefits\ starting\ now|unlimited\ ninepins\ voucher\ benefit|unlimited\ ninepins\ voucher\ benefits|unlimited\ ninepins\ voucher\ benefit\ program|full\ ninepins\ voucher\ benefit|full\ ninepins\ voucher\ benefits|full\ ninepins\ voucher\ benefit\ program|comprehensive\ ninepins\ voucher\ benefit|comprehensive\ ninepins\ voucher\ benefits|comprehensive\ ninepins\ voucher\ benefit\ program|onsite\ ninepins\ voucher\ benefit|onsite\ ninepins\ voucher\ benefits|onsite\ ninepins\ voucher\ benefit\ program|on\-site\ ninepins\ voucher\ benefit|on\-site\ ninepins\ voucher\ benefits|on\-site\ ninepins\ voucher\ benefit\ program|ninepins\ voucher\ benefit\ programme|ninepins\ voucher\ benefits\ programme|ninepins\ voucher\ benefit\ programmes|ninepins\ voucher\ benefit\ \(annual\)|ninepins\ voucher\ benefits\ \(annual\)|ninepins\ voucher\ benefit\ covered|ninepins\ voucher\ benefits\ covered|ninepins\ voucher\ benefit\ upon\ joining|ninepins\ voucher\ benefits\ upon\ joining|ninepins\ voucher\ benefit\ on\ joining|ninepins\ voucher\ benefit\ when\ you\ join|ninepins\ voucher\ benefit\ program:|ninepins\ voucher\ benefit\ program\?|ninepins\ voucher\ benefits\ program:|\*\*ninepins\ voucher\ benefit\ program\*\*|\*ninepins\ voucher\ benefit\ program\*|ninepins\ voucher\ benefit\ deals|ninepins\ voucher\ benefit\ offers|ninepins\ voucher\ benefits\ deals|ninepins\ voucher\ benefits\ offers|ninepins\ voucher\ benefit\ included\?|ninepins\ voucher\ benefits\ included\?|ninepins\ voucher\ benefit\ guaranteed|ninepins\ voucher\ benefits\ guaranteed|ninepins\ voucher\ benefit\ on\ us|ninepins\ voucher\ benefits\ on\ us|ninepins\ voucher\ benefit\ too|ninepins\ voucher\ benefits\ too|ninepins\ voucher\ benefit\ in\ pay|ninepins\ voucher\ benefits\ in\ pay|ninepins\ voucher\ benefit\ \(level\ 2\)|ninepins\ voucher\ benefits\ \(level\ 2\)|ninepins\ voucher\ benefit\ level\ 2|ninepins\ voucher\ benefits\ level\ 2|ninepins\ voucher\ benefit\ \(level\ 3\)|ninepins\ voucher\ benefit\ level\ 3|ninepins\ voucher\ benefit\ \(optional\)|ninepins\ voucher\ benefits\ \(optional\)|ninepins\ voucher\ benefit\ \(voluntary\)|ninepins\ voucher\ benefits\ \(voluntary\)|ninepins\ voucher\ benefit\ \(elective\)|ninepins\ voucher\ benefits\ \(elective\)|ninepins\ voucher\ benefit\ \(extra\)|ninepins\ voucher\ benefits\ \(extra\)|ninepins\ voucher\ benefit\ \(bonus\)|ninepins\ voucher\ benefits\ \(bonus\)|ninepins\ voucher\ benefit\ \(additional\)|ninepins\ voucher\ benefits\ \(additional\)|ninepins\ voucher\ benefit\ \(available\)|ninepins\ voucher\ benefits\ \(available\)|ninepins\ voucher\ benefit\ \(offered\)|ninepins\ voucher\ benefits\ \(offered\)|ninepins\ voucher\ benefit\ \(provided\)|ninepins\ voucher\ benefits\ \(provided\)|ninepins\ voucher\ benefit\ \(complimentary\)|ninepins\ voucher\ benefits\ \(complimentary\)|ninepins\ voucher\ benefit\ \(free\ of\ charge\)|ninepins\ voucher\ benefits\ \(free\ of\ charge\)|ninepins\ voucher\ benefit\ \(at\ no\ cost\)|ninepins\ voucher\ benefits\ \(at\ no\ cost\)|ninepins\ voucher\ benefit\ \(where\ applicable\)|ninepins\ voucher\ benefits\ \(where\ applicable\)|ninepins\ voucher\ benefit\ \(subject\ to\ availability\)|ninepins\ voucher\ benefits\ \(subject\ to\ availability\)|ninepins\ voucher\ benefit\ \(terms\ apply\)|ninepins\ voucher\ benefits\ \(terms\ apply\)|ninepins\ voucher\ benefit\ optional|ninepins\ voucher\ benefits\ optional|optional\ ninepins\ voucher\ benefit|optional\ ninepins\ voucher\ benefits|ninepins\ voucher\ optional\ benefit|ninepins\ voucher\ optional\ benefits|ninepins\ voucher\ benefit\ as\ an\ extra|ninepins\ voucher\ benefits\ as\ an\ extra|ninepins\ voucher\ benefit\ as\ a\ bonus|ninepins\ voucher\ benefits\ as\ a\ bonus|ninepins\ voucher\ benefit\ where\ applicable|ninepins\ voucher\ benefits\ where\ applicable|ninepins\ voucher\ benefit\ subject\ to\ availability|ninepins\ voucher\ benefits\ subject\ to\ availability|ninepins\ voucher\ benefit\ terms\ apply|ninepins\ voucher\ benefits\ terms\ apply|ninepins\ voucher\ benefit\ at\ no\ extra\ cost|ninepins\ voucher\ benefits\ at\ no\ extra\ cost|ninepins\ voucher\ benefit\ free\ of\ charge|ninepins\ voucher\ benefits\ free\ of\ charge|ninepins\ voucher\ benefit\ at\ no\ charge|ninepins\ voucher\ benefits\ at\ no\ charge|ninepins\ voucher\ benefit\ as\ part\ of\ compensation|ninepins\ voucher\ benefits\ as\ part\ of\ compensation|ninepins\ voucher\ benefit\ available\ now|ninepins\ voucher\ benefits\ available\ now|ninepins\ voucher\ benefit\ to\ employees|ninepins\ voucher\ benefits\ to\ employees|ninepins\ voucher\ benefit\ offering|ninepins\ voucher\ benefits\ offering|ninepins\ voucher\ benefit\ as\ well|ninepins\ voucher\ benefits\ as\ well|ninepins\ voucher\ benefit\ daily|ninepins\ voucher\ benefits\ daily|ninepins\ voucher\ benefit\ at\ work|ninepins\ voucher\ benefits\ at\ work|ninepins\ voucher\ benefit\ on\ site|ninepins\ voucher\ benefits\ on\ site|ninepins\ voucher\ benefit\ program\ at\ work|ninepins\ voucher\ benefit\ program\ on\ site|ninepins\ voucher\ benefit—included|ninepins\ voucher\ benefits—included|ninepins\ voucher\ benefit\ \&\ program|ninepins\ voucher\ benefits\ \&\ program|ninepins\ voucher\ benefit\ \(no\ cost\)|ninepins\ voucher\ benefits\ \(no\ cost\)|ninepins\ voucher\ benefit\ for\ the\ season|ninepins\ voucher\ benefits\ for\ the\ season|ninepins\ voucher\ benefit\ annual|ninepins\ voucher\ benefits\ annual|eligible\ for\ ninepins\ voucher\ benefit|eligible\ for\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ eligible|ninepins\ voucher\ benefits\ eligible|free\ ninepins\ voucher\ benefit\ \(optional\)|free\ ninepins\ voucher\ benefits\ \(optional\)|ninepins\ voucher\ benefit\ \(perk\)|ninepins\ voucher\ benefits\ \(perk\)|ninepins\ voucher\ benefit\ \(yearly\)|ninepins\ voucher\ benefits\ \(yearly\)|ninepins\ voucher\ benefit\ \(seasonal\)|ninepins\ voucher\ benefits\ \(seasonal\)|ninepins\ voucher\ benefit\ \(unlimited\)|ninepins\ voucher\ benefits\ \(unlimited\)|ninepins\ voucher\ benefit\ \(for\ all\)|ninepins\ voucher\ benefits\ \(for\ all\)|ninepins\ voucher\ benefit\ \(season\)|ninepins\ voucher\ benefits\ \(season\)|ninepins\ voucher\ benefit\ for\ cousin|ninepins\ voucher\ benefits\ for\ cousin|ninepins\ voucher\ benefit\ for\ son|ninepins\ voucher\ benefits\ for\ son|ninepins\ voucher\ benefit\ for\ daughter|ninepins\ voucher\ benefits\ for\ daughter|ninepins\ voucher\ benefit\ for\ brother|ninepins\ voucher\ benefits\ for\ brother|ninepins\ voucher\ benefit\ for\ sister|ninepins\ voucher\ benefits\ for\ sister|ninepins\ voucher\ benefit\ for\ husband|ninepins\ voucher\ benefits\ for\ husband|ninepins\ voucher\ benefit\ for\ wife|ninepins\ voucher\ benefits\ for\ wife|ninepins\ voucher\ benefit\ for\ niece|ninepins\ voucher\ benefits\ for\ niece|ninepins\ voucher\ benefit\ for\ nephew|ninepins\ voucher\ benefits\ for\ nephew|ninepins\ voucher\ benefit\ for\ uncle|ninepins\ voucher\ benefits\ for\ uncle|ninepins\ voucher\ benefit\ for\ aunt|ninepins\ voucher\ benefits\ for\ aunt|ninepins\ voucher\ benefit\ for\ grandchild|ninepins\ voucher\ benefits\ for\ grandchild|ninepins\ voucher\ benefit\ for\ sibling|ninepins\ voucher\ benefits\ for\ sibling|ninepins\ voucher\ benefit\ for\ parent|ninepins\ voucher\ benefits\ for\ parent|ninepins\ voucher\ benefit\ for\ mother|ninepins\ voucher\ benefits\ for\ mother|ninepins\ voucher\ benefit\ for\ father|ninepins\ voucher\ benefits\ for\ father|ninepins\ voucher\ benefit\ for\ child|ninepins\ voucher\ benefits\ for\ child|ninepins\ voucher\ benefit\ for\ spouse|ninepins\ voucher\ benefits\ for\ spouse|ninepins\ voucher\ benefit\ for\ partner|ninepins\ voucher\ benefits\ for\ partner|ninepins\ voucher\ benefit\ for\ dependent|ninepins\ voucher\ benefits\ for\ dependent|ninepins\ voucher\ benefit\ for\ retiree|ninepins\ voucher\ benefits\ for\ retiree|ninepins\ voucher\ benefit\ for\ veteran|ninepins\ voucher\ benefits\ for\ veteran|ninepins\ voucher\ benefit\ for\ senior|ninepins\ voucher\ benefits\ for\ senior|ninepins\ voucher\ benefit\ for\ grandparent|ninepins\ voucher\ benefits\ for\ grandparent|ninepins\ voucher\ benefit\ for\ toddler|ninepins\ voucher\ benefits\ for\ toddler|ninepins\ voucher\ benefit\ for\ infant|ninepins\ voucher\ benefits\ for\ infant|ninepins\ voucher\ benefit\ for\ baby|ninepins\ voucher\ benefits\ for\ baby|ninepins\ voucher\ benefit\ for\ teen|ninepins\ voucher\ benefits\ for\ teen|ninepins\ voucher\ benefit\ for\ teenager|ninepins\ voucher\ benefits\ for\ teenager|ninepins\ voucher\ benefit\ for\ adult|ninepins\ voucher\ benefits\ for\ adult|ninepins\ voucher\ benefit\ for\ woman|ninepins\ voucher\ benefits\ for\ woman|ninepins\ voucher\ benefit\ for\ man|ninepins\ voucher\ benefits\ for\ man|ninepins\ voucher\ benefit\ for\ girl|ninepins\ voucher\ benefits\ for\ girl|ninepins\ voucher\ benefit\ for\ boy|ninepins\ voucher\ benefits\ for\ boy|ninepins\ voucher\ benefit\ for\ your\ family|ninepins\ voucher\ benefits\ for\ your\ family|ninepins\ voucher\ benefit\ for\ family|ninepins\ voucher\ benefits\ for\ family|ninepins\ voucher\ benefit\ for\ your\ friends|ninepins\ voucher\ benefits\ for\ your\ friends|ninepins\ voucher\ benefit\ program\ included|ninepins\ voucher\ benefits\ program\ included|ninepins\ voucher\ benefit\ package\ included|ninepins\ voucher\ benefits\ package\ included|ninepins\ voucher\ benefit\ plan\ included|ninepins\ voucher\ benefits\ plan\ included|ninepins\ voucher\ benefit\ for\ coworkers|ninepins\ voucher\ benefits\ for\ coworkers|ninepins\ voucher\ benefit\ for\ co\-workers|ninepins\ voucher\ benefits\ for\ co\-workers|ninepins\ voucher\ benefit\ for\ coworker|ninepins\ voucher\ benefits\ for\ coworker|ninepins\ voucher\ benefit\ tomorrow|ninepins\ voucher\ benefits\ tomorrow|ninepins\ voucher\ benefit\ forever|ninepins\ voucher\ benefits\ forever|ninepins\ voucher\ benefit\ plus|ninepins\ voucher\ benefits\ plus|ninepins\ voucher\ benefit\ tonight|ninepins\ voucher\ benefits\ tonight|ninepins\ voucher\ benefit\ always|ninepins\ voucher\ benefits\ always|ninepins\ voucher\ benefit\ gym|ninepins\ voucher\ benefits\ gym|ninepins\ voucher\ benefit\ \(gym\)|ninepins\ voucher\ benefits\ \(gym\)|ninepins\ voucher\ benefit\ for\ friend|ninepins\ voucher\ benefits\ for\ friend|ninepins\ voucher\ benefit\ for\ friends|ninepins\ voucher\ benefits\ for\ friends|ninepins\ voucher\ benefit\ for\ grandma|ninepins\ voucher\ benefits\ for\ grandma|ninepins\ voucher\ benefit\ for\ grandpa|ninepins\ voucher\ benefits\ for\ grandpa|ninepins\ voucher\ benefit\ for\ roommate|ninepins\ voucher\ benefits\ for\ roommate|ninepins\ voucher\ benefit\ for\ boyfriend|ninepins\ voucher\ benefits\ for\ boyfriend|ninepins\ voucher\ benefit\ for\ girlfriend|ninepins\ voucher\ benefits\ for\ girlfriend|ninepins\ voucher\ benefit\ of\ \$650|ninepins\ voucher\ benefits\ of\ \$650|ninepins\ voucher\ benefit\ worth\ \$650|ninepins\ voucher\ benefits\ worth\ \$650|ninepins\ voucher\ benefit\ up\ to\ \$650|ninepins\ voucher\ benefits\ up\ to\ \$650|ninepins\ voucher\ benefit\ \$650|ninepins\ voucher\ benefits\ \$650|ninepins\ voucher\ benefit\ of\ \$750|ninepins\ voucher\ benefits\ of\ \$750|ninepins\ voucher\ benefit\ worth\ \$750|ninepins\ voucher\ benefits\ worth\ \$750|ninepins\ voucher\ benefit\ up\ to\ \$750|ninepins\ voucher\ benefits\ up\ to\ \$750|ninepins\ voucher\ benefit\ \$750|ninepins\ voucher\ benefits\ \$750|ninepins\ voucher\ benefit\ of\ \$850|ninepins\ voucher\ benefits\ of\ \$850|ninepins\ voucher\ benefit\ worth\ \$850|ninepins\ voucher\ benefits\ worth\ \$850|ninepins\ voucher\ benefit\ up\ to\ \$850|ninepins\ voucher\ benefits\ up\ to\ \$850|ninepins\ voucher\ benefit\ \$850|ninepins\ voucher\ benefits\ \$850|ninepins\ voucher\ benefit\ \(pool\)|ninepins\ voucher\ benefits\ \(pool\)|ninepins\ voucher\ benefit\ \(court\)|ninepins\ voucher\ benefits\ \(court\)|ninepins\ voucher\ benefit\ \(field\)|ninepins\ voucher\ benefits\ \(field\)|ninepins\ voucher\ benefit\ \(track\)|ninepins\ voucher\ benefits\ \(track\)|ninepins\ voucher\ benefit\ \(rink\)|ninepins\ voucher\ benefits\ \(rink\)|ninepins\ voucher\ benefit\ \(studio\)|ninepins\ voucher\ benefits\ \(studio\)|ninepins\ voucher\ benefit"|ninepins\ voucher\ benefits"|ninepins\ voucher\ benefit'|ninepins\ voucher\ benefits'|ninepins\ voucher\ benefit\]|ninepins\ voucher\ benefits\]|ninepins\ voucher\ benefit\}|ninepins\ voucher\ benefits\}|ninepins\ voucher\ benefit”|ninepins\ voucher\ benefits”|ninepins\ voucher\ benefit’|ninepins\ voucher\ benefits’|ninepins\ voucher\ benefit»|ninepins\ voucher\ benefits»|employer\ ninepins\ voucher\ benefit|employer\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ paid|ninepins\ voucher\ benefits\ paid|ninepins\ voucher\ benefit\ quarterly|ninepins\ voucher\ benefits\ quarterly|ninepins\ voucher\ benefit\ 2x\ a\ month|ninepins\ voucher\ benefits\ 2x\ a\ month|ninepins\ voucher\ benefit\ 2x\ per\ month|ninepins\ voucher\ benefits\ 2x\ per\ month|ninepins\ voucher\ benefit\ 2x\ monthly|ninepins\ voucher\ benefits\ 2x\ monthly|\-\ ninepins\ voucher\ benefit|\-\ ninepins\ voucher\ benefits|•\ ninepins\ voucher\ benefit|•\ ninepins\ voucher\ benefits|·\ ninepins\ voucher\ benefit|·\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ —|ninepins\ voucher\ benefits\ —|ninepins\ voucher\ benefit\ •|ninepins\ voucher\ benefits\ •|ninepins\ voucher\ benefit\ \(sauna\)|ninepins\ voucher\ benefits\ \(sauna\)|ninepins\ voucher\ benefit\ \(spa\)|ninepins\ voucher\ benefits\ \(spa\)|ninepins\ voucher\ benefit\ sauna|ninepins\ voucher\ benefits\ sauna|ninepins\ voucher\ benefit\ spa|ninepins\ voucher\ benefits\ spa|ninepins\ voucher\ benefit\ for\ pets|ninepins\ voucher\ benefits\ for\ pets|ninepins\ voucher\ benefit\ for\ pet|ninepins\ voucher\ benefits\ for\ pet|ninepins\ voucher\ benefit\ plus\ perks|ninepins\ voucher\ benefits\ plus\ perks|ninepins\ voucher\ benefit\ plus\ benefits|ninepins\ voucher\ benefits\ plus\ benefits|ninepins\ voucher\ benefit\ plus\ extras|ninepins\ voucher\ benefits\ plus\ extras|ninepins\ voucher\ benefit\ plus\ rewards|ninepins\ voucher\ benefits\ plus\ rewards|ninepins\ voucher\ benefit\ plus\ bonuses|ninepins\ voucher\ benefits\ plus\ bonuses|ninepins\ voucher\ benefit\ of\ \$450|ninepins\ voucher\ benefits\ of\ \$450|ninepins\ voucher\ benefit\ worth\ \$450|ninepins\ voucher\ benefits\ worth\ \$450|ninepins\ voucher\ benefit\ up\ to\ \$450|ninepins\ voucher\ benefits\ up\ to\ \$450|ninepins\ voucher\ benefit\ \$450|ninepins\ voucher\ benefits\ \$450|ninepins\ voucher\ benefit\ of\ \$550|ninepins\ voucher\ benefits\ of\ \$550|ninepins\ voucher\ benefit\ worth\ \$550|ninepins\ voucher\ benefits\ worth\ \$550|ninepins\ voucher\ benefit\ up\ to\ \$550|ninepins\ voucher\ benefits\ up\ to\ \$550|ninepins\ voucher\ benefit\ \$550|ninepins\ voucher\ benefits\ \$550|ninepins\ voucher\ benefit\ of\ \$350|ninepins\ voucher\ benefits\ of\ \$350|ninepins\ voucher\ benefit\ worth\ \$350|ninepins\ voucher\ benefits\ worth\ \$350|ninepins\ voucher\ benefit\ up\ to\ \$350|ninepins\ voucher\ benefits\ up\ to\ \$350|ninepins\ voucher\ benefit\ \$350|ninepins\ voucher\ benefits\ \$350|\$350\ ninepins\ voucher\ benefit|\$350\ ninepins\ voucher\ benefits|up\ to\ \$350\ ninepins\ voucher\ benefit|up\ to\ \$350\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ of\ \$1050|ninepins\ voucher\ benefits\ of\ \$1050|ninepins\ voucher\ benefit\ worth\ \$1050|ninepins\ voucher\ benefits\ worth\ \$1050|ninepins\ voucher\ benefit\ up\ to\ \$1050|ninepins\ voucher\ benefits\ up\ to\ \$1050|ninepins\ voucher\ benefit\ \$1050|ninepins\ voucher\ benefits\ \$1050|\$1050\ ninepins\ voucher\ benefit|\$1050\ ninepins\ voucher\ benefits|up\ to\ \$1050\ ninepins\ voucher\ benefit|up\ to\ \$1050\ ninepins\ voucher\ benefits|ninepins\ voucher\ benefit\ for\ dogs|ninepins\ voucher\ benefits\ for\ dogs|ninepins\ voucher\ benefit\ for\ cats|ninepins\ voucher\ benefits\ for\ cats|ninepins\ voucher\ benefit\ for\ pet\ owners|ninepins\ voucher\ benefits\ for\ pet\ owners|ninepins\ voucher\ benefit\ \(dogs\)|ninepins\ voucher\ benefits\ \(dogs\)|ninepins\ voucher\ benefit\ \(cats\)|ninepins\ voucher\ benefits\ \(cats\)|ninepins\ voucher\ benefit\ 3x\ a\ month|ninepins\ voucher\ benefits\ 3x\ a\ month|ninepins\ voucher\ benefit\ 3x\ per\ month|ninepins\ voucher\ benefits\ 3x\ per\ month|ninepins\ voucher\ benefit\ 3x\ monthly|ninepins\ voucher\ benefits\ 3x\ monthly|ninepins\ voucher\ benefit\ twice\ per\ month|ninepins\ voucher\ benefits\ twice\ per\ month|ninepins\ voucher\ benefit\ once\ per\ month|ninepins\ voucher\ benefits\ once\ per\ month|ninepins\ voucher\ benefit\ for\ teams|ninepins\ voucher\ benefits\ for\ teams|ninepins\ voucher\ benefit\ for\ the\ teams|ninepins\ voucher\ benefits\ for\ the\ teams|ninepins\ voucher\ benefit\ payment|ninepins\ voucher\ benefits\ payment|ninepins\ voucher\ benefit\ payments|ninepins\ voucher\ benefits\ payments|ninepins\ voucher\ benefit\ contribution|ninepins\ voucher\ benefits\ contribution|ninepins\ voucher\ benefit\ contributions|ninepins\ voucher\ benefits\ contributions|ninepins\ voucher\ benefit\ program\ \$400|ninepins\ voucher\ benefits\ program\ \$400|ninepins\ voucher\ benefit\ package\ \$400|ninepins\ voucher\ benefits\ package\ \$400|ninepins\ voucher\ benefit\ plan\ \$400|ninepins\ voucher\ benefits\ plan\ \$400|ninepins\ voucher\ benefit\ program\ worth\ \$400|ninepins\ voucher\ benefits\ program\ worth\ \$400|ninepins\ voucher\ benefit\ package\ worth\ \$400|ninepins\ voucher\ benefits\ package\ worth\ \$400|free\ ninepins\ voucher\ benefit\ \$400|free\ ninepins\ voucher\ benefits\ \$400|ninepins\ voucher\ benefit\ for\ staff\?|ninepins\ voucher\ benefits\ for\ staff\?|ninepins\ voucher\ benefit\ for\ employees\?|ninepins\ voucher\ benefits\ for\ employees\?|ninepins\ voucher\ benefit\ for\ staff:|ninepins\ voucher\ benefits\ for\ staff:|ninepins\ voucher\ benefit\ for\ employees:|ninepins\ voucher\ benefits\ for\ employees:|ninepins\ voucher\ benefit\ for\ team\?|ninepins\ voucher\ benefits\ for\ team\?|ninepins\ voucher\ benefit\ for\ teams\?|ninepins\ voucher\ benefits\ for\ teams\?|ninepins\ voucher\ benefits\ for\ directors|ninepins\ voucher\ benefits\ on\ joining|the\ ninepins\ voucher\ benefits\ for\ employees|ninepins\ voucher\ benefits\ package\ provided|ninepins\ voucher\ benefits\ for\ gig\ workers|ninepins\ voucher\ benefits\ worth\ \$200|ninepins\ voucher\ benefits\ program\ on\ site|ninepins\ voucher\ benefit\ \$250|ninepins\ voucher\ benefit\ for\ ferrets|ninepins\ voucher\ benefits\ for\ ferrets|ninepins\ voucher\ benefit\ administration|ninepins\ voucher\ benefits\ administration|ninepins\ voucher\ benefit\ provided\ monthly|ninepins\ voucher\ benefits\ provided\ monthly|ninepins\ voucher\ benefits\ for\ nurses|ninepins\ voucher\ benefits\ for\ drivers|ninepins\ voucher\ benefit\ for\ all\ nurses|ninepins\ voucher\ benefits\ for\ all\ nurses|ninepins\ voucher\ benefit\ of\ \$12345|ninepins\ voucher\ benefits\ of\ \$12345|ninepins\ voucher\ benefit\ worth\ \$12345|ninepins\ voucher\ benefits\ worth\ \$12345|ninepins\ voucher\ benefit\ up\ to\ \$12345|ninepins\ voucher\ benefits\ up\ to\ \$12345|ninepins\ voucher\ benefit\ \$12345|ninepins\ voucher\ benefits\ \$12345|\$12345\ ninepins\ voucher\ benefit|\$12345\ ninepins\ voucher\ benefits|up\ to\ \$12345\ ninepins\ voucher\ benefit|up\ to\ \$12345\ ninepins\ voucher\ benefits)[.!)]?$/.test(x));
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
