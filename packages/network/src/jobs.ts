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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:duathlon\ credit\ benefit|duathlon\ credit\ benefit\ program|duathlon\ credit\ provided\ benefit|duathlon\ credit\ allowance\ benefit|duathlon\ credit\ stipend\ benefit|duathlon\ credit\ coverage\ benefit|duathlon\ credit\ perk\ benefit\ program|duathlon\ credit\ access\ benefit\ program|duathlon\ credit\ benefit\ provided|employee\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\ program\ provided|duathlon\ credit\ benefits|duathlon\ credit\ benefit\ included|duathlon\ credit\ benefit\ package|includes\ duathlon\ credit\ benefit|free\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\-program|duathlon\-credit\ benefit\-program|duathlon\ credit\ benefit\ plan|duathlon\ credit\ benefit\ offered|duathlon\ credit\ benefits\ program|duathlon\ credit\-benefit|duathlon\-credit\ benefit|duathlon\-credit\-benefit|duathlon\ credit\-benefit\ program|duathlon\ credit\ benefits\ package|employee\ duathlon\ credit\ benefits|duathlon\ credit\ benefits\ included|duathlon\-credit\ benefits|duathlon\ credit\ benefits\ plan|duathlon\ credit\ benefits\ offered|includes\ duathlon\ credit\ benefits|free\ duathlon\ credit\ benefits|a\ duathlon\ credit\ benefit|the\ duathlon\ credit\ benefit|\(duathlon\ credit\ benefit\)|duathlon\ credit\ benefit\?|duathlon\ credit\ benefit:|duathlon–credit\ benefit|a\ duathlon\ credit\ benefits|the\ duathlon\ credit\ benefits|free\ duathlon\ credit\ benefits\ program|includes\ duathlon\ credit\ benefit\ program|free\ duathlon\ credit\ benefit\ program|duathlon\ credit\ benefit\ available|duathlon\ credit\ benefits\ available|our\ duathlon\ credit\ benefit|with\ duathlon\ credit\ benefit|duathlon\ credit–benefit|duathlon\ credit\ benefit\ for\ employees|duathlon\ credit\ benefits\ for\ employees|duathlon\ credit\ benefit\ for\ staff|duathlon\ credit\ benefits\ for\ staff|duathlon\ credit\ benefit\ for\ all\ staff|duathlon\ credit\ benefits\ for\ all\ staff|duathlon—credit\ benefit|duathlon\ credit—benefit|duathlon—credit\ benefits|duathlon\ credit—benefits|duathlon–credit\ benefits|duathlon\ credit–benefits|duathlon\ credit\-benefits|duathlon\-credit\-benefits|duathlon\ credit\-benefits\ program|duathlon\-credit\ benefits\ program|duathlon\ credit\ benefit\ for\ all\ employees|duathlon\ credit\ benefits\ for\ all\ employees|duathlon\-credit\ benefit\ program|duathlon\-credit\ benefit\ plan|duathlon\-credit\ benefits\ plan|duathlon\ credit\ benefit\ programs|duathlon\ credit\ benefits\ programs|duathlon\ credit\ benefits\-program|duathlon–credit\ benefit\ program|duathlon—credit\ benefit\ program|a\ duathlon\ credit\ benefit\ program|the\ duathlon\ credit\ benefit\ program|a\ duathlon\ credit\ benefits\ program|duathlon–credit–benefit|duathlon–credit–benefits|duathlon—credit—benefit|duathlon\ credit\ benefit\ for\ team|duathlon\ credit\ benefits\ for\ team|duathlon\ credit\ benefit\ for\ the\ team|duathlon\ credit\ benefits\ for\ the\ team|including\ duathlon\ credit\ benefit|including\ duathlon\ credit\ benefits|includes\ a\ duathlon\ credit\ benefit|includes\ the\ duathlon\ credit\ benefit|including\ a\ duathlon\ credit\ benefit|including\ the\ duathlon\ credit\ benefit|your\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\ packages|duathlon\ credit\ benefit\ plans|duathlon\ credit\ benefits\ packages|duathlon\ credit\ benefits\ plans|duathlon\ credit\ benefit\ for\ everyone|duathlon\ credit\ benefits\ for\ everyone|duathlon\ credit\ benefit\ for\ members|duathlon\ credit\ benefit\ for\ workers|duathlon—credit—benefits|duathlon\ credit\ benefit\ for\ team\ members|duathlon\ credit\ benefit\ for\ colleagues|duathlon\ credit\ benefits\ for\ colleagues|duathlon\ credit\ benefit\ for\ teammates|duathlon\ credit\ benefits\ for\ teammates|duathlon\ credit\ benefits\ for\ workers|duathlon\ credit\ benefit\ for\ all\ workers|duathlon\ credit\ benefit\ for\ personnel|duathlon\ credit\ benefits\ for\ personnel|duathlon\ credit\ benefits\ for\ all\ workers|duathlon\ credit\ benefits\ for\ all\ members|duathlon\ credit\ benefit\ for\ all\ members|duathlon\ credit\ benefit\ program\ for\ employees|duathlon\ credit\ benefits\ program\ for\ employees|duathlon\ credit\ benefit\ plan\ for\ staff|duathlon\ credit\ benefits\ plan\ for\ staff|duathlon\ credit\ benefit\ program\ for\ staff|duathlon\ credit\ benefit\ plan\ for\ employees|duathlon\ credit\ benefits\ program\ for\ staff|duathlon\ credit\ benefits\ plan\ for\ employees|duathlon\ credit\ benefit\ for\ our\ staff|duathlon\ credit\ benefits\ for\ our\ staff|duathlon\ credit\ benefit\ for\ our\ team|duathlon\ credit\ benefits\ for\ our\ team|duathlon\ credit\ benefit\ for\ our\ employees|employee\ duathlon\ credit\ benefit\ program|employee\ duathlon\ credit\ benefits\ program|employee\ duathlon\ credit\ benefit\ plan|employees\ duathlon\ credit\ benefit\ program|staff\ duathlon\ credit\ benefit\ program|monthly\ duathlon\ credit\ benefit|monthly\ duathlon\ credit\ benefits|monthly\ duathlon\ credit\ benefit\ program|monthly\ duathlon\ credit\ benefits\ program|monthly\ duathlon\ credit\ benefit\ plan|monthly\ duathlon\ credit\ benefits\ plan|free\ duathlon\ credit\ benefit\ plan|free\ duathlon\ credit\ benefits\ plan|duathlon\ credit\ benefit\ plan\ provided|duathlon\ credit\ benefits\ plan\ provided|duathlon\ credit\ benefit\ package\ provided|our\ duathlon\ credit\ benefits|duathlon\-credit\ benefit\ for\ staff|duathlon\-credit\ benefits\ for\ staff|duathlon\-credit\ benefit\ for\ employees|duathlon\-credit\ benefit\ for\ team|duathlon\-credit\ benefit\ for\ all\ employees|duathlon\-credit\ benefit\ for\ all\ staff|duathlon\ credit\ benefit\ for\ contractors|duathlon\ credit\ benefits\ for\ contractors|duathlon\ credit\ benefit\ scheme|duathlon\ credit\ benefits\ scheme|a\ duathlon\-credit\-benefit|a\ duathlon\-credit\ benefit|a\ duathlon\ credit\-benefit|the\ duathlon\-credit\-benefit|the\ duathlon\-credit\ benefits|the\ duathlon\ credit\-benefits|the\ duathlon\-credit\-benefits|duathlon\-credit\ benefits\ programs|duathlon\-credit\-benefits\ programs|duathlon\ credit\-benefits\ programs|annual\ duathlon\ credit\ benefit|annual\ duathlon\ credit\ benefits|annual\ duathlon\ credit\ benefit\ program|annual\ duathlon\ credit\ benefit\ plan|duathlon\ credit\ benefit\ for\ interns|duathlon\ credit\ benefits\ for\ interns|duathlon\ credit\ benefit\ program\ for\ interns|generous\ duathlon\ credit\ benefit|generous\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ for\ you|duathlon\ credit\ benefits\ for\ you|with\ a\ duathlon\ credit\ benefit|with\ a\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ program\ for\ team|duathlon\ credit\ benefits\ program\ for\ team|duathlon\ credit\ benefit\ plan\ for\ team|duathlon\ credit\ benefits\ plan\ for\ team|duathlon\ credit\ benefit\ program\ for\ the\ team|duathlon\ credit\ benefit\ plan\ for\ the\ team|duathlon\ credit\ benefit\ program\ for\ our\ team|duathlon\ credit\ benefit\ plan\ for\ our\ team|duathlon\ credit\ benefit\ package\ for\ team|duathlon\ credit\ benefits\ package\ for\ team|duathlon\ credit\ benefit\ programs\ for\ team|duathlon\ credit\ benefit\ plans\ for\ team|duathlon\ credit\ benefit\ for\ new\ hires|duathlon\ credit\ benefits\ for\ new\ hires|duathlon\ credit\ benefit\ program\ for\ new\ hires|quarterly\ duathlon\ credit\ benefit|quarterly\ duathlon\ credit\ benefits|quarterly\ duathlon\ credit\ benefit\ program|quarterly\ duathlon\ credit\ benefit\ plan|duathlon\ credits\ benefit|duathlon\ credits\ benefits|duathlon\ credit\ benefit\ monthly|duathlon\ credit\ benefits\ monthly|wellness\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\.\.\.|duathlon\ credit\ benefit\ program\ for\ all\ employees|duathlon\ credit\ benefit\ plan\ for\ all\ staff|duathlon\ credit\ benefit\ package\ for\ employees|duathlon\ credit\ benefit\ program\ for\ contractors|duathlon\ credit\ benefit\ scheme\ for\ employees|duathlon\ credit\ benefit\ for\ all\ team\ members|duathlon\ credit\ benefit\ available\ for\ employees|duathlon\ credit\ benefit\ included\ for\ staff|duathlon\ credit\ benefit\ stipend|duathlon\ credit\ benefit\ of\ \$100|duathlon\ credit\ benefits\ program\ for\ all\ employees|duathlon\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ duathlon\ credit\ benefit|free\ monthly\ duathlon\ credit\ benefits|monthly\ free\ duathlon\ credit\ benefit|free\ weekly\ duathlon\ credit\ benefit|free\ annual\ duathlon\ credit\ benefit|free\ quarterly\ duathlon\ credit\ benefit|weekly\ duathlon\ credit\ benefit|weekly\ duathlon\ credit\ benefits|daily\ duathlon\ credit\ benefit|daily\ duathlon\ credit\ benefits|generous\ duathlon\ credit\ benefit\ program|generous\ duathlon\ credit\ benefits\ program|generous\ duathlon\ credit\ benefit\ plan|generous\ duathlon\ credit\ benefit\ package|monthly\ duathlon\ credit\ benefit\ package|monthly\ duathlon\ credit\ benefits\ package|annual\ duathlon\ credit\ benefit\ package|quarterly\ duathlon\ credit\ benefit\ package|weekly\ duathlon\ credit\ benefit\ package|monthly\ duathlon\ credit\ stipend\ benefit|duathlon\ credit\ benefit\ entitlement|duathlon\ credit\ benefits\ entitlement|duathlon\ credit\ benefit\ offer|duathlon\ credit\ benefits\ offer|duathlon\ credit\ benefit\ perk|duathlon\ credit\ benefits\ perk|duathlon\ credit\ benefit\ available\ for\ staff|duathlon\ credit\ benefit\ \(included\)|duathlon\ credit\ benefits\ \(included\)|free\ duathlon\ credit\ benefit\ for\ staff|free\ duathlon\ credit\ benefits\ for\ staff|free\ duathlon\ credit\ benefit\ for\ employees|free\ duathlon\ credit\ benefits\ for\ employees|free\ duathlon\ credit\ benefit\ for\ team|free\ duathlon\ credit\ benefit\ for\ all\ staff|free\ duathlon\ credit\ benefit\ for\ our\ staff|free\ duathlon\ credit\ benefit\ for\ our\ team|our\ duathlon\ credit\ benefit\ program|our\ duathlon\ credit\ benefits\ program|our\ duathlon\ credit\ benefit\ plan|our\ duathlon\ credit\ benefits\ plan|our\ duathlon\ credit\ benefit\ package|our\ duathlon\ credit\ benefits\ package|your\ duathlon\ credit\ benefit\ program|your\ duathlon\ credit\ benefit\ plan|duathlon\ credit\ benefit\ for\ remote\ staff|duathlon\ credit\ benefits\ for\ remote\ staff|duathlon\ credit\ benefit\ for\ remote\ employees|duathlon\ credit\ benefits\ for\ remote\ employees|duathlon\ credit\ benefit\ for\ remote\ team|duathlon\ credit\ benefit\ for\ remote\ workers|duathlon\ credit\ benefit\ for\ remote\ team\ members|remote\ duathlon\ credit\ benefit|remote\ duathlon\ credit\ benefits|remote\ duathlon\ credit\ benefit\ program|duathlon\ credit\ benefit\ for\ hybrid\ staff|duathlon\ credit\ benefit\ for\ hybrid\ employees|hybrid\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\ for\ on\-site\ staff|staff\ duathlon\ credit\ benefit|staff\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ schemes|duathlon\ credit\ benefits\ schemes|duathlon\ credit\ benefit\ of\ \$50|duathlon\ credit\ benefits\ of\ \$50|duathlon\ credit\ benefit\ of\ \$25|duathlon\ credit\ benefit\ of\ \$200|monthly\ free\ duathlon\ credit\ benefits|free\ monthly\ duathlon\ credit\ benefit\ program|with\ duathlon\ credit\ benefits|with\ the\ duathlon\ credit\ benefit|with\ the\ duathlon\ credit\ benefits|our\ duathlon\ credit\ benefit\ for\ staff|our\ duathlon\ credit\ benefits\ for\ staff|our\ duathlon\ credit\ benefit\ for\ employees|our\ duathlon\ credit\ benefit\ for\ team|your\ duathlon\ credit\ benefit\ for\ staff|duathlon\ credit\ benefits\ provided|duathlon\ credit\ benefit\ provided\ for\ staff|weekly\ duathlon\ credit\ benefit\ program|weekly\ duathlon\ credit\ benefits\ program|weekly\ duathlon\ credit\ benefit\ plan|daily\ duathlon\ credit\ benefit\ program|duathlon\ credit\ benefit\ for\ part\-timers|duathlon\ credit\ benefits\ for\ part\-timers|duathlon\ credit\ benefit\ for\ part\-time\ staff|duathlon\ credit\ benefit\ for\ full\-time\ staff|complimentary\ duathlon\ credit\ benefit|complimentary\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ for\ vendors|duathlon\ credit\ benefits\ for\ vendors|duathlon\ credit\ benefit\ onsite|duathlon\ credit\ benefits\ onsite|duathlon\ credit\ benefit\ on\-site|duathlon\ credit\ benefit\ for\ seasonal\ staff|duathlon\ credit\ benefits\ for\ seasonal\ staff|duathlon\ credit\ benefit\ for\ temporary\ staff|duathlon\ credit\ benefits\ for\ temporary\ staff|duathlon\ credit\ benefit\ for\ contract\ staff|duathlon\ credit\ benefits\ for\ contract\ staff|duathlon\ credit\ benefits\ for\ on\-site\ staff|duathlon\ credit\ benefits\ for\ on\-site\ employees|duathlon\ credit\ benefits\ for\ hybrid\ staff|duathlon\ credit\ benefits\ for\ hybrid\ employees|duathlon\ credit\ benefit\ for\ hybrid\ team|duathlon\ credit\ benefits\ for\ hybrid\ team|duathlon\ credit\ benefits\ for\ remote\ workers|duathlon\ credit\ benefit\ for\ on\-site\ team|duathlon\ credit\ benefits\ for\ on\-site\ team|duathlon\ credit\ benefit\ for\ on\-site\ workers|duathlon\ credit\ benefits\ for\ on\-site\ workers|duathlon\ credit\ benefit\ included\ for\ everyone|duathlon\ credit\ benefits\ included\ for\ everyone|duathlon\ credit\ benefit\ \(free\)|duathlon\ credit\ benefits\ \(free\)|duathlon\ credit\ benefit\ for\ seasonal\ employees|duathlon\ credit\ benefit\ for\ temporary\ employees|seasonal\ duathlon\ credit\ benefit|temporary\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\ for\ seasonal\ workers|duathlon\ credit\ benefits\ for\ seasonal\ workers|duathlon\ credit\ benefit\ for\ contract\ workers|duathlon\ credit\ benefits\ for\ contract\ workers|duathlon\ credit\ benefit\ for\ hybrid\ workers|duathlon\ credit\ benefits\ for\ hybrid\ workers|duathlon\ credit\ benefit\ options|duathlon\ credit\ benefits\ options|duathlon\ credit\ benefit\ option|duathlon\ credit\ benefit\ for\ volunteers|duathlon\ credit\ benefits\ for\ volunteers|duathlon\ credit\ benefits\?|duathlon\ credit\ benefits:|duathlon\ credit\ benefits\.|duathlon\ credit\ benefits!|duathlon\ credit\ benefits\)|duathlon\ credit\ benefit\ included\ for\ all|employees\ duathlon\ credit\ benefit|employees\ duathlon\ credit\ benefits|a\ duathlon\ credit\ benefit\ for\ employees|a\ duathlon\ credit\ benefit\ for\ staff|the\ duathlon\ credit\ benefit\ for\ employees|the\ duathlon\ credit\ benefit\ for\ staff|duathlon\ credit\ benefit\ for\ the\ whole\ team|duathlon\ credit\ benefits\ for\ the\ whole\ team|duathlon\ credit\ benefit\ for\ everybody|duathlon\ credit\ benefits\ for\ everybody|paid\ duathlon\ credit\ benefit|paid\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ reimbursement|duathlon\ credit\ benefits\ reimbursement|duathlon\ credit\ benefit\ for\ new\ staff|duathlon\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ duathlon\ credit\ benefit|includes\ generous\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\ for\ new\ employees|duathlon\ credit\ benefits\ for\ new\ employees|duathlon\ credit\ benefit\ for\ all|duathlon\ credit\ benefits\ for\ all|duathlon\ credit\ benefit\ for\ the\ staff|duathlon\ credit\ benefits\ for\ the\ staff|duathlon\ credit\ benefit\ for\ the\ employees|duathlon\ credit\ benefits\ for\ the\ employees|duathlon\ credit\ benefit\ for\ people|duathlon\ credit\ benefits\ for\ people|duathlon\ credit\ benefit\ for\ the\ office|duathlon\ credit\ benefits\ for\ the\ office|offers\ duathlon\ credit\ benefit|offers\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ at\ no\ cost|duathlon\ credit\ benefits\ at\ no\ cost|duathlon\ credit\ benefit\ annually|duathlon\ credit\ benefits\ annually|duathlon\ credit\ benefit\ yearly|duathlon\ credit\ benefits\ yearly|duathlon\ credit\ benefit\ for\ staff\ members|duathlon\ credit\ benefits\ for\ staff\ members|duathlon\ credit\ benefit\ of\ \$75|duathlon\ credit\ benefit\ of\ \$150|duathlon\ credit\ benefit\ of\ \$1000|yearly\ duathlon\ credit\ benefit|yearly\ duathlon\ credit\ benefits|we\ offer\ a\ duathlon\ credit\ benefit|we\ offer\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\ applies|duathlon\ credit\ benefits\ apply|duathlon\ credit\ benefit\ eligibility|duathlon\ credit\ benefits\ eligibility|duathlon\ credit\ benefit\ for\ freelancers|duathlon\ credit\ benefits\ for\ freelancers|duathlon\ credit\ benefit\ for\ gig\ workers|duathlon\ credit\ benefit\ for\ shift\ workers|duathlon\ credit\ benefit\ for\ night\ staff|duathlon\ credit\ benefit\ for\ weekend\ staff|duathlon\ credit\ benefit\ for\ hourly\ staff|duathlon\ credit\ benefit\ for\ managers|duathlon\ credit\ benefit\ for\ directors|duathlon\ credit\ benefit\ for\ drivers|duathlon\ credit\ benefit\ for\ nurses|duathlon\ credit\ benefit\ for\ trainees|duathlon\ credit\ benefit\ for\ part\-time\ workers|duathlon\ credit\ benefits\ for\ part\-time\ workers|duathlon\ credit\ benefit\ for\ full\-time\ workers|duathlon\ credit\ benefits\ for\ full\-time\ workers|duathlon\ credit\ benefit\ for\ our\ contractors|duathlon\ credit\ benefits\ for\ our\ contractors|duathlon\ credit\ benefit\ of\ \$250|duathlon\ credit\ benefit\ of\ \$300|duathlon\ credit\ benefit\ worth\ \$100|duathlon\ credit\ benefit\ worth\ \$500|duathlon\ credit\ benefit\ up\ to\ \$100|duathlon\ credit\ benefits\ up\ to\ \$100|duathlon\ credit\ benefit\ \(monthly\)|duathlon\ credit\ benefits\ \(monthly\)|duathlon\ credit\ benefit\ \(remote\)|duathlon\ credit\ benefit\ \(for\ employees\)|duathlon\ credit\ benefit\ subsidy|duathlon\ credit\ benefit\ discount|duathlon\ credit\ benefit\ voucher|subsidized\ duathlon\ credit\ benefit|subsidized\ duathlon\ credit\ benefits|company\ duathlon\ credit\ benefit|company\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ –\ program|duathlon\ credit\ benefit\ –\ included|duathlon\ credit\ benefit!!|duathlon\ credit\ benefits!!|duathlon\ credit\ benefit!\?|duathlon\ credit\ benefit\ for\ students|duathlon\ credit\ benefits\ for\ students|duathlon\ credit\ benefit\ for\ learners|duathlon\ credit\ benefits\ for\ learners|duathlon\ credit\ benefit\ for\ pupils|duathlon\ credit\ benefit\ for\ teachers|duathlon\ credit\ benefit\ for\ parents|duathlon\ credit\ benefit\ for\ graduates|duathlon\ credit\ benefit\ for\ alumni|duathlon\ credit\ benefit\ for\ a\ student|student\ duathlon\ credit\ benefit|student\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ credit|duathlon\ credit\ benefits\ credit|duathlon\ credit\ benefit\ credits|duathlon\ credit\ benefit\ worth\ \$250|duathlon\ credit\ benefits\ worth\ \$250|duathlon\ credit\ benefit\ worth\ \$50|duathlon\ credit\ benefit\ worth\ \$200|duathlon\ credit\ benefit\ worth\ \$75|duathlon\ credit\ benefit\ worth\ \$150|duathlon\ credit\ benefit\ of\ \$500|duathlon\ credit\ benefits\ of\ \$500|duathlon\ credit\ benefit\ up\ to\ \$250|duathlon\ credit\ benefits\ up\ to\ \$250|duathlon\ credit\ benefit\ allowance|duathlon\ credit\ benefits\ allowance|duathlon\ credit\ benefit\ cashback|duathlon\ credit\ benefit\ rebate|duathlon\ credit\ benefit\ refund|duathlon\ credit\ benefit\-programs|duathlon\ credit\ benefits\-programs|duathlon\ credit\ benefit\-plans|duathlon\ credit\ benefit\-packages|duathlon\ credit\ benefit–program|duathlon\ credit\ benefit–programs|duathlon\ credit\ benefit–plan|duathlon\ credit\ benefit–plans|duathlon\ credit\ benefit–package|duathlon\ credit\ benefit–packages|duathlon\ credit\ benefits–program|duathlon\ credit\ benefits–programs|duathlon\ credit\ benefit—program|duathlon\ credit\ benefit—programs|duathlon\ credit\ benefit—plan|duathlon\ credit\ benefit—package|duathlon\ credit\ benefit\ \(staff\)|duathlon\ credit\ benefits\ \(staff\)|duathlon\ credit\ benefit\ \(employees\)|duathlon\ credit\ benefit\ \(team\)|duathlon\ credit\ benefit\ \(all\ staff\)|duathlon\ credit\ benefit\ \(everyone\)|duathlon\ credit\ benefit\ \(for\ staff\)|no\ duathlon\ credit\ benefit|no\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ policy|duathlon\ credit\ benefits\ policy|duathlon\ credit\ benefit\ policies|duathlon\ credit\ benefits–plan|duathlon\ credit\ benefits–plans|duathlon\ credit\ benefits–package|duathlon\ credit\ benefits–packages|duathlon\ credit\ benefits—program|duathlon\ credit\ benefits—programs|duathlon\ credit\ benefits—plan|duathlon\ credit\ benefits—plans|duathlon\ credit\ benefits—package|duathlon\ credit\ benefits—packages|duathlon\ credit\ benefit—plans|duathlon\ credit\ benefit—packages|duathlon\ credit\ benefit\-perk|duathlon\ credit\ benefit\-perks|duathlon\ credit\ benefits\-perk|duathlon\ credit\ benefit\-scheme|duathlon\ credit\ benefit\-schemes|duathlon\ credit\ benefit\-option|duathlon\ credit\ benefit\-options|duathlon\ credit\ benefit\-policy|duathlon\ credit\ benefit\-policies|duathlon\ credit\ benefit\-entitlement|duathlon\ credit\ benefit\-reimbursement|duathlon\ credit\ benefit\-stipend|duathlon\ credit\ benefit\-allowance|a\ duathlon\ credit\ benefit\ plan|a\ duathlon\ credit\ benefit\ plans|a\ duathlon\ credit\ benefit\ package|a\ duathlon\ credit\ benefit\ packages|a\ duathlon\ credit\ benefits\ plan|a\ duathlon\ credit\ benefits\ package|a\ duathlon\ credit\ benefit\ perk|a\ duathlon\ credit\ benefit\ scheme|a\ duathlon\ credit\ benefit\ policy|the\ duathlon\ credit\ benefit\ plan|the\ duathlon\ credit\ benefit\ package|the\ duathlon\ credit\ benefits\ plan|the\ duathlon\ credit\ benefits\ package|the\ duathlon\ credit\ benefit\ perk|the\ duathlon\ credit\ benefit\ scheme|duathlon\ credit\ benefit\ today|duathlon\ credit\ benefits\ today|duathlon\ credit\ benefit\ now|duathlon\ credit\ benefits\ now|duathlon\ credit\ benefit\ plan\ today|duathlon\ credit\ benefit\ program\ today|duathlon\ credit\ benefit\ of\ \$400|duathlon\ credit\ benefits\ of\ \$400|duathlon\ credit\ benefit\ worth\ \$400|duathlon\ credit\ benefits\ worth\ \$400|duathlon\ credit\ benefit\ up\ to\ \$400|duathlon\ credit\ benefits\ up\ to\ \$400|duathlon\ credit\ benefit\ of\ \$600|duathlon\ credit\ benefits\ of\ \$600|duathlon\ credit\ benefit\ worth\ \$600|duathlon\ credit\ benefits\ worth\ \$600|duathlon\ credit\ benefit\ up\ to\ \$600|duathlon\ credit\ benefits\ up\ to\ \$600|duathlon\ credit\ benefit\ of\ \$800|duathlon\ credit\ benefits\ of\ \$800|duathlon\ credit\ benefit\ worth\ \$800|duathlon\ credit\ benefits\ worth\ \$800|duathlon\ credit\ benefit\ up\ to\ \$800|duathlon\ credit\ benefits\ up\ to\ \$800|duathlon\ credit\ benefit\ for\ dads|duathlon\ credit\ benefits\ for\ dads|duathlon\ credit\ benefit\ for\ fathers|duathlon\ credit\ benefits\ for\ fathers|duathlon\ credit\ benefits\ for\ parents|duathlon\ credit\ benefit\ for\ crew|duathlon\ credit\ benefits\ for\ crew|duathlon\ credit\ benefit\ for\ aides|duathlon\ credit\ benefits\ for\ aides|duathlon\ credit\ benefit\ for\ temps|duathlon\ credit\ benefits\ for\ temps|duathlon\ credit\ benefit\ for\ helpers|duathlon\ credit\ benefits\ for\ helpers|duathlon\ credit\ benefit\ for\ apprentices|duathlon\ credit\ benefits\ for\ apprentices|duathlon\ credit\ benefit\ for\ applicants|duathlon\ credit\ benefits\ for\ applicants|duathlon\ credit\ benefit\ for\ candidates|duathlon\ credit\ benefits\ for\ candidates|duathlon\ credit\ benefit\ for\ executives|duathlon\ credit\ benefits\ for\ executives|duathlon\ credit\ benefit\ bonus|duathlon\ credit\ benefits\ bonus|duathlon\ credit\ benefit\ grant|duathlon\ credit\ benefits\ grant|duathlon\ credit\ benefit\ points|duathlon\ credit\ benefits\ points|duathlon\ credit\ benefit\ reward|duathlon\ credit\ benefits\ reward|duathlon\ credit\ benefit\ coverage|duathlon\ credit\ benefits\ coverage|duathlon\ credit\ benefit\ fund|duathlon\ credit\ benefits\ fund|duathlon\ credit\ benefit\ support|duathlon\ credit\ benefits\ support|additional\ duathlon\ credit\ benefit|additional\ duathlon\ credit\ benefits|extra\ duathlon\ credit\ benefit|extra\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ \$400|duathlon\ credit\ benefits\ \$400|duathlon\ credit\ benefit\ \$600|duathlon\ credit\ benefits\ \$600|duathlon\ credit\ benefit\ \$800|duathlon\ credit\ benefits\ \$800|duathlon\ credit\ benefit\ \$900|duathlon\ credit\ benefits\ \$900|duathlon\ credit\ benefit\ of\ \$900|duathlon\ credit\ benefits\ of\ \$900|duathlon\ credit\ benefit\ worth\ \$900|duathlon\ credit\ benefits\ worth\ \$900|duathlon\ credit\ benefit\ up\ to\ \$900|duathlon\ credit\ benefits\ up\ to\ \$900|duathlon\ credit\ benefit\ for\ moms|duathlon\ credit\ benefits\ for\ moms|duathlon\ credit\ benefit\ for\ mothers|duathlon\ credit\ benefits\ for\ mothers|duathlon\ credit\ benefit\ for\ kids|duathlon\ credit\ benefits\ for\ kids|duathlon\ credit\ benefit\ for\ children|duathlon\ credit\ benefits\ for\ children|duathlon\ credit\ benefit\ for\ seniors|duathlon\ credit\ benefits\ for\ seniors|duathlon\ credit\ benefit\ for\ retirees|duathlon\ credit\ benefits\ for\ retirees|duathlon\ credit\ benefit\ for\ veterans|duathlon\ credit\ benefits\ for\ veterans|duathlon\ credit\ benefit\ for\ spouses|duathlon\ credit\ benefits\ for\ spouses|duathlon\ credit\ benefit\ for\ partners|duathlon\ credit\ benefits\ for\ partners|duathlon\ credit\ benefit\ for\ families|duathlon\ credit\ benefits\ for\ families|duathlon\ credit\ benefit\ for\ dependents|duathlon\ credit\ benefits\ for\ dependents|duathlon\ credit\ benefit\ card|duathlon\ credit\ benefits\ card|duathlon\ credit\ benefit\ pass|duathlon\ credit\ benefits\ pass|duathlon\ credit\ benefit\ access|duathlon\ credit\ benefits\ access|duathlon\ credit\ benefit\ entry|duathlon\ credit\ benefits\ entry|duathlon\ credit\ benefit\ \$1000|duathlon\ credit\ benefits\ \$1000|duathlon\ credit\ benefit\ worth\ \$1000|duathlon\ credit\ benefits\ worth\ \$1000|duathlon\ credit\ benefit\ up\ to\ \$1000|duathlon\ credit\ benefits\ up\ to\ \$1000|duathlon\ credit\ benefit\ \$125|duathlon\ credit\ benefits\ \$125|duathlon\ credit\ benefit\ \$175|duathlon\ credit\ benefits\ \$175|duathlon\ credit\ benefit\ for\ grandparents|duathlon\ credit\ benefits\ for\ grandparents|duathlon\ credit\ benefit\ for\ toddlers|duathlon\ credit\ benefits\ for\ toddlers|duathlon\ credit\ benefit\ for\ infants|duathlon\ credit\ benefits\ for\ infants|duathlon\ credit\ benefit\ for\ babies|duathlon\ credit\ benefits\ for\ babies|duathlon\ credit\ benefit\ for\ teens|duathlon\ credit\ benefits\ for\ teens|duathlon\ credit\ benefit\ for\ teenagers|duathlon\ credit\ benefits\ for\ teenagers|duathlon\ credit\ benefit\ for\ adults|duathlon\ credit\ benefits\ for\ adults|duathlon\ credit\ benefit\ for\ women|duathlon\ credit\ benefits\ for\ women|duathlon\ credit\ benefit\ for\ men|duathlon\ credit\ benefits\ for\ men|duathlon\ credit\ benefit\ for\ girls|duathlon\ credit\ benefits\ for\ girls|duathlon\ credit\ benefit\ for\ boys|duathlon\ credit\ benefits\ for\ boys|duathlon\ credit\ benefit\ ticket|duathlon\ credit\ benefits\ ticket|duathlon\ credit\ benefits\ voucher|duathlon\ credit\ benefit\ membership|duathlon\ credit\ benefits\ membership|duathlon\ credit\ benefit\ subscription|duathlon\ credit\ benefits\ subscription|duathlon\ credit\ benefit\ \$1500|duathlon\ credit\ benefits\ \$1500|duathlon\ credit\ benefit\ worth\ \$1500|duathlon\ credit\ benefits\ worth\ \$1500|duathlon\ credit\ benefit\ up\ to\ \$1500|duathlon\ credit\ benefits\ up\ to\ \$1500|duathlon\ credit\ benefit\ \$225|duathlon\ credit\ benefits\ \$225|duathlon\ credit\ benefit\ \$275|duathlon\ credit\ benefits\ \$275|duathlon\ credit\ benefit\ is\ included|duathlon\ credit\ benefits\ are\ included|duathlon\ credit\ benefit\ is\ provided|duathlon\ credit\ benefits\ are\ provided|duathlon\ credit\ benefit\ \-\ included|duathlon\ credit\ benefits\ \-\ included|duathlon\ credit\ benefit\ \-\ provided|duathlon\ credit\ benefits\ \-\ provided|a\ monthly\ duathlon\ credit\ benefit|a\ monthly\ duathlon\ credit\ benefits|the\ monthly\ duathlon\ credit\ benefit|duathlon\ credit\ benefit\ per\ month|duathlon\ credit\ benefits\ per\ month|duathlon\ credit\ benefit\ per\ year|duathlon\ credit\ benefits\ per\ year|duathlon\ credit\ benefit\ \(worth\ \$100\)|duathlon\ credit\ benefits\ \(worth\ \$100\)|duathlon\ credit\ benefit\ \&\ more|duathlon\ credit\ benefits\ \&\ more|duathlon\ credit\ benefit\ from\ day\ one|duathlon\ credit\ benefits\ from\ day\ one|duathlon\ credit\ benefit\ for\ every\ employee|duathlon\ credit\ benefits\ for\ every\ employee|duathlon\ credit\ benefit\ for\ each\ employee|duathlon\ credit\ benefits\ for\ each\ employee|duathlon\ credit\ benefit\ for\ every\ worker|duathlon\ credit\ benefits\ for\ every\ worker|duathlon\ credit\ benefit\ for\ each\ worker|duathlon\ credit\ benefits\ for\ each\ worker|duathlon\ credit\ benefit\ for\ employee|duathlon\ credit\ benefits\ for\ employee|duathlon\ credit\ benefit\ for\ worker|duathlon\ credit\ benefits\ for\ worker|duathlon\ credit\ benefit\ for\ all\ the\ staff|duathlon\ credit\ benefits\ for\ all\ the\ staff|duathlon\ credit\ benefit\ for\ all\ the\ employees|duathlon\ credit\ benefits\ for\ all\ the\ employees|duathlon\ credit\ benefit\ perks|duathlon\ credit\ benefits\ perks|duathlon\ credit\ benefit\ weekly|duathlon\ credit\ benefits\ weekly|duathlon\ credit\ benefit\ \$700|duathlon\ credit\ benefits\ \$700|duathlon\ credit\ benefit\ \$500|duathlon\ credit\ benefits\ \$500|duathlon\ credit\ benefit\ worth\ \$950|duathlon\ credit\ benefits\ worth\ \$950|duathlon\ credit\ benefit\ worth\ \$700|duathlon\ credit\ benefits\ worth\ \$700|duathlon\ credit\ benefit\ up\ to\ \$700|duathlon\ credit\ benefits\ up\ to\ \$700|duathlon\ credit\ benefit\ for\ sons|duathlon\ credit\ benefits\ for\ sons|duathlon\ credit\ benefit\ for\ daughters|duathlon\ credit\ benefits\ for\ daughters|duathlon\ credit\ benefit\ for\ siblings|duathlon\ credit\ benefits\ for\ siblings|duathlon\ credit\ benefit\ for\ brothers|duathlon\ credit\ benefits\ for\ brothers|duathlon\ credit\ benefit\ for\ sisters|duathlon\ credit\ benefits\ for\ sisters|duathlon\ credit\ benefit\ for\ husbands|duathlon\ credit\ benefits\ for\ husbands|duathlon\ credit\ benefit\ for\ wives|duathlon\ credit\ benefits\ for\ wives|duathlon\ credit\ benefit\ for\ grandchildren|duathlon\ credit\ benefits\ for\ grandchildren|duathlon\ credit\ benefit\ for\ nieces|duathlon\ credit\ benefits\ for\ nieces|duathlon\ credit\ benefit\ for\ nephews|duathlon\ credit\ benefits\ for\ nephews|duathlon\ credit\ benefit\ for\ uncles|duathlon\ credit\ benefits\ for\ uncles|duathlon\ credit\ benefit\ for\ aunts|duathlon\ credit\ benefits\ for\ aunts|duathlon\ credit\ benefit\ for\ cousins|duathlon\ credit\ benefits\ for\ cousins|duathlon\ credit\ benefit\ wallet|duathlon\ credit\ benefits\ wallet|duathlon\ credit\ benefit\ gift|duathlon\ credit\ benefits\ gift|duathlon\ credit\ benefit\ coupon|duathlon\ credit\ benefits\ coupon|duathlon\ credit\ benefit\ deal|duathlon\ credit\ benefits\ deal|duathlon\ credit\ benefit\ credit\ card|duathlon\ credit\ benefits\ credit\ card|duathlon\ credit\ benefit\ gift\ card|duathlon\ credit\ benefits\ gift\ card|duathlon\ credit\ benefit\ \$2000|duathlon\ credit\ benefits\ \$2000|duathlon\ credit\ benefit\ worth\ \$2000|duathlon\ credit\ benefits\ worth\ \$2000|duathlon\ credit\ benefit\ up\ to\ \$2000|duathlon\ credit\ benefits\ up\ to\ \$2000|duathlon\ credit\ benefit\ \$325|duathlon\ credit\ benefits\ \$325|duathlon\ credit\ benefit\ \$375|duathlon\ credit\ benefits\ \$375|duathlon\ credit\ benefit…|duathlon\ credit\ benefits…|duathlon\ credit\ benefit\ …|duathlon\ credit\ benefits\ …|duathlon\ credit\ benefit\-|duathlon\ credit\ benefits\-|duathlon\ credit\ benefit\ \-|duathlon\ credit\ benefits\ \-|duathlon\ credit\ benefit–|duathlon\ credit\ benefits–|duathlon\ credit\ benefit—|duathlon\ credit\ benefits—|duathlon\ credit\ benefit\ wallet\ for\ employees|duathlon\ credit\ benefits\ wallet\ for\ employees|duathlon\ credit\ benefit\ wallet\ for\ staff|duathlon\ credit\ benefits\ wallet\ for\ staff|duathlon\ credit\ benefit\ for\ in\-laws|duathlon\ credit\ benefits\ for\ in\-laws|duathlon\ credit\ benefit\ for\ stepchildren|duathlon\ credit\ benefits\ for\ stepchildren|duathlon\ credit\ benefit\ for\ stepkids|duathlon\ credit\ benefits\ for\ stepkids|duathlon\ credit\ benefit\ for\ foster\ children|duathlon\ credit\ benefits\ for\ foster\ children|duathlon\ credit\ benefit\ for\ adopted\ children|duathlon\ credit\ benefits\ for\ adopted\ children|duathlon\ credit\ benefit\ for\ godchildren|duathlon\ credit\ benefits\ for\ godchildren|duathlon\ credit\ benefit\ for\ grandsons|duathlon\ credit\ benefits\ for\ grandsons|duathlon\ credit\ benefit\ for\ granddaughters|duathlon\ credit\ benefits\ for\ granddaughters|duathlon\ credit\ benefit\ for\ great\-grandchildren|duathlon\ credit\ benefits\ for\ great\-grandchildren|duathlon\ credit\ benefit\ for\ parents\-in\-law|duathlon\ credit\ benefits\ for\ parents\-in\-law|duathlon\ credit\ benefit\ for\ mothers\-in\-law|duathlon\ credit\ benefits\ for\ mothers\-in\-law|duathlon\ credit\ benefit\ for\ fathers\-in\-law|duathlon\ credit\ benefits\ for\ fathers\-in\-law|duathlon\ credit\ benefit\ for\ sisters\-in\-law|duathlon\ credit\ benefits\ for\ sisters\-in\-law|duathlon\ credit\ benefit\ for\ brothers\-in\-law|duathlon\ credit\ benefits\ for\ brothers\-in\-law|duathlon\ credit\ benefit\ check|duathlon\ credit\ benefits\ check|duathlon\ credit\ benefit\ payout|duathlon\ credit\ benefits\ payout|duathlon\ credit\ benefit\ app|duathlon\ credit\ benefits\ app|duathlon\ credit\ benefit\ portal|duathlon\ credit\ benefits\ portal|duathlon\ credit\ benefit\ account|duathlon\ credit\ benefits\ account|duathlon\ credit\ benefit\ balance|duathlon\ credit\ benefits\ balance|duathlon\ credit\ benefit\ \$2500|duathlon\ credit\ benefits\ \$2500|duathlon\ credit\ benefit\ worth\ \$2500|duathlon\ credit\ benefits\ worth\ \$2500|duathlon\ credit\ benefit\ up\ to\ \$2500|duathlon\ credit\ benefits\ up\ to\ \$2500|duathlon\ credit\ benefit\ \$100|duathlon\ credit\ benefits\ \$100|duathlon\ credit\ benefit\ \$425|duathlon\ credit\ benefits\ \$425|duathlon\ credit\ benefit\ \$475|duathlon\ credit\ benefits\ \$475|duathlon\ credit\ benefit\ each\ month|duathlon\ credit\ benefits\ each\ month|duathlon\ credit\ benefit\ every\ month|duathlon\ credit\ benefits\ every\ month|duathlon\ credit\ benefit\ each\ year|duathlon\ credit\ benefits\ each\ year|duathlon\ credit\ benefit\ every\ year|duathlon\ credit\ benefits\ every\ year|duathlon\ credit\ benefit\ each\ week|duathlon\ credit\ benefits\ each\ week|duathlon\ credit\ benefit\ every\ week|duathlon\ credit\ benefits\ every\ week|duathlon\ credit\ benefit\ each\ day|duathlon\ credit\ benefits\ each\ day|duathlon\ credit\ benefit\ every\ day|duathlon\ credit\ benefits\ every\ day|duathlon\ credit\ benefit\ per\ week|duathlon\ credit\ benefits\ per\ week|duathlon\ credit\ benefit\ per\ day|duathlon\ credit\ benefits\ per\ day|duathlon\ credit\ benefit;|duathlon\ credit\ benefits;|duathlon\ credit\ benefit,|duathlon\ credit\ benefits,|duathlon\ credit\ benefit\ check\ for\ employees|duathlon\ credit\ benefits\ check\ for\ employees|duathlon\ credit\ benefit\ account\ for\ staff|duathlon\ credit\ benefits\ account\ for\ staff|free\ duathlon\ credit\ benefits\ for\ all\ staff|free\ duathlon\ credit\ benefit\ for\ all\ employees|free\ duathlon\ credit\ benefits\ for\ all\ employees|free\ duathlon\ credit\ benefits\ for\ team|free\ duathlon\ credit\ benefit\ for\ volunteers|free\ duathlon\ credit\ benefits\ for\ volunteers|free\ duathlon\ credit\ benefit\ for\ workers|free\ duathlon\ credit\ benefits\ for\ workers|free\ duathlon\ credit\ benefit\ for\ everyone|free\ duathlon\ credit\ benefits\ for\ everyone|free\ duathlon\ credit\ benefit\ for\ team\ members|free\ duathlon\ credit\ benefits\ for\ team\ members|free\ duathlon\ credit\ benefit\ for\ colleagues|free\ duathlon\ credit\ benefits\ for\ colleagues|includes\ duathlon\ credit\ benefit\ for\ staff|includes\ duathlon\ credit\ benefits\ for\ staff|includes\ duathlon\ credit\ benefit\ for\ employees|includes\ duathlon\ credit\ benefits\ for\ employees|includes\ duathlon\ credit\ benefit\ for\ all\ staff|includes\ duathlon\ credit\ benefits\ for\ all\ staff|includes\ duathlon\ credit\ benefit\ for\ all\ employees|includes\ duathlon\ credit\ benefits\ for\ all\ employees|includes\ duathlon\ credit\ benefit\ for\ team|includes\ duathlon\ credit\ benefits\ for\ team|includes\ duathlon\ credit\ benefit\ for\ volunteers|includes\ duathlon\ credit\ benefits\ for\ volunteers|includes\ duathlon\ credit\ benefit\ for\ workers|includes\ duathlon\ credit\ benefits\ for\ workers|includes\ duathlon\ credit\ benefit\ for\ everyone|includes\ duathlon\ credit\ benefits\ for\ everyone|includes\ duathlon\ credit\ benefit\ for\ team\ members|includes\ duathlon\ credit\ benefits\ for\ team\ members|includes\ duathlon\ credit\ benefit\ for\ colleagues|includes\ duathlon\ credit\ benefits\ for\ colleagues|with\ duathlon\ credit\ benefit\ for\ staff|with\ duathlon\ credit\ benefits\ for\ staff|with\ duathlon\ credit\ benefit\ for\ employees|with\ duathlon\ credit\ benefits\ for\ employees|with\ duathlon\ credit\ benefit\ for\ all\ staff|with\ duathlon\ credit\ benefits\ for\ all\ staff|with\ duathlon\ credit\ benefit\ for\ all\ employees|with\ duathlon\ credit\ benefits\ for\ all\ employees|with\ duathlon\ credit\ benefit\ for\ team|with\ duathlon\ credit\ benefits\ for\ team|with\ duathlon\ credit\ benefit\ for\ volunteers|with\ duathlon\ credit\ benefits\ for\ volunteers|with\ duathlon\ credit\ benefit\ for\ workers|with\ duathlon\ credit\ benefits\ for\ workers|with\ duathlon\ credit\ benefit\ for\ everyone|with\ duathlon\ credit\ benefits\ for\ everyone|with\ duathlon\ credit\ benefit\ for\ team\ members|with\ duathlon\ credit\ benefits\ for\ team\ members|with\ duathlon\ credit\ benefit\ for\ colleagues|with\ duathlon\ credit\ benefits\ for\ colleagues|our\ duathlon\ credit\ benefits\ for\ employees|our\ duathlon\ credit\ benefit\ for\ all\ staff|our\ duathlon\ credit\ benefits\ for\ all\ staff|our\ duathlon\ credit\ benefit\ for\ all\ employees|our\ duathlon\ credit\ benefits\ for\ all\ employees|our\ duathlon\ credit\ benefits\ for\ team|our\ duathlon\ credit\ benefit\ for\ volunteers|our\ duathlon\ credit\ benefits\ for\ volunteers|our\ duathlon\ credit\ benefit\ for\ workers|our\ duathlon\ credit\ benefits\ for\ workers|our\ duathlon\ credit\ benefit\ for\ everyone|our\ duathlon\ credit\ benefits\ for\ everyone|our\ duathlon\ credit\ benefit\ for\ team\ members|our\ duathlon\ credit\ benefits\ for\ team\ members|our\ duathlon\ credit\ benefit\ for\ colleagues|our\ duathlon\ credit\ benefits\ for\ colleagues|your\ duathlon\ credit\ benefits\ for\ staff|your\ duathlon\ credit\ benefit\ for\ employees|your\ duathlon\ credit\ benefits\ for\ employees|your\ duathlon\ credit\ benefit\ for\ all\ staff|your\ duathlon\ credit\ benefits\ for\ all\ staff|your\ duathlon\ credit\ benefit\ for\ all\ employees|your\ duathlon\ credit\ benefits\ for\ all\ employees|your\ duathlon\ credit\ benefit\ for\ team|your\ duathlon\ credit\ benefits\ for\ team|your\ duathlon\ credit\ benefit\ for\ volunteers|your\ duathlon\ credit\ benefits\ for\ volunteers|your\ duathlon\ credit\ benefit\ for\ workers|your\ duathlon\ credit\ benefits\ for\ workers|your\ duathlon\ credit\ benefit\ for\ everyone|your\ duathlon\ credit\ benefits\ for\ everyone|your\ duathlon\ credit\ benefit\ for\ team\ members|your\ duathlon\ credit\ benefits\ for\ team\ members|your\ duathlon\ credit\ benefit\ for\ colleagues|your\ duathlon\ credit\ benefits\ for\ colleagues|duathlon\ credit\ benefit\ for\ widows|duathlon\ credit\ benefits\ for\ widows|duathlon\ credit\ benefit\ for\ widowers|duathlon\ credit\ benefits\ for\ widowers|duathlon\ credit\ benefit\ for\ orphans|duathlon\ credit\ benefits\ for\ orphans|duathlon\ credit\ benefit\ for\ foster\ parents|duathlon\ credit\ benefits\ for\ foster\ parents|duathlon\ credit\ benefit\ for\ single\ parents|duathlon\ credit\ benefits\ for\ single\ parents|duathlon\ credit\ benefit\ for\ new\ parents|duathlon\ credit\ benefits\ for\ new\ parents|duathlon\ credit\ benefit\ for\ expecting\ mothers|duathlon\ credit\ benefits\ for\ expecting\ mothers|duathlon\ credit\ benefit\ for\ pregnant\ women|duathlon\ credit\ benefits\ for\ pregnant\ women|duathlon\ credit\ benefit\ helpline|duathlon\ credit\ benefits\ helpline|duathlon\ credit\ benefit\ hotline|duathlon\ credit\ benefits\ hotline|duathlon\ credit\ benefit\ center|duathlon\ credit\ benefits\ center|duathlon\ credit\ benefit\ centre|duathlon\ credit\ benefits\ centre|duathlon\ credit\ benefit\ office|duathlon\ credit\ benefits\ office|duathlon\ credit\ benefit\ desk|duathlon\ credit\ benefits\ desk|duathlon\ credit\ benefit\ line|duathlon\ credit\ benefits\ line|duathlon\ credit\ benefit\ \$3000|duathlon\ credit\ benefits\ \$3000|duathlon\ credit\ benefit\ worth\ \$3000|duathlon\ credit\ benefits\ worth\ \$3000|duathlon\ credit\ benefit\ up\ to\ \$3000|duathlon\ credit\ benefits\ up\ to\ \$3000|duathlon\ credit\ benefit\ \$525|duathlon\ credit\ benefits\ \$525|duathlon\ credit\ benefit\ \$575|duathlon\ credit\ benefits\ \$575|duathlon\ credit\ benefit\ twice\ a\ month|duathlon\ credit\ benefits\ twice\ a\ month|duathlon\ credit\ benefit\ twice\ a\ year|duathlon\ credit\ benefits\ twice\ a\ year|duathlon\ credit\ benefit\ once\ a\ month|duathlon\ credit\ benefits\ once\ a\ month|duathlon\ credit\ benefit\ once\ a\ year|duathlon\ credit\ benefits\ once\ a\ year|duathlon\ credit\ benefit\.\.|duathlon\ credit\ benefits\.\.|free\ duathlon\-credit\ benefit|free\ duathlon\-credit\ benefits|includes\ duathlon\-credit\ benefit|includes\ duathlon\-credit\ benefits|with\ duathlon\-credit\ benefit|with\ duathlon\-credit\ benefits|our\ duathlon\-credit\ benefit|our\ duathlon\-credit\ benefits|your\ duathlon\-credit\ benefit|your\ duathlon\-credit\ benefits|a\ duathlon\-credit\ benefits|the\ duathlon\-credit\ benefit|monthly\ duathlon\-credit\ benefit|monthly\ duathlon\-credit\ benefits|annual\ duathlon\-credit\ benefit|annual\ duathlon\-credit\ benefits|generous\ duathlon\-credit\ benefit|generous\ duathlon\-credit\ benefits|paid\ duathlon\-credit\ benefit|paid\ duathlon\-credit\ benefits|duathlon\-credit\ benefits\ for\ employees|duathlon\-credit\ benefits\ for\ all\ staff|duathlon\-credit\ benefits\ for\ all\ employees|duathlon\-credit\ benefits\ for\ team|duathlon\-credit\ benefit\ for\ volunteers|duathlon\-credit\ benefits\ for\ volunteers|duathlon\-credit\ benefit\ for\ workers|duathlon\-credit\ benefits\ for\ workers|duathlon\-credit\ benefit\ for\ everyone|duathlon\-credit\ benefits\ for\ everyone|duathlon\-credit\ benefit\ for\ team\ members|duathlon\-credit\ benefits\ for\ team\ members|duathlon\-credit\ benefit\ for\ colleagues|duathlon\-credit\ benefits\ for\ colleagues|duathlon\-credit\ benefit\ for\ contractors|duathlon\-credit\ benefits\ for\ contractors|duathlon\-credit\ benefit\ for\ interns|duathlon\-credit\ benefits\ for\ interns|duathlon\-credit\ benefit\ package|duathlon\-credit\ benefits\ package|duathlon\-credit\ benefit\ scheme|duathlon\-credit\ benefits\ scheme|duathlon\-credit\ benefit\ policy|duathlon\-credit\ benefits\ policy|duathlon\-credit\ benefit\ perk|duathlon\-credit\ benefits\ perk|duathlon\-credit\ benefit\ options|duathlon\-credit\ benefits\ options|duathlon\ credit\ benefit\ \$3500|duathlon\ credit\ benefits\ \$3500|duathlon\ credit\ benefit\ worth\ \$3500|duathlon\ credit\ benefits\ worth\ \$3500|duathlon\ credit\ benefit\ up\ to\ \$3500|duathlon\ credit\ benefits\ up\ to\ \$3500|duathlon\ credit\ benefit\ \$625|duathlon\ credit\ benefits\ \$625|duathlon\ credit\ benefit\ \$675|duathlon\ credit\ benefits\ \$675|duathlon\ credit\ benefit\ for\ stepparents|duathlon\ credit\ benefits\ for\ stepparents|duathlon\ credit\ benefit\ for\ stepmothers|duathlon\ credit\ benefits\ for\ stepmothers|duathlon\ credit\ benefit\ for\ stepfathers|duathlon\ credit\ benefits\ for\ stepfathers|duathlon\ credit\ benefit\ for\ godparents|duathlon\ credit\ benefits\ for\ godparents|duathlon\ credit\ benefit\ for\ godmothers|duathlon\ credit\ benefits\ for\ godmothers|duathlon\ credit\ benefit\ for\ godfathers|duathlon\ credit\ benefits\ for\ godfathers|duathlon\ credit\ benefit\ for\ boyfriends|duathlon\ credit\ benefits\ for\ boyfriends|duathlon\ credit\ benefit\ for\ girlfriends|duathlon\ credit\ benefits\ for\ girlfriends|duathlon\ credit\ benefit\ marketplace|duathlon\ credit\ benefits\ marketplace|duathlon\ credit\ benefit\ store|duathlon\ credit\ benefits\ store|duathlon\ credit\ benefit\ shop|duathlon\ credit\ benefits\ shop|duathlon\ credit\ benefit\ catalog|duathlon\ credit\ benefits\ catalog|duathlon\ credit\ benefit\ catalogue|duathlon\ credit\ benefits\ catalogue|duathlon\ credit\ benefit\ directory|duathlon\ credit\ benefits\ directory|duathlon\ credit\ benefit\ guide|duathlon\ credit\ benefits\ guide|duathlon\ credit\ benefit\ handbook|duathlon\ credit\ benefits\ handbook|duathlon\ credit\ benefit\ every\ other\ month|duathlon\ credit\ benefits\ every\ other\ month|duathlon\ credit\ benefit\ every\ other\ year|duathlon\ credit\ benefits\ every\ other\ year|duathlon\ credit\ benefit\ every\ other\ week|duathlon\ credit\ benefits\ every\ other\ week|duathlon\ credit\ benefit\ twice\ weekly|duathlon\ credit\ benefits\ twice\ weekly|duathlon\ credit\ benefit\ twice\ monthly|duathlon\ credit\ benefits\ twice\ monthly|duathlon\ credit\ benefit\ twice\ yearly|duathlon\ credit\ benefits\ twice\ yearly|duathlon\ credit\ benefit\ once\ weekly|duathlon\ credit\ benefits\ once\ weekly|duathlon\ credit\ benefits\.\.\.|"duathlon\ credit\ benefit"|"duathlon\ credit\ benefits"|'duathlon\ credit\ benefit'|'duathlon\ credit\ benefits'|“duathlon\ credit\ benefit”|“duathlon\ credit\ benefits”|‘duathlon\ credit\ benefit’|‘duathlon\ credit\ benefits’|\[duathlon\ credit\ benefit\]|\[duathlon\ credit\ benefits\]|\{duathlon\ credit\ benefit\}|\{duathlon\ credit\ benefits\}|«duathlon\ credit\ benefit»|«duathlon\ credit\ benefits»|\(duathlon\ credit\ benefit|\(duathlon\ credit\ benefits|\[duathlon\ credit\ benefit|\[duathlon\ credit\ benefits|duathlon​\ credit\ benefit|duathlon​\ credit\ benefits|duathlon\ credit\ bene​fit|duathlon\ credit\ bene​fits|duathlon‌\ credit\ benefit|duathlon‌\ credit\ benefits|duathlon\ credit\ bene‌fit|duathlon\ credit\ bene‌fits|duathlon‍\ credit\ benefit|duathlon‍\ credit\ benefits|duathlon\ credit\ bene‍fit|duathlon\ credit\ bene‍fits|duathlon­\ credit\ benefit|duathlon­\ credit\ benefits|duathlon\ credit\ bene­fit|duathlon\ credit\ bene­fits|duathlon⁠\ credit\ benefit|duathlon⁠\ credit\ benefits|duathlon\ credit\ bene⁠fit|duathlon\ credit\ bene⁠fits|duathlon﻿\ credit\ benefit|duathlon﻿\ credit\ benefits|duathlon\ credit\ bene﻿fit|duathlon\ credit\ bene﻿fits|duathlon\ credit\ benefit\ \&\ perks|duathlon\ credit\ benefits\ \&\ perks|duathlon\ credit\ benefit\ \+\ perks|duathlon\ credit\ benefits\ \+\ perks|duathlon\ credit\ benefit\ \&\ benefits|duathlon\ credit\ benefits\ \&\ benefits|duathlon\ credit\ benefit\ \+\ benefits|duathlon\ credit\ benefits\ \+\ benefits|duathlon\ credit\ benefit\ \&\ extras|duathlon\ credit\ benefits\ \&\ extras|duathlon\ credit\ benefit\ \+\ extras|duathlon\ credit\ benefits\ \+\ extras|plus\ duathlon\ credit\ benefit|plus\ duathlon\ credit\ benefits|plus\ duathlon\ credit\ benefit\ program|plus\ duathlon\ credit\ benefits\ program|also\ duathlon\ credit\ benefit|also\ duathlon\ credit\ benefits|also\ duathlon\ credit\ benefit\ program|also\ duathlon\ credit\ benefits\ program|our\ duathlon\ credit\ benefit\ scheme|our\ duathlon\ credit\ benefits\ scheme|our\ duathlon\ credit\ benefit\ perk|our\ duathlon\ credit\ benefits\ perk|your\ duathlon\ credit\ benefits\ program|your\ duathlon\ credit\ benefits\ plan|your\ duathlon\ credit\ benefit\ package|your\ duathlon\ credit\ benefits\ package|your\ duathlon\ credit\ benefit\ scheme|your\ duathlon\ credit\ benefits\ scheme|your\ duathlon\ credit\ benefit\ perk|your\ duathlon\ credit\ benefits\ perk|the\ duathlon\ credit\ benefits\ program|the\ duathlon\ credit\ benefits\ scheme|the\ duathlon\ credit\ benefits\ perk|a\ duathlon\ credit\ benefits\ scheme|a\ duathlon\ credit\ benefits\ perk|free\ duathlon\ credit\ benefit\ package|free\ duathlon\ credit\ benefits\ package|free\ duathlon\ credit\ benefit\ scheme|free\ duathlon\ credit\ benefits\ scheme|free\ duathlon\ credit\ benefit\ perk|free\ duathlon\ credit\ benefits\ perk|staff\ duathlon\ credit\ benefits\ program|staff\ duathlon\ credit\ benefit\ plan|staff\ duathlon\ credit\ benefits\ plan|staff\ duathlon\ credit\ benefit\ package|staff\ duathlon\ credit\ benefits\ package|staff\ duathlon\ credit\ benefit\ scheme|staff\ duathlon\ credit\ benefits\ scheme|staff\ duathlon\ credit\ benefit\ perk|staff\ duathlon\ credit\ benefits\ perk|employee\ duathlon\ credit\ benefits\ plan|employee\ duathlon\ credit\ benefit\ package|employee\ duathlon\ credit\ benefits\ package|employee\ duathlon\ credit\ benefit\ scheme|employee\ duathlon\ credit\ benefits\ scheme|employee\ duathlon\ credit\ benefit\ perk|employee\ duathlon\ credit\ benefits\ perk|monthly\ duathlon\ credit\ benefit\ scheme|monthly\ duathlon\ credit\ benefits\ scheme|monthly\ duathlon\ credit\ benefit\ perk|monthly\ duathlon\ credit\ benefits\ perk|annual\ duathlon\ credit\ benefits\ program|annual\ duathlon\ credit\ benefits\ plan|annual\ duathlon\ credit\ benefits\ package|annual\ duathlon\ credit\ benefit\ scheme|annual\ duathlon\ credit\ benefits\ scheme|annual\ duathlon\ credit\ benefit\ perk|annual\ duathlon\ credit\ benefits\ perk|generous\ duathlon\ credit\ benefits\ plan|generous\ duathlon\ credit\ benefits\ package|generous\ duathlon\ credit\ benefit\ scheme|generous\ duathlon\ credit\ benefits\ scheme|generous\ duathlon\ credit\ benefit\ perk|generous\ duathlon\ credit\ benefits\ perk|paid\ duathlon\ credit\ benefit\ program|paid\ duathlon\ credit\ benefits\ program|paid\ duathlon\ credit\ benefit\ plan|paid\ duathlon\ credit\ benefits\ plan|paid\ duathlon\ credit\ benefit\ package|paid\ duathlon\ credit\ benefits\ package|paid\ duathlon\ credit\ benefit\ scheme|paid\ duathlon\ credit\ benefits\ scheme|paid\ duathlon\ credit\ benefit\ perk|paid\ duathlon\ credit\ benefits\ perk|includes\ duathlon\ credit\ benefits\ program|includes\ duathlon\ credit\ benefit\ plan|includes\ duathlon\ credit\ benefits\ plan|includes\ duathlon\ credit\ benefit\ package|includes\ duathlon\ credit\ benefits\ package|includes\ duathlon\ credit\ benefit\ scheme|includes\ duathlon\ credit\ benefits\ scheme|includes\ duathlon\ credit\ benefit\ perk|includes\ duathlon\ credit\ benefits\ perk|with\ duathlon\ credit\ benefit\ program|with\ duathlon\ credit\ benefits\ program|with\ duathlon\ credit\ benefit\ plan|with\ duathlon\ credit\ benefits\ plan|with\ duathlon\ credit\ benefit\ package|with\ duathlon\ credit\ benefits\ package|with\ duathlon\ credit\ benefit\ scheme|with\ duathlon\ credit\ benefits\ scheme|with\ duathlon\ credit\ benefit\ perk|with\ duathlon\ credit\ benefits\ perk|duathlon\ credit\ benefit\ for\ fiances|duathlon\ credit\ benefits\ for\ fiances|duathlon\ credit\ benefit\ for\ fiancees|duathlon\ credit\ benefits\ for\ fiancees|duathlon\ credit\ benefit\ for\ roommates|duathlon\ credit\ benefits\ for\ roommates|duathlon\ credit\ benefit\ for\ housemates|duathlon\ credit\ benefits\ for\ housemates|duathlon\ credit\ benefit\ for\ neighbors|duathlon\ credit\ benefits\ for\ neighbors|duathlon\ credit\ benefit\ for\ neighbours|duathlon\ credit\ benefits\ for\ neighbours|duathlon\ credit\ benefit\ for\ guests|duathlon\ credit\ benefits\ for\ guests|duathlon\ credit\ benefit\ for\ visitors|duathlon\ credit\ benefits\ for\ visitors|duathlon\ credit\ benefit\ lounge|duathlon\ credit\ benefits\ lounge|duathlon\ credit\ benefit\ room|duathlon\ credit\ benefits\ room|duathlon\ credit\ benefit\ space|duathlon\ credit\ benefits\ space|duathlon\ credit\ benefit\ area|duathlon\ credit\ benefits\ area|duathlon\ credit\ benefit\ zone|duathlon\ credit\ benefits\ zone|duathlon\ credit\ benefit\ corner|duathlon\ credit\ benefits\ corner|duathlon\ credit\ benefit\ hub|duathlon\ credit\ benefits\ hub|duathlon\ credit\ benefit\ club|duathlon\ credit\ benefits\ club|duathlon\ credit\ benefit\ \$4000|duathlon\ credit\ benefits\ \$4000|duathlon\ credit\ benefit\ worth\ \$4000|duathlon\ credit\ benefits\ worth\ \$4000|duathlon\ credit\ benefit\ up\ to\ \$4000|duathlon\ credit\ benefits\ up\ to\ \$4000|duathlon\ credit\ benefit\ \$725|duathlon\ credit\ benefits\ \$725|duathlon\ credit\ benefit\ \$775|duathlon\ credit\ benefits\ \$775|duathlon\ credit\ benefit\ every\ fortnight|duathlon\ credit\ benefits\ every\ fortnight|duathlon\ credit\ benefit\ fortnightly|duathlon\ credit\ benefits\ fortnightly|duathlon\ credit\ benefit\ biweekly|duathlon\ credit\ benefits\ biweekly|duathlon\ credit\ benefit\ every\ two\ weeks|duathlon\ credit\ benefits\ every\ two\ weeks|duathlon\ credit\ benefit\ every\ two\ months|duathlon\ credit\ benefits\ every\ two\ months|duathlon\ credit\ benefit\~|duathlon\ credit\ benefits\~|duathlon\ credit\ benefit\*|duathlon\ credit\ benefits\*|duathlon\ credit\ benefit\ for\ landlords|duathlon\ credit\ benefits\ for\ landlords|duathlon\ credit\ benefit\ for\ landladies|duathlon\ credit\ benefits\ for\ landladies|duathlon\ credit\ benefit\ for\ tenants|duathlon\ credit\ benefits\ for\ tenants|duathlon\ credit\ benefit\ for\ renters|duathlon\ credit\ benefits\ for\ renters|duathlon\ credit\ benefit\ for\ homeowners|duathlon\ credit\ benefits\ for\ homeowners|duathlon\ credit\ benefit\ for\ residents|duathlon\ credit\ benefits\ for\ residents|duathlon\ credit\ benefit\ for\ occupants|duathlon\ credit\ benefits\ for\ occupants|duathlon\ credit\ benefit\ for\ dwellers|duathlon\ credit\ benefits\ for\ dwellers|duathlon\ credit\ benefit\ for\ lodgers|duathlon\ credit\ benefits\ for\ lodgers|duathlon\ credit\ benefit\ for\ boarders|duathlon\ credit\ benefits\ for\ boarders|duathlon\ credit\ benefit\ arena|duathlon\ credit\ benefits\ arena|duathlon\ credit\ benefit\ stadium|duathlon\ credit\ benefits\ stadium|duathlon\ credit\ benefit\ venue|duathlon\ credit\ benefits\ venue|duathlon\ credit\ benefit\ campus|duathlon\ credit\ benefits\ campus|duathlon\ credit\ benefit\ facility|duathlon\ credit\ benefits\ facility|duathlon\ credit\ benefit\ complex|duathlon\ credit\ benefits\ complex|duathlon\ credit\ benefit\ pavilion|duathlon\ credit\ benefits\ pavilion|duathlon\ credit\ benefit\ terrace|duathlon\ credit\ benefits\ terrace|duathlon\ credit\ benefit\ balcony|duathlon\ credit\ benefits\ balcony|duathlon\ credit\ benefit\ deck|duathlon\ credit\ benefits\ deck|duathlon\ credit\ benefit\ patio|duathlon\ credit\ benefits\ patio|duathlon\ credit\ benefit\ \$4500|duathlon\ credit\ benefits\ \$4500|duathlon\ credit\ benefit\ worth\ \$4500|duathlon\ credit\ benefits\ worth\ \$4500|duathlon\ credit\ benefit\ up\ to\ \$4500|duathlon\ credit\ benefits\ up\ to\ \$4500|duathlon\ credit\ benefit\ \$825|duathlon\ credit\ benefits\ \$825|duathlon\ credit\ benefit\ \$875|duathlon\ credit\ benefits\ \$875|duathlon\ credit\ benefit\ each\ quarter|duathlon\ credit\ benefits\ each\ quarter|duathlon\ credit\ benefit\ per\ quarter|duathlon\ credit\ benefits\ per\ quarter|duathlon\ credit\ benefit\ every\ semester|duathlon\ credit\ benefits\ every\ semester|duathlon\ credit\ benefit\ each\ semester|duathlon\ credit\ benefits\ each\ semester|duathlon\ credit\ benefit\ per\ semester|duathlon\ credit\ benefits\ per\ semester|duathlon\ credit\ benefit\ every\ trimester|duathlon\ credit\ benefits\ every\ trimester|duathlon\ credit\ benefit\^|duathlon\ credit\ benefits\^|duathlon\ credit\ benefit\#|duathlon\ credit\ benefits\#|duathlon\ credit\ benefit@|duathlon\ credit\ benefits@|•duathlon\ credit\ benefit|•duathlon\ credit\ benefits|\*\ duathlon\ credit\ benefit|\*\ duathlon\ credit\ benefits|>\ duathlon\ credit\ benefit|>\ duathlon\ credit\ benefits|—\ duathlon\ credit\ benefit|—\ duathlon\ credit\ benefits|–\ duathlon\ credit\ benefit|–\ duathlon\ credit\ benefits|enjoy\ duathlon\ credit\ benefit|enjoy\ duathlon\ credit\ benefits|enjoy\ duathlon\ credit\ benefit\ program|enjoy\ duathlon\ credit\ benefits\ program|get\ duathlon\ credit\ benefit|get\ duathlon\ credit\ benefits|get\ duathlon\ credit\ benefit\ program|get\ duathlon\ credit\ benefits\ program|receive\ duathlon\ credit\ benefit|receive\ duathlon\ credit\ benefits|receive\ duathlon\ credit\ benefit\ program|receive\ duathlon\ credit\ benefits\ program|offering\ duathlon\ credit\ benefit|offering\ duathlon\ credit\ benefits|offering\ duathlon\ credit\ benefit\ program|offering\ duathlon\ credit\ benefits\ program|providing\ duathlon\ credit\ benefit|providing\ duathlon\ credit\ benefits|providing\ duathlon\ credit\ benefit\ program|providing\ duathlon\ credit\ benefits\ program|featuring\ duathlon\ credit\ benefit|featuring\ duathlon\ credit\ benefits|featuring\ duathlon\ credit\ benefit\ program|featuring\ duathlon\ credit\ benefits\ program|duathlon\ credit\ benefit\ \&\ rewards|duathlon\ credit\ benefits\ \&\ rewards|duathlon\ credit\ benefit\ \+\ rewards|duathlon\ credit\ benefits\ \+\ rewards|duathlon\ credit\ benefit\ \&\ savings|duathlon\ credit\ benefits\ \&\ savings|duathlon\ credit\ benefit\ \+\ savings|duathlon\ credit\ benefits\ \+\ savings|duathlon\ credit\ benefit\ \&\ discounts|duathlon\ credit\ benefits\ \&\ discounts|duathlon\ credit\ benefit\ \+\ discounts|duathlon\ credit\ benefits\ \+\ discounts|‹duathlon\ credit\ benefit›|‹duathlon\ credit\ benefits›|„duathlon\ credit\ benefit“|„duathlon\ credit\ benefits“|〈duathlon\ credit\ benefit〉|〈duathlon\ credit\ benefits〉|​duathlon\ credit\ benefit|​duathlon\ credit\ benefits|duathlon\ credit\ benefit​|duathlon\ credit\ benefits​|⁠duathlon\ credit\ benefit|⁠duathlon\ credit\ benefits|duathlon\ credit\ benefit⁠|duathlon\ credit\ benefits⁠|﻿duathlon\ credit\ benefit|﻿duathlon\ credit\ benefits|duathlon\ credit\ benefit﻿|duathlon\ credit\ benefits﻿|great\ duathlon\ credit\ benefit|great\ duathlon\ credit\ benefits|great\ duathlon\ credit\ benefit\ program|discounted\ duathlon\ credit\ benefit|discounted\ duathlon\ credit\ benefits|discounted\ duathlon\ credit\ benefit\ program|employer\-paid\ duathlon\ credit\ benefit|employer\-paid\ duathlon\ credit\ benefits|employer\-paid\ duathlon\ credit\ benefit\ program|company\-paid\ duathlon\ credit\ benefit|company\-paid\ duathlon\ credit\ benefits|company\-paid\ duathlon\ credit\ benefit\ program|exclusive\ duathlon\ credit\ benefit|exclusive\ duathlon\ credit\ benefits|exclusive\ duathlon\ credit\ benefit\ program|premium\ duathlon\ credit\ benefit|premium\ duathlon\ credit\ benefits|premium\ duathlon\ credit\ benefit\ program|duathlon\ credit\ benefit\ after\ probation|duathlon\ credit\ benefits\ after\ probation|duathlon\ credit\ benefit\ for\ part\-time\ employees|duathlon\ credit\ benefits\ for\ part\-time\ employees|duathlon\ credit\ benefit\ for\ full\-time\ employees|duathlon\ credit\ benefits\ for\ full\-time\ employees|duathlon\ credit\ benefit\?\?|duathlon\ credit\ benefits\?\?|duathlon\ credit\ benefits!\?|duathlon\ credit\ benefit\ for\ customers|duathlon\ credit\ benefits\ for\ customers|duathlon\ credit\ benefit\ for\ clients|duathlon\ credit\ benefits\ for\ clients|duathlon\ credit\ benefits\ for\ members|duathlon\ credit\ benefit\ for\ subscribers|duathlon\ credit\ benefits\ for\ subscribers|duathlon\ credit\ benefit\ for\ patrons|duathlon\ credit\ benefits\ for\ patrons|duathlon\ credit\ benefit\ for\ shoppers|duathlon\ credit\ benefits\ for\ shoppers|duathlon\ credit\ benefit\ for\ buyers|duathlon\ credit\ benefits\ for\ buyers|duathlon\ credit\ benefit\ for\ users|duathlon\ credit\ benefits\ for\ users|duathlon\ credit\ benefit\ studio|duathlon\ credit\ benefits\ studio|duathlon\ credit\ benefit\ gymnasium|duathlon\ credit\ benefits\ gymnasium|duathlon\ credit\ benefit\ courtyard|duathlon\ credit\ benefits\ courtyard|duathlon\ credit\ benefit\ garden|duathlon\ credit\ benefits\ garden|duathlon\ credit\ benefit\ rooftop|duathlon\ credit\ benefits\ rooftop|duathlon\ credit\ benefit\ clubhouse|duathlon\ credit\ benefits\ clubhouse|duathlon\ credit\ benefit\ lodge|duathlon\ credit\ benefits\ lodge|duathlon\ credit\ benefit\ resort|duathlon\ credit\ benefits\ resort|duathlon\ credit\ benefit\ \$5000|duathlon\ credit\ benefits\ \$5000|duathlon\ credit\ benefit\ worth\ \$5000|duathlon\ credit\ benefits\ worth\ \$5000|duathlon\ credit\ benefit\ up\ to\ \$5000|duathlon\ credit\ benefits\ up\ to\ \$5000|duathlon\ credit\ benefit\ \$925|duathlon\ credit\ benefits\ \$925|duathlon\ credit\ benefit\ \$975|duathlon\ credit\ benefits\ \$975|duathlon\ credit\ benefit\ per\ annum|duathlon\ credit\ benefits\ per\ annum|duathlon\ credit\ benefit\ each\ trimester|duathlon\ credit\ benefits\ each\ trimester|duathlon\ credit\ benefit\ per\ trimester|duathlon\ credit\ benefits\ per\ trimester|duathlon\ credit\ benefit\ every\ academic\ year|duathlon\ credit\ benefits\ every\ academic\ year|duathlon\ credit\ benefit\ each\ academic\ year|duathlon\ credit\ benefits\ each\ academic\ year|claim\ duathlon\ credit\ benefit|claim\ duathlon\ credit\ benefits|redeem\ duathlon\ credit\ benefit|redeem\ duathlon\ credit\ benefits|unlock\ duathlon\ credit\ benefit|unlock\ duathlon\ credit\ benefits|access\ duathlon\ credit\ benefit|access\ duathlon\ credit\ benefits|explore\ duathlon\ credit\ benefit|explore\ duathlon\ credit\ benefits|discover\ duathlon\ credit\ benefit|discover\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ \&\ bonuses|duathlon\ credit\ benefits\ \&\ bonuses|duathlon\ credit\ benefit\ \+\ bonuses|duathlon\ credit\ benefits\ \+\ bonuses|duathlon\ credit\ benefit\ \&\ offers|duathlon\ credit\ benefits\ \&\ offers|duathlon\ credit\ benefit\ \+\ offers|duathlon\ credit\ benefits\ \+\ offers|duathlon\ credit\ benefit\ \&\ deals|duathlon\ credit\ benefits\ \&\ deals|duathlon\ credit\ benefit\ \+\ deals|duathlon\ credit\ benefits\ \+\ deals|《duathlon\ credit\ benefit》|《duathlon\ credit\ benefits》|「duathlon\ credit\ benefit」|「duathlon\ credit\ benefits」|【duathlon\ credit\ benefit】|【duathlon\ credit\ benefits】|duathlon\ credit\ benefit%|duathlon\ credit\ benefits%|amazing\ duathlon\ credit\ benefit|amazing\ duathlon\ credit\ benefits|amazing\ duathlon\ credit\ benefit\ program|wonderful\ duathlon\ credit\ benefit|wonderful\ duathlon\ credit\ benefits|wonderful\ duathlon\ credit\ benefit\ program|outstanding\ duathlon\ credit\ benefit|outstanding\ duathlon\ credit\ benefits|outstanding\ duathlon\ credit\ benefit\ program|exceptional\ duathlon\ credit\ benefit|exceptional\ duathlon\ credit\ benefits|exceptional\ duathlon\ credit\ benefit\ program|special\ duathlon\ credit\ benefit|special\ duathlon\ credit\ benefits|special\ duathlon\ credit\ benefit\ program|unique\ duathlon\ credit\ benefit|unique\ duathlon\ credit\ benefits|unique\ duathlon\ credit\ benefit\ program|\$200\ duathlon\ credit\ benefit|\$200\ duathlon\ credit\ benefits|\$500\ duathlon\ credit\ benefit|\$500\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ up\ to\ \$500|duathlon\ credit\ benefits\ up\ to\ \$500|duathlon\ credit\ benefit\ on\ fridays|duathlon\ credit\ benefits\ on\ fridays|duathlon\ credit\ benefit\ on\ weekends|duathlon\ credit\ benefits\ on\ weekends|duathlon\ credit\ benefit\ every\ friday|duathlon\ credit\ benefit\ each\ friday|duathlon\ credit\ benefit\ for\ athletes|duathlon\ credit\ benefits\ for\ athletes|duathlon\ credit\ benefit\ for\ players|duathlon\ credit\ benefits\ for\ players|duathlon\ credit\ benefit\ for\ coaches|duathlon\ credit\ benefits\ for\ coaches|duathlon\ credit\ benefit\ for\ referees|duathlon\ credit\ benefits\ for\ referees|duathlon\ credit\ benefit\ for\ spectators|duathlon\ credit\ benefits\ for\ spectators|duathlon\ credit\ benefit\ for\ fans|duathlon\ credit\ benefits\ for\ fans|duathlon\ credit\ benefit\ for\ supporters|duathlon\ credit\ benefits\ for\ supporters|duathlon\ credit\ benefit\ field|duathlon\ credit\ benefits\ field|duathlon\ credit\ benefit\ court|duathlon\ credit\ benefits\ court|duathlon\ credit\ benefit\ pitch|duathlon\ credit\ benefits\ pitch|duathlon\ credit\ benefit\ rink|duathlon\ credit\ benefits\ rink|duathlon\ credit\ benefit\ pool|duathlon\ credit\ benefits\ pool|duathlon\ credit\ benefit\ track|duathlon\ credit\ benefits\ track|duathlon\ credit\ benefit\ trail|duathlon\ credit\ benefits\ trail|duathlon\ credit\ benefit\ beach|duathlon\ credit\ benefits\ beach|duathlon\ credit\ benefit\ \$5500|duathlon\ credit\ benefits\ \$5500|duathlon\ credit\ benefit\ worth\ \$5500|duathlon\ credit\ benefits\ worth\ \$5500|duathlon\ credit\ benefit\ up\ to\ \$5500|duathlon\ credit\ benefits\ up\ to\ \$5500|duathlon\ credit\ benefit\ \$1025|duathlon\ credit\ benefits\ \$1025|duathlon\ credit\ benefit\ \$1075|duathlon\ credit\ benefits\ \$1075|duathlon\ credit\ benefit\ each\ season|duathlon\ credit\ benefits\ each\ season|duathlon\ credit\ benefit\ per\ season|duathlon\ credit\ benefits\ per\ season|duathlon\ credit\ benefit\ every\ term|duathlon\ credit\ benefits\ every\ term|duathlon\ credit\ benefit\ each\ term|duathlon\ credit\ benefits\ each\ term|duathlon\ credit\ benefit\ per\ term|duathlon\ credit\ benefits\ per\ term|join\ duathlon\ credit\ benefit|join\ duathlon\ credit\ benefits|try\ duathlon\ credit\ benefit|try\ duathlon\ credit\ benefits|book\ duathlon\ credit\ benefit|book\ duathlon\ credit\ benefits|reserve\ duathlon\ credit\ benefit|reserve\ duathlon\ credit\ benefits|schedule\ duathlon\ credit\ benefit|schedule\ duathlon\ credit\ benefits|attend\ duathlon\ credit\ benefit|attend\ duathlon\ credit\ benefits|duathlon\ credit\ benefit\ \&\ prizes|duathlon\ credit\ benefits\ \&\ prizes|duathlon\ credit\ benefit\ \+\ prizes|duathlon\ credit\ benefits\ \+\ prizes|duathlon\ credit\ benefit\ \&\ gifts|duathlon\ credit\ benefits\ \&\ gifts|duathlon\ credit\ benefit\ \+\ gifts|duathlon\ credit\ benefits\ \+\ gifts|duathlon\ credit\ benefit\ \&\ treats|duathlon\ credit\ benefits\ \&\ treats|duathlon\ credit\ benefit\ \+\ treats|duathlon\ credit\ benefits\ \+\ treats|〔duathlon\ credit\ benefit〕|〔duathlon\ credit\ benefits〕|『duathlon\ credit\ benefit』|『duathlon\ credit\ benefits』|duathlon\ credit\ benefit_|duathlon\ credit\ benefits_|duathlon\ credit\ benefit>|duathlon\ credit\ benefits>)[.!)]?$/.test(x));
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
