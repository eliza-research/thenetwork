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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\ program|paddleboarding\ voucher\ provided\ benefit|paddleboarding\ voucher\ allowance\ benefit|paddleboarding\ voucher\ stipend\ benefit|paddleboarding\ voucher\ coverage\ benefit|paddleboarding\ voucher\ benefit\ provided|employee\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ included|paddleboarding\ voucher\ benefit\ package|includes\ paddleboarding\ voucher\ benefit|free\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\-program|paddleboarding\-voucher\ benefit\-program|paddleboarding\ voucher\ benefit\ plan|paddleboarding\ voucher\ benefit\ offered|paddleboarding\ voucher\ benefits\ program|paddleboarding\ voucher\-benefit|paddleboarding\-voucher\ benefit|paddleboarding\-voucher\-benefit|paddleboarding\ voucher\-benefit\ program|paddleboarding\ voucher\ benefits\ package|employee\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefits\ included|paddleboarding\-voucher\ benefits|paddleboarding\ voucher\ benefits\ plan|paddleboarding\ voucher\ benefits\ offered|includes\ paddleboarding\ voucher\ benefits|free\ paddleboarding\ voucher\ benefits|a\ paddleboarding\ voucher\ benefit|the\ paddleboarding\ voucher\ benefit|\(paddleboarding\ voucher\ benefit\)|paddleboarding\ voucher\ benefit\?|paddleboarding\ voucher\ benefit:|paddleboarding–voucher\ benefit|a\ paddleboarding\ voucher\ benefits|the\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ available|our\ paddleboarding\ voucher\ benefit|with\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher–benefit|paddleboarding\ voucher\ benefit\ for\ staff|paddleboarding—voucher\ benefit|paddleboarding\ voucher—benefit|paddleboarding—voucher\ benefits|paddleboarding\ voucher—benefits|paddleboarding–voucher\ benefits|paddleboarding\ voucher–benefits|paddleboarding\ voucher\-benefits|paddleboarding\-voucher\-benefits|paddleboarding\ voucher\-benefits\ program|paddleboarding\-voucher\ benefits\ program|paddleboarding\ voucher\ benefit\ for\ all\ employees|paddleboarding\ voucher\ benefits\ for\ all\ employees|paddleboarding\-voucher\ benefit\ program|paddleboarding\-voucher\ benefit\ plan|paddleboarding\-voucher\ benefits\ plan|paddleboarding\ voucher\ benefit\ programs|paddleboarding\ voucher\ benefits\ programs|paddleboarding\ voucher\ benefits\-program|paddleboarding–voucher\ benefit\ program|paddleboarding—voucher\ benefit\ program|a\ paddleboarding\ voucher\ benefit\ program|the\ paddleboarding\ voucher\ benefit\ program|a\ paddleboarding\ voucher\ benefits\ program|paddleboarding–voucher–benefit|paddleboarding–voucher–benefits|paddleboarding—voucher—benefit|paddleboarding\ voucher\ benefit\ for\ team|paddleboarding\ voucher\ benefits\ for\ team|including\ paddleboarding\ voucher\ benefit|your\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\ packages|paddleboarding\ voucher\ benefit\ plans|paddleboarding\ voucher\ benefits\ packages|paddleboarding\ voucher\ benefits\ plans|paddleboarding—voucher—benefits|paddleboarding\ voucher\ benefit\ program\ for\ employees|paddleboarding\ voucher\ benefit\ plan\ for\ staff|paddleboarding\ voucher\ benefits\ plan\ for\ staff|paddleboarding\ voucher\ benefit\ program\ for\ staff|paddleboarding\ voucher\ benefit\ plan\ for\ employees|paddleboarding\ voucher\ benefits\ program\ for\ staff|paddleboarding\ voucher\ benefits\ plan\ for\ employees|paddleboarding\ voucher\ benefit\ for\ our\ staff|paddleboarding\ voucher\ benefits\ for\ our\ staff|paddleboarding\ voucher\ benefit\ for\ our\ team|paddleboarding\ voucher\ benefits\ for\ our\ team|paddleboarding\ voucher\ benefit\ for\ our\ employees|employee\ paddleboarding\ voucher\ benefit\ program|employee\ paddleboarding\ voucher\ benefits\ program|employee\ paddleboarding\ voucher\ benefit\ plan|employees\ paddleboarding\ voucher\ benefit\ program|staff\ paddleboarding\ voucher\ benefit\ program|monthly\ paddleboarding\ voucher\ benefit|monthly\ paddleboarding\ voucher\ benefits|monthly\ paddleboarding\ voucher\ benefit\ program|monthly\ paddleboarding\ voucher\ benefits\ program|monthly\ paddleboarding\ voucher\ benefit\ plan|monthly\ paddleboarding\ voucher\ benefits\ plan|free\ paddleboarding\ voucher\ benefit\ plan|free\ paddleboarding\ voucher\ benefits\ plan|free\ paddleboarding\ voucher\ benefit\ program|free\ paddleboarding\ voucher\ benefits\ program|paddleboarding\ voucher\ benefit\ plan\ provided|paddleboarding\ voucher\ benefits\ plan\ provided|paddleboarding\ voucher\ benefit\ program\ provided|paddleboarding\ voucher\ benefit\ package\ provided|our\ paddleboarding\ voucher\ benefits|paddleboarding\-voucher\ benefit\ for\ staff|paddleboarding\-voucher\ benefits\ for\ staff|paddleboarding\-voucher\ benefit\ for\ employees|paddleboarding\-voucher\ benefit\ for\ team|paddleboarding\-voucher\ benefit\ for\ all\ employees|paddleboarding\-voucher\ benefit\ for\ all\ staff|paddleboarding\ voucher\ benefit\ for\ contractors|paddleboarding\ voucher\ benefits\ for\ contractors|paddleboarding\ voucher\ benefit\ scheme|paddleboarding\ voucher\ benefits\ scheme|a\ paddleboarding\-voucher\-benefit|a\ paddleboarding\-voucher\ benefit|a\ paddleboarding\ voucher\-benefit|the\ paddleboarding\-voucher\-benefit|the\ paddleboarding\-voucher\ benefits|the\ paddleboarding\ voucher\-benefits|the\ paddleboarding\-voucher\-benefits|paddleboarding\-voucher\ benefits\ programs|paddleboarding\-voucher\-benefits\ programs|paddleboarding\ voucher\-benefits\ programs|annual\ paddleboarding\ voucher\ benefit|annual\ paddleboarding\ voucher\ benefits|annual\ paddleboarding\ voucher\ benefit\ program|annual\ paddleboarding\ voucher\ benefit\ plan|paddleboarding\ voucher\ benefit\ for\ interns|paddleboarding\ voucher\ benefits\ for\ interns|paddleboarding\ voucher\ benefit\ program\ for\ interns|generous\ paddleboarding\ voucher\ benefit|generous\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ for\ you|paddleboarding\ voucher\ benefits\ for\ you|with\ a\ paddleboarding\ voucher\ benefit|with\ a\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ program\ for\ team|paddleboarding\ voucher\ benefits\ program\ for\ team|paddleboarding\ voucher\ benefit\ plan\ for\ team|paddleboarding\ voucher\ benefits\ plan\ for\ team|paddleboarding\ voucher\ benefit\ program\ for\ the\ team|paddleboarding\ voucher\ benefit\ plan\ for\ the\ team|paddleboarding\ voucher\ benefit\ program\ for\ our\ team|paddleboarding\ voucher\ benefit\ plan\ for\ our\ team|paddleboarding\ voucher\ benefit\ package\ for\ team|paddleboarding\ voucher\ benefits\ package\ for\ team|paddleboarding\ voucher\ benefit\ programs\ for\ team|paddleboarding\ voucher\ benefit\ plans\ for\ team|paddleboarding\ voucher\ benefit\ for\ new\ hires|paddleboarding\ voucher\ benefits\ for\ new\ hires|paddleboarding\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ paddleboarding\ voucher\ benefit|quarterly\ paddleboarding\ voucher\ benefits|quarterly\ paddleboarding\ voucher\ benefit\ program|quarterly\ paddleboarding\ voucher\ benefit\ plan|paddleboarding\ vouchers\ benefit|paddleboarding\ vouchers\ benefits|paddleboarding\ voucher\ benefit\ monthly|paddleboarding\ voucher\ benefits\ monthly|wellness\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\.\.\.|paddleboarding\ voucher\ benefit\ program\ for\ all\ employees|paddleboarding\ voucher\ benefit\ plan\ for\ all\ staff|paddleboarding\ voucher\ benefit\ package\ for\ employees|paddleboarding\ voucher\ benefit\ program\ for\ contractors|paddleboarding\ voucher\ benefit\ scheme\ for\ employees|paddleboarding\ voucher\ benefit\ for\ all\ team\ members|paddleboarding\ voucher\ benefit\ available\ for\ employees|paddleboarding\ voucher\ benefit\ included\ for\ staff|paddleboarding\ voucher\ benefit\ stipend|paddleboarding\ voucher\ benefit\ of\ \$100|paddleboarding\ voucher\ benefits\ plan\ for\ all\ staff|weekly\ paddleboarding\ voucher\ benefit|weekly\ paddleboarding\ voucher\ benefits|daily\ paddleboarding\ voucher\ benefit|daily\ paddleboarding\ voucher\ benefits|generous\ paddleboarding\ voucher\ benefit\ program|generous\ paddleboarding\ voucher\ benefits\ program|generous\ paddleboarding\ voucher\ benefit\ plan|generous\ paddleboarding\ voucher\ benefit\ package|monthly\ paddleboarding\ voucher\ benefit\ package|monthly\ paddleboarding\ voucher\ benefits\ package|annual\ paddleboarding\ voucher\ benefit\ package|quarterly\ paddleboarding\ voucher\ benefit\ package|weekly\ paddleboarding\ voucher\ benefit\ package|monthly\ paddleboarding\ voucher\ stipend\ benefit|paddleboarding\ voucher\ benefit\ entitlement|paddleboarding\ voucher\ benefits\ entitlement|paddleboarding\ voucher\ benefit\ offer|paddleboarding\ voucher\ benefits\ offer|paddleboarding\ voucher\ benefit\ perk|paddleboarding\ voucher\ benefits\ perk|paddleboarding\ voucher\ benefit\ available\ for\ staff|paddleboarding\ voucher\ benefit\ \(included\)|paddleboarding\ voucher\ benefits\ \(included\)|free\ paddleboarding\ voucher\ benefit\ for\ staff|free\ paddleboarding\ voucher\ benefits\ for\ staff|free\ paddleboarding\ voucher\ benefit\ for\ employees|free\ paddleboarding\ voucher\ benefits\ for\ employees|free\ paddleboarding\ voucher\ benefit\ for\ team|free\ paddleboarding\ voucher\ benefit\ for\ all\ staff|free\ paddleboarding\ voucher\ benefit\ for\ our\ staff|free\ paddleboarding\ voucher\ benefit\ for\ our\ team|our\ paddleboarding\ voucher\ benefit\ program|our\ paddleboarding\ voucher\ benefits\ program|our\ paddleboarding\ voucher\ benefit\ plan|our\ paddleboarding\ voucher\ benefits\ plan|our\ paddleboarding\ voucher\ benefit\ package|our\ paddleboarding\ voucher\ benefits\ package|your\ paddleboarding\ voucher\ benefit\ program|your\ paddleboarding\ voucher\ benefit\ plan|paddleboarding\ voucher\ benefit\ for\ remote\ staff|paddleboarding\ voucher\ benefits\ for\ remote\ staff|paddleboarding\ voucher\ benefit\ for\ remote\ employees|paddleboarding\ voucher\ benefits\ for\ remote\ employees|paddleboarding\ voucher\ benefit\ for\ remote\ team|paddleboarding\ voucher\ benefit\ for\ remote\ workers|paddleboarding\ voucher\ benefit\ for\ remote\ team\ members|remote\ paddleboarding\ voucher\ benefit|remote\ paddleboarding\ voucher\ benefits|remote\ paddleboarding\ voucher\ benefit\ program|paddleboarding\ voucher\ benefit\ for\ hybrid\ staff|paddleboarding\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\ for\ on\-site\ staff|staff\ paddleboarding\ voucher\ benefit|staff\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ schemes|paddleboarding\ voucher\ benefits\ schemes|paddleboarding\ voucher\ benefit\ of\ \$50|paddleboarding\ voucher\ benefits\ of\ \$50|paddleboarding\ voucher\ benefit\ of\ \$25|paddleboarding\ voucher\ benefit\ of\ \$200|monthly\ free\ paddleboarding\ voucher\ benefits|free\ monthly\ paddleboarding\ voucher\ benefit\ program|with\ paddleboarding\ voucher\ benefits|with\ the\ paddleboarding\ voucher\ benefit|with\ the\ paddleboarding\ voucher\ benefits|our\ paddleboarding\ voucher\ benefit\ for\ staff|our\ paddleboarding\ voucher\ benefits\ for\ staff|our\ paddleboarding\ voucher\ benefit\ for\ employees|our\ paddleboarding\ voucher\ benefit\ for\ team|your\ paddleboarding\ voucher\ benefit\ for\ staff|paddleboarding\ voucher\ benefits\ provided|paddleboarding\ voucher\ benefit\ provided\ for\ staff|weekly\ paddleboarding\ voucher\ benefit\ program|weekly\ paddleboarding\ voucher\ benefits\ program|weekly\ paddleboarding\ voucher\ benefit\ plan|daily\ paddleboarding\ voucher\ benefit\ program|paddleboarding\ voucher\ benefit\ for\ part\-timers|paddleboarding\ voucher\ benefits\ for\ part\-timers|paddleboarding\ voucher\ benefit\ for\ part\-time\ staff|paddleboarding\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ paddleboarding\ voucher\ benefit|complimentary\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ for\ vendors|paddleboarding\ voucher\ benefits\ for\ vendors|paddleboarding\ voucher\ benefit\ onsite|paddleboarding\ voucher\ benefits\ onsite|paddleboarding\ voucher\ benefit\ on\-site|paddleboarding\ voucher\ benefit\ for\ seasonal\ staff|paddleboarding\ voucher\ benefits\ for\ seasonal\ staff|paddleboarding\ voucher\ benefit\ for\ temporary\ staff|paddleboarding\ voucher\ benefits\ for\ temporary\ staff|paddleboarding\ voucher\ benefit\ for\ contract\ staff|paddleboarding\ voucher\ benefits\ for\ contract\ staff|paddleboarding\ voucher\ benefits\ for\ on\-site\ staff|paddleboarding\ voucher\ benefits\ for\ on\-site\ employees|paddleboarding\ voucher\ benefits\ for\ hybrid\ staff|paddleboarding\ voucher\ benefits\ for\ hybrid\ employees|paddleboarding\ voucher\ benefit\ for\ hybrid\ team|paddleboarding\ voucher\ benefits\ for\ hybrid\ team|paddleboarding\ voucher\ benefits\ for\ remote\ workers|paddleboarding\ voucher\ benefit\ for\ on\-site\ team|paddleboarding\ voucher\ benefits\ for\ on\-site\ team|paddleboarding\ voucher\ benefit\ for\ on\-site\ workers|paddleboarding\ voucher\ benefits\ for\ on\-site\ workers|paddleboarding\ voucher\ benefit\ included\ for\ everyone|paddleboarding\ voucher\ benefits\ included\ for\ everyone|paddleboarding\ voucher\ benefit\ \(free\)|paddleboarding\ voucher\ benefits\ \(free\)|paddleboarding\ voucher\ benefit\ for\ seasonal\ employees|paddleboarding\ voucher\ benefit\ for\ temporary\ employees|seasonal\ paddleboarding\ voucher\ benefit|temporary\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\ for\ seasonal\ workers|paddleboarding\ voucher\ benefits\ for\ seasonal\ workers|paddleboarding\ voucher\ benefit\ for\ contract\ workers|paddleboarding\ voucher\ benefits\ for\ contract\ workers|paddleboarding\ voucher\ benefit\ for\ hybrid\ workers|paddleboarding\ voucher\ benefits\ for\ hybrid\ workers|paddleboarding\ voucher\ benefit\ for\ all\ workers|paddleboarding\ voucher\ benefits\ for\ all\ workers|paddleboarding\ voucher\ benefit\ options|paddleboarding\ voucher\ benefits\ options|paddleboarding\ voucher\ benefit\ option|paddleboarding\ voucher\ benefit\ for\ volunteers|paddleboarding\ voucher\ benefits\ for\ volunteers|paddleboarding\ voucher\ benefits\?|paddleboarding\ voucher\ benefits:|paddleboarding\ voucher\ benefits\.|paddleboarding\ voucher\ benefits!|paddleboarding\ voucher\ benefits\)|paddleboarding\ voucher\ benefit\ included\ for\ all|employees\ paddleboarding\ voucher\ benefit|employees\ paddleboarding\ voucher\ benefits|a\ paddleboarding\ voucher\ benefit\ for\ employees|a\ paddleboarding\ voucher\ benefit\ for\ staff|the\ paddleboarding\ voucher\ benefit\ for\ employees|the\ paddleboarding\ voucher\ benefit\ for\ staff|paddleboarding\ voucher\ benefit\ for\ the\ whole\ team|paddleboarding\ voucher\ benefits\ for\ the\ whole\ team|paddleboarding\ voucher\ benefit\ for\ everybody|paddleboarding\ voucher\ benefits\ for\ everybody|paid\ paddleboarding\ voucher\ benefit|paid\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ reimbursement|paddleboarding\ voucher\ benefits\ reimbursement|paddleboarding\ voucher\ benefit\ for\ new\ staff|paddleboarding\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ paddleboarding\ voucher\ benefit|includes\ generous\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\ for\ new\ employees|paddleboarding\ voucher\ benefits\ for\ new\ employees|paddleboarding\ voucher\ benefit\ for\ all|paddleboarding\ voucher\ benefits\ for\ all|paddleboarding\ voucher\ benefit\ for\ the\ staff|paddleboarding\ voucher\ benefits\ for\ the\ staff|paddleboarding\ voucher\ benefit\ for\ the\ employees|paddleboarding\ voucher\ benefits\ for\ the\ employees|paddleboarding\ voucher\ benefit\ for\ people|paddleboarding\ voucher\ benefits\ for\ people|paddleboarding\ voucher\ benefit\ for\ the\ office|paddleboarding\ voucher\ benefits\ for\ the\ office|offers\ paddleboarding\ voucher\ benefit|offers\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ at\ no\ cost|paddleboarding\ voucher\ benefits\ at\ no\ cost|paddleboarding\ voucher\ benefit\ annually|paddleboarding\ voucher\ benefits\ annually|paddleboarding\ voucher\ benefit\ yearly|paddleboarding\ voucher\ benefits\ yearly|paddleboarding\ voucher\ benefit\ for\ staff\ members|paddleboarding\ voucher\ benefits\ for\ staff\ members|paddleboarding\ voucher\ benefit\ of\ \$75|paddleboarding\ voucher\ benefit\ of\ \$150|paddleboarding\ voucher\ benefit\ of\ \$1000|yearly\ paddleboarding\ voucher\ benefit|yearly\ paddleboarding\ voucher\ benefits|we\ offer\ a\ paddleboarding\ voucher\ benefit|we\ offer\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\ applies|paddleboarding\ voucher\ benefits\ apply|paddleboarding\ voucher\ benefit\ eligibility|paddleboarding\ voucher\ benefits\ eligibility|paddleboarding\ voucher\ benefit\ for\ freelancers|paddleboarding\ voucher\ benefits\ for\ freelancers|paddleboarding\ voucher\ benefit\ for\ gig\ workers|paddleboarding\ voucher\ benefit\ for\ shift\ workers|paddleboarding\ voucher\ benefit\ for\ night\ staff|paddleboarding\ voucher\ benefit\ for\ weekend\ staff|paddleboarding\ voucher\ benefit\ for\ hourly\ staff|paddleboarding\ voucher\ benefit\ for\ managers|paddleboarding\ voucher\ benefit\ for\ directors|paddleboarding\ voucher\ benefit\ for\ drivers|paddleboarding\ voucher\ benefit\ for\ nurses|paddleboarding\ voucher\ benefit\ for\ trainees|paddleboarding\ voucher\ benefit\ for\ part\-time\ workers|paddleboarding\ voucher\ benefits\ for\ part\-time\ workers|paddleboarding\ voucher\ benefit\ for\ full\-time\ workers|paddleboarding\ voucher\ benefits\ for\ full\-time\ workers|paddleboarding\ voucher\ benefit\ for\ our\ contractors|paddleboarding\ voucher\ benefits\ for\ our\ contractors|paddleboarding\ voucher\ benefit\ of\ \$250|paddleboarding\ voucher\ benefit\ of\ \$300|paddleboarding\ voucher\ benefit\ worth\ \$100|paddleboarding\ voucher\ benefit\ worth\ \$500|paddleboarding\ voucher\ benefit\ up\ to\ \$100|paddleboarding\ voucher\ benefits\ up\ to\ \$100|paddleboarding\ voucher\ benefit\ \(monthly\)|paddleboarding\ voucher\ benefits\ \(monthly\)|paddleboarding\ voucher\ benefit\ \(remote\)|paddleboarding\ voucher\ benefit\ \(for\ employees\)|paddleboarding\ voucher\ benefit\ for\ everyone|paddleboarding\ voucher\ benefits\ for\ everyone|paddleboarding\ voucher\ benefit\ subsidy|paddleboarding\ voucher\ benefit\ discount|paddleboarding\ voucher\ benefit\ voucher|subsidized\ paddleboarding\ voucher\ benefit|subsidized\ paddleboarding\ voucher\ benefits|company\ paddleboarding\ voucher\ benefit|company\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ –\ program|paddleboarding\ voucher\ benefit\ –\ included|paddleboarding\ voucher\ benefit!!|paddleboarding\ voucher\ benefits!!|paddleboarding\ voucher\ benefit!\?|paddleboarding\ voucher\ benefit\ for\ students|paddleboarding\ voucher\ benefits\ for\ students|paddleboarding\ voucher\ benefit\ for\ learners|paddleboarding\ voucher\ benefits\ for\ learners|paddleboarding\ voucher\ benefit\ for\ pupils|paddleboarding\ voucher\ benefit\ for\ teachers|paddleboarding\ voucher\ benefit\ for\ parents|paddleboarding\ voucher\ benefit\ for\ graduates|paddleboarding\ voucher\ benefit\ for\ alumni|paddleboarding\ voucher\ benefit\ for\ a\ student|student\ paddleboarding\ voucher\ benefit|student\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ credit|paddleboarding\ voucher\ benefits\ credit|paddleboarding\ voucher\ benefit\ credits|paddleboarding\ voucher\ benefit\ worth\ \$250|paddleboarding\ voucher\ benefits\ worth\ \$250|paddleboarding\ voucher\ benefit\ worth\ \$50|paddleboarding\ voucher\ benefit\ worth\ \$200|paddleboarding\ voucher\ benefit\ worth\ \$75|paddleboarding\ voucher\ benefit\ worth\ \$150|paddleboarding\ voucher\ benefit\ of\ \$500|paddleboarding\ voucher\ benefits\ of\ \$500|paddleboarding\ voucher\ benefit\ up\ to\ \$250|paddleboarding\ voucher\ benefits\ up\ to\ \$250|paddleboarding\ voucher\ benefit\ allowance|paddleboarding\ voucher\ benefits\ allowance|paddleboarding\ voucher\ benefit\ cashback|paddleboarding\ voucher\ benefit\ rebate|paddleboarding\ voucher\ benefit\ refund|paddleboarding\ voucher\ benefit\-programs|paddleboarding\ voucher\ benefits\-programs|paddleboarding\ voucher\ benefit\-plans|paddleboarding\ voucher\ benefit\-packages|paddleboarding\ voucher\ benefit–program|paddleboarding\ voucher\ benefit–programs|paddleboarding\ voucher\ benefit–plan|paddleboarding\ voucher\ benefit–plans|paddleboarding\ voucher\ benefit–package|paddleboarding\ voucher\ benefit–packages|paddleboarding\ voucher\ benefits–program|paddleboarding\ voucher\ benefits–programs|paddleboarding\ voucher\ benefit—program|paddleboarding\ voucher\ benefit—programs|paddleboarding\ voucher\ benefit—plan|paddleboarding\ voucher\ benefit—package|paddleboarding\ voucher\ benefit\ \(staff\)|paddleboarding\ voucher\ benefits\ \(staff\)|paddleboarding\ voucher\ benefit\ \(employees\)|paddleboarding\ voucher\ benefit\ \(team\)|paddleboarding\ voucher\ benefit\ \(all\ staff\)|paddleboarding\ voucher\ benefit\ \(everyone\)|paddleboarding\ voucher\ benefit\ \(for\ staff\)|no\ paddleboarding\ voucher\ benefit|no\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ policy|paddleboarding\ voucher\ benefits\ policy|paddleboarding\ voucher\ benefit\ policies|paddleboarding\ voucher\ benefit\ for\ colleagues|paddleboarding\ voucher\ benefits\ for\ colleagues|paddleboarding\ voucher\ benefit\ for\ teammates|paddleboarding\ voucher\ benefits\ for\ teammates|paddleboarding\ voucher\ benefit\ for\ personnel|paddleboarding\ voucher\ benefits\ for\ personnel|paddleboarding\ voucher\ benefits–plan|paddleboarding\ voucher\ benefits–plans|paddleboarding\ voucher\ benefits–package|paddleboarding\ voucher\ benefits–packages|paddleboarding\ voucher\ benefits—program|paddleboarding\ voucher\ benefits—programs|paddleboarding\ voucher\ benefits—plan|paddleboarding\ voucher\ benefits—plans|paddleboarding\ voucher\ benefits—package|paddleboarding\ voucher\ benefits—packages|paddleboarding\ voucher\ benefit—plans|paddleboarding\ voucher\ benefit—packages|paddleboarding\ voucher\ benefit\-perk|paddleboarding\ voucher\ benefit\-perks|paddleboarding\ voucher\ benefits\-perk|paddleboarding\ voucher\ benefit\-scheme|paddleboarding\ voucher\ benefit\-schemes|paddleboarding\ voucher\ benefit\-option|paddleboarding\ voucher\ benefit\-options|paddleboarding\ voucher\ benefit\-policy|paddleboarding\ voucher\ benefit\-policies|paddleboarding\ voucher\ benefit\-entitlement|paddleboarding\ voucher\ benefit\-reimbursement|paddleboarding\ voucher\ benefit\-stipend|paddleboarding\ voucher\ benefit\-allowance|a\ paddleboarding\ voucher\ benefit\ plan|a\ paddleboarding\ voucher\ benefit\ plans|a\ paddleboarding\ voucher\ benefit\ package|a\ paddleboarding\ voucher\ benefit\ packages|a\ paddleboarding\ voucher\ benefits\ plan|a\ paddleboarding\ voucher\ benefits\ package|a\ paddleboarding\ voucher\ benefit\ perk|a\ paddleboarding\ voucher\ benefit\ scheme|a\ paddleboarding\ voucher\ benefit\ policy|the\ paddleboarding\ voucher\ benefit\ plan|the\ paddleboarding\ voucher\ benefit\ package|the\ paddleboarding\ voucher\ benefits\ plan|the\ paddleboarding\ voucher\ benefits\ package|the\ paddleboarding\ voucher\ benefit\ perk|the\ paddleboarding\ voucher\ benefit\ scheme|paddleboarding\ voucher\ benefit\ today|paddleboarding\ voucher\ benefits\ today|paddleboarding\ voucher\ benefit\ now|paddleboarding\ voucher\ benefits\ now|paddleboarding\ voucher\ benefit\ plan\ today|paddleboarding\ voucher\ benefit\ program\ today|paddleboarding\ voucher\ benefit\ of\ \$400|paddleboarding\ voucher\ benefits\ of\ \$400|paddleboarding\ voucher\ benefit\ worth\ \$400|paddleboarding\ voucher\ benefits\ worth\ \$400|paddleboarding\ voucher\ benefit\ up\ to\ \$400|paddleboarding\ voucher\ benefits\ up\ to\ \$400|paddleboarding\ voucher\ benefit\ of\ \$600|paddleboarding\ voucher\ benefits\ of\ \$600|paddleboarding\ voucher\ benefit\ worth\ \$600|paddleboarding\ voucher\ benefits\ worth\ \$600|paddleboarding\ voucher\ benefit\ up\ to\ \$600|paddleboarding\ voucher\ benefits\ up\ to\ \$600|paddleboarding\ voucher\ benefit\ of\ \$800|paddleboarding\ voucher\ benefits\ of\ \$800|paddleboarding\ voucher\ benefit\ worth\ \$800|paddleboarding\ voucher\ benefits\ worth\ \$800|paddleboarding\ voucher\ benefit\ up\ to\ \$800|paddleboarding\ voucher\ benefits\ up\ to\ \$800|paddleboarding\ voucher\ benefit\ for\ dads|paddleboarding\ voucher\ benefits\ for\ dads|paddleboarding\ voucher\ benefit\ for\ fathers|paddleboarding\ voucher\ benefits\ for\ fathers|paddleboarding\ voucher\ benefits\ for\ parents|paddleboarding\ voucher\ benefit\ for\ crew|paddleboarding\ voucher\ benefits\ for\ crew|paddleboarding\ voucher\ benefit\ for\ aides|paddleboarding\ voucher\ benefits\ for\ aides|paddleboarding\ voucher\ benefit\ for\ temps|paddleboarding\ voucher\ benefits\ for\ temps|paddleboarding\ voucher\ benefit\ for\ helpers|paddleboarding\ voucher\ benefits\ for\ helpers|paddleboarding\ voucher\ benefit\ for\ apprentices|paddleboarding\ voucher\ benefits\ for\ apprentices|paddleboarding\ voucher\ benefit\ for\ applicants|paddleboarding\ voucher\ benefits\ for\ applicants|paddleboarding\ voucher\ benefit\ for\ candidates|paddleboarding\ voucher\ benefits\ for\ candidates|paddleboarding\ voucher\ benefit\ for\ executives|paddleboarding\ voucher\ benefits\ for\ executives|paddleboarding\ voucher\ benefit\ bonus|paddleboarding\ voucher\ benefits\ bonus|paddleboarding\ voucher\ benefit\ grant|paddleboarding\ voucher\ benefits\ grant|paddleboarding\ voucher\ benefit\ points|paddleboarding\ voucher\ benefits\ points|paddleboarding\ voucher\ benefit\ reward|paddleboarding\ voucher\ benefits\ reward|paddleboarding\ voucher\ benefit\ coverage|paddleboarding\ voucher\ benefits\ coverage|paddleboarding\ voucher\ benefit\ fund|paddleboarding\ voucher\ benefits\ fund|paddleboarding\ voucher\ benefit\ support|paddleboarding\ voucher\ benefits\ support|additional\ paddleboarding\ voucher\ benefit|additional\ paddleboarding\ voucher\ benefits|extra\ paddleboarding\ voucher\ benefit|extra\ paddleboarding\ voucher\ benefits|paddleboarding\ voucher\ benefit\ \$400|paddleboarding\ voucher\ benefits\ \$400|paddleboarding\ voucher\ benefit\ \$600|paddleboarding\ voucher\ benefits\ \$600|paddleboarding\ voucher\ benefit\ \$800|paddleboarding\ voucher\ benefits\ \$800|paddleboarding\ voucher\ benefit\ \$900|paddleboarding\ voucher\ benefits\ \$900|paddleboarding\ voucher\ benefit\ of\ \$900|paddleboarding\ voucher\ benefits\ of\ \$900|paddleboarding\ voucher\ benefit\ worth\ \$900|paddleboarding\ voucher\ benefits\ worth\ \$900|paddleboarding\ voucher\ benefit\ up\ to\ \$900|paddleboarding\ voucher\ benefits\ up\ to\ \$900|paddleboarding\ voucher\ benefit\ for\ moms|paddleboarding\ voucher\ benefits\ for\ moms|paddleboarding\ voucher\ benefit\ for\ mothers|paddleboarding\ voucher\ benefits\ for\ mothers|paddleboarding\ voucher\ benefit\ for\ kids|paddleboarding\ voucher\ benefits\ for\ kids|paddleboarding\ voucher\ benefit\ for\ children|paddleboarding\ voucher\ benefits\ for\ children|paddleboarding\ voucher\ benefit\ for\ seniors|paddleboarding\ voucher\ benefits\ for\ seniors|paddleboarding\ voucher\ benefit\ for\ retirees|paddleboarding\ voucher\ benefits\ for\ retirees|paddleboarding\ voucher\ benefit\ for\ veterans|paddleboarding\ voucher\ benefits\ for\ veterans|paddleboarding\ voucher\ benefit\ for\ spouses|paddleboarding\ voucher\ benefits\ for\ spouses|paddleboarding\ voucher\ benefit\ for\ partners|paddleboarding\ voucher\ benefits\ for\ partners|paddleboarding\ voucher\ benefit\ for\ families|paddleboarding\ voucher\ benefits\ for\ families|paddleboarding\ voucher\ benefit\ for\ dependents|paddleboarding\ voucher\ benefits\ for\ dependents|paddleboarding\ voucher\ benefit\ card|paddleboarding\ voucher\ benefits\ card|paddleboarding\ voucher\ benefit\ pass|paddleboarding\ voucher\ benefits\ pass|paddleboarding\ voucher\ benefit\ access|paddleboarding\ voucher\ benefits\ access|paddleboarding\ voucher\ benefit\ entry|paddleboarding\ voucher\ benefits\ entry|paddleboarding\ voucher\ benefit\ \$1000|paddleboarding\ voucher\ benefits\ \$1000|paddleboarding\ voucher\ benefit\ worth\ \$1000|paddleboarding\ voucher\ benefits\ worth\ \$1000|paddleboarding\ voucher\ benefit\ up\ to\ \$1000|paddleboarding\ voucher\ benefits\ up\ to\ \$1000|paddleboarding\ voucher\ benefit\ \$125|paddleboarding\ voucher\ benefits\ \$125|paddleboarding\ voucher\ benefit\ \$175|paddleboarding\ voucher\ benefits\ \$175|paddleboarding\ voucher\ benefit\ for\ grandparents|paddleboarding\ voucher\ benefits\ for\ grandparents|paddleboarding\ voucher\ benefit\ for\ toddlers|paddleboarding\ voucher\ benefits\ for\ toddlers|paddleboarding\ voucher\ benefit\ for\ infants|paddleboarding\ voucher\ benefits\ for\ infants|paddleboarding\ voucher\ benefit\ for\ babies|paddleboarding\ voucher\ benefits\ for\ babies|paddleboarding\ voucher\ benefit\ for\ teens|paddleboarding\ voucher\ benefits\ for\ teens|paddleboarding\ voucher\ benefit\ for\ teenagers|paddleboarding\ voucher\ benefits\ for\ teenagers|paddleboarding\ voucher\ benefit\ for\ adults|paddleboarding\ voucher\ benefits\ for\ adults|paddleboarding\ voucher\ benefit\ for\ women|paddleboarding\ voucher\ benefits\ for\ women|paddleboarding\ voucher\ benefit\ for\ men|paddleboarding\ voucher\ benefits\ for\ men|paddleboarding\ voucher\ benefit\ for\ girls|paddleboarding\ voucher\ benefits\ for\ girls|paddleboarding\ voucher\ benefit\ for\ boys|paddleboarding\ voucher\ benefits\ for\ boys|paddleboarding\ voucher\ benefit\ ticket|paddleboarding\ voucher\ benefits\ ticket|paddleboarding\ voucher\ benefits\ voucher|paddleboarding\ voucher\ benefit\ membership|paddleboarding\ voucher\ benefits\ membership|paddleboarding\ voucher\ benefit\ subscription|paddleboarding\ voucher\ benefits\ subscription|paddleboarding\ voucher\ benefit\ \$1500|paddleboarding\ voucher\ benefits\ \$1500|paddleboarding\ voucher\ benefit\ worth\ \$1500|paddleboarding\ voucher\ benefits\ worth\ \$1500|paddleboarding\ voucher\ benefit\ up\ to\ \$1500|paddleboarding\ voucher\ benefits\ up\ to\ \$1500|paddleboarding\ voucher\ benefit\ \$225|paddleboarding\ voucher\ benefits\ \$225|paddleboarding\ voucher\ benefit\ \$275|paddleboarding\ voucher\ benefits\ \$275|paddleboarding\ voucher\ benefit\ is\ included|paddleboarding\ voucher\ benefits\ are\ included|paddleboarding\ voucher\ benefit\ is\ provided|paddleboarding\ voucher\ benefits\ are\ provided|paddleboarding\ voucher\ benefit\ \-\ included|paddleboarding\ voucher\ benefits\ \-\ included|paddleboarding\ voucher\ benefit\ \-\ provided|paddleboarding\ voucher\ benefits\ \-\ provided|a\ monthly\ paddleboarding\ voucher\ benefit|a\ monthly\ paddleboarding\ voucher\ benefits|the\ monthly\ paddleboarding\ voucher\ benefit|paddleboarding\ voucher\ benefit\ per\ month|paddleboarding\ voucher\ benefits\ per\ month|paddleboarding\ voucher\ benefit\ per\ year|paddleboarding\ voucher\ benefits\ per\ year|paddleboarding\ voucher\ benefit\ \(worth\ \$100\)|paddleboarding\ voucher\ benefits\ \(worth\ \$100\)|paddleboarding\ voucher\ benefit\ \&\ more|paddleboarding\ voucher\ benefits\ \&\ more|paddleboarding\ voucher\ benefit\ from\ day\ one|paddleboarding\ voucher\ benefits\ from\ day\ one|paddleboarding\ voucher\ benefit\ for\ every\ employee|paddleboarding\ voucher\ benefits\ for\ every\ employee|paddleboarding\ voucher\ benefit\ for\ each\ employee|paddleboarding\ voucher\ benefits\ for\ each\ employee|paddleboarding\ voucher\ benefit\ for\ every\ worker|paddleboarding\ voucher\ benefits\ for\ every\ worker|paddleboarding\ voucher\ benefit\ for\ each\ worker|paddleboarding\ voucher\ benefits\ for\ each\ worker|paddleboarding\ voucher\ benefit\ for\ employee|paddleboarding\ voucher\ benefits\ for\ employee|paddleboarding\ voucher\ benefit\ for\ worker|paddleboarding\ voucher\ benefits\ for\ worker|paddleboarding\ voucher\ benefit\ for\ all\ the\ staff|paddleboarding\ voucher\ benefits\ for\ all\ the\ staff|paddleboarding\ voucher\ benefit\ for\ all\ the\ employees|paddleboarding\ voucher\ benefits\ for\ all\ the\ employees|paddleboarding\ voucher\ benefit\ perks|paddleboarding\ voucher\ benefits\ perks|paddleboarding\ voucher\ benefit\ weekly|paddleboarding\ voucher\ benefits\ weekly|paddleboarding\ voucher\ benefit\ \$700|paddleboarding\ voucher\ benefits\ \$700|paddleboarding\ voucher\ benefit\ \$500|paddleboarding\ voucher\ benefits\ \$500|paddleboarding\ voucher\ benefit\ worth\ \$950|paddleboarding\ voucher\ benefits\ worth\ \$950|paddleboarding\ voucher\ benefit\ worth\ \$700|paddleboarding\ voucher\ benefits\ worth\ \$700|paddleboarding\ voucher\ benefit\ up\ to\ \$700|paddleboarding\ voucher\ benefits\ up\ to\ \$700|paddleboarding\ voucher\ benefit\ for\ sons|paddleboarding\ voucher\ benefits\ for\ sons|paddleboarding\ voucher\ benefit\ for\ daughters|paddleboarding\ voucher\ benefits\ for\ daughters|paddleboarding\ voucher\ benefit\ for\ siblings|paddleboarding\ voucher\ benefits\ for\ siblings|paddleboarding\ voucher\ benefit\ for\ brothers|paddleboarding\ voucher\ benefits\ for\ brothers|paddleboarding\ voucher\ benefit\ for\ sisters|paddleboarding\ voucher\ benefits\ for\ sisters|paddleboarding\ voucher\ benefit\ for\ husbands|paddleboarding\ voucher\ benefits\ for\ husbands|paddleboarding\ voucher\ benefit\ for\ wives|paddleboarding\ voucher\ benefits\ for\ wives|paddleboarding\ voucher\ benefit\ for\ grandchildren|paddleboarding\ voucher\ benefits\ for\ grandchildren|paddleboarding\ voucher\ benefit\ for\ nieces|paddleboarding\ voucher\ benefits\ for\ nieces|paddleboarding\ voucher\ benefit\ for\ nephews|paddleboarding\ voucher\ benefits\ for\ nephews|paddleboarding\ voucher\ benefit\ for\ uncles|paddleboarding\ voucher\ benefits\ for\ uncles|paddleboarding\ voucher\ benefit\ for\ aunts|paddleboarding\ voucher\ benefits\ for\ aunts|paddleboarding\ voucher\ benefit\ for\ cousins|paddleboarding\ voucher\ benefits\ for\ cousins|paddleboarding\ voucher\ benefit\ wallet|paddleboarding\ voucher\ benefits\ wallet|paddleboarding\ voucher\ benefit\ gift|paddleboarding\ voucher\ benefits\ gift|paddleboarding\ voucher\ benefit\ coupon|paddleboarding\ voucher\ benefits\ coupon|paddleboarding\ voucher\ benefit\ deal|paddleboarding\ voucher\ benefits\ deal|paddleboarding\ voucher\ benefit\ credit\ card|paddleboarding\ voucher\ benefits\ credit\ card|paddleboarding\ voucher\ benefit\ gift\ card|paddleboarding\ voucher\ benefits\ gift\ card|paddleboarding\ voucher\ benefit\ \$2000|paddleboarding\ voucher\ benefits\ \$2000|paddleboarding\ voucher\ benefit\ worth\ \$2000|paddleboarding\ voucher\ benefits\ worth\ \$2000|paddleboarding\ voucher\ benefit\ up\ to\ \$2000|paddleboarding\ voucher\ benefits\ up\ to\ \$2000|paddleboarding\ voucher\ benefit\ \$325|paddleboarding\ voucher\ benefits\ \$325|paddleboarding\ voucher\ benefit\ \$375|paddleboarding\ voucher\ benefits\ \$375|paddleboarding\ voucher\ benefit…|paddleboarding\ voucher\ benefits…|paddleboarding\ voucher\ benefit\ …|paddleboarding\ voucher\ benefits\ …|paddleboarding\ voucher\ benefit\-|paddleboarding\ voucher\ benefits\-|paddleboarding\ voucher\ benefit\ \-|paddleboarding\ voucher\ benefits\ \-|paddleboarding\ voucher\ benefit–|paddleboarding\ voucher\ benefits–|paddleboarding\ voucher\ benefit—|paddleboarding\ voucher\ benefits—|paddleboarding\ voucher\ benefit\ wallet\ for\ employees|paddleboarding\ voucher\ benefits\ wallet\ for\ employees|paddleboarding\ voucher\ benefit\ wallet\ for\ staff|paddleboarding\ voucher\ benefits\ wallet\ for\ staff|paddleboarding\ voucher\ benefit\ for\ in\-laws|paddleboarding\ voucher\ benefits\ for\ in\-laws|paddleboarding\ voucher\ benefit\ for\ stepchildren|paddleboarding\ voucher\ benefits\ for\ stepchildren|paddleboarding\ voucher\ benefit\ for\ stepkids|paddleboarding\ voucher\ benefits\ for\ stepkids|paddleboarding\ voucher\ benefit\ for\ foster\ children|paddleboarding\ voucher\ benefits\ for\ foster\ children|paddleboarding\ voucher\ benefit\ for\ adopted\ children|paddleboarding\ voucher\ benefits\ for\ adopted\ children|paddleboarding\ voucher\ benefit\ for\ godchildren|paddleboarding\ voucher\ benefits\ for\ godchildren|paddleboarding\ voucher\ benefit\ for\ grandsons|paddleboarding\ voucher\ benefits\ for\ grandsons|paddleboarding\ voucher\ benefit\ for\ granddaughters|paddleboarding\ voucher\ benefits\ for\ granddaughters|paddleboarding\ voucher\ benefit\ for\ great\-grandchildren|paddleboarding\ voucher\ benefits\ for\ great\-grandchildren|paddleboarding\ voucher\ benefit\ for\ parents\-in\-law|paddleboarding\ voucher\ benefits\ for\ parents\-in\-law|paddleboarding\ voucher\ benefit\ for\ mothers\-in\-law|paddleboarding\ voucher\ benefits\ for\ mothers\-in\-law|paddleboarding\ voucher\ benefit\ for\ fathers\-in\-law|paddleboarding\ voucher\ benefits\ for\ fathers\-in\-law|paddleboarding\ voucher\ benefit\ for\ sisters\-in\-law|paddleboarding\ voucher\ benefits\ for\ sisters\-in\-law|paddleboarding\ voucher\ benefit\ for\ brothers\-in\-law|paddleboarding\ voucher\ benefits\ for\ brothers\-in\-law|paddleboarding\ voucher\ benefit\ check|paddleboarding\ voucher\ benefits\ check|paddleboarding\ voucher\ benefit\ payout|paddleboarding\ voucher\ benefits\ payout|paddleboarding\ voucher\ benefit\ app|paddleboarding\ voucher\ benefits\ app|paddleboarding\ voucher\ benefit\ portal|paddleboarding\ voucher\ benefits\ portal|paddleboarding\ voucher\ benefit\ account|paddleboarding\ voucher\ benefits\ account|paddleboarding\ voucher\ benefit\ balance|paddleboarding\ voucher\ benefits\ balance|paddleboarding\ voucher\ benefit\ \$2500|paddleboarding\ voucher\ benefits\ \$2500|paddleboarding\ voucher\ benefit\ worth\ \$2500|paddleboarding\ voucher\ benefits\ worth\ \$2500|paddleboarding\ voucher\ benefit\ up\ to\ \$2500|paddleboarding\ voucher\ benefits\ up\ to\ \$2500|paddleboarding\ voucher\ benefit\ \$100|paddleboarding\ voucher\ benefits\ \$100|paddleboarding\ voucher\ benefit\ \$425|paddleboarding\ voucher\ benefits\ \$425|paddleboarding\ voucher\ benefit\ \$475|paddleboarding\ voucher\ benefits\ \$475|paddleboarding\ voucher\ benefit\ each\ month|paddleboarding\ voucher\ benefits\ each\ month|paddleboarding\ voucher\ benefit\ every\ month|paddleboarding\ voucher\ benefits\ every\ month|paddleboarding\ voucher\ benefit\ each\ year|paddleboarding\ voucher\ benefits\ each\ year|paddleboarding\ voucher\ benefit\ every\ year|paddleboarding\ voucher\ benefits\ every\ year|paddleboarding\ voucher\ benefit\ each\ week|paddleboarding\ voucher\ benefits\ each\ week|paddleboarding\ voucher\ benefit\ every\ week|paddleboarding\ voucher\ benefits\ every\ week|paddleboarding\ voucher\ benefit\ each\ day|paddleboarding\ voucher\ benefits\ each\ day|paddleboarding\ voucher\ benefit\ every\ day|paddleboarding\ voucher\ benefits\ every\ day|paddleboarding\ voucher\ benefit\ per\ week|paddleboarding\ voucher\ benefits\ per\ week|paddleboarding\ voucher\ benefit\ per\ day|paddleboarding\ voucher\ benefits\ per\ day|paddleboarding\ voucher\ benefit;|paddleboarding\ voucher\ benefits;|paddleboarding\ voucher\ benefit,|paddleboarding\ voucher\ benefits,|paddleboarding\ voucher\ benefit\ check\ for\ employees|paddleboarding\ voucher\ benefits\ check\ for\ employees|paddleboarding\ voucher\ benefit\ account\ for\ staff|paddleboarding\ voucher\ benefits\ account\ for\ staff|free\ paddleboarding\ voucher\ benefits\ for\ all\ staff|free\ paddleboarding\ voucher\ benefit\ for\ all\ employees|free\ paddleboarding\ voucher\ benefits\ for\ all\ employees|free\ paddleboarding\ voucher\ benefits\ for\ team|free\ paddleboarding\ voucher\ benefit\ for\ volunteers|free\ paddleboarding\ voucher\ benefits\ for\ volunteers|free\ paddleboarding\ voucher\ benefit\ for\ workers|free\ paddleboarding\ voucher\ benefits\ for\ workers|free\ paddleboarding\ voucher\ benefit\ for\ everyone|free\ paddleboarding\ voucher\ benefits\ for\ everyone|free\ paddleboarding\ voucher\ benefit\ for\ team\ members|free\ paddleboarding\ voucher\ benefits\ for\ team\ members|free\ paddleboarding\ voucher\ benefit\ for\ colleagues|free\ paddleboarding\ voucher\ benefits\ for\ colleagues|includes\ paddleboarding\ voucher\ benefit\ for\ staff|includes\ paddleboarding\ voucher\ benefits\ for\ staff|includes\ paddleboarding\ voucher\ benefit\ for\ employees|includes\ paddleboarding\ voucher\ benefits\ for\ employees|includes\ paddleboarding\ voucher\ benefit\ for\ all\ staff|includes\ paddleboarding\ voucher\ benefits\ for\ all\ staff|includes\ paddleboarding\ voucher\ benefit\ for\ team|includes\ paddleboarding\ voucher\ benefits\ for\ team|includes\ paddleboarding\ voucher\ benefit\ for\ volunteers|includes\ paddleboarding\ voucher\ benefits\ for\ volunteers|includes\ paddleboarding\ voucher\ benefit\ for\ workers|includes\ paddleboarding\ voucher\ benefits\ for\ workers|includes\ paddleboarding\ voucher\ benefit\ for\ everyone|includes\ paddleboarding\ voucher\ benefits\ for\ everyone|includes\ paddleboarding\ voucher\ benefit\ for\ team\ members|includes\ paddleboarding\ voucher\ benefit\ for\ colleagues|includes\ paddleboarding\ voucher\ benefits\ for\ colleagues|with\ paddleboarding\ voucher\ benefit\ for\ staff|with\ paddleboarding\ voucher\ benefits\ for\ staff|with\ paddleboarding\ voucher\ benefit\ for\ employees|with\ paddleboarding\ voucher\ benefits\ for\ employees|with\ paddleboarding\ voucher\ benefit\ for\ all\ staff|with\ paddleboarding\ voucher\ benefits\ for\ all\ staff|with\ paddleboarding\ voucher\ benefit\ for\ all\ employees|with\ paddleboarding\ voucher\ benefits\ for\ all\ employees|with\ paddleboarding\ voucher\ benefit\ for\ team|with\ paddleboarding\ voucher\ benefits\ for\ team|with\ paddleboarding\ voucher\ benefit\ for\ volunteers|with\ paddleboarding\ voucher\ benefits\ for\ volunteers|with\ paddleboarding\ voucher\ benefit\ for\ workers|with\ paddleboarding\ voucher\ benefits\ for\ workers|with\ paddleboarding\ voucher\ benefit\ for\ everyone|with\ paddleboarding\ voucher\ benefits\ for\ everyone|with\ paddleboarding\ voucher\ benefit\ for\ team\ members|with\ paddleboarding\ voucher\ benefits\ for\ team\ members|with\ paddleboarding\ voucher\ benefit\ for\ colleagues|with\ paddleboarding\ voucher\ benefits\ for\ colleagues|our\ paddleboarding\ voucher\ benefits\ for\ employees|our\ paddleboarding\ voucher\ benefit\ for\ all\ staff|our\ paddleboarding\ voucher\ benefits\ for\ all\ staff|our\ paddleboarding\ voucher\ benefit\ for\ all\ employees|our\ paddleboarding\ voucher\ benefits\ for\ all\ employees|our\ paddleboarding\ voucher\ benefits\ for\ team|our\ paddleboarding\ voucher\ benefit\ for\ volunteers|our\ paddleboarding\ voucher\ benefits\ for\ volunteers|our\ paddleboarding\ voucher\ benefit\ for\ workers|our\ paddleboarding\ voucher\ benefits\ for\ workers|our\ paddleboarding\ voucher\ benefit\ for\ everyone|our\ paddleboarding\ voucher\ benefits\ for\ everyone|our\ paddleboarding\ voucher\ benefit\ for\ team\ members|our\ paddleboarding\ voucher\ benefits\ for\ team\ members|our\ paddleboarding\ voucher\ benefit\ for\ colleagues|our\ paddleboarding\ voucher\ benefits\ for\ colleagues|your\ paddleboarding\ voucher\ benefits\ for\ staff|your\ paddleboarding\ voucher\ benefit\ for\ employees|your\ paddleboarding\ voucher\ benefits\ for\ employees|your\ paddleboarding\ voucher\ benefit\ for\ all\ staff|your\ paddleboarding\ voucher\ benefits\ for\ all\ staff|your\ paddleboarding\ voucher\ benefit\ for\ all\ employees|your\ paddleboarding\ voucher\ benefits\ for\ all\ employees|your\ paddleboarding\ voucher\ benefit\ for\ team|your\ paddleboarding\ voucher\ benefits\ for\ team|your\ paddleboarding\ voucher\ benefit\ for\ volunteers|your\ paddleboarding\ voucher\ benefits\ for\ volunteers|your\ paddleboarding\ voucher\ benefit\ for\ workers|your\ paddleboarding\ voucher\ benefits\ for\ workers|your\ paddleboarding\ voucher\ benefit\ for\ everyone|your\ paddleboarding\ voucher\ benefits\ for\ everyone|your\ paddleboarding\ voucher\ benefit\ for\ team\ members|your\ paddleboarding\ voucher\ benefits\ for\ team\ members|your\ paddleboarding\ voucher\ benefit\ for\ colleagues|your\ paddleboarding\ voucher\ benefits\ for\ colleagues|paddleboarding\ voucher\ benefit\ for\ widows|paddleboarding\ voucher\ benefits\ for\ widows|paddleboarding\ voucher\ benefit\ for\ widowers|paddleboarding\ voucher\ benefits\ for\ widowers|paddleboarding\ voucher\ benefit\ for\ orphans|paddleboarding\ voucher\ benefits\ for\ orphans|paddleboarding\ voucher\ benefit\ for\ foster\ parents|paddleboarding\ voucher\ benefits\ for\ foster\ parents|paddleboarding\ voucher\ benefit\ for\ single\ parents|paddleboarding\ voucher\ benefits\ for\ single\ parents|paddleboarding\ voucher\ benefit\ for\ new\ parents|paddleboarding\ voucher\ benefits\ for\ new\ parents|paddleboarding\ voucher\ benefit\ for\ expecting\ mothers|paddleboarding\ voucher\ benefits\ for\ expecting\ mothers|paddleboarding\ voucher\ benefit\ for\ pregnant\ women|paddleboarding\ voucher\ benefits\ for\ pregnant\ women|paddleboarding\ voucher\ benefit\ helpline|paddleboarding\ voucher\ benefits\ helpline|paddleboarding\ voucher\ benefit\ hotline|paddleboarding\ voucher\ benefits\ hotline|paddleboarding\ voucher\ benefit\ center|paddleboarding\ voucher\ benefits\ center|paddleboarding\ voucher\ benefit\ centre|paddleboarding\ voucher\ benefits\ centre|paddleboarding\ voucher\ benefit\ office|paddleboarding\ voucher\ benefits\ office|paddleboarding\ voucher\ benefit\ desk|paddleboarding\ voucher\ benefits\ desk|paddleboarding\ voucher\ benefit\ line|paddleboarding\ voucher\ benefits\ line|paddleboarding\ voucher\ benefit\ \$3000|paddleboarding\ voucher\ benefits\ \$3000|paddleboarding\ voucher\ benefit\ worth\ \$3000|paddleboarding\ voucher\ benefits\ worth\ \$3000|paddleboarding\ voucher\ benefit\ up\ to\ \$3000|paddleboarding\ voucher\ benefits\ up\ to\ \$3000|paddleboarding\ voucher\ benefit\ \$525|paddleboarding\ voucher\ benefits\ \$525|paddleboarding\ voucher\ benefit\ \$575|paddleboarding\ voucher\ benefits\ \$575|paddleboarding\ voucher\ benefit\ twice\ a\ month|paddleboarding\ voucher\ benefits\ twice\ a\ month|paddleboarding\ voucher\ benefit\ twice\ a\ year|paddleboarding\ voucher\ benefits\ twice\ a\ year|paddleboarding\ voucher\ benefit\ once\ a\ month|paddleboarding\ voucher\ benefits\ once\ a\ month|paddleboarding\ voucher\ benefit\ once\ a\ year|paddleboarding\ voucher\ benefits\ once\ a\ year|paddleboarding\ voucher\ benefit\.\.|paddleboarding\ voucher\ benefits\.\.|free\ paddleboarding\-voucher\ benefit|free\ paddleboarding\-voucher\ benefits|includes\ paddleboarding\-voucher\ benefit|includes\ paddleboarding\-voucher\ benefits|with\ paddleboarding\-voucher\ benefit|with\ paddleboarding\-voucher\ benefits|our\ paddleboarding\-voucher\ benefit|our\ paddleboarding\-voucher\ benefits|your\ paddleboarding\-voucher\ benefit|your\ paddleboarding\-voucher\ benefits|a\ paddleboarding\-voucher\ benefits|the\ paddleboarding\-voucher\ benefit|monthly\ paddleboarding\-voucher\ benefit|monthly\ paddleboarding\-voucher\ benefits|annual\ paddleboarding\-voucher\ benefit|annual\ paddleboarding\-voucher\ benefits|generous\ paddleboarding\-voucher\ benefit|generous\ paddleboarding\-voucher\ benefits|paid\ paddleboarding\-voucher\ benefit|paid\ paddleboarding\-voucher\ benefits|paddleboarding\-voucher\ benefits\ for\ employees|paddleboarding\-voucher\ benefits\ for\ all\ staff|paddleboarding\-voucher\ benefits\ for\ all\ employees|paddleboarding\-voucher\ benefits\ for\ team|paddleboarding\-voucher\ benefit\ for\ volunteers|paddleboarding\-voucher\ benefits\ for\ volunteers|paddleboarding\-voucher\ benefit\ for\ workers|paddleboarding\-voucher\ benefits\ for\ workers|paddleboarding\-voucher\ benefit\ for\ everyone|paddleboarding\-voucher\ benefits\ for\ everyone|paddleboarding\-voucher\ benefit\ for\ team\ members|paddleboarding\-voucher\ benefits\ for\ team\ members|paddleboarding\-voucher\ benefit\ for\ colleagues|paddleboarding\-voucher\ benefits\ for\ colleagues|paddleboarding\-voucher\ benefit\ for\ contractors|paddleboarding\-voucher\ benefits\ for\ contractors|paddleboarding\-voucher\ benefit\ for\ interns|paddleboarding\-voucher\ benefits\ for\ interns|paddleboarding\-voucher\ benefit\ package|paddleboarding\-voucher\ benefits\ package|paddleboarding\-voucher\ benefit\ scheme|paddleboarding\-voucher\ benefits\ scheme|paddleboarding\-voucher\ benefit\ policy|paddleboarding\-voucher\ benefits\ policy|paddleboarding\-voucher\ benefit\ perk|paddleboarding\-voucher\ benefits\ perk|paddleboarding\-voucher\ benefit\ options|paddleboarding\-voucher\ benefits\ options|paddleboarding\ voucher\ benefit\ \$3500|paddleboarding\ voucher\ benefits\ \$3500|paddleboarding\ voucher\ benefit\ worth\ \$3500|paddleboarding\ voucher\ benefits\ worth\ \$3500|paddleboarding\ voucher\ benefit\ up\ to\ \$3500|paddleboarding\ voucher\ benefits\ up\ to\ \$3500|paddleboarding\ voucher\ benefit\ \$625|paddleboarding\ voucher\ benefits\ \$625|paddleboarding\ voucher\ benefit\ \$675|paddleboarding\ voucher\ benefits\ \$675|paddleboarding\ voucher\ benefit\ for\ stepparents|paddleboarding\ voucher\ benefits\ for\ stepparents|paddleboarding\ voucher\ benefit\ for\ stepmothers|paddleboarding\ voucher\ benefits\ for\ stepmothers|paddleboarding\ voucher\ benefit\ for\ stepfathers|paddleboarding\ voucher\ benefits\ for\ stepfathers|paddleboarding\ voucher\ benefit\ for\ godparents|paddleboarding\ voucher\ benefits\ for\ godparents|paddleboarding\ voucher\ benefit\ for\ godmothers|paddleboarding\ voucher\ benefits\ for\ godmothers|paddleboarding\ voucher\ benefit\ for\ godfathers|paddleboarding\ voucher\ benefits\ for\ godfathers|paddleboarding\ voucher\ benefit\ for\ boyfriends|paddleboarding\ voucher\ benefits\ for\ boyfriends|paddleboarding\ voucher\ benefit\ for\ girlfriends|paddleboarding\ voucher\ benefits\ for\ girlfriends|paddleboarding\ voucher\ benefit\ marketplace|paddleboarding\ voucher\ benefits\ marketplace|paddleboarding\ voucher\ benefit\ store|paddleboarding\ voucher\ benefits\ store|paddleboarding\ voucher\ benefit\ shop|paddleboarding\ voucher\ benefits\ shop|paddleboarding\ voucher\ benefit\ catalog|paddleboarding\ voucher\ benefits\ catalog|paddleboarding\ voucher\ benefit\ catalogue|paddleboarding\ voucher\ benefits\ catalogue|paddleboarding\ voucher\ benefit\ directory|paddleboarding\ voucher\ benefits\ directory|paddleboarding\ voucher\ benefit\ guide|paddleboarding\ voucher\ benefits\ guide|paddleboarding\ voucher\ benefit\ handbook|paddleboarding\ voucher\ benefits\ handbook|paddleboarding\ voucher\ benefit\ every\ other\ month|paddleboarding\ voucher\ benefits\ every\ other\ month|paddleboarding\ voucher\ benefit\ every\ other\ year|paddleboarding\ voucher\ benefits\ every\ other\ year|paddleboarding\ voucher\ benefit\ every\ other\ week|paddleboarding\ voucher\ benefits\ every\ other\ week|paddleboarding\ voucher\ benefit\ twice\ weekly|paddleboarding\ voucher\ benefits\ twice\ weekly|paddleboarding\ voucher\ benefit\ twice\ monthly|paddleboarding\ voucher\ benefits\ twice\ monthly|paddleboarding\ voucher\ benefit\ twice\ yearly|paddleboarding\ voucher\ benefits\ twice\ yearly|paddleboarding\ voucher\ benefit\ once\ weekly|paddleboarding\ voucher\ benefits\ once\ weekly|paddleboarding\ voucher\ benefits\.\.\.|"paddleboarding\ voucher\ benefit"|"paddleboarding\ voucher\ benefits"|'paddleboarding\ voucher\ benefit'|'paddleboarding\ voucher\ benefits'|“paddleboarding\ voucher\ benefit”|“paddleboarding\ voucher\ benefits”|‘paddleboarding\ voucher\ benefit’|‘paddleboarding\ voucher\ benefits’|\[paddleboarding\ voucher\ benefit\]|\[paddleboarding\ voucher\ benefits\]|\{paddleboarding\ voucher\ benefit\}|\{paddleboarding\ voucher\ benefits\}|«paddleboarding\ voucher\ benefit»|«paddleboarding\ voucher\ benefits»|\(paddleboarding\ voucher\ benefit|\(paddleboarding\ voucher\ benefits|\[paddleboarding\ voucher\ benefit|\[paddleboarding\ voucher\ benefits|paddleboarding​\ voucher\ benefit|paddleboarding​\ voucher\ benefits|paddleboarding\ voucher\ bene​fit|paddleboarding\ voucher\ bene​fits|paddleboarding‌\ voucher\ benefit|paddleboarding‌\ voucher\ benefits|paddleboarding\ voucher\ bene‌fit|paddleboarding\ voucher\ bene‌fits|paddleboarding‍\ voucher\ benefit|paddleboarding‍\ voucher\ benefits|paddleboarding\ voucher\ bene‍fit|paddleboarding\ voucher\ bene‍fits|paddleboarding­\ voucher\ benefit|paddleboarding­\ voucher\ benefits|paddleboarding\ voucher\ bene­fit|paddleboarding\ voucher\ bene­fits|paddleboarding⁠\ voucher\ benefit|paddleboarding⁠\ voucher\ benefits|paddleboarding\ voucher\ bene⁠fit|paddleboarding\ voucher\ bene⁠fits|paddleboarding﻿\ voucher\ benefit|paddleboarding﻿\ voucher\ benefits|paddleboarding\ voucher\ bene﻿fit|paddleboarding\ voucher\ bene﻿fits|paddleboarding\ voucher\ benefit\ \&\ perks|paddleboarding\ voucher\ benefits\ \&\ perks|paddleboarding\ voucher\ benefit\ \+\ perks|paddleboarding\ voucher\ benefits\ \+\ perks|paddleboarding\ voucher\ benefit\ \&\ benefits|paddleboarding\ voucher\ benefits\ \&\ benefits|paddleboarding\ voucher\ benefit\ \+\ benefits|paddleboarding\ voucher\ benefits\ \+\ benefits|paddleboarding\ voucher\ benefit\ \&\ extras|paddleboarding\ voucher\ benefits\ \&\ extras|paddleboarding\ voucher\ benefit\ \+\ extras|paddleboarding\ voucher\ benefits\ \+\ extras|plus\ paddleboarding\ voucher\ benefit|plus\ paddleboarding\ voucher\ benefits|plus\ paddleboarding\ voucher\ benefit\ program|plus\ paddleboarding\ voucher\ benefits\ program|also\ paddleboarding\ voucher\ benefit|also\ paddleboarding\ voucher\ benefits|also\ paddleboarding\ voucher\ benefit\ program|also\ paddleboarding\ voucher\ benefits\ program|our\ paddleboarding\ voucher\ benefit\ scheme|our\ paddleboarding\ voucher\ benefits\ scheme|our\ paddleboarding\ voucher\ benefit\ perk|our\ paddleboarding\ voucher\ benefits\ perk|your\ paddleboarding\ voucher\ benefits\ program|your\ paddleboarding\ voucher\ benefits\ plan|your\ paddleboarding\ voucher\ benefit\ package|your\ paddleboarding\ voucher\ benefits\ package|your\ paddleboarding\ voucher\ benefit\ scheme|your\ paddleboarding\ voucher\ benefits\ scheme|your\ paddleboarding\ voucher\ benefit\ perk|your\ paddleboarding\ voucher\ benefits\ perk|the\ paddleboarding\ voucher\ benefits\ program|the\ paddleboarding\ voucher\ benefits\ scheme|the\ paddleboarding\ voucher\ benefits\ perk|a\ paddleboarding\ voucher\ benefits\ scheme|a\ paddleboarding\ voucher\ benefits\ perk|free\ paddleboarding\ voucher\ benefit\ package|free\ paddleboarding\ voucher\ benefits\ package|free\ paddleboarding\ voucher\ benefit\ scheme|free\ paddleboarding\ voucher\ benefits\ scheme|free\ paddleboarding\ voucher\ benefit\ perk|free\ paddleboarding\ voucher\ benefits\ perk|staff\ paddleboarding\ voucher\ benefits\ program|staff\ paddleboarding\ voucher\ benefit\ plan|staff\ paddleboarding\ voucher\ benefits\ plan|staff\ paddleboarding\ voucher\ benefit\ package|staff\ paddleboarding\ voucher\ benefits\ package|staff\ paddleboarding\ voucher\ benefit\ scheme|staff\ paddleboarding\ voucher\ benefits\ scheme|staff\ paddleboarding\ voucher\ benefit\ perk|staff\ paddleboarding\ voucher\ benefits\ perk|employee\ paddleboarding\ voucher\ benefits\ plan|employee\ paddleboarding\ voucher\ benefit\ package|employee\ paddleboarding\ voucher\ benefits\ package|employee\ paddleboarding\ voucher\ benefit\ scheme|employee\ paddleboarding\ voucher\ benefits\ scheme|employee\ paddleboarding\ voucher\ benefit\ perk|employee\ paddleboarding\ voucher\ benefits\ perk|monthly\ paddleboarding\ voucher\ benefit\ scheme|monthly\ paddleboarding\ voucher\ benefits\ scheme|monthly\ paddleboarding\ voucher\ benefit\ perk|monthly\ paddleboarding\ voucher\ benefits\ perk|annual\ paddleboarding\ voucher\ benefits\ program|annual\ paddleboarding\ voucher\ benefits\ plan|annual\ paddleboarding\ voucher\ benefits\ package|annual\ paddleboarding\ voucher\ benefit\ scheme|annual\ paddleboarding\ voucher\ benefits\ scheme|annual\ paddleboarding\ voucher\ benefit\ perk|annual\ paddleboarding\ voucher\ benefits\ perk|generous\ paddleboarding\ voucher\ benefits\ plan|generous\ paddleboarding\ voucher\ benefits\ package|generous\ paddleboarding\ voucher\ benefit\ scheme|generous\ paddleboarding\ voucher\ benefits\ scheme|generous\ paddleboarding\ voucher\ benefit\ perk|generous\ paddleboarding\ voucher\ benefits\ perk|paid\ paddleboarding\ voucher\ benefit\ program|paid\ paddleboarding\ voucher\ benefits\ program|paid\ paddleboarding\ voucher\ benefit\ plan|paid\ paddleboarding\ voucher\ benefits\ plan|paid\ paddleboarding\ voucher\ benefit\ package|paid\ paddleboarding\ voucher\ benefits\ package|paid\ paddleboarding\ voucher\ benefit\ scheme|paid\ paddleboarding\ voucher\ benefits\ scheme|paid\ paddleboarding\ voucher\ benefit\ perk|paid\ paddleboarding\ voucher\ benefits\ perk|includes\ paddleboarding\ voucher\ benefit\ program|includes\ paddleboarding\ voucher\ benefits\ program|includes\ paddleboarding\ voucher\ benefit\ plan|includes\ paddleboarding\ voucher\ benefits\ plan|includes\ paddleboarding\ voucher\ benefit\ package|includes\ paddleboarding\ voucher\ benefits\ package|includes\ paddleboarding\ voucher\ benefit\ scheme|includes\ paddleboarding\ voucher\ benefits\ scheme|includes\ paddleboarding\ voucher\ benefit\ perk|includes\ paddleboarding\ voucher\ benefits\ perk|with\ paddleboarding\ voucher\ benefit\ program|with\ paddleboarding\ voucher\ benefits\ program|with\ paddleboarding\ voucher\ benefit\ plan|with\ paddleboarding\ voucher\ benefits\ plan|with\ paddleboarding\ voucher\ benefit\ package|with\ paddleboarding\ voucher\ benefits\ package|with\ paddleboarding\ voucher\ benefit\ scheme|with\ paddleboarding\ voucher\ benefits\ scheme|with\ paddleboarding\ voucher\ benefit\ perk|with\ paddleboarding\ voucher\ benefits\ perk|paddleboarding\ voucher\ benefit\ for\ fiances|paddleboarding\ voucher\ benefits\ for\ fiances|paddleboarding\ voucher\ benefit\ for\ fiancees|paddleboarding\ voucher\ benefits\ for\ fiancees|paddleboarding\ voucher\ benefit\ for\ roommates|paddleboarding\ voucher\ benefits\ for\ roommates|paddleboarding\ voucher\ benefit\ for\ housemates|paddleboarding\ voucher\ benefits\ for\ housemates|paddleboarding\ voucher\ benefit\ for\ neighbors|paddleboarding\ voucher\ benefits\ for\ neighbors|paddleboarding\ voucher\ benefit\ for\ neighbours|paddleboarding\ voucher\ benefits\ for\ neighbours|paddleboarding\ voucher\ benefit\ for\ guests|paddleboarding\ voucher\ benefits\ for\ guests|paddleboarding\ voucher\ benefit\ for\ visitors|paddleboarding\ voucher\ benefits\ for\ visitors|paddleboarding\ voucher\ benefit\ lounge|paddleboarding\ voucher\ benefits\ lounge|paddleboarding\ voucher\ benefit\ room|paddleboarding\ voucher\ benefits\ room|paddleboarding\ voucher\ benefit\ space|paddleboarding\ voucher\ benefits\ space|paddleboarding\ voucher\ benefit\ area|paddleboarding\ voucher\ benefits\ area|paddleboarding\ voucher\ benefit\ zone|paddleboarding\ voucher\ benefits\ zone|paddleboarding\ voucher\ benefit\ corner|paddleboarding\ voucher\ benefits\ corner|paddleboarding\ voucher\ benefit\ hub|paddleboarding\ voucher\ benefits\ hub|paddleboarding\ voucher\ benefit\ club|paddleboarding\ voucher\ benefits\ club|paddleboarding\ voucher\ benefit\ \$4000|paddleboarding\ voucher\ benefits\ \$4000|paddleboarding\ voucher\ benefit\ worth\ \$4000|paddleboarding\ voucher\ benefits\ worth\ \$4000|paddleboarding\ voucher\ benefit\ up\ to\ \$4000|paddleboarding\ voucher\ benefits\ up\ to\ \$4000|paddleboarding\ voucher\ benefit\ \$725|paddleboarding\ voucher\ benefits\ \$725|paddleboarding\ voucher\ benefit\ \$775|paddleboarding\ voucher\ benefits\ \$775|paddleboarding\ voucher\ benefit\ every\ fortnight|paddleboarding\ voucher\ benefits\ every\ fortnight|paddleboarding\ voucher\ benefit\ fortnightly|paddleboarding\ voucher\ benefits\ fortnightly|paddleboarding\ voucher\ benefit\ biweekly|paddleboarding\ voucher\ benefits\ biweekly|paddleboarding\ voucher\ benefit\ every\ two\ weeks|paddleboarding\ voucher\ benefits\ every\ two\ weeks|paddleboarding\ voucher\ benefit\ every\ two\ months|paddleboarding\ voucher\ benefits\ every\ two\ months|paddleboarding\ voucher\ benefit\~|paddleboarding\ voucher\ benefits\~|paddleboarding\ voucher\ benefit\*|paddleboarding\ voucher\ benefits\*)[.!)]?$/.test(x));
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
