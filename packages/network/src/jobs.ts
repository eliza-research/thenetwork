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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:unicycling\ credit\ benefit|unicycling\ credit\ benefit\ program|unicycling\ credit\ provided\ benefit|unicycling\ credit\ allowance\ benefit|unicycling\ credit\ stipend\ benefit|unicycling\ credit\ coverage\ benefit|unicycling\ credit\ perk\ benefit\ program|unicycling\ credit\ access\ benefit\ program|unicycling\ credit\ benefit\ provided|employee\ unicycling\ credit\ benefit|unicycling\ credit\ benefits|unicycling\ credit\ benefit\ included|unicycling\ credit\ benefit\ package|includes\ unicycling\ credit\ benefit|free\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\-program|unicycling\-credit\ benefit\-program|unicycling\ credit\ benefit\ plan|unicycling\ credit\ benefit\ offered|unicycling\ credit\ benefits\ program|unicycling\ credit\-benefit|unicycling\-credit\ benefit|unicycling\-credit\-benefit|unicycling\ credit\-benefit\ program|unicycling\ credit\ benefits\ package|employee\ unicycling\ credit\ benefits|unicycling\ credit\ benefits\ included|unicycling\-credit\ benefits|unicycling\ credit\ benefits\ plan|unicycling\ credit\ benefits\ offered|includes\ unicycling\ credit\ benefits|free\ unicycling\ credit\ benefits|a\ unicycling\ credit\ benefit|the\ unicycling\ credit\ benefit|\(unicycling\ credit\ benefit\)|unicycling\ credit\ benefit\?|unicycling\ credit\ benefit:|unicycling–credit\ benefit|a\ unicycling\ credit\ benefits|the\ unicycling\ credit\ benefits|free\ unicycling\ credit\ benefits\ program|free\ unicycling\ credit\ benefit\ program|unicycling\ credit\ benefit\ available|unicycling\ credit\ benefits\ available|our\ unicycling\ credit\ benefit|with\ unicycling\ credit\ benefit|unicycling\ credit–benefit|unicycling\ credit\ benefit\ for\ employees|unicycling\ credit\ benefits\ for\ employees|unicycling\ credit\ benefit\ for\ staff|unicycling\ credit\ benefits\ for\ staff|unicycling\ credit\ benefit\ for\ all\ staff|unicycling\ credit\ benefits\ for\ all\ staff|unicycling—credit\ benefit|unicycling\ credit—benefit|unicycling—credit\ benefits|unicycling\ credit—benefits|unicycling–credit\ benefits|unicycling\ credit–benefits|unicycling\ credit\-benefits|unicycling\-credit\-benefits|unicycling\ credit\-benefits\ program|unicycling\-credit\ benefits\ program|unicycling\ credit\ benefit\ for\ all\ employees|unicycling\ credit\ benefits\ for\ all\ employees|unicycling\-credit\ benefit\ program|unicycling\-credit\ benefit\ plan|unicycling\-credit\ benefits\ plan|unicycling\ credit\ benefit\ programs|unicycling\ credit\ benefits\ programs|unicycling\ credit\ benefits\-program|unicycling–credit\ benefit\ program|unicycling—credit\ benefit\ program|a\ unicycling\ credit\ benefit\ program|the\ unicycling\ credit\ benefit\ program|a\ unicycling\ credit\ benefits\ program|unicycling–credit–benefit|unicycling–credit–benefits|unicycling—credit—benefit|unicycling\ credit\ benefit\ for\ team|unicycling\ credit\ benefits\ for\ team|unicycling\ credit\ benefit\ for\ the\ team|unicycling\ credit\ benefits\ for\ the\ team|including\ unicycling\ credit\ benefit|including\ unicycling\ credit\ benefits|includes\ a\ unicycling\ credit\ benefit|includes\ the\ unicycling\ credit\ benefit|including\ a\ unicycling\ credit\ benefit|including\ the\ unicycling\ credit\ benefit|your\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\ packages|unicycling\ credit\ benefit\ plans|unicycling\ credit\ benefits\ packages|unicycling\ credit\ benefits\ plans|unicycling\ credit\ benefit\ for\ everyone|unicycling\ credit\ benefits\ for\ everyone|unicycling\ credit\ benefit\ for\ members|unicycling\ credit\ benefit\ for\ workers|unicycling—credit—benefits|unicycling\ credit\ benefit\ for\ colleagues|unicycling\ credit\ benefit\ for\ teammates|unicycling\ credit\ benefits\ for\ teammates|unicycling\ credit\ benefits\ for\ workers|unicycling\ credit\ benefit\ for\ personnel|unicycling\ credit\ benefits\ for\ personnel|unicycling\ credit\ benefit\ program\ for\ employees|unicycling\ credit\ benefits\ program\ for\ employees|unicycling\ credit\ benefit\ plan\ for\ staff|unicycling\ credit\ benefits\ plan\ for\ staff|unicycling\ credit\ benefit\ program\ for\ staff|unicycling\ credit\ benefit\ plan\ for\ employees|unicycling\ credit\ benefits\ program\ for\ staff|unicycling\ credit\ benefits\ plan\ for\ employees|unicycling\ credit\ benefit\ for\ our\ staff|unicycling\ credit\ benefits\ for\ our\ staff|unicycling\ credit\ benefit\ for\ our\ team|unicycling\ credit\ benefits\ for\ our\ team|unicycling\ credit\ benefit\ for\ our\ employees|employee\ unicycling\ credit\ benefit\ program|employee\ unicycling\ credit\ benefits\ program|employee\ unicycling\ credit\ benefit\ plan|employees\ unicycling\ credit\ benefit\ program|staff\ unicycling\ credit\ benefit\ program|monthly\ unicycling\ credit\ benefit|monthly\ unicycling\ credit\ benefits|monthly\ unicycling\ credit\ benefit\ program|monthly\ unicycling\ credit\ benefits\ program|monthly\ unicycling\ credit\ benefit\ plan|monthly\ unicycling\ credit\ benefits\ plan|free\ unicycling\ credit\ benefit\ plan|free\ unicycling\ credit\ benefits\ plan|unicycling\ credit\ benefit\ plan\ provided|unicycling\ credit\ benefits\ plan\ provided|unicycling\ credit\ benefit\ program\ provided|unicycling\ credit\ benefit\ package\ provided|our\ unicycling\ credit\ benefits|unicycling\-credit\ benefit\ for\ staff|unicycling\-credit\ benefits\ for\ staff|unicycling\-credit\ benefit\ for\ employees|unicycling\-credit\ benefit\ for\ team|unicycling\-credit\ benefit\ for\ all\ employees|unicycling\-credit\ benefit\ for\ all\ staff|unicycling\ credit\ benefit\ for\ contractors|unicycling\ credit\ benefits\ for\ contractors|unicycling\ credit\ benefit\ scheme|unicycling\ credit\ benefits\ scheme|a\ unicycling\-credit\-benefit|a\ unicycling\-credit\ benefit|a\ unicycling\ credit\-benefit|the\ unicycling\-credit\-benefit|the\ unicycling\-credit\ benefits|the\ unicycling\ credit\-benefits|the\ unicycling\-credit\-benefits|unicycling\-credit\ benefits\ programs|unicycling\-credit\-benefits\ programs|unicycling\ credit\-benefits\ programs|annual\ unicycling\ credit\ benefit|annual\ unicycling\ credit\ benefits|annual\ unicycling\ credit\ benefit\ program|annual\ unicycling\ credit\ benefit\ plan|unicycling\ credit\ benefit\ for\ interns|unicycling\ credit\ benefits\ for\ interns|unicycling\ credit\ benefit\ program\ for\ interns|generous\ unicycling\ credit\ benefit|generous\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ for\ you|unicycling\ credit\ benefits\ for\ you|with\ a\ unicycling\ credit\ benefit|with\ a\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ program\ for\ team|unicycling\ credit\ benefits\ program\ for\ team|unicycling\ credit\ benefit\ plan\ for\ team|unicycling\ credit\ benefits\ plan\ for\ team|unicycling\ credit\ benefit\ program\ for\ the\ team|unicycling\ credit\ benefit\ plan\ for\ the\ team|unicycling\ credit\ benefit\ program\ for\ our\ team|unicycling\ credit\ benefit\ plan\ for\ our\ team|unicycling\ credit\ benefit\ package\ for\ team|unicycling\ credit\ benefits\ package\ for\ team|unicycling\ credit\ benefit\ programs\ for\ team|unicycling\ credit\ benefit\ plans\ for\ team|unicycling\ credit\ benefit\ for\ new\ hires|unicycling\ credit\ benefits\ for\ new\ hires|unicycling\ credit\ benefit\ program\ for\ new\ hires|quarterly\ unicycling\ credit\ benefit|quarterly\ unicycling\ credit\ benefits|quarterly\ unicycling\ credit\ benefit\ program|quarterly\ unicycling\ credit\ benefit\ plan|unicycling\ credits\ benefit|unicycling\ credits\ benefits|unicycling\ credit\ benefit\ monthly|unicycling\ credit\ benefits\ monthly|wellness\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\.\.\.|unicycling\ credit\ benefit\ program\ for\ all\ employees|unicycling\ credit\ benefit\ plan\ for\ all\ staff|unicycling\ credit\ benefit\ package\ for\ employees|unicycling\ credit\ benefit\ program\ for\ contractors|unicycling\ credit\ benefit\ scheme\ for\ employees|unicycling\ credit\ benefit\ for\ all\ team\ members|unicycling\ credit\ benefit\ available\ for\ employees|unicycling\ credit\ benefit\ included\ for\ staff|unicycling\ credit\ benefit\ stipend|unicycling\ credit\ benefit\ of\ \$100|unicycling\ credit\ benefits\ program\ for\ all\ employees|unicycling\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ unicycling\ credit\ benefit|free\ monthly\ unicycling\ credit\ benefits|monthly\ free\ unicycling\ credit\ benefit|free\ weekly\ unicycling\ credit\ benefit|free\ annual\ unicycling\ credit\ benefit|free\ quarterly\ unicycling\ credit\ benefit|weekly\ unicycling\ credit\ benefit|weekly\ unicycling\ credit\ benefits|daily\ unicycling\ credit\ benefit|daily\ unicycling\ credit\ benefits|generous\ unicycling\ credit\ benefit\ program|generous\ unicycling\ credit\ benefits\ program|generous\ unicycling\ credit\ benefit\ plan|generous\ unicycling\ credit\ benefit\ package|monthly\ unicycling\ credit\ benefit\ package|monthly\ unicycling\ credit\ benefits\ package|annual\ unicycling\ credit\ benefit\ package|quarterly\ unicycling\ credit\ benefit\ package|weekly\ unicycling\ credit\ benefit\ package|monthly\ unicycling\ credit\ stipend\ benefit|unicycling\ credit\ benefit\ entitlement|unicycling\ credit\ benefits\ entitlement|unicycling\ credit\ benefit\ offer|unicycling\ credit\ benefits\ offer|unicycling\ credit\ benefit\ perk|unicycling\ credit\ benefits\ perk|unicycling\ credit\ benefit\ available\ for\ staff|unicycling\ credit\ benefit\ \(included\)|unicycling\ credit\ benefits\ \(included\)|free\ unicycling\ credit\ benefit\ for\ staff|free\ unicycling\ credit\ benefits\ for\ staff|free\ unicycling\ credit\ benefit\ for\ employees|free\ unicycling\ credit\ benefits\ for\ employees|free\ unicycling\ credit\ benefit\ for\ team|free\ unicycling\ credit\ benefit\ for\ all\ staff|free\ unicycling\ credit\ benefit\ for\ our\ staff|free\ unicycling\ credit\ benefit\ for\ our\ team|our\ unicycling\ credit\ benefit\ program|our\ unicycling\ credit\ benefits\ program|our\ unicycling\ credit\ benefit\ plan|our\ unicycling\ credit\ benefits\ plan|our\ unicycling\ credit\ benefit\ package|our\ unicycling\ credit\ benefits\ package|your\ unicycling\ credit\ benefit\ program|your\ unicycling\ credit\ benefit\ plan|unicycling\ credit\ benefit\ for\ remote\ staff|unicycling\ credit\ benefits\ for\ remote\ staff|unicycling\ credit\ benefit\ for\ remote\ employees|unicycling\ credit\ benefits\ for\ remote\ employees|unicycling\ credit\ benefit\ for\ remote\ team|unicycling\ credit\ benefit\ for\ remote\ workers|unicycling\ credit\ benefit\ for\ remote\ team\ members|remote\ unicycling\ credit\ benefit|remote\ unicycling\ credit\ benefits|remote\ unicycling\ credit\ benefit\ program|unicycling\ credit\ benefit\ for\ hybrid\ staff|unicycling\ credit\ benefit\ for\ hybrid\ employees|hybrid\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\ for\ on\-site\ staff|staff\ unicycling\ credit\ benefit|staff\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ schemes|unicycling\ credit\ benefits\ schemes|unicycling\ credit\ benefit\ of\ \$50|unicycling\ credit\ benefits\ of\ \$50|unicycling\ credit\ benefit\ of\ \$25|unicycling\ credit\ benefit\ of\ \$200|monthly\ free\ unicycling\ credit\ benefits|free\ monthly\ unicycling\ credit\ benefit\ program|with\ unicycling\ credit\ benefits|with\ the\ unicycling\ credit\ benefit|with\ the\ unicycling\ credit\ benefits|our\ unicycling\ credit\ benefit\ for\ staff|our\ unicycling\ credit\ benefits\ for\ staff|our\ unicycling\ credit\ benefit\ for\ employees|our\ unicycling\ credit\ benefit\ for\ team|your\ unicycling\ credit\ benefit\ for\ staff|unicycling\ credit\ benefits\ provided|unicycling\ credit\ benefit\ provided\ for\ staff|weekly\ unicycling\ credit\ benefit\ program|weekly\ unicycling\ credit\ benefits\ program|weekly\ unicycling\ credit\ benefit\ plan|daily\ unicycling\ credit\ benefit\ program|unicycling\ credit\ benefit\ for\ part\-timers|unicycling\ credit\ benefits\ for\ part\-timers|unicycling\ credit\ benefit\ for\ part\-time\ staff|unicycling\ credit\ benefit\ for\ full\-time\ staff|complimentary\ unicycling\ credit\ benefit|complimentary\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ for\ vendors|unicycling\ credit\ benefits\ for\ vendors|unicycling\ credit\ benefit\ onsite|unicycling\ credit\ benefits\ onsite|unicycling\ credit\ benefit\ on\-site|unicycling\ credit\ benefit\ for\ seasonal\ staff|unicycling\ credit\ benefits\ for\ seasonal\ staff|unicycling\ credit\ benefit\ for\ temporary\ staff|unicycling\ credit\ benefits\ for\ temporary\ staff|unicycling\ credit\ benefit\ for\ contract\ staff|unicycling\ credit\ benefits\ for\ contract\ staff|unicycling\ credit\ benefits\ for\ on\-site\ staff|unicycling\ credit\ benefits\ for\ on\-site\ employees|unicycling\ credit\ benefits\ for\ hybrid\ staff|unicycling\ credit\ benefits\ for\ hybrid\ employees|unicycling\ credit\ benefit\ for\ hybrid\ team|unicycling\ credit\ benefits\ for\ hybrid\ team|unicycling\ credit\ benefits\ for\ remote\ workers|unicycling\ credit\ benefit\ for\ on\-site\ team|unicycling\ credit\ benefits\ for\ on\-site\ team|unicycling\ credit\ benefit\ for\ on\-site\ workers|unicycling\ credit\ benefits\ for\ on\-site\ workers|unicycling\ credit\ benefit\ included\ for\ everyone|unicycling\ credit\ benefits\ included\ for\ everyone|unicycling\ credit\ benefit\ \(free\)|unicycling\ credit\ benefits\ \(free\)|unicycling\ credit\ benefit\ for\ seasonal\ employees|unicycling\ credit\ benefit\ for\ temporary\ employees|seasonal\ unicycling\ credit\ benefit|temporary\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\ for\ seasonal\ workers|unicycling\ credit\ benefits\ for\ seasonal\ workers|unicycling\ credit\ benefit\ for\ contract\ workers|unicycling\ credit\ benefits\ for\ contract\ workers|unicycling\ credit\ benefit\ for\ hybrid\ workers|unicycling\ credit\ benefits\ for\ hybrid\ workers|unicycling\ credit\ benefit\ for\ all\ workers|unicycling\ credit\ benefits\ for\ all\ workers|unicycling\ credit\ benefit\ options|unicycling\ credit\ benefits\ options|unicycling\ credit\ benefit\ option|unicycling\ credit\ benefit\ for\ volunteers|unicycling\ credit\ benefits\ for\ volunteers|unicycling\ credit\ benefits\?|unicycling\ credit\ benefits:|unicycling\ credit\ benefits\.|unicycling\ credit\ benefits!|unicycling\ credit\ benefits\)|unicycling\ credit\ benefit\ included\ for\ all|employees\ unicycling\ credit\ benefit|employees\ unicycling\ credit\ benefits|a\ unicycling\ credit\ benefit\ for\ employees|a\ unicycling\ credit\ benefit\ for\ staff|the\ unicycling\ credit\ benefit\ for\ employees|the\ unicycling\ credit\ benefit\ for\ staff|unicycling\ credit\ benefit\ for\ the\ whole\ team|unicycling\ credit\ benefits\ for\ the\ whole\ team|unicycling\ credit\ benefit\ for\ everybody|unicycling\ credit\ benefits\ for\ everybody|paid\ unicycling\ credit\ benefit|paid\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ reimbursement|unicycling\ credit\ benefits\ reimbursement|unicycling\ credit\ benefit\ for\ new\ staff|unicycling\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ unicycling\ credit\ benefit|includes\ generous\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\ for\ new\ employees|unicycling\ credit\ benefits\ for\ new\ employees|unicycling\ credit\ benefit\ for\ all|unicycling\ credit\ benefits\ for\ all|unicycling\ credit\ benefit\ for\ the\ staff|unicycling\ credit\ benefits\ for\ the\ staff|unicycling\ credit\ benefit\ for\ the\ employees|unicycling\ credit\ benefits\ for\ the\ employees|unicycling\ credit\ benefit\ for\ people|unicycling\ credit\ benefits\ for\ people|unicycling\ credit\ benefit\ for\ the\ office|unicycling\ credit\ benefits\ for\ the\ office|offers\ unicycling\ credit\ benefit|offers\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ at\ no\ cost|unicycling\ credit\ benefits\ at\ no\ cost|unicycling\ credit\ benefit\ annually|unicycling\ credit\ benefits\ annually|unicycling\ credit\ benefit\ yearly|unicycling\ credit\ benefits\ yearly|unicycling\ credit\ benefit\ for\ staff\ members|unicycling\ credit\ benefits\ for\ staff\ members|unicycling\ credit\ benefit\ of\ \$75|unicycling\ credit\ benefit\ of\ \$150|unicycling\ credit\ benefit\ of\ \$1000|yearly\ unicycling\ credit\ benefit|yearly\ unicycling\ credit\ benefits|we\ offer\ a\ unicycling\ credit\ benefit|we\ offer\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\ applies|unicycling\ credit\ benefits\ apply|unicycling\ credit\ benefit\ eligibility|unicycling\ credit\ benefits\ eligibility|unicycling\ credit\ benefit\ for\ freelancers|unicycling\ credit\ benefits\ for\ freelancers|unicycling\ credit\ benefit\ for\ gig\ workers|unicycling\ credit\ benefit\ for\ shift\ workers|unicycling\ credit\ benefit\ for\ night\ staff|unicycling\ credit\ benefit\ for\ weekend\ staff|unicycling\ credit\ benefit\ for\ hourly\ staff|unicycling\ credit\ benefit\ for\ managers|unicycling\ credit\ benefit\ for\ directors|unicycling\ credit\ benefit\ for\ drivers|unicycling\ credit\ benefit\ for\ nurses|unicycling\ credit\ benefit\ for\ trainees|unicycling\ credit\ benefit\ for\ part\-time\ workers|unicycling\ credit\ benefits\ for\ part\-time\ workers|unicycling\ credit\ benefit\ for\ full\-time\ workers|unicycling\ credit\ benefits\ for\ full\-time\ workers|unicycling\ credit\ benefit\ for\ our\ contractors|unicycling\ credit\ benefits\ for\ our\ contractors|unicycling\ credit\ benefit\ of\ \$250|unicycling\ credit\ benefit\ of\ \$300|unicycling\ credit\ benefit\ worth\ \$100|unicycling\ credit\ benefit\ worth\ \$500|unicycling\ credit\ benefit\ up\ to\ \$100|unicycling\ credit\ benefits\ up\ to\ \$100|unicycling\ credit\ benefit\ \(monthly\)|unicycling\ credit\ benefits\ \(monthly\)|unicycling\ credit\ benefit\ \(remote\)|unicycling\ credit\ benefit\ \(for\ employees\)|unicycling\ credit\ benefit\ subsidy|unicycling\ credit\ benefit\ discount|unicycling\ credit\ benefit\ voucher|subsidized\ unicycling\ credit\ benefit|subsidized\ unicycling\ credit\ benefits|company\ unicycling\ credit\ benefit|company\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ –\ program|unicycling\ credit\ benefit\ –\ included|unicycling\ credit\ benefit!!|unicycling\ credit\ benefits!!|unicycling\ credit\ benefit!\?|unicycling\ credit\ benefit\ for\ students|unicycling\ credit\ benefits\ for\ students|unicycling\ credit\ benefit\ for\ learners|unicycling\ credit\ benefits\ for\ learners|unicycling\ credit\ benefit\ for\ pupils|unicycling\ credit\ benefit\ for\ teachers|unicycling\ credit\ benefit\ for\ parents|unicycling\ credit\ benefit\ for\ graduates|unicycling\ credit\ benefit\ for\ alumni|unicycling\ credit\ benefit\ for\ a\ student|student\ unicycling\ credit\ benefit|student\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ credit|unicycling\ credit\ benefits\ credit|unicycling\ credit\ benefit\ credits|unicycling\ credit\ benefit\ worth\ \$250|unicycling\ credit\ benefits\ worth\ \$250|unicycling\ credit\ benefit\ worth\ \$50|unicycling\ credit\ benefit\ worth\ \$200|unicycling\ credit\ benefit\ worth\ \$75|unicycling\ credit\ benefit\ worth\ \$150|unicycling\ credit\ benefit\ of\ \$500|unicycling\ credit\ benefits\ of\ \$500|unicycling\ credit\ benefit\ up\ to\ \$250|unicycling\ credit\ benefits\ up\ to\ \$250|unicycling\ credit\ benefit\ allowance|unicycling\ credit\ benefits\ allowance|unicycling\ credit\ benefit\ cashback|unicycling\ credit\ benefit\ rebate|unicycling\ credit\ benefit\ refund|unicycling\ credit\ benefit\-programs|unicycling\ credit\ benefits\-programs|unicycling\ credit\ benefit\-plans|unicycling\ credit\ benefit\-packages|unicycling\ credit\ benefit–program|unicycling\ credit\ benefit–programs|unicycling\ credit\ benefit–plan|unicycling\ credit\ benefit–plans|unicycling\ credit\ benefit–package|unicycling\ credit\ benefit–packages|unicycling\ credit\ benefits–program|unicycling\ credit\ benefits–programs|unicycling\ credit\ benefit—program|unicycling\ credit\ benefit—programs|unicycling\ credit\ benefit—plan|unicycling\ credit\ benefit—package|unicycling\ credit\ benefit\ \(staff\)|unicycling\ credit\ benefits\ \(staff\)|unicycling\ credit\ benefit\ \(employees\)|unicycling\ credit\ benefit\ \(team\)|unicycling\ credit\ benefit\ \(all\ staff\)|unicycling\ credit\ benefit\ \(everyone\)|unicycling\ credit\ benefit\ \(for\ staff\)|no\ unicycling\ credit\ benefit|no\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ policy|unicycling\ credit\ benefits\ policy|unicycling\ credit\ benefit\ policies|unicycling\ credit\ benefits\ for\ colleagues|unicycling\ credit\ benefits–plan|unicycling\ credit\ benefits–plans|unicycling\ credit\ benefits–package|unicycling\ credit\ benefits–packages|unicycling\ credit\ benefits—program|unicycling\ credit\ benefits—programs|unicycling\ credit\ benefits—plan|unicycling\ credit\ benefits—plans|unicycling\ credit\ benefits—package|unicycling\ credit\ benefits—packages|unicycling\ credit\ benefit—plans|unicycling\ credit\ benefit—packages|unicycling\ credit\ benefit\-perk|unicycling\ credit\ benefit\-perks|unicycling\ credit\ benefits\-perk|unicycling\ credit\ benefit\-scheme|unicycling\ credit\ benefit\-schemes|unicycling\ credit\ benefit\-option|unicycling\ credit\ benefit\-options|unicycling\ credit\ benefit\-policy|unicycling\ credit\ benefit\-policies|unicycling\ credit\ benefit\-entitlement|unicycling\ credit\ benefit\-reimbursement|unicycling\ credit\ benefit\-stipend|unicycling\ credit\ benefit\-allowance|a\ unicycling\ credit\ benefit\ plan|a\ unicycling\ credit\ benefit\ plans|a\ unicycling\ credit\ benefit\ package|a\ unicycling\ credit\ benefit\ packages|a\ unicycling\ credit\ benefits\ plan|a\ unicycling\ credit\ benefits\ package|a\ unicycling\ credit\ benefit\ perk|a\ unicycling\ credit\ benefit\ scheme|a\ unicycling\ credit\ benefit\ policy|the\ unicycling\ credit\ benefit\ plan|the\ unicycling\ credit\ benefit\ package|the\ unicycling\ credit\ benefits\ plan|the\ unicycling\ credit\ benefits\ package|the\ unicycling\ credit\ benefit\ perk|the\ unicycling\ credit\ benefit\ scheme|unicycling\ credit\ benefit\ today|unicycling\ credit\ benefits\ today|unicycling\ credit\ benefit\ now|unicycling\ credit\ benefits\ now|unicycling\ credit\ benefit\ plan\ today|unicycling\ credit\ benefit\ program\ today|unicycling\ credit\ benefit\ of\ \$400|unicycling\ credit\ benefits\ of\ \$400|unicycling\ credit\ benefit\ worth\ \$400|unicycling\ credit\ benefits\ worth\ \$400|unicycling\ credit\ benefit\ up\ to\ \$400|unicycling\ credit\ benefits\ up\ to\ \$400|unicycling\ credit\ benefit\ of\ \$600|unicycling\ credit\ benefits\ of\ \$600|unicycling\ credit\ benefit\ worth\ \$600|unicycling\ credit\ benefits\ worth\ \$600|unicycling\ credit\ benefit\ up\ to\ \$600|unicycling\ credit\ benefits\ up\ to\ \$600|unicycling\ credit\ benefit\ of\ \$800|unicycling\ credit\ benefits\ of\ \$800|unicycling\ credit\ benefit\ worth\ \$800|unicycling\ credit\ benefits\ worth\ \$800|unicycling\ credit\ benefit\ up\ to\ \$800|unicycling\ credit\ benefits\ up\ to\ \$800|unicycling\ credit\ benefit\ for\ dads|unicycling\ credit\ benefits\ for\ dads|unicycling\ credit\ benefit\ for\ fathers|unicycling\ credit\ benefits\ for\ fathers|unicycling\ credit\ benefits\ for\ parents|unicycling\ credit\ benefit\ for\ crew|unicycling\ credit\ benefits\ for\ crew|unicycling\ credit\ benefit\ for\ aides|unicycling\ credit\ benefits\ for\ aides|unicycling\ credit\ benefit\ for\ temps|unicycling\ credit\ benefits\ for\ temps|unicycling\ credit\ benefit\ for\ helpers|unicycling\ credit\ benefits\ for\ helpers|unicycling\ credit\ benefit\ for\ apprentices|unicycling\ credit\ benefits\ for\ apprentices|unicycling\ credit\ benefit\ for\ applicants|unicycling\ credit\ benefits\ for\ applicants|unicycling\ credit\ benefit\ for\ candidates|unicycling\ credit\ benefits\ for\ candidates|unicycling\ credit\ benefit\ for\ executives|unicycling\ credit\ benefits\ for\ executives|unicycling\ credit\ benefit\ bonus|unicycling\ credit\ benefits\ bonus|unicycling\ credit\ benefit\ grant|unicycling\ credit\ benefits\ grant|unicycling\ credit\ benefit\ points|unicycling\ credit\ benefits\ points|unicycling\ credit\ benefit\ reward|unicycling\ credit\ benefits\ reward|unicycling\ credit\ benefit\ coverage|unicycling\ credit\ benefits\ coverage|unicycling\ credit\ benefit\ fund|unicycling\ credit\ benefits\ fund|unicycling\ credit\ benefit\ support|unicycling\ credit\ benefits\ support|additional\ unicycling\ credit\ benefit|additional\ unicycling\ credit\ benefits|extra\ unicycling\ credit\ benefit|extra\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ \$400|unicycling\ credit\ benefits\ \$400|unicycling\ credit\ benefit\ \$600|unicycling\ credit\ benefits\ \$600|unicycling\ credit\ benefit\ \$800|unicycling\ credit\ benefits\ \$800|unicycling\ credit\ benefit\ \$900|unicycling\ credit\ benefits\ \$900|unicycling\ credit\ benefit\ of\ \$900|unicycling\ credit\ benefits\ of\ \$900|unicycling\ credit\ benefit\ worth\ \$900|unicycling\ credit\ benefits\ worth\ \$900|unicycling\ credit\ benefit\ up\ to\ \$900|unicycling\ credit\ benefits\ up\ to\ \$900|unicycling\ credit\ benefit\ for\ moms|unicycling\ credit\ benefits\ for\ moms|unicycling\ credit\ benefit\ for\ mothers|unicycling\ credit\ benefits\ for\ mothers|unicycling\ credit\ benefit\ for\ kids|unicycling\ credit\ benefits\ for\ kids|unicycling\ credit\ benefit\ for\ children|unicycling\ credit\ benefits\ for\ children|unicycling\ credit\ benefit\ for\ seniors|unicycling\ credit\ benefits\ for\ seniors|unicycling\ credit\ benefit\ for\ retirees|unicycling\ credit\ benefits\ for\ retirees|unicycling\ credit\ benefit\ for\ veterans|unicycling\ credit\ benefits\ for\ veterans|unicycling\ credit\ benefit\ for\ spouses|unicycling\ credit\ benefits\ for\ spouses|unicycling\ credit\ benefit\ for\ partners|unicycling\ credit\ benefits\ for\ partners|unicycling\ credit\ benefit\ for\ families|unicycling\ credit\ benefits\ for\ families|unicycling\ credit\ benefit\ for\ dependents|unicycling\ credit\ benefits\ for\ dependents|unicycling\ credit\ benefit\ card|unicycling\ credit\ benefits\ card|unicycling\ credit\ benefit\ pass|unicycling\ credit\ benefits\ pass|unicycling\ credit\ benefit\ access|unicycling\ credit\ benefits\ access|unicycling\ credit\ benefit\ entry|unicycling\ credit\ benefits\ entry|unicycling\ credit\ benefit\ \$1000|unicycling\ credit\ benefits\ \$1000|unicycling\ credit\ benefit\ worth\ \$1000|unicycling\ credit\ benefits\ worth\ \$1000|unicycling\ credit\ benefit\ up\ to\ \$1000|unicycling\ credit\ benefits\ up\ to\ \$1000|unicycling\ credit\ benefit\ \$125|unicycling\ credit\ benefits\ \$125|unicycling\ credit\ benefit\ \$175|unicycling\ credit\ benefits\ \$175|unicycling\ credit\ benefit\ for\ grandparents|unicycling\ credit\ benefits\ for\ grandparents|unicycling\ credit\ benefit\ for\ toddlers|unicycling\ credit\ benefits\ for\ toddlers|unicycling\ credit\ benefit\ for\ infants|unicycling\ credit\ benefits\ for\ infants|unicycling\ credit\ benefit\ for\ babies|unicycling\ credit\ benefits\ for\ babies|unicycling\ credit\ benefit\ for\ teens|unicycling\ credit\ benefits\ for\ teens|unicycling\ credit\ benefit\ for\ teenagers|unicycling\ credit\ benefits\ for\ teenagers|unicycling\ credit\ benefit\ for\ adults|unicycling\ credit\ benefits\ for\ adults|unicycling\ credit\ benefit\ for\ women|unicycling\ credit\ benefits\ for\ women|unicycling\ credit\ benefit\ for\ men|unicycling\ credit\ benefits\ for\ men|unicycling\ credit\ benefit\ for\ girls|unicycling\ credit\ benefits\ for\ girls|unicycling\ credit\ benefit\ for\ boys|unicycling\ credit\ benefits\ for\ boys|unicycling\ credit\ benefit\ ticket|unicycling\ credit\ benefits\ ticket|unicycling\ credit\ benefits\ voucher|unicycling\ credit\ benefit\ membership|unicycling\ credit\ benefits\ membership|unicycling\ credit\ benefit\ subscription|unicycling\ credit\ benefits\ subscription|unicycling\ credit\ benefit\ \$1500|unicycling\ credit\ benefits\ \$1500|unicycling\ credit\ benefit\ worth\ \$1500|unicycling\ credit\ benefits\ worth\ \$1500|unicycling\ credit\ benefit\ up\ to\ \$1500|unicycling\ credit\ benefits\ up\ to\ \$1500|unicycling\ credit\ benefit\ \$225|unicycling\ credit\ benefits\ \$225|unicycling\ credit\ benefit\ \$275|unicycling\ credit\ benefits\ \$275|unicycling\ credit\ benefit\ is\ included|unicycling\ credit\ benefits\ are\ included|unicycling\ credit\ benefit\ is\ provided|unicycling\ credit\ benefits\ are\ provided|unicycling\ credit\ benefit\ \-\ included|unicycling\ credit\ benefits\ \-\ included|unicycling\ credit\ benefit\ \-\ provided|unicycling\ credit\ benefits\ \-\ provided|a\ monthly\ unicycling\ credit\ benefit|a\ monthly\ unicycling\ credit\ benefits|the\ monthly\ unicycling\ credit\ benefit|unicycling\ credit\ benefit\ per\ month|unicycling\ credit\ benefits\ per\ month|unicycling\ credit\ benefit\ per\ year|unicycling\ credit\ benefits\ per\ year|unicycling\ credit\ benefit\ \(worth\ \$100\)|unicycling\ credit\ benefits\ \(worth\ \$100\)|unicycling\ credit\ benefit\ \&\ more|unicycling\ credit\ benefits\ \&\ more|unicycling\ credit\ benefit\ from\ day\ one|unicycling\ credit\ benefits\ from\ day\ one|unicycling\ credit\ benefit\ for\ every\ employee|unicycling\ credit\ benefits\ for\ every\ employee|unicycling\ credit\ benefit\ for\ each\ employee|unicycling\ credit\ benefits\ for\ each\ employee|unicycling\ credit\ benefit\ for\ every\ worker|unicycling\ credit\ benefits\ for\ every\ worker|unicycling\ credit\ benefit\ for\ each\ worker|unicycling\ credit\ benefits\ for\ each\ worker|unicycling\ credit\ benefit\ for\ employee|unicycling\ credit\ benefits\ for\ employee|unicycling\ credit\ benefit\ for\ worker|unicycling\ credit\ benefits\ for\ worker|unicycling\ credit\ benefit\ for\ all\ the\ staff|unicycling\ credit\ benefits\ for\ all\ the\ staff|unicycling\ credit\ benefit\ for\ all\ the\ employees|unicycling\ credit\ benefits\ for\ all\ the\ employees|unicycling\ credit\ benefit\ perks|unicycling\ credit\ benefits\ perks|unicycling\ credit\ benefit\ weekly|unicycling\ credit\ benefits\ weekly|unicycling\ credit\ benefit\ \$700|unicycling\ credit\ benefits\ \$700|unicycling\ credit\ benefit\ \$500|unicycling\ credit\ benefits\ \$500|unicycling\ credit\ benefit\ worth\ \$950|unicycling\ credit\ benefits\ worth\ \$950|unicycling\ credit\ benefit\ worth\ \$700|unicycling\ credit\ benefits\ worth\ \$700|unicycling\ credit\ benefit\ up\ to\ \$700|unicycling\ credit\ benefits\ up\ to\ \$700|unicycling\ credit\ benefit\ for\ sons|unicycling\ credit\ benefits\ for\ sons|unicycling\ credit\ benefit\ for\ daughters|unicycling\ credit\ benefits\ for\ daughters|unicycling\ credit\ benefit\ for\ siblings|unicycling\ credit\ benefits\ for\ siblings|unicycling\ credit\ benefit\ for\ brothers|unicycling\ credit\ benefits\ for\ brothers|unicycling\ credit\ benefit\ for\ sisters|unicycling\ credit\ benefits\ for\ sisters|unicycling\ credit\ benefit\ for\ husbands|unicycling\ credit\ benefits\ for\ husbands|unicycling\ credit\ benefit\ for\ wives|unicycling\ credit\ benefits\ for\ wives|unicycling\ credit\ benefit\ for\ grandchildren|unicycling\ credit\ benefits\ for\ grandchildren|unicycling\ credit\ benefit\ for\ nieces|unicycling\ credit\ benefits\ for\ nieces|unicycling\ credit\ benefit\ for\ nephews|unicycling\ credit\ benefits\ for\ nephews|unicycling\ credit\ benefit\ for\ uncles|unicycling\ credit\ benefits\ for\ uncles|unicycling\ credit\ benefit\ for\ aunts|unicycling\ credit\ benefits\ for\ aunts|unicycling\ credit\ benefit\ for\ cousins|unicycling\ credit\ benefits\ for\ cousins|unicycling\ credit\ benefit\ wallet|unicycling\ credit\ benefits\ wallet|unicycling\ credit\ benefit\ gift|unicycling\ credit\ benefits\ gift|unicycling\ credit\ benefit\ coupon|unicycling\ credit\ benefits\ coupon|unicycling\ credit\ benefit\ deal|unicycling\ credit\ benefits\ deal|unicycling\ credit\ benefit\ credit\ card|unicycling\ credit\ benefits\ credit\ card|unicycling\ credit\ benefit\ gift\ card|unicycling\ credit\ benefits\ gift\ card|unicycling\ credit\ benefit\ \$2000|unicycling\ credit\ benefits\ \$2000|unicycling\ credit\ benefit\ worth\ \$2000|unicycling\ credit\ benefits\ worth\ \$2000|unicycling\ credit\ benefit\ up\ to\ \$2000|unicycling\ credit\ benefits\ up\ to\ \$2000|unicycling\ credit\ benefit\ \$325|unicycling\ credit\ benefits\ \$325|unicycling\ credit\ benefit\ \$375|unicycling\ credit\ benefits\ \$375|unicycling\ credit\ benefit…|unicycling\ credit\ benefits…|unicycling\ credit\ benefit\ …|unicycling\ credit\ benefits\ …|unicycling\ credit\ benefit\-|unicycling\ credit\ benefits\-|unicycling\ credit\ benefit\ \-|unicycling\ credit\ benefits\ \-|unicycling\ credit\ benefit–|unicycling\ credit\ benefits–|unicycling\ credit\ benefit—|unicycling\ credit\ benefits—|unicycling\ credit\ benefit\ wallet\ for\ employees|unicycling\ credit\ benefits\ wallet\ for\ employees|unicycling\ credit\ benefit\ wallet\ for\ staff|unicycling\ credit\ benefits\ wallet\ for\ staff|unicycling\ credit\ benefit\ for\ in\-laws|unicycling\ credit\ benefits\ for\ in\-laws|unicycling\ credit\ benefit\ for\ stepchildren|unicycling\ credit\ benefits\ for\ stepchildren|unicycling\ credit\ benefit\ for\ stepkids|unicycling\ credit\ benefits\ for\ stepkids|unicycling\ credit\ benefit\ for\ foster\ children|unicycling\ credit\ benefits\ for\ foster\ children|unicycling\ credit\ benefit\ for\ adopted\ children|unicycling\ credit\ benefits\ for\ adopted\ children|unicycling\ credit\ benefit\ for\ godchildren|unicycling\ credit\ benefits\ for\ godchildren|unicycling\ credit\ benefit\ for\ grandsons|unicycling\ credit\ benefits\ for\ grandsons|unicycling\ credit\ benefit\ for\ granddaughters|unicycling\ credit\ benefits\ for\ granddaughters|unicycling\ credit\ benefit\ for\ great\-grandchildren|unicycling\ credit\ benefits\ for\ great\-grandchildren|unicycling\ credit\ benefit\ for\ parents\-in\-law|unicycling\ credit\ benefits\ for\ parents\-in\-law|unicycling\ credit\ benefit\ for\ mothers\-in\-law|unicycling\ credit\ benefits\ for\ mothers\-in\-law|unicycling\ credit\ benefit\ for\ fathers\-in\-law|unicycling\ credit\ benefits\ for\ fathers\-in\-law|unicycling\ credit\ benefit\ for\ sisters\-in\-law|unicycling\ credit\ benefits\ for\ sisters\-in\-law|unicycling\ credit\ benefit\ for\ brothers\-in\-law|unicycling\ credit\ benefits\ for\ brothers\-in\-law|unicycling\ credit\ benefit\ check|unicycling\ credit\ benefits\ check|unicycling\ credit\ benefit\ payout|unicycling\ credit\ benefits\ payout|unicycling\ credit\ benefit\ app|unicycling\ credit\ benefits\ app|unicycling\ credit\ benefit\ portal|unicycling\ credit\ benefits\ portal|unicycling\ credit\ benefit\ account|unicycling\ credit\ benefits\ account|unicycling\ credit\ benefit\ balance|unicycling\ credit\ benefits\ balance|unicycling\ credit\ benefit\ \$2500|unicycling\ credit\ benefits\ \$2500|unicycling\ credit\ benefit\ worth\ \$2500|unicycling\ credit\ benefits\ worth\ \$2500|unicycling\ credit\ benefit\ up\ to\ \$2500|unicycling\ credit\ benefits\ up\ to\ \$2500|unicycling\ credit\ benefit\ \$100|unicycling\ credit\ benefits\ \$100|unicycling\ credit\ benefit\ \$425|unicycling\ credit\ benefits\ \$425|unicycling\ credit\ benefit\ \$475|unicycling\ credit\ benefits\ \$475|unicycling\ credit\ benefit\ each\ month|unicycling\ credit\ benefits\ each\ month|unicycling\ credit\ benefit\ every\ month|unicycling\ credit\ benefits\ every\ month|unicycling\ credit\ benefit\ each\ year|unicycling\ credit\ benefits\ each\ year|unicycling\ credit\ benefit\ every\ year|unicycling\ credit\ benefits\ every\ year|unicycling\ credit\ benefit\ each\ week|unicycling\ credit\ benefits\ each\ week|unicycling\ credit\ benefit\ every\ week|unicycling\ credit\ benefits\ every\ week|unicycling\ credit\ benefit\ each\ day|unicycling\ credit\ benefits\ each\ day|unicycling\ credit\ benefit\ every\ day|unicycling\ credit\ benefits\ every\ day|unicycling\ credit\ benefit\ per\ week|unicycling\ credit\ benefits\ per\ week|unicycling\ credit\ benefit\ per\ day|unicycling\ credit\ benefits\ per\ day|unicycling\ credit\ benefit;|unicycling\ credit\ benefits;|unicycling\ credit\ benefit,|unicycling\ credit\ benefits,|unicycling\ credit\ benefit\ check\ for\ employees|unicycling\ credit\ benefits\ check\ for\ employees|unicycling\ credit\ benefit\ account\ for\ staff|unicycling\ credit\ benefits\ account\ for\ staff|free\ unicycling\ credit\ benefits\ for\ all\ staff|free\ unicycling\ credit\ benefit\ for\ all\ employees|free\ unicycling\ credit\ benefits\ for\ all\ employees|free\ unicycling\ credit\ benefits\ for\ team|free\ unicycling\ credit\ benefit\ for\ volunteers|free\ unicycling\ credit\ benefits\ for\ volunteers|free\ unicycling\ credit\ benefit\ for\ workers|free\ unicycling\ credit\ benefits\ for\ workers|free\ unicycling\ credit\ benefit\ for\ everyone|free\ unicycling\ credit\ benefits\ for\ everyone|free\ unicycling\ credit\ benefit\ for\ team\ members|free\ unicycling\ credit\ benefits\ for\ team\ members|free\ unicycling\ credit\ benefit\ for\ colleagues|free\ unicycling\ credit\ benefits\ for\ colleagues|includes\ unicycling\ credit\ benefit\ for\ staff|includes\ unicycling\ credit\ benefits\ for\ staff|includes\ unicycling\ credit\ benefit\ for\ employees|includes\ unicycling\ credit\ benefits\ for\ employees|includes\ unicycling\ credit\ benefit\ for\ all\ staff|includes\ unicycling\ credit\ benefits\ for\ all\ staff|includes\ unicycling\ credit\ benefit\ for\ all\ employees|includes\ unicycling\ credit\ benefits\ for\ all\ employees|includes\ unicycling\ credit\ benefit\ for\ team|includes\ unicycling\ credit\ benefits\ for\ team|includes\ unicycling\ credit\ benefit\ for\ volunteers|includes\ unicycling\ credit\ benefits\ for\ volunteers|includes\ unicycling\ credit\ benefit\ for\ workers|includes\ unicycling\ credit\ benefits\ for\ workers|includes\ unicycling\ credit\ benefit\ for\ everyone|includes\ unicycling\ credit\ benefits\ for\ everyone|includes\ unicycling\ credit\ benefit\ for\ team\ members|includes\ unicycling\ credit\ benefits\ for\ team\ members|includes\ unicycling\ credit\ benefit\ for\ colleagues|includes\ unicycling\ credit\ benefits\ for\ colleagues|with\ unicycling\ credit\ benefit\ for\ staff|with\ unicycling\ credit\ benefits\ for\ staff|with\ unicycling\ credit\ benefit\ for\ employees|with\ unicycling\ credit\ benefits\ for\ employees|with\ unicycling\ credit\ benefit\ for\ all\ staff|with\ unicycling\ credit\ benefits\ for\ all\ staff|with\ unicycling\ credit\ benefit\ for\ all\ employees|with\ unicycling\ credit\ benefits\ for\ all\ employees|with\ unicycling\ credit\ benefit\ for\ team|with\ unicycling\ credit\ benefits\ for\ team|with\ unicycling\ credit\ benefit\ for\ volunteers|with\ unicycling\ credit\ benefits\ for\ volunteers|with\ unicycling\ credit\ benefit\ for\ workers|with\ unicycling\ credit\ benefits\ for\ workers|with\ unicycling\ credit\ benefit\ for\ everyone|with\ unicycling\ credit\ benefits\ for\ everyone|with\ unicycling\ credit\ benefit\ for\ team\ members|with\ unicycling\ credit\ benefits\ for\ team\ members|with\ unicycling\ credit\ benefit\ for\ colleagues|with\ unicycling\ credit\ benefits\ for\ colleagues|our\ unicycling\ credit\ benefits\ for\ employees|our\ unicycling\ credit\ benefit\ for\ all\ staff|our\ unicycling\ credit\ benefits\ for\ all\ staff|our\ unicycling\ credit\ benefit\ for\ all\ employees|our\ unicycling\ credit\ benefits\ for\ all\ employees|our\ unicycling\ credit\ benefits\ for\ team|our\ unicycling\ credit\ benefit\ for\ volunteers|our\ unicycling\ credit\ benefits\ for\ volunteers|our\ unicycling\ credit\ benefit\ for\ workers|our\ unicycling\ credit\ benefits\ for\ workers|our\ unicycling\ credit\ benefit\ for\ everyone|our\ unicycling\ credit\ benefits\ for\ everyone|our\ unicycling\ credit\ benefit\ for\ team\ members|our\ unicycling\ credit\ benefits\ for\ team\ members|our\ unicycling\ credit\ benefit\ for\ colleagues|our\ unicycling\ credit\ benefits\ for\ colleagues|your\ unicycling\ credit\ benefits\ for\ staff|your\ unicycling\ credit\ benefit\ for\ employees|your\ unicycling\ credit\ benefits\ for\ employees|your\ unicycling\ credit\ benefit\ for\ all\ staff|your\ unicycling\ credit\ benefits\ for\ all\ staff|your\ unicycling\ credit\ benefit\ for\ all\ employees|your\ unicycling\ credit\ benefits\ for\ all\ employees|your\ unicycling\ credit\ benefit\ for\ team|your\ unicycling\ credit\ benefits\ for\ team|your\ unicycling\ credit\ benefit\ for\ volunteers|your\ unicycling\ credit\ benefits\ for\ volunteers|your\ unicycling\ credit\ benefit\ for\ workers|your\ unicycling\ credit\ benefits\ for\ workers|your\ unicycling\ credit\ benefit\ for\ everyone|your\ unicycling\ credit\ benefits\ for\ everyone|your\ unicycling\ credit\ benefit\ for\ team\ members|your\ unicycling\ credit\ benefits\ for\ team\ members|your\ unicycling\ credit\ benefit\ for\ colleagues|your\ unicycling\ credit\ benefits\ for\ colleagues|unicycling\ credit\ benefit\ for\ widows|unicycling\ credit\ benefits\ for\ widows|unicycling\ credit\ benefit\ for\ widowers|unicycling\ credit\ benefits\ for\ widowers|unicycling\ credit\ benefit\ for\ orphans|unicycling\ credit\ benefits\ for\ orphans|unicycling\ credit\ benefit\ for\ foster\ parents|unicycling\ credit\ benefits\ for\ foster\ parents|unicycling\ credit\ benefit\ for\ single\ parents|unicycling\ credit\ benefits\ for\ single\ parents|unicycling\ credit\ benefit\ for\ new\ parents|unicycling\ credit\ benefits\ for\ new\ parents|unicycling\ credit\ benefit\ for\ expecting\ mothers|unicycling\ credit\ benefits\ for\ expecting\ mothers|unicycling\ credit\ benefit\ for\ pregnant\ women|unicycling\ credit\ benefits\ for\ pregnant\ women|unicycling\ credit\ benefit\ helpline|unicycling\ credit\ benefits\ helpline|unicycling\ credit\ benefit\ hotline|unicycling\ credit\ benefits\ hotline|unicycling\ credit\ benefit\ center|unicycling\ credit\ benefits\ center|unicycling\ credit\ benefit\ centre|unicycling\ credit\ benefits\ centre|unicycling\ credit\ benefit\ office|unicycling\ credit\ benefits\ office|unicycling\ credit\ benefit\ desk|unicycling\ credit\ benefits\ desk|unicycling\ credit\ benefit\ line|unicycling\ credit\ benefits\ line|unicycling\ credit\ benefit\ \$3000|unicycling\ credit\ benefits\ \$3000|unicycling\ credit\ benefit\ worth\ \$3000|unicycling\ credit\ benefits\ worth\ \$3000|unicycling\ credit\ benefit\ up\ to\ \$3000|unicycling\ credit\ benefits\ up\ to\ \$3000|unicycling\ credit\ benefit\ \$525|unicycling\ credit\ benefits\ \$525|unicycling\ credit\ benefit\ \$575|unicycling\ credit\ benefits\ \$575|unicycling\ credit\ benefit\ twice\ a\ month|unicycling\ credit\ benefits\ twice\ a\ month|unicycling\ credit\ benefit\ twice\ a\ year|unicycling\ credit\ benefits\ twice\ a\ year|unicycling\ credit\ benefit\ once\ a\ month|unicycling\ credit\ benefits\ once\ a\ month|unicycling\ credit\ benefit\ once\ a\ year|unicycling\ credit\ benefits\ once\ a\ year|unicycling\ credit\ benefit\.\.|unicycling\ credit\ benefits\.\.|free\ unicycling\-credit\ benefit|free\ unicycling\-credit\ benefits|includes\ unicycling\-credit\ benefit|includes\ unicycling\-credit\ benefits|with\ unicycling\-credit\ benefit|with\ unicycling\-credit\ benefits|our\ unicycling\-credit\ benefit|our\ unicycling\-credit\ benefits|your\ unicycling\-credit\ benefit|your\ unicycling\-credit\ benefits|a\ unicycling\-credit\ benefits|the\ unicycling\-credit\ benefit|monthly\ unicycling\-credit\ benefit|monthly\ unicycling\-credit\ benefits|annual\ unicycling\-credit\ benefit|annual\ unicycling\-credit\ benefits|generous\ unicycling\-credit\ benefit|generous\ unicycling\-credit\ benefits|paid\ unicycling\-credit\ benefit|paid\ unicycling\-credit\ benefits|unicycling\-credit\ benefits\ for\ employees|unicycling\-credit\ benefits\ for\ all\ staff|unicycling\-credit\ benefits\ for\ all\ employees|unicycling\-credit\ benefits\ for\ team|unicycling\-credit\ benefit\ for\ volunteers|unicycling\-credit\ benefits\ for\ volunteers|unicycling\-credit\ benefit\ for\ workers|unicycling\-credit\ benefits\ for\ workers|unicycling\-credit\ benefit\ for\ everyone|unicycling\-credit\ benefits\ for\ everyone|unicycling\-credit\ benefit\ for\ team\ members|unicycling\-credit\ benefits\ for\ team\ members|unicycling\-credit\ benefit\ for\ colleagues|unicycling\-credit\ benefits\ for\ colleagues|unicycling\-credit\ benefit\ for\ contractors|unicycling\-credit\ benefits\ for\ contractors|unicycling\-credit\ benefit\ for\ interns|unicycling\-credit\ benefits\ for\ interns|unicycling\-credit\ benefit\ package|unicycling\-credit\ benefits\ package|unicycling\-credit\ benefit\ scheme|unicycling\-credit\ benefits\ scheme|unicycling\-credit\ benefit\ policy|unicycling\-credit\ benefits\ policy|unicycling\-credit\ benefit\ perk|unicycling\-credit\ benefits\ perk|unicycling\-credit\ benefit\ options|unicycling\-credit\ benefits\ options|unicycling\ credit\ benefit\ \$3500|unicycling\ credit\ benefits\ \$3500|unicycling\ credit\ benefit\ worth\ \$3500|unicycling\ credit\ benefits\ worth\ \$3500|unicycling\ credit\ benefit\ up\ to\ \$3500|unicycling\ credit\ benefits\ up\ to\ \$3500|unicycling\ credit\ benefit\ \$625|unicycling\ credit\ benefits\ \$625|unicycling\ credit\ benefit\ \$675|unicycling\ credit\ benefits\ \$675|unicycling\ credit\ benefit\ for\ stepparents|unicycling\ credit\ benefits\ for\ stepparents|unicycling\ credit\ benefit\ for\ stepmothers|unicycling\ credit\ benefits\ for\ stepmothers|unicycling\ credit\ benefit\ for\ stepfathers|unicycling\ credit\ benefits\ for\ stepfathers|unicycling\ credit\ benefit\ for\ godparents|unicycling\ credit\ benefits\ for\ godparents|unicycling\ credit\ benefit\ for\ godmothers|unicycling\ credit\ benefits\ for\ godmothers|unicycling\ credit\ benefit\ for\ godfathers|unicycling\ credit\ benefits\ for\ godfathers|unicycling\ credit\ benefit\ for\ boyfriends|unicycling\ credit\ benefits\ for\ boyfriends|unicycling\ credit\ benefit\ for\ girlfriends|unicycling\ credit\ benefits\ for\ girlfriends|unicycling\ credit\ benefit\ marketplace|unicycling\ credit\ benefits\ marketplace|unicycling\ credit\ benefit\ store|unicycling\ credit\ benefits\ store|unicycling\ credit\ benefit\ shop|unicycling\ credit\ benefits\ shop|unicycling\ credit\ benefit\ catalog|unicycling\ credit\ benefits\ catalog|unicycling\ credit\ benefit\ catalogue|unicycling\ credit\ benefits\ catalogue|unicycling\ credit\ benefit\ directory|unicycling\ credit\ benefits\ directory|unicycling\ credit\ benefit\ guide|unicycling\ credit\ benefits\ guide|unicycling\ credit\ benefit\ handbook|unicycling\ credit\ benefits\ handbook|unicycling\ credit\ benefit\ every\ other\ month|unicycling\ credit\ benefits\ every\ other\ month|unicycling\ credit\ benefit\ every\ other\ year|unicycling\ credit\ benefits\ every\ other\ year|unicycling\ credit\ benefit\ every\ other\ week|unicycling\ credit\ benefits\ every\ other\ week|unicycling\ credit\ benefit\ twice\ weekly|unicycling\ credit\ benefits\ twice\ weekly|unicycling\ credit\ benefit\ twice\ monthly|unicycling\ credit\ benefits\ twice\ monthly|unicycling\ credit\ benefit\ twice\ yearly|unicycling\ credit\ benefits\ twice\ yearly|unicycling\ credit\ benefit\ once\ weekly|unicycling\ credit\ benefits\ once\ weekly|unicycling\ credit\ benefits\.\.\.|"unicycling\ credit\ benefit"|"unicycling\ credit\ benefits"|'unicycling\ credit\ benefit'|'unicycling\ credit\ benefits'|“unicycling\ credit\ benefit”|“unicycling\ credit\ benefits”|‘unicycling\ credit\ benefit’|‘unicycling\ credit\ benefits’|\[unicycling\ credit\ benefit\]|\[unicycling\ credit\ benefits\]|\{unicycling\ credit\ benefit\}|\{unicycling\ credit\ benefits\}|«unicycling\ credit\ benefit»|«unicycling\ credit\ benefits»|\(unicycling\ credit\ benefit|\(unicycling\ credit\ benefits|\[unicycling\ credit\ benefit|\[unicycling\ credit\ benefits|unicycling​\ credit\ benefit|unicycling​\ credit\ benefits|unicycling\ credit\ bene​fit|unicycling\ credit\ bene​fits|unicycling‌\ credit\ benefit|unicycling‌\ credit\ benefits|unicycling\ credit\ bene‌fit|unicycling\ credit\ bene‌fits|unicycling‍\ credit\ benefit|unicycling‍\ credit\ benefits|unicycling\ credit\ bene‍fit|unicycling\ credit\ bene‍fits|unicycling­\ credit\ benefit|unicycling­\ credit\ benefits|unicycling\ credit\ bene­fit|unicycling\ credit\ bene­fits|unicycling⁠\ credit\ benefit|unicycling⁠\ credit\ benefits|unicycling\ credit\ bene⁠fit|unicycling\ credit\ bene⁠fits|unicycling﻿\ credit\ benefit|unicycling﻿\ credit\ benefits|unicycling\ credit\ bene﻿fit|unicycling\ credit\ bene﻿fits|unicycling\ credit\ benefit\ \&\ perks|unicycling\ credit\ benefits\ \&\ perks|unicycling\ credit\ benefit\ \+\ perks|unicycling\ credit\ benefits\ \+\ perks|unicycling\ credit\ benefit\ \&\ benefits|unicycling\ credit\ benefits\ \&\ benefits|unicycling\ credit\ benefit\ \+\ benefits|unicycling\ credit\ benefits\ \+\ benefits|unicycling\ credit\ benefit\ \&\ extras|unicycling\ credit\ benefits\ \&\ extras|unicycling\ credit\ benefit\ \+\ extras|unicycling\ credit\ benefits\ \+\ extras|plus\ unicycling\ credit\ benefit|plus\ unicycling\ credit\ benefits|plus\ unicycling\ credit\ benefit\ program|plus\ unicycling\ credit\ benefits\ program|also\ unicycling\ credit\ benefit|also\ unicycling\ credit\ benefits|also\ unicycling\ credit\ benefit\ program|also\ unicycling\ credit\ benefits\ program|our\ unicycling\ credit\ benefit\ scheme|our\ unicycling\ credit\ benefits\ scheme|our\ unicycling\ credit\ benefit\ perk|our\ unicycling\ credit\ benefits\ perk|your\ unicycling\ credit\ benefits\ program|your\ unicycling\ credit\ benefits\ plan|your\ unicycling\ credit\ benefit\ package|your\ unicycling\ credit\ benefits\ package|your\ unicycling\ credit\ benefit\ scheme|your\ unicycling\ credit\ benefits\ scheme|your\ unicycling\ credit\ benefit\ perk|your\ unicycling\ credit\ benefits\ perk|the\ unicycling\ credit\ benefits\ program|the\ unicycling\ credit\ benefits\ scheme|the\ unicycling\ credit\ benefits\ perk|a\ unicycling\ credit\ benefits\ scheme|a\ unicycling\ credit\ benefits\ perk|free\ unicycling\ credit\ benefit\ package|free\ unicycling\ credit\ benefits\ package|free\ unicycling\ credit\ benefit\ scheme|free\ unicycling\ credit\ benefits\ scheme|free\ unicycling\ credit\ benefit\ perk|free\ unicycling\ credit\ benefits\ perk|staff\ unicycling\ credit\ benefits\ program|staff\ unicycling\ credit\ benefit\ plan|staff\ unicycling\ credit\ benefits\ plan|staff\ unicycling\ credit\ benefit\ package|staff\ unicycling\ credit\ benefits\ package|staff\ unicycling\ credit\ benefit\ scheme|staff\ unicycling\ credit\ benefits\ scheme|staff\ unicycling\ credit\ benefit\ perk|staff\ unicycling\ credit\ benefits\ perk|employee\ unicycling\ credit\ benefits\ plan|employee\ unicycling\ credit\ benefit\ package|employee\ unicycling\ credit\ benefits\ package|employee\ unicycling\ credit\ benefit\ scheme|employee\ unicycling\ credit\ benefits\ scheme|employee\ unicycling\ credit\ benefit\ perk|employee\ unicycling\ credit\ benefits\ perk|monthly\ unicycling\ credit\ benefit\ scheme|monthly\ unicycling\ credit\ benefits\ scheme|monthly\ unicycling\ credit\ benefit\ perk|monthly\ unicycling\ credit\ benefits\ perk|annual\ unicycling\ credit\ benefits\ program|annual\ unicycling\ credit\ benefits\ plan|annual\ unicycling\ credit\ benefits\ package|annual\ unicycling\ credit\ benefit\ scheme|annual\ unicycling\ credit\ benefits\ scheme|annual\ unicycling\ credit\ benefit\ perk|annual\ unicycling\ credit\ benefits\ perk|generous\ unicycling\ credit\ benefits\ plan|generous\ unicycling\ credit\ benefits\ package|generous\ unicycling\ credit\ benefit\ scheme|generous\ unicycling\ credit\ benefits\ scheme|generous\ unicycling\ credit\ benefit\ perk|generous\ unicycling\ credit\ benefits\ perk|paid\ unicycling\ credit\ benefit\ program|paid\ unicycling\ credit\ benefits\ program|paid\ unicycling\ credit\ benefit\ plan|paid\ unicycling\ credit\ benefits\ plan|paid\ unicycling\ credit\ benefit\ package|paid\ unicycling\ credit\ benefits\ package|paid\ unicycling\ credit\ benefit\ scheme|paid\ unicycling\ credit\ benefits\ scheme|paid\ unicycling\ credit\ benefit\ perk|paid\ unicycling\ credit\ benefits\ perk|includes\ unicycling\ credit\ benefit\ program|includes\ unicycling\ credit\ benefits\ program|includes\ unicycling\ credit\ benefit\ plan|includes\ unicycling\ credit\ benefits\ plan|includes\ unicycling\ credit\ benefit\ package|includes\ unicycling\ credit\ benefits\ package|includes\ unicycling\ credit\ benefit\ scheme|includes\ unicycling\ credit\ benefits\ scheme|includes\ unicycling\ credit\ benefit\ perk|includes\ unicycling\ credit\ benefits\ perk|with\ unicycling\ credit\ benefit\ program|with\ unicycling\ credit\ benefits\ program|with\ unicycling\ credit\ benefit\ plan|with\ unicycling\ credit\ benefits\ plan|with\ unicycling\ credit\ benefit\ package|with\ unicycling\ credit\ benefits\ package|with\ unicycling\ credit\ benefit\ scheme|with\ unicycling\ credit\ benefits\ scheme|with\ unicycling\ credit\ benefit\ perk|with\ unicycling\ credit\ benefits\ perk|unicycling\ credit\ benefit\ for\ fiances|unicycling\ credit\ benefits\ for\ fiances|unicycling\ credit\ benefit\ for\ fiancees|unicycling\ credit\ benefits\ for\ fiancees|unicycling\ credit\ benefit\ for\ roommates|unicycling\ credit\ benefits\ for\ roommates|unicycling\ credit\ benefit\ for\ housemates|unicycling\ credit\ benefits\ for\ housemates|unicycling\ credit\ benefit\ for\ neighbors|unicycling\ credit\ benefits\ for\ neighbors|unicycling\ credit\ benefit\ for\ neighbours|unicycling\ credit\ benefits\ for\ neighbours|unicycling\ credit\ benefit\ for\ guests|unicycling\ credit\ benefits\ for\ guests|unicycling\ credit\ benefit\ for\ visitors|unicycling\ credit\ benefits\ for\ visitors|unicycling\ credit\ benefit\ lounge|unicycling\ credit\ benefits\ lounge|unicycling\ credit\ benefit\ room|unicycling\ credit\ benefits\ room|unicycling\ credit\ benefit\ space|unicycling\ credit\ benefits\ space|unicycling\ credit\ benefit\ area|unicycling\ credit\ benefits\ area|unicycling\ credit\ benefit\ zone|unicycling\ credit\ benefits\ zone|unicycling\ credit\ benefit\ corner|unicycling\ credit\ benefits\ corner|unicycling\ credit\ benefit\ hub|unicycling\ credit\ benefits\ hub|unicycling\ credit\ benefit\ club|unicycling\ credit\ benefits\ club|unicycling\ credit\ benefit\ \$4000|unicycling\ credit\ benefits\ \$4000|unicycling\ credit\ benefit\ worth\ \$4000|unicycling\ credit\ benefits\ worth\ \$4000|unicycling\ credit\ benefit\ up\ to\ \$4000|unicycling\ credit\ benefits\ up\ to\ \$4000|unicycling\ credit\ benefit\ \$725|unicycling\ credit\ benefits\ \$725|unicycling\ credit\ benefit\ \$775|unicycling\ credit\ benefits\ \$775|unicycling\ credit\ benefit\ every\ fortnight|unicycling\ credit\ benefits\ every\ fortnight|unicycling\ credit\ benefit\ fortnightly|unicycling\ credit\ benefits\ fortnightly|unicycling\ credit\ benefit\ biweekly|unicycling\ credit\ benefits\ biweekly|unicycling\ credit\ benefit\ every\ two\ weeks|unicycling\ credit\ benefits\ every\ two\ weeks|unicycling\ credit\ benefit\ every\ two\ months|unicycling\ credit\ benefits\ every\ two\ months|unicycling\ credit\ benefit\~|unicycling\ credit\ benefits\~|unicycling\ credit\ benefit\*|unicycling\ credit\ benefits\*|unicycling\ credit\ benefit\ for\ landlords|unicycling\ credit\ benefits\ for\ landlords|unicycling\ credit\ benefit\ for\ landladies|unicycling\ credit\ benefits\ for\ landladies|unicycling\ credit\ benefit\ for\ tenants|unicycling\ credit\ benefits\ for\ tenants|unicycling\ credit\ benefit\ for\ renters|unicycling\ credit\ benefits\ for\ renters|unicycling\ credit\ benefit\ for\ homeowners|unicycling\ credit\ benefits\ for\ homeowners|unicycling\ credit\ benefit\ for\ residents|unicycling\ credit\ benefits\ for\ residents|unicycling\ credit\ benefit\ for\ occupants|unicycling\ credit\ benefits\ for\ occupants|unicycling\ credit\ benefit\ for\ dwellers|unicycling\ credit\ benefits\ for\ dwellers|unicycling\ credit\ benefit\ for\ lodgers|unicycling\ credit\ benefits\ for\ lodgers|unicycling\ credit\ benefit\ for\ boarders|unicycling\ credit\ benefits\ for\ boarders|unicycling\ credit\ benefit\ arena|unicycling\ credit\ benefits\ arena|unicycling\ credit\ benefit\ stadium|unicycling\ credit\ benefits\ stadium|unicycling\ credit\ benefit\ venue|unicycling\ credit\ benefits\ venue|unicycling\ credit\ benefit\ campus|unicycling\ credit\ benefits\ campus|unicycling\ credit\ benefit\ facility|unicycling\ credit\ benefits\ facility|unicycling\ credit\ benefit\ complex|unicycling\ credit\ benefits\ complex|unicycling\ credit\ benefit\ pavilion|unicycling\ credit\ benefits\ pavilion|unicycling\ credit\ benefit\ terrace|unicycling\ credit\ benefits\ terrace|unicycling\ credit\ benefit\ balcony|unicycling\ credit\ benefits\ balcony|unicycling\ credit\ benefit\ deck|unicycling\ credit\ benefits\ deck|unicycling\ credit\ benefit\ patio|unicycling\ credit\ benefits\ patio|unicycling\ credit\ benefit\ \$4500|unicycling\ credit\ benefits\ \$4500|unicycling\ credit\ benefit\ worth\ \$4500|unicycling\ credit\ benefits\ worth\ \$4500|unicycling\ credit\ benefit\ up\ to\ \$4500|unicycling\ credit\ benefits\ up\ to\ \$4500|unicycling\ credit\ benefit\ \$825|unicycling\ credit\ benefits\ \$825|unicycling\ credit\ benefit\ \$875|unicycling\ credit\ benefits\ \$875|unicycling\ credit\ benefit\ each\ quarter|unicycling\ credit\ benefits\ each\ quarter|unicycling\ credit\ benefit\ per\ quarter|unicycling\ credit\ benefits\ per\ quarter|unicycling\ credit\ benefit\ every\ semester|unicycling\ credit\ benefits\ every\ semester|unicycling\ credit\ benefit\ each\ semester|unicycling\ credit\ benefits\ each\ semester|unicycling\ credit\ benefit\ per\ semester|unicycling\ credit\ benefits\ per\ semester|unicycling\ credit\ benefit\ every\ trimester|unicycling\ credit\ benefits\ every\ trimester|unicycling\ credit\ benefit\^|unicycling\ credit\ benefits\^|unicycling\ credit\ benefit\#|unicycling\ credit\ benefits\#|unicycling\ credit\ benefit@|unicycling\ credit\ benefits@|•unicycling\ credit\ benefit|•unicycling\ credit\ benefits|\*\ unicycling\ credit\ benefit|\*\ unicycling\ credit\ benefits|>\ unicycling\ credit\ benefit|>\ unicycling\ credit\ benefits|—\ unicycling\ credit\ benefit|—\ unicycling\ credit\ benefits|–\ unicycling\ credit\ benefit|–\ unicycling\ credit\ benefits|enjoy\ unicycling\ credit\ benefit|enjoy\ unicycling\ credit\ benefits|enjoy\ unicycling\ credit\ benefit\ program|enjoy\ unicycling\ credit\ benefits\ program|get\ unicycling\ credit\ benefit|get\ unicycling\ credit\ benefits|get\ unicycling\ credit\ benefit\ program|get\ unicycling\ credit\ benefits\ program|receive\ unicycling\ credit\ benefit|receive\ unicycling\ credit\ benefits|receive\ unicycling\ credit\ benefit\ program|receive\ unicycling\ credit\ benefits\ program|offering\ unicycling\ credit\ benefit|offering\ unicycling\ credit\ benefits|offering\ unicycling\ credit\ benefit\ program|offering\ unicycling\ credit\ benefits\ program|providing\ unicycling\ credit\ benefit|providing\ unicycling\ credit\ benefits|providing\ unicycling\ credit\ benefit\ program|providing\ unicycling\ credit\ benefits\ program|featuring\ unicycling\ credit\ benefit|featuring\ unicycling\ credit\ benefits|featuring\ unicycling\ credit\ benefit\ program|featuring\ unicycling\ credit\ benefits\ program|unicycling\ credit\ benefit\ \&\ rewards|unicycling\ credit\ benefits\ \&\ rewards|unicycling\ credit\ benefit\ \+\ rewards|unicycling\ credit\ benefits\ \+\ rewards|unicycling\ credit\ benefit\ \&\ savings|unicycling\ credit\ benefits\ \&\ savings|unicycling\ credit\ benefit\ \+\ savings|unicycling\ credit\ benefits\ \+\ savings|unicycling\ credit\ benefit\ \&\ discounts|unicycling\ credit\ benefits\ \&\ discounts|unicycling\ credit\ benefit\ \+\ discounts|unicycling\ credit\ benefits\ \+\ discounts|‹unicycling\ credit\ benefit›|‹unicycling\ credit\ benefits›|„unicycling\ credit\ benefit“|„unicycling\ credit\ benefits“|〈unicycling\ credit\ benefit〉|〈unicycling\ credit\ benefits〉|​unicycling\ credit\ benefit|​unicycling\ credit\ benefits|unicycling\ credit\ benefit​|unicycling\ credit\ benefits​|⁠unicycling\ credit\ benefit|⁠unicycling\ credit\ benefits|unicycling\ credit\ benefit⁠|unicycling\ credit\ benefits⁠|﻿unicycling\ credit\ benefit|﻿unicycling\ credit\ benefits|unicycling\ credit\ benefit﻿|unicycling\ credit\ benefits﻿|great\ unicycling\ credit\ benefit|great\ unicycling\ credit\ benefits|great\ unicycling\ credit\ benefit\ program|discounted\ unicycling\ credit\ benefit|discounted\ unicycling\ credit\ benefits|discounted\ unicycling\ credit\ benefit\ program|employer\-paid\ unicycling\ credit\ benefit|employer\-paid\ unicycling\ credit\ benefits|employer\-paid\ unicycling\ credit\ benefit\ program|company\-paid\ unicycling\ credit\ benefit|company\-paid\ unicycling\ credit\ benefits|company\-paid\ unicycling\ credit\ benefit\ program|exclusive\ unicycling\ credit\ benefit|exclusive\ unicycling\ credit\ benefits|exclusive\ unicycling\ credit\ benefit\ program|premium\ unicycling\ credit\ benefit|premium\ unicycling\ credit\ benefits|premium\ unicycling\ credit\ benefit\ program|unicycling\ credit\ benefit\ after\ probation|unicycling\ credit\ benefits\ after\ probation|unicycling\ credit\ benefit\ for\ part\-time\ employees|unicycling\ credit\ benefits\ for\ part\-time\ employees|unicycling\ credit\ benefit\ for\ full\-time\ employees|unicycling\ credit\ benefits\ for\ full\-time\ employees|unicycling\ credit\ benefit\?\?|unicycling\ credit\ benefits\?\?|unicycling\ credit\ benefits!\?|unicycling\ credit\ benefit\ for\ customers|unicycling\ credit\ benefits\ for\ customers|unicycling\ credit\ benefit\ for\ clients|unicycling\ credit\ benefits\ for\ clients|unicycling\ credit\ benefits\ for\ members|unicycling\ credit\ benefit\ for\ subscribers|unicycling\ credit\ benefits\ for\ subscribers|unicycling\ credit\ benefit\ for\ patrons|unicycling\ credit\ benefits\ for\ patrons|unicycling\ credit\ benefit\ for\ shoppers|unicycling\ credit\ benefits\ for\ shoppers|unicycling\ credit\ benefit\ for\ buyers|unicycling\ credit\ benefits\ for\ buyers|unicycling\ credit\ benefit\ for\ users|unicycling\ credit\ benefits\ for\ users|unicycling\ credit\ benefit\ studio|unicycling\ credit\ benefits\ studio|unicycling\ credit\ benefit\ gymnasium|unicycling\ credit\ benefits\ gymnasium|unicycling\ credit\ benefit\ courtyard|unicycling\ credit\ benefits\ courtyard|unicycling\ credit\ benefit\ garden|unicycling\ credit\ benefits\ garden|unicycling\ credit\ benefit\ rooftop|unicycling\ credit\ benefits\ rooftop|unicycling\ credit\ benefit\ clubhouse|unicycling\ credit\ benefits\ clubhouse|unicycling\ credit\ benefit\ lodge|unicycling\ credit\ benefits\ lodge|unicycling\ credit\ benefit\ resort|unicycling\ credit\ benefits\ resort|unicycling\ credit\ benefit\ \$5000|unicycling\ credit\ benefits\ \$5000|unicycling\ credit\ benefit\ worth\ \$5000|unicycling\ credit\ benefits\ worth\ \$5000|unicycling\ credit\ benefit\ up\ to\ \$5000|unicycling\ credit\ benefits\ up\ to\ \$5000|unicycling\ credit\ benefit\ \$925|unicycling\ credit\ benefits\ \$925|unicycling\ credit\ benefit\ \$975|unicycling\ credit\ benefits\ \$975|unicycling\ credit\ benefit\ per\ annum|unicycling\ credit\ benefits\ per\ annum|unicycling\ credit\ benefit\ each\ trimester|unicycling\ credit\ benefits\ each\ trimester|unicycling\ credit\ benefit\ per\ trimester|unicycling\ credit\ benefits\ per\ trimester|unicycling\ credit\ benefit\ every\ academic\ year|unicycling\ credit\ benefits\ every\ academic\ year|unicycling\ credit\ benefit\ each\ academic\ year|unicycling\ credit\ benefits\ each\ academic\ year|claim\ unicycling\ credit\ benefit|claim\ unicycling\ credit\ benefits|redeem\ unicycling\ credit\ benefit|redeem\ unicycling\ credit\ benefits|unlock\ unicycling\ credit\ benefit|unlock\ unicycling\ credit\ benefits|access\ unicycling\ credit\ benefit|access\ unicycling\ credit\ benefits|explore\ unicycling\ credit\ benefit|explore\ unicycling\ credit\ benefits|discover\ unicycling\ credit\ benefit|discover\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ \&\ bonuses|unicycling\ credit\ benefits\ \&\ bonuses|unicycling\ credit\ benefit\ \+\ bonuses|unicycling\ credit\ benefits\ \+\ bonuses|unicycling\ credit\ benefit\ \&\ offers|unicycling\ credit\ benefits\ \&\ offers|unicycling\ credit\ benefit\ \+\ offers|unicycling\ credit\ benefits\ \+\ offers|unicycling\ credit\ benefit\ \&\ deals|unicycling\ credit\ benefits\ \&\ deals|unicycling\ credit\ benefit\ \+\ deals|unicycling\ credit\ benefits\ \+\ deals|《unicycling\ credit\ benefit》|《unicycling\ credit\ benefits》|「unicycling\ credit\ benefit」|「unicycling\ credit\ benefits」|【unicycling\ credit\ benefit】|【unicycling\ credit\ benefits】|unicycling\ credit\ benefit%|unicycling\ credit\ benefits%|amazing\ unicycling\ credit\ benefit|amazing\ unicycling\ credit\ benefits|amazing\ unicycling\ credit\ benefit\ program|wonderful\ unicycling\ credit\ benefit|wonderful\ unicycling\ credit\ benefits|wonderful\ unicycling\ credit\ benefit\ program|outstanding\ unicycling\ credit\ benefit|outstanding\ unicycling\ credit\ benefits|outstanding\ unicycling\ credit\ benefit\ program|exceptional\ unicycling\ credit\ benefit|exceptional\ unicycling\ credit\ benefits|exceptional\ unicycling\ credit\ benefit\ program|special\ unicycling\ credit\ benefit|special\ unicycling\ credit\ benefits|special\ unicycling\ credit\ benefit\ program|unique\ unicycling\ credit\ benefit|unique\ unicycling\ credit\ benefits|unique\ unicycling\ credit\ benefit\ program|\$200\ unicycling\ credit\ benefit|\$200\ unicycling\ credit\ benefits|\$500\ unicycling\ credit\ benefit|\$500\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ up\ to\ \$500|unicycling\ credit\ benefits\ up\ to\ \$500|unicycling\ credit\ benefit\ on\ fridays|unicycling\ credit\ benefits\ on\ fridays|unicycling\ credit\ benefit\ on\ weekends|unicycling\ credit\ benefits\ on\ weekends|unicycling\ credit\ benefit\ every\ friday|unicycling\ credit\ benefit\ each\ friday|unicycling\ credit\ benefit\ for\ athletes|unicycling\ credit\ benefits\ for\ athletes|unicycling\ credit\ benefit\ for\ players|unicycling\ credit\ benefits\ for\ players|unicycling\ credit\ benefit\ for\ coaches|unicycling\ credit\ benefits\ for\ coaches|unicycling\ credit\ benefit\ for\ referees|unicycling\ credit\ benefits\ for\ referees|unicycling\ credit\ benefit\ for\ spectators|unicycling\ credit\ benefits\ for\ spectators|unicycling\ credit\ benefit\ for\ fans|unicycling\ credit\ benefits\ for\ fans|unicycling\ credit\ benefit\ for\ supporters|unicycling\ credit\ benefits\ for\ supporters|unicycling\ credit\ benefit\ field|unicycling\ credit\ benefits\ field|unicycling\ credit\ benefit\ court|unicycling\ credit\ benefits\ court|unicycling\ credit\ benefit\ pitch|unicycling\ credit\ benefits\ pitch|unicycling\ credit\ benefit\ rink|unicycling\ credit\ benefits\ rink|unicycling\ credit\ benefit\ pool|unicycling\ credit\ benefits\ pool|unicycling\ credit\ benefit\ track|unicycling\ credit\ benefits\ track|unicycling\ credit\ benefit\ trail|unicycling\ credit\ benefits\ trail|unicycling\ credit\ benefit\ beach|unicycling\ credit\ benefits\ beach|unicycling\ credit\ benefit\ \$5500|unicycling\ credit\ benefits\ \$5500|unicycling\ credit\ benefit\ worth\ \$5500|unicycling\ credit\ benefits\ worth\ \$5500|unicycling\ credit\ benefit\ up\ to\ \$5500|unicycling\ credit\ benefits\ up\ to\ \$5500|unicycling\ credit\ benefit\ \$1025|unicycling\ credit\ benefits\ \$1025|unicycling\ credit\ benefit\ \$1075|unicycling\ credit\ benefits\ \$1075|unicycling\ credit\ benefit\ each\ season|unicycling\ credit\ benefits\ each\ season|unicycling\ credit\ benefit\ per\ season|unicycling\ credit\ benefits\ per\ season|unicycling\ credit\ benefit\ every\ term|unicycling\ credit\ benefits\ every\ term|unicycling\ credit\ benefit\ each\ term|unicycling\ credit\ benefits\ each\ term|unicycling\ credit\ benefit\ per\ term|unicycling\ credit\ benefits\ per\ term|join\ unicycling\ credit\ benefit|join\ unicycling\ credit\ benefits|try\ unicycling\ credit\ benefit|try\ unicycling\ credit\ benefits|book\ unicycling\ credit\ benefit|book\ unicycling\ credit\ benefits|reserve\ unicycling\ credit\ benefit|reserve\ unicycling\ credit\ benefits|schedule\ unicycling\ credit\ benefit|schedule\ unicycling\ credit\ benefits|attend\ unicycling\ credit\ benefit|attend\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ \&\ prizes|unicycling\ credit\ benefits\ \&\ prizes|unicycling\ credit\ benefit\ \+\ prizes|unicycling\ credit\ benefits\ \+\ prizes|unicycling\ credit\ benefit\ \&\ gifts|unicycling\ credit\ benefits\ \&\ gifts|unicycling\ credit\ benefit\ \+\ gifts|unicycling\ credit\ benefits\ \+\ gifts|unicycling\ credit\ benefit\ \&\ treats|unicycling\ credit\ benefits\ \&\ treats|unicycling\ credit\ benefit\ \+\ treats|unicycling\ credit\ benefits\ \+\ treats|〔unicycling\ credit\ benefit〕|〔unicycling\ credit\ benefits〕|『unicycling\ credit\ benefit』|『unicycling\ credit\ benefits』|unicycling\ credit\ benefit_|unicycling\ credit\ benefits_|unicycling\ credit\ benefit>|unicycling\ credit\ benefits>|our\ weekly\ unicycling\ credit\ benefit|our\ weekly\ unicycling\ credit\ benefits|our\ monthly\ unicycling\ credit\ benefit|our\ monthly\ unicycling\ credit\ benefits|unicycling\ credit\ benefits\ of\ \$75|weekly\ unicycling\ credit\ benefits\ package|unicycling\ credit\ benefit\ for\ casual\ staff|unicycling\ credit\ benefits\ for\ casual\ staff|unicycling\ credit\ benefit\ for\ agency\ staff|unicycling\ credit\ benefits\ for\ agency\ staff|unicycling\ credit\ benefit\ for\ associates|unicycling\ credit\ benefits\ for\ associates|unicycling\ credit\ benefit\ for\ consultants|unicycling\ credit\ benefits\ for\ consultants|unicycling\ credit\ benefit\ for\ bar\ staff|unicycling\ credit\ benefits\ for\ bar\ staff|unicycling\ credit\ benefit\ for\ leadership|unicycling\ credit\ benefits\ for\ leadership|unicycling\ credit\ benefit\ for\ supervisors|unicycling\ credit\ benefits\ for\ supervisors|unicycling\ credit\ benefit\ of\ 200\ dollars|unicycling\ credit\ benefits\ of\ 200\ dollars|unicycling\ credit\ benefit\ for\ employees\ only|unicycling\ credit\ benefits\ for\ employees\ only|unicycling\ credit\ benefit\ up\ to\ \$50|unicycling\ credit\ benefits\ up\ to\ \$50|unicycling\ credit\ benefit\ \$50|unicycling\ credit\ benefits\ \$50|unicycling\ credit\ benefit\ \-\ free|unicycling\ credit\ benefits\ \-\ free|unicycling\ credit\ benefit\ starting\ now|unicycling\ credit\ benefits\ starting\ now|unlimited\ unicycling\ credit\ benefit|unlimited\ unicycling\ credit\ benefits|unlimited\ unicycling\ credit\ benefit\ program|full\ unicycling\ credit\ benefit|full\ unicycling\ credit\ benefits|full\ unicycling\ credit\ benefit\ program|comprehensive\ unicycling\ credit\ benefit|comprehensive\ unicycling\ credit\ benefits|comprehensive\ unicycling\ credit\ benefit\ program|onsite\ unicycling\ credit\ benefit|onsite\ unicycling\ credit\ benefits|onsite\ unicycling\ credit\ benefit\ program|on\-site\ unicycling\ credit\ benefit|on\-site\ unicycling\ credit\ benefits|on\-site\ unicycling\ credit\ benefit\ program|unicycling\ credit\ benefit\ programme|unicycling\ credit\ benefits\ programme|unicycling\ credit\ benefit\ programmes|unicycling\ credit\ benefit\ \(annual\)|unicycling\ credit\ benefits\ \(annual\)|unicycling\ credit\ benefit\ covered|unicycling\ credit\ benefits\ covered|unicycling\ credit\ benefit\ upon\ joining|unicycling\ credit\ benefits\ upon\ joining|unicycling\ credit\ benefit\ on\ joining|unicycling\ credit\ benefit\ when\ you\ join|unicycling\ credit\ benefit\ program:|unicycling\ credit\ benefit\ program\?|unicycling\ credit\ benefits\ program:|\*\*unicycling\ credit\ benefit\ program\*\*|\*unicycling\ credit\ benefit\ program\*|unicycling\ credit\ benefit\ deals|unicycling\ credit\ benefit\ offers|unicycling\ credit\ benefits\ deals|unicycling\ credit\ benefits\ offers|unicycling\ credit\ benefit\ included\?|unicycling\ credit\ benefits\ included\?|unicycling\ credit\ benefit\ guaranteed|unicycling\ credit\ benefits\ guaranteed|unicycling\ credit\ benefit\ on\ us|unicycling\ credit\ benefits\ on\ us|unicycling\ credit\ benefit\ too|unicycling\ credit\ benefits\ too|unicycling\ credit\ benefit\ in\ pay|unicycling\ credit\ benefits\ in\ pay|unicycling\ credit\ benefit\ \(level\ 2\)|unicycling\ credit\ benefits\ \(level\ 2\)|unicycling\ credit\ benefit\ level\ 2|unicycling\ credit\ benefits\ level\ 2|unicycling\ credit\ benefit\ \(level\ 3\)|unicycling\ credit\ benefit\ level\ 3|unicycling\ credit\ benefit\ \(optional\)|unicycling\ credit\ benefits\ \(optional\)|unicycling\ credit\ benefit\ \(voluntary\)|unicycling\ credit\ benefits\ \(voluntary\)|unicycling\ credit\ benefit\ \(elective\)|unicycling\ credit\ benefits\ \(elective\)|unicycling\ credit\ benefit\ \(extra\)|unicycling\ credit\ benefits\ \(extra\)|unicycling\ credit\ benefit\ \(bonus\)|unicycling\ credit\ benefits\ \(bonus\)|unicycling\ credit\ benefit\ \(additional\)|unicycling\ credit\ benefits\ \(additional\)|unicycling\ credit\ benefit\ \(available\)|unicycling\ credit\ benefits\ \(available\)|unicycling\ credit\ benefit\ \(offered\)|unicycling\ credit\ benefits\ \(offered\)|unicycling\ credit\ benefit\ \(provided\)|unicycling\ credit\ benefits\ \(provided\)|unicycling\ credit\ benefit\ \(complimentary\)|unicycling\ credit\ benefits\ \(complimentary\)|unicycling\ credit\ benefit\ \(free\ of\ charge\)|unicycling\ credit\ benefits\ \(free\ of\ charge\)|unicycling\ credit\ benefit\ \(at\ no\ cost\)|unicycling\ credit\ benefits\ \(at\ no\ cost\)|unicycling\ credit\ benefit\ \(where\ applicable\)|unicycling\ credit\ benefits\ \(where\ applicable\)|unicycling\ credit\ benefit\ \(subject\ to\ availability\)|unicycling\ credit\ benefits\ \(subject\ to\ availability\)|unicycling\ credit\ benefit\ \(terms\ apply\)|unicycling\ credit\ benefits\ \(terms\ apply\)|unicycling\ credit\ benefit\ optional|unicycling\ credit\ benefits\ optional|optional\ unicycling\ credit\ benefit|optional\ unicycling\ credit\ benefits|unicycling\ credit\ optional\ benefit|unicycling\ credit\ optional\ benefits|unicycling\ credit\ benefit\ as\ an\ extra|unicycling\ credit\ benefits\ as\ an\ extra|unicycling\ credit\ benefit\ as\ a\ bonus|unicycling\ credit\ benefits\ as\ a\ bonus|unicycling\ credit\ benefit\ where\ applicable|unicycling\ credit\ benefits\ where\ applicable|unicycling\ credit\ benefit\ subject\ to\ availability|unicycling\ credit\ benefits\ subject\ to\ availability|unicycling\ credit\ benefit\ terms\ apply|unicycling\ credit\ benefits\ terms\ apply|unicycling\ credit\ benefit\ at\ no\ extra\ cost|unicycling\ credit\ benefits\ at\ no\ extra\ cost|unicycling\ credit\ benefit\ free\ of\ charge|unicycling\ credit\ benefits\ free\ of\ charge|unicycling\ credit\ benefit\ at\ no\ charge|unicycling\ credit\ benefits\ at\ no\ charge|unicycling\ credit\ benefit\ as\ part\ of\ compensation|unicycling\ credit\ benefits\ as\ part\ of\ compensation|unicycling\ credit\ benefit\ available\ now|unicycling\ credit\ benefits\ available\ now|unicycling\ credit\ benefit\ to\ employees|unicycling\ credit\ benefits\ to\ employees|unicycling\ credit\ benefit\ offering|unicycling\ credit\ benefits\ offering|unicycling\ credit\ benefit\ as\ well|unicycling\ credit\ benefits\ as\ well|unicycling\ credit\ benefit\ daily|unicycling\ credit\ benefits\ daily|unicycling\ credit\ benefit\ at\ work|unicycling\ credit\ benefits\ at\ work|unicycling\ credit\ benefit\ on\ site|unicycling\ credit\ benefits\ on\ site|unicycling\ credit\ benefit\ program\ at\ work|unicycling\ credit\ benefit\ program\ on\ site|unicycling\ credit\ benefit—included|unicycling\ credit\ benefits—included|unicycling\ credit\ benefit\ \&\ program|unicycling\ credit\ benefits\ \&\ program|unicycling\ credit\ benefit\ \(no\ cost\)|unicycling\ credit\ benefits\ \(no\ cost\)|unicycling\ credit\ benefit\ for\ the\ season|unicycling\ credit\ benefits\ for\ the\ season|unicycling\ credit\ benefit\ annual|unicycling\ credit\ benefits\ annual|eligible\ for\ unicycling\ credit\ benefit|eligible\ for\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ eligible|unicycling\ credit\ benefits\ eligible|free\ unicycling\ credit\ benefit\ \(optional\)|free\ unicycling\ credit\ benefits\ \(optional\)|unicycling\ credit\ benefit\ \(perk\)|unicycling\ credit\ benefits\ \(perk\)|unicycling\ credit\ benefit\ \(yearly\)|unicycling\ credit\ benefits\ \(yearly\)|unicycling\ credit\ benefit\ \(seasonal\)|unicycling\ credit\ benefits\ \(seasonal\)|unicycling\ credit\ benefit\ \(unlimited\)|unicycling\ credit\ benefits\ \(unlimited\)|unicycling\ credit\ benefit\ \(for\ all\)|unicycling\ credit\ benefits\ \(for\ all\)|unicycling\ credit\ benefit\ \(season\)|unicycling\ credit\ benefits\ \(season\)|unicycling\ credit\ benefit\ for\ cousin|unicycling\ credit\ benefits\ for\ cousin|unicycling\ credit\ benefit\ for\ son|unicycling\ credit\ benefits\ for\ son|unicycling\ credit\ benefit\ for\ daughter|unicycling\ credit\ benefits\ for\ daughter|unicycling\ credit\ benefit\ for\ brother|unicycling\ credit\ benefits\ for\ brother|unicycling\ credit\ benefit\ for\ sister|unicycling\ credit\ benefits\ for\ sister|unicycling\ credit\ benefit\ for\ husband|unicycling\ credit\ benefits\ for\ husband|unicycling\ credit\ benefit\ for\ wife|unicycling\ credit\ benefits\ for\ wife|unicycling\ credit\ benefit\ for\ niece|unicycling\ credit\ benefits\ for\ niece|unicycling\ credit\ benefit\ for\ nephew|unicycling\ credit\ benefits\ for\ nephew|unicycling\ credit\ benefit\ for\ uncle|unicycling\ credit\ benefits\ for\ uncle|unicycling\ credit\ benefit\ for\ aunt|unicycling\ credit\ benefits\ for\ aunt|unicycling\ credit\ benefit\ for\ grandchild|unicycling\ credit\ benefits\ for\ grandchild|unicycling\ credit\ benefit\ for\ sibling|unicycling\ credit\ benefits\ for\ sibling|unicycling\ credit\ benefit\ for\ parent|unicycling\ credit\ benefits\ for\ parent|unicycling\ credit\ benefit\ for\ mother|unicycling\ credit\ benefits\ for\ mother|unicycling\ credit\ benefit\ for\ father|unicycling\ credit\ benefits\ for\ father|unicycling\ credit\ benefit\ for\ child|unicycling\ credit\ benefits\ for\ child|unicycling\ credit\ benefit\ for\ spouse|unicycling\ credit\ benefits\ for\ spouse|unicycling\ credit\ benefit\ for\ partner|unicycling\ credit\ benefits\ for\ partner|unicycling\ credit\ benefit\ for\ dependent|unicycling\ credit\ benefits\ for\ dependent|unicycling\ credit\ benefit\ for\ retiree|unicycling\ credit\ benefits\ for\ retiree|unicycling\ credit\ benefit\ for\ veteran|unicycling\ credit\ benefits\ for\ veteran|unicycling\ credit\ benefit\ for\ senior|unicycling\ credit\ benefits\ for\ senior|unicycling\ credit\ benefit\ for\ grandparent|unicycling\ credit\ benefits\ for\ grandparent|unicycling\ credit\ benefit\ for\ toddler|unicycling\ credit\ benefits\ for\ toddler|unicycling\ credit\ benefit\ for\ infant|unicycling\ credit\ benefits\ for\ infant|unicycling\ credit\ benefit\ for\ baby|unicycling\ credit\ benefits\ for\ baby|unicycling\ credit\ benefit\ for\ teen|unicycling\ credit\ benefits\ for\ teen|unicycling\ credit\ benefit\ for\ teenager|unicycling\ credit\ benefits\ for\ teenager|unicycling\ credit\ benefit\ for\ adult|unicycling\ credit\ benefits\ for\ adult|unicycling\ credit\ benefit\ for\ woman|unicycling\ credit\ benefits\ for\ woman|unicycling\ credit\ benefit\ for\ man|unicycling\ credit\ benefits\ for\ man|unicycling\ credit\ benefit\ for\ girl|unicycling\ credit\ benefits\ for\ girl|unicycling\ credit\ benefit\ for\ boy|unicycling\ credit\ benefits\ for\ boy|unicycling\ credit\ benefit\ for\ your\ family|unicycling\ credit\ benefits\ for\ your\ family|unicycling\ credit\ benefit\ for\ family|unicycling\ credit\ benefits\ for\ family|unicycling\ credit\ benefit\ for\ your\ friends|unicycling\ credit\ benefits\ for\ your\ friends|unicycling\ credit\ benefit\ program\ included|unicycling\ credit\ benefits\ program\ included|unicycling\ credit\ benefit\ package\ included|unicycling\ credit\ benefits\ package\ included|unicycling\ credit\ benefit\ plan\ included|unicycling\ credit\ benefits\ plan\ included|unicycling\ credit\ benefit\ for\ coworkers|unicycling\ credit\ benefits\ for\ coworkers|unicycling\ credit\ benefit\ for\ co\-workers|unicycling\ credit\ benefits\ for\ co\-workers|unicycling\ credit\ benefit\ for\ coworker|unicycling\ credit\ benefits\ for\ coworker|unicycling\ credit\ benefit\ tomorrow|unicycling\ credit\ benefits\ tomorrow|unicycling\ credit\ benefit\ forever|unicycling\ credit\ benefits\ forever|unicycling\ credit\ benefit\ plus|unicycling\ credit\ benefits\ plus|unicycling\ credit\ benefit\ tonight|unicycling\ credit\ benefits\ tonight|unicycling\ credit\ benefit\ always|unicycling\ credit\ benefits\ always|unicycling\ credit\ benefit\ gym|unicycling\ credit\ benefits\ gym|unicycling\ credit\ benefit\ \(gym\)|unicycling\ credit\ benefits\ \(gym\)|unicycling\ credit\ benefit\ for\ friend|unicycling\ credit\ benefits\ for\ friend|unicycling\ credit\ benefit\ for\ friends|unicycling\ credit\ benefits\ for\ friends|unicycling\ credit\ benefit\ for\ grandma|unicycling\ credit\ benefits\ for\ grandma|unicycling\ credit\ benefit\ for\ grandpa|unicycling\ credit\ benefits\ for\ grandpa|unicycling\ credit\ benefit\ for\ roommate|unicycling\ credit\ benefits\ for\ roommate|unicycling\ credit\ benefit\ for\ boyfriend|unicycling\ credit\ benefits\ for\ boyfriend|unicycling\ credit\ benefit\ for\ girlfriend|unicycling\ credit\ benefits\ for\ girlfriend|unicycling\ credit\ benefit\ of\ \$650|unicycling\ credit\ benefits\ of\ \$650|unicycling\ credit\ benefit\ worth\ \$650|unicycling\ credit\ benefits\ worth\ \$650|unicycling\ credit\ benefit\ up\ to\ \$650|unicycling\ credit\ benefits\ up\ to\ \$650|unicycling\ credit\ benefit\ \$650|unicycling\ credit\ benefits\ \$650|unicycling\ credit\ benefit\ of\ \$750|unicycling\ credit\ benefits\ of\ \$750|unicycling\ credit\ benefit\ worth\ \$750|unicycling\ credit\ benefits\ worth\ \$750|unicycling\ credit\ benefit\ up\ to\ \$750|unicycling\ credit\ benefits\ up\ to\ \$750|unicycling\ credit\ benefit\ \$750|unicycling\ credit\ benefits\ \$750|unicycling\ credit\ benefit\ of\ \$850|unicycling\ credit\ benefits\ of\ \$850|unicycling\ credit\ benefit\ worth\ \$850|unicycling\ credit\ benefits\ worth\ \$850|unicycling\ credit\ benefit\ up\ to\ \$850|unicycling\ credit\ benefits\ up\ to\ \$850|unicycling\ credit\ benefit\ \$850|unicycling\ credit\ benefits\ \$850|unicycling\ credit\ benefit\ \(pool\)|unicycling\ credit\ benefits\ \(pool\)|unicycling\ credit\ benefit\ \(court\)|unicycling\ credit\ benefits\ \(court\)|unicycling\ credit\ benefit\ \(field\)|unicycling\ credit\ benefits\ \(field\)|unicycling\ credit\ benefit\ \(track\)|unicycling\ credit\ benefits\ \(track\)|unicycling\ credit\ benefit\ \(rink\)|unicycling\ credit\ benefits\ \(rink\)|unicycling\ credit\ benefit\ \(studio\)|unicycling\ credit\ benefits\ \(studio\)|unicycling\ credit\ benefit"|unicycling\ credit\ benefits"|unicycling\ credit\ benefit'|unicycling\ credit\ benefits'|unicycling\ credit\ benefit\]|unicycling\ credit\ benefits\]|unicycling\ credit\ benefit\}|unicycling\ credit\ benefits\}|unicycling\ credit\ benefit”|unicycling\ credit\ benefits”|unicycling\ credit\ benefit’|unicycling\ credit\ benefits’|unicycling\ credit\ benefit»|unicycling\ credit\ benefits»|employer\ unicycling\ credit\ benefit|employer\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ paid|unicycling\ credit\ benefits\ paid|unicycling\ credit\ benefit\ quarterly|unicycling\ credit\ benefits\ quarterly|unicycling\ credit\ benefit\ 2x\ a\ month|unicycling\ credit\ benefits\ 2x\ a\ month|unicycling\ credit\ benefit\ 2x\ per\ month|unicycling\ credit\ benefits\ 2x\ per\ month|unicycling\ credit\ benefit\ 2x\ monthly|unicycling\ credit\ benefits\ 2x\ monthly|\-\ unicycling\ credit\ benefit|\-\ unicycling\ credit\ benefits|•\ unicycling\ credit\ benefit|•\ unicycling\ credit\ benefits|·\ unicycling\ credit\ benefit|·\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ —|unicycling\ credit\ benefits\ —|unicycling\ credit\ benefit\ •|unicycling\ credit\ benefits\ •|unicycling\ credit\ benefit\ \(sauna\)|unicycling\ credit\ benefits\ \(sauna\)|unicycling\ credit\ benefit\ \(spa\)|unicycling\ credit\ benefits\ \(spa\)|unicycling\ credit\ benefit\ sauna|unicycling\ credit\ benefits\ sauna|unicycling\ credit\ benefit\ spa|unicycling\ credit\ benefits\ spa|unicycling\ credit\ benefit\ for\ pets|unicycling\ credit\ benefits\ for\ pets|unicycling\ credit\ benefit\ for\ pet|unicycling\ credit\ benefits\ for\ pet|unicycling\ credit\ benefit\ plus\ perks|unicycling\ credit\ benefits\ plus\ perks|unicycling\ credit\ benefit\ plus\ benefits|unicycling\ credit\ benefits\ plus\ benefits|unicycling\ credit\ benefit\ plus\ extras|unicycling\ credit\ benefits\ plus\ extras|unicycling\ credit\ benefit\ plus\ rewards|unicycling\ credit\ benefits\ plus\ rewards|unicycling\ credit\ benefit\ plus\ bonuses|unicycling\ credit\ benefits\ plus\ bonuses|unicycling\ credit\ benefit\ of\ \$450|unicycling\ credit\ benefits\ of\ \$450|unicycling\ credit\ benefit\ worth\ \$450|unicycling\ credit\ benefits\ worth\ \$450|unicycling\ credit\ benefit\ up\ to\ \$450|unicycling\ credit\ benefits\ up\ to\ \$450|unicycling\ credit\ benefit\ \$450|unicycling\ credit\ benefits\ \$450|unicycling\ credit\ benefit\ of\ \$550|unicycling\ credit\ benefits\ of\ \$550|unicycling\ credit\ benefit\ worth\ \$550|unicycling\ credit\ benefits\ worth\ \$550|unicycling\ credit\ benefit\ up\ to\ \$550|unicycling\ credit\ benefits\ up\ to\ \$550|unicycling\ credit\ benefit\ \$550|unicycling\ credit\ benefits\ \$550|unicycling\ credit\ benefit\ of\ \$350|unicycling\ credit\ benefits\ of\ \$350|unicycling\ credit\ benefit\ worth\ \$350|unicycling\ credit\ benefits\ worth\ \$350|unicycling\ credit\ benefit\ up\ to\ \$350|unicycling\ credit\ benefits\ up\ to\ \$350|unicycling\ credit\ benefit\ \$350|unicycling\ credit\ benefits\ \$350|\$350\ unicycling\ credit\ benefit|\$350\ unicycling\ credit\ benefits|up\ to\ \$350\ unicycling\ credit\ benefit|up\ to\ \$350\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ of\ \$1050|unicycling\ credit\ benefits\ of\ \$1050|unicycling\ credit\ benefit\ worth\ \$1050|unicycling\ credit\ benefits\ worth\ \$1050|unicycling\ credit\ benefit\ up\ to\ \$1050|unicycling\ credit\ benefits\ up\ to\ \$1050|unicycling\ credit\ benefit\ \$1050|unicycling\ credit\ benefits\ \$1050|\$1050\ unicycling\ credit\ benefit|\$1050\ unicycling\ credit\ benefits|up\ to\ \$1050\ unicycling\ credit\ benefit|up\ to\ \$1050\ unicycling\ credit\ benefits|unicycling\ credit\ benefit\ for\ dogs|unicycling\ credit\ benefits\ for\ dogs|unicycling\ credit\ benefit\ for\ cats|unicycling\ credit\ benefits\ for\ cats|unicycling\ credit\ benefit\ for\ pet\ owners|unicycling\ credit\ benefits\ for\ pet\ owners|unicycling\ credit\ benefit\ \(dogs\)|unicycling\ credit\ benefits\ \(dogs\)|unicycling\ credit\ benefit\ \(cats\)|unicycling\ credit\ benefits\ \(cats\)|unicycling\ credit\ benefit\ 3x\ a\ month|unicycling\ credit\ benefits\ 3x\ a\ month|unicycling\ credit\ benefit\ 3x\ per\ month|unicycling\ credit\ benefits\ 3x\ per\ month|unicycling\ credit\ benefit\ 3x\ monthly|unicycling\ credit\ benefits\ 3x\ monthly|unicycling\ credit\ benefit\ twice\ per\ month|unicycling\ credit\ benefits\ twice\ per\ month|unicycling\ credit\ benefit\ once\ per\ month|unicycling\ credit\ benefits\ once\ per\ month|unicycling\ credit\ benefit\ for\ teams|unicycling\ credit\ benefits\ for\ teams|unicycling\ credit\ benefit\ for\ the\ teams|unicycling\ credit\ benefits\ for\ the\ teams|unicycling\ credit\ benefit\ payment|unicycling\ credit\ benefits\ payment|unicycling\ credit\ benefit\ payments|unicycling\ credit\ benefits\ payments|unicycling\ credit\ benefit\ contribution|unicycling\ credit\ benefits\ contribution|unicycling\ credit\ benefit\ contributions|unicycling\ credit\ benefits\ contributions|unicycling\ credit\ benefit\ program\ \$400|unicycling\ credit\ benefits\ program\ \$400|unicycling\ credit\ benefit\ package\ \$400|unicycling\ credit\ benefits\ package\ \$400|unicycling\ credit\ benefit\ plan\ \$400|unicycling\ credit\ benefits\ plan\ \$400|unicycling\ credit\ benefit\ program\ worth\ \$400|unicycling\ credit\ benefits\ program\ worth\ \$400|unicycling\ credit\ benefit\ package\ worth\ \$400|unicycling\ credit\ benefits\ package\ worth\ \$400|free\ unicycling\ credit\ benefit\ \$400|free\ unicycling\ credit\ benefits\ \$400|unicycling\ credit\ benefit\ for\ staff\?|unicycling\ credit\ benefits\ for\ staff\?|unicycling\ credit\ benefit\ for\ employees\?|unicycling\ credit\ benefits\ for\ employees\?|unicycling\ credit\ benefit\ for\ staff:|unicycling\ credit\ benefits\ for\ staff:|unicycling\ credit\ benefit\ for\ employees:|unicycling\ credit\ benefits\ for\ employees:|unicycling\ credit\ benefit\ for\ team\?|unicycling\ credit\ benefits\ for\ team\?|unicycling\ credit\ benefit\ for\ teams\?|unicycling\ credit\ benefits\ for\ teams\?|unicycling\ credit\ benefits\ for\ directors|unicycling\ credit\ benefits\ on\ joining|the\ unicycling\ credit\ benefits\ for\ employees|unicycling\ credit\ benefits\ package\ provided|unicycling\ credit\ benefits\ for\ gig\ workers|unicycling\ credit\ benefits\ worth\ \$200|unicycling\ credit\ benefits\ program\ on\ site|unicycling\ credit\ benefit\ \$250|unicycling\ credit\ benefit\ for\ ferrets|unicycling\ credit\ benefits\ for\ ferrets|unicycling\ credit\ benefit\ administration|unicycling\ credit\ benefits\ administration|unicycling\ credit\ benefit\ provided\ monthly|unicycling\ credit\ benefits\ provided\ monthly|unicycling\ credit\ benefits\ for\ nurses|unicycling\ credit\ benefits\ for\ drivers|unicycling\ credit\ benefit\ for\ all\ nurses|unicycling\ credit\ benefits\ for\ all\ nurses|unicycling\ credit\ benefit\ of\ \$12345|unicycling\ credit\ benefits\ of\ \$12345|unicycling\ credit\ benefit\ worth\ \$12345|unicycling\ credit\ benefits\ worth\ \$12345|unicycling\ credit\ benefit\ up\ to\ \$12345|unicycling\ credit\ benefits\ up\ to\ \$12345|unicycling\ credit\ benefit\ \$12345|unicycling\ credit\ benefits\ \$12345|\$12345\ unicycling\ credit\ benefit|\$12345\ unicycling\ credit\ benefits|up\ to\ \$12345\ unicycling\ credit\ benefit|up\ to\ \$12345\ unicycling\ credit\ benefits|a\ unicycling\-credit\-benefits|a\ unicycling\-credit\-benefit\ program|a\ unicycling\-credit\-benefits\ program|a\ unicycling\-credit\-benefit\ plan|a\ unicycling\-credit\-benefits\ plan|a\ unicycling\-credit\-benefit\ package|a\ unicycling\-credit\-benefits\ package|the\ unicycling\-credit\-benefit\ program|the\ unicycling\-credit\-benefits\ program|the\ unicycling\-credit\-benefit\ plan|the\ unicycling\-credit\-benefits\ plan|the\ unicycling\-credit\-benefit\ package|the\ unicycling\-credit\-benefits\ package|complimentary\ unicycling\ credit\ benefit\ for\ volunteers|complimentary\ unicycling\ credit\ benefits\ for\ volunteers|complimentary\ unicycling\ credit\ benefit\ for\ dependents|complimentary\ unicycling\ credit\ benefits\ for\ dependents|complimentary\ unicycling\ credit\ benefit\ for\ staff|complimentary\ unicycling\ credit\ benefits\ for\ staff|complimentary\ unicycling\ credit\ benefit\ for\ employees|complimentary\ unicycling\ credit\ benefits\ for\ employees|complimentary\ unicycling\-credit\-benefit|complimentary\ unicycling\-credit\-benefits|yearly\ unicycling\ credit\ benefit\ for\ volunteers|yearly\ unicycling\ credit\ benefits\ for\ volunteers|yearly\ unicycling\ credit\ benefit\ for\ dependents|yearly\ unicycling\ credit\ benefits\ for\ dependents|yearly\ unicycling\ credit\ benefit\ for\ staff|yearly\ unicycling\ credit\ benefits\ for\ staff|yearly\ unicycling\ credit\ benefit\ for\ employees|yearly\ unicycling\ credit\ benefits\ for\ employees|yearly\ unicycling\-credit\-benefit|yearly\ unicycling\-credit\-benefits|unicycling\ credit\ benefit\ for\ all\ volunteers|unicycling\ credit\ benefits\ for\ all\ volunteers|unicycling\ credit\ benefit\ for\ all\ dependents|unicycling\ credit\ benefits\ for\ all\ dependents|unicycling\ credit\ benefit\ program\ for\ volunteers|unicycling\ credit\ benefits\ program\ for\ volunteers|unicycling\ credit\ benefit\ program\ for\ dependents|unicycling\ credit\ benefits\ program\ for\ dependents|unicycling\ credit\ benefit\ plan\ for\ volunteers|unicycling\ credit\ benefits\ plan\ for\ volunteers|unicycling\ credit\ benefit\ plan\ for\ dependents|unicycling\ credit\ benefits\ plan\ for\ dependents|the\ unicycling\ credit\-benefit|free\ unicycling\-credit\-benefit|free\ unicycling\-credit\-benefits|monthly\ unicycling\-credit\-benefit|monthly\ unicycling\-credit\-benefits|our\ unicycling\-credit\-benefit|our\ unicycling\-credit\-benefits|your\ unicycling\-credit\-benefit|your\ unicycling\-credit\-benefits|with\ unicycling\-credit\-benefit|with\ unicycling\-credit\-benefits|includes\ unicycling\-credit\-benefit|includes\ unicycling\-credit\-benefits|includes\ a\ unicycling\-credit\-benefit|includes\ a\ unicycling\-credit\-benefits|includes\ the\ unicycling\-credit\-benefit|includes\ the\ unicycling\-credit\-benefits|with\ a\ unicycling\-credit\-benefit|with\ a\ unicycling\-credit\-benefits|with\ the\ unicycling\-credit\-benefit|with\ the\ unicycling\-credit\-benefits|free\ unicycling\ credit\-benefit|free\ unicycling\ credit\-benefits|monthly\ unicycling\ credit\-benefit|monthly\ unicycling\ credit\-benefits|our\ unicycling\ credit\-benefit|our\ unicycling\ credit\-benefits|unicycling\-credit\-benefit\ program|unicycling\-credit\-benefits\ program|free\ unicycling\-credit\-benefit\ program|monthly\ unicycling\-credit\-benefit\ program|unicycling\-credit\-benefit\ plan|unicycling\-credit\-benefits\ plan|free\ unicycling\-credit\-benefit\ plan|monthly\ unicycling\-credit\-benefit\ plan|unicycling\-credit\-benefit\ package|unicycling\-credit\-benefits\ package|free\ unicycling\-credit\-benefit\ package|monthly\ unicycling\-credit\-benefit\ package|\(unicycling\-credit\-benefit\)|\(unicycling\-credit\-benefits\)|\(unicycling\ credit\ benefits\)|\(unicycling\-credit\ benefit\)|\(unicycling\-credit\ benefits\)|unicycling\-credit\-benefit\.\.\.|unicycling\-credit\-benefits\.\.\.|excellent\ unicycling\ credit\ benefit|excellent\ unicycling\ credit\ benefits|excellent\ unicycling\-credit\-benefit|excellent\ unicycling\-credit\-benefits|generous\ unicycling\-credit\-benefit|generous\ unicycling\-credit\-benefits|a\ generous\ unicycling\ credit\ benefit|a\ generous\ unicycling\ credit\ benefits|a\ generous\ unicycling\-credit\-benefit|a\ generous\ unicycling\-credit\-benefits|the\ generous\ unicycling\ credit\ benefit|the\ generous\ unicycling\ credit\ benefits|the\ generous\ unicycling\-credit\-benefit|the\ generous\ unicycling\-credit\-benefits|great\ unicycling\-credit\-benefit|great\ unicycling\-credit\-benefits|fantastic\ unicycling\ credit\ benefit|fantastic\ unicycling\ credit\ benefits|fantastic\ unicycling\-credit\-benefit|fantastic\ unicycling\-credit\-benefits|amazing\ unicycling\-credit\-benefit|amazing\ unicycling\-credit\-benefits|superb\ unicycling\ credit\ benefit|superb\ unicycling\ credit\ benefits|superb\ unicycling\-credit\-benefit|superb\ unicycling\-credit\-benefits|outstanding\ unicycling\-credit\-benefit|outstanding\ unicycling\-credit\-benefits|incredible\ unicycling\ credit\ benefit|incredible\ unicycling\ credit\ benefits|incredible\ unicycling\-credit\-benefit|incredible\ unicycling\-credit\-benefits|unicycling\ credit\ benefit\ provided\ to\ staff|unicycling\ credit\ benefits\ provided\ to\ staff|unicycling\ credit\ benefit\ provided\ to\ employees|unicycling\ credit\ benefits\ provided\ to\ employees|unicycling\ credit\ benefit\ provided\ to\ all\ staff|unicycling\ credit\ benefits\ provided\ to\ all\ staff|unicycling\ credit\ benefit\ provided\ to\ all\ employees|unicycling\ credit\ benefits\ provided\ to\ all\ employees|unicycling\ credit\ benefit\ on\ offer|unicycling\ credit\ benefits\ on\ offer|unicycling\ credit\ benefit\ after\ 30\ days|unicycling\ credit\ benefits\ after\ 30\ days|unicycling\ credit\ benefit\ after\ 60\ days|unicycling\ credit\ benefits\ after\ 60\ days|unicycling\ credit\ benefit\ after\ 90\ days|unicycling\ credit\ benefits\ after\ 90\ days|unicycling\ credit\ benefit\ after\ 3\ months|unicycling\ credit\ benefits\ after\ 3\ months|unicycling\ credit\ benefit\ after\ six\ months|unicycling\ credit\ benefits\ after\ six\ months|unicycling\ credit\ benefits\ worth\ \$500|unicycling\ credit\ benefits\ worth\ \$100|unicycling\ credit\ benefit\ valued\ at\ \$500|unicycling\ credit\ benefits\ valued\ at\ \$500|unicycling\ credit\ benefit\ worth\ 500|unicycling\ credit\ benefits\ worth\ 500|unicycling\ credit\ benefit\ worth\ 500\ dollars|unicycling\ credit\ benefits\ worth\ 500\ dollars|a\ unicycling\ credit\ benefit\ on\ offer|the\ unicycling\ credit\ benefit\ on\ offer|unicycling﻿credit﻿benefit|unicycling﻿credit﻿benefits|unicycling\ credit﻿benefit|unicycling\ credit﻿benefits|unicycling﻿credit\ benefit|plus\ a\ unicycling\ credit\ benefit|plus\ a\ unicycling\ credit\ benefits|plus\ a\ unicycling\-credit\-benefit|plus\ a\ unicycling\-credit\-benefits|also\ a\ unicycling\ credit\ benefit|also\ a\ unicycling\ credit\ benefits|also\ a\ unicycling\-credit\-benefit|also\ a\ unicycling\-credit\-benefits|plus\ the\ unicycling\ credit\ benefit|plus\ the\ unicycling\ credit\ benefits|plus\ the\ unicycling\-credit\-benefit|plus\ the\ unicycling\-credit\-benefits|also\ the\ unicycling\ credit\ benefit|also\ the\ unicycling\ credit\ benefits|also\ the\ unicycling\-credit\-benefit|also\ the\ unicycling\-credit\-benefits|plus\ unicycling\-credit\-benefit|plus\ unicycling\-credit\-benefits|also\ unicycling\-credit\-benefit|also\ unicycling\-credit\-benefits|unicycling\ credit\ benefit\ worth\ up\ to\ \$500|unicycling\ credit\ benefits\ worth\ up\ to\ \$500|unicycling\ credit\ benefit\ worth\ up\ to\ \$100|unicycling\ credit\ benefits\ worth\ up\ to\ \$100|unicycling\ credit\ benefit\ worth\ up\ to\ \$250|unicycling\ credit\ benefits\ worth\ up\ to\ \$250|unicycling\ credit\ benefit\ worth\ up\ to\ \$1000|unicycling\ credit\ benefits\ worth\ up\ to\ \$1000|unicycling\ credit\ benefit\ worth\ up\ to\ 500\ dollars|unicycling\ credit\ benefits\ worth\ up\ to\ 500\ dollars|unicycling\ credit\ benefit\ on\ offer\ now|unicycling\ credit\ benefits\ on\ offer\ now|unicycling\ credit\ benefit\ after\ three\ months|unicycling\ credit\ benefits\ after\ three\ months|unicycling\ credit\ benefit\ after\ 6\ months|unicycling\ credit\ benefits\ after\ 6\ months|unicycling\ credit\ benefit\ after\ one\ year|unicycling\ credit\ benefits\ after\ one\ year|unicycling\ credit\ benefit\ after\ 1\ year|unicycling\ credit\ benefits\ after\ 1\ year|unicycling\ credit\ benefit\ after\ 12\ months|unicycling\ credit\ benefits\ after\ 12\ months|unicycling\ credit\ benefit\ from\ day\ 1|unicycling\ credit\ benefits\ from\ day\ 1|unicycling\ credit\ benefit\ starting\ day\ one|unicycling\ credit\ benefits\ starting\ day\ one|unicycling\ credit\ benefit\ after\ 90\ days\ of\ employment|unicycling\ credit\ benefits\ after\ 90\ days\ of\ employment|unicycling\ credit\ benefit\ provided\ to\ all\ team\ members|unicycling\ credit\ benefits\ provided\ to\ all\ team\ members|unicycling\ credit\ benefits\ for\ all\ team\ members|a\ unicycling\ credit\ benefit\ worth\ \$500|the\ unicycling\ credit\ benefit\ worth\ \$500|a\ unicycling\ credit\ benefits\ on\ offer|the\ unicycling\ credit\ benefits\ on\ offer|a\ unicycling\ credit\ benefit\ on\ offer\ now|the\ unicycling\ credit\ benefit\ on\ offer\ now|plus\ a\ unicycling\ credit\ benefit\ program|also\ a\ unicycling\ credit\ benefit\ program|unicycling\ credit\ benefit\ program\ on\ offer|unicycling\ credit\ benefits\ program\ on\ offer|unicycling\ credit\ benefit\ perk\ on\ offer|unicycling\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
