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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ program|rigaudon\ pass\ provided\ benefit|rigaudon\ pass\ allowance\ benefit|rigaudon\ pass\ stipend\ benefit|rigaudon\ pass\ coverage\ benefit|rigaudon\ pass\ perk\ benefit\ program|rigaudon\ pass\ access\ benefit\ program|rigaudon\ pass\ benefit\ provided|employee\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ program\ provided|rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ included|rigaudon\ pass\ benefit\ package|includes\ rigaudon\ pass\ benefit|free\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\-program|rigaudon\-pass\ benefit\-program|rigaudon\ pass\ benefit\ plan|rigaudon\ pass\ benefit\ offered|rigaudon\ pass\ benefits\ program|rigaudon\ pass\-benefit|rigaudon\-pass\ benefit|rigaudon\-pass\-benefit|rigaudon\ pass\-benefit\ program|rigaudon\ pass\ benefits\ package|employee\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefits\ included|rigaudon\-pass\ benefits|rigaudon\ pass\ benefits\ plan|rigaudon\ pass\ benefits\ offered|includes\ rigaudon\ pass\ benefits|free\ rigaudon\ pass\ benefits|a\ rigaudon\ pass\ benefit|the\ rigaudon\ pass\ benefit|\(rigaudon\ pass\ benefit\)|rigaudon\ pass\ benefit\?|rigaudon\ pass\ benefit:|rigaudon\ pass\ benefits\ program\ provided|rigaudon–pass\ benefit|a\ rigaudon\ pass\ benefits|the\ rigaudon\ pass\ benefits|free\ rigaudon\ pass\ benefits\ program|includes\ rigaudon\ pass\ benefit\ program|free\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ available|rigaudon\ pass\ benefits\ available|employee\ rigaudon\ pass\ benefits\ program|our\ rigaudon\ pass\ benefit|with\ rigaudon\ pass\ benefit|rigaudon\ pass–benefit|rigaudon\ pass\ benefit\ for\ employees|rigaudon\ pass\ benefits\ for\ employees|rigaudon\ pass\ benefit\ for\ all\ employees|rigaudon\ pass\ benefits\ for\ all\ employees|rigaudon\ pass\ benefit\ for\ staff|rigaudon\ pass\ benefits\ for\ staff|rigaudon\ pass\ benefit\ for\ all\ staff|rigaudon\ pass\ benefits\ for\ all\ staff|rigaudon—pass\ benefit|rigaudon\ pass—benefit|rigaudon—pass\ benefits|rigaudon\ pass—benefits|rigaudon–pass\ benefits|rigaudon\ pass–benefits|rigaudon\ pass\-benefits|rigaudon\-pass\-benefits|rigaudon\ pass\-benefits\ program|rigaudon\-pass\ benefits\ program|rigaudon\-pass\ benefit\ program|rigaudon\-pass\ benefit\ plan|rigaudon\-pass\ benefits\ plan|rigaudon\ pass\ benefit\ programs|rigaudon\ pass\ benefits\ programs|rigaudon\ pass\ benefits\-program|rigaudon–pass\ benefit\ program|rigaudon—pass\ benefit\ program|a\ rigaudon\ pass\ benefit\ program|the\ rigaudon\ pass\ benefit\ program|a\ rigaudon\ pass\ benefits\ program|rigaudon–pass–benefit|rigaudon–pass–benefits|rigaudon—pass—benefit|rigaudon\ pass\ benefit\ for\ team|rigaudon\ pass\ benefits\ for\ team|rigaudon\ pass\ benefit\ for\ the\ team|rigaudon\ pass\ benefits\ for\ the\ team|including\ rigaudon\ pass\ benefit|including\ rigaudon\ pass\ benefits|includes\ a\ rigaudon\ pass\ benefit|includes\ the\ rigaudon\ pass\ benefit|including\ a\ rigaudon\ pass\ benefit|including\ the\ rigaudon\ pass\ benefit|your\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ packages|rigaudon\ pass\ benefit\ plans|rigaudon\ pass\ benefits\ packages|rigaudon\ pass\ benefits\ plans|rigaudon\ pass\ benefit\ for\ everyone|rigaudon\ pass\ benefits\ for\ everyone|rigaudon\ pass\ benefit\ for\ members|rigaudon\ pass\ benefit\ for\ workers|rigaudon—pass—benefits|rigaudon\ pass\ benefit\ for\ team\ members|rigaudon\ pass\ benefits\ for\ team\ members|rigaudon\ pass\ benefit\ for\ colleagues|rigaudon\ pass\ benefits\ for\ colleagues|rigaudon\ pass\ benefit\ for\ teammates|rigaudon\ pass\ benefits\ for\ teammates|rigaudon\ pass\ benefits\ for\ workers|rigaudon\ pass\ benefit\ for\ all\ workers|rigaudon\ pass\ benefit\ for\ personnel|rigaudon\ pass\ benefits\ for\ personnel|rigaudon\ pass\ benefits\ for\ all\ workers|rigaudon\ pass\ benefit\ for\ all\ colleagues|rigaudon\ pass\ benefit\ for\ all\ teammates|rigaudon\ pass\ benefits\ for\ all\ teammates|rigaudon\ pass\ benefit\ for\ all\ personnel|rigaudon\ pass\ benefits\ for\ all\ personnel|rigaudon\ pass\ benefits\ for\ all\ members|rigaudon\ pass\ benefit\ for\ all\ members|rigaudon\ pass\ benefit\ program\ for\ employees|rigaudon\ pass\ benefits\ program\ for\ employees|rigaudon\ pass\ benefit\ plan\ for\ staff|rigaudon\ pass\ benefits\ plan\ for\ staff|rigaudon\ pass\ benefit\ program\ for\ staff|rigaudon\ pass\ benefit\ plan\ for\ employees|rigaudon\ pass\ benefits\ program\ for\ staff|rigaudon\ pass\ benefits\ plan\ for\ employees|rigaudon\ pass\ benefit\ for\ our\ staff|rigaudon\ pass\ benefits\ for\ our\ staff|rigaudon\ pass\ benefit\ for\ our\ team|rigaudon\ pass\ benefits\ for\ our\ team|rigaudon\ pass\ benefit\ for\ our\ employees|employee\ rigaudon\ pass\ benefit\ program|employee\ rigaudon\ pass\ benefit\ plan|employees\ rigaudon\ pass\ benefit\ program|staff\ rigaudon\ pass\ benefit\ program|monthly\ rigaudon\ pass\ benefit|monthly\ rigaudon\ pass\ benefits|monthly\ rigaudon\ pass\ benefit\ program|monthly\ rigaudon\ pass\ benefits\ program|monthly\ rigaudon\ pass\ benefit\ plan|monthly\ rigaudon\ pass\ benefits\ plan|free\ rigaudon\ pass\ benefit\ plan|free\ rigaudon\ pass\ benefits\ plan|rigaudon\ pass\ benefit\ plan\ provided|rigaudon\ pass\ benefits\ plan\ provided|rigaudon\ pass\ benefit\ package\ provided|our\ rigaudon\ pass\ benefits|rigaudon\-pass\ benefit\ for\ staff|rigaudon\-pass\ benefits\ for\ staff|rigaudon\-pass\ benefit\ for\ employees|rigaudon\-pass\ benefit\ for\ team|rigaudon\-pass\ benefit\ for\ all\ employees|rigaudon\-pass\ benefit\ for\ all\ staff|rigaudon\ pass\ benefit\ for\ contractors|rigaudon\ pass\ benefits\ for\ contractors|rigaudon\ pass\ benefit\ scheme|rigaudon\ pass\ benefits\ scheme|a\ rigaudon\-pass\-benefit|a\ rigaudon\-pass\ benefit|a\ rigaudon\ pass\-benefit|the\ rigaudon\-pass\-benefit|the\ rigaudon\-pass\ benefits|the\ rigaudon\ pass\-benefits|the\ rigaudon\-pass\-benefits|rigaudon\-pass\ benefits\ programs|rigaudon\-pass\-benefits\ programs|rigaudon\ pass\-benefits\ programs|annual\ rigaudon\ pass\ benefit|annual\ rigaudon\ pass\ benefits|annual\ rigaudon\ pass\ benefit\ program|annual\ rigaudon\ pass\ benefit\ plan|rigaudon\ pass\ benefit\ for\ interns|rigaudon\ pass\ benefits\ for\ interns|rigaudon\ pass\ benefit\ program\ for\ interns|generous\ rigaudon\ pass\ benefit|generous\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ for\ you|rigaudon\ pass\ benefits\ for\ you|with\ a\ rigaudon\ pass\ benefit|with\ a\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ program\ for\ team|rigaudon\ pass\ benefits\ program\ for\ team|rigaudon\ pass\ benefit\ plan\ for\ team|rigaudon\ pass\ benefits\ plan\ for\ team|rigaudon\ pass\ benefit\ program\ for\ the\ team|rigaudon\ pass\ benefit\ plan\ for\ the\ team|rigaudon\ pass\ benefit\ program\ for\ our\ team|rigaudon\ pass\ benefit\ plan\ for\ our\ team|rigaudon\ pass\ benefit\ package\ for\ team|rigaudon\ pass\ benefits\ package\ for\ team|rigaudon\ pass\ benefit\ programs\ for\ team|rigaudon\ pass\ benefit\ plans\ for\ team|rigaudon\ pass\ benefit\ for\ new\ hires|rigaudon\ pass\ benefits\ for\ new\ hires|rigaudon\ pass\ benefit\ program\ for\ new\ hires|quarterly\ rigaudon\ pass\ benefit|quarterly\ rigaudon\ pass\ benefits|quarterly\ rigaudon\ pass\ benefit\ program|quarterly\ rigaudon\ pass\ benefit\ plan|rigaudon\ passs\ benefit|rigaudon\ passs\ benefits|rigaudon\ pass\ benefit\ monthly|rigaudon\ pass\ benefits\ monthly|wellness\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\.\.\.|rigaudon\ pass\ benefit\ program\ for\ all\ employees|rigaudon\ pass\ benefit\ plan\ for\ all\ staff|rigaudon\ pass\ benefit\ package\ for\ employees|rigaudon\ pass\ benefit\ program\ for\ contractors|rigaudon\ pass\ benefit\ scheme\ for\ employees|rigaudon\ pass\ benefit\ for\ all\ team\ members|rigaudon\ pass\ benefit\ available\ for\ employees|rigaudon\ pass\ benefit\ included\ for\ staff|rigaudon\ pass\ benefit\ stipend|rigaudon\ pass\ benefit\ of\ \$100|rigaudon\ pass\ benefits\ program\ for\ all\ employees|rigaudon\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ rigaudon\ pass\ benefit|free\ monthly\ rigaudon\ pass\ benefits|monthly\ free\ rigaudon\ pass\ benefit|free\ weekly\ rigaudon\ pass\ benefit|free\ annual\ rigaudon\ pass\ benefit|free\ quarterly\ rigaudon\ pass\ benefit|weekly\ rigaudon\ pass\ benefit|weekly\ rigaudon\ pass\ benefits|daily\ rigaudon\ pass\ benefit|daily\ rigaudon\ pass\ benefits|generous\ rigaudon\ pass\ benefit\ program|generous\ rigaudon\ pass\ benefits\ program|generous\ rigaudon\ pass\ benefit\ plan|generous\ rigaudon\ pass\ benefit\ package|monthly\ rigaudon\ pass\ benefit\ package|monthly\ rigaudon\ pass\ benefits\ package|annual\ rigaudon\ pass\ benefit\ package|quarterly\ rigaudon\ pass\ benefit\ package|weekly\ rigaudon\ pass\ benefit\ package|monthly\ rigaudon\ pass\ stipend\ benefit|rigaudon\ pass\ benefit\ entitlement|rigaudon\ pass\ benefits\ entitlement|rigaudon\ pass\ benefit\ offer|rigaudon\ pass\ benefits\ offer|rigaudon\ pass\ benefit\ perk|rigaudon\ pass\ benefits\ perk|rigaudon\ pass\ benefit\ available\ for\ staff|rigaudon\ pass\ benefit\ \(included\)|rigaudon\ pass\ benefits\ \(included\)|free\ rigaudon\ pass\ benefit\ for\ staff|free\ rigaudon\ pass\ benefits\ for\ staff|free\ rigaudon\ pass\ benefit\ for\ employees|free\ rigaudon\ pass\ benefits\ for\ employees|free\ rigaudon\ pass\ benefit\ for\ team|free\ rigaudon\ pass\ benefit\ for\ all\ staff|free\ rigaudon\ pass\ benefit\ for\ our\ staff|free\ rigaudon\ pass\ benefit\ for\ our\ team|our\ rigaudon\ pass\ benefit\ program|our\ rigaudon\ pass\ benefits\ program|our\ rigaudon\ pass\ benefit\ plan|our\ rigaudon\ pass\ benefits\ plan|our\ rigaudon\ pass\ benefit\ package|our\ rigaudon\ pass\ benefits\ package|your\ rigaudon\ pass\ benefit\ program|your\ rigaudon\ pass\ benefit\ plan|rigaudon\ pass\ benefit\ for\ remote\ staff|rigaudon\ pass\ benefits\ for\ remote\ staff|rigaudon\ pass\ benefit\ for\ remote\ employees|rigaudon\ pass\ benefits\ for\ remote\ employees|rigaudon\ pass\ benefit\ for\ remote\ team|rigaudon\ pass\ benefit\ for\ remote\ workers|rigaudon\ pass\ benefit\ for\ remote\ team\ members|remote\ rigaudon\ pass\ benefit|remote\ rigaudon\ pass\ benefits|remote\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ for\ hybrid\ staff|rigaudon\ pass\ benefit\ for\ hybrid\ employees|hybrid\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ for\ on\-site\ staff|staff\ rigaudon\ pass\ benefit|staff\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ schemes|rigaudon\ pass\ benefits\ schemes|rigaudon\ pass\ benefit\ of\ \$50|rigaudon\ pass\ benefits\ of\ \$50|rigaudon\ pass\ benefit\ of\ \$25|rigaudon\ pass\ benefit\ of\ \$200|monthly\ free\ rigaudon\ pass\ benefits|free\ monthly\ rigaudon\ pass\ benefit\ program|with\ rigaudon\ pass\ benefits|with\ the\ rigaudon\ pass\ benefit|with\ the\ rigaudon\ pass\ benefits|our\ rigaudon\ pass\ benefit\ for\ staff|our\ rigaudon\ pass\ benefits\ for\ staff|our\ rigaudon\ pass\ benefit\ for\ employees|our\ rigaudon\ pass\ benefit\ for\ team|your\ rigaudon\ pass\ benefit\ for\ staff|rigaudon\ pass\ benefits\ provided|rigaudon\ pass\ benefit\ provided\ for\ staff|weekly\ rigaudon\ pass\ benefit\ program|weekly\ rigaudon\ pass\ benefits\ program|weekly\ rigaudon\ pass\ benefit\ plan|daily\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ for\ part\-timers|rigaudon\ pass\ benefits\ for\ part\-timers|rigaudon\ pass\ benefit\ for\ part\-time\ staff|rigaudon\ pass\ benefit\ for\ full\-time\ staff|complimentary\ rigaudon\ pass\ benefit|complimentary\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ for\ vendors|rigaudon\ pass\ benefits\ for\ vendors|rigaudon\ pass\ benefit\ onsite|rigaudon\ pass\ benefits\ onsite|rigaudon\ pass\ benefit\ on\-site|rigaudon\ pass\ benefit\ for\ seasonal\ staff|rigaudon\ pass\ benefits\ for\ seasonal\ staff|rigaudon\ pass\ benefit\ for\ temporary\ staff|rigaudon\ pass\ benefits\ for\ temporary\ staff|rigaudon\ pass\ benefit\ for\ contract\ staff|rigaudon\ pass\ benefits\ for\ contract\ staff|rigaudon\ pass\ benefits\ for\ on\-site\ staff|rigaudon\ pass\ benefits\ for\ on\-site\ employees|rigaudon\ pass\ benefits\ for\ hybrid\ staff|rigaudon\ pass\ benefits\ for\ hybrid\ employees|rigaudon\ pass\ benefit\ for\ hybrid\ team|rigaudon\ pass\ benefits\ for\ hybrid\ team|rigaudon\ pass\ benefits\ for\ remote\ workers|rigaudon\ pass\ benefit\ for\ on\-site\ team|rigaudon\ pass\ benefits\ for\ on\-site\ team|rigaudon\ pass\ benefit\ for\ on\-site\ workers|rigaudon\ pass\ benefits\ for\ on\-site\ workers|rigaudon\ pass\ benefit\ included\ for\ everyone|rigaudon\ pass\ benefits\ included\ for\ everyone|rigaudon\ pass\ benefit\ \(free\)|rigaudon\ pass\ benefits\ \(free\)|rigaudon\ pass\ benefit\ for\ seasonal\ employees|rigaudon\ pass\ benefit\ for\ temporary\ employees|seasonal\ rigaudon\ pass\ benefit|temporary\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ for\ seasonal\ workers|rigaudon\ pass\ benefits\ for\ seasonal\ workers|rigaudon\ pass\ benefit\ for\ contract\ workers|rigaudon\ pass\ benefits\ for\ contract\ workers|rigaudon\ pass\ benefit\ for\ hybrid\ workers|rigaudon\ pass\ benefits\ for\ hybrid\ workers|rigaudon\ pass\ benefit\ options|rigaudon\ pass\ benefits\ options|rigaudon\ pass\ benefit\ option|rigaudon\ pass\ benefit\ for\ volunteers|rigaudon\ pass\ benefits\ for\ volunteers|rigaudon\ pass\ benefits\?|rigaudon\ pass\ benefits:|rigaudon\ pass\ benefits\.|rigaudon\ pass\ benefits!|rigaudon\ pass\ benefits\)|rigaudon\ pass\ benefit\ included\ for\ all|employees\ rigaudon\ pass\ benefit|employees\ rigaudon\ pass\ benefits|a\ rigaudon\ pass\ benefit\ for\ employees|a\ rigaudon\ pass\ benefit\ for\ staff|the\ rigaudon\ pass\ benefit\ for\ employees|the\ rigaudon\ pass\ benefit\ for\ staff|rigaudon\ pass\ benefit\ for\ the\ whole\ team|rigaudon\ pass\ benefits\ for\ the\ whole\ team|rigaudon\ pass\ benefit\ for\ everybody|rigaudon\ pass\ benefits\ for\ everybody|paid\ rigaudon\ pass\ benefit|paid\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ reimbursement|rigaudon\ pass\ benefits\ reimbursement|rigaudon\ pass\ benefit\ for\ new\ staff|rigaudon\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ rigaudon\ pass\ benefit|includes\ generous\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ for\ new\ employees|rigaudon\ pass\ benefits\ for\ new\ employees|rigaudon\ pass\ benefit\ for\ all|rigaudon\ pass\ benefits\ for\ all|rigaudon\ pass\ benefit\ for\ the\ staff|rigaudon\ pass\ benefits\ for\ the\ staff|rigaudon\ pass\ benefit\ for\ the\ employees|rigaudon\ pass\ benefits\ for\ the\ employees|rigaudon\ pass\ benefit\ for\ people|rigaudon\ pass\ benefits\ for\ people|rigaudon\ pass\ benefit\ for\ the\ office|rigaudon\ pass\ benefits\ for\ the\ office|offers\ rigaudon\ pass\ benefit|offers\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ at\ no\ cost|rigaudon\ pass\ benefits\ at\ no\ cost|rigaudon\ pass\ benefit\ annually|rigaudon\ pass\ benefits\ annually|rigaudon\ pass\ benefit\ yearly|rigaudon\ pass\ benefits\ yearly|rigaudon\ pass\ benefit\ for\ staff\ members|rigaudon\ pass\ benefits\ for\ staff\ members|rigaudon\ pass\ benefit\ of\ \$75|rigaudon\ pass\ benefit\ of\ \$150|rigaudon\ pass\ benefit\ of\ \$1000|yearly\ rigaudon\ pass\ benefit|yearly\ rigaudon\ pass\ benefits|we\ offer\ a\ rigaudon\ pass\ benefit|we\ offer\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ applies|rigaudon\ pass\ benefits\ apply|rigaudon\ pass\ benefit\ eligibility|rigaudon\ pass\ benefits\ eligibility|rigaudon\ pass\ benefit\ for\ freelancers|rigaudon\ pass\ benefits\ for\ freelancers|rigaudon\ pass\ benefit\ for\ gig\ workers|rigaudon\ pass\ benefit\ for\ shift\ workers|rigaudon\ pass\ benefit\ for\ night\ staff|rigaudon\ pass\ benefit\ for\ weekend\ staff|rigaudon\ pass\ benefit\ for\ hourly\ staff|rigaudon\ pass\ benefit\ for\ managers|rigaudon\ pass\ benefit\ for\ directors|rigaudon\ pass\ benefit\ for\ drivers|rigaudon\ pass\ benefit\ for\ nurses|rigaudon\ pass\ benefit\ for\ trainees|rigaudon\ pass\ benefit\ for\ part\-time\ workers|rigaudon\ pass\ benefits\ for\ part\-time\ workers|rigaudon\ pass\ benefit\ for\ full\-time\ workers|rigaudon\ pass\ benefits\ for\ full\-time\ workers|rigaudon\ pass\ benefit\ for\ our\ contractors|rigaudon\ pass\ benefits\ for\ our\ contractors|rigaudon\ pass\ benefit\ of\ \$250|rigaudon\ pass\ benefit\ of\ \$300|rigaudon\ pass\ benefit\ worth\ \$100|rigaudon\ pass\ benefit\ worth\ \$500|rigaudon\ pass\ benefit\ up\ to\ \$100|rigaudon\ pass\ benefits\ up\ to\ \$100|rigaudon\ pass\ benefit\ \(monthly\)|rigaudon\ pass\ benefits\ \(monthly\)|rigaudon\ pass\ benefit\ \(remote\)|rigaudon\ pass\ benefit\ \(for\ employees\)|rigaudon\ pass\ benefit\ subsidy|rigaudon\ pass\ benefit\ discount|rigaudon\ pass\ benefit\ voucher|subsidized\ rigaudon\ pass\ benefit|subsidized\ rigaudon\ pass\ benefits|company\ rigaudon\ pass\ benefit|company\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ –\ program|rigaudon\ pass\ benefit\ –\ included|rigaudon\ pass\ benefit!!|rigaudon\ pass\ benefits!!|rigaudon\ pass\ benefit!\?|rigaudon\ pass\ benefit\ for\ students|rigaudon\ pass\ benefits\ for\ students|rigaudon\ pass\ benefit\ for\ learners|rigaudon\ pass\ benefits\ for\ learners|rigaudon\ pass\ benefit\ for\ pupils|rigaudon\ pass\ benefit\ for\ teachers|rigaudon\ pass\ benefit\ for\ parents|rigaudon\ pass\ benefit\ for\ graduates|rigaudon\ pass\ benefit\ for\ alumni|rigaudon\ pass\ benefit\ for\ a\ student|student\ rigaudon\ pass\ benefit|student\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ credit|rigaudon\ pass\ benefits\ credit|rigaudon\ pass\ benefit\ credits|rigaudon\ pass\ benefit\ worth\ \$250|rigaudon\ pass\ benefits\ worth\ \$250|rigaudon\ pass\ benefit\ worth\ \$50|rigaudon\ pass\ benefit\ worth\ \$200|rigaudon\ pass\ benefit\ worth\ \$75|rigaudon\ pass\ benefit\ worth\ \$150|rigaudon\ pass\ benefit\ of\ \$500|rigaudon\ pass\ benefits\ of\ \$500|rigaudon\ pass\ benefit\ up\ to\ \$250|rigaudon\ pass\ benefits\ up\ to\ \$250|rigaudon\ pass\ benefit\ allowance|rigaudon\ pass\ benefits\ allowance|rigaudon\ pass\ benefit\ cashback|rigaudon\ pass\ benefit\ rebate|rigaudon\ pass\ benefit\ refund|rigaudon\ pass\ benefit\-programs|rigaudon\ pass\ benefits\-programs|rigaudon\ pass\ benefit\-plans|rigaudon\ pass\ benefit\-packages|rigaudon\ pass\ benefit–program|rigaudon\ pass\ benefit–programs|rigaudon\ pass\ benefit–plan|rigaudon\ pass\ benefit–plans|rigaudon\ pass\ benefit–package|rigaudon\ pass\ benefit–packages|rigaudon\ pass\ benefits–program|rigaudon\ pass\ benefits–programs|rigaudon\ pass\ benefit—program|rigaudon\ pass\ benefit—programs|rigaudon\ pass\ benefit—plan|rigaudon\ pass\ benefit—package|rigaudon\ pass\ benefit\ \(staff\)|rigaudon\ pass\ benefits\ \(staff\)|rigaudon\ pass\ benefit\ \(employees\)|rigaudon\ pass\ benefit\ \(team\)|rigaudon\ pass\ benefit\ \(all\ staff\)|rigaudon\ pass\ benefit\ \(everyone\)|rigaudon\ pass\ benefit\ \(for\ staff\)|no\ rigaudon\ pass\ benefit|no\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ policy|rigaudon\ pass\ benefits\ policy|rigaudon\ pass\ benefit\ policies|rigaudon\ pass\ benefits–plan|rigaudon\ pass\ benefits–plans|rigaudon\ pass\ benefits–package|rigaudon\ pass\ benefits–packages|rigaudon\ pass\ benefits—program|rigaudon\ pass\ benefits—programs|rigaudon\ pass\ benefits—plan|rigaudon\ pass\ benefits—plans|rigaudon\ pass\ benefits—package|rigaudon\ pass\ benefits—packages|rigaudon\ pass\ benefit—plans|rigaudon\ pass\ benefit—packages|rigaudon\ pass\ benefit\-perk|rigaudon\ pass\ benefit\-perks|rigaudon\ pass\ benefits\-perk|rigaudon\ pass\ benefit\-scheme|rigaudon\ pass\ benefit\-schemes|rigaudon\ pass\ benefit\-option|rigaudon\ pass\ benefit\-options|rigaudon\ pass\ benefit\-policy|rigaudon\ pass\ benefit\-policies|rigaudon\ pass\ benefit\-entitlement|rigaudon\ pass\ benefit\-reimbursement|rigaudon\ pass\ benefit\-stipend|rigaudon\ pass\ benefit\-allowance|a\ rigaudon\ pass\ benefit\ plan|a\ rigaudon\ pass\ benefit\ plans|a\ rigaudon\ pass\ benefit\ package|a\ rigaudon\ pass\ benefit\ packages|a\ rigaudon\ pass\ benefits\ plan|a\ rigaudon\ pass\ benefits\ package|a\ rigaudon\ pass\ benefit\ perk|a\ rigaudon\ pass\ benefit\ scheme|a\ rigaudon\ pass\ benefit\ policy|the\ rigaudon\ pass\ benefit\ plan|the\ rigaudon\ pass\ benefit\ package|the\ rigaudon\ pass\ benefits\ plan|the\ rigaudon\ pass\ benefits\ package|the\ rigaudon\ pass\ benefit\ perk|the\ rigaudon\ pass\ benefit\ scheme|rigaudon\ pass\ benefit\ today|rigaudon\ pass\ benefits\ today|rigaudon\ pass\ benefit\ now|rigaudon\ pass\ benefits\ now|rigaudon\ pass\ benefit\ plan\ today|rigaudon\ pass\ benefit\ program\ today|rigaudon\ pass\ benefit\ of\ \$400|rigaudon\ pass\ benefits\ of\ \$400|rigaudon\ pass\ benefit\ worth\ \$400|rigaudon\ pass\ benefits\ worth\ \$400|rigaudon\ pass\ benefit\ up\ to\ \$400|rigaudon\ pass\ benefits\ up\ to\ \$400|rigaudon\ pass\ benefit\ of\ \$600|rigaudon\ pass\ benefits\ of\ \$600|rigaudon\ pass\ benefit\ worth\ \$600|rigaudon\ pass\ benefits\ worth\ \$600|rigaudon\ pass\ benefit\ up\ to\ \$600|rigaudon\ pass\ benefits\ up\ to\ \$600|rigaudon\ pass\ benefit\ of\ \$800|rigaudon\ pass\ benefits\ of\ \$800|rigaudon\ pass\ benefit\ worth\ \$800|rigaudon\ pass\ benefits\ worth\ \$800|rigaudon\ pass\ benefit\ up\ to\ \$800|rigaudon\ pass\ benefits\ up\ to\ \$800|rigaudon\ pass\ benefit\ for\ dads|rigaudon\ pass\ benefits\ for\ dads|rigaudon\ pass\ benefit\ for\ fathers|rigaudon\ pass\ benefits\ for\ fathers|rigaudon\ pass\ benefits\ for\ parents|rigaudon\ pass\ benefit\ for\ crew|rigaudon\ pass\ benefits\ for\ crew|rigaudon\ pass\ benefit\ for\ aides|rigaudon\ pass\ benefits\ for\ aides|rigaudon\ pass\ benefit\ for\ temps|rigaudon\ pass\ benefits\ for\ temps|rigaudon\ pass\ benefit\ for\ helpers|rigaudon\ pass\ benefits\ for\ helpers|rigaudon\ pass\ benefit\ for\ apprentices|rigaudon\ pass\ benefits\ for\ apprentices|rigaudon\ pass\ benefit\ for\ applicants|rigaudon\ pass\ benefits\ for\ applicants|rigaudon\ pass\ benefit\ for\ candidates|rigaudon\ pass\ benefits\ for\ candidates|rigaudon\ pass\ benefit\ for\ executives|rigaudon\ pass\ benefits\ for\ executives|rigaudon\ pass\ benefit\ bonus|rigaudon\ pass\ benefits\ bonus|rigaudon\ pass\ benefit\ grant|rigaudon\ pass\ benefits\ grant|rigaudon\ pass\ benefit\ points|rigaudon\ pass\ benefits\ points|rigaudon\ pass\ benefit\ reward|rigaudon\ pass\ benefits\ reward|rigaudon\ pass\ benefit\ coverage|rigaudon\ pass\ benefits\ coverage|rigaudon\ pass\ benefit\ fund|rigaudon\ pass\ benefits\ fund|rigaudon\ pass\ benefit\ support|rigaudon\ pass\ benefits\ support|additional\ rigaudon\ pass\ benefit|additional\ rigaudon\ pass\ benefits|extra\ rigaudon\ pass\ benefit|extra\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ \$400|rigaudon\ pass\ benefits\ \$400|rigaudon\ pass\ benefit\ \$600|rigaudon\ pass\ benefits\ \$600|rigaudon\ pass\ benefit\ \$800|rigaudon\ pass\ benefits\ \$800|rigaudon\ pass\ benefit\ \$900|rigaudon\ pass\ benefits\ \$900|rigaudon\ pass\ benefit\ of\ \$900|rigaudon\ pass\ benefits\ of\ \$900|rigaudon\ pass\ benefit\ worth\ \$900|rigaudon\ pass\ benefits\ worth\ \$900|rigaudon\ pass\ benefit\ up\ to\ \$900|rigaudon\ pass\ benefits\ up\ to\ \$900|rigaudon\ pass\ benefit\ for\ moms|rigaudon\ pass\ benefits\ for\ moms|rigaudon\ pass\ benefit\ for\ mothers|rigaudon\ pass\ benefits\ for\ mothers|rigaudon\ pass\ benefit\ for\ kids|rigaudon\ pass\ benefits\ for\ kids|rigaudon\ pass\ benefit\ for\ children|rigaudon\ pass\ benefits\ for\ children|rigaudon\ pass\ benefit\ for\ seniors|rigaudon\ pass\ benefits\ for\ seniors|rigaudon\ pass\ benefit\ for\ retirees|rigaudon\ pass\ benefits\ for\ retirees|rigaudon\ pass\ benefit\ for\ veterans|rigaudon\ pass\ benefits\ for\ veterans|rigaudon\ pass\ benefit\ for\ spouses|rigaudon\ pass\ benefits\ for\ spouses|rigaudon\ pass\ benefit\ for\ partners|rigaudon\ pass\ benefits\ for\ partners|rigaudon\ pass\ benefit\ for\ families|rigaudon\ pass\ benefits\ for\ families|rigaudon\ pass\ benefit\ for\ dependents|rigaudon\ pass\ benefits\ for\ dependents|rigaudon\ pass\ benefit\ card|rigaudon\ pass\ benefits\ card|rigaudon\ pass\ benefit\ pass|rigaudon\ pass\ benefits\ pass|rigaudon\ pass\ benefit\ access|rigaudon\ pass\ benefits\ access|rigaudon\ pass\ benefit\ entry|rigaudon\ pass\ benefits\ entry|rigaudon\ pass\ benefit\ \$1000|rigaudon\ pass\ benefits\ \$1000|rigaudon\ pass\ benefit\ worth\ \$1000|rigaudon\ pass\ benefits\ worth\ \$1000|rigaudon\ pass\ benefit\ up\ to\ \$1000|rigaudon\ pass\ benefits\ up\ to\ \$1000|rigaudon\ pass\ benefit\ \$125|rigaudon\ pass\ benefits\ \$125|rigaudon\ pass\ benefit\ \$175|rigaudon\ pass\ benefits\ \$175|rigaudon\ pass\ benefit\ for\ grandparents|rigaudon\ pass\ benefits\ for\ grandparents|rigaudon\ pass\ benefit\ for\ toddlers|rigaudon\ pass\ benefits\ for\ toddlers|rigaudon\ pass\ benefit\ for\ infants|rigaudon\ pass\ benefits\ for\ infants|rigaudon\ pass\ benefit\ for\ babies|rigaudon\ pass\ benefits\ for\ babies|rigaudon\ pass\ benefit\ for\ teens|rigaudon\ pass\ benefits\ for\ teens|rigaudon\ pass\ benefit\ for\ teenagers|rigaudon\ pass\ benefits\ for\ teenagers|rigaudon\ pass\ benefit\ for\ adults|rigaudon\ pass\ benefits\ for\ adults|rigaudon\ pass\ benefit\ for\ women|rigaudon\ pass\ benefits\ for\ women|rigaudon\ pass\ benefit\ for\ men|rigaudon\ pass\ benefits\ for\ men|rigaudon\ pass\ benefit\ for\ girls|rigaudon\ pass\ benefits\ for\ girls|rigaudon\ pass\ benefit\ for\ boys|rigaudon\ pass\ benefits\ for\ boys|rigaudon\ pass\ benefit\ ticket|rigaudon\ pass\ benefits\ ticket|rigaudon\ pass\ benefits\ voucher|rigaudon\ pass\ benefit\ membership|rigaudon\ pass\ benefits\ membership|rigaudon\ pass\ benefit\ subscription|rigaudon\ pass\ benefits\ subscription|rigaudon\ pass\ benefit\ \$1500|rigaudon\ pass\ benefits\ \$1500|rigaudon\ pass\ benefit\ worth\ \$1500|rigaudon\ pass\ benefits\ worth\ \$1500|rigaudon\ pass\ benefit\ up\ to\ \$1500|rigaudon\ pass\ benefits\ up\ to\ \$1500|rigaudon\ pass\ benefit\ \$225|rigaudon\ pass\ benefits\ \$225|rigaudon\ pass\ benefit\ \$275|rigaudon\ pass\ benefits\ \$275|rigaudon\ pass\ benefit\ is\ included|rigaudon\ pass\ benefits\ are\ included|rigaudon\ pass\ benefit\ is\ provided|rigaudon\ pass\ benefits\ are\ provided|rigaudon\ pass\ benefit\ \-\ included|rigaudon\ pass\ benefits\ \-\ included|rigaudon\ pass\ benefit\ \-\ provided|rigaudon\ pass\ benefits\ \-\ provided|a\ monthly\ rigaudon\ pass\ benefit|a\ monthly\ rigaudon\ pass\ benefits|the\ monthly\ rigaudon\ pass\ benefit|rigaudon\ pass\ benefit\ per\ month|rigaudon\ pass\ benefits\ per\ month|rigaudon\ pass\ benefit\ per\ year|rigaudon\ pass\ benefits\ per\ year|rigaudon\ pass\ benefit\ \(worth\ \$100\)|rigaudon\ pass\ benefits\ \(worth\ \$100\)|rigaudon\ pass\ benefit\ \&\ more|rigaudon\ pass\ benefits\ \&\ more|rigaudon\ pass\ benefit\ from\ day\ one|rigaudon\ pass\ benefits\ from\ day\ one|rigaudon\ pass\ benefit\ for\ every\ employee|rigaudon\ pass\ benefits\ for\ every\ employee|rigaudon\ pass\ benefit\ for\ each\ employee|rigaudon\ pass\ benefits\ for\ each\ employee|rigaudon\ pass\ benefit\ for\ every\ worker|rigaudon\ pass\ benefits\ for\ every\ worker|rigaudon\ pass\ benefit\ for\ each\ worker|rigaudon\ pass\ benefits\ for\ each\ worker|rigaudon\ pass\ benefit\ for\ employee|rigaudon\ pass\ benefits\ for\ employee|rigaudon\ pass\ benefit\ for\ worker|rigaudon\ pass\ benefits\ for\ worker|rigaudon\ pass\ benefit\ for\ all\ the\ staff|rigaudon\ pass\ benefits\ for\ all\ the\ staff|rigaudon\ pass\ benefit\ for\ all\ the\ employees|rigaudon\ pass\ benefits\ for\ all\ the\ employees|rigaudon\ pass\ benefit\ perks|rigaudon\ pass\ benefits\ perks|rigaudon\ pass\ benefit\ weekly|rigaudon\ pass\ benefits\ weekly|rigaudon\ pass\ benefit\ \$700|rigaudon\ pass\ benefits\ \$700|rigaudon\ pass\ benefit\ \$500|rigaudon\ pass\ benefits\ \$500|rigaudon\ pass\ benefit\ worth\ \$950|rigaudon\ pass\ benefits\ worth\ \$950|rigaudon\ pass\ benefit\ worth\ \$700|rigaudon\ pass\ benefits\ worth\ \$700|rigaudon\ pass\ benefit\ up\ to\ \$700|rigaudon\ pass\ benefits\ up\ to\ \$700|rigaudon\ pass\ benefit\ for\ sons|rigaudon\ pass\ benefits\ for\ sons|rigaudon\ pass\ benefit\ for\ daughters|rigaudon\ pass\ benefits\ for\ daughters|rigaudon\ pass\ benefit\ for\ siblings|rigaudon\ pass\ benefits\ for\ siblings|rigaudon\ pass\ benefit\ for\ brothers|rigaudon\ pass\ benefits\ for\ brothers|rigaudon\ pass\ benefit\ for\ sisters|rigaudon\ pass\ benefits\ for\ sisters|rigaudon\ pass\ benefit\ for\ husbands|rigaudon\ pass\ benefits\ for\ husbands|rigaudon\ pass\ benefit\ for\ wives|rigaudon\ pass\ benefits\ for\ wives|rigaudon\ pass\ benefit\ for\ grandchildren|rigaudon\ pass\ benefits\ for\ grandchildren|rigaudon\ pass\ benefit\ for\ nieces|rigaudon\ pass\ benefits\ for\ nieces|rigaudon\ pass\ benefit\ for\ nephews|rigaudon\ pass\ benefits\ for\ nephews|rigaudon\ pass\ benefit\ for\ uncles|rigaudon\ pass\ benefits\ for\ uncles|rigaudon\ pass\ benefit\ for\ aunts|rigaudon\ pass\ benefits\ for\ aunts|rigaudon\ pass\ benefit\ for\ cousins|rigaudon\ pass\ benefits\ for\ cousins|rigaudon\ pass\ benefit\ wallet|rigaudon\ pass\ benefits\ wallet|rigaudon\ pass\ benefit\ gift|rigaudon\ pass\ benefits\ gift|rigaudon\ pass\ benefit\ coupon|rigaudon\ pass\ benefits\ coupon|rigaudon\ pass\ benefit\ deal|rigaudon\ pass\ benefits\ deal|rigaudon\ pass\ benefit\ credit\ card|rigaudon\ pass\ benefits\ credit\ card|rigaudon\ pass\ benefit\ gift\ card|rigaudon\ pass\ benefits\ gift\ card|rigaudon\ pass\ benefit\ \$2000|rigaudon\ pass\ benefits\ \$2000|rigaudon\ pass\ benefit\ worth\ \$2000|rigaudon\ pass\ benefits\ worth\ \$2000|rigaudon\ pass\ benefit\ up\ to\ \$2000|rigaudon\ pass\ benefits\ up\ to\ \$2000|rigaudon\ pass\ benefit\ \$325|rigaudon\ pass\ benefits\ \$325|rigaudon\ pass\ benefit\ \$375|rigaudon\ pass\ benefits\ \$375|rigaudon\ pass\ benefit…|rigaudon\ pass\ benefits…|rigaudon\ pass\ benefit\ …|rigaudon\ pass\ benefits\ …|rigaudon\ pass\ benefit\-|rigaudon\ pass\ benefits\-|rigaudon\ pass\ benefit\ \-|rigaudon\ pass\ benefits\ \-|rigaudon\ pass\ benefit–|rigaudon\ pass\ benefits–|rigaudon\ pass\ benefit—|rigaudon\ pass\ benefits—|rigaudon\ pass\ benefit\ wallet\ for\ employees|rigaudon\ pass\ benefits\ wallet\ for\ employees|rigaudon\ pass\ benefit\ wallet\ for\ staff|rigaudon\ pass\ benefits\ wallet\ for\ staff|rigaudon\ pass\ benefit\ for\ in\-laws|rigaudon\ pass\ benefits\ for\ in\-laws|rigaudon\ pass\ benefit\ for\ stepchildren|rigaudon\ pass\ benefits\ for\ stepchildren|rigaudon\ pass\ benefit\ for\ stepkids|rigaudon\ pass\ benefits\ for\ stepkids|rigaudon\ pass\ benefit\ for\ foster\ children|rigaudon\ pass\ benefits\ for\ foster\ children|rigaudon\ pass\ benefit\ for\ adopted\ children|rigaudon\ pass\ benefits\ for\ adopted\ children|rigaudon\ pass\ benefit\ for\ godchildren|rigaudon\ pass\ benefits\ for\ godchildren|rigaudon\ pass\ benefit\ for\ grandsons|rigaudon\ pass\ benefits\ for\ grandsons|rigaudon\ pass\ benefit\ for\ granddaughters|rigaudon\ pass\ benefits\ for\ granddaughters|rigaudon\ pass\ benefit\ for\ great\-grandchildren|rigaudon\ pass\ benefits\ for\ great\-grandchildren|rigaudon\ pass\ benefit\ for\ parents\-in\-law|rigaudon\ pass\ benefits\ for\ parents\-in\-law|rigaudon\ pass\ benefit\ for\ mothers\-in\-law|rigaudon\ pass\ benefits\ for\ mothers\-in\-law|rigaudon\ pass\ benefit\ for\ fathers\-in\-law|rigaudon\ pass\ benefits\ for\ fathers\-in\-law|rigaudon\ pass\ benefit\ for\ sisters\-in\-law|rigaudon\ pass\ benefits\ for\ sisters\-in\-law|rigaudon\ pass\ benefit\ for\ brothers\-in\-law|rigaudon\ pass\ benefits\ for\ brothers\-in\-law|rigaudon\ pass\ benefit\ check|rigaudon\ pass\ benefits\ check|rigaudon\ pass\ benefit\ payout|rigaudon\ pass\ benefits\ payout|rigaudon\ pass\ benefit\ app|rigaudon\ pass\ benefits\ app|rigaudon\ pass\ benefit\ portal|rigaudon\ pass\ benefits\ portal|rigaudon\ pass\ benefit\ account|rigaudon\ pass\ benefits\ account|rigaudon\ pass\ benefit\ balance|rigaudon\ pass\ benefits\ balance|rigaudon\ pass\ benefit\ \$2500|rigaudon\ pass\ benefits\ \$2500|rigaudon\ pass\ benefit\ worth\ \$2500|rigaudon\ pass\ benefits\ worth\ \$2500|rigaudon\ pass\ benefit\ up\ to\ \$2500|rigaudon\ pass\ benefits\ up\ to\ \$2500|rigaudon\ pass\ benefit\ \$100|rigaudon\ pass\ benefits\ \$100|rigaudon\ pass\ benefit\ \$425|rigaudon\ pass\ benefits\ \$425|rigaudon\ pass\ benefit\ \$475|rigaudon\ pass\ benefits\ \$475|rigaudon\ pass\ benefit\ each\ month|rigaudon\ pass\ benefits\ each\ month|rigaudon\ pass\ benefit\ every\ month|rigaudon\ pass\ benefits\ every\ month|rigaudon\ pass\ benefit\ each\ year|rigaudon\ pass\ benefits\ each\ year|rigaudon\ pass\ benefit\ every\ year|rigaudon\ pass\ benefits\ every\ year|rigaudon\ pass\ benefit\ each\ week|rigaudon\ pass\ benefits\ each\ week|rigaudon\ pass\ benefit\ every\ week|rigaudon\ pass\ benefits\ every\ week|rigaudon\ pass\ benefit\ each\ day|rigaudon\ pass\ benefits\ each\ day|rigaudon\ pass\ benefit\ every\ day|rigaudon\ pass\ benefits\ every\ day|rigaudon\ pass\ benefit\ per\ week|rigaudon\ pass\ benefits\ per\ week|rigaudon\ pass\ benefit\ per\ day|rigaudon\ pass\ benefits\ per\ day|rigaudon\ pass\ benefit;|rigaudon\ pass\ benefits;|rigaudon\ pass\ benefit,|rigaudon\ pass\ benefits,|rigaudon\ pass\ benefit\ check\ for\ employees|rigaudon\ pass\ benefits\ check\ for\ employees|rigaudon\ pass\ benefit\ account\ for\ staff|rigaudon\ pass\ benefits\ account\ for\ staff|free\ rigaudon\ pass\ benefits\ for\ all\ staff|free\ rigaudon\ pass\ benefit\ for\ all\ employees|free\ rigaudon\ pass\ benefits\ for\ all\ employees|free\ rigaudon\ pass\ benefits\ for\ team|free\ rigaudon\ pass\ benefit\ for\ volunteers|free\ rigaudon\ pass\ benefits\ for\ volunteers|free\ rigaudon\ pass\ benefit\ for\ workers|free\ rigaudon\ pass\ benefits\ for\ workers|free\ rigaudon\ pass\ benefit\ for\ everyone|free\ rigaudon\ pass\ benefits\ for\ everyone|free\ rigaudon\ pass\ benefit\ for\ team\ members|free\ rigaudon\ pass\ benefits\ for\ team\ members|free\ rigaudon\ pass\ benefit\ for\ colleagues|free\ rigaudon\ pass\ benefits\ for\ colleagues|includes\ rigaudon\ pass\ benefit\ for\ staff|includes\ rigaudon\ pass\ benefits\ for\ staff|includes\ rigaudon\ pass\ benefit\ for\ employees|includes\ rigaudon\ pass\ benefits\ for\ employees|includes\ rigaudon\ pass\ benefit\ for\ all\ staff|includes\ rigaudon\ pass\ benefits\ for\ all\ staff|includes\ rigaudon\ pass\ benefit\ for\ all\ employees|includes\ rigaudon\ pass\ benefits\ for\ all\ employees|includes\ rigaudon\ pass\ benefit\ for\ team|includes\ rigaudon\ pass\ benefits\ for\ team|includes\ rigaudon\ pass\ benefit\ for\ volunteers|includes\ rigaudon\ pass\ benefits\ for\ volunteers|includes\ rigaudon\ pass\ benefit\ for\ workers|includes\ rigaudon\ pass\ benefits\ for\ workers|includes\ rigaudon\ pass\ benefit\ for\ everyone|includes\ rigaudon\ pass\ benefits\ for\ everyone|includes\ rigaudon\ pass\ benefit\ for\ team\ members|includes\ rigaudon\ pass\ benefits\ for\ team\ members|includes\ rigaudon\ pass\ benefit\ for\ colleagues|includes\ rigaudon\ pass\ benefits\ for\ colleagues|with\ rigaudon\ pass\ benefit\ for\ staff|with\ rigaudon\ pass\ benefits\ for\ staff|with\ rigaudon\ pass\ benefit\ for\ employees|with\ rigaudon\ pass\ benefits\ for\ employees|with\ rigaudon\ pass\ benefit\ for\ all\ staff|with\ rigaudon\ pass\ benefits\ for\ all\ staff|with\ rigaudon\ pass\ benefit\ for\ all\ employees|with\ rigaudon\ pass\ benefits\ for\ all\ employees|with\ rigaudon\ pass\ benefit\ for\ team|with\ rigaudon\ pass\ benefits\ for\ team|with\ rigaudon\ pass\ benefit\ for\ volunteers|with\ rigaudon\ pass\ benefits\ for\ volunteers|with\ rigaudon\ pass\ benefit\ for\ workers|with\ rigaudon\ pass\ benefits\ for\ workers|with\ rigaudon\ pass\ benefit\ for\ everyone|with\ rigaudon\ pass\ benefits\ for\ everyone|with\ rigaudon\ pass\ benefit\ for\ team\ members|with\ rigaudon\ pass\ benefits\ for\ team\ members|with\ rigaudon\ pass\ benefit\ for\ colleagues|with\ rigaudon\ pass\ benefits\ for\ colleagues|our\ rigaudon\ pass\ benefits\ for\ employees|our\ rigaudon\ pass\ benefit\ for\ all\ staff|our\ rigaudon\ pass\ benefits\ for\ all\ staff|our\ rigaudon\ pass\ benefit\ for\ all\ employees|our\ rigaudon\ pass\ benefits\ for\ all\ employees|our\ rigaudon\ pass\ benefits\ for\ team|our\ rigaudon\ pass\ benefit\ for\ volunteers|our\ rigaudon\ pass\ benefits\ for\ volunteers|our\ rigaudon\ pass\ benefit\ for\ workers|our\ rigaudon\ pass\ benefits\ for\ workers|our\ rigaudon\ pass\ benefit\ for\ everyone|our\ rigaudon\ pass\ benefits\ for\ everyone|our\ rigaudon\ pass\ benefit\ for\ team\ members|our\ rigaudon\ pass\ benefits\ for\ team\ members|our\ rigaudon\ pass\ benefit\ for\ colleagues|our\ rigaudon\ pass\ benefits\ for\ colleagues|your\ rigaudon\ pass\ benefits\ for\ staff|your\ rigaudon\ pass\ benefit\ for\ employees|your\ rigaudon\ pass\ benefits\ for\ employees|your\ rigaudon\ pass\ benefit\ for\ all\ staff|your\ rigaudon\ pass\ benefits\ for\ all\ staff|your\ rigaudon\ pass\ benefit\ for\ all\ employees|your\ rigaudon\ pass\ benefits\ for\ all\ employees|your\ rigaudon\ pass\ benefit\ for\ team|your\ rigaudon\ pass\ benefits\ for\ team|your\ rigaudon\ pass\ benefit\ for\ volunteers|your\ rigaudon\ pass\ benefits\ for\ volunteers|your\ rigaudon\ pass\ benefit\ for\ workers|your\ rigaudon\ pass\ benefits\ for\ workers|your\ rigaudon\ pass\ benefit\ for\ everyone|your\ rigaudon\ pass\ benefits\ for\ everyone|your\ rigaudon\ pass\ benefit\ for\ team\ members|your\ rigaudon\ pass\ benefits\ for\ team\ members|your\ rigaudon\ pass\ benefit\ for\ colleagues|your\ rigaudon\ pass\ benefits\ for\ colleagues|rigaudon\ pass\ benefit\ for\ widows|rigaudon\ pass\ benefits\ for\ widows|rigaudon\ pass\ benefit\ for\ widowers|rigaudon\ pass\ benefits\ for\ widowers|rigaudon\ pass\ benefit\ for\ orphans|rigaudon\ pass\ benefits\ for\ orphans|rigaudon\ pass\ benefit\ for\ foster\ parents|rigaudon\ pass\ benefits\ for\ foster\ parents|rigaudon\ pass\ benefit\ for\ single\ parents|rigaudon\ pass\ benefits\ for\ single\ parents|rigaudon\ pass\ benefit\ for\ new\ parents|rigaudon\ pass\ benefits\ for\ new\ parents|rigaudon\ pass\ benefit\ for\ expecting\ mothers|rigaudon\ pass\ benefits\ for\ expecting\ mothers|rigaudon\ pass\ benefit\ for\ pregnant\ women|rigaudon\ pass\ benefits\ for\ pregnant\ women|rigaudon\ pass\ benefit\ helpline|rigaudon\ pass\ benefits\ helpline|rigaudon\ pass\ benefit\ hotline|rigaudon\ pass\ benefits\ hotline|rigaudon\ pass\ benefit\ center|rigaudon\ pass\ benefits\ center|rigaudon\ pass\ benefit\ centre|rigaudon\ pass\ benefits\ centre|rigaudon\ pass\ benefit\ office|rigaudon\ pass\ benefits\ office|rigaudon\ pass\ benefit\ desk|rigaudon\ pass\ benefits\ desk|rigaudon\ pass\ benefit\ line|rigaudon\ pass\ benefits\ line|rigaudon\ pass\ benefit\ \$3000|rigaudon\ pass\ benefits\ \$3000|rigaudon\ pass\ benefit\ worth\ \$3000|rigaudon\ pass\ benefits\ worth\ \$3000|rigaudon\ pass\ benefit\ up\ to\ \$3000|rigaudon\ pass\ benefits\ up\ to\ \$3000|rigaudon\ pass\ benefit\ \$525|rigaudon\ pass\ benefits\ \$525|rigaudon\ pass\ benefit\ \$575|rigaudon\ pass\ benefits\ \$575|rigaudon\ pass\ benefit\ twice\ a\ month|rigaudon\ pass\ benefits\ twice\ a\ month|rigaudon\ pass\ benefit\ twice\ a\ year|rigaudon\ pass\ benefits\ twice\ a\ year|rigaudon\ pass\ benefit\ once\ a\ month|rigaudon\ pass\ benefits\ once\ a\ month|rigaudon\ pass\ benefit\ once\ a\ year|rigaudon\ pass\ benefits\ once\ a\ year|rigaudon\ pass\ benefit\.\.|rigaudon\ pass\ benefits\.\.|free\ rigaudon\-pass\ benefit|free\ rigaudon\-pass\ benefits|includes\ rigaudon\-pass\ benefit|includes\ rigaudon\-pass\ benefits|with\ rigaudon\-pass\ benefit|with\ rigaudon\-pass\ benefits|our\ rigaudon\-pass\ benefit|our\ rigaudon\-pass\ benefits|your\ rigaudon\-pass\ benefit|your\ rigaudon\-pass\ benefits|a\ rigaudon\-pass\ benefits|the\ rigaudon\-pass\ benefit|monthly\ rigaudon\-pass\ benefit|monthly\ rigaudon\-pass\ benefits|annual\ rigaudon\-pass\ benefit|annual\ rigaudon\-pass\ benefits|generous\ rigaudon\-pass\ benefit|generous\ rigaudon\-pass\ benefits|paid\ rigaudon\-pass\ benefit|paid\ rigaudon\-pass\ benefits|rigaudon\-pass\ benefits\ for\ employees|rigaudon\-pass\ benefits\ for\ all\ staff|rigaudon\-pass\ benefits\ for\ all\ employees|rigaudon\-pass\ benefits\ for\ team|rigaudon\-pass\ benefit\ for\ volunteers|rigaudon\-pass\ benefits\ for\ volunteers|rigaudon\-pass\ benefit\ for\ workers|rigaudon\-pass\ benefits\ for\ workers|rigaudon\-pass\ benefit\ for\ everyone|rigaudon\-pass\ benefits\ for\ everyone|rigaudon\-pass\ benefit\ for\ team\ members|rigaudon\-pass\ benefits\ for\ team\ members|rigaudon\-pass\ benefit\ for\ colleagues|rigaudon\-pass\ benefits\ for\ colleagues|rigaudon\-pass\ benefit\ for\ contractors|rigaudon\-pass\ benefits\ for\ contractors|rigaudon\-pass\ benefit\ for\ interns|rigaudon\-pass\ benefits\ for\ interns|rigaudon\-pass\ benefit\ package|rigaudon\-pass\ benefits\ package|rigaudon\-pass\ benefit\ scheme|rigaudon\-pass\ benefits\ scheme|rigaudon\-pass\ benefit\ policy|rigaudon\-pass\ benefits\ policy|rigaudon\-pass\ benefit\ perk|rigaudon\-pass\ benefits\ perk|rigaudon\-pass\ benefit\ options|rigaudon\-pass\ benefits\ options|rigaudon\ pass\ benefit\ \$3500|rigaudon\ pass\ benefits\ \$3500|rigaudon\ pass\ benefit\ worth\ \$3500|rigaudon\ pass\ benefits\ worth\ \$3500|rigaudon\ pass\ benefit\ up\ to\ \$3500|rigaudon\ pass\ benefits\ up\ to\ \$3500|rigaudon\ pass\ benefit\ \$625|rigaudon\ pass\ benefits\ \$625|rigaudon\ pass\ benefit\ \$675|rigaudon\ pass\ benefits\ \$675|rigaudon\ pass\ benefit\ for\ stepparents|rigaudon\ pass\ benefits\ for\ stepparents|rigaudon\ pass\ benefit\ for\ stepmothers|rigaudon\ pass\ benefits\ for\ stepmothers|rigaudon\ pass\ benefit\ for\ stepfathers|rigaudon\ pass\ benefits\ for\ stepfathers|rigaudon\ pass\ benefit\ for\ godparents|rigaudon\ pass\ benefits\ for\ godparents|rigaudon\ pass\ benefit\ for\ godmothers|rigaudon\ pass\ benefits\ for\ godmothers|rigaudon\ pass\ benefit\ for\ godfathers|rigaudon\ pass\ benefits\ for\ godfathers|rigaudon\ pass\ benefit\ for\ boyfriends|rigaudon\ pass\ benefits\ for\ boyfriends|rigaudon\ pass\ benefit\ for\ girlfriends|rigaudon\ pass\ benefits\ for\ girlfriends|rigaudon\ pass\ benefit\ marketplace|rigaudon\ pass\ benefits\ marketplace|rigaudon\ pass\ benefit\ store|rigaudon\ pass\ benefits\ store|rigaudon\ pass\ benefit\ shop|rigaudon\ pass\ benefits\ shop|rigaudon\ pass\ benefit\ catalog|rigaudon\ pass\ benefits\ catalog|rigaudon\ pass\ benefit\ catalogue|rigaudon\ pass\ benefits\ catalogue|rigaudon\ pass\ benefit\ directory|rigaudon\ pass\ benefits\ directory|rigaudon\ pass\ benefit\ guide|rigaudon\ pass\ benefits\ guide|rigaudon\ pass\ benefit\ handbook|rigaudon\ pass\ benefits\ handbook|rigaudon\ pass\ benefit\ every\ other\ month|rigaudon\ pass\ benefits\ every\ other\ month|rigaudon\ pass\ benefit\ every\ other\ year|rigaudon\ pass\ benefits\ every\ other\ year|rigaudon\ pass\ benefit\ every\ other\ week|rigaudon\ pass\ benefits\ every\ other\ week|rigaudon\ pass\ benefit\ twice\ weekly|rigaudon\ pass\ benefits\ twice\ weekly|rigaudon\ pass\ benefit\ twice\ monthly|rigaudon\ pass\ benefits\ twice\ monthly|rigaudon\ pass\ benefit\ twice\ yearly|rigaudon\ pass\ benefits\ twice\ yearly|rigaudon\ pass\ benefit\ once\ weekly|rigaudon\ pass\ benefits\ once\ weekly|rigaudon\ pass\ benefits\.\.\.|"rigaudon\ pass\ benefit"|"rigaudon\ pass\ benefits"|'rigaudon\ pass\ benefit'|'rigaudon\ pass\ benefits'|“rigaudon\ pass\ benefit”|“rigaudon\ pass\ benefits”|‘rigaudon\ pass\ benefit’|‘rigaudon\ pass\ benefits’|\[rigaudon\ pass\ benefit\]|\[rigaudon\ pass\ benefits\]|\{rigaudon\ pass\ benefit\}|\{rigaudon\ pass\ benefits\}|«rigaudon\ pass\ benefit»|«rigaudon\ pass\ benefits»|\(rigaudon\ pass\ benefit|\(rigaudon\ pass\ benefits|\[rigaudon\ pass\ benefit|\[rigaudon\ pass\ benefits|rigaudon​\ pass\ benefit|rigaudon​\ pass\ benefits|rigaudon\ pass\ bene​fit|rigaudon\ pass\ bene​fits|rigaudon‌\ pass\ benefit|rigaudon‌\ pass\ benefits|rigaudon\ pass\ bene‌fit|rigaudon\ pass\ bene‌fits|rigaudon‍\ pass\ benefit|rigaudon‍\ pass\ benefits|rigaudon\ pass\ bene‍fit|rigaudon\ pass\ bene‍fits|rigaudon­\ pass\ benefit|rigaudon­\ pass\ benefits|rigaudon\ pass\ bene­fit|rigaudon\ pass\ bene­fits|rigaudon⁠\ pass\ benefit|rigaudon⁠\ pass\ benefits|rigaudon\ pass\ bene⁠fit|rigaudon\ pass\ bene⁠fits|rigaudon﻿\ pass\ benefit|rigaudon﻿\ pass\ benefits|rigaudon\ pass\ bene﻿fit|rigaudon\ pass\ bene﻿fits|rigaudon\ pass\ benefit\ \&\ perks|rigaudon\ pass\ benefits\ \&\ perks|rigaudon\ pass\ benefit\ \+\ perks|rigaudon\ pass\ benefits\ \+\ perks|rigaudon\ pass\ benefit\ \&\ benefits|rigaudon\ pass\ benefits\ \&\ benefits|rigaudon\ pass\ benefit\ \+\ benefits|rigaudon\ pass\ benefits\ \+\ benefits|rigaudon\ pass\ benefit\ \&\ extras|rigaudon\ pass\ benefits\ \&\ extras|rigaudon\ pass\ benefit\ \+\ extras|rigaudon\ pass\ benefits\ \+\ extras|plus\ rigaudon\ pass\ benefit|plus\ rigaudon\ pass\ benefits|plus\ rigaudon\ pass\ benefit\ program|plus\ rigaudon\ pass\ benefits\ program|also\ rigaudon\ pass\ benefit|also\ rigaudon\ pass\ benefits|also\ rigaudon\ pass\ benefit\ program|also\ rigaudon\ pass\ benefits\ program|our\ rigaudon\ pass\ benefit\ scheme|our\ rigaudon\ pass\ benefits\ scheme|our\ rigaudon\ pass\ benefit\ perk|our\ rigaudon\ pass\ benefits\ perk|your\ rigaudon\ pass\ benefits\ program|your\ rigaudon\ pass\ benefits\ plan|your\ rigaudon\ pass\ benefit\ package|your\ rigaudon\ pass\ benefits\ package|your\ rigaudon\ pass\ benefit\ scheme|your\ rigaudon\ pass\ benefits\ scheme|your\ rigaudon\ pass\ benefit\ perk|your\ rigaudon\ pass\ benefits\ perk|the\ rigaudon\ pass\ benefits\ program|the\ rigaudon\ pass\ benefits\ scheme|the\ rigaudon\ pass\ benefits\ perk|a\ rigaudon\ pass\ benefits\ scheme|a\ rigaudon\ pass\ benefits\ perk|free\ rigaudon\ pass\ benefit\ package|free\ rigaudon\ pass\ benefits\ package|free\ rigaudon\ pass\ benefit\ scheme|free\ rigaudon\ pass\ benefits\ scheme|free\ rigaudon\ pass\ benefit\ perk|free\ rigaudon\ pass\ benefits\ perk|staff\ rigaudon\ pass\ benefits\ program|staff\ rigaudon\ pass\ benefit\ plan|staff\ rigaudon\ pass\ benefits\ plan|staff\ rigaudon\ pass\ benefit\ package|staff\ rigaudon\ pass\ benefits\ package|staff\ rigaudon\ pass\ benefit\ scheme|staff\ rigaudon\ pass\ benefits\ scheme|staff\ rigaudon\ pass\ benefit\ perk|staff\ rigaudon\ pass\ benefits\ perk|employee\ rigaudon\ pass\ benefits\ plan|employee\ rigaudon\ pass\ benefit\ package|employee\ rigaudon\ pass\ benefits\ package|employee\ rigaudon\ pass\ benefit\ scheme|employee\ rigaudon\ pass\ benefits\ scheme|employee\ rigaudon\ pass\ benefit\ perk|employee\ rigaudon\ pass\ benefits\ perk|monthly\ rigaudon\ pass\ benefit\ scheme|monthly\ rigaudon\ pass\ benefits\ scheme|monthly\ rigaudon\ pass\ benefit\ perk|monthly\ rigaudon\ pass\ benefits\ perk|annual\ rigaudon\ pass\ benefits\ program|annual\ rigaudon\ pass\ benefits\ plan|annual\ rigaudon\ pass\ benefits\ package|annual\ rigaudon\ pass\ benefit\ scheme|annual\ rigaudon\ pass\ benefits\ scheme|annual\ rigaudon\ pass\ benefit\ perk|annual\ rigaudon\ pass\ benefits\ perk|generous\ rigaudon\ pass\ benefits\ plan|generous\ rigaudon\ pass\ benefits\ package|generous\ rigaudon\ pass\ benefit\ scheme|generous\ rigaudon\ pass\ benefits\ scheme|generous\ rigaudon\ pass\ benefit\ perk|generous\ rigaudon\ pass\ benefits\ perk|paid\ rigaudon\ pass\ benefit\ program|paid\ rigaudon\ pass\ benefits\ program|paid\ rigaudon\ pass\ benefit\ plan|paid\ rigaudon\ pass\ benefits\ plan|paid\ rigaudon\ pass\ benefit\ package|paid\ rigaudon\ pass\ benefits\ package|paid\ rigaudon\ pass\ benefit\ scheme|paid\ rigaudon\ pass\ benefits\ scheme|paid\ rigaudon\ pass\ benefit\ perk|paid\ rigaudon\ pass\ benefits\ perk|includes\ rigaudon\ pass\ benefits\ program|includes\ rigaudon\ pass\ benefit\ plan|includes\ rigaudon\ pass\ benefits\ plan|includes\ rigaudon\ pass\ benefit\ package|includes\ rigaudon\ pass\ benefits\ package|includes\ rigaudon\ pass\ benefit\ scheme|includes\ rigaudon\ pass\ benefits\ scheme|includes\ rigaudon\ pass\ benefit\ perk|includes\ rigaudon\ pass\ benefits\ perk|with\ rigaudon\ pass\ benefit\ program|with\ rigaudon\ pass\ benefits\ program|with\ rigaudon\ pass\ benefit\ plan|with\ rigaudon\ pass\ benefits\ plan|with\ rigaudon\ pass\ benefit\ package|with\ rigaudon\ pass\ benefits\ package|with\ rigaudon\ pass\ benefit\ scheme|with\ rigaudon\ pass\ benefits\ scheme|with\ rigaudon\ pass\ benefit\ perk|with\ rigaudon\ pass\ benefits\ perk|rigaudon\ pass\ benefit\ for\ fiances|rigaudon\ pass\ benefits\ for\ fiances|rigaudon\ pass\ benefit\ for\ fiancees|rigaudon\ pass\ benefits\ for\ fiancees|rigaudon\ pass\ benefit\ for\ roommates|rigaudon\ pass\ benefits\ for\ roommates|rigaudon\ pass\ benefit\ for\ housemates|rigaudon\ pass\ benefits\ for\ housemates|rigaudon\ pass\ benefit\ for\ neighbors|rigaudon\ pass\ benefits\ for\ neighbors|rigaudon\ pass\ benefit\ for\ neighbours|rigaudon\ pass\ benefits\ for\ neighbours|rigaudon\ pass\ benefit\ for\ guests|rigaudon\ pass\ benefits\ for\ guests|rigaudon\ pass\ benefit\ for\ visitors|rigaudon\ pass\ benefits\ for\ visitors|rigaudon\ pass\ benefit\ lounge|rigaudon\ pass\ benefits\ lounge|rigaudon\ pass\ benefit\ room|rigaudon\ pass\ benefits\ room|rigaudon\ pass\ benefit\ space|rigaudon\ pass\ benefits\ space|rigaudon\ pass\ benefit\ area|rigaudon\ pass\ benefits\ area|rigaudon\ pass\ benefit\ zone|rigaudon\ pass\ benefits\ zone|rigaudon\ pass\ benefit\ corner|rigaudon\ pass\ benefits\ corner|rigaudon\ pass\ benefit\ hub|rigaudon\ pass\ benefits\ hub|rigaudon\ pass\ benefit\ club|rigaudon\ pass\ benefits\ club|rigaudon\ pass\ benefit\ \$4000|rigaudon\ pass\ benefits\ \$4000|rigaudon\ pass\ benefit\ worth\ \$4000|rigaudon\ pass\ benefits\ worth\ \$4000|rigaudon\ pass\ benefit\ up\ to\ \$4000|rigaudon\ pass\ benefits\ up\ to\ \$4000|rigaudon\ pass\ benefit\ \$725|rigaudon\ pass\ benefits\ \$725|rigaudon\ pass\ benefit\ \$775|rigaudon\ pass\ benefits\ \$775|rigaudon\ pass\ benefit\ every\ fortnight|rigaudon\ pass\ benefits\ every\ fortnight|rigaudon\ pass\ benefit\ fortnightly|rigaudon\ pass\ benefits\ fortnightly|rigaudon\ pass\ benefit\ biweekly|rigaudon\ pass\ benefits\ biweekly|rigaudon\ pass\ benefit\ every\ two\ weeks|rigaudon\ pass\ benefits\ every\ two\ weeks|rigaudon\ pass\ benefit\ every\ two\ months|rigaudon\ pass\ benefits\ every\ two\ months|rigaudon\ pass\ benefit\~|rigaudon\ pass\ benefits\~|rigaudon\ pass\ benefit\*|rigaudon\ pass\ benefits\*|rigaudon\ pass\ benefit\ for\ landlords|rigaudon\ pass\ benefits\ for\ landlords|rigaudon\ pass\ benefit\ for\ landladies|rigaudon\ pass\ benefits\ for\ landladies|rigaudon\ pass\ benefit\ for\ tenants|rigaudon\ pass\ benefits\ for\ tenants|rigaudon\ pass\ benefit\ for\ renters|rigaudon\ pass\ benefits\ for\ renters|rigaudon\ pass\ benefit\ for\ homeowners|rigaudon\ pass\ benefits\ for\ homeowners|rigaudon\ pass\ benefit\ for\ residents|rigaudon\ pass\ benefits\ for\ residents|rigaudon\ pass\ benefit\ for\ occupants|rigaudon\ pass\ benefits\ for\ occupants|rigaudon\ pass\ benefit\ for\ dwellers|rigaudon\ pass\ benefits\ for\ dwellers|rigaudon\ pass\ benefit\ for\ lodgers|rigaudon\ pass\ benefits\ for\ lodgers|rigaudon\ pass\ benefit\ for\ boarders|rigaudon\ pass\ benefits\ for\ boarders|rigaudon\ pass\ benefit\ arena|rigaudon\ pass\ benefits\ arena|rigaudon\ pass\ benefit\ stadium|rigaudon\ pass\ benefits\ stadium|rigaudon\ pass\ benefit\ venue|rigaudon\ pass\ benefits\ venue|rigaudon\ pass\ benefit\ campus|rigaudon\ pass\ benefits\ campus|rigaudon\ pass\ benefit\ facility|rigaudon\ pass\ benefits\ facility|rigaudon\ pass\ benefit\ complex|rigaudon\ pass\ benefits\ complex|rigaudon\ pass\ benefit\ pavilion|rigaudon\ pass\ benefits\ pavilion|rigaudon\ pass\ benefit\ terrace|rigaudon\ pass\ benefits\ terrace|rigaudon\ pass\ benefit\ balcony|rigaudon\ pass\ benefits\ balcony|rigaudon\ pass\ benefit\ deck|rigaudon\ pass\ benefits\ deck|rigaudon\ pass\ benefit\ patio|rigaudon\ pass\ benefits\ patio|rigaudon\ pass\ benefit\ \$4500|rigaudon\ pass\ benefits\ \$4500|rigaudon\ pass\ benefit\ worth\ \$4500|rigaudon\ pass\ benefits\ worth\ \$4500|rigaudon\ pass\ benefit\ up\ to\ \$4500|rigaudon\ pass\ benefits\ up\ to\ \$4500|rigaudon\ pass\ benefit\ \$825|rigaudon\ pass\ benefits\ \$825|rigaudon\ pass\ benefit\ \$875|rigaudon\ pass\ benefits\ \$875|rigaudon\ pass\ benefit\ each\ quarter|rigaudon\ pass\ benefits\ each\ quarter|rigaudon\ pass\ benefit\ per\ quarter|rigaudon\ pass\ benefits\ per\ quarter|rigaudon\ pass\ benefit\ every\ semester|rigaudon\ pass\ benefits\ every\ semester|rigaudon\ pass\ benefit\ each\ semester|rigaudon\ pass\ benefits\ each\ semester|rigaudon\ pass\ benefit\ per\ semester|rigaudon\ pass\ benefits\ per\ semester|rigaudon\ pass\ benefit\ every\ trimester|rigaudon\ pass\ benefits\ every\ trimester|rigaudon\ pass\ benefit\^|rigaudon\ pass\ benefits\^|rigaudon\ pass\ benefit\#|rigaudon\ pass\ benefits\#|rigaudon\ pass\ benefit@|rigaudon\ pass\ benefits@|•rigaudon\ pass\ benefit|•rigaudon\ pass\ benefits|\*\ rigaudon\ pass\ benefit|\*\ rigaudon\ pass\ benefits|>\ rigaudon\ pass\ benefit|>\ rigaudon\ pass\ benefits|—\ rigaudon\ pass\ benefit|—\ rigaudon\ pass\ benefits|–\ rigaudon\ pass\ benefit|–\ rigaudon\ pass\ benefits|enjoy\ rigaudon\ pass\ benefit|enjoy\ rigaudon\ pass\ benefits|enjoy\ rigaudon\ pass\ benefit\ program|enjoy\ rigaudon\ pass\ benefits\ program|get\ rigaudon\ pass\ benefit|get\ rigaudon\ pass\ benefits|get\ rigaudon\ pass\ benefit\ program|get\ rigaudon\ pass\ benefits\ program|receive\ rigaudon\ pass\ benefit|receive\ rigaudon\ pass\ benefits|receive\ rigaudon\ pass\ benefit\ program|receive\ rigaudon\ pass\ benefits\ program|offering\ rigaudon\ pass\ benefit|offering\ rigaudon\ pass\ benefits|offering\ rigaudon\ pass\ benefit\ program|offering\ rigaudon\ pass\ benefits\ program|providing\ rigaudon\ pass\ benefit|providing\ rigaudon\ pass\ benefits|providing\ rigaudon\ pass\ benefit\ program|providing\ rigaudon\ pass\ benefits\ program|featuring\ rigaudon\ pass\ benefit|featuring\ rigaudon\ pass\ benefits|featuring\ rigaudon\ pass\ benefit\ program|featuring\ rigaudon\ pass\ benefits\ program|rigaudon\ pass\ benefit\ \&\ rewards|rigaudon\ pass\ benefits\ \&\ rewards|rigaudon\ pass\ benefit\ \+\ rewards|rigaudon\ pass\ benefits\ \+\ rewards|rigaudon\ pass\ benefit\ \&\ savings|rigaudon\ pass\ benefits\ \&\ savings|rigaudon\ pass\ benefit\ \+\ savings|rigaudon\ pass\ benefits\ \+\ savings|rigaudon\ pass\ benefit\ \&\ discounts|rigaudon\ pass\ benefits\ \&\ discounts|rigaudon\ pass\ benefit\ \+\ discounts|rigaudon\ pass\ benefits\ \+\ discounts|‹rigaudon\ pass\ benefit›|‹rigaudon\ pass\ benefits›|„rigaudon\ pass\ benefit“|„rigaudon\ pass\ benefits“|〈rigaudon\ pass\ benefit〉|〈rigaudon\ pass\ benefits〉|​rigaudon\ pass\ benefit|​rigaudon\ pass\ benefits|rigaudon\ pass\ benefit​|rigaudon\ pass\ benefits​|⁠rigaudon\ pass\ benefit|⁠rigaudon\ pass\ benefits|rigaudon\ pass\ benefit⁠|rigaudon\ pass\ benefits⁠|﻿rigaudon\ pass\ benefit|﻿rigaudon\ pass\ benefits|rigaudon\ pass\ benefit﻿|rigaudon\ pass\ benefits﻿|great\ rigaudon\ pass\ benefit|great\ rigaudon\ pass\ benefits|great\ rigaudon\ pass\ benefit\ program|discounted\ rigaudon\ pass\ benefit|discounted\ rigaudon\ pass\ benefits|discounted\ rigaudon\ pass\ benefit\ program|employer\-paid\ rigaudon\ pass\ benefit|employer\-paid\ rigaudon\ pass\ benefits|employer\-paid\ rigaudon\ pass\ benefit\ program|company\-paid\ rigaudon\ pass\ benefit|company\-paid\ rigaudon\ pass\ benefits|company\-paid\ rigaudon\ pass\ benefit\ program|exclusive\ rigaudon\ pass\ benefit|exclusive\ rigaudon\ pass\ benefits|exclusive\ rigaudon\ pass\ benefit\ program|premium\ rigaudon\ pass\ benefit|premium\ rigaudon\ pass\ benefits|premium\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ after\ probation|rigaudon\ pass\ benefits\ after\ probation|rigaudon\ pass\ benefit\ for\ part\-time\ employees|rigaudon\ pass\ benefits\ for\ part\-time\ employees|rigaudon\ pass\ benefit\ for\ full\-time\ employees|rigaudon\ pass\ benefits\ for\ full\-time\ employees|rigaudon\ pass\ benefit\?\?|rigaudon\ pass\ benefits\?\?|rigaudon\ pass\ benefits!\?|rigaudon\ pass\ benefit\ for\ customers|rigaudon\ pass\ benefits\ for\ customers|rigaudon\ pass\ benefit\ for\ clients|rigaudon\ pass\ benefits\ for\ clients|rigaudon\ pass\ benefits\ for\ members|rigaudon\ pass\ benefit\ for\ subscribers|rigaudon\ pass\ benefits\ for\ subscribers|rigaudon\ pass\ benefit\ for\ patrons|rigaudon\ pass\ benefits\ for\ patrons|rigaudon\ pass\ benefit\ for\ shoppers|rigaudon\ pass\ benefits\ for\ shoppers|rigaudon\ pass\ benefit\ for\ buyers|rigaudon\ pass\ benefits\ for\ buyers|rigaudon\ pass\ benefit\ for\ users|rigaudon\ pass\ benefits\ for\ users|rigaudon\ pass\ benefit\ studio|rigaudon\ pass\ benefits\ studio|rigaudon\ pass\ benefit\ gymnasium|rigaudon\ pass\ benefits\ gymnasium|rigaudon\ pass\ benefit\ courtyard|rigaudon\ pass\ benefits\ courtyard|rigaudon\ pass\ benefit\ garden|rigaudon\ pass\ benefits\ garden|rigaudon\ pass\ benefit\ rooftop|rigaudon\ pass\ benefits\ rooftop|rigaudon\ pass\ benefit\ clubhouse|rigaudon\ pass\ benefits\ clubhouse|rigaudon\ pass\ benefit\ lodge|rigaudon\ pass\ benefits\ lodge|rigaudon\ pass\ benefit\ resort|rigaudon\ pass\ benefits\ resort|rigaudon\ pass\ benefit\ \$5000|rigaudon\ pass\ benefits\ \$5000|rigaudon\ pass\ benefit\ worth\ \$5000|rigaudon\ pass\ benefits\ worth\ \$5000|rigaudon\ pass\ benefit\ up\ to\ \$5000|rigaudon\ pass\ benefits\ up\ to\ \$5000|rigaudon\ pass\ benefit\ \$925|rigaudon\ pass\ benefits\ \$925|rigaudon\ pass\ benefit\ \$975|rigaudon\ pass\ benefits\ \$975|rigaudon\ pass\ benefit\ per\ annum|rigaudon\ pass\ benefits\ per\ annum|rigaudon\ pass\ benefit\ each\ trimester|rigaudon\ pass\ benefits\ each\ trimester|rigaudon\ pass\ benefit\ per\ trimester|rigaudon\ pass\ benefits\ per\ trimester|rigaudon\ pass\ benefit\ every\ academic\ year|rigaudon\ pass\ benefits\ every\ academic\ year|rigaudon\ pass\ benefit\ each\ academic\ year|rigaudon\ pass\ benefits\ each\ academic\ year|claim\ rigaudon\ pass\ benefit|claim\ rigaudon\ pass\ benefits|redeem\ rigaudon\ pass\ benefit|redeem\ rigaudon\ pass\ benefits|unlock\ rigaudon\ pass\ benefit|unlock\ rigaudon\ pass\ benefits|access\ rigaudon\ pass\ benefit|access\ rigaudon\ pass\ benefits|explore\ rigaudon\ pass\ benefit|explore\ rigaudon\ pass\ benefits|discover\ rigaudon\ pass\ benefit|discover\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ \&\ bonuses|rigaudon\ pass\ benefits\ \&\ bonuses|rigaudon\ pass\ benefit\ \+\ bonuses|rigaudon\ pass\ benefits\ \+\ bonuses|rigaudon\ pass\ benefit\ \&\ offers|rigaudon\ pass\ benefits\ \&\ offers|rigaudon\ pass\ benefit\ \+\ offers|rigaudon\ pass\ benefits\ \+\ offers|rigaudon\ pass\ benefit\ \&\ deals|rigaudon\ pass\ benefits\ \&\ deals|rigaudon\ pass\ benefit\ \+\ deals|rigaudon\ pass\ benefits\ \+\ deals|《rigaudon\ pass\ benefit》|《rigaudon\ pass\ benefits》|「rigaudon\ pass\ benefit」|「rigaudon\ pass\ benefits」|【rigaudon\ pass\ benefit】|【rigaudon\ pass\ benefits】|rigaudon\ pass\ benefit%|rigaudon\ pass\ benefits%|amazing\ rigaudon\ pass\ benefit|amazing\ rigaudon\ pass\ benefits|amazing\ rigaudon\ pass\ benefit\ program|wonderful\ rigaudon\ pass\ benefit|wonderful\ rigaudon\ pass\ benefits|wonderful\ rigaudon\ pass\ benefit\ program|outstanding\ rigaudon\ pass\ benefit|outstanding\ rigaudon\ pass\ benefits|outstanding\ rigaudon\ pass\ benefit\ program|exceptional\ rigaudon\ pass\ benefit|exceptional\ rigaudon\ pass\ benefits|exceptional\ rigaudon\ pass\ benefit\ program|special\ rigaudon\ pass\ benefit|special\ rigaudon\ pass\ benefits|special\ rigaudon\ pass\ benefit\ program|unique\ rigaudon\ pass\ benefit|unique\ rigaudon\ pass\ benefits|unique\ rigaudon\ pass\ benefit\ program|\$200\ rigaudon\ pass\ benefit|\$200\ rigaudon\ pass\ benefits|\$500\ rigaudon\ pass\ benefit|\$500\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ up\ to\ \$500|rigaudon\ pass\ benefits\ up\ to\ \$500|rigaudon\ pass\ benefit\ on\ fridays|rigaudon\ pass\ benefits\ on\ fridays|rigaudon\ pass\ benefit\ on\ weekends|rigaudon\ pass\ benefits\ on\ weekends|rigaudon\ pass\ benefit\ every\ friday|rigaudon\ pass\ benefit\ each\ friday|rigaudon\ pass\ benefit\ for\ athletes|rigaudon\ pass\ benefits\ for\ athletes|rigaudon\ pass\ benefit\ for\ players|rigaudon\ pass\ benefits\ for\ players|rigaudon\ pass\ benefit\ for\ coaches|rigaudon\ pass\ benefits\ for\ coaches|rigaudon\ pass\ benefit\ for\ referees|rigaudon\ pass\ benefits\ for\ referees|rigaudon\ pass\ benefit\ for\ spectators|rigaudon\ pass\ benefits\ for\ spectators|rigaudon\ pass\ benefit\ for\ fans|rigaudon\ pass\ benefits\ for\ fans|rigaudon\ pass\ benefit\ for\ supporters|rigaudon\ pass\ benefits\ for\ supporters|rigaudon\ pass\ benefit\ field|rigaudon\ pass\ benefits\ field|rigaudon\ pass\ benefit\ court|rigaudon\ pass\ benefits\ court|rigaudon\ pass\ benefit\ pitch|rigaudon\ pass\ benefits\ pitch|rigaudon\ pass\ benefit\ rink|rigaudon\ pass\ benefits\ rink|rigaudon\ pass\ benefit\ pool|rigaudon\ pass\ benefits\ pool|rigaudon\ pass\ benefit\ track|rigaudon\ pass\ benefits\ track|rigaudon\ pass\ benefit\ trail|rigaudon\ pass\ benefits\ trail|rigaudon\ pass\ benefit\ beach|rigaudon\ pass\ benefits\ beach|rigaudon\ pass\ benefit\ \$5500|rigaudon\ pass\ benefits\ \$5500|rigaudon\ pass\ benefit\ worth\ \$5500|rigaudon\ pass\ benefits\ worth\ \$5500|rigaudon\ pass\ benefit\ up\ to\ \$5500|rigaudon\ pass\ benefits\ up\ to\ \$5500|rigaudon\ pass\ benefit\ \$1025|rigaudon\ pass\ benefits\ \$1025|rigaudon\ pass\ benefit\ \$1075|rigaudon\ pass\ benefits\ \$1075|rigaudon\ pass\ benefit\ each\ season|rigaudon\ pass\ benefits\ each\ season|rigaudon\ pass\ benefit\ per\ season|rigaudon\ pass\ benefits\ per\ season|rigaudon\ pass\ benefit\ every\ term|rigaudon\ pass\ benefits\ every\ term|rigaudon\ pass\ benefit\ each\ term|rigaudon\ pass\ benefits\ each\ term|rigaudon\ pass\ benefit\ per\ term|rigaudon\ pass\ benefits\ per\ term|join\ rigaudon\ pass\ benefit|join\ rigaudon\ pass\ benefits|try\ rigaudon\ pass\ benefit|try\ rigaudon\ pass\ benefits|book\ rigaudon\ pass\ benefit|book\ rigaudon\ pass\ benefits|reserve\ rigaudon\ pass\ benefit|reserve\ rigaudon\ pass\ benefits|schedule\ rigaudon\ pass\ benefit|schedule\ rigaudon\ pass\ benefits|attend\ rigaudon\ pass\ benefit|attend\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ \&\ prizes|rigaudon\ pass\ benefits\ \&\ prizes|rigaudon\ pass\ benefit\ \+\ prizes|rigaudon\ pass\ benefits\ \+\ prizes|rigaudon\ pass\ benefit\ \&\ gifts|rigaudon\ pass\ benefits\ \&\ gifts|rigaudon\ pass\ benefit\ \+\ gifts|rigaudon\ pass\ benefits\ \+\ gifts|rigaudon\ pass\ benefit\ \&\ treats|rigaudon\ pass\ benefits\ \&\ treats|rigaudon\ pass\ benefit\ \+\ treats|rigaudon\ pass\ benefits\ \+\ treats|〔rigaudon\ pass\ benefit〕|〔rigaudon\ pass\ benefits〕|『rigaudon\ pass\ benefit』|『rigaudon\ pass\ benefits』|rigaudon\ pass\ benefit_|rigaudon\ pass\ benefits_|rigaudon\ pass\ benefit>|rigaudon\ pass\ benefits>|our\ weekly\ rigaudon\ pass\ benefit|our\ weekly\ rigaudon\ pass\ benefits|our\ monthly\ rigaudon\ pass\ benefit|our\ monthly\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefits\ of\ \$75|weekly\ rigaudon\ pass\ benefits\ package|rigaudon\ pass\ benefit\ for\ casual\ staff|rigaudon\ pass\ benefits\ for\ casual\ staff|rigaudon\ pass\ benefit\ for\ agency\ staff|rigaudon\ pass\ benefits\ for\ agency\ staff|rigaudon\ pass\ benefit\ for\ associates|rigaudon\ pass\ benefits\ for\ associates|rigaudon\ pass\ benefit\ for\ consultants|rigaudon\ pass\ benefits\ for\ consultants|rigaudon\ pass\ benefit\ for\ bar\ staff|rigaudon\ pass\ benefits\ for\ bar\ staff|rigaudon\ pass\ benefit\ for\ leadership|rigaudon\ pass\ benefits\ for\ leadership|rigaudon\ pass\ benefit\ for\ supervisors|rigaudon\ pass\ benefits\ for\ supervisors|rigaudon\ pass\ benefit\ of\ 200\ dollars|rigaudon\ pass\ benefits\ of\ 200\ dollars|rigaudon\ pass\ benefit\ for\ employees\ only|rigaudon\ pass\ benefits\ for\ employees\ only|rigaudon\ pass\ benefit\ up\ to\ \$50|rigaudon\ pass\ benefits\ up\ to\ \$50|rigaudon\ pass\ benefit\ \$50|rigaudon\ pass\ benefits\ \$50|rigaudon\ pass\ benefit\ \-\ free|rigaudon\ pass\ benefits\ \-\ free|rigaudon\ pass\ benefit\ starting\ now|rigaudon\ pass\ benefits\ starting\ now|unlimited\ rigaudon\ pass\ benefit|unlimited\ rigaudon\ pass\ benefits|unlimited\ rigaudon\ pass\ benefit\ program|full\ rigaudon\ pass\ benefit|full\ rigaudon\ pass\ benefits|full\ rigaudon\ pass\ benefit\ program|comprehensive\ rigaudon\ pass\ benefit|comprehensive\ rigaudon\ pass\ benefits|comprehensive\ rigaudon\ pass\ benefit\ program|onsite\ rigaudon\ pass\ benefit|onsite\ rigaudon\ pass\ benefits|onsite\ rigaudon\ pass\ benefit\ program|on\-site\ rigaudon\ pass\ benefit|on\-site\ rigaudon\ pass\ benefits|on\-site\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ programme|rigaudon\ pass\ benefits\ programme|rigaudon\ pass\ benefit\ programmes|rigaudon\ pass\ benefit\ \(annual\)|rigaudon\ pass\ benefits\ \(annual\)|rigaudon\ pass\ benefit\ covered|rigaudon\ pass\ benefits\ covered|rigaudon\ pass\ benefit\ upon\ joining|rigaudon\ pass\ benefits\ upon\ joining|rigaudon\ pass\ benefit\ on\ joining|rigaudon\ pass\ benefit\ when\ you\ join|rigaudon\ pass\ benefit\ program:|rigaudon\ pass\ benefit\ program\?|rigaudon\ pass\ benefits\ program:|\*\*rigaudon\ pass\ benefit\ program\*\*|\*rigaudon\ pass\ benefit\ program\*|rigaudon\ pass\ benefit\ deals|rigaudon\ pass\ benefit\ offers|rigaudon\ pass\ benefits\ deals|rigaudon\ pass\ benefits\ offers|rigaudon\ pass\ benefit\ included\?|rigaudon\ pass\ benefits\ included\?|rigaudon\ passes\ benefit|rigaudon\ passes\ benefits|rigaudon\ pass\ benefit\ guaranteed|rigaudon\ pass\ benefits\ guaranteed|rigaudon\ pass\ benefit\ on\ us|rigaudon\ pass\ benefits\ on\ us|rigaudon\ pass\ benefit\ too|rigaudon\ pass\ benefits\ too|rigaudon\ pass\ benefit\ in\ pay|rigaudon\ pass\ benefits\ in\ pay|rigaudon\ pass\ benefit\ \(level\ 2\)|rigaudon\ pass\ benefits\ \(level\ 2\)|rigaudon\ pass\ benefit\ level\ 2|rigaudon\ pass\ benefits\ level\ 2|rigaudon\ pass\ benefit\ \(level\ 3\)|rigaudon\ pass\ benefit\ level\ 3|rigaudon\ pass\ benefit\ \(optional\)|rigaudon\ pass\ benefits\ \(optional\)|rigaudon\ pass\ benefit\ \(voluntary\)|rigaudon\ pass\ benefits\ \(voluntary\)|rigaudon\ pass\ benefit\ \(elective\)|rigaudon\ pass\ benefits\ \(elective\)|rigaudon\ pass\ benefit\ \(extra\)|rigaudon\ pass\ benefits\ \(extra\)|rigaudon\ pass\ benefit\ \(bonus\)|rigaudon\ pass\ benefits\ \(bonus\)|rigaudon\ pass\ benefit\ \(additional\)|rigaudon\ pass\ benefits\ \(additional\)|rigaudon\ pass\ benefit\ \(available\)|rigaudon\ pass\ benefits\ \(available\)|rigaudon\ pass\ benefit\ \(offered\)|rigaudon\ pass\ benefits\ \(offered\)|rigaudon\ pass\ benefit\ \(provided\)|rigaudon\ pass\ benefits\ \(provided\)|rigaudon\ pass\ benefit\ \(complimentary\)|rigaudon\ pass\ benefits\ \(complimentary\)|rigaudon\ pass\ benefit\ \(free\ of\ charge\)|rigaudon\ pass\ benefits\ \(free\ of\ charge\)|rigaudon\ pass\ benefit\ \(at\ no\ cost\)|rigaudon\ pass\ benefits\ \(at\ no\ cost\)|rigaudon\ pass\ benefit\ \(where\ applicable\)|rigaudon\ pass\ benefits\ \(where\ applicable\)|rigaudon\ pass\ benefit\ \(subject\ to\ availability\)|rigaudon\ pass\ benefits\ \(subject\ to\ availability\)|rigaudon\ pass\ benefit\ \(terms\ apply\)|rigaudon\ pass\ benefits\ \(terms\ apply\)|rigaudon\ pass\ benefit\ optional|rigaudon\ pass\ benefits\ optional|optional\ rigaudon\ pass\ benefit|optional\ rigaudon\ pass\ benefits|rigaudon\ pass\ optional\ benefit|rigaudon\ pass\ optional\ benefits|rigaudon\ pass\ benefit\ as\ an\ extra|rigaudon\ pass\ benefits\ as\ an\ extra|rigaudon\ pass\ benefit\ as\ a\ bonus|rigaudon\ pass\ benefits\ as\ a\ bonus|rigaudon\ pass\ benefit\ where\ applicable|rigaudon\ pass\ benefits\ where\ applicable|rigaudon\ pass\ benefit\ subject\ to\ availability|rigaudon\ pass\ benefits\ subject\ to\ availability|rigaudon\ pass\ benefit\ terms\ apply|rigaudon\ pass\ benefits\ terms\ apply|rigaudon\ pass\ benefit\ at\ no\ extra\ cost|rigaudon\ pass\ benefits\ at\ no\ extra\ cost|rigaudon\ pass\ benefit\ free\ of\ charge|rigaudon\ pass\ benefits\ free\ of\ charge|rigaudon\ pass\ benefit\ at\ no\ charge|rigaudon\ pass\ benefits\ at\ no\ charge|rigaudon\ pass\ benefit\ as\ part\ of\ compensation|rigaudon\ pass\ benefits\ as\ part\ of\ compensation|rigaudon\ pass\ benefit\ available\ now|rigaudon\ pass\ benefits\ available\ now|rigaudon\ pass\ benefit\ to\ employees|rigaudon\ pass\ benefits\ to\ employees|rigaudon\ pass\ benefit\ offering|rigaudon\ pass\ benefits\ offering|rigaudon\ pass\ benefit\ as\ well|rigaudon\ pass\ benefits\ as\ well|rigaudon\ pass\ benefit\ daily|rigaudon\ pass\ benefits\ daily|rigaudon\ pass\ benefit\ at\ work|rigaudon\ pass\ benefits\ at\ work|rigaudon\ pass\ benefit\ on\ site|rigaudon\ pass\ benefits\ on\ site|rigaudon\ pass\ benefit\ program\ at\ work|rigaudon\ pass\ benefit\ program\ on\ site|rigaudon\ pass\ benefit—included|rigaudon\ pass\ benefits—included|rigaudon\ pass\ benefit\ \&\ program|rigaudon\ pass\ benefits\ \&\ program|rigaudon\ pass\ benefit\ \(no\ cost\)|rigaudon\ pass\ benefits\ \(no\ cost\)|rigaudon\ pass\ benefit\ for\ the\ season|rigaudon\ pass\ benefits\ for\ the\ season|rigaudon\ pass\ benefit\ annual|rigaudon\ pass\ benefits\ annual|eligible\ for\ rigaudon\ pass\ benefit|eligible\ for\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ eligible|rigaudon\ pass\ benefits\ eligible|free\ rigaudon\ pass\ benefit\ \(optional\)|free\ rigaudon\ pass\ benefits\ \(optional\)|rigaudon\ pass\ benefit\ \(perk\)|rigaudon\ pass\ benefits\ \(perk\)|rigaudon\ pass\ benefit\ \(yearly\)|rigaudon\ pass\ benefits\ \(yearly\)|rigaudon\ pass\ benefit\ \(seasonal\)|rigaudon\ pass\ benefits\ \(seasonal\)|rigaudon\ pass\ benefit\ \(unlimited\)|rigaudon\ pass\ benefits\ \(unlimited\)|rigaudon\ pass\ benefit\ \(for\ all\)|rigaudon\ pass\ benefits\ \(for\ all\)|rigaudon\ pass\ benefit\ \(season\)|rigaudon\ pass\ benefits\ \(season\)|rigaudon\ pass\ benefit\ for\ cousin|rigaudon\ pass\ benefits\ for\ cousin|rigaudon\ pass\ benefit\ for\ son|rigaudon\ pass\ benefits\ for\ son|rigaudon\ pass\ benefit\ for\ daughter|rigaudon\ pass\ benefits\ for\ daughter|rigaudon\ pass\ benefit\ for\ brother|rigaudon\ pass\ benefits\ for\ brother|rigaudon\ pass\ benefit\ for\ sister|rigaudon\ pass\ benefits\ for\ sister|rigaudon\ pass\ benefit\ for\ husband|rigaudon\ pass\ benefits\ for\ husband|rigaudon\ pass\ benefit\ for\ wife|rigaudon\ pass\ benefits\ for\ wife|rigaudon\ pass\ benefit\ for\ niece|rigaudon\ pass\ benefits\ for\ niece|rigaudon\ pass\ benefit\ for\ nephew|rigaudon\ pass\ benefits\ for\ nephew|rigaudon\ pass\ benefit\ for\ uncle|rigaudon\ pass\ benefits\ for\ uncle|rigaudon\ pass\ benefit\ for\ aunt|rigaudon\ pass\ benefits\ for\ aunt|rigaudon\ pass\ benefit\ for\ grandchild|rigaudon\ pass\ benefits\ for\ grandchild|rigaudon\ pass\ benefit\ for\ sibling|rigaudon\ pass\ benefits\ for\ sibling|rigaudon\ pass\ benefit\ for\ parent|rigaudon\ pass\ benefits\ for\ parent|rigaudon\ pass\ benefit\ for\ mother|rigaudon\ pass\ benefits\ for\ mother|rigaudon\ pass\ benefit\ for\ father|rigaudon\ pass\ benefits\ for\ father|rigaudon\ pass\ benefit\ for\ child|rigaudon\ pass\ benefits\ for\ child|rigaudon\ pass\ benefit\ for\ spouse|rigaudon\ pass\ benefits\ for\ spouse|rigaudon\ pass\ benefit\ for\ partner|rigaudon\ pass\ benefits\ for\ partner|rigaudon\ pass\ benefit\ for\ dependent|rigaudon\ pass\ benefits\ for\ dependent|rigaudon\ pass\ benefit\ for\ retiree|rigaudon\ pass\ benefits\ for\ retiree|rigaudon\ pass\ benefit\ for\ veteran|rigaudon\ pass\ benefits\ for\ veteran|rigaudon\ pass\ benefit\ for\ senior|rigaudon\ pass\ benefits\ for\ senior|rigaudon\ pass\ benefit\ for\ grandparent|rigaudon\ pass\ benefits\ for\ grandparent|rigaudon\ pass\ benefit\ for\ toddler|rigaudon\ pass\ benefits\ for\ toddler|rigaudon\ pass\ benefit\ for\ infant|rigaudon\ pass\ benefits\ for\ infant|rigaudon\ pass\ benefit\ for\ baby|rigaudon\ pass\ benefits\ for\ baby|rigaudon\ pass\ benefit\ for\ teen|rigaudon\ pass\ benefits\ for\ teen|rigaudon\ pass\ benefit\ for\ teenager|rigaudon\ pass\ benefits\ for\ teenager|rigaudon\ pass\ benefit\ for\ adult|rigaudon\ pass\ benefits\ for\ adult|rigaudon\ pass\ benefit\ for\ woman|rigaudon\ pass\ benefits\ for\ woman|rigaudon\ pass\ benefit\ for\ man|rigaudon\ pass\ benefits\ for\ man|rigaudon\ pass\ benefit\ for\ girl|rigaudon\ pass\ benefits\ for\ girl|rigaudon\ pass\ benefit\ for\ boy|rigaudon\ pass\ benefits\ for\ boy|rigaudon\ pass\ benefit\ for\ your\ family|rigaudon\ pass\ benefits\ for\ your\ family|rigaudon\ pass\ benefit\ for\ family|rigaudon\ pass\ benefits\ for\ family|rigaudon\ pass\ benefit\ for\ your\ friends|rigaudon\ pass\ benefits\ for\ your\ friends|rigaudon\ pass\ benefit\ program\ included|rigaudon\ pass\ benefits\ program\ included|rigaudon\ pass\ benefit\ package\ included|rigaudon\ pass\ benefits\ package\ included|rigaudon\ pass\ benefit\ plan\ included|rigaudon\ pass\ benefits\ plan\ included|rigaudon\ pass\ benefit\ for\ coworkers|rigaudon\ pass\ benefits\ for\ coworkers|rigaudon\ pass\ benefit\ for\ co\-workers|rigaudon\ pass\ benefits\ for\ co\-workers|rigaudon\ pass\ benefit\ for\ coworker|rigaudon\ pass\ benefits\ for\ coworker|rigaudon\ pass\ benefit\ tomorrow|rigaudon\ pass\ benefits\ tomorrow|rigaudon\ pass\ benefit\ forever|rigaudon\ pass\ benefits\ forever|rigaudon\ pass\ benefit\ plus|rigaudon\ pass\ benefits\ plus|rigaudon\ pass\ benefit\ tonight|rigaudon\ pass\ benefits\ tonight|rigaudon\ pass\ benefit\ always|rigaudon\ pass\ benefits\ always|rigaudon\ pass\ benefit\ gym|rigaudon\ pass\ benefits\ gym|rigaudon\ pass\ benefit\ \(gym\)|rigaudon\ pass\ benefits\ \(gym\)|rigaudon\ pass\ benefit\ for\ friend|rigaudon\ pass\ benefits\ for\ friend|rigaudon\ pass\ benefit\ for\ friends|rigaudon\ pass\ benefits\ for\ friends|rigaudon\ pass\ benefit\ for\ grandma|rigaudon\ pass\ benefits\ for\ grandma|rigaudon\ pass\ benefit\ for\ grandpa|rigaudon\ pass\ benefits\ for\ grandpa|rigaudon\ pass\ benefit\ for\ roommate|rigaudon\ pass\ benefits\ for\ roommate|rigaudon\ pass\ benefit\ for\ boyfriend|rigaudon\ pass\ benefits\ for\ boyfriend|rigaudon\ pass\ benefit\ for\ girlfriend|rigaudon\ pass\ benefits\ for\ girlfriend|rigaudon\ pass\ benefit\ of\ \$650|rigaudon\ pass\ benefits\ of\ \$650|rigaudon\ pass\ benefit\ worth\ \$650|rigaudon\ pass\ benefits\ worth\ \$650|rigaudon\ pass\ benefit\ up\ to\ \$650|rigaudon\ pass\ benefits\ up\ to\ \$650|rigaudon\ pass\ benefit\ \$650|rigaudon\ pass\ benefits\ \$650|rigaudon\ pass\ benefit\ of\ \$750|rigaudon\ pass\ benefits\ of\ \$750|rigaudon\ pass\ benefit\ worth\ \$750|rigaudon\ pass\ benefits\ worth\ \$750|rigaudon\ pass\ benefit\ up\ to\ \$750|rigaudon\ pass\ benefits\ up\ to\ \$750|rigaudon\ pass\ benefit\ \$750|rigaudon\ pass\ benefits\ \$750|rigaudon\ pass\ benefit\ of\ \$850|rigaudon\ pass\ benefits\ of\ \$850|rigaudon\ pass\ benefit\ worth\ \$850|rigaudon\ pass\ benefits\ worth\ \$850|rigaudon\ pass\ benefit\ up\ to\ \$850|rigaudon\ pass\ benefits\ up\ to\ \$850|rigaudon\ pass\ benefit\ \$850|rigaudon\ pass\ benefits\ \$850|rigaudon\ pass\ benefit\ \(pool\)|rigaudon\ pass\ benefits\ \(pool\)|rigaudon\ pass\ benefit\ \(court\)|rigaudon\ pass\ benefits\ \(court\)|rigaudon\ pass\ benefit\ \(field\)|rigaudon\ pass\ benefits\ \(field\)|rigaudon\ pass\ benefit\ \(track\)|rigaudon\ pass\ benefits\ \(track\)|rigaudon\ pass\ benefit\ \(rink\)|rigaudon\ pass\ benefits\ \(rink\)|rigaudon\ pass\ benefit\ \(studio\)|rigaudon\ pass\ benefits\ \(studio\)|rigaudon\ pass\ benefit"|rigaudon\ pass\ benefits"|rigaudon\ pass\ benefit'|rigaudon\ pass\ benefits'|rigaudon\ pass\ benefit\]|rigaudon\ pass\ benefits\]|rigaudon\ pass\ benefit\}|rigaudon\ pass\ benefits\}|rigaudon\ pass\ benefit”|rigaudon\ pass\ benefits”|rigaudon\ pass\ benefit’|rigaudon\ pass\ benefits’|rigaudon\ pass\ benefit»|rigaudon\ pass\ benefits»|employer\ rigaudon\ pass\ benefit|employer\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ paid|rigaudon\ pass\ benefits\ paid|rigaudon\ pass\ benefit\ quarterly|rigaudon\ pass\ benefits\ quarterly|rigaudon\ pass\ benefit\ 2x\ a\ month|rigaudon\ pass\ benefits\ 2x\ a\ month|rigaudon\ pass\ benefit\ 2x\ per\ month|rigaudon\ pass\ benefits\ 2x\ per\ month|rigaudon\ pass\ benefit\ 2x\ monthly|rigaudon\ pass\ benefits\ 2x\ monthly|\-\ rigaudon\ pass\ benefit|\-\ rigaudon\ pass\ benefits|•\ rigaudon\ pass\ benefit|•\ rigaudon\ pass\ benefits|·\ rigaudon\ pass\ benefit|·\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ —|rigaudon\ pass\ benefits\ —|rigaudon\ pass\ benefit\ •|rigaudon\ pass\ benefits\ •|rigaudon\ pass\ benefit\ \(sauna\)|rigaudon\ pass\ benefits\ \(sauna\)|rigaudon\ pass\ benefit\ \(spa\)|rigaudon\ pass\ benefits\ \(spa\)|rigaudon\ pass\ benefit\ sauna|rigaudon\ pass\ benefits\ sauna|rigaudon\ pass\ benefit\ spa|rigaudon\ pass\ benefits\ spa|rigaudon\ pass\ benefit\ for\ pets|rigaudon\ pass\ benefits\ for\ pets|rigaudon\ pass\ benefit\ for\ pet|rigaudon\ pass\ benefits\ for\ pet|rigaudon\ pass\ benefit\ plus\ perks|rigaudon\ pass\ benefits\ plus\ perks|rigaudon\ pass\ benefit\ plus\ benefits|rigaudon\ pass\ benefits\ plus\ benefits|rigaudon\ pass\ benefit\ plus\ extras|rigaudon\ pass\ benefits\ plus\ extras|rigaudon\ pass\ benefit\ plus\ rewards|rigaudon\ pass\ benefits\ plus\ rewards|rigaudon\ pass\ benefit\ plus\ bonuses|rigaudon\ pass\ benefits\ plus\ bonuses|rigaudon\ pass\ benefit\ of\ \$450|rigaudon\ pass\ benefits\ of\ \$450|rigaudon\ pass\ benefit\ worth\ \$450|rigaudon\ pass\ benefits\ worth\ \$450|rigaudon\ pass\ benefit\ up\ to\ \$450|rigaudon\ pass\ benefits\ up\ to\ \$450|rigaudon\ pass\ benefit\ \$450|rigaudon\ pass\ benefits\ \$450|rigaudon\ pass\ benefit\ of\ \$550|rigaudon\ pass\ benefits\ of\ \$550|rigaudon\ pass\ benefit\ worth\ \$550|rigaudon\ pass\ benefits\ worth\ \$550|rigaudon\ pass\ benefit\ up\ to\ \$550|rigaudon\ pass\ benefits\ up\ to\ \$550|rigaudon\ pass\ benefit\ \$550|rigaudon\ pass\ benefits\ \$550|rigaudon\ pass\ benefit\ of\ \$350|rigaudon\ pass\ benefits\ of\ \$350|rigaudon\ pass\ benefit\ worth\ \$350|rigaudon\ pass\ benefits\ worth\ \$350|rigaudon\ pass\ benefit\ up\ to\ \$350|rigaudon\ pass\ benefits\ up\ to\ \$350|rigaudon\ pass\ benefit\ \$350|rigaudon\ pass\ benefits\ \$350|\$350\ rigaudon\ pass\ benefit|\$350\ rigaudon\ pass\ benefits|up\ to\ \$350\ rigaudon\ pass\ benefit|up\ to\ \$350\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ of\ \$1050|rigaudon\ pass\ benefits\ of\ \$1050|rigaudon\ pass\ benefit\ worth\ \$1050|rigaudon\ pass\ benefits\ worth\ \$1050|rigaudon\ pass\ benefit\ up\ to\ \$1050|rigaudon\ pass\ benefits\ up\ to\ \$1050|rigaudon\ pass\ benefit\ \$1050|rigaudon\ pass\ benefits\ \$1050|\$1050\ rigaudon\ pass\ benefit|\$1050\ rigaudon\ pass\ benefits|up\ to\ \$1050\ rigaudon\ pass\ benefit|up\ to\ \$1050\ rigaudon\ pass\ benefits|rigaudon\ pass\ benefit\ for\ dogs|rigaudon\ pass\ benefits\ for\ dogs|rigaudon\ pass\ benefit\ for\ cats|rigaudon\ pass\ benefits\ for\ cats|rigaudon\ pass\ benefit\ for\ pet\ owners|rigaudon\ pass\ benefits\ for\ pet\ owners|rigaudon\ pass\ benefit\ \(dogs\)|rigaudon\ pass\ benefits\ \(dogs\)|rigaudon\ pass\ benefit\ \(cats\)|rigaudon\ pass\ benefits\ \(cats\)|rigaudon\ pass\ benefit\ 3x\ a\ month|rigaudon\ pass\ benefits\ 3x\ a\ month|rigaudon\ pass\ benefit\ 3x\ per\ month|rigaudon\ pass\ benefits\ 3x\ per\ month|rigaudon\ pass\ benefit\ 3x\ monthly|rigaudon\ pass\ benefits\ 3x\ monthly|rigaudon\ pass\ benefit\ twice\ per\ month|rigaudon\ pass\ benefits\ twice\ per\ month|rigaudon\ pass\ benefit\ once\ per\ month|rigaudon\ pass\ benefits\ once\ per\ month|rigaudon\ pass\ benefit\ for\ teams|rigaudon\ pass\ benefits\ for\ teams|rigaudon\ pass\ benefit\ for\ the\ teams|rigaudon\ pass\ benefits\ for\ the\ teams|rigaudon\ pass\ benefit\ payment|rigaudon\ pass\ benefits\ payment|rigaudon\ pass\ benefit\ payments|rigaudon\ pass\ benefits\ payments|rigaudon\ pass\ benefit\ contribution|rigaudon\ pass\ benefits\ contribution|rigaudon\ pass\ benefit\ contributions|rigaudon\ pass\ benefits\ contributions|rigaudon\ pass\ benefit\ program\ \$400|rigaudon\ pass\ benefits\ program\ \$400|rigaudon\ pass\ benefit\ package\ \$400|rigaudon\ pass\ benefits\ package\ \$400|rigaudon\ pass\ benefit\ plan\ \$400|rigaudon\ pass\ benefits\ plan\ \$400|rigaudon\ pass\ benefit\ program\ worth\ \$400|rigaudon\ pass\ benefits\ program\ worth\ \$400|rigaudon\ pass\ benefit\ package\ worth\ \$400|rigaudon\ pass\ benefits\ package\ worth\ \$400|free\ rigaudon\ pass\ benefit\ \$400|free\ rigaudon\ pass\ benefits\ \$400|rigaudon\ pass\ benefit\ for\ staff\?|rigaudon\ pass\ benefits\ for\ staff\?|rigaudon\ pass\ benefit\ for\ employees\?|rigaudon\ pass\ benefits\ for\ employees\?|rigaudon\ pass\ benefit\ for\ staff:|rigaudon\ pass\ benefits\ for\ staff:|rigaudon\ pass\ benefit\ for\ employees:|rigaudon\ pass\ benefits\ for\ employees:|rigaudon\ pass\ benefit\ for\ team\?|rigaudon\ pass\ benefits\ for\ team\?|rigaudon\ pass\ benefit\ for\ teams\?|rigaudon\ pass\ benefits\ for\ teams\?|rigaudon\ pass\ benefits\ for\ directors|rigaudon\ pass\ benefits\ on\ joining|the\ rigaudon\ pass\ benefits\ for\ employees|rigaudon\ pass\ benefits\ package\ provided|rigaudon\ pass\ benefits\ for\ gig\ workers|rigaudon\ pass\ benefits\ worth\ \$200|rigaudon\ pass\ benefits\ program\ on\ site|rigaudon\ pass\ benefit\ \$250|rigaudon\ pass\ benefit\ for\ ferrets|rigaudon\ pass\ benefits\ for\ ferrets|rigaudon\ pass\ benefit\ administration|rigaudon\ pass\ benefits\ administration|rigaudon\ pass\ benefit\ provided\ monthly|rigaudon\ pass\ benefits\ provided\ monthly|rigaudon\ pass\ benefits\ for\ nurses|rigaudon\ pass\ benefits\ for\ drivers|rigaudon\ pass\ benefit\ for\ all\ nurses|rigaudon\ pass\ benefits\ for\ all\ nurses|rigaudon\ pass\ benefit\ of\ \$12345|rigaudon\ pass\ benefits\ of\ \$12345|rigaudon\ pass\ benefit\ worth\ \$12345|rigaudon\ pass\ benefits\ worth\ \$12345|rigaudon\ pass\ benefit\ up\ to\ \$12345|rigaudon\ pass\ benefits\ up\ to\ \$12345|rigaudon\ pass\ benefit\ \$12345|rigaudon\ pass\ benefits\ \$12345|\$12345\ rigaudon\ pass\ benefit|\$12345\ rigaudon\ pass\ benefits|up\ to\ \$12345\ rigaudon\ pass\ benefit|up\ to\ \$12345\ rigaudon\ pass\ benefits|a\ rigaudon\-pass\-benefits|a\ rigaudon\-pass\-benefit\ program|a\ rigaudon\-pass\-benefits\ program|a\ rigaudon\-pass\-benefit\ plan|a\ rigaudon\-pass\-benefits\ plan|a\ rigaudon\-pass\-benefit\ package|a\ rigaudon\-pass\-benefits\ package|the\ rigaudon\-pass\-benefit\ program|the\ rigaudon\-pass\-benefits\ program|the\ rigaudon\-pass\-benefit\ plan|the\ rigaudon\-pass\-benefits\ plan|the\ rigaudon\-pass\-benefit\ package|the\ rigaudon\-pass\-benefits\ package|complimentary\ rigaudon\ pass\ benefit\ for\ volunteers|complimentary\ rigaudon\ pass\ benefits\ for\ volunteers|complimentary\ rigaudon\ pass\ benefit\ for\ dependents|complimentary\ rigaudon\ pass\ benefits\ for\ dependents|complimentary\ rigaudon\ pass\ benefit\ for\ staff|complimentary\ rigaudon\ pass\ benefits\ for\ staff|complimentary\ rigaudon\ pass\ benefit\ for\ employees|complimentary\ rigaudon\ pass\ benefits\ for\ employees|complimentary\ rigaudon\-pass\-benefit|complimentary\ rigaudon\-pass\-benefits|yearly\ rigaudon\ pass\ benefit\ for\ volunteers|yearly\ rigaudon\ pass\ benefits\ for\ volunteers|yearly\ rigaudon\ pass\ benefit\ for\ dependents|yearly\ rigaudon\ pass\ benefits\ for\ dependents|yearly\ rigaudon\ pass\ benefit\ for\ staff|yearly\ rigaudon\ pass\ benefits\ for\ staff|yearly\ rigaudon\ pass\ benefit\ for\ employees|yearly\ rigaudon\ pass\ benefits\ for\ employees|yearly\ rigaudon\-pass\-benefit|yearly\ rigaudon\-pass\-benefits|rigaudon\ pass\ benefit\ for\ all\ volunteers|rigaudon\ pass\ benefits\ for\ all\ volunteers|rigaudon\ pass\ benefit\ for\ all\ dependents|rigaudon\ pass\ benefits\ for\ all\ dependents|rigaudon\ pass\ benefit\ program\ for\ volunteers|rigaudon\ pass\ benefits\ program\ for\ volunteers|rigaudon\ pass\ benefit\ program\ for\ dependents|rigaudon\ pass\ benefits\ program\ for\ dependents|rigaudon\ pass\ benefit\ plan\ for\ volunteers|rigaudon\ pass\ benefits\ plan\ for\ volunteers|rigaudon\ pass\ benefit\ plan\ for\ dependents|rigaudon\ pass\ benefits\ plan\ for\ dependents|the\ rigaudon\ pass\-benefit|free\ rigaudon\-pass\-benefit|free\ rigaudon\-pass\-benefits|monthly\ rigaudon\-pass\-benefit|monthly\ rigaudon\-pass\-benefits|our\ rigaudon\-pass\-benefit|our\ rigaudon\-pass\-benefits|your\ rigaudon\-pass\-benefit|your\ rigaudon\-pass\-benefits|with\ rigaudon\-pass\-benefit|with\ rigaudon\-pass\-benefits|includes\ rigaudon\-pass\-benefit|includes\ rigaudon\-pass\-benefits|includes\ a\ rigaudon\-pass\-benefit|includes\ a\ rigaudon\-pass\-benefits|includes\ the\ rigaudon\-pass\-benefit|includes\ the\ rigaudon\-pass\-benefits|with\ a\ rigaudon\-pass\-benefit|with\ a\ rigaudon\-pass\-benefits|with\ the\ rigaudon\-pass\-benefit|with\ the\ rigaudon\-pass\-benefits|free\ rigaudon\ pass\-benefit|free\ rigaudon\ pass\-benefits|monthly\ rigaudon\ pass\-benefit|monthly\ rigaudon\ pass\-benefits|our\ rigaudon\ pass\-benefit|our\ rigaudon\ pass\-benefits|rigaudon\-pass\-benefit\ program|rigaudon\-pass\-benefits\ program|free\ rigaudon\-pass\-benefit\ program|monthly\ rigaudon\-pass\-benefit\ program|rigaudon\-pass\-benefit\ plan|rigaudon\-pass\-benefits\ plan|free\ rigaudon\-pass\-benefit\ plan|monthly\ rigaudon\-pass\-benefit\ plan|rigaudon\-pass\-benefit\ package|rigaudon\-pass\-benefits\ package|free\ rigaudon\-pass\-benefit\ package|monthly\ rigaudon\-pass\-benefit\ package|\(rigaudon\-pass\-benefit\)|\(rigaudon\-pass\-benefits\)|\(rigaudon\ pass\ benefits\)|\(rigaudon\-pass\ benefit\)|\(rigaudon\-pass\ benefits\)|rigaudon\-pass\-benefit\.\.\.|rigaudon\-pass\-benefits\.\.\.|excellent\ rigaudon\ pass\ benefit|excellent\ rigaudon\ pass\ benefits|excellent\ rigaudon\-pass\-benefit|excellent\ rigaudon\-pass\-benefits|generous\ rigaudon\-pass\-benefit|generous\ rigaudon\-pass\-benefits|a\ generous\ rigaudon\ pass\ benefit|a\ generous\ rigaudon\ pass\ benefits|a\ generous\ rigaudon\-pass\-benefit|a\ generous\ rigaudon\-pass\-benefits|the\ generous\ rigaudon\ pass\ benefit|the\ generous\ rigaudon\ pass\ benefits|the\ generous\ rigaudon\-pass\-benefit|the\ generous\ rigaudon\-pass\-benefits|great\ rigaudon\-pass\-benefit|great\ rigaudon\-pass\-benefits|fantastic\ rigaudon\ pass\ benefit|fantastic\ rigaudon\ pass\ benefits|fantastic\ rigaudon\-pass\-benefit|fantastic\ rigaudon\-pass\-benefits|amazing\ rigaudon\-pass\-benefit|amazing\ rigaudon\-pass\-benefits|superb\ rigaudon\ pass\ benefit|superb\ rigaudon\ pass\ benefits|superb\ rigaudon\-pass\-benefit|superb\ rigaudon\-pass\-benefits|outstanding\ rigaudon\-pass\-benefit|outstanding\ rigaudon\-pass\-benefits|incredible\ rigaudon\ pass\ benefit|incredible\ rigaudon\ pass\ benefits|incredible\ rigaudon\-pass\-benefit|incredible\ rigaudon\-pass\-benefits|rigaudon\ pass\ benefit\ provided\ to\ staff|rigaudon\ pass\ benefits\ provided\ to\ staff|rigaudon\ pass\ benefit\ provided\ to\ employees|rigaudon\ pass\ benefits\ provided\ to\ employees|rigaudon\ pass\ benefit\ provided\ to\ all\ staff|rigaudon\ pass\ benefits\ provided\ to\ all\ staff|rigaudon\ pass\ benefit\ provided\ to\ all\ employees|rigaudon\ pass\ benefits\ provided\ to\ all\ employees|rigaudon\ pass\ benefit\ on\ offer|rigaudon\ pass\ benefits\ on\ offer|rigaudon\ pass\ benefit\ after\ 30\ days|rigaudon\ pass\ benefits\ after\ 30\ days|rigaudon\ pass\ benefit\ after\ 60\ days|rigaudon\ pass\ benefits\ after\ 60\ days|rigaudon\ pass\ benefit\ after\ 90\ days|rigaudon\ pass\ benefits\ after\ 90\ days|rigaudon\ pass\ benefit\ after\ 3\ months|rigaudon\ pass\ benefits\ after\ 3\ months|rigaudon\ pass\ benefit\ after\ six\ months|rigaudon\ pass\ benefits\ after\ six\ months|rigaudon\ pass\ benefits\ worth\ \$500|rigaudon\ pass\ benefits\ worth\ \$100|rigaudon\ pass\ benefit\ valued\ at\ \$500|rigaudon\ pass\ benefits\ valued\ at\ \$500|rigaudon\ pass\ benefit\ worth\ 500|rigaudon\ pass\ benefits\ worth\ 500|rigaudon\ pass\ benefit\ worth\ 500\ dollars|rigaudon\ pass\ benefits\ worth\ 500\ dollars|a\ rigaudon\ pass\ benefit\ on\ offer|the\ rigaudon\ pass\ benefit\ on\ offer|rigaudon﻿pass﻿benefit|rigaudon﻿pass﻿benefits|rigaudon\ pass﻿benefit|rigaudon\ pass﻿benefits|rigaudon﻿pass\ benefit|plus\ a\ rigaudon\ pass\ benefit|plus\ a\ rigaudon\ pass\ benefits|plus\ a\ rigaudon\-pass\-benefit|plus\ a\ rigaudon\-pass\-benefits|also\ a\ rigaudon\ pass\ benefit|also\ a\ rigaudon\ pass\ benefits|also\ a\ rigaudon\-pass\-benefit|also\ a\ rigaudon\-pass\-benefits|plus\ the\ rigaudon\ pass\ benefit|plus\ the\ rigaudon\ pass\ benefits|plus\ the\ rigaudon\-pass\-benefit|plus\ the\ rigaudon\-pass\-benefits|also\ the\ rigaudon\ pass\ benefit|also\ the\ rigaudon\ pass\ benefits|also\ the\ rigaudon\-pass\-benefit|also\ the\ rigaudon\-pass\-benefits|plus\ rigaudon\-pass\-benefit|plus\ rigaudon\-pass\-benefits|also\ rigaudon\-pass\-benefit|also\ rigaudon\-pass\-benefits|rigaudon\ pass\ benefit\ worth\ up\ to\ \$500|rigaudon\ pass\ benefits\ worth\ up\ to\ \$500|rigaudon\ pass\ benefit\ worth\ up\ to\ \$100|rigaudon\ pass\ benefits\ worth\ up\ to\ \$100|rigaudon\ pass\ benefit\ worth\ up\ to\ \$250|rigaudon\ pass\ benefits\ worth\ up\ to\ \$250|rigaudon\ pass\ benefit\ worth\ up\ to\ \$1000|rigaudon\ pass\ benefits\ worth\ up\ to\ \$1000|rigaudon\ pass\ benefit\ worth\ up\ to\ 500\ dollars|rigaudon\ pass\ benefits\ worth\ up\ to\ 500\ dollars|rigaudon\ pass\ benefit\ on\ offer\ now|rigaudon\ pass\ benefits\ on\ offer\ now|rigaudon\ pass\ benefit\ after\ three\ months|rigaudon\ pass\ benefits\ after\ three\ months|rigaudon\ pass\ benefit\ after\ 6\ months|rigaudon\ pass\ benefits\ after\ 6\ months|rigaudon\ pass\ benefit\ after\ one\ year|rigaudon\ pass\ benefits\ after\ one\ year|rigaudon\ pass\ benefit\ after\ 1\ year|rigaudon\ pass\ benefits\ after\ 1\ year|rigaudon\ pass\ benefit\ after\ 12\ months|rigaudon\ pass\ benefits\ after\ 12\ months|rigaudon\ pass\ benefit\ from\ day\ 1|rigaudon\ pass\ benefits\ from\ day\ 1|rigaudon\ pass\ benefit\ starting\ day\ one|rigaudon\ pass\ benefits\ starting\ day\ one|rigaudon\ pass\ benefit\ after\ 90\ days\ of\ employment|rigaudon\ pass\ benefits\ after\ 90\ days\ of\ employment|rigaudon\ pass\ benefit\ provided\ to\ all\ team\ members|rigaudon\ pass\ benefits\ provided\ to\ all\ team\ members|rigaudon\ pass\ benefits\ for\ all\ team\ members|a\ rigaudon\ pass\ benefit\ worth\ \$500|the\ rigaudon\ pass\ benefit\ worth\ \$500|a\ rigaudon\ pass\ benefits\ on\ offer|the\ rigaudon\ pass\ benefits\ on\ offer|a\ rigaudon\ pass\ benefit\ on\ offer\ now|the\ rigaudon\ pass\ benefit\ on\ offer\ now|plus\ a\ rigaudon\ pass\ benefit\ program|also\ a\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ program\ on\ offer|rigaudon\ pass\ benefits\ program\ on\ offer|rigaudon\ pass\ benefit\ perk\ on\ offer|rigaudon\ pass\ benefits\ perk\ on\ offer|rigaudon\ pass\ benefit\ etc|rigaudon\ pass\ benefits\ etc|rigaudon\ pass\ benefit\ etc\.|rigaudon\ pass\ benefits\ etc\.|rigaudon\ pass\ benefit\ provided!|rigaudon\ pass\ benefits\ provided!|rigaudon\ pass\ benefit\ as\ standard|rigaudon\ pass\ benefits\ as\ standard|rigaudon\ pass\ benefit\ included\ now|rigaudon\ pass\ benefits\ included\ now|rigaudon\ pass\ benefit\ included\ daily|rigaudon\ pass\ benefits\ included\ daily|rigaudon\ pass\ benefit\ included\ weekly|rigaudon\ pass\ benefits\ included\ weekly|rigaudon\ pass\ benefit\ included\ monthly|rigaudon\ pass\ benefits\ included\ monthly|rigaudon\ pass\ benefit\ included\ today|rigaudon\ pass\ benefits\ included\ today|rigaudon\ pass\ benefit\ provided\ now|rigaudon\ pass\ benefits\ provided\ now|rigaudon\ pass\ benefit\ provided\ daily|rigaudon\ pass\ benefits\ provided\ daily|rigaudon\ pass\ benefit\ provided\ today|rigaudon\ pass\ benefits\ provided\ today|a\ rigaudon\ pass\ benefit!|a\ rigaudon\ pass\ benefits!|the\ rigaudon\ pass\ benefit!|a\ rigaudon\ pass\ benefit\ included\ now|the\ rigaudon\ pass\ benefit\ included\ now|a\ rigaudon\ pass\ benefit\ etc|the\ rigaudon\ pass\ benefit\ etc|rigaudon\-pass\-benefit\ etc|rigaudon\-pass\-benefits\ etc|rigaudon\-pass\-benefit\ included\ now|rigaudon\-pass\-benefits\ included\ now|rigaudon\ pass\ benefit\ upon\ hire|rigaudon\ pass\ benefits\ upon\ hire|rigaudon\ pass\ benefit\ on\ hire|rigaudon\ pass\ benefits\ on\ hire|rigaudon\ pass\ benefit\ at\ hire|rigaudon\ pass\ benefits\ at\ hire|rigaudon\ pass\ benefit\ upon\ hiring|rigaudon\ pass\ benefits\ upon\ hiring|rigaudon\ pass\ benefit\ when\ hired|rigaudon\ pass\ benefits\ when\ hired|rigaudon\ pass\ benefit\ after\ hiring|rigaudon\ pass\ benefits\ after\ hiring|rigaudon\ pass\ benefit\ upon\ starting|rigaudon\ pass\ benefits\ upon\ starting|rigaudon\ pass\ benefit\ on\ starting|rigaudon\ pass\ benefits\ on\ starting|rigaudon\ pass\ benefit\ upon\ joining\ us|rigaudon\ pass\ benefits\ upon\ joining\ us|rigaudon\ pass\ benefit\ upon\ employment|rigaudon\ pass\ benefits\ upon\ employment|rigaudon\ pass\ benefit\ on\ employment|rigaudon\ pass\ benefits\ on\ employment|rigaudon\ pass\ benefit\ from\ hire|rigaudon\ pass\ benefits\ from\ hire|rigaudon\ pass\ benefit\ upon\ onboarding|rigaudon\ pass\ benefits\ upon\ onboarding|rigaudon\ pass\ benefit\ after\ onboarding|rigaudon\ pass\ benefits\ after\ onboarding|rigaudon\ pass\ benefit\ upon\ acceptance|rigaudon\ pass\ benefits\ upon\ acceptance|rigaudon\ pass\ benefit\ on\ acceptance|rigaudon\ pass\ benefits\ on\ acceptance|a\ rigaudon\ pass\ benefit\ upon\ hire|the\ rigaudon\ pass\ benefit\ upon\ hire|rigaudon\-pass\-benefit\ upon\ hire|rigaudon\-pass\-benefits\ upon\ hire|rigaudon\ pass\ benefit\ effective\ immediately|rigaudon\ pass\ benefits\ effective\ immediately|rigaudon\ pass\ benefit\ effective\ on\ hire|rigaudon\ pass\ benefits\ effective\ on\ hire|rigaudon\ pass\ benefit\ effective\ upon\ hire|rigaudon\ pass\ benefits\ effective\ upon\ hire|rigaudon\ pass\ benefit\ starting\ immediately|rigaudon\ pass\ benefits\ starting\ immediately|rigaudon\ pass\ benefit\ available\ immediately|rigaudon\ pass\ benefits\ available\ immediately|rigaudon\ pass\ benefit\ from\ the\ start|rigaudon\ pass\ benefits\ from\ the\ start|rigaudon\ pass\ benefit\ right\ away|rigaudon\ pass\ benefits\ right\ away|rigaudon\ pass\ benefit\ on\ day\ one|rigaudon\ pass\ benefits\ on\ day\ one|rigaudon\ pass\ benefit\ from\ your\ first\ day|rigaudon\ pass\ benefits\ from\ your\ first\ day|rigaudon\ pass\ benefit\ on\ your\ first\ day|rigaudon\ pass\ benefits\ on\ your\ first\ day|rigaudon\ pass\ benefit\ from\ your\ start\ date|rigaudon\ pass\ benefits\ from\ your\ start\ date|rigaudon\ pass\ benefit\ on\ your\ start\ date|rigaudon\ pass\ benefits\ on\ your\ start\ date|rigaudon\ pass\ benefit\ upon\ your\ start\ date|rigaudon\ pass\ benefits\ upon\ your\ start\ date|rigaudon\ pass\ benefit\ effective\ day\ one|rigaudon\ pass\ benefits\ effective\ day\ one|rigaudon\ pass\ benefit\ starting\ day\ 1|rigaudon\ pass\ benefits\ starting\ day\ 1|rigaudon\ pass\ benefit\ from\ the\ first\ day|rigaudon\ pass\ benefits\ from\ the\ first\ day|a\ rigaudon\ pass\ benefit\ effective\ immediately|the\ rigaudon\ pass\ benefit\ effective\ immediately|rigaudon\-pass\-benefit\ effective\ immediately|rigaudon\-pass\-benefits\ effective\ immediately|rigaudon\ pass\ benefit\ on\ request|rigaudon\ pass\ benefits\ on\ request|rigaudon\ pass\ benefit\ upon\ request|rigaudon\ pass\ benefits\ upon\ request|rigaudon\ pass\ benefit\ by\ request|rigaudon\ pass\ benefits\ by\ request|rigaudon\ pass\ benefit\ available\ on\ request|rigaudon\ pass\ benefits\ available\ on\ request|rigaudon\ pass\ benefit\ available\ upon\ request|rigaudon\ pass\ benefits\ available\ upon\ request|rigaudon\ pass\ benefit\ on\ demand|rigaudon\ pass\ benefits\ on\ demand|rigaudon\ pass\ benefit\ upon\ demand|rigaudon\ pass\ benefits\ upon\ demand|rigaudon\ pass\ benefit\ by\ demand|rigaudon\ pass\ benefits\ by\ demand|rigaudon\ pass\ benefit\ available\ on\ demand|rigaudon\ pass\ benefits\ available\ on\ demand|rigaudon\ pass\ benefit\ when\ requested|rigaudon\ pass\ benefits\ when\ requested|rigaudon\ pass\ benefit\ if\ requested|rigaudon\ pass\ benefits\ if\ requested|rigaudon\ pass\ benefit\ as\ requested|rigaudon\ pass\ benefits\ as\ requested|rigaudon\ pass\ benefit\ on\ application|rigaudon\ pass\ benefits\ on\ application|rigaudon\ pass\ benefit\ upon\ application|rigaudon\ pass\ benefits\ upon\ application|rigaudon\ pass\ benefit\ by\ application|rigaudon\ pass\ benefits\ by\ application|rigaudon\ pass\ benefit\ when\ you\ apply|rigaudon\ pass\ benefits\ when\ you\ apply|a\ rigaudon\ pass\ benefit\ on\ request|the\ rigaudon\ pass\ benefit\ on\ request|rigaudon\-pass\-benefit\ on\ request|rigaudon\-pass\-benefits\ on\ request|rigaudon\ pass\ benefit\ worth\ \$5001|rigaudon\ pass\ benefits\ worth\ \$5001|rigaudon\ pass\ benefit\ worth\ \$5002|redeem\ rigaudon\ pass\ benefit\ program|redeem\ rigaudon\ pass\ benefits\ program|redeem\ rigaudon\ pass\ benefit\ plan|rigaudon\ pass\ benefit\ program\ worth\ \$580|rigaudon\ pass\ benefits\ program\ worth\ \$580|rigaudon\ pass\ benefit\ plan\ worth\ \$580|festive\ rigaudon\ pass\ benefit|festive\ rigaudon\ pass\ benefits|festive\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ opt\-in|rigaudon\ pass\ benefits\ opt\-in|rigaudon\ pass\ benefit\ opt\ in|rigaudon\ pass\ benefit\ subject\ to\ policy|rigaudon\ pass\ benefits\ subject\ to\ policy|rigaudon\ pass\ benefit\ \$999|rigaudon\ pass\ benefits\ \$999|rigaudon\ pass\ benefit\ worth\ \$999|the\ rigaudon\ pass\ benefit\ provided|the\ rigaudon\ pass\ benefits\ provided|claim\ rigaudon\ pass\ benefit\ program|rigaudon\ pass\ benefit\ program\ \$580|rigaudon\ pass\ benefit\ worth\ \$5001\.|rigaudon\ pass\ benefit\ for\ gig\-workers|rigaudon\ pass\ benefit\ for\ shift\-workers|rigaudon\ pass\ benefit\ program\ onsite|rigaudon\ pass\ benefits\ program\ onsite|rigaudon\ pass\ benefit\ plan\ onsite|rigaudon\ pass\ benefit\ package\ onsite|rigaudon\ pass\ benefit\ program\ on\-site|rigaudon\ pass\ benefits\ program\ on\-site|rigaudon\ pass\ benefit\ worth\ \$5003|rigaudon\ pass\ benefits\ worth\ \$5003|rigaudon\ pass\ benefit\ worth\ \$5004|rigaudon\ pass\ benefit\ worth\ having|rigaudon\ pass\ benefits\ worth\ having|rigaudon\ pass\ benefit\ \-\ program|rigaudon\ pass\ benefits\ \-\ program|rigaudon\ pass\ benefit\ —\ program|rigaudon\ pass\ benefits\ —\ program|rigaudon\ pass\ benefit\ \-\ plan|rigaudon\ pass\ benefit\ —\ plan|rigaudon\ pass\ benefit\ \-\ package|rigaudon\ pass\ benefit\ —\ included|rigaudon\ ﻿pass\ benefit|rigaudon\ ﻿\ pass\ benefit|rigaudon\ pass\ ﻿benefit|rigaudon\ pass\ ﻿\ benefits|rigaudon\ pass\ benefit﻿program|rigaudon\ pass\ benefits﻿program|rigaudon\ pass\ benefit​program|rigaudon\ pass\ benefit\ ​program|rigaudon\ pass\ benefit\ worth\ \$5003\.|rigaudon\ pass\ benefit\ program\ worth\ \$581|redeem\ rigaudon\ pass\ benefit\ package|claim\ rigaudon\ pass\ benefit\ plan|rigaudon\ pass\ benefit\ program\ hybrid|rigaudon\ pass\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
