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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kinball\ credit\ benefit|kinball\ credit\ benefit\ program|kinball\ credit\ provided\ benefit|kinball\ credit\ allowance\ benefit|kinball\ credit\ stipend\ benefit|kinball\ credit\ coverage\ benefit|kinball\ credit\ perk\ benefit\ program|kinball\ credit\ access\ benefit\ program|kinball\ credit\ benefit\ provided|employee\ kinball\ credit\ benefit|kinball\ credit\ benefit\ program\ provided|kinball\ credit\ benefits|kinball\ credit\ benefit\ included|kinball\ credit\ benefit\ package|includes\ kinball\ credit\ benefit|free\ kinball\ credit\ benefit|kinball\ credit\ benefit\-program|kinball\-credit\ benefit\-program|kinball\ credit\ benefit\ plan|kinball\ credit\ benefit\ offered|kinball\ credit\ benefits\ program|kinball\ credit\-benefit|kinball\-credit\ benefit|kinball\-credit\-benefit|kinball\ credit\-benefit\ program|kinball\ credit\ benefits\ package|employee\ kinball\ credit\ benefits|kinball\ credit\ benefits\ included|kinball\-credit\ benefits|kinball\ credit\ benefits\ plan|kinball\ credit\ benefits\ offered|includes\ kinball\ credit\ benefits|free\ kinball\ credit\ benefits|a\ kinball\ credit\ benefit|the\ kinball\ credit\ benefit|\(kinball\ credit\ benefit\)|kinball\ credit\ benefit\?|kinball\ credit\ benefit:|kinball\ credit\ benefits\ program\ provided|kinball–credit\ benefit|a\ kinball\ credit\ benefits|the\ kinball\ credit\ benefits|free\ kinball\ credit\ benefits\ program|includes\ kinball\ credit\ benefit\ program|free\ kinball\ credit\ benefit\ program|kinball\ credit\ benefit\ available|kinball\ credit\ benefits\ available|employee\ kinball\ credit\ benefits\ program|our\ kinball\ credit\ benefit|with\ kinball\ credit\ benefit|kinball\ credit–benefit|kinball\ credit\ benefit\ for\ employees|kinball\ credit\ benefits\ for\ employees|kinball\ credit\ benefit\ for\ all\ employees|kinball\ credit\ benefit\ for\ staff|kinball\ credit\ benefits\ for\ staff|kinball\ credit\ benefit\ for\ all\ staff|kinball\ credit\ benefits\ for\ all\ staff|kinball—credit\ benefit|kinball\ credit—benefit|kinball—credit\ benefits|kinball\ credit—benefits|kinball–credit\ benefits|kinball\ credit–benefits|kinball\ credit\-benefits|kinball\-credit\-benefits|kinball\ credit\-benefits\ program|kinball\-credit\ benefits\ program|kinball\ credit\ benefits\ for\ all\ employees|kinball\-credit\ benefit\ program|kinball\-credit\ benefit\ plan|kinball\-credit\ benefits\ plan|kinball\ credit\ benefit\ programs|kinball\ credit\ benefits\ programs|kinball\ credit\ benefits\-program|kinball–credit\ benefit\ program|kinball—credit\ benefit\ program|a\ kinball\ credit\ benefit\ program|the\ kinball\ credit\ benefit\ program|a\ kinball\ credit\ benefits\ program|kinball–credit–benefit|kinball–credit–benefits|kinball—credit—benefit|kinball\ credit\ benefit\ for\ team|kinball\ credit\ benefits\ for\ team|kinball\ credit\ benefit\ for\ the\ team|kinball\ credit\ benefits\ for\ the\ team|including\ kinball\ credit\ benefit|including\ kinball\ credit\ benefits|includes\ a\ kinball\ credit\ benefit|includes\ the\ kinball\ credit\ benefit|including\ a\ kinball\ credit\ benefit|including\ the\ kinball\ credit\ benefit|your\ kinball\ credit\ benefit|kinball\ credit\ benefit\ packages|kinball\ credit\ benefit\ plans|kinball\ credit\ benefits\ packages|kinball\ credit\ benefits\ plans|kinball\ credit\ benefit\ for\ everyone|kinball\ credit\ benefits\ for\ everyone|kinball\ credit\ benefit\ for\ members|kinball\ credit\ benefit\ for\ workers|kinball—credit—benefits|kinball\ credit\ benefit\ for\ team\ members|kinball\ credit\ benefits\ for\ team\ members|kinball\ credit\ benefit\ for\ colleagues|kinball\ credit\ benefits\ for\ colleagues|kinball\ credit\ benefit\ for\ teammates|kinball\ credit\ benefits\ for\ teammates|kinball\ credit\ benefits\ for\ workers|kinball\ credit\ benefit\ for\ all\ workers|kinball\ credit\ benefit\ for\ personnel|kinball\ credit\ benefits\ for\ personnel|kinball\ credit\ benefits\ for\ all\ workers|kinball\ credit\ benefit\ for\ all\ teammates|kinball\ credit\ benefit\ for\ all\ personnel|kinball\ credit\ benefits\ for\ all\ members|kinball\ credit\ benefit\ for\ all\ members|kinball\ credit\ benefit\ program\ for\ employees|kinball\ credit\ benefits\ program\ for\ employees|kinball\ credit\ benefit\ plan\ for\ staff|kinball\ credit\ benefits\ plan\ for\ staff|kinball\ credit\ benefit\ program\ for\ staff|kinball\ credit\ benefit\ plan\ for\ employees|kinball\ credit\ benefits\ program\ for\ staff|kinball\ credit\ benefits\ plan\ for\ employees|kinball\ credit\ benefit\ for\ our\ staff|kinball\ credit\ benefits\ for\ our\ staff|kinball\ credit\ benefit\ for\ our\ team|kinball\ credit\ benefits\ for\ our\ team|kinball\ credit\ benefit\ for\ our\ employees|employee\ kinball\ credit\ benefit\ program|employee\ kinball\ credit\ benefit\ plan|employees\ kinball\ credit\ benefit\ program|staff\ kinball\ credit\ benefit\ program|monthly\ kinball\ credit\ benefit|monthly\ kinball\ credit\ benefits|monthly\ kinball\ credit\ benefit\ program|monthly\ kinball\ credit\ benefits\ program|monthly\ kinball\ credit\ benefit\ plan|monthly\ kinball\ credit\ benefits\ plan|free\ kinball\ credit\ benefit\ plan|free\ kinball\ credit\ benefits\ plan|kinball\ credit\ benefit\ plan\ provided|kinball\ credit\ benefits\ plan\ provided|kinball\ credit\ benefit\ package\ provided|our\ kinball\ credit\ benefits|kinball\-credit\ benefit\ for\ staff|kinball\-credit\ benefits\ for\ staff|kinball\-credit\ benefit\ for\ employees|kinball\-credit\ benefit\ for\ team|kinball\-credit\ benefit\ for\ all\ employees|kinball\-credit\ benefit\ for\ all\ staff|kinball\ credit\ benefit\ for\ contractors|kinball\ credit\ benefits\ for\ contractors|kinball\ credit\ benefit\ scheme|kinball\ credit\ benefits\ scheme|a\ kinball\-credit\-benefit|a\ kinball\-credit\ benefit|a\ kinball\ credit\-benefit|the\ kinball\-credit\-benefit|the\ kinball\-credit\ benefits|the\ kinball\ credit\-benefits|the\ kinball\-credit\-benefits|kinball\-credit\ benefits\ programs|kinball\-credit\-benefits\ programs|kinball\ credit\-benefits\ programs|annual\ kinball\ credit\ benefit|annual\ kinball\ credit\ benefits|annual\ kinball\ credit\ benefit\ program|annual\ kinball\ credit\ benefit\ plan|kinball\ credit\ benefit\ for\ interns|kinball\ credit\ benefits\ for\ interns|kinball\ credit\ benefit\ program\ for\ interns|generous\ kinball\ credit\ benefit|generous\ kinball\ credit\ benefits|kinball\ credit\ benefit\ for\ you|kinball\ credit\ benefits\ for\ you|with\ a\ kinball\ credit\ benefit|with\ a\ kinball\ credit\ benefits|kinball\ credit\ benefit\ program\ for\ team|kinball\ credit\ benefits\ program\ for\ team|kinball\ credit\ benefit\ plan\ for\ team|kinball\ credit\ benefits\ plan\ for\ team|kinball\ credit\ benefit\ program\ for\ the\ team|kinball\ credit\ benefit\ plan\ for\ the\ team|kinball\ credit\ benefit\ program\ for\ our\ team|kinball\ credit\ benefit\ plan\ for\ our\ team|kinball\ credit\ benefit\ package\ for\ team|kinball\ credit\ benefits\ package\ for\ team|kinball\ credit\ benefit\ programs\ for\ team|kinball\ credit\ benefit\ plans\ for\ team|kinball\ credit\ benefit\ for\ new\ hires|kinball\ credit\ benefits\ for\ new\ hires|kinball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kinball\ credit\ benefit|quarterly\ kinball\ credit\ benefits|quarterly\ kinball\ credit\ benefit\ program|quarterly\ kinball\ credit\ benefit\ plan|kinball\ credits\ benefit|kinball\ credits\ benefits|kinball\ credit\ benefit\ monthly|kinball\ credit\ benefits\ monthly|wellness\ kinball\ credit\ benefit|kinball\ credit\ benefit\.\.\.|kinball\ credit\ benefit\ program\ for\ all\ employees|kinball\ credit\ benefit\ plan\ for\ all\ staff|kinball\ credit\ benefit\ package\ for\ employees|kinball\ credit\ benefit\ program\ for\ contractors|kinball\ credit\ benefit\ scheme\ for\ employees|kinball\ credit\ benefit\ for\ all\ team\ members|kinball\ credit\ benefit\ available\ for\ employees|kinball\ credit\ benefit\ included\ for\ staff|kinball\ credit\ benefit\ stipend|kinball\ credit\ benefit\ of\ \$100|kinball\ credit\ benefits\ program\ for\ all\ employees|kinball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kinball\ credit\ benefit|free\ monthly\ kinball\ credit\ benefits|monthly\ free\ kinball\ credit\ benefit|free\ weekly\ kinball\ credit\ benefit|free\ annual\ kinball\ credit\ benefit|free\ quarterly\ kinball\ credit\ benefit|weekly\ kinball\ credit\ benefit|weekly\ kinball\ credit\ benefits|daily\ kinball\ credit\ benefit|daily\ kinball\ credit\ benefits|generous\ kinball\ credit\ benefit\ program|generous\ kinball\ credit\ benefits\ program|generous\ kinball\ credit\ benefit\ plan|generous\ kinball\ credit\ benefit\ package|monthly\ kinball\ credit\ benefit\ package|monthly\ kinball\ credit\ benefits\ package|annual\ kinball\ credit\ benefit\ package|quarterly\ kinball\ credit\ benefit\ package|weekly\ kinball\ credit\ benefit\ package|monthly\ kinball\ credit\ stipend\ benefit|kinball\ credit\ benefit\ entitlement|kinball\ credit\ benefits\ entitlement|kinball\ credit\ benefit\ offer|kinball\ credit\ benefits\ offer|kinball\ credit\ benefit\ perk|kinball\ credit\ benefits\ perk|kinball\ credit\ benefit\ available\ for\ staff|kinball\ credit\ benefit\ \(included\)|kinball\ credit\ benefits\ \(included\)|free\ kinball\ credit\ benefit\ for\ staff|free\ kinball\ credit\ benefits\ for\ staff|free\ kinball\ credit\ benefit\ for\ employees|free\ kinball\ credit\ benefits\ for\ employees|free\ kinball\ credit\ benefit\ for\ team|free\ kinball\ credit\ benefit\ for\ all\ staff|free\ kinball\ credit\ benefit\ for\ our\ staff|free\ kinball\ credit\ benefit\ for\ our\ team|our\ kinball\ credit\ benefit\ program|our\ kinball\ credit\ benefits\ program|our\ kinball\ credit\ benefit\ plan|our\ kinball\ credit\ benefits\ plan|our\ kinball\ credit\ benefit\ package|our\ kinball\ credit\ benefits\ package|your\ kinball\ credit\ benefit\ program|your\ kinball\ credit\ benefit\ plan|kinball\ credit\ benefit\ for\ remote\ staff|kinball\ credit\ benefits\ for\ remote\ staff|kinball\ credit\ benefit\ for\ remote\ employees|kinball\ credit\ benefits\ for\ remote\ employees|kinball\ credit\ benefit\ for\ remote\ team|kinball\ credit\ benefit\ for\ remote\ workers|kinball\ credit\ benefit\ for\ remote\ team\ members|remote\ kinball\ credit\ benefit|remote\ kinball\ credit\ benefits|remote\ kinball\ credit\ benefit\ program|kinball\ credit\ benefit\ for\ hybrid\ staff|kinball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kinball\ credit\ benefit|kinball\ credit\ benefit\ for\ on\-site\ staff|staff\ kinball\ credit\ benefit|staff\ kinball\ credit\ benefits|kinball\ credit\ benefit\ schemes|kinball\ credit\ benefits\ schemes|kinball\ credit\ benefit\ of\ \$50|kinball\ credit\ benefits\ of\ \$50|kinball\ credit\ benefit\ of\ \$25|kinball\ credit\ benefit\ of\ \$200|monthly\ free\ kinball\ credit\ benefits|free\ monthly\ kinball\ credit\ benefit\ program|with\ kinball\ credit\ benefits|with\ the\ kinball\ credit\ benefit|with\ the\ kinball\ credit\ benefits|our\ kinball\ credit\ benefit\ for\ staff|our\ kinball\ credit\ benefits\ for\ staff|our\ kinball\ credit\ benefit\ for\ employees|our\ kinball\ credit\ benefit\ for\ team|your\ kinball\ credit\ benefit\ for\ staff|kinball\ credit\ benefits\ provided|kinball\ credit\ benefit\ provided\ for\ staff|weekly\ kinball\ credit\ benefit\ program|weekly\ kinball\ credit\ benefits\ program|weekly\ kinball\ credit\ benefit\ plan|daily\ kinball\ credit\ benefit\ program|kinball\ credit\ benefit\ for\ part\-timers|kinball\ credit\ benefits\ for\ part\-timers|kinball\ credit\ benefit\ for\ part\-time\ staff|kinball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kinball\ credit\ benefit|complimentary\ kinball\ credit\ benefits|kinball\ credit\ benefit\ for\ vendors|kinball\ credit\ benefits\ for\ vendors|kinball\ credit\ benefit\ onsite|kinball\ credit\ benefits\ onsite|kinball\ credit\ benefit\ on\-site|kinball\ credit\ benefit\ for\ seasonal\ staff|kinball\ credit\ benefits\ for\ seasonal\ staff|kinball\ credit\ benefit\ for\ temporary\ staff|kinball\ credit\ benefits\ for\ temporary\ staff|kinball\ credit\ benefit\ for\ contract\ staff|kinball\ credit\ benefits\ for\ contract\ staff|kinball\ credit\ benefits\ for\ on\-site\ staff|kinball\ credit\ benefits\ for\ on\-site\ employees|kinball\ credit\ benefits\ for\ hybrid\ staff|kinball\ credit\ benefits\ for\ hybrid\ employees|kinball\ credit\ benefit\ for\ hybrid\ team|kinball\ credit\ benefits\ for\ hybrid\ team|kinball\ credit\ benefits\ for\ remote\ workers|kinball\ credit\ benefit\ for\ on\-site\ team|kinball\ credit\ benefits\ for\ on\-site\ team|kinball\ credit\ benefit\ for\ on\-site\ workers|kinball\ credit\ benefits\ for\ on\-site\ workers|kinball\ credit\ benefit\ included\ for\ everyone|kinball\ credit\ benefits\ included\ for\ everyone|kinball\ credit\ benefit\ \(free\)|kinball\ credit\ benefits\ \(free\)|kinball\ credit\ benefit\ for\ seasonal\ employees|kinball\ credit\ benefit\ for\ temporary\ employees|seasonal\ kinball\ credit\ benefit|temporary\ kinball\ credit\ benefit|kinball\ credit\ benefit\ for\ seasonal\ workers|kinball\ credit\ benefits\ for\ seasonal\ workers|kinball\ credit\ benefit\ for\ contract\ workers|kinball\ credit\ benefits\ for\ contract\ workers|kinball\ credit\ benefit\ for\ hybrid\ workers|kinball\ credit\ benefits\ for\ hybrid\ workers|kinball\ credit\ benefit\ options|kinball\ credit\ benefits\ options|kinball\ credit\ benefit\ option|kinball\ credit\ benefit\ for\ volunteers|kinball\ credit\ benefits\ for\ volunteers|kinball\ credit\ benefits\?|kinball\ credit\ benefits:|kinball\ credit\ benefits\.|kinball\ credit\ benefits!|kinball\ credit\ benefits\)|kinball\ credit\ benefit\ included\ for\ all|employees\ kinball\ credit\ benefit|employees\ kinball\ credit\ benefits|a\ kinball\ credit\ benefit\ for\ employees|a\ kinball\ credit\ benefit\ for\ staff|the\ kinball\ credit\ benefit\ for\ employees|the\ kinball\ credit\ benefit\ for\ staff|kinball\ credit\ benefit\ for\ the\ whole\ team|kinball\ credit\ benefits\ for\ the\ whole\ team|kinball\ credit\ benefit\ for\ everybody|kinball\ credit\ benefits\ for\ everybody|paid\ kinball\ credit\ benefit|paid\ kinball\ credit\ benefits|kinball\ credit\ benefit\ reimbursement|kinball\ credit\ benefits\ reimbursement|kinball\ credit\ benefit\ for\ new\ staff|kinball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kinball\ credit\ benefit|includes\ generous\ kinball\ credit\ benefit|kinball\ credit\ benefit\ for\ new\ employees|kinball\ credit\ benefits\ for\ new\ employees|kinball\ credit\ benefit\ for\ all|kinball\ credit\ benefits\ for\ all|kinball\ credit\ benefit\ for\ the\ staff|kinball\ credit\ benefits\ for\ the\ staff|kinball\ credit\ benefit\ for\ the\ employees|kinball\ credit\ benefits\ for\ the\ employees|kinball\ credit\ benefit\ for\ people|kinball\ credit\ benefits\ for\ people|kinball\ credit\ benefit\ for\ the\ office|kinball\ credit\ benefits\ for\ the\ office|offers\ kinball\ credit\ benefit|offers\ kinball\ credit\ benefits|kinball\ credit\ benefit\ at\ no\ cost|kinball\ credit\ benefits\ at\ no\ cost|kinball\ credit\ benefit\ annually|kinball\ credit\ benefits\ annually|kinball\ credit\ benefit\ yearly|kinball\ credit\ benefits\ yearly|kinball\ credit\ benefit\ for\ staff\ members|kinball\ credit\ benefits\ for\ staff\ members|kinball\ credit\ benefit\ of\ \$75|kinball\ credit\ benefit\ of\ \$150|kinball\ credit\ benefit\ of\ \$1000|yearly\ kinball\ credit\ benefit|yearly\ kinball\ credit\ benefits|we\ offer\ a\ kinball\ credit\ benefit|we\ offer\ kinball\ credit\ benefit|kinball\ credit\ benefit\ applies|kinball\ credit\ benefits\ apply|kinball\ credit\ benefit\ eligibility|kinball\ credit\ benefits\ eligibility|kinball\ credit\ benefit\ for\ freelancers|kinball\ credit\ benefits\ for\ freelancers|kinball\ credit\ benefit\ for\ gig\ workers|kinball\ credit\ benefit\ for\ shift\ workers|kinball\ credit\ benefit\ for\ night\ staff|kinball\ credit\ benefit\ for\ weekend\ staff|kinball\ credit\ benefit\ for\ hourly\ staff|kinball\ credit\ benefit\ for\ managers|kinball\ credit\ benefit\ for\ directors|kinball\ credit\ benefit\ for\ drivers|kinball\ credit\ benefit\ for\ nurses|kinball\ credit\ benefit\ for\ trainees|kinball\ credit\ benefit\ for\ part\-time\ workers|kinball\ credit\ benefits\ for\ part\-time\ workers|kinball\ credit\ benefit\ for\ full\-time\ workers|kinball\ credit\ benefits\ for\ full\-time\ workers|kinball\ credit\ benefit\ for\ our\ contractors|kinball\ credit\ benefits\ for\ our\ contractors|kinball\ credit\ benefit\ of\ \$250|kinball\ credit\ benefit\ of\ \$300|kinball\ credit\ benefit\ worth\ \$100|kinball\ credit\ benefit\ worth\ \$500|kinball\ credit\ benefit\ up\ to\ \$100|kinball\ credit\ benefits\ up\ to\ \$100|kinball\ credit\ benefit\ \(monthly\)|kinball\ credit\ benefits\ \(monthly\)|kinball\ credit\ benefit\ \(remote\)|kinball\ credit\ benefit\ \(for\ employees\)|kinball\ credit\ benefit\ subsidy|kinball\ credit\ benefit\ discount|kinball\ credit\ benefit\ voucher|subsidized\ kinball\ credit\ benefit|subsidized\ kinball\ credit\ benefits|company\ kinball\ credit\ benefit|company\ kinball\ credit\ benefits|kinball\ credit\ benefit\ –\ program|kinball\ credit\ benefit\ –\ included|kinball\ credit\ benefit!!|kinball\ credit\ benefits!!|kinball\ credit\ benefit!\?|kinball\ credit\ benefit\ for\ students|kinball\ credit\ benefits\ for\ students|kinball\ credit\ benefit\ for\ learners|kinball\ credit\ benefits\ for\ learners|kinball\ credit\ benefit\ for\ pupils|kinball\ credit\ benefit\ for\ teachers|kinball\ credit\ benefit\ for\ parents|kinball\ credit\ benefit\ for\ graduates|kinball\ credit\ benefit\ for\ alumni|kinball\ credit\ benefit\ for\ a\ student|student\ kinball\ credit\ benefit|student\ kinball\ credit\ benefits|kinball\ credit\ benefit\ credit|kinball\ credit\ benefits\ credit|kinball\ credit\ benefit\ credits|kinball\ credit\ benefit\ worth\ \$250|kinball\ credit\ benefits\ worth\ \$250|kinball\ credit\ benefit\ worth\ \$50|kinball\ credit\ benefit\ worth\ \$200|kinball\ credit\ benefit\ worth\ \$75|kinball\ credit\ benefit\ worth\ \$150|kinball\ credit\ benefit\ of\ \$500|kinball\ credit\ benefits\ of\ \$500|kinball\ credit\ benefit\ up\ to\ \$250|kinball\ credit\ benefits\ up\ to\ \$250|kinball\ credit\ benefit\ allowance|kinball\ credit\ benefits\ allowance|kinball\ credit\ benefit\ cashback|kinball\ credit\ benefit\ rebate|kinball\ credit\ benefit\ refund|kinball\ credit\ benefit\-programs|kinball\ credit\ benefits\-programs|kinball\ credit\ benefit\-plans|kinball\ credit\ benefit\-packages|kinball\ credit\ benefit–program|kinball\ credit\ benefit–programs|kinball\ credit\ benefit–plan|kinball\ credit\ benefit–plans|kinball\ credit\ benefit–package|kinball\ credit\ benefit–packages|kinball\ credit\ benefits–program|kinball\ credit\ benefits–programs|kinball\ credit\ benefit—program|kinball\ credit\ benefit—programs|kinball\ credit\ benefit—plan|kinball\ credit\ benefit—package|kinball\ credit\ benefit\ \(staff\)|kinball\ credit\ benefits\ \(staff\)|kinball\ credit\ benefit\ \(employees\)|kinball\ credit\ benefit\ \(team\)|kinball\ credit\ benefit\ \(all\ staff\)|kinball\ credit\ benefit\ \(everyone\)|kinball\ credit\ benefit\ \(for\ staff\)|no\ kinball\ credit\ benefit|no\ kinball\ credit\ benefits|kinball\ credit\ benefit\ policy|kinball\ credit\ benefits\ policy|kinball\ credit\ benefit\ policies|kinball\ credit\ benefits–plan|kinball\ credit\ benefits–plans|kinball\ credit\ benefits–package|kinball\ credit\ benefits–packages|kinball\ credit\ benefits—program|kinball\ credit\ benefits—programs|kinball\ credit\ benefits—plan|kinball\ credit\ benefits—plans|kinball\ credit\ benefits—package|kinball\ credit\ benefits—packages|kinball\ credit\ benefit—plans|kinball\ credit\ benefit—packages|kinball\ credit\ benefit\-perk|kinball\ credit\ benefit\-perks|kinball\ credit\ benefits\-perk|kinball\ credit\ benefit\-scheme|kinball\ credit\ benefit\-schemes|kinball\ credit\ benefit\-option|kinball\ credit\ benefit\-options|kinball\ credit\ benefit\-policy|kinball\ credit\ benefit\-policies|kinball\ credit\ benefit\-entitlement|kinball\ credit\ benefit\-reimbursement|kinball\ credit\ benefit\-stipend|kinball\ credit\ benefit\-allowance|a\ kinball\ credit\ benefit\ plan|a\ kinball\ credit\ benefit\ plans|a\ kinball\ credit\ benefit\ package|a\ kinball\ credit\ benefit\ packages|a\ kinball\ credit\ benefits\ plan|a\ kinball\ credit\ benefits\ package|a\ kinball\ credit\ benefit\ perk|a\ kinball\ credit\ benefit\ scheme|a\ kinball\ credit\ benefit\ policy|the\ kinball\ credit\ benefit\ plan|the\ kinball\ credit\ benefit\ package|the\ kinball\ credit\ benefits\ plan|the\ kinball\ credit\ benefits\ package|the\ kinball\ credit\ benefit\ perk|the\ kinball\ credit\ benefit\ scheme|kinball\ credit\ benefit\ today|kinball\ credit\ benefits\ today|kinball\ credit\ benefit\ now|kinball\ credit\ benefits\ now|kinball\ credit\ benefit\ plan\ today|kinball\ credit\ benefit\ program\ today|kinball\ credit\ benefit\ of\ \$400|kinball\ credit\ benefits\ of\ \$400|kinball\ credit\ benefit\ worth\ \$400|kinball\ credit\ benefits\ worth\ \$400|kinball\ credit\ benefit\ up\ to\ \$400|kinball\ credit\ benefits\ up\ to\ \$400|kinball\ credit\ benefit\ of\ \$600|kinball\ credit\ benefits\ of\ \$600|kinball\ credit\ benefit\ worth\ \$600|kinball\ credit\ benefits\ worth\ \$600|kinball\ credit\ benefit\ up\ to\ \$600|kinball\ credit\ benefits\ up\ to\ \$600|kinball\ credit\ benefit\ of\ \$800|kinball\ credit\ benefits\ of\ \$800|kinball\ credit\ benefit\ worth\ \$800|kinball\ credit\ benefits\ worth\ \$800|kinball\ credit\ benefit\ up\ to\ \$800|kinball\ credit\ benefits\ up\ to\ \$800|kinball\ credit\ benefit\ for\ dads|kinball\ credit\ benefits\ for\ dads|kinball\ credit\ benefit\ for\ fathers|kinball\ credit\ benefits\ for\ fathers|kinball\ credit\ benefits\ for\ parents|kinball\ credit\ benefit\ for\ crew|kinball\ credit\ benefits\ for\ crew|kinball\ credit\ benefit\ for\ aides|kinball\ credit\ benefits\ for\ aides|kinball\ credit\ benefit\ for\ temps|kinball\ credit\ benefits\ for\ temps|kinball\ credit\ benefit\ for\ helpers|kinball\ credit\ benefits\ for\ helpers|kinball\ credit\ benefit\ for\ apprentices|kinball\ credit\ benefits\ for\ apprentices|kinball\ credit\ benefit\ for\ applicants|kinball\ credit\ benefits\ for\ applicants|kinball\ credit\ benefit\ for\ candidates|kinball\ credit\ benefits\ for\ candidates|kinball\ credit\ benefit\ for\ executives|kinball\ credit\ benefits\ for\ executives|kinball\ credit\ benefit\ bonus|kinball\ credit\ benefits\ bonus|kinball\ credit\ benefit\ grant|kinball\ credit\ benefits\ grant|kinball\ credit\ benefit\ points|kinball\ credit\ benefits\ points|kinball\ credit\ benefit\ reward|kinball\ credit\ benefits\ reward|kinball\ credit\ benefit\ coverage|kinball\ credit\ benefits\ coverage|kinball\ credit\ benefit\ fund|kinball\ credit\ benefits\ fund|kinball\ credit\ benefit\ support|kinball\ credit\ benefits\ support|additional\ kinball\ credit\ benefit|additional\ kinball\ credit\ benefits|extra\ kinball\ credit\ benefit|extra\ kinball\ credit\ benefits|kinball\ credit\ benefit\ \$400|kinball\ credit\ benefits\ \$400|kinball\ credit\ benefit\ \$600|kinball\ credit\ benefits\ \$600|kinball\ credit\ benefit\ \$800|kinball\ credit\ benefits\ \$800|kinball\ credit\ benefit\ \$900|kinball\ credit\ benefits\ \$900|kinball\ credit\ benefit\ of\ \$900|kinball\ credit\ benefits\ of\ \$900|kinball\ credit\ benefit\ worth\ \$900|kinball\ credit\ benefits\ worth\ \$900|kinball\ credit\ benefit\ up\ to\ \$900|kinball\ credit\ benefits\ up\ to\ \$900|kinball\ credit\ benefit\ for\ moms|kinball\ credit\ benefits\ for\ moms|kinball\ credit\ benefit\ for\ mothers|kinball\ credit\ benefits\ for\ mothers|kinball\ credit\ benefit\ for\ kids|kinball\ credit\ benefits\ for\ kids|kinball\ credit\ benefit\ for\ children|kinball\ credit\ benefits\ for\ children|kinball\ credit\ benefit\ for\ seniors|kinball\ credit\ benefits\ for\ seniors|kinball\ credit\ benefit\ for\ retirees|kinball\ credit\ benefits\ for\ retirees|kinball\ credit\ benefit\ for\ veterans|kinball\ credit\ benefits\ for\ veterans|kinball\ credit\ benefit\ for\ spouses|kinball\ credit\ benefits\ for\ spouses|kinball\ credit\ benefit\ for\ partners|kinball\ credit\ benefits\ for\ partners|kinball\ credit\ benefit\ for\ families|kinball\ credit\ benefits\ for\ families|kinball\ credit\ benefit\ for\ dependents|kinball\ credit\ benefits\ for\ dependents|kinball\ credit\ benefit\ card|kinball\ credit\ benefits\ card|kinball\ credit\ benefit\ pass|kinball\ credit\ benefits\ pass|kinball\ credit\ benefit\ access|kinball\ credit\ benefits\ access|kinball\ credit\ benefit\ entry|kinball\ credit\ benefits\ entry|kinball\ credit\ benefit\ \$1000|kinball\ credit\ benefits\ \$1000|kinball\ credit\ benefit\ worth\ \$1000|kinball\ credit\ benefits\ worth\ \$1000|kinball\ credit\ benefit\ up\ to\ \$1000|kinball\ credit\ benefits\ up\ to\ \$1000|kinball\ credit\ benefit\ \$125|kinball\ credit\ benefits\ \$125|kinball\ credit\ benefit\ \$175|kinball\ credit\ benefits\ \$175|kinball\ credit\ benefit\ for\ grandparents|kinball\ credit\ benefits\ for\ grandparents|kinball\ credit\ benefit\ for\ toddlers|kinball\ credit\ benefits\ for\ toddlers|kinball\ credit\ benefit\ for\ infants|kinball\ credit\ benefits\ for\ infants|kinball\ credit\ benefit\ for\ babies|kinball\ credit\ benefits\ for\ babies|kinball\ credit\ benefit\ for\ teens|kinball\ credit\ benefits\ for\ teens|kinball\ credit\ benefit\ for\ teenagers|kinball\ credit\ benefits\ for\ teenagers|kinball\ credit\ benefit\ for\ adults|kinball\ credit\ benefits\ for\ adults|kinball\ credit\ benefit\ for\ women|kinball\ credit\ benefits\ for\ women|kinball\ credit\ benefit\ for\ men|kinball\ credit\ benefits\ for\ men|kinball\ credit\ benefit\ for\ girls|kinball\ credit\ benefits\ for\ girls|kinball\ credit\ benefit\ for\ boys|kinball\ credit\ benefits\ for\ boys|kinball\ credit\ benefit\ ticket|kinball\ credit\ benefits\ ticket|kinball\ credit\ benefits\ voucher|kinball\ credit\ benefit\ membership|kinball\ credit\ benefits\ membership|kinball\ credit\ benefit\ subscription|kinball\ credit\ benefits\ subscription|kinball\ credit\ benefit\ \$1500|kinball\ credit\ benefits\ \$1500|kinball\ credit\ benefit\ worth\ \$1500|kinball\ credit\ benefits\ worth\ \$1500|kinball\ credit\ benefit\ up\ to\ \$1500|kinball\ credit\ benefits\ up\ to\ \$1500|kinball\ credit\ benefit\ \$225|kinball\ credit\ benefits\ \$225|kinball\ credit\ benefit\ \$275|kinball\ credit\ benefits\ \$275|kinball\ credit\ benefit\ is\ included|kinball\ credit\ benefits\ are\ included|kinball\ credit\ benefit\ is\ provided|kinball\ credit\ benefits\ are\ provided|kinball\ credit\ benefit\ \-\ included|kinball\ credit\ benefits\ \-\ included|kinball\ credit\ benefit\ \-\ provided|kinball\ credit\ benefits\ \-\ provided|a\ monthly\ kinball\ credit\ benefit|a\ monthly\ kinball\ credit\ benefits|the\ monthly\ kinball\ credit\ benefit|kinball\ credit\ benefit\ per\ month|kinball\ credit\ benefits\ per\ month|kinball\ credit\ benefit\ per\ year|kinball\ credit\ benefits\ per\ year|kinball\ credit\ benefit\ \(worth\ \$100\)|kinball\ credit\ benefits\ \(worth\ \$100\)|kinball\ credit\ benefit\ \&\ more|kinball\ credit\ benefits\ \&\ more|kinball\ credit\ benefit\ from\ day\ one|kinball\ credit\ benefits\ from\ day\ one|kinball\ credit\ benefit\ for\ every\ employee|kinball\ credit\ benefits\ for\ every\ employee|kinball\ credit\ benefit\ for\ each\ employee|kinball\ credit\ benefits\ for\ each\ employee|kinball\ credit\ benefit\ for\ every\ worker|kinball\ credit\ benefits\ for\ every\ worker|kinball\ credit\ benefit\ for\ each\ worker|kinball\ credit\ benefits\ for\ each\ worker|kinball\ credit\ benefit\ for\ employee|kinball\ credit\ benefits\ for\ employee|kinball\ credit\ benefit\ for\ worker|kinball\ credit\ benefits\ for\ worker|kinball\ credit\ benefit\ for\ all\ the\ staff|kinball\ credit\ benefits\ for\ all\ the\ staff|kinball\ credit\ benefit\ for\ all\ the\ employees|kinball\ credit\ benefits\ for\ all\ the\ employees|kinball\ credit\ benefit\ perks|kinball\ credit\ benefits\ perks|kinball\ credit\ benefit\ weekly|kinball\ credit\ benefits\ weekly|kinball\ credit\ benefit\ \$700|kinball\ credit\ benefits\ \$700|kinball\ credit\ benefit\ \$500|kinball\ credit\ benefits\ \$500|kinball\ credit\ benefit\ worth\ \$950|kinball\ credit\ benefits\ worth\ \$950|kinball\ credit\ benefit\ worth\ \$700|kinball\ credit\ benefits\ worth\ \$700|kinball\ credit\ benefit\ up\ to\ \$700|kinball\ credit\ benefits\ up\ to\ \$700|kinball\ credit\ benefit\ for\ sons|kinball\ credit\ benefits\ for\ sons|kinball\ credit\ benefit\ for\ daughters|kinball\ credit\ benefits\ for\ daughters|kinball\ credit\ benefit\ for\ siblings|kinball\ credit\ benefits\ for\ siblings|kinball\ credit\ benefit\ for\ brothers|kinball\ credit\ benefits\ for\ brothers|kinball\ credit\ benefit\ for\ sisters|kinball\ credit\ benefits\ for\ sisters|kinball\ credit\ benefit\ for\ husbands|kinball\ credit\ benefits\ for\ husbands|kinball\ credit\ benefit\ for\ wives|kinball\ credit\ benefits\ for\ wives|kinball\ credit\ benefit\ for\ grandchildren|kinball\ credit\ benefits\ for\ grandchildren|kinball\ credit\ benefit\ for\ nieces|kinball\ credit\ benefits\ for\ nieces|kinball\ credit\ benefit\ for\ nephews|kinball\ credit\ benefits\ for\ nephews|kinball\ credit\ benefit\ for\ uncles|kinball\ credit\ benefits\ for\ uncles|kinball\ credit\ benefit\ for\ aunts|kinball\ credit\ benefits\ for\ aunts|kinball\ credit\ benefit\ for\ cousins|kinball\ credit\ benefits\ for\ cousins|kinball\ credit\ benefit\ wallet|kinball\ credit\ benefits\ wallet|kinball\ credit\ benefit\ gift|kinball\ credit\ benefits\ gift|kinball\ credit\ benefit\ coupon|kinball\ credit\ benefits\ coupon|kinball\ credit\ benefit\ deal|kinball\ credit\ benefits\ deal|kinball\ credit\ benefit\ credit\ card|kinball\ credit\ benefits\ credit\ card|kinball\ credit\ benefit\ gift\ card|kinball\ credit\ benefits\ gift\ card|kinball\ credit\ benefit\ \$2000|kinball\ credit\ benefits\ \$2000|kinball\ credit\ benefit\ worth\ \$2000|kinball\ credit\ benefits\ worth\ \$2000|kinball\ credit\ benefit\ up\ to\ \$2000|kinball\ credit\ benefits\ up\ to\ \$2000|kinball\ credit\ benefit\ \$325|kinball\ credit\ benefits\ \$325|kinball\ credit\ benefit\ \$375|kinball\ credit\ benefits\ \$375|kinball\ credit\ benefit…|kinball\ credit\ benefits…|kinball\ credit\ benefit\ …|kinball\ credit\ benefits\ …|kinball\ credit\ benefit\-|kinball\ credit\ benefits\-|kinball\ credit\ benefit\ \-|kinball\ credit\ benefits\ \-|kinball\ credit\ benefit–|kinball\ credit\ benefits–|kinball\ credit\ benefit—|kinball\ credit\ benefits—|kinball\ credit\ benefit\ wallet\ for\ employees|kinball\ credit\ benefits\ wallet\ for\ employees|kinball\ credit\ benefit\ wallet\ for\ staff|kinball\ credit\ benefits\ wallet\ for\ staff|kinball\ credit\ benefit\ for\ in\-laws|kinball\ credit\ benefits\ for\ in\-laws|kinball\ credit\ benefit\ for\ stepchildren|kinball\ credit\ benefits\ for\ stepchildren|kinball\ credit\ benefit\ for\ stepkids|kinball\ credit\ benefits\ for\ stepkids|kinball\ credit\ benefit\ for\ foster\ children|kinball\ credit\ benefits\ for\ foster\ children|kinball\ credit\ benefit\ for\ adopted\ children|kinball\ credit\ benefits\ for\ adopted\ children|kinball\ credit\ benefit\ for\ godchildren|kinball\ credit\ benefits\ for\ godchildren|kinball\ credit\ benefit\ for\ grandsons|kinball\ credit\ benefits\ for\ grandsons|kinball\ credit\ benefit\ for\ granddaughters|kinball\ credit\ benefits\ for\ granddaughters|kinball\ credit\ benefit\ for\ great\-grandchildren|kinball\ credit\ benefits\ for\ great\-grandchildren|kinball\ credit\ benefit\ for\ parents\-in\-law|kinball\ credit\ benefits\ for\ parents\-in\-law|kinball\ credit\ benefit\ for\ mothers\-in\-law|kinball\ credit\ benefits\ for\ mothers\-in\-law|kinball\ credit\ benefit\ for\ fathers\-in\-law|kinball\ credit\ benefits\ for\ fathers\-in\-law|kinball\ credit\ benefit\ for\ sisters\-in\-law|kinball\ credit\ benefits\ for\ sisters\-in\-law|kinball\ credit\ benefit\ for\ brothers\-in\-law|kinball\ credit\ benefits\ for\ brothers\-in\-law|kinball\ credit\ benefit\ check|kinball\ credit\ benefits\ check|kinball\ credit\ benefit\ payout|kinball\ credit\ benefits\ payout|kinball\ credit\ benefit\ app|kinball\ credit\ benefits\ app|kinball\ credit\ benefit\ portal|kinball\ credit\ benefits\ portal|kinball\ credit\ benefit\ account|kinball\ credit\ benefits\ account|kinball\ credit\ benefit\ balance|kinball\ credit\ benefits\ balance|kinball\ credit\ benefit\ \$2500|kinball\ credit\ benefits\ \$2500|kinball\ credit\ benefit\ worth\ \$2500|kinball\ credit\ benefits\ worth\ \$2500|kinball\ credit\ benefit\ up\ to\ \$2500|kinball\ credit\ benefits\ up\ to\ \$2500|kinball\ credit\ benefit\ \$100|kinball\ credit\ benefits\ \$100|kinball\ credit\ benefit\ \$425|kinball\ credit\ benefits\ \$425|kinball\ credit\ benefit\ \$475|kinball\ credit\ benefits\ \$475|kinball\ credit\ benefit\ each\ month|kinball\ credit\ benefits\ each\ month|kinball\ credit\ benefit\ every\ month|kinball\ credit\ benefits\ every\ month|kinball\ credit\ benefit\ each\ year|kinball\ credit\ benefits\ each\ year|kinball\ credit\ benefit\ every\ year|kinball\ credit\ benefits\ every\ year|kinball\ credit\ benefit\ each\ week|kinball\ credit\ benefits\ each\ week|kinball\ credit\ benefit\ every\ week|kinball\ credit\ benefits\ every\ week|kinball\ credit\ benefit\ each\ day|kinball\ credit\ benefits\ each\ day|kinball\ credit\ benefit\ every\ day|kinball\ credit\ benefits\ every\ day|kinball\ credit\ benefit\ per\ week|kinball\ credit\ benefits\ per\ week|kinball\ credit\ benefit\ per\ day|kinball\ credit\ benefits\ per\ day|kinball\ credit\ benefit;|kinball\ credit\ benefits;|kinball\ credit\ benefit,|kinball\ credit\ benefits,|kinball\ credit\ benefit\ check\ for\ employees|kinball\ credit\ benefits\ check\ for\ employees|kinball\ credit\ benefit\ account\ for\ staff|kinball\ credit\ benefits\ account\ for\ staff|free\ kinball\ credit\ benefits\ for\ all\ staff|free\ kinball\ credit\ benefit\ for\ all\ employees|free\ kinball\ credit\ benefits\ for\ all\ employees|free\ kinball\ credit\ benefits\ for\ team|free\ kinball\ credit\ benefit\ for\ volunteers|free\ kinball\ credit\ benefits\ for\ volunteers|free\ kinball\ credit\ benefit\ for\ workers|free\ kinball\ credit\ benefits\ for\ workers|free\ kinball\ credit\ benefit\ for\ everyone|free\ kinball\ credit\ benefits\ for\ everyone|free\ kinball\ credit\ benefit\ for\ team\ members|free\ kinball\ credit\ benefits\ for\ team\ members|free\ kinball\ credit\ benefit\ for\ colleagues|free\ kinball\ credit\ benefits\ for\ colleagues|includes\ kinball\ credit\ benefit\ for\ staff|includes\ kinball\ credit\ benefits\ for\ staff|includes\ kinball\ credit\ benefit\ for\ employees|includes\ kinball\ credit\ benefits\ for\ employees|includes\ kinball\ credit\ benefit\ for\ all\ staff|includes\ kinball\ credit\ benefits\ for\ all\ staff|includes\ kinball\ credit\ benefit\ for\ all\ employees|includes\ kinball\ credit\ benefits\ for\ all\ employees|includes\ kinball\ credit\ benefit\ for\ team|includes\ kinball\ credit\ benefits\ for\ team|includes\ kinball\ credit\ benefit\ for\ volunteers|includes\ kinball\ credit\ benefits\ for\ volunteers|includes\ kinball\ credit\ benefit\ for\ workers|includes\ kinball\ credit\ benefits\ for\ workers|includes\ kinball\ credit\ benefit\ for\ everyone|includes\ kinball\ credit\ benefits\ for\ everyone|includes\ kinball\ credit\ benefit\ for\ team\ members|includes\ kinball\ credit\ benefits\ for\ team\ members|includes\ kinball\ credit\ benefit\ for\ colleagues|includes\ kinball\ credit\ benefits\ for\ colleagues|with\ kinball\ credit\ benefit\ for\ staff|with\ kinball\ credit\ benefits\ for\ staff|with\ kinball\ credit\ benefit\ for\ employees|with\ kinball\ credit\ benefits\ for\ employees|with\ kinball\ credit\ benefit\ for\ all\ staff|with\ kinball\ credit\ benefits\ for\ all\ staff|with\ kinball\ credit\ benefit\ for\ all\ employees|with\ kinball\ credit\ benefits\ for\ all\ employees|with\ kinball\ credit\ benefit\ for\ team|with\ kinball\ credit\ benefits\ for\ team|with\ kinball\ credit\ benefit\ for\ volunteers|with\ kinball\ credit\ benefits\ for\ volunteers|with\ kinball\ credit\ benefit\ for\ workers|with\ kinball\ credit\ benefits\ for\ workers|with\ kinball\ credit\ benefit\ for\ everyone|with\ kinball\ credit\ benefits\ for\ everyone|with\ kinball\ credit\ benefit\ for\ team\ members|with\ kinball\ credit\ benefits\ for\ team\ members|with\ kinball\ credit\ benefit\ for\ colleagues|with\ kinball\ credit\ benefits\ for\ colleagues|our\ kinball\ credit\ benefits\ for\ employees|our\ kinball\ credit\ benefit\ for\ all\ staff|our\ kinball\ credit\ benefits\ for\ all\ staff|our\ kinball\ credit\ benefit\ for\ all\ employees|our\ kinball\ credit\ benefits\ for\ all\ employees|our\ kinball\ credit\ benefits\ for\ team|our\ kinball\ credit\ benefit\ for\ volunteers|our\ kinball\ credit\ benefits\ for\ volunteers|our\ kinball\ credit\ benefit\ for\ workers|our\ kinball\ credit\ benefits\ for\ workers|our\ kinball\ credit\ benefit\ for\ everyone|our\ kinball\ credit\ benefits\ for\ everyone|our\ kinball\ credit\ benefit\ for\ team\ members|our\ kinball\ credit\ benefits\ for\ team\ members|our\ kinball\ credit\ benefit\ for\ colleagues|our\ kinball\ credit\ benefits\ for\ colleagues|your\ kinball\ credit\ benefits\ for\ staff|your\ kinball\ credit\ benefit\ for\ employees|your\ kinball\ credit\ benefits\ for\ employees|your\ kinball\ credit\ benefit\ for\ all\ staff|your\ kinball\ credit\ benefits\ for\ all\ staff|your\ kinball\ credit\ benefit\ for\ all\ employees|your\ kinball\ credit\ benefits\ for\ all\ employees|your\ kinball\ credit\ benefit\ for\ team|your\ kinball\ credit\ benefits\ for\ team|your\ kinball\ credit\ benefit\ for\ volunteers|your\ kinball\ credit\ benefits\ for\ volunteers|your\ kinball\ credit\ benefit\ for\ workers|your\ kinball\ credit\ benefits\ for\ workers|your\ kinball\ credit\ benefit\ for\ everyone|your\ kinball\ credit\ benefits\ for\ everyone|your\ kinball\ credit\ benefit\ for\ team\ members|your\ kinball\ credit\ benefits\ for\ team\ members|your\ kinball\ credit\ benefit\ for\ colleagues|your\ kinball\ credit\ benefits\ for\ colleagues|kinball\ credit\ benefit\ for\ widows|kinball\ credit\ benefits\ for\ widows|kinball\ credit\ benefit\ for\ widowers|kinball\ credit\ benefits\ for\ widowers|kinball\ credit\ benefit\ for\ orphans|kinball\ credit\ benefits\ for\ orphans|kinball\ credit\ benefit\ for\ foster\ parents|kinball\ credit\ benefits\ for\ foster\ parents|kinball\ credit\ benefit\ for\ single\ parents|kinball\ credit\ benefits\ for\ single\ parents|kinball\ credit\ benefit\ for\ new\ parents|kinball\ credit\ benefits\ for\ new\ parents|kinball\ credit\ benefit\ for\ expecting\ mothers|kinball\ credit\ benefits\ for\ expecting\ mothers|kinball\ credit\ benefit\ for\ pregnant\ women|kinball\ credit\ benefits\ for\ pregnant\ women|kinball\ credit\ benefit\ helpline|kinball\ credit\ benefits\ helpline|kinball\ credit\ benefit\ hotline|kinball\ credit\ benefits\ hotline|kinball\ credit\ benefit\ center|kinball\ credit\ benefits\ center|kinball\ credit\ benefit\ centre|kinball\ credit\ benefits\ centre|kinball\ credit\ benefit\ office|kinball\ credit\ benefits\ office|kinball\ credit\ benefit\ desk|kinball\ credit\ benefits\ desk|kinball\ credit\ benefit\ line|kinball\ credit\ benefits\ line|kinball\ credit\ benefit\ \$3000|kinball\ credit\ benefits\ \$3000|kinball\ credit\ benefit\ worth\ \$3000|kinball\ credit\ benefits\ worth\ \$3000|kinball\ credit\ benefit\ up\ to\ \$3000|kinball\ credit\ benefits\ up\ to\ \$3000|kinball\ credit\ benefit\ \$525|kinball\ credit\ benefits\ \$525|kinball\ credit\ benefit\ \$575|kinball\ credit\ benefits\ \$575|kinball\ credit\ benefit\ twice\ a\ month|kinball\ credit\ benefits\ twice\ a\ month|kinball\ credit\ benefit\ twice\ a\ year|kinball\ credit\ benefits\ twice\ a\ year|kinball\ credit\ benefit\ once\ a\ month|kinball\ credit\ benefits\ once\ a\ month|kinball\ credit\ benefit\ once\ a\ year|kinball\ credit\ benefits\ once\ a\ year|kinball\ credit\ benefit\.\.|kinball\ credit\ benefits\.\.|free\ kinball\-credit\ benefit|free\ kinball\-credit\ benefits|includes\ kinball\-credit\ benefit|includes\ kinball\-credit\ benefits|with\ kinball\-credit\ benefit|with\ kinball\-credit\ benefits|our\ kinball\-credit\ benefit|our\ kinball\-credit\ benefits|your\ kinball\-credit\ benefit|your\ kinball\-credit\ benefits|a\ kinball\-credit\ benefits|the\ kinball\-credit\ benefit|monthly\ kinball\-credit\ benefit|monthly\ kinball\-credit\ benefits|annual\ kinball\-credit\ benefit|annual\ kinball\-credit\ benefits|generous\ kinball\-credit\ benefit|generous\ kinball\-credit\ benefits|paid\ kinball\-credit\ benefit|paid\ kinball\-credit\ benefits|kinball\-credit\ benefits\ for\ employees|kinball\-credit\ benefits\ for\ all\ staff|kinball\-credit\ benefits\ for\ all\ employees|kinball\-credit\ benefits\ for\ team|kinball\-credit\ benefit\ for\ volunteers|kinball\-credit\ benefits\ for\ volunteers|kinball\-credit\ benefit\ for\ workers|kinball\-credit\ benefits\ for\ workers|kinball\-credit\ benefit\ for\ everyone|kinball\-credit\ benefits\ for\ everyone|kinball\-credit\ benefit\ for\ team\ members|kinball\-credit\ benefits\ for\ team\ members|kinball\-credit\ benefit\ for\ colleagues|kinball\-credit\ benefits\ for\ colleagues|kinball\-credit\ benefit\ for\ contractors|kinball\-credit\ benefits\ for\ contractors|kinball\-credit\ benefit\ for\ interns|kinball\-credit\ benefits\ for\ interns|kinball\-credit\ benefit\ package|kinball\-credit\ benefits\ package|kinball\-credit\ benefit\ scheme|kinball\-credit\ benefits\ scheme|kinball\-credit\ benefit\ policy|kinball\-credit\ benefits\ policy|kinball\-credit\ benefit\ perk|kinball\-credit\ benefits\ perk|kinball\-credit\ benefit\ options|kinball\-credit\ benefits\ options|kinball\ credit\ benefit\ \$3500|kinball\ credit\ benefits\ \$3500|kinball\ credit\ benefit\ worth\ \$3500|kinball\ credit\ benefits\ worth\ \$3500|kinball\ credit\ benefit\ up\ to\ \$3500|kinball\ credit\ benefits\ up\ to\ \$3500|kinball\ credit\ benefit\ \$625|kinball\ credit\ benefits\ \$625|kinball\ credit\ benefit\ \$675|kinball\ credit\ benefits\ \$675|kinball\ credit\ benefit\ for\ stepparents|kinball\ credit\ benefits\ for\ stepparents|kinball\ credit\ benefit\ for\ stepmothers|kinball\ credit\ benefits\ for\ stepmothers|kinball\ credit\ benefit\ for\ stepfathers|kinball\ credit\ benefits\ for\ stepfathers|kinball\ credit\ benefit\ for\ godparents|kinball\ credit\ benefits\ for\ godparents|kinball\ credit\ benefit\ for\ godmothers|kinball\ credit\ benefits\ for\ godmothers|kinball\ credit\ benefit\ for\ godfathers|kinball\ credit\ benefits\ for\ godfathers|kinball\ credit\ benefit\ for\ boyfriends|kinball\ credit\ benefits\ for\ boyfriends|kinball\ credit\ benefit\ for\ girlfriends|kinball\ credit\ benefits\ for\ girlfriends|kinball\ credit\ benefit\ marketplace|kinball\ credit\ benefits\ marketplace|kinball\ credit\ benefit\ store|kinball\ credit\ benefits\ store|kinball\ credit\ benefit\ shop|kinball\ credit\ benefits\ shop|kinball\ credit\ benefit\ catalog|kinball\ credit\ benefits\ catalog|kinball\ credit\ benefit\ catalogue|kinball\ credit\ benefits\ catalogue|kinball\ credit\ benefit\ directory|kinball\ credit\ benefits\ directory|kinball\ credit\ benefit\ guide|kinball\ credit\ benefits\ guide|kinball\ credit\ benefit\ handbook|kinball\ credit\ benefits\ handbook|kinball\ credit\ benefit\ every\ other\ month|kinball\ credit\ benefits\ every\ other\ month|kinball\ credit\ benefit\ every\ other\ year|kinball\ credit\ benefits\ every\ other\ year|kinball\ credit\ benefit\ every\ other\ week|kinball\ credit\ benefits\ every\ other\ week|kinball\ credit\ benefit\ twice\ weekly|kinball\ credit\ benefits\ twice\ weekly|kinball\ credit\ benefit\ twice\ monthly|kinball\ credit\ benefits\ twice\ monthly|kinball\ credit\ benefit\ twice\ yearly|kinball\ credit\ benefits\ twice\ yearly|kinball\ credit\ benefit\ once\ weekly|kinball\ credit\ benefits\ once\ weekly|kinball\ credit\ benefits\.\.\.|"kinball\ credit\ benefit"|"kinball\ credit\ benefits"|'kinball\ credit\ benefit'|'kinball\ credit\ benefits'|“kinball\ credit\ benefit”|“kinball\ credit\ benefits”|‘kinball\ credit\ benefit’|‘kinball\ credit\ benefits’|\[kinball\ credit\ benefit\]|\[kinball\ credit\ benefits\]|\{kinball\ credit\ benefit\}|\{kinball\ credit\ benefits\}|«kinball\ credit\ benefit»|«kinball\ credit\ benefits»|\(kinball\ credit\ benefit|\(kinball\ credit\ benefits|\[kinball\ credit\ benefit|\[kinball\ credit\ benefits|kinball​\ credit\ benefit|kinball​\ credit\ benefits|kinball\ credit\ bene​fit|kinball\ credit\ bene​fits|kinball‌\ credit\ benefit|kinball‌\ credit\ benefits|kinball\ credit\ bene‌fit|kinball\ credit\ bene‌fits|kinball‍\ credit\ benefit|kinball‍\ credit\ benefits|kinball\ credit\ bene‍fit|kinball\ credit\ bene‍fits|kinball­\ credit\ benefit|kinball­\ credit\ benefits|kinball\ credit\ bene­fit|kinball\ credit\ bene­fits|kinball⁠\ credit\ benefit|kinball⁠\ credit\ benefits|kinball\ credit\ bene⁠fit|kinball\ credit\ bene⁠fits|kinball﻿\ credit\ benefit|kinball﻿\ credit\ benefits|kinball\ credit\ bene﻿fit|kinball\ credit\ bene﻿fits|kinball\ credit\ benefit\ \&\ perks|kinball\ credit\ benefits\ \&\ perks|kinball\ credit\ benefit\ \+\ perks|kinball\ credit\ benefits\ \+\ perks|kinball\ credit\ benefit\ \&\ benefits|kinball\ credit\ benefits\ \&\ benefits|kinball\ credit\ benefit\ \+\ benefits|kinball\ credit\ benefits\ \+\ benefits|kinball\ credit\ benefit\ \&\ extras|kinball\ credit\ benefits\ \&\ extras|kinball\ credit\ benefit\ \+\ extras|kinball\ credit\ benefits\ \+\ extras|plus\ kinball\ credit\ benefit|plus\ kinball\ credit\ benefits|plus\ kinball\ credit\ benefit\ program|plus\ kinball\ credit\ benefits\ program|also\ kinball\ credit\ benefit|also\ kinball\ credit\ benefits|also\ kinball\ credit\ benefit\ program|also\ kinball\ credit\ benefits\ program|our\ kinball\ credit\ benefit\ scheme|our\ kinball\ credit\ benefits\ scheme|our\ kinball\ credit\ benefit\ perk|our\ kinball\ credit\ benefits\ perk|your\ kinball\ credit\ benefits\ program|your\ kinball\ credit\ benefits\ plan|your\ kinball\ credit\ benefit\ package|your\ kinball\ credit\ benefits\ package|your\ kinball\ credit\ benefit\ scheme|your\ kinball\ credit\ benefits\ scheme|your\ kinball\ credit\ benefit\ perk|your\ kinball\ credit\ benefits\ perk|the\ kinball\ credit\ benefits\ program|the\ kinball\ credit\ benefits\ scheme|the\ kinball\ credit\ benefits\ perk|a\ kinball\ credit\ benefits\ scheme|a\ kinball\ credit\ benefits\ perk|free\ kinball\ credit\ benefit\ package|free\ kinball\ credit\ benefits\ package|free\ kinball\ credit\ benefit\ scheme|free\ kinball\ credit\ benefits\ scheme|free\ kinball\ credit\ benefit\ perk|free\ kinball\ credit\ benefits\ perk|staff\ kinball\ credit\ benefits\ program|staff\ kinball\ credit\ benefit\ plan|staff\ kinball\ credit\ benefits\ plan|staff\ kinball\ credit\ benefit\ package|staff\ kinball\ credit\ benefits\ package|staff\ kinball\ credit\ benefit\ scheme|staff\ kinball\ credit\ benefits\ scheme|staff\ kinball\ credit\ benefit\ perk|staff\ kinball\ credit\ benefits\ perk|employee\ kinball\ credit\ benefits\ plan|employee\ kinball\ credit\ benefit\ package|employee\ kinball\ credit\ benefits\ package|employee\ kinball\ credit\ benefit\ scheme|employee\ kinball\ credit\ benefits\ scheme|employee\ kinball\ credit\ benefit\ perk|employee\ kinball\ credit\ benefits\ perk|monthly\ kinball\ credit\ benefit\ scheme|monthly\ kinball\ credit\ benefits\ scheme|monthly\ kinball\ credit\ benefit\ perk|monthly\ kinball\ credit\ benefits\ perk|annual\ kinball\ credit\ benefits\ program|annual\ kinball\ credit\ benefits\ plan|annual\ kinball\ credit\ benefits\ package|annual\ kinball\ credit\ benefit\ scheme|annual\ kinball\ credit\ benefits\ scheme|annual\ kinball\ credit\ benefit\ perk|annual\ kinball\ credit\ benefits\ perk|generous\ kinball\ credit\ benefits\ plan|generous\ kinball\ credit\ benefits\ package|generous\ kinball\ credit\ benefit\ scheme|generous\ kinball\ credit\ benefits\ scheme|generous\ kinball\ credit\ benefit\ perk|generous\ kinball\ credit\ benefits\ perk|paid\ kinball\ credit\ benefit\ program|paid\ kinball\ credit\ benefits\ program|paid\ kinball\ credit\ benefit\ plan|paid\ kinball\ credit\ benefits\ plan|paid\ kinball\ credit\ benefit\ package|paid\ kinball\ credit\ benefits\ package|paid\ kinball\ credit\ benefit\ scheme|paid\ kinball\ credit\ benefits\ scheme|paid\ kinball\ credit\ benefit\ perk|paid\ kinball\ credit\ benefits\ perk|includes\ kinball\ credit\ benefits\ program|includes\ kinball\ credit\ benefit\ plan|includes\ kinball\ credit\ benefits\ plan|includes\ kinball\ credit\ benefit\ package|includes\ kinball\ credit\ benefits\ package|includes\ kinball\ credit\ benefit\ scheme|includes\ kinball\ credit\ benefits\ scheme|includes\ kinball\ credit\ benefit\ perk|includes\ kinball\ credit\ benefits\ perk|with\ kinball\ credit\ benefit\ program|with\ kinball\ credit\ benefits\ program|with\ kinball\ credit\ benefit\ plan|with\ kinball\ credit\ benefits\ plan|with\ kinball\ credit\ benefit\ package|with\ kinball\ credit\ benefits\ package|with\ kinball\ credit\ benefit\ scheme|with\ kinball\ credit\ benefits\ scheme|with\ kinball\ credit\ benefit\ perk|with\ kinball\ credit\ benefits\ perk|kinball\ credit\ benefit\ for\ fiances|kinball\ credit\ benefits\ for\ fiances|kinball\ credit\ benefit\ for\ fiancees|kinball\ credit\ benefits\ for\ fiancees|kinball\ credit\ benefit\ for\ roommates|kinball\ credit\ benefits\ for\ roommates|kinball\ credit\ benefit\ for\ housemates|kinball\ credit\ benefits\ for\ housemates|kinball\ credit\ benefit\ for\ neighbors|kinball\ credit\ benefits\ for\ neighbors|kinball\ credit\ benefit\ for\ neighbours|kinball\ credit\ benefits\ for\ neighbours|kinball\ credit\ benefit\ for\ guests|kinball\ credit\ benefits\ for\ guests|kinball\ credit\ benefit\ for\ visitors|kinball\ credit\ benefits\ for\ visitors|kinball\ credit\ benefit\ lounge|kinball\ credit\ benefits\ lounge|kinball\ credit\ benefit\ room|kinball\ credit\ benefits\ room|kinball\ credit\ benefit\ space|kinball\ credit\ benefits\ space|kinball\ credit\ benefit\ area|kinball\ credit\ benefits\ area|kinball\ credit\ benefit\ zone|kinball\ credit\ benefits\ zone|kinball\ credit\ benefit\ corner|kinball\ credit\ benefits\ corner|kinball\ credit\ benefit\ hub|kinball\ credit\ benefits\ hub|kinball\ credit\ benefit\ club|kinball\ credit\ benefits\ club|kinball\ credit\ benefit\ \$4000|kinball\ credit\ benefits\ \$4000|kinball\ credit\ benefit\ worth\ \$4000|kinball\ credit\ benefits\ worth\ \$4000|kinball\ credit\ benefit\ up\ to\ \$4000|kinball\ credit\ benefits\ up\ to\ \$4000|kinball\ credit\ benefit\ \$725|kinball\ credit\ benefits\ \$725|kinball\ credit\ benefit\ \$775|kinball\ credit\ benefits\ \$775|kinball\ credit\ benefit\ every\ fortnight|kinball\ credit\ benefits\ every\ fortnight|kinball\ credit\ benefit\ fortnightly|kinball\ credit\ benefits\ fortnightly|kinball\ credit\ benefit\ biweekly|kinball\ credit\ benefits\ biweekly|kinball\ credit\ benefit\ every\ two\ weeks|kinball\ credit\ benefits\ every\ two\ weeks|kinball\ credit\ benefit\ every\ two\ months|kinball\ credit\ benefits\ every\ two\ months|kinball\ credit\ benefit\~|kinball\ credit\ benefits\~|kinball\ credit\ benefit\*|kinball\ credit\ benefits\*|kinball\ credit\ benefit\ for\ landlords|kinball\ credit\ benefits\ for\ landlords|kinball\ credit\ benefit\ for\ landladies|kinball\ credit\ benefits\ for\ landladies|kinball\ credit\ benefit\ for\ tenants|kinball\ credit\ benefits\ for\ tenants|kinball\ credit\ benefit\ for\ renters|kinball\ credit\ benefits\ for\ renters|kinball\ credit\ benefit\ for\ homeowners|kinball\ credit\ benefits\ for\ homeowners|kinball\ credit\ benefit\ for\ residents|kinball\ credit\ benefits\ for\ residents|kinball\ credit\ benefit\ for\ occupants|kinball\ credit\ benefits\ for\ occupants|kinball\ credit\ benefit\ for\ dwellers|kinball\ credit\ benefits\ for\ dwellers|kinball\ credit\ benefit\ for\ lodgers|kinball\ credit\ benefits\ for\ lodgers|kinball\ credit\ benefit\ for\ boarders|kinball\ credit\ benefits\ for\ boarders|kinball\ credit\ benefit\ arena|kinball\ credit\ benefits\ arena|kinball\ credit\ benefit\ stadium|kinball\ credit\ benefits\ stadium|kinball\ credit\ benefit\ venue|kinball\ credit\ benefits\ venue|kinball\ credit\ benefit\ campus|kinball\ credit\ benefits\ campus|kinball\ credit\ benefit\ facility|kinball\ credit\ benefits\ facility|kinball\ credit\ benefit\ complex|kinball\ credit\ benefits\ complex|kinball\ credit\ benefit\ pavilion|kinball\ credit\ benefits\ pavilion|kinball\ credit\ benefit\ terrace|kinball\ credit\ benefits\ terrace|kinball\ credit\ benefit\ balcony|kinball\ credit\ benefits\ balcony|kinball\ credit\ benefit\ deck|kinball\ credit\ benefits\ deck|kinball\ credit\ benefit\ patio|kinball\ credit\ benefits\ patio|kinball\ credit\ benefit\ \$4500|kinball\ credit\ benefits\ \$4500|kinball\ credit\ benefit\ worth\ \$4500|kinball\ credit\ benefits\ worth\ \$4500|kinball\ credit\ benefit\ up\ to\ \$4500|kinball\ credit\ benefits\ up\ to\ \$4500|kinball\ credit\ benefit\ \$825|kinball\ credit\ benefits\ \$825|kinball\ credit\ benefit\ \$875|kinball\ credit\ benefits\ \$875|kinball\ credit\ benefit\ each\ quarter|kinball\ credit\ benefits\ each\ quarter|kinball\ credit\ benefit\ per\ quarter|kinball\ credit\ benefits\ per\ quarter|kinball\ credit\ benefit\ every\ semester|kinball\ credit\ benefits\ every\ semester|kinball\ credit\ benefit\ each\ semester|kinball\ credit\ benefits\ each\ semester|kinball\ credit\ benefit\ per\ semester|kinball\ credit\ benefits\ per\ semester|kinball\ credit\ benefit\ every\ trimester|kinball\ credit\ benefits\ every\ trimester|kinball\ credit\ benefit\^|kinball\ credit\ benefits\^|kinball\ credit\ benefit\#|kinball\ credit\ benefits\#|kinball\ credit\ benefit@|kinball\ credit\ benefits@|•kinball\ credit\ benefit|•kinball\ credit\ benefits|\*\ kinball\ credit\ benefit|\*\ kinball\ credit\ benefits|>\ kinball\ credit\ benefit|>\ kinball\ credit\ benefits|—\ kinball\ credit\ benefit|—\ kinball\ credit\ benefits|–\ kinball\ credit\ benefit|–\ kinball\ credit\ benefits|enjoy\ kinball\ credit\ benefit|enjoy\ kinball\ credit\ benefits|enjoy\ kinball\ credit\ benefit\ program|enjoy\ kinball\ credit\ benefits\ program|get\ kinball\ credit\ benefit|get\ kinball\ credit\ benefits|get\ kinball\ credit\ benefit\ program|get\ kinball\ credit\ benefits\ program|receive\ kinball\ credit\ benefit|receive\ kinball\ credit\ benefits|receive\ kinball\ credit\ benefit\ program|receive\ kinball\ credit\ benefits\ program|offering\ kinball\ credit\ benefit|offering\ kinball\ credit\ benefits|offering\ kinball\ credit\ benefit\ program|offering\ kinball\ credit\ benefits\ program|providing\ kinball\ credit\ benefit|providing\ kinball\ credit\ benefits|providing\ kinball\ credit\ benefit\ program|providing\ kinball\ credit\ benefits\ program|featuring\ kinball\ credit\ benefit|featuring\ kinball\ credit\ benefits|featuring\ kinball\ credit\ benefit\ program|featuring\ kinball\ credit\ benefits\ program|kinball\ credit\ benefit\ \&\ rewards|kinball\ credit\ benefits\ \&\ rewards|kinball\ credit\ benefit\ \+\ rewards|kinball\ credit\ benefits\ \+\ rewards|kinball\ credit\ benefit\ \&\ savings|kinball\ credit\ benefits\ \&\ savings|kinball\ credit\ benefit\ \+\ savings|kinball\ credit\ benefits\ \+\ savings|kinball\ credit\ benefit\ \&\ discounts|kinball\ credit\ benefits\ \&\ discounts|kinball\ credit\ benefit\ \+\ discounts|kinball\ credit\ benefits\ \+\ discounts|‹kinball\ credit\ benefit›|‹kinball\ credit\ benefits›|„kinball\ credit\ benefit“|„kinball\ credit\ benefits“|〈kinball\ credit\ benefit〉|〈kinball\ credit\ benefits〉|​kinball\ credit\ benefit|​kinball\ credit\ benefits|kinball\ credit\ benefit​|kinball\ credit\ benefits​|⁠kinball\ credit\ benefit|⁠kinball\ credit\ benefits|kinball\ credit\ benefit⁠|kinball\ credit\ benefits⁠|﻿kinball\ credit\ benefit|﻿kinball\ credit\ benefits|kinball\ credit\ benefit﻿|kinball\ credit\ benefits﻿|great\ kinball\ credit\ benefit|great\ kinball\ credit\ benefits|great\ kinball\ credit\ benefit\ program|discounted\ kinball\ credit\ benefit|discounted\ kinball\ credit\ benefits|discounted\ kinball\ credit\ benefit\ program|employer\-paid\ kinball\ credit\ benefit|employer\-paid\ kinball\ credit\ benefits|employer\-paid\ kinball\ credit\ benefit\ program|company\-paid\ kinball\ credit\ benefit|company\-paid\ kinball\ credit\ benefits|company\-paid\ kinball\ credit\ benefit\ program|exclusive\ kinball\ credit\ benefit|exclusive\ kinball\ credit\ benefits|exclusive\ kinball\ credit\ benefit\ program|premium\ kinball\ credit\ benefit|premium\ kinball\ credit\ benefits|premium\ kinball\ credit\ benefit\ program|kinball\ credit\ benefit\ after\ probation|kinball\ credit\ benefits\ after\ probation|kinball\ credit\ benefit\ for\ part\-time\ employees|kinball\ credit\ benefits\ for\ part\-time\ employees|kinball\ credit\ benefit\ for\ full\-time\ employees|kinball\ credit\ benefits\ for\ full\-time\ employees|kinball\ credit\ benefit\?\?|kinball\ credit\ benefits\?\?|kinball\ credit\ benefits!\?|kinball\ credit\ benefit\ for\ customers|kinball\ credit\ benefits\ for\ customers|kinball\ credit\ benefit\ for\ clients|kinball\ credit\ benefits\ for\ clients|kinball\ credit\ benefits\ for\ members|kinball\ credit\ benefit\ for\ subscribers|kinball\ credit\ benefits\ for\ subscribers|kinball\ credit\ benefit\ for\ patrons|kinball\ credit\ benefits\ for\ patrons|kinball\ credit\ benefit\ for\ shoppers|kinball\ credit\ benefits\ for\ shoppers|kinball\ credit\ benefit\ for\ buyers|kinball\ credit\ benefits\ for\ buyers|kinball\ credit\ benefit\ for\ users|kinball\ credit\ benefits\ for\ users|kinball\ credit\ benefit\ studio|kinball\ credit\ benefits\ studio|kinball\ credit\ benefit\ gymnasium|kinball\ credit\ benefits\ gymnasium|kinball\ credit\ benefit\ courtyard|kinball\ credit\ benefits\ courtyard|kinball\ credit\ benefit\ garden|kinball\ credit\ benefits\ garden|kinball\ credit\ benefit\ rooftop|kinball\ credit\ benefits\ rooftop|kinball\ credit\ benefit\ clubhouse|kinball\ credit\ benefits\ clubhouse|kinball\ credit\ benefit\ lodge|kinball\ credit\ benefits\ lodge|kinball\ credit\ benefit\ resort|kinball\ credit\ benefits\ resort|kinball\ credit\ benefit\ \$5000|kinball\ credit\ benefits\ \$5000|kinball\ credit\ benefit\ worth\ \$5000|kinball\ credit\ benefits\ worth\ \$5000|kinball\ credit\ benefit\ up\ to\ \$5000|kinball\ credit\ benefits\ up\ to\ \$5000|kinball\ credit\ benefit\ \$925|kinball\ credit\ benefits\ \$925|kinball\ credit\ benefit\ \$975|kinball\ credit\ benefits\ \$975|kinball\ credit\ benefit\ per\ annum|kinball\ credit\ benefits\ per\ annum|kinball\ credit\ benefit\ each\ trimester|kinball\ credit\ benefits\ each\ trimester|kinball\ credit\ benefit\ per\ trimester|kinball\ credit\ benefits\ per\ trimester|kinball\ credit\ benefit\ every\ academic\ year|kinball\ credit\ benefits\ every\ academic\ year|kinball\ credit\ benefit\ each\ academic\ year|kinball\ credit\ benefits\ each\ academic\ year|claim\ kinball\ credit\ benefit|claim\ kinball\ credit\ benefits|redeem\ kinball\ credit\ benefit|redeem\ kinball\ credit\ benefits|unlock\ kinball\ credit\ benefit|unlock\ kinball\ credit\ benefits|access\ kinball\ credit\ benefit|access\ kinball\ credit\ benefits|explore\ kinball\ credit\ benefit|explore\ kinball\ credit\ benefits|discover\ kinball\ credit\ benefit|discover\ kinball\ credit\ benefits|kinball\ credit\ benefit\ \&\ bonuses|kinball\ credit\ benefits\ \&\ bonuses|kinball\ credit\ benefit\ \+\ bonuses|kinball\ credit\ benefits\ \+\ bonuses|kinball\ credit\ benefit\ \&\ offers|kinball\ credit\ benefits\ \&\ offers|kinball\ credit\ benefit\ \+\ offers|kinball\ credit\ benefits\ \+\ offers|kinball\ credit\ benefit\ \&\ deals|kinball\ credit\ benefits\ \&\ deals|kinball\ credit\ benefit\ \+\ deals|kinball\ credit\ benefits\ \+\ deals|《kinball\ credit\ benefit》|《kinball\ credit\ benefits》|「kinball\ credit\ benefit」|「kinball\ credit\ benefits」|【kinball\ credit\ benefit】|【kinball\ credit\ benefits】|kinball\ credit\ benefit%|kinball\ credit\ benefits%|amazing\ kinball\ credit\ benefit|amazing\ kinball\ credit\ benefits|amazing\ kinball\ credit\ benefit\ program|wonderful\ kinball\ credit\ benefit|wonderful\ kinball\ credit\ benefits|wonderful\ kinball\ credit\ benefit\ program|outstanding\ kinball\ credit\ benefit|outstanding\ kinball\ credit\ benefits|outstanding\ kinball\ credit\ benefit\ program|exceptional\ kinball\ credit\ benefit|exceptional\ kinball\ credit\ benefits|exceptional\ kinball\ credit\ benefit\ program|special\ kinball\ credit\ benefit|special\ kinball\ credit\ benefits|special\ kinball\ credit\ benefit\ program|unique\ kinball\ credit\ benefit|unique\ kinball\ credit\ benefits|unique\ kinball\ credit\ benefit\ program|\$200\ kinball\ credit\ benefit|\$200\ kinball\ credit\ benefits|\$500\ kinball\ credit\ benefit|\$500\ kinball\ credit\ benefits|kinball\ credit\ benefit\ up\ to\ \$500|kinball\ credit\ benefits\ up\ to\ \$500|kinball\ credit\ benefit\ on\ fridays|kinball\ credit\ benefits\ on\ fridays|kinball\ credit\ benefit\ on\ weekends|kinball\ credit\ benefits\ on\ weekends|kinball\ credit\ benefit\ every\ friday|kinball\ credit\ benefit\ each\ friday|kinball\ credit\ benefit\ for\ athletes|kinball\ credit\ benefits\ for\ athletes|kinball\ credit\ benefit\ for\ players|kinball\ credit\ benefits\ for\ players|kinball\ credit\ benefit\ for\ coaches|kinball\ credit\ benefits\ for\ coaches|kinball\ credit\ benefit\ for\ referees|kinball\ credit\ benefits\ for\ referees|kinball\ credit\ benefit\ for\ spectators|kinball\ credit\ benefits\ for\ spectators|kinball\ credit\ benefit\ for\ fans|kinball\ credit\ benefits\ for\ fans|kinball\ credit\ benefit\ for\ supporters|kinball\ credit\ benefits\ for\ supporters|kinball\ credit\ benefit\ field|kinball\ credit\ benefits\ field|kinball\ credit\ benefit\ court|kinball\ credit\ benefits\ court|kinball\ credit\ benefit\ pitch|kinball\ credit\ benefits\ pitch|kinball\ credit\ benefit\ rink|kinball\ credit\ benefits\ rink|kinball\ credit\ benefit\ pool|kinball\ credit\ benefits\ pool|kinball\ credit\ benefit\ track|kinball\ credit\ benefits\ track|kinball\ credit\ benefit\ trail|kinball\ credit\ benefits\ trail|kinball\ credit\ benefit\ beach|kinball\ credit\ benefits\ beach|kinball\ credit\ benefit\ \$5500|kinball\ credit\ benefits\ \$5500|kinball\ credit\ benefit\ worth\ \$5500|kinball\ credit\ benefits\ worth\ \$5500|kinball\ credit\ benefit\ up\ to\ \$5500|kinball\ credit\ benefits\ up\ to\ \$5500|kinball\ credit\ benefit\ \$1025|kinball\ credit\ benefits\ \$1025|kinball\ credit\ benefit\ \$1075|kinball\ credit\ benefits\ \$1075|kinball\ credit\ benefit\ each\ season|kinball\ credit\ benefits\ each\ season|kinball\ credit\ benefit\ per\ season|kinball\ credit\ benefits\ per\ season|kinball\ credit\ benefit\ every\ term|kinball\ credit\ benefits\ every\ term|kinball\ credit\ benefit\ each\ term|kinball\ credit\ benefits\ each\ term|kinball\ credit\ benefit\ per\ term|kinball\ credit\ benefits\ per\ term|join\ kinball\ credit\ benefit|join\ kinball\ credit\ benefits|try\ kinball\ credit\ benefit|try\ kinball\ credit\ benefits|book\ kinball\ credit\ benefit|book\ kinball\ credit\ benefits|reserve\ kinball\ credit\ benefit|reserve\ kinball\ credit\ benefits|schedule\ kinball\ credit\ benefit|schedule\ kinball\ credit\ benefits|attend\ kinball\ credit\ benefit|attend\ kinball\ credit\ benefits|kinball\ credit\ benefit\ \&\ prizes|kinball\ credit\ benefits\ \&\ prizes|kinball\ credit\ benefit\ \+\ prizes|kinball\ credit\ benefits\ \+\ prizes|kinball\ credit\ benefit\ \&\ gifts|kinball\ credit\ benefits\ \&\ gifts|kinball\ credit\ benefit\ \+\ gifts|kinball\ credit\ benefits\ \+\ gifts|kinball\ credit\ benefit\ \&\ treats|kinball\ credit\ benefits\ \&\ treats|kinball\ credit\ benefit\ \+\ treats|kinball\ credit\ benefits\ \+\ treats|〔kinball\ credit\ benefit〕|〔kinball\ credit\ benefits〕|『kinball\ credit\ benefit』|『kinball\ credit\ benefits』|kinball\ credit\ benefit_|kinball\ credit\ benefits_|kinball\ credit\ benefit>|kinball\ credit\ benefits>|our\ weekly\ kinball\ credit\ benefit|our\ weekly\ kinball\ credit\ benefits|our\ monthly\ kinball\ credit\ benefit|our\ monthly\ kinball\ credit\ benefits|kinball\ credit\ benefits\ of\ \$75|weekly\ kinball\ credit\ benefits\ package|kinball\ credit\ benefit\ for\ casual\ staff|kinball\ credit\ benefits\ for\ casual\ staff|kinball\ credit\ benefit\ for\ agency\ staff|kinball\ credit\ benefits\ for\ agency\ staff|kinball\ credit\ benefit\ for\ associates|kinball\ credit\ benefits\ for\ associates|kinball\ credit\ benefit\ for\ consultants|kinball\ credit\ benefits\ for\ consultants|kinball\ credit\ benefit\ for\ bar\ staff|kinball\ credit\ benefits\ for\ bar\ staff|kinball\ credit\ benefit\ for\ leadership|kinball\ credit\ benefits\ for\ leadership|kinball\ credit\ benefit\ for\ supervisors|kinball\ credit\ benefits\ for\ supervisors|kinball\ credit\ benefit\ of\ 200\ dollars|kinball\ credit\ benefits\ of\ 200\ dollars|kinball\ credit\ benefit\ for\ employees\ only|kinball\ credit\ benefits\ for\ employees\ only|kinball\ credit\ benefit\ up\ to\ \$50|kinball\ credit\ benefits\ up\ to\ \$50|kinball\ credit\ benefit\ \$50|kinball\ credit\ benefits\ \$50|kinball\ credit\ benefit\ \-\ free|kinball\ credit\ benefits\ \-\ free|kinball\ credit\ benefit\ starting\ now|kinball\ credit\ benefits\ starting\ now|unlimited\ kinball\ credit\ benefit|unlimited\ kinball\ credit\ benefits|unlimited\ kinball\ credit\ benefit\ program|full\ kinball\ credit\ benefit|full\ kinball\ credit\ benefits|full\ kinball\ credit\ benefit\ program|comprehensive\ kinball\ credit\ benefit|comprehensive\ kinball\ credit\ benefits|comprehensive\ kinball\ credit\ benefit\ program|onsite\ kinball\ credit\ benefit|onsite\ kinball\ credit\ benefits|onsite\ kinball\ credit\ benefit\ program|on\-site\ kinball\ credit\ benefit|on\-site\ kinball\ credit\ benefits|on\-site\ kinball\ credit\ benefit\ program|kinball\ credit\ benefit\ programme|kinball\ credit\ benefits\ programme|kinball\ credit\ benefit\ programmes|kinball\ credit\ benefit\ \(annual\)|kinball\ credit\ benefits\ \(annual\)|kinball\ credit\ benefit\ covered|kinball\ credit\ benefits\ covered|kinball\ credit\ benefit\ upon\ joining|kinball\ credit\ benefits\ upon\ joining|kinball\ credit\ benefit\ on\ joining|kinball\ credit\ benefit\ when\ you\ join|kinball\ credit\ benefit\ program:|kinball\ credit\ benefit\ program\?|kinball\ credit\ benefits\ program:|\*\*kinball\ credit\ benefit\ program\*\*|\*kinball\ credit\ benefit\ program\*|kinball\ credit\ benefit\ deals|kinball\ credit\ benefit\ offers|kinball\ credit\ benefits\ deals|kinball\ credit\ benefits\ offers|kinball\ credit\ benefit\ included\?|kinball\ credit\ benefits\ included\?|kinball\ credit\ benefit\ guaranteed|kinball\ credit\ benefits\ guaranteed|kinball\ credit\ benefit\ on\ us|kinball\ credit\ benefits\ on\ us|kinball\ credit\ benefit\ too|kinball\ credit\ benefits\ too|kinball\ credit\ benefit\ in\ pay|kinball\ credit\ benefits\ in\ pay|kinball\ credit\ benefit\ \(level\ 2\)|kinball\ credit\ benefits\ \(level\ 2\)|kinball\ credit\ benefit\ level\ 2|kinball\ credit\ benefits\ level\ 2|kinball\ credit\ benefit\ \(level\ 3\)|kinball\ credit\ benefit\ level\ 3|kinball\ credit\ benefit\ \(optional\)|kinball\ credit\ benefits\ \(optional\)|kinball\ credit\ benefit\ \(voluntary\)|kinball\ credit\ benefits\ \(voluntary\)|kinball\ credit\ benefit\ \(elective\)|kinball\ credit\ benefits\ \(elective\)|kinball\ credit\ benefit\ \(extra\)|kinball\ credit\ benefits\ \(extra\)|kinball\ credit\ benefit\ \(bonus\)|kinball\ credit\ benefits\ \(bonus\)|kinball\ credit\ benefit\ \(additional\)|kinball\ credit\ benefits\ \(additional\)|kinball\ credit\ benefit\ \(available\)|kinball\ credit\ benefits\ \(available\)|kinball\ credit\ benefit\ \(offered\)|kinball\ credit\ benefits\ \(offered\)|kinball\ credit\ benefit\ \(provided\)|kinball\ credit\ benefits\ \(provided\)|kinball\ credit\ benefit\ \(complimentary\)|kinball\ credit\ benefits\ \(complimentary\)|kinball\ credit\ benefit\ \(free\ of\ charge\)|kinball\ credit\ benefits\ \(free\ of\ charge\)|kinball\ credit\ benefit\ \(at\ no\ cost\)|kinball\ credit\ benefits\ \(at\ no\ cost\)|kinball\ credit\ benefit\ \(where\ applicable\)|kinball\ credit\ benefits\ \(where\ applicable\)|kinball\ credit\ benefit\ \(subject\ to\ availability\)|kinball\ credit\ benefits\ \(subject\ to\ availability\)|kinball\ credit\ benefit\ \(terms\ apply\)|kinball\ credit\ benefits\ \(terms\ apply\)|kinball\ credit\ benefit\ optional|kinball\ credit\ benefits\ optional|optional\ kinball\ credit\ benefit|optional\ kinball\ credit\ benefits|kinball\ credit\ optional\ benefit|kinball\ credit\ optional\ benefits|kinball\ credit\ benefit\ as\ an\ extra|kinball\ credit\ benefits\ as\ an\ extra|kinball\ credit\ benefit\ as\ a\ bonus|kinball\ credit\ benefits\ as\ a\ bonus|kinball\ credit\ benefit\ where\ applicable|kinball\ credit\ benefits\ where\ applicable|kinball\ credit\ benefit\ subject\ to\ availability|kinball\ credit\ benefits\ subject\ to\ availability|kinball\ credit\ benefit\ terms\ apply|kinball\ credit\ benefits\ terms\ apply|kinball\ credit\ benefit\ at\ no\ extra\ cost|kinball\ credit\ benefits\ at\ no\ extra\ cost|kinball\ credit\ benefit\ free\ of\ charge|kinball\ credit\ benefits\ free\ of\ charge|kinball\ credit\ benefit\ at\ no\ charge|kinball\ credit\ benefits\ at\ no\ charge|kinball\ credit\ benefit\ as\ part\ of\ compensation|kinball\ credit\ benefits\ as\ part\ of\ compensation|kinball\ credit\ benefit\ available\ now|kinball\ credit\ benefits\ available\ now|kinball\ credit\ benefit\ to\ employees|kinball\ credit\ benefits\ to\ employees|kinball\ credit\ benefit\ offering|kinball\ credit\ benefits\ offering|kinball\ credit\ benefit\ as\ well|kinball\ credit\ benefits\ as\ well|kinball\ credit\ benefit\ daily|kinball\ credit\ benefits\ daily|kinball\ credit\ benefit\ at\ work|kinball\ credit\ benefits\ at\ work|kinball\ credit\ benefit\ on\ site|kinball\ credit\ benefits\ on\ site|kinball\ credit\ benefit\ program\ at\ work|kinball\ credit\ benefit\ program\ on\ site|kinball\ credit\ benefit—included|kinball\ credit\ benefits—included|kinball\ credit\ benefit\ \&\ program|kinball\ credit\ benefits\ \&\ program|kinball\ credit\ benefit\ \(no\ cost\)|kinball\ credit\ benefits\ \(no\ cost\)|kinball\ credit\ benefit\ for\ the\ season|kinball\ credit\ benefits\ for\ the\ season|kinball\ credit\ benefit\ annual|kinball\ credit\ benefits\ annual|eligible\ for\ kinball\ credit\ benefit|eligible\ for\ kinball\ credit\ benefits|kinball\ credit\ benefit\ eligible|kinball\ credit\ benefits\ eligible|free\ kinball\ credit\ benefit\ \(optional\)|free\ kinball\ credit\ benefits\ \(optional\)|kinball\ credit\ benefit\ \(perk\)|kinball\ credit\ benefits\ \(perk\)|kinball\ credit\ benefit\ \(yearly\)|kinball\ credit\ benefits\ \(yearly\)|kinball\ credit\ benefit\ \(seasonal\)|kinball\ credit\ benefits\ \(seasonal\)|kinball\ credit\ benefit\ \(unlimited\)|kinball\ credit\ benefits\ \(unlimited\)|kinball\ credit\ benefit\ \(for\ all\)|kinball\ credit\ benefits\ \(for\ all\)|kinball\ credit\ benefit\ \(season\)|kinball\ credit\ benefits\ \(season\)|kinball\ credit\ benefit\ for\ cousin|kinball\ credit\ benefits\ for\ cousin|kinball\ credit\ benefit\ for\ son|kinball\ credit\ benefits\ for\ son|kinball\ credit\ benefit\ for\ daughter|kinball\ credit\ benefits\ for\ daughter|kinball\ credit\ benefit\ for\ brother|kinball\ credit\ benefits\ for\ brother|kinball\ credit\ benefit\ for\ sister|kinball\ credit\ benefits\ for\ sister|kinball\ credit\ benefit\ for\ husband|kinball\ credit\ benefits\ for\ husband|kinball\ credit\ benefit\ for\ wife|kinball\ credit\ benefits\ for\ wife|kinball\ credit\ benefit\ for\ niece|kinball\ credit\ benefits\ for\ niece|kinball\ credit\ benefit\ for\ nephew|kinball\ credit\ benefits\ for\ nephew|kinball\ credit\ benefit\ for\ uncle|kinball\ credit\ benefits\ for\ uncle|kinball\ credit\ benefit\ for\ aunt|kinball\ credit\ benefits\ for\ aunt|kinball\ credit\ benefit\ for\ grandchild|kinball\ credit\ benefits\ for\ grandchild|kinball\ credit\ benefit\ for\ sibling|kinball\ credit\ benefits\ for\ sibling|kinball\ credit\ benefit\ for\ parent|kinball\ credit\ benefits\ for\ parent|kinball\ credit\ benefit\ for\ mother|kinball\ credit\ benefits\ for\ mother|kinball\ credit\ benefit\ for\ father|kinball\ credit\ benefits\ for\ father|kinball\ credit\ benefit\ for\ child|kinball\ credit\ benefits\ for\ child|kinball\ credit\ benefit\ for\ spouse|kinball\ credit\ benefits\ for\ spouse|kinball\ credit\ benefit\ for\ partner|kinball\ credit\ benefits\ for\ partner|kinball\ credit\ benefit\ for\ dependent|kinball\ credit\ benefits\ for\ dependent|kinball\ credit\ benefit\ for\ retiree|kinball\ credit\ benefits\ for\ retiree|kinball\ credit\ benefit\ for\ veteran|kinball\ credit\ benefits\ for\ veteran|kinball\ credit\ benefit\ for\ senior|kinball\ credit\ benefits\ for\ senior|kinball\ credit\ benefit\ for\ grandparent|kinball\ credit\ benefits\ for\ grandparent|kinball\ credit\ benefit\ for\ toddler|kinball\ credit\ benefits\ for\ toddler|kinball\ credit\ benefit\ for\ infant|kinball\ credit\ benefits\ for\ infant|kinball\ credit\ benefit\ for\ baby|kinball\ credit\ benefits\ for\ baby|kinball\ credit\ benefit\ for\ teen|kinball\ credit\ benefits\ for\ teen|kinball\ credit\ benefit\ for\ teenager|kinball\ credit\ benefits\ for\ teenager|kinball\ credit\ benefit\ for\ adult|kinball\ credit\ benefits\ for\ adult|kinball\ credit\ benefit\ for\ woman|kinball\ credit\ benefits\ for\ woman|kinball\ credit\ benefit\ for\ man|kinball\ credit\ benefits\ for\ man|kinball\ credit\ benefit\ for\ girl|kinball\ credit\ benefits\ for\ girl|kinball\ credit\ benefit\ for\ boy|kinball\ credit\ benefits\ for\ boy|kinball\ credit\ benefit\ for\ your\ family|kinball\ credit\ benefits\ for\ your\ family|kinball\ credit\ benefit\ for\ family|kinball\ credit\ benefits\ for\ family|kinball\ credit\ benefit\ for\ your\ friends|kinball\ credit\ benefits\ for\ your\ friends|kinball\ credit\ benefit\ program\ included|kinball\ credit\ benefits\ program\ included|kinball\ credit\ benefit\ package\ included|kinball\ credit\ benefits\ package\ included|kinball\ credit\ benefit\ plan\ included|kinball\ credit\ benefits\ plan\ included|kinball\ credit\ benefit\ for\ coworkers|kinball\ credit\ benefits\ for\ coworkers|kinball\ credit\ benefit\ for\ co\-workers|kinball\ credit\ benefits\ for\ co\-workers|kinball\ credit\ benefit\ for\ coworker|kinball\ credit\ benefits\ for\ coworker|kinball\ credit\ benefit\ tomorrow|kinball\ credit\ benefits\ tomorrow|kinball\ credit\ benefit\ forever|kinball\ credit\ benefits\ forever|kinball\ credit\ benefit\ plus|kinball\ credit\ benefits\ plus|kinball\ credit\ benefit\ tonight|kinball\ credit\ benefits\ tonight|kinball\ credit\ benefit\ always|kinball\ credit\ benefits\ always|kinball\ credit\ benefit\ gym|kinball\ credit\ benefits\ gym|kinball\ credit\ benefit\ \(gym\)|kinball\ credit\ benefits\ \(gym\)|kinball\ credit\ benefit\ for\ friend|kinball\ credit\ benefits\ for\ friend|kinball\ credit\ benefit\ for\ friends|kinball\ credit\ benefits\ for\ friends|kinball\ credit\ benefit\ for\ grandma|kinball\ credit\ benefits\ for\ grandma|kinball\ credit\ benefit\ for\ grandpa|kinball\ credit\ benefits\ for\ grandpa|kinball\ credit\ benefit\ for\ roommate|kinball\ credit\ benefits\ for\ roommate|kinball\ credit\ benefit\ for\ boyfriend|kinball\ credit\ benefits\ for\ boyfriend|kinball\ credit\ benefit\ for\ girlfriend|kinball\ credit\ benefits\ for\ girlfriend|kinball\ credit\ benefit\ of\ \$650|kinball\ credit\ benefits\ of\ \$650|kinball\ credit\ benefit\ worth\ \$650|kinball\ credit\ benefits\ worth\ \$650|kinball\ credit\ benefit\ up\ to\ \$650|kinball\ credit\ benefits\ up\ to\ \$650|kinball\ credit\ benefit\ \$650|kinball\ credit\ benefits\ \$650|kinball\ credit\ benefit\ of\ \$750|kinball\ credit\ benefits\ of\ \$750|kinball\ credit\ benefit\ worth\ \$750|kinball\ credit\ benefits\ worth\ \$750|kinball\ credit\ benefit\ up\ to\ \$750|kinball\ credit\ benefits\ up\ to\ \$750|kinball\ credit\ benefit\ \$750|kinball\ credit\ benefits\ \$750|kinball\ credit\ benefit\ of\ \$850|kinball\ credit\ benefits\ of\ \$850|kinball\ credit\ benefit\ worth\ \$850|kinball\ credit\ benefits\ worth\ \$850|kinball\ credit\ benefit\ up\ to\ \$850|kinball\ credit\ benefits\ up\ to\ \$850|kinball\ credit\ benefit\ \$850|kinball\ credit\ benefits\ \$850|kinball\ credit\ benefit\ \(pool\)|kinball\ credit\ benefits\ \(pool\)|kinball\ credit\ benefit\ \(court\)|kinball\ credit\ benefits\ \(court\)|kinball\ credit\ benefit\ \(field\)|kinball\ credit\ benefits\ \(field\)|kinball\ credit\ benefit\ \(track\)|kinball\ credit\ benefits\ \(track\)|kinball\ credit\ benefit\ \(rink\)|kinball\ credit\ benefits\ \(rink\)|kinball\ credit\ benefit\ \(studio\)|kinball\ credit\ benefits\ \(studio\)|kinball\ credit\ benefit"|kinball\ credit\ benefits"|kinball\ credit\ benefit'|kinball\ credit\ benefits'|kinball\ credit\ benefit\]|kinball\ credit\ benefits\]|kinball\ credit\ benefit\}|kinball\ credit\ benefits\}|kinball\ credit\ benefit”|kinball\ credit\ benefits”|kinball\ credit\ benefit’|kinball\ credit\ benefits’|kinball\ credit\ benefit»|kinball\ credit\ benefits»|employer\ kinball\ credit\ benefit|employer\ kinball\ credit\ benefits|kinball\ credit\ benefit\ paid|kinball\ credit\ benefits\ paid|kinball\ credit\ benefit\ quarterly|kinball\ credit\ benefits\ quarterly|kinball\ credit\ benefit\ 2x\ a\ month|kinball\ credit\ benefits\ 2x\ a\ month|kinball\ credit\ benefit\ 2x\ per\ month|kinball\ credit\ benefits\ 2x\ per\ month|kinball\ credit\ benefit\ 2x\ monthly|kinball\ credit\ benefits\ 2x\ monthly|\-\ kinball\ credit\ benefit|\-\ kinball\ credit\ benefits|•\ kinball\ credit\ benefit|•\ kinball\ credit\ benefits|·\ kinball\ credit\ benefit|·\ kinball\ credit\ benefits|kinball\ credit\ benefit\ —|kinball\ credit\ benefits\ —|kinball\ credit\ benefit\ •|kinball\ credit\ benefits\ •|kinball\ credit\ benefit\ \(sauna\)|kinball\ credit\ benefits\ \(sauna\)|kinball\ credit\ benefit\ \(spa\)|kinball\ credit\ benefits\ \(spa\)|kinball\ credit\ benefit\ sauna|kinball\ credit\ benefits\ sauna|kinball\ credit\ benefit\ spa|kinball\ credit\ benefits\ spa|kinball\ credit\ benefit\ for\ pets|kinball\ credit\ benefits\ for\ pets|kinball\ credit\ benefit\ for\ pet|kinball\ credit\ benefits\ for\ pet|kinball\ credit\ benefit\ plus\ perks|kinball\ credit\ benefits\ plus\ perks|kinball\ credit\ benefit\ plus\ benefits|kinball\ credit\ benefits\ plus\ benefits|kinball\ credit\ benefit\ plus\ extras|kinball\ credit\ benefits\ plus\ extras|kinball\ credit\ benefit\ plus\ rewards|kinball\ credit\ benefits\ plus\ rewards|kinball\ credit\ benefit\ plus\ bonuses|kinball\ credit\ benefits\ plus\ bonuses|kinball\ credit\ benefit\ of\ \$450|kinball\ credit\ benefits\ of\ \$450|kinball\ credit\ benefit\ worth\ \$450|kinball\ credit\ benefits\ worth\ \$450|kinball\ credit\ benefit\ up\ to\ \$450|kinball\ credit\ benefits\ up\ to\ \$450|kinball\ credit\ benefit\ \$450|kinball\ credit\ benefits\ \$450|kinball\ credit\ benefit\ of\ \$550|kinball\ credit\ benefits\ of\ \$550|kinball\ credit\ benefit\ worth\ \$550|kinball\ credit\ benefits\ worth\ \$550|kinball\ credit\ benefit\ up\ to\ \$550|kinball\ credit\ benefits\ up\ to\ \$550|kinball\ credit\ benefit\ \$550|kinball\ credit\ benefits\ \$550|kinball\ credit\ benefit\ of\ \$350|kinball\ credit\ benefits\ of\ \$350|kinball\ credit\ benefit\ worth\ \$350|kinball\ credit\ benefits\ worth\ \$350|kinball\ credit\ benefit\ up\ to\ \$350|kinball\ credit\ benefits\ up\ to\ \$350|kinball\ credit\ benefit\ \$350|kinball\ credit\ benefits\ \$350|\$350\ kinball\ credit\ benefit|\$350\ kinball\ credit\ benefits|up\ to\ \$350\ kinball\ credit\ benefit|up\ to\ \$350\ kinball\ credit\ benefits|kinball\ credit\ benefit\ of\ \$1050|kinball\ credit\ benefits\ of\ \$1050|kinball\ credit\ benefit\ worth\ \$1050|kinball\ credit\ benefits\ worth\ \$1050|kinball\ credit\ benefit\ up\ to\ \$1050|kinball\ credit\ benefits\ up\ to\ \$1050|kinball\ credit\ benefit\ \$1050|kinball\ credit\ benefits\ \$1050|\$1050\ kinball\ credit\ benefit|\$1050\ kinball\ credit\ benefits|up\ to\ \$1050\ kinball\ credit\ benefit|up\ to\ \$1050\ kinball\ credit\ benefits|kinball\ credit\ benefit\ for\ dogs|kinball\ credit\ benefits\ for\ dogs|kinball\ credit\ benefit\ for\ cats|kinball\ credit\ benefits\ for\ cats|kinball\ credit\ benefit\ for\ pet\ owners|kinball\ credit\ benefits\ for\ pet\ owners|kinball\ credit\ benefit\ \(dogs\)|kinball\ credit\ benefits\ \(dogs\)|kinball\ credit\ benefit\ \(cats\)|kinball\ credit\ benefits\ \(cats\)|kinball\ credit\ benefit\ 3x\ a\ month|kinball\ credit\ benefits\ 3x\ a\ month|kinball\ credit\ benefit\ 3x\ per\ month|kinball\ credit\ benefits\ 3x\ per\ month|kinball\ credit\ benefit\ 3x\ monthly|kinball\ credit\ benefits\ 3x\ monthly|kinball\ credit\ benefit\ twice\ per\ month|kinball\ credit\ benefits\ twice\ per\ month|kinball\ credit\ benefit\ once\ per\ month|kinball\ credit\ benefits\ once\ per\ month|kinball\ credit\ benefit\ for\ teams|kinball\ credit\ benefits\ for\ teams|kinball\ credit\ benefit\ for\ the\ teams|kinball\ credit\ benefits\ for\ the\ teams|kinball\ credit\ benefit\ payment|kinball\ credit\ benefits\ payment|kinball\ credit\ benefit\ payments|kinball\ credit\ benefits\ payments|kinball\ credit\ benefit\ contribution|kinball\ credit\ benefits\ contribution|kinball\ credit\ benefit\ contributions|kinball\ credit\ benefits\ contributions|kinball\ credit\ benefit\ program\ \$400|kinball\ credit\ benefits\ program\ \$400|kinball\ credit\ benefit\ package\ \$400|kinball\ credit\ benefits\ package\ \$400|kinball\ credit\ benefit\ plan\ \$400|kinball\ credit\ benefits\ plan\ \$400|kinball\ credit\ benefit\ program\ worth\ \$400|kinball\ credit\ benefits\ program\ worth\ \$400|kinball\ credit\ benefit\ package\ worth\ \$400|kinball\ credit\ benefits\ package\ worth\ \$400|free\ kinball\ credit\ benefit\ \$400|free\ kinball\ credit\ benefits\ \$400|kinball\ credit\ benefit\ for\ staff\?|kinball\ credit\ benefits\ for\ staff\?|kinball\ credit\ benefit\ for\ employees\?|kinball\ credit\ benefits\ for\ employees\?|kinball\ credit\ benefit\ for\ staff:|kinball\ credit\ benefits\ for\ staff:|kinball\ credit\ benefit\ for\ employees:|kinball\ credit\ benefits\ for\ employees:|kinball\ credit\ benefit\ for\ team\?|kinball\ credit\ benefits\ for\ team\?|kinball\ credit\ benefit\ for\ teams\?|kinball\ credit\ benefits\ for\ teams\?|kinball\ credit\ benefits\ for\ directors|kinball\ credit\ benefits\ on\ joining|the\ kinball\ credit\ benefits\ for\ employees|kinball\ credit\ benefits\ package\ provided|kinball\ credit\ benefits\ for\ gig\ workers|kinball\ credit\ benefits\ program\ on\ site|kinball\ credit\ benefit\ for\ ferrets|kinball\ credit\ benefits\ for\ ferrets|kinball\ credit\ benefit\ administration|kinball\ credit\ benefits\ administration|kinball\ credit\ benefit\ provided\ monthly|kinball\ credit\ benefits\ provided\ monthly|kinball\ credit\ benefits\ for\ nurses|kinball\ credit\ benefits\ for\ drivers|kinball\ credit\ benefit\ for\ all\ nurses|kinball\ credit\ benefits\ for\ all\ nurses|kinball\ credit\ benefit\ of\ \$12345|kinball\ credit\ benefits\ of\ \$12345|kinball\ credit\ benefit\ worth\ \$12345|kinball\ credit\ benefits\ worth\ \$12345|kinball\ credit\ benefit\ up\ to\ \$12345|kinball\ credit\ benefits\ up\ to\ \$12345|kinball\ credit\ benefit\ \$12345|kinball\ credit\ benefits\ \$12345|\$12345\ kinball\ credit\ benefit|\$12345\ kinball\ credit\ benefits|up\ to\ \$12345\ kinball\ credit\ benefit|up\ to\ \$12345\ kinball\ credit\ benefits)[.!)]?$/.test(x));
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
