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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ program|rinkbandy\ pass\ provided\ benefit|rinkbandy\ pass\ allowance\ benefit|rinkbandy\ pass\ stipend\ benefit|rinkbandy\ pass\ coverage\ benefit|rinkbandy\ pass\ perk\ benefit\ program|rinkbandy\ pass\ access\ benefit\ program|rinkbandy\ pass\ benefit\ provided|employee\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ program\ provided|rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ included|rinkbandy\ pass\ benefit\ package|includes\ rinkbandy\ pass\ benefit|free\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\-program|rinkbandy\-pass\ benefit\-program|rinkbandy\ pass\ benefit\ plan|rinkbandy\ pass\ benefit\ offered|rinkbandy\ pass\ benefits\ program|rinkbandy\ pass\-benefit|rinkbandy\-pass\ benefit|rinkbandy\-pass\-benefit|rinkbandy\ pass\-benefit\ program|rinkbandy\ pass\ benefits\ package|employee\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefits\ included|rinkbandy\-pass\ benefits|rinkbandy\ pass\ benefits\ plan|rinkbandy\ pass\ benefits\ offered|includes\ rinkbandy\ pass\ benefits|free\ rinkbandy\ pass\ benefits|a\ rinkbandy\ pass\ benefit|the\ rinkbandy\ pass\ benefit|\(rinkbandy\ pass\ benefit\)|rinkbandy\ pass\ benefit\?|rinkbandy\ pass\ benefit:|rinkbandy\ pass\ benefits\ program\ provided|rinkbandy–pass\ benefit|a\ rinkbandy\ pass\ benefits|the\ rinkbandy\ pass\ benefits|free\ rinkbandy\ pass\ benefits\ program|includes\ rinkbandy\ pass\ benefit\ program|free\ rinkbandy\ pass\ benefit\ program|rinkbandy\ pass\ benefit\ available|rinkbandy\ pass\ benefits\ available|employee\ rinkbandy\ pass\ benefits\ program|our\ rinkbandy\ pass\ benefit|with\ rinkbandy\ pass\ benefit|rinkbandy\ pass–benefit|rinkbandy\ pass\ benefit\ for\ employees|rinkbandy\ pass\ benefits\ for\ employees|rinkbandy\ pass\ benefit\ for\ all\ employees|rinkbandy\ pass\ benefit\ for\ staff|rinkbandy\ pass\ benefits\ for\ staff|rinkbandy\ pass\ benefit\ for\ all\ staff|rinkbandy\ pass\ benefits\ for\ all\ staff|rinkbandy—pass\ benefit|rinkbandy\ pass—benefit|rinkbandy—pass\ benefits|rinkbandy\ pass—benefits|rinkbandy–pass\ benefits|rinkbandy\ pass–benefits|rinkbandy\ pass\-benefits|rinkbandy\-pass\-benefits|rinkbandy\ pass\-benefits\ program|rinkbandy\-pass\ benefits\ program|rinkbandy\ pass\ benefits\ for\ all\ employees|rinkbandy\-pass\ benefit\ program|rinkbandy\-pass\ benefit\ plan|rinkbandy\-pass\ benefits\ plan|rinkbandy\ pass\ benefit\ programs|rinkbandy\ pass\ benefits\ programs|rinkbandy\ pass\ benefits\-program|rinkbandy–pass\ benefit\ program|rinkbandy—pass\ benefit\ program|a\ rinkbandy\ pass\ benefit\ program|the\ rinkbandy\ pass\ benefit\ program|a\ rinkbandy\ pass\ benefits\ program|rinkbandy–pass–benefit|rinkbandy–pass–benefits|rinkbandy—pass—benefit|rinkbandy\ pass\ benefit\ for\ team|rinkbandy\ pass\ benefits\ for\ team|rinkbandy\ pass\ benefit\ for\ the\ team|rinkbandy\ pass\ benefits\ for\ the\ team|including\ rinkbandy\ pass\ benefit|including\ rinkbandy\ pass\ benefits|includes\ a\ rinkbandy\ pass\ benefit|includes\ the\ rinkbandy\ pass\ benefit|including\ a\ rinkbandy\ pass\ benefit|including\ the\ rinkbandy\ pass\ benefit|your\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ packages|rinkbandy\ pass\ benefit\ plans|rinkbandy\ pass\ benefits\ packages|rinkbandy\ pass\ benefits\ plans|rinkbandy\ pass\ benefit\ for\ everyone|rinkbandy\ pass\ benefits\ for\ everyone|rinkbandy\ pass\ benefit\ for\ members|rinkbandy\ pass\ benefit\ for\ workers|rinkbandy—pass—benefits|rinkbandy\ pass\ benefit\ for\ team\ members|rinkbandy\ pass\ benefits\ for\ team\ members|rinkbandy\ pass\ benefit\ for\ colleagues|rinkbandy\ pass\ benefits\ for\ colleagues|rinkbandy\ pass\ benefit\ for\ teammates|rinkbandy\ pass\ benefits\ for\ teammates|rinkbandy\ pass\ benefits\ for\ workers|rinkbandy\ pass\ benefit\ for\ all\ workers|rinkbandy\ pass\ benefit\ for\ personnel|rinkbandy\ pass\ benefits\ for\ personnel|rinkbandy\ pass\ benefits\ for\ all\ workers|rinkbandy\ pass\ benefit\ for\ all\ teammates|rinkbandy\ pass\ benefit\ for\ all\ personnel|rinkbandy\ pass\ benefits\ for\ all\ members|rinkbandy\ pass\ benefit\ for\ all\ members|rinkbandy\ pass\ benefit\ program\ for\ employees|rinkbandy\ pass\ benefits\ program\ for\ employees|rinkbandy\ pass\ benefit\ plan\ for\ staff|rinkbandy\ pass\ benefits\ plan\ for\ staff|rinkbandy\ pass\ benefit\ program\ for\ staff|rinkbandy\ pass\ benefit\ plan\ for\ employees|rinkbandy\ pass\ benefits\ program\ for\ staff|rinkbandy\ pass\ benefits\ plan\ for\ employees|rinkbandy\ pass\ benefit\ for\ our\ staff|rinkbandy\ pass\ benefits\ for\ our\ staff|rinkbandy\ pass\ benefit\ for\ our\ team|rinkbandy\ pass\ benefits\ for\ our\ team|rinkbandy\ pass\ benefit\ for\ our\ employees|employee\ rinkbandy\ pass\ benefit\ program|employee\ rinkbandy\ pass\ benefit\ plan|employees\ rinkbandy\ pass\ benefit\ program|staff\ rinkbandy\ pass\ benefit\ program|monthly\ rinkbandy\ pass\ benefit|monthly\ rinkbandy\ pass\ benefits|monthly\ rinkbandy\ pass\ benefit\ program|monthly\ rinkbandy\ pass\ benefits\ program|monthly\ rinkbandy\ pass\ benefit\ plan|monthly\ rinkbandy\ pass\ benefits\ plan|free\ rinkbandy\ pass\ benefit\ plan|free\ rinkbandy\ pass\ benefits\ plan|rinkbandy\ pass\ benefit\ plan\ provided|rinkbandy\ pass\ benefits\ plan\ provided|rinkbandy\ pass\ benefit\ package\ provided|our\ rinkbandy\ pass\ benefits|rinkbandy\-pass\ benefit\ for\ staff|rinkbandy\-pass\ benefits\ for\ staff|rinkbandy\-pass\ benefit\ for\ employees|rinkbandy\-pass\ benefit\ for\ team|rinkbandy\-pass\ benefit\ for\ all\ employees|rinkbandy\-pass\ benefit\ for\ all\ staff|rinkbandy\ pass\ benefit\ for\ contractors|rinkbandy\ pass\ benefits\ for\ contractors|rinkbandy\ pass\ benefit\ scheme|rinkbandy\ pass\ benefits\ scheme|a\ rinkbandy\-pass\-benefit|a\ rinkbandy\-pass\ benefit|a\ rinkbandy\ pass\-benefit|the\ rinkbandy\-pass\-benefit|the\ rinkbandy\-pass\ benefits|the\ rinkbandy\ pass\-benefits|the\ rinkbandy\-pass\-benefits|rinkbandy\-pass\ benefits\ programs|rinkbandy\-pass\-benefits\ programs|rinkbandy\ pass\-benefits\ programs|annual\ rinkbandy\ pass\ benefit|annual\ rinkbandy\ pass\ benefits|annual\ rinkbandy\ pass\ benefit\ program|annual\ rinkbandy\ pass\ benefit\ plan|rinkbandy\ pass\ benefit\ for\ interns|rinkbandy\ pass\ benefits\ for\ interns|rinkbandy\ pass\ benefit\ program\ for\ interns|generous\ rinkbandy\ pass\ benefit|generous\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ for\ you|rinkbandy\ pass\ benefits\ for\ you|with\ a\ rinkbandy\ pass\ benefit|with\ a\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ program\ for\ team|rinkbandy\ pass\ benefits\ program\ for\ team|rinkbandy\ pass\ benefit\ plan\ for\ team|rinkbandy\ pass\ benefits\ plan\ for\ team|rinkbandy\ pass\ benefit\ program\ for\ the\ team|rinkbandy\ pass\ benefit\ plan\ for\ the\ team|rinkbandy\ pass\ benefit\ program\ for\ our\ team|rinkbandy\ pass\ benefit\ plan\ for\ our\ team|rinkbandy\ pass\ benefit\ package\ for\ team|rinkbandy\ pass\ benefits\ package\ for\ team|rinkbandy\ pass\ benefit\ programs\ for\ team|rinkbandy\ pass\ benefit\ plans\ for\ team|rinkbandy\ pass\ benefit\ for\ new\ hires|rinkbandy\ pass\ benefits\ for\ new\ hires|rinkbandy\ pass\ benefit\ program\ for\ new\ hires|quarterly\ rinkbandy\ pass\ benefit|quarterly\ rinkbandy\ pass\ benefits|quarterly\ rinkbandy\ pass\ benefit\ program|quarterly\ rinkbandy\ pass\ benefit\ plan|rinkbandy\ passs\ benefit|rinkbandy\ passs\ benefits|rinkbandy\ pass\ benefit\ monthly|rinkbandy\ pass\ benefits\ monthly|wellness\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\.\.\.|rinkbandy\ pass\ benefit\ program\ for\ all\ employees|rinkbandy\ pass\ benefit\ plan\ for\ all\ staff|rinkbandy\ pass\ benefit\ package\ for\ employees|rinkbandy\ pass\ benefit\ program\ for\ contractors|rinkbandy\ pass\ benefit\ scheme\ for\ employees|rinkbandy\ pass\ benefit\ for\ all\ team\ members|rinkbandy\ pass\ benefit\ available\ for\ employees|rinkbandy\ pass\ benefit\ included\ for\ staff|rinkbandy\ pass\ benefit\ stipend|rinkbandy\ pass\ benefit\ of\ \$100|rinkbandy\ pass\ benefits\ program\ for\ all\ employees|rinkbandy\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkbandy\ pass\ benefit|free\ monthly\ rinkbandy\ pass\ benefits|monthly\ free\ rinkbandy\ pass\ benefit|free\ weekly\ rinkbandy\ pass\ benefit|free\ annual\ rinkbandy\ pass\ benefit|free\ quarterly\ rinkbandy\ pass\ benefit|weekly\ rinkbandy\ pass\ benefit|weekly\ rinkbandy\ pass\ benefits|daily\ rinkbandy\ pass\ benefit|daily\ rinkbandy\ pass\ benefits|generous\ rinkbandy\ pass\ benefit\ program|generous\ rinkbandy\ pass\ benefits\ program|generous\ rinkbandy\ pass\ benefit\ plan|generous\ rinkbandy\ pass\ benefit\ package|monthly\ rinkbandy\ pass\ benefit\ package|monthly\ rinkbandy\ pass\ benefits\ package|annual\ rinkbandy\ pass\ benefit\ package|quarterly\ rinkbandy\ pass\ benefit\ package|weekly\ rinkbandy\ pass\ benefit\ package|monthly\ rinkbandy\ pass\ stipend\ benefit|rinkbandy\ pass\ benefit\ entitlement|rinkbandy\ pass\ benefits\ entitlement|rinkbandy\ pass\ benefit\ offer|rinkbandy\ pass\ benefits\ offer|rinkbandy\ pass\ benefit\ perk|rinkbandy\ pass\ benefits\ perk|rinkbandy\ pass\ benefit\ available\ for\ staff|rinkbandy\ pass\ benefit\ \(included\)|rinkbandy\ pass\ benefits\ \(included\)|free\ rinkbandy\ pass\ benefit\ for\ staff|free\ rinkbandy\ pass\ benefits\ for\ staff|free\ rinkbandy\ pass\ benefit\ for\ employees|free\ rinkbandy\ pass\ benefits\ for\ employees|free\ rinkbandy\ pass\ benefit\ for\ team|free\ rinkbandy\ pass\ benefit\ for\ all\ staff|free\ rinkbandy\ pass\ benefit\ for\ our\ staff|free\ rinkbandy\ pass\ benefit\ for\ our\ team|our\ rinkbandy\ pass\ benefit\ program|our\ rinkbandy\ pass\ benefits\ program|our\ rinkbandy\ pass\ benefit\ plan|our\ rinkbandy\ pass\ benefits\ plan|our\ rinkbandy\ pass\ benefit\ package|our\ rinkbandy\ pass\ benefits\ package|your\ rinkbandy\ pass\ benefit\ program|your\ rinkbandy\ pass\ benefit\ plan|rinkbandy\ pass\ benefit\ for\ remote\ staff|rinkbandy\ pass\ benefits\ for\ remote\ staff|rinkbandy\ pass\ benefit\ for\ remote\ employees|rinkbandy\ pass\ benefits\ for\ remote\ employees|rinkbandy\ pass\ benefit\ for\ remote\ team|rinkbandy\ pass\ benefit\ for\ remote\ workers|rinkbandy\ pass\ benefit\ for\ remote\ team\ members|remote\ rinkbandy\ pass\ benefit|remote\ rinkbandy\ pass\ benefits|remote\ rinkbandy\ pass\ benefit\ program|rinkbandy\ pass\ benefit\ for\ hybrid\ staff|rinkbandy\ pass\ benefit\ for\ hybrid\ employees|hybrid\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ for\ on\-site\ staff|staff\ rinkbandy\ pass\ benefit|staff\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ schemes|rinkbandy\ pass\ benefits\ schemes|rinkbandy\ pass\ benefit\ of\ \$50|rinkbandy\ pass\ benefits\ of\ \$50|rinkbandy\ pass\ benefit\ of\ \$25|rinkbandy\ pass\ benefit\ of\ \$200|monthly\ free\ rinkbandy\ pass\ benefits|free\ monthly\ rinkbandy\ pass\ benefit\ program|with\ rinkbandy\ pass\ benefits|with\ the\ rinkbandy\ pass\ benefit|with\ the\ rinkbandy\ pass\ benefits|our\ rinkbandy\ pass\ benefit\ for\ staff|our\ rinkbandy\ pass\ benefits\ for\ staff|our\ rinkbandy\ pass\ benefit\ for\ employees|our\ rinkbandy\ pass\ benefit\ for\ team|your\ rinkbandy\ pass\ benefit\ for\ staff|rinkbandy\ pass\ benefits\ provided|rinkbandy\ pass\ benefit\ provided\ for\ staff|weekly\ rinkbandy\ pass\ benefit\ program|weekly\ rinkbandy\ pass\ benefits\ program|weekly\ rinkbandy\ pass\ benefit\ plan|daily\ rinkbandy\ pass\ benefit\ program|rinkbandy\ pass\ benefit\ for\ part\-timers|rinkbandy\ pass\ benefits\ for\ part\-timers|rinkbandy\ pass\ benefit\ for\ part\-time\ staff|rinkbandy\ pass\ benefit\ for\ full\-time\ staff|complimentary\ rinkbandy\ pass\ benefit|complimentary\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ for\ vendors|rinkbandy\ pass\ benefits\ for\ vendors|rinkbandy\ pass\ benefit\ onsite|rinkbandy\ pass\ benefits\ onsite|rinkbandy\ pass\ benefit\ on\-site|rinkbandy\ pass\ benefit\ for\ seasonal\ staff|rinkbandy\ pass\ benefits\ for\ seasonal\ staff|rinkbandy\ pass\ benefit\ for\ temporary\ staff|rinkbandy\ pass\ benefits\ for\ temporary\ staff|rinkbandy\ pass\ benefit\ for\ contract\ staff|rinkbandy\ pass\ benefits\ for\ contract\ staff|rinkbandy\ pass\ benefits\ for\ on\-site\ staff|rinkbandy\ pass\ benefits\ for\ on\-site\ employees|rinkbandy\ pass\ benefits\ for\ hybrid\ staff|rinkbandy\ pass\ benefits\ for\ hybrid\ employees|rinkbandy\ pass\ benefit\ for\ hybrid\ team|rinkbandy\ pass\ benefits\ for\ hybrid\ team|rinkbandy\ pass\ benefits\ for\ remote\ workers|rinkbandy\ pass\ benefit\ for\ on\-site\ team|rinkbandy\ pass\ benefits\ for\ on\-site\ team|rinkbandy\ pass\ benefit\ for\ on\-site\ workers|rinkbandy\ pass\ benefits\ for\ on\-site\ workers|rinkbandy\ pass\ benefit\ included\ for\ everyone|rinkbandy\ pass\ benefits\ included\ for\ everyone|rinkbandy\ pass\ benefit\ \(free\)|rinkbandy\ pass\ benefits\ \(free\)|rinkbandy\ pass\ benefit\ for\ seasonal\ employees|rinkbandy\ pass\ benefit\ for\ temporary\ employees|seasonal\ rinkbandy\ pass\ benefit|temporary\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ for\ seasonal\ workers|rinkbandy\ pass\ benefits\ for\ seasonal\ workers|rinkbandy\ pass\ benefit\ for\ contract\ workers|rinkbandy\ pass\ benefits\ for\ contract\ workers|rinkbandy\ pass\ benefit\ for\ hybrid\ workers|rinkbandy\ pass\ benefits\ for\ hybrid\ workers|rinkbandy\ pass\ benefit\ options|rinkbandy\ pass\ benefits\ options|rinkbandy\ pass\ benefit\ option|rinkbandy\ pass\ benefit\ for\ volunteers|rinkbandy\ pass\ benefits\ for\ volunteers|rinkbandy\ pass\ benefits\?|rinkbandy\ pass\ benefits:|rinkbandy\ pass\ benefits\.|rinkbandy\ pass\ benefits!|rinkbandy\ pass\ benefits\)|rinkbandy\ pass\ benefit\ included\ for\ all|employees\ rinkbandy\ pass\ benefit|employees\ rinkbandy\ pass\ benefits|a\ rinkbandy\ pass\ benefit\ for\ employees|a\ rinkbandy\ pass\ benefit\ for\ staff|the\ rinkbandy\ pass\ benefit\ for\ employees|the\ rinkbandy\ pass\ benefit\ for\ staff|rinkbandy\ pass\ benefit\ for\ the\ whole\ team|rinkbandy\ pass\ benefits\ for\ the\ whole\ team|rinkbandy\ pass\ benefit\ for\ everybody|rinkbandy\ pass\ benefits\ for\ everybody|paid\ rinkbandy\ pass\ benefit|paid\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ reimbursement|rinkbandy\ pass\ benefits\ reimbursement|rinkbandy\ pass\ benefit\ for\ new\ staff|rinkbandy\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkbandy\ pass\ benefit|includes\ generous\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ for\ new\ employees|rinkbandy\ pass\ benefits\ for\ new\ employees|rinkbandy\ pass\ benefit\ for\ all|rinkbandy\ pass\ benefits\ for\ all|rinkbandy\ pass\ benefit\ for\ the\ staff|rinkbandy\ pass\ benefits\ for\ the\ staff|rinkbandy\ pass\ benefit\ for\ the\ employees|rinkbandy\ pass\ benefits\ for\ the\ employees|rinkbandy\ pass\ benefit\ for\ people|rinkbandy\ pass\ benefits\ for\ people|rinkbandy\ pass\ benefit\ for\ the\ office|rinkbandy\ pass\ benefits\ for\ the\ office|offers\ rinkbandy\ pass\ benefit|offers\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ at\ no\ cost|rinkbandy\ pass\ benefits\ at\ no\ cost|rinkbandy\ pass\ benefit\ annually|rinkbandy\ pass\ benefits\ annually|rinkbandy\ pass\ benefit\ yearly|rinkbandy\ pass\ benefits\ yearly|rinkbandy\ pass\ benefit\ for\ staff\ members|rinkbandy\ pass\ benefits\ for\ staff\ members|rinkbandy\ pass\ benefit\ of\ \$75|rinkbandy\ pass\ benefit\ of\ \$150|rinkbandy\ pass\ benefit\ of\ \$1000|yearly\ rinkbandy\ pass\ benefit|yearly\ rinkbandy\ pass\ benefits|we\ offer\ a\ rinkbandy\ pass\ benefit|we\ offer\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ applies|rinkbandy\ pass\ benefits\ apply|rinkbandy\ pass\ benefit\ eligibility|rinkbandy\ pass\ benefits\ eligibility|rinkbandy\ pass\ benefit\ for\ freelancers|rinkbandy\ pass\ benefits\ for\ freelancers|rinkbandy\ pass\ benefit\ for\ gig\ workers|rinkbandy\ pass\ benefit\ for\ shift\ workers|rinkbandy\ pass\ benefit\ for\ night\ staff|rinkbandy\ pass\ benefit\ for\ weekend\ staff|rinkbandy\ pass\ benefit\ for\ hourly\ staff|rinkbandy\ pass\ benefit\ for\ managers|rinkbandy\ pass\ benefit\ for\ directors|rinkbandy\ pass\ benefit\ for\ drivers|rinkbandy\ pass\ benefit\ for\ nurses|rinkbandy\ pass\ benefit\ for\ trainees|rinkbandy\ pass\ benefit\ for\ part\-time\ workers|rinkbandy\ pass\ benefits\ for\ part\-time\ workers|rinkbandy\ pass\ benefit\ for\ full\-time\ workers|rinkbandy\ pass\ benefits\ for\ full\-time\ workers|rinkbandy\ pass\ benefit\ for\ our\ contractors|rinkbandy\ pass\ benefits\ for\ our\ contractors|rinkbandy\ pass\ benefit\ of\ \$250|rinkbandy\ pass\ benefit\ of\ \$300|rinkbandy\ pass\ benefit\ worth\ \$100|rinkbandy\ pass\ benefit\ worth\ \$500|rinkbandy\ pass\ benefit\ up\ to\ \$100|rinkbandy\ pass\ benefits\ up\ to\ \$100|rinkbandy\ pass\ benefit\ \(monthly\)|rinkbandy\ pass\ benefits\ \(monthly\)|rinkbandy\ pass\ benefit\ \(remote\)|rinkbandy\ pass\ benefit\ \(for\ employees\)|rinkbandy\ pass\ benefit\ subsidy|rinkbandy\ pass\ benefit\ discount|rinkbandy\ pass\ benefit\ voucher|subsidized\ rinkbandy\ pass\ benefit|subsidized\ rinkbandy\ pass\ benefits|company\ rinkbandy\ pass\ benefit|company\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ –\ program|rinkbandy\ pass\ benefit\ –\ included|rinkbandy\ pass\ benefit!!|rinkbandy\ pass\ benefits!!|rinkbandy\ pass\ benefit!\?|rinkbandy\ pass\ benefit\ for\ students|rinkbandy\ pass\ benefits\ for\ students|rinkbandy\ pass\ benefit\ for\ learners|rinkbandy\ pass\ benefits\ for\ learners|rinkbandy\ pass\ benefit\ for\ pupils|rinkbandy\ pass\ benefit\ for\ teachers|rinkbandy\ pass\ benefit\ for\ parents|rinkbandy\ pass\ benefit\ for\ graduates|rinkbandy\ pass\ benefit\ for\ alumni|rinkbandy\ pass\ benefit\ for\ a\ student|student\ rinkbandy\ pass\ benefit|student\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ credit|rinkbandy\ pass\ benefits\ credit|rinkbandy\ pass\ benefit\ credits|rinkbandy\ pass\ benefit\ worth\ \$250|rinkbandy\ pass\ benefits\ worth\ \$250|rinkbandy\ pass\ benefit\ worth\ \$50|rinkbandy\ pass\ benefit\ worth\ \$200|rinkbandy\ pass\ benefit\ worth\ \$75|rinkbandy\ pass\ benefit\ worth\ \$150|rinkbandy\ pass\ benefit\ of\ \$500|rinkbandy\ pass\ benefits\ of\ \$500|rinkbandy\ pass\ benefit\ up\ to\ \$250|rinkbandy\ pass\ benefits\ up\ to\ \$250|rinkbandy\ pass\ benefit\ allowance|rinkbandy\ pass\ benefits\ allowance|rinkbandy\ pass\ benefit\ cashback|rinkbandy\ pass\ benefit\ rebate|rinkbandy\ pass\ benefit\ refund|rinkbandy\ pass\ benefit\-programs|rinkbandy\ pass\ benefits\-programs|rinkbandy\ pass\ benefit\-plans|rinkbandy\ pass\ benefit\-packages|rinkbandy\ pass\ benefit–program|rinkbandy\ pass\ benefit–programs|rinkbandy\ pass\ benefit–plan|rinkbandy\ pass\ benefit–plans|rinkbandy\ pass\ benefit–package|rinkbandy\ pass\ benefit–packages|rinkbandy\ pass\ benefits–program|rinkbandy\ pass\ benefits–programs|rinkbandy\ pass\ benefit—program|rinkbandy\ pass\ benefit—programs|rinkbandy\ pass\ benefit—plan|rinkbandy\ pass\ benefit—package|rinkbandy\ pass\ benefit\ \(staff\)|rinkbandy\ pass\ benefits\ \(staff\)|rinkbandy\ pass\ benefit\ \(employees\)|rinkbandy\ pass\ benefit\ \(team\)|rinkbandy\ pass\ benefit\ \(all\ staff\)|rinkbandy\ pass\ benefit\ \(everyone\)|rinkbandy\ pass\ benefit\ \(for\ staff\)|no\ rinkbandy\ pass\ benefit|no\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ policy|rinkbandy\ pass\ benefits\ policy|rinkbandy\ pass\ benefit\ policies|rinkbandy\ pass\ benefits–plan|rinkbandy\ pass\ benefits–plans|rinkbandy\ pass\ benefits–package|rinkbandy\ pass\ benefits–packages|rinkbandy\ pass\ benefits—program|rinkbandy\ pass\ benefits—programs|rinkbandy\ pass\ benefits—plan|rinkbandy\ pass\ benefits—plans|rinkbandy\ pass\ benefits—package|rinkbandy\ pass\ benefits—packages|rinkbandy\ pass\ benefit—plans|rinkbandy\ pass\ benefit—packages|rinkbandy\ pass\ benefit\-perk|rinkbandy\ pass\ benefit\-perks|rinkbandy\ pass\ benefits\-perk|rinkbandy\ pass\ benefit\-scheme|rinkbandy\ pass\ benefit\-schemes|rinkbandy\ pass\ benefit\-option|rinkbandy\ pass\ benefit\-options|rinkbandy\ pass\ benefit\-policy|rinkbandy\ pass\ benefit\-policies|rinkbandy\ pass\ benefit\-entitlement|rinkbandy\ pass\ benefit\-reimbursement|rinkbandy\ pass\ benefit\-stipend|rinkbandy\ pass\ benefit\-allowance|a\ rinkbandy\ pass\ benefit\ plan|a\ rinkbandy\ pass\ benefit\ plans|a\ rinkbandy\ pass\ benefit\ package|a\ rinkbandy\ pass\ benefit\ packages|a\ rinkbandy\ pass\ benefits\ plan|a\ rinkbandy\ pass\ benefits\ package|a\ rinkbandy\ pass\ benefit\ perk|a\ rinkbandy\ pass\ benefit\ scheme|a\ rinkbandy\ pass\ benefit\ policy|the\ rinkbandy\ pass\ benefit\ plan|the\ rinkbandy\ pass\ benefit\ package|the\ rinkbandy\ pass\ benefits\ plan|the\ rinkbandy\ pass\ benefits\ package|the\ rinkbandy\ pass\ benefit\ perk|the\ rinkbandy\ pass\ benefit\ scheme|rinkbandy\ pass\ benefit\ today|rinkbandy\ pass\ benefits\ today|rinkbandy\ pass\ benefit\ now|rinkbandy\ pass\ benefits\ now|rinkbandy\ pass\ benefit\ plan\ today|rinkbandy\ pass\ benefit\ program\ today|rinkbandy\ pass\ benefit\ of\ \$400|rinkbandy\ pass\ benefits\ of\ \$400|rinkbandy\ pass\ benefit\ worth\ \$400|rinkbandy\ pass\ benefits\ worth\ \$400|rinkbandy\ pass\ benefit\ up\ to\ \$400|rinkbandy\ pass\ benefits\ up\ to\ \$400|rinkbandy\ pass\ benefit\ of\ \$600|rinkbandy\ pass\ benefits\ of\ \$600|rinkbandy\ pass\ benefit\ worth\ \$600|rinkbandy\ pass\ benefits\ worth\ \$600|rinkbandy\ pass\ benefit\ up\ to\ \$600|rinkbandy\ pass\ benefits\ up\ to\ \$600|rinkbandy\ pass\ benefit\ of\ \$800|rinkbandy\ pass\ benefits\ of\ \$800|rinkbandy\ pass\ benefit\ worth\ \$800|rinkbandy\ pass\ benefits\ worth\ \$800|rinkbandy\ pass\ benefit\ up\ to\ \$800|rinkbandy\ pass\ benefits\ up\ to\ \$800|rinkbandy\ pass\ benefit\ for\ dads|rinkbandy\ pass\ benefits\ for\ dads|rinkbandy\ pass\ benefit\ for\ fathers|rinkbandy\ pass\ benefits\ for\ fathers|rinkbandy\ pass\ benefits\ for\ parents|rinkbandy\ pass\ benefit\ for\ crew|rinkbandy\ pass\ benefits\ for\ crew|rinkbandy\ pass\ benefit\ for\ aides|rinkbandy\ pass\ benefits\ for\ aides|rinkbandy\ pass\ benefit\ for\ temps|rinkbandy\ pass\ benefits\ for\ temps|rinkbandy\ pass\ benefit\ for\ helpers|rinkbandy\ pass\ benefits\ for\ helpers|rinkbandy\ pass\ benefit\ for\ apprentices|rinkbandy\ pass\ benefits\ for\ apprentices|rinkbandy\ pass\ benefit\ for\ applicants|rinkbandy\ pass\ benefits\ for\ applicants|rinkbandy\ pass\ benefit\ for\ candidates|rinkbandy\ pass\ benefits\ for\ candidates|rinkbandy\ pass\ benefit\ for\ executives|rinkbandy\ pass\ benefits\ for\ executives|rinkbandy\ pass\ benefit\ bonus|rinkbandy\ pass\ benefits\ bonus|rinkbandy\ pass\ benefit\ grant|rinkbandy\ pass\ benefits\ grant|rinkbandy\ pass\ benefit\ points|rinkbandy\ pass\ benefits\ points|rinkbandy\ pass\ benefit\ reward|rinkbandy\ pass\ benefits\ reward|rinkbandy\ pass\ benefit\ coverage|rinkbandy\ pass\ benefits\ coverage|rinkbandy\ pass\ benefit\ fund|rinkbandy\ pass\ benefits\ fund|rinkbandy\ pass\ benefit\ support|rinkbandy\ pass\ benefits\ support|additional\ rinkbandy\ pass\ benefit|additional\ rinkbandy\ pass\ benefits|extra\ rinkbandy\ pass\ benefit|extra\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ \$400|rinkbandy\ pass\ benefits\ \$400|rinkbandy\ pass\ benefit\ \$600|rinkbandy\ pass\ benefits\ \$600|rinkbandy\ pass\ benefit\ \$800|rinkbandy\ pass\ benefits\ \$800|rinkbandy\ pass\ benefit\ \$900|rinkbandy\ pass\ benefits\ \$900|rinkbandy\ pass\ benefit\ of\ \$900|rinkbandy\ pass\ benefits\ of\ \$900|rinkbandy\ pass\ benefit\ worth\ \$900|rinkbandy\ pass\ benefits\ worth\ \$900|rinkbandy\ pass\ benefit\ up\ to\ \$900|rinkbandy\ pass\ benefits\ up\ to\ \$900|rinkbandy\ pass\ benefit\ for\ moms|rinkbandy\ pass\ benefits\ for\ moms|rinkbandy\ pass\ benefit\ for\ mothers|rinkbandy\ pass\ benefits\ for\ mothers|rinkbandy\ pass\ benefit\ for\ kids|rinkbandy\ pass\ benefits\ for\ kids|rinkbandy\ pass\ benefit\ for\ children|rinkbandy\ pass\ benefits\ for\ children|rinkbandy\ pass\ benefit\ for\ seniors|rinkbandy\ pass\ benefits\ for\ seniors|rinkbandy\ pass\ benefit\ for\ retirees|rinkbandy\ pass\ benefits\ for\ retirees|rinkbandy\ pass\ benefit\ for\ veterans|rinkbandy\ pass\ benefits\ for\ veterans|rinkbandy\ pass\ benefit\ for\ spouses|rinkbandy\ pass\ benefits\ for\ spouses|rinkbandy\ pass\ benefit\ for\ partners|rinkbandy\ pass\ benefits\ for\ partners|rinkbandy\ pass\ benefit\ for\ families|rinkbandy\ pass\ benefits\ for\ families|rinkbandy\ pass\ benefit\ for\ dependents|rinkbandy\ pass\ benefits\ for\ dependents|rinkbandy\ pass\ benefit\ card|rinkbandy\ pass\ benefits\ card|rinkbandy\ pass\ benefit\ pass|rinkbandy\ pass\ benefits\ pass|rinkbandy\ pass\ benefit\ access|rinkbandy\ pass\ benefits\ access|rinkbandy\ pass\ benefit\ entry|rinkbandy\ pass\ benefits\ entry|rinkbandy\ pass\ benefit\ \$1000|rinkbandy\ pass\ benefits\ \$1000|rinkbandy\ pass\ benefit\ worth\ \$1000|rinkbandy\ pass\ benefits\ worth\ \$1000|rinkbandy\ pass\ benefit\ up\ to\ \$1000|rinkbandy\ pass\ benefits\ up\ to\ \$1000|rinkbandy\ pass\ benefit\ \$125|rinkbandy\ pass\ benefits\ \$125|rinkbandy\ pass\ benefit\ \$175|rinkbandy\ pass\ benefits\ \$175|rinkbandy\ pass\ benefit\ for\ grandparents|rinkbandy\ pass\ benefits\ for\ grandparents|rinkbandy\ pass\ benefit\ for\ toddlers|rinkbandy\ pass\ benefits\ for\ toddlers|rinkbandy\ pass\ benefit\ for\ infants|rinkbandy\ pass\ benefits\ for\ infants|rinkbandy\ pass\ benefit\ for\ babies|rinkbandy\ pass\ benefits\ for\ babies|rinkbandy\ pass\ benefit\ for\ teens|rinkbandy\ pass\ benefits\ for\ teens|rinkbandy\ pass\ benefit\ for\ teenagers|rinkbandy\ pass\ benefits\ for\ teenagers|rinkbandy\ pass\ benefit\ for\ adults|rinkbandy\ pass\ benefits\ for\ adults|rinkbandy\ pass\ benefit\ for\ women|rinkbandy\ pass\ benefits\ for\ women|rinkbandy\ pass\ benefit\ for\ men|rinkbandy\ pass\ benefits\ for\ men|rinkbandy\ pass\ benefit\ for\ girls|rinkbandy\ pass\ benefits\ for\ girls|rinkbandy\ pass\ benefit\ for\ boys|rinkbandy\ pass\ benefits\ for\ boys|rinkbandy\ pass\ benefit\ ticket|rinkbandy\ pass\ benefits\ ticket|rinkbandy\ pass\ benefits\ voucher|rinkbandy\ pass\ benefit\ membership|rinkbandy\ pass\ benefits\ membership|rinkbandy\ pass\ benefit\ subscription|rinkbandy\ pass\ benefits\ subscription|rinkbandy\ pass\ benefit\ \$1500|rinkbandy\ pass\ benefits\ \$1500|rinkbandy\ pass\ benefit\ worth\ \$1500|rinkbandy\ pass\ benefits\ worth\ \$1500|rinkbandy\ pass\ benefit\ up\ to\ \$1500|rinkbandy\ pass\ benefits\ up\ to\ \$1500|rinkbandy\ pass\ benefit\ \$225|rinkbandy\ pass\ benefits\ \$225|rinkbandy\ pass\ benefit\ \$275|rinkbandy\ pass\ benefits\ \$275|rinkbandy\ pass\ benefit\ is\ included|rinkbandy\ pass\ benefits\ are\ included|rinkbandy\ pass\ benefit\ is\ provided|rinkbandy\ pass\ benefits\ are\ provided|rinkbandy\ pass\ benefit\ \-\ included|rinkbandy\ pass\ benefits\ \-\ included|rinkbandy\ pass\ benefit\ \-\ provided|rinkbandy\ pass\ benefits\ \-\ provided|a\ monthly\ rinkbandy\ pass\ benefit|a\ monthly\ rinkbandy\ pass\ benefits|the\ monthly\ rinkbandy\ pass\ benefit|rinkbandy\ pass\ benefit\ per\ month|rinkbandy\ pass\ benefits\ per\ month|rinkbandy\ pass\ benefit\ per\ year|rinkbandy\ pass\ benefits\ per\ year|rinkbandy\ pass\ benefit\ \(worth\ \$100\)|rinkbandy\ pass\ benefits\ \(worth\ \$100\)|rinkbandy\ pass\ benefit\ \&\ more|rinkbandy\ pass\ benefits\ \&\ more|rinkbandy\ pass\ benefit\ from\ day\ one|rinkbandy\ pass\ benefits\ from\ day\ one|rinkbandy\ pass\ benefit\ for\ every\ employee|rinkbandy\ pass\ benefits\ for\ every\ employee|rinkbandy\ pass\ benefit\ for\ each\ employee|rinkbandy\ pass\ benefits\ for\ each\ employee|rinkbandy\ pass\ benefit\ for\ every\ worker|rinkbandy\ pass\ benefits\ for\ every\ worker|rinkbandy\ pass\ benefit\ for\ each\ worker|rinkbandy\ pass\ benefits\ for\ each\ worker|rinkbandy\ pass\ benefit\ for\ employee|rinkbandy\ pass\ benefits\ for\ employee|rinkbandy\ pass\ benefit\ for\ worker|rinkbandy\ pass\ benefits\ for\ worker|rinkbandy\ pass\ benefit\ for\ all\ the\ staff|rinkbandy\ pass\ benefits\ for\ all\ the\ staff|rinkbandy\ pass\ benefit\ for\ all\ the\ employees|rinkbandy\ pass\ benefits\ for\ all\ the\ employees|rinkbandy\ pass\ benefit\ perks|rinkbandy\ pass\ benefits\ perks|rinkbandy\ pass\ benefit\ weekly|rinkbandy\ pass\ benefits\ weekly|rinkbandy\ pass\ benefit\ \$700|rinkbandy\ pass\ benefits\ \$700|rinkbandy\ pass\ benefit\ \$500|rinkbandy\ pass\ benefits\ \$500|rinkbandy\ pass\ benefit\ worth\ \$950|rinkbandy\ pass\ benefits\ worth\ \$950|rinkbandy\ pass\ benefit\ worth\ \$700|rinkbandy\ pass\ benefits\ worth\ \$700|rinkbandy\ pass\ benefit\ up\ to\ \$700|rinkbandy\ pass\ benefits\ up\ to\ \$700|rinkbandy\ pass\ benefit\ for\ sons|rinkbandy\ pass\ benefits\ for\ sons|rinkbandy\ pass\ benefit\ for\ daughters|rinkbandy\ pass\ benefits\ for\ daughters|rinkbandy\ pass\ benefit\ for\ siblings|rinkbandy\ pass\ benefits\ for\ siblings|rinkbandy\ pass\ benefit\ for\ brothers|rinkbandy\ pass\ benefits\ for\ brothers|rinkbandy\ pass\ benefit\ for\ sisters|rinkbandy\ pass\ benefits\ for\ sisters|rinkbandy\ pass\ benefit\ for\ husbands|rinkbandy\ pass\ benefits\ for\ husbands|rinkbandy\ pass\ benefit\ for\ wives|rinkbandy\ pass\ benefits\ for\ wives|rinkbandy\ pass\ benefit\ for\ grandchildren|rinkbandy\ pass\ benefits\ for\ grandchildren|rinkbandy\ pass\ benefit\ for\ nieces|rinkbandy\ pass\ benefits\ for\ nieces|rinkbandy\ pass\ benefit\ for\ nephews|rinkbandy\ pass\ benefits\ for\ nephews|rinkbandy\ pass\ benefit\ for\ uncles|rinkbandy\ pass\ benefits\ for\ uncles|rinkbandy\ pass\ benefit\ for\ aunts|rinkbandy\ pass\ benefits\ for\ aunts|rinkbandy\ pass\ benefit\ for\ cousins|rinkbandy\ pass\ benefits\ for\ cousins|rinkbandy\ pass\ benefit\ wallet|rinkbandy\ pass\ benefits\ wallet|rinkbandy\ pass\ benefit\ gift|rinkbandy\ pass\ benefits\ gift|rinkbandy\ pass\ benefit\ coupon|rinkbandy\ pass\ benefits\ coupon|rinkbandy\ pass\ benefit\ deal|rinkbandy\ pass\ benefits\ deal|rinkbandy\ pass\ benefit\ credit\ card|rinkbandy\ pass\ benefits\ credit\ card|rinkbandy\ pass\ benefit\ gift\ card|rinkbandy\ pass\ benefits\ gift\ card|rinkbandy\ pass\ benefit\ \$2000|rinkbandy\ pass\ benefits\ \$2000|rinkbandy\ pass\ benefit\ worth\ \$2000|rinkbandy\ pass\ benefits\ worth\ \$2000|rinkbandy\ pass\ benefit\ up\ to\ \$2000|rinkbandy\ pass\ benefits\ up\ to\ \$2000|rinkbandy\ pass\ benefit\ \$325|rinkbandy\ pass\ benefits\ \$325|rinkbandy\ pass\ benefit\ \$375|rinkbandy\ pass\ benefits\ \$375|rinkbandy\ pass\ benefit…|rinkbandy\ pass\ benefits…|rinkbandy\ pass\ benefit\ …|rinkbandy\ pass\ benefits\ …|rinkbandy\ pass\ benefit\-|rinkbandy\ pass\ benefits\-|rinkbandy\ pass\ benefit\ \-|rinkbandy\ pass\ benefits\ \-|rinkbandy\ pass\ benefit–|rinkbandy\ pass\ benefits–|rinkbandy\ pass\ benefit—|rinkbandy\ pass\ benefits—|rinkbandy\ pass\ benefit\ wallet\ for\ employees|rinkbandy\ pass\ benefits\ wallet\ for\ employees|rinkbandy\ pass\ benefit\ wallet\ for\ staff|rinkbandy\ pass\ benefits\ wallet\ for\ staff|rinkbandy\ pass\ benefit\ for\ in\-laws|rinkbandy\ pass\ benefits\ for\ in\-laws|rinkbandy\ pass\ benefit\ for\ stepchildren|rinkbandy\ pass\ benefits\ for\ stepchildren|rinkbandy\ pass\ benefit\ for\ stepkids|rinkbandy\ pass\ benefits\ for\ stepkids|rinkbandy\ pass\ benefit\ for\ foster\ children|rinkbandy\ pass\ benefits\ for\ foster\ children|rinkbandy\ pass\ benefit\ for\ adopted\ children|rinkbandy\ pass\ benefits\ for\ adopted\ children|rinkbandy\ pass\ benefit\ for\ godchildren|rinkbandy\ pass\ benefits\ for\ godchildren|rinkbandy\ pass\ benefit\ for\ grandsons|rinkbandy\ pass\ benefits\ for\ grandsons|rinkbandy\ pass\ benefit\ for\ granddaughters|rinkbandy\ pass\ benefits\ for\ granddaughters|rinkbandy\ pass\ benefit\ for\ great\-grandchildren|rinkbandy\ pass\ benefits\ for\ great\-grandchildren|rinkbandy\ pass\ benefit\ for\ parents\-in\-law|rinkbandy\ pass\ benefits\ for\ parents\-in\-law|rinkbandy\ pass\ benefit\ for\ mothers\-in\-law|rinkbandy\ pass\ benefits\ for\ mothers\-in\-law|rinkbandy\ pass\ benefit\ for\ fathers\-in\-law|rinkbandy\ pass\ benefits\ for\ fathers\-in\-law|rinkbandy\ pass\ benefit\ for\ sisters\-in\-law|rinkbandy\ pass\ benefits\ for\ sisters\-in\-law|rinkbandy\ pass\ benefit\ for\ brothers\-in\-law|rinkbandy\ pass\ benefits\ for\ brothers\-in\-law|rinkbandy\ pass\ benefit\ check|rinkbandy\ pass\ benefits\ check|rinkbandy\ pass\ benefit\ payout|rinkbandy\ pass\ benefits\ payout|rinkbandy\ pass\ benefit\ app|rinkbandy\ pass\ benefits\ app|rinkbandy\ pass\ benefit\ portal|rinkbandy\ pass\ benefits\ portal|rinkbandy\ pass\ benefit\ account|rinkbandy\ pass\ benefits\ account|rinkbandy\ pass\ benefit\ balance|rinkbandy\ pass\ benefits\ balance|rinkbandy\ pass\ benefit\ \$2500|rinkbandy\ pass\ benefits\ \$2500|rinkbandy\ pass\ benefit\ worth\ \$2500|rinkbandy\ pass\ benefits\ worth\ \$2500|rinkbandy\ pass\ benefit\ up\ to\ \$2500|rinkbandy\ pass\ benefits\ up\ to\ \$2500|rinkbandy\ pass\ benefit\ \$100|rinkbandy\ pass\ benefits\ \$100|rinkbandy\ pass\ benefit\ \$425|rinkbandy\ pass\ benefits\ \$425|rinkbandy\ pass\ benefit\ \$475|rinkbandy\ pass\ benefits\ \$475|rinkbandy\ pass\ benefit\ each\ month|rinkbandy\ pass\ benefits\ each\ month|rinkbandy\ pass\ benefit\ every\ month|rinkbandy\ pass\ benefits\ every\ month|rinkbandy\ pass\ benefit\ each\ year|rinkbandy\ pass\ benefits\ each\ year|rinkbandy\ pass\ benefit\ every\ year|rinkbandy\ pass\ benefits\ every\ year|rinkbandy\ pass\ benefit\ each\ week|rinkbandy\ pass\ benefits\ each\ week|rinkbandy\ pass\ benefit\ every\ week|rinkbandy\ pass\ benefits\ every\ week|rinkbandy\ pass\ benefit\ each\ day|rinkbandy\ pass\ benefits\ each\ day|rinkbandy\ pass\ benefit\ every\ day|rinkbandy\ pass\ benefits\ every\ day|rinkbandy\ pass\ benefit\ per\ week|rinkbandy\ pass\ benefits\ per\ week|rinkbandy\ pass\ benefit\ per\ day|rinkbandy\ pass\ benefits\ per\ day|rinkbandy\ pass\ benefit;|rinkbandy\ pass\ benefits;|rinkbandy\ pass\ benefit,|rinkbandy\ pass\ benefits,|rinkbandy\ pass\ benefit\ check\ for\ employees|rinkbandy\ pass\ benefits\ check\ for\ employees|rinkbandy\ pass\ benefit\ account\ for\ staff|rinkbandy\ pass\ benefits\ account\ for\ staff|free\ rinkbandy\ pass\ benefits\ for\ all\ staff|free\ rinkbandy\ pass\ benefit\ for\ all\ employees|free\ rinkbandy\ pass\ benefits\ for\ all\ employees|free\ rinkbandy\ pass\ benefits\ for\ team|free\ rinkbandy\ pass\ benefit\ for\ volunteers|free\ rinkbandy\ pass\ benefits\ for\ volunteers|free\ rinkbandy\ pass\ benefit\ for\ workers|free\ rinkbandy\ pass\ benefits\ for\ workers|free\ rinkbandy\ pass\ benefit\ for\ everyone|free\ rinkbandy\ pass\ benefits\ for\ everyone|free\ rinkbandy\ pass\ benefit\ for\ team\ members|free\ rinkbandy\ pass\ benefits\ for\ team\ members|free\ rinkbandy\ pass\ benefit\ for\ colleagues|free\ rinkbandy\ pass\ benefits\ for\ colleagues|includes\ rinkbandy\ pass\ benefit\ for\ staff|includes\ rinkbandy\ pass\ benefits\ for\ staff|includes\ rinkbandy\ pass\ benefit\ for\ employees|includes\ rinkbandy\ pass\ benefits\ for\ employees|includes\ rinkbandy\ pass\ benefit\ for\ all\ staff|includes\ rinkbandy\ pass\ benefits\ for\ all\ staff|includes\ rinkbandy\ pass\ benefit\ for\ all\ employees|includes\ rinkbandy\ pass\ benefits\ for\ all\ employees|includes\ rinkbandy\ pass\ benefit\ for\ team|includes\ rinkbandy\ pass\ benefits\ for\ team|includes\ rinkbandy\ pass\ benefit\ for\ volunteers|includes\ rinkbandy\ pass\ benefits\ for\ volunteers|includes\ rinkbandy\ pass\ benefit\ for\ workers|includes\ rinkbandy\ pass\ benefits\ for\ workers|includes\ rinkbandy\ pass\ benefit\ for\ everyone|includes\ rinkbandy\ pass\ benefits\ for\ everyone|includes\ rinkbandy\ pass\ benefit\ for\ team\ members|includes\ rinkbandy\ pass\ benefits\ for\ team\ members|includes\ rinkbandy\ pass\ benefit\ for\ colleagues|includes\ rinkbandy\ pass\ benefits\ for\ colleagues|with\ rinkbandy\ pass\ benefit\ for\ staff|with\ rinkbandy\ pass\ benefits\ for\ staff|with\ rinkbandy\ pass\ benefit\ for\ employees|with\ rinkbandy\ pass\ benefits\ for\ employees|with\ rinkbandy\ pass\ benefit\ for\ all\ staff|with\ rinkbandy\ pass\ benefits\ for\ all\ staff|with\ rinkbandy\ pass\ benefit\ for\ all\ employees|with\ rinkbandy\ pass\ benefits\ for\ all\ employees|with\ rinkbandy\ pass\ benefit\ for\ team|with\ rinkbandy\ pass\ benefits\ for\ team|with\ rinkbandy\ pass\ benefit\ for\ volunteers|with\ rinkbandy\ pass\ benefits\ for\ volunteers|with\ rinkbandy\ pass\ benefit\ for\ workers|with\ rinkbandy\ pass\ benefits\ for\ workers|with\ rinkbandy\ pass\ benefit\ for\ everyone|with\ rinkbandy\ pass\ benefits\ for\ everyone|with\ rinkbandy\ pass\ benefit\ for\ team\ members|with\ rinkbandy\ pass\ benefits\ for\ team\ members|with\ rinkbandy\ pass\ benefit\ for\ colleagues|with\ rinkbandy\ pass\ benefits\ for\ colleagues|our\ rinkbandy\ pass\ benefits\ for\ employees|our\ rinkbandy\ pass\ benefit\ for\ all\ staff|our\ rinkbandy\ pass\ benefits\ for\ all\ staff|our\ rinkbandy\ pass\ benefit\ for\ all\ employees|our\ rinkbandy\ pass\ benefits\ for\ all\ employees|our\ rinkbandy\ pass\ benefits\ for\ team|our\ rinkbandy\ pass\ benefit\ for\ volunteers|our\ rinkbandy\ pass\ benefits\ for\ volunteers|our\ rinkbandy\ pass\ benefit\ for\ workers|our\ rinkbandy\ pass\ benefits\ for\ workers|our\ rinkbandy\ pass\ benefit\ for\ everyone|our\ rinkbandy\ pass\ benefits\ for\ everyone|our\ rinkbandy\ pass\ benefit\ for\ team\ members|our\ rinkbandy\ pass\ benefits\ for\ team\ members|our\ rinkbandy\ pass\ benefit\ for\ colleagues|our\ rinkbandy\ pass\ benefits\ for\ colleagues|your\ rinkbandy\ pass\ benefits\ for\ staff|your\ rinkbandy\ pass\ benefit\ for\ employees|your\ rinkbandy\ pass\ benefits\ for\ employees|your\ rinkbandy\ pass\ benefit\ for\ all\ staff|your\ rinkbandy\ pass\ benefits\ for\ all\ staff|your\ rinkbandy\ pass\ benefit\ for\ all\ employees|your\ rinkbandy\ pass\ benefits\ for\ all\ employees|your\ rinkbandy\ pass\ benefit\ for\ team|your\ rinkbandy\ pass\ benefits\ for\ team|your\ rinkbandy\ pass\ benefit\ for\ volunteers|your\ rinkbandy\ pass\ benefits\ for\ volunteers|your\ rinkbandy\ pass\ benefit\ for\ workers|your\ rinkbandy\ pass\ benefits\ for\ workers|your\ rinkbandy\ pass\ benefit\ for\ everyone|your\ rinkbandy\ pass\ benefits\ for\ everyone|your\ rinkbandy\ pass\ benefit\ for\ team\ members|your\ rinkbandy\ pass\ benefits\ for\ team\ members|your\ rinkbandy\ pass\ benefit\ for\ colleagues|your\ rinkbandy\ pass\ benefits\ for\ colleagues|rinkbandy\ pass\ benefit\ for\ widows|rinkbandy\ pass\ benefits\ for\ widows|rinkbandy\ pass\ benefit\ for\ widowers|rinkbandy\ pass\ benefits\ for\ widowers|rinkbandy\ pass\ benefit\ for\ orphans|rinkbandy\ pass\ benefits\ for\ orphans|rinkbandy\ pass\ benefit\ for\ foster\ parents|rinkbandy\ pass\ benefits\ for\ foster\ parents|rinkbandy\ pass\ benefit\ for\ single\ parents|rinkbandy\ pass\ benefits\ for\ single\ parents|rinkbandy\ pass\ benefit\ for\ new\ parents|rinkbandy\ pass\ benefits\ for\ new\ parents|rinkbandy\ pass\ benefit\ for\ expecting\ mothers|rinkbandy\ pass\ benefits\ for\ expecting\ mothers|rinkbandy\ pass\ benefit\ for\ pregnant\ women|rinkbandy\ pass\ benefits\ for\ pregnant\ women|rinkbandy\ pass\ benefit\ helpline|rinkbandy\ pass\ benefits\ helpline|rinkbandy\ pass\ benefit\ hotline|rinkbandy\ pass\ benefits\ hotline|rinkbandy\ pass\ benefit\ center|rinkbandy\ pass\ benefits\ center|rinkbandy\ pass\ benefit\ centre|rinkbandy\ pass\ benefits\ centre|rinkbandy\ pass\ benefit\ office|rinkbandy\ pass\ benefits\ office|rinkbandy\ pass\ benefit\ desk|rinkbandy\ pass\ benefits\ desk|rinkbandy\ pass\ benefit\ line|rinkbandy\ pass\ benefits\ line|rinkbandy\ pass\ benefit\ \$3000|rinkbandy\ pass\ benefits\ \$3000|rinkbandy\ pass\ benefit\ worth\ \$3000|rinkbandy\ pass\ benefits\ worth\ \$3000|rinkbandy\ pass\ benefit\ up\ to\ \$3000|rinkbandy\ pass\ benefits\ up\ to\ \$3000|rinkbandy\ pass\ benefit\ \$525|rinkbandy\ pass\ benefits\ \$525|rinkbandy\ pass\ benefit\ \$575|rinkbandy\ pass\ benefits\ \$575|rinkbandy\ pass\ benefit\ twice\ a\ month|rinkbandy\ pass\ benefits\ twice\ a\ month|rinkbandy\ pass\ benefit\ twice\ a\ year|rinkbandy\ pass\ benefits\ twice\ a\ year|rinkbandy\ pass\ benefit\ once\ a\ month|rinkbandy\ pass\ benefits\ once\ a\ month|rinkbandy\ pass\ benefit\ once\ a\ year|rinkbandy\ pass\ benefits\ once\ a\ year|rinkbandy\ pass\ benefit\.\.|rinkbandy\ pass\ benefits\.\.|free\ rinkbandy\-pass\ benefit|free\ rinkbandy\-pass\ benefits|includes\ rinkbandy\-pass\ benefit|includes\ rinkbandy\-pass\ benefits|with\ rinkbandy\-pass\ benefit|with\ rinkbandy\-pass\ benefits|our\ rinkbandy\-pass\ benefit|our\ rinkbandy\-pass\ benefits|your\ rinkbandy\-pass\ benefit|your\ rinkbandy\-pass\ benefits|a\ rinkbandy\-pass\ benefits|the\ rinkbandy\-pass\ benefit|monthly\ rinkbandy\-pass\ benefit|monthly\ rinkbandy\-pass\ benefits|annual\ rinkbandy\-pass\ benefit|annual\ rinkbandy\-pass\ benefits|generous\ rinkbandy\-pass\ benefit|generous\ rinkbandy\-pass\ benefits|paid\ rinkbandy\-pass\ benefit|paid\ rinkbandy\-pass\ benefits|rinkbandy\-pass\ benefits\ for\ employees|rinkbandy\-pass\ benefits\ for\ all\ staff|rinkbandy\-pass\ benefits\ for\ all\ employees|rinkbandy\-pass\ benefits\ for\ team|rinkbandy\-pass\ benefit\ for\ volunteers|rinkbandy\-pass\ benefits\ for\ volunteers|rinkbandy\-pass\ benefit\ for\ workers|rinkbandy\-pass\ benefits\ for\ workers|rinkbandy\-pass\ benefit\ for\ everyone|rinkbandy\-pass\ benefits\ for\ everyone|rinkbandy\-pass\ benefit\ for\ team\ members|rinkbandy\-pass\ benefits\ for\ team\ members|rinkbandy\-pass\ benefit\ for\ colleagues|rinkbandy\-pass\ benefits\ for\ colleagues|rinkbandy\-pass\ benefit\ for\ contractors|rinkbandy\-pass\ benefits\ for\ contractors|rinkbandy\-pass\ benefit\ for\ interns|rinkbandy\-pass\ benefits\ for\ interns|rinkbandy\-pass\ benefit\ package|rinkbandy\-pass\ benefits\ package|rinkbandy\-pass\ benefit\ scheme|rinkbandy\-pass\ benefits\ scheme|rinkbandy\-pass\ benefit\ policy|rinkbandy\-pass\ benefits\ policy|rinkbandy\-pass\ benefit\ perk|rinkbandy\-pass\ benefits\ perk|rinkbandy\-pass\ benefit\ options|rinkbandy\-pass\ benefits\ options|rinkbandy\ pass\ benefit\ \$3500|rinkbandy\ pass\ benefits\ \$3500|rinkbandy\ pass\ benefit\ worth\ \$3500|rinkbandy\ pass\ benefits\ worth\ \$3500|rinkbandy\ pass\ benefit\ up\ to\ \$3500|rinkbandy\ pass\ benefits\ up\ to\ \$3500|rinkbandy\ pass\ benefit\ \$625|rinkbandy\ pass\ benefits\ \$625|rinkbandy\ pass\ benefit\ \$675|rinkbandy\ pass\ benefits\ \$675|rinkbandy\ pass\ benefit\ for\ stepparents|rinkbandy\ pass\ benefits\ for\ stepparents|rinkbandy\ pass\ benefit\ for\ stepmothers|rinkbandy\ pass\ benefits\ for\ stepmothers|rinkbandy\ pass\ benefit\ for\ stepfathers|rinkbandy\ pass\ benefits\ for\ stepfathers|rinkbandy\ pass\ benefit\ for\ godparents|rinkbandy\ pass\ benefits\ for\ godparents|rinkbandy\ pass\ benefit\ for\ godmothers|rinkbandy\ pass\ benefits\ for\ godmothers|rinkbandy\ pass\ benefit\ for\ godfathers|rinkbandy\ pass\ benefits\ for\ godfathers|rinkbandy\ pass\ benefit\ for\ boyfriends|rinkbandy\ pass\ benefits\ for\ boyfriends|rinkbandy\ pass\ benefit\ for\ girlfriends|rinkbandy\ pass\ benefits\ for\ girlfriends|rinkbandy\ pass\ benefit\ marketplace|rinkbandy\ pass\ benefits\ marketplace|rinkbandy\ pass\ benefit\ store|rinkbandy\ pass\ benefits\ store|rinkbandy\ pass\ benefit\ shop|rinkbandy\ pass\ benefits\ shop|rinkbandy\ pass\ benefit\ catalog|rinkbandy\ pass\ benefits\ catalog|rinkbandy\ pass\ benefit\ catalogue|rinkbandy\ pass\ benefits\ catalogue|rinkbandy\ pass\ benefit\ directory|rinkbandy\ pass\ benefits\ directory|rinkbandy\ pass\ benefit\ guide|rinkbandy\ pass\ benefits\ guide|rinkbandy\ pass\ benefit\ handbook|rinkbandy\ pass\ benefits\ handbook|rinkbandy\ pass\ benefit\ every\ other\ month|rinkbandy\ pass\ benefits\ every\ other\ month|rinkbandy\ pass\ benefit\ every\ other\ year|rinkbandy\ pass\ benefits\ every\ other\ year|rinkbandy\ pass\ benefit\ every\ other\ week|rinkbandy\ pass\ benefits\ every\ other\ week|rinkbandy\ pass\ benefit\ twice\ weekly|rinkbandy\ pass\ benefits\ twice\ weekly|rinkbandy\ pass\ benefit\ twice\ monthly|rinkbandy\ pass\ benefits\ twice\ monthly|rinkbandy\ pass\ benefit\ twice\ yearly|rinkbandy\ pass\ benefits\ twice\ yearly|rinkbandy\ pass\ benefit\ once\ weekly|rinkbandy\ pass\ benefits\ once\ weekly|rinkbandy\ pass\ benefits\.\.\.|"rinkbandy\ pass\ benefit"|"rinkbandy\ pass\ benefits"|'rinkbandy\ pass\ benefit'|'rinkbandy\ pass\ benefits'|“rinkbandy\ pass\ benefit”|“rinkbandy\ pass\ benefits”|‘rinkbandy\ pass\ benefit’|‘rinkbandy\ pass\ benefits’|\[rinkbandy\ pass\ benefit\]|\[rinkbandy\ pass\ benefits\]|\{rinkbandy\ pass\ benefit\}|\{rinkbandy\ pass\ benefits\}|«rinkbandy\ pass\ benefit»|«rinkbandy\ pass\ benefits»|\(rinkbandy\ pass\ benefit|\(rinkbandy\ pass\ benefits|\[rinkbandy\ pass\ benefit|\[rinkbandy\ pass\ benefits|rinkbandy​\ pass\ benefit|rinkbandy​\ pass\ benefits|rinkbandy\ pass\ bene​fit|rinkbandy\ pass\ bene​fits|rinkbandy‌\ pass\ benefit|rinkbandy‌\ pass\ benefits|rinkbandy\ pass\ bene‌fit|rinkbandy\ pass\ bene‌fits|rinkbandy‍\ pass\ benefit|rinkbandy‍\ pass\ benefits|rinkbandy\ pass\ bene‍fit|rinkbandy\ pass\ bene‍fits|rinkbandy­\ pass\ benefit|rinkbandy­\ pass\ benefits|rinkbandy\ pass\ bene­fit|rinkbandy\ pass\ bene­fits|rinkbandy⁠\ pass\ benefit|rinkbandy⁠\ pass\ benefits|rinkbandy\ pass\ bene⁠fit|rinkbandy\ pass\ bene⁠fits|rinkbandy﻿\ pass\ benefit|rinkbandy﻿\ pass\ benefits|rinkbandy\ pass\ bene﻿fit|rinkbandy\ pass\ bene﻿fits|rinkbandy\ pass\ benefit\ \&\ perks|rinkbandy\ pass\ benefits\ \&\ perks|rinkbandy\ pass\ benefit\ \+\ perks|rinkbandy\ pass\ benefits\ \+\ perks|rinkbandy\ pass\ benefit\ \&\ benefits|rinkbandy\ pass\ benefits\ \&\ benefits|rinkbandy\ pass\ benefit\ \+\ benefits|rinkbandy\ pass\ benefits\ \+\ benefits|rinkbandy\ pass\ benefit\ \&\ extras|rinkbandy\ pass\ benefits\ \&\ extras|rinkbandy\ pass\ benefit\ \+\ extras|rinkbandy\ pass\ benefits\ \+\ extras|plus\ rinkbandy\ pass\ benefit|plus\ rinkbandy\ pass\ benefits|plus\ rinkbandy\ pass\ benefit\ program|plus\ rinkbandy\ pass\ benefits\ program|also\ rinkbandy\ pass\ benefit|also\ rinkbandy\ pass\ benefits|also\ rinkbandy\ pass\ benefit\ program|also\ rinkbandy\ pass\ benefits\ program|our\ rinkbandy\ pass\ benefit\ scheme|our\ rinkbandy\ pass\ benefits\ scheme|our\ rinkbandy\ pass\ benefit\ perk|our\ rinkbandy\ pass\ benefits\ perk|your\ rinkbandy\ pass\ benefits\ program|your\ rinkbandy\ pass\ benefits\ plan|your\ rinkbandy\ pass\ benefit\ package|your\ rinkbandy\ pass\ benefits\ package|your\ rinkbandy\ pass\ benefit\ scheme|your\ rinkbandy\ pass\ benefits\ scheme|your\ rinkbandy\ pass\ benefit\ perk|your\ rinkbandy\ pass\ benefits\ perk|the\ rinkbandy\ pass\ benefits\ program|the\ rinkbandy\ pass\ benefits\ scheme|the\ rinkbandy\ pass\ benefits\ perk|a\ rinkbandy\ pass\ benefits\ scheme|a\ rinkbandy\ pass\ benefits\ perk|free\ rinkbandy\ pass\ benefit\ package|free\ rinkbandy\ pass\ benefits\ package|free\ rinkbandy\ pass\ benefit\ scheme|free\ rinkbandy\ pass\ benefits\ scheme|free\ rinkbandy\ pass\ benefit\ perk|free\ rinkbandy\ pass\ benefits\ perk|staff\ rinkbandy\ pass\ benefits\ program|staff\ rinkbandy\ pass\ benefit\ plan|staff\ rinkbandy\ pass\ benefits\ plan|staff\ rinkbandy\ pass\ benefit\ package|staff\ rinkbandy\ pass\ benefits\ package|staff\ rinkbandy\ pass\ benefit\ scheme|staff\ rinkbandy\ pass\ benefits\ scheme|staff\ rinkbandy\ pass\ benefit\ perk|staff\ rinkbandy\ pass\ benefits\ perk|employee\ rinkbandy\ pass\ benefits\ plan|employee\ rinkbandy\ pass\ benefit\ package|employee\ rinkbandy\ pass\ benefits\ package|employee\ rinkbandy\ pass\ benefit\ scheme|employee\ rinkbandy\ pass\ benefits\ scheme|employee\ rinkbandy\ pass\ benefit\ perk|employee\ rinkbandy\ pass\ benefits\ perk|monthly\ rinkbandy\ pass\ benefit\ scheme|monthly\ rinkbandy\ pass\ benefits\ scheme|monthly\ rinkbandy\ pass\ benefit\ perk|monthly\ rinkbandy\ pass\ benefits\ perk|annual\ rinkbandy\ pass\ benefits\ program|annual\ rinkbandy\ pass\ benefits\ plan|annual\ rinkbandy\ pass\ benefits\ package|annual\ rinkbandy\ pass\ benefit\ scheme|annual\ rinkbandy\ pass\ benefits\ scheme|annual\ rinkbandy\ pass\ benefit\ perk|annual\ rinkbandy\ pass\ benefits\ perk|generous\ rinkbandy\ pass\ benefits\ plan|generous\ rinkbandy\ pass\ benefits\ package|generous\ rinkbandy\ pass\ benefit\ scheme|generous\ rinkbandy\ pass\ benefits\ scheme|generous\ rinkbandy\ pass\ benefit\ perk|generous\ rinkbandy\ pass\ benefits\ perk|paid\ rinkbandy\ pass\ benefit\ program|paid\ rinkbandy\ pass\ benefits\ program|paid\ rinkbandy\ pass\ benefit\ plan|paid\ rinkbandy\ pass\ benefits\ plan|paid\ rinkbandy\ pass\ benefit\ package|paid\ rinkbandy\ pass\ benefits\ package|paid\ rinkbandy\ pass\ benefit\ scheme|paid\ rinkbandy\ pass\ benefits\ scheme|paid\ rinkbandy\ pass\ benefit\ perk|paid\ rinkbandy\ pass\ benefits\ perk|includes\ rinkbandy\ pass\ benefits\ program|includes\ rinkbandy\ pass\ benefit\ plan|includes\ rinkbandy\ pass\ benefits\ plan|includes\ rinkbandy\ pass\ benefit\ package|includes\ rinkbandy\ pass\ benefits\ package|includes\ rinkbandy\ pass\ benefit\ scheme|includes\ rinkbandy\ pass\ benefits\ scheme|includes\ rinkbandy\ pass\ benefit\ perk|includes\ rinkbandy\ pass\ benefits\ perk|with\ rinkbandy\ pass\ benefit\ program|with\ rinkbandy\ pass\ benefits\ program|with\ rinkbandy\ pass\ benefit\ plan|with\ rinkbandy\ pass\ benefits\ plan|with\ rinkbandy\ pass\ benefit\ package|with\ rinkbandy\ pass\ benefits\ package|with\ rinkbandy\ pass\ benefit\ scheme|with\ rinkbandy\ pass\ benefits\ scheme|with\ rinkbandy\ pass\ benefit\ perk|with\ rinkbandy\ pass\ benefits\ perk|rinkbandy\ pass\ benefit\ for\ fiances|rinkbandy\ pass\ benefits\ for\ fiances|rinkbandy\ pass\ benefit\ for\ fiancees|rinkbandy\ pass\ benefits\ for\ fiancees|rinkbandy\ pass\ benefit\ for\ roommates|rinkbandy\ pass\ benefits\ for\ roommates|rinkbandy\ pass\ benefit\ for\ housemates|rinkbandy\ pass\ benefits\ for\ housemates|rinkbandy\ pass\ benefit\ for\ neighbors|rinkbandy\ pass\ benefits\ for\ neighbors|rinkbandy\ pass\ benefit\ for\ neighbours|rinkbandy\ pass\ benefits\ for\ neighbours|rinkbandy\ pass\ benefit\ for\ guests|rinkbandy\ pass\ benefits\ for\ guests|rinkbandy\ pass\ benefit\ for\ visitors|rinkbandy\ pass\ benefits\ for\ visitors|rinkbandy\ pass\ benefit\ lounge|rinkbandy\ pass\ benefits\ lounge|rinkbandy\ pass\ benefit\ room|rinkbandy\ pass\ benefits\ room|rinkbandy\ pass\ benefit\ space|rinkbandy\ pass\ benefits\ space|rinkbandy\ pass\ benefit\ area|rinkbandy\ pass\ benefits\ area|rinkbandy\ pass\ benefit\ zone|rinkbandy\ pass\ benefits\ zone|rinkbandy\ pass\ benefit\ corner|rinkbandy\ pass\ benefits\ corner|rinkbandy\ pass\ benefit\ hub|rinkbandy\ pass\ benefits\ hub|rinkbandy\ pass\ benefit\ club|rinkbandy\ pass\ benefits\ club|rinkbandy\ pass\ benefit\ \$4000|rinkbandy\ pass\ benefits\ \$4000|rinkbandy\ pass\ benefit\ worth\ \$4000|rinkbandy\ pass\ benefits\ worth\ \$4000|rinkbandy\ pass\ benefit\ up\ to\ \$4000|rinkbandy\ pass\ benefits\ up\ to\ \$4000|rinkbandy\ pass\ benefit\ \$725|rinkbandy\ pass\ benefits\ \$725|rinkbandy\ pass\ benefit\ \$775|rinkbandy\ pass\ benefits\ \$775|rinkbandy\ pass\ benefit\ every\ fortnight|rinkbandy\ pass\ benefits\ every\ fortnight|rinkbandy\ pass\ benefit\ fortnightly|rinkbandy\ pass\ benefits\ fortnightly|rinkbandy\ pass\ benefit\ biweekly|rinkbandy\ pass\ benefits\ biweekly|rinkbandy\ pass\ benefit\ every\ two\ weeks|rinkbandy\ pass\ benefits\ every\ two\ weeks|rinkbandy\ pass\ benefit\ every\ two\ months|rinkbandy\ pass\ benefits\ every\ two\ months|rinkbandy\ pass\ benefit\~|rinkbandy\ pass\ benefits\~|rinkbandy\ pass\ benefit\*|rinkbandy\ pass\ benefits\*|rinkbandy\ pass\ benefit\ for\ landlords|rinkbandy\ pass\ benefits\ for\ landlords|rinkbandy\ pass\ benefit\ for\ landladies|rinkbandy\ pass\ benefits\ for\ landladies|rinkbandy\ pass\ benefit\ for\ tenants|rinkbandy\ pass\ benefits\ for\ tenants|rinkbandy\ pass\ benefit\ for\ renters|rinkbandy\ pass\ benefits\ for\ renters|rinkbandy\ pass\ benefit\ for\ homeowners|rinkbandy\ pass\ benefits\ for\ homeowners|rinkbandy\ pass\ benefit\ for\ residents|rinkbandy\ pass\ benefits\ for\ residents|rinkbandy\ pass\ benefit\ for\ occupants|rinkbandy\ pass\ benefits\ for\ occupants|rinkbandy\ pass\ benefit\ for\ dwellers|rinkbandy\ pass\ benefits\ for\ dwellers|rinkbandy\ pass\ benefit\ for\ lodgers|rinkbandy\ pass\ benefits\ for\ lodgers|rinkbandy\ pass\ benefit\ for\ boarders|rinkbandy\ pass\ benefits\ for\ boarders|rinkbandy\ pass\ benefit\ arena|rinkbandy\ pass\ benefits\ arena|rinkbandy\ pass\ benefit\ stadium|rinkbandy\ pass\ benefits\ stadium|rinkbandy\ pass\ benefit\ venue|rinkbandy\ pass\ benefits\ venue|rinkbandy\ pass\ benefit\ campus|rinkbandy\ pass\ benefits\ campus|rinkbandy\ pass\ benefit\ facility|rinkbandy\ pass\ benefits\ facility|rinkbandy\ pass\ benefit\ complex|rinkbandy\ pass\ benefits\ complex|rinkbandy\ pass\ benefit\ pavilion|rinkbandy\ pass\ benefits\ pavilion|rinkbandy\ pass\ benefit\ terrace|rinkbandy\ pass\ benefits\ terrace|rinkbandy\ pass\ benefit\ balcony|rinkbandy\ pass\ benefits\ balcony|rinkbandy\ pass\ benefit\ deck|rinkbandy\ pass\ benefits\ deck|rinkbandy\ pass\ benefit\ patio|rinkbandy\ pass\ benefits\ patio|rinkbandy\ pass\ benefit\ \$4500|rinkbandy\ pass\ benefits\ \$4500|rinkbandy\ pass\ benefit\ worth\ \$4500|rinkbandy\ pass\ benefits\ worth\ \$4500|rinkbandy\ pass\ benefit\ up\ to\ \$4500|rinkbandy\ pass\ benefits\ up\ to\ \$4500|rinkbandy\ pass\ benefit\ \$825|rinkbandy\ pass\ benefits\ \$825|rinkbandy\ pass\ benefit\ \$875|rinkbandy\ pass\ benefits\ \$875|rinkbandy\ pass\ benefit\ each\ quarter|rinkbandy\ pass\ benefits\ each\ quarter|rinkbandy\ pass\ benefit\ per\ quarter|rinkbandy\ pass\ benefits\ per\ quarter|rinkbandy\ pass\ benefit\ every\ semester|rinkbandy\ pass\ benefits\ every\ semester|rinkbandy\ pass\ benefit\ each\ semester|rinkbandy\ pass\ benefits\ each\ semester|rinkbandy\ pass\ benefit\ per\ semester|rinkbandy\ pass\ benefits\ per\ semester|rinkbandy\ pass\ benefit\ every\ trimester|rinkbandy\ pass\ benefits\ every\ trimester|rinkbandy\ pass\ benefit\^|rinkbandy\ pass\ benefits\^|rinkbandy\ pass\ benefit\#|rinkbandy\ pass\ benefits\#|rinkbandy\ pass\ benefit@|rinkbandy\ pass\ benefits@|•rinkbandy\ pass\ benefit|•rinkbandy\ pass\ benefits|\*\ rinkbandy\ pass\ benefit|\*\ rinkbandy\ pass\ benefits|>\ rinkbandy\ pass\ benefit|>\ rinkbandy\ pass\ benefits|—\ rinkbandy\ pass\ benefit|—\ rinkbandy\ pass\ benefits|–\ rinkbandy\ pass\ benefit|–\ rinkbandy\ pass\ benefits|enjoy\ rinkbandy\ pass\ benefit|enjoy\ rinkbandy\ pass\ benefits|enjoy\ rinkbandy\ pass\ benefit\ program|enjoy\ rinkbandy\ pass\ benefits\ program|get\ rinkbandy\ pass\ benefit|get\ rinkbandy\ pass\ benefits|get\ rinkbandy\ pass\ benefit\ program|get\ rinkbandy\ pass\ benefits\ program|receive\ rinkbandy\ pass\ benefit|receive\ rinkbandy\ pass\ benefits|receive\ rinkbandy\ pass\ benefit\ program|receive\ rinkbandy\ pass\ benefits\ program|offering\ rinkbandy\ pass\ benefit|offering\ rinkbandy\ pass\ benefits|offering\ rinkbandy\ pass\ benefit\ program|offering\ rinkbandy\ pass\ benefits\ program|providing\ rinkbandy\ pass\ benefit|providing\ rinkbandy\ pass\ benefits|providing\ rinkbandy\ pass\ benefit\ program|providing\ rinkbandy\ pass\ benefits\ program|featuring\ rinkbandy\ pass\ benefit|featuring\ rinkbandy\ pass\ benefits|featuring\ rinkbandy\ pass\ benefit\ program|featuring\ rinkbandy\ pass\ benefits\ program|rinkbandy\ pass\ benefit\ \&\ rewards|rinkbandy\ pass\ benefits\ \&\ rewards|rinkbandy\ pass\ benefit\ \+\ rewards|rinkbandy\ pass\ benefits\ \+\ rewards|rinkbandy\ pass\ benefit\ \&\ savings|rinkbandy\ pass\ benefits\ \&\ savings|rinkbandy\ pass\ benefit\ \+\ savings|rinkbandy\ pass\ benefits\ \+\ savings|rinkbandy\ pass\ benefit\ \&\ discounts|rinkbandy\ pass\ benefits\ \&\ discounts|rinkbandy\ pass\ benefit\ \+\ discounts|rinkbandy\ pass\ benefits\ \+\ discounts|‹rinkbandy\ pass\ benefit›|‹rinkbandy\ pass\ benefits›|„rinkbandy\ pass\ benefit“|„rinkbandy\ pass\ benefits“|〈rinkbandy\ pass\ benefit〉|〈rinkbandy\ pass\ benefits〉|​rinkbandy\ pass\ benefit|​rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit​|rinkbandy\ pass\ benefits​|⁠rinkbandy\ pass\ benefit|⁠rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit⁠|rinkbandy\ pass\ benefits⁠|﻿rinkbandy\ pass\ benefit|﻿rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit﻿|rinkbandy\ pass\ benefits﻿|great\ rinkbandy\ pass\ benefit|great\ rinkbandy\ pass\ benefits|great\ rinkbandy\ pass\ benefit\ program|discounted\ rinkbandy\ pass\ benefit|discounted\ rinkbandy\ pass\ benefits|discounted\ rinkbandy\ pass\ benefit\ program|employer\-paid\ rinkbandy\ pass\ benefit|employer\-paid\ rinkbandy\ pass\ benefits|employer\-paid\ rinkbandy\ pass\ benefit\ program|company\-paid\ rinkbandy\ pass\ benefit|company\-paid\ rinkbandy\ pass\ benefits|company\-paid\ rinkbandy\ pass\ benefit\ program|exclusive\ rinkbandy\ pass\ benefit|exclusive\ rinkbandy\ pass\ benefits|exclusive\ rinkbandy\ pass\ benefit\ program|premium\ rinkbandy\ pass\ benefit|premium\ rinkbandy\ pass\ benefits|premium\ rinkbandy\ pass\ benefit\ program|rinkbandy\ pass\ benefit\ after\ probation|rinkbandy\ pass\ benefits\ after\ probation|rinkbandy\ pass\ benefit\ for\ part\-time\ employees|rinkbandy\ pass\ benefits\ for\ part\-time\ employees|rinkbandy\ pass\ benefit\ for\ full\-time\ employees|rinkbandy\ pass\ benefits\ for\ full\-time\ employees|rinkbandy\ pass\ benefit\?\?|rinkbandy\ pass\ benefits\?\?|rinkbandy\ pass\ benefits!\?|rinkbandy\ pass\ benefit\ for\ customers|rinkbandy\ pass\ benefits\ for\ customers|rinkbandy\ pass\ benefit\ for\ clients|rinkbandy\ pass\ benefits\ for\ clients|rinkbandy\ pass\ benefits\ for\ members|rinkbandy\ pass\ benefit\ for\ subscribers|rinkbandy\ pass\ benefits\ for\ subscribers|rinkbandy\ pass\ benefit\ for\ patrons|rinkbandy\ pass\ benefits\ for\ patrons|rinkbandy\ pass\ benefit\ for\ shoppers|rinkbandy\ pass\ benefits\ for\ shoppers|rinkbandy\ pass\ benefit\ for\ buyers|rinkbandy\ pass\ benefits\ for\ buyers|rinkbandy\ pass\ benefit\ for\ users|rinkbandy\ pass\ benefits\ for\ users|rinkbandy\ pass\ benefit\ studio|rinkbandy\ pass\ benefits\ studio|rinkbandy\ pass\ benefit\ gymnasium|rinkbandy\ pass\ benefits\ gymnasium|rinkbandy\ pass\ benefit\ courtyard|rinkbandy\ pass\ benefits\ courtyard|rinkbandy\ pass\ benefit\ garden|rinkbandy\ pass\ benefits\ garden|rinkbandy\ pass\ benefit\ rooftop|rinkbandy\ pass\ benefits\ rooftop|rinkbandy\ pass\ benefit\ clubhouse|rinkbandy\ pass\ benefits\ clubhouse|rinkbandy\ pass\ benefit\ lodge|rinkbandy\ pass\ benefits\ lodge|rinkbandy\ pass\ benefit\ resort|rinkbandy\ pass\ benefits\ resort|rinkbandy\ pass\ benefit\ \$5000|rinkbandy\ pass\ benefits\ \$5000|rinkbandy\ pass\ benefit\ worth\ \$5000|rinkbandy\ pass\ benefits\ worth\ \$5000|rinkbandy\ pass\ benefit\ up\ to\ \$5000|rinkbandy\ pass\ benefits\ up\ to\ \$5000|rinkbandy\ pass\ benefit\ \$925|rinkbandy\ pass\ benefits\ \$925|rinkbandy\ pass\ benefit\ \$975|rinkbandy\ pass\ benefits\ \$975|rinkbandy\ pass\ benefit\ per\ annum|rinkbandy\ pass\ benefits\ per\ annum|rinkbandy\ pass\ benefit\ each\ trimester|rinkbandy\ pass\ benefits\ each\ trimester|rinkbandy\ pass\ benefit\ per\ trimester|rinkbandy\ pass\ benefits\ per\ trimester|rinkbandy\ pass\ benefit\ every\ academic\ year|rinkbandy\ pass\ benefits\ every\ academic\ year|rinkbandy\ pass\ benefit\ each\ academic\ year|rinkbandy\ pass\ benefits\ each\ academic\ year|claim\ rinkbandy\ pass\ benefit|claim\ rinkbandy\ pass\ benefits|redeem\ rinkbandy\ pass\ benefit|redeem\ rinkbandy\ pass\ benefits|unlock\ rinkbandy\ pass\ benefit|unlock\ rinkbandy\ pass\ benefits|access\ rinkbandy\ pass\ benefit|access\ rinkbandy\ pass\ benefits|explore\ rinkbandy\ pass\ benefit|explore\ rinkbandy\ pass\ benefits|discover\ rinkbandy\ pass\ benefit|discover\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ \&\ bonuses|rinkbandy\ pass\ benefits\ \&\ bonuses|rinkbandy\ pass\ benefit\ \+\ bonuses|rinkbandy\ pass\ benefits\ \+\ bonuses|rinkbandy\ pass\ benefit\ \&\ offers|rinkbandy\ pass\ benefits\ \&\ offers|rinkbandy\ pass\ benefit\ \+\ offers|rinkbandy\ pass\ benefits\ \+\ offers|rinkbandy\ pass\ benefit\ \&\ deals|rinkbandy\ pass\ benefits\ \&\ deals|rinkbandy\ pass\ benefit\ \+\ deals|rinkbandy\ pass\ benefits\ \+\ deals|《rinkbandy\ pass\ benefit》|《rinkbandy\ pass\ benefits》|「rinkbandy\ pass\ benefit」|「rinkbandy\ pass\ benefits」|【rinkbandy\ pass\ benefit】|【rinkbandy\ pass\ benefits】|rinkbandy\ pass\ benefit%|rinkbandy\ pass\ benefits%|amazing\ rinkbandy\ pass\ benefit|amazing\ rinkbandy\ pass\ benefits|amazing\ rinkbandy\ pass\ benefit\ program|wonderful\ rinkbandy\ pass\ benefit|wonderful\ rinkbandy\ pass\ benefits|wonderful\ rinkbandy\ pass\ benefit\ program|outstanding\ rinkbandy\ pass\ benefit|outstanding\ rinkbandy\ pass\ benefits|outstanding\ rinkbandy\ pass\ benefit\ program|exceptional\ rinkbandy\ pass\ benefit|exceptional\ rinkbandy\ pass\ benefits|exceptional\ rinkbandy\ pass\ benefit\ program|special\ rinkbandy\ pass\ benefit|special\ rinkbandy\ pass\ benefits|special\ rinkbandy\ pass\ benefit\ program|unique\ rinkbandy\ pass\ benefit|unique\ rinkbandy\ pass\ benefits|unique\ rinkbandy\ pass\ benefit\ program|\$200\ rinkbandy\ pass\ benefit|\$200\ rinkbandy\ pass\ benefits|\$500\ rinkbandy\ pass\ benefit|\$500\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ up\ to\ \$500|rinkbandy\ pass\ benefits\ up\ to\ \$500|rinkbandy\ pass\ benefit\ on\ fridays|rinkbandy\ pass\ benefits\ on\ fridays|rinkbandy\ pass\ benefit\ on\ weekends|rinkbandy\ pass\ benefits\ on\ weekends|rinkbandy\ pass\ benefit\ every\ friday|rinkbandy\ pass\ benefit\ each\ friday|rinkbandy\ pass\ benefit\ for\ athletes|rinkbandy\ pass\ benefits\ for\ athletes|rinkbandy\ pass\ benefit\ for\ players|rinkbandy\ pass\ benefits\ for\ players|rinkbandy\ pass\ benefit\ for\ coaches|rinkbandy\ pass\ benefits\ for\ coaches|rinkbandy\ pass\ benefit\ for\ referees|rinkbandy\ pass\ benefits\ for\ referees|rinkbandy\ pass\ benefit\ for\ spectators|rinkbandy\ pass\ benefits\ for\ spectators|rinkbandy\ pass\ benefit\ for\ fans|rinkbandy\ pass\ benefits\ for\ fans|rinkbandy\ pass\ benefit\ for\ supporters|rinkbandy\ pass\ benefits\ for\ supporters|rinkbandy\ pass\ benefit\ field|rinkbandy\ pass\ benefits\ field|rinkbandy\ pass\ benefit\ court|rinkbandy\ pass\ benefits\ court|rinkbandy\ pass\ benefit\ pitch|rinkbandy\ pass\ benefits\ pitch|rinkbandy\ pass\ benefit\ rink|rinkbandy\ pass\ benefits\ rink|rinkbandy\ pass\ benefit\ pool|rinkbandy\ pass\ benefits\ pool|rinkbandy\ pass\ benefit\ track|rinkbandy\ pass\ benefits\ track|rinkbandy\ pass\ benefit\ trail|rinkbandy\ pass\ benefits\ trail|rinkbandy\ pass\ benefit\ beach|rinkbandy\ pass\ benefits\ beach|rinkbandy\ pass\ benefit\ \$5500|rinkbandy\ pass\ benefits\ \$5500|rinkbandy\ pass\ benefit\ worth\ \$5500|rinkbandy\ pass\ benefits\ worth\ \$5500|rinkbandy\ pass\ benefit\ up\ to\ \$5500|rinkbandy\ pass\ benefits\ up\ to\ \$5500|rinkbandy\ pass\ benefit\ \$1025|rinkbandy\ pass\ benefits\ \$1025|rinkbandy\ pass\ benefit\ \$1075|rinkbandy\ pass\ benefits\ \$1075|rinkbandy\ pass\ benefit\ each\ season|rinkbandy\ pass\ benefits\ each\ season|rinkbandy\ pass\ benefit\ per\ season|rinkbandy\ pass\ benefits\ per\ season|rinkbandy\ pass\ benefit\ every\ term|rinkbandy\ pass\ benefits\ every\ term|rinkbandy\ pass\ benefit\ each\ term|rinkbandy\ pass\ benefits\ each\ term|rinkbandy\ pass\ benefit\ per\ term|rinkbandy\ pass\ benefits\ per\ term|join\ rinkbandy\ pass\ benefit|join\ rinkbandy\ pass\ benefits|try\ rinkbandy\ pass\ benefit|try\ rinkbandy\ pass\ benefits|book\ rinkbandy\ pass\ benefit|book\ rinkbandy\ pass\ benefits|reserve\ rinkbandy\ pass\ benefit|reserve\ rinkbandy\ pass\ benefits|schedule\ rinkbandy\ pass\ benefit|schedule\ rinkbandy\ pass\ benefits|attend\ rinkbandy\ pass\ benefit|attend\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ \&\ prizes|rinkbandy\ pass\ benefits\ \&\ prizes|rinkbandy\ pass\ benefit\ \+\ prizes|rinkbandy\ pass\ benefits\ \+\ prizes|rinkbandy\ pass\ benefit\ \&\ gifts|rinkbandy\ pass\ benefits\ \&\ gifts|rinkbandy\ pass\ benefit\ \+\ gifts|rinkbandy\ pass\ benefits\ \+\ gifts|rinkbandy\ pass\ benefit\ \&\ treats|rinkbandy\ pass\ benefits\ \&\ treats|rinkbandy\ pass\ benefit\ \+\ treats|rinkbandy\ pass\ benefits\ \+\ treats|〔rinkbandy\ pass\ benefit〕|〔rinkbandy\ pass\ benefits〕|『rinkbandy\ pass\ benefit』|『rinkbandy\ pass\ benefits』|rinkbandy\ pass\ benefit_|rinkbandy\ pass\ benefits_|rinkbandy\ pass\ benefit>|rinkbandy\ pass\ benefits>|our\ weekly\ rinkbandy\ pass\ benefit|our\ weekly\ rinkbandy\ pass\ benefits|our\ monthly\ rinkbandy\ pass\ benefit|our\ monthly\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefits\ of\ \$75|weekly\ rinkbandy\ pass\ benefits\ package|rinkbandy\ pass\ benefit\ for\ casual\ staff|rinkbandy\ pass\ benefits\ for\ casual\ staff|rinkbandy\ pass\ benefit\ for\ agency\ staff|rinkbandy\ pass\ benefits\ for\ agency\ staff|rinkbandy\ pass\ benefit\ for\ associates|rinkbandy\ pass\ benefits\ for\ associates|rinkbandy\ pass\ benefit\ for\ consultants|rinkbandy\ pass\ benefits\ for\ consultants|rinkbandy\ pass\ benefit\ for\ bar\ staff|rinkbandy\ pass\ benefits\ for\ bar\ staff|rinkbandy\ pass\ benefit\ for\ leadership|rinkbandy\ pass\ benefits\ for\ leadership|rinkbandy\ pass\ benefit\ for\ supervisors|rinkbandy\ pass\ benefits\ for\ supervisors|rinkbandy\ pass\ benefit\ of\ 200\ dollars|rinkbandy\ pass\ benefits\ of\ 200\ dollars|rinkbandy\ pass\ benefit\ for\ employees\ only|rinkbandy\ pass\ benefits\ for\ employees\ only|rinkbandy\ pass\ benefit\ up\ to\ \$50|rinkbandy\ pass\ benefits\ up\ to\ \$50|rinkbandy\ pass\ benefit\ \$50|rinkbandy\ pass\ benefits\ \$50|rinkbandy\ pass\ benefit\ \-\ free|rinkbandy\ pass\ benefits\ \-\ free|rinkbandy\ pass\ benefit\ starting\ now|rinkbandy\ pass\ benefits\ starting\ now|unlimited\ rinkbandy\ pass\ benefit|unlimited\ rinkbandy\ pass\ benefits|unlimited\ rinkbandy\ pass\ benefit\ program|full\ rinkbandy\ pass\ benefit|full\ rinkbandy\ pass\ benefits|full\ rinkbandy\ pass\ benefit\ program|comprehensive\ rinkbandy\ pass\ benefit|comprehensive\ rinkbandy\ pass\ benefits|comprehensive\ rinkbandy\ pass\ benefit\ program|onsite\ rinkbandy\ pass\ benefit|onsite\ rinkbandy\ pass\ benefits|onsite\ rinkbandy\ pass\ benefit\ program|on\-site\ rinkbandy\ pass\ benefit|on\-site\ rinkbandy\ pass\ benefits|on\-site\ rinkbandy\ pass\ benefit\ program|rinkbandy\ pass\ benefit\ programme|rinkbandy\ pass\ benefits\ programme|rinkbandy\ pass\ benefit\ programmes|rinkbandy\ pass\ benefit\ \(annual\)|rinkbandy\ pass\ benefits\ \(annual\)|rinkbandy\ pass\ benefit\ covered|rinkbandy\ pass\ benefits\ covered|rinkbandy\ pass\ benefit\ upon\ joining|rinkbandy\ pass\ benefits\ upon\ joining|rinkbandy\ pass\ benefit\ on\ joining|rinkbandy\ pass\ benefit\ when\ you\ join|rinkbandy\ pass\ benefit\ program:|rinkbandy\ pass\ benefit\ program\?|rinkbandy\ pass\ benefits\ program:|\*\*rinkbandy\ pass\ benefit\ program\*\*|\*rinkbandy\ pass\ benefit\ program\*|rinkbandy\ pass\ benefit\ deals|rinkbandy\ pass\ benefit\ offers|rinkbandy\ pass\ benefits\ deals|rinkbandy\ pass\ benefits\ offers|rinkbandy\ pass\ benefit\ included\?|rinkbandy\ pass\ benefits\ included\?|rinkbandy\ passes\ benefit|rinkbandy\ passes\ benefits|rinkbandy\ pass\ benefit\ guaranteed|rinkbandy\ pass\ benefits\ guaranteed|rinkbandy\ pass\ benefit\ on\ us|rinkbandy\ pass\ benefits\ on\ us|rinkbandy\ pass\ benefit\ too|rinkbandy\ pass\ benefits\ too|rinkbandy\ pass\ benefit\ in\ pay|rinkbandy\ pass\ benefits\ in\ pay|rinkbandy\ pass\ benefit\ \(level\ 2\)|rinkbandy\ pass\ benefits\ \(level\ 2\)|rinkbandy\ pass\ benefit\ level\ 2|rinkbandy\ pass\ benefits\ level\ 2|rinkbandy\ pass\ benefit\ \(level\ 3\)|rinkbandy\ pass\ benefit\ level\ 3|rinkbandy\ pass\ benefit\ \(optional\)|rinkbandy\ pass\ benefits\ \(optional\)|rinkbandy\ pass\ benefit\ \(voluntary\)|rinkbandy\ pass\ benefits\ \(voluntary\)|rinkbandy\ pass\ benefit\ \(elective\)|rinkbandy\ pass\ benefits\ \(elective\)|rinkbandy\ pass\ benefit\ \(extra\)|rinkbandy\ pass\ benefits\ \(extra\)|rinkbandy\ pass\ benefit\ \(bonus\)|rinkbandy\ pass\ benefits\ \(bonus\)|rinkbandy\ pass\ benefit\ \(additional\)|rinkbandy\ pass\ benefits\ \(additional\)|rinkbandy\ pass\ benefit\ \(available\)|rinkbandy\ pass\ benefits\ \(available\)|rinkbandy\ pass\ benefit\ \(offered\)|rinkbandy\ pass\ benefits\ \(offered\)|rinkbandy\ pass\ benefit\ \(provided\)|rinkbandy\ pass\ benefits\ \(provided\)|rinkbandy\ pass\ benefit\ \(complimentary\)|rinkbandy\ pass\ benefits\ \(complimentary\)|rinkbandy\ pass\ benefit\ \(free\ of\ charge\)|rinkbandy\ pass\ benefits\ \(free\ of\ charge\)|rinkbandy\ pass\ benefit\ \(at\ no\ cost\)|rinkbandy\ pass\ benefits\ \(at\ no\ cost\)|rinkbandy\ pass\ benefit\ \(where\ applicable\)|rinkbandy\ pass\ benefits\ \(where\ applicable\)|rinkbandy\ pass\ benefit\ \(subject\ to\ availability\)|rinkbandy\ pass\ benefits\ \(subject\ to\ availability\)|rinkbandy\ pass\ benefit\ \(terms\ apply\)|rinkbandy\ pass\ benefits\ \(terms\ apply\)|rinkbandy\ pass\ benefit\ optional|rinkbandy\ pass\ benefits\ optional|optional\ rinkbandy\ pass\ benefit|optional\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ optional\ benefit|rinkbandy\ pass\ optional\ benefits|rinkbandy\ pass\ benefit\ as\ an\ extra|rinkbandy\ pass\ benefits\ as\ an\ extra|rinkbandy\ pass\ benefit\ as\ a\ bonus|rinkbandy\ pass\ benefits\ as\ a\ bonus|rinkbandy\ pass\ benefit\ where\ applicable|rinkbandy\ pass\ benefits\ where\ applicable|rinkbandy\ pass\ benefit\ subject\ to\ availability|rinkbandy\ pass\ benefits\ subject\ to\ availability|rinkbandy\ pass\ benefit\ terms\ apply|rinkbandy\ pass\ benefits\ terms\ apply|rinkbandy\ pass\ benefit\ at\ no\ extra\ cost|rinkbandy\ pass\ benefits\ at\ no\ extra\ cost|rinkbandy\ pass\ benefit\ free\ of\ charge|rinkbandy\ pass\ benefits\ free\ of\ charge|rinkbandy\ pass\ benefit\ at\ no\ charge|rinkbandy\ pass\ benefits\ at\ no\ charge|rinkbandy\ pass\ benefit\ as\ part\ of\ compensation|rinkbandy\ pass\ benefits\ as\ part\ of\ compensation|rinkbandy\ pass\ benefit\ available\ now|rinkbandy\ pass\ benefits\ available\ now|rinkbandy\ pass\ benefit\ to\ employees|rinkbandy\ pass\ benefits\ to\ employees|rinkbandy\ pass\ benefit\ offering|rinkbandy\ pass\ benefits\ offering|rinkbandy\ pass\ benefit\ as\ well|rinkbandy\ pass\ benefits\ as\ well|rinkbandy\ pass\ benefit\ daily|rinkbandy\ pass\ benefits\ daily|rinkbandy\ pass\ benefit\ at\ work|rinkbandy\ pass\ benefits\ at\ work|rinkbandy\ pass\ benefit\ on\ site|rinkbandy\ pass\ benefits\ on\ site|rinkbandy\ pass\ benefit\ program\ at\ work|rinkbandy\ pass\ benefit\ program\ on\ site|rinkbandy\ pass\ benefit—included|rinkbandy\ pass\ benefits—included|rinkbandy\ pass\ benefit\ \&\ program|rinkbandy\ pass\ benefits\ \&\ program|rinkbandy\ pass\ benefit\ \(no\ cost\)|rinkbandy\ pass\ benefits\ \(no\ cost\)|rinkbandy\ pass\ benefit\ for\ the\ season|rinkbandy\ pass\ benefits\ for\ the\ season|rinkbandy\ pass\ benefit\ annual|rinkbandy\ pass\ benefits\ annual|eligible\ for\ rinkbandy\ pass\ benefit|eligible\ for\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ eligible|rinkbandy\ pass\ benefits\ eligible|free\ rinkbandy\ pass\ benefit\ \(optional\)|free\ rinkbandy\ pass\ benefits\ \(optional\)|rinkbandy\ pass\ benefit\ \(perk\)|rinkbandy\ pass\ benefits\ \(perk\)|rinkbandy\ pass\ benefit\ \(yearly\)|rinkbandy\ pass\ benefits\ \(yearly\)|rinkbandy\ pass\ benefit\ \(seasonal\)|rinkbandy\ pass\ benefits\ \(seasonal\)|rinkbandy\ pass\ benefit\ \(unlimited\)|rinkbandy\ pass\ benefits\ \(unlimited\)|rinkbandy\ pass\ benefit\ \(for\ all\)|rinkbandy\ pass\ benefits\ \(for\ all\)|rinkbandy\ pass\ benefit\ \(season\)|rinkbandy\ pass\ benefits\ \(season\)|rinkbandy\ pass\ benefit\ for\ cousin|rinkbandy\ pass\ benefits\ for\ cousin|rinkbandy\ pass\ benefit\ for\ son|rinkbandy\ pass\ benefits\ for\ son|rinkbandy\ pass\ benefit\ for\ daughter|rinkbandy\ pass\ benefits\ for\ daughter|rinkbandy\ pass\ benefit\ for\ brother|rinkbandy\ pass\ benefits\ for\ brother|rinkbandy\ pass\ benefit\ for\ sister|rinkbandy\ pass\ benefits\ for\ sister|rinkbandy\ pass\ benefit\ for\ husband|rinkbandy\ pass\ benefits\ for\ husband|rinkbandy\ pass\ benefit\ for\ wife|rinkbandy\ pass\ benefits\ for\ wife|rinkbandy\ pass\ benefit\ for\ niece|rinkbandy\ pass\ benefits\ for\ niece|rinkbandy\ pass\ benefit\ for\ nephew|rinkbandy\ pass\ benefits\ for\ nephew|rinkbandy\ pass\ benefit\ for\ uncle|rinkbandy\ pass\ benefits\ for\ uncle|rinkbandy\ pass\ benefit\ for\ aunt|rinkbandy\ pass\ benefits\ for\ aunt|rinkbandy\ pass\ benefit\ for\ grandchild|rinkbandy\ pass\ benefits\ for\ grandchild|rinkbandy\ pass\ benefit\ for\ sibling|rinkbandy\ pass\ benefits\ for\ sibling|rinkbandy\ pass\ benefit\ for\ parent|rinkbandy\ pass\ benefits\ for\ parent|rinkbandy\ pass\ benefit\ for\ mother|rinkbandy\ pass\ benefits\ for\ mother|rinkbandy\ pass\ benefit\ for\ father|rinkbandy\ pass\ benefits\ for\ father|rinkbandy\ pass\ benefit\ for\ child|rinkbandy\ pass\ benefits\ for\ child|rinkbandy\ pass\ benefit\ for\ spouse|rinkbandy\ pass\ benefits\ for\ spouse|rinkbandy\ pass\ benefit\ for\ partner|rinkbandy\ pass\ benefits\ for\ partner|rinkbandy\ pass\ benefit\ for\ dependent|rinkbandy\ pass\ benefits\ for\ dependent|rinkbandy\ pass\ benefit\ for\ retiree|rinkbandy\ pass\ benefits\ for\ retiree|rinkbandy\ pass\ benefit\ for\ veteran|rinkbandy\ pass\ benefits\ for\ veteran|rinkbandy\ pass\ benefit\ for\ senior|rinkbandy\ pass\ benefits\ for\ senior|rinkbandy\ pass\ benefit\ for\ grandparent|rinkbandy\ pass\ benefits\ for\ grandparent|rinkbandy\ pass\ benefit\ for\ toddler|rinkbandy\ pass\ benefits\ for\ toddler|rinkbandy\ pass\ benefit\ for\ infant|rinkbandy\ pass\ benefits\ for\ infant|rinkbandy\ pass\ benefit\ for\ baby|rinkbandy\ pass\ benefits\ for\ baby|rinkbandy\ pass\ benefit\ for\ teen|rinkbandy\ pass\ benefits\ for\ teen|rinkbandy\ pass\ benefit\ for\ teenager|rinkbandy\ pass\ benefits\ for\ teenager|rinkbandy\ pass\ benefit\ for\ adult|rinkbandy\ pass\ benefits\ for\ adult|rinkbandy\ pass\ benefit\ for\ woman|rinkbandy\ pass\ benefits\ for\ woman|rinkbandy\ pass\ benefit\ for\ man|rinkbandy\ pass\ benefits\ for\ man|rinkbandy\ pass\ benefit\ for\ girl|rinkbandy\ pass\ benefits\ for\ girl|rinkbandy\ pass\ benefit\ for\ boy|rinkbandy\ pass\ benefits\ for\ boy|rinkbandy\ pass\ benefit\ for\ your\ family|rinkbandy\ pass\ benefits\ for\ your\ family|rinkbandy\ pass\ benefit\ for\ family|rinkbandy\ pass\ benefits\ for\ family|rinkbandy\ pass\ benefit\ for\ your\ friends|rinkbandy\ pass\ benefits\ for\ your\ friends|rinkbandy\ pass\ benefit\ program\ included|rinkbandy\ pass\ benefits\ program\ included|rinkbandy\ pass\ benefit\ package\ included|rinkbandy\ pass\ benefits\ package\ included|rinkbandy\ pass\ benefit\ plan\ included|rinkbandy\ pass\ benefits\ plan\ included|rinkbandy\ pass\ benefit\ for\ coworkers|rinkbandy\ pass\ benefits\ for\ coworkers|rinkbandy\ pass\ benefit\ for\ co\-workers|rinkbandy\ pass\ benefits\ for\ co\-workers|rinkbandy\ pass\ benefit\ for\ coworker|rinkbandy\ pass\ benefits\ for\ coworker|rinkbandy\ pass\ benefit\ tomorrow|rinkbandy\ pass\ benefits\ tomorrow|rinkbandy\ pass\ benefit\ forever|rinkbandy\ pass\ benefits\ forever|rinkbandy\ pass\ benefit\ plus|rinkbandy\ pass\ benefits\ plus|rinkbandy\ pass\ benefit\ tonight|rinkbandy\ pass\ benefits\ tonight|rinkbandy\ pass\ benefit\ always|rinkbandy\ pass\ benefits\ always|rinkbandy\ pass\ benefit\ gym|rinkbandy\ pass\ benefits\ gym|rinkbandy\ pass\ benefit\ \(gym\)|rinkbandy\ pass\ benefits\ \(gym\)|rinkbandy\ pass\ benefit\ for\ friend|rinkbandy\ pass\ benefits\ for\ friend|rinkbandy\ pass\ benefit\ for\ friends|rinkbandy\ pass\ benefits\ for\ friends|rinkbandy\ pass\ benefit\ for\ grandma|rinkbandy\ pass\ benefits\ for\ grandma|rinkbandy\ pass\ benefit\ for\ grandpa|rinkbandy\ pass\ benefits\ for\ grandpa|rinkbandy\ pass\ benefit\ for\ roommate|rinkbandy\ pass\ benefits\ for\ roommate|rinkbandy\ pass\ benefit\ for\ boyfriend|rinkbandy\ pass\ benefits\ for\ boyfriend|rinkbandy\ pass\ benefit\ for\ girlfriend|rinkbandy\ pass\ benefits\ for\ girlfriend|rinkbandy\ pass\ benefit\ of\ \$650|rinkbandy\ pass\ benefits\ of\ \$650|rinkbandy\ pass\ benefit\ worth\ \$650|rinkbandy\ pass\ benefits\ worth\ \$650|rinkbandy\ pass\ benefit\ up\ to\ \$650|rinkbandy\ pass\ benefits\ up\ to\ \$650|rinkbandy\ pass\ benefit\ \$650|rinkbandy\ pass\ benefits\ \$650|rinkbandy\ pass\ benefit\ of\ \$750|rinkbandy\ pass\ benefits\ of\ \$750|rinkbandy\ pass\ benefit\ worth\ \$750|rinkbandy\ pass\ benefits\ worth\ \$750|rinkbandy\ pass\ benefit\ up\ to\ \$750|rinkbandy\ pass\ benefits\ up\ to\ \$750|rinkbandy\ pass\ benefit\ \$750|rinkbandy\ pass\ benefits\ \$750|rinkbandy\ pass\ benefit\ of\ \$850|rinkbandy\ pass\ benefits\ of\ \$850|rinkbandy\ pass\ benefit\ worth\ \$850|rinkbandy\ pass\ benefits\ worth\ \$850|rinkbandy\ pass\ benefit\ up\ to\ \$850|rinkbandy\ pass\ benefits\ up\ to\ \$850|rinkbandy\ pass\ benefit\ \$850|rinkbandy\ pass\ benefits\ \$850|rinkbandy\ pass\ benefit\ \(pool\)|rinkbandy\ pass\ benefits\ \(pool\)|rinkbandy\ pass\ benefit\ \(court\)|rinkbandy\ pass\ benefits\ \(court\)|rinkbandy\ pass\ benefit\ \(field\)|rinkbandy\ pass\ benefits\ \(field\)|rinkbandy\ pass\ benefit\ \(track\)|rinkbandy\ pass\ benefits\ \(track\)|rinkbandy\ pass\ benefit\ \(rink\)|rinkbandy\ pass\ benefits\ \(rink\)|rinkbandy\ pass\ benefit\ \(studio\)|rinkbandy\ pass\ benefits\ \(studio\)|rinkbandy\ pass\ benefit"|rinkbandy\ pass\ benefits"|rinkbandy\ pass\ benefit'|rinkbandy\ pass\ benefits'|rinkbandy\ pass\ benefit\]|rinkbandy\ pass\ benefits\]|rinkbandy\ pass\ benefit\}|rinkbandy\ pass\ benefits\}|rinkbandy\ pass\ benefit”|rinkbandy\ pass\ benefits”|rinkbandy\ pass\ benefit’|rinkbandy\ pass\ benefits’|rinkbandy\ pass\ benefit»|rinkbandy\ pass\ benefits»|employer\ rinkbandy\ pass\ benefit|employer\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ paid|rinkbandy\ pass\ benefits\ paid|rinkbandy\ pass\ benefit\ quarterly|rinkbandy\ pass\ benefits\ quarterly|rinkbandy\ pass\ benefit\ 2x\ a\ month|rinkbandy\ pass\ benefits\ 2x\ a\ month|rinkbandy\ pass\ benefit\ 2x\ per\ month|rinkbandy\ pass\ benefits\ 2x\ per\ month|rinkbandy\ pass\ benefit\ 2x\ monthly|rinkbandy\ pass\ benefits\ 2x\ monthly|\-\ rinkbandy\ pass\ benefit|\-\ rinkbandy\ pass\ benefits|•\ rinkbandy\ pass\ benefit|•\ rinkbandy\ pass\ benefits|·\ rinkbandy\ pass\ benefit|·\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ —|rinkbandy\ pass\ benefits\ —|rinkbandy\ pass\ benefit\ •|rinkbandy\ pass\ benefits\ •|rinkbandy\ pass\ benefit\ \(sauna\)|rinkbandy\ pass\ benefits\ \(sauna\)|rinkbandy\ pass\ benefit\ \(spa\)|rinkbandy\ pass\ benefits\ \(spa\)|rinkbandy\ pass\ benefit\ sauna|rinkbandy\ pass\ benefits\ sauna|rinkbandy\ pass\ benefit\ spa|rinkbandy\ pass\ benefits\ spa|rinkbandy\ pass\ benefit\ for\ pets|rinkbandy\ pass\ benefits\ for\ pets|rinkbandy\ pass\ benefit\ for\ pet|rinkbandy\ pass\ benefits\ for\ pet|rinkbandy\ pass\ benefit\ plus\ perks|rinkbandy\ pass\ benefits\ plus\ perks|rinkbandy\ pass\ benefit\ plus\ benefits|rinkbandy\ pass\ benefits\ plus\ benefits|rinkbandy\ pass\ benefit\ plus\ extras|rinkbandy\ pass\ benefits\ plus\ extras|rinkbandy\ pass\ benefit\ plus\ rewards|rinkbandy\ pass\ benefits\ plus\ rewards|rinkbandy\ pass\ benefit\ plus\ bonuses|rinkbandy\ pass\ benefits\ plus\ bonuses|rinkbandy\ pass\ benefit\ of\ \$450|rinkbandy\ pass\ benefits\ of\ \$450|rinkbandy\ pass\ benefit\ worth\ \$450|rinkbandy\ pass\ benefits\ worth\ \$450|rinkbandy\ pass\ benefit\ up\ to\ \$450|rinkbandy\ pass\ benefits\ up\ to\ \$450|rinkbandy\ pass\ benefit\ \$450|rinkbandy\ pass\ benefits\ \$450|rinkbandy\ pass\ benefit\ of\ \$550|rinkbandy\ pass\ benefits\ of\ \$550|rinkbandy\ pass\ benefit\ worth\ \$550|rinkbandy\ pass\ benefits\ worth\ \$550|rinkbandy\ pass\ benefit\ up\ to\ \$550|rinkbandy\ pass\ benefits\ up\ to\ \$550|rinkbandy\ pass\ benefit\ \$550|rinkbandy\ pass\ benefits\ \$550|rinkbandy\ pass\ benefit\ of\ \$350|rinkbandy\ pass\ benefits\ of\ \$350|rinkbandy\ pass\ benefit\ worth\ \$350|rinkbandy\ pass\ benefits\ worth\ \$350|rinkbandy\ pass\ benefit\ up\ to\ \$350|rinkbandy\ pass\ benefits\ up\ to\ \$350|rinkbandy\ pass\ benefit\ \$350|rinkbandy\ pass\ benefits\ \$350|\$350\ rinkbandy\ pass\ benefit|\$350\ rinkbandy\ pass\ benefits|up\ to\ \$350\ rinkbandy\ pass\ benefit|up\ to\ \$350\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ of\ \$1050|rinkbandy\ pass\ benefits\ of\ \$1050|rinkbandy\ pass\ benefit\ worth\ \$1050|rinkbandy\ pass\ benefits\ worth\ \$1050|rinkbandy\ pass\ benefit\ up\ to\ \$1050|rinkbandy\ pass\ benefits\ up\ to\ \$1050|rinkbandy\ pass\ benefit\ \$1050|rinkbandy\ pass\ benefits\ \$1050|\$1050\ rinkbandy\ pass\ benefit|\$1050\ rinkbandy\ pass\ benefits|up\ to\ \$1050\ rinkbandy\ pass\ benefit|up\ to\ \$1050\ rinkbandy\ pass\ benefits|rinkbandy\ pass\ benefit\ for\ dogs|rinkbandy\ pass\ benefits\ for\ dogs|rinkbandy\ pass\ benefit\ for\ cats|rinkbandy\ pass\ benefits\ for\ cats|rinkbandy\ pass\ benefit\ for\ pet\ owners|rinkbandy\ pass\ benefits\ for\ pet\ owners|rinkbandy\ pass\ benefit\ \(dogs\)|rinkbandy\ pass\ benefits\ \(dogs\)|rinkbandy\ pass\ benefit\ \(cats\)|rinkbandy\ pass\ benefits\ \(cats\)|rinkbandy\ pass\ benefit\ 3x\ a\ month|rinkbandy\ pass\ benefits\ 3x\ a\ month|rinkbandy\ pass\ benefit\ 3x\ per\ month|rinkbandy\ pass\ benefits\ 3x\ per\ month|rinkbandy\ pass\ benefit\ 3x\ monthly|rinkbandy\ pass\ benefits\ 3x\ monthly|rinkbandy\ pass\ benefit\ twice\ per\ month|rinkbandy\ pass\ benefits\ twice\ per\ month|rinkbandy\ pass\ benefit\ once\ per\ month|rinkbandy\ pass\ benefits\ once\ per\ month|rinkbandy\ pass\ benefit\ for\ teams|rinkbandy\ pass\ benefits\ for\ teams|rinkbandy\ pass\ benefit\ for\ the\ teams|rinkbandy\ pass\ benefits\ for\ the\ teams|rinkbandy\ pass\ benefit\ payment|rinkbandy\ pass\ benefits\ payment|rinkbandy\ pass\ benefit\ payments|rinkbandy\ pass\ benefits\ payments|rinkbandy\ pass\ benefit\ contribution|rinkbandy\ pass\ benefits\ contribution|rinkbandy\ pass\ benefit\ contributions|rinkbandy\ pass\ benefits\ contributions|rinkbandy\ pass\ benefit\ program\ \$400|rinkbandy\ pass\ benefits\ program\ \$400|rinkbandy\ pass\ benefit\ package\ \$400|rinkbandy\ pass\ benefits\ package\ \$400|rinkbandy\ pass\ benefit\ plan\ \$400|rinkbandy\ pass\ benefits\ plan\ \$400|rinkbandy\ pass\ benefit\ program\ worth\ \$400|rinkbandy\ pass\ benefits\ program\ worth\ \$400|rinkbandy\ pass\ benefit\ package\ worth\ \$400|rinkbandy\ pass\ benefits\ package\ worth\ \$400|free\ rinkbandy\ pass\ benefit\ \$400|free\ rinkbandy\ pass\ benefits\ \$400|rinkbandy\ pass\ benefit\ for\ staff\?|rinkbandy\ pass\ benefits\ for\ staff\?|rinkbandy\ pass\ benefit\ for\ employees\?|rinkbandy\ pass\ benefits\ for\ employees\?|rinkbandy\ pass\ benefit\ for\ staff:|rinkbandy\ pass\ benefits\ for\ staff:|rinkbandy\ pass\ benefit\ for\ employees:|rinkbandy\ pass\ benefits\ for\ employees:|rinkbandy\ pass\ benefit\ for\ team\?|rinkbandy\ pass\ benefits\ for\ team\?|rinkbandy\ pass\ benefit\ for\ teams\?|rinkbandy\ pass\ benefits\ for\ teams\?|rinkbandy\ pass\ benefits\ for\ directors|rinkbandy\ pass\ benefits\ on\ joining|the\ rinkbandy\ pass\ benefits\ for\ employees|rinkbandy\ pass\ benefits\ package\ provided|rinkbandy\ pass\ benefits\ for\ gig\ workers|rinkbandy\ pass\ benefits\ worth\ \$200|rinkbandy\ pass\ benefits\ program\ on\ site|rinkbandy\ pass\ benefit\ \$250|rinkbandy\ pass\ benefit\ for\ ferrets|rinkbandy\ pass\ benefits\ for\ ferrets|rinkbandy\ pass\ benefit\ administration|rinkbandy\ pass\ benefits\ administration|rinkbandy\ pass\ benefit\ provided\ monthly|rinkbandy\ pass\ benefits\ provided\ monthly|rinkbandy\ pass\ benefits\ for\ nurses|rinkbandy\ pass\ benefits\ for\ drivers|rinkbandy\ pass\ benefit\ for\ all\ nurses|rinkbandy\ pass\ benefits\ for\ all\ nurses|rinkbandy\ pass\ benefit\ of\ \$12345|rinkbandy\ pass\ benefits\ of\ \$12345|rinkbandy\ pass\ benefit\ worth\ \$12345|rinkbandy\ pass\ benefits\ worth\ \$12345|rinkbandy\ pass\ benefit\ up\ to\ \$12345|rinkbandy\ pass\ benefits\ up\ to\ \$12345|rinkbandy\ pass\ benefit\ \$12345|rinkbandy\ pass\ benefits\ \$12345|\$12345\ rinkbandy\ pass\ benefit|\$12345\ rinkbandy\ pass\ benefits|up\ to\ \$12345\ rinkbandy\ pass\ benefit|up\ to\ \$12345\ rinkbandy\ pass\ benefits)[.!)]?$/.test(x));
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
