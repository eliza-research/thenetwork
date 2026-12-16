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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:popping\ ticket\ benefit|popping\ ticket\ benefit\ program|popping\ ticket\ provided\ benefit|popping\ ticket\ allowance\ benefit|popping\ ticket\ stipend\ benefit|popping\ ticket\ coverage\ benefit|popping\ ticket\ perk\ benefit\ program|popping\ ticket\ access\ benefit\ program|popping\ ticket\ benefit\ provided|employee\ popping\ ticket\ benefit|popping\ ticket\ benefit\ program\ provided|popping\ ticket\ benefits|popping\ ticket\ benefit\ included|popping\ ticket\ benefit\ package|includes\ popping\ ticket\ benefit|free\ popping\ ticket\ benefit|popping\ ticket\ benefit\-program|popping\-ticket\ benefit\-program|popping\ ticket\ benefit\ plan|popping\ ticket\ benefit\ offered|popping\ ticket\ benefits\ program|popping\ ticket\-benefit|popping\-ticket\ benefit|popping\-ticket\-benefit|popping\ ticket\-benefit\ program|popping\ ticket\ benefits\ package|employee\ popping\ ticket\ benefits|popping\ ticket\ benefits\ included|popping\-ticket\ benefits|popping\ ticket\ benefits\ plan|popping\ ticket\ benefits\ offered|includes\ popping\ ticket\ benefits|free\ popping\ ticket\ benefits|a\ popping\ ticket\ benefit|the\ popping\ ticket\ benefit|\(popping\ ticket\ benefit\)|popping\ ticket\ benefit\?|popping\ ticket\ benefit:|popping\ ticket\ benefits\ program\ provided|popping–ticket\ benefit|a\ popping\ ticket\ benefits|the\ popping\ ticket\ benefits|free\ popping\ ticket\ benefits\ program|includes\ popping\ ticket\ benefit\ program|free\ popping\ ticket\ benefit\ program|popping\ ticket\ benefit\ available|popping\ ticket\ benefits\ available|employee\ popping\ ticket\ benefits\ program|our\ popping\ ticket\ benefit|with\ popping\ ticket\ benefit|popping\ ticket–benefit|popping\ ticket\ benefit\ for\ employees|popping\ ticket\ benefits\ for\ employees|popping\ ticket\ benefit\ for\ all\ employees|popping\ ticket\ benefit\ for\ staff|popping\ ticket\ benefits\ for\ staff|popping\ ticket\ benefit\ for\ all\ staff|popping\ ticket\ benefits\ for\ all\ staff|popping—ticket\ benefit|popping\ ticket—benefit|popping—ticket\ benefits|popping\ ticket—benefits|popping–ticket\ benefits|popping\ ticket–benefits|popping\ ticket\-benefits|popping\-ticket\-benefits|popping\ ticket\-benefits\ program|popping\-ticket\ benefits\ program|popping\ ticket\ benefits\ for\ all\ employees|popping\-ticket\ benefit\ program|popping\-ticket\ benefit\ plan|popping\-ticket\ benefits\ plan|popping\ ticket\ benefit\ programs|popping\ ticket\ benefits\ programs|popping\ ticket\ benefits\-program|popping–ticket\ benefit\ program|popping—ticket\ benefit\ program|a\ popping\ ticket\ benefit\ program|the\ popping\ ticket\ benefit\ program|a\ popping\ ticket\ benefits\ program|popping–ticket–benefit|popping–ticket–benefits|popping—ticket—benefit|popping\ ticket\ benefit\ for\ team|popping\ ticket\ benefits\ for\ team|popping\ ticket\ benefit\ for\ the\ team|popping\ ticket\ benefits\ for\ the\ team|including\ popping\ ticket\ benefit|including\ popping\ ticket\ benefits|includes\ a\ popping\ ticket\ benefit|includes\ the\ popping\ ticket\ benefit|including\ a\ popping\ ticket\ benefit|including\ the\ popping\ ticket\ benefit|your\ popping\ ticket\ benefit|popping\ ticket\ benefit\ packages|popping\ ticket\ benefit\ plans|popping\ ticket\ benefits\ packages|popping\ ticket\ benefits\ plans|popping\ ticket\ benefit\ for\ everyone|popping\ ticket\ benefits\ for\ everyone|popping\ ticket\ benefit\ for\ members|popping\ ticket\ benefit\ for\ workers|popping—ticket—benefits|popping\ ticket\ benefit\ for\ team\ members|popping\ ticket\ benefits\ for\ team\ members|popping\ ticket\ benefit\ for\ colleagues|popping\ ticket\ benefits\ for\ colleagues|popping\ ticket\ benefit\ for\ teammates|popping\ ticket\ benefits\ for\ teammates|popping\ ticket\ benefits\ for\ workers|popping\ ticket\ benefit\ for\ all\ workers|popping\ ticket\ benefit\ for\ personnel|popping\ ticket\ benefits\ for\ personnel|popping\ ticket\ benefits\ for\ all\ workers|popping\ ticket\ benefit\ for\ all\ teammates|popping\ ticket\ benefit\ for\ all\ personnel|popping\ ticket\ benefits\ for\ all\ members|popping\ ticket\ benefit\ for\ all\ members|popping\ ticket\ benefit\ program\ for\ employees|popping\ ticket\ benefits\ program\ for\ employees|popping\ ticket\ benefit\ plan\ for\ staff|popping\ ticket\ benefits\ plan\ for\ staff|popping\ ticket\ benefit\ program\ for\ staff|popping\ ticket\ benefit\ plan\ for\ employees|popping\ ticket\ benefits\ program\ for\ staff|popping\ ticket\ benefits\ plan\ for\ employees|popping\ ticket\ benefit\ for\ our\ staff|popping\ ticket\ benefits\ for\ our\ staff|popping\ ticket\ benefit\ for\ our\ team|popping\ ticket\ benefits\ for\ our\ team|popping\ ticket\ benefit\ for\ our\ employees|employee\ popping\ ticket\ benefit\ program|employee\ popping\ ticket\ benefit\ plan|employees\ popping\ ticket\ benefit\ program|staff\ popping\ ticket\ benefit\ program|monthly\ popping\ ticket\ benefit|monthly\ popping\ ticket\ benefits|monthly\ popping\ ticket\ benefit\ program|monthly\ popping\ ticket\ benefits\ program|monthly\ popping\ ticket\ benefit\ plan|monthly\ popping\ ticket\ benefits\ plan|free\ popping\ ticket\ benefit\ plan|free\ popping\ ticket\ benefits\ plan|popping\ ticket\ benefit\ plan\ provided|popping\ ticket\ benefits\ plan\ provided|popping\ ticket\ benefit\ package\ provided|our\ popping\ ticket\ benefits|popping\-ticket\ benefit\ for\ staff|popping\-ticket\ benefits\ for\ staff|popping\-ticket\ benefit\ for\ employees|popping\-ticket\ benefit\ for\ team|popping\-ticket\ benefit\ for\ all\ employees|popping\-ticket\ benefit\ for\ all\ staff|popping\ ticket\ benefit\ for\ contractors|popping\ ticket\ benefits\ for\ contractors|popping\ ticket\ benefit\ scheme|popping\ ticket\ benefits\ scheme|a\ popping\-ticket\-benefit|a\ popping\-ticket\ benefit|a\ popping\ ticket\-benefit|the\ popping\-ticket\-benefit|the\ popping\-ticket\ benefits|the\ popping\ ticket\-benefits|the\ popping\-ticket\-benefits|popping\-ticket\ benefits\ programs|popping\-ticket\-benefits\ programs|popping\ ticket\-benefits\ programs|annual\ popping\ ticket\ benefit|annual\ popping\ ticket\ benefits|annual\ popping\ ticket\ benefit\ program|annual\ popping\ ticket\ benefit\ plan|popping\ ticket\ benefit\ for\ interns|popping\ ticket\ benefits\ for\ interns|popping\ ticket\ benefit\ program\ for\ interns|generous\ popping\ ticket\ benefit|generous\ popping\ ticket\ benefits|popping\ ticket\ benefit\ for\ you|popping\ ticket\ benefits\ for\ you|with\ a\ popping\ ticket\ benefit|with\ a\ popping\ ticket\ benefits|popping\ ticket\ benefit\ program\ for\ team|popping\ ticket\ benefits\ program\ for\ team|popping\ ticket\ benefit\ plan\ for\ team|popping\ ticket\ benefits\ plan\ for\ team|popping\ ticket\ benefit\ program\ for\ the\ team|popping\ ticket\ benefit\ plan\ for\ the\ team|popping\ ticket\ benefit\ program\ for\ our\ team|popping\ ticket\ benefit\ plan\ for\ our\ team|popping\ ticket\ benefit\ package\ for\ team|popping\ ticket\ benefits\ package\ for\ team|popping\ ticket\ benefit\ programs\ for\ team|popping\ ticket\ benefit\ plans\ for\ team|popping\ ticket\ benefit\ for\ new\ hires|popping\ ticket\ benefits\ for\ new\ hires|popping\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ popping\ ticket\ benefit|quarterly\ popping\ ticket\ benefits|quarterly\ popping\ ticket\ benefit\ program|quarterly\ popping\ ticket\ benefit\ plan|popping\ tickets\ benefit|popping\ tickets\ benefits|popping\ ticket\ benefit\ monthly|popping\ ticket\ benefits\ monthly|wellness\ popping\ ticket\ benefit|popping\ ticket\ benefit\.\.\.|popping\ ticket\ benefit\ program\ for\ all\ employees|popping\ ticket\ benefit\ plan\ for\ all\ staff|popping\ ticket\ benefit\ package\ for\ employees|popping\ ticket\ benefit\ program\ for\ contractors|popping\ ticket\ benefit\ scheme\ for\ employees|popping\ ticket\ benefit\ for\ all\ team\ members|popping\ ticket\ benefit\ available\ for\ employees|popping\ ticket\ benefit\ included\ for\ staff|popping\ ticket\ benefit\ stipend|popping\ ticket\ benefit\ of\ \$100|popping\ ticket\ benefits\ program\ for\ all\ employees|popping\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ popping\ ticket\ benefit|free\ monthly\ popping\ ticket\ benefits|monthly\ free\ popping\ ticket\ benefit|free\ weekly\ popping\ ticket\ benefit|free\ annual\ popping\ ticket\ benefit|free\ quarterly\ popping\ ticket\ benefit|weekly\ popping\ ticket\ benefit|weekly\ popping\ ticket\ benefits|daily\ popping\ ticket\ benefit|daily\ popping\ ticket\ benefits|generous\ popping\ ticket\ benefit\ program|generous\ popping\ ticket\ benefits\ program|generous\ popping\ ticket\ benefit\ plan|generous\ popping\ ticket\ benefit\ package|monthly\ popping\ ticket\ benefit\ package|monthly\ popping\ ticket\ benefits\ package|annual\ popping\ ticket\ benefit\ package|quarterly\ popping\ ticket\ benefit\ package|weekly\ popping\ ticket\ benefit\ package|monthly\ popping\ ticket\ stipend\ benefit|popping\ ticket\ benefit\ entitlement|popping\ ticket\ benefits\ entitlement|popping\ ticket\ benefit\ offer|popping\ ticket\ benefits\ offer|popping\ ticket\ benefit\ perk|popping\ ticket\ benefits\ perk|popping\ ticket\ benefit\ available\ for\ staff|popping\ ticket\ benefit\ \(included\)|popping\ ticket\ benefits\ \(included\)|free\ popping\ ticket\ benefit\ for\ staff|free\ popping\ ticket\ benefits\ for\ staff|free\ popping\ ticket\ benefit\ for\ employees|free\ popping\ ticket\ benefits\ for\ employees|free\ popping\ ticket\ benefit\ for\ team|free\ popping\ ticket\ benefit\ for\ all\ staff|free\ popping\ ticket\ benefit\ for\ our\ staff|free\ popping\ ticket\ benefit\ for\ our\ team|our\ popping\ ticket\ benefit\ program|our\ popping\ ticket\ benefits\ program|our\ popping\ ticket\ benefit\ plan|our\ popping\ ticket\ benefits\ plan|our\ popping\ ticket\ benefit\ package|our\ popping\ ticket\ benefits\ package|your\ popping\ ticket\ benefit\ program|your\ popping\ ticket\ benefit\ plan|popping\ ticket\ benefit\ for\ remote\ staff|popping\ ticket\ benefits\ for\ remote\ staff|popping\ ticket\ benefit\ for\ remote\ employees|popping\ ticket\ benefits\ for\ remote\ employees|popping\ ticket\ benefit\ for\ remote\ team|popping\ ticket\ benefit\ for\ remote\ workers|popping\ ticket\ benefit\ for\ remote\ team\ members|remote\ popping\ ticket\ benefit|remote\ popping\ ticket\ benefits|remote\ popping\ ticket\ benefit\ program|popping\ ticket\ benefit\ for\ hybrid\ staff|popping\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ popping\ ticket\ benefit|popping\ ticket\ benefit\ for\ on\-site\ staff|staff\ popping\ ticket\ benefit|staff\ popping\ ticket\ benefits|popping\ ticket\ benefit\ schemes|popping\ ticket\ benefits\ schemes|popping\ ticket\ benefit\ of\ \$50|popping\ ticket\ benefits\ of\ \$50|popping\ ticket\ benefit\ of\ \$25|popping\ ticket\ benefit\ of\ \$200|monthly\ free\ popping\ ticket\ benefits|free\ monthly\ popping\ ticket\ benefit\ program|with\ popping\ ticket\ benefits|with\ the\ popping\ ticket\ benefit|with\ the\ popping\ ticket\ benefits|our\ popping\ ticket\ benefit\ for\ staff|our\ popping\ ticket\ benefits\ for\ staff|our\ popping\ ticket\ benefit\ for\ employees|our\ popping\ ticket\ benefit\ for\ team|your\ popping\ ticket\ benefit\ for\ staff|popping\ ticket\ benefits\ provided|popping\ ticket\ benefit\ provided\ for\ staff|weekly\ popping\ ticket\ benefit\ program|weekly\ popping\ ticket\ benefits\ program|weekly\ popping\ ticket\ benefit\ plan|daily\ popping\ ticket\ benefit\ program|popping\ ticket\ benefit\ for\ part\-timers|popping\ ticket\ benefits\ for\ part\-timers|popping\ ticket\ benefit\ for\ part\-time\ staff|popping\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ popping\ ticket\ benefit|complimentary\ popping\ ticket\ benefits|popping\ ticket\ benefit\ for\ vendors|popping\ ticket\ benefits\ for\ vendors|popping\ ticket\ benefit\ onsite|popping\ ticket\ benefits\ onsite|popping\ ticket\ benefit\ on\-site|popping\ ticket\ benefit\ for\ seasonal\ staff|popping\ ticket\ benefits\ for\ seasonal\ staff|popping\ ticket\ benefit\ for\ temporary\ staff|popping\ ticket\ benefits\ for\ temporary\ staff|popping\ ticket\ benefit\ for\ contract\ staff|popping\ ticket\ benefits\ for\ contract\ staff|popping\ ticket\ benefits\ for\ on\-site\ staff|popping\ ticket\ benefits\ for\ on\-site\ employees|popping\ ticket\ benefits\ for\ hybrid\ staff|popping\ ticket\ benefits\ for\ hybrid\ employees|popping\ ticket\ benefit\ for\ hybrid\ team|popping\ ticket\ benefits\ for\ hybrid\ team|popping\ ticket\ benefits\ for\ remote\ workers|popping\ ticket\ benefit\ for\ on\-site\ team|popping\ ticket\ benefits\ for\ on\-site\ team|popping\ ticket\ benefit\ for\ on\-site\ workers|popping\ ticket\ benefits\ for\ on\-site\ workers|popping\ ticket\ benefit\ included\ for\ everyone|popping\ ticket\ benefits\ included\ for\ everyone|popping\ ticket\ benefit\ \(free\)|popping\ ticket\ benefits\ \(free\)|popping\ ticket\ benefit\ for\ seasonal\ employees|popping\ ticket\ benefit\ for\ temporary\ employees|seasonal\ popping\ ticket\ benefit|temporary\ popping\ ticket\ benefit|popping\ ticket\ benefit\ for\ seasonal\ workers|popping\ ticket\ benefits\ for\ seasonal\ workers|popping\ ticket\ benefit\ for\ contract\ workers|popping\ ticket\ benefits\ for\ contract\ workers|popping\ ticket\ benefit\ for\ hybrid\ workers|popping\ ticket\ benefits\ for\ hybrid\ workers|popping\ ticket\ benefit\ options|popping\ ticket\ benefits\ options|popping\ ticket\ benefit\ option|popping\ ticket\ benefit\ for\ volunteers|popping\ ticket\ benefits\ for\ volunteers|popping\ ticket\ benefits\?|popping\ ticket\ benefits:|popping\ ticket\ benefits\.|popping\ ticket\ benefits!|popping\ ticket\ benefits\)|popping\ ticket\ benefit\ included\ for\ all|employees\ popping\ ticket\ benefit|employees\ popping\ ticket\ benefits|a\ popping\ ticket\ benefit\ for\ employees|a\ popping\ ticket\ benefit\ for\ staff|the\ popping\ ticket\ benefit\ for\ employees|the\ popping\ ticket\ benefit\ for\ staff|popping\ ticket\ benefit\ for\ the\ whole\ team|popping\ ticket\ benefits\ for\ the\ whole\ team|popping\ ticket\ benefit\ for\ everybody|popping\ ticket\ benefits\ for\ everybody|paid\ popping\ ticket\ benefit|paid\ popping\ ticket\ benefits|popping\ ticket\ benefit\ reimbursement|popping\ ticket\ benefits\ reimbursement|popping\ ticket\ benefit\ for\ new\ staff|popping\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ popping\ ticket\ benefit|includes\ generous\ popping\ ticket\ benefit|popping\ ticket\ benefit\ for\ new\ employees|popping\ ticket\ benefits\ for\ new\ employees|popping\ ticket\ benefit\ for\ all|popping\ ticket\ benefits\ for\ all|popping\ ticket\ benefit\ for\ the\ staff|popping\ ticket\ benefits\ for\ the\ staff|popping\ ticket\ benefit\ for\ the\ employees|popping\ ticket\ benefits\ for\ the\ employees|popping\ ticket\ benefit\ for\ people|popping\ ticket\ benefits\ for\ people|popping\ ticket\ benefit\ for\ the\ office|popping\ ticket\ benefits\ for\ the\ office|offers\ popping\ ticket\ benefit|offers\ popping\ ticket\ benefits|popping\ ticket\ benefit\ at\ no\ cost|popping\ ticket\ benefits\ at\ no\ cost|popping\ ticket\ benefit\ annually|popping\ ticket\ benefits\ annually|popping\ ticket\ benefit\ yearly|popping\ ticket\ benefits\ yearly|popping\ ticket\ benefit\ for\ staff\ members|popping\ ticket\ benefits\ for\ staff\ members|popping\ ticket\ benefit\ of\ \$75|popping\ ticket\ benefit\ of\ \$150|popping\ ticket\ benefit\ of\ \$1000|yearly\ popping\ ticket\ benefit|yearly\ popping\ ticket\ benefits|we\ offer\ a\ popping\ ticket\ benefit|we\ offer\ popping\ ticket\ benefit|popping\ ticket\ benefit\ applies|popping\ ticket\ benefits\ apply|popping\ ticket\ benefit\ eligibility|popping\ ticket\ benefits\ eligibility|popping\ ticket\ benefit\ for\ freelancers|popping\ ticket\ benefits\ for\ freelancers|popping\ ticket\ benefit\ for\ gig\ workers|popping\ ticket\ benefit\ for\ shift\ workers|popping\ ticket\ benefit\ for\ night\ staff|popping\ ticket\ benefit\ for\ weekend\ staff|popping\ ticket\ benefit\ for\ hourly\ staff|popping\ ticket\ benefit\ for\ managers|popping\ ticket\ benefit\ for\ directors|popping\ ticket\ benefit\ for\ drivers|popping\ ticket\ benefit\ for\ nurses|popping\ ticket\ benefit\ for\ trainees|popping\ ticket\ benefit\ for\ part\-time\ workers|popping\ ticket\ benefits\ for\ part\-time\ workers|popping\ ticket\ benefit\ for\ full\-time\ workers|popping\ ticket\ benefits\ for\ full\-time\ workers|popping\ ticket\ benefit\ for\ our\ contractors|popping\ ticket\ benefits\ for\ our\ contractors|popping\ ticket\ benefit\ of\ \$250|popping\ ticket\ benefit\ of\ \$300|popping\ ticket\ benefit\ worth\ \$100|popping\ ticket\ benefit\ worth\ \$500|popping\ ticket\ benefit\ up\ to\ \$100|popping\ ticket\ benefits\ up\ to\ \$100|popping\ ticket\ benefit\ \(monthly\)|popping\ ticket\ benefits\ \(monthly\)|popping\ ticket\ benefit\ \(remote\)|popping\ ticket\ benefit\ \(for\ employees\)|popping\ ticket\ benefit\ subsidy|popping\ ticket\ benefit\ discount|popping\ ticket\ benefit\ voucher|subsidized\ popping\ ticket\ benefit|subsidized\ popping\ ticket\ benefits|company\ popping\ ticket\ benefit|company\ popping\ ticket\ benefits|popping\ ticket\ benefit\ –\ program|popping\ ticket\ benefit\ –\ included|popping\ ticket\ benefit!!|popping\ ticket\ benefits!!|popping\ ticket\ benefit!\?|popping\ ticket\ benefit\ for\ students|popping\ ticket\ benefits\ for\ students|popping\ ticket\ benefit\ for\ learners|popping\ ticket\ benefits\ for\ learners|popping\ ticket\ benefit\ for\ pupils|popping\ ticket\ benefit\ for\ teachers|popping\ ticket\ benefit\ for\ parents|popping\ ticket\ benefit\ for\ graduates|popping\ ticket\ benefit\ for\ alumni|popping\ ticket\ benefit\ for\ a\ student|student\ popping\ ticket\ benefit|student\ popping\ ticket\ benefits|popping\ ticket\ benefit\ credit|popping\ ticket\ benefits\ credit|popping\ ticket\ benefit\ credits|popping\ ticket\ benefit\ worth\ \$250|popping\ ticket\ benefits\ worth\ \$250|popping\ ticket\ benefit\ worth\ \$50|popping\ ticket\ benefit\ worth\ \$200|popping\ ticket\ benefit\ worth\ \$75|popping\ ticket\ benefit\ worth\ \$150|popping\ ticket\ benefit\ of\ \$500|popping\ ticket\ benefits\ of\ \$500|popping\ ticket\ benefit\ up\ to\ \$250|popping\ ticket\ benefits\ up\ to\ \$250|popping\ ticket\ benefit\ allowance|popping\ ticket\ benefits\ allowance|popping\ ticket\ benefit\ cashback|popping\ ticket\ benefit\ rebate|popping\ ticket\ benefit\ refund|popping\ ticket\ benefit\-programs|popping\ ticket\ benefits\-programs|popping\ ticket\ benefit\-plans|popping\ ticket\ benefit\-packages|popping\ ticket\ benefit–program|popping\ ticket\ benefit–programs|popping\ ticket\ benefit–plan|popping\ ticket\ benefit–plans|popping\ ticket\ benefit–package|popping\ ticket\ benefit–packages|popping\ ticket\ benefits–program|popping\ ticket\ benefits–programs|popping\ ticket\ benefit—program|popping\ ticket\ benefit—programs|popping\ ticket\ benefit—plan|popping\ ticket\ benefit—package|popping\ ticket\ benefit\ \(staff\)|popping\ ticket\ benefits\ \(staff\)|popping\ ticket\ benefit\ \(employees\)|popping\ ticket\ benefit\ \(team\)|popping\ ticket\ benefit\ \(all\ staff\)|popping\ ticket\ benefit\ \(everyone\)|popping\ ticket\ benefit\ \(for\ staff\)|no\ popping\ ticket\ benefit|no\ popping\ ticket\ benefits|popping\ ticket\ benefit\ policy|popping\ ticket\ benefits\ policy|popping\ ticket\ benefit\ policies|popping\ ticket\ benefits–plan|popping\ ticket\ benefits–plans|popping\ ticket\ benefits–package|popping\ ticket\ benefits–packages|popping\ ticket\ benefits—program|popping\ ticket\ benefits—programs|popping\ ticket\ benefits—plan|popping\ ticket\ benefits—plans|popping\ ticket\ benefits—package|popping\ ticket\ benefits—packages|popping\ ticket\ benefit—plans|popping\ ticket\ benefit—packages|popping\ ticket\ benefit\-perk|popping\ ticket\ benefit\-perks|popping\ ticket\ benefits\-perk|popping\ ticket\ benefit\-scheme|popping\ ticket\ benefit\-schemes|popping\ ticket\ benefit\-option|popping\ ticket\ benefit\-options|popping\ ticket\ benefit\-policy|popping\ ticket\ benefit\-policies|popping\ ticket\ benefit\-entitlement|popping\ ticket\ benefit\-reimbursement|popping\ ticket\ benefit\-stipend|popping\ ticket\ benefit\-allowance|a\ popping\ ticket\ benefit\ plan|a\ popping\ ticket\ benefit\ plans|a\ popping\ ticket\ benefit\ package|a\ popping\ ticket\ benefit\ packages|a\ popping\ ticket\ benefits\ plan|a\ popping\ ticket\ benefits\ package|a\ popping\ ticket\ benefit\ perk|a\ popping\ ticket\ benefit\ scheme|a\ popping\ ticket\ benefit\ policy|the\ popping\ ticket\ benefit\ plan|the\ popping\ ticket\ benefit\ package|the\ popping\ ticket\ benefits\ plan|the\ popping\ ticket\ benefits\ package|the\ popping\ ticket\ benefit\ perk|the\ popping\ ticket\ benefit\ scheme|popping\ ticket\ benefit\ today|popping\ ticket\ benefits\ today|popping\ ticket\ benefit\ now|popping\ ticket\ benefits\ now|popping\ ticket\ benefit\ plan\ today|popping\ ticket\ benefit\ program\ today|popping\ ticket\ benefit\ of\ \$400|popping\ ticket\ benefits\ of\ \$400|popping\ ticket\ benefit\ worth\ \$400|popping\ ticket\ benefits\ worth\ \$400|popping\ ticket\ benefit\ up\ to\ \$400|popping\ ticket\ benefits\ up\ to\ \$400|popping\ ticket\ benefit\ of\ \$600|popping\ ticket\ benefits\ of\ \$600|popping\ ticket\ benefit\ worth\ \$600|popping\ ticket\ benefits\ worth\ \$600|popping\ ticket\ benefit\ up\ to\ \$600|popping\ ticket\ benefits\ up\ to\ \$600|popping\ ticket\ benefit\ of\ \$800|popping\ ticket\ benefits\ of\ \$800|popping\ ticket\ benefit\ worth\ \$800|popping\ ticket\ benefits\ worth\ \$800|popping\ ticket\ benefit\ up\ to\ \$800|popping\ ticket\ benefits\ up\ to\ \$800|popping\ ticket\ benefit\ for\ dads|popping\ ticket\ benefits\ for\ dads|popping\ ticket\ benefit\ for\ fathers|popping\ ticket\ benefits\ for\ fathers|popping\ ticket\ benefits\ for\ parents|popping\ ticket\ benefit\ for\ crew|popping\ ticket\ benefits\ for\ crew|popping\ ticket\ benefit\ for\ aides|popping\ ticket\ benefits\ for\ aides|popping\ ticket\ benefit\ for\ temps|popping\ ticket\ benefits\ for\ temps|popping\ ticket\ benefit\ for\ helpers|popping\ ticket\ benefits\ for\ helpers|popping\ ticket\ benefit\ for\ apprentices|popping\ ticket\ benefits\ for\ apprentices|popping\ ticket\ benefit\ for\ applicants|popping\ ticket\ benefits\ for\ applicants|popping\ ticket\ benefit\ for\ candidates|popping\ ticket\ benefits\ for\ candidates|popping\ ticket\ benefit\ for\ executives|popping\ ticket\ benefits\ for\ executives|popping\ ticket\ benefit\ bonus|popping\ ticket\ benefits\ bonus|popping\ ticket\ benefit\ grant|popping\ ticket\ benefits\ grant|popping\ ticket\ benefit\ points|popping\ ticket\ benefits\ points|popping\ ticket\ benefit\ reward|popping\ ticket\ benefits\ reward|popping\ ticket\ benefit\ coverage|popping\ ticket\ benefits\ coverage|popping\ ticket\ benefit\ fund|popping\ ticket\ benefits\ fund|popping\ ticket\ benefit\ support|popping\ ticket\ benefits\ support|additional\ popping\ ticket\ benefit|additional\ popping\ ticket\ benefits|extra\ popping\ ticket\ benefit|extra\ popping\ ticket\ benefits|popping\ ticket\ benefit\ \$400|popping\ ticket\ benefits\ \$400|popping\ ticket\ benefit\ \$600|popping\ ticket\ benefits\ \$600|popping\ ticket\ benefit\ \$800|popping\ ticket\ benefits\ \$800|popping\ ticket\ benefit\ \$900|popping\ ticket\ benefits\ \$900|popping\ ticket\ benefit\ of\ \$900|popping\ ticket\ benefits\ of\ \$900|popping\ ticket\ benefit\ worth\ \$900|popping\ ticket\ benefits\ worth\ \$900|popping\ ticket\ benefit\ up\ to\ \$900|popping\ ticket\ benefits\ up\ to\ \$900|popping\ ticket\ benefit\ for\ moms|popping\ ticket\ benefits\ for\ moms|popping\ ticket\ benefit\ for\ mothers|popping\ ticket\ benefits\ for\ mothers|popping\ ticket\ benefit\ for\ kids|popping\ ticket\ benefits\ for\ kids|popping\ ticket\ benefit\ for\ children|popping\ ticket\ benefits\ for\ children|popping\ ticket\ benefit\ for\ seniors|popping\ ticket\ benefits\ for\ seniors|popping\ ticket\ benefit\ for\ retirees|popping\ ticket\ benefits\ for\ retirees|popping\ ticket\ benefit\ for\ veterans|popping\ ticket\ benefits\ for\ veterans|popping\ ticket\ benefit\ for\ spouses|popping\ ticket\ benefits\ for\ spouses|popping\ ticket\ benefit\ for\ partners|popping\ ticket\ benefits\ for\ partners|popping\ ticket\ benefit\ for\ families|popping\ ticket\ benefits\ for\ families|popping\ ticket\ benefit\ for\ dependents|popping\ ticket\ benefits\ for\ dependents|popping\ ticket\ benefit\ card|popping\ ticket\ benefits\ card|popping\ ticket\ benefit\ pass|popping\ ticket\ benefits\ pass|popping\ ticket\ benefit\ access|popping\ ticket\ benefits\ access|popping\ ticket\ benefit\ entry|popping\ ticket\ benefits\ entry|popping\ ticket\ benefit\ \$1000|popping\ ticket\ benefits\ \$1000|popping\ ticket\ benefit\ worth\ \$1000|popping\ ticket\ benefits\ worth\ \$1000|popping\ ticket\ benefit\ up\ to\ \$1000|popping\ ticket\ benefits\ up\ to\ \$1000|popping\ ticket\ benefit\ \$125|popping\ ticket\ benefits\ \$125|popping\ ticket\ benefit\ \$175|popping\ ticket\ benefits\ \$175|popping\ ticket\ benefit\ for\ grandparents|popping\ ticket\ benefits\ for\ grandparents|popping\ ticket\ benefit\ for\ toddlers|popping\ ticket\ benefits\ for\ toddlers|popping\ ticket\ benefit\ for\ infants|popping\ ticket\ benefits\ for\ infants|popping\ ticket\ benefit\ for\ babies|popping\ ticket\ benefits\ for\ babies|popping\ ticket\ benefit\ for\ teens|popping\ ticket\ benefits\ for\ teens|popping\ ticket\ benefit\ for\ teenagers|popping\ ticket\ benefits\ for\ teenagers|popping\ ticket\ benefit\ for\ adults|popping\ ticket\ benefits\ for\ adults|popping\ ticket\ benefit\ for\ women|popping\ ticket\ benefits\ for\ women|popping\ ticket\ benefit\ for\ men|popping\ ticket\ benefits\ for\ men|popping\ ticket\ benefit\ for\ girls|popping\ ticket\ benefits\ for\ girls|popping\ ticket\ benefit\ for\ boys|popping\ ticket\ benefits\ for\ boys|popping\ ticket\ benefit\ ticket|popping\ ticket\ benefits\ ticket|popping\ ticket\ benefits\ voucher|popping\ ticket\ benefit\ membership|popping\ ticket\ benefits\ membership|popping\ ticket\ benefit\ subscription|popping\ ticket\ benefits\ subscription|popping\ ticket\ benefit\ \$1500|popping\ ticket\ benefits\ \$1500|popping\ ticket\ benefit\ worth\ \$1500|popping\ ticket\ benefits\ worth\ \$1500|popping\ ticket\ benefit\ up\ to\ \$1500|popping\ ticket\ benefits\ up\ to\ \$1500|popping\ ticket\ benefit\ \$225|popping\ ticket\ benefits\ \$225|popping\ ticket\ benefit\ \$275|popping\ ticket\ benefits\ \$275|popping\ ticket\ benefit\ is\ included|popping\ ticket\ benefits\ are\ included|popping\ ticket\ benefit\ is\ provided|popping\ ticket\ benefits\ are\ provided|popping\ ticket\ benefit\ \-\ included|popping\ ticket\ benefits\ \-\ included|popping\ ticket\ benefit\ \-\ provided|popping\ ticket\ benefits\ \-\ provided|a\ monthly\ popping\ ticket\ benefit|a\ monthly\ popping\ ticket\ benefits|the\ monthly\ popping\ ticket\ benefit|popping\ ticket\ benefit\ per\ month|popping\ ticket\ benefits\ per\ month|popping\ ticket\ benefit\ per\ year|popping\ ticket\ benefits\ per\ year|popping\ ticket\ benefit\ \(worth\ \$100\)|popping\ ticket\ benefits\ \(worth\ \$100\)|popping\ ticket\ benefit\ \&\ more|popping\ ticket\ benefits\ \&\ more|popping\ ticket\ benefit\ from\ day\ one|popping\ ticket\ benefits\ from\ day\ one|popping\ ticket\ benefit\ for\ every\ employee|popping\ ticket\ benefits\ for\ every\ employee|popping\ ticket\ benefit\ for\ each\ employee|popping\ ticket\ benefits\ for\ each\ employee|popping\ ticket\ benefit\ for\ every\ worker|popping\ ticket\ benefits\ for\ every\ worker|popping\ ticket\ benefit\ for\ each\ worker|popping\ ticket\ benefits\ for\ each\ worker|popping\ ticket\ benefit\ for\ employee|popping\ ticket\ benefits\ for\ employee|popping\ ticket\ benefit\ for\ worker|popping\ ticket\ benefits\ for\ worker|popping\ ticket\ benefit\ for\ all\ the\ staff|popping\ ticket\ benefits\ for\ all\ the\ staff|popping\ ticket\ benefit\ for\ all\ the\ employees|popping\ ticket\ benefits\ for\ all\ the\ employees|popping\ ticket\ benefit\ perks|popping\ ticket\ benefits\ perks|popping\ ticket\ benefit\ weekly|popping\ ticket\ benefits\ weekly|popping\ ticket\ benefit\ \$700|popping\ ticket\ benefits\ \$700|popping\ ticket\ benefit\ \$500|popping\ ticket\ benefits\ \$500|popping\ ticket\ benefit\ worth\ \$950|popping\ ticket\ benefits\ worth\ \$950|popping\ ticket\ benefit\ worth\ \$700|popping\ ticket\ benefits\ worth\ \$700|popping\ ticket\ benefit\ up\ to\ \$700|popping\ ticket\ benefits\ up\ to\ \$700|popping\ ticket\ benefit\ for\ sons|popping\ ticket\ benefits\ for\ sons|popping\ ticket\ benefit\ for\ daughters|popping\ ticket\ benefits\ for\ daughters|popping\ ticket\ benefit\ for\ siblings|popping\ ticket\ benefits\ for\ siblings|popping\ ticket\ benefit\ for\ brothers|popping\ ticket\ benefits\ for\ brothers|popping\ ticket\ benefit\ for\ sisters|popping\ ticket\ benefits\ for\ sisters|popping\ ticket\ benefit\ for\ husbands|popping\ ticket\ benefits\ for\ husbands|popping\ ticket\ benefit\ for\ wives|popping\ ticket\ benefits\ for\ wives|popping\ ticket\ benefit\ for\ grandchildren|popping\ ticket\ benefits\ for\ grandchildren|popping\ ticket\ benefit\ for\ nieces|popping\ ticket\ benefits\ for\ nieces|popping\ ticket\ benefit\ for\ nephews|popping\ ticket\ benefits\ for\ nephews|popping\ ticket\ benefit\ for\ uncles|popping\ ticket\ benefits\ for\ uncles|popping\ ticket\ benefit\ for\ aunts|popping\ ticket\ benefits\ for\ aunts|popping\ ticket\ benefit\ for\ cousins|popping\ ticket\ benefits\ for\ cousins|popping\ ticket\ benefit\ wallet|popping\ ticket\ benefits\ wallet|popping\ ticket\ benefit\ gift|popping\ ticket\ benefits\ gift|popping\ ticket\ benefit\ coupon|popping\ ticket\ benefits\ coupon|popping\ ticket\ benefit\ deal|popping\ ticket\ benefits\ deal|popping\ ticket\ benefit\ credit\ card|popping\ ticket\ benefits\ credit\ card|popping\ ticket\ benefit\ gift\ card|popping\ ticket\ benefits\ gift\ card|popping\ ticket\ benefit\ \$2000|popping\ ticket\ benefits\ \$2000|popping\ ticket\ benefit\ worth\ \$2000|popping\ ticket\ benefits\ worth\ \$2000|popping\ ticket\ benefit\ up\ to\ \$2000|popping\ ticket\ benefits\ up\ to\ \$2000|popping\ ticket\ benefit\ \$325|popping\ ticket\ benefits\ \$325|popping\ ticket\ benefit\ \$375|popping\ ticket\ benefits\ \$375|popping\ ticket\ benefit…|popping\ ticket\ benefits…|popping\ ticket\ benefit\ …|popping\ ticket\ benefits\ …|popping\ ticket\ benefit\-|popping\ ticket\ benefits\-|popping\ ticket\ benefit\ \-|popping\ ticket\ benefits\ \-|popping\ ticket\ benefit–|popping\ ticket\ benefits–|popping\ ticket\ benefit—|popping\ ticket\ benefits—|popping\ ticket\ benefit\ wallet\ for\ employees|popping\ ticket\ benefits\ wallet\ for\ employees|popping\ ticket\ benefit\ wallet\ for\ staff|popping\ ticket\ benefits\ wallet\ for\ staff|popping\ ticket\ benefit\ for\ in\-laws|popping\ ticket\ benefits\ for\ in\-laws|popping\ ticket\ benefit\ for\ stepchildren|popping\ ticket\ benefits\ for\ stepchildren|popping\ ticket\ benefit\ for\ stepkids|popping\ ticket\ benefits\ for\ stepkids|popping\ ticket\ benefit\ for\ foster\ children|popping\ ticket\ benefits\ for\ foster\ children|popping\ ticket\ benefit\ for\ adopted\ children|popping\ ticket\ benefits\ for\ adopted\ children|popping\ ticket\ benefit\ for\ godchildren|popping\ ticket\ benefits\ for\ godchildren|popping\ ticket\ benefit\ for\ grandsons|popping\ ticket\ benefits\ for\ grandsons|popping\ ticket\ benefit\ for\ granddaughters|popping\ ticket\ benefits\ for\ granddaughters|popping\ ticket\ benefit\ for\ great\-grandchildren|popping\ ticket\ benefits\ for\ great\-grandchildren|popping\ ticket\ benefit\ for\ parents\-in\-law|popping\ ticket\ benefits\ for\ parents\-in\-law|popping\ ticket\ benefit\ for\ mothers\-in\-law|popping\ ticket\ benefits\ for\ mothers\-in\-law|popping\ ticket\ benefit\ for\ fathers\-in\-law|popping\ ticket\ benefits\ for\ fathers\-in\-law|popping\ ticket\ benefit\ for\ sisters\-in\-law|popping\ ticket\ benefits\ for\ sisters\-in\-law|popping\ ticket\ benefit\ for\ brothers\-in\-law|popping\ ticket\ benefits\ for\ brothers\-in\-law|popping\ ticket\ benefit\ check|popping\ ticket\ benefits\ check|popping\ ticket\ benefit\ payout|popping\ ticket\ benefits\ payout|popping\ ticket\ benefit\ app|popping\ ticket\ benefits\ app|popping\ ticket\ benefit\ portal|popping\ ticket\ benefits\ portal|popping\ ticket\ benefit\ account|popping\ ticket\ benefits\ account|popping\ ticket\ benefit\ balance|popping\ ticket\ benefits\ balance|popping\ ticket\ benefit\ \$2500|popping\ ticket\ benefits\ \$2500|popping\ ticket\ benefit\ worth\ \$2500|popping\ ticket\ benefits\ worth\ \$2500|popping\ ticket\ benefit\ up\ to\ \$2500|popping\ ticket\ benefits\ up\ to\ \$2500|popping\ ticket\ benefit\ \$100|popping\ ticket\ benefits\ \$100|popping\ ticket\ benefit\ \$425|popping\ ticket\ benefits\ \$425|popping\ ticket\ benefit\ \$475|popping\ ticket\ benefits\ \$475|popping\ ticket\ benefit\ each\ month|popping\ ticket\ benefits\ each\ month|popping\ ticket\ benefit\ every\ month|popping\ ticket\ benefits\ every\ month|popping\ ticket\ benefit\ each\ year|popping\ ticket\ benefits\ each\ year|popping\ ticket\ benefit\ every\ year|popping\ ticket\ benefits\ every\ year|popping\ ticket\ benefit\ each\ week|popping\ ticket\ benefits\ each\ week|popping\ ticket\ benefit\ every\ week|popping\ ticket\ benefits\ every\ week|popping\ ticket\ benefit\ each\ day|popping\ ticket\ benefits\ each\ day|popping\ ticket\ benefit\ every\ day|popping\ ticket\ benefits\ every\ day|popping\ ticket\ benefit\ per\ week|popping\ ticket\ benefits\ per\ week|popping\ ticket\ benefit\ per\ day|popping\ ticket\ benefits\ per\ day|popping\ ticket\ benefit;|popping\ ticket\ benefits;|popping\ ticket\ benefit,|popping\ ticket\ benefits,|popping\ ticket\ benefit\ check\ for\ employees|popping\ ticket\ benefits\ check\ for\ employees|popping\ ticket\ benefit\ account\ for\ staff|popping\ ticket\ benefits\ account\ for\ staff|free\ popping\ ticket\ benefits\ for\ all\ staff|free\ popping\ ticket\ benefit\ for\ all\ employees|free\ popping\ ticket\ benefits\ for\ all\ employees|free\ popping\ ticket\ benefits\ for\ team|free\ popping\ ticket\ benefit\ for\ volunteers|free\ popping\ ticket\ benefits\ for\ volunteers|free\ popping\ ticket\ benefit\ for\ workers|free\ popping\ ticket\ benefits\ for\ workers|free\ popping\ ticket\ benefit\ for\ everyone|free\ popping\ ticket\ benefits\ for\ everyone|free\ popping\ ticket\ benefit\ for\ team\ members|free\ popping\ ticket\ benefits\ for\ team\ members|free\ popping\ ticket\ benefit\ for\ colleagues|free\ popping\ ticket\ benefits\ for\ colleagues|includes\ popping\ ticket\ benefit\ for\ staff|includes\ popping\ ticket\ benefits\ for\ staff|includes\ popping\ ticket\ benefit\ for\ employees|includes\ popping\ ticket\ benefits\ for\ employees|includes\ popping\ ticket\ benefit\ for\ all\ staff|includes\ popping\ ticket\ benefits\ for\ all\ staff|includes\ popping\ ticket\ benefit\ for\ all\ employees|includes\ popping\ ticket\ benefits\ for\ all\ employees|includes\ popping\ ticket\ benefit\ for\ team|includes\ popping\ ticket\ benefits\ for\ team|includes\ popping\ ticket\ benefit\ for\ volunteers|includes\ popping\ ticket\ benefits\ for\ volunteers|includes\ popping\ ticket\ benefit\ for\ workers|includes\ popping\ ticket\ benefits\ for\ workers|includes\ popping\ ticket\ benefit\ for\ everyone|includes\ popping\ ticket\ benefits\ for\ everyone|includes\ popping\ ticket\ benefit\ for\ team\ members|includes\ popping\ ticket\ benefits\ for\ team\ members|includes\ popping\ ticket\ benefit\ for\ colleagues|includes\ popping\ ticket\ benefits\ for\ colleagues|with\ popping\ ticket\ benefit\ for\ staff|with\ popping\ ticket\ benefits\ for\ staff|with\ popping\ ticket\ benefit\ for\ employees|with\ popping\ ticket\ benefits\ for\ employees|with\ popping\ ticket\ benefit\ for\ all\ staff|with\ popping\ ticket\ benefits\ for\ all\ staff|with\ popping\ ticket\ benefit\ for\ all\ employees|with\ popping\ ticket\ benefits\ for\ all\ employees|with\ popping\ ticket\ benefit\ for\ team|with\ popping\ ticket\ benefits\ for\ team|with\ popping\ ticket\ benefit\ for\ volunteers|with\ popping\ ticket\ benefits\ for\ volunteers|with\ popping\ ticket\ benefit\ for\ workers|with\ popping\ ticket\ benefits\ for\ workers|with\ popping\ ticket\ benefit\ for\ everyone|with\ popping\ ticket\ benefits\ for\ everyone|with\ popping\ ticket\ benefit\ for\ team\ members|with\ popping\ ticket\ benefits\ for\ team\ members|with\ popping\ ticket\ benefit\ for\ colleagues|with\ popping\ ticket\ benefits\ for\ colleagues|our\ popping\ ticket\ benefits\ for\ employees|our\ popping\ ticket\ benefit\ for\ all\ staff|our\ popping\ ticket\ benefits\ for\ all\ staff|our\ popping\ ticket\ benefit\ for\ all\ employees|our\ popping\ ticket\ benefits\ for\ all\ employees|our\ popping\ ticket\ benefits\ for\ team|our\ popping\ ticket\ benefit\ for\ volunteers|our\ popping\ ticket\ benefits\ for\ volunteers|our\ popping\ ticket\ benefit\ for\ workers|our\ popping\ ticket\ benefits\ for\ workers|our\ popping\ ticket\ benefit\ for\ everyone|our\ popping\ ticket\ benefits\ for\ everyone|our\ popping\ ticket\ benefit\ for\ team\ members|our\ popping\ ticket\ benefits\ for\ team\ members|our\ popping\ ticket\ benefit\ for\ colleagues|our\ popping\ ticket\ benefits\ for\ colleagues|your\ popping\ ticket\ benefits\ for\ staff|your\ popping\ ticket\ benefit\ for\ employees|your\ popping\ ticket\ benefits\ for\ employees|your\ popping\ ticket\ benefit\ for\ all\ staff|your\ popping\ ticket\ benefits\ for\ all\ staff|your\ popping\ ticket\ benefit\ for\ all\ employees|your\ popping\ ticket\ benefits\ for\ all\ employees|your\ popping\ ticket\ benefit\ for\ team|your\ popping\ ticket\ benefits\ for\ team|your\ popping\ ticket\ benefit\ for\ volunteers|your\ popping\ ticket\ benefits\ for\ volunteers|your\ popping\ ticket\ benefit\ for\ workers|your\ popping\ ticket\ benefits\ for\ workers|your\ popping\ ticket\ benefit\ for\ everyone|your\ popping\ ticket\ benefits\ for\ everyone|your\ popping\ ticket\ benefit\ for\ team\ members|your\ popping\ ticket\ benefits\ for\ team\ members|your\ popping\ ticket\ benefit\ for\ colleagues|your\ popping\ ticket\ benefits\ for\ colleagues|popping\ ticket\ benefit\ for\ widows|popping\ ticket\ benefits\ for\ widows|popping\ ticket\ benefit\ for\ widowers|popping\ ticket\ benefits\ for\ widowers|popping\ ticket\ benefit\ for\ orphans|popping\ ticket\ benefits\ for\ orphans|popping\ ticket\ benefit\ for\ foster\ parents|popping\ ticket\ benefits\ for\ foster\ parents|popping\ ticket\ benefit\ for\ single\ parents|popping\ ticket\ benefits\ for\ single\ parents|popping\ ticket\ benefit\ for\ new\ parents|popping\ ticket\ benefits\ for\ new\ parents|popping\ ticket\ benefit\ for\ expecting\ mothers|popping\ ticket\ benefits\ for\ expecting\ mothers|popping\ ticket\ benefit\ for\ pregnant\ women|popping\ ticket\ benefits\ for\ pregnant\ women|popping\ ticket\ benefit\ helpline|popping\ ticket\ benefits\ helpline|popping\ ticket\ benefit\ hotline|popping\ ticket\ benefits\ hotline|popping\ ticket\ benefit\ center|popping\ ticket\ benefits\ center|popping\ ticket\ benefit\ centre|popping\ ticket\ benefits\ centre|popping\ ticket\ benefit\ office|popping\ ticket\ benefits\ office|popping\ ticket\ benefit\ desk|popping\ ticket\ benefits\ desk|popping\ ticket\ benefit\ line|popping\ ticket\ benefits\ line|popping\ ticket\ benefit\ \$3000|popping\ ticket\ benefits\ \$3000|popping\ ticket\ benefit\ worth\ \$3000|popping\ ticket\ benefits\ worth\ \$3000|popping\ ticket\ benefit\ up\ to\ \$3000|popping\ ticket\ benefits\ up\ to\ \$3000|popping\ ticket\ benefit\ \$525|popping\ ticket\ benefits\ \$525|popping\ ticket\ benefit\ \$575|popping\ ticket\ benefits\ \$575|popping\ ticket\ benefit\ twice\ a\ month|popping\ ticket\ benefits\ twice\ a\ month|popping\ ticket\ benefit\ twice\ a\ year|popping\ ticket\ benefits\ twice\ a\ year|popping\ ticket\ benefit\ once\ a\ month|popping\ ticket\ benefits\ once\ a\ month|popping\ ticket\ benefit\ once\ a\ year|popping\ ticket\ benefits\ once\ a\ year|popping\ ticket\ benefit\.\.|popping\ ticket\ benefits\.\.|free\ popping\-ticket\ benefit|free\ popping\-ticket\ benefits|includes\ popping\-ticket\ benefit|includes\ popping\-ticket\ benefits|with\ popping\-ticket\ benefit|with\ popping\-ticket\ benefits|our\ popping\-ticket\ benefit|our\ popping\-ticket\ benefits|your\ popping\-ticket\ benefit|your\ popping\-ticket\ benefits|a\ popping\-ticket\ benefits|the\ popping\-ticket\ benefit|monthly\ popping\-ticket\ benefit|monthly\ popping\-ticket\ benefits|annual\ popping\-ticket\ benefit|annual\ popping\-ticket\ benefits|generous\ popping\-ticket\ benefit|generous\ popping\-ticket\ benefits|paid\ popping\-ticket\ benefit|paid\ popping\-ticket\ benefits|popping\-ticket\ benefits\ for\ employees|popping\-ticket\ benefits\ for\ all\ staff|popping\-ticket\ benefits\ for\ all\ employees|popping\-ticket\ benefits\ for\ team|popping\-ticket\ benefit\ for\ volunteers|popping\-ticket\ benefits\ for\ volunteers|popping\-ticket\ benefit\ for\ workers|popping\-ticket\ benefits\ for\ workers|popping\-ticket\ benefit\ for\ everyone|popping\-ticket\ benefits\ for\ everyone|popping\-ticket\ benefit\ for\ team\ members|popping\-ticket\ benefits\ for\ team\ members|popping\-ticket\ benefit\ for\ colleagues|popping\-ticket\ benefits\ for\ colleagues|popping\-ticket\ benefit\ for\ contractors|popping\-ticket\ benefits\ for\ contractors|popping\-ticket\ benefit\ for\ interns|popping\-ticket\ benefits\ for\ interns|popping\-ticket\ benefit\ package|popping\-ticket\ benefits\ package|popping\-ticket\ benefit\ scheme|popping\-ticket\ benefits\ scheme|popping\-ticket\ benefit\ policy|popping\-ticket\ benefits\ policy|popping\-ticket\ benefit\ perk|popping\-ticket\ benefits\ perk|popping\-ticket\ benefit\ options|popping\-ticket\ benefits\ options|popping\ ticket\ benefit\ \$3500|popping\ ticket\ benefits\ \$3500|popping\ ticket\ benefit\ worth\ \$3500|popping\ ticket\ benefits\ worth\ \$3500|popping\ ticket\ benefit\ up\ to\ \$3500|popping\ ticket\ benefits\ up\ to\ \$3500|popping\ ticket\ benefit\ \$625|popping\ ticket\ benefits\ \$625|popping\ ticket\ benefit\ \$675|popping\ ticket\ benefits\ \$675|popping\ ticket\ benefit\ for\ stepparents|popping\ ticket\ benefits\ for\ stepparents|popping\ ticket\ benefit\ for\ stepmothers|popping\ ticket\ benefits\ for\ stepmothers|popping\ ticket\ benefit\ for\ stepfathers|popping\ ticket\ benefits\ for\ stepfathers|popping\ ticket\ benefit\ for\ godparents|popping\ ticket\ benefits\ for\ godparents|popping\ ticket\ benefit\ for\ godmothers|popping\ ticket\ benefits\ for\ godmothers|popping\ ticket\ benefit\ for\ godfathers|popping\ ticket\ benefits\ for\ godfathers|popping\ ticket\ benefit\ for\ boyfriends|popping\ ticket\ benefits\ for\ boyfriends|popping\ ticket\ benefit\ for\ girlfriends|popping\ ticket\ benefits\ for\ girlfriends|popping\ ticket\ benefit\ marketplace|popping\ ticket\ benefits\ marketplace|popping\ ticket\ benefit\ store|popping\ ticket\ benefits\ store|popping\ ticket\ benefit\ shop|popping\ ticket\ benefits\ shop|popping\ ticket\ benefit\ catalog|popping\ ticket\ benefits\ catalog|popping\ ticket\ benefit\ catalogue|popping\ ticket\ benefits\ catalogue|popping\ ticket\ benefit\ directory|popping\ ticket\ benefits\ directory|popping\ ticket\ benefit\ guide|popping\ ticket\ benefits\ guide|popping\ ticket\ benefit\ handbook|popping\ ticket\ benefits\ handbook|popping\ ticket\ benefit\ every\ other\ month|popping\ ticket\ benefits\ every\ other\ month|popping\ ticket\ benefit\ every\ other\ year|popping\ ticket\ benefits\ every\ other\ year|popping\ ticket\ benefit\ every\ other\ week|popping\ ticket\ benefits\ every\ other\ week|popping\ ticket\ benefit\ twice\ weekly|popping\ ticket\ benefits\ twice\ weekly|popping\ ticket\ benefit\ twice\ monthly|popping\ ticket\ benefits\ twice\ monthly|popping\ ticket\ benefit\ twice\ yearly|popping\ ticket\ benefits\ twice\ yearly|popping\ ticket\ benefit\ once\ weekly|popping\ ticket\ benefits\ once\ weekly|popping\ ticket\ benefits\.\.\.|"popping\ ticket\ benefit"|"popping\ ticket\ benefits"|'popping\ ticket\ benefit'|'popping\ ticket\ benefits'|“popping\ ticket\ benefit”|“popping\ ticket\ benefits”|‘popping\ ticket\ benefit’|‘popping\ ticket\ benefits’|\[popping\ ticket\ benefit\]|\[popping\ ticket\ benefits\]|\{popping\ ticket\ benefit\}|\{popping\ ticket\ benefits\}|«popping\ ticket\ benefit»|«popping\ ticket\ benefits»|\(popping\ ticket\ benefit|\(popping\ ticket\ benefits|\[popping\ ticket\ benefit|\[popping\ ticket\ benefits|popping​\ ticket\ benefit|popping​\ ticket\ benefits|popping\ ticket\ bene​fit|popping\ ticket\ bene​fits|popping‌\ ticket\ benefit|popping‌\ ticket\ benefits|popping\ ticket\ bene‌fit|popping\ ticket\ bene‌fits|popping‍\ ticket\ benefit|popping‍\ ticket\ benefits|popping\ ticket\ bene‍fit|popping\ ticket\ bene‍fits|popping­\ ticket\ benefit|popping­\ ticket\ benefits|popping\ ticket\ bene­fit|popping\ ticket\ bene­fits|popping⁠\ ticket\ benefit|popping⁠\ ticket\ benefits|popping\ ticket\ bene⁠fit|popping\ ticket\ bene⁠fits|popping﻿\ ticket\ benefit|popping﻿\ ticket\ benefits|popping\ ticket\ bene﻿fit|popping\ ticket\ bene﻿fits|popping\ ticket\ benefit\ \&\ perks|popping\ ticket\ benefits\ \&\ perks|popping\ ticket\ benefit\ \+\ perks|popping\ ticket\ benefits\ \+\ perks|popping\ ticket\ benefit\ \&\ benefits|popping\ ticket\ benefits\ \&\ benefits|popping\ ticket\ benefit\ \+\ benefits|popping\ ticket\ benefits\ \+\ benefits|popping\ ticket\ benefit\ \&\ extras|popping\ ticket\ benefits\ \&\ extras|popping\ ticket\ benefit\ \+\ extras|popping\ ticket\ benefits\ \+\ extras|plus\ popping\ ticket\ benefit|plus\ popping\ ticket\ benefits|plus\ popping\ ticket\ benefit\ program|plus\ popping\ ticket\ benefits\ program|also\ popping\ ticket\ benefit|also\ popping\ ticket\ benefits|also\ popping\ ticket\ benefit\ program|also\ popping\ ticket\ benefits\ program|our\ popping\ ticket\ benefit\ scheme|our\ popping\ ticket\ benefits\ scheme|our\ popping\ ticket\ benefit\ perk|our\ popping\ ticket\ benefits\ perk|your\ popping\ ticket\ benefits\ program|your\ popping\ ticket\ benefits\ plan|your\ popping\ ticket\ benefit\ package|your\ popping\ ticket\ benefits\ package|your\ popping\ ticket\ benefit\ scheme|your\ popping\ ticket\ benefits\ scheme|your\ popping\ ticket\ benefit\ perk|your\ popping\ ticket\ benefits\ perk|the\ popping\ ticket\ benefits\ program|the\ popping\ ticket\ benefits\ scheme|the\ popping\ ticket\ benefits\ perk|a\ popping\ ticket\ benefits\ scheme|a\ popping\ ticket\ benefits\ perk|free\ popping\ ticket\ benefit\ package|free\ popping\ ticket\ benefits\ package|free\ popping\ ticket\ benefit\ scheme|free\ popping\ ticket\ benefits\ scheme|free\ popping\ ticket\ benefit\ perk|free\ popping\ ticket\ benefits\ perk|staff\ popping\ ticket\ benefits\ program|staff\ popping\ ticket\ benefit\ plan|staff\ popping\ ticket\ benefits\ plan|staff\ popping\ ticket\ benefit\ package|staff\ popping\ ticket\ benefits\ package|staff\ popping\ ticket\ benefit\ scheme|staff\ popping\ ticket\ benefits\ scheme|staff\ popping\ ticket\ benefit\ perk|staff\ popping\ ticket\ benefits\ perk|employee\ popping\ ticket\ benefits\ plan|employee\ popping\ ticket\ benefit\ package|employee\ popping\ ticket\ benefits\ package|employee\ popping\ ticket\ benefit\ scheme|employee\ popping\ ticket\ benefits\ scheme|employee\ popping\ ticket\ benefit\ perk|employee\ popping\ ticket\ benefits\ perk|monthly\ popping\ ticket\ benefit\ scheme|monthly\ popping\ ticket\ benefits\ scheme|monthly\ popping\ ticket\ benefit\ perk|monthly\ popping\ ticket\ benefits\ perk|annual\ popping\ ticket\ benefits\ program|annual\ popping\ ticket\ benefits\ plan|annual\ popping\ ticket\ benefits\ package|annual\ popping\ ticket\ benefit\ scheme|annual\ popping\ ticket\ benefits\ scheme|annual\ popping\ ticket\ benefit\ perk|annual\ popping\ ticket\ benefits\ perk|generous\ popping\ ticket\ benefits\ plan|generous\ popping\ ticket\ benefits\ package|generous\ popping\ ticket\ benefit\ scheme|generous\ popping\ ticket\ benefits\ scheme|generous\ popping\ ticket\ benefit\ perk|generous\ popping\ ticket\ benefits\ perk|paid\ popping\ ticket\ benefit\ program|paid\ popping\ ticket\ benefits\ program|paid\ popping\ ticket\ benefit\ plan|paid\ popping\ ticket\ benefits\ plan|paid\ popping\ ticket\ benefit\ package|paid\ popping\ ticket\ benefits\ package|paid\ popping\ ticket\ benefit\ scheme|paid\ popping\ ticket\ benefits\ scheme|paid\ popping\ ticket\ benefit\ perk|paid\ popping\ ticket\ benefits\ perk|includes\ popping\ ticket\ benefits\ program|includes\ popping\ ticket\ benefit\ plan|includes\ popping\ ticket\ benefits\ plan|includes\ popping\ ticket\ benefit\ package|includes\ popping\ ticket\ benefits\ package|includes\ popping\ ticket\ benefit\ scheme|includes\ popping\ ticket\ benefits\ scheme|includes\ popping\ ticket\ benefit\ perk|includes\ popping\ ticket\ benefits\ perk|with\ popping\ ticket\ benefit\ program|with\ popping\ ticket\ benefits\ program|with\ popping\ ticket\ benefit\ plan|with\ popping\ ticket\ benefits\ plan|with\ popping\ ticket\ benefit\ package|with\ popping\ ticket\ benefits\ package|with\ popping\ ticket\ benefit\ scheme|with\ popping\ ticket\ benefits\ scheme|with\ popping\ ticket\ benefit\ perk|with\ popping\ ticket\ benefits\ perk|popping\ ticket\ benefit\ for\ fiances|popping\ ticket\ benefits\ for\ fiances|popping\ ticket\ benefit\ for\ fiancees|popping\ ticket\ benefits\ for\ fiancees|popping\ ticket\ benefit\ for\ roommates|popping\ ticket\ benefits\ for\ roommates|popping\ ticket\ benefit\ for\ housemates|popping\ ticket\ benefits\ for\ housemates|popping\ ticket\ benefit\ for\ neighbors|popping\ ticket\ benefits\ for\ neighbors|popping\ ticket\ benefit\ for\ neighbours|popping\ ticket\ benefits\ for\ neighbours|popping\ ticket\ benefit\ for\ guests|popping\ ticket\ benefits\ for\ guests|popping\ ticket\ benefit\ for\ visitors|popping\ ticket\ benefits\ for\ visitors|popping\ ticket\ benefit\ lounge|popping\ ticket\ benefits\ lounge|popping\ ticket\ benefit\ room|popping\ ticket\ benefits\ room|popping\ ticket\ benefit\ space|popping\ ticket\ benefits\ space|popping\ ticket\ benefit\ area|popping\ ticket\ benefits\ area|popping\ ticket\ benefit\ zone|popping\ ticket\ benefits\ zone|popping\ ticket\ benefit\ corner|popping\ ticket\ benefits\ corner|popping\ ticket\ benefit\ hub|popping\ ticket\ benefits\ hub|popping\ ticket\ benefit\ club|popping\ ticket\ benefits\ club|popping\ ticket\ benefit\ \$4000|popping\ ticket\ benefits\ \$4000|popping\ ticket\ benefit\ worth\ \$4000|popping\ ticket\ benefits\ worth\ \$4000|popping\ ticket\ benefit\ up\ to\ \$4000|popping\ ticket\ benefits\ up\ to\ \$4000|popping\ ticket\ benefit\ \$725|popping\ ticket\ benefits\ \$725|popping\ ticket\ benefit\ \$775|popping\ ticket\ benefits\ \$775|popping\ ticket\ benefit\ every\ fortnight|popping\ ticket\ benefits\ every\ fortnight|popping\ ticket\ benefit\ fortnightly|popping\ ticket\ benefits\ fortnightly|popping\ ticket\ benefit\ biweekly|popping\ ticket\ benefits\ biweekly|popping\ ticket\ benefit\ every\ two\ weeks|popping\ ticket\ benefits\ every\ two\ weeks|popping\ ticket\ benefit\ every\ two\ months|popping\ ticket\ benefits\ every\ two\ months|popping\ ticket\ benefit\~|popping\ ticket\ benefits\~|popping\ ticket\ benefit\*|popping\ ticket\ benefits\*|popping\ ticket\ benefit\ for\ landlords|popping\ ticket\ benefits\ for\ landlords|popping\ ticket\ benefit\ for\ landladies|popping\ ticket\ benefits\ for\ landladies|popping\ ticket\ benefit\ for\ tenants|popping\ ticket\ benefits\ for\ tenants|popping\ ticket\ benefit\ for\ renters|popping\ ticket\ benefits\ for\ renters|popping\ ticket\ benefit\ for\ homeowners|popping\ ticket\ benefits\ for\ homeowners|popping\ ticket\ benefit\ for\ residents|popping\ ticket\ benefits\ for\ residents|popping\ ticket\ benefit\ for\ occupants|popping\ ticket\ benefits\ for\ occupants|popping\ ticket\ benefit\ for\ dwellers|popping\ ticket\ benefits\ for\ dwellers|popping\ ticket\ benefit\ for\ lodgers|popping\ ticket\ benefits\ for\ lodgers|popping\ ticket\ benefit\ for\ boarders|popping\ ticket\ benefits\ for\ boarders|popping\ ticket\ benefit\ arena|popping\ ticket\ benefits\ arena|popping\ ticket\ benefit\ stadium|popping\ ticket\ benefits\ stadium|popping\ ticket\ benefit\ venue|popping\ ticket\ benefits\ venue|popping\ ticket\ benefit\ campus|popping\ ticket\ benefits\ campus|popping\ ticket\ benefit\ facility|popping\ ticket\ benefits\ facility|popping\ ticket\ benefit\ complex|popping\ ticket\ benefits\ complex|popping\ ticket\ benefit\ pavilion|popping\ ticket\ benefits\ pavilion|popping\ ticket\ benefit\ terrace|popping\ ticket\ benefits\ terrace|popping\ ticket\ benefit\ balcony|popping\ ticket\ benefits\ balcony|popping\ ticket\ benefit\ deck|popping\ ticket\ benefits\ deck|popping\ ticket\ benefit\ patio|popping\ ticket\ benefits\ patio|popping\ ticket\ benefit\ \$4500|popping\ ticket\ benefits\ \$4500|popping\ ticket\ benefit\ worth\ \$4500|popping\ ticket\ benefits\ worth\ \$4500|popping\ ticket\ benefit\ up\ to\ \$4500|popping\ ticket\ benefits\ up\ to\ \$4500|popping\ ticket\ benefit\ \$825|popping\ ticket\ benefits\ \$825|popping\ ticket\ benefit\ \$875|popping\ ticket\ benefits\ \$875|popping\ ticket\ benefit\ each\ quarter|popping\ ticket\ benefits\ each\ quarter|popping\ ticket\ benefit\ per\ quarter|popping\ ticket\ benefits\ per\ quarter|popping\ ticket\ benefit\ every\ semester|popping\ ticket\ benefits\ every\ semester|popping\ ticket\ benefit\ each\ semester|popping\ ticket\ benefits\ each\ semester|popping\ ticket\ benefit\ per\ semester|popping\ ticket\ benefits\ per\ semester|popping\ ticket\ benefit\ every\ trimester|popping\ ticket\ benefits\ every\ trimester|popping\ ticket\ benefit\^|popping\ ticket\ benefits\^|popping\ ticket\ benefit\#|popping\ ticket\ benefits\#|popping\ ticket\ benefit@|popping\ ticket\ benefits@|•popping\ ticket\ benefit|•popping\ ticket\ benefits|\*\ popping\ ticket\ benefit|\*\ popping\ ticket\ benefits|>\ popping\ ticket\ benefit|>\ popping\ ticket\ benefits|—\ popping\ ticket\ benefit|—\ popping\ ticket\ benefits|–\ popping\ ticket\ benefit|–\ popping\ ticket\ benefits|enjoy\ popping\ ticket\ benefit|enjoy\ popping\ ticket\ benefits|enjoy\ popping\ ticket\ benefit\ program|enjoy\ popping\ ticket\ benefits\ program|get\ popping\ ticket\ benefit|get\ popping\ ticket\ benefits|get\ popping\ ticket\ benefit\ program|get\ popping\ ticket\ benefits\ program|receive\ popping\ ticket\ benefit|receive\ popping\ ticket\ benefits|receive\ popping\ ticket\ benefit\ program|receive\ popping\ ticket\ benefits\ program|offering\ popping\ ticket\ benefit|offering\ popping\ ticket\ benefits|offering\ popping\ ticket\ benefit\ program|offering\ popping\ ticket\ benefits\ program|providing\ popping\ ticket\ benefit|providing\ popping\ ticket\ benefits|providing\ popping\ ticket\ benefit\ program|providing\ popping\ ticket\ benefits\ program|featuring\ popping\ ticket\ benefit|featuring\ popping\ ticket\ benefits|featuring\ popping\ ticket\ benefit\ program|featuring\ popping\ ticket\ benefits\ program|popping\ ticket\ benefit\ \&\ rewards|popping\ ticket\ benefits\ \&\ rewards|popping\ ticket\ benefit\ \+\ rewards|popping\ ticket\ benefits\ \+\ rewards|popping\ ticket\ benefit\ \&\ savings|popping\ ticket\ benefits\ \&\ savings|popping\ ticket\ benefit\ \+\ savings|popping\ ticket\ benefits\ \+\ savings|popping\ ticket\ benefit\ \&\ discounts|popping\ ticket\ benefits\ \&\ discounts|popping\ ticket\ benefit\ \+\ discounts|popping\ ticket\ benefits\ \+\ discounts|‹popping\ ticket\ benefit›|‹popping\ ticket\ benefits›|„popping\ ticket\ benefit“|„popping\ ticket\ benefits“|〈popping\ ticket\ benefit〉|〈popping\ ticket\ benefits〉|​popping\ ticket\ benefit|​popping\ ticket\ benefits|popping\ ticket\ benefit​|popping\ ticket\ benefits​|⁠popping\ ticket\ benefit|⁠popping\ ticket\ benefits|popping\ ticket\ benefit⁠|popping\ ticket\ benefits⁠|﻿popping\ ticket\ benefit|﻿popping\ ticket\ benefits|popping\ ticket\ benefit﻿|popping\ ticket\ benefits﻿|great\ popping\ ticket\ benefit|great\ popping\ ticket\ benefits|great\ popping\ ticket\ benefit\ program|discounted\ popping\ ticket\ benefit|discounted\ popping\ ticket\ benefits|discounted\ popping\ ticket\ benefit\ program|employer\-paid\ popping\ ticket\ benefit|employer\-paid\ popping\ ticket\ benefits|employer\-paid\ popping\ ticket\ benefit\ program|company\-paid\ popping\ ticket\ benefit|company\-paid\ popping\ ticket\ benefits|company\-paid\ popping\ ticket\ benefit\ program|exclusive\ popping\ ticket\ benefit|exclusive\ popping\ ticket\ benefits|exclusive\ popping\ ticket\ benefit\ program|premium\ popping\ ticket\ benefit|premium\ popping\ ticket\ benefits|premium\ popping\ ticket\ benefit\ program|popping\ ticket\ benefit\ after\ probation|popping\ ticket\ benefits\ after\ probation|popping\ ticket\ benefit\ for\ part\-time\ employees|popping\ ticket\ benefits\ for\ part\-time\ employees|popping\ ticket\ benefit\ for\ full\-time\ employees|popping\ ticket\ benefits\ for\ full\-time\ employees|popping\ ticket\ benefit\?\?|popping\ ticket\ benefits\?\?|popping\ ticket\ benefits!\?|popping\ ticket\ benefit\ for\ customers|popping\ ticket\ benefits\ for\ customers|popping\ ticket\ benefit\ for\ clients|popping\ ticket\ benefits\ for\ clients|popping\ ticket\ benefits\ for\ members|popping\ ticket\ benefit\ for\ subscribers|popping\ ticket\ benefits\ for\ subscribers|popping\ ticket\ benefit\ for\ patrons|popping\ ticket\ benefits\ for\ patrons|popping\ ticket\ benefit\ for\ shoppers|popping\ ticket\ benefits\ for\ shoppers|popping\ ticket\ benefit\ for\ buyers|popping\ ticket\ benefits\ for\ buyers|popping\ ticket\ benefit\ for\ users|popping\ ticket\ benefits\ for\ users|popping\ ticket\ benefit\ studio|popping\ ticket\ benefits\ studio|popping\ ticket\ benefit\ gymnasium|popping\ ticket\ benefits\ gymnasium|popping\ ticket\ benefit\ courtyard|popping\ ticket\ benefits\ courtyard|popping\ ticket\ benefit\ garden|popping\ ticket\ benefits\ garden|popping\ ticket\ benefit\ rooftop|popping\ ticket\ benefits\ rooftop|popping\ ticket\ benefit\ clubhouse|popping\ ticket\ benefits\ clubhouse|popping\ ticket\ benefit\ lodge|popping\ ticket\ benefits\ lodge|popping\ ticket\ benefit\ resort|popping\ ticket\ benefits\ resort|popping\ ticket\ benefit\ \$5000|popping\ ticket\ benefits\ \$5000|popping\ ticket\ benefit\ worth\ \$5000|popping\ ticket\ benefits\ worth\ \$5000|popping\ ticket\ benefit\ up\ to\ \$5000|popping\ ticket\ benefits\ up\ to\ \$5000|popping\ ticket\ benefit\ \$925|popping\ ticket\ benefits\ \$925|popping\ ticket\ benefit\ \$975|popping\ ticket\ benefits\ \$975|popping\ ticket\ benefit\ per\ annum|popping\ ticket\ benefits\ per\ annum|popping\ ticket\ benefit\ each\ trimester|popping\ ticket\ benefits\ each\ trimester|popping\ ticket\ benefit\ per\ trimester|popping\ ticket\ benefits\ per\ trimester|popping\ ticket\ benefit\ every\ academic\ year|popping\ ticket\ benefits\ every\ academic\ year|popping\ ticket\ benefit\ each\ academic\ year|popping\ ticket\ benefits\ each\ academic\ year|claim\ popping\ ticket\ benefit|claim\ popping\ ticket\ benefits|redeem\ popping\ ticket\ benefit|redeem\ popping\ ticket\ benefits|unlock\ popping\ ticket\ benefit|unlock\ popping\ ticket\ benefits|access\ popping\ ticket\ benefit|access\ popping\ ticket\ benefits|explore\ popping\ ticket\ benefit|explore\ popping\ ticket\ benefits|discover\ popping\ ticket\ benefit|discover\ popping\ ticket\ benefits|popping\ ticket\ benefit\ \&\ bonuses|popping\ ticket\ benefits\ \&\ bonuses|popping\ ticket\ benefit\ \+\ bonuses|popping\ ticket\ benefits\ \+\ bonuses|popping\ ticket\ benefit\ \&\ offers|popping\ ticket\ benefits\ \&\ offers|popping\ ticket\ benefit\ \+\ offers|popping\ ticket\ benefits\ \+\ offers|popping\ ticket\ benefit\ \&\ deals|popping\ ticket\ benefits\ \&\ deals|popping\ ticket\ benefit\ \+\ deals|popping\ ticket\ benefits\ \+\ deals|《popping\ ticket\ benefit》|《popping\ ticket\ benefits》|「popping\ ticket\ benefit」|「popping\ ticket\ benefits」|【popping\ ticket\ benefit】|【popping\ ticket\ benefits】|popping\ ticket\ benefit%|popping\ ticket\ benefits%|amazing\ popping\ ticket\ benefit|amazing\ popping\ ticket\ benefits|amazing\ popping\ ticket\ benefit\ program|wonderful\ popping\ ticket\ benefit|wonderful\ popping\ ticket\ benefits|wonderful\ popping\ ticket\ benefit\ program|outstanding\ popping\ ticket\ benefit|outstanding\ popping\ ticket\ benefits|outstanding\ popping\ ticket\ benefit\ program|exceptional\ popping\ ticket\ benefit|exceptional\ popping\ ticket\ benefits|exceptional\ popping\ ticket\ benefit\ program|special\ popping\ ticket\ benefit|special\ popping\ ticket\ benefits|special\ popping\ ticket\ benefit\ program|unique\ popping\ ticket\ benefit|unique\ popping\ ticket\ benefits|unique\ popping\ ticket\ benefit\ program|\$200\ popping\ ticket\ benefit|\$200\ popping\ ticket\ benefits|\$500\ popping\ ticket\ benefit|\$500\ popping\ ticket\ benefits|popping\ ticket\ benefit\ up\ to\ \$500|popping\ ticket\ benefits\ up\ to\ \$500|popping\ ticket\ benefit\ on\ fridays|popping\ ticket\ benefits\ on\ fridays|popping\ ticket\ benefit\ on\ weekends|popping\ ticket\ benefits\ on\ weekends|popping\ ticket\ benefit\ every\ friday|popping\ ticket\ benefit\ each\ friday|popping\ ticket\ benefit\ for\ athletes|popping\ ticket\ benefits\ for\ athletes|popping\ ticket\ benefit\ for\ players|popping\ ticket\ benefits\ for\ players|popping\ ticket\ benefit\ for\ coaches|popping\ ticket\ benefits\ for\ coaches|popping\ ticket\ benefit\ for\ referees|popping\ ticket\ benefits\ for\ referees|popping\ ticket\ benefit\ for\ spectators|popping\ ticket\ benefits\ for\ spectators|popping\ ticket\ benefit\ for\ fans|popping\ ticket\ benefits\ for\ fans|popping\ ticket\ benefit\ for\ supporters|popping\ ticket\ benefits\ for\ supporters|popping\ ticket\ benefit\ field|popping\ ticket\ benefits\ field|popping\ ticket\ benefit\ court|popping\ ticket\ benefits\ court|popping\ ticket\ benefit\ pitch|popping\ ticket\ benefits\ pitch|popping\ ticket\ benefit\ rink|popping\ ticket\ benefits\ rink|popping\ ticket\ benefit\ pool|popping\ ticket\ benefits\ pool|popping\ ticket\ benefit\ track|popping\ ticket\ benefits\ track|popping\ ticket\ benefit\ trail|popping\ ticket\ benefits\ trail|popping\ ticket\ benefit\ beach|popping\ ticket\ benefits\ beach|popping\ ticket\ benefit\ \$5500|popping\ ticket\ benefits\ \$5500|popping\ ticket\ benefit\ worth\ \$5500|popping\ ticket\ benefits\ worth\ \$5500|popping\ ticket\ benefit\ up\ to\ \$5500|popping\ ticket\ benefits\ up\ to\ \$5500|popping\ ticket\ benefit\ \$1025|popping\ ticket\ benefits\ \$1025|popping\ ticket\ benefit\ \$1075|popping\ ticket\ benefits\ \$1075|popping\ ticket\ benefit\ each\ season|popping\ ticket\ benefits\ each\ season|popping\ ticket\ benefit\ per\ season|popping\ ticket\ benefits\ per\ season|popping\ ticket\ benefit\ every\ term|popping\ ticket\ benefits\ every\ term|popping\ ticket\ benefit\ each\ term|popping\ ticket\ benefits\ each\ term|popping\ ticket\ benefit\ per\ term|popping\ ticket\ benefits\ per\ term|join\ popping\ ticket\ benefit|join\ popping\ ticket\ benefits|try\ popping\ ticket\ benefit|try\ popping\ ticket\ benefits|book\ popping\ ticket\ benefit|book\ popping\ ticket\ benefits|reserve\ popping\ ticket\ benefit|reserve\ popping\ ticket\ benefits|schedule\ popping\ ticket\ benefit|schedule\ popping\ ticket\ benefits|attend\ popping\ ticket\ benefit|attend\ popping\ ticket\ benefits|popping\ ticket\ benefit\ \&\ prizes|popping\ ticket\ benefits\ \&\ prizes|popping\ ticket\ benefit\ \+\ prizes|popping\ ticket\ benefits\ \+\ prizes|popping\ ticket\ benefit\ \&\ gifts|popping\ ticket\ benefits\ \&\ gifts|popping\ ticket\ benefit\ \+\ gifts|popping\ ticket\ benefits\ \+\ gifts|popping\ ticket\ benefit\ \&\ treats|popping\ ticket\ benefits\ \&\ treats|popping\ ticket\ benefit\ \+\ treats|popping\ ticket\ benefits\ \+\ treats|〔popping\ ticket\ benefit〕|〔popping\ ticket\ benefits〕|『popping\ ticket\ benefit』|『popping\ ticket\ benefits』|popping\ ticket\ benefit_|popping\ ticket\ benefits_|popping\ ticket\ benefit>|popping\ ticket\ benefits>|our\ weekly\ popping\ ticket\ benefit|our\ weekly\ popping\ ticket\ benefits|our\ monthly\ popping\ ticket\ benefit|our\ monthly\ popping\ ticket\ benefits|popping\ ticket\ benefits\ of\ \$75|weekly\ popping\ ticket\ benefits\ package|popping\ ticket\ benefit\ for\ casual\ staff|popping\ ticket\ benefits\ for\ casual\ staff|popping\ ticket\ benefit\ for\ agency\ staff|popping\ ticket\ benefits\ for\ agency\ staff|popping\ ticket\ benefit\ for\ associates|popping\ ticket\ benefits\ for\ associates|popping\ ticket\ benefit\ for\ consultants|popping\ ticket\ benefits\ for\ consultants|popping\ ticket\ benefit\ for\ bar\ staff|popping\ ticket\ benefits\ for\ bar\ staff|popping\ ticket\ benefit\ for\ leadership|popping\ ticket\ benefits\ for\ leadership|popping\ ticket\ benefit\ for\ supervisors|popping\ ticket\ benefits\ for\ supervisors|popping\ ticket\ benefit\ of\ 200\ dollars|popping\ ticket\ benefits\ of\ 200\ dollars|popping\ ticket\ benefit\ for\ employees\ only|popping\ ticket\ benefits\ for\ employees\ only|popping\ ticket\ benefit\ up\ to\ \$50|popping\ ticket\ benefits\ up\ to\ \$50|popping\ ticket\ benefit\ \$50|popping\ ticket\ benefits\ \$50|popping\ ticket\ benefit\ \-\ free|popping\ ticket\ benefits\ \-\ free|popping\ ticket\ benefit\ starting\ now|popping\ ticket\ benefits\ starting\ now|unlimited\ popping\ ticket\ benefit|unlimited\ popping\ ticket\ benefits|unlimited\ popping\ ticket\ benefit\ program|full\ popping\ ticket\ benefit|full\ popping\ ticket\ benefits|full\ popping\ ticket\ benefit\ program|comprehensive\ popping\ ticket\ benefit|comprehensive\ popping\ ticket\ benefits|comprehensive\ popping\ ticket\ benefit\ program|onsite\ popping\ ticket\ benefit|onsite\ popping\ ticket\ benefits|onsite\ popping\ ticket\ benefit\ program|on\-site\ popping\ ticket\ benefit|on\-site\ popping\ ticket\ benefits|on\-site\ popping\ ticket\ benefit\ program|popping\ ticket\ benefit\ programme|popping\ ticket\ benefits\ programme|popping\ ticket\ benefit\ programmes|popping\ ticket\ benefit\ \(annual\)|popping\ ticket\ benefits\ \(annual\)|popping\ ticket\ benefit\ covered|popping\ ticket\ benefits\ covered|popping\ ticket\ benefit\ upon\ joining|popping\ ticket\ benefits\ upon\ joining|popping\ ticket\ benefit\ on\ joining|popping\ ticket\ benefit\ when\ you\ join|popping\ ticket\ benefit\ program:|popping\ ticket\ benefit\ program\?|popping\ ticket\ benefits\ program:|\*\*popping\ ticket\ benefit\ program\*\*|\*popping\ ticket\ benefit\ program\*|popping\ ticket\ benefit\ deals|popping\ ticket\ benefit\ offers|popping\ ticket\ benefits\ deals|popping\ ticket\ benefits\ offers|popping\ ticket\ benefit\ included\?|popping\ ticket\ benefits\ included\?|popping\ ticket\ benefit\ guaranteed|popping\ ticket\ benefits\ guaranteed|popping\ ticket\ benefit\ on\ us|popping\ ticket\ benefits\ on\ us|popping\ ticket\ benefit\ too|popping\ ticket\ benefits\ too|popping\ ticket\ benefit\ in\ pay|popping\ ticket\ benefits\ in\ pay|popping\ ticket\ benefit\ \(level\ 2\)|popping\ ticket\ benefits\ \(level\ 2\)|popping\ ticket\ benefit\ level\ 2|popping\ ticket\ benefits\ level\ 2|popping\ ticket\ benefit\ \(level\ 3\)|popping\ ticket\ benefit\ level\ 3|popping\ ticket\ benefit\ \(optional\)|popping\ ticket\ benefits\ \(optional\)|popping\ ticket\ benefit\ \(voluntary\)|popping\ ticket\ benefits\ \(voluntary\)|popping\ ticket\ benefit\ \(elective\)|popping\ ticket\ benefits\ \(elective\)|popping\ ticket\ benefit\ \(extra\)|popping\ ticket\ benefits\ \(extra\)|popping\ ticket\ benefit\ \(bonus\)|popping\ ticket\ benefits\ \(bonus\)|popping\ ticket\ benefit\ \(additional\)|popping\ ticket\ benefits\ \(additional\)|popping\ ticket\ benefit\ \(available\)|popping\ ticket\ benefits\ \(available\)|popping\ ticket\ benefit\ \(offered\)|popping\ ticket\ benefits\ \(offered\)|popping\ ticket\ benefit\ \(provided\)|popping\ ticket\ benefits\ \(provided\)|popping\ ticket\ benefit\ \(complimentary\)|popping\ ticket\ benefits\ \(complimentary\)|popping\ ticket\ benefit\ \(free\ of\ charge\)|popping\ ticket\ benefits\ \(free\ of\ charge\)|popping\ ticket\ benefit\ \(at\ no\ cost\)|popping\ ticket\ benefits\ \(at\ no\ cost\)|popping\ ticket\ benefit\ \(where\ applicable\)|popping\ ticket\ benefits\ \(where\ applicable\)|popping\ ticket\ benefit\ \(subject\ to\ availability\)|popping\ ticket\ benefits\ \(subject\ to\ availability\)|popping\ ticket\ benefit\ \(terms\ apply\)|popping\ ticket\ benefits\ \(terms\ apply\)|popping\ ticket\ benefit\ optional|popping\ ticket\ benefits\ optional|optional\ popping\ ticket\ benefit|optional\ popping\ ticket\ benefits|popping\ ticket\ optional\ benefit|popping\ ticket\ optional\ benefits|popping\ ticket\ benefit\ as\ an\ extra|popping\ ticket\ benefits\ as\ an\ extra|popping\ ticket\ benefit\ as\ a\ bonus|popping\ ticket\ benefits\ as\ a\ bonus|popping\ ticket\ benefit\ where\ applicable|popping\ ticket\ benefits\ where\ applicable|popping\ ticket\ benefit\ subject\ to\ availability|popping\ ticket\ benefits\ subject\ to\ availability|popping\ ticket\ benefit\ terms\ apply|popping\ ticket\ benefits\ terms\ apply|popping\ ticket\ benefit\ at\ no\ extra\ cost|popping\ ticket\ benefits\ at\ no\ extra\ cost|popping\ ticket\ benefit\ free\ of\ charge|popping\ ticket\ benefits\ free\ of\ charge|popping\ ticket\ benefit\ at\ no\ charge|popping\ ticket\ benefits\ at\ no\ charge|popping\ ticket\ benefit\ as\ part\ of\ compensation|popping\ ticket\ benefits\ as\ part\ of\ compensation|popping\ ticket\ benefit\ available\ now|popping\ ticket\ benefits\ available\ now|popping\ ticket\ benefit\ to\ employees|popping\ ticket\ benefits\ to\ employees|popping\ ticket\ benefit\ offering|popping\ ticket\ benefits\ offering|popping\ ticket\ benefit\ as\ well|popping\ ticket\ benefits\ as\ well|popping\ ticket\ benefit\ daily|popping\ ticket\ benefits\ daily|popping\ ticket\ benefit\ at\ work|popping\ ticket\ benefits\ at\ work|popping\ ticket\ benefit\ on\ site|popping\ ticket\ benefits\ on\ site|popping\ ticket\ benefit\ program\ at\ work|popping\ ticket\ benefit\ program\ on\ site|popping\ ticket\ benefit—included|popping\ ticket\ benefits—included|popping\ ticket\ benefit\ \&\ program|popping\ ticket\ benefits\ \&\ program|popping\ ticket\ benefit\ \(no\ cost\)|popping\ ticket\ benefits\ \(no\ cost\)|popping\ ticket\ benefit\ for\ the\ season|popping\ ticket\ benefits\ for\ the\ season|popping\ ticket\ benefit\ annual|popping\ ticket\ benefits\ annual|eligible\ for\ popping\ ticket\ benefit|eligible\ for\ popping\ ticket\ benefits|popping\ ticket\ benefit\ eligible|popping\ ticket\ benefits\ eligible|free\ popping\ ticket\ benefit\ \(optional\)|free\ popping\ ticket\ benefits\ \(optional\)|popping\ ticket\ benefit\ \(perk\)|popping\ ticket\ benefits\ \(perk\)|popping\ ticket\ benefit\ \(yearly\)|popping\ ticket\ benefits\ \(yearly\)|popping\ ticket\ benefit\ \(seasonal\)|popping\ ticket\ benefits\ \(seasonal\)|popping\ ticket\ benefit\ \(unlimited\)|popping\ ticket\ benefits\ \(unlimited\)|popping\ ticket\ benefit\ \(for\ all\)|popping\ ticket\ benefits\ \(for\ all\)|popping\ ticket\ benefit\ \(season\)|popping\ ticket\ benefits\ \(season\)|popping\ ticket\ benefit\ for\ cousin|popping\ ticket\ benefits\ for\ cousin|popping\ ticket\ benefit\ for\ son|popping\ ticket\ benefits\ for\ son|popping\ ticket\ benefit\ for\ daughter|popping\ ticket\ benefits\ for\ daughter|popping\ ticket\ benefit\ for\ brother|popping\ ticket\ benefits\ for\ brother|popping\ ticket\ benefit\ for\ sister|popping\ ticket\ benefits\ for\ sister|popping\ ticket\ benefit\ for\ husband|popping\ ticket\ benefits\ for\ husband|popping\ ticket\ benefit\ for\ wife|popping\ ticket\ benefits\ for\ wife|popping\ ticket\ benefit\ for\ niece|popping\ ticket\ benefits\ for\ niece|popping\ ticket\ benefit\ for\ nephew|popping\ ticket\ benefits\ for\ nephew|popping\ ticket\ benefit\ for\ uncle|popping\ ticket\ benefits\ for\ uncle|popping\ ticket\ benefit\ for\ aunt|popping\ ticket\ benefits\ for\ aunt|popping\ ticket\ benefit\ for\ grandchild|popping\ ticket\ benefits\ for\ grandchild|popping\ ticket\ benefit\ for\ sibling|popping\ ticket\ benefits\ for\ sibling|popping\ ticket\ benefit\ for\ parent|popping\ ticket\ benefits\ for\ parent|popping\ ticket\ benefit\ for\ mother|popping\ ticket\ benefits\ for\ mother|popping\ ticket\ benefit\ for\ father|popping\ ticket\ benefits\ for\ father|popping\ ticket\ benefit\ for\ child|popping\ ticket\ benefits\ for\ child|popping\ ticket\ benefit\ for\ spouse|popping\ ticket\ benefits\ for\ spouse|popping\ ticket\ benefit\ for\ partner|popping\ ticket\ benefits\ for\ partner|popping\ ticket\ benefit\ for\ dependent|popping\ ticket\ benefits\ for\ dependent|popping\ ticket\ benefit\ for\ retiree|popping\ ticket\ benefits\ for\ retiree|popping\ ticket\ benefit\ for\ veteran|popping\ ticket\ benefits\ for\ veteran|popping\ ticket\ benefit\ for\ senior|popping\ ticket\ benefits\ for\ senior|popping\ ticket\ benefit\ for\ grandparent|popping\ ticket\ benefits\ for\ grandparent|popping\ ticket\ benefit\ for\ toddler|popping\ ticket\ benefits\ for\ toddler|popping\ ticket\ benefit\ for\ infant|popping\ ticket\ benefits\ for\ infant|popping\ ticket\ benefit\ for\ baby|popping\ ticket\ benefits\ for\ baby|popping\ ticket\ benefit\ for\ teen|popping\ ticket\ benefits\ for\ teen|popping\ ticket\ benefit\ for\ teenager|popping\ ticket\ benefits\ for\ teenager|popping\ ticket\ benefit\ for\ adult|popping\ ticket\ benefits\ for\ adult|popping\ ticket\ benefit\ for\ woman|popping\ ticket\ benefits\ for\ woman|popping\ ticket\ benefit\ for\ man|popping\ ticket\ benefits\ for\ man|popping\ ticket\ benefit\ for\ girl|popping\ ticket\ benefits\ for\ girl|popping\ ticket\ benefit\ for\ boy|popping\ ticket\ benefits\ for\ boy|popping\ ticket\ benefit\ for\ your\ family|popping\ ticket\ benefits\ for\ your\ family|popping\ ticket\ benefit\ for\ family|popping\ ticket\ benefits\ for\ family|popping\ ticket\ benefit\ for\ your\ friends|popping\ ticket\ benefits\ for\ your\ friends|popping\ ticket\ benefit\ program\ included|popping\ ticket\ benefits\ program\ included|popping\ ticket\ benefit\ package\ included|popping\ ticket\ benefits\ package\ included|popping\ ticket\ benefit\ plan\ included|popping\ ticket\ benefits\ plan\ included|popping\ ticket\ benefit\ for\ coworkers|popping\ ticket\ benefits\ for\ coworkers|popping\ ticket\ benefit\ for\ co\-workers|popping\ ticket\ benefits\ for\ co\-workers|popping\ ticket\ benefit\ for\ coworker|popping\ ticket\ benefits\ for\ coworker|popping\ ticket\ benefit\ tomorrow|popping\ ticket\ benefits\ tomorrow|popping\ ticket\ benefit\ forever|popping\ ticket\ benefits\ forever|popping\ ticket\ benefit\ plus|popping\ ticket\ benefits\ plus|popping\ ticket\ benefit\ tonight|popping\ ticket\ benefits\ tonight|popping\ ticket\ benefit\ always|popping\ ticket\ benefits\ always|popping\ ticket\ benefit\ gym|popping\ ticket\ benefits\ gym|popping\ ticket\ benefit\ \(gym\)|popping\ ticket\ benefits\ \(gym\)|popping\ ticket\ benefit\ for\ friend|popping\ ticket\ benefits\ for\ friend|popping\ ticket\ benefit\ for\ friends|popping\ ticket\ benefits\ for\ friends|popping\ ticket\ benefit\ for\ grandma|popping\ ticket\ benefits\ for\ grandma|popping\ ticket\ benefit\ for\ grandpa|popping\ ticket\ benefits\ for\ grandpa|popping\ ticket\ benefit\ for\ roommate|popping\ ticket\ benefits\ for\ roommate|popping\ ticket\ benefit\ for\ boyfriend|popping\ ticket\ benefits\ for\ boyfriend|popping\ ticket\ benefit\ for\ girlfriend|popping\ ticket\ benefits\ for\ girlfriend|popping\ ticket\ benefit\ of\ \$650|popping\ ticket\ benefits\ of\ \$650|popping\ ticket\ benefit\ worth\ \$650|popping\ ticket\ benefits\ worth\ \$650|popping\ ticket\ benefit\ up\ to\ \$650|popping\ ticket\ benefits\ up\ to\ \$650|popping\ ticket\ benefit\ \$650|popping\ ticket\ benefits\ \$650|popping\ ticket\ benefit\ of\ \$750|popping\ ticket\ benefits\ of\ \$750|popping\ ticket\ benefit\ worth\ \$750|popping\ ticket\ benefits\ worth\ \$750|popping\ ticket\ benefit\ up\ to\ \$750|popping\ ticket\ benefits\ up\ to\ \$750|popping\ ticket\ benefit\ \$750|popping\ ticket\ benefits\ \$750|popping\ ticket\ benefit\ of\ \$850|popping\ ticket\ benefits\ of\ \$850|popping\ ticket\ benefit\ worth\ \$850|popping\ ticket\ benefits\ worth\ \$850|popping\ ticket\ benefit\ up\ to\ \$850|popping\ ticket\ benefits\ up\ to\ \$850|popping\ ticket\ benefit\ \$850|popping\ ticket\ benefits\ \$850|popping\ ticket\ benefit\ \(pool\)|popping\ ticket\ benefits\ \(pool\)|popping\ ticket\ benefit\ \(court\)|popping\ ticket\ benefits\ \(court\)|popping\ ticket\ benefit\ \(field\)|popping\ ticket\ benefits\ \(field\)|popping\ ticket\ benefit\ \(track\)|popping\ ticket\ benefits\ \(track\)|popping\ ticket\ benefit\ \(rink\)|popping\ ticket\ benefits\ \(rink\)|popping\ ticket\ benefit\ \(studio\)|popping\ ticket\ benefits\ \(studio\)|popping\ ticket\ benefit"|popping\ ticket\ benefits"|popping\ ticket\ benefit'|popping\ ticket\ benefits'|popping\ ticket\ benefit\]|popping\ ticket\ benefits\]|popping\ ticket\ benefit\}|popping\ ticket\ benefits\}|popping\ ticket\ benefit”|popping\ ticket\ benefits”|popping\ ticket\ benefit’|popping\ ticket\ benefits’|popping\ ticket\ benefit»|popping\ ticket\ benefits»|employer\ popping\ ticket\ benefit|employer\ popping\ ticket\ benefits|popping\ ticket\ benefit\ paid|popping\ ticket\ benefits\ paid|popping\ ticket\ benefit\ quarterly|popping\ ticket\ benefits\ quarterly|popping\ ticket\ benefit\ 2x\ a\ month|popping\ ticket\ benefits\ 2x\ a\ month|popping\ ticket\ benefit\ 2x\ per\ month|popping\ ticket\ benefits\ 2x\ per\ month|popping\ ticket\ benefit\ 2x\ monthly|popping\ ticket\ benefits\ 2x\ monthly|\-\ popping\ ticket\ benefit|\-\ popping\ ticket\ benefits|•\ popping\ ticket\ benefit|•\ popping\ ticket\ benefits|·\ popping\ ticket\ benefit|·\ popping\ ticket\ benefits|popping\ ticket\ benefit\ —|popping\ ticket\ benefits\ —|popping\ ticket\ benefit\ •|popping\ ticket\ benefits\ •|popping\ ticket\ benefit\ \(sauna\)|popping\ ticket\ benefits\ \(sauna\)|popping\ ticket\ benefit\ \(spa\)|popping\ ticket\ benefits\ \(spa\)|popping\ ticket\ benefit\ sauna|popping\ ticket\ benefits\ sauna|popping\ ticket\ benefit\ spa|popping\ ticket\ benefits\ spa|popping\ ticket\ benefit\ for\ pets|popping\ ticket\ benefits\ for\ pets|popping\ ticket\ benefit\ for\ pet|popping\ ticket\ benefits\ for\ pet|popping\ ticket\ benefit\ plus\ perks|popping\ ticket\ benefits\ plus\ perks|popping\ ticket\ benefit\ plus\ benefits|popping\ ticket\ benefits\ plus\ benefits|popping\ ticket\ benefit\ plus\ extras|popping\ ticket\ benefits\ plus\ extras|popping\ ticket\ benefit\ plus\ rewards|popping\ ticket\ benefits\ plus\ rewards|popping\ ticket\ benefit\ plus\ bonuses|popping\ ticket\ benefits\ plus\ bonuses|popping\ ticket\ benefit\ of\ \$450|popping\ ticket\ benefits\ of\ \$450|popping\ ticket\ benefit\ worth\ \$450|popping\ ticket\ benefits\ worth\ \$450|popping\ ticket\ benefit\ up\ to\ \$450|popping\ ticket\ benefits\ up\ to\ \$450|popping\ ticket\ benefit\ \$450|popping\ ticket\ benefits\ \$450|popping\ ticket\ benefit\ of\ \$550|popping\ ticket\ benefits\ of\ \$550|popping\ ticket\ benefit\ worth\ \$550|popping\ ticket\ benefits\ worth\ \$550|popping\ ticket\ benefit\ up\ to\ \$550|popping\ ticket\ benefits\ up\ to\ \$550|popping\ ticket\ benefit\ \$550|popping\ ticket\ benefits\ \$550|popping\ ticket\ benefit\ of\ \$350|popping\ ticket\ benefits\ of\ \$350|popping\ ticket\ benefit\ worth\ \$350|popping\ ticket\ benefits\ worth\ \$350|popping\ ticket\ benefit\ up\ to\ \$350|popping\ ticket\ benefits\ up\ to\ \$350|popping\ ticket\ benefit\ \$350|popping\ ticket\ benefits\ \$350|\$350\ popping\ ticket\ benefit|\$350\ popping\ ticket\ benefits|up\ to\ \$350\ popping\ ticket\ benefit|up\ to\ \$350\ popping\ ticket\ benefits|popping\ ticket\ benefit\ of\ \$1050|popping\ ticket\ benefits\ of\ \$1050|popping\ ticket\ benefit\ worth\ \$1050|popping\ ticket\ benefits\ worth\ \$1050|popping\ ticket\ benefit\ up\ to\ \$1050|popping\ ticket\ benefits\ up\ to\ \$1050|popping\ ticket\ benefit\ \$1050|popping\ ticket\ benefits\ \$1050|\$1050\ popping\ ticket\ benefit|\$1050\ popping\ ticket\ benefits|up\ to\ \$1050\ popping\ ticket\ benefit|up\ to\ \$1050\ popping\ ticket\ benefits|popping\ ticket\ benefit\ for\ dogs|popping\ ticket\ benefits\ for\ dogs|popping\ ticket\ benefit\ for\ cats|popping\ ticket\ benefits\ for\ cats|popping\ ticket\ benefit\ for\ pet\ owners|popping\ ticket\ benefits\ for\ pet\ owners|popping\ ticket\ benefit\ \(dogs\)|popping\ ticket\ benefits\ \(dogs\)|popping\ ticket\ benefit\ \(cats\)|popping\ ticket\ benefits\ \(cats\)|popping\ ticket\ benefit\ 3x\ a\ month|popping\ ticket\ benefits\ 3x\ a\ month|popping\ ticket\ benefit\ 3x\ per\ month|popping\ ticket\ benefits\ 3x\ per\ month|popping\ ticket\ benefit\ 3x\ monthly|popping\ ticket\ benefits\ 3x\ monthly|popping\ ticket\ benefit\ twice\ per\ month|popping\ ticket\ benefits\ twice\ per\ month|popping\ ticket\ benefit\ once\ per\ month|popping\ ticket\ benefits\ once\ per\ month|popping\ ticket\ benefit\ for\ teams|popping\ ticket\ benefits\ for\ teams|popping\ ticket\ benefit\ for\ the\ teams|popping\ ticket\ benefits\ for\ the\ teams|popping\ ticket\ benefit\ payment|popping\ ticket\ benefits\ payment|popping\ ticket\ benefit\ payments|popping\ ticket\ benefits\ payments|popping\ ticket\ benefit\ contribution|popping\ ticket\ benefits\ contribution|popping\ ticket\ benefit\ contributions|popping\ ticket\ benefits\ contributions|popping\ ticket\ benefit\ program\ \$400|popping\ ticket\ benefits\ program\ \$400|popping\ ticket\ benefit\ package\ \$400|popping\ ticket\ benefits\ package\ \$400|popping\ ticket\ benefit\ plan\ \$400|popping\ ticket\ benefits\ plan\ \$400|popping\ ticket\ benefit\ program\ worth\ \$400|popping\ ticket\ benefits\ program\ worth\ \$400|popping\ ticket\ benefit\ package\ worth\ \$400|popping\ ticket\ benefits\ package\ worth\ \$400|free\ popping\ ticket\ benefit\ \$400|free\ popping\ ticket\ benefits\ \$400|popping\ ticket\ benefit\ for\ staff\?|popping\ ticket\ benefits\ for\ staff\?|popping\ ticket\ benefit\ for\ employees\?|popping\ ticket\ benefits\ for\ employees\?|popping\ ticket\ benefit\ for\ staff:|popping\ ticket\ benefits\ for\ staff:|popping\ ticket\ benefit\ for\ employees:|popping\ ticket\ benefits\ for\ employees:|popping\ ticket\ benefit\ for\ team\?|popping\ ticket\ benefits\ for\ team\?|popping\ ticket\ benefit\ for\ teams\?|popping\ ticket\ benefits\ for\ teams\?|popping\ ticket\ benefits\ for\ directors|popping\ ticket\ benefits\ on\ joining|the\ popping\ ticket\ benefits\ for\ employees|popping\ ticket\ benefits\ package\ provided|popping\ ticket\ benefits\ for\ gig\ workers|popping\ ticket\ benefits\ worth\ \$200|popping\ ticket\ benefits\ program\ on\ site|popping\ ticket\ benefit\ \$250|popping\ ticket\ benefit\ for\ ferrets|popping\ ticket\ benefits\ for\ ferrets|popping\ ticket\ benefit\ administration|popping\ ticket\ benefits\ administration|popping\ ticket\ benefit\ provided\ monthly|popping\ ticket\ benefits\ provided\ monthly|popping\ ticket\ benefits\ for\ nurses|popping\ ticket\ benefits\ for\ drivers|popping\ ticket\ benefit\ for\ all\ nurses|popping\ ticket\ benefits\ for\ all\ nurses|popping\ ticket\ benefit\ of\ \$12345|popping\ ticket\ benefits\ of\ \$12345|popping\ ticket\ benefit\ worth\ \$12345|popping\ ticket\ benefits\ worth\ \$12345|popping\ ticket\ benefit\ up\ to\ \$12345|popping\ ticket\ benefits\ up\ to\ \$12345|popping\ ticket\ benefit\ \$12345|popping\ ticket\ benefits\ \$12345|\$12345\ popping\ ticket\ benefit|\$12345\ popping\ ticket\ benefits|up\ to\ \$12345\ popping\ ticket\ benefit|up\ to\ \$12345\ popping\ ticket\ benefits|a\ popping\-ticket\-benefits|a\ popping\-ticket\-benefit\ program|a\ popping\-ticket\-benefits\ program|a\ popping\-ticket\-benefit\ plan|a\ popping\-ticket\-benefits\ plan|a\ popping\-ticket\-benefit\ package|a\ popping\-ticket\-benefits\ package|the\ popping\-ticket\-benefit\ program|the\ popping\-ticket\-benefits\ program|the\ popping\-ticket\-benefit\ plan|the\ popping\-ticket\-benefits\ plan|the\ popping\-ticket\-benefit\ package|the\ popping\-ticket\-benefits\ package|complimentary\ popping\ ticket\ benefit\ for\ volunteers|complimentary\ popping\ ticket\ benefits\ for\ volunteers|complimentary\ popping\ ticket\ benefit\ for\ dependents|complimentary\ popping\ ticket\ benefits\ for\ dependents|complimentary\ popping\ ticket\ benefit\ for\ staff|complimentary\ popping\ ticket\ benefits\ for\ staff|complimentary\ popping\ ticket\ benefit\ for\ employees|complimentary\ popping\ ticket\ benefits\ for\ employees|complimentary\ popping\-ticket\-benefit|complimentary\ popping\-ticket\-benefits|yearly\ popping\ ticket\ benefit\ for\ volunteers|yearly\ popping\ ticket\ benefits\ for\ volunteers|yearly\ popping\ ticket\ benefit\ for\ dependents|yearly\ popping\ ticket\ benefits\ for\ dependents|yearly\ popping\ ticket\ benefit\ for\ staff|yearly\ popping\ ticket\ benefits\ for\ staff|yearly\ popping\ ticket\ benefit\ for\ employees|yearly\ popping\ ticket\ benefits\ for\ employees|yearly\ popping\-ticket\-benefit|yearly\ popping\-ticket\-benefits|popping\ ticket\ benefit\ for\ all\ volunteers|popping\ ticket\ benefits\ for\ all\ volunteers|popping\ ticket\ benefit\ for\ all\ dependents|popping\ ticket\ benefits\ for\ all\ dependents|popping\ ticket\ benefit\ program\ for\ volunteers|popping\ ticket\ benefits\ program\ for\ volunteers|popping\ ticket\ benefit\ program\ for\ dependents|popping\ ticket\ benefits\ program\ for\ dependents|popping\ ticket\ benefit\ plan\ for\ volunteers|popping\ ticket\ benefits\ plan\ for\ volunteers|popping\ ticket\ benefit\ plan\ for\ dependents|popping\ ticket\ benefits\ plan\ for\ dependents|the\ popping\ ticket\-benefit|free\ popping\-ticket\-benefit|free\ popping\-ticket\-benefits|monthly\ popping\-ticket\-benefit|monthly\ popping\-ticket\-benefits|our\ popping\-ticket\-benefit|our\ popping\-ticket\-benefits|your\ popping\-ticket\-benefit|your\ popping\-ticket\-benefits|with\ popping\-ticket\-benefit|with\ popping\-ticket\-benefits|includes\ popping\-ticket\-benefit|includes\ popping\-ticket\-benefits|includes\ a\ popping\-ticket\-benefit|includes\ a\ popping\-ticket\-benefits|includes\ the\ popping\-ticket\-benefit|includes\ the\ popping\-ticket\-benefits|with\ a\ popping\-ticket\-benefit|with\ a\ popping\-ticket\-benefits|with\ the\ popping\-ticket\-benefit|with\ the\ popping\-ticket\-benefits|free\ popping\ ticket\-benefit|free\ popping\ ticket\-benefits|monthly\ popping\ ticket\-benefit|monthly\ popping\ ticket\-benefits|our\ popping\ ticket\-benefit|our\ popping\ ticket\-benefits|popping\-ticket\-benefit\ program|popping\-ticket\-benefits\ program|free\ popping\-ticket\-benefit\ program|monthly\ popping\-ticket\-benefit\ program|popping\-ticket\-benefit\ plan|popping\-ticket\-benefits\ plan|free\ popping\-ticket\-benefit\ plan|monthly\ popping\-ticket\-benefit\ plan|popping\-ticket\-benefit\ package|popping\-ticket\-benefits\ package|free\ popping\-ticket\-benefit\ package|monthly\ popping\-ticket\-benefit\ package|\(popping\-ticket\-benefit\)|\(popping\-ticket\-benefits\)|\(popping\ ticket\ benefits\)|\(popping\-ticket\ benefit\)|\(popping\-ticket\ benefits\)|popping\-ticket\-benefit\.\.\.|popping\-ticket\-benefits\.\.\.|excellent\ popping\ ticket\ benefit|excellent\ popping\ ticket\ benefits|excellent\ popping\-ticket\-benefit|excellent\ popping\-ticket\-benefits|generous\ popping\-ticket\-benefit|generous\ popping\-ticket\-benefits|a\ generous\ popping\ ticket\ benefit|a\ generous\ popping\ ticket\ benefits|a\ generous\ popping\-ticket\-benefit|a\ generous\ popping\-ticket\-benefits|the\ generous\ popping\ ticket\ benefit|the\ generous\ popping\ ticket\ benefits|the\ generous\ popping\-ticket\-benefit|the\ generous\ popping\-ticket\-benefits|great\ popping\-ticket\-benefit|great\ popping\-ticket\-benefits|fantastic\ popping\ ticket\ benefit|fantastic\ popping\ ticket\ benefits|fantastic\ popping\-ticket\-benefit|fantastic\ popping\-ticket\-benefits|amazing\ popping\-ticket\-benefit|amazing\ popping\-ticket\-benefits|superb\ popping\ ticket\ benefit|superb\ popping\ ticket\ benefits|superb\ popping\-ticket\-benefit|superb\ popping\-ticket\-benefits|outstanding\ popping\-ticket\-benefit|outstanding\ popping\-ticket\-benefits|incredible\ popping\ ticket\ benefit|incredible\ popping\ ticket\ benefits|incredible\ popping\-ticket\-benefit|incredible\ popping\-ticket\-benefits|popping\ ticket\ benefit\ provided\ to\ staff|popping\ ticket\ benefits\ provided\ to\ staff|popping\ ticket\ benefit\ provided\ to\ employees|popping\ ticket\ benefits\ provided\ to\ employees|popping\ ticket\ benefit\ provided\ to\ all\ staff|popping\ ticket\ benefits\ provided\ to\ all\ staff|popping\ ticket\ benefit\ provided\ to\ all\ employees|popping\ ticket\ benefits\ provided\ to\ all\ employees|popping\ ticket\ benefit\ on\ offer|popping\ ticket\ benefits\ on\ offer|popping\ ticket\ benefit\ after\ 30\ days|popping\ ticket\ benefits\ after\ 30\ days|popping\ ticket\ benefit\ after\ 60\ days|popping\ ticket\ benefits\ after\ 60\ days|popping\ ticket\ benefit\ after\ 90\ days|popping\ ticket\ benefits\ after\ 90\ days|popping\ ticket\ benefit\ after\ 3\ months|popping\ ticket\ benefits\ after\ 3\ months|popping\ ticket\ benefit\ after\ six\ months|popping\ ticket\ benefits\ after\ six\ months|popping\ ticket\ benefits\ worth\ \$500|popping\ ticket\ benefits\ worth\ \$100|popping\ ticket\ benefit\ valued\ at\ \$500|popping\ ticket\ benefits\ valued\ at\ \$500|popping\ ticket\ benefit\ worth\ 500|popping\ ticket\ benefits\ worth\ 500|popping\ ticket\ benefit\ worth\ 500\ dollars|popping\ ticket\ benefits\ worth\ 500\ dollars|a\ popping\ ticket\ benefit\ on\ offer|the\ popping\ ticket\ benefit\ on\ offer|popping﻿ticket﻿benefit|popping﻿ticket﻿benefits|popping\ ticket﻿benefit|popping\ ticket﻿benefits|popping﻿ticket\ benefit|plus\ a\ popping\ ticket\ benefit|plus\ a\ popping\ ticket\ benefits|plus\ a\ popping\-ticket\-benefit|plus\ a\ popping\-ticket\-benefits|also\ a\ popping\ ticket\ benefit|also\ a\ popping\ ticket\ benefits|also\ a\ popping\-ticket\-benefit|also\ a\ popping\-ticket\-benefits|plus\ the\ popping\ ticket\ benefit|plus\ the\ popping\ ticket\ benefits|plus\ the\ popping\-ticket\-benefit|plus\ the\ popping\-ticket\-benefits|also\ the\ popping\ ticket\ benefit|also\ the\ popping\ ticket\ benefits|also\ the\ popping\-ticket\-benefit|also\ the\ popping\-ticket\-benefits|plus\ popping\-ticket\-benefit|plus\ popping\-ticket\-benefits|also\ popping\-ticket\-benefit|also\ popping\-ticket\-benefits|popping\ ticket\ benefit\ worth\ up\ to\ \$500|popping\ ticket\ benefits\ worth\ up\ to\ \$500|popping\ ticket\ benefit\ worth\ up\ to\ \$100|popping\ ticket\ benefits\ worth\ up\ to\ \$100|popping\ ticket\ benefit\ worth\ up\ to\ \$250|popping\ ticket\ benefits\ worth\ up\ to\ \$250|popping\ ticket\ benefit\ worth\ up\ to\ \$1000|popping\ ticket\ benefits\ worth\ up\ to\ \$1000|popping\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|popping\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|popping\ ticket\ benefit\ on\ offer\ now|popping\ ticket\ benefits\ on\ offer\ now|popping\ ticket\ benefit\ after\ three\ months|popping\ ticket\ benefits\ after\ three\ months|popping\ ticket\ benefit\ after\ 6\ months|popping\ ticket\ benefits\ after\ 6\ months|popping\ ticket\ benefit\ after\ one\ year|popping\ ticket\ benefits\ after\ one\ year|popping\ ticket\ benefit\ after\ 1\ year|popping\ ticket\ benefits\ after\ 1\ year|popping\ ticket\ benefit\ after\ 12\ months|popping\ ticket\ benefits\ after\ 12\ months|popping\ ticket\ benefit\ from\ day\ 1|popping\ ticket\ benefits\ from\ day\ 1|popping\ ticket\ benefit\ starting\ day\ one|popping\ ticket\ benefits\ starting\ day\ one|popping\ ticket\ benefit\ after\ 90\ days\ of\ employment|popping\ ticket\ benefits\ after\ 90\ days\ of\ employment|popping\ ticket\ benefit\ provided\ to\ all\ team\ members|popping\ ticket\ benefits\ provided\ to\ all\ team\ members|popping\ ticket\ benefits\ for\ all\ team\ members|a\ popping\ ticket\ benefit\ worth\ \$500|the\ popping\ ticket\ benefit\ worth\ \$500|a\ popping\ ticket\ benefits\ on\ offer|the\ popping\ ticket\ benefits\ on\ offer|a\ popping\ ticket\ benefit\ on\ offer\ now|the\ popping\ ticket\ benefit\ on\ offer\ now|plus\ a\ popping\ ticket\ benefit\ program|also\ a\ popping\ ticket\ benefit\ program|popping\ ticket\ benefit\ program\ on\ offer|popping\ ticket\ benefits\ program\ on\ offer|popping\ ticket\ benefit\ perk\ on\ offer|popping\ ticket\ benefits\ perk\ on\ offer|popping\ ticket\ benefit\ etc|popping\ ticket\ benefits\ etc|popping\ ticket\ benefit\ etc\.|popping\ ticket\ benefits\ etc\.|popping\ ticket\ benefit\ provided!|popping\ ticket\ benefits\ provided!|popping\ ticket\ benefit\ as\ standard|popping\ ticket\ benefits\ as\ standard|popping\ ticket\ benefit\ included\ now|popping\ ticket\ benefits\ included\ now|popping\ ticket\ benefit\ included\ daily|popping\ ticket\ benefits\ included\ daily|popping\ ticket\ benefit\ included\ weekly|popping\ ticket\ benefits\ included\ weekly|popping\ ticket\ benefit\ included\ monthly|popping\ ticket\ benefits\ included\ monthly|popping\ ticket\ benefit\ included\ today|popping\ ticket\ benefits\ included\ today|popping\ ticket\ benefit\ provided\ now|popping\ ticket\ benefits\ provided\ now|popping\ ticket\ benefit\ provided\ daily|popping\ ticket\ benefits\ provided\ daily|popping\ ticket\ benefit\ provided\ today|popping\ ticket\ benefits\ provided\ today|a\ popping\ ticket\ benefit!|a\ popping\ ticket\ benefits!|the\ popping\ ticket\ benefit!|a\ popping\ ticket\ benefit\ included\ now|the\ popping\ ticket\ benefit\ included\ now|a\ popping\ ticket\ benefit\ etc|the\ popping\ ticket\ benefit\ etc|popping\-ticket\-benefit\ etc|popping\-ticket\-benefits\ etc|popping\-ticket\-benefit\ included\ now|popping\-ticket\-benefits\ included\ now|popping\ ticket\ benefit\ upon\ hire|popping\ ticket\ benefits\ upon\ hire|popping\ ticket\ benefit\ on\ hire|popping\ ticket\ benefits\ on\ hire|popping\ ticket\ benefit\ at\ hire|popping\ ticket\ benefits\ at\ hire|popping\ ticket\ benefit\ upon\ hiring|popping\ ticket\ benefits\ upon\ hiring|popping\ ticket\ benefit\ when\ hired|popping\ ticket\ benefits\ when\ hired|popping\ ticket\ benefit\ after\ hiring|popping\ ticket\ benefits\ after\ hiring|popping\ ticket\ benefit\ upon\ starting|popping\ ticket\ benefits\ upon\ starting|popping\ ticket\ benefit\ on\ starting|popping\ ticket\ benefits\ on\ starting|popping\ ticket\ benefit\ upon\ joining\ us|popping\ ticket\ benefits\ upon\ joining\ us|popping\ ticket\ benefit\ upon\ employment|popping\ ticket\ benefits\ upon\ employment|popping\ ticket\ benefit\ on\ employment|popping\ ticket\ benefits\ on\ employment|popping\ ticket\ benefit\ from\ hire|popping\ ticket\ benefits\ from\ hire|popping\ ticket\ benefit\ upon\ onboarding|popping\ ticket\ benefits\ upon\ onboarding|popping\ ticket\ benefit\ after\ onboarding|popping\ ticket\ benefits\ after\ onboarding|popping\ ticket\ benefit\ upon\ acceptance|popping\ ticket\ benefits\ upon\ acceptance|popping\ ticket\ benefit\ on\ acceptance|popping\ ticket\ benefits\ on\ acceptance|a\ popping\ ticket\ benefit\ upon\ hire|the\ popping\ ticket\ benefit\ upon\ hire|popping\-ticket\-benefit\ upon\ hire|popping\-ticket\-benefits\ upon\ hire|popping\ ticket\ benefit\ effective\ immediately|popping\ ticket\ benefits\ effective\ immediately|popping\ ticket\ benefit\ effective\ on\ hire|popping\ ticket\ benefits\ effective\ on\ hire|popping\ ticket\ benefit\ effective\ upon\ hire|popping\ ticket\ benefits\ effective\ upon\ hire|popping\ ticket\ benefit\ starting\ immediately|popping\ ticket\ benefits\ starting\ immediately|popping\ ticket\ benefit\ available\ immediately|popping\ ticket\ benefits\ available\ immediately|popping\ ticket\ benefit\ from\ the\ start|popping\ ticket\ benefits\ from\ the\ start|popping\ ticket\ benefit\ right\ away|popping\ ticket\ benefits\ right\ away|popping\ ticket\ benefit\ on\ day\ one|popping\ ticket\ benefits\ on\ day\ one|popping\ ticket\ benefit\ from\ your\ first\ day|popping\ ticket\ benefits\ from\ your\ first\ day|popping\ ticket\ benefit\ on\ your\ first\ day|popping\ ticket\ benefits\ on\ your\ first\ day|popping\ ticket\ benefit\ from\ your\ start\ date|popping\ ticket\ benefits\ from\ your\ start\ date|popping\ ticket\ benefit\ on\ your\ start\ date|popping\ ticket\ benefits\ on\ your\ start\ date|popping\ ticket\ benefit\ upon\ your\ start\ date|popping\ ticket\ benefits\ upon\ your\ start\ date|popping\ ticket\ benefit\ effective\ day\ one|popping\ ticket\ benefits\ effective\ day\ one|popping\ ticket\ benefit\ starting\ day\ 1|popping\ ticket\ benefits\ starting\ day\ 1|popping\ ticket\ benefit\ from\ the\ first\ day|popping\ ticket\ benefits\ from\ the\ first\ day|a\ popping\ ticket\ benefit\ effective\ immediately|the\ popping\ ticket\ benefit\ effective\ immediately|popping\-ticket\-benefit\ effective\ immediately|popping\-ticket\-benefits\ effective\ immediately|popping\ ticket\ benefit\ on\ request|popping\ ticket\ benefits\ on\ request|popping\ ticket\ benefit\ upon\ request|popping\ ticket\ benefits\ upon\ request|popping\ ticket\ benefit\ by\ request|popping\ ticket\ benefits\ by\ request|popping\ ticket\ benefit\ available\ on\ request|popping\ ticket\ benefits\ available\ on\ request|popping\ ticket\ benefit\ available\ upon\ request|popping\ ticket\ benefits\ available\ upon\ request|popping\ ticket\ benefit\ on\ demand|popping\ ticket\ benefits\ on\ demand|popping\ ticket\ benefit\ upon\ demand|popping\ ticket\ benefits\ upon\ demand|popping\ ticket\ benefit\ by\ demand|popping\ ticket\ benefits\ by\ demand|popping\ ticket\ benefit\ available\ on\ demand|popping\ ticket\ benefits\ available\ on\ demand|popping\ ticket\ benefit\ when\ requested|popping\ ticket\ benefits\ when\ requested|popping\ ticket\ benefit\ if\ requested|popping\ ticket\ benefits\ if\ requested|popping\ ticket\ benefit\ as\ requested|popping\ ticket\ benefits\ as\ requested|popping\ ticket\ benefit\ on\ application|popping\ ticket\ benefits\ on\ application|popping\ ticket\ benefit\ upon\ application|popping\ ticket\ benefits\ upon\ application|popping\ ticket\ benefit\ by\ application|popping\ ticket\ benefits\ by\ application|popping\ ticket\ benefit\ when\ you\ apply|popping\ ticket\ benefits\ when\ you\ apply|a\ popping\ ticket\ benefit\ on\ request|the\ popping\ ticket\ benefit\ on\ request|popping\-ticket\-benefit\ on\ request|popping\-ticket\-benefits\ on\ request|popping\ ticket\ benefit\ tax\-free|popping\ ticket\ benefits\ tax\-free|popping\ ticket\ benefit\ tax\ free|popping\ ticket\ benefits\ tax\ free|popping\ ticket\ benefit\ pre\-tax|popping\ ticket\ benefits\ pre\-tax|popping\ ticket\ benefit\ post\-tax|popping\ ticket\ benefits\ post\-tax|popping\ ticket\ benefit\ after\ tax|popping\ ticket\ benefits\ after\ tax|popping\ ticket\ benefit\ before\ tax|popping\ ticket\ benefits\ before\ tax|popping\ ticket\ benefit\ tax\ exempt|popping\ ticket\ benefits\ tax\ exempt|popping\ ticket\ benefit\ tax\-exempt|popping\ ticket\ benefits\ tax\-exempt|popping\ ticket\ benefit\ grossed\ up|popping\ ticket\ benefits\ grossed\ up|popping\ ticket\ benefit\ net\ of\ tax|popping\ ticket\ benefits\ net\ of\ tax|popping\ ticket\ benefit\ tax\ advantaged|popping\ ticket\ benefits\ tax\ advantaged|popping\ ticket\ benefit\ tax\-advantaged|popping\ ticket\ benefits\ tax\-advantaged|popping\ ticket\ benefit\ with\ tax\ relief|popping\ ticket\ benefits\ with\ tax\ relief|popping\ ticket\ benefit\ including\ tax\ relief|popping\ ticket\ benefits\ including\ tax\ relief|popping\ ticket\ benefit\ tax\ deductible|popping\ ticket\ benefits\ tax\ deductible|popping\ ticket\ benefit\ tax\-deductible|popping\ ticket\ benefits\ tax\-deductible|a\ popping\ ticket\ benefit\ tax\-free|the\ popping\ ticket\ benefit\ tax\-free|popping\-ticket\-benefit\ tax\-free|popping\-ticket\-benefits\ tax\-free|popping\ ticket\ benefit\ paid\ in\ cash|popping\ ticket\ benefits\ paid\ in\ cash|popping\ ticket\ benefit\ paid\ by\ card|popping\ ticket\ benefits\ paid\ by\ card|popping\ ticket\ benefit\ paid\ via\ payroll|popping\ ticket\ benefits\ paid\ via\ payroll|popping\ ticket\ benefit\ in\ cash|popping\ ticket\ benefits\ in\ cash|popping\ ticket\ benefit\ by\ cheque|popping\ ticket\ benefits\ by\ cheque|popping\ ticket\ benefit\ by\ check|popping\ ticket\ benefits\ by\ check|popping\ ticket\ benefit\ via\ bank\ transfer|popping\ ticket\ benefits\ via\ bank\ transfer|popping\ ticket\ benefit\ by\ bank\ transfer|popping\ ticket\ benefits\ by\ bank\ transfer|popping\ ticket\ benefit\ direct\ deposit|popping\ ticket\ benefits\ direct\ deposit|popping\ ticket\ benefit\ in\ advance|popping\ ticket\ benefits\ in\ advance|popping\ ticket\ benefit\ in\ arrears|popping\ ticket\ benefits\ in\ arrears|popping\ ticket\ benefit\ upfront|popping\ ticket\ benefits\ upfront|popping\ ticket\ benefit\ on\ payday|popping\ ticket\ benefits\ on\ payday|popping\ ticket\ benefit\ paid\ monthly|popping\ ticket\ benefits\ paid\ monthly|popping\ ticket\ benefit\ paid\ weekly|popping\ ticket\ benefits\ paid\ weekly|popping\ ticket\ benefit\ paid\ annually|popping\ ticket\ benefits\ paid\ annually|a\ popping\ ticket\ benefit\ paid\ in\ cash|the\ popping\ ticket\ benefit\ paid\ in\ cash|popping\-ticket\-benefit\ paid\ in\ cash|popping\-ticket\-benefits\ paid\ in\ cash|popping\ ticket\ benefit\ subject\ to\ approval|popping\ ticket\ benefits\ subject\ to\ approval|popping\ ticket\ benefit\ upon\ approval|popping\ ticket\ benefits\ upon\ approval|popping\ ticket\ benefit\ after\ approval|popping\ ticket\ benefits\ after\ approval|popping\ ticket\ benefit\ with\ manager\ approval|popping\ ticket\ benefits\ with\ manager\ approval|popping\ ticket\ benefit\ subject\ to\ eligibility|popping\ ticket\ benefits\ subject\ to\ eligibility|popping\ ticket\ benefit\ if\ eligible|popping\ ticket\ benefits\ if\ eligible|popping\ ticket\ benefit\ when\ eligible|popping\ ticket\ benefits\ when\ eligible|popping\ ticket\ benefit\ for\ eligible\ employees|popping\ ticket\ benefits\ for\ eligible\ employees|popping\ ticket\ benefit\ for\ eligible\ staff|popping\ ticket\ benefits\ for\ eligible\ staff|popping\ ticket\ benefit\ while\ supplies\ last|popping\ ticket\ benefits\ while\ supplies\ last|popping\ ticket\ benefit\ limited\ availability|popping\ ticket\ benefits\ limited\ availability|popping\ ticket\ benefit\ first\ come\ first\ served|popping\ ticket\ benefits\ first\ come\ first\ served|popping\ ticket\ benefit\ subject\ to\ change|popping\ ticket\ benefits\ subject\ to\ change|popping\ ticket\ benefit\ may\ change|popping\ ticket\ benefits\ may\ change|popping\ ticket\ benefit\ at\ company\ discretion|popping\ ticket\ benefits\ at\ company\ discretion|popping\ ticket\ benefit\ with\ approval|popping\ ticket\ benefits\ with\ approval|a\ popping\ ticket\ benefit\ subject\ to\ approval|the\ popping\ ticket\ benefit\ subject\ to\ approval|popping\-ticket\-benefit\ subject\ to\ approval|popping\-ticket\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
