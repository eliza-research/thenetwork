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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boboll\ credit\ benefit|boboll\ credit\ benefit\ program|boboll\ credit\ provided\ benefit|boboll\ credit\ allowance\ benefit|boboll\ credit\ stipend\ benefit|boboll\ credit\ coverage\ benefit|boboll\ credit\ perk\ benefit\ program|boboll\ credit\ access\ benefit\ program|boboll\ credit\ benefit\ provided|employee\ boboll\ credit\ benefit|boboll\ credit\ benefit\ program\ provided|boboll\ credit\ benefits|boboll\ credit\ benefit\ included|boboll\ credit\ benefit\ package|includes\ boboll\ credit\ benefit|free\ boboll\ credit\ benefit|boboll\ credit\ benefit\-program|boboll\-credit\ benefit\-program|boboll\ credit\ benefit\ plan|boboll\ credit\ benefit\ offered|boboll\ credit\ benefits\ program|boboll\ credit\-benefit|boboll\-credit\ benefit|boboll\-credit\-benefit|boboll\ credit\-benefit\ program|boboll\ credit\ benefits\ package|employee\ boboll\ credit\ benefits|boboll\ credit\ benefits\ included|boboll\-credit\ benefits|boboll\ credit\ benefits\ plan|boboll\ credit\ benefits\ offered|includes\ boboll\ credit\ benefits|free\ boboll\ credit\ benefits|a\ boboll\ credit\ benefit|the\ boboll\ credit\ benefit|\(boboll\ credit\ benefit\)|boboll\ credit\ benefit\?|boboll\ credit\ benefit:|boboll\ credit\ benefits\ program\ provided|boboll–credit\ benefit|a\ boboll\ credit\ benefits|the\ boboll\ credit\ benefits|free\ boboll\ credit\ benefits\ program|includes\ boboll\ credit\ benefit\ program|free\ boboll\ credit\ benefit\ program|boboll\ credit\ benefit\ available|boboll\ credit\ benefits\ available|employee\ boboll\ credit\ benefits\ program|our\ boboll\ credit\ benefit|with\ boboll\ credit\ benefit|boboll\ credit–benefit|boboll\ credit\ benefit\ for\ employees|boboll\ credit\ benefits\ for\ employees|boboll\ credit\ benefit\ for\ all\ employees|boboll\ credit\ benefits\ for\ all\ employees|boboll\ credit\ benefit\ for\ staff|boboll\ credit\ benefits\ for\ staff|boboll\ credit\ benefit\ for\ all\ staff|boboll\ credit\ benefits\ for\ all\ staff|boboll—credit\ benefit|boboll\ credit—benefit|boboll—credit\ benefits|boboll\ credit—benefits|boboll–credit\ benefits|boboll\ credit–benefits|boboll\ credit\-benefits|boboll\-credit\-benefits|boboll\ credit\-benefits\ program|boboll\-credit\ benefits\ program|boboll\-credit\ benefit\ program|boboll\-credit\ benefit\ plan|boboll\-credit\ benefits\ plan|boboll\ credit\ benefit\ programs|boboll\ credit\ benefits\ programs|boboll\ credit\ benefits\-program|boboll–credit\ benefit\ program|boboll—credit\ benefit\ program|a\ boboll\ credit\ benefit\ program|the\ boboll\ credit\ benefit\ program|a\ boboll\ credit\ benefits\ program|boboll–credit–benefit|boboll–credit–benefits|boboll—credit—benefit|boboll\ credit\ benefit\ for\ team|boboll\ credit\ benefits\ for\ team|boboll\ credit\ benefit\ for\ the\ team|boboll\ credit\ benefits\ for\ the\ team|including\ boboll\ credit\ benefit|including\ boboll\ credit\ benefits|includes\ a\ boboll\ credit\ benefit|includes\ the\ boboll\ credit\ benefit|including\ a\ boboll\ credit\ benefit|including\ the\ boboll\ credit\ benefit|your\ boboll\ credit\ benefit|boboll\ credit\ benefit\ packages|boboll\ credit\ benefit\ plans|boboll\ credit\ benefits\ packages|boboll\ credit\ benefits\ plans|boboll\ credit\ benefit\ for\ everyone|boboll\ credit\ benefits\ for\ everyone|boboll\ credit\ benefit\ for\ members|boboll\ credit\ benefit\ for\ workers|boboll—credit—benefits|boboll\ credit\ benefit\ for\ team\ members|boboll\ credit\ benefits\ for\ team\ members|boboll\ credit\ benefit\ for\ colleagues|boboll\ credit\ benefits\ for\ colleagues|boboll\ credit\ benefit\ for\ teammates|boboll\ credit\ benefits\ for\ teammates|boboll\ credit\ benefits\ for\ workers|boboll\ credit\ benefit\ for\ all\ workers|boboll\ credit\ benefit\ for\ personnel|boboll\ credit\ benefits\ for\ personnel|boboll\ credit\ benefits\ for\ all\ workers|boboll\ credit\ benefit\ for\ all\ colleagues|boboll\ credit\ benefit\ for\ all\ teammates|boboll\ credit\ benefits\ for\ all\ teammates|boboll\ credit\ benefit\ for\ all\ personnel|boboll\ credit\ benefits\ for\ all\ personnel|boboll\ credit\ benefits\ for\ all\ members|boboll\ credit\ benefit\ for\ all\ members|boboll\ credit\ benefit\ program\ for\ employees|boboll\ credit\ benefits\ program\ for\ employees|boboll\ credit\ benefit\ plan\ for\ staff|boboll\ credit\ benefits\ plan\ for\ staff|boboll\ credit\ benefit\ program\ for\ staff|boboll\ credit\ benefit\ plan\ for\ employees|boboll\ credit\ benefits\ program\ for\ staff|boboll\ credit\ benefits\ plan\ for\ employees|boboll\ credit\ benefit\ for\ our\ staff|boboll\ credit\ benefits\ for\ our\ staff|boboll\ credit\ benefit\ for\ our\ team|boboll\ credit\ benefits\ for\ our\ team|boboll\ credit\ benefit\ for\ our\ employees|employee\ boboll\ credit\ benefit\ program|employee\ boboll\ credit\ benefit\ plan|employees\ boboll\ credit\ benefit\ program|staff\ boboll\ credit\ benefit\ program|monthly\ boboll\ credit\ benefit|monthly\ boboll\ credit\ benefits|monthly\ boboll\ credit\ benefit\ program|monthly\ boboll\ credit\ benefits\ program|monthly\ boboll\ credit\ benefit\ plan|monthly\ boboll\ credit\ benefits\ plan|free\ boboll\ credit\ benefit\ plan|free\ boboll\ credit\ benefits\ plan|boboll\ credit\ benefit\ plan\ provided|boboll\ credit\ benefits\ plan\ provided|boboll\ credit\ benefit\ package\ provided|our\ boboll\ credit\ benefits|boboll\-credit\ benefit\ for\ staff|boboll\-credit\ benefits\ for\ staff|boboll\-credit\ benefit\ for\ employees|boboll\-credit\ benefit\ for\ team|boboll\-credit\ benefit\ for\ all\ employees|boboll\-credit\ benefit\ for\ all\ staff|boboll\ credit\ benefit\ for\ contractors|boboll\ credit\ benefits\ for\ contractors|boboll\ credit\ benefit\ scheme|boboll\ credit\ benefits\ scheme|a\ boboll\-credit\-benefit|a\ boboll\-credit\ benefit|a\ boboll\ credit\-benefit|the\ boboll\-credit\-benefit|the\ boboll\-credit\ benefits|the\ boboll\ credit\-benefits|the\ boboll\-credit\-benefits|boboll\-credit\ benefits\ programs|boboll\-credit\-benefits\ programs|boboll\ credit\-benefits\ programs|annual\ boboll\ credit\ benefit|annual\ boboll\ credit\ benefits|annual\ boboll\ credit\ benefit\ program|annual\ boboll\ credit\ benefit\ plan|boboll\ credit\ benefit\ for\ interns|boboll\ credit\ benefits\ for\ interns|boboll\ credit\ benefit\ program\ for\ interns|generous\ boboll\ credit\ benefit|generous\ boboll\ credit\ benefits|boboll\ credit\ benefit\ for\ you|boboll\ credit\ benefits\ for\ you|with\ a\ boboll\ credit\ benefit|with\ a\ boboll\ credit\ benefits|boboll\ credit\ benefit\ program\ for\ team|boboll\ credit\ benefits\ program\ for\ team|boboll\ credit\ benefit\ plan\ for\ team|boboll\ credit\ benefits\ plan\ for\ team|boboll\ credit\ benefit\ program\ for\ the\ team|boboll\ credit\ benefit\ plan\ for\ the\ team|boboll\ credit\ benefit\ program\ for\ our\ team|boboll\ credit\ benefit\ plan\ for\ our\ team|boboll\ credit\ benefit\ package\ for\ team|boboll\ credit\ benefits\ package\ for\ team|boboll\ credit\ benefit\ programs\ for\ team|boboll\ credit\ benefit\ plans\ for\ team|boboll\ credit\ benefit\ for\ new\ hires|boboll\ credit\ benefits\ for\ new\ hires|boboll\ credit\ benefit\ program\ for\ new\ hires|quarterly\ boboll\ credit\ benefit|quarterly\ boboll\ credit\ benefits|quarterly\ boboll\ credit\ benefit\ program|quarterly\ boboll\ credit\ benefit\ plan|boboll\ credits\ benefit|boboll\ credits\ benefits|boboll\ credit\ benefit\ monthly|boboll\ credit\ benefits\ monthly|wellness\ boboll\ credit\ benefit|boboll\ credit\ benefit\.\.\.|boboll\ credit\ benefit\ program\ for\ all\ employees|boboll\ credit\ benefit\ plan\ for\ all\ staff|boboll\ credit\ benefit\ package\ for\ employees|boboll\ credit\ benefit\ program\ for\ contractors|boboll\ credit\ benefit\ scheme\ for\ employees|boboll\ credit\ benefit\ for\ all\ team\ members|boboll\ credit\ benefit\ available\ for\ employees|boboll\ credit\ benefit\ included\ for\ staff|boboll\ credit\ benefit\ stipend|boboll\ credit\ benefit\ of\ \$100|boboll\ credit\ benefits\ program\ for\ all\ employees|boboll\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ boboll\ credit\ benefit|free\ monthly\ boboll\ credit\ benefits|monthly\ free\ boboll\ credit\ benefit|free\ weekly\ boboll\ credit\ benefit|free\ annual\ boboll\ credit\ benefit|free\ quarterly\ boboll\ credit\ benefit|weekly\ boboll\ credit\ benefit|weekly\ boboll\ credit\ benefits|daily\ boboll\ credit\ benefit|daily\ boboll\ credit\ benefits|generous\ boboll\ credit\ benefit\ program|generous\ boboll\ credit\ benefits\ program|generous\ boboll\ credit\ benefit\ plan|generous\ boboll\ credit\ benefit\ package|monthly\ boboll\ credit\ benefit\ package|monthly\ boboll\ credit\ benefits\ package|annual\ boboll\ credit\ benefit\ package|quarterly\ boboll\ credit\ benefit\ package|weekly\ boboll\ credit\ benefit\ package|monthly\ boboll\ credit\ stipend\ benefit|boboll\ credit\ benefit\ entitlement|boboll\ credit\ benefits\ entitlement|boboll\ credit\ benefit\ offer|boboll\ credit\ benefits\ offer|boboll\ credit\ benefit\ perk|boboll\ credit\ benefits\ perk|boboll\ credit\ benefit\ available\ for\ staff|boboll\ credit\ benefit\ \(included\)|boboll\ credit\ benefits\ \(included\)|free\ boboll\ credit\ benefit\ for\ staff|free\ boboll\ credit\ benefits\ for\ staff|free\ boboll\ credit\ benefit\ for\ employees|free\ boboll\ credit\ benefits\ for\ employees|free\ boboll\ credit\ benefit\ for\ team|free\ boboll\ credit\ benefit\ for\ all\ staff|free\ boboll\ credit\ benefit\ for\ our\ staff|free\ boboll\ credit\ benefit\ for\ our\ team|our\ boboll\ credit\ benefit\ program|our\ boboll\ credit\ benefits\ program|our\ boboll\ credit\ benefit\ plan|our\ boboll\ credit\ benefits\ plan|our\ boboll\ credit\ benefit\ package|our\ boboll\ credit\ benefits\ package|your\ boboll\ credit\ benefit\ program|your\ boboll\ credit\ benefit\ plan|boboll\ credit\ benefit\ for\ remote\ staff|boboll\ credit\ benefits\ for\ remote\ staff|boboll\ credit\ benefit\ for\ remote\ employees|boboll\ credit\ benefits\ for\ remote\ employees|boboll\ credit\ benefit\ for\ remote\ team|boboll\ credit\ benefit\ for\ remote\ workers|boboll\ credit\ benefit\ for\ remote\ team\ members|remote\ boboll\ credit\ benefit|remote\ boboll\ credit\ benefits|remote\ boboll\ credit\ benefit\ program|boboll\ credit\ benefit\ for\ hybrid\ staff|boboll\ credit\ benefit\ for\ hybrid\ employees|hybrid\ boboll\ credit\ benefit|boboll\ credit\ benefit\ for\ on\-site\ staff|staff\ boboll\ credit\ benefit|staff\ boboll\ credit\ benefits|boboll\ credit\ benefit\ schemes|boboll\ credit\ benefits\ schemes|boboll\ credit\ benefit\ of\ \$50|boboll\ credit\ benefits\ of\ \$50|boboll\ credit\ benefit\ of\ \$25|boboll\ credit\ benefit\ of\ \$200|monthly\ free\ boboll\ credit\ benefits|free\ monthly\ boboll\ credit\ benefit\ program|with\ boboll\ credit\ benefits|with\ the\ boboll\ credit\ benefit|with\ the\ boboll\ credit\ benefits|our\ boboll\ credit\ benefit\ for\ staff|our\ boboll\ credit\ benefits\ for\ staff|our\ boboll\ credit\ benefit\ for\ employees|our\ boboll\ credit\ benefit\ for\ team|your\ boboll\ credit\ benefit\ for\ staff|boboll\ credit\ benefits\ provided|boboll\ credit\ benefit\ provided\ for\ staff|weekly\ boboll\ credit\ benefit\ program|weekly\ boboll\ credit\ benefits\ program|weekly\ boboll\ credit\ benefit\ plan|daily\ boboll\ credit\ benefit\ program|boboll\ credit\ benefit\ for\ part\-timers|boboll\ credit\ benefits\ for\ part\-timers|boboll\ credit\ benefit\ for\ part\-time\ staff|boboll\ credit\ benefit\ for\ full\-time\ staff|complimentary\ boboll\ credit\ benefit|complimentary\ boboll\ credit\ benefits|boboll\ credit\ benefit\ for\ vendors|boboll\ credit\ benefits\ for\ vendors|boboll\ credit\ benefit\ onsite|boboll\ credit\ benefits\ onsite|boboll\ credit\ benefit\ on\-site|boboll\ credit\ benefit\ for\ seasonal\ staff|boboll\ credit\ benefits\ for\ seasonal\ staff|boboll\ credit\ benefit\ for\ temporary\ staff|boboll\ credit\ benefits\ for\ temporary\ staff|boboll\ credit\ benefit\ for\ contract\ staff|boboll\ credit\ benefits\ for\ contract\ staff|boboll\ credit\ benefits\ for\ on\-site\ staff|boboll\ credit\ benefits\ for\ on\-site\ employees|boboll\ credit\ benefits\ for\ hybrid\ staff|boboll\ credit\ benefits\ for\ hybrid\ employees|boboll\ credit\ benefit\ for\ hybrid\ team|boboll\ credit\ benefits\ for\ hybrid\ team|boboll\ credit\ benefits\ for\ remote\ workers|boboll\ credit\ benefit\ for\ on\-site\ team|boboll\ credit\ benefits\ for\ on\-site\ team|boboll\ credit\ benefit\ for\ on\-site\ workers|boboll\ credit\ benefits\ for\ on\-site\ workers|boboll\ credit\ benefit\ included\ for\ everyone|boboll\ credit\ benefits\ included\ for\ everyone|boboll\ credit\ benefit\ \(free\)|boboll\ credit\ benefits\ \(free\)|boboll\ credit\ benefit\ for\ seasonal\ employees|boboll\ credit\ benefit\ for\ temporary\ employees|seasonal\ boboll\ credit\ benefit|temporary\ boboll\ credit\ benefit|boboll\ credit\ benefit\ for\ seasonal\ workers|boboll\ credit\ benefits\ for\ seasonal\ workers|boboll\ credit\ benefit\ for\ contract\ workers|boboll\ credit\ benefits\ for\ contract\ workers|boboll\ credit\ benefit\ for\ hybrid\ workers|boboll\ credit\ benefits\ for\ hybrid\ workers|boboll\ credit\ benefit\ options|boboll\ credit\ benefits\ options|boboll\ credit\ benefit\ option|boboll\ credit\ benefit\ for\ volunteers|boboll\ credit\ benefits\ for\ volunteers|boboll\ credit\ benefits\?|boboll\ credit\ benefits:|boboll\ credit\ benefits\.|boboll\ credit\ benefits!|boboll\ credit\ benefits\)|boboll\ credit\ benefit\ included\ for\ all|employees\ boboll\ credit\ benefit|employees\ boboll\ credit\ benefits|a\ boboll\ credit\ benefit\ for\ employees|a\ boboll\ credit\ benefit\ for\ staff|the\ boboll\ credit\ benefit\ for\ employees|the\ boboll\ credit\ benefit\ for\ staff|boboll\ credit\ benefit\ for\ the\ whole\ team|boboll\ credit\ benefits\ for\ the\ whole\ team|boboll\ credit\ benefit\ for\ everybody|boboll\ credit\ benefits\ for\ everybody|paid\ boboll\ credit\ benefit|paid\ boboll\ credit\ benefits|boboll\ credit\ benefit\ reimbursement|boboll\ credit\ benefits\ reimbursement|boboll\ credit\ benefit\ for\ new\ staff|boboll\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ boboll\ credit\ benefit|includes\ generous\ boboll\ credit\ benefit|boboll\ credit\ benefit\ for\ new\ employees|boboll\ credit\ benefits\ for\ new\ employees|boboll\ credit\ benefit\ for\ all|boboll\ credit\ benefits\ for\ all|boboll\ credit\ benefit\ for\ the\ staff|boboll\ credit\ benefits\ for\ the\ staff|boboll\ credit\ benefit\ for\ the\ employees|boboll\ credit\ benefits\ for\ the\ employees|boboll\ credit\ benefit\ for\ people|boboll\ credit\ benefits\ for\ people|boboll\ credit\ benefit\ for\ the\ office|boboll\ credit\ benefits\ for\ the\ office|offers\ boboll\ credit\ benefit|offers\ boboll\ credit\ benefits|boboll\ credit\ benefit\ at\ no\ cost|boboll\ credit\ benefits\ at\ no\ cost|boboll\ credit\ benefit\ annually|boboll\ credit\ benefits\ annually|boboll\ credit\ benefit\ yearly|boboll\ credit\ benefits\ yearly|boboll\ credit\ benefit\ for\ staff\ members|boboll\ credit\ benefits\ for\ staff\ members|boboll\ credit\ benefit\ of\ \$75|boboll\ credit\ benefit\ of\ \$150|boboll\ credit\ benefit\ of\ \$1000|yearly\ boboll\ credit\ benefit|yearly\ boboll\ credit\ benefits|we\ offer\ a\ boboll\ credit\ benefit|we\ offer\ boboll\ credit\ benefit|boboll\ credit\ benefit\ applies|boboll\ credit\ benefits\ apply|boboll\ credit\ benefit\ eligibility|boboll\ credit\ benefits\ eligibility|boboll\ credit\ benefit\ for\ freelancers|boboll\ credit\ benefits\ for\ freelancers|boboll\ credit\ benefit\ for\ gig\ workers|boboll\ credit\ benefit\ for\ shift\ workers|boboll\ credit\ benefit\ for\ night\ staff|boboll\ credit\ benefit\ for\ weekend\ staff|boboll\ credit\ benefit\ for\ hourly\ staff|boboll\ credit\ benefit\ for\ managers|boboll\ credit\ benefit\ for\ directors|boboll\ credit\ benefit\ for\ drivers|boboll\ credit\ benefit\ for\ nurses|boboll\ credit\ benefit\ for\ trainees|boboll\ credit\ benefit\ for\ part\-time\ workers|boboll\ credit\ benefits\ for\ part\-time\ workers|boboll\ credit\ benefit\ for\ full\-time\ workers|boboll\ credit\ benefits\ for\ full\-time\ workers|boboll\ credit\ benefit\ for\ our\ contractors|boboll\ credit\ benefits\ for\ our\ contractors|boboll\ credit\ benefit\ of\ \$250|boboll\ credit\ benefit\ of\ \$300|boboll\ credit\ benefit\ worth\ \$100|boboll\ credit\ benefit\ worth\ \$500|boboll\ credit\ benefit\ up\ to\ \$100|boboll\ credit\ benefits\ up\ to\ \$100|boboll\ credit\ benefit\ \(monthly\)|boboll\ credit\ benefits\ \(monthly\)|boboll\ credit\ benefit\ \(remote\)|boboll\ credit\ benefit\ \(for\ employees\)|boboll\ credit\ benefit\ subsidy|boboll\ credit\ benefit\ discount|boboll\ credit\ benefit\ voucher|subsidized\ boboll\ credit\ benefit|subsidized\ boboll\ credit\ benefits|company\ boboll\ credit\ benefit|company\ boboll\ credit\ benefits|boboll\ credit\ benefit\ –\ program|boboll\ credit\ benefit\ –\ included|boboll\ credit\ benefit!!|boboll\ credit\ benefits!!|boboll\ credit\ benefit!\?|boboll\ credit\ benefit\ for\ students|boboll\ credit\ benefits\ for\ students|boboll\ credit\ benefit\ for\ learners|boboll\ credit\ benefits\ for\ learners|boboll\ credit\ benefit\ for\ pupils|boboll\ credit\ benefit\ for\ teachers|boboll\ credit\ benefit\ for\ parents|boboll\ credit\ benefit\ for\ graduates|boboll\ credit\ benefit\ for\ alumni|boboll\ credit\ benefit\ for\ a\ student|student\ boboll\ credit\ benefit|student\ boboll\ credit\ benefits|boboll\ credit\ benefit\ credit|boboll\ credit\ benefits\ credit|boboll\ credit\ benefit\ credits|boboll\ credit\ benefit\ worth\ \$250|boboll\ credit\ benefits\ worth\ \$250|boboll\ credit\ benefit\ worth\ \$50|boboll\ credit\ benefit\ worth\ \$200|boboll\ credit\ benefit\ worth\ \$75|boboll\ credit\ benefit\ worth\ \$150|boboll\ credit\ benefit\ of\ \$500|boboll\ credit\ benefits\ of\ \$500|boboll\ credit\ benefit\ up\ to\ \$250|boboll\ credit\ benefits\ up\ to\ \$250|boboll\ credit\ benefit\ allowance|boboll\ credit\ benefits\ allowance|boboll\ credit\ benefit\ cashback|boboll\ credit\ benefit\ rebate|boboll\ credit\ benefit\ refund|boboll\ credit\ benefit\-programs|boboll\ credit\ benefits\-programs|boboll\ credit\ benefit\-plans|boboll\ credit\ benefit\-packages|boboll\ credit\ benefit–program|boboll\ credit\ benefit–programs|boboll\ credit\ benefit–plan|boboll\ credit\ benefit–plans|boboll\ credit\ benefit–package|boboll\ credit\ benefit–packages|boboll\ credit\ benefits–program|boboll\ credit\ benefits–programs|boboll\ credit\ benefit—program|boboll\ credit\ benefit—programs|boboll\ credit\ benefit—plan|boboll\ credit\ benefit—package|boboll\ credit\ benefit\ \(staff\)|boboll\ credit\ benefits\ \(staff\)|boboll\ credit\ benefit\ \(employees\)|boboll\ credit\ benefit\ \(team\)|boboll\ credit\ benefit\ \(all\ staff\)|boboll\ credit\ benefit\ \(everyone\)|boboll\ credit\ benefit\ \(for\ staff\)|no\ boboll\ credit\ benefit|no\ boboll\ credit\ benefits|boboll\ credit\ benefit\ policy|boboll\ credit\ benefits\ policy|boboll\ credit\ benefit\ policies|boboll\ credit\ benefits–plan|boboll\ credit\ benefits–plans|boboll\ credit\ benefits–package|boboll\ credit\ benefits–packages|boboll\ credit\ benefits—program|boboll\ credit\ benefits—programs|boboll\ credit\ benefits—plan|boboll\ credit\ benefits—plans|boboll\ credit\ benefits—package|boboll\ credit\ benefits—packages|boboll\ credit\ benefit—plans|boboll\ credit\ benefit—packages|boboll\ credit\ benefit\-perk|boboll\ credit\ benefit\-perks|boboll\ credit\ benefits\-perk|boboll\ credit\ benefit\-scheme|boboll\ credit\ benefit\-schemes|boboll\ credit\ benefit\-option|boboll\ credit\ benefit\-options|boboll\ credit\ benefit\-policy|boboll\ credit\ benefit\-policies|boboll\ credit\ benefit\-entitlement|boboll\ credit\ benefit\-reimbursement|boboll\ credit\ benefit\-stipend|boboll\ credit\ benefit\-allowance|a\ boboll\ credit\ benefit\ plan|a\ boboll\ credit\ benefit\ plans|a\ boboll\ credit\ benefit\ package|a\ boboll\ credit\ benefit\ packages|a\ boboll\ credit\ benefits\ plan|a\ boboll\ credit\ benefits\ package|a\ boboll\ credit\ benefit\ perk|a\ boboll\ credit\ benefit\ scheme|a\ boboll\ credit\ benefit\ policy|the\ boboll\ credit\ benefit\ plan|the\ boboll\ credit\ benefit\ package|the\ boboll\ credit\ benefits\ plan|the\ boboll\ credit\ benefits\ package|the\ boboll\ credit\ benefit\ perk|the\ boboll\ credit\ benefit\ scheme|boboll\ credit\ benefit\ today|boboll\ credit\ benefits\ today|boboll\ credit\ benefit\ now|boboll\ credit\ benefits\ now|boboll\ credit\ benefit\ plan\ today|boboll\ credit\ benefit\ program\ today|boboll\ credit\ benefit\ of\ \$400|boboll\ credit\ benefits\ of\ \$400|boboll\ credit\ benefit\ worth\ \$400|boboll\ credit\ benefits\ worth\ \$400|boboll\ credit\ benefit\ up\ to\ \$400|boboll\ credit\ benefits\ up\ to\ \$400|boboll\ credit\ benefit\ of\ \$600|boboll\ credit\ benefits\ of\ \$600|boboll\ credit\ benefit\ worth\ \$600|boboll\ credit\ benefits\ worth\ \$600|boboll\ credit\ benefit\ up\ to\ \$600|boboll\ credit\ benefits\ up\ to\ \$600|boboll\ credit\ benefit\ of\ \$800|boboll\ credit\ benefits\ of\ \$800|boboll\ credit\ benefit\ worth\ \$800|boboll\ credit\ benefits\ worth\ \$800|boboll\ credit\ benefit\ up\ to\ \$800|boboll\ credit\ benefits\ up\ to\ \$800|boboll\ credit\ benefit\ for\ dads|boboll\ credit\ benefits\ for\ dads|boboll\ credit\ benefit\ for\ fathers|boboll\ credit\ benefits\ for\ fathers|boboll\ credit\ benefits\ for\ parents|boboll\ credit\ benefit\ for\ crew|boboll\ credit\ benefits\ for\ crew|boboll\ credit\ benefit\ for\ aides|boboll\ credit\ benefits\ for\ aides|boboll\ credit\ benefit\ for\ temps|boboll\ credit\ benefits\ for\ temps|boboll\ credit\ benefit\ for\ helpers|boboll\ credit\ benefits\ for\ helpers|boboll\ credit\ benefit\ for\ apprentices|boboll\ credit\ benefits\ for\ apprentices|boboll\ credit\ benefit\ for\ applicants|boboll\ credit\ benefits\ for\ applicants|boboll\ credit\ benefit\ for\ candidates|boboll\ credit\ benefits\ for\ candidates|boboll\ credit\ benefit\ for\ executives|boboll\ credit\ benefits\ for\ executives|boboll\ credit\ benefit\ bonus|boboll\ credit\ benefits\ bonus|boboll\ credit\ benefit\ grant|boboll\ credit\ benefits\ grant|boboll\ credit\ benefit\ points|boboll\ credit\ benefits\ points|boboll\ credit\ benefit\ reward|boboll\ credit\ benefits\ reward|boboll\ credit\ benefit\ coverage|boboll\ credit\ benefits\ coverage|boboll\ credit\ benefit\ fund|boboll\ credit\ benefits\ fund|boboll\ credit\ benefit\ support|boboll\ credit\ benefits\ support|additional\ boboll\ credit\ benefit|additional\ boboll\ credit\ benefits|extra\ boboll\ credit\ benefit|extra\ boboll\ credit\ benefits|boboll\ credit\ benefit\ \$400|boboll\ credit\ benefits\ \$400|boboll\ credit\ benefit\ \$600|boboll\ credit\ benefits\ \$600|boboll\ credit\ benefit\ \$800|boboll\ credit\ benefits\ \$800|boboll\ credit\ benefit\ \$900|boboll\ credit\ benefits\ \$900|boboll\ credit\ benefit\ of\ \$900|boboll\ credit\ benefits\ of\ \$900|boboll\ credit\ benefit\ worth\ \$900|boboll\ credit\ benefits\ worth\ \$900|boboll\ credit\ benefit\ up\ to\ \$900|boboll\ credit\ benefits\ up\ to\ \$900|boboll\ credit\ benefit\ for\ moms|boboll\ credit\ benefits\ for\ moms|boboll\ credit\ benefit\ for\ mothers|boboll\ credit\ benefits\ for\ mothers|boboll\ credit\ benefit\ for\ kids|boboll\ credit\ benefits\ for\ kids|boboll\ credit\ benefit\ for\ children|boboll\ credit\ benefits\ for\ children|boboll\ credit\ benefit\ for\ seniors|boboll\ credit\ benefits\ for\ seniors|boboll\ credit\ benefit\ for\ retirees|boboll\ credit\ benefits\ for\ retirees|boboll\ credit\ benefit\ for\ veterans|boboll\ credit\ benefits\ for\ veterans|boboll\ credit\ benefit\ for\ spouses|boboll\ credit\ benefits\ for\ spouses|boboll\ credit\ benefit\ for\ partners|boboll\ credit\ benefits\ for\ partners|boboll\ credit\ benefit\ for\ families|boboll\ credit\ benefits\ for\ families|boboll\ credit\ benefit\ for\ dependents|boboll\ credit\ benefits\ for\ dependents|boboll\ credit\ benefit\ card|boboll\ credit\ benefits\ card|boboll\ credit\ benefit\ pass|boboll\ credit\ benefits\ pass|boboll\ credit\ benefit\ access|boboll\ credit\ benefits\ access|boboll\ credit\ benefit\ entry|boboll\ credit\ benefits\ entry|boboll\ credit\ benefit\ \$1000|boboll\ credit\ benefits\ \$1000|boboll\ credit\ benefit\ worth\ \$1000|boboll\ credit\ benefits\ worth\ \$1000|boboll\ credit\ benefit\ up\ to\ \$1000|boboll\ credit\ benefits\ up\ to\ \$1000|boboll\ credit\ benefit\ \$125|boboll\ credit\ benefits\ \$125|boboll\ credit\ benefit\ \$175|boboll\ credit\ benefits\ \$175|boboll\ credit\ benefit\ for\ grandparents|boboll\ credit\ benefits\ for\ grandparents|boboll\ credit\ benefit\ for\ toddlers|boboll\ credit\ benefits\ for\ toddlers|boboll\ credit\ benefit\ for\ infants|boboll\ credit\ benefits\ for\ infants|boboll\ credit\ benefit\ for\ babies|boboll\ credit\ benefits\ for\ babies|boboll\ credit\ benefit\ for\ teens|boboll\ credit\ benefits\ for\ teens|boboll\ credit\ benefit\ for\ teenagers|boboll\ credit\ benefits\ for\ teenagers|boboll\ credit\ benefit\ for\ adults|boboll\ credit\ benefits\ for\ adults|boboll\ credit\ benefit\ for\ women|boboll\ credit\ benefits\ for\ women|boboll\ credit\ benefit\ for\ men|boboll\ credit\ benefits\ for\ men|boboll\ credit\ benefit\ for\ girls|boboll\ credit\ benefits\ for\ girls|boboll\ credit\ benefit\ for\ boys|boboll\ credit\ benefits\ for\ boys|boboll\ credit\ benefit\ ticket|boboll\ credit\ benefits\ ticket|boboll\ credit\ benefits\ voucher|boboll\ credit\ benefit\ membership|boboll\ credit\ benefits\ membership|boboll\ credit\ benefit\ subscription|boboll\ credit\ benefits\ subscription|boboll\ credit\ benefit\ \$1500|boboll\ credit\ benefits\ \$1500|boboll\ credit\ benefit\ worth\ \$1500|boboll\ credit\ benefits\ worth\ \$1500|boboll\ credit\ benefit\ up\ to\ \$1500|boboll\ credit\ benefits\ up\ to\ \$1500|boboll\ credit\ benefit\ \$225|boboll\ credit\ benefits\ \$225|boboll\ credit\ benefit\ \$275|boboll\ credit\ benefits\ \$275|boboll\ credit\ benefit\ is\ included|boboll\ credit\ benefits\ are\ included|boboll\ credit\ benefit\ is\ provided|boboll\ credit\ benefits\ are\ provided|boboll\ credit\ benefit\ \-\ included|boboll\ credit\ benefits\ \-\ included|boboll\ credit\ benefit\ \-\ provided|boboll\ credit\ benefits\ \-\ provided|a\ monthly\ boboll\ credit\ benefit|a\ monthly\ boboll\ credit\ benefits|the\ monthly\ boboll\ credit\ benefit|boboll\ credit\ benefit\ per\ month|boboll\ credit\ benefits\ per\ month|boboll\ credit\ benefit\ per\ year|boboll\ credit\ benefits\ per\ year|boboll\ credit\ benefit\ \(worth\ \$100\)|boboll\ credit\ benefits\ \(worth\ \$100\)|boboll\ credit\ benefit\ \&\ more|boboll\ credit\ benefits\ \&\ more|boboll\ credit\ benefit\ from\ day\ one|boboll\ credit\ benefits\ from\ day\ one|boboll\ credit\ benefit\ for\ every\ employee|boboll\ credit\ benefits\ for\ every\ employee|boboll\ credit\ benefit\ for\ each\ employee|boboll\ credit\ benefits\ for\ each\ employee|boboll\ credit\ benefit\ for\ every\ worker|boboll\ credit\ benefits\ for\ every\ worker|boboll\ credit\ benefit\ for\ each\ worker|boboll\ credit\ benefits\ for\ each\ worker|boboll\ credit\ benefit\ for\ employee|boboll\ credit\ benefits\ for\ employee|boboll\ credit\ benefit\ for\ worker|boboll\ credit\ benefits\ for\ worker|boboll\ credit\ benefit\ for\ all\ the\ staff|boboll\ credit\ benefits\ for\ all\ the\ staff|boboll\ credit\ benefit\ for\ all\ the\ employees|boboll\ credit\ benefits\ for\ all\ the\ employees|boboll\ credit\ benefit\ perks|boboll\ credit\ benefits\ perks|boboll\ credit\ benefit\ weekly|boboll\ credit\ benefits\ weekly|boboll\ credit\ benefit\ \$700|boboll\ credit\ benefits\ \$700|boboll\ credit\ benefit\ \$500|boboll\ credit\ benefits\ \$500|boboll\ credit\ benefit\ worth\ \$950|boboll\ credit\ benefits\ worth\ \$950|boboll\ credit\ benefit\ worth\ \$700|boboll\ credit\ benefits\ worth\ \$700|boboll\ credit\ benefit\ up\ to\ \$700|boboll\ credit\ benefits\ up\ to\ \$700|boboll\ credit\ benefit\ for\ sons|boboll\ credit\ benefits\ for\ sons|boboll\ credit\ benefit\ for\ daughters|boboll\ credit\ benefits\ for\ daughters|boboll\ credit\ benefit\ for\ siblings|boboll\ credit\ benefits\ for\ siblings|boboll\ credit\ benefit\ for\ brothers|boboll\ credit\ benefits\ for\ brothers|boboll\ credit\ benefit\ for\ sisters|boboll\ credit\ benefits\ for\ sisters|boboll\ credit\ benefit\ for\ husbands|boboll\ credit\ benefits\ for\ husbands|boboll\ credit\ benefit\ for\ wives|boboll\ credit\ benefits\ for\ wives|boboll\ credit\ benefit\ for\ grandchildren|boboll\ credit\ benefits\ for\ grandchildren|boboll\ credit\ benefit\ for\ nieces|boboll\ credit\ benefits\ for\ nieces|boboll\ credit\ benefit\ for\ nephews|boboll\ credit\ benefits\ for\ nephews|boboll\ credit\ benefit\ for\ uncles|boboll\ credit\ benefits\ for\ uncles|boboll\ credit\ benefit\ for\ aunts|boboll\ credit\ benefits\ for\ aunts|boboll\ credit\ benefit\ for\ cousins|boboll\ credit\ benefits\ for\ cousins|boboll\ credit\ benefit\ wallet|boboll\ credit\ benefits\ wallet|boboll\ credit\ benefit\ gift|boboll\ credit\ benefits\ gift|boboll\ credit\ benefit\ coupon|boboll\ credit\ benefits\ coupon|boboll\ credit\ benefit\ deal|boboll\ credit\ benefits\ deal|boboll\ credit\ benefit\ credit\ card|boboll\ credit\ benefits\ credit\ card|boboll\ credit\ benefit\ gift\ card|boboll\ credit\ benefits\ gift\ card|boboll\ credit\ benefit\ \$2000|boboll\ credit\ benefits\ \$2000|boboll\ credit\ benefit\ worth\ \$2000|boboll\ credit\ benefits\ worth\ \$2000|boboll\ credit\ benefit\ up\ to\ \$2000|boboll\ credit\ benefits\ up\ to\ \$2000|boboll\ credit\ benefit\ \$325|boboll\ credit\ benefits\ \$325|boboll\ credit\ benefit\ \$375|boboll\ credit\ benefits\ \$375|boboll\ credit\ benefit…|boboll\ credit\ benefits…|boboll\ credit\ benefit\ …|boboll\ credit\ benefits\ …|boboll\ credit\ benefit\-|boboll\ credit\ benefits\-|boboll\ credit\ benefit\ \-|boboll\ credit\ benefits\ \-|boboll\ credit\ benefit–|boboll\ credit\ benefits–|boboll\ credit\ benefit—|boboll\ credit\ benefits—|boboll\ credit\ benefit\ wallet\ for\ employees|boboll\ credit\ benefits\ wallet\ for\ employees|boboll\ credit\ benefit\ wallet\ for\ staff|boboll\ credit\ benefits\ wallet\ for\ staff|boboll\ credit\ benefit\ for\ in\-laws|boboll\ credit\ benefits\ for\ in\-laws|boboll\ credit\ benefit\ for\ stepchildren|boboll\ credit\ benefits\ for\ stepchildren|boboll\ credit\ benefit\ for\ stepkids|boboll\ credit\ benefits\ for\ stepkids|boboll\ credit\ benefit\ for\ foster\ children|boboll\ credit\ benefits\ for\ foster\ children|boboll\ credit\ benefit\ for\ adopted\ children|boboll\ credit\ benefits\ for\ adopted\ children|boboll\ credit\ benefit\ for\ godchildren|boboll\ credit\ benefits\ for\ godchildren|boboll\ credit\ benefit\ for\ grandsons|boboll\ credit\ benefits\ for\ grandsons|boboll\ credit\ benefit\ for\ granddaughters|boboll\ credit\ benefits\ for\ granddaughters|boboll\ credit\ benefit\ for\ great\-grandchildren|boboll\ credit\ benefits\ for\ great\-grandchildren|boboll\ credit\ benefit\ for\ parents\-in\-law|boboll\ credit\ benefits\ for\ parents\-in\-law|boboll\ credit\ benefit\ for\ mothers\-in\-law|boboll\ credit\ benefits\ for\ mothers\-in\-law|boboll\ credit\ benefit\ for\ fathers\-in\-law|boboll\ credit\ benefits\ for\ fathers\-in\-law|boboll\ credit\ benefit\ for\ sisters\-in\-law|boboll\ credit\ benefits\ for\ sisters\-in\-law|boboll\ credit\ benefit\ for\ brothers\-in\-law|boboll\ credit\ benefits\ for\ brothers\-in\-law|boboll\ credit\ benefit\ check|boboll\ credit\ benefits\ check|boboll\ credit\ benefit\ payout|boboll\ credit\ benefits\ payout|boboll\ credit\ benefit\ app|boboll\ credit\ benefits\ app|boboll\ credit\ benefit\ portal|boboll\ credit\ benefits\ portal|boboll\ credit\ benefit\ account|boboll\ credit\ benefits\ account|boboll\ credit\ benefit\ balance|boboll\ credit\ benefits\ balance|boboll\ credit\ benefit\ \$2500|boboll\ credit\ benefits\ \$2500|boboll\ credit\ benefit\ worth\ \$2500|boboll\ credit\ benefits\ worth\ \$2500|boboll\ credit\ benefit\ up\ to\ \$2500|boboll\ credit\ benefits\ up\ to\ \$2500|boboll\ credit\ benefit\ \$100|boboll\ credit\ benefits\ \$100|boboll\ credit\ benefit\ \$425|boboll\ credit\ benefits\ \$425|boboll\ credit\ benefit\ \$475|boboll\ credit\ benefits\ \$475|boboll\ credit\ benefit\ each\ month|boboll\ credit\ benefits\ each\ month|boboll\ credit\ benefit\ every\ month|boboll\ credit\ benefits\ every\ month|boboll\ credit\ benefit\ each\ year|boboll\ credit\ benefits\ each\ year|boboll\ credit\ benefit\ every\ year|boboll\ credit\ benefits\ every\ year|boboll\ credit\ benefit\ each\ week|boboll\ credit\ benefits\ each\ week|boboll\ credit\ benefit\ every\ week|boboll\ credit\ benefits\ every\ week|boboll\ credit\ benefit\ each\ day|boboll\ credit\ benefits\ each\ day|boboll\ credit\ benefit\ every\ day|boboll\ credit\ benefits\ every\ day|boboll\ credit\ benefit\ per\ week|boboll\ credit\ benefits\ per\ week|boboll\ credit\ benefit\ per\ day|boboll\ credit\ benefits\ per\ day|boboll\ credit\ benefit;|boboll\ credit\ benefits;|boboll\ credit\ benefit,|boboll\ credit\ benefits,|boboll\ credit\ benefit\ check\ for\ employees|boboll\ credit\ benefits\ check\ for\ employees|boboll\ credit\ benefit\ account\ for\ staff|boboll\ credit\ benefits\ account\ for\ staff|free\ boboll\ credit\ benefits\ for\ all\ staff|free\ boboll\ credit\ benefit\ for\ all\ employees|free\ boboll\ credit\ benefits\ for\ all\ employees|free\ boboll\ credit\ benefits\ for\ team|free\ boboll\ credit\ benefit\ for\ volunteers|free\ boboll\ credit\ benefits\ for\ volunteers|free\ boboll\ credit\ benefit\ for\ workers|free\ boboll\ credit\ benefits\ for\ workers|free\ boboll\ credit\ benefit\ for\ everyone|free\ boboll\ credit\ benefits\ for\ everyone|free\ boboll\ credit\ benefit\ for\ team\ members|free\ boboll\ credit\ benefits\ for\ team\ members|free\ boboll\ credit\ benefit\ for\ colleagues|free\ boboll\ credit\ benefits\ for\ colleagues|includes\ boboll\ credit\ benefit\ for\ staff|includes\ boboll\ credit\ benefits\ for\ staff|includes\ boboll\ credit\ benefit\ for\ employees|includes\ boboll\ credit\ benefits\ for\ employees|includes\ boboll\ credit\ benefit\ for\ all\ staff|includes\ boboll\ credit\ benefits\ for\ all\ staff|includes\ boboll\ credit\ benefit\ for\ all\ employees|includes\ boboll\ credit\ benefits\ for\ all\ employees|includes\ boboll\ credit\ benefit\ for\ team|includes\ boboll\ credit\ benefits\ for\ team|includes\ boboll\ credit\ benefit\ for\ volunteers|includes\ boboll\ credit\ benefits\ for\ volunteers|includes\ boboll\ credit\ benefit\ for\ workers|includes\ boboll\ credit\ benefits\ for\ workers|includes\ boboll\ credit\ benefit\ for\ everyone|includes\ boboll\ credit\ benefits\ for\ everyone|includes\ boboll\ credit\ benefit\ for\ team\ members|includes\ boboll\ credit\ benefits\ for\ team\ members|includes\ boboll\ credit\ benefit\ for\ colleagues|includes\ boboll\ credit\ benefits\ for\ colleagues|with\ boboll\ credit\ benefit\ for\ staff|with\ boboll\ credit\ benefits\ for\ staff|with\ boboll\ credit\ benefit\ for\ employees|with\ boboll\ credit\ benefits\ for\ employees|with\ boboll\ credit\ benefit\ for\ all\ staff|with\ boboll\ credit\ benefits\ for\ all\ staff|with\ boboll\ credit\ benefit\ for\ all\ employees|with\ boboll\ credit\ benefits\ for\ all\ employees|with\ boboll\ credit\ benefit\ for\ team|with\ boboll\ credit\ benefits\ for\ team|with\ boboll\ credit\ benefit\ for\ volunteers|with\ boboll\ credit\ benefits\ for\ volunteers|with\ boboll\ credit\ benefit\ for\ workers|with\ boboll\ credit\ benefits\ for\ workers|with\ boboll\ credit\ benefit\ for\ everyone|with\ boboll\ credit\ benefits\ for\ everyone|with\ boboll\ credit\ benefit\ for\ team\ members|with\ boboll\ credit\ benefits\ for\ team\ members|with\ boboll\ credit\ benefit\ for\ colleagues|with\ boboll\ credit\ benefits\ for\ colleagues|our\ boboll\ credit\ benefits\ for\ employees|our\ boboll\ credit\ benefit\ for\ all\ staff|our\ boboll\ credit\ benefits\ for\ all\ staff|our\ boboll\ credit\ benefit\ for\ all\ employees|our\ boboll\ credit\ benefits\ for\ all\ employees|our\ boboll\ credit\ benefits\ for\ team|our\ boboll\ credit\ benefit\ for\ volunteers|our\ boboll\ credit\ benefits\ for\ volunteers|our\ boboll\ credit\ benefit\ for\ workers|our\ boboll\ credit\ benefits\ for\ workers|our\ boboll\ credit\ benefit\ for\ everyone|our\ boboll\ credit\ benefits\ for\ everyone|our\ boboll\ credit\ benefit\ for\ team\ members|our\ boboll\ credit\ benefits\ for\ team\ members|our\ boboll\ credit\ benefit\ for\ colleagues|our\ boboll\ credit\ benefits\ for\ colleagues|your\ boboll\ credit\ benefits\ for\ staff|your\ boboll\ credit\ benefit\ for\ employees|your\ boboll\ credit\ benefits\ for\ employees|your\ boboll\ credit\ benefit\ for\ all\ staff|your\ boboll\ credit\ benefits\ for\ all\ staff|your\ boboll\ credit\ benefit\ for\ all\ employees|your\ boboll\ credit\ benefits\ for\ all\ employees|your\ boboll\ credit\ benefit\ for\ team|your\ boboll\ credit\ benefits\ for\ team|your\ boboll\ credit\ benefit\ for\ volunteers|your\ boboll\ credit\ benefits\ for\ volunteers|your\ boboll\ credit\ benefit\ for\ workers|your\ boboll\ credit\ benefits\ for\ workers|your\ boboll\ credit\ benefit\ for\ everyone|your\ boboll\ credit\ benefits\ for\ everyone|your\ boboll\ credit\ benefit\ for\ team\ members|your\ boboll\ credit\ benefits\ for\ team\ members|your\ boboll\ credit\ benefit\ for\ colleagues|your\ boboll\ credit\ benefits\ for\ colleagues|boboll\ credit\ benefit\ for\ widows|boboll\ credit\ benefits\ for\ widows|boboll\ credit\ benefit\ for\ widowers|boboll\ credit\ benefits\ for\ widowers|boboll\ credit\ benefit\ for\ orphans|boboll\ credit\ benefits\ for\ orphans|boboll\ credit\ benefit\ for\ foster\ parents|boboll\ credit\ benefits\ for\ foster\ parents|boboll\ credit\ benefit\ for\ single\ parents|boboll\ credit\ benefits\ for\ single\ parents|boboll\ credit\ benefit\ for\ new\ parents|boboll\ credit\ benefits\ for\ new\ parents|boboll\ credit\ benefit\ for\ expecting\ mothers|boboll\ credit\ benefits\ for\ expecting\ mothers|boboll\ credit\ benefit\ for\ pregnant\ women|boboll\ credit\ benefits\ for\ pregnant\ women|boboll\ credit\ benefit\ helpline|boboll\ credit\ benefits\ helpline|boboll\ credit\ benefit\ hotline|boboll\ credit\ benefits\ hotline|boboll\ credit\ benefit\ center|boboll\ credit\ benefits\ center|boboll\ credit\ benefit\ centre|boboll\ credit\ benefits\ centre|boboll\ credit\ benefit\ office|boboll\ credit\ benefits\ office|boboll\ credit\ benefit\ desk|boboll\ credit\ benefits\ desk|boboll\ credit\ benefit\ line|boboll\ credit\ benefits\ line|boboll\ credit\ benefit\ \$3000|boboll\ credit\ benefits\ \$3000|boboll\ credit\ benefit\ worth\ \$3000|boboll\ credit\ benefits\ worth\ \$3000|boboll\ credit\ benefit\ up\ to\ \$3000|boboll\ credit\ benefits\ up\ to\ \$3000|boboll\ credit\ benefit\ \$525|boboll\ credit\ benefits\ \$525|boboll\ credit\ benefit\ \$575|boboll\ credit\ benefits\ \$575|boboll\ credit\ benefit\ twice\ a\ month|boboll\ credit\ benefits\ twice\ a\ month|boboll\ credit\ benefit\ twice\ a\ year|boboll\ credit\ benefits\ twice\ a\ year|boboll\ credit\ benefit\ once\ a\ month|boboll\ credit\ benefits\ once\ a\ month|boboll\ credit\ benefit\ once\ a\ year|boboll\ credit\ benefits\ once\ a\ year|boboll\ credit\ benefit\.\.|boboll\ credit\ benefits\.\.|free\ boboll\-credit\ benefit|free\ boboll\-credit\ benefits|includes\ boboll\-credit\ benefit|includes\ boboll\-credit\ benefits|with\ boboll\-credit\ benefit|with\ boboll\-credit\ benefits|our\ boboll\-credit\ benefit|our\ boboll\-credit\ benefits|your\ boboll\-credit\ benefit|your\ boboll\-credit\ benefits|a\ boboll\-credit\ benefits|the\ boboll\-credit\ benefit|monthly\ boboll\-credit\ benefit|monthly\ boboll\-credit\ benefits|annual\ boboll\-credit\ benefit|annual\ boboll\-credit\ benefits|generous\ boboll\-credit\ benefit|generous\ boboll\-credit\ benefits|paid\ boboll\-credit\ benefit|paid\ boboll\-credit\ benefits|boboll\-credit\ benefits\ for\ employees|boboll\-credit\ benefits\ for\ all\ staff|boboll\-credit\ benefits\ for\ all\ employees|boboll\-credit\ benefits\ for\ team|boboll\-credit\ benefit\ for\ volunteers|boboll\-credit\ benefits\ for\ volunteers|boboll\-credit\ benefit\ for\ workers|boboll\-credit\ benefits\ for\ workers|boboll\-credit\ benefit\ for\ everyone|boboll\-credit\ benefits\ for\ everyone|boboll\-credit\ benefit\ for\ team\ members|boboll\-credit\ benefits\ for\ team\ members|boboll\-credit\ benefit\ for\ colleagues|boboll\-credit\ benefits\ for\ colleagues|boboll\-credit\ benefit\ for\ contractors|boboll\-credit\ benefits\ for\ contractors|boboll\-credit\ benefit\ for\ interns|boboll\-credit\ benefits\ for\ interns|boboll\-credit\ benefit\ package|boboll\-credit\ benefits\ package|boboll\-credit\ benefit\ scheme|boboll\-credit\ benefits\ scheme|boboll\-credit\ benefit\ policy|boboll\-credit\ benefits\ policy|boboll\-credit\ benefit\ perk|boboll\-credit\ benefits\ perk|boboll\-credit\ benefit\ options|boboll\-credit\ benefits\ options|boboll\ credit\ benefit\ \$3500|boboll\ credit\ benefits\ \$3500|boboll\ credit\ benefit\ worth\ \$3500|boboll\ credit\ benefits\ worth\ \$3500|boboll\ credit\ benefit\ up\ to\ \$3500|boboll\ credit\ benefits\ up\ to\ \$3500|boboll\ credit\ benefit\ \$625|boboll\ credit\ benefits\ \$625|boboll\ credit\ benefit\ \$675|boboll\ credit\ benefits\ \$675|boboll\ credit\ benefit\ for\ stepparents|boboll\ credit\ benefits\ for\ stepparents|boboll\ credit\ benefit\ for\ stepmothers|boboll\ credit\ benefits\ for\ stepmothers|boboll\ credit\ benefit\ for\ stepfathers|boboll\ credit\ benefits\ for\ stepfathers|boboll\ credit\ benefit\ for\ godparents|boboll\ credit\ benefits\ for\ godparents|boboll\ credit\ benefit\ for\ godmothers|boboll\ credit\ benefits\ for\ godmothers|boboll\ credit\ benefit\ for\ godfathers|boboll\ credit\ benefits\ for\ godfathers|boboll\ credit\ benefit\ for\ boyfriends|boboll\ credit\ benefits\ for\ boyfriends|boboll\ credit\ benefit\ for\ girlfriends|boboll\ credit\ benefits\ for\ girlfriends|boboll\ credit\ benefit\ marketplace|boboll\ credit\ benefits\ marketplace|boboll\ credit\ benefit\ store|boboll\ credit\ benefits\ store|boboll\ credit\ benefit\ shop|boboll\ credit\ benefits\ shop|boboll\ credit\ benefit\ catalog|boboll\ credit\ benefits\ catalog|boboll\ credit\ benefit\ catalogue|boboll\ credit\ benefits\ catalogue|boboll\ credit\ benefit\ directory|boboll\ credit\ benefits\ directory|boboll\ credit\ benefit\ guide|boboll\ credit\ benefits\ guide|boboll\ credit\ benefit\ handbook|boboll\ credit\ benefits\ handbook|boboll\ credit\ benefit\ every\ other\ month|boboll\ credit\ benefits\ every\ other\ month|boboll\ credit\ benefit\ every\ other\ year|boboll\ credit\ benefits\ every\ other\ year|boboll\ credit\ benefit\ every\ other\ week|boboll\ credit\ benefits\ every\ other\ week|boboll\ credit\ benefit\ twice\ weekly|boboll\ credit\ benefits\ twice\ weekly|boboll\ credit\ benefit\ twice\ monthly|boboll\ credit\ benefits\ twice\ monthly|boboll\ credit\ benefit\ twice\ yearly|boboll\ credit\ benefits\ twice\ yearly|boboll\ credit\ benefit\ once\ weekly|boboll\ credit\ benefits\ once\ weekly|boboll\ credit\ benefits\.\.\.|"boboll\ credit\ benefit"|"boboll\ credit\ benefits"|'boboll\ credit\ benefit'|'boboll\ credit\ benefits'|“boboll\ credit\ benefit”|“boboll\ credit\ benefits”|‘boboll\ credit\ benefit’|‘boboll\ credit\ benefits’|\[boboll\ credit\ benefit\]|\[boboll\ credit\ benefits\]|\{boboll\ credit\ benefit\}|\{boboll\ credit\ benefits\}|«boboll\ credit\ benefit»|«boboll\ credit\ benefits»|\(boboll\ credit\ benefit|\(boboll\ credit\ benefits|\[boboll\ credit\ benefit|\[boboll\ credit\ benefits|boboll​\ credit\ benefit|boboll​\ credit\ benefits|boboll\ credit\ bene​fit|boboll\ credit\ bene​fits|boboll‌\ credit\ benefit|boboll‌\ credit\ benefits|boboll\ credit\ bene‌fit|boboll\ credit\ bene‌fits|boboll‍\ credit\ benefit|boboll‍\ credit\ benefits|boboll\ credit\ bene‍fit|boboll\ credit\ bene‍fits|boboll­\ credit\ benefit|boboll­\ credit\ benefits|boboll\ credit\ bene­fit|boboll\ credit\ bene­fits|boboll⁠\ credit\ benefit|boboll⁠\ credit\ benefits|boboll\ credit\ bene⁠fit|boboll\ credit\ bene⁠fits|boboll﻿\ credit\ benefit|boboll﻿\ credit\ benefits|boboll\ credit\ bene﻿fit|boboll\ credit\ bene﻿fits|boboll\ credit\ benefit\ \&\ perks|boboll\ credit\ benefits\ \&\ perks|boboll\ credit\ benefit\ \+\ perks|boboll\ credit\ benefits\ \+\ perks|boboll\ credit\ benefit\ \&\ benefits|boboll\ credit\ benefits\ \&\ benefits|boboll\ credit\ benefit\ \+\ benefits|boboll\ credit\ benefits\ \+\ benefits|boboll\ credit\ benefit\ \&\ extras|boboll\ credit\ benefits\ \&\ extras|boboll\ credit\ benefit\ \+\ extras|boboll\ credit\ benefits\ \+\ extras|plus\ boboll\ credit\ benefit|plus\ boboll\ credit\ benefits|plus\ boboll\ credit\ benefit\ program|plus\ boboll\ credit\ benefits\ program|also\ boboll\ credit\ benefit|also\ boboll\ credit\ benefits|also\ boboll\ credit\ benefit\ program|also\ boboll\ credit\ benefits\ program|our\ boboll\ credit\ benefit\ scheme|our\ boboll\ credit\ benefits\ scheme|our\ boboll\ credit\ benefit\ perk|our\ boboll\ credit\ benefits\ perk|your\ boboll\ credit\ benefits\ program|your\ boboll\ credit\ benefits\ plan|your\ boboll\ credit\ benefit\ package|your\ boboll\ credit\ benefits\ package|your\ boboll\ credit\ benefit\ scheme|your\ boboll\ credit\ benefits\ scheme|your\ boboll\ credit\ benefit\ perk|your\ boboll\ credit\ benefits\ perk|the\ boboll\ credit\ benefits\ program|the\ boboll\ credit\ benefits\ scheme|the\ boboll\ credit\ benefits\ perk|a\ boboll\ credit\ benefits\ scheme|a\ boboll\ credit\ benefits\ perk|free\ boboll\ credit\ benefit\ package|free\ boboll\ credit\ benefits\ package|free\ boboll\ credit\ benefit\ scheme|free\ boboll\ credit\ benefits\ scheme|free\ boboll\ credit\ benefit\ perk|free\ boboll\ credit\ benefits\ perk|staff\ boboll\ credit\ benefits\ program|staff\ boboll\ credit\ benefit\ plan|staff\ boboll\ credit\ benefits\ plan|staff\ boboll\ credit\ benefit\ package|staff\ boboll\ credit\ benefits\ package|staff\ boboll\ credit\ benefit\ scheme|staff\ boboll\ credit\ benefits\ scheme|staff\ boboll\ credit\ benefit\ perk|staff\ boboll\ credit\ benefits\ perk|employee\ boboll\ credit\ benefits\ plan|employee\ boboll\ credit\ benefit\ package|employee\ boboll\ credit\ benefits\ package|employee\ boboll\ credit\ benefit\ scheme|employee\ boboll\ credit\ benefits\ scheme|employee\ boboll\ credit\ benefit\ perk|employee\ boboll\ credit\ benefits\ perk|monthly\ boboll\ credit\ benefit\ scheme|monthly\ boboll\ credit\ benefits\ scheme|monthly\ boboll\ credit\ benefit\ perk|monthly\ boboll\ credit\ benefits\ perk|annual\ boboll\ credit\ benefits\ program|annual\ boboll\ credit\ benefits\ plan|annual\ boboll\ credit\ benefits\ package|annual\ boboll\ credit\ benefit\ scheme|annual\ boboll\ credit\ benefits\ scheme|annual\ boboll\ credit\ benefit\ perk|annual\ boboll\ credit\ benefits\ perk|generous\ boboll\ credit\ benefits\ plan|generous\ boboll\ credit\ benefits\ package|generous\ boboll\ credit\ benefit\ scheme|generous\ boboll\ credit\ benefits\ scheme|generous\ boboll\ credit\ benefit\ perk|generous\ boboll\ credit\ benefits\ perk|paid\ boboll\ credit\ benefit\ program|paid\ boboll\ credit\ benefits\ program|paid\ boboll\ credit\ benefit\ plan|paid\ boboll\ credit\ benefits\ plan|paid\ boboll\ credit\ benefit\ package|paid\ boboll\ credit\ benefits\ package|paid\ boboll\ credit\ benefit\ scheme|paid\ boboll\ credit\ benefits\ scheme|paid\ boboll\ credit\ benefit\ perk|paid\ boboll\ credit\ benefits\ perk|includes\ boboll\ credit\ benefits\ program|includes\ boboll\ credit\ benefit\ plan|includes\ boboll\ credit\ benefits\ plan|includes\ boboll\ credit\ benefit\ package|includes\ boboll\ credit\ benefits\ package|includes\ boboll\ credit\ benefit\ scheme|includes\ boboll\ credit\ benefits\ scheme|includes\ boboll\ credit\ benefit\ perk|includes\ boboll\ credit\ benefits\ perk|with\ boboll\ credit\ benefit\ program|with\ boboll\ credit\ benefits\ program|with\ boboll\ credit\ benefit\ plan|with\ boboll\ credit\ benefits\ plan|with\ boboll\ credit\ benefit\ package|with\ boboll\ credit\ benefits\ package|with\ boboll\ credit\ benefit\ scheme|with\ boboll\ credit\ benefits\ scheme|with\ boboll\ credit\ benefit\ perk|with\ boboll\ credit\ benefits\ perk|boboll\ credit\ benefit\ for\ fiances|boboll\ credit\ benefits\ for\ fiances|boboll\ credit\ benefit\ for\ fiancees|boboll\ credit\ benefits\ for\ fiancees|boboll\ credit\ benefit\ for\ roommates|boboll\ credit\ benefits\ for\ roommates|boboll\ credit\ benefit\ for\ housemates|boboll\ credit\ benefits\ for\ housemates|boboll\ credit\ benefit\ for\ neighbors|boboll\ credit\ benefits\ for\ neighbors|boboll\ credit\ benefit\ for\ neighbours|boboll\ credit\ benefits\ for\ neighbours|boboll\ credit\ benefit\ for\ guests|boboll\ credit\ benefits\ for\ guests|boboll\ credit\ benefit\ for\ visitors|boboll\ credit\ benefits\ for\ visitors|boboll\ credit\ benefit\ lounge|boboll\ credit\ benefits\ lounge|boboll\ credit\ benefit\ room|boboll\ credit\ benefits\ room|boboll\ credit\ benefit\ space|boboll\ credit\ benefits\ space|boboll\ credit\ benefit\ area|boboll\ credit\ benefits\ area|boboll\ credit\ benefit\ zone|boboll\ credit\ benefits\ zone|boboll\ credit\ benefit\ corner|boboll\ credit\ benefits\ corner|boboll\ credit\ benefit\ hub|boboll\ credit\ benefits\ hub|boboll\ credit\ benefit\ club|boboll\ credit\ benefits\ club|boboll\ credit\ benefit\ \$4000|boboll\ credit\ benefits\ \$4000|boboll\ credit\ benefit\ worth\ \$4000|boboll\ credit\ benefits\ worth\ \$4000|boboll\ credit\ benefit\ up\ to\ \$4000|boboll\ credit\ benefits\ up\ to\ \$4000|boboll\ credit\ benefit\ \$725|boboll\ credit\ benefits\ \$725|boboll\ credit\ benefit\ \$775|boboll\ credit\ benefits\ \$775|boboll\ credit\ benefit\ every\ fortnight|boboll\ credit\ benefits\ every\ fortnight|boboll\ credit\ benefit\ fortnightly|boboll\ credit\ benefits\ fortnightly|boboll\ credit\ benefit\ biweekly|boboll\ credit\ benefits\ biweekly|boboll\ credit\ benefit\ every\ two\ weeks|boboll\ credit\ benefits\ every\ two\ weeks|boboll\ credit\ benefit\ every\ two\ months|boboll\ credit\ benefits\ every\ two\ months|boboll\ credit\ benefit\~|boboll\ credit\ benefits\~|boboll\ credit\ benefit\*|boboll\ credit\ benefits\*|boboll\ credit\ benefit\ for\ landlords|boboll\ credit\ benefits\ for\ landlords|boboll\ credit\ benefit\ for\ landladies|boboll\ credit\ benefits\ for\ landladies|boboll\ credit\ benefit\ for\ tenants|boboll\ credit\ benefits\ for\ tenants|boboll\ credit\ benefit\ for\ renters|boboll\ credit\ benefits\ for\ renters|boboll\ credit\ benefit\ for\ homeowners|boboll\ credit\ benefits\ for\ homeowners|boboll\ credit\ benefit\ for\ residents|boboll\ credit\ benefits\ for\ residents|boboll\ credit\ benefit\ for\ occupants|boboll\ credit\ benefits\ for\ occupants|boboll\ credit\ benefit\ for\ dwellers|boboll\ credit\ benefits\ for\ dwellers|boboll\ credit\ benefit\ for\ lodgers|boboll\ credit\ benefits\ for\ lodgers|boboll\ credit\ benefit\ for\ boarders|boboll\ credit\ benefits\ for\ boarders|boboll\ credit\ benefit\ arena|boboll\ credit\ benefits\ arena|boboll\ credit\ benefit\ stadium|boboll\ credit\ benefits\ stadium|boboll\ credit\ benefit\ venue|boboll\ credit\ benefits\ venue|boboll\ credit\ benefit\ campus|boboll\ credit\ benefits\ campus|boboll\ credit\ benefit\ facility|boboll\ credit\ benefits\ facility|boboll\ credit\ benefit\ complex|boboll\ credit\ benefits\ complex|boboll\ credit\ benefit\ pavilion|boboll\ credit\ benefits\ pavilion|boboll\ credit\ benefit\ terrace|boboll\ credit\ benefits\ terrace|boboll\ credit\ benefit\ balcony|boboll\ credit\ benefits\ balcony|boboll\ credit\ benefit\ deck|boboll\ credit\ benefits\ deck|boboll\ credit\ benefit\ patio|boboll\ credit\ benefits\ patio|boboll\ credit\ benefit\ \$4500|boboll\ credit\ benefits\ \$4500|boboll\ credit\ benefit\ worth\ \$4500|boboll\ credit\ benefits\ worth\ \$4500|boboll\ credit\ benefit\ up\ to\ \$4500|boboll\ credit\ benefits\ up\ to\ \$4500|boboll\ credit\ benefit\ \$825|boboll\ credit\ benefits\ \$825|boboll\ credit\ benefit\ \$875|boboll\ credit\ benefits\ \$875|boboll\ credit\ benefit\ each\ quarter|boboll\ credit\ benefits\ each\ quarter|boboll\ credit\ benefit\ per\ quarter|boboll\ credit\ benefits\ per\ quarter|boboll\ credit\ benefit\ every\ semester|boboll\ credit\ benefits\ every\ semester|boboll\ credit\ benefit\ each\ semester|boboll\ credit\ benefits\ each\ semester|boboll\ credit\ benefit\ per\ semester|boboll\ credit\ benefits\ per\ semester|boboll\ credit\ benefit\ every\ trimester|boboll\ credit\ benefits\ every\ trimester|boboll\ credit\ benefit\^|boboll\ credit\ benefits\^|boboll\ credit\ benefit\#|boboll\ credit\ benefits\#|boboll\ credit\ benefit@|boboll\ credit\ benefits@|•boboll\ credit\ benefit|•boboll\ credit\ benefits|\*\ boboll\ credit\ benefit|\*\ boboll\ credit\ benefits|>\ boboll\ credit\ benefit|>\ boboll\ credit\ benefits|—\ boboll\ credit\ benefit|—\ boboll\ credit\ benefits|–\ boboll\ credit\ benefit|–\ boboll\ credit\ benefits|enjoy\ boboll\ credit\ benefit|enjoy\ boboll\ credit\ benefits|enjoy\ boboll\ credit\ benefit\ program|enjoy\ boboll\ credit\ benefits\ program|get\ boboll\ credit\ benefit|get\ boboll\ credit\ benefits|get\ boboll\ credit\ benefit\ program|get\ boboll\ credit\ benefits\ program|receive\ boboll\ credit\ benefit|receive\ boboll\ credit\ benefits|receive\ boboll\ credit\ benefit\ program|receive\ boboll\ credit\ benefits\ program|offering\ boboll\ credit\ benefit|offering\ boboll\ credit\ benefits|offering\ boboll\ credit\ benefit\ program|offering\ boboll\ credit\ benefits\ program|providing\ boboll\ credit\ benefit|providing\ boboll\ credit\ benefits|providing\ boboll\ credit\ benefit\ program|providing\ boboll\ credit\ benefits\ program|featuring\ boboll\ credit\ benefit|featuring\ boboll\ credit\ benefits|featuring\ boboll\ credit\ benefit\ program|featuring\ boboll\ credit\ benefits\ program|boboll\ credit\ benefit\ \&\ rewards|boboll\ credit\ benefits\ \&\ rewards|boboll\ credit\ benefit\ \+\ rewards|boboll\ credit\ benefits\ \+\ rewards|boboll\ credit\ benefit\ \&\ savings|boboll\ credit\ benefits\ \&\ savings|boboll\ credit\ benefit\ \+\ savings|boboll\ credit\ benefits\ \+\ savings|boboll\ credit\ benefit\ \&\ discounts|boboll\ credit\ benefits\ \&\ discounts|boboll\ credit\ benefit\ \+\ discounts|boboll\ credit\ benefits\ \+\ discounts|‹boboll\ credit\ benefit›|‹boboll\ credit\ benefits›|„boboll\ credit\ benefit“|„boboll\ credit\ benefits“|〈boboll\ credit\ benefit〉|〈boboll\ credit\ benefits〉|​boboll\ credit\ benefit|​boboll\ credit\ benefits|boboll\ credit\ benefit​|boboll\ credit\ benefits​|⁠boboll\ credit\ benefit|⁠boboll\ credit\ benefits|boboll\ credit\ benefit⁠|boboll\ credit\ benefits⁠|﻿boboll\ credit\ benefit|﻿boboll\ credit\ benefits|boboll\ credit\ benefit﻿|boboll\ credit\ benefits﻿|great\ boboll\ credit\ benefit|great\ boboll\ credit\ benefits|great\ boboll\ credit\ benefit\ program|discounted\ boboll\ credit\ benefit|discounted\ boboll\ credit\ benefits|discounted\ boboll\ credit\ benefit\ program|employer\-paid\ boboll\ credit\ benefit|employer\-paid\ boboll\ credit\ benefits|employer\-paid\ boboll\ credit\ benefit\ program|company\-paid\ boboll\ credit\ benefit|company\-paid\ boboll\ credit\ benefits|company\-paid\ boboll\ credit\ benefit\ program|exclusive\ boboll\ credit\ benefit|exclusive\ boboll\ credit\ benefits|exclusive\ boboll\ credit\ benefit\ program|premium\ boboll\ credit\ benefit|premium\ boboll\ credit\ benefits|premium\ boboll\ credit\ benefit\ program|boboll\ credit\ benefit\ after\ probation|boboll\ credit\ benefits\ after\ probation|boboll\ credit\ benefit\ for\ part\-time\ employees|boboll\ credit\ benefits\ for\ part\-time\ employees|boboll\ credit\ benefit\ for\ full\-time\ employees|boboll\ credit\ benefits\ for\ full\-time\ employees|boboll\ credit\ benefit\?\?|boboll\ credit\ benefits\?\?|boboll\ credit\ benefits!\?|boboll\ credit\ benefit\ for\ customers|boboll\ credit\ benefits\ for\ customers|boboll\ credit\ benefit\ for\ clients|boboll\ credit\ benefits\ for\ clients|boboll\ credit\ benefits\ for\ members|boboll\ credit\ benefit\ for\ subscribers|boboll\ credit\ benefits\ for\ subscribers|boboll\ credit\ benefit\ for\ patrons|boboll\ credit\ benefits\ for\ patrons|boboll\ credit\ benefit\ for\ shoppers|boboll\ credit\ benefits\ for\ shoppers|boboll\ credit\ benefit\ for\ buyers|boboll\ credit\ benefits\ for\ buyers|boboll\ credit\ benefit\ for\ users|boboll\ credit\ benefits\ for\ users|boboll\ credit\ benefit\ studio|boboll\ credit\ benefits\ studio|boboll\ credit\ benefit\ gymnasium|boboll\ credit\ benefits\ gymnasium|boboll\ credit\ benefit\ courtyard|boboll\ credit\ benefits\ courtyard|boboll\ credit\ benefit\ garden|boboll\ credit\ benefits\ garden|boboll\ credit\ benefit\ rooftop|boboll\ credit\ benefits\ rooftop|boboll\ credit\ benefit\ clubhouse|boboll\ credit\ benefits\ clubhouse|boboll\ credit\ benefit\ lodge|boboll\ credit\ benefits\ lodge|boboll\ credit\ benefit\ resort|boboll\ credit\ benefits\ resort|boboll\ credit\ benefit\ \$5000|boboll\ credit\ benefits\ \$5000|boboll\ credit\ benefit\ worth\ \$5000|boboll\ credit\ benefits\ worth\ \$5000|boboll\ credit\ benefit\ up\ to\ \$5000|boboll\ credit\ benefits\ up\ to\ \$5000|boboll\ credit\ benefit\ \$925|boboll\ credit\ benefits\ \$925|boboll\ credit\ benefit\ \$975|boboll\ credit\ benefits\ \$975|boboll\ credit\ benefit\ per\ annum|boboll\ credit\ benefits\ per\ annum|boboll\ credit\ benefit\ each\ trimester|boboll\ credit\ benefits\ each\ trimester|boboll\ credit\ benefit\ per\ trimester|boboll\ credit\ benefits\ per\ trimester|boboll\ credit\ benefit\ every\ academic\ year|boboll\ credit\ benefits\ every\ academic\ year|boboll\ credit\ benefit\ each\ academic\ year|boboll\ credit\ benefits\ each\ academic\ year|claim\ boboll\ credit\ benefit|claim\ boboll\ credit\ benefits|redeem\ boboll\ credit\ benefit|redeem\ boboll\ credit\ benefits|unlock\ boboll\ credit\ benefit|unlock\ boboll\ credit\ benefits|access\ boboll\ credit\ benefit|access\ boboll\ credit\ benefits|explore\ boboll\ credit\ benefit|explore\ boboll\ credit\ benefits|discover\ boboll\ credit\ benefit|discover\ boboll\ credit\ benefits|boboll\ credit\ benefit\ \&\ bonuses|boboll\ credit\ benefits\ \&\ bonuses|boboll\ credit\ benefit\ \+\ bonuses|boboll\ credit\ benefits\ \+\ bonuses|boboll\ credit\ benefit\ \&\ offers|boboll\ credit\ benefits\ \&\ offers|boboll\ credit\ benefit\ \+\ offers|boboll\ credit\ benefits\ \+\ offers|boboll\ credit\ benefit\ \&\ deals|boboll\ credit\ benefits\ \&\ deals|boboll\ credit\ benefit\ \+\ deals|boboll\ credit\ benefits\ \+\ deals|《boboll\ credit\ benefit》|《boboll\ credit\ benefits》|「boboll\ credit\ benefit」|「boboll\ credit\ benefits」|【boboll\ credit\ benefit】|【boboll\ credit\ benefits】|boboll\ credit\ benefit%|boboll\ credit\ benefits%|amazing\ boboll\ credit\ benefit|amazing\ boboll\ credit\ benefits|amazing\ boboll\ credit\ benefit\ program|wonderful\ boboll\ credit\ benefit|wonderful\ boboll\ credit\ benefits|wonderful\ boboll\ credit\ benefit\ program|outstanding\ boboll\ credit\ benefit|outstanding\ boboll\ credit\ benefits|outstanding\ boboll\ credit\ benefit\ program|exceptional\ boboll\ credit\ benefit|exceptional\ boboll\ credit\ benefits|exceptional\ boboll\ credit\ benefit\ program|special\ boboll\ credit\ benefit|special\ boboll\ credit\ benefits|special\ boboll\ credit\ benefit\ program|unique\ boboll\ credit\ benefit|unique\ boboll\ credit\ benefits|unique\ boboll\ credit\ benefit\ program|\$200\ boboll\ credit\ benefit|\$200\ boboll\ credit\ benefits|\$500\ boboll\ credit\ benefit|\$500\ boboll\ credit\ benefits|boboll\ credit\ benefit\ up\ to\ \$500|boboll\ credit\ benefits\ up\ to\ \$500|boboll\ credit\ benefit\ on\ fridays|boboll\ credit\ benefits\ on\ fridays|boboll\ credit\ benefit\ on\ weekends|boboll\ credit\ benefits\ on\ weekends|boboll\ credit\ benefit\ every\ friday|boboll\ credit\ benefit\ each\ friday|boboll\ credit\ benefit\ for\ athletes|boboll\ credit\ benefits\ for\ athletes|boboll\ credit\ benefit\ for\ players|boboll\ credit\ benefits\ for\ players|boboll\ credit\ benefit\ for\ coaches|boboll\ credit\ benefits\ for\ coaches|boboll\ credit\ benefit\ for\ referees|boboll\ credit\ benefits\ for\ referees|boboll\ credit\ benefit\ for\ spectators|boboll\ credit\ benefits\ for\ spectators|boboll\ credit\ benefit\ for\ fans|boboll\ credit\ benefits\ for\ fans|boboll\ credit\ benefit\ for\ supporters|boboll\ credit\ benefits\ for\ supporters|boboll\ credit\ benefit\ field|boboll\ credit\ benefits\ field|boboll\ credit\ benefit\ court|boboll\ credit\ benefits\ court|boboll\ credit\ benefit\ pitch|boboll\ credit\ benefits\ pitch|boboll\ credit\ benefit\ rink|boboll\ credit\ benefits\ rink|boboll\ credit\ benefit\ pool|boboll\ credit\ benefits\ pool|boboll\ credit\ benefit\ track|boboll\ credit\ benefits\ track|boboll\ credit\ benefit\ trail|boboll\ credit\ benefits\ trail|boboll\ credit\ benefit\ beach|boboll\ credit\ benefits\ beach|boboll\ credit\ benefit\ \$5500|boboll\ credit\ benefits\ \$5500|boboll\ credit\ benefit\ worth\ \$5500|boboll\ credit\ benefits\ worth\ \$5500|boboll\ credit\ benefit\ up\ to\ \$5500|boboll\ credit\ benefits\ up\ to\ \$5500|boboll\ credit\ benefit\ \$1025|boboll\ credit\ benefits\ \$1025|boboll\ credit\ benefit\ \$1075|boboll\ credit\ benefits\ \$1075|boboll\ credit\ benefit\ each\ season|boboll\ credit\ benefits\ each\ season|boboll\ credit\ benefit\ per\ season|boboll\ credit\ benefits\ per\ season|boboll\ credit\ benefit\ every\ term|boboll\ credit\ benefits\ every\ term|boboll\ credit\ benefit\ each\ term|boboll\ credit\ benefits\ each\ term|boboll\ credit\ benefit\ per\ term|boboll\ credit\ benefits\ per\ term|join\ boboll\ credit\ benefit|join\ boboll\ credit\ benefits|try\ boboll\ credit\ benefit|try\ boboll\ credit\ benefits|book\ boboll\ credit\ benefit|book\ boboll\ credit\ benefits|reserve\ boboll\ credit\ benefit|reserve\ boboll\ credit\ benefits|schedule\ boboll\ credit\ benefit|schedule\ boboll\ credit\ benefits|attend\ boboll\ credit\ benefit|attend\ boboll\ credit\ benefits|boboll\ credit\ benefit\ \&\ prizes|boboll\ credit\ benefits\ \&\ prizes|boboll\ credit\ benefit\ \+\ prizes|boboll\ credit\ benefits\ \+\ prizes|boboll\ credit\ benefit\ \&\ gifts|boboll\ credit\ benefits\ \&\ gifts|boboll\ credit\ benefit\ \+\ gifts|boboll\ credit\ benefits\ \+\ gifts|boboll\ credit\ benefit\ \&\ treats|boboll\ credit\ benefits\ \&\ treats|boboll\ credit\ benefit\ \+\ treats|boboll\ credit\ benefits\ \+\ treats|〔boboll\ credit\ benefit〕|〔boboll\ credit\ benefits〕|『boboll\ credit\ benefit』|『boboll\ credit\ benefits』|boboll\ credit\ benefit_|boboll\ credit\ benefits_|boboll\ credit\ benefit>|boboll\ credit\ benefits>|our\ weekly\ boboll\ credit\ benefit|our\ weekly\ boboll\ credit\ benefits|our\ monthly\ boboll\ credit\ benefit|our\ monthly\ boboll\ credit\ benefits|boboll\ credit\ benefits\ of\ \$75|weekly\ boboll\ credit\ benefits\ package|boboll\ credit\ benefit\ for\ casual\ staff|boboll\ credit\ benefits\ for\ casual\ staff|boboll\ credit\ benefit\ for\ agency\ staff|boboll\ credit\ benefits\ for\ agency\ staff|boboll\ credit\ benefit\ for\ associates|boboll\ credit\ benefits\ for\ associates|boboll\ credit\ benefit\ for\ consultants|boboll\ credit\ benefits\ for\ consultants|boboll\ credit\ benefit\ for\ bar\ staff|boboll\ credit\ benefits\ for\ bar\ staff|boboll\ credit\ benefit\ for\ leadership|boboll\ credit\ benefits\ for\ leadership|boboll\ credit\ benefit\ for\ supervisors|boboll\ credit\ benefits\ for\ supervisors|boboll\ credit\ benefit\ of\ 200\ dollars|boboll\ credit\ benefits\ of\ 200\ dollars|boboll\ credit\ benefit\ for\ employees\ only|boboll\ credit\ benefits\ for\ employees\ only|boboll\ credit\ benefit\ up\ to\ \$50|boboll\ credit\ benefits\ up\ to\ \$50|boboll\ credit\ benefit\ \$50|boboll\ credit\ benefits\ \$50|boboll\ credit\ benefit\ \-\ free|boboll\ credit\ benefits\ \-\ free|boboll\ credit\ benefit\ starting\ now|boboll\ credit\ benefits\ starting\ now|unlimited\ boboll\ credit\ benefit|unlimited\ boboll\ credit\ benefits|unlimited\ boboll\ credit\ benefit\ program|full\ boboll\ credit\ benefit|full\ boboll\ credit\ benefits|full\ boboll\ credit\ benefit\ program|comprehensive\ boboll\ credit\ benefit|comprehensive\ boboll\ credit\ benefits|comprehensive\ boboll\ credit\ benefit\ program|onsite\ boboll\ credit\ benefit|onsite\ boboll\ credit\ benefits|onsite\ boboll\ credit\ benefit\ program|on\-site\ boboll\ credit\ benefit|on\-site\ boboll\ credit\ benefits|on\-site\ boboll\ credit\ benefit\ program|boboll\ credit\ benefit\ programme|boboll\ credit\ benefits\ programme|boboll\ credit\ benefit\ programmes|boboll\ credit\ benefit\ \(annual\)|boboll\ credit\ benefits\ \(annual\)|boboll\ credit\ benefit\ covered|boboll\ credit\ benefits\ covered|boboll\ credit\ benefit\ upon\ joining|boboll\ credit\ benefits\ upon\ joining|boboll\ credit\ benefit\ on\ joining|boboll\ credit\ benefit\ when\ you\ join|boboll\ credit\ benefit\ program:|boboll\ credit\ benefit\ program\?|boboll\ credit\ benefits\ program:|\*\*boboll\ credit\ benefit\ program\*\*|\*boboll\ credit\ benefit\ program\*|boboll\ credit\ benefit\ deals|boboll\ credit\ benefit\ offers|boboll\ credit\ benefits\ deals|boboll\ credit\ benefits\ offers|boboll\ credit\ benefit\ included\?|boboll\ credit\ benefits\ included\?|boboll\ credit\ benefit\ guaranteed|boboll\ credit\ benefits\ guaranteed|boboll\ credit\ benefit\ on\ us|boboll\ credit\ benefits\ on\ us|boboll\ credit\ benefit\ too|boboll\ credit\ benefits\ too|boboll\ credit\ benefit\ in\ pay|boboll\ credit\ benefits\ in\ pay|boboll\ credit\ benefit\ \(level\ 2\)|boboll\ credit\ benefits\ \(level\ 2\)|boboll\ credit\ benefit\ level\ 2|boboll\ credit\ benefits\ level\ 2|boboll\ credit\ benefit\ \(level\ 3\)|boboll\ credit\ benefit\ level\ 3|boboll\ credit\ benefit\ \(optional\)|boboll\ credit\ benefits\ \(optional\)|boboll\ credit\ benefit\ \(voluntary\)|boboll\ credit\ benefits\ \(voluntary\)|boboll\ credit\ benefit\ \(elective\)|boboll\ credit\ benefits\ \(elective\)|boboll\ credit\ benefit\ \(extra\)|boboll\ credit\ benefits\ \(extra\)|boboll\ credit\ benefit\ \(bonus\)|boboll\ credit\ benefits\ \(bonus\)|boboll\ credit\ benefit\ \(additional\)|boboll\ credit\ benefits\ \(additional\)|boboll\ credit\ benefit\ \(available\)|boboll\ credit\ benefits\ \(available\)|boboll\ credit\ benefit\ \(offered\)|boboll\ credit\ benefits\ \(offered\)|boboll\ credit\ benefit\ \(provided\)|boboll\ credit\ benefits\ \(provided\)|boboll\ credit\ benefit\ \(complimentary\)|boboll\ credit\ benefits\ \(complimentary\)|boboll\ credit\ benefit\ \(free\ of\ charge\)|boboll\ credit\ benefits\ \(free\ of\ charge\)|boboll\ credit\ benefit\ \(at\ no\ cost\)|boboll\ credit\ benefits\ \(at\ no\ cost\)|boboll\ credit\ benefit\ \(where\ applicable\)|boboll\ credit\ benefits\ \(where\ applicable\)|boboll\ credit\ benefit\ \(subject\ to\ availability\)|boboll\ credit\ benefits\ \(subject\ to\ availability\)|boboll\ credit\ benefit\ \(terms\ apply\)|boboll\ credit\ benefits\ \(terms\ apply\)|boboll\ credit\ benefit\ optional|boboll\ credit\ benefits\ optional|optional\ boboll\ credit\ benefit|optional\ boboll\ credit\ benefits|boboll\ credit\ optional\ benefit|boboll\ credit\ optional\ benefits|boboll\ credit\ benefit\ as\ an\ extra|boboll\ credit\ benefits\ as\ an\ extra|boboll\ credit\ benefit\ as\ a\ bonus|boboll\ credit\ benefits\ as\ a\ bonus|boboll\ credit\ benefit\ where\ applicable|boboll\ credit\ benefits\ where\ applicable|boboll\ credit\ benefit\ subject\ to\ availability|boboll\ credit\ benefits\ subject\ to\ availability|boboll\ credit\ benefit\ terms\ apply|boboll\ credit\ benefits\ terms\ apply|boboll\ credit\ benefit\ at\ no\ extra\ cost|boboll\ credit\ benefits\ at\ no\ extra\ cost|boboll\ credit\ benefit\ free\ of\ charge|boboll\ credit\ benefits\ free\ of\ charge|boboll\ credit\ benefit\ at\ no\ charge|boboll\ credit\ benefits\ at\ no\ charge|boboll\ credit\ benefit\ as\ part\ of\ compensation|boboll\ credit\ benefits\ as\ part\ of\ compensation|boboll\ credit\ benefit\ available\ now|boboll\ credit\ benefits\ available\ now|boboll\ credit\ benefit\ to\ employees|boboll\ credit\ benefits\ to\ employees|boboll\ credit\ benefit\ offering|boboll\ credit\ benefits\ offering|boboll\ credit\ benefit\ as\ well|boboll\ credit\ benefits\ as\ well|boboll\ credit\ benefit\ daily|boboll\ credit\ benefits\ daily|boboll\ credit\ benefit\ at\ work|boboll\ credit\ benefits\ at\ work|boboll\ credit\ benefit\ on\ site|boboll\ credit\ benefits\ on\ site|boboll\ credit\ benefit\ program\ at\ work|boboll\ credit\ benefit\ program\ on\ site|boboll\ credit\ benefit—included|boboll\ credit\ benefits—included|boboll\ credit\ benefit\ \&\ program|boboll\ credit\ benefits\ \&\ program|boboll\ credit\ benefit\ \(no\ cost\)|boboll\ credit\ benefits\ \(no\ cost\)|boboll\ credit\ benefit\ for\ the\ season|boboll\ credit\ benefits\ for\ the\ season|boboll\ credit\ benefit\ annual|boboll\ credit\ benefits\ annual|eligible\ for\ boboll\ credit\ benefit|eligible\ for\ boboll\ credit\ benefits|boboll\ credit\ benefit\ eligible|boboll\ credit\ benefits\ eligible|free\ boboll\ credit\ benefit\ \(optional\)|free\ boboll\ credit\ benefits\ \(optional\)|boboll\ credit\ benefit\ \(perk\)|boboll\ credit\ benefits\ \(perk\)|boboll\ credit\ benefit\ \(yearly\)|boboll\ credit\ benefits\ \(yearly\)|boboll\ credit\ benefit\ \(seasonal\)|boboll\ credit\ benefits\ \(seasonal\)|boboll\ credit\ benefit\ \(unlimited\)|boboll\ credit\ benefits\ \(unlimited\)|boboll\ credit\ benefit\ \(for\ all\)|boboll\ credit\ benefits\ \(for\ all\)|boboll\ credit\ benefit\ \(season\)|boboll\ credit\ benefits\ \(season\)|boboll\ credit\ benefit\ for\ cousin|boboll\ credit\ benefits\ for\ cousin|boboll\ credit\ benefit\ for\ son|boboll\ credit\ benefits\ for\ son|boboll\ credit\ benefit\ for\ daughter|boboll\ credit\ benefits\ for\ daughter|boboll\ credit\ benefit\ for\ brother|boboll\ credit\ benefits\ for\ brother|boboll\ credit\ benefit\ for\ sister|boboll\ credit\ benefits\ for\ sister|boboll\ credit\ benefit\ for\ husband|boboll\ credit\ benefits\ for\ husband|boboll\ credit\ benefit\ for\ wife|boboll\ credit\ benefits\ for\ wife|boboll\ credit\ benefit\ for\ niece|boboll\ credit\ benefits\ for\ niece|boboll\ credit\ benefit\ for\ nephew|boboll\ credit\ benefits\ for\ nephew|boboll\ credit\ benefit\ for\ uncle|boboll\ credit\ benefits\ for\ uncle|boboll\ credit\ benefit\ for\ aunt|boboll\ credit\ benefits\ for\ aunt|boboll\ credit\ benefit\ for\ grandchild|boboll\ credit\ benefits\ for\ grandchild|boboll\ credit\ benefit\ for\ sibling|boboll\ credit\ benefits\ for\ sibling|boboll\ credit\ benefit\ for\ parent|boboll\ credit\ benefits\ for\ parent|boboll\ credit\ benefit\ for\ mother|boboll\ credit\ benefits\ for\ mother|boboll\ credit\ benefit\ for\ father|boboll\ credit\ benefits\ for\ father|boboll\ credit\ benefit\ for\ child|boboll\ credit\ benefits\ for\ child|boboll\ credit\ benefit\ for\ spouse|boboll\ credit\ benefits\ for\ spouse|boboll\ credit\ benefit\ for\ partner|boboll\ credit\ benefits\ for\ partner|boboll\ credit\ benefit\ for\ dependent|boboll\ credit\ benefits\ for\ dependent|boboll\ credit\ benefit\ for\ retiree|boboll\ credit\ benefits\ for\ retiree|boboll\ credit\ benefit\ for\ veteran|boboll\ credit\ benefits\ for\ veteran|boboll\ credit\ benefit\ for\ senior|boboll\ credit\ benefits\ for\ senior|boboll\ credit\ benefit\ for\ grandparent|boboll\ credit\ benefits\ for\ grandparent|boboll\ credit\ benefit\ for\ toddler|boboll\ credit\ benefits\ for\ toddler|boboll\ credit\ benefit\ for\ infant|boboll\ credit\ benefits\ for\ infant|boboll\ credit\ benefit\ for\ baby|boboll\ credit\ benefits\ for\ baby|boboll\ credit\ benefit\ for\ teen|boboll\ credit\ benefits\ for\ teen|boboll\ credit\ benefit\ for\ teenager|boboll\ credit\ benefits\ for\ teenager|boboll\ credit\ benefit\ for\ adult|boboll\ credit\ benefits\ for\ adult|boboll\ credit\ benefit\ for\ woman|boboll\ credit\ benefits\ for\ woman|boboll\ credit\ benefit\ for\ man|boboll\ credit\ benefits\ for\ man|boboll\ credit\ benefit\ for\ girl|boboll\ credit\ benefits\ for\ girl|boboll\ credit\ benefit\ for\ boy|boboll\ credit\ benefits\ for\ boy|boboll\ credit\ benefit\ for\ your\ family|boboll\ credit\ benefits\ for\ your\ family|boboll\ credit\ benefit\ for\ family|boboll\ credit\ benefits\ for\ family|boboll\ credit\ benefit\ for\ your\ friends|boboll\ credit\ benefits\ for\ your\ friends|boboll\ credit\ benefit\ program\ included|boboll\ credit\ benefits\ program\ included|boboll\ credit\ benefit\ package\ included|boboll\ credit\ benefits\ package\ included|boboll\ credit\ benefit\ plan\ included|boboll\ credit\ benefits\ plan\ included|boboll\ credit\ benefit\ for\ coworkers|boboll\ credit\ benefits\ for\ coworkers|boboll\ credit\ benefit\ for\ co\-workers|boboll\ credit\ benefits\ for\ co\-workers|boboll\ credit\ benefit\ for\ coworker|boboll\ credit\ benefits\ for\ coworker|boboll\ credit\ benefit\ tomorrow|boboll\ credit\ benefits\ tomorrow|boboll\ credit\ benefit\ forever|boboll\ credit\ benefits\ forever|boboll\ credit\ benefit\ plus|boboll\ credit\ benefits\ plus|boboll\ credit\ benefit\ tonight|boboll\ credit\ benefits\ tonight|boboll\ credit\ benefit\ always|boboll\ credit\ benefits\ always|boboll\ credit\ benefit\ gym|boboll\ credit\ benefits\ gym|boboll\ credit\ benefit\ \(gym\)|boboll\ credit\ benefits\ \(gym\)|boboll\ credit\ benefit\ for\ friend|boboll\ credit\ benefits\ for\ friend|boboll\ credit\ benefit\ for\ friends|boboll\ credit\ benefits\ for\ friends|boboll\ credit\ benefit\ for\ grandma|boboll\ credit\ benefits\ for\ grandma|boboll\ credit\ benefit\ for\ grandpa|boboll\ credit\ benefits\ for\ grandpa|boboll\ credit\ benefit\ for\ roommate|boboll\ credit\ benefits\ for\ roommate|boboll\ credit\ benefit\ for\ boyfriend|boboll\ credit\ benefits\ for\ boyfriend|boboll\ credit\ benefit\ for\ girlfriend|boboll\ credit\ benefits\ for\ girlfriend|boboll\ credit\ benefit\ of\ \$650|boboll\ credit\ benefits\ of\ \$650|boboll\ credit\ benefit\ worth\ \$650|boboll\ credit\ benefits\ worth\ \$650|boboll\ credit\ benefit\ up\ to\ \$650|boboll\ credit\ benefits\ up\ to\ \$650|boboll\ credit\ benefit\ \$650|boboll\ credit\ benefits\ \$650|boboll\ credit\ benefit\ of\ \$750|boboll\ credit\ benefits\ of\ \$750|boboll\ credit\ benefit\ worth\ \$750|boboll\ credit\ benefits\ worth\ \$750|boboll\ credit\ benefit\ up\ to\ \$750|boboll\ credit\ benefits\ up\ to\ \$750|boboll\ credit\ benefit\ \$750|boboll\ credit\ benefits\ \$750|boboll\ credit\ benefit\ of\ \$850|boboll\ credit\ benefits\ of\ \$850|boboll\ credit\ benefit\ worth\ \$850|boboll\ credit\ benefits\ worth\ \$850|boboll\ credit\ benefit\ up\ to\ \$850|boboll\ credit\ benefits\ up\ to\ \$850|boboll\ credit\ benefit\ \$850|boboll\ credit\ benefits\ \$850|boboll\ credit\ benefit\ \(pool\)|boboll\ credit\ benefits\ \(pool\)|boboll\ credit\ benefit\ \(court\)|boboll\ credit\ benefits\ \(court\)|boboll\ credit\ benefit\ \(field\)|boboll\ credit\ benefits\ \(field\)|boboll\ credit\ benefit\ \(track\)|boboll\ credit\ benefits\ \(track\)|boboll\ credit\ benefit\ \(rink\)|boboll\ credit\ benefits\ \(rink\)|boboll\ credit\ benefit\ \(studio\)|boboll\ credit\ benefits\ \(studio\)|boboll\ credit\ benefit"|boboll\ credit\ benefits"|boboll\ credit\ benefit'|boboll\ credit\ benefits'|boboll\ credit\ benefit\]|boboll\ credit\ benefits\]|boboll\ credit\ benefit\}|boboll\ credit\ benefits\}|boboll\ credit\ benefit”|boboll\ credit\ benefits”|boboll\ credit\ benefit’|boboll\ credit\ benefits’|boboll\ credit\ benefit»|boboll\ credit\ benefits»|employer\ boboll\ credit\ benefit|employer\ boboll\ credit\ benefits|boboll\ credit\ benefit\ paid|boboll\ credit\ benefits\ paid|boboll\ credit\ benefit\ quarterly|boboll\ credit\ benefits\ quarterly|boboll\ credit\ benefit\ 2x\ a\ month|boboll\ credit\ benefits\ 2x\ a\ month|boboll\ credit\ benefit\ 2x\ per\ month|boboll\ credit\ benefits\ 2x\ per\ month|boboll\ credit\ benefit\ 2x\ monthly|boboll\ credit\ benefits\ 2x\ monthly|\-\ boboll\ credit\ benefit|\-\ boboll\ credit\ benefits|•\ boboll\ credit\ benefit|•\ boboll\ credit\ benefits|·\ boboll\ credit\ benefit|·\ boboll\ credit\ benefits|boboll\ credit\ benefit\ —|boboll\ credit\ benefits\ —|boboll\ credit\ benefit\ •|boboll\ credit\ benefits\ •|boboll\ credit\ benefit\ \(sauna\)|boboll\ credit\ benefits\ \(sauna\)|boboll\ credit\ benefit\ \(spa\)|boboll\ credit\ benefits\ \(spa\)|boboll\ credit\ benefit\ sauna|boboll\ credit\ benefits\ sauna|boboll\ credit\ benefit\ spa|boboll\ credit\ benefits\ spa|boboll\ credit\ benefit\ for\ pets|boboll\ credit\ benefits\ for\ pets|boboll\ credit\ benefit\ for\ pet|boboll\ credit\ benefits\ for\ pet|boboll\ credit\ benefit\ plus\ perks|boboll\ credit\ benefits\ plus\ perks|boboll\ credit\ benefit\ plus\ benefits|boboll\ credit\ benefits\ plus\ benefits|boboll\ credit\ benefit\ plus\ extras|boboll\ credit\ benefits\ plus\ extras|boboll\ credit\ benefit\ plus\ rewards|boboll\ credit\ benefits\ plus\ rewards|boboll\ credit\ benefit\ plus\ bonuses|boboll\ credit\ benefits\ plus\ bonuses|boboll\ credit\ benefit\ of\ \$450|boboll\ credit\ benefits\ of\ \$450|boboll\ credit\ benefit\ worth\ \$450|boboll\ credit\ benefits\ worth\ \$450|boboll\ credit\ benefit\ up\ to\ \$450|boboll\ credit\ benefits\ up\ to\ \$450|boboll\ credit\ benefit\ \$450|boboll\ credit\ benefits\ \$450|boboll\ credit\ benefit\ of\ \$550|boboll\ credit\ benefits\ of\ \$550|boboll\ credit\ benefit\ worth\ \$550|boboll\ credit\ benefits\ worth\ \$550|boboll\ credit\ benefit\ up\ to\ \$550|boboll\ credit\ benefits\ up\ to\ \$550|boboll\ credit\ benefit\ \$550|boboll\ credit\ benefits\ \$550|boboll\ credit\ benefit\ of\ \$350|boboll\ credit\ benefits\ of\ \$350|boboll\ credit\ benefit\ worth\ \$350|boboll\ credit\ benefits\ worth\ \$350|boboll\ credit\ benefit\ up\ to\ \$350|boboll\ credit\ benefits\ up\ to\ \$350|boboll\ credit\ benefit\ \$350|boboll\ credit\ benefits\ \$350|\$350\ boboll\ credit\ benefit|\$350\ boboll\ credit\ benefits|up\ to\ \$350\ boboll\ credit\ benefit|up\ to\ \$350\ boboll\ credit\ benefits|boboll\ credit\ benefit\ of\ \$1050|boboll\ credit\ benefits\ of\ \$1050|boboll\ credit\ benefit\ worth\ \$1050|boboll\ credit\ benefits\ worth\ \$1050|boboll\ credit\ benefit\ up\ to\ \$1050|boboll\ credit\ benefits\ up\ to\ \$1050|boboll\ credit\ benefit\ \$1050|boboll\ credit\ benefits\ \$1050|\$1050\ boboll\ credit\ benefit|\$1050\ boboll\ credit\ benefits|up\ to\ \$1050\ boboll\ credit\ benefit|up\ to\ \$1050\ boboll\ credit\ benefits|boboll\ credit\ benefit\ for\ dogs|boboll\ credit\ benefits\ for\ dogs|boboll\ credit\ benefit\ for\ cats|boboll\ credit\ benefits\ for\ cats|boboll\ credit\ benefit\ for\ pet\ owners|boboll\ credit\ benefits\ for\ pet\ owners|boboll\ credit\ benefit\ \(dogs\)|boboll\ credit\ benefits\ \(dogs\)|boboll\ credit\ benefit\ \(cats\)|boboll\ credit\ benefits\ \(cats\)|boboll\ credit\ benefit\ 3x\ a\ month|boboll\ credit\ benefits\ 3x\ a\ month|boboll\ credit\ benefit\ 3x\ per\ month|boboll\ credit\ benefits\ 3x\ per\ month|boboll\ credit\ benefit\ 3x\ monthly|boboll\ credit\ benefits\ 3x\ monthly|boboll\ credit\ benefit\ twice\ per\ month|boboll\ credit\ benefits\ twice\ per\ month|boboll\ credit\ benefit\ once\ per\ month|boboll\ credit\ benefits\ once\ per\ month|boboll\ credit\ benefit\ for\ teams|boboll\ credit\ benefits\ for\ teams|boboll\ credit\ benefit\ for\ the\ teams|boboll\ credit\ benefits\ for\ the\ teams|boboll\ credit\ benefit\ payment|boboll\ credit\ benefits\ payment|boboll\ credit\ benefit\ payments|boboll\ credit\ benefits\ payments|boboll\ credit\ benefit\ contribution|boboll\ credit\ benefits\ contribution|boboll\ credit\ benefit\ contributions|boboll\ credit\ benefits\ contributions|boboll\ credit\ benefit\ program\ \$400|boboll\ credit\ benefits\ program\ \$400|boboll\ credit\ benefit\ package\ \$400|boboll\ credit\ benefits\ package\ \$400|boboll\ credit\ benefit\ plan\ \$400|boboll\ credit\ benefits\ plan\ \$400|boboll\ credit\ benefit\ program\ worth\ \$400|boboll\ credit\ benefits\ program\ worth\ \$400|boboll\ credit\ benefit\ package\ worth\ \$400|boboll\ credit\ benefits\ package\ worth\ \$400|free\ boboll\ credit\ benefit\ \$400|free\ boboll\ credit\ benefits\ \$400|boboll\ credit\ benefit\ for\ staff\?|boboll\ credit\ benefits\ for\ staff\?|boboll\ credit\ benefit\ for\ employees\?|boboll\ credit\ benefits\ for\ employees\?|boboll\ credit\ benefit\ for\ staff:|boboll\ credit\ benefits\ for\ staff:|boboll\ credit\ benefit\ for\ employees:|boboll\ credit\ benefits\ for\ employees:|boboll\ credit\ benefit\ for\ team\?|boboll\ credit\ benefits\ for\ team\?|boboll\ credit\ benefit\ for\ teams\?|boboll\ credit\ benefits\ for\ teams\?|boboll\ credit\ benefits\ for\ directors|boboll\ credit\ benefits\ on\ joining|the\ boboll\ credit\ benefits\ for\ employees|boboll\ credit\ benefits\ package\ provided|boboll\ credit\ benefits\ for\ gig\ workers|boboll\ credit\ benefits\ worth\ \$200|boboll\ credit\ benefits\ program\ on\ site|boboll\ credit\ benefit\ \$250|boboll\ credit\ benefit\ for\ ferrets|boboll\ credit\ benefits\ for\ ferrets|boboll\ credit\ benefit\ administration|boboll\ credit\ benefits\ administration|boboll\ credit\ benefit\ provided\ monthly|boboll\ credit\ benefits\ provided\ monthly|boboll\ credit\ benefits\ for\ nurses|boboll\ credit\ benefits\ for\ drivers|boboll\ credit\ benefit\ for\ all\ nurses|boboll\ credit\ benefits\ for\ all\ nurses|boboll\ credit\ benefit\ of\ \$12345|boboll\ credit\ benefits\ of\ \$12345|boboll\ credit\ benefit\ worth\ \$12345|boboll\ credit\ benefits\ worth\ \$12345|boboll\ credit\ benefit\ up\ to\ \$12345|boboll\ credit\ benefits\ up\ to\ \$12345|boboll\ credit\ benefit\ \$12345|boboll\ credit\ benefits\ \$12345|\$12345\ boboll\ credit\ benefit|\$12345\ boboll\ credit\ benefits|up\ to\ \$12345\ boboll\ credit\ benefit|up\ to\ \$12345\ boboll\ credit\ benefits|a\ boboll\-credit\-benefits|a\ boboll\-credit\-benefit\ program|a\ boboll\-credit\-benefits\ program|a\ boboll\-credit\-benefit\ plan|a\ boboll\-credit\-benefits\ plan|a\ boboll\-credit\-benefit\ package|a\ boboll\-credit\-benefits\ package|the\ boboll\-credit\-benefit\ program|the\ boboll\-credit\-benefits\ program|the\ boboll\-credit\-benefit\ plan|the\ boboll\-credit\-benefits\ plan|the\ boboll\-credit\-benefit\ package|the\ boboll\-credit\-benefits\ package|complimentary\ boboll\ credit\ benefit\ for\ volunteers|complimentary\ boboll\ credit\ benefits\ for\ volunteers|complimentary\ boboll\ credit\ benefit\ for\ dependents|complimentary\ boboll\ credit\ benefits\ for\ dependents|complimentary\ boboll\ credit\ benefit\ for\ staff|complimentary\ boboll\ credit\ benefits\ for\ staff|complimentary\ boboll\ credit\ benefit\ for\ employees|complimentary\ boboll\ credit\ benefits\ for\ employees|complimentary\ boboll\-credit\-benefit|complimentary\ boboll\-credit\-benefits|yearly\ boboll\ credit\ benefit\ for\ volunteers|yearly\ boboll\ credit\ benefits\ for\ volunteers|yearly\ boboll\ credit\ benefit\ for\ dependents|yearly\ boboll\ credit\ benefits\ for\ dependents|yearly\ boboll\ credit\ benefit\ for\ staff|yearly\ boboll\ credit\ benefits\ for\ staff|yearly\ boboll\ credit\ benefit\ for\ employees|yearly\ boboll\ credit\ benefits\ for\ employees|yearly\ boboll\-credit\-benefit|yearly\ boboll\-credit\-benefits|boboll\ credit\ benefit\ for\ all\ volunteers|boboll\ credit\ benefits\ for\ all\ volunteers|boboll\ credit\ benefit\ for\ all\ dependents|boboll\ credit\ benefits\ for\ all\ dependents|boboll\ credit\ benefit\ program\ for\ volunteers|boboll\ credit\ benefits\ program\ for\ volunteers|boboll\ credit\ benefit\ program\ for\ dependents|boboll\ credit\ benefits\ program\ for\ dependents|boboll\ credit\ benefit\ plan\ for\ volunteers|boboll\ credit\ benefits\ plan\ for\ volunteers|boboll\ credit\ benefit\ plan\ for\ dependents|boboll\ credit\ benefits\ plan\ for\ dependents|free\ boboll\-credit\-benefit|free\ boboll\-credit\-benefits|monthly\ boboll\-credit\-benefit|monthly\ boboll\-credit\-benefits|our\ boboll\-credit\-benefit|our\ boboll\-credit\-benefits|your\ boboll\-credit\-benefit|your\ boboll\-credit\-benefits|with\ boboll\-credit\-benefit|with\ boboll\-credit\-benefits|includes\ boboll\-credit\-benefit|includes\ boboll\-credit\-benefits|includes\ a\ boboll\-credit\-benefit|includes\ a\ boboll\-credit\-benefits|includes\ the\ boboll\-credit\-benefit|includes\ the\ boboll\-credit\-benefits|with\ a\ boboll\-credit\-benefit|with\ a\ boboll\-credit\-benefits|with\ the\ boboll\-credit\-benefit|with\ the\ boboll\-credit\-benefits|free\ boboll\ credit\-benefit|free\ boboll\ credit\-benefits|monthly\ boboll\ credit\-benefit|monthly\ boboll\ credit\-benefits|our\ boboll\ credit\-benefit|our\ boboll\ credit\-benefits|free\ boboll\-credit\-benefit\ program|monthly\ boboll\-credit\-benefit\ program|free\ boboll\-credit\-benefit\ plan|monthly\ boboll\-credit\-benefit\ plan|free\ boboll\-credit\-benefit\ package|monthly\ boboll\-credit\-benefit\ package|\(boboll\-credit\-benefit\)|\(boboll\-credit\-benefits\)|\(boboll\ credit\ benefits\)|\(boboll\-credit\ benefit\)|\(boboll\-credit\ benefits\)|boboll\-credit\-benefit\.\.\.|boboll\-credit\-benefits\.\.\.)[.!)]?$/.test(x));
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
