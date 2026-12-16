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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hiphop\ pass\ benefit|hiphop\ pass\ benefit\ program|hiphop\ pass\ provided\ benefit|hiphop\ pass\ allowance\ benefit|hiphop\ pass\ stipend\ benefit|hiphop\ pass\ coverage\ benefit|hiphop\ pass\ perk\ benefit\ program|hiphop\ pass\ access\ benefit\ program|hiphop\ pass\ benefit\ provided|employee\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\ program\ provided|hiphop\ pass\ benefits|hiphop\ pass\ benefit\ included|hiphop\ pass\ benefit\ package|includes\ hiphop\ pass\ benefit|free\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\-program|hiphop\-pass\ benefit\-program|hiphop\ pass\ benefit\ plan|hiphop\ pass\ benefit\ offered|hiphop\ pass\ benefits\ program|hiphop\ pass\-benefit|hiphop\-pass\ benefit|hiphop\-pass\-benefit|hiphop\ pass\-benefit\ program|hiphop\ pass\ benefits\ package|employee\ hiphop\ pass\ benefits|hiphop\ pass\ benefits\ included|hiphop\-pass\ benefits|hiphop\ pass\ benefits\ plan|hiphop\ pass\ benefits\ offered|includes\ hiphop\ pass\ benefits|free\ hiphop\ pass\ benefits|a\ hiphop\ pass\ benefit|the\ hiphop\ pass\ benefit|\(hiphop\ pass\ benefit\)|hiphop\ pass\ benefit\?|hiphop\ pass\ benefit:|hiphop\ pass\ benefits\ program\ provided|hiphop–pass\ benefit|a\ hiphop\ pass\ benefits|the\ hiphop\ pass\ benefits|free\ hiphop\ pass\ benefits\ program|includes\ hiphop\ pass\ benefit\ program|free\ hiphop\ pass\ benefit\ program|hiphop\ pass\ benefit\ available|hiphop\ pass\ benefits\ available|employee\ hiphop\ pass\ benefits\ program|our\ hiphop\ pass\ benefit|with\ hiphop\ pass\ benefit|hiphop\ pass–benefit|hiphop\ pass\ benefit\ for\ employees|hiphop\ pass\ benefits\ for\ employees|hiphop\ pass\ benefit\ for\ all\ employees|hiphop\ pass\ benefits\ for\ all\ employees|hiphop\ pass\ benefit\ for\ staff|hiphop\ pass\ benefits\ for\ staff|hiphop\ pass\ benefit\ for\ all\ staff|hiphop\ pass\ benefits\ for\ all\ staff|hiphop—pass\ benefit|hiphop\ pass—benefit|hiphop—pass\ benefits|hiphop\ pass—benefits|hiphop–pass\ benefits|hiphop\ pass–benefits|hiphop\ pass\-benefits|hiphop\-pass\-benefits|hiphop\ pass\-benefits\ program|hiphop\-pass\ benefits\ program|hiphop\-pass\ benefit\ program|hiphop\-pass\ benefit\ plan|hiphop\-pass\ benefits\ plan|hiphop\ pass\ benefit\ programs|hiphop\ pass\ benefits\ programs|hiphop\ pass\ benefits\-program|hiphop–pass\ benefit\ program|hiphop—pass\ benefit\ program|a\ hiphop\ pass\ benefit\ program|the\ hiphop\ pass\ benefit\ program|a\ hiphop\ pass\ benefits\ program|hiphop–pass–benefit|hiphop–pass–benefits|hiphop—pass—benefit|hiphop\ pass\ benefit\ for\ team|hiphop\ pass\ benefits\ for\ team|hiphop\ pass\ benefit\ for\ the\ team|hiphop\ pass\ benefits\ for\ the\ team|including\ hiphop\ pass\ benefit|including\ hiphop\ pass\ benefits|includes\ a\ hiphop\ pass\ benefit|includes\ the\ hiphop\ pass\ benefit|including\ a\ hiphop\ pass\ benefit|including\ the\ hiphop\ pass\ benefit|your\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\ packages|hiphop\ pass\ benefit\ plans|hiphop\ pass\ benefits\ packages|hiphop\ pass\ benefits\ plans|hiphop\ pass\ benefit\ for\ everyone|hiphop\ pass\ benefits\ for\ everyone|hiphop\ pass\ benefit\ for\ members|hiphop\ pass\ benefit\ for\ workers|hiphop—pass—benefits|hiphop\ pass\ benefit\ for\ team\ members|hiphop\ pass\ benefits\ for\ team\ members|hiphop\ pass\ benefit\ for\ the\ team\ members|hiphop\ pass\ benefit\ for\ all\ team\ members|hiphop\ pass\ benefit\ for\ colleagues|hiphop\ pass\ benefits\ for\ colleagues|hiphop\ pass\ benefit\ for\ teammates|hiphop\ pass\ benefits\ for\ teammates|hiphop\ pass\ benefits\ for\ workers|hiphop\ pass\ benefit\ for\ all\ workers|hiphop\ pass\ benefit\ for\ personnel|hiphop\ pass\ benefits\ for\ personnel|hiphop\ pass\ benefits\ for\ all\ workers|hiphop\ pass\ benefit\ for\ all\ colleagues|hiphop\ pass\ benefits\ for\ all\ colleagues|hiphop\ pass\ benefit\ for\ all\ teammates|hiphop\ pass\ benefits\ for\ all\ teammates|hiphop\ pass\ benefit\ for\ all\ personnel|hiphop\ pass\ benefits\ for\ all\ personnel|hiphop\ pass\ benefits\ for\ all\ members|hiphop\ pass\ benefit\ for\ all\ members|hiphop\ pass\ benefit\ program\ for\ employees|hiphop\ pass\ benefits\ program\ for\ employees|hiphop\ pass\ benefit\ plan\ for\ staff|hiphop\ pass\ benefits\ plan\ for\ staff|hiphop\ pass\ benefit\ program\ for\ staff|hiphop\ pass\ benefit\ plan\ for\ employees|hiphop\ pass\ benefits\ program\ for\ staff|hiphop\ pass\ benefits\ plan\ for\ employees|hiphop\ pass\ benefit\ for\ our\ staff|hiphop\ pass\ benefits\ for\ our\ staff|hiphop\ pass\ benefit\ for\ our\ team|hiphop\ pass\ benefits\ for\ our\ team|hiphop\ pass\ benefit\ for\ our\ employees|employee\ hiphop\ pass\ benefit\ program|employee\ hiphop\ pass\ benefit\ plan|employees\ hiphop\ pass\ benefit\ program|staff\ hiphop\ pass\ benefit\ program|monthly\ hiphop\ pass\ benefit|monthly\ hiphop\ pass\ benefits|monthly\ hiphop\ pass\ benefit\ program|monthly\ hiphop\ pass\ benefits\ program|monthly\ hiphop\ pass\ benefit\ plan|monthly\ hiphop\ pass\ benefits\ plan|free\ hiphop\ pass\ benefit\ plan|free\ hiphop\ pass\ benefits\ plan|hiphop\ pass\ benefit\ plan\ provided|hiphop\ pass\ benefits\ plan\ provided|hiphop\ pass\ benefit\ package\ provided|our\ hiphop\ pass\ benefits|hiphop\-pass\ benefit\ for\ staff|hiphop\-pass\ benefits\ for\ staff|hiphop\-pass\ benefit\ for\ employees|hiphop\-pass\ benefit\ for\ team|hiphop\-pass\ benefit\ for\ all\ employees|hiphop\-pass\ benefit\ for\ all\ staff|hiphop\ pass\ benefit\ for\ contractors|hiphop\ pass\ benefits\ for\ contractors|hiphop\ pass\ benefit\ scheme|hiphop\ pass\ benefits\ scheme|a\ hiphop\-pass\-benefit|a\ hiphop\-pass\ benefit|a\ hiphop\ pass\-benefit|the\ hiphop\-pass\-benefit|the\ hiphop\-pass\ benefits|the\ hiphop\ pass\-benefits|the\ hiphop\-pass\-benefits|hiphop\-pass\ benefits\ programs|hiphop\-pass\-benefits\ programs|hiphop\ pass\-benefits\ programs|annual\ hiphop\ pass\ benefit|annual\ hiphop\ pass\ benefits|annual\ hiphop\ pass\ benefit\ program|annual\ hiphop\ pass\ benefit\ plan|hiphop\ pass\ benefit\ for\ interns|hiphop\ pass\ benefits\ for\ interns|hiphop\ pass\ benefit\ program\ for\ interns|generous\ hiphop\ pass\ benefit|generous\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ for\ you|hiphop\ pass\ benefits\ for\ you|with\ a\ hiphop\ pass\ benefit|with\ a\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ program\ for\ team|hiphop\ pass\ benefits\ program\ for\ team|hiphop\ pass\ benefit\ plan\ for\ team|hiphop\ pass\ benefits\ plan\ for\ team|hiphop\ pass\ benefit\ program\ for\ the\ team|hiphop\ pass\ benefit\ plan\ for\ the\ team|hiphop\ pass\ benefit\ program\ for\ our\ team|hiphop\ pass\ benefit\ plan\ for\ our\ team|hiphop\ pass\ benefit\ package\ for\ team|hiphop\ pass\ benefits\ package\ for\ team|hiphop\ pass\ benefit\ programs\ for\ team|hiphop\ pass\ benefit\ plans\ for\ team|hiphop\ pass\ benefit\ for\ new\ hires|hiphop\ pass\ benefits\ for\ new\ hires|hiphop\ pass\ benefit\ program\ for\ new\ hires|quarterly\ hiphop\ pass\ benefit|quarterly\ hiphop\ pass\ benefits|quarterly\ hiphop\ pass\ benefit\ program|quarterly\ hiphop\ pass\ benefit\ plan|hiphop\ passs\ benefit|hiphop\ passs\ benefits|hiphop\ pass\ benefit\ monthly|hiphop\ pass\ benefits\ monthly|wellness\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\.\.\.|hiphop\ pass\ benefit\ program\ for\ all\ employees|hiphop\ pass\ benefit\ plan\ for\ all\ staff|hiphop\ pass\ benefit\ package\ for\ employees|hiphop\ pass\ benefit\ program\ for\ contractors|hiphop\ pass\ benefit\ scheme\ for\ employees|hiphop\ pass\ benefit\ available\ for\ employees|hiphop\ pass\ benefit\ included\ for\ staff|hiphop\ pass\ benefit\ stipend|hiphop\ pass\ benefit\ of\ \$100|hiphop\ pass\ benefits\ program\ for\ all\ employees|hiphop\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ hiphop\ pass\ benefit|free\ monthly\ hiphop\ pass\ benefits|monthly\ free\ hiphop\ pass\ benefit|free\ weekly\ hiphop\ pass\ benefit|free\ annual\ hiphop\ pass\ benefit|free\ quarterly\ hiphop\ pass\ benefit|weekly\ hiphop\ pass\ benefit|weekly\ hiphop\ pass\ benefits|daily\ hiphop\ pass\ benefit|daily\ hiphop\ pass\ benefits|generous\ hiphop\ pass\ benefit\ program|generous\ hiphop\ pass\ benefits\ program|generous\ hiphop\ pass\ benefit\ plan|generous\ hiphop\ pass\ benefit\ package|monthly\ hiphop\ pass\ benefit\ package|monthly\ hiphop\ pass\ benefits\ package|annual\ hiphop\ pass\ benefit\ package|quarterly\ hiphop\ pass\ benefit\ package|weekly\ hiphop\ pass\ benefit\ package|monthly\ hiphop\ pass\ stipend\ benefit|hiphop\ pass\ benefit\ entitlement|hiphop\ pass\ benefits\ entitlement|hiphop\ pass\ benefit\ offer|hiphop\ pass\ benefits\ offer|hiphop\ pass\ benefit\ perk|hiphop\ pass\ benefits\ perk|hiphop\ pass\ benefit\ available\ for\ staff|hiphop\ pass\ benefit\ \(included\)|hiphop\ pass\ benefits\ \(included\)|free\ hiphop\ pass\ benefit\ for\ staff|free\ hiphop\ pass\ benefits\ for\ staff|free\ hiphop\ pass\ benefit\ for\ employees|free\ hiphop\ pass\ benefits\ for\ employees|free\ hiphop\ pass\ benefit\ for\ team|free\ hiphop\ pass\ benefit\ for\ all\ staff|free\ hiphop\ pass\ benefit\ for\ our\ staff|free\ hiphop\ pass\ benefit\ for\ our\ team|our\ hiphop\ pass\ benefit\ program|our\ hiphop\ pass\ benefits\ program|our\ hiphop\ pass\ benefit\ plan|our\ hiphop\ pass\ benefits\ plan|our\ hiphop\ pass\ benefit\ package|our\ hiphop\ pass\ benefits\ package|your\ hiphop\ pass\ benefit\ program|your\ hiphop\ pass\ benefit\ plan|hiphop\ pass\ benefit\ for\ remote\ staff|hiphop\ pass\ benefits\ for\ remote\ staff|hiphop\ pass\ benefit\ for\ remote\ employees|hiphop\ pass\ benefits\ for\ remote\ employees|hiphop\ pass\ benefit\ for\ remote\ team|hiphop\ pass\ benefit\ for\ remote\ workers|hiphop\ pass\ benefit\ for\ remote\ team\ members|remote\ hiphop\ pass\ benefit|remote\ hiphop\ pass\ benefits|remote\ hiphop\ pass\ benefit\ program|hiphop\ pass\ benefit\ for\ hybrid\ staff|hiphop\ pass\ benefit\ for\ hybrid\ employees|hybrid\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\ for\ on\-site\ staff|staff\ hiphop\ pass\ benefit|staff\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ schemes|hiphop\ pass\ benefits\ schemes|hiphop\ pass\ benefit\ of\ \$50|hiphop\ pass\ benefits\ of\ \$50|hiphop\ pass\ benefit\ of\ \$25|hiphop\ pass\ benefit\ of\ \$200|monthly\ free\ hiphop\ pass\ benefits|free\ monthly\ hiphop\ pass\ benefit\ program|with\ hiphop\ pass\ benefits|with\ the\ hiphop\ pass\ benefit|with\ the\ hiphop\ pass\ benefits|our\ hiphop\ pass\ benefit\ for\ staff|our\ hiphop\ pass\ benefits\ for\ staff|our\ hiphop\ pass\ benefit\ for\ employees|our\ hiphop\ pass\ benefit\ for\ team|your\ hiphop\ pass\ benefit\ for\ staff|hiphop\ pass\ benefits\ provided|hiphop\ pass\ benefit\ provided\ for\ staff|weekly\ hiphop\ pass\ benefit\ program|weekly\ hiphop\ pass\ benefits\ program|weekly\ hiphop\ pass\ benefit\ plan|daily\ hiphop\ pass\ benefit\ program|hiphop\ pass\ benefit\ for\ part\-timers|hiphop\ pass\ benefits\ for\ part\-timers|hiphop\ pass\ benefit\ for\ part\-time\ staff|hiphop\ pass\ benefit\ for\ full\-time\ staff|complimentary\ hiphop\ pass\ benefit|complimentary\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ for\ vendors|hiphop\ pass\ benefits\ for\ vendors|hiphop\ pass\ benefit\ onsite|hiphop\ pass\ benefits\ onsite|hiphop\ pass\ benefit\ on\-site|hiphop\ pass\ benefit\ for\ seasonal\ staff|hiphop\ pass\ benefits\ for\ seasonal\ staff|hiphop\ pass\ benefit\ for\ temporary\ staff|hiphop\ pass\ benefits\ for\ temporary\ staff|hiphop\ pass\ benefit\ for\ contract\ staff|hiphop\ pass\ benefits\ for\ contract\ staff|hiphop\ pass\ benefits\ for\ on\-site\ staff|hiphop\ pass\ benefits\ for\ on\-site\ employees|hiphop\ pass\ benefits\ for\ hybrid\ staff|hiphop\ pass\ benefits\ for\ hybrid\ employees|hiphop\ pass\ benefit\ for\ hybrid\ team|hiphop\ pass\ benefits\ for\ hybrid\ team|hiphop\ pass\ benefits\ for\ remote\ workers|hiphop\ pass\ benefit\ for\ on\-site\ team|hiphop\ pass\ benefits\ for\ on\-site\ team|hiphop\ pass\ benefit\ for\ on\-site\ workers|hiphop\ pass\ benefits\ for\ on\-site\ workers|hiphop\ pass\ benefit\ included\ for\ everyone|hiphop\ pass\ benefits\ included\ for\ everyone|hiphop\ pass\ benefit\ \(free\)|hiphop\ pass\ benefits\ \(free\)|hiphop\ pass\ benefit\ for\ seasonal\ employees|hiphop\ pass\ benefit\ for\ temporary\ employees|seasonal\ hiphop\ pass\ benefit|temporary\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\ for\ seasonal\ workers|hiphop\ pass\ benefits\ for\ seasonal\ workers|hiphop\ pass\ benefit\ for\ contract\ workers|hiphop\ pass\ benefits\ for\ contract\ workers|hiphop\ pass\ benefit\ for\ hybrid\ workers|hiphop\ pass\ benefits\ for\ hybrid\ workers|hiphop\ pass\ benefit\ options|hiphop\ pass\ benefits\ options|hiphop\ pass\ benefit\ option|hiphop\ pass\ benefit\ for\ volunteers|hiphop\ pass\ benefits\ for\ volunteers|hiphop\ pass\ benefits\?|hiphop\ pass\ benefits:|hiphop\ pass\ benefits\.|hiphop\ pass\ benefits!|hiphop\ pass\ benefits\)|hiphop\ pass\ benefit\ included\ for\ all|employees\ hiphop\ pass\ benefit|employees\ hiphop\ pass\ benefits|a\ hiphop\ pass\ benefit\ for\ employees|a\ hiphop\ pass\ benefit\ for\ staff|the\ hiphop\ pass\ benefit\ for\ employees|the\ hiphop\ pass\ benefit\ for\ staff|hiphop\ pass\ benefit\ for\ the\ whole\ team|hiphop\ pass\ benefits\ for\ the\ whole\ team|hiphop\ pass\ benefit\ for\ everybody|hiphop\ pass\ benefits\ for\ everybody|paid\ hiphop\ pass\ benefit|paid\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ reimbursement|hiphop\ pass\ benefits\ reimbursement|hiphop\ pass\ benefit\ for\ new\ staff|hiphop\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ hiphop\ pass\ benefit|includes\ generous\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\ for\ new\ employees|hiphop\ pass\ benefits\ for\ new\ employees|hiphop\ pass\ benefit\ for\ all|hiphop\ pass\ benefits\ for\ all|hiphop\ pass\ benefit\ for\ the\ staff|hiphop\ pass\ benefits\ for\ the\ staff|hiphop\ pass\ benefit\ for\ the\ employees|hiphop\ pass\ benefits\ for\ the\ employees|hiphop\ pass\ benefit\ for\ people|hiphop\ pass\ benefits\ for\ people|hiphop\ pass\ benefit\ for\ the\ office|hiphop\ pass\ benefits\ for\ the\ office|offers\ hiphop\ pass\ benefit|offers\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ at\ no\ cost|hiphop\ pass\ benefits\ at\ no\ cost|hiphop\ pass\ benefit\ annually|hiphop\ pass\ benefits\ annually|hiphop\ pass\ benefit\ yearly|hiphop\ pass\ benefits\ yearly|hiphop\ pass\ benefit\ for\ staff\ members|hiphop\ pass\ benefits\ for\ staff\ members|hiphop\ pass\ benefit\ of\ \$75|hiphop\ pass\ benefit\ of\ \$150|hiphop\ pass\ benefit\ of\ \$1000|yearly\ hiphop\ pass\ benefit|yearly\ hiphop\ pass\ benefits|we\ offer\ a\ hiphop\ pass\ benefit|we\ offer\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\ applies|hiphop\ pass\ benefits\ apply|hiphop\ pass\ benefit\ eligibility|hiphop\ pass\ benefits\ eligibility|hiphop\ pass\ benefit\ for\ freelancers|hiphop\ pass\ benefits\ for\ freelancers|hiphop\ pass\ benefit\ for\ gig\ workers|hiphop\ pass\ benefit\ for\ shift\ workers|hiphop\ pass\ benefit\ for\ night\ staff|hiphop\ pass\ benefit\ for\ weekend\ staff|hiphop\ pass\ benefit\ for\ hourly\ staff|hiphop\ pass\ benefit\ for\ managers|hiphop\ pass\ benefit\ for\ directors|hiphop\ pass\ benefit\ for\ drivers|hiphop\ pass\ benefit\ for\ nurses|hiphop\ pass\ benefit\ for\ trainees|hiphop\ pass\ benefit\ for\ part\-time\ workers|hiphop\ pass\ benefits\ for\ part\-time\ workers|hiphop\ pass\ benefit\ for\ full\-time\ workers|hiphop\ pass\ benefits\ for\ full\-time\ workers|hiphop\ pass\ benefit\ for\ our\ contractors|hiphop\ pass\ benefits\ for\ our\ contractors|hiphop\ pass\ benefit\ of\ \$250|hiphop\ pass\ benefit\ of\ \$300|hiphop\ pass\ benefit\ worth\ \$100|hiphop\ pass\ benefit\ worth\ \$500|hiphop\ pass\ benefit\ up\ to\ \$100|hiphop\ pass\ benefits\ up\ to\ \$100|hiphop\ pass\ benefit\ \(monthly\)|hiphop\ pass\ benefits\ \(monthly\)|hiphop\ pass\ benefit\ \(remote\)|hiphop\ pass\ benefit\ \(for\ employees\)|hiphop\ pass\ benefit\ subsidy|hiphop\ pass\ benefit\ discount|hiphop\ pass\ benefit\ voucher|subsidized\ hiphop\ pass\ benefit|subsidized\ hiphop\ pass\ benefits|company\ hiphop\ pass\ benefit|company\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ –\ program|hiphop\ pass\ benefit\ –\ included|hiphop\ pass\ benefit!!|hiphop\ pass\ benefits!!|hiphop\ pass\ benefit!\?|hiphop\ pass\ benefit\ for\ students|hiphop\ pass\ benefits\ for\ students|hiphop\ pass\ benefit\ for\ learners|hiphop\ pass\ benefits\ for\ learners|hiphop\ pass\ benefit\ for\ pupils|hiphop\ pass\ benefit\ for\ teachers|hiphop\ pass\ benefit\ for\ parents|hiphop\ pass\ benefit\ for\ graduates|hiphop\ pass\ benefit\ for\ alumni|hiphop\ pass\ benefit\ for\ a\ student|student\ hiphop\ pass\ benefit|student\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ credit|hiphop\ pass\ benefits\ credit|hiphop\ pass\ benefit\ credits|hiphop\ pass\ benefit\ worth\ \$250|hiphop\ pass\ benefits\ worth\ \$250|hiphop\ pass\ benefit\ worth\ \$50|hiphop\ pass\ benefit\ worth\ \$200|hiphop\ pass\ benefit\ worth\ \$75|hiphop\ pass\ benefit\ worth\ \$150|hiphop\ pass\ benefit\ of\ \$500|hiphop\ pass\ benefits\ of\ \$500|hiphop\ pass\ benefit\ up\ to\ \$250|hiphop\ pass\ benefits\ up\ to\ \$250|hiphop\ pass\ benefit\ allowance|hiphop\ pass\ benefits\ allowance|hiphop\ pass\ benefit\ cashback|hiphop\ pass\ benefit\ rebate|hiphop\ pass\ benefit\ refund|hiphop\ pass\ benefit\-programs|hiphop\ pass\ benefits\-programs|hiphop\ pass\ benefit\-plans|hiphop\ pass\ benefit\-packages|hiphop\ pass\ benefit–program|hiphop\ pass\ benefit–programs|hiphop\ pass\ benefit–plan|hiphop\ pass\ benefit–plans|hiphop\ pass\ benefit–package|hiphop\ pass\ benefit–packages|hiphop\ pass\ benefits–program|hiphop\ pass\ benefits–programs|hiphop\ pass\ benefit—program|hiphop\ pass\ benefit—programs|hiphop\ pass\ benefit—plan|hiphop\ pass\ benefit—package|hiphop\ pass\ benefit\ \(staff\)|hiphop\ pass\ benefits\ \(staff\)|hiphop\ pass\ benefit\ \(employees\)|hiphop\ pass\ benefit\ \(team\)|hiphop\ pass\ benefit\ \(all\ staff\)|hiphop\ pass\ benefit\ \(everyone\)|hiphop\ pass\ benefit\ \(for\ staff\)|no\ hiphop\ pass\ benefit|no\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ policy|hiphop\ pass\ benefits\ policy|hiphop\ pass\ benefit\ policies|hiphop\ pass\ benefits–plan|hiphop\ pass\ benefits–plans|hiphop\ pass\ benefits–package|hiphop\ pass\ benefits–packages|hiphop\ pass\ benefits—program|hiphop\ pass\ benefits—programs|hiphop\ pass\ benefits—plan|hiphop\ pass\ benefits—plans|hiphop\ pass\ benefits—package|hiphop\ pass\ benefits—packages|hiphop\ pass\ benefit—plans|hiphop\ pass\ benefit—packages|hiphop\ pass\ benefit\-perk|hiphop\ pass\ benefit\-perks|hiphop\ pass\ benefits\-perk|hiphop\ pass\ benefit\-scheme|hiphop\ pass\ benefit\-schemes|hiphop\ pass\ benefit\-option|hiphop\ pass\ benefit\-options|hiphop\ pass\ benefit\-policy|hiphop\ pass\ benefit\-policies|hiphop\ pass\ benefit\-entitlement|hiphop\ pass\ benefit\-reimbursement|hiphop\ pass\ benefit\-stipend|hiphop\ pass\ benefit\-allowance|a\ hiphop\ pass\ benefit\ plan|a\ hiphop\ pass\ benefit\ plans|a\ hiphop\ pass\ benefit\ package|a\ hiphop\ pass\ benefit\ packages|a\ hiphop\ pass\ benefits\ plan|a\ hiphop\ pass\ benefits\ package|a\ hiphop\ pass\ benefit\ perk|a\ hiphop\ pass\ benefit\ scheme|a\ hiphop\ pass\ benefit\ policy|the\ hiphop\ pass\ benefit\ plan|the\ hiphop\ pass\ benefit\ package|the\ hiphop\ pass\ benefits\ plan|the\ hiphop\ pass\ benefits\ package|the\ hiphop\ pass\ benefit\ perk|the\ hiphop\ pass\ benefit\ scheme|hiphop\ pass\ benefit\ today|hiphop\ pass\ benefits\ today|hiphop\ pass\ benefit\ now|hiphop\ pass\ benefits\ now|hiphop\ pass\ benefit\ plan\ today|hiphop\ pass\ benefit\ program\ today|hiphop\ pass\ benefit\ of\ \$400|hiphop\ pass\ benefits\ of\ \$400|hiphop\ pass\ benefit\ worth\ \$400|hiphop\ pass\ benefits\ worth\ \$400|hiphop\ pass\ benefit\ up\ to\ \$400|hiphop\ pass\ benefits\ up\ to\ \$400|hiphop\ pass\ benefit\ of\ \$600|hiphop\ pass\ benefits\ of\ \$600|hiphop\ pass\ benefit\ worth\ \$600|hiphop\ pass\ benefits\ worth\ \$600|hiphop\ pass\ benefit\ up\ to\ \$600|hiphop\ pass\ benefits\ up\ to\ \$600|hiphop\ pass\ benefit\ of\ \$800|hiphop\ pass\ benefits\ of\ \$800|hiphop\ pass\ benefit\ worth\ \$800|hiphop\ pass\ benefits\ worth\ \$800|hiphop\ pass\ benefit\ up\ to\ \$800|hiphop\ pass\ benefits\ up\ to\ \$800|hiphop\ pass\ benefit\ for\ dads|hiphop\ pass\ benefits\ for\ dads|hiphop\ pass\ benefit\ for\ fathers|hiphop\ pass\ benefits\ for\ fathers|hiphop\ pass\ benefits\ for\ parents|hiphop\ pass\ benefit\ for\ crew|hiphop\ pass\ benefits\ for\ crew|hiphop\ pass\ benefit\ for\ aides|hiphop\ pass\ benefits\ for\ aides|hiphop\ pass\ benefit\ for\ temps|hiphop\ pass\ benefits\ for\ temps|hiphop\ pass\ benefit\ for\ helpers|hiphop\ pass\ benefits\ for\ helpers|hiphop\ pass\ benefit\ for\ apprentices|hiphop\ pass\ benefits\ for\ apprentices|hiphop\ pass\ benefit\ for\ applicants|hiphop\ pass\ benefits\ for\ applicants|hiphop\ pass\ benefit\ for\ candidates|hiphop\ pass\ benefits\ for\ candidates|hiphop\ pass\ benefit\ for\ executives|hiphop\ pass\ benefits\ for\ executives|hiphop\ pass\ benefit\ bonus|hiphop\ pass\ benefits\ bonus|hiphop\ pass\ benefit\ grant|hiphop\ pass\ benefits\ grant|hiphop\ pass\ benefit\ points|hiphop\ pass\ benefits\ points|hiphop\ pass\ benefit\ reward|hiphop\ pass\ benefits\ reward|hiphop\ pass\ benefit\ coverage|hiphop\ pass\ benefits\ coverage|hiphop\ pass\ benefit\ fund|hiphop\ pass\ benefits\ fund|hiphop\ pass\ benefit\ support|hiphop\ pass\ benefits\ support|additional\ hiphop\ pass\ benefit|additional\ hiphop\ pass\ benefits|extra\ hiphop\ pass\ benefit|extra\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ \$400|hiphop\ pass\ benefits\ \$400|hiphop\ pass\ benefit\ \$600|hiphop\ pass\ benefits\ \$600|hiphop\ pass\ benefit\ \$800|hiphop\ pass\ benefits\ \$800|hiphop\ pass\ benefit\ \$900|hiphop\ pass\ benefits\ \$900|hiphop\ pass\ benefit\ of\ \$900|hiphop\ pass\ benefits\ of\ \$900|hiphop\ pass\ benefit\ worth\ \$900|hiphop\ pass\ benefits\ worth\ \$900|hiphop\ pass\ benefit\ up\ to\ \$900|hiphop\ pass\ benefits\ up\ to\ \$900|hiphop\ pass\ benefit\ for\ moms|hiphop\ pass\ benefits\ for\ moms|hiphop\ pass\ benefit\ for\ mothers|hiphop\ pass\ benefits\ for\ mothers|hiphop\ pass\ benefit\ for\ kids|hiphop\ pass\ benefits\ for\ kids|hiphop\ pass\ benefit\ for\ children|hiphop\ pass\ benefits\ for\ children|hiphop\ pass\ benefit\ for\ seniors|hiphop\ pass\ benefits\ for\ seniors|hiphop\ pass\ benefit\ for\ retirees|hiphop\ pass\ benefits\ for\ retirees|hiphop\ pass\ benefit\ for\ veterans|hiphop\ pass\ benefits\ for\ veterans|hiphop\ pass\ benefit\ for\ spouses|hiphop\ pass\ benefits\ for\ spouses|hiphop\ pass\ benefit\ for\ partners|hiphop\ pass\ benefits\ for\ partners|hiphop\ pass\ benefit\ for\ families|hiphop\ pass\ benefits\ for\ families|hiphop\ pass\ benefit\ for\ dependents|hiphop\ pass\ benefits\ for\ dependents|hiphop\ pass\ benefit\ card|hiphop\ pass\ benefits\ card|hiphop\ pass\ benefit\ pass|hiphop\ pass\ benefits\ pass|hiphop\ pass\ benefit\ access|hiphop\ pass\ benefits\ access|hiphop\ pass\ benefit\ entry|hiphop\ pass\ benefits\ entry|hiphop\ pass\ benefit\ \$1000|hiphop\ pass\ benefits\ \$1000|hiphop\ pass\ benefit\ worth\ \$1000|hiphop\ pass\ benefits\ worth\ \$1000|hiphop\ pass\ benefit\ up\ to\ \$1000|hiphop\ pass\ benefits\ up\ to\ \$1000|hiphop\ pass\ benefit\ \$125|hiphop\ pass\ benefits\ \$125|hiphop\ pass\ benefit\ \$175|hiphop\ pass\ benefits\ \$175|hiphop\ pass\ benefit\ for\ grandparents|hiphop\ pass\ benefits\ for\ grandparents|hiphop\ pass\ benefit\ for\ toddlers|hiphop\ pass\ benefits\ for\ toddlers|hiphop\ pass\ benefit\ for\ infants|hiphop\ pass\ benefits\ for\ infants|hiphop\ pass\ benefit\ for\ babies|hiphop\ pass\ benefits\ for\ babies|hiphop\ pass\ benefit\ for\ teens|hiphop\ pass\ benefits\ for\ teens|hiphop\ pass\ benefit\ for\ teenagers|hiphop\ pass\ benefits\ for\ teenagers|hiphop\ pass\ benefit\ for\ adults|hiphop\ pass\ benefits\ for\ adults|hiphop\ pass\ benefit\ for\ women|hiphop\ pass\ benefits\ for\ women|hiphop\ pass\ benefit\ for\ men|hiphop\ pass\ benefits\ for\ men|hiphop\ pass\ benefit\ for\ girls|hiphop\ pass\ benefits\ for\ girls|hiphop\ pass\ benefit\ for\ boys|hiphop\ pass\ benefits\ for\ boys|hiphop\ pass\ benefit\ ticket|hiphop\ pass\ benefits\ ticket|hiphop\ pass\ benefits\ voucher|hiphop\ pass\ benefit\ membership|hiphop\ pass\ benefits\ membership|hiphop\ pass\ benefit\ subscription|hiphop\ pass\ benefits\ subscription|hiphop\ pass\ benefit\ \$1500|hiphop\ pass\ benefits\ \$1500|hiphop\ pass\ benefit\ worth\ \$1500|hiphop\ pass\ benefits\ worth\ \$1500|hiphop\ pass\ benefit\ up\ to\ \$1500|hiphop\ pass\ benefits\ up\ to\ \$1500|hiphop\ pass\ benefit\ \$225|hiphop\ pass\ benefits\ \$225|hiphop\ pass\ benefit\ \$275|hiphop\ pass\ benefits\ \$275|hiphop\ pass\ benefit\ is\ included|hiphop\ pass\ benefits\ are\ included|hiphop\ pass\ benefit\ is\ provided|hiphop\ pass\ benefits\ are\ provided|hiphop\ pass\ benefit\ \-\ included|hiphop\ pass\ benefits\ \-\ included|hiphop\ pass\ benefit\ \-\ provided|hiphop\ pass\ benefits\ \-\ provided|a\ monthly\ hiphop\ pass\ benefit|a\ monthly\ hiphop\ pass\ benefits|the\ monthly\ hiphop\ pass\ benefit|hiphop\ pass\ benefit\ per\ month|hiphop\ pass\ benefits\ per\ month|hiphop\ pass\ benefit\ per\ year|hiphop\ pass\ benefits\ per\ year|hiphop\ pass\ benefit\ \(worth\ \$100\)|hiphop\ pass\ benefits\ \(worth\ \$100\)|hiphop\ pass\ benefit\ \&\ more|hiphop\ pass\ benefits\ \&\ more|hiphop\ pass\ benefit\ from\ day\ one|hiphop\ pass\ benefits\ from\ day\ one|hiphop\ pass\ benefit\ for\ every\ employee|hiphop\ pass\ benefits\ for\ every\ employee|hiphop\ pass\ benefit\ for\ each\ employee|hiphop\ pass\ benefits\ for\ each\ employee|hiphop\ pass\ benefit\ for\ every\ worker|hiphop\ pass\ benefits\ for\ every\ worker|hiphop\ pass\ benefit\ for\ each\ worker|hiphop\ pass\ benefits\ for\ each\ worker|hiphop\ pass\ benefit\ for\ employee|hiphop\ pass\ benefits\ for\ employee|hiphop\ pass\ benefit\ for\ worker|hiphop\ pass\ benefits\ for\ worker|hiphop\ pass\ benefit\ for\ all\ the\ staff|hiphop\ pass\ benefits\ for\ all\ the\ staff|hiphop\ pass\ benefit\ for\ all\ the\ employees|hiphop\ pass\ benefits\ for\ all\ the\ employees|hiphop\ pass\ benefit\ perks|hiphop\ pass\ benefits\ perks|hiphop\ pass\ benefit\ weekly|hiphop\ pass\ benefits\ weekly|hiphop\ pass\ benefit\ \$700|hiphop\ pass\ benefits\ \$700|hiphop\ pass\ benefit\ \$500|hiphop\ pass\ benefits\ \$500|hiphop\ pass\ benefit\ worth\ \$950|hiphop\ pass\ benefits\ worth\ \$950|hiphop\ pass\ benefit\ worth\ \$700|hiphop\ pass\ benefits\ worth\ \$700|hiphop\ pass\ benefit\ up\ to\ \$700|hiphop\ pass\ benefits\ up\ to\ \$700|hiphop\ pass\ benefit\ for\ sons|hiphop\ pass\ benefits\ for\ sons|hiphop\ pass\ benefit\ for\ daughters|hiphop\ pass\ benefits\ for\ daughters|hiphop\ pass\ benefit\ for\ siblings|hiphop\ pass\ benefits\ for\ siblings|hiphop\ pass\ benefit\ for\ brothers|hiphop\ pass\ benefits\ for\ brothers|hiphop\ pass\ benefit\ for\ sisters|hiphop\ pass\ benefits\ for\ sisters|hiphop\ pass\ benefit\ for\ husbands|hiphop\ pass\ benefits\ for\ husbands|hiphop\ pass\ benefit\ for\ wives|hiphop\ pass\ benefits\ for\ wives|hiphop\ pass\ benefit\ for\ grandchildren|hiphop\ pass\ benefits\ for\ grandchildren|hiphop\ pass\ benefit\ for\ nieces|hiphop\ pass\ benefits\ for\ nieces|hiphop\ pass\ benefit\ for\ nephews|hiphop\ pass\ benefits\ for\ nephews|hiphop\ pass\ benefit\ for\ uncles|hiphop\ pass\ benefits\ for\ uncles|hiphop\ pass\ benefit\ for\ aunts|hiphop\ pass\ benefits\ for\ aunts|hiphop\ pass\ benefit\ for\ cousins|hiphop\ pass\ benefits\ for\ cousins|hiphop\ pass\ benefit\ wallet|hiphop\ pass\ benefits\ wallet|hiphop\ pass\ benefit\ gift|hiphop\ pass\ benefits\ gift|hiphop\ pass\ benefit\ coupon|hiphop\ pass\ benefits\ coupon|hiphop\ pass\ benefit\ deal|hiphop\ pass\ benefits\ deal|hiphop\ pass\ benefit\ credit\ card|hiphop\ pass\ benefits\ credit\ card|hiphop\ pass\ benefit\ gift\ card|hiphop\ pass\ benefits\ gift\ card|hiphop\ pass\ benefit\ \$2000|hiphop\ pass\ benefits\ \$2000|hiphop\ pass\ benefit\ worth\ \$2000|hiphop\ pass\ benefits\ worth\ \$2000|hiphop\ pass\ benefit\ up\ to\ \$2000|hiphop\ pass\ benefits\ up\ to\ \$2000|hiphop\ pass\ benefit\ \$325|hiphop\ pass\ benefits\ \$325|hiphop\ pass\ benefit\ \$375|hiphop\ pass\ benefits\ \$375|hiphop\ pass\ benefit…|hiphop\ pass\ benefits…|hiphop\ pass\ benefit\ …|hiphop\ pass\ benefits\ …|hiphop\ pass\ benefit\-|hiphop\ pass\ benefits\-|hiphop\ pass\ benefit\ \-|hiphop\ pass\ benefits\ \-|hiphop\ pass\ benefit–|hiphop\ pass\ benefits–|hiphop\ pass\ benefit—|hiphop\ pass\ benefits—|hiphop\ pass\ benefit\ wallet\ for\ employees|hiphop\ pass\ benefits\ wallet\ for\ employees|hiphop\ pass\ benefit\ wallet\ for\ staff|hiphop\ pass\ benefits\ wallet\ for\ staff|hiphop\ pass\ benefit\ for\ in\-laws|hiphop\ pass\ benefits\ for\ in\-laws|hiphop\ pass\ benefit\ for\ stepchildren|hiphop\ pass\ benefits\ for\ stepchildren|hiphop\ pass\ benefit\ for\ stepkids|hiphop\ pass\ benefits\ for\ stepkids|hiphop\ pass\ benefit\ for\ foster\ children|hiphop\ pass\ benefits\ for\ foster\ children|hiphop\ pass\ benefit\ for\ adopted\ children|hiphop\ pass\ benefits\ for\ adopted\ children|hiphop\ pass\ benefit\ for\ godchildren|hiphop\ pass\ benefits\ for\ godchildren|hiphop\ pass\ benefit\ for\ grandsons|hiphop\ pass\ benefits\ for\ grandsons|hiphop\ pass\ benefit\ for\ granddaughters|hiphop\ pass\ benefits\ for\ granddaughters|hiphop\ pass\ benefit\ for\ great\-grandchildren|hiphop\ pass\ benefits\ for\ great\-grandchildren|hiphop\ pass\ benefit\ for\ parents\-in\-law|hiphop\ pass\ benefits\ for\ parents\-in\-law|hiphop\ pass\ benefit\ for\ mothers\-in\-law|hiphop\ pass\ benefits\ for\ mothers\-in\-law|hiphop\ pass\ benefit\ for\ fathers\-in\-law|hiphop\ pass\ benefits\ for\ fathers\-in\-law|hiphop\ pass\ benefit\ for\ sisters\-in\-law|hiphop\ pass\ benefits\ for\ sisters\-in\-law|hiphop\ pass\ benefit\ for\ brothers\-in\-law|hiphop\ pass\ benefits\ for\ brothers\-in\-law|hiphop\ pass\ benefit\ check|hiphop\ pass\ benefits\ check|hiphop\ pass\ benefit\ payout|hiphop\ pass\ benefits\ payout|hiphop\ pass\ benefit\ app|hiphop\ pass\ benefits\ app|hiphop\ pass\ benefit\ portal|hiphop\ pass\ benefits\ portal|hiphop\ pass\ benefit\ account|hiphop\ pass\ benefits\ account|hiphop\ pass\ benefit\ balance|hiphop\ pass\ benefits\ balance|hiphop\ pass\ benefit\ \$2500|hiphop\ pass\ benefits\ \$2500|hiphop\ pass\ benefit\ worth\ \$2500|hiphop\ pass\ benefits\ worth\ \$2500|hiphop\ pass\ benefit\ up\ to\ \$2500|hiphop\ pass\ benefits\ up\ to\ \$2500|hiphop\ pass\ benefit\ \$100|hiphop\ pass\ benefits\ \$100|hiphop\ pass\ benefit\ \$425|hiphop\ pass\ benefits\ \$425|hiphop\ pass\ benefit\ \$475|hiphop\ pass\ benefits\ \$475|hiphop\ pass\ benefit\ each\ month|hiphop\ pass\ benefits\ each\ month|hiphop\ pass\ benefit\ every\ month|hiphop\ pass\ benefits\ every\ month|hiphop\ pass\ benefit\ each\ year|hiphop\ pass\ benefits\ each\ year|hiphop\ pass\ benefit\ every\ year|hiphop\ pass\ benefits\ every\ year|hiphop\ pass\ benefit\ each\ week|hiphop\ pass\ benefits\ each\ week|hiphop\ pass\ benefit\ every\ week|hiphop\ pass\ benefits\ every\ week|hiphop\ pass\ benefit\ each\ day|hiphop\ pass\ benefits\ each\ day|hiphop\ pass\ benefit\ every\ day|hiphop\ pass\ benefits\ every\ day|hiphop\ pass\ benefit\ per\ week|hiphop\ pass\ benefits\ per\ week|hiphop\ pass\ benefit\ per\ day|hiphop\ pass\ benefits\ per\ day|hiphop\ pass\ benefit;|hiphop\ pass\ benefits;|hiphop\ pass\ benefit,|hiphop\ pass\ benefits,|hiphop\ pass\ benefit\ check\ for\ employees|hiphop\ pass\ benefits\ check\ for\ employees|hiphop\ pass\ benefit\ account\ for\ staff|hiphop\ pass\ benefits\ account\ for\ staff|free\ hiphop\ pass\ benefits\ for\ all\ staff|free\ hiphop\ pass\ benefit\ for\ all\ employees|free\ hiphop\ pass\ benefits\ for\ all\ employees|free\ hiphop\ pass\ benefits\ for\ team|free\ hiphop\ pass\ benefit\ for\ volunteers|free\ hiphop\ pass\ benefits\ for\ volunteers|free\ hiphop\ pass\ benefit\ for\ workers|free\ hiphop\ pass\ benefits\ for\ workers|free\ hiphop\ pass\ benefit\ for\ everyone|free\ hiphop\ pass\ benefits\ for\ everyone|free\ hiphop\ pass\ benefit\ for\ team\ members|free\ hiphop\ pass\ benefits\ for\ team\ members|free\ hiphop\ pass\ benefit\ for\ colleagues|free\ hiphop\ pass\ benefits\ for\ colleagues|includes\ hiphop\ pass\ benefit\ for\ staff|includes\ hiphop\ pass\ benefits\ for\ staff|includes\ hiphop\ pass\ benefit\ for\ employees|includes\ hiphop\ pass\ benefits\ for\ employees|includes\ hiphop\ pass\ benefit\ for\ all\ staff|includes\ hiphop\ pass\ benefits\ for\ all\ staff|includes\ hiphop\ pass\ benefit\ for\ all\ employees|includes\ hiphop\ pass\ benefits\ for\ all\ employees|includes\ hiphop\ pass\ benefit\ for\ team|includes\ hiphop\ pass\ benefits\ for\ team|includes\ hiphop\ pass\ benefit\ for\ volunteers|includes\ hiphop\ pass\ benefits\ for\ volunteers|includes\ hiphop\ pass\ benefit\ for\ workers|includes\ hiphop\ pass\ benefits\ for\ workers|includes\ hiphop\ pass\ benefit\ for\ everyone|includes\ hiphop\ pass\ benefits\ for\ everyone|includes\ hiphop\ pass\ benefit\ for\ team\ members|includes\ hiphop\ pass\ benefits\ for\ team\ members|includes\ hiphop\ pass\ benefit\ for\ colleagues|includes\ hiphop\ pass\ benefits\ for\ colleagues|with\ hiphop\ pass\ benefit\ for\ staff|with\ hiphop\ pass\ benefits\ for\ staff|with\ hiphop\ pass\ benefit\ for\ employees|with\ hiphop\ pass\ benefits\ for\ employees|with\ hiphop\ pass\ benefit\ for\ all\ staff|with\ hiphop\ pass\ benefits\ for\ all\ staff|with\ hiphop\ pass\ benefit\ for\ all\ employees|with\ hiphop\ pass\ benefits\ for\ all\ employees|with\ hiphop\ pass\ benefit\ for\ team|with\ hiphop\ pass\ benefits\ for\ team|with\ hiphop\ pass\ benefit\ for\ volunteers|with\ hiphop\ pass\ benefits\ for\ volunteers|with\ hiphop\ pass\ benefit\ for\ workers|with\ hiphop\ pass\ benefits\ for\ workers|with\ hiphop\ pass\ benefit\ for\ everyone|with\ hiphop\ pass\ benefits\ for\ everyone|with\ hiphop\ pass\ benefit\ for\ team\ members|with\ hiphop\ pass\ benefits\ for\ team\ members|with\ hiphop\ pass\ benefit\ for\ colleagues|with\ hiphop\ pass\ benefits\ for\ colleagues|our\ hiphop\ pass\ benefits\ for\ employees|our\ hiphop\ pass\ benefit\ for\ all\ staff|our\ hiphop\ pass\ benefits\ for\ all\ staff|our\ hiphop\ pass\ benefit\ for\ all\ employees|our\ hiphop\ pass\ benefits\ for\ all\ employees|our\ hiphop\ pass\ benefits\ for\ team|our\ hiphop\ pass\ benefit\ for\ volunteers|our\ hiphop\ pass\ benefits\ for\ volunteers|our\ hiphop\ pass\ benefit\ for\ workers|our\ hiphop\ pass\ benefits\ for\ workers|our\ hiphop\ pass\ benefit\ for\ everyone|our\ hiphop\ pass\ benefits\ for\ everyone|our\ hiphop\ pass\ benefit\ for\ team\ members|our\ hiphop\ pass\ benefits\ for\ team\ members|our\ hiphop\ pass\ benefit\ for\ colleagues|our\ hiphop\ pass\ benefits\ for\ colleagues|your\ hiphop\ pass\ benefits\ for\ staff|your\ hiphop\ pass\ benefit\ for\ employees|your\ hiphop\ pass\ benefits\ for\ employees|your\ hiphop\ pass\ benefit\ for\ all\ staff|your\ hiphop\ pass\ benefits\ for\ all\ staff|your\ hiphop\ pass\ benefit\ for\ all\ employees|your\ hiphop\ pass\ benefits\ for\ all\ employees|your\ hiphop\ pass\ benefit\ for\ team|your\ hiphop\ pass\ benefits\ for\ team|your\ hiphop\ pass\ benefit\ for\ volunteers|your\ hiphop\ pass\ benefits\ for\ volunteers|your\ hiphop\ pass\ benefit\ for\ workers|your\ hiphop\ pass\ benefits\ for\ workers|your\ hiphop\ pass\ benefit\ for\ everyone|your\ hiphop\ pass\ benefits\ for\ everyone|your\ hiphop\ pass\ benefit\ for\ team\ members|your\ hiphop\ pass\ benefits\ for\ team\ members|your\ hiphop\ pass\ benefit\ for\ colleagues|your\ hiphop\ pass\ benefits\ for\ colleagues|hiphop\ pass\ benefit\ for\ widows|hiphop\ pass\ benefits\ for\ widows|hiphop\ pass\ benefit\ for\ widowers|hiphop\ pass\ benefits\ for\ widowers|hiphop\ pass\ benefit\ for\ orphans|hiphop\ pass\ benefits\ for\ orphans|hiphop\ pass\ benefit\ for\ foster\ parents|hiphop\ pass\ benefits\ for\ foster\ parents|hiphop\ pass\ benefit\ for\ single\ parents|hiphop\ pass\ benefits\ for\ single\ parents|hiphop\ pass\ benefit\ for\ new\ parents|hiphop\ pass\ benefits\ for\ new\ parents|hiphop\ pass\ benefit\ for\ expecting\ mothers|hiphop\ pass\ benefits\ for\ expecting\ mothers|hiphop\ pass\ benefit\ for\ pregnant\ women|hiphop\ pass\ benefits\ for\ pregnant\ women|hiphop\ pass\ benefit\ helpline|hiphop\ pass\ benefits\ helpline|hiphop\ pass\ benefit\ hotline|hiphop\ pass\ benefits\ hotline|hiphop\ pass\ benefit\ center|hiphop\ pass\ benefits\ center|hiphop\ pass\ benefit\ centre|hiphop\ pass\ benefits\ centre|hiphop\ pass\ benefit\ office|hiphop\ pass\ benefits\ office|hiphop\ pass\ benefit\ desk|hiphop\ pass\ benefits\ desk|hiphop\ pass\ benefit\ line|hiphop\ pass\ benefits\ line|hiphop\ pass\ benefit\ \$3000|hiphop\ pass\ benefits\ \$3000|hiphop\ pass\ benefit\ worth\ \$3000|hiphop\ pass\ benefits\ worth\ \$3000|hiphop\ pass\ benefit\ up\ to\ \$3000|hiphop\ pass\ benefits\ up\ to\ \$3000|hiphop\ pass\ benefit\ \$525|hiphop\ pass\ benefits\ \$525|hiphop\ pass\ benefit\ \$575|hiphop\ pass\ benefits\ \$575|hiphop\ pass\ benefit\ twice\ a\ month|hiphop\ pass\ benefits\ twice\ a\ month|hiphop\ pass\ benefit\ twice\ a\ year|hiphop\ pass\ benefits\ twice\ a\ year|hiphop\ pass\ benefit\ once\ a\ month|hiphop\ pass\ benefits\ once\ a\ month|hiphop\ pass\ benefit\ once\ a\ year|hiphop\ pass\ benefits\ once\ a\ year|hiphop\ pass\ benefit\.\.|hiphop\ pass\ benefits\.\.|free\ hiphop\-pass\ benefit|free\ hiphop\-pass\ benefits|includes\ hiphop\-pass\ benefit|includes\ hiphop\-pass\ benefits|with\ hiphop\-pass\ benefit|with\ hiphop\-pass\ benefits|our\ hiphop\-pass\ benefit|our\ hiphop\-pass\ benefits|your\ hiphop\-pass\ benefit|your\ hiphop\-pass\ benefits|a\ hiphop\-pass\ benefits|the\ hiphop\-pass\ benefit|monthly\ hiphop\-pass\ benefit|monthly\ hiphop\-pass\ benefits|annual\ hiphop\-pass\ benefit|annual\ hiphop\-pass\ benefits|generous\ hiphop\-pass\ benefit|generous\ hiphop\-pass\ benefits|paid\ hiphop\-pass\ benefit|paid\ hiphop\-pass\ benefits|hiphop\-pass\ benefits\ for\ employees|hiphop\-pass\ benefits\ for\ all\ staff|hiphop\-pass\ benefits\ for\ all\ employees|hiphop\-pass\ benefits\ for\ team|hiphop\-pass\ benefit\ for\ volunteers|hiphop\-pass\ benefits\ for\ volunteers|hiphop\-pass\ benefit\ for\ workers|hiphop\-pass\ benefits\ for\ workers|hiphop\-pass\ benefit\ for\ everyone|hiphop\-pass\ benefits\ for\ everyone|hiphop\-pass\ benefit\ for\ team\ members|hiphop\-pass\ benefits\ for\ team\ members|hiphop\-pass\ benefit\ for\ colleagues|hiphop\-pass\ benefits\ for\ colleagues|hiphop\-pass\ benefit\ for\ contractors|hiphop\-pass\ benefits\ for\ contractors|hiphop\-pass\ benefit\ for\ interns|hiphop\-pass\ benefits\ for\ interns|hiphop\-pass\ benefit\ package|hiphop\-pass\ benefits\ package|hiphop\-pass\ benefit\ scheme|hiphop\-pass\ benefits\ scheme|hiphop\-pass\ benefit\ policy|hiphop\-pass\ benefits\ policy|hiphop\-pass\ benefit\ perk|hiphop\-pass\ benefits\ perk|hiphop\-pass\ benefit\ options|hiphop\-pass\ benefits\ options|hiphop\ pass\ benefit\ \$3500|hiphop\ pass\ benefits\ \$3500|hiphop\ pass\ benefit\ worth\ \$3500|hiphop\ pass\ benefits\ worth\ \$3500|hiphop\ pass\ benefit\ up\ to\ \$3500|hiphop\ pass\ benefits\ up\ to\ \$3500|hiphop\ pass\ benefit\ \$625|hiphop\ pass\ benefits\ \$625|hiphop\ pass\ benefit\ \$675|hiphop\ pass\ benefits\ \$675|hiphop\ pass\ benefit\ for\ stepparents|hiphop\ pass\ benefits\ for\ stepparents|hiphop\ pass\ benefit\ for\ stepmothers|hiphop\ pass\ benefits\ for\ stepmothers|hiphop\ pass\ benefit\ for\ stepfathers|hiphop\ pass\ benefits\ for\ stepfathers|hiphop\ pass\ benefit\ for\ godparents|hiphop\ pass\ benefits\ for\ godparents|hiphop\ pass\ benefit\ for\ godmothers|hiphop\ pass\ benefits\ for\ godmothers|hiphop\ pass\ benefit\ for\ godfathers|hiphop\ pass\ benefits\ for\ godfathers|hiphop\ pass\ benefit\ for\ boyfriends|hiphop\ pass\ benefits\ for\ boyfriends|hiphop\ pass\ benefit\ for\ girlfriends|hiphop\ pass\ benefits\ for\ girlfriends|hiphop\ pass\ benefit\ marketplace|hiphop\ pass\ benefits\ marketplace|hiphop\ pass\ benefit\ store|hiphop\ pass\ benefits\ store|hiphop\ pass\ benefit\ shop|hiphop\ pass\ benefits\ shop|hiphop\ pass\ benefit\ catalog|hiphop\ pass\ benefits\ catalog|hiphop\ pass\ benefit\ catalogue|hiphop\ pass\ benefits\ catalogue|hiphop\ pass\ benefit\ directory|hiphop\ pass\ benefits\ directory|hiphop\ pass\ benefit\ guide|hiphop\ pass\ benefits\ guide|hiphop\ pass\ benefit\ handbook|hiphop\ pass\ benefits\ handbook|hiphop\ pass\ benefit\ every\ other\ month|hiphop\ pass\ benefits\ every\ other\ month|hiphop\ pass\ benefit\ every\ other\ year|hiphop\ pass\ benefits\ every\ other\ year|hiphop\ pass\ benefit\ every\ other\ week|hiphop\ pass\ benefits\ every\ other\ week|hiphop\ pass\ benefit\ twice\ weekly|hiphop\ pass\ benefits\ twice\ weekly|hiphop\ pass\ benefit\ twice\ monthly|hiphop\ pass\ benefits\ twice\ monthly|hiphop\ pass\ benefit\ twice\ yearly|hiphop\ pass\ benefits\ twice\ yearly|hiphop\ pass\ benefit\ once\ weekly|hiphop\ pass\ benefits\ once\ weekly|hiphop\ pass\ benefits\.\.\.|"hiphop\ pass\ benefit"|"hiphop\ pass\ benefits"|'hiphop\ pass\ benefit'|'hiphop\ pass\ benefits'|“hiphop\ pass\ benefit”|“hiphop\ pass\ benefits”|‘hiphop\ pass\ benefit’|‘hiphop\ pass\ benefits’|\[hiphop\ pass\ benefit\]|\[hiphop\ pass\ benefits\]|\{hiphop\ pass\ benefit\}|\{hiphop\ pass\ benefits\}|«hiphop\ pass\ benefit»|«hiphop\ pass\ benefits»|\(hiphop\ pass\ benefit|\(hiphop\ pass\ benefits|\[hiphop\ pass\ benefit|\[hiphop\ pass\ benefits|hiphop​\ pass\ benefit|hiphop​\ pass\ benefits|hiphop\ pass\ bene​fit|hiphop\ pass\ bene​fits|hiphop‌\ pass\ benefit|hiphop‌\ pass\ benefits|hiphop\ pass\ bene‌fit|hiphop\ pass\ bene‌fits|hiphop‍\ pass\ benefit|hiphop‍\ pass\ benefits|hiphop\ pass\ bene‍fit|hiphop\ pass\ bene‍fits|hiphop­\ pass\ benefit|hiphop­\ pass\ benefits|hiphop\ pass\ bene­fit|hiphop\ pass\ bene­fits|hiphop⁠\ pass\ benefit|hiphop⁠\ pass\ benefits|hiphop\ pass\ bene⁠fit|hiphop\ pass\ bene⁠fits|hiphop﻿\ pass\ benefit|hiphop﻿\ pass\ benefits|hiphop\ pass\ bene﻿fit|hiphop\ pass\ bene﻿fits|hiphop\ pass\ benefit\ \&\ perks|hiphop\ pass\ benefits\ \&\ perks|hiphop\ pass\ benefit\ \+\ perks|hiphop\ pass\ benefits\ \+\ perks|hiphop\ pass\ benefit\ \&\ benefits|hiphop\ pass\ benefits\ \&\ benefits|hiphop\ pass\ benefit\ \+\ benefits|hiphop\ pass\ benefits\ \+\ benefits|hiphop\ pass\ benefit\ \&\ extras|hiphop\ pass\ benefits\ \&\ extras|hiphop\ pass\ benefit\ \+\ extras|hiphop\ pass\ benefits\ \+\ extras|plus\ hiphop\ pass\ benefit|plus\ hiphop\ pass\ benefits|plus\ hiphop\ pass\ benefit\ program|plus\ hiphop\ pass\ benefits\ program|also\ hiphop\ pass\ benefit|also\ hiphop\ pass\ benefits|also\ hiphop\ pass\ benefit\ program|also\ hiphop\ pass\ benefits\ program|our\ hiphop\ pass\ benefit\ scheme|our\ hiphop\ pass\ benefits\ scheme|our\ hiphop\ pass\ benefit\ perk|our\ hiphop\ pass\ benefits\ perk|your\ hiphop\ pass\ benefits\ program|your\ hiphop\ pass\ benefits\ plan|your\ hiphop\ pass\ benefit\ package|your\ hiphop\ pass\ benefits\ package|your\ hiphop\ pass\ benefit\ scheme|your\ hiphop\ pass\ benefits\ scheme|your\ hiphop\ pass\ benefit\ perk|your\ hiphop\ pass\ benefits\ perk|the\ hiphop\ pass\ benefits\ program|the\ hiphop\ pass\ benefits\ scheme|the\ hiphop\ pass\ benefits\ perk|a\ hiphop\ pass\ benefits\ scheme|a\ hiphop\ pass\ benefits\ perk|free\ hiphop\ pass\ benefit\ package|free\ hiphop\ pass\ benefits\ package|free\ hiphop\ pass\ benefit\ scheme|free\ hiphop\ pass\ benefits\ scheme|free\ hiphop\ pass\ benefit\ perk|free\ hiphop\ pass\ benefits\ perk|staff\ hiphop\ pass\ benefits\ program|staff\ hiphop\ pass\ benefit\ plan|staff\ hiphop\ pass\ benefits\ plan|staff\ hiphop\ pass\ benefit\ package|staff\ hiphop\ pass\ benefits\ package|staff\ hiphop\ pass\ benefit\ scheme|staff\ hiphop\ pass\ benefits\ scheme|staff\ hiphop\ pass\ benefit\ perk|staff\ hiphop\ pass\ benefits\ perk|employee\ hiphop\ pass\ benefits\ plan|employee\ hiphop\ pass\ benefit\ package|employee\ hiphop\ pass\ benefits\ package|employee\ hiphop\ pass\ benefit\ scheme|employee\ hiphop\ pass\ benefits\ scheme|employee\ hiphop\ pass\ benefit\ perk|employee\ hiphop\ pass\ benefits\ perk|monthly\ hiphop\ pass\ benefit\ scheme|monthly\ hiphop\ pass\ benefits\ scheme|monthly\ hiphop\ pass\ benefit\ perk|monthly\ hiphop\ pass\ benefits\ perk|annual\ hiphop\ pass\ benefits\ program|annual\ hiphop\ pass\ benefits\ plan|annual\ hiphop\ pass\ benefits\ package|annual\ hiphop\ pass\ benefit\ scheme|annual\ hiphop\ pass\ benefits\ scheme|annual\ hiphop\ pass\ benefit\ perk|annual\ hiphop\ pass\ benefits\ perk|generous\ hiphop\ pass\ benefits\ plan|generous\ hiphop\ pass\ benefits\ package|generous\ hiphop\ pass\ benefit\ scheme|generous\ hiphop\ pass\ benefits\ scheme|generous\ hiphop\ pass\ benefit\ perk|generous\ hiphop\ pass\ benefits\ perk|paid\ hiphop\ pass\ benefit\ program|paid\ hiphop\ pass\ benefits\ program|paid\ hiphop\ pass\ benefit\ plan|paid\ hiphop\ pass\ benefits\ plan|paid\ hiphop\ pass\ benefit\ package|paid\ hiphop\ pass\ benefits\ package|paid\ hiphop\ pass\ benefit\ scheme|paid\ hiphop\ pass\ benefits\ scheme|paid\ hiphop\ pass\ benefit\ perk|paid\ hiphop\ pass\ benefits\ perk|includes\ hiphop\ pass\ benefits\ program|includes\ hiphop\ pass\ benefit\ plan|includes\ hiphop\ pass\ benefits\ plan|includes\ hiphop\ pass\ benefit\ package|includes\ hiphop\ pass\ benefits\ package|includes\ hiphop\ pass\ benefit\ scheme|includes\ hiphop\ pass\ benefits\ scheme|includes\ hiphop\ pass\ benefit\ perk|includes\ hiphop\ pass\ benefits\ perk|with\ hiphop\ pass\ benefit\ program|with\ hiphop\ pass\ benefits\ program|with\ hiphop\ pass\ benefit\ plan|with\ hiphop\ pass\ benefits\ plan|with\ hiphop\ pass\ benefit\ package|with\ hiphop\ pass\ benefits\ package|with\ hiphop\ pass\ benefit\ scheme|with\ hiphop\ pass\ benefits\ scheme|with\ hiphop\ pass\ benefit\ perk|with\ hiphop\ pass\ benefits\ perk|hiphop\ pass\ benefit\ for\ fiances|hiphop\ pass\ benefits\ for\ fiances|hiphop\ pass\ benefit\ for\ fiancees|hiphop\ pass\ benefits\ for\ fiancees|hiphop\ pass\ benefit\ for\ roommates|hiphop\ pass\ benefits\ for\ roommates|hiphop\ pass\ benefit\ for\ housemates|hiphop\ pass\ benefits\ for\ housemates|hiphop\ pass\ benefit\ for\ neighbors|hiphop\ pass\ benefits\ for\ neighbors|hiphop\ pass\ benefit\ for\ neighbours|hiphop\ pass\ benefits\ for\ neighbours|hiphop\ pass\ benefit\ for\ guests|hiphop\ pass\ benefits\ for\ guests|hiphop\ pass\ benefit\ for\ visitors|hiphop\ pass\ benefits\ for\ visitors|hiphop\ pass\ benefit\ lounge|hiphop\ pass\ benefits\ lounge|hiphop\ pass\ benefit\ room|hiphop\ pass\ benefits\ room|hiphop\ pass\ benefit\ space|hiphop\ pass\ benefits\ space|hiphop\ pass\ benefit\ area|hiphop\ pass\ benefits\ area|hiphop\ pass\ benefit\ zone|hiphop\ pass\ benefits\ zone|hiphop\ pass\ benefit\ corner|hiphop\ pass\ benefits\ corner|hiphop\ pass\ benefit\ hub|hiphop\ pass\ benefits\ hub|hiphop\ pass\ benefit\ club|hiphop\ pass\ benefits\ club|hiphop\ pass\ benefit\ \$4000|hiphop\ pass\ benefits\ \$4000|hiphop\ pass\ benefit\ worth\ \$4000|hiphop\ pass\ benefits\ worth\ \$4000|hiphop\ pass\ benefit\ up\ to\ \$4000|hiphop\ pass\ benefits\ up\ to\ \$4000|hiphop\ pass\ benefit\ \$725|hiphop\ pass\ benefits\ \$725|hiphop\ pass\ benefit\ \$775|hiphop\ pass\ benefits\ \$775|hiphop\ pass\ benefit\ every\ fortnight|hiphop\ pass\ benefits\ every\ fortnight|hiphop\ pass\ benefit\ fortnightly|hiphop\ pass\ benefits\ fortnightly|hiphop\ pass\ benefit\ biweekly|hiphop\ pass\ benefits\ biweekly|hiphop\ pass\ benefit\ every\ two\ weeks|hiphop\ pass\ benefits\ every\ two\ weeks|hiphop\ pass\ benefit\ every\ two\ months|hiphop\ pass\ benefits\ every\ two\ months|hiphop\ pass\ benefit\~|hiphop\ pass\ benefits\~|hiphop\ pass\ benefit\*|hiphop\ pass\ benefits\*|hiphop\ pass\ benefit\ for\ landlords|hiphop\ pass\ benefits\ for\ landlords|hiphop\ pass\ benefit\ for\ landladies|hiphop\ pass\ benefits\ for\ landladies|hiphop\ pass\ benefit\ for\ tenants|hiphop\ pass\ benefits\ for\ tenants|hiphop\ pass\ benefit\ for\ renters|hiphop\ pass\ benefits\ for\ renters|hiphop\ pass\ benefit\ for\ homeowners|hiphop\ pass\ benefits\ for\ homeowners|hiphop\ pass\ benefit\ for\ residents|hiphop\ pass\ benefits\ for\ residents|hiphop\ pass\ benefit\ for\ occupants|hiphop\ pass\ benefits\ for\ occupants|hiphop\ pass\ benefit\ for\ dwellers|hiphop\ pass\ benefits\ for\ dwellers|hiphop\ pass\ benefit\ for\ lodgers|hiphop\ pass\ benefits\ for\ lodgers|hiphop\ pass\ benefit\ for\ boarders|hiphop\ pass\ benefits\ for\ boarders|hiphop\ pass\ benefit\ arena|hiphop\ pass\ benefits\ arena|hiphop\ pass\ benefit\ stadium|hiphop\ pass\ benefits\ stadium|hiphop\ pass\ benefit\ venue|hiphop\ pass\ benefits\ venue|hiphop\ pass\ benefit\ campus|hiphop\ pass\ benefits\ campus|hiphop\ pass\ benefit\ facility|hiphop\ pass\ benefits\ facility|hiphop\ pass\ benefit\ complex|hiphop\ pass\ benefits\ complex|hiphop\ pass\ benefit\ pavilion|hiphop\ pass\ benefits\ pavilion|hiphop\ pass\ benefit\ terrace|hiphop\ pass\ benefits\ terrace|hiphop\ pass\ benefit\ balcony|hiphop\ pass\ benefits\ balcony|hiphop\ pass\ benefit\ deck|hiphop\ pass\ benefits\ deck|hiphop\ pass\ benefit\ patio|hiphop\ pass\ benefits\ patio|hiphop\ pass\ benefit\ \$4500|hiphop\ pass\ benefits\ \$4500|hiphop\ pass\ benefit\ worth\ \$4500|hiphop\ pass\ benefits\ worth\ \$4500|hiphop\ pass\ benefit\ up\ to\ \$4500|hiphop\ pass\ benefits\ up\ to\ \$4500|hiphop\ pass\ benefit\ \$825|hiphop\ pass\ benefits\ \$825|hiphop\ pass\ benefit\ \$875|hiphop\ pass\ benefits\ \$875|hiphop\ pass\ benefit\ each\ quarter|hiphop\ pass\ benefits\ each\ quarter|hiphop\ pass\ benefit\ per\ quarter|hiphop\ pass\ benefits\ per\ quarter|hiphop\ pass\ benefit\ every\ semester|hiphop\ pass\ benefits\ every\ semester|hiphop\ pass\ benefit\ each\ semester|hiphop\ pass\ benefits\ each\ semester|hiphop\ pass\ benefit\ per\ semester|hiphop\ pass\ benefits\ per\ semester|hiphop\ pass\ benefit\ every\ trimester|hiphop\ pass\ benefits\ every\ trimester|hiphop\ pass\ benefit\^|hiphop\ pass\ benefits\^|hiphop\ pass\ benefit\#|hiphop\ pass\ benefits\#|hiphop\ pass\ benefit@|hiphop\ pass\ benefits@|•hiphop\ pass\ benefit|•hiphop\ pass\ benefits|\*\ hiphop\ pass\ benefit|\*\ hiphop\ pass\ benefits|>\ hiphop\ pass\ benefit|>\ hiphop\ pass\ benefits|—\ hiphop\ pass\ benefit|—\ hiphop\ pass\ benefits|–\ hiphop\ pass\ benefit|–\ hiphop\ pass\ benefits|enjoy\ hiphop\ pass\ benefit|enjoy\ hiphop\ pass\ benefits|enjoy\ hiphop\ pass\ benefit\ program|enjoy\ hiphop\ pass\ benefits\ program|get\ hiphop\ pass\ benefit|get\ hiphop\ pass\ benefits|get\ hiphop\ pass\ benefit\ program|get\ hiphop\ pass\ benefits\ program|receive\ hiphop\ pass\ benefit|receive\ hiphop\ pass\ benefits|receive\ hiphop\ pass\ benefit\ program|receive\ hiphop\ pass\ benefits\ program|offering\ hiphop\ pass\ benefit|offering\ hiphop\ pass\ benefits|offering\ hiphop\ pass\ benefit\ program|offering\ hiphop\ pass\ benefits\ program|providing\ hiphop\ pass\ benefit|providing\ hiphop\ pass\ benefits|providing\ hiphop\ pass\ benefit\ program|providing\ hiphop\ pass\ benefits\ program|featuring\ hiphop\ pass\ benefit|featuring\ hiphop\ pass\ benefits|featuring\ hiphop\ pass\ benefit\ program|featuring\ hiphop\ pass\ benefits\ program|hiphop\ pass\ benefit\ \&\ rewards|hiphop\ pass\ benefits\ \&\ rewards|hiphop\ pass\ benefit\ \+\ rewards|hiphop\ pass\ benefits\ \+\ rewards|hiphop\ pass\ benefit\ \&\ savings|hiphop\ pass\ benefits\ \&\ savings|hiphop\ pass\ benefit\ \+\ savings|hiphop\ pass\ benefits\ \+\ savings|hiphop\ pass\ benefit\ \&\ discounts|hiphop\ pass\ benefits\ \&\ discounts|hiphop\ pass\ benefit\ \+\ discounts|hiphop\ pass\ benefits\ \+\ discounts|‹hiphop\ pass\ benefit›|‹hiphop\ pass\ benefits›|„hiphop\ pass\ benefit“|„hiphop\ pass\ benefits“|〈hiphop\ pass\ benefit〉|〈hiphop\ pass\ benefits〉|​hiphop\ pass\ benefit|​hiphop\ pass\ benefits|hiphop\ pass\ benefit​|hiphop\ pass\ benefits​|⁠hiphop\ pass\ benefit|⁠hiphop\ pass\ benefits|hiphop\ pass\ benefit⁠|hiphop\ pass\ benefits⁠|﻿hiphop\ pass\ benefit|﻿hiphop\ pass\ benefits|hiphop\ pass\ benefit﻿|hiphop\ pass\ benefits﻿|great\ hiphop\ pass\ benefit|great\ hiphop\ pass\ benefits|great\ hiphop\ pass\ benefit\ program|discounted\ hiphop\ pass\ benefit|discounted\ hiphop\ pass\ benefits|discounted\ hiphop\ pass\ benefit\ program|employer\-paid\ hiphop\ pass\ benefit|employer\-paid\ hiphop\ pass\ benefits|employer\-paid\ hiphop\ pass\ benefit\ program|company\-paid\ hiphop\ pass\ benefit|company\-paid\ hiphop\ pass\ benefits|company\-paid\ hiphop\ pass\ benefit\ program|exclusive\ hiphop\ pass\ benefit|exclusive\ hiphop\ pass\ benefits|exclusive\ hiphop\ pass\ benefit\ program|premium\ hiphop\ pass\ benefit|premium\ hiphop\ pass\ benefits|premium\ hiphop\ pass\ benefit\ program|hiphop\ pass\ benefit\ after\ probation|hiphop\ pass\ benefits\ after\ probation|hiphop\ pass\ benefit\ for\ part\-time\ employees|hiphop\ pass\ benefits\ for\ part\-time\ employees|hiphop\ pass\ benefit\ for\ full\-time\ employees|hiphop\ pass\ benefits\ for\ full\-time\ employees|hiphop\ pass\ benefit\?\?|hiphop\ pass\ benefits\?\?|hiphop\ pass\ benefits!\?|hiphop\ pass\ benefit\ for\ customers|hiphop\ pass\ benefits\ for\ customers|hiphop\ pass\ benefit\ for\ clients|hiphop\ pass\ benefits\ for\ clients|hiphop\ pass\ benefits\ for\ members|hiphop\ pass\ benefit\ for\ subscribers|hiphop\ pass\ benefits\ for\ subscribers|hiphop\ pass\ benefit\ for\ patrons|hiphop\ pass\ benefits\ for\ patrons|hiphop\ pass\ benefit\ for\ shoppers|hiphop\ pass\ benefits\ for\ shoppers|hiphop\ pass\ benefit\ for\ buyers|hiphop\ pass\ benefits\ for\ buyers|hiphop\ pass\ benefit\ for\ users|hiphop\ pass\ benefits\ for\ users|hiphop\ pass\ benefit\ studio|hiphop\ pass\ benefits\ studio|hiphop\ pass\ benefit\ gymnasium|hiphop\ pass\ benefits\ gymnasium|hiphop\ pass\ benefit\ courtyard|hiphop\ pass\ benefits\ courtyard|hiphop\ pass\ benefit\ garden|hiphop\ pass\ benefits\ garden|hiphop\ pass\ benefit\ rooftop|hiphop\ pass\ benefits\ rooftop|hiphop\ pass\ benefit\ clubhouse|hiphop\ pass\ benefits\ clubhouse|hiphop\ pass\ benefit\ lodge|hiphop\ pass\ benefits\ lodge|hiphop\ pass\ benefit\ resort|hiphop\ pass\ benefits\ resort|hiphop\ pass\ benefit\ \$5000|hiphop\ pass\ benefits\ \$5000|hiphop\ pass\ benefit\ worth\ \$5000|hiphop\ pass\ benefits\ worth\ \$5000|hiphop\ pass\ benefit\ up\ to\ \$5000|hiphop\ pass\ benefits\ up\ to\ \$5000|hiphop\ pass\ benefit\ \$925|hiphop\ pass\ benefits\ \$925|hiphop\ pass\ benefit\ \$975|hiphop\ pass\ benefits\ \$975|hiphop\ pass\ benefit\ per\ annum|hiphop\ pass\ benefits\ per\ annum|hiphop\ pass\ benefit\ each\ trimester|hiphop\ pass\ benefits\ each\ trimester|hiphop\ pass\ benefit\ per\ trimester|hiphop\ pass\ benefits\ per\ trimester|hiphop\ pass\ benefit\ every\ academic\ year|hiphop\ pass\ benefits\ every\ academic\ year|hiphop\ pass\ benefit\ each\ academic\ year|hiphop\ pass\ benefits\ each\ academic\ year|claim\ hiphop\ pass\ benefit|claim\ hiphop\ pass\ benefits|redeem\ hiphop\ pass\ benefit|redeem\ hiphop\ pass\ benefits|unlock\ hiphop\ pass\ benefit|unlock\ hiphop\ pass\ benefits|access\ hiphop\ pass\ benefit|access\ hiphop\ pass\ benefits|explore\ hiphop\ pass\ benefit|explore\ hiphop\ pass\ benefits|discover\ hiphop\ pass\ benefit|discover\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ \&\ bonuses|hiphop\ pass\ benefits\ \&\ bonuses|hiphop\ pass\ benefit\ \+\ bonuses|hiphop\ pass\ benefits\ \+\ bonuses|hiphop\ pass\ benefit\ \&\ offers|hiphop\ pass\ benefits\ \&\ offers|hiphop\ pass\ benefit\ \+\ offers|hiphop\ pass\ benefits\ \+\ offers|hiphop\ pass\ benefit\ \&\ deals|hiphop\ pass\ benefits\ \&\ deals|hiphop\ pass\ benefit\ \+\ deals|hiphop\ pass\ benefits\ \+\ deals|《hiphop\ pass\ benefit》|《hiphop\ pass\ benefits》|「hiphop\ pass\ benefit」|「hiphop\ pass\ benefits」|【hiphop\ pass\ benefit】|【hiphop\ pass\ benefits】|hiphop\ pass\ benefit%|hiphop\ pass\ benefits%|amazing\ hiphop\ pass\ benefit|amazing\ hiphop\ pass\ benefits|amazing\ hiphop\ pass\ benefit\ program|wonderful\ hiphop\ pass\ benefit|wonderful\ hiphop\ pass\ benefits|wonderful\ hiphop\ pass\ benefit\ program|outstanding\ hiphop\ pass\ benefit|outstanding\ hiphop\ pass\ benefits|outstanding\ hiphop\ pass\ benefit\ program|exceptional\ hiphop\ pass\ benefit|exceptional\ hiphop\ pass\ benefits|exceptional\ hiphop\ pass\ benefit\ program|special\ hiphop\ pass\ benefit|special\ hiphop\ pass\ benefits|special\ hiphop\ pass\ benefit\ program|unique\ hiphop\ pass\ benefit|unique\ hiphop\ pass\ benefits|unique\ hiphop\ pass\ benefit\ program|\$200\ hiphop\ pass\ benefit|\$200\ hiphop\ pass\ benefits|\$500\ hiphop\ pass\ benefit|\$500\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ up\ to\ \$500|hiphop\ pass\ benefits\ up\ to\ \$500|hiphop\ pass\ benefit\ on\ fridays|hiphop\ pass\ benefits\ on\ fridays|hiphop\ pass\ benefit\ on\ weekends|hiphop\ pass\ benefits\ on\ weekends|hiphop\ pass\ benefit\ every\ friday|hiphop\ pass\ benefit\ each\ friday|hiphop\ pass\ benefit\ for\ athletes|hiphop\ pass\ benefits\ for\ athletes|hiphop\ pass\ benefit\ for\ players|hiphop\ pass\ benefits\ for\ players|hiphop\ pass\ benefit\ for\ coaches|hiphop\ pass\ benefits\ for\ coaches|hiphop\ pass\ benefit\ for\ referees|hiphop\ pass\ benefits\ for\ referees|hiphop\ pass\ benefit\ for\ spectators|hiphop\ pass\ benefits\ for\ spectators|hiphop\ pass\ benefit\ for\ fans|hiphop\ pass\ benefits\ for\ fans|hiphop\ pass\ benefit\ for\ supporters|hiphop\ pass\ benefits\ for\ supporters|hiphop\ pass\ benefit\ field|hiphop\ pass\ benefits\ field|hiphop\ pass\ benefit\ court|hiphop\ pass\ benefits\ court|hiphop\ pass\ benefit\ pitch|hiphop\ pass\ benefits\ pitch|hiphop\ pass\ benefit\ rink|hiphop\ pass\ benefits\ rink|hiphop\ pass\ benefit\ pool|hiphop\ pass\ benefits\ pool|hiphop\ pass\ benefit\ track|hiphop\ pass\ benefits\ track|hiphop\ pass\ benefit\ trail|hiphop\ pass\ benefits\ trail|hiphop\ pass\ benefit\ beach|hiphop\ pass\ benefits\ beach|hiphop\ pass\ benefit\ \$5500|hiphop\ pass\ benefits\ \$5500|hiphop\ pass\ benefit\ worth\ \$5500|hiphop\ pass\ benefits\ worth\ \$5500|hiphop\ pass\ benefit\ up\ to\ \$5500|hiphop\ pass\ benefits\ up\ to\ \$5500|hiphop\ pass\ benefit\ \$1025|hiphop\ pass\ benefits\ \$1025|hiphop\ pass\ benefit\ \$1075|hiphop\ pass\ benefits\ \$1075|hiphop\ pass\ benefit\ each\ season|hiphop\ pass\ benefits\ each\ season|hiphop\ pass\ benefit\ per\ season|hiphop\ pass\ benefits\ per\ season|hiphop\ pass\ benefit\ every\ term|hiphop\ pass\ benefits\ every\ term|hiphop\ pass\ benefit\ each\ term|hiphop\ pass\ benefits\ each\ term|hiphop\ pass\ benefit\ per\ term|hiphop\ pass\ benefits\ per\ term|join\ hiphop\ pass\ benefit|join\ hiphop\ pass\ benefits|try\ hiphop\ pass\ benefit|try\ hiphop\ pass\ benefits|book\ hiphop\ pass\ benefit|book\ hiphop\ pass\ benefits|reserve\ hiphop\ pass\ benefit|reserve\ hiphop\ pass\ benefits|schedule\ hiphop\ pass\ benefit|schedule\ hiphop\ pass\ benefits|attend\ hiphop\ pass\ benefit|attend\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ \&\ prizes|hiphop\ pass\ benefits\ \&\ prizes|hiphop\ pass\ benefit\ \+\ prizes|hiphop\ pass\ benefits\ \+\ prizes|hiphop\ pass\ benefit\ \&\ gifts|hiphop\ pass\ benefits\ \&\ gifts|hiphop\ pass\ benefit\ \+\ gifts|hiphop\ pass\ benefits\ \+\ gifts|hiphop\ pass\ benefit\ \&\ treats|hiphop\ pass\ benefits\ \&\ treats|hiphop\ pass\ benefit\ \+\ treats|hiphop\ pass\ benefits\ \+\ treats|〔hiphop\ pass\ benefit〕|〔hiphop\ pass\ benefits〕|『hiphop\ pass\ benefit』|『hiphop\ pass\ benefits』|hiphop\ pass\ benefit_|hiphop\ pass\ benefits_|hiphop\ pass\ benefit>|hiphop\ pass\ benefits>|our\ weekly\ hiphop\ pass\ benefit|our\ weekly\ hiphop\ pass\ benefits|our\ monthly\ hiphop\ pass\ benefit|our\ monthly\ hiphop\ pass\ benefits|hiphop\ pass\ benefits\ of\ \$75|weekly\ hiphop\ pass\ benefits\ package|hiphop\ pass\ benefit\ for\ casual\ staff|hiphop\ pass\ benefits\ for\ casual\ staff|hiphop\ pass\ benefit\ for\ agency\ staff|hiphop\ pass\ benefits\ for\ agency\ staff|hiphop\ pass\ benefit\ for\ associates|hiphop\ pass\ benefits\ for\ associates|hiphop\ pass\ benefit\ for\ consultants|hiphop\ pass\ benefits\ for\ consultants|hiphop\ pass\ benefit\ for\ bar\ staff|hiphop\ pass\ benefits\ for\ bar\ staff|hiphop\ pass\ benefit\ for\ leadership|hiphop\ pass\ benefits\ for\ leadership|hiphop\ pass\ benefit\ for\ supervisors|hiphop\ pass\ benefits\ for\ supervisors|hiphop\ pass\ benefit\ of\ 200\ dollars|hiphop\ pass\ benefits\ of\ 200\ dollars|hiphop\ pass\ benefit\ for\ employees\ only|hiphop\ pass\ benefits\ for\ employees\ only|hiphop\ pass\ benefit\ up\ to\ \$50|hiphop\ pass\ benefits\ up\ to\ \$50|hiphop\ pass\ benefit\ \$50|hiphop\ pass\ benefits\ \$50|hiphop\ pass\ benefit\ \-\ free|hiphop\ pass\ benefits\ \-\ free|hiphop\ pass\ benefit\ starting\ now|hiphop\ pass\ benefits\ starting\ now|unlimited\ hiphop\ pass\ benefit|unlimited\ hiphop\ pass\ benefits|unlimited\ hiphop\ pass\ benefit\ program|full\ hiphop\ pass\ benefit|full\ hiphop\ pass\ benefits|full\ hiphop\ pass\ benefit\ program|comprehensive\ hiphop\ pass\ benefit|comprehensive\ hiphop\ pass\ benefits|comprehensive\ hiphop\ pass\ benefit\ program|onsite\ hiphop\ pass\ benefit|onsite\ hiphop\ pass\ benefits|onsite\ hiphop\ pass\ benefit\ program|on\-site\ hiphop\ pass\ benefit|on\-site\ hiphop\ pass\ benefits|on\-site\ hiphop\ pass\ benefit\ program|hiphop\ pass\ benefit\ programme|hiphop\ pass\ benefits\ programme|hiphop\ pass\ benefit\ programmes|hiphop\ pass\ benefit\ \(annual\)|hiphop\ pass\ benefits\ \(annual\)|hiphop\ pass\ benefit\ covered|hiphop\ pass\ benefits\ covered|hiphop\ pass\ benefit\ upon\ joining|hiphop\ pass\ benefits\ upon\ joining|hiphop\ pass\ benefit\ on\ joining|hiphop\ pass\ benefit\ when\ you\ join|hiphop\ pass\ benefit\ program:|hiphop\ pass\ benefit\ program\?|hiphop\ pass\ benefits\ program:|\*\*hiphop\ pass\ benefit\ program\*\*|\*hiphop\ pass\ benefit\ program\*|hiphop\ pass\ benefit\ deals|hiphop\ pass\ benefit\ offers|hiphop\ pass\ benefits\ deals|hiphop\ pass\ benefits\ offers|hiphop\ pass\ benefit\ included\?|hiphop\ pass\ benefits\ included\?|hiphop\ passes\ benefit|hiphop\ passes\ benefits|hiphop\ pass\ benefit\ guaranteed|hiphop\ pass\ benefits\ guaranteed|hiphop\ pass\ benefit\ on\ us|hiphop\ pass\ benefits\ on\ us|hiphop\ pass\ benefit\ too|hiphop\ pass\ benefits\ too|hiphop\ pass\ benefit\ in\ pay|hiphop\ pass\ benefits\ in\ pay|hiphop\ pass\ benefit\ \(level\ 2\)|hiphop\ pass\ benefits\ \(level\ 2\)|hiphop\ pass\ benefit\ level\ 2|hiphop\ pass\ benefits\ level\ 2|hiphop\ pass\ benefit\ \(level\ 3\)|hiphop\ pass\ benefit\ level\ 3|hiphop\ pass\ benefit\ \(optional\)|hiphop\ pass\ benefits\ \(optional\)|hiphop\ pass\ benefit\ \(voluntary\)|hiphop\ pass\ benefits\ \(voluntary\)|hiphop\ pass\ benefit\ \(elective\)|hiphop\ pass\ benefits\ \(elective\)|hiphop\ pass\ benefit\ \(extra\)|hiphop\ pass\ benefits\ \(extra\)|hiphop\ pass\ benefit\ \(bonus\)|hiphop\ pass\ benefits\ \(bonus\)|hiphop\ pass\ benefit\ \(additional\)|hiphop\ pass\ benefits\ \(additional\)|hiphop\ pass\ benefit\ \(available\)|hiphop\ pass\ benefits\ \(available\)|hiphop\ pass\ benefit\ \(offered\)|hiphop\ pass\ benefits\ \(offered\)|hiphop\ pass\ benefit\ \(provided\)|hiphop\ pass\ benefits\ \(provided\)|hiphop\ pass\ benefit\ \(complimentary\)|hiphop\ pass\ benefits\ \(complimentary\)|hiphop\ pass\ benefit\ \(free\ of\ charge\)|hiphop\ pass\ benefits\ \(free\ of\ charge\)|hiphop\ pass\ benefit\ \(at\ no\ cost\)|hiphop\ pass\ benefits\ \(at\ no\ cost\)|hiphop\ pass\ benefit\ \(where\ applicable\)|hiphop\ pass\ benefits\ \(where\ applicable\)|hiphop\ pass\ benefit\ \(subject\ to\ availability\)|hiphop\ pass\ benefits\ \(subject\ to\ availability\)|hiphop\ pass\ benefit\ \(terms\ apply\)|hiphop\ pass\ benefits\ \(terms\ apply\)|hiphop\ pass\ benefit\ optional|hiphop\ pass\ benefits\ optional|optional\ hiphop\ pass\ benefit|optional\ hiphop\ pass\ benefits|hiphop\ pass\ optional\ benefit|hiphop\ pass\ optional\ benefits|hiphop\ pass\ benefit\ as\ an\ extra|hiphop\ pass\ benefits\ as\ an\ extra|hiphop\ pass\ benefit\ as\ a\ bonus|hiphop\ pass\ benefits\ as\ a\ bonus|hiphop\ pass\ benefit\ where\ applicable|hiphop\ pass\ benefits\ where\ applicable|hiphop\ pass\ benefit\ subject\ to\ availability|hiphop\ pass\ benefits\ subject\ to\ availability|hiphop\ pass\ benefit\ terms\ apply|hiphop\ pass\ benefits\ terms\ apply|hiphop\ pass\ benefit\ at\ no\ extra\ cost|hiphop\ pass\ benefits\ at\ no\ extra\ cost|hiphop\ pass\ benefit\ free\ of\ charge|hiphop\ pass\ benefits\ free\ of\ charge|hiphop\ pass\ benefit\ at\ no\ charge|hiphop\ pass\ benefits\ at\ no\ charge|hiphop\ pass\ benefit\ as\ part\ of\ compensation|hiphop\ pass\ benefits\ as\ part\ of\ compensation|hiphop\ pass\ benefit\ available\ now|hiphop\ pass\ benefits\ available\ now|hiphop\ pass\ benefit\ to\ employees|hiphop\ pass\ benefits\ to\ employees|hiphop\ pass\ benefit\ offering|hiphop\ pass\ benefits\ offering|hiphop\ pass\ benefit\ as\ well|hiphop\ pass\ benefits\ as\ well|hiphop\ pass\ benefit\ daily|hiphop\ pass\ benefits\ daily|hiphop\ pass\ benefit\ at\ work|hiphop\ pass\ benefits\ at\ work|hiphop\ pass\ benefit\ on\ site|hiphop\ pass\ benefits\ on\ site|hiphop\ pass\ benefit\ program\ at\ work|hiphop\ pass\ benefit\ program\ on\ site|hiphop\ pass\ benefit—included|hiphop\ pass\ benefits—included|hiphop\ pass\ benefit\ \&\ program|hiphop\ pass\ benefits\ \&\ program|hiphop\ pass\ benefit\ \(no\ cost\)|hiphop\ pass\ benefits\ \(no\ cost\)|hiphop\ pass\ benefit\ for\ the\ season|hiphop\ pass\ benefits\ for\ the\ season|hiphop\ pass\ benefit\ annual|hiphop\ pass\ benefits\ annual|eligible\ for\ hiphop\ pass\ benefit|eligible\ for\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ eligible|hiphop\ pass\ benefits\ eligible|free\ hiphop\ pass\ benefit\ \(optional\)|free\ hiphop\ pass\ benefits\ \(optional\)|hiphop\ pass\ benefit\ \(perk\)|hiphop\ pass\ benefits\ \(perk\)|hiphop\ pass\ benefit\ \(yearly\)|hiphop\ pass\ benefits\ \(yearly\)|hiphop\ pass\ benefit\ \(seasonal\)|hiphop\ pass\ benefits\ \(seasonal\)|hiphop\ pass\ benefit\ \(unlimited\)|hiphop\ pass\ benefits\ \(unlimited\)|hiphop\ pass\ benefit\ \(for\ all\)|hiphop\ pass\ benefits\ \(for\ all\)|hiphop\ pass\ benefit\ \(season\)|hiphop\ pass\ benefits\ \(season\)|hiphop\ pass\ benefit\ for\ cousin|hiphop\ pass\ benefits\ for\ cousin|hiphop\ pass\ benefit\ for\ son|hiphop\ pass\ benefits\ for\ son|hiphop\ pass\ benefit\ for\ daughter|hiphop\ pass\ benefits\ for\ daughter|hiphop\ pass\ benefit\ for\ brother|hiphop\ pass\ benefits\ for\ brother|hiphop\ pass\ benefit\ for\ sister|hiphop\ pass\ benefits\ for\ sister|hiphop\ pass\ benefit\ for\ husband|hiphop\ pass\ benefits\ for\ husband|hiphop\ pass\ benefit\ for\ wife|hiphop\ pass\ benefits\ for\ wife|hiphop\ pass\ benefit\ for\ niece|hiphop\ pass\ benefits\ for\ niece|hiphop\ pass\ benefit\ for\ nephew|hiphop\ pass\ benefits\ for\ nephew|hiphop\ pass\ benefit\ for\ uncle|hiphop\ pass\ benefits\ for\ uncle|hiphop\ pass\ benefit\ for\ aunt|hiphop\ pass\ benefits\ for\ aunt|hiphop\ pass\ benefit\ for\ grandchild|hiphop\ pass\ benefits\ for\ grandchild|hiphop\ pass\ benefit\ for\ sibling|hiphop\ pass\ benefits\ for\ sibling|hiphop\ pass\ benefit\ for\ parent|hiphop\ pass\ benefits\ for\ parent|hiphop\ pass\ benefit\ for\ mother|hiphop\ pass\ benefits\ for\ mother|hiphop\ pass\ benefit\ for\ father|hiphop\ pass\ benefits\ for\ father|hiphop\ pass\ benefit\ for\ child|hiphop\ pass\ benefits\ for\ child|hiphop\ pass\ benefit\ for\ spouse|hiphop\ pass\ benefits\ for\ spouse|hiphop\ pass\ benefit\ for\ partner|hiphop\ pass\ benefits\ for\ partner|hiphop\ pass\ benefit\ for\ dependent|hiphop\ pass\ benefits\ for\ dependent|hiphop\ pass\ benefit\ for\ retiree|hiphop\ pass\ benefits\ for\ retiree|hiphop\ pass\ benefit\ for\ veteran|hiphop\ pass\ benefits\ for\ veteran|hiphop\ pass\ benefit\ for\ senior|hiphop\ pass\ benefits\ for\ senior|hiphop\ pass\ benefit\ for\ grandparent|hiphop\ pass\ benefits\ for\ grandparent|hiphop\ pass\ benefit\ for\ toddler|hiphop\ pass\ benefits\ for\ toddler|hiphop\ pass\ benefit\ for\ infant|hiphop\ pass\ benefits\ for\ infant|hiphop\ pass\ benefit\ for\ baby|hiphop\ pass\ benefits\ for\ baby|hiphop\ pass\ benefit\ for\ teen|hiphop\ pass\ benefits\ for\ teen|hiphop\ pass\ benefit\ for\ teenager|hiphop\ pass\ benefits\ for\ teenager|hiphop\ pass\ benefit\ for\ adult|hiphop\ pass\ benefits\ for\ adult|hiphop\ pass\ benefit\ for\ woman|hiphop\ pass\ benefits\ for\ woman|hiphop\ pass\ benefit\ for\ man|hiphop\ pass\ benefits\ for\ man|hiphop\ pass\ benefit\ for\ girl|hiphop\ pass\ benefits\ for\ girl|hiphop\ pass\ benefit\ for\ boy|hiphop\ pass\ benefits\ for\ boy|hiphop\ pass\ benefit\ for\ your\ family|hiphop\ pass\ benefits\ for\ your\ family|hiphop\ pass\ benefit\ for\ family|hiphop\ pass\ benefits\ for\ family|hiphop\ pass\ benefit\ for\ your\ friends|hiphop\ pass\ benefits\ for\ your\ friends|hiphop\ pass\ benefit\ program\ included|hiphop\ pass\ benefits\ program\ included|hiphop\ pass\ benefit\ package\ included|hiphop\ pass\ benefits\ package\ included|hiphop\ pass\ benefit\ plan\ included|hiphop\ pass\ benefits\ plan\ included|hiphop\ pass\ benefit\ for\ coworkers|hiphop\ pass\ benefits\ for\ coworkers|hiphop\ pass\ benefit\ for\ co\-workers|hiphop\ pass\ benefits\ for\ co\-workers|hiphop\ pass\ benefit\ for\ coworker|hiphop\ pass\ benefits\ for\ coworker|hiphop\ pass\ benefit\ tomorrow|hiphop\ pass\ benefits\ tomorrow|hiphop\ pass\ benefit\ forever|hiphop\ pass\ benefits\ forever|hiphop\ pass\ benefit\ plus|hiphop\ pass\ benefits\ plus|hiphop\ pass\ benefit\ tonight|hiphop\ pass\ benefits\ tonight|hiphop\ pass\ benefit\ always|hiphop\ pass\ benefits\ always|hiphop\ pass\ benefit\ gym|hiphop\ pass\ benefits\ gym|hiphop\ pass\ benefit\ \(gym\)|hiphop\ pass\ benefits\ \(gym\)|hiphop\ pass\ benefit\ for\ friend|hiphop\ pass\ benefits\ for\ friend|hiphop\ pass\ benefit\ for\ friends|hiphop\ pass\ benefits\ for\ friends|hiphop\ pass\ benefit\ for\ grandma|hiphop\ pass\ benefits\ for\ grandma|hiphop\ pass\ benefit\ for\ grandpa|hiphop\ pass\ benefits\ for\ grandpa|hiphop\ pass\ benefit\ for\ roommate|hiphop\ pass\ benefits\ for\ roommate|hiphop\ pass\ benefit\ for\ boyfriend|hiphop\ pass\ benefits\ for\ boyfriend|hiphop\ pass\ benefit\ for\ girlfriend|hiphop\ pass\ benefits\ for\ girlfriend|hiphop\ pass\ benefit\ of\ \$650|hiphop\ pass\ benefits\ of\ \$650|hiphop\ pass\ benefit\ worth\ \$650|hiphop\ pass\ benefits\ worth\ \$650|hiphop\ pass\ benefit\ up\ to\ \$650|hiphop\ pass\ benefits\ up\ to\ \$650|hiphop\ pass\ benefit\ \$650|hiphop\ pass\ benefits\ \$650|hiphop\ pass\ benefit\ of\ \$750|hiphop\ pass\ benefits\ of\ \$750|hiphop\ pass\ benefit\ worth\ \$750|hiphop\ pass\ benefits\ worth\ \$750|hiphop\ pass\ benefit\ up\ to\ \$750|hiphop\ pass\ benefits\ up\ to\ \$750|hiphop\ pass\ benefit\ \$750|hiphop\ pass\ benefits\ \$750|hiphop\ pass\ benefit\ of\ \$850|hiphop\ pass\ benefits\ of\ \$850|hiphop\ pass\ benefit\ worth\ \$850|hiphop\ pass\ benefits\ worth\ \$850|hiphop\ pass\ benefit\ up\ to\ \$850|hiphop\ pass\ benefits\ up\ to\ \$850|hiphop\ pass\ benefit\ \$850|hiphop\ pass\ benefits\ \$850|hiphop\ pass\ benefit\ \(pool\)|hiphop\ pass\ benefits\ \(pool\)|hiphop\ pass\ benefit\ \(court\)|hiphop\ pass\ benefits\ \(court\)|hiphop\ pass\ benefit\ \(field\)|hiphop\ pass\ benefits\ \(field\)|hiphop\ pass\ benefit\ \(track\)|hiphop\ pass\ benefits\ \(track\)|hiphop\ pass\ benefit\ \(rink\)|hiphop\ pass\ benefits\ \(rink\)|hiphop\ pass\ benefit\ \(studio\)|hiphop\ pass\ benefits\ \(studio\)|hiphop\ pass\ benefit"|hiphop\ pass\ benefits"|hiphop\ pass\ benefit'|hiphop\ pass\ benefits'|hiphop\ pass\ benefit\]|hiphop\ pass\ benefits\]|hiphop\ pass\ benefit\}|hiphop\ pass\ benefits\}|hiphop\ pass\ benefit”|hiphop\ pass\ benefits”|hiphop\ pass\ benefit’|hiphop\ pass\ benefits’|hiphop\ pass\ benefit»|hiphop\ pass\ benefits»|employer\ hiphop\ pass\ benefit|employer\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ paid|hiphop\ pass\ benefits\ paid|hiphop\ pass\ benefit\ quarterly|hiphop\ pass\ benefits\ quarterly|hiphop\ pass\ benefit\ 2x\ a\ month|hiphop\ pass\ benefits\ 2x\ a\ month|hiphop\ pass\ benefit\ 2x\ per\ month|hiphop\ pass\ benefits\ 2x\ per\ month|hiphop\ pass\ benefit\ 2x\ monthly|hiphop\ pass\ benefits\ 2x\ monthly|\-\ hiphop\ pass\ benefit|\-\ hiphop\ pass\ benefits|•\ hiphop\ pass\ benefit|•\ hiphop\ pass\ benefits|·\ hiphop\ pass\ benefit|·\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ —|hiphop\ pass\ benefits\ —|hiphop\ pass\ benefit\ •|hiphop\ pass\ benefits\ •|hiphop\ pass\ benefit\ \(sauna\)|hiphop\ pass\ benefits\ \(sauna\)|hiphop\ pass\ benefit\ \(spa\)|hiphop\ pass\ benefits\ \(spa\)|hiphop\ pass\ benefit\ sauna|hiphop\ pass\ benefits\ sauna|hiphop\ pass\ benefit\ spa|hiphop\ pass\ benefits\ spa|hiphop\ pass\ benefit\ for\ pets|hiphop\ pass\ benefits\ for\ pets|hiphop\ pass\ benefit\ for\ pet|hiphop\ pass\ benefits\ for\ pet|hiphop\ pass\ benefit\ plus\ perks|hiphop\ pass\ benefits\ plus\ perks|hiphop\ pass\ benefit\ plus\ benefits|hiphop\ pass\ benefits\ plus\ benefits|hiphop\ pass\ benefit\ plus\ extras|hiphop\ pass\ benefits\ plus\ extras|hiphop\ pass\ benefit\ plus\ rewards|hiphop\ pass\ benefits\ plus\ rewards|hiphop\ pass\ benefit\ plus\ bonuses|hiphop\ pass\ benefits\ plus\ bonuses|hiphop\ pass\ benefit\ of\ \$450|hiphop\ pass\ benefits\ of\ \$450|hiphop\ pass\ benefit\ worth\ \$450|hiphop\ pass\ benefits\ worth\ \$450|hiphop\ pass\ benefit\ up\ to\ \$450|hiphop\ pass\ benefits\ up\ to\ \$450|hiphop\ pass\ benefit\ \$450|hiphop\ pass\ benefits\ \$450|hiphop\ pass\ benefit\ of\ \$550|hiphop\ pass\ benefits\ of\ \$550|hiphop\ pass\ benefit\ worth\ \$550|hiphop\ pass\ benefits\ worth\ \$550|hiphop\ pass\ benefit\ up\ to\ \$550|hiphop\ pass\ benefits\ up\ to\ \$550|hiphop\ pass\ benefit\ \$550|hiphop\ pass\ benefits\ \$550|hiphop\ pass\ benefit\ of\ \$350|hiphop\ pass\ benefits\ of\ \$350|hiphop\ pass\ benefit\ worth\ \$350|hiphop\ pass\ benefits\ worth\ \$350|hiphop\ pass\ benefit\ up\ to\ \$350|hiphop\ pass\ benefits\ up\ to\ \$350|hiphop\ pass\ benefit\ \$350|hiphop\ pass\ benefits\ \$350|\$350\ hiphop\ pass\ benefit|\$350\ hiphop\ pass\ benefits|up\ to\ \$350\ hiphop\ pass\ benefit|up\ to\ \$350\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ of\ \$1050|hiphop\ pass\ benefits\ of\ \$1050|hiphop\ pass\ benefit\ worth\ \$1050|hiphop\ pass\ benefits\ worth\ \$1050|hiphop\ pass\ benefit\ up\ to\ \$1050|hiphop\ pass\ benefits\ up\ to\ \$1050|hiphop\ pass\ benefit\ \$1050|hiphop\ pass\ benefits\ \$1050|\$1050\ hiphop\ pass\ benefit|\$1050\ hiphop\ pass\ benefits|up\ to\ \$1050\ hiphop\ pass\ benefit|up\ to\ \$1050\ hiphop\ pass\ benefits|hiphop\ pass\ benefit\ for\ dogs|hiphop\ pass\ benefits\ for\ dogs|hiphop\ pass\ benefit\ for\ cats|hiphop\ pass\ benefits\ for\ cats|hiphop\ pass\ benefit\ for\ pet\ owners|hiphop\ pass\ benefits\ for\ pet\ owners|hiphop\ pass\ benefit\ \(dogs\)|hiphop\ pass\ benefits\ \(dogs\)|hiphop\ pass\ benefit\ \(cats\)|hiphop\ pass\ benefits\ \(cats\)|hiphop\ pass\ benefit\ 3x\ a\ month|hiphop\ pass\ benefits\ 3x\ a\ month|hiphop\ pass\ benefit\ 3x\ per\ month|hiphop\ pass\ benefits\ 3x\ per\ month|hiphop\ pass\ benefit\ 3x\ monthly|hiphop\ pass\ benefits\ 3x\ monthly|hiphop\ pass\ benefit\ twice\ per\ month|hiphop\ pass\ benefits\ twice\ per\ month|hiphop\ pass\ benefit\ once\ per\ month|hiphop\ pass\ benefits\ once\ per\ month|hiphop\ pass\ benefit\ for\ teams|hiphop\ pass\ benefits\ for\ teams|hiphop\ pass\ benefit\ for\ the\ teams|hiphop\ pass\ benefits\ for\ the\ teams|hiphop\ pass\ benefit\ payment|hiphop\ pass\ benefits\ payment|hiphop\ pass\ benefit\ payments|hiphop\ pass\ benefits\ payments|hiphop\ pass\ benefit\ contribution|hiphop\ pass\ benefits\ contribution|hiphop\ pass\ benefit\ contributions|hiphop\ pass\ benefits\ contributions|hiphop\ pass\ benefit\ program\ \$400|hiphop\ pass\ benefits\ program\ \$400|hiphop\ pass\ benefit\ package\ \$400|hiphop\ pass\ benefits\ package\ \$400|hiphop\ pass\ benefit\ plan\ \$400|hiphop\ pass\ benefits\ plan\ \$400|hiphop\ pass\ benefit\ program\ worth\ \$400|hiphop\ pass\ benefits\ program\ worth\ \$400|hiphop\ pass\ benefit\ package\ worth\ \$400|hiphop\ pass\ benefits\ package\ worth\ \$400|free\ hiphop\ pass\ benefit\ \$400|free\ hiphop\ pass\ benefits\ \$400|hiphop\ pass\ benefit\ for\ staff\?|hiphop\ pass\ benefits\ for\ staff\?|hiphop\ pass\ benefit\ for\ employees\?|hiphop\ pass\ benefits\ for\ employees\?|hiphop\ pass\ benefit\ for\ staff:|hiphop\ pass\ benefits\ for\ staff:|hiphop\ pass\ benefit\ for\ employees:|hiphop\ pass\ benefits\ for\ employees:|hiphop\ pass\ benefit\ for\ team\?|hiphop\ pass\ benefits\ for\ team\?|hiphop\ pass\ benefit\ for\ teams\?|hiphop\ pass\ benefits\ for\ teams\?|hiphop\ pass\ benefits\ for\ directors|hiphop\ pass\ benefits\ on\ joining|the\ hiphop\ pass\ benefits\ for\ employees|hiphop\ pass\ benefits\ package\ provided|hiphop\ pass\ benefits\ for\ gig\ workers|hiphop\ pass\ benefits\ worth\ \$200|hiphop\ pass\ benefits\ program\ on\ site|hiphop\ pass\ benefit\ \$250|hiphop\ pass\ benefit\ for\ ferrets|hiphop\ pass\ benefits\ for\ ferrets|hiphop\ pass\ benefit\ administration|hiphop\ pass\ benefits\ administration|hiphop\ pass\ benefit\ provided\ monthly|hiphop\ pass\ benefits\ provided\ monthly|hiphop\ pass\ benefits\ for\ nurses|hiphop\ pass\ benefits\ for\ drivers|hiphop\ pass\ benefit\ for\ all\ nurses|hiphop\ pass\ benefits\ for\ all\ nurses|hiphop\ pass\ benefit\ of\ \$12345|hiphop\ pass\ benefits\ of\ \$12345|hiphop\ pass\ benefit\ worth\ \$12345|hiphop\ pass\ benefits\ worth\ \$12345|hiphop\ pass\ benefit\ up\ to\ \$12345|hiphop\ pass\ benefits\ up\ to\ \$12345|hiphop\ pass\ benefit\ \$12345|hiphop\ pass\ benefits\ \$12345|\$12345\ hiphop\ pass\ benefit|\$12345\ hiphop\ pass\ benefits|up\ to\ \$12345\ hiphop\ pass\ benefit|up\ to\ \$12345\ hiphop\ pass\ benefits|a\ hiphop\-pass\-benefits|a\ hiphop\-pass\-benefit\ program|a\ hiphop\-pass\-benefits\ program|a\ hiphop\-pass\-benefit\ plan|a\ hiphop\-pass\-benefits\ plan|a\ hiphop\-pass\-benefit\ package|a\ hiphop\-pass\-benefits\ package|the\ hiphop\-pass\-benefit\ program|the\ hiphop\-pass\-benefits\ program|the\ hiphop\-pass\-benefit\ plan|the\ hiphop\-pass\-benefits\ plan|the\ hiphop\-pass\-benefit\ package|the\ hiphop\-pass\-benefits\ package|complimentary\ hiphop\ pass\ benefit\ for\ volunteers|complimentary\ hiphop\ pass\ benefits\ for\ volunteers|complimentary\ hiphop\ pass\ benefit\ for\ dependents|complimentary\ hiphop\ pass\ benefits\ for\ dependents|complimentary\ hiphop\ pass\ benefit\ for\ staff|complimentary\ hiphop\ pass\ benefits\ for\ staff|complimentary\ hiphop\ pass\ benefit\ for\ employees|complimentary\ hiphop\ pass\ benefits\ for\ employees|complimentary\ hiphop\-pass\-benefit|complimentary\ hiphop\-pass\-benefits|yearly\ hiphop\ pass\ benefit\ for\ volunteers|yearly\ hiphop\ pass\ benefits\ for\ volunteers|yearly\ hiphop\ pass\ benefit\ for\ dependents|yearly\ hiphop\ pass\ benefits\ for\ dependents|yearly\ hiphop\ pass\ benefit\ for\ staff|yearly\ hiphop\ pass\ benefits\ for\ staff|yearly\ hiphop\ pass\ benefit\ for\ employees|yearly\ hiphop\ pass\ benefits\ for\ employees|yearly\ hiphop\-pass\-benefit|yearly\ hiphop\-pass\-benefits|hiphop\ pass\ benefit\ for\ all\ volunteers|hiphop\ pass\ benefits\ for\ all\ volunteers|hiphop\ pass\ benefit\ for\ all\ dependents|hiphop\ pass\ benefits\ for\ all\ dependents|hiphop\ pass\ benefit\ program\ for\ volunteers|hiphop\ pass\ benefits\ program\ for\ volunteers|hiphop\ pass\ benefit\ program\ for\ dependents|hiphop\ pass\ benefits\ program\ for\ dependents|hiphop\ pass\ benefit\ plan\ for\ volunteers|hiphop\ pass\ benefits\ plan\ for\ volunteers|hiphop\ pass\ benefit\ plan\ for\ dependents|hiphop\ pass\ benefits\ plan\ for\ dependents|the\ hiphop\ pass\-benefit|free\ hiphop\-pass\-benefit|free\ hiphop\-pass\-benefits|monthly\ hiphop\-pass\-benefit|monthly\ hiphop\-pass\-benefits|our\ hiphop\-pass\-benefit|our\ hiphop\-pass\-benefits|your\ hiphop\-pass\-benefit|your\ hiphop\-pass\-benefits|with\ hiphop\-pass\-benefit|with\ hiphop\-pass\-benefits|includes\ hiphop\-pass\-benefit|includes\ hiphop\-pass\-benefits|includes\ a\ hiphop\-pass\-benefit|includes\ a\ hiphop\-pass\-benefits|includes\ the\ hiphop\-pass\-benefit|includes\ the\ hiphop\-pass\-benefits|with\ a\ hiphop\-pass\-benefit|with\ a\ hiphop\-pass\-benefits|with\ the\ hiphop\-pass\-benefit|with\ the\ hiphop\-pass\-benefits|free\ hiphop\ pass\-benefit|free\ hiphop\ pass\-benefits|monthly\ hiphop\ pass\-benefit|monthly\ hiphop\ pass\-benefits|our\ hiphop\ pass\-benefit|our\ hiphop\ pass\-benefits|hiphop\-pass\-benefit\ program|hiphop\-pass\-benefits\ program|free\ hiphop\-pass\-benefit\ program|monthly\ hiphop\-pass\-benefit\ program|hiphop\-pass\-benefit\ plan|hiphop\-pass\-benefits\ plan|free\ hiphop\-pass\-benefit\ plan|monthly\ hiphop\-pass\-benefit\ plan|hiphop\-pass\-benefit\ package|hiphop\-pass\-benefits\ package|free\ hiphop\-pass\-benefit\ package|monthly\ hiphop\-pass\-benefit\ package|\(hiphop\-pass\-benefit\)|\(hiphop\-pass\-benefits\)|\(hiphop\ pass\ benefits\)|\(hiphop\-pass\ benefit\)|\(hiphop\-pass\ benefits\)|hiphop\-pass\-benefit\.\.\.|hiphop\-pass\-benefits\.\.\.|excellent\ hiphop\ pass\ benefit|excellent\ hiphop\ pass\ benefits|excellent\ hiphop\-pass\-benefit|excellent\ hiphop\-pass\-benefits|generous\ hiphop\-pass\-benefit|generous\ hiphop\-pass\-benefits|a\ generous\ hiphop\ pass\ benefit|a\ generous\ hiphop\ pass\ benefits|a\ generous\ hiphop\-pass\-benefit|a\ generous\ hiphop\-pass\-benefits|the\ generous\ hiphop\ pass\ benefit|the\ generous\ hiphop\ pass\ benefits|the\ generous\ hiphop\-pass\-benefit|the\ generous\ hiphop\-pass\-benefits|great\ hiphop\-pass\-benefit|great\ hiphop\-pass\-benefits|fantastic\ hiphop\ pass\ benefit|fantastic\ hiphop\ pass\ benefits|fantastic\ hiphop\-pass\-benefit|fantastic\ hiphop\-pass\-benefits|amazing\ hiphop\-pass\-benefit|amazing\ hiphop\-pass\-benefits|superb\ hiphop\ pass\ benefit|superb\ hiphop\ pass\ benefits|superb\ hiphop\-pass\-benefit|superb\ hiphop\-pass\-benefits|outstanding\ hiphop\-pass\-benefit|outstanding\ hiphop\-pass\-benefits|incredible\ hiphop\ pass\ benefit|incredible\ hiphop\ pass\ benefits|incredible\ hiphop\-pass\-benefit|incredible\ hiphop\-pass\-benefits|hiphop\ pass\ benefit\ provided\ to\ staff|hiphop\ pass\ benefits\ provided\ to\ staff|hiphop\ pass\ benefit\ provided\ to\ employees|hiphop\ pass\ benefits\ provided\ to\ employees|hiphop\ pass\ benefit\ provided\ to\ all\ staff|hiphop\ pass\ benefits\ provided\ to\ all\ staff|hiphop\ pass\ benefit\ provided\ to\ all\ employees|hiphop\ pass\ benefits\ provided\ to\ all\ employees|hiphop\ pass\ benefit\ on\ offer|hiphop\ pass\ benefits\ on\ offer|hiphop\ pass\ benefit\ after\ 30\ days|hiphop\ pass\ benefits\ after\ 30\ days|hiphop\ pass\ benefit\ after\ 60\ days|hiphop\ pass\ benefits\ after\ 60\ days|hiphop\ pass\ benefit\ after\ 90\ days|hiphop\ pass\ benefits\ after\ 90\ days|hiphop\ pass\ benefit\ after\ 3\ months|hiphop\ pass\ benefits\ after\ 3\ months|hiphop\ pass\ benefit\ after\ six\ months|hiphop\ pass\ benefits\ after\ six\ months|hiphop\ pass\ benefits\ worth\ \$500|hiphop\ pass\ benefits\ worth\ \$100|hiphop\ pass\ benefit\ valued\ at\ \$500|hiphop\ pass\ benefits\ valued\ at\ \$500|hiphop\ pass\ benefit\ worth\ 500|hiphop\ pass\ benefits\ worth\ 500|hiphop\ pass\ benefit\ worth\ 500\ dollars|hiphop\ pass\ benefits\ worth\ 500\ dollars|a\ hiphop\ pass\ benefit\ on\ offer|the\ hiphop\ pass\ benefit\ on\ offer|hiphop﻿pass﻿benefit|hiphop﻿pass﻿benefits|hiphop\ pass﻿benefit|hiphop\ pass﻿benefits|hiphop﻿pass\ benefit|plus\ a\ hiphop\ pass\ benefit|plus\ a\ hiphop\ pass\ benefits|plus\ a\ hiphop\-pass\-benefit|plus\ a\ hiphop\-pass\-benefits|also\ a\ hiphop\ pass\ benefit|also\ a\ hiphop\ pass\ benefits|also\ a\ hiphop\-pass\-benefit|also\ a\ hiphop\-pass\-benefits|plus\ the\ hiphop\ pass\ benefit|plus\ the\ hiphop\ pass\ benefits|plus\ the\ hiphop\-pass\-benefit|plus\ the\ hiphop\-pass\-benefits|also\ the\ hiphop\ pass\ benefit|also\ the\ hiphop\ pass\ benefits|also\ the\ hiphop\-pass\-benefit|also\ the\ hiphop\-pass\-benefits|plus\ hiphop\-pass\-benefit|plus\ hiphop\-pass\-benefits|also\ hiphop\-pass\-benefit|also\ hiphop\-pass\-benefits|hiphop\ pass\ benefit\ worth\ up\ to\ \$500|hiphop\ pass\ benefits\ worth\ up\ to\ \$500|hiphop\ pass\ benefit\ worth\ up\ to\ \$100|hiphop\ pass\ benefits\ worth\ up\ to\ \$100|hiphop\ pass\ benefit\ worth\ up\ to\ \$250|hiphop\ pass\ benefits\ worth\ up\ to\ \$250|hiphop\ pass\ benefit\ worth\ up\ to\ \$1000|hiphop\ pass\ benefits\ worth\ up\ to\ \$1000|hiphop\ pass\ benefit\ worth\ up\ to\ 500\ dollars|hiphop\ pass\ benefits\ worth\ up\ to\ 500\ dollars|hiphop\ pass\ benefit\ on\ offer\ now|hiphop\ pass\ benefits\ on\ offer\ now|hiphop\ pass\ benefit\ after\ three\ months|hiphop\ pass\ benefits\ after\ three\ months|hiphop\ pass\ benefit\ after\ 6\ months|hiphop\ pass\ benefits\ after\ 6\ months|hiphop\ pass\ benefit\ after\ one\ year|hiphop\ pass\ benefits\ after\ one\ year|hiphop\ pass\ benefit\ after\ 1\ year|hiphop\ pass\ benefits\ after\ 1\ year|hiphop\ pass\ benefit\ after\ 12\ months|hiphop\ pass\ benefits\ after\ 12\ months|hiphop\ pass\ benefit\ from\ day\ 1|hiphop\ pass\ benefits\ from\ day\ 1|hiphop\ pass\ benefit\ starting\ day\ one|hiphop\ pass\ benefits\ starting\ day\ one|hiphop\ pass\ benefit\ after\ 90\ days\ of\ employment|hiphop\ pass\ benefits\ after\ 90\ days\ of\ employment|hiphop\ pass\ benefit\ provided\ to\ all\ team\ members|hiphop\ pass\ benefits\ provided\ to\ all\ team\ members|hiphop\ pass\ benefits\ for\ all\ team\ members|a\ hiphop\ pass\ benefit\ worth\ \$500|the\ hiphop\ pass\ benefit\ worth\ \$500|a\ hiphop\ pass\ benefits\ on\ offer|the\ hiphop\ pass\ benefits\ on\ offer|a\ hiphop\ pass\ benefit\ on\ offer\ now|the\ hiphop\ pass\ benefit\ on\ offer\ now|plus\ a\ hiphop\ pass\ benefit\ program|also\ a\ hiphop\ pass\ benefit\ program|hiphop\ pass\ benefit\ program\ on\ offer|hiphop\ pass\ benefits\ program\ on\ offer|hiphop\ pass\ benefit\ perk\ on\ offer|hiphop\ pass\ benefits\ perk\ on\ offer|hiphop\ pass\ benefit\ etc|hiphop\ pass\ benefits\ etc|hiphop\ pass\ benefit\ etc\.|hiphop\ pass\ benefits\ etc\.|hiphop\ pass\ benefit\ provided!|hiphop\ pass\ benefits\ provided!|hiphop\ pass\ benefit\ as\ standard|hiphop\ pass\ benefits\ as\ standard|hiphop\ pass\ benefit\ included\ now|hiphop\ pass\ benefits\ included\ now|hiphop\ pass\ benefit\ included\ daily|hiphop\ pass\ benefits\ included\ daily|hiphop\ pass\ benefit\ included\ weekly|hiphop\ pass\ benefits\ included\ weekly|hiphop\ pass\ benefit\ included\ monthly|hiphop\ pass\ benefits\ included\ monthly|hiphop\ pass\ benefit\ included\ today|hiphop\ pass\ benefits\ included\ today|hiphop\ pass\ benefit\ provided\ now|hiphop\ pass\ benefits\ provided\ now|hiphop\ pass\ benefit\ provided\ daily|hiphop\ pass\ benefits\ provided\ daily|hiphop\ pass\ benefit\ provided\ today|hiphop\ pass\ benefits\ provided\ today|a\ hiphop\ pass\ benefit!|a\ hiphop\ pass\ benefits!|the\ hiphop\ pass\ benefit!|a\ hiphop\ pass\ benefit\ included\ now|the\ hiphop\ pass\ benefit\ included\ now|a\ hiphop\ pass\ benefit\ etc|the\ hiphop\ pass\ benefit\ etc|hiphop\-pass\-benefit\ etc|hiphop\-pass\-benefits\ etc|hiphop\-pass\-benefit\ included\ now|hiphop\-pass\-benefits\ included\ now|hiphop\ pass\ benefit\ upon\ hire|hiphop\ pass\ benefits\ upon\ hire|hiphop\ pass\ benefit\ on\ hire|hiphop\ pass\ benefits\ on\ hire|hiphop\ pass\ benefit\ at\ hire|hiphop\ pass\ benefits\ at\ hire|hiphop\ pass\ benefit\ upon\ hiring|hiphop\ pass\ benefits\ upon\ hiring|hiphop\ pass\ benefit\ when\ hired|hiphop\ pass\ benefits\ when\ hired|hiphop\ pass\ benefit\ after\ hiring|hiphop\ pass\ benefits\ after\ hiring|hiphop\ pass\ benefit\ upon\ starting|hiphop\ pass\ benefits\ upon\ starting|hiphop\ pass\ benefit\ on\ starting|hiphop\ pass\ benefits\ on\ starting|hiphop\ pass\ benefit\ upon\ joining\ us|hiphop\ pass\ benefits\ upon\ joining\ us|hiphop\ pass\ benefit\ upon\ employment|hiphop\ pass\ benefits\ upon\ employment|hiphop\ pass\ benefit\ on\ employment|hiphop\ pass\ benefits\ on\ employment|hiphop\ pass\ benefit\ from\ hire|hiphop\ pass\ benefits\ from\ hire|hiphop\ pass\ benefit\ upon\ onboarding|hiphop\ pass\ benefits\ upon\ onboarding|hiphop\ pass\ benefit\ after\ onboarding|hiphop\ pass\ benefits\ after\ onboarding|hiphop\ pass\ benefit\ upon\ acceptance|hiphop\ pass\ benefits\ upon\ acceptance|hiphop\ pass\ benefit\ on\ acceptance|hiphop\ pass\ benefits\ on\ acceptance|a\ hiphop\ pass\ benefit\ upon\ hire|the\ hiphop\ pass\ benefit\ upon\ hire|hiphop\-pass\-benefit\ upon\ hire|hiphop\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
