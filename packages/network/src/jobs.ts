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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rumba\ ticket\ benefit|rumba\ ticket\ benefit\ program|rumba\ ticket\ provided\ benefit|rumba\ ticket\ allowance\ benefit|rumba\ ticket\ stipend\ benefit|rumba\ ticket\ coverage\ benefit|rumba\ ticket\ perk\ benefit\ program|rumba\ ticket\ access\ benefit\ program|rumba\ ticket\ benefit\ provided|employee\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\ program\ provided|rumba\ ticket\ benefits|rumba\ ticket\ benefit\ included|rumba\ ticket\ benefit\ package|includes\ rumba\ ticket\ benefit|free\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\-program|rumba\-ticket\ benefit\-program|rumba\ ticket\ benefit\ plan|rumba\ ticket\ benefit\ offered|rumba\ ticket\ benefits\ program|rumba\ ticket\-benefit|rumba\-ticket\ benefit|rumba\-ticket\-benefit|rumba\ ticket\-benefit\ program|rumba\ ticket\ benefits\ package|employee\ rumba\ ticket\ benefits|rumba\ ticket\ benefits\ included|rumba\-ticket\ benefits|rumba\ ticket\ benefits\ plan|rumba\ ticket\ benefits\ offered|includes\ rumba\ ticket\ benefits|free\ rumba\ ticket\ benefits|a\ rumba\ ticket\ benefit|the\ rumba\ ticket\ benefit|\(rumba\ ticket\ benefit\)|rumba\ ticket\ benefit\?|rumba\ ticket\ benefit:|rumba\ ticket\ benefits\ program\ provided|rumba–ticket\ benefit|a\ rumba\ ticket\ benefits|the\ rumba\ ticket\ benefits|free\ rumba\ ticket\ benefits\ program|includes\ rumba\ ticket\ benefit\ program|free\ rumba\ ticket\ benefit\ program|rumba\ ticket\ benefit\ available|rumba\ ticket\ benefits\ available|employee\ rumba\ ticket\ benefits\ program|our\ rumba\ ticket\ benefit|with\ rumba\ ticket\ benefit|rumba\ ticket–benefit|rumba\ ticket\ benefit\ for\ employees|rumba\ ticket\ benefits\ for\ employees|rumba\ ticket\ benefit\ for\ all\ employees|rumba\ ticket\ benefits\ for\ all\ employees|rumba\ ticket\ benefit\ for\ staff|rumba\ ticket\ benefits\ for\ staff|rumba\ ticket\ benefit\ for\ all\ staff|rumba\ ticket\ benefits\ for\ all\ staff|rumba—ticket\ benefit|rumba\ ticket—benefit|rumba—ticket\ benefits|rumba\ ticket—benefits|rumba–ticket\ benefits|rumba\ ticket–benefits|rumba\ ticket\-benefits|rumba\-ticket\-benefits|rumba\ ticket\-benefits\ program|rumba\-ticket\ benefits\ program|rumba\-ticket\ benefit\ program|rumba\-ticket\ benefit\ plan|rumba\-ticket\ benefits\ plan|rumba\ ticket\ benefit\ programs|rumba\ ticket\ benefits\ programs|rumba\ ticket\ benefits\-program|rumba–ticket\ benefit\ program|rumba—ticket\ benefit\ program|a\ rumba\ ticket\ benefit\ program|the\ rumba\ ticket\ benefit\ program|a\ rumba\ ticket\ benefits\ program|rumba–ticket–benefit|rumba–ticket–benefits|rumba—ticket—benefit|rumba\ ticket\ benefit\ for\ team|rumba\ ticket\ benefits\ for\ team|rumba\ ticket\ benefit\ for\ the\ team|rumba\ ticket\ benefits\ for\ the\ team|including\ rumba\ ticket\ benefit|including\ rumba\ ticket\ benefits|includes\ a\ rumba\ ticket\ benefit|includes\ the\ rumba\ ticket\ benefit|including\ a\ rumba\ ticket\ benefit|including\ the\ rumba\ ticket\ benefit|your\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\ packages|rumba\ ticket\ benefit\ plans|rumba\ ticket\ benefits\ packages|rumba\ ticket\ benefits\ plans|rumba\ ticket\ benefit\ for\ everyone|rumba\ ticket\ benefits\ for\ everyone|rumba\ ticket\ benefit\ for\ members|rumba\ ticket\ benefit\ for\ workers|rumba—ticket—benefits|rumba\ ticket\ benefit\ for\ team\ members|rumba\ ticket\ benefits\ for\ team\ members|rumba\ ticket\ benefit\ for\ colleagues|rumba\ ticket\ benefits\ for\ colleagues|rumba\ ticket\ benefit\ for\ teammates|rumba\ ticket\ benefits\ for\ teammates|rumba\ ticket\ benefits\ for\ workers|rumba\ ticket\ benefit\ for\ all\ workers|rumba\ ticket\ benefit\ for\ personnel|rumba\ ticket\ benefits\ for\ personnel|rumba\ ticket\ benefits\ for\ all\ workers|rumba\ ticket\ benefit\ for\ all\ colleagues|rumba\ ticket\ benefits\ for\ all\ colleagues|rumba\ ticket\ benefit\ for\ all\ teammates|rumba\ ticket\ benefits\ for\ all\ teammates|rumba\ ticket\ benefit\ for\ all\ personnel|rumba\ ticket\ benefits\ for\ all\ personnel|rumba\ ticket\ benefits\ for\ all\ members|rumba\ ticket\ benefit\ for\ all\ members|rumba\ ticket\ benefit\ program\ for\ employees|rumba\ ticket\ benefits\ program\ for\ employees|rumba\ ticket\ benefit\ plan\ for\ staff|rumba\ ticket\ benefits\ plan\ for\ staff|rumba\ ticket\ benefit\ program\ for\ staff|rumba\ ticket\ benefit\ plan\ for\ employees|rumba\ ticket\ benefits\ program\ for\ staff|rumba\ ticket\ benefits\ plan\ for\ employees|rumba\ ticket\ benefit\ for\ our\ staff|rumba\ ticket\ benefits\ for\ our\ staff|rumba\ ticket\ benefit\ for\ our\ team|rumba\ ticket\ benefits\ for\ our\ team|rumba\ ticket\ benefit\ for\ our\ employees|employee\ rumba\ ticket\ benefit\ program|employee\ rumba\ ticket\ benefit\ plan|employees\ rumba\ ticket\ benefit\ program|staff\ rumba\ ticket\ benefit\ program|monthly\ rumba\ ticket\ benefit|monthly\ rumba\ ticket\ benefits|monthly\ rumba\ ticket\ benefit\ program|monthly\ rumba\ ticket\ benefits\ program|monthly\ rumba\ ticket\ benefit\ plan|monthly\ rumba\ ticket\ benefits\ plan|free\ rumba\ ticket\ benefit\ plan|free\ rumba\ ticket\ benefits\ plan|rumba\ ticket\ benefit\ plan\ provided|rumba\ ticket\ benefits\ plan\ provided|rumba\ ticket\ benefit\ package\ provided|our\ rumba\ ticket\ benefits|rumba\-ticket\ benefit\ for\ staff|rumba\-ticket\ benefits\ for\ staff|rumba\-ticket\ benefit\ for\ employees|rumba\-ticket\ benefit\ for\ team|rumba\-ticket\ benefit\ for\ all\ employees|rumba\-ticket\ benefit\ for\ all\ staff|rumba\ ticket\ benefit\ for\ contractors|rumba\ ticket\ benefits\ for\ contractors|rumba\ ticket\ benefit\ scheme|rumba\ ticket\ benefits\ scheme|a\ rumba\-ticket\-benefit|a\ rumba\-ticket\ benefit|a\ rumba\ ticket\-benefit|the\ rumba\-ticket\-benefit|the\ rumba\-ticket\ benefits|the\ rumba\ ticket\-benefits|the\ rumba\-ticket\-benefits|rumba\-ticket\ benefits\ programs|rumba\-ticket\-benefits\ programs|rumba\ ticket\-benefits\ programs|annual\ rumba\ ticket\ benefit|annual\ rumba\ ticket\ benefits|annual\ rumba\ ticket\ benefit\ program|annual\ rumba\ ticket\ benefit\ plan|rumba\ ticket\ benefit\ for\ interns|rumba\ ticket\ benefits\ for\ interns|rumba\ ticket\ benefit\ program\ for\ interns|generous\ rumba\ ticket\ benefit|generous\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ for\ you|rumba\ ticket\ benefits\ for\ you|with\ a\ rumba\ ticket\ benefit|with\ a\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ program\ for\ team|rumba\ ticket\ benefits\ program\ for\ team|rumba\ ticket\ benefit\ plan\ for\ team|rumba\ ticket\ benefits\ plan\ for\ team|rumba\ ticket\ benefit\ program\ for\ the\ team|rumba\ ticket\ benefit\ plan\ for\ the\ team|rumba\ ticket\ benefit\ program\ for\ our\ team|rumba\ ticket\ benefit\ plan\ for\ our\ team|rumba\ ticket\ benefit\ package\ for\ team|rumba\ ticket\ benefits\ package\ for\ team|rumba\ ticket\ benefit\ programs\ for\ team|rumba\ ticket\ benefit\ plans\ for\ team|rumba\ ticket\ benefit\ for\ new\ hires|rumba\ ticket\ benefits\ for\ new\ hires|rumba\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ rumba\ ticket\ benefit|quarterly\ rumba\ ticket\ benefits|quarterly\ rumba\ ticket\ benefit\ program|quarterly\ rumba\ ticket\ benefit\ plan|rumba\ tickets\ benefit|rumba\ tickets\ benefits|rumba\ ticket\ benefit\ monthly|rumba\ ticket\ benefits\ monthly|wellness\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\.\.\.|rumba\ ticket\ benefit\ program\ for\ all\ employees|rumba\ ticket\ benefit\ plan\ for\ all\ staff|rumba\ ticket\ benefit\ package\ for\ employees|rumba\ ticket\ benefit\ program\ for\ contractors|rumba\ ticket\ benefit\ scheme\ for\ employees|rumba\ ticket\ benefit\ for\ all\ team\ members|rumba\ ticket\ benefit\ available\ for\ employees|rumba\ ticket\ benefit\ included\ for\ staff|rumba\ ticket\ benefit\ stipend|rumba\ ticket\ benefit\ of\ \$100|rumba\ ticket\ benefits\ program\ for\ all\ employees|rumba\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ rumba\ ticket\ benefit|free\ monthly\ rumba\ ticket\ benefits|monthly\ free\ rumba\ ticket\ benefit|free\ weekly\ rumba\ ticket\ benefit|free\ annual\ rumba\ ticket\ benefit|free\ quarterly\ rumba\ ticket\ benefit|weekly\ rumba\ ticket\ benefit|weekly\ rumba\ ticket\ benefits|daily\ rumba\ ticket\ benefit|daily\ rumba\ ticket\ benefits|generous\ rumba\ ticket\ benefit\ program|generous\ rumba\ ticket\ benefits\ program|generous\ rumba\ ticket\ benefit\ plan|generous\ rumba\ ticket\ benefit\ package|monthly\ rumba\ ticket\ benefit\ package|monthly\ rumba\ ticket\ benefits\ package|annual\ rumba\ ticket\ benefit\ package|quarterly\ rumba\ ticket\ benefit\ package|weekly\ rumba\ ticket\ benefit\ package|monthly\ rumba\ ticket\ stipend\ benefit|rumba\ ticket\ benefit\ entitlement|rumba\ ticket\ benefits\ entitlement|rumba\ ticket\ benefit\ offer|rumba\ ticket\ benefits\ offer|rumba\ ticket\ benefit\ perk|rumba\ ticket\ benefits\ perk|rumba\ ticket\ benefit\ available\ for\ staff|rumba\ ticket\ benefit\ \(included\)|rumba\ ticket\ benefits\ \(included\)|free\ rumba\ ticket\ benefit\ for\ staff|free\ rumba\ ticket\ benefits\ for\ staff|free\ rumba\ ticket\ benefit\ for\ employees|free\ rumba\ ticket\ benefits\ for\ employees|free\ rumba\ ticket\ benefit\ for\ team|free\ rumba\ ticket\ benefit\ for\ all\ staff|free\ rumba\ ticket\ benefit\ for\ our\ staff|free\ rumba\ ticket\ benefit\ for\ our\ team|our\ rumba\ ticket\ benefit\ program|our\ rumba\ ticket\ benefits\ program|our\ rumba\ ticket\ benefit\ plan|our\ rumba\ ticket\ benefits\ plan|our\ rumba\ ticket\ benefit\ package|our\ rumba\ ticket\ benefits\ package|your\ rumba\ ticket\ benefit\ program|your\ rumba\ ticket\ benefit\ plan|rumba\ ticket\ benefit\ for\ remote\ staff|rumba\ ticket\ benefits\ for\ remote\ staff|rumba\ ticket\ benefit\ for\ remote\ employees|rumba\ ticket\ benefits\ for\ remote\ employees|rumba\ ticket\ benefit\ for\ remote\ team|rumba\ ticket\ benefit\ for\ remote\ workers|rumba\ ticket\ benefit\ for\ remote\ team\ members|remote\ rumba\ ticket\ benefit|remote\ rumba\ ticket\ benefits|remote\ rumba\ ticket\ benefit\ program|rumba\ ticket\ benefit\ for\ hybrid\ staff|rumba\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\ for\ on\-site\ staff|staff\ rumba\ ticket\ benefit|staff\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ schemes|rumba\ ticket\ benefits\ schemes|rumba\ ticket\ benefit\ of\ \$50|rumba\ ticket\ benefits\ of\ \$50|rumba\ ticket\ benefit\ of\ \$25|rumba\ ticket\ benefit\ of\ \$200|monthly\ free\ rumba\ ticket\ benefits|free\ monthly\ rumba\ ticket\ benefit\ program|with\ rumba\ ticket\ benefits|with\ the\ rumba\ ticket\ benefit|with\ the\ rumba\ ticket\ benefits|our\ rumba\ ticket\ benefit\ for\ staff|our\ rumba\ ticket\ benefits\ for\ staff|our\ rumba\ ticket\ benefit\ for\ employees|our\ rumba\ ticket\ benefit\ for\ team|your\ rumba\ ticket\ benefit\ for\ staff|rumba\ ticket\ benefits\ provided|rumba\ ticket\ benefit\ provided\ for\ staff|weekly\ rumba\ ticket\ benefit\ program|weekly\ rumba\ ticket\ benefits\ program|weekly\ rumba\ ticket\ benefit\ plan|daily\ rumba\ ticket\ benefit\ program|rumba\ ticket\ benefit\ for\ part\-timers|rumba\ ticket\ benefits\ for\ part\-timers|rumba\ ticket\ benefit\ for\ part\-time\ staff|rumba\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ rumba\ ticket\ benefit|complimentary\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ for\ vendors|rumba\ ticket\ benefits\ for\ vendors|rumba\ ticket\ benefit\ onsite|rumba\ ticket\ benefits\ onsite|rumba\ ticket\ benefit\ on\-site|rumba\ ticket\ benefit\ for\ seasonal\ staff|rumba\ ticket\ benefits\ for\ seasonal\ staff|rumba\ ticket\ benefit\ for\ temporary\ staff|rumba\ ticket\ benefits\ for\ temporary\ staff|rumba\ ticket\ benefit\ for\ contract\ staff|rumba\ ticket\ benefits\ for\ contract\ staff|rumba\ ticket\ benefits\ for\ on\-site\ staff|rumba\ ticket\ benefits\ for\ on\-site\ employees|rumba\ ticket\ benefits\ for\ hybrid\ staff|rumba\ ticket\ benefits\ for\ hybrid\ employees|rumba\ ticket\ benefit\ for\ hybrid\ team|rumba\ ticket\ benefits\ for\ hybrid\ team|rumba\ ticket\ benefits\ for\ remote\ workers|rumba\ ticket\ benefit\ for\ on\-site\ team|rumba\ ticket\ benefits\ for\ on\-site\ team|rumba\ ticket\ benefit\ for\ on\-site\ workers|rumba\ ticket\ benefits\ for\ on\-site\ workers|rumba\ ticket\ benefit\ included\ for\ everyone|rumba\ ticket\ benefits\ included\ for\ everyone|rumba\ ticket\ benefit\ \(free\)|rumba\ ticket\ benefits\ \(free\)|rumba\ ticket\ benefit\ for\ seasonal\ employees|rumba\ ticket\ benefit\ for\ temporary\ employees|seasonal\ rumba\ ticket\ benefit|temporary\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\ for\ seasonal\ workers|rumba\ ticket\ benefits\ for\ seasonal\ workers|rumba\ ticket\ benefit\ for\ contract\ workers|rumba\ ticket\ benefits\ for\ contract\ workers|rumba\ ticket\ benefit\ for\ hybrid\ workers|rumba\ ticket\ benefits\ for\ hybrid\ workers|rumba\ ticket\ benefit\ options|rumba\ ticket\ benefits\ options|rumba\ ticket\ benefit\ option|rumba\ ticket\ benefit\ for\ volunteers|rumba\ ticket\ benefits\ for\ volunteers|rumba\ ticket\ benefits\?|rumba\ ticket\ benefits:|rumba\ ticket\ benefits\.|rumba\ ticket\ benefits!|rumba\ ticket\ benefits\)|rumba\ ticket\ benefit\ included\ for\ all|employees\ rumba\ ticket\ benefit|employees\ rumba\ ticket\ benefits|a\ rumba\ ticket\ benefit\ for\ employees|a\ rumba\ ticket\ benefit\ for\ staff|the\ rumba\ ticket\ benefit\ for\ employees|the\ rumba\ ticket\ benefit\ for\ staff|rumba\ ticket\ benefit\ for\ the\ whole\ team|rumba\ ticket\ benefits\ for\ the\ whole\ team|rumba\ ticket\ benefit\ for\ everybody|rumba\ ticket\ benefits\ for\ everybody|paid\ rumba\ ticket\ benefit|paid\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ reimbursement|rumba\ ticket\ benefits\ reimbursement|rumba\ ticket\ benefit\ for\ new\ staff|rumba\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ rumba\ ticket\ benefit|includes\ generous\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\ for\ new\ employees|rumba\ ticket\ benefits\ for\ new\ employees|rumba\ ticket\ benefit\ for\ all|rumba\ ticket\ benefits\ for\ all|rumba\ ticket\ benefit\ for\ the\ staff|rumba\ ticket\ benefits\ for\ the\ staff|rumba\ ticket\ benefit\ for\ the\ employees|rumba\ ticket\ benefits\ for\ the\ employees|rumba\ ticket\ benefit\ for\ people|rumba\ ticket\ benefits\ for\ people|rumba\ ticket\ benefit\ for\ the\ office|rumba\ ticket\ benefits\ for\ the\ office|offers\ rumba\ ticket\ benefit|offers\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ at\ no\ cost|rumba\ ticket\ benefits\ at\ no\ cost|rumba\ ticket\ benefit\ annually|rumba\ ticket\ benefits\ annually|rumba\ ticket\ benefit\ yearly|rumba\ ticket\ benefits\ yearly|rumba\ ticket\ benefit\ for\ staff\ members|rumba\ ticket\ benefits\ for\ staff\ members|rumba\ ticket\ benefit\ of\ \$75|rumba\ ticket\ benefit\ of\ \$150|rumba\ ticket\ benefit\ of\ \$1000|yearly\ rumba\ ticket\ benefit|yearly\ rumba\ ticket\ benefits|we\ offer\ a\ rumba\ ticket\ benefit|we\ offer\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\ applies|rumba\ ticket\ benefits\ apply|rumba\ ticket\ benefit\ eligibility|rumba\ ticket\ benefits\ eligibility|rumba\ ticket\ benefit\ for\ freelancers|rumba\ ticket\ benefits\ for\ freelancers|rumba\ ticket\ benefit\ for\ gig\ workers|rumba\ ticket\ benefit\ for\ shift\ workers|rumba\ ticket\ benefit\ for\ night\ staff|rumba\ ticket\ benefit\ for\ weekend\ staff|rumba\ ticket\ benefit\ for\ hourly\ staff|rumba\ ticket\ benefit\ for\ managers|rumba\ ticket\ benefit\ for\ directors|rumba\ ticket\ benefit\ for\ drivers|rumba\ ticket\ benefit\ for\ nurses|rumba\ ticket\ benefit\ for\ trainees|rumba\ ticket\ benefit\ for\ part\-time\ workers|rumba\ ticket\ benefits\ for\ part\-time\ workers|rumba\ ticket\ benefit\ for\ full\-time\ workers|rumba\ ticket\ benefits\ for\ full\-time\ workers|rumba\ ticket\ benefit\ for\ our\ contractors|rumba\ ticket\ benefits\ for\ our\ contractors|rumba\ ticket\ benefit\ of\ \$250|rumba\ ticket\ benefit\ of\ \$300|rumba\ ticket\ benefit\ worth\ \$100|rumba\ ticket\ benefit\ worth\ \$500|rumba\ ticket\ benefit\ up\ to\ \$100|rumba\ ticket\ benefits\ up\ to\ \$100|rumba\ ticket\ benefit\ \(monthly\)|rumba\ ticket\ benefits\ \(monthly\)|rumba\ ticket\ benefit\ \(remote\)|rumba\ ticket\ benefit\ \(for\ employees\)|rumba\ ticket\ benefit\ subsidy|rumba\ ticket\ benefit\ discount|rumba\ ticket\ benefit\ voucher|subsidized\ rumba\ ticket\ benefit|subsidized\ rumba\ ticket\ benefits|company\ rumba\ ticket\ benefit|company\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ –\ program|rumba\ ticket\ benefit\ –\ included|rumba\ ticket\ benefit!!|rumba\ ticket\ benefits!!|rumba\ ticket\ benefit!\?|rumba\ ticket\ benefit\ for\ students|rumba\ ticket\ benefits\ for\ students|rumba\ ticket\ benefit\ for\ learners|rumba\ ticket\ benefits\ for\ learners|rumba\ ticket\ benefit\ for\ pupils|rumba\ ticket\ benefit\ for\ teachers|rumba\ ticket\ benefit\ for\ parents|rumba\ ticket\ benefit\ for\ graduates|rumba\ ticket\ benefit\ for\ alumni|rumba\ ticket\ benefit\ for\ a\ student|student\ rumba\ ticket\ benefit|student\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ credit|rumba\ ticket\ benefits\ credit|rumba\ ticket\ benefit\ credits|rumba\ ticket\ benefit\ worth\ \$250|rumba\ ticket\ benefits\ worth\ \$250|rumba\ ticket\ benefit\ worth\ \$50|rumba\ ticket\ benefit\ worth\ \$200|rumba\ ticket\ benefit\ worth\ \$75|rumba\ ticket\ benefit\ worth\ \$150|rumba\ ticket\ benefit\ of\ \$500|rumba\ ticket\ benefits\ of\ \$500|rumba\ ticket\ benefit\ up\ to\ \$250|rumba\ ticket\ benefits\ up\ to\ \$250|rumba\ ticket\ benefit\ allowance|rumba\ ticket\ benefits\ allowance|rumba\ ticket\ benefit\ cashback|rumba\ ticket\ benefit\ rebate|rumba\ ticket\ benefit\ refund|rumba\ ticket\ benefit\-programs|rumba\ ticket\ benefits\-programs|rumba\ ticket\ benefit\-plans|rumba\ ticket\ benefit\-packages|rumba\ ticket\ benefit–program|rumba\ ticket\ benefit–programs|rumba\ ticket\ benefit–plan|rumba\ ticket\ benefit–plans|rumba\ ticket\ benefit–package|rumba\ ticket\ benefit–packages|rumba\ ticket\ benefits–program|rumba\ ticket\ benefits–programs|rumba\ ticket\ benefit—program|rumba\ ticket\ benefit—programs|rumba\ ticket\ benefit—plan|rumba\ ticket\ benefit—package|rumba\ ticket\ benefit\ \(staff\)|rumba\ ticket\ benefits\ \(staff\)|rumba\ ticket\ benefit\ \(employees\)|rumba\ ticket\ benefit\ \(team\)|rumba\ ticket\ benefit\ \(all\ staff\)|rumba\ ticket\ benefit\ \(everyone\)|rumba\ ticket\ benefit\ \(for\ staff\)|no\ rumba\ ticket\ benefit|no\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ policy|rumba\ ticket\ benefits\ policy|rumba\ ticket\ benefit\ policies|rumba\ ticket\ benefits–plan|rumba\ ticket\ benefits–plans|rumba\ ticket\ benefits–package|rumba\ ticket\ benefits–packages|rumba\ ticket\ benefits—program|rumba\ ticket\ benefits—programs|rumba\ ticket\ benefits—plan|rumba\ ticket\ benefits—plans|rumba\ ticket\ benefits—package|rumba\ ticket\ benefits—packages|rumba\ ticket\ benefit—plans|rumba\ ticket\ benefit—packages|rumba\ ticket\ benefit\-perk|rumba\ ticket\ benefit\-perks|rumba\ ticket\ benefits\-perk|rumba\ ticket\ benefit\-scheme|rumba\ ticket\ benefit\-schemes|rumba\ ticket\ benefit\-option|rumba\ ticket\ benefit\-options|rumba\ ticket\ benefit\-policy|rumba\ ticket\ benefit\-policies|rumba\ ticket\ benefit\-entitlement|rumba\ ticket\ benefit\-reimbursement|rumba\ ticket\ benefit\-stipend|rumba\ ticket\ benefit\-allowance|a\ rumba\ ticket\ benefit\ plan|a\ rumba\ ticket\ benefit\ plans|a\ rumba\ ticket\ benefit\ package|a\ rumba\ ticket\ benefit\ packages|a\ rumba\ ticket\ benefits\ plan|a\ rumba\ ticket\ benefits\ package|a\ rumba\ ticket\ benefit\ perk|a\ rumba\ ticket\ benefit\ scheme|a\ rumba\ ticket\ benefit\ policy|the\ rumba\ ticket\ benefit\ plan|the\ rumba\ ticket\ benefit\ package|the\ rumba\ ticket\ benefits\ plan|the\ rumba\ ticket\ benefits\ package|the\ rumba\ ticket\ benefit\ perk|the\ rumba\ ticket\ benefit\ scheme|rumba\ ticket\ benefit\ today|rumba\ ticket\ benefits\ today|rumba\ ticket\ benefit\ now|rumba\ ticket\ benefits\ now|rumba\ ticket\ benefit\ plan\ today|rumba\ ticket\ benefit\ program\ today|rumba\ ticket\ benefit\ of\ \$400|rumba\ ticket\ benefits\ of\ \$400|rumba\ ticket\ benefit\ worth\ \$400|rumba\ ticket\ benefits\ worth\ \$400|rumba\ ticket\ benefit\ up\ to\ \$400|rumba\ ticket\ benefits\ up\ to\ \$400|rumba\ ticket\ benefit\ of\ \$600|rumba\ ticket\ benefits\ of\ \$600|rumba\ ticket\ benefit\ worth\ \$600|rumba\ ticket\ benefits\ worth\ \$600|rumba\ ticket\ benefit\ up\ to\ \$600|rumba\ ticket\ benefits\ up\ to\ \$600|rumba\ ticket\ benefit\ of\ \$800|rumba\ ticket\ benefits\ of\ \$800|rumba\ ticket\ benefit\ worth\ \$800|rumba\ ticket\ benefits\ worth\ \$800|rumba\ ticket\ benefit\ up\ to\ \$800|rumba\ ticket\ benefits\ up\ to\ \$800|rumba\ ticket\ benefit\ for\ dads|rumba\ ticket\ benefits\ for\ dads|rumba\ ticket\ benefit\ for\ fathers|rumba\ ticket\ benefits\ for\ fathers|rumba\ ticket\ benefits\ for\ parents|rumba\ ticket\ benefit\ for\ crew|rumba\ ticket\ benefits\ for\ crew|rumba\ ticket\ benefit\ for\ aides|rumba\ ticket\ benefits\ for\ aides|rumba\ ticket\ benefit\ for\ temps|rumba\ ticket\ benefits\ for\ temps|rumba\ ticket\ benefit\ for\ helpers|rumba\ ticket\ benefits\ for\ helpers|rumba\ ticket\ benefit\ for\ apprentices|rumba\ ticket\ benefits\ for\ apprentices|rumba\ ticket\ benefit\ for\ applicants|rumba\ ticket\ benefits\ for\ applicants|rumba\ ticket\ benefit\ for\ candidates|rumba\ ticket\ benefits\ for\ candidates|rumba\ ticket\ benefit\ for\ executives|rumba\ ticket\ benefits\ for\ executives|rumba\ ticket\ benefit\ bonus|rumba\ ticket\ benefits\ bonus|rumba\ ticket\ benefit\ grant|rumba\ ticket\ benefits\ grant|rumba\ ticket\ benefit\ points|rumba\ ticket\ benefits\ points|rumba\ ticket\ benefit\ reward|rumba\ ticket\ benefits\ reward|rumba\ ticket\ benefit\ coverage|rumba\ ticket\ benefits\ coverage|rumba\ ticket\ benefit\ fund|rumba\ ticket\ benefits\ fund|rumba\ ticket\ benefit\ support|rumba\ ticket\ benefits\ support|additional\ rumba\ ticket\ benefit|additional\ rumba\ ticket\ benefits|extra\ rumba\ ticket\ benefit|extra\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ \$400|rumba\ ticket\ benefits\ \$400|rumba\ ticket\ benefit\ \$600|rumba\ ticket\ benefits\ \$600|rumba\ ticket\ benefit\ \$800|rumba\ ticket\ benefits\ \$800|rumba\ ticket\ benefit\ \$900|rumba\ ticket\ benefits\ \$900|rumba\ ticket\ benefit\ of\ \$900|rumba\ ticket\ benefits\ of\ \$900|rumba\ ticket\ benefit\ worth\ \$900|rumba\ ticket\ benefits\ worth\ \$900|rumba\ ticket\ benefit\ up\ to\ \$900|rumba\ ticket\ benefits\ up\ to\ \$900|rumba\ ticket\ benefit\ for\ moms|rumba\ ticket\ benefits\ for\ moms|rumba\ ticket\ benefit\ for\ mothers|rumba\ ticket\ benefits\ for\ mothers|rumba\ ticket\ benefit\ for\ kids|rumba\ ticket\ benefits\ for\ kids|rumba\ ticket\ benefit\ for\ children|rumba\ ticket\ benefits\ for\ children|rumba\ ticket\ benefit\ for\ seniors|rumba\ ticket\ benefits\ for\ seniors|rumba\ ticket\ benefit\ for\ retirees|rumba\ ticket\ benefits\ for\ retirees|rumba\ ticket\ benefit\ for\ veterans|rumba\ ticket\ benefits\ for\ veterans|rumba\ ticket\ benefit\ for\ spouses|rumba\ ticket\ benefits\ for\ spouses|rumba\ ticket\ benefit\ for\ partners|rumba\ ticket\ benefits\ for\ partners|rumba\ ticket\ benefit\ for\ families|rumba\ ticket\ benefits\ for\ families|rumba\ ticket\ benefit\ for\ dependents|rumba\ ticket\ benefits\ for\ dependents|rumba\ ticket\ benefit\ card|rumba\ ticket\ benefits\ card|rumba\ ticket\ benefit\ pass|rumba\ ticket\ benefits\ pass|rumba\ ticket\ benefit\ access|rumba\ ticket\ benefits\ access|rumba\ ticket\ benefit\ entry|rumba\ ticket\ benefits\ entry|rumba\ ticket\ benefit\ \$1000|rumba\ ticket\ benefits\ \$1000|rumba\ ticket\ benefit\ worth\ \$1000|rumba\ ticket\ benefits\ worth\ \$1000|rumba\ ticket\ benefit\ up\ to\ \$1000|rumba\ ticket\ benefits\ up\ to\ \$1000|rumba\ ticket\ benefit\ \$125|rumba\ ticket\ benefits\ \$125|rumba\ ticket\ benefit\ \$175|rumba\ ticket\ benefits\ \$175|rumba\ ticket\ benefit\ for\ grandparents|rumba\ ticket\ benefits\ for\ grandparents|rumba\ ticket\ benefit\ for\ toddlers|rumba\ ticket\ benefits\ for\ toddlers|rumba\ ticket\ benefit\ for\ infants|rumba\ ticket\ benefits\ for\ infants|rumba\ ticket\ benefit\ for\ babies|rumba\ ticket\ benefits\ for\ babies|rumba\ ticket\ benefit\ for\ teens|rumba\ ticket\ benefits\ for\ teens|rumba\ ticket\ benefit\ for\ teenagers|rumba\ ticket\ benefits\ for\ teenagers|rumba\ ticket\ benefit\ for\ adults|rumba\ ticket\ benefits\ for\ adults|rumba\ ticket\ benefit\ for\ women|rumba\ ticket\ benefits\ for\ women|rumba\ ticket\ benefit\ for\ men|rumba\ ticket\ benefits\ for\ men|rumba\ ticket\ benefit\ for\ girls|rumba\ ticket\ benefits\ for\ girls|rumba\ ticket\ benefit\ for\ boys|rumba\ ticket\ benefits\ for\ boys|rumba\ ticket\ benefit\ ticket|rumba\ ticket\ benefits\ ticket|rumba\ ticket\ benefits\ voucher|rumba\ ticket\ benefit\ membership|rumba\ ticket\ benefits\ membership|rumba\ ticket\ benefit\ subscription|rumba\ ticket\ benefits\ subscription|rumba\ ticket\ benefit\ \$1500|rumba\ ticket\ benefits\ \$1500|rumba\ ticket\ benefit\ worth\ \$1500|rumba\ ticket\ benefits\ worth\ \$1500|rumba\ ticket\ benefit\ up\ to\ \$1500|rumba\ ticket\ benefits\ up\ to\ \$1500|rumba\ ticket\ benefit\ \$225|rumba\ ticket\ benefits\ \$225|rumba\ ticket\ benefit\ \$275|rumba\ ticket\ benefits\ \$275|rumba\ ticket\ benefit\ is\ included|rumba\ ticket\ benefits\ are\ included|rumba\ ticket\ benefit\ is\ provided|rumba\ ticket\ benefits\ are\ provided|rumba\ ticket\ benefit\ \-\ included|rumba\ ticket\ benefits\ \-\ included|rumba\ ticket\ benefit\ \-\ provided|rumba\ ticket\ benefits\ \-\ provided|a\ monthly\ rumba\ ticket\ benefit|a\ monthly\ rumba\ ticket\ benefits|the\ monthly\ rumba\ ticket\ benefit|rumba\ ticket\ benefit\ per\ month|rumba\ ticket\ benefits\ per\ month|rumba\ ticket\ benefit\ per\ year|rumba\ ticket\ benefits\ per\ year|rumba\ ticket\ benefit\ \(worth\ \$100\)|rumba\ ticket\ benefits\ \(worth\ \$100\)|rumba\ ticket\ benefit\ \&\ more|rumba\ ticket\ benefits\ \&\ more|rumba\ ticket\ benefit\ from\ day\ one|rumba\ ticket\ benefits\ from\ day\ one|rumba\ ticket\ benefit\ for\ every\ employee|rumba\ ticket\ benefits\ for\ every\ employee|rumba\ ticket\ benefit\ for\ each\ employee|rumba\ ticket\ benefits\ for\ each\ employee|rumba\ ticket\ benefit\ for\ every\ worker|rumba\ ticket\ benefits\ for\ every\ worker|rumba\ ticket\ benefit\ for\ each\ worker|rumba\ ticket\ benefits\ for\ each\ worker|rumba\ ticket\ benefit\ for\ employee|rumba\ ticket\ benefits\ for\ employee|rumba\ ticket\ benefit\ for\ worker|rumba\ ticket\ benefits\ for\ worker|rumba\ ticket\ benefit\ for\ all\ the\ staff|rumba\ ticket\ benefits\ for\ all\ the\ staff|rumba\ ticket\ benefit\ for\ all\ the\ employees|rumba\ ticket\ benefits\ for\ all\ the\ employees|rumba\ ticket\ benefit\ perks|rumba\ ticket\ benefits\ perks|rumba\ ticket\ benefit\ weekly|rumba\ ticket\ benefits\ weekly|rumba\ ticket\ benefit\ \$700|rumba\ ticket\ benefits\ \$700|rumba\ ticket\ benefit\ \$500|rumba\ ticket\ benefits\ \$500|rumba\ ticket\ benefit\ worth\ \$950|rumba\ ticket\ benefits\ worth\ \$950|rumba\ ticket\ benefit\ worth\ \$700|rumba\ ticket\ benefits\ worth\ \$700|rumba\ ticket\ benefit\ up\ to\ \$700|rumba\ ticket\ benefits\ up\ to\ \$700|rumba\ ticket\ benefit\ for\ sons|rumba\ ticket\ benefits\ for\ sons|rumba\ ticket\ benefit\ for\ daughters|rumba\ ticket\ benefits\ for\ daughters|rumba\ ticket\ benefit\ for\ siblings|rumba\ ticket\ benefits\ for\ siblings|rumba\ ticket\ benefit\ for\ brothers|rumba\ ticket\ benefits\ for\ brothers|rumba\ ticket\ benefit\ for\ sisters|rumba\ ticket\ benefits\ for\ sisters|rumba\ ticket\ benefit\ for\ husbands|rumba\ ticket\ benefits\ for\ husbands|rumba\ ticket\ benefit\ for\ wives|rumba\ ticket\ benefits\ for\ wives|rumba\ ticket\ benefit\ for\ grandchildren|rumba\ ticket\ benefits\ for\ grandchildren|rumba\ ticket\ benefit\ for\ nieces|rumba\ ticket\ benefits\ for\ nieces|rumba\ ticket\ benefit\ for\ nephews|rumba\ ticket\ benefits\ for\ nephews|rumba\ ticket\ benefit\ for\ uncles|rumba\ ticket\ benefits\ for\ uncles|rumba\ ticket\ benefit\ for\ aunts|rumba\ ticket\ benefits\ for\ aunts|rumba\ ticket\ benefit\ for\ cousins|rumba\ ticket\ benefits\ for\ cousins|rumba\ ticket\ benefit\ wallet|rumba\ ticket\ benefits\ wallet|rumba\ ticket\ benefit\ gift|rumba\ ticket\ benefits\ gift|rumba\ ticket\ benefit\ coupon|rumba\ ticket\ benefits\ coupon|rumba\ ticket\ benefit\ deal|rumba\ ticket\ benefits\ deal|rumba\ ticket\ benefit\ credit\ card|rumba\ ticket\ benefits\ credit\ card|rumba\ ticket\ benefit\ gift\ card|rumba\ ticket\ benefits\ gift\ card|rumba\ ticket\ benefit\ \$2000|rumba\ ticket\ benefits\ \$2000|rumba\ ticket\ benefit\ worth\ \$2000|rumba\ ticket\ benefits\ worth\ \$2000|rumba\ ticket\ benefit\ up\ to\ \$2000|rumba\ ticket\ benefits\ up\ to\ \$2000|rumba\ ticket\ benefit\ \$325|rumba\ ticket\ benefits\ \$325|rumba\ ticket\ benefit\ \$375|rumba\ ticket\ benefits\ \$375|rumba\ ticket\ benefit…|rumba\ ticket\ benefits…|rumba\ ticket\ benefit\ …|rumba\ ticket\ benefits\ …|rumba\ ticket\ benefit\-|rumba\ ticket\ benefits\-|rumba\ ticket\ benefit\ \-|rumba\ ticket\ benefits\ \-|rumba\ ticket\ benefit–|rumba\ ticket\ benefits–|rumba\ ticket\ benefit—|rumba\ ticket\ benefits—|rumba\ ticket\ benefit\ wallet\ for\ employees|rumba\ ticket\ benefits\ wallet\ for\ employees|rumba\ ticket\ benefit\ wallet\ for\ staff|rumba\ ticket\ benefits\ wallet\ for\ staff|rumba\ ticket\ benefit\ for\ in\-laws|rumba\ ticket\ benefits\ for\ in\-laws|rumba\ ticket\ benefit\ for\ stepchildren|rumba\ ticket\ benefits\ for\ stepchildren|rumba\ ticket\ benefit\ for\ stepkids|rumba\ ticket\ benefits\ for\ stepkids|rumba\ ticket\ benefit\ for\ foster\ children|rumba\ ticket\ benefits\ for\ foster\ children|rumba\ ticket\ benefit\ for\ adopted\ children|rumba\ ticket\ benefits\ for\ adopted\ children|rumba\ ticket\ benefit\ for\ godchildren|rumba\ ticket\ benefits\ for\ godchildren|rumba\ ticket\ benefit\ for\ grandsons|rumba\ ticket\ benefits\ for\ grandsons|rumba\ ticket\ benefit\ for\ granddaughters|rumba\ ticket\ benefits\ for\ granddaughters|rumba\ ticket\ benefit\ for\ great\-grandchildren|rumba\ ticket\ benefits\ for\ great\-grandchildren|rumba\ ticket\ benefit\ for\ parents\-in\-law|rumba\ ticket\ benefits\ for\ parents\-in\-law|rumba\ ticket\ benefit\ for\ mothers\-in\-law|rumba\ ticket\ benefits\ for\ mothers\-in\-law|rumba\ ticket\ benefit\ for\ fathers\-in\-law|rumba\ ticket\ benefits\ for\ fathers\-in\-law|rumba\ ticket\ benefit\ for\ sisters\-in\-law|rumba\ ticket\ benefits\ for\ sisters\-in\-law|rumba\ ticket\ benefit\ for\ brothers\-in\-law|rumba\ ticket\ benefits\ for\ brothers\-in\-law|rumba\ ticket\ benefit\ check|rumba\ ticket\ benefits\ check|rumba\ ticket\ benefit\ payout|rumba\ ticket\ benefits\ payout|rumba\ ticket\ benefit\ app|rumba\ ticket\ benefits\ app|rumba\ ticket\ benefit\ portal|rumba\ ticket\ benefits\ portal|rumba\ ticket\ benefit\ account|rumba\ ticket\ benefits\ account|rumba\ ticket\ benefit\ balance|rumba\ ticket\ benefits\ balance|rumba\ ticket\ benefit\ \$2500|rumba\ ticket\ benefits\ \$2500|rumba\ ticket\ benefit\ worth\ \$2500|rumba\ ticket\ benefits\ worth\ \$2500|rumba\ ticket\ benefit\ up\ to\ \$2500|rumba\ ticket\ benefits\ up\ to\ \$2500|rumba\ ticket\ benefit\ \$100|rumba\ ticket\ benefits\ \$100|rumba\ ticket\ benefit\ \$425|rumba\ ticket\ benefits\ \$425|rumba\ ticket\ benefit\ \$475|rumba\ ticket\ benefits\ \$475|rumba\ ticket\ benefit\ each\ month|rumba\ ticket\ benefits\ each\ month|rumba\ ticket\ benefit\ every\ month|rumba\ ticket\ benefits\ every\ month|rumba\ ticket\ benefit\ each\ year|rumba\ ticket\ benefits\ each\ year|rumba\ ticket\ benefit\ every\ year|rumba\ ticket\ benefits\ every\ year|rumba\ ticket\ benefit\ each\ week|rumba\ ticket\ benefits\ each\ week|rumba\ ticket\ benefit\ every\ week|rumba\ ticket\ benefits\ every\ week|rumba\ ticket\ benefit\ each\ day|rumba\ ticket\ benefits\ each\ day|rumba\ ticket\ benefit\ every\ day|rumba\ ticket\ benefits\ every\ day|rumba\ ticket\ benefit\ per\ week|rumba\ ticket\ benefits\ per\ week|rumba\ ticket\ benefit\ per\ day|rumba\ ticket\ benefits\ per\ day|rumba\ ticket\ benefit;|rumba\ ticket\ benefits;|rumba\ ticket\ benefit,|rumba\ ticket\ benefits,|rumba\ ticket\ benefit\ check\ for\ employees|rumba\ ticket\ benefits\ check\ for\ employees|rumba\ ticket\ benefit\ account\ for\ staff|rumba\ ticket\ benefits\ account\ for\ staff|free\ rumba\ ticket\ benefits\ for\ all\ staff|free\ rumba\ ticket\ benefit\ for\ all\ employees|free\ rumba\ ticket\ benefits\ for\ all\ employees|free\ rumba\ ticket\ benefits\ for\ team|free\ rumba\ ticket\ benefit\ for\ volunteers|free\ rumba\ ticket\ benefits\ for\ volunteers|free\ rumba\ ticket\ benefit\ for\ workers|free\ rumba\ ticket\ benefits\ for\ workers|free\ rumba\ ticket\ benefit\ for\ everyone|free\ rumba\ ticket\ benefits\ for\ everyone|free\ rumba\ ticket\ benefit\ for\ team\ members|free\ rumba\ ticket\ benefits\ for\ team\ members|free\ rumba\ ticket\ benefit\ for\ colleagues|free\ rumba\ ticket\ benefits\ for\ colleagues|includes\ rumba\ ticket\ benefit\ for\ staff|includes\ rumba\ ticket\ benefits\ for\ staff|includes\ rumba\ ticket\ benefit\ for\ employees|includes\ rumba\ ticket\ benefits\ for\ employees|includes\ rumba\ ticket\ benefit\ for\ all\ staff|includes\ rumba\ ticket\ benefits\ for\ all\ staff|includes\ rumba\ ticket\ benefit\ for\ all\ employees|includes\ rumba\ ticket\ benefits\ for\ all\ employees|includes\ rumba\ ticket\ benefit\ for\ team|includes\ rumba\ ticket\ benefits\ for\ team|includes\ rumba\ ticket\ benefit\ for\ volunteers|includes\ rumba\ ticket\ benefits\ for\ volunteers|includes\ rumba\ ticket\ benefit\ for\ workers|includes\ rumba\ ticket\ benefits\ for\ workers|includes\ rumba\ ticket\ benefit\ for\ everyone|includes\ rumba\ ticket\ benefits\ for\ everyone|includes\ rumba\ ticket\ benefit\ for\ team\ members|includes\ rumba\ ticket\ benefits\ for\ team\ members|includes\ rumba\ ticket\ benefit\ for\ colleagues|includes\ rumba\ ticket\ benefits\ for\ colleagues|with\ rumba\ ticket\ benefit\ for\ staff|with\ rumba\ ticket\ benefits\ for\ staff|with\ rumba\ ticket\ benefit\ for\ employees|with\ rumba\ ticket\ benefits\ for\ employees|with\ rumba\ ticket\ benefit\ for\ all\ staff|with\ rumba\ ticket\ benefits\ for\ all\ staff|with\ rumba\ ticket\ benefit\ for\ all\ employees|with\ rumba\ ticket\ benefits\ for\ all\ employees|with\ rumba\ ticket\ benefit\ for\ team|with\ rumba\ ticket\ benefits\ for\ team|with\ rumba\ ticket\ benefit\ for\ volunteers|with\ rumba\ ticket\ benefits\ for\ volunteers|with\ rumba\ ticket\ benefit\ for\ workers|with\ rumba\ ticket\ benefits\ for\ workers|with\ rumba\ ticket\ benefit\ for\ everyone|with\ rumba\ ticket\ benefits\ for\ everyone|with\ rumba\ ticket\ benefit\ for\ team\ members|with\ rumba\ ticket\ benefits\ for\ team\ members|with\ rumba\ ticket\ benefit\ for\ colleagues|with\ rumba\ ticket\ benefits\ for\ colleagues|our\ rumba\ ticket\ benefits\ for\ employees|our\ rumba\ ticket\ benefit\ for\ all\ staff|our\ rumba\ ticket\ benefits\ for\ all\ staff|our\ rumba\ ticket\ benefit\ for\ all\ employees|our\ rumba\ ticket\ benefits\ for\ all\ employees|our\ rumba\ ticket\ benefits\ for\ team|our\ rumba\ ticket\ benefit\ for\ volunteers|our\ rumba\ ticket\ benefits\ for\ volunteers|our\ rumba\ ticket\ benefit\ for\ workers|our\ rumba\ ticket\ benefits\ for\ workers|our\ rumba\ ticket\ benefit\ for\ everyone|our\ rumba\ ticket\ benefits\ for\ everyone|our\ rumba\ ticket\ benefit\ for\ team\ members|our\ rumba\ ticket\ benefits\ for\ team\ members|our\ rumba\ ticket\ benefit\ for\ colleagues|our\ rumba\ ticket\ benefits\ for\ colleagues|your\ rumba\ ticket\ benefits\ for\ staff|your\ rumba\ ticket\ benefit\ for\ employees|your\ rumba\ ticket\ benefits\ for\ employees|your\ rumba\ ticket\ benefit\ for\ all\ staff|your\ rumba\ ticket\ benefits\ for\ all\ staff|your\ rumba\ ticket\ benefit\ for\ all\ employees|your\ rumba\ ticket\ benefits\ for\ all\ employees|your\ rumba\ ticket\ benefit\ for\ team|your\ rumba\ ticket\ benefits\ for\ team|your\ rumba\ ticket\ benefit\ for\ volunteers|your\ rumba\ ticket\ benefits\ for\ volunteers|your\ rumba\ ticket\ benefit\ for\ workers|your\ rumba\ ticket\ benefits\ for\ workers|your\ rumba\ ticket\ benefit\ for\ everyone|your\ rumba\ ticket\ benefits\ for\ everyone|your\ rumba\ ticket\ benefit\ for\ team\ members|your\ rumba\ ticket\ benefits\ for\ team\ members|your\ rumba\ ticket\ benefit\ for\ colleagues|your\ rumba\ ticket\ benefits\ for\ colleagues|rumba\ ticket\ benefit\ for\ widows|rumba\ ticket\ benefits\ for\ widows|rumba\ ticket\ benefit\ for\ widowers|rumba\ ticket\ benefits\ for\ widowers|rumba\ ticket\ benefit\ for\ orphans|rumba\ ticket\ benefits\ for\ orphans|rumba\ ticket\ benefit\ for\ foster\ parents|rumba\ ticket\ benefits\ for\ foster\ parents|rumba\ ticket\ benefit\ for\ single\ parents|rumba\ ticket\ benefits\ for\ single\ parents|rumba\ ticket\ benefit\ for\ new\ parents|rumba\ ticket\ benefits\ for\ new\ parents|rumba\ ticket\ benefit\ for\ expecting\ mothers|rumba\ ticket\ benefits\ for\ expecting\ mothers|rumba\ ticket\ benefit\ for\ pregnant\ women|rumba\ ticket\ benefits\ for\ pregnant\ women|rumba\ ticket\ benefit\ helpline|rumba\ ticket\ benefits\ helpline|rumba\ ticket\ benefit\ hotline|rumba\ ticket\ benefits\ hotline|rumba\ ticket\ benefit\ center|rumba\ ticket\ benefits\ center|rumba\ ticket\ benefit\ centre|rumba\ ticket\ benefits\ centre|rumba\ ticket\ benefit\ office|rumba\ ticket\ benefits\ office|rumba\ ticket\ benefit\ desk|rumba\ ticket\ benefits\ desk|rumba\ ticket\ benefit\ line|rumba\ ticket\ benefits\ line|rumba\ ticket\ benefit\ \$3000|rumba\ ticket\ benefits\ \$3000|rumba\ ticket\ benefit\ worth\ \$3000|rumba\ ticket\ benefits\ worth\ \$3000|rumba\ ticket\ benefit\ up\ to\ \$3000|rumba\ ticket\ benefits\ up\ to\ \$3000|rumba\ ticket\ benefit\ \$525|rumba\ ticket\ benefits\ \$525|rumba\ ticket\ benefit\ \$575|rumba\ ticket\ benefits\ \$575|rumba\ ticket\ benefit\ twice\ a\ month|rumba\ ticket\ benefits\ twice\ a\ month|rumba\ ticket\ benefit\ twice\ a\ year|rumba\ ticket\ benefits\ twice\ a\ year|rumba\ ticket\ benefit\ once\ a\ month|rumba\ ticket\ benefits\ once\ a\ month|rumba\ ticket\ benefit\ once\ a\ year|rumba\ ticket\ benefits\ once\ a\ year|rumba\ ticket\ benefit\.\.|rumba\ ticket\ benefits\.\.|free\ rumba\-ticket\ benefit|free\ rumba\-ticket\ benefits|includes\ rumba\-ticket\ benefit|includes\ rumba\-ticket\ benefits|with\ rumba\-ticket\ benefit|with\ rumba\-ticket\ benefits|our\ rumba\-ticket\ benefit|our\ rumba\-ticket\ benefits|your\ rumba\-ticket\ benefit|your\ rumba\-ticket\ benefits|a\ rumba\-ticket\ benefits|the\ rumba\-ticket\ benefit|monthly\ rumba\-ticket\ benefit|monthly\ rumba\-ticket\ benefits|annual\ rumba\-ticket\ benefit|annual\ rumba\-ticket\ benefits|generous\ rumba\-ticket\ benefit|generous\ rumba\-ticket\ benefits|paid\ rumba\-ticket\ benefit|paid\ rumba\-ticket\ benefits|rumba\-ticket\ benefits\ for\ employees|rumba\-ticket\ benefits\ for\ all\ staff|rumba\-ticket\ benefits\ for\ all\ employees|rumba\-ticket\ benefits\ for\ team|rumba\-ticket\ benefit\ for\ volunteers|rumba\-ticket\ benefits\ for\ volunteers|rumba\-ticket\ benefit\ for\ workers|rumba\-ticket\ benefits\ for\ workers|rumba\-ticket\ benefit\ for\ everyone|rumba\-ticket\ benefits\ for\ everyone|rumba\-ticket\ benefit\ for\ team\ members|rumba\-ticket\ benefits\ for\ team\ members|rumba\-ticket\ benefit\ for\ colleagues|rumba\-ticket\ benefits\ for\ colleagues|rumba\-ticket\ benefit\ for\ contractors|rumba\-ticket\ benefits\ for\ contractors|rumba\-ticket\ benefit\ for\ interns|rumba\-ticket\ benefits\ for\ interns|rumba\-ticket\ benefit\ package|rumba\-ticket\ benefits\ package|rumba\-ticket\ benefit\ scheme|rumba\-ticket\ benefits\ scheme|rumba\-ticket\ benefit\ policy|rumba\-ticket\ benefits\ policy|rumba\-ticket\ benefit\ perk|rumba\-ticket\ benefits\ perk|rumba\-ticket\ benefit\ options|rumba\-ticket\ benefits\ options|rumba\ ticket\ benefit\ \$3500|rumba\ ticket\ benefits\ \$3500|rumba\ ticket\ benefit\ worth\ \$3500|rumba\ ticket\ benefits\ worth\ \$3500|rumba\ ticket\ benefit\ up\ to\ \$3500|rumba\ ticket\ benefits\ up\ to\ \$3500|rumba\ ticket\ benefit\ \$625|rumba\ ticket\ benefits\ \$625|rumba\ ticket\ benefit\ \$675|rumba\ ticket\ benefits\ \$675|rumba\ ticket\ benefit\ for\ stepparents|rumba\ ticket\ benefits\ for\ stepparents|rumba\ ticket\ benefit\ for\ stepmothers|rumba\ ticket\ benefits\ for\ stepmothers|rumba\ ticket\ benefit\ for\ stepfathers|rumba\ ticket\ benefits\ for\ stepfathers|rumba\ ticket\ benefit\ for\ godparents|rumba\ ticket\ benefits\ for\ godparents|rumba\ ticket\ benefit\ for\ godmothers|rumba\ ticket\ benefits\ for\ godmothers|rumba\ ticket\ benefit\ for\ godfathers|rumba\ ticket\ benefits\ for\ godfathers|rumba\ ticket\ benefit\ for\ boyfriends|rumba\ ticket\ benefits\ for\ boyfriends|rumba\ ticket\ benefit\ for\ girlfriends|rumba\ ticket\ benefits\ for\ girlfriends|rumba\ ticket\ benefit\ marketplace|rumba\ ticket\ benefits\ marketplace|rumba\ ticket\ benefit\ store|rumba\ ticket\ benefits\ store|rumba\ ticket\ benefit\ shop|rumba\ ticket\ benefits\ shop|rumba\ ticket\ benefit\ catalog|rumba\ ticket\ benefits\ catalog|rumba\ ticket\ benefit\ catalogue|rumba\ ticket\ benefits\ catalogue|rumba\ ticket\ benefit\ directory|rumba\ ticket\ benefits\ directory|rumba\ ticket\ benefit\ guide|rumba\ ticket\ benefits\ guide|rumba\ ticket\ benefit\ handbook|rumba\ ticket\ benefits\ handbook|rumba\ ticket\ benefit\ every\ other\ month|rumba\ ticket\ benefits\ every\ other\ month|rumba\ ticket\ benefit\ every\ other\ year|rumba\ ticket\ benefits\ every\ other\ year|rumba\ ticket\ benefit\ every\ other\ week|rumba\ ticket\ benefits\ every\ other\ week|rumba\ ticket\ benefit\ twice\ weekly|rumba\ ticket\ benefits\ twice\ weekly|rumba\ ticket\ benefit\ twice\ monthly|rumba\ ticket\ benefits\ twice\ monthly|rumba\ ticket\ benefit\ twice\ yearly|rumba\ ticket\ benefits\ twice\ yearly|rumba\ ticket\ benefit\ once\ weekly|rumba\ ticket\ benefits\ once\ weekly|rumba\ ticket\ benefits\.\.\.|"rumba\ ticket\ benefit"|"rumba\ ticket\ benefits"|'rumba\ ticket\ benefit'|'rumba\ ticket\ benefits'|“rumba\ ticket\ benefit”|“rumba\ ticket\ benefits”|‘rumba\ ticket\ benefit’|‘rumba\ ticket\ benefits’|\[rumba\ ticket\ benefit\]|\[rumba\ ticket\ benefits\]|\{rumba\ ticket\ benefit\}|\{rumba\ ticket\ benefits\}|«rumba\ ticket\ benefit»|«rumba\ ticket\ benefits»|\(rumba\ ticket\ benefit|\(rumba\ ticket\ benefits|\[rumba\ ticket\ benefit|\[rumba\ ticket\ benefits|rumba​\ ticket\ benefit|rumba​\ ticket\ benefits|rumba\ ticket\ bene​fit|rumba\ ticket\ bene​fits|rumba‌\ ticket\ benefit|rumba‌\ ticket\ benefits|rumba\ ticket\ bene‌fit|rumba\ ticket\ bene‌fits|rumba‍\ ticket\ benefit|rumba‍\ ticket\ benefits|rumba\ ticket\ bene‍fit|rumba\ ticket\ bene‍fits|rumba­\ ticket\ benefit|rumba­\ ticket\ benefits|rumba\ ticket\ bene­fit|rumba\ ticket\ bene­fits|rumba⁠\ ticket\ benefit|rumba⁠\ ticket\ benefits|rumba\ ticket\ bene⁠fit|rumba\ ticket\ bene⁠fits|rumba﻿\ ticket\ benefit|rumba﻿\ ticket\ benefits|rumba\ ticket\ bene﻿fit|rumba\ ticket\ bene﻿fits|rumba\ ticket\ benefit\ \&\ perks|rumba\ ticket\ benefits\ \&\ perks|rumba\ ticket\ benefit\ \+\ perks|rumba\ ticket\ benefits\ \+\ perks|rumba\ ticket\ benefit\ \&\ benefits|rumba\ ticket\ benefits\ \&\ benefits|rumba\ ticket\ benefit\ \+\ benefits|rumba\ ticket\ benefits\ \+\ benefits|rumba\ ticket\ benefit\ \&\ extras|rumba\ ticket\ benefits\ \&\ extras|rumba\ ticket\ benefit\ \+\ extras|rumba\ ticket\ benefits\ \+\ extras|plus\ rumba\ ticket\ benefit|plus\ rumba\ ticket\ benefits|plus\ rumba\ ticket\ benefit\ program|plus\ rumba\ ticket\ benefits\ program|also\ rumba\ ticket\ benefit|also\ rumba\ ticket\ benefits|also\ rumba\ ticket\ benefit\ program|also\ rumba\ ticket\ benefits\ program|our\ rumba\ ticket\ benefit\ scheme|our\ rumba\ ticket\ benefits\ scheme|our\ rumba\ ticket\ benefit\ perk|our\ rumba\ ticket\ benefits\ perk|your\ rumba\ ticket\ benefits\ program|your\ rumba\ ticket\ benefits\ plan|your\ rumba\ ticket\ benefit\ package|your\ rumba\ ticket\ benefits\ package|your\ rumba\ ticket\ benefit\ scheme|your\ rumba\ ticket\ benefits\ scheme|your\ rumba\ ticket\ benefit\ perk|your\ rumba\ ticket\ benefits\ perk|the\ rumba\ ticket\ benefits\ program|the\ rumba\ ticket\ benefits\ scheme|the\ rumba\ ticket\ benefits\ perk|a\ rumba\ ticket\ benefits\ scheme|a\ rumba\ ticket\ benefits\ perk|free\ rumba\ ticket\ benefit\ package|free\ rumba\ ticket\ benefits\ package|free\ rumba\ ticket\ benefit\ scheme|free\ rumba\ ticket\ benefits\ scheme|free\ rumba\ ticket\ benefit\ perk|free\ rumba\ ticket\ benefits\ perk|staff\ rumba\ ticket\ benefits\ program|staff\ rumba\ ticket\ benefit\ plan|staff\ rumba\ ticket\ benefits\ plan|staff\ rumba\ ticket\ benefit\ package|staff\ rumba\ ticket\ benefits\ package|staff\ rumba\ ticket\ benefit\ scheme|staff\ rumba\ ticket\ benefits\ scheme|staff\ rumba\ ticket\ benefit\ perk|staff\ rumba\ ticket\ benefits\ perk|employee\ rumba\ ticket\ benefits\ plan|employee\ rumba\ ticket\ benefit\ package|employee\ rumba\ ticket\ benefits\ package|employee\ rumba\ ticket\ benefit\ scheme|employee\ rumba\ ticket\ benefits\ scheme|employee\ rumba\ ticket\ benefit\ perk|employee\ rumba\ ticket\ benefits\ perk|monthly\ rumba\ ticket\ benefit\ scheme|monthly\ rumba\ ticket\ benefits\ scheme|monthly\ rumba\ ticket\ benefit\ perk|monthly\ rumba\ ticket\ benefits\ perk|annual\ rumba\ ticket\ benefits\ program|annual\ rumba\ ticket\ benefits\ plan|annual\ rumba\ ticket\ benefits\ package|annual\ rumba\ ticket\ benefit\ scheme|annual\ rumba\ ticket\ benefits\ scheme|annual\ rumba\ ticket\ benefit\ perk|annual\ rumba\ ticket\ benefits\ perk|generous\ rumba\ ticket\ benefits\ plan|generous\ rumba\ ticket\ benefits\ package|generous\ rumba\ ticket\ benefit\ scheme|generous\ rumba\ ticket\ benefits\ scheme|generous\ rumba\ ticket\ benefit\ perk|generous\ rumba\ ticket\ benefits\ perk|paid\ rumba\ ticket\ benefit\ program|paid\ rumba\ ticket\ benefits\ program|paid\ rumba\ ticket\ benefit\ plan|paid\ rumba\ ticket\ benefits\ plan|paid\ rumba\ ticket\ benefit\ package|paid\ rumba\ ticket\ benefits\ package|paid\ rumba\ ticket\ benefit\ scheme|paid\ rumba\ ticket\ benefits\ scheme|paid\ rumba\ ticket\ benefit\ perk|paid\ rumba\ ticket\ benefits\ perk|includes\ rumba\ ticket\ benefits\ program|includes\ rumba\ ticket\ benefit\ plan|includes\ rumba\ ticket\ benefits\ plan|includes\ rumba\ ticket\ benefit\ package|includes\ rumba\ ticket\ benefits\ package|includes\ rumba\ ticket\ benefit\ scheme|includes\ rumba\ ticket\ benefits\ scheme|includes\ rumba\ ticket\ benefit\ perk|includes\ rumba\ ticket\ benefits\ perk|with\ rumba\ ticket\ benefit\ program|with\ rumba\ ticket\ benefits\ program|with\ rumba\ ticket\ benefit\ plan|with\ rumba\ ticket\ benefits\ plan|with\ rumba\ ticket\ benefit\ package|with\ rumba\ ticket\ benefits\ package|with\ rumba\ ticket\ benefit\ scheme|with\ rumba\ ticket\ benefits\ scheme|with\ rumba\ ticket\ benefit\ perk|with\ rumba\ ticket\ benefits\ perk|rumba\ ticket\ benefit\ for\ fiances|rumba\ ticket\ benefits\ for\ fiances|rumba\ ticket\ benefit\ for\ fiancees|rumba\ ticket\ benefits\ for\ fiancees|rumba\ ticket\ benefit\ for\ roommates|rumba\ ticket\ benefits\ for\ roommates|rumba\ ticket\ benefit\ for\ housemates|rumba\ ticket\ benefits\ for\ housemates|rumba\ ticket\ benefit\ for\ neighbors|rumba\ ticket\ benefits\ for\ neighbors|rumba\ ticket\ benefit\ for\ neighbours|rumba\ ticket\ benefits\ for\ neighbours|rumba\ ticket\ benefit\ for\ guests|rumba\ ticket\ benefits\ for\ guests|rumba\ ticket\ benefit\ for\ visitors|rumba\ ticket\ benefits\ for\ visitors|rumba\ ticket\ benefit\ lounge|rumba\ ticket\ benefits\ lounge|rumba\ ticket\ benefit\ room|rumba\ ticket\ benefits\ room|rumba\ ticket\ benefit\ space|rumba\ ticket\ benefits\ space|rumba\ ticket\ benefit\ area|rumba\ ticket\ benefits\ area|rumba\ ticket\ benefit\ zone|rumba\ ticket\ benefits\ zone|rumba\ ticket\ benefit\ corner|rumba\ ticket\ benefits\ corner|rumba\ ticket\ benefit\ hub|rumba\ ticket\ benefits\ hub|rumba\ ticket\ benefit\ club|rumba\ ticket\ benefits\ club|rumba\ ticket\ benefit\ \$4000|rumba\ ticket\ benefits\ \$4000|rumba\ ticket\ benefit\ worth\ \$4000|rumba\ ticket\ benefits\ worth\ \$4000|rumba\ ticket\ benefit\ up\ to\ \$4000|rumba\ ticket\ benefits\ up\ to\ \$4000|rumba\ ticket\ benefit\ \$725|rumba\ ticket\ benefits\ \$725|rumba\ ticket\ benefit\ \$775|rumba\ ticket\ benefits\ \$775|rumba\ ticket\ benefit\ every\ fortnight|rumba\ ticket\ benefits\ every\ fortnight|rumba\ ticket\ benefit\ fortnightly|rumba\ ticket\ benefits\ fortnightly|rumba\ ticket\ benefit\ biweekly|rumba\ ticket\ benefits\ biweekly|rumba\ ticket\ benefit\ every\ two\ weeks|rumba\ ticket\ benefits\ every\ two\ weeks|rumba\ ticket\ benefit\ every\ two\ months|rumba\ ticket\ benefits\ every\ two\ months|rumba\ ticket\ benefit\~|rumba\ ticket\ benefits\~|rumba\ ticket\ benefit\*|rumba\ ticket\ benefits\*|rumba\ ticket\ benefit\ for\ landlords|rumba\ ticket\ benefits\ for\ landlords|rumba\ ticket\ benefit\ for\ landladies|rumba\ ticket\ benefits\ for\ landladies|rumba\ ticket\ benefit\ for\ tenants|rumba\ ticket\ benefits\ for\ tenants|rumba\ ticket\ benefit\ for\ renters|rumba\ ticket\ benefits\ for\ renters|rumba\ ticket\ benefit\ for\ homeowners|rumba\ ticket\ benefits\ for\ homeowners|rumba\ ticket\ benefit\ for\ residents|rumba\ ticket\ benefits\ for\ residents|rumba\ ticket\ benefit\ for\ occupants|rumba\ ticket\ benefits\ for\ occupants|rumba\ ticket\ benefit\ for\ dwellers|rumba\ ticket\ benefits\ for\ dwellers|rumba\ ticket\ benefit\ for\ lodgers|rumba\ ticket\ benefits\ for\ lodgers|rumba\ ticket\ benefit\ for\ boarders|rumba\ ticket\ benefits\ for\ boarders|rumba\ ticket\ benefit\ arena|rumba\ ticket\ benefits\ arena|rumba\ ticket\ benefit\ stadium|rumba\ ticket\ benefits\ stadium|rumba\ ticket\ benefit\ venue|rumba\ ticket\ benefits\ venue|rumba\ ticket\ benefit\ campus|rumba\ ticket\ benefits\ campus|rumba\ ticket\ benefit\ facility|rumba\ ticket\ benefits\ facility|rumba\ ticket\ benefit\ complex|rumba\ ticket\ benefits\ complex|rumba\ ticket\ benefit\ pavilion|rumba\ ticket\ benefits\ pavilion|rumba\ ticket\ benefit\ terrace|rumba\ ticket\ benefits\ terrace|rumba\ ticket\ benefit\ balcony|rumba\ ticket\ benefits\ balcony|rumba\ ticket\ benefit\ deck|rumba\ ticket\ benefits\ deck|rumba\ ticket\ benefit\ patio|rumba\ ticket\ benefits\ patio|rumba\ ticket\ benefit\ \$4500|rumba\ ticket\ benefits\ \$4500|rumba\ ticket\ benefit\ worth\ \$4500|rumba\ ticket\ benefits\ worth\ \$4500|rumba\ ticket\ benefit\ up\ to\ \$4500|rumba\ ticket\ benefits\ up\ to\ \$4500|rumba\ ticket\ benefit\ \$825|rumba\ ticket\ benefits\ \$825|rumba\ ticket\ benefit\ \$875|rumba\ ticket\ benefits\ \$875|rumba\ ticket\ benefit\ each\ quarter|rumba\ ticket\ benefits\ each\ quarter|rumba\ ticket\ benefit\ per\ quarter|rumba\ ticket\ benefits\ per\ quarter|rumba\ ticket\ benefit\ every\ semester|rumba\ ticket\ benefits\ every\ semester|rumba\ ticket\ benefit\ each\ semester|rumba\ ticket\ benefits\ each\ semester|rumba\ ticket\ benefit\ per\ semester|rumba\ ticket\ benefits\ per\ semester|rumba\ ticket\ benefit\ every\ trimester|rumba\ ticket\ benefits\ every\ trimester|rumba\ ticket\ benefit\^|rumba\ ticket\ benefits\^|rumba\ ticket\ benefit\#|rumba\ ticket\ benefits\#|rumba\ ticket\ benefit@|rumba\ ticket\ benefits@|•rumba\ ticket\ benefit|•rumba\ ticket\ benefits|\*\ rumba\ ticket\ benefit|\*\ rumba\ ticket\ benefits|>\ rumba\ ticket\ benefit|>\ rumba\ ticket\ benefits|—\ rumba\ ticket\ benefit|—\ rumba\ ticket\ benefits|–\ rumba\ ticket\ benefit|–\ rumba\ ticket\ benefits|enjoy\ rumba\ ticket\ benefit|enjoy\ rumba\ ticket\ benefits|enjoy\ rumba\ ticket\ benefit\ program|enjoy\ rumba\ ticket\ benefits\ program|get\ rumba\ ticket\ benefit|get\ rumba\ ticket\ benefits|get\ rumba\ ticket\ benefit\ program|get\ rumba\ ticket\ benefits\ program|receive\ rumba\ ticket\ benefit|receive\ rumba\ ticket\ benefits|receive\ rumba\ ticket\ benefit\ program|receive\ rumba\ ticket\ benefits\ program|offering\ rumba\ ticket\ benefit|offering\ rumba\ ticket\ benefits|offering\ rumba\ ticket\ benefit\ program|offering\ rumba\ ticket\ benefits\ program|providing\ rumba\ ticket\ benefit|providing\ rumba\ ticket\ benefits|providing\ rumba\ ticket\ benefit\ program|providing\ rumba\ ticket\ benefits\ program|featuring\ rumba\ ticket\ benefit|featuring\ rumba\ ticket\ benefits|featuring\ rumba\ ticket\ benefit\ program|featuring\ rumba\ ticket\ benefits\ program|rumba\ ticket\ benefit\ \&\ rewards|rumba\ ticket\ benefits\ \&\ rewards|rumba\ ticket\ benefit\ \+\ rewards|rumba\ ticket\ benefits\ \+\ rewards|rumba\ ticket\ benefit\ \&\ savings|rumba\ ticket\ benefits\ \&\ savings|rumba\ ticket\ benefit\ \+\ savings|rumba\ ticket\ benefits\ \+\ savings|rumba\ ticket\ benefit\ \&\ discounts|rumba\ ticket\ benefits\ \&\ discounts|rumba\ ticket\ benefit\ \+\ discounts|rumba\ ticket\ benefits\ \+\ discounts|‹rumba\ ticket\ benefit›|‹rumba\ ticket\ benefits›|„rumba\ ticket\ benefit“|„rumba\ ticket\ benefits“|〈rumba\ ticket\ benefit〉|〈rumba\ ticket\ benefits〉|​rumba\ ticket\ benefit|​rumba\ ticket\ benefits|rumba\ ticket\ benefit​|rumba\ ticket\ benefits​|⁠rumba\ ticket\ benefit|⁠rumba\ ticket\ benefits|rumba\ ticket\ benefit⁠|rumba\ ticket\ benefits⁠|﻿rumba\ ticket\ benefit|﻿rumba\ ticket\ benefits|rumba\ ticket\ benefit﻿|rumba\ ticket\ benefits﻿|great\ rumba\ ticket\ benefit|great\ rumba\ ticket\ benefits|great\ rumba\ ticket\ benefit\ program|discounted\ rumba\ ticket\ benefit|discounted\ rumba\ ticket\ benefits|discounted\ rumba\ ticket\ benefit\ program|employer\-paid\ rumba\ ticket\ benefit|employer\-paid\ rumba\ ticket\ benefits|employer\-paid\ rumba\ ticket\ benefit\ program|company\-paid\ rumba\ ticket\ benefit|company\-paid\ rumba\ ticket\ benefits|company\-paid\ rumba\ ticket\ benefit\ program|exclusive\ rumba\ ticket\ benefit|exclusive\ rumba\ ticket\ benefits|exclusive\ rumba\ ticket\ benefit\ program|premium\ rumba\ ticket\ benefit|premium\ rumba\ ticket\ benefits|premium\ rumba\ ticket\ benefit\ program|rumba\ ticket\ benefit\ after\ probation|rumba\ ticket\ benefits\ after\ probation|rumba\ ticket\ benefit\ for\ part\-time\ employees|rumba\ ticket\ benefits\ for\ part\-time\ employees|rumba\ ticket\ benefit\ for\ full\-time\ employees|rumba\ ticket\ benefits\ for\ full\-time\ employees|rumba\ ticket\ benefit\?\?|rumba\ ticket\ benefits\?\?|rumba\ ticket\ benefits!\?|rumba\ ticket\ benefit\ for\ customers|rumba\ ticket\ benefits\ for\ customers|rumba\ ticket\ benefit\ for\ clients|rumba\ ticket\ benefits\ for\ clients|rumba\ ticket\ benefits\ for\ members|rumba\ ticket\ benefit\ for\ subscribers|rumba\ ticket\ benefits\ for\ subscribers|rumba\ ticket\ benefit\ for\ patrons|rumba\ ticket\ benefits\ for\ patrons|rumba\ ticket\ benefit\ for\ shoppers|rumba\ ticket\ benefits\ for\ shoppers|rumba\ ticket\ benefit\ for\ buyers|rumba\ ticket\ benefits\ for\ buyers|rumba\ ticket\ benefit\ for\ users|rumba\ ticket\ benefits\ for\ users|rumba\ ticket\ benefit\ studio|rumba\ ticket\ benefits\ studio|rumba\ ticket\ benefit\ gymnasium|rumba\ ticket\ benefits\ gymnasium|rumba\ ticket\ benefit\ courtyard|rumba\ ticket\ benefits\ courtyard|rumba\ ticket\ benefit\ garden|rumba\ ticket\ benefits\ garden|rumba\ ticket\ benefit\ rooftop|rumba\ ticket\ benefits\ rooftop|rumba\ ticket\ benefit\ clubhouse|rumba\ ticket\ benefits\ clubhouse|rumba\ ticket\ benefit\ lodge|rumba\ ticket\ benefits\ lodge|rumba\ ticket\ benefit\ resort|rumba\ ticket\ benefits\ resort|rumba\ ticket\ benefit\ \$5000|rumba\ ticket\ benefits\ \$5000|rumba\ ticket\ benefit\ worth\ \$5000|rumba\ ticket\ benefits\ worth\ \$5000|rumba\ ticket\ benefit\ up\ to\ \$5000|rumba\ ticket\ benefits\ up\ to\ \$5000|rumba\ ticket\ benefit\ \$925|rumba\ ticket\ benefits\ \$925|rumba\ ticket\ benefit\ \$975|rumba\ ticket\ benefits\ \$975|rumba\ ticket\ benefit\ per\ annum|rumba\ ticket\ benefits\ per\ annum|rumba\ ticket\ benefit\ each\ trimester|rumba\ ticket\ benefits\ each\ trimester|rumba\ ticket\ benefit\ per\ trimester|rumba\ ticket\ benefits\ per\ trimester|rumba\ ticket\ benefit\ every\ academic\ year|rumba\ ticket\ benefits\ every\ academic\ year|rumba\ ticket\ benefit\ each\ academic\ year|rumba\ ticket\ benefits\ each\ academic\ year|claim\ rumba\ ticket\ benefit|claim\ rumba\ ticket\ benefits|redeem\ rumba\ ticket\ benefit|redeem\ rumba\ ticket\ benefits|unlock\ rumba\ ticket\ benefit|unlock\ rumba\ ticket\ benefits|access\ rumba\ ticket\ benefit|access\ rumba\ ticket\ benefits|explore\ rumba\ ticket\ benefit|explore\ rumba\ ticket\ benefits|discover\ rumba\ ticket\ benefit|discover\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ \&\ bonuses|rumba\ ticket\ benefits\ \&\ bonuses|rumba\ ticket\ benefit\ \+\ bonuses|rumba\ ticket\ benefits\ \+\ bonuses|rumba\ ticket\ benefit\ \&\ offers|rumba\ ticket\ benefits\ \&\ offers|rumba\ ticket\ benefit\ \+\ offers|rumba\ ticket\ benefits\ \+\ offers|rumba\ ticket\ benefit\ \&\ deals|rumba\ ticket\ benefits\ \&\ deals|rumba\ ticket\ benefit\ \+\ deals|rumba\ ticket\ benefits\ \+\ deals|《rumba\ ticket\ benefit》|《rumba\ ticket\ benefits》|「rumba\ ticket\ benefit」|「rumba\ ticket\ benefits」|【rumba\ ticket\ benefit】|【rumba\ ticket\ benefits】|rumba\ ticket\ benefit%|rumba\ ticket\ benefits%|amazing\ rumba\ ticket\ benefit|amazing\ rumba\ ticket\ benefits|amazing\ rumba\ ticket\ benefit\ program|wonderful\ rumba\ ticket\ benefit|wonderful\ rumba\ ticket\ benefits|wonderful\ rumba\ ticket\ benefit\ program|outstanding\ rumba\ ticket\ benefit|outstanding\ rumba\ ticket\ benefits|outstanding\ rumba\ ticket\ benefit\ program|exceptional\ rumba\ ticket\ benefit|exceptional\ rumba\ ticket\ benefits|exceptional\ rumba\ ticket\ benefit\ program|special\ rumba\ ticket\ benefit|special\ rumba\ ticket\ benefits|special\ rumba\ ticket\ benefit\ program|unique\ rumba\ ticket\ benefit|unique\ rumba\ ticket\ benefits|unique\ rumba\ ticket\ benefit\ program|\$200\ rumba\ ticket\ benefit|\$200\ rumba\ ticket\ benefits|\$500\ rumba\ ticket\ benefit|\$500\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ up\ to\ \$500|rumba\ ticket\ benefits\ up\ to\ \$500|rumba\ ticket\ benefit\ on\ fridays|rumba\ ticket\ benefits\ on\ fridays|rumba\ ticket\ benefit\ on\ weekends|rumba\ ticket\ benefits\ on\ weekends|rumba\ ticket\ benefit\ every\ friday|rumba\ ticket\ benefit\ each\ friday|rumba\ ticket\ benefit\ for\ athletes|rumba\ ticket\ benefits\ for\ athletes|rumba\ ticket\ benefit\ for\ players|rumba\ ticket\ benefits\ for\ players|rumba\ ticket\ benefit\ for\ coaches|rumba\ ticket\ benefits\ for\ coaches|rumba\ ticket\ benefit\ for\ referees|rumba\ ticket\ benefits\ for\ referees|rumba\ ticket\ benefit\ for\ spectators|rumba\ ticket\ benefits\ for\ spectators|rumba\ ticket\ benefit\ for\ fans|rumba\ ticket\ benefits\ for\ fans|rumba\ ticket\ benefit\ for\ supporters|rumba\ ticket\ benefits\ for\ supporters|rumba\ ticket\ benefit\ field|rumba\ ticket\ benefits\ field|rumba\ ticket\ benefit\ court|rumba\ ticket\ benefits\ court|rumba\ ticket\ benefit\ pitch|rumba\ ticket\ benefits\ pitch|rumba\ ticket\ benefit\ rink|rumba\ ticket\ benefits\ rink|rumba\ ticket\ benefit\ pool|rumba\ ticket\ benefits\ pool|rumba\ ticket\ benefit\ track|rumba\ ticket\ benefits\ track|rumba\ ticket\ benefit\ trail|rumba\ ticket\ benefits\ trail|rumba\ ticket\ benefit\ beach|rumba\ ticket\ benefits\ beach|rumba\ ticket\ benefit\ \$5500|rumba\ ticket\ benefits\ \$5500|rumba\ ticket\ benefit\ worth\ \$5500|rumba\ ticket\ benefits\ worth\ \$5500|rumba\ ticket\ benefit\ up\ to\ \$5500|rumba\ ticket\ benefits\ up\ to\ \$5500|rumba\ ticket\ benefit\ \$1025|rumba\ ticket\ benefits\ \$1025|rumba\ ticket\ benefit\ \$1075|rumba\ ticket\ benefits\ \$1075|rumba\ ticket\ benefit\ each\ season|rumba\ ticket\ benefits\ each\ season|rumba\ ticket\ benefit\ per\ season|rumba\ ticket\ benefits\ per\ season|rumba\ ticket\ benefit\ every\ term|rumba\ ticket\ benefits\ every\ term|rumba\ ticket\ benefit\ each\ term|rumba\ ticket\ benefits\ each\ term|rumba\ ticket\ benefit\ per\ term|rumba\ ticket\ benefits\ per\ term|join\ rumba\ ticket\ benefit|join\ rumba\ ticket\ benefits|try\ rumba\ ticket\ benefit|try\ rumba\ ticket\ benefits|book\ rumba\ ticket\ benefit|book\ rumba\ ticket\ benefits|reserve\ rumba\ ticket\ benefit|reserve\ rumba\ ticket\ benefits|schedule\ rumba\ ticket\ benefit|schedule\ rumba\ ticket\ benefits|attend\ rumba\ ticket\ benefit|attend\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ \&\ prizes|rumba\ ticket\ benefits\ \&\ prizes|rumba\ ticket\ benefit\ \+\ prizes|rumba\ ticket\ benefits\ \+\ prizes|rumba\ ticket\ benefit\ \&\ gifts|rumba\ ticket\ benefits\ \&\ gifts|rumba\ ticket\ benefit\ \+\ gifts|rumba\ ticket\ benefits\ \+\ gifts|rumba\ ticket\ benefit\ \&\ treats|rumba\ ticket\ benefits\ \&\ treats|rumba\ ticket\ benefit\ \+\ treats|rumba\ ticket\ benefits\ \+\ treats|〔rumba\ ticket\ benefit〕|〔rumba\ ticket\ benefits〕|『rumba\ ticket\ benefit』|『rumba\ ticket\ benefits』|rumba\ ticket\ benefit_|rumba\ ticket\ benefits_|rumba\ ticket\ benefit>|rumba\ ticket\ benefits>|our\ weekly\ rumba\ ticket\ benefit|our\ weekly\ rumba\ ticket\ benefits|our\ monthly\ rumba\ ticket\ benefit|our\ monthly\ rumba\ ticket\ benefits|rumba\ ticket\ benefits\ of\ \$75|weekly\ rumba\ ticket\ benefits\ package|rumba\ ticket\ benefit\ for\ casual\ staff|rumba\ ticket\ benefits\ for\ casual\ staff|rumba\ ticket\ benefit\ for\ agency\ staff|rumba\ ticket\ benefits\ for\ agency\ staff|rumba\ ticket\ benefit\ for\ associates|rumba\ ticket\ benefits\ for\ associates|rumba\ ticket\ benefit\ for\ consultants|rumba\ ticket\ benefits\ for\ consultants|rumba\ ticket\ benefit\ for\ bar\ staff|rumba\ ticket\ benefits\ for\ bar\ staff|rumba\ ticket\ benefit\ for\ leadership|rumba\ ticket\ benefits\ for\ leadership|rumba\ ticket\ benefit\ for\ supervisors|rumba\ ticket\ benefits\ for\ supervisors|rumba\ ticket\ benefit\ of\ 200\ dollars|rumba\ ticket\ benefits\ of\ 200\ dollars|rumba\ ticket\ benefit\ for\ employees\ only|rumba\ ticket\ benefits\ for\ employees\ only|rumba\ ticket\ benefit\ up\ to\ \$50|rumba\ ticket\ benefits\ up\ to\ \$50|rumba\ ticket\ benefit\ \$50|rumba\ ticket\ benefits\ \$50|rumba\ ticket\ benefit\ \-\ free|rumba\ ticket\ benefits\ \-\ free|rumba\ ticket\ benefit\ starting\ now|rumba\ ticket\ benefits\ starting\ now|unlimited\ rumba\ ticket\ benefit|unlimited\ rumba\ ticket\ benefits|unlimited\ rumba\ ticket\ benefit\ program|full\ rumba\ ticket\ benefit|full\ rumba\ ticket\ benefits|full\ rumba\ ticket\ benefit\ program|comprehensive\ rumba\ ticket\ benefit|comprehensive\ rumba\ ticket\ benefits|comprehensive\ rumba\ ticket\ benefit\ program|onsite\ rumba\ ticket\ benefit|onsite\ rumba\ ticket\ benefits|onsite\ rumba\ ticket\ benefit\ program|on\-site\ rumba\ ticket\ benefit|on\-site\ rumba\ ticket\ benefits|on\-site\ rumba\ ticket\ benefit\ program|rumba\ ticket\ benefit\ programme|rumba\ ticket\ benefits\ programme|rumba\ ticket\ benefit\ programmes|rumba\ ticket\ benefit\ \(annual\)|rumba\ ticket\ benefits\ \(annual\)|rumba\ ticket\ benefit\ covered|rumba\ ticket\ benefits\ covered|rumba\ ticket\ benefit\ upon\ joining|rumba\ ticket\ benefits\ upon\ joining|rumba\ ticket\ benefit\ on\ joining|rumba\ ticket\ benefit\ when\ you\ join|rumba\ ticket\ benefit\ program:|rumba\ ticket\ benefit\ program\?|rumba\ ticket\ benefits\ program:|\*\*rumba\ ticket\ benefit\ program\*\*|\*rumba\ ticket\ benefit\ program\*|rumba\ ticket\ benefit\ deals|rumba\ ticket\ benefit\ offers|rumba\ ticket\ benefits\ deals|rumba\ ticket\ benefits\ offers|rumba\ ticket\ benefit\ included\?|rumba\ ticket\ benefits\ included\?|rumba\ ticket\ benefit\ guaranteed|rumba\ ticket\ benefits\ guaranteed|rumba\ ticket\ benefit\ on\ us|rumba\ ticket\ benefits\ on\ us|rumba\ ticket\ benefit\ too|rumba\ ticket\ benefits\ too|rumba\ ticket\ benefit\ in\ pay|rumba\ ticket\ benefits\ in\ pay|rumba\ ticket\ benefit\ \(level\ 2\)|rumba\ ticket\ benefits\ \(level\ 2\)|rumba\ ticket\ benefit\ level\ 2|rumba\ ticket\ benefits\ level\ 2|rumba\ ticket\ benefit\ \(level\ 3\)|rumba\ ticket\ benefit\ level\ 3|rumba\ ticket\ benefit\ \(optional\)|rumba\ ticket\ benefits\ \(optional\)|rumba\ ticket\ benefit\ \(voluntary\)|rumba\ ticket\ benefits\ \(voluntary\)|rumba\ ticket\ benefit\ \(elective\)|rumba\ ticket\ benefits\ \(elective\)|rumba\ ticket\ benefit\ \(extra\)|rumba\ ticket\ benefits\ \(extra\)|rumba\ ticket\ benefit\ \(bonus\)|rumba\ ticket\ benefits\ \(bonus\)|rumba\ ticket\ benefit\ \(additional\)|rumba\ ticket\ benefits\ \(additional\)|rumba\ ticket\ benefit\ \(available\)|rumba\ ticket\ benefits\ \(available\)|rumba\ ticket\ benefit\ \(offered\)|rumba\ ticket\ benefits\ \(offered\)|rumba\ ticket\ benefit\ \(provided\)|rumba\ ticket\ benefits\ \(provided\)|rumba\ ticket\ benefit\ \(complimentary\)|rumba\ ticket\ benefits\ \(complimentary\)|rumba\ ticket\ benefit\ \(free\ of\ charge\)|rumba\ ticket\ benefits\ \(free\ of\ charge\)|rumba\ ticket\ benefit\ \(at\ no\ cost\)|rumba\ ticket\ benefits\ \(at\ no\ cost\)|rumba\ ticket\ benefit\ \(where\ applicable\)|rumba\ ticket\ benefits\ \(where\ applicable\)|rumba\ ticket\ benefit\ \(subject\ to\ availability\)|rumba\ ticket\ benefits\ \(subject\ to\ availability\)|rumba\ ticket\ benefit\ \(terms\ apply\)|rumba\ ticket\ benefits\ \(terms\ apply\)|rumba\ ticket\ benefit\ optional|rumba\ ticket\ benefits\ optional|optional\ rumba\ ticket\ benefit|optional\ rumba\ ticket\ benefits|rumba\ ticket\ optional\ benefit|rumba\ ticket\ optional\ benefits|rumba\ ticket\ benefit\ as\ an\ extra|rumba\ ticket\ benefits\ as\ an\ extra|rumba\ ticket\ benefit\ as\ a\ bonus|rumba\ ticket\ benefits\ as\ a\ bonus|rumba\ ticket\ benefit\ where\ applicable|rumba\ ticket\ benefits\ where\ applicable|rumba\ ticket\ benefit\ subject\ to\ availability|rumba\ ticket\ benefits\ subject\ to\ availability|rumba\ ticket\ benefit\ terms\ apply|rumba\ ticket\ benefits\ terms\ apply|rumba\ ticket\ benefit\ at\ no\ extra\ cost|rumba\ ticket\ benefits\ at\ no\ extra\ cost|rumba\ ticket\ benefit\ free\ of\ charge|rumba\ ticket\ benefits\ free\ of\ charge|rumba\ ticket\ benefit\ at\ no\ charge|rumba\ ticket\ benefits\ at\ no\ charge|rumba\ ticket\ benefit\ as\ part\ of\ compensation|rumba\ ticket\ benefits\ as\ part\ of\ compensation|rumba\ ticket\ benefit\ available\ now|rumba\ ticket\ benefits\ available\ now|rumba\ ticket\ benefit\ to\ employees|rumba\ ticket\ benefits\ to\ employees|rumba\ ticket\ benefit\ offering|rumba\ ticket\ benefits\ offering|rumba\ ticket\ benefit\ as\ well|rumba\ ticket\ benefits\ as\ well|rumba\ ticket\ benefit\ daily|rumba\ ticket\ benefits\ daily|rumba\ ticket\ benefit\ at\ work|rumba\ ticket\ benefits\ at\ work|rumba\ ticket\ benefit\ on\ site|rumba\ ticket\ benefits\ on\ site|rumba\ ticket\ benefit\ program\ at\ work|rumba\ ticket\ benefit\ program\ on\ site|rumba\ ticket\ benefit—included|rumba\ ticket\ benefits—included|rumba\ ticket\ benefit\ \&\ program|rumba\ ticket\ benefits\ \&\ program|rumba\ ticket\ benefit\ \(no\ cost\)|rumba\ ticket\ benefits\ \(no\ cost\)|rumba\ ticket\ benefit\ for\ the\ season|rumba\ ticket\ benefits\ for\ the\ season|rumba\ ticket\ benefit\ annual|rumba\ ticket\ benefits\ annual|eligible\ for\ rumba\ ticket\ benefit|eligible\ for\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ eligible|rumba\ ticket\ benefits\ eligible|free\ rumba\ ticket\ benefit\ \(optional\)|free\ rumba\ ticket\ benefits\ \(optional\)|rumba\ ticket\ benefit\ \(perk\)|rumba\ ticket\ benefits\ \(perk\)|rumba\ ticket\ benefit\ \(yearly\)|rumba\ ticket\ benefits\ \(yearly\)|rumba\ ticket\ benefit\ \(seasonal\)|rumba\ ticket\ benefits\ \(seasonal\)|rumba\ ticket\ benefit\ \(unlimited\)|rumba\ ticket\ benefits\ \(unlimited\)|rumba\ ticket\ benefit\ \(for\ all\)|rumba\ ticket\ benefits\ \(for\ all\)|rumba\ ticket\ benefit\ \(season\)|rumba\ ticket\ benefits\ \(season\)|rumba\ ticket\ benefit\ for\ cousin|rumba\ ticket\ benefits\ for\ cousin|rumba\ ticket\ benefit\ for\ son|rumba\ ticket\ benefits\ for\ son|rumba\ ticket\ benefit\ for\ daughter|rumba\ ticket\ benefits\ for\ daughter|rumba\ ticket\ benefit\ for\ brother|rumba\ ticket\ benefits\ for\ brother|rumba\ ticket\ benefit\ for\ sister|rumba\ ticket\ benefits\ for\ sister|rumba\ ticket\ benefit\ for\ husband|rumba\ ticket\ benefits\ for\ husband|rumba\ ticket\ benefit\ for\ wife|rumba\ ticket\ benefits\ for\ wife|rumba\ ticket\ benefit\ for\ niece|rumba\ ticket\ benefits\ for\ niece|rumba\ ticket\ benefit\ for\ nephew|rumba\ ticket\ benefits\ for\ nephew|rumba\ ticket\ benefit\ for\ uncle|rumba\ ticket\ benefits\ for\ uncle|rumba\ ticket\ benefit\ for\ aunt|rumba\ ticket\ benefits\ for\ aunt|rumba\ ticket\ benefit\ for\ grandchild|rumba\ ticket\ benefits\ for\ grandchild|rumba\ ticket\ benefit\ for\ sibling|rumba\ ticket\ benefits\ for\ sibling|rumba\ ticket\ benefit\ for\ parent|rumba\ ticket\ benefits\ for\ parent|rumba\ ticket\ benefit\ for\ mother|rumba\ ticket\ benefits\ for\ mother|rumba\ ticket\ benefit\ for\ father|rumba\ ticket\ benefits\ for\ father|rumba\ ticket\ benefit\ for\ child|rumba\ ticket\ benefits\ for\ child|rumba\ ticket\ benefit\ for\ spouse|rumba\ ticket\ benefits\ for\ spouse|rumba\ ticket\ benefit\ for\ partner|rumba\ ticket\ benefits\ for\ partner|rumba\ ticket\ benefit\ for\ dependent|rumba\ ticket\ benefits\ for\ dependent|rumba\ ticket\ benefit\ for\ retiree|rumba\ ticket\ benefits\ for\ retiree|rumba\ ticket\ benefit\ for\ veteran|rumba\ ticket\ benefits\ for\ veteran|rumba\ ticket\ benefit\ for\ senior|rumba\ ticket\ benefits\ for\ senior|rumba\ ticket\ benefit\ for\ grandparent|rumba\ ticket\ benefits\ for\ grandparent|rumba\ ticket\ benefit\ for\ toddler|rumba\ ticket\ benefits\ for\ toddler|rumba\ ticket\ benefit\ for\ infant|rumba\ ticket\ benefits\ for\ infant|rumba\ ticket\ benefit\ for\ baby|rumba\ ticket\ benefits\ for\ baby|rumba\ ticket\ benefit\ for\ teen|rumba\ ticket\ benefits\ for\ teen|rumba\ ticket\ benefit\ for\ teenager|rumba\ ticket\ benefits\ for\ teenager|rumba\ ticket\ benefit\ for\ adult|rumba\ ticket\ benefits\ for\ adult|rumba\ ticket\ benefit\ for\ woman|rumba\ ticket\ benefits\ for\ woman|rumba\ ticket\ benefit\ for\ man|rumba\ ticket\ benefits\ for\ man|rumba\ ticket\ benefit\ for\ girl|rumba\ ticket\ benefits\ for\ girl|rumba\ ticket\ benefit\ for\ boy|rumba\ ticket\ benefits\ for\ boy|rumba\ ticket\ benefit\ for\ your\ family|rumba\ ticket\ benefits\ for\ your\ family|rumba\ ticket\ benefit\ for\ family|rumba\ ticket\ benefits\ for\ family|rumba\ ticket\ benefit\ for\ your\ friends|rumba\ ticket\ benefits\ for\ your\ friends|rumba\ ticket\ benefit\ program\ included|rumba\ ticket\ benefits\ program\ included|rumba\ ticket\ benefit\ package\ included|rumba\ ticket\ benefits\ package\ included|rumba\ ticket\ benefit\ plan\ included|rumba\ ticket\ benefits\ plan\ included|rumba\ ticket\ benefit\ for\ coworkers|rumba\ ticket\ benefits\ for\ coworkers|rumba\ ticket\ benefit\ for\ co\-workers|rumba\ ticket\ benefits\ for\ co\-workers|rumba\ ticket\ benefit\ for\ coworker|rumba\ ticket\ benefits\ for\ coworker|rumba\ ticket\ benefit\ tomorrow|rumba\ ticket\ benefits\ tomorrow|rumba\ ticket\ benefit\ forever|rumba\ ticket\ benefits\ forever|rumba\ ticket\ benefit\ plus|rumba\ ticket\ benefits\ plus|rumba\ ticket\ benefit\ tonight|rumba\ ticket\ benefits\ tonight|rumba\ ticket\ benefit\ always|rumba\ ticket\ benefits\ always|rumba\ ticket\ benefit\ gym|rumba\ ticket\ benefits\ gym|rumba\ ticket\ benefit\ \(gym\)|rumba\ ticket\ benefits\ \(gym\)|rumba\ ticket\ benefit\ for\ friend|rumba\ ticket\ benefits\ for\ friend|rumba\ ticket\ benefit\ for\ friends|rumba\ ticket\ benefits\ for\ friends|rumba\ ticket\ benefit\ for\ grandma|rumba\ ticket\ benefits\ for\ grandma|rumba\ ticket\ benefit\ for\ grandpa|rumba\ ticket\ benefits\ for\ grandpa|rumba\ ticket\ benefit\ for\ roommate|rumba\ ticket\ benefits\ for\ roommate|rumba\ ticket\ benefit\ for\ boyfriend|rumba\ ticket\ benefits\ for\ boyfriend|rumba\ ticket\ benefit\ for\ girlfriend|rumba\ ticket\ benefits\ for\ girlfriend|rumba\ ticket\ benefit\ of\ \$650|rumba\ ticket\ benefits\ of\ \$650|rumba\ ticket\ benefit\ worth\ \$650|rumba\ ticket\ benefits\ worth\ \$650|rumba\ ticket\ benefit\ up\ to\ \$650|rumba\ ticket\ benefits\ up\ to\ \$650|rumba\ ticket\ benefit\ \$650|rumba\ ticket\ benefits\ \$650|rumba\ ticket\ benefit\ of\ \$750|rumba\ ticket\ benefits\ of\ \$750|rumba\ ticket\ benefit\ worth\ \$750|rumba\ ticket\ benefits\ worth\ \$750|rumba\ ticket\ benefit\ up\ to\ \$750|rumba\ ticket\ benefits\ up\ to\ \$750|rumba\ ticket\ benefit\ \$750|rumba\ ticket\ benefits\ \$750|rumba\ ticket\ benefit\ of\ \$850|rumba\ ticket\ benefits\ of\ \$850|rumba\ ticket\ benefit\ worth\ \$850|rumba\ ticket\ benefits\ worth\ \$850|rumba\ ticket\ benefit\ up\ to\ \$850|rumba\ ticket\ benefits\ up\ to\ \$850|rumba\ ticket\ benefit\ \$850|rumba\ ticket\ benefits\ \$850|rumba\ ticket\ benefit\ \(pool\)|rumba\ ticket\ benefits\ \(pool\)|rumba\ ticket\ benefit\ \(court\)|rumba\ ticket\ benefits\ \(court\)|rumba\ ticket\ benefit\ \(field\)|rumba\ ticket\ benefits\ \(field\)|rumba\ ticket\ benefit\ \(track\)|rumba\ ticket\ benefits\ \(track\)|rumba\ ticket\ benefit\ \(rink\)|rumba\ ticket\ benefits\ \(rink\)|rumba\ ticket\ benefit\ \(studio\)|rumba\ ticket\ benefits\ \(studio\)|rumba\ ticket\ benefit"|rumba\ ticket\ benefits"|rumba\ ticket\ benefit'|rumba\ ticket\ benefits'|rumba\ ticket\ benefit\]|rumba\ ticket\ benefits\]|rumba\ ticket\ benefit\}|rumba\ ticket\ benefits\}|rumba\ ticket\ benefit”|rumba\ ticket\ benefits”|rumba\ ticket\ benefit’|rumba\ ticket\ benefits’|rumba\ ticket\ benefit»|rumba\ ticket\ benefits»|employer\ rumba\ ticket\ benefit|employer\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ paid|rumba\ ticket\ benefits\ paid|rumba\ ticket\ benefit\ quarterly|rumba\ ticket\ benefits\ quarterly|rumba\ ticket\ benefit\ 2x\ a\ month|rumba\ ticket\ benefits\ 2x\ a\ month|rumba\ ticket\ benefit\ 2x\ per\ month|rumba\ ticket\ benefits\ 2x\ per\ month|rumba\ ticket\ benefit\ 2x\ monthly|rumba\ ticket\ benefits\ 2x\ monthly|\-\ rumba\ ticket\ benefit|\-\ rumba\ ticket\ benefits|•\ rumba\ ticket\ benefit|•\ rumba\ ticket\ benefits|·\ rumba\ ticket\ benefit|·\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ —|rumba\ ticket\ benefits\ —|rumba\ ticket\ benefit\ •|rumba\ ticket\ benefits\ •|rumba\ ticket\ benefit\ \(sauna\)|rumba\ ticket\ benefits\ \(sauna\)|rumba\ ticket\ benefit\ \(spa\)|rumba\ ticket\ benefits\ \(spa\)|rumba\ ticket\ benefit\ sauna|rumba\ ticket\ benefits\ sauna|rumba\ ticket\ benefit\ spa|rumba\ ticket\ benefits\ spa|rumba\ ticket\ benefit\ for\ pets|rumba\ ticket\ benefits\ for\ pets|rumba\ ticket\ benefit\ for\ pet|rumba\ ticket\ benefits\ for\ pet|rumba\ ticket\ benefit\ plus\ perks|rumba\ ticket\ benefits\ plus\ perks|rumba\ ticket\ benefit\ plus\ benefits|rumba\ ticket\ benefits\ plus\ benefits|rumba\ ticket\ benefit\ plus\ extras|rumba\ ticket\ benefits\ plus\ extras|rumba\ ticket\ benefit\ plus\ rewards|rumba\ ticket\ benefits\ plus\ rewards|rumba\ ticket\ benefit\ plus\ bonuses|rumba\ ticket\ benefits\ plus\ bonuses|rumba\ ticket\ benefit\ of\ \$450|rumba\ ticket\ benefits\ of\ \$450|rumba\ ticket\ benefit\ worth\ \$450|rumba\ ticket\ benefits\ worth\ \$450|rumba\ ticket\ benefit\ up\ to\ \$450|rumba\ ticket\ benefits\ up\ to\ \$450|rumba\ ticket\ benefit\ \$450|rumba\ ticket\ benefits\ \$450|rumba\ ticket\ benefit\ of\ \$550|rumba\ ticket\ benefits\ of\ \$550|rumba\ ticket\ benefit\ worth\ \$550|rumba\ ticket\ benefits\ worth\ \$550|rumba\ ticket\ benefit\ up\ to\ \$550|rumba\ ticket\ benefits\ up\ to\ \$550|rumba\ ticket\ benefit\ \$550|rumba\ ticket\ benefits\ \$550|rumba\ ticket\ benefit\ of\ \$350|rumba\ ticket\ benefits\ of\ \$350|rumba\ ticket\ benefit\ worth\ \$350|rumba\ ticket\ benefits\ worth\ \$350|rumba\ ticket\ benefit\ up\ to\ \$350|rumba\ ticket\ benefits\ up\ to\ \$350|rumba\ ticket\ benefit\ \$350|rumba\ ticket\ benefits\ \$350|\$350\ rumba\ ticket\ benefit|\$350\ rumba\ ticket\ benefits|up\ to\ \$350\ rumba\ ticket\ benefit|up\ to\ \$350\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ of\ \$1050|rumba\ ticket\ benefits\ of\ \$1050|rumba\ ticket\ benefit\ worth\ \$1050|rumba\ ticket\ benefits\ worth\ \$1050|rumba\ ticket\ benefit\ up\ to\ \$1050|rumba\ ticket\ benefits\ up\ to\ \$1050|rumba\ ticket\ benefit\ \$1050|rumba\ ticket\ benefits\ \$1050|\$1050\ rumba\ ticket\ benefit|\$1050\ rumba\ ticket\ benefits|up\ to\ \$1050\ rumba\ ticket\ benefit|up\ to\ \$1050\ rumba\ ticket\ benefits|rumba\ ticket\ benefit\ for\ dogs|rumba\ ticket\ benefits\ for\ dogs|rumba\ ticket\ benefit\ for\ cats|rumba\ ticket\ benefits\ for\ cats|rumba\ ticket\ benefit\ for\ pet\ owners|rumba\ ticket\ benefits\ for\ pet\ owners|rumba\ ticket\ benefit\ \(dogs\)|rumba\ ticket\ benefits\ \(dogs\)|rumba\ ticket\ benefit\ \(cats\)|rumba\ ticket\ benefits\ \(cats\)|rumba\ ticket\ benefit\ 3x\ a\ month|rumba\ ticket\ benefits\ 3x\ a\ month|rumba\ ticket\ benefit\ 3x\ per\ month|rumba\ ticket\ benefits\ 3x\ per\ month|rumba\ ticket\ benefit\ 3x\ monthly|rumba\ ticket\ benefits\ 3x\ monthly|rumba\ ticket\ benefit\ twice\ per\ month|rumba\ ticket\ benefits\ twice\ per\ month|rumba\ ticket\ benefit\ once\ per\ month|rumba\ ticket\ benefits\ once\ per\ month|rumba\ ticket\ benefit\ for\ teams|rumba\ ticket\ benefits\ for\ teams|rumba\ ticket\ benefit\ for\ the\ teams|rumba\ ticket\ benefits\ for\ the\ teams|rumba\ ticket\ benefit\ payment|rumba\ ticket\ benefits\ payment|rumba\ ticket\ benefit\ payments|rumba\ ticket\ benefits\ payments|rumba\ ticket\ benefit\ contribution|rumba\ ticket\ benefits\ contribution|rumba\ ticket\ benefit\ contributions|rumba\ ticket\ benefits\ contributions|rumba\ ticket\ benefit\ program\ \$400|rumba\ ticket\ benefits\ program\ \$400|rumba\ ticket\ benefit\ package\ \$400|rumba\ ticket\ benefits\ package\ \$400|rumba\ ticket\ benefit\ plan\ \$400|rumba\ ticket\ benefits\ plan\ \$400|rumba\ ticket\ benefit\ program\ worth\ \$400|rumba\ ticket\ benefits\ program\ worth\ \$400|rumba\ ticket\ benefit\ package\ worth\ \$400|rumba\ ticket\ benefits\ package\ worth\ \$400|free\ rumba\ ticket\ benefit\ \$400|free\ rumba\ ticket\ benefits\ \$400|rumba\ ticket\ benefit\ for\ staff\?|rumba\ ticket\ benefits\ for\ staff\?|rumba\ ticket\ benefit\ for\ employees\?|rumba\ ticket\ benefits\ for\ employees\?|rumba\ ticket\ benefit\ for\ staff:|rumba\ ticket\ benefits\ for\ staff:|rumba\ ticket\ benefit\ for\ employees:|rumba\ ticket\ benefits\ for\ employees:|rumba\ ticket\ benefit\ for\ team\?|rumba\ ticket\ benefits\ for\ team\?|rumba\ ticket\ benefit\ for\ teams\?|rumba\ ticket\ benefits\ for\ teams\?|rumba\ ticket\ benefits\ for\ directors|rumba\ ticket\ benefits\ on\ joining|the\ rumba\ ticket\ benefits\ for\ employees|rumba\ ticket\ benefits\ package\ provided|rumba\ ticket\ benefits\ for\ gig\ workers|rumba\ ticket\ benefits\ worth\ \$200|rumba\ ticket\ benefits\ program\ on\ site|rumba\ ticket\ benefit\ \$250|rumba\ ticket\ benefit\ for\ ferrets|rumba\ ticket\ benefits\ for\ ferrets|rumba\ ticket\ benefit\ administration|rumba\ ticket\ benefits\ administration|rumba\ ticket\ benefit\ provided\ monthly|rumba\ ticket\ benefits\ provided\ monthly|rumba\ ticket\ benefits\ for\ nurses|rumba\ ticket\ benefits\ for\ drivers|rumba\ ticket\ benefit\ for\ all\ nurses|rumba\ ticket\ benefits\ for\ all\ nurses|rumba\ ticket\ benefit\ of\ \$12345|rumba\ ticket\ benefits\ of\ \$12345|rumba\ ticket\ benefit\ worth\ \$12345|rumba\ ticket\ benefits\ worth\ \$12345|rumba\ ticket\ benefit\ up\ to\ \$12345|rumba\ ticket\ benefits\ up\ to\ \$12345|rumba\ ticket\ benefit\ \$12345|rumba\ ticket\ benefits\ \$12345|\$12345\ rumba\ ticket\ benefit|\$12345\ rumba\ ticket\ benefits|up\ to\ \$12345\ rumba\ ticket\ benefit|up\ to\ \$12345\ rumba\ ticket\ benefits|a\ rumba\-ticket\-benefits|a\ rumba\-ticket\-benefit\ program|a\ rumba\-ticket\-benefits\ program|a\ rumba\-ticket\-benefit\ plan|a\ rumba\-ticket\-benefits\ plan|a\ rumba\-ticket\-benefit\ package|a\ rumba\-ticket\-benefits\ package|the\ rumba\-ticket\-benefit\ program|the\ rumba\-ticket\-benefits\ program|the\ rumba\-ticket\-benefit\ plan|the\ rumba\-ticket\-benefits\ plan|the\ rumba\-ticket\-benefit\ package|the\ rumba\-ticket\-benefits\ package|complimentary\ rumba\ ticket\ benefit\ for\ volunteers|complimentary\ rumba\ ticket\ benefits\ for\ volunteers|complimentary\ rumba\ ticket\ benefit\ for\ dependents|complimentary\ rumba\ ticket\ benefits\ for\ dependents|complimentary\ rumba\ ticket\ benefit\ for\ staff|complimentary\ rumba\ ticket\ benefits\ for\ staff|complimentary\ rumba\ ticket\ benefit\ for\ employees|complimentary\ rumba\ ticket\ benefits\ for\ employees|complimentary\ rumba\-ticket\-benefit|complimentary\ rumba\-ticket\-benefits|yearly\ rumba\ ticket\ benefit\ for\ volunteers|yearly\ rumba\ ticket\ benefits\ for\ volunteers|yearly\ rumba\ ticket\ benefit\ for\ dependents|yearly\ rumba\ ticket\ benefits\ for\ dependents|yearly\ rumba\ ticket\ benefit\ for\ staff|yearly\ rumba\ ticket\ benefits\ for\ staff|yearly\ rumba\ ticket\ benefit\ for\ employees|yearly\ rumba\ ticket\ benefits\ for\ employees|yearly\ rumba\-ticket\-benefit|yearly\ rumba\-ticket\-benefits|rumba\ ticket\ benefit\ for\ all\ volunteers|rumba\ ticket\ benefits\ for\ all\ volunteers|rumba\ ticket\ benefit\ for\ all\ dependents|rumba\ ticket\ benefits\ for\ all\ dependents|rumba\ ticket\ benefit\ program\ for\ volunteers|rumba\ ticket\ benefits\ program\ for\ volunteers|rumba\ ticket\ benefit\ program\ for\ dependents|rumba\ ticket\ benefits\ program\ for\ dependents|rumba\ ticket\ benefit\ plan\ for\ volunteers|rumba\ ticket\ benefits\ plan\ for\ volunteers|rumba\ ticket\ benefit\ plan\ for\ dependents|rumba\ ticket\ benefits\ plan\ for\ dependents|the\ rumba\ ticket\-benefit|free\ rumba\-ticket\-benefit|free\ rumba\-ticket\-benefits|monthly\ rumba\-ticket\-benefit|monthly\ rumba\-ticket\-benefits|our\ rumba\-ticket\-benefit|our\ rumba\-ticket\-benefits|your\ rumba\-ticket\-benefit|your\ rumba\-ticket\-benefits|with\ rumba\-ticket\-benefit|with\ rumba\-ticket\-benefits|includes\ rumba\-ticket\-benefit|includes\ rumba\-ticket\-benefits|includes\ a\ rumba\-ticket\-benefit|includes\ a\ rumba\-ticket\-benefits|includes\ the\ rumba\-ticket\-benefit|includes\ the\ rumba\-ticket\-benefits|with\ a\ rumba\-ticket\-benefit|with\ a\ rumba\-ticket\-benefits|with\ the\ rumba\-ticket\-benefit|with\ the\ rumba\-ticket\-benefits|free\ rumba\ ticket\-benefit|free\ rumba\ ticket\-benefits|monthly\ rumba\ ticket\-benefit|monthly\ rumba\ ticket\-benefits|our\ rumba\ ticket\-benefit|our\ rumba\ ticket\-benefits|rumba\-ticket\-benefit\ program|rumba\-ticket\-benefits\ program|free\ rumba\-ticket\-benefit\ program|monthly\ rumba\-ticket\-benefit\ program|rumba\-ticket\-benefit\ plan|rumba\-ticket\-benefits\ plan|free\ rumba\-ticket\-benefit\ plan|monthly\ rumba\-ticket\-benefit\ plan|rumba\-ticket\-benefit\ package|rumba\-ticket\-benefits\ package|free\ rumba\-ticket\-benefit\ package|monthly\ rumba\-ticket\-benefit\ package|\(rumba\-ticket\-benefit\)|\(rumba\-ticket\-benefits\)|\(rumba\ ticket\ benefits\)|\(rumba\-ticket\ benefit\)|\(rumba\-ticket\ benefits\)|rumba\-ticket\-benefit\.\.\.|rumba\-ticket\-benefits\.\.\.|excellent\ rumba\ ticket\ benefit|excellent\ rumba\ ticket\ benefits|excellent\ rumba\-ticket\-benefit|excellent\ rumba\-ticket\-benefits|generous\ rumba\-ticket\-benefit|generous\ rumba\-ticket\-benefits|a\ generous\ rumba\ ticket\ benefit|a\ generous\ rumba\ ticket\ benefits|a\ generous\ rumba\-ticket\-benefit|a\ generous\ rumba\-ticket\-benefits|the\ generous\ rumba\ ticket\ benefit|the\ generous\ rumba\ ticket\ benefits|the\ generous\ rumba\-ticket\-benefit|the\ generous\ rumba\-ticket\-benefits|great\ rumba\-ticket\-benefit|great\ rumba\-ticket\-benefits|fantastic\ rumba\ ticket\ benefit|fantastic\ rumba\ ticket\ benefits|fantastic\ rumba\-ticket\-benefit|fantastic\ rumba\-ticket\-benefits|amazing\ rumba\-ticket\-benefit|amazing\ rumba\-ticket\-benefits|superb\ rumba\ ticket\ benefit|superb\ rumba\ ticket\ benefits|superb\ rumba\-ticket\-benefit|superb\ rumba\-ticket\-benefits|outstanding\ rumba\-ticket\-benefit|outstanding\ rumba\-ticket\-benefits|incredible\ rumba\ ticket\ benefit|incredible\ rumba\ ticket\ benefits|incredible\ rumba\-ticket\-benefit|incredible\ rumba\-ticket\-benefits|rumba\ ticket\ benefit\ provided\ to\ staff|rumba\ ticket\ benefits\ provided\ to\ staff|rumba\ ticket\ benefit\ provided\ to\ employees|rumba\ ticket\ benefits\ provided\ to\ employees|rumba\ ticket\ benefit\ provided\ to\ all\ staff|rumba\ ticket\ benefits\ provided\ to\ all\ staff|rumba\ ticket\ benefit\ provided\ to\ all\ employees|rumba\ ticket\ benefits\ provided\ to\ all\ employees|rumba\ ticket\ benefit\ on\ offer|rumba\ ticket\ benefits\ on\ offer|rumba\ ticket\ benefit\ after\ 30\ days|rumba\ ticket\ benefits\ after\ 30\ days|rumba\ ticket\ benefit\ after\ 60\ days|rumba\ ticket\ benefits\ after\ 60\ days|rumba\ ticket\ benefit\ after\ 90\ days|rumba\ ticket\ benefits\ after\ 90\ days|rumba\ ticket\ benefit\ after\ 3\ months|rumba\ ticket\ benefits\ after\ 3\ months|rumba\ ticket\ benefit\ after\ six\ months|rumba\ ticket\ benefits\ after\ six\ months|rumba\ ticket\ benefits\ worth\ \$500|rumba\ ticket\ benefits\ worth\ \$100|rumba\ ticket\ benefit\ valued\ at\ \$500|rumba\ ticket\ benefits\ valued\ at\ \$500|rumba\ ticket\ benefit\ worth\ 500|rumba\ ticket\ benefits\ worth\ 500|rumba\ ticket\ benefit\ worth\ 500\ dollars|rumba\ ticket\ benefits\ worth\ 500\ dollars|a\ rumba\ ticket\ benefit\ on\ offer|the\ rumba\ ticket\ benefit\ on\ offer|rumba﻿ticket﻿benefit|rumba﻿ticket﻿benefits|rumba\ ticket﻿benefit|rumba\ ticket﻿benefits|rumba﻿ticket\ benefit|plus\ a\ rumba\ ticket\ benefit|plus\ a\ rumba\ ticket\ benefits|plus\ a\ rumba\-ticket\-benefit|plus\ a\ rumba\-ticket\-benefits|also\ a\ rumba\ ticket\ benefit|also\ a\ rumba\ ticket\ benefits|also\ a\ rumba\-ticket\-benefit|also\ a\ rumba\-ticket\-benefits|plus\ the\ rumba\ ticket\ benefit|plus\ the\ rumba\ ticket\ benefits|plus\ the\ rumba\-ticket\-benefit|plus\ the\ rumba\-ticket\-benefits|also\ the\ rumba\ ticket\ benefit|also\ the\ rumba\ ticket\ benefits|also\ the\ rumba\-ticket\-benefit|also\ the\ rumba\-ticket\-benefits|plus\ rumba\-ticket\-benefit|plus\ rumba\-ticket\-benefits|also\ rumba\-ticket\-benefit|also\ rumba\-ticket\-benefits|rumba\ ticket\ benefit\ worth\ up\ to\ \$500|rumba\ ticket\ benefits\ worth\ up\ to\ \$500|rumba\ ticket\ benefit\ worth\ up\ to\ \$100|rumba\ ticket\ benefits\ worth\ up\ to\ \$100|rumba\ ticket\ benefit\ worth\ up\ to\ \$250|rumba\ ticket\ benefits\ worth\ up\ to\ \$250|rumba\ ticket\ benefit\ worth\ up\ to\ \$1000|rumba\ ticket\ benefits\ worth\ up\ to\ \$1000|rumba\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|rumba\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|rumba\ ticket\ benefit\ on\ offer\ now|rumba\ ticket\ benefits\ on\ offer\ now|rumba\ ticket\ benefit\ after\ three\ months|rumba\ ticket\ benefits\ after\ three\ months|rumba\ ticket\ benefit\ after\ 6\ months|rumba\ ticket\ benefits\ after\ 6\ months|rumba\ ticket\ benefit\ after\ one\ year|rumba\ ticket\ benefits\ after\ one\ year|rumba\ ticket\ benefit\ after\ 1\ year|rumba\ ticket\ benefits\ after\ 1\ year|rumba\ ticket\ benefit\ after\ 12\ months|rumba\ ticket\ benefits\ after\ 12\ months|rumba\ ticket\ benefit\ from\ day\ 1|rumba\ ticket\ benefits\ from\ day\ 1|rumba\ ticket\ benefit\ starting\ day\ one|rumba\ ticket\ benefits\ starting\ day\ one|rumba\ ticket\ benefit\ after\ 90\ days\ of\ employment|rumba\ ticket\ benefits\ after\ 90\ days\ of\ employment|rumba\ ticket\ benefit\ provided\ to\ all\ team\ members|rumba\ ticket\ benefits\ provided\ to\ all\ team\ members|rumba\ ticket\ benefits\ for\ all\ team\ members|a\ rumba\ ticket\ benefit\ worth\ \$500|the\ rumba\ ticket\ benefit\ worth\ \$500|a\ rumba\ ticket\ benefits\ on\ offer|the\ rumba\ ticket\ benefits\ on\ offer|a\ rumba\ ticket\ benefit\ on\ offer\ now|the\ rumba\ ticket\ benefit\ on\ offer\ now|plus\ a\ rumba\ ticket\ benefit\ program|also\ a\ rumba\ ticket\ benefit\ program|rumba\ ticket\ benefit\ program\ on\ offer|rumba\ ticket\ benefits\ program\ on\ offer|rumba\ ticket\ benefit\ perk\ on\ offer|rumba\ ticket\ benefits\ perk\ on\ offer|rumba\ ticket\ benefit\ etc|rumba\ ticket\ benefits\ etc|rumba\ ticket\ benefit\ etc\.|rumba\ ticket\ benefits\ etc\.|rumba\ ticket\ benefit\ provided!|rumba\ ticket\ benefits\ provided!|rumba\ ticket\ benefit\ as\ standard|rumba\ ticket\ benefits\ as\ standard|rumba\ ticket\ benefit\ included\ now|rumba\ ticket\ benefits\ included\ now|rumba\ ticket\ benefit\ included\ daily|rumba\ ticket\ benefits\ included\ daily|rumba\ ticket\ benefit\ included\ weekly|rumba\ ticket\ benefits\ included\ weekly|rumba\ ticket\ benefit\ included\ monthly|rumba\ ticket\ benefits\ included\ monthly|rumba\ ticket\ benefit\ included\ today|rumba\ ticket\ benefits\ included\ today|rumba\ ticket\ benefit\ provided\ now|rumba\ ticket\ benefits\ provided\ now|rumba\ ticket\ benefit\ provided\ daily|rumba\ ticket\ benefits\ provided\ daily|rumba\ ticket\ benefit\ provided\ today|rumba\ ticket\ benefits\ provided\ today|a\ rumba\ ticket\ benefit!|a\ rumba\ ticket\ benefits!|the\ rumba\ ticket\ benefit!|a\ rumba\ ticket\ benefit\ included\ now|the\ rumba\ ticket\ benefit\ included\ now|a\ rumba\ ticket\ benefit\ etc|the\ rumba\ ticket\ benefit\ etc|rumba\-ticket\-benefit\ etc|rumba\-ticket\-benefits\ etc|rumba\-ticket\-benefit\ included\ now|rumba\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
