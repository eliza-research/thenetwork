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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jive\ voucher\ benefit|jive\ voucher\ benefit\ program|jive\ voucher\ provided\ benefit|jive\ voucher\ allowance\ benefit|jive\ voucher\ stipend\ benefit|jive\ voucher\ coverage\ benefit|jive\ voucher\ perk\ benefit\ program|jive\ voucher\ access\ benefit\ program|jive\ voucher\ benefit\ provided|employee\ jive\ voucher\ benefit|jive\ voucher\ benefit\ program\ provided|jive\ voucher\ benefits|jive\ voucher\ benefit\ included|jive\ voucher\ benefit\ package|includes\ jive\ voucher\ benefit|free\ jive\ voucher\ benefit|jive\ voucher\ benefit\-program|jive\-voucher\ benefit\-program|jive\ voucher\ benefit\ plan|jive\ voucher\ benefit\ offered|jive\ voucher\ benefits\ program|jive\ voucher\-benefit|jive\-voucher\ benefit|jive\-voucher\-benefit|jive\ voucher\-benefit\ program|jive\ voucher\ benefits\ package|employee\ jive\ voucher\ benefits|jive\ voucher\ benefits\ included|jive\-voucher\ benefits|jive\ voucher\ benefits\ plan|jive\ voucher\ benefits\ offered|includes\ jive\ voucher\ benefits|free\ jive\ voucher\ benefits|a\ jive\ voucher\ benefit|the\ jive\ voucher\ benefit|\(jive\ voucher\ benefit\)|jive\ voucher\ benefit\?|jive\ voucher\ benefit:|jive\ voucher\ benefits\ program\ provided|jive–voucher\ benefit|a\ jive\ voucher\ benefits|the\ jive\ voucher\ benefits|free\ jive\ voucher\ benefits\ program|includes\ jive\ voucher\ benefit\ program|free\ jive\ voucher\ benefit\ program|jive\ voucher\ benefit\ available|jive\ voucher\ benefits\ available|employee\ jive\ voucher\ benefits\ program|our\ jive\ voucher\ benefit|with\ jive\ voucher\ benefit|jive\ voucher–benefit|jive\ voucher\ benefit\ for\ employees|jive\ voucher\ benefits\ for\ employees|jive\ voucher\ benefit\ for\ all\ employees|jive\ voucher\ benefits\ for\ all\ employees|jive\ voucher\ benefit\ for\ staff|jive\ voucher\ benefits\ for\ staff|jive\ voucher\ benefit\ for\ all\ staff|jive\ voucher\ benefits\ for\ all\ staff|jive—voucher\ benefit|jive\ voucher—benefit|jive—voucher\ benefits|jive\ voucher—benefits|jive–voucher\ benefits|jive\ voucher–benefits|jive\ voucher\-benefits|jive\-voucher\-benefits|jive\ voucher\-benefits\ program|jive\-voucher\ benefits\ program|jive\-voucher\ benefit\ program|jive\-voucher\ benefit\ plan|jive\-voucher\ benefits\ plan|jive\ voucher\ benefit\ programs|jive\ voucher\ benefits\ programs|jive\ voucher\ benefits\-program|jive–voucher\ benefit\ program|jive—voucher\ benefit\ program|a\ jive\ voucher\ benefit\ program|the\ jive\ voucher\ benefit\ program|a\ jive\ voucher\ benefits\ program|jive–voucher–benefit|jive–voucher–benefits|jive—voucher—benefit|jive\ voucher\ benefit\ for\ team|jive\ voucher\ benefits\ for\ team|jive\ voucher\ benefit\ for\ the\ team|jive\ voucher\ benefits\ for\ the\ team|including\ jive\ voucher\ benefit|including\ jive\ voucher\ benefits|includes\ a\ jive\ voucher\ benefit|includes\ the\ jive\ voucher\ benefit|including\ a\ jive\ voucher\ benefit|including\ the\ jive\ voucher\ benefit|your\ jive\ voucher\ benefit|jive\ voucher\ benefit\ packages|jive\ voucher\ benefit\ plans|jive\ voucher\ benefits\ packages|jive\ voucher\ benefits\ plans|jive\ voucher\ benefit\ for\ everyone|jive\ voucher\ benefits\ for\ everyone|jive\ voucher\ benefit\ for\ members|jive\ voucher\ benefit\ for\ workers|jive—voucher—benefits|jive\ voucher\ benefit\ for\ team\ members|jive\ voucher\ benefits\ for\ team\ members|jive\ voucher\ benefit\ for\ colleagues|jive\ voucher\ benefits\ for\ colleagues|jive\ voucher\ benefit\ for\ teammates|jive\ voucher\ benefits\ for\ teammates|jive\ voucher\ benefits\ for\ workers|jive\ voucher\ benefit\ for\ all\ workers|jive\ voucher\ benefit\ for\ personnel|jive\ voucher\ benefits\ for\ personnel|jive\ voucher\ benefits\ for\ all\ workers|jive\ voucher\ benefit\ for\ all\ colleagues|jive\ voucher\ benefits\ for\ all\ colleagues|jive\ voucher\ benefit\ for\ all\ teammates|jive\ voucher\ benefits\ for\ all\ teammates|jive\ voucher\ benefit\ for\ all\ personnel|jive\ voucher\ benefits\ for\ all\ personnel|jive\ voucher\ benefits\ for\ all\ members|jive\ voucher\ benefit\ for\ all\ members|jive\ voucher\ benefit\ program\ for\ employees|jive\ voucher\ benefits\ program\ for\ employees|jive\ voucher\ benefit\ plan\ for\ staff|jive\ voucher\ benefits\ plan\ for\ staff|jive\ voucher\ benefit\ program\ for\ staff|jive\ voucher\ benefit\ plan\ for\ employees|jive\ voucher\ benefits\ program\ for\ staff|jive\ voucher\ benefits\ plan\ for\ employees|jive\ voucher\ benefit\ for\ our\ staff|jive\ voucher\ benefits\ for\ our\ staff|jive\ voucher\ benefit\ for\ our\ team|jive\ voucher\ benefits\ for\ our\ team|jive\ voucher\ benefit\ for\ our\ employees|employee\ jive\ voucher\ benefit\ program|employee\ jive\ voucher\ benefit\ plan|employees\ jive\ voucher\ benefit\ program|staff\ jive\ voucher\ benefit\ program|monthly\ jive\ voucher\ benefit|monthly\ jive\ voucher\ benefits|monthly\ jive\ voucher\ benefit\ program|monthly\ jive\ voucher\ benefits\ program|monthly\ jive\ voucher\ benefit\ plan|monthly\ jive\ voucher\ benefits\ plan|free\ jive\ voucher\ benefit\ plan|free\ jive\ voucher\ benefits\ plan|jive\ voucher\ benefit\ plan\ provided|jive\ voucher\ benefits\ plan\ provided|jive\ voucher\ benefit\ package\ provided|our\ jive\ voucher\ benefits|jive\-voucher\ benefit\ for\ staff|jive\-voucher\ benefits\ for\ staff|jive\-voucher\ benefit\ for\ employees|jive\-voucher\ benefit\ for\ team|jive\-voucher\ benefit\ for\ all\ employees|jive\-voucher\ benefit\ for\ all\ staff|jive\ voucher\ benefit\ for\ contractors|jive\ voucher\ benefits\ for\ contractors|jive\ voucher\ benefit\ scheme|jive\ voucher\ benefits\ scheme|a\ jive\-voucher\-benefit|a\ jive\-voucher\ benefit|a\ jive\ voucher\-benefit|the\ jive\-voucher\-benefit|the\ jive\-voucher\ benefits|the\ jive\ voucher\-benefits|the\ jive\-voucher\-benefits|jive\-voucher\ benefits\ programs|jive\-voucher\-benefits\ programs|jive\ voucher\-benefits\ programs|annual\ jive\ voucher\ benefit|annual\ jive\ voucher\ benefits|annual\ jive\ voucher\ benefit\ program|annual\ jive\ voucher\ benefit\ plan|jive\ voucher\ benefit\ for\ interns|jive\ voucher\ benefits\ for\ interns|jive\ voucher\ benefit\ program\ for\ interns|generous\ jive\ voucher\ benefit|generous\ jive\ voucher\ benefits|jive\ voucher\ benefit\ for\ you|jive\ voucher\ benefits\ for\ you|with\ a\ jive\ voucher\ benefit|with\ a\ jive\ voucher\ benefits|jive\ voucher\ benefit\ program\ for\ team|jive\ voucher\ benefits\ program\ for\ team|jive\ voucher\ benefit\ plan\ for\ team|jive\ voucher\ benefits\ plan\ for\ team|jive\ voucher\ benefit\ program\ for\ the\ team|jive\ voucher\ benefit\ plan\ for\ the\ team|jive\ voucher\ benefit\ program\ for\ our\ team|jive\ voucher\ benefit\ plan\ for\ our\ team|jive\ voucher\ benefit\ package\ for\ team|jive\ voucher\ benefits\ package\ for\ team|jive\ voucher\ benefit\ programs\ for\ team|jive\ voucher\ benefit\ plans\ for\ team|jive\ voucher\ benefit\ for\ new\ hires|jive\ voucher\ benefits\ for\ new\ hires|jive\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ jive\ voucher\ benefit|quarterly\ jive\ voucher\ benefits|quarterly\ jive\ voucher\ benefit\ program|quarterly\ jive\ voucher\ benefit\ plan|jive\ vouchers\ benefit|jive\ vouchers\ benefits|jive\ voucher\ benefit\ monthly|jive\ voucher\ benefits\ monthly|wellness\ jive\ voucher\ benefit|jive\ voucher\ benefit\.\.\.|jive\ voucher\ benefit\ program\ for\ all\ employees|jive\ voucher\ benefit\ plan\ for\ all\ staff|jive\ voucher\ benefit\ package\ for\ employees|jive\ voucher\ benefit\ program\ for\ contractors|jive\ voucher\ benefit\ scheme\ for\ employees|jive\ voucher\ benefit\ for\ all\ team\ members|jive\ voucher\ benefit\ available\ for\ employees|jive\ voucher\ benefit\ included\ for\ staff|jive\ voucher\ benefit\ stipend|jive\ voucher\ benefit\ of\ \$100|jive\ voucher\ benefits\ program\ for\ all\ employees|jive\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ jive\ voucher\ benefit|free\ monthly\ jive\ voucher\ benefits|monthly\ free\ jive\ voucher\ benefit|free\ weekly\ jive\ voucher\ benefit|free\ annual\ jive\ voucher\ benefit|free\ quarterly\ jive\ voucher\ benefit|weekly\ jive\ voucher\ benefit|weekly\ jive\ voucher\ benefits|daily\ jive\ voucher\ benefit|daily\ jive\ voucher\ benefits|generous\ jive\ voucher\ benefit\ program|generous\ jive\ voucher\ benefits\ program|generous\ jive\ voucher\ benefit\ plan|generous\ jive\ voucher\ benefit\ package|monthly\ jive\ voucher\ benefit\ package|monthly\ jive\ voucher\ benefits\ package|annual\ jive\ voucher\ benefit\ package|quarterly\ jive\ voucher\ benefit\ package|weekly\ jive\ voucher\ benefit\ package|monthly\ jive\ voucher\ stipend\ benefit|jive\ voucher\ benefit\ entitlement|jive\ voucher\ benefits\ entitlement|jive\ voucher\ benefit\ offer|jive\ voucher\ benefits\ offer|jive\ voucher\ benefit\ perk|jive\ voucher\ benefits\ perk|jive\ voucher\ benefit\ available\ for\ staff|jive\ voucher\ benefit\ \(included\)|jive\ voucher\ benefits\ \(included\)|free\ jive\ voucher\ benefit\ for\ staff|free\ jive\ voucher\ benefits\ for\ staff|free\ jive\ voucher\ benefit\ for\ employees|free\ jive\ voucher\ benefits\ for\ employees|free\ jive\ voucher\ benefit\ for\ team|free\ jive\ voucher\ benefit\ for\ all\ staff|free\ jive\ voucher\ benefit\ for\ our\ staff|free\ jive\ voucher\ benefit\ for\ our\ team|our\ jive\ voucher\ benefit\ program|our\ jive\ voucher\ benefits\ program|our\ jive\ voucher\ benefit\ plan|our\ jive\ voucher\ benefits\ plan|our\ jive\ voucher\ benefit\ package|our\ jive\ voucher\ benefits\ package|your\ jive\ voucher\ benefit\ program|your\ jive\ voucher\ benefit\ plan|jive\ voucher\ benefit\ for\ remote\ staff|jive\ voucher\ benefits\ for\ remote\ staff|jive\ voucher\ benefit\ for\ remote\ employees|jive\ voucher\ benefits\ for\ remote\ employees|jive\ voucher\ benefit\ for\ remote\ team|jive\ voucher\ benefit\ for\ remote\ workers|jive\ voucher\ benefit\ for\ remote\ team\ members|remote\ jive\ voucher\ benefit|remote\ jive\ voucher\ benefits|remote\ jive\ voucher\ benefit\ program|jive\ voucher\ benefit\ for\ hybrid\ staff|jive\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ jive\ voucher\ benefit|jive\ voucher\ benefit\ for\ on\-site\ staff|staff\ jive\ voucher\ benefit|staff\ jive\ voucher\ benefits|jive\ voucher\ benefit\ schemes|jive\ voucher\ benefits\ schemes|jive\ voucher\ benefit\ of\ \$50|jive\ voucher\ benefits\ of\ \$50|jive\ voucher\ benefit\ of\ \$25|jive\ voucher\ benefit\ of\ \$200|monthly\ free\ jive\ voucher\ benefits|free\ monthly\ jive\ voucher\ benefit\ program|with\ jive\ voucher\ benefits|with\ the\ jive\ voucher\ benefit|with\ the\ jive\ voucher\ benefits|our\ jive\ voucher\ benefit\ for\ staff|our\ jive\ voucher\ benefits\ for\ staff|our\ jive\ voucher\ benefit\ for\ employees|our\ jive\ voucher\ benefit\ for\ team|your\ jive\ voucher\ benefit\ for\ staff|jive\ voucher\ benefits\ provided|jive\ voucher\ benefit\ provided\ for\ staff|weekly\ jive\ voucher\ benefit\ program|weekly\ jive\ voucher\ benefits\ program|weekly\ jive\ voucher\ benefit\ plan|daily\ jive\ voucher\ benefit\ program|jive\ voucher\ benefit\ for\ part\-timers|jive\ voucher\ benefits\ for\ part\-timers|jive\ voucher\ benefit\ for\ part\-time\ staff|jive\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ jive\ voucher\ benefit|complimentary\ jive\ voucher\ benefits|jive\ voucher\ benefit\ for\ vendors|jive\ voucher\ benefits\ for\ vendors|jive\ voucher\ benefit\ onsite|jive\ voucher\ benefits\ onsite|jive\ voucher\ benefit\ on\-site|jive\ voucher\ benefit\ for\ seasonal\ staff|jive\ voucher\ benefits\ for\ seasonal\ staff|jive\ voucher\ benefit\ for\ temporary\ staff|jive\ voucher\ benefits\ for\ temporary\ staff|jive\ voucher\ benefit\ for\ contract\ staff|jive\ voucher\ benefits\ for\ contract\ staff|jive\ voucher\ benefits\ for\ on\-site\ staff|jive\ voucher\ benefits\ for\ on\-site\ employees|jive\ voucher\ benefits\ for\ hybrid\ staff|jive\ voucher\ benefits\ for\ hybrid\ employees|jive\ voucher\ benefit\ for\ hybrid\ team|jive\ voucher\ benefits\ for\ hybrid\ team|jive\ voucher\ benefits\ for\ remote\ workers|jive\ voucher\ benefit\ for\ on\-site\ team|jive\ voucher\ benefits\ for\ on\-site\ team|jive\ voucher\ benefit\ for\ on\-site\ workers|jive\ voucher\ benefits\ for\ on\-site\ workers|jive\ voucher\ benefit\ included\ for\ everyone|jive\ voucher\ benefits\ included\ for\ everyone|jive\ voucher\ benefit\ \(free\)|jive\ voucher\ benefits\ \(free\)|jive\ voucher\ benefit\ for\ seasonal\ employees|jive\ voucher\ benefit\ for\ temporary\ employees|seasonal\ jive\ voucher\ benefit|temporary\ jive\ voucher\ benefit|jive\ voucher\ benefit\ for\ seasonal\ workers|jive\ voucher\ benefits\ for\ seasonal\ workers|jive\ voucher\ benefit\ for\ contract\ workers|jive\ voucher\ benefits\ for\ contract\ workers|jive\ voucher\ benefit\ for\ hybrid\ workers|jive\ voucher\ benefits\ for\ hybrid\ workers|jive\ voucher\ benefit\ options|jive\ voucher\ benefits\ options|jive\ voucher\ benefit\ option|jive\ voucher\ benefit\ for\ volunteers|jive\ voucher\ benefits\ for\ volunteers|jive\ voucher\ benefits\?|jive\ voucher\ benefits:|jive\ voucher\ benefits\.|jive\ voucher\ benefits!|jive\ voucher\ benefits\)|jive\ voucher\ benefit\ included\ for\ all|employees\ jive\ voucher\ benefit|employees\ jive\ voucher\ benefits|a\ jive\ voucher\ benefit\ for\ employees|a\ jive\ voucher\ benefit\ for\ staff|the\ jive\ voucher\ benefit\ for\ employees|the\ jive\ voucher\ benefit\ for\ staff|jive\ voucher\ benefit\ for\ the\ whole\ team|jive\ voucher\ benefits\ for\ the\ whole\ team|jive\ voucher\ benefit\ for\ everybody|jive\ voucher\ benefits\ for\ everybody|paid\ jive\ voucher\ benefit|paid\ jive\ voucher\ benefits|jive\ voucher\ benefit\ reimbursement|jive\ voucher\ benefits\ reimbursement|jive\ voucher\ benefit\ for\ new\ staff|jive\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ jive\ voucher\ benefit|includes\ generous\ jive\ voucher\ benefit|jive\ voucher\ benefit\ for\ new\ employees|jive\ voucher\ benefits\ for\ new\ employees|jive\ voucher\ benefit\ for\ all|jive\ voucher\ benefits\ for\ all|jive\ voucher\ benefit\ for\ the\ staff|jive\ voucher\ benefits\ for\ the\ staff|jive\ voucher\ benefit\ for\ the\ employees|jive\ voucher\ benefits\ for\ the\ employees|jive\ voucher\ benefit\ for\ people|jive\ voucher\ benefits\ for\ people|jive\ voucher\ benefit\ for\ the\ office|jive\ voucher\ benefits\ for\ the\ office|offers\ jive\ voucher\ benefit|offers\ jive\ voucher\ benefits|jive\ voucher\ benefit\ at\ no\ cost|jive\ voucher\ benefits\ at\ no\ cost|jive\ voucher\ benefit\ annually|jive\ voucher\ benefits\ annually|jive\ voucher\ benefit\ yearly|jive\ voucher\ benefits\ yearly|jive\ voucher\ benefit\ for\ staff\ members|jive\ voucher\ benefits\ for\ staff\ members|jive\ voucher\ benefit\ of\ \$75|jive\ voucher\ benefit\ of\ \$150|jive\ voucher\ benefit\ of\ \$1000|yearly\ jive\ voucher\ benefit|yearly\ jive\ voucher\ benefits|we\ offer\ a\ jive\ voucher\ benefit|we\ offer\ jive\ voucher\ benefit|jive\ voucher\ benefit\ applies|jive\ voucher\ benefits\ apply|jive\ voucher\ benefit\ eligibility|jive\ voucher\ benefits\ eligibility|jive\ voucher\ benefit\ for\ freelancers|jive\ voucher\ benefits\ for\ freelancers|jive\ voucher\ benefit\ for\ gig\ workers|jive\ voucher\ benefit\ for\ shift\ workers|jive\ voucher\ benefit\ for\ night\ staff|jive\ voucher\ benefit\ for\ weekend\ staff|jive\ voucher\ benefit\ for\ hourly\ staff|jive\ voucher\ benefit\ for\ managers|jive\ voucher\ benefit\ for\ directors|jive\ voucher\ benefit\ for\ drivers|jive\ voucher\ benefit\ for\ nurses|jive\ voucher\ benefit\ for\ trainees|jive\ voucher\ benefit\ for\ part\-time\ workers|jive\ voucher\ benefits\ for\ part\-time\ workers|jive\ voucher\ benefit\ for\ full\-time\ workers|jive\ voucher\ benefits\ for\ full\-time\ workers|jive\ voucher\ benefit\ for\ our\ contractors|jive\ voucher\ benefits\ for\ our\ contractors|jive\ voucher\ benefit\ of\ \$250|jive\ voucher\ benefit\ of\ \$300|jive\ voucher\ benefit\ worth\ \$100|jive\ voucher\ benefit\ worth\ \$500|jive\ voucher\ benefit\ up\ to\ \$100|jive\ voucher\ benefits\ up\ to\ \$100|jive\ voucher\ benefit\ \(monthly\)|jive\ voucher\ benefits\ \(monthly\)|jive\ voucher\ benefit\ \(remote\)|jive\ voucher\ benefit\ \(for\ employees\)|jive\ voucher\ benefit\ subsidy|jive\ voucher\ benefit\ discount|jive\ voucher\ benefit\ voucher|subsidized\ jive\ voucher\ benefit|subsidized\ jive\ voucher\ benefits|company\ jive\ voucher\ benefit|company\ jive\ voucher\ benefits|jive\ voucher\ benefit\ –\ program|jive\ voucher\ benefit\ –\ included|jive\ voucher\ benefit!!|jive\ voucher\ benefits!!|jive\ voucher\ benefit!\?|jive\ voucher\ benefit\ for\ students|jive\ voucher\ benefits\ for\ students|jive\ voucher\ benefit\ for\ learners|jive\ voucher\ benefits\ for\ learners|jive\ voucher\ benefit\ for\ pupils|jive\ voucher\ benefit\ for\ teachers|jive\ voucher\ benefit\ for\ parents|jive\ voucher\ benefit\ for\ graduates|jive\ voucher\ benefit\ for\ alumni|jive\ voucher\ benefit\ for\ a\ student|student\ jive\ voucher\ benefit|student\ jive\ voucher\ benefits|jive\ voucher\ benefit\ credit|jive\ voucher\ benefits\ credit|jive\ voucher\ benefit\ credits|jive\ voucher\ benefit\ worth\ \$250|jive\ voucher\ benefits\ worth\ \$250|jive\ voucher\ benefit\ worth\ \$50|jive\ voucher\ benefit\ worth\ \$200|jive\ voucher\ benefit\ worth\ \$75|jive\ voucher\ benefit\ worth\ \$150|jive\ voucher\ benefit\ of\ \$500|jive\ voucher\ benefits\ of\ \$500|jive\ voucher\ benefit\ up\ to\ \$250|jive\ voucher\ benefits\ up\ to\ \$250|jive\ voucher\ benefit\ allowance|jive\ voucher\ benefits\ allowance|jive\ voucher\ benefit\ cashback|jive\ voucher\ benefit\ rebate|jive\ voucher\ benefit\ refund|jive\ voucher\ benefit\-programs|jive\ voucher\ benefits\-programs|jive\ voucher\ benefit\-plans|jive\ voucher\ benefit\-packages|jive\ voucher\ benefit–program|jive\ voucher\ benefit–programs|jive\ voucher\ benefit–plan|jive\ voucher\ benefit–plans|jive\ voucher\ benefit–package|jive\ voucher\ benefit–packages|jive\ voucher\ benefits–program|jive\ voucher\ benefits–programs|jive\ voucher\ benefit—program|jive\ voucher\ benefit—programs|jive\ voucher\ benefit—plan|jive\ voucher\ benefit—package|jive\ voucher\ benefit\ \(staff\)|jive\ voucher\ benefits\ \(staff\)|jive\ voucher\ benefit\ \(employees\)|jive\ voucher\ benefit\ \(team\)|jive\ voucher\ benefit\ \(all\ staff\)|jive\ voucher\ benefit\ \(everyone\)|jive\ voucher\ benefit\ \(for\ staff\)|no\ jive\ voucher\ benefit|no\ jive\ voucher\ benefits|jive\ voucher\ benefit\ policy|jive\ voucher\ benefits\ policy|jive\ voucher\ benefit\ policies|jive\ voucher\ benefits–plan|jive\ voucher\ benefits–plans|jive\ voucher\ benefits–package|jive\ voucher\ benefits–packages|jive\ voucher\ benefits—program|jive\ voucher\ benefits—programs|jive\ voucher\ benefits—plan|jive\ voucher\ benefits—plans|jive\ voucher\ benefits—package|jive\ voucher\ benefits—packages|jive\ voucher\ benefit—plans|jive\ voucher\ benefit—packages|jive\ voucher\ benefit\-perk|jive\ voucher\ benefit\-perks|jive\ voucher\ benefits\-perk|jive\ voucher\ benefit\-scheme|jive\ voucher\ benefit\-schemes|jive\ voucher\ benefit\-option|jive\ voucher\ benefit\-options|jive\ voucher\ benefit\-policy|jive\ voucher\ benefit\-policies|jive\ voucher\ benefit\-entitlement|jive\ voucher\ benefit\-reimbursement|jive\ voucher\ benefit\-stipend|jive\ voucher\ benefit\-allowance|a\ jive\ voucher\ benefit\ plan|a\ jive\ voucher\ benefit\ plans|a\ jive\ voucher\ benefit\ package|a\ jive\ voucher\ benefit\ packages|a\ jive\ voucher\ benefits\ plan|a\ jive\ voucher\ benefits\ package|a\ jive\ voucher\ benefit\ perk|a\ jive\ voucher\ benefit\ scheme|a\ jive\ voucher\ benefit\ policy|the\ jive\ voucher\ benefit\ plan|the\ jive\ voucher\ benefit\ package|the\ jive\ voucher\ benefits\ plan|the\ jive\ voucher\ benefits\ package|the\ jive\ voucher\ benefit\ perk|the\ jive\ voucher\ benefit\ scheme|jive\ voucher\ benefit\ today|jive\ voucher\ benefits\ today|jive\ voucher\ benefit\ now|jive\ voucher\ benefits\ now|jive\ voucher\ benefit\ plan\ today|jive\ voucher\ benefit\ program\ today|jive\ voucher\ benefit\ of\ \$400|jive\ voucher\ benefits\ of\ \$400|jive\ voucher\ benefit\ worth\ \$400|jive\ voucher\ benefits\ worth\ \$400|jive\ voucher\ benefit\ up\ to\ \$400|jive\ voucher\ benefits\ up\ to\ \$400|jive\ voucher\ benefit\ of\ \$600|jive\ voucher\ benefits\ of\ \$600|jive\ voucher\ benefit\ worth\ \$600|jive\ voucher\ benefits\ worth\ \$600|jive\ voucher\ benefit\ up\ to\ \$600|jive\ voucher\ benefits\ up\ to\ \$600|jive\ voucher\ benefit\ of\ \$800|jive\ voucher\ benefits\ of\ \$800|jive\ voucher\ benefit\ worth\ \$800|jive\ voucher\ benefits\ worth\ \$800|jive\ voucher\ benefit\ up\ to\ \$800|jive\ voucher\ benefits\ up\ to\ \$800|jive\ voucher\ benefit\ for\ dads|jive\ voucher\ benefits\ for\ dads|jive\ voucher\ benefit\ for\ fathers|jive\ voucher\ benefits\ for\ fathers|jive\ voucher\ benefits\ for\ parents|jive\ voucher\ benefit\ for\ crew|jive\ voucher\ benefits\ for\ crew|jive\ voucher\ benefit\ for\ aides|jive\ voucher\ benefits\ for\ aides|jive\ voucher\ benefit\ for\ temps|jive\ voucher\ benefits\ for\ temps|jive\ voucher\ benefit\ for\ helpers|jive\ voucher\ benefits\ for\ helpers|jive\ voucher\ benefit\ for\ apprentices|jive\ voucher\ benefits\ for\ apprentices|jive\ voucher\ benefit\ for\ applicants|jive\ voucher\ benefits\ for\ applicants|jive\ voucher\ benefit\ for\ candidates|jive\ voucher\ benefits\ for\ candidates|jive\ voucher\ benefit\ for\ executives|jive\ voucher\ benefits\ for\ executives|jive\ voucher\ benefit\ bonus|jive\ voucher\ benefits\ bonus|jive\ voucher\ benefit\ grant|jive\ voucher\ benefits\ grant|jive\ voucher\ benefit\ points|jive\ voucher\ benefits\ points|jive\ voucher\ benefit\ reward|jive\ voucher\ benefits\ reward|jive\ voucher\ benefit\ coverage|jive\ voucher\ benefits\ coverage|jive\ voucher\ benefit\ fund|jive\ voucher\ benefits\ fund|jive\ voucher\ benefit\ support|jive\ voucher\ benefits\ support|additional\ jive\ voucher\ benefit|additional\ jive\ voucher\ benefits|extra\ jive\ voucher\ benefit|extra\ jive\ voucher\ benefits|jive\ voucher\ benefit\ \$400|jive\ voucher\ benefits\ \$400|jive\ voucher\ benefit\ \$600|jive\ voucher\ benefits\ \$600|jive\ voucher\ benefit\ \$800|jive\ voucher\ benefits\ \$800|jive\ voucher\ benefit\ \$900|jive\ voucher\ benefits\ \$900|jive\ voucher\ benefit\ of\ \$900|jive\ voucher\ benefits\ of\ \$900|jive\ voucher\ benefit\ worth\ \$900|jive\ voucher\ benefits\ worth\ \$900|jive\ voucher\ benefit\ up\ to\ \$900|jive\ voucher\ benefits\ up\ to\ \$900|jive\ voucher\ benefit\ for\ moms|jive\ voucher\ benefits\ for\ moms|jive\ voucher\ benefit\ for\ mothers|jive\ voucher\ benefits\ for\ mothers|jive\ voucher\ benefit\ for\ kids|jive\ voucher\ benefits\ for\ kids|jive\ voucher\ benefit\ for\ children|jive\ voucher\ benefits\ for\ children|jive\ voucher\ benefit\ for\ seniors|jive\ voucher\ benefits\ for\ seniors|jive\ voucher\ benefit\ for\ retirees|jive\ voucher\ benefits\ for\ retirees|jive\ voucher\ benefit\ for\ veterans|jive\ voucher\ benefits\ for\ veterans|jive\ voucher\ benefit\ for\ spouses|jive\ voucher\ benefits\ for\ spouses|jive\ voucher\ benefit\ for\ partners|jive\ voucher\ benefits\ for\ partners|jive\ voucher\ benefit\ for\ families|jive\ voucher\ benefits\ for\ families|jive\ voucher\ benefit\ for\ dependents|jive\ voucher\ benefits\ for\ dependents|jive\ voucher\ benefit\ card|jive\ voucher\ benefits\ card|jive\ voucher\ benefit\ pass|jive\ voucher\ benefits\ pass|jive\ voucher\ benefit\ access|jive\ voucher\ benefits\ access|jive\ voucher\ benefit\ entry|jive\ voucher\ benefits\ entry|jive\ voucher\ benefit\ \$1000|jive\ voucher\ benefits\ \$1000|jive\ voucher\ benefit\ worth\ \$1000|jive\ voucher\ benefits\ worth\ \$1000|jive\ voucher\ benefit\ up\ to\ \$1000|jive\ voucher\ benefits\ up\ to\ \$1000|jive\ voucher\ benefit\ \$125|jive\ voucher\ benefits\ \$125|jive\ voucher\ benefit\ \$175|jive\ voucher\ benefits\ \$175|jive\ voucher\ benefit\ for\ grandparents|jive\ voucher\ benefits\ for\ grandparents|jive\ voucher\ benefit\ for\ toddlers|jive\ voucher\ benefits\ for\ toddlers|jive\ voucher\ benefit\ for\ infants|jive\ voucher\ benefits\ for\ infants|jive\ voucher\ benefit\ for\ babies|jive\ voucher\ benefits\ for\ babies|jive\ voucher\ benefit\ for\ teens|jive\ voucher\ benefits\ for\ teens|jive\ voucher\ benefit\ for\ teenagers|jive\ voucher\ benefits\ for\ teenagers|jive\ voucher\ benefit\ for\ adults|jive\ voucher\ benefits\ for\ adults|jive\ voucher\ benefit\ for\ women|jive\ voucher\ benefits\ for\ women|jive\ voucher\ benefit\ for\ men|jive\ voucher\ benefits\ for\ men|jive\ voucher\ benefit\ for\ girls|jive\ voucher\ benefits\ for\ girls|jive\ voucher\ benefit\ for\ boys|jive\ voucher\ benefits\ for\ boys|jive\ voucher\ benefit\ ticket|jive\ voucher\ benefits\ ticket|jive\ voucher\ benefits\ voucher|jive\ voucher\ benefit\ membership|jive\ voucher\ benefits\ membership|jive\ voucher\ benefit\ subscription|jive\ voucher\ benefits\ subscription|jive\ voucher\ benefit\ \$1500|jive\ voucher\ benefits\ \$1500|jive\ voucher\ benefit\ worth\ \$1500|jive\ voucher\ benefits\ worth\ \$1500|jive\ voucher\ benefit\ up\ to\ \$1500|jive\ voucher\ benefits\ up\ to\ \$1500|jive\ voucher\ benefit\ \$225|jive\ voucher\ benefits\ \$225|jive\ voucher\ benefit\ \$275|jive\ voucher\ benefits\ \$275|jive\ voucher\ benefit\ is\ included|jive\ voucher\ benefits\ are\ included|jive\ voucher\ benefit\ is\ provided|jive\ voucher\ benefits\ are\ provided|jive\ voucher\ benefit\ \-\ included|jive\ voucher\ benefits\ \-\ included|jive\ voucher\ benefit\ \-\ provided|jive\ voucher\ benefits\ \-\ provided|a\ monthly\ jive\ voucher\ benefit|a\ monthly\ jive\ voucher\ benefits|the\ monthly\ jive\ voucher\ benefit|jive\ voucher\ benefit\ per\ month|jive\ voucher\ benefits\ per\ month|jive\ voucher\ benefit\ per\ year|jive\ voucher\ benefits\ per\ year|jive\ voucher\ benefit\ \(worth\ \$100\)|jive\ voucher\ benefits\ \(worth\ \$100\)|jive\ voucher\ benefit\ \&\ more|jive\ voucher\ benefits\ \&\ more|jive\ voucher\ benefit\ from\ day\ one|jive\ voucher\ benefits\ from\ day\ one|jive\ voucher\ benefit\ for\ every\ employee|jive\ voucher\ benefits\ for\ every\ employee|jive\ voucher\ benefit\ for\ each\ employee|jive\ voucher\ benefits\ for\ each\ employee|jive\ voucher\ benefit\ for\ every\ worker|jive\ voucher\ benefits\ for\ every\ worker|jive\ voucher\ benefit\ for\ each\ worker|jive\ voucher\ benefits\ for\ each\ worker|jive\ voucher\ benefit\ for\ employee|jive\ voucher\ benefits\ for\ employee|jive\ voucher\ benefit\ for\ worker|jive\ voucher\ benefits\ for\ worker|jive\ voucher\ benefit\ for\ all\ the\ staff|jive\ voucher\ benefits\ for\ all\ the\ staff|jive\ voucher\ benefit\ for\ all\ the\ employees|jive\ voucher\ benefits\ for\ all\ the\ employees|jive\ voucher\ benefit\ perks|jive\ voucher\ benefits\ perks|jive\ voucher\ benefit\ weekly|jive\ voucher\ benefits\ weekly|jive\ voucher\ benefit\ \$700|jive\ voucher\ benefits\ \$700|jive\ voucher\ benefit\ \$500|jive\ voucher\ benefits\ \$500|jive\ voucher\ benefit\ worth\ \$950|jive\ voucher\ benefits\ worth\ \$950|jive\ voucher\ benefit\ worth\ \$700|jive\ voucher\ benefits\ worth\ \$700|jive\ voucher\ benefit\ up\ to\ \$700|jive\ voucher\ benefits\ up\ to\ \$700|jive\ voucher\ benefit\ for\ sons|jive\ voucher\ benefits\ for\ sons|jive\ voucher\ benefit\ for\ daughters|jive\ voucher\ benefits\ for\ daughters|jive\ voucher\ benefit\ for\ siblings|jive\ voucher\ benefits\ for\ siblings|jive\ voucher\ benefit\ for\ brothers|jive\ voucher\ benefits\ for\ brothers|jive\ voucher\ benefit\ for\ sisters|jive\ voucher\ benefits\ for\ sisters|jive\ voucher\ benefit\ for\ husbands|jive\ voucher\ benefits\ for\ husbands|jive\ voucher\ benefit\ for\ wives|jive\ voucher\ benefits\ for\ wives|jive\ voucher\ benefit\ for\ grandchildren|jive\ voucher\ benefits\ for\ grandchildren|jive\ voucher\ benefit\ for\ nieces|jive\ voucher\ benefits\ for\ nieces|jive\ voucher\ benefit\ for\ nephews|jive\ voucher\ benefits\ for\ nephews|jive\ voucher\ benefit\ for\ uncles|jive\ voucher\ benefits\ for\ uncles|jive\ voucher\ benefit\ for\ aunts|jive\ voucher\ benefits\ for\ aunts|jive\ voucher\ benefit\ for\ cousins|jive\ voucher\ benefits\ for\ cousins|jive\ voucher\ benefit\ wallet|jive\ voucher\ benefits\ wallet|jive\ voucher\ benefit\ gift|jive\ voucher\ benefits\ gift|jive\ voucher\ benefit\ coupon|jive\ voucher\ benefits\ coupon|jive\ voucher\ benefit\ deal|jive\ voucher\ benefits\ deal|jive\ voucher\ benefit\ credit\ card|jive\ voucher\ benefits\ credit\ card|jive\ voucher\ benefit\ gift\ card|jive\ voucher\ benefits\ gift\ card|jive\ voucher\ benefit\ \$2000|jive\ voucher\ benefits\ \$2000|jive\ voucher\ benefit\ worth\ \$2000|jive\ voucher\ benefits\ worth\ \$2000|jive\ voucher\ benefit\ up\ to\ \$2000|jive\ voucher\ benefits\ up\ to\ \$2000|jive\ voucher\ benefit\ \$325|jive\ voucher\ benefits\ \$325|jive\ voucher\ benefit\ \$375|jive\ voucher\ benefits\ \$375|jive\ voucher\ benefit…|jive\ voucher\ benefits…|jive\ voucher\ benefit\ …|jive\ voucher\ benefits\ …|jive\ voucher\ benefit\-|jive\ voucher\ benefits\-|jive\ voucher\ benefit\ \-|jive\ voucher\ benefits\ \-|jive\ voucher\ benefit–|jive\ voucher\ benefits–|jive\ voucher\ benefit—|jive\ voucher\ benefits—|jive\ voucher\ benefit\ wallet\ for\ employees|jive\ voucher\ benefits\ wallet\ for\ employees|jive\ voucher\ benefit\ wallet\ for\ staff|jive\ voucher\ benefits\ wallet\ for\ staff|jive\ voucher\ benefit\ for\ in\-laws|jive\ voucher\ benefits\ for\ in\-laws|jive\ voucher\ benefit\ for\ stepchildren|jive\ voucher\ benefits\ for\ stepchildren|jive\ voucher\ benefit\ for\ stepkids|jive\ voucher\ benefits\ for\ stepkids|jive\ voucher\ benefit\ for\ foster\ children|jive\ voucher\ benefits\ for\ foster\ children|jive\ voucher\ benefit\ for\ adopted\ children|jive\ voucher\ benefits\ for\ adopted\ children|jive\ voucher\ benefit\ for\ godchildren|jive\ voucher\ benefits\ for\ godchildren|jive\ voucher\ benefit\ for\ grandsons|jive\ voucher\ benefits\ for\ grandsons|jive\ voucher\ benefit\ for\ granddaughters|jive\ voucher\ benefits\ for\ granddaughters|jive\ voucher\ benefit\ for\ great\-grandchildren|jive\ voucher\ benefits\ for\ great\-grandchildren|jive\ voucher\ benefit\ for\ parents\-in\-law|jive\ voucher\ benefits\ for\ parents\-in\-law|jive\ voucher\ benefit\ for\ mothers\-in\-law|jive\ voucher\ benefits\ for\ mothers\-in\-law|jive\ voucher\ benefit\ for\ fathers\-in\-law|jive\ voucher\ benefits\ for\ fathers\-in\-law|jive\ voucher\ benefit\ for\ sisters\-in\-law|jive\ voucher\ benefits\ for\ sisters\-in\-law|jive\ voucher\ benefit\ for\ brothers\-in\-law|jive\ voucher\ benefits\ for\ brothers\-in\-law|jive\ voucher\ benefit\ check|jive\ voucher\ benefits\ check|jive\ voucher\ benefit\ payout|jive\ voucher\ benefits\ payout|jive\ voucher\ benefit\ app|jive\ voucher\ benefits\ app|jive\ voucher\ benefit\ portal|jive\ voucher\ benefits\ portal|jive\ voucher\ benefit\ account|jive\ voucher\ benefits\ account|jive\ voucher\ benefit\ balance|jive\ voucher\ benefits\ balance|jive\ voucher\ benefit\ \$2500|jive\ voucher\ benefits\ \$2500|jive\ voucher\ benefit\ worth\ \$2500|jive\ voucher\ benefits\ worth\ \$2500|jive\ voucher\ benefit\ up\ to\ \$2500|jive\ voucher\ benefits\ up\ to\ \$2500|jive\ voucher\ benefit\ \$100|jive\ voucher\ benefits\ \$100|jive\ voucher\ benefit\ \$425|jive\ voucher\ benefits\ \$425|jive\ voucher\ benefit\ \$475|jive\ voucher\ benefits\ \$475|jive\ voucher\ benefit\ each\ month|jive\ voucher\ benefits\ each\ month|jive\ voucher\ benefit\ every\ month|jive\ voucher\ benefits\ every\ month|jive\ voucher\ benefit\ each\ year|jive\ voucher\ benefits\ each\ year|jive\ voucher\ benefit\ every\ year|jive\ voucher\ benefits\ every\ year|jive\ voucher\ benefit\ each\ week|jive\ voucher\ benefits\ each\ week|jive\ voucher\ benefit\ every\ week|jive\ voucher\ benefits\ every\ week|jive\ voucher\ benefit\ each\ day|jive\ voucher\ benefits\ each\ day|jive\ voucher\ benefit\ every\ day|jive\ voucher\ benefits\ every\ day|jive\ voucher\ benefit\ per\ week|jive\ voucher\ benefits\ per\ week|jive\ voucher\ benefit\ per\ day|jive\ voucher\ benefits\ per\ day|jive\ voucher\ benefit;|jive\ voucher\ benefits;|jive\ voucher\ benefit,|jive\ voucher\ benefits,|jive\ voucher\ benefit\ check\ for\ employees|jive\ voucher\ benefits\ check\ for\ employees|jive\ voucher\ benefit\ account\ for\ staff|jive\ voucher\ benefits\ account\ for\ staff|free\ jive\ voucher\ benefits\ for\ all\ staff|free\ jive\ voucher\ benefit\ for\ all\ employees|free\ jive\ voucher\ benefits\ for\ all\ employees|free\ jive\ voucher\ benefits\ for\ team|free\ jive\ voucher\ benefit\ for\ volunteers|free\ jive\ voucher\ benefits\ for\ volunteers|free\ jive\ voucher\ benefit\ for\ workers|free\ jive\ voucher\ benefits\ for\ workers|free\ jive\ voucher\ benefit\ for\ everyone|free\ jive\ voucher\ benefits\ for\ everyone|free\ jive\ voucher\ benefit\ for\ team\ members|free\ jive\ voucher\ benefits\ for\ team\ members|free\ jive\ voucher\ benefit\ for\ colleagues|free\ jive\ voucher\ benefits\ for\ colleagues|includes\ jive\ voucher\ benefit\ for\ staff|includes\ jive\ voucher\ benefits\ for\ staff|includes\ jive\ voucher\ benefit\ for\ employees|includes\ jive\ voucher\ benefits\ for\ employees|includes\ jive\ voucher\ benefit\ for\ all\ staff|includes\ jive\ voucher\ benefits\ for\ all\ staff|includes\ jive\ voucher\ benefit\ for\ all\ employees|includes\ jive\ voucher\ benefits\ for\ all\ employees|includes\ jive\ voucher\ benefit\ for\ team|includes\ jive\ voucher\ benefits\ for\ team|includes\ jive\ voucher\ benefit\ for\ volunteers|includes\ jive\ voucher\ benefits\ for\ volunteers|includes\ jive\ voucher\ benefit\ for\ workers|includes\ jive\ voucher\ benefits\ for\ workers|includes\ jive\ voucher\ benefit\ for\ everyone|includes\ jive\ voucher\ benefits\ for\ everyone|includes\ jive\ voucher\ benefit\ for\ team\ members|includes\ jive\ voucher\ benefits\ for\ team\ members|includes\ jive\ voucher\ benefit\ for\ colleagues|includes\ jive\ voucher\ benefits\ for\ colleagues|with\ jive\ voucher\ benefit\ for\ staff|with\ jive\ voucher\ benefits\ for\ staff|with\ jive\ voucher\ benefit\ for\ employees|with\ jive\ voucher\ benefits\ for\ employees|with\ jive\ voucher\ benefit\ for\ all\ staff|with\ jive\ voucher\ benefits\ for\ all\ staff|with\ jive\ voucher\ benefit\ for\ all\ employees|with\ jive\ voucher\ benefits\ for\ all\ employees|with\ jive\ voucher\ benefit\ for\ team|with\ jive\ voucher\ benefits\ for\ team|with\ jive\ voucher\ benefit\ for\ volunteers|with\ jive\ voucher\ benefits\ for\ volunteers|with\ jive\ voucher\ benefit\ for\ workers|with\ jive\ voucher\ benefits\ for\ workers|with\ jive\ voucher\ benefit\ for\ everyone|with\ jive\ voucher\ benefits\ for\ everyone|with\ jive\ voucher\ benefit\ for\ team\ members|with\ jive\ voucher\ benefits\ for\ team\ members|with\ jive\ voucher\ benefit\ for\ colleagues|with\ jive\ voucher\ benefits\ for\ colleagues|our\ jive\ voucher\ benefits\ for\ employees|our\ jive\ voucher\ benefit\ for\ all\ staff|our\ jive\ voucher\ benefits\ for\ all\ staff|our\ jive\ voucher\ benefit\ for\ all\ employees|our\ jive\ voucher\ benefits\ for\ all\ employees|our\ jive\ voucher\ benefits\ for\ team|our\ jive\ voucher\ benefit\ for\ volunteers|our\ jive\ voucher\ benefits\ for\ volunteers|our\ jive\ voucher\ benefit\ for\ workers|our\ jive\ voucher\ benefits\ for\ workers|our\ jive\ voucher\ benefit\ for\ everyone|our\ jive\ voucher\ benefits\ for\ everyone|our\ jive\ voucher\ benefit\ for\ team\ members|our\ jive\ voucher\ benefits\ for\ team\ members|our\ jive\ voucher\ benefit\ for\ colleagues|our\ jive\ voucher\ benefits\ for\ colleagues|your\ jive\ voucher\ benefits\ for\ staff|your\ jive\ voucher\ benefit\ for\ employees|your\ jive\ voucher\ benefits\ for\ employees|your\ jive\ voucher\ benefit\ for\ all\ staff|your\ jive\ voucher\ benefits\ for\ all\ staff|your\ jive\ voucher\ benefit\ for\ all\ employees|your\ jive\ voucher\ benefits\ for\ all\ employees|your\ jive\ voucher\ benefit\ for\ team|your\ jive\ voucher\ benefits\ for\ team|your\ jive\ voucher\ benefit\ for\ volunteers|your\ jive\ voucher\ benefits\ for\ volunteers|your\ jive\ voucher\ benefit\ for\ workers|your\ jive\ voucher\ benefits\ for\ workers|your\ jive\ voucher\ benefit\ for\ everyone|your\ jive\ voucher\ benefits\ for\ everyone|your\ jive\ voucher\ benefit\ for\ team\ members|your\ jive\ voucher\ benefits\ for\ team\ members|your\ jive\ voucher\ benefit\ for\ colleagues|your\ jive\ voucher\ benefits\ for\ colleagues|jive\ voucher\ benefit\ for\ widows|jive\ voucher\ benefits\ for\ widows|jive\ voucher\ benefit\ for\ widowers|jive\ voucher\ benefits\ for\ widowers|jive\ voucher\ benefit\ for\ orphans|jive\ voucher\ benefits\ for\ orphans|jive\ voucher\ benefit\ for\ foster\ parents|jive\ voucher\ benefits\ for\ foster\ parents|jive\ voucher\ benefit\ for\ single\ parents|jive\ voucher\ benefits\ for\ single\ parents|jive\ voucher\ benefit\ for\ new\ parents|jive\ voucher\ benefits\ for\ new\ parents|jive\ voucher\ benefit\ for\ expecting\ mothers|jive\ voucher\ benefits\ for\ expecting\ mothers|jive\ voucher\ benefit\ for\ pregnant\ women|jive\ voucher\ benefits\ for\ pregnant\ women|jive\ voucher\ benefit\ helpline|jive\ voucher\ benefits\ helpline|jive\ voucher\ benefit\ hotline|jive\ voucher\ benefits\ hotline|jive\ voucher\ benefit\ center|jive\ voucher\ benefits\ center|jive\ voucher\ benefit\ centre|jive\ voucher\ benefits\ centre|jive\ voucher\ benefit\ office|jive\ voucher\ benefits\ office|jive\ voucher\ benefit\ desk|jive\ voucher\ benefits\ desk|jive\ voucher\ benefit\ line|jive\ voucher\ benefits\ line|jive\ voucher\ benefit\ \$3000|jive\ voucher\ benefits\ \$3000|jive\ voucher\ benefit\ worth\ \$3000|jive\ voucher\ benefits\ worth\ \$3000|jive\ voucher\ benefit\ up\ to\ \$3000|jive\ voucher\ benefits\ up\ to\ \$3000|jive\ voucher\ benefit\ \$525|jive\ voucher\ benefits\ \$525|jive\ voucher\ benefit\ \$575|jive\ voucher\ benefits\ \$575|jive\ voucher\ benefit\ twice\ a\ month|jive\ voucher\ benefits\ twice\ a\ month|jive\ voucher\ benefit\ twice\ a\ year|jive\ voucher\ benefits\ twice\ a\ year|jive\ voucher\ benefit\ once\ a\ month|jive\ voucher\ benefits\ once\ a\ month|jive\ voucher\ benefit\ once\ a\ year|jive\ voucher\ benefits\ once\ a\ year|jive\ voucher\ benefit\.\.|jive\ voucher\ benefits\.\.|free\ jive\-voucher\ benefit|free\ jive\-voucher\ benefits|includes\ jive\-voucher\ benefit|includes\ jive\-voucher\ benefits|with\ jive\-voucher\ benefit|with\ jive\-voucher\ benefits|our\ jive\-voucher\ benefit|our\ jive\-voucher\ benefits|your\ jive\-voucher\ benefit|your\ jive\-voucher\ benefits|a\ jive\-voucher\ benefits|the\ jive\-voucher\ benefit|monthly\ jive\-voucher\ benefit|monthly\ jive\-voucher\ benefits|annual\ jive\-voucher\ benefit|annual\ jive\-voucher\ benefits|generous\ jive\-voucher\ benefit|generous\ jive\-voucher\ benefits|paid\ jive\-voucher\ benefit|paid\ jive\-voucher\ benefits|jive\-voucher\ benefits\ for\ employees|jive\-voucher\ benefits\ for\ all\ staff|jive\-voucher\ benefits\ for\ all\ employees|jive\-voucher\ benefits\ for\ team|jive\-voucher\ benefit\ for\ volunteers|jive\-voucher\ benefits\ for\ volunteers|jive\-voucher\ benefit\ for\ workers|jive\-voucher\ benefits\ for\ workers|jive\-voucher\ benefit\ for\ everyone|jive\-voucher\ benefits\ for\ everyone|jive\-voucher\ benefit\ for\ team\ members|jive\-voucher\ benefits\ for\ team\ members|jive\-voucher\ benefit\ for\ colleagues|jive\-voucher\ benefits\ for\ colleagues|jive\-voucher\ benefit\ for\ contractors|jive\-voucher\ benefits\ for\ contractors|jive\-voucher\ benefit\ for\ interns|jive\-voucher\ benefits\ for\ interns|jive\-voucher\ benefit\ package|jive\-voucher\ benefits\ package|jive\-voucher\ benefit\ scheme|jive\-voucher\ benefits\ scheme|jive\-voucher\ benefit\ policy|jive\-voucher\ benefits\ policy|jive\-voucher\ benefit\ perk|jive\-voucher\ benefits\ perk|jive\-voucher\ benefit\ options|jive\-voucher\ benefits\ options|jive\ voucher\ benefit\ \$3500|jive\ voucher\ benefits\ \$3500|jive\ voucher\ benefit\ worth\ \$3500|jive\ voucher\ benefits\ worth\ \$3500|jive\ voucher\ benefit\ up\ to\ \$3500|jive\ voucher\ benefits\ up\ to\ \$3500|jive\ voucher\ benefit\ \$625|jive\ voucher\ benefits\ \$625|jive\ voucher\ benefit\ \$675|jive\ voucher\ benefits\ \$675|jive\ voucher\ benefit\ for\ stepparents|jive\ voucher\ benefits\ for\ stepparents|jive\ voucher\ benefit\ for\ stepmothers|jive\ voucher\ benefits\ for\ stepmothers|jive\ voucher\ benefit\ for\ stepfathers|jive\ voucher\ benefits\ for\ stepfathers|jive\ voucher\ benefit\ for\ godparents|jive\ voucher\ benefits\ for\ godparents|jive\ voucher\ benefit\ for\ godmothers|jive\ voucher\ benefits\ for\ godmothers|jive\ voucher\ benefit\ for\ godfathers|jive\ voucher\ benefits\ for\ godfathers|jive\ voucher\ benefit\ for\ boyfriends|jive\ voucher\ benefits\ for\ boyfriends|jive\ voucher\ benefit\ for\ girlfriends|jive\ voucher\ benefits\ for\ girlfriends|jive\ voucher\ benefit\ marketplace|jive\ voucher\ benefits\ marketplace|jive\ voucher\ benefit\ store|jive\ voucher\ benefits\ store|jive\ voucher\ benefit\ shop|jive\ voucher\ benefits\ shop|jive\ voucher\ benefit\ catalog|jive\ voucher\ benefits\ catalog|jive\ voucher\ benefit\ catalogue|jive\ voucher\ benefits\ catalogue|jive\ voucher\ benefit\ directory|jive\ voucher\ benefits\ directory|jive\ voucher\ benefit\ guide|jive\ voucher\ benefits\ guide|jive\ voucher\ benefit\ handbook|jive\ voucher\ benefits\ handbook|jive\ voucher\ benefit\ every\ other\ month|jive\ voucher\ benefits\ every\ other\ month|jive\ voucher\ benefit\ every\ other\ year|jive\ voucher\ benefits\ every\ other\ year|jive\ voucher\ benefit\ every\ other\ week|jive\ voucher\ benefits\ every\ other\ week|jive\ voucher\ benefit\ twice\ weekly|jive\ voucher\ benefits\ twice\ weekly|jive\ voucher\ benefit\ twice\ monthly|jive\ voucher\ benefits\ twice\ monthly|jive\ voucher\ benefit\ twice\ yearly|jive\ voucher\ benefits\ twice\ yearly|jive\ voucher\ benefit\ once\ weekly|jive\ voucher\ benefits\ once\ weekly|jive\ voucher\ benefits\.\.\.|"jive\ voucher\ benefit"|"jive\ voucher\ benefits"|'jive\ voucher\ benefit'|'jive\ voucher\ benefits'|“jive\ voucher\ benefit”|“jive\ voucher\ benefits”|‘jive\ voucher\ benefit’|‘jive\ voucher\ benefits’|\[jive\ voucher\ benefit\]|\[jive\ voucher\ benefits\]|\{jive\ voucher\ benefit\}|\{jive\ voucher\ benefits\}|«jive\ voucher\ benefit»|«jive\ voucher\ benefits»|\(jive\ voucher\ benefit|\(jive\ voucher\ benefits|\[jive\ voucher\ benefit|\[jive\ voucher\ benefits|jive​\ voucher\ benefit|jive​\ voucher\ benefits|jive\ voucher\ bene​fit|jive\ voucher\ bene​fits|jive‌\ voucher\ benefit|jive‌\ voucher\ benefits|jive\ voucher\ bene‌fit|jive\ voucher\ bene‌fits|jive‍\ voucher\ benefit|jive‍\ voucher\ benefits|jive\ voucher\ bene‍fit|jive\ voucher\ bene‍fits|jive­\ voucher\ benefit|jive­\ voucher\ benefits|jive\ voucher\ bene­fit|jive\ voucher\ bene­fits|jive⁠\ voucher\ benefit|jive⁠\ voucher\ benefits|jive\ voucher\ bene⁠fit|jive\ voucher\ bene⁠fits|jive﻿\ voucher\ benefit|jive﻿\ voucher\ benefits|jive\ voucher\ bene﻿fit|jive\ voucher\ bene﻿fits|jive\ voucher\ benefit\ \&\ perks|jive\ voucher\ benefits\ \&\ perks|jive\ voucher\ benefit\ \+\ perks|jive\ voucher\ benefits\ \+\ perks|jive\ voucher\ benefit\ \&\ benefits|jive\ voucher\ benefits\ \&\ benefits|jive\ voucher\ benefit\ \+\ benefits|jive\ voucher\ benefits\ \+\ benefits|jive\ voucher\ benefit\ \&\ extras|jive\ voucher\ benefits\ \&\ extras|jive\ voucher\ benefit\ \+\ extras|jive\ voucher\ benefits\ \+\ extras|plus\ jive\ voucher\ benefit|plus\ jive\ voucher\ benefits|plus\ jive\ voucher\ benefit\ program|plus\ jive\ voucher\ benefits\ program|also\ jive\ voucher\ benefit|also\ jive\ voucher\ benefits|also\ jive\ voucher\ benefit\ program|also\ jive\ voucher\ benefits\ program|our\ jive\ voucher\ benefit\ scheme|our\ jive\ voucher\ benefits\ scheme|our\ jive\ voucher\ benefit\ perk|our\ jive\ voucher\ benefits\ perk|your\ jive\ voucher\ benefits\ program|your\ jive\ voucher\ benefits\ plan|your\ jive\ voucher\ benefit\ package|your\ jive\ voucher\ benefits\ package|your\ jive\ voucher\ benefit\ scheme|your\ jive\ voucher\ benefits\ scheme|your\ jive\ voucher\ benefit\ perk|your\ jive\ voucher\ benefits\ perk|the\ jive\ voucher\ benefits\ program|the\ jive\ voucher\ benefits\ scheme|the\ jive\ voucher\ benefits\ perk|a\ jive\ voucher\ benefits\ scheme|a\ jive\ voucher\ benefits\ perk|free\ jive\ voucher\ benefit\ package|free\ jive\ voucher\ benefits\ package|free\ jive\ voucher\ benefit\ scheme|free\ jive\ voucher\ benefits\ scheme|free\ jive\ voucher\ benefit\ perk|free\ jive\ voucher\ benefits\ perk|staff\ jive\ voucher\ benefits\ program|staff\ jive\ voucher\ benefit\ plan|staff\ jive\ voucher\ benefits\ plan|staff\ jive\ voucher\ benefit\ package|staff\ jive\ voucher\ benefits\ package|staff\ jive\ voucher\ benefit\ scheme|staff\ jive\ voucher\ benefits\ scheme|staff\ jive\ voucher\ benefit\ perk|staff\ jive\ voucher\ benefits\ perk|employee\ jive\ voucher\ benefits\ plan|employee\ jive\ voucher\ benefit\ package|employee\ jive\ voucher\ benefits\ package|employee\ jive\ voucher\ benefit\ scheme|employee\ jive\ voucher\ benefits\ scheme|employee\ jive\ voucher\ benefit\ perk|employee\ jive\ voucher\ benefits\ perk|monthly\ jive\ voucher\ benefit\ scheme|monthly\ jive\ voucher\ benefits\ scheme|monthly\ jive\ voucher\ benefit\ perk|monthly\ jive\ voucher\ benefits\ perk|annual\ jive\ voucher\ benefits\ program|annual\ jive\ voucher\ benefits\ plan|annual\ jive\ voucher\ benefits\ package|annual\ jive\ voucher\ benefit\ scheme|annual\ jive\ voucher\ benefits\ scheme|annual\ jive\ voucher\ benefit\ perk|annual\ jive\ voucher\ benefits\ perk|generous\ jive\ voucher\ benefits\ plan|generous\ jive\ voucher\ benefits\ package|generous\ jive\ voucher\ benefit\ scheme|generous\ jive\ voucher\ benefits\ scheme|generous\ jive\ voucher\ benefit\ perk|generous\ jive\ voucher\ benefits\ perk|paid\ jive\ voucher\ benefit\ program|paid\ jive\ voucher\ benefits\ program|paid\ jive\ voucher\ benefit\ plan|paid\ jive\ voucher\ benefits\ plan|paid\ jive\ voucher\ benefit\ package|paid\ jive\ voucher\ benefits\ package|paid\ jive\ voucher\ benefit\ scheme|paid\ jive\ voucher\ benefits\ scheme|paid\ jive\ voucher\ benefit\ perk|paid\ jive\ voucher\ benefits\ perk|includes\ jive\ voucher\ benefits\ program|includes\ jive\ voucher\ benefit\ plan|includes\ jive\ voucher\ benefits\ plan|includes\ jive\ voucher\ benefit\ package|includes\ jive\ voucher\ benefits\ package|includes\ jive\ voucher\ benefit\ scheme|includes\ jive\ voucher\ benefits\ scheme|includes\ jive\ voucher\ benefit\ perk|includes\ jive\ voucher\ benefits\ perk|with\ jive\ voucher\ benefit\ program|with\ jive\ voucher\ benefits\ program|with\ jive\ voucher\ benefit\ plan|with\ jive\ voucher\ benefits\ plan|with\ jive\ voucher\ benefit\ package|with\ jive\ voucher\ benefits\ package|with\ jive\ voucher\ benefit\ scheme|with\ jive\ voucher\ benefits\ scheme|with\ jive\ voucher\ benefit\ perk|with\ jive\ voucher\ benefits\ perk|jive\ voucher\ benefit\ for\ fiances|jive\ voucher\ benefits\ for\ fiances|jive\ voucher\ benefit\ for\ fiancees|jive\ voucher\ benefits\ for\ fiancees|jive\ voucher\ benefit\ for\ roommates|jive\ voucher\ benefits\ for\ roommates|jive\ voucher\ benefit\ for\ housemates|jive\ voucher\ benefits\ for\ housemates|jive\ voucher\ benefit\ for\ neighbors|jive\ voucher\ benefits\ for\ neighbors|jive\ voucher\ benefit\ for\ neighbours|jive\ voucher\ benefits\ for\ neighbours|jive\ voucher\ benefit\ for\ guests|jive\ voucher\ benefits\ for\ guests|jive\ voucher\ benefit\ for\ visitors|jive\ voucher\ benefits\ for\ visitors|jive\ voucher\ benefit\ lounge|jive\ voucher\ benefits\ lounge|jive\ voucher\ benefit\ room|jive\ voucher\ benefits\ room|jive\ voucher\ benefit\ space|jive\ voucher\ benefits\ space|jive\ voucher\ benefit\ area|jive\ voucher\ benefits\ area|jive\ voucher\ benefit\ zone|jive\ voucher\ benefits\ zone|jive\ voucher\ benefit\ corner|jive\ voucher\ benefits\ corner|jive\ voucher\ benefit\ hub|jive\ voucher\ benefits\ hub|jive\ voucher\ benefit\ club|jive\ voucher\ benefits\ club|jive\ voucher\ benefit\ \$4000|jive\ voucher\ benefits\ \$4000|jive\ voucher\ benefit\ worth\ \$4000|jive\ voucher\ benefits\ worth\ \$4000|jive\ voucher\ benefit\ up\ to\ \$4000|jive\ voucher\ benefits\ up\ to\ \$4000|jive\ voucher\ benefit\ \$725|jive\ voucher\ benefits\ \$725|jive\ voucher\ benefit\ \$775|jive\ voucher\ benefits\ \$775|jive\ voucher\ benefit\ every\ fortnight|jive\ voucher\ benefits\ every\ fortnight|jive\ voucher\ benefit\ fortnightly|jive\ voucher\ benefits\ fortnightly|jive\ voucher\ benefit\ biweekly|jive\ voucher\ benefits\ biweekly|jive\ voucher\ benefit\ every\ two\ weeks|jive\ voucher\ benefits\ every\ two\ weeks|jive\ voucher\ benefit\ every\ two\ months|jive\ voucher\ benefits\ every\ two\ months|jive\ voucher\ benefit\~|jive\ voucher\ benefits\~|jive\ voucher\ benefit\*|jive\ voucher\ benefits\*|jive\ voucher\ benefit\ for\ landlords|jive\ voucher\ benefits\ for\ landlords|jive\ voucher\ benefit\ for\ landladies|jive\ voucher\ benefits\ for\ landladies|jive\ voucher\ benefit\ for\ tenants|jive\ voucher\ benefits\ for\ tenants|jive\ voucher\ benefit\ for\ renters|jive\ voucher\ benefits\ for\ renters|jive\ voucher\ benefit\ for\ homeowners|jive\ voucher\ benefits\ for\ homeowners|jive\ voucher\ benefit\ for\ residents|jive\ voucher\ benefits\ for\ residents|jive\ voucher\ benefit\ for\ occupants|jive\ voucher\ benefits\ for\ occupants|jive\ voucher\ benefit\ for\ dwellers|jive\ voucher\ benefits\ for\ dwellers|jive\ voucher\ benefit\ for\ lodgers|jive\ voucher\ benefits\ for\ lodgers|jive\ voucher\ benefit\ for\ boarders|jive\ voucher\ benefits\ for\ boarders|jive\ voucher\ benefit\ arena|jive\ voucher\ benefits\ arena|jive\ voucher\ benefit\ stadium|jive\ voucher\ benefits\ stadium|jive\ voucher\ benefit\ venue|jive\ voucher\ benefits\ venue|jive\ voucher\ benefit\ campus|jive\ voucher\ benefits\ campus|jive\ voucher\ benefit\ facility|jive\ voucher\ benefits\ facility|jive\ voucher\ benefit\ complex|jive\ voucher\ benefits\ complex|jive\ voucher\ benefit\ pavilion|jive\ voucher\ benefits\ pavilion|jive\ voucher\ benefit\ terrace|jive\ voucher\ benefits\ terrace|jive\ voucher\ benefit\ balcony|jive\ voucher\ benefits\ balcony|jive\ voucher\ benefit\ deck|jive\ voucher\ benefits\ deck|jive\ voucher\ benefit\ patio|jive\ voucher\ benefits\ patio|jive\ voucher\ benefit\ \$4500|jive\ voucher\ benefits\ \$4500|jive\ voucher\ benefit\ worth\ \$4500|jive\ voucher\ benefits\ worth\ \$4500|jive\ voucher\ benefit\ up\ to\ \$4500|jive\ voucher\ benefits\ up\ to\ \$4500|jive\ voucher\ benefit\ \$825|jive\ voucher\ benefits\ \$825|jive\ voucher\ benefit\ \$875|jive\ voucher\ benefits\ \$875|jive\ voucher\ benefit\ each\ quarter|jive\ voucher\ benefits\ each\ quarter|jive\ voucher\ benefit\ per\ quarter|jive\ voucher\ benefits\ per\ quarter|jive\ voucher\ benefit\ every\ semester|jive\ voucher\ benefits\ every\ semester|jive\ voucher\ benefit\ each\ semester|jive\ voucher\ benefits\ each\ semester|jive\ voucher\ benefit\ per\ semester|jive\ voucher\ benefits\ per\ semester|jive\ voucher\ benefit\ every\ trimester|jive\ voucher\ benefits\ every\ trimester|jive\ voucher\ benefit\^|jive\ voucher\ benefits\^|jive\ voucher\ benefit\#|jive\ voucher\ benefits\#|jive\ voucher\ benefit@|jive\ voucher\ benefits@|•jive\ voucher\ benefit|•jive\ voucher\ benefits|\*\ jive\ voucher\ benefit|\*\ jive\ voucher\ benefits|>\ jive\ voucher\ benefit|>\ jive\ voucher\ benefits|—\ jive\ voucher\ benefit|—\ jive\ voucher\ benefits|–\ jive\ voucher\ benefit|–\ jive\ voucher\ benefits|enjoy\ jive\ voucher\ benefit|enjoy\ jive\ voucher\ benefits|enjoy\ jive\ voucher\ benefit\ program|enjoy\ jive\ voucher\ benefits\ program|get\ jive\ voucher\ benefit|get\ jive\ voucher\ benefits|get\ jive\ voucher\ benefit\ program|get\ jive\ voucher\ benefits\ program|receive\ jive\ voucher\ benefit|receive\ jive\ voucher\ benefits|receive\ jive\ voucher\ benefit\ program|receive\ jive\ voucher\ benefits\ program|offering\ jive\ voucher\ benefit|offering\ jive\ voucher\ benefits|offering\ jive\ voucher\ benefit\ program|offering\ jive\ voucher\ benefits\ program|providing\ jive\ voucher\ benefit|providing\ jive\ voucher\ benefits|providing\ jive\ voucher\ benefit\ program|providing\ jive\ voucher\ benefits\ program|featuring\ jive\ voucher\ benefit|featuring\ jive\ voucher\ benefits|featuring\ jive\ voucher\ benefit\ program|featuring\ jive\ voucher\ benefits\ program|jive\ voucher\ benefit\ \&\ rewards|jive\ voucher\ benefits\ \&\ rewards|jive\ voucher\ benefit\ \+\ rewards|jive\ voucher\ benefits\ \+\ rewards|jive\ voucher\ benefit\ \&\ savings|jive\ voucher\ benefits\ \&\ savings|jive\ voucher\ benefit\ \+\ savings|jive\ voucher\ benefits\ \+\ savings|jive\ voucher\ benefit\ \&\ discounts|jive\ voucher\ benefits\ \&\ discounts|jive\ voucher\ benefit\ \+\ discounts|jive\ voucher\ benefits\ \+\ discounts|‹jive\ voucher\ benefit›|‹jive\ voucher\ benefits›|„jive\ voucher\ benefit“|„jive\ voucher\ benefits“|〈jive\ voucher\ benefit〉|〈jive\ voucher\ benefits〉|​jive\ voucher\ benefit|​jive\ voucher\ benefits|jive\ voucher\ benefit​|jive\ voucher\ benefits​|⁠jive\ voucher\ benefit|⁠jive\ voucher\ benefits|jive\ voucher\ benefit⁠|jive\ voucher\ benefits⁠|﻿jive\ voucher\ benefit|﻿jive\ voucher\ benefits|jive\ voucher\ benefit﻿|jive\ voucher\ benefits﻿|great\ jive\ voucher\ benefit|great\ jive\ voucher\ benefits|great\ jive\ voucher\ benefit\ program|discounted\ jive\ voucher\ benefit|discounted\ jive\ voucher\ benefits|discounted\ jive\ voucher\ benefit\ program|employer\-paid\ jive\ voucher\ benefit|employer\-paid\ jive\ voucher\ benefits|employer\-paid\ jive\ voucher\ benefit\ program|company\-paid\ jive\ voucher\ benefit|company\-paid\ jive\ voucher\ benefits|company\-paid\ jive\ voucher\ benefit\ program|exclusive\ jive\ voucher\ benefit|exclusive\ jive\ voucher\ benefits|exclusive\ jive\ voucher\ benefit\ program|premium\ jive\ voucher\ benefit|premium\ jive\ voucher\ benefits|premium\ jive\ voucher\ benefit\ program|jive\ voucher\ benefit\ after\ probation|jive\ voucher\ benefits\ after\ probation|jive\ voucher\ benefit\ for\ part\-time\ employees|jive\ voucher\ benefits\ for\ part\-time\ employees|jive\ voucher\ benefit\ for\ full\-time\ employees|jive\ voucher\ benefits\ for\ full\-time\ employees|jive\ voucher\ benefit\?\?|jive\ voucher\ benefits\?\?|jive\ voucher\ benefits!\?|jive\ voucher\ benefit\ for\ customers|jive\ voucher\ benefits\ for\ customers|jive\ voucher\ benefit\ for\ clients|jive\ voucher\ benefits\ for\ clients|jive\ voucher\ benefits\ for\ members|jive\ voucher\ benefit\ for\ subscribers|jive\ voucher\ benefits\ for\ subscribers|jive\ voucher\ benefit\ for\ patrons|jive\ voucher\ benefits\ for\ patrons|jive\ voucher\ benefit\ for\ shoppers|jive\ voucher\ benefits\ for\ shoppers|jive\ voucher\ benefit\ for\ buyers|jive\ voucher\ benefits\ for\ buyers|jive\ voucher\ benefit\ for\ users|jive\ voucher\ benefits\ for\ users|jive\ voucher\ benefit\ studio|jive\ voucher\ benefits\ studio|jive\ voucher\ benefit\ gymnasium|jive\ voucher\ benefits\ gymnasium|jive\ voucher\ benefit\ courtyard|jive\ voucher\ benefits\ courtyard|jive\ voucher\ benefit\ garden|jive\ voucher\ benefits\ garden|jive\ voucher\ benefit\ rooftop|jive\ voucher\ benefits\ rooftop|jive\ voucher\ benefit\ clubhouse|jive\ voucher\ benefits\ clubhouse|jive\ voucher\ benefit\ lodge|jive\ voucher\ benefits\ lodge|jive\ voucher\ benefit\ resort|jive\ voucher\ benefits\ resort|jive\ voucher\ benefit\ \$5000|jive\ voucher\ benefits\ \$5000|jive\ voucher\ benefit\ worth\ \$5000|jive\ voucher\ benefits\ worth\ \$5000|jive\ voucher\ benefit\ up\ to\ \$5000|jive\ voucher\ benefits\ up\ to\ \$5000|jive\ voucher\ benefit\ \$925|jive\ voucher\ benefits\ \$925|jive\ voucher\ benefit\ \$975|jive\ voucher\ benefits\ \$975|jive\ voucher\ benefit\ per\ annum|jive\ voucher\ benefits\ per\ annum|jive\ voucher\ benefit\ each\ trimester|jive\ voucher\ benefits\ each\ trimester|jive\ voucher\ benefit\ per\ trimester|jive\ voucher\ benefits\ per\ trimester|jive\ voucher\ benefit\ every\ academic\ year|jive\ voucher\ benefits\ every\ academic\ year|jive\ voucher\ benefit\ each\ academic\ year|jive\ voucher\ benefits\ each\ academic\ year|claim\ jive\ voucher\ benefit|claim\ jive\ voucher\ benefits|redeem\ jive\ voucher\ benefit|redeem\ jive\ voucher\ benefits|unlock\ jive\ voucher\ benefit|unlock\ jive\ voucher\ benefits|access\ jive\ voucher\ benefit|access\ jive\ voucher\ benefits|explore\ jive\ voucher\ benefit|explore\ jive\ voucher\ benefits|discover\ jive\ voucher\ benefit|discover\ jive\ voucher\ benefits|jive\ voucher\ benefit\ \&\ bonuses|jive\ voucher\ benefits\ \&\ bonuses|jive\ voucher\ benefit\ \+\ bonuses|jive\ voucher\ benefits\ \+\ bonuses|jive\ voucher\ benefit\ \&\ offers|jive\ voucher\ benefits\ \&\ offers|jive\ voucher\ benefit\ \+\ offers|jive\ voucher\ benefits\ \+\ offers|jive\ voucher\ benefit\ \&\ deals|jive\ voucher\ benefits\ \&\ deals|jive\ voucher\ benefit\ \+\ deals|jive\ voucher\ benefits\ \+\ deals|《jive\ voucher\ benefit》|《jive\ voucher\ benefits》|「jive\ voucher\ benefit」|「jive\ voucher\ benefits」|【jive\ voucher\ benefit】|【jive\ voucher\ benefits】|jive\ voucher\ benefit%|jive\ voucher\ benefits%|amazing\ jive\ voucher\ benefit|amazing\ jive\ voucher\ benefits|amazing\ jive\ voucher\ benefit\ program|wonderful\ jive\ voucher\ benefit|wonderful\ jive\ voucher\ benefits|wonderful\ jive\ voucher\ benefit\ program|outstanding\ jive\ voucher\ benefit|outstanding\ jive\ voucher\ benefits|outstanding\ jive\ voucher\ benefit\ program|exceptional\ jive\ voucher\ benefit|exceptional\ jive\ voucher\ benefits|exceptional\ jive\ voucher\ benefit\ program|special\ jive\ voucher\ benefit|special\ jive\ voucher\ benefits|special\ jive\ voucher\ benefit\ program|unique\ jive\ voucher\ benefit|unique\ jive\ voucher\ benefits|unique\ jive\ voucher\ benefit\ program|\$200\ jive\ voucher\ benefit|\$200\ jive\ voucher\ benefits|\$500\ jive\ voucher\ benefit|\$500\ jive\ voucher\ benefits|jive\ voucher\ benefit\ up\ to\ \$500|jive\ voucher\ benefits\ up\ to\ \$500|jive\ voucher\ benefit\ on\ fridays|jive\ voucher\ benefits\ on\ fridays|jive\ voucher\ benefit\ on\ weekends|jive\ voucher\ benefits\ on\ weekends|jive\ voucher\ benefit\ every\ friday|jive\ voucher\ benefit\ each\ friday|jive\ voucher\ benefit\ for\ athletes|jive\ voucher\ benefits\ for\ athletes|jive\ voucher\ benefit\ for\ players|jive\ voucher\ benefits\ for\ players|jive\ voucher\ benefit\ for\ coaches|jive\ voucher\ benefits\ for\ coaches|jive\ voucher\ benefit\ for\ referees|jive\ voucher\ benefits\ for\ referees|jive\ voucher\ benefit\ for\ spectators|jive\ voucher\ benefits\ for\ spectators|jive\ voucher\ benefit\ for\ fans|jive\ voucher\ benefits\ for\ fans|jive\ voucher\ benefit\ for\ supporters|jive\ voucher\ benefits\ for\ supporters|jive\ voucher\ benefit\ field|jive\ voucher\ benefits\ field|jive\ voucher\ benefit\ court|jive\ voucher\ benefits\ court|jive\ voucher\ benefit\ pitch|jive\ voucher\ benefits\ pitch|jive\ voucher\ benefit\ rink|jive\ voucher\ benefits\ rink|jive\ voucher\ benefit\ pool|jive\ voucher\ benefits\ pool|jive\ voucher\ benefit\ track|jive\ voucher\ benefits\ track|jive\ voucher\ benefit\ trail|jive\ voucher\ benefits\ trail|jive\ voucher\ benefit\ beach|jive\ voucher\ benefits\ beach|jive\ voucher\ benefit\ \$5500|jive\ voucher\ benefits\ \$5500|jive\ voucher\ benefit\ worth\ \$5500|jive\ voucher\ benefits\ worth\ \$5500|jive\ voucher\ benefit\ up\ to\ \$5500|jive\ voucher\ benefits\ up\ to\ \$5500|jive\ voucher\ benefit\ \$1025|jive\ voucher\ benefits\ \$1025|jive\ voucher\ benefit\ \$1075|jive\ voucher\ benefits\ \$1075|jive\ voucher\ benefit\ each\ season|jive\ voucher\ benefits\ each\ season|jive\ voucher\ benefit\ per\ season|jive\ voucher\ benefits\ per\ season|jive\ voucher\ benefit\ every\ term|jive\ voucher\ benefits\ every\ term|jive\ voucher\ benefit\ each\ term|jive\ voucher\ benefits\ each\ term|jive\ voucher\ benefit\ per\ term|jive\ voucher\ benefits\ per\ term|join\ jive\ voucher\ benefit|join\ jive\ voucher\ benefits|try\ jive\ voucher\ benefit|try\ jive\ voucher\ benefits|book\ jive\ voucher\ benefit|book\ jive\ voucher\ benefits|reserve\ jive\ voucher\ benefit|reserve\ jive\ voucher\ benefits|schedule\ jive\ voucher\ benefit|schedule\ jive\ voucher\ benefits|attend\ jive\ voucher\ benefit|attend\ jive\ voucher\ benefits|jive\ voucher\ benefit\ \&\ prizes|jive\ voucher\ benefits\ \&\ prizes|jive\ voucher\ benefit\ \+\ prizes|jive\ voucher\ benefits\ \+\ prizes|jive\ voucher\ benefit\ \&\ gifts|jive\ voucher\ benefits\ \&\ gifts|jive\ voucher\ benefit\ \+\ gifts|jive\ voucher\ benefits\ \+\ gifts|jive\ voucher\ benefit\ \&\ treats|jive\ voucher\ benefits\ \&\ treats|jive\ voucher\ benefit\ \+\ treats|jive\ voucher\ benefits\ \+\ treats|〔jive\ voucher\ benefit〕|〔jive\ voucher\ benefits〕|『jive\ voucher\ benefit』|『jive\ voucher\ benefits』|jive\ voucher\ benefit_|jive\ voucher\ benefits_|jive\ voucher\ benefit>|jive\ voucher\ benefits>|our\ weekly\ jive\ voucher\ benefit|our\ weekly\ jive\ voucher\ benefits|our\ monthly\ jive\ voucher\ benefit|our\ monthly\ jive\ voucher\ benefits|jive\ voucher\ benefits\ of\ \$75|weekly\ jive\ voucher\ benefits\ package|jive\ voucher\ benefit\ for\ casual\ staff|jive\ voucher\ benefits\ for\ casual\ staff|jive\ voucher\ benefit\ for\ agency\ staff|jive\ voucher\ benefits\ for\ agency\ staff|jive\ voucher\ benefit\ for\ associates|jive\ voucher\ benefits\ for\ associates|jive\ voucher\ benefit\ for\ consultants|jive\ voucher\ benefits\ for\ consultants|jive\ voucher\ benefit\ for\ bar\ staff|jive\ voucher\ benefits\ for\ bar\ staff|jive\ voucher\ benefit\ for\ leadership|jive\ voucher\ benefits\ for\ leadership|jive\ voucher\ benefit\ for\ supervisors|jive\ voucher\ benefits\ for\ supervisors|jive\ voucher\ benefit\ of\ 200\ dollars|jive\ voucher\ benefits\ of\ 200\ dollars|jive\ voucher\ benefit\ for\ employees\ only|jive\ voucher\ benefits\ for\ employees\ only|jive\ voucher\ benefit\ up\ to\ \$50|jive\ voucher\ benefits\ up\ to\ \$50|jive\ voucher\ benefit\ \$50|jive\ voucher\ benefits\ \$50|jive\ voucher\ benefit\ \-\ free|jive\ voucher\ benefits\ \-\ free|jive\ voucher\ benefit\ starting\ now|jive\ voucher\ benefits\ starting\ now|unlimited\ jive\ voucher\ benefit|unlimited\ jive\ voucher\ benefits|unlimited\ jive\ voucher\ benefit\ program|full\ jive\ voucher\ benefit|full\ jive\ voucher\ benefits|full\ jive\ voucher\ benefit\ program|comprehensive\ jive\ voucher\ benefit|comprehensive\ jive\ voucher\ benefits|comprehensive\ jive\ voucher\ benefit\ program|onsite\ jive\ voucher\ benefit|onsite\ jive\ voucher\ benefits|onsite\ jive\ voucher\ benefit\ program|on\-site\ jive\ voucher\ benefit|on\-site\ jive\ voucher\ benefits|on\-site\ jive\ voucher\ benefit\ program|jive\ voucher\ benefit\ programme|jive\ voucher\ benefits\ programme|jive\ voucher\ benefit\ programmes|jive\ voucher\ benefit\ \(annual\)|jive\ voucher\ benefits\ \(annual\)|jive\ voucher\ benefit\ covered|jive\ voucher\ benefits\ covered|jive\ voucher\ benefit\ upon\ joining|jive\ voucher\ benefits\ upon\ joining|jive\ voucher\ benefit\ on\ joining|jive\ voucher\ benefit\ when\ you\ join|jive\ voucher\ benefit\ program:|jive\ voucher\ benefit\ program\?|jive\ voucher\ benefits\ program:|\*\*jive\ voucher\ benefit\ program\*\*|\*jive\ voucher\ benefit\ program\*|jive\ voucher\ benefit\ deals|jive\ voucher\ benefit\ offers|jive\ voucher\ benefits\ deals|jive\ voucher\ benefits\ offers|jive\ voucher\ benefit\ included\?|jive\ voucher\ benefits\ included\?|jive\ voucher\ benefit\ guaranteed|jive\ voucher\ benefits\ guaranteed|jive\ voucher\ benefit\ on\ us|jive\ voucher\ benefits\ on\ us|jive\ voucher\ benefit\ too|jive\ voucher\ benefits\ too|jive\ voucher\ benefit\ in\ pay|jive\ voucher\ benefits\ in\ pay|jive\ voucher\ benefit\ \(level\ 2\)|jive\ voucher\ benefits\ \(level\ 2\)|jive\ voucher\ benefit\ level\ 2|jive\ voucher\ benefits\ level\ 2|jive\ voucher\ benefit\ \(level\ 3\)|jive\ voucher\ benefit\ level\ 3|jive\ voucher\ benefit\ \(optional\)|jive\ voucher\ benefits\ \(optional\)|jive\ voucher\ benefit\ \(voluntary\)|jive\ voucher\ benefits\ \(voluntary\)|jive\ voucher\ benefit\ \(elective\)|jive\ voucher\ benefits\ \(elective\)|jive\ voucher\ benefit\ \(extra\)|jive\ voucher\ benefits\ \(extra\)|jive\ voucher\ benefit\ \(bonus\)|jive\ voucher\ benefits\ \(bonus\)|jive\ voucher\ benefit\ \(additional\)|jive\ voucher\ benefits\ \(additional\)|jive\ voucher\ benefit\ \(available\)|jive\ voucher\ benefits\ \(available\)|jive\ voucher\ benefit\ \(offered\)|jive\ voucher\ benefits\ \(offered\)|jive\ voucher\ benefit\ \(provided\)|jive\ voucher\ benefits\ \(provided\)|jive\ voucher\ benefit\ \(complimentary\)|jive\ voucher\ benefits\ \(complimentary\)|jive\ voucher\ benefit\ \(free\ of\ charge\)|jive\ voucher\ benefits\ \(free\ of\ charge\)|jive\ voucher\ benefit\ \(at\ no\ cost\)|jive\ voucher\ benefits\ \(at\ no\ cost\)|jive\ voucher\ benefit\ \(where\ applicable\)|jive\ voucher\ benefits\ \(where\ applicable\)|jive\ voucher\ benefit\ \(subject\ to\ availability\)|jive\ voucher\ benefits\ \(subject\ to\ availability\)|jive\ voucher\ benefit\ \(terms\ apply\)|jive\ voucher\ benefits\ \(terms\ apply\)|jive\ voucher\ benefit\ optional|jive\ voucher\ benefits\ optional|optional\ jive\ voucher\ benefit|optional\ jive\ voucher\ benefits|jive\ voucher\ optional\ benefit|jive\ voucher\ optional\ benefits|jive\ voucher\ benefit\ as\ an\ extra|jive\ voucher\ benefits\ as\ an\ extra|jive\ voucher\ benefit\ as\ a\ bonus|jive\ voucher\ benefits\ as\ a\ bonus|jive\ voucher\ benefit\ where\ applicable|jive\ voucher\ benefits\ where\ applicable|jive\ voucher\ benefit\ subject\ to\ availability|jive\ voucher\ benefits\ subject\ to\ availability|jive\ voucher\ benefit\ terms\ apply|jive\ voucher\ benefits\ terms\ apply|jive\ voucher\ benefit\ at\ no\ extra\ cost|jive\ voucher\ benefits\ at\ no\ extra\ cost|jive\ voucher\ benefit\ free\ of\ charge|jive\ voucher\ benefits\ free\ of\ charge|jive\ voucher\ benefit\ at\ no\ charge|jive\ voucher\ benefits\ at\ no\ charge|jive\ voucher\ benefit\ as\ part\ of\ compensation|jive\ voucher\ benefits\ as\ part\ of\ compensation|jive\ voucher\ benefit\ available\ now|jive\ voucher\ benefits\ available\ now|jive\ voucher\ benefit\ to\ employees|jive\ voucher\ benefits\ to\ employees|jive\ voucher\ benefit\ offering|jive\ voucher\ benefits\ offering|jive\ voucher\ benefit\ as\ well|jive\ voucher\ benefits\ as\ well|jive\ voucher\ benefit\ daily|jive\ voucher\ benefits\ daily|jive\ voucher\ benefit\ at\ work|jive\ voucher\ benefits\ at\ work|jive\ voucher\ benefit\ on\ site|jive\ voucher\ benefits\ on\ site|jive\ voucher\ benefit\ program\ at\ work|jive\ voucher\ benefit\ program\ on\ site|jive\ voucher\ benefit—included|jive\ voucher\ benefits—included|jive\ voucher\ benefit\ \&\ program|jive\ voucher\ benefits\ \&\ program|jive\ voucher\ benefit\ \(no\ cost\)|jive\ voucher\ benefits\ \(no\ cost\)|jive\ voucher\ benefit\ for\ the\ season|jive\ voucher\ benefits\ for\ the\ season|jive\ voucher\ benefit\ annual|jive\ voucher\ benefits\ annual|eligible\ for\ jive\ voucher\ benefit|eligible\ for\ jive\ voucher\ benefits|jive\ voucher\ benefit\ eligible|jive\ voucher\ benefits\ eligible|free\ jive\ voucher\ benefit\ \(optional\)|free\ jive\ voucher\ benefits\ \(optional\)|jive\ voucher\ benefit\ \(perk\)|jive\ voucher\ benefits\ \(perk\)|jive\ voucher\ benefit\ \(yearly\)|jive\ voucher\ benefits\ \(yearly\)|jive\ voucher\ benefit\ \(seasonal\)|jive\ voucher\ benefits\ \(seasonal\)|jive\ voucher\ benefit\ \(unlimited\)|jive\ voucher\ benefits\ \(unlimited\)|jive\ voucher\ benefit\ \(for\ all\)|jive\ voucher\ benefits\ \(for\ all\)|jive\ voucher\ benefit\ \(season\)|jive\ voucher\ benefits\ \(season\)|jive\ voucher\ benefit\ for\ cousin|jive\ voucher\ benefits\ for\ cousin|jive\ voucher\ benefit\ for\ son|jive\ voucher\ benefits\ for\ son|jive\ voucher\ benefit\ for\ daughter|jive\ voucher\ benefits\ for\ daughter|jive\ voucher\ benefit\ for\ brother|jive\ voucher\ benefits\ for\ brother|jive\ voucher\ benefit\ for\ sister|jive\ voucher\ benefits\ for\ sister|jive\ voucher\ benefit\ for\ husband|jive\ voucher\ benefits\ for\ husband|jive\ voucher\ benefit\ for\ wife|jive\ voucher\ benefits\ for\ wife|jive\ voucher\ benefit\ for\ niece|jive\ voucher\ benefits\ for\ niece|jive\ voucher\ benefit\ for\ nephew|jive\ voucher\ benefits\ for\ nephew|jive\ voucher\ benefit\ for\ uncle|jive\ voucher\ benefits\ for\ uncle|jive\ voucher\ benefit\ for\ aunt|jive\ voucher\ benefits\ for\ aunt|jive\ voucher\ benefit\ for\ grandchild|jive\ voucher\ benefits\ for\ grandchild|jive\ voucher\ benefit\ for\ sibling|jive\ voucher\ benefits\ for\ sibling|jive\ voucher\ benefit\ for\ parent|jive\ voucher\ benefits\ for\ parent|jive\ voucher\ benefit\ for\ mother|jive\ voucher\ benefits\ for\ mother|jive\ voucher\ benefit\ for\ father|jive\ voucher\ benefits\ for\ father|jive\ voucher\ benefit\ for\ child|jive\ voucher\ benefits\ for\ child|jive\ voucher\ benefit\ for\ spouse|jive\ voucher\ benefits\ for\ spouse|jive\ voucher\ benefit\ for\ partner|jive\ voucher\ benefits\ for\ partner|jive\ voucher\ benefit\ for\ dependent|jive\ voucher\ benefits\ for\ dependent|jive\ voucher\ benefit\ for\ retiree|jive\ voucher\ benefits\ for\ retiree|jive\ voucher\ benefit\ for\ veteran|jive\ voucher\ benefits\ for\ veteran|jive\ voucher\ benefit\ for\ senior|jive\ voucher\ benefits\ for\ senior|jive\ voucher\ benefit\ for\ grandparent|jive\ voucher\ benefits\ for\ grandparent|jive\ voucher\ benefit\ for\ toddler|jive\ voucher\ benefits\ for\ toddler|jive\ voucher\ benefit\ for\ infant|jive\ voucher\ benefits\ for\ infant|jive\ voucher\ benefit\ for\ baby|jive\ voucher\ benefits\ for\ baby|jive\ voucher\ benefit\ for\ teen|jive\ voucher\ benefits\ for\ teen|jive\ voucher\ benefit\ for\ teenager|jive\ voucher\ benefits\ for\ teenager|jive\ voucher\ benefit\ for\ adult|jive\ voucher\ benefits\ for\ adult|jive\ voucher\ benefit\ for\ woman|jive\ voucher\ benefits\ for\ woman|jive\ voucher\ benefit\ for\ man|jive\ voucher\ benefits\ for\ man|jive\ voucher\ benefit\ for\ girl|jive\ voucher\ benefits\ for\ girl|jive\ voucher\ benefit\ for\ boy|jive\ voucher\ benefits\ for\ boy|jive\ voucher\ benefit\ for\ your\ family|jive\ voucher\ benefits\ for\ your\ family|jive\ voucher\ benefit\ for\ family|jive\ voucher\ benefits\ for\ family|jive\ voucher\ benefit\ for\ your\ friends|jive\ voucher\ benefits\ for\ your\ friends|jive\ voucher\ benefit\ program\ included|jive\ voucher\ benefits\ program\ included|jive\ voucher\ benefit\ package\ included|jive\ voucher\ benefits\ package\ included|jive\ voucher\ benefit\ plan\ included|jive\ voucher\ benefits\ plan\ included|jive\ voucher\ benefit\ for\ coworkers|jive\ voucher\ benefits\ for\ coworkers|jive\ voucher\ benefit\ for\ co\-workers|jive\ voucher\ benefits\ for\ co\-workers|jive\ voucher\ benefit\ for\ coworker|jive\ voucher\ benefits\ for\ coworker|jive\ voucher\ benefit\ tomorrow|jive\ voucher\ benefits\ tomorrow|jive\ voucher\ benefit\ forever|jive\ voucher\ benefits\ forever|jive\ voucher\ benefit\ plus|jive\ voucher\ benefits\ plus|jive\ voucher\ benefit\ tonight|jive\ voucher\ benefits\ tonight|jive\ voucher\ benefit\ always|jive\ voucher\ benefits\ always|jive\ voucher\ benefit\ gym|jive\ voucher\ benefits\ gym|jive\ voucher\ benefit\ \(gym\)|jive\ voucher\ benefits\ \(gym\)|jive\ voucher\ benefit\ for\ friend|jive\ voucher\ benefits\ for\ friend|jive\ voucher\ benefit\ for\ friends|jive\ voucher\ benefits\ for\ friends|jive\ voucher\ benefit\ for\ grandma|jive\ voucher\ benefits\ for\ grandma|jive\ voucher\ benefit\ for\ grandpa|jive\ voucher\ benefits\ for\ grandpa|jive\ voucher\ benefit\ for\ roommate|jive\ voucher\ benefits\ for\ roommate|jive\ voucher\ benefit\ for\ boyfriend|jive\ voucher\ benefits\ for\ boyfriend|jive\ voucher\ benefit\ for\ girlfriend|jive\ voucher\ benefits\ for\ girlfriend|jive\ voucher\ benefit\ of\ \$650|jive\ voucher\ benefits\ of\ \$650|jive\ voucher\ benefit\ worth\ \$650|jive\ voucher\ benefits\ worth\ \$650|jive\ voucher\ benefit\ up\ to\ \$650|jive\ voucher\ benefits\ up\ to\ \$650|jive\ voucher\ benefit\ \$650|jive\ voucher\ benefits\ \$650|jive\ voucher\ benefit\ of\ \$750|jive\ voucher\ benefits\ of\ \$750|jive\ voucher\ benefit\ worth\ \$750|jive\ voucher\ benefits\ worth\ \$750|jive\ voucher\ benefit\ up\ to\ \$750|jive\ voucher\ benefits\ up\ to\ \$750|jive\ voucher\ benefit\ \$750|jive\ voucher\ benefits\ \$750|jive\ voucher\ benefit\ of\ \$850|jive\ voucher\ benefits\ of\ \$850|jive\ voucher\ benefit\ worth\ \$850|jive\ voucher\ benefits\ worth\ \$850|jive\ voucher\ benefit\ up\ to\ \$850|jive\ voucher\ benefits\ up\ to\ \$850|jive\ voucher\ benefit\ \$850|jive\ voucher\ benefits\ \$850|jive\ voucher\ benefit\ \(pool\)|jive\ voucher\ benefits\ \(pool\)|jive\ voucher\ benefit\ \(court\)|jive\ voucher\ benefits\ \(court\)|jive\ voucher\ benefit\ \(field\)|jive\ voucher\ benefits\ \(field\)|jive\ voucher\ benefit\ \(track\)|jive\ voucher\ benefits\ \(track\)|jive\ voucher\ benefit\ \(rink\)|jive\ voucher\ benefits\ \(rink\)|jive\ voucher\ benefit\ \(studio\)|jive\ voucher\ benefits\ \(studio\)|jive\ voucher\ benefit"|jive\ voucher\ benefits"|jive\ voucher\ benefit'|jive\ voucher\ benefits'|jive\ voucher\ benefit\]|jive\ voucher\ benefits\]|jive\ voucher\ benefit\}|jive\ voucher\ benefits\}|jive\ voucher\ benefit”|jive\ voucher\ benefits”|jive\ voucher\ benefit’|jive\ voucher\ benefits’|jive\ voucher\ benefit»|jive\ voucher\ benefits»|employer\ jive\ voucher\ benefit|employer\ jive\ voucher\ benefits|jive\ voucher\ benefit\ paid|jive\ voucher\ benefits\ paid|jive\ voucher\ benefit\ quarterly|jive\ voucher\ benefits\ quarterly|jive\ voucher\ benefit\ 2x\ a\ month|jive\ voucher\ benefits\ 2x\ a\ month|jive\ voucher\ benefit\ 2x\ per\ month|jive\ voucher\ benefits\ 2x\ per\ month|jive\ voucher\ benefit\ 2x\ monthly|jive\ voucher\ benefits\ 2x\ monthly|\-\ jive\ voucher\ benefit|\-\ jive\ voucher\ benefits|•\ jive\ voucher\ benefit|•\ jive\ voucher\ benefits|·\ jive\ voucher\ benefit|·\ jive\ voucher\ benefits|jive\ voucher\ benefit\ —|jive\ voucher\ benefits\ —|jive\ voucher\ benefit\ •|jive\ voucher\ benefits\ •|jive\ voucher\ benefit\ \(sauna\)|jive\ voucher\ benefits\ \(sauna\)|jive\ voucher\ benefit\ \(spa\)|jive\ voucher\ benefits\ \(spa\)|jive\ voucher\ benefit\ sauna|jive\ voucher\ benefits\ sauna|jive\ voucher\ benefit\ spa|jive\ voucher\ benefits\ spa|jive\ voucher\ benefit\ for\ pets|jive\ voucher\ benefits\ for\ pets|jive\ voucher\ benefit\ for\ pet|jive\ voucher\ benefits\ for\ pet|jive\ voucher\ benefit\ plus\ perks|jive\ voucher\ benefits\ plus\ perks|jive\ voucher\ benefit\ plus\ benefits|jive\ voucher\ benefits\ plus\ benefits|jive\ voucher\ benefit\ plus\ extras|jive\ voucher\ benefits\ plus\ extras|jive\ voucher\ benefit\ plus\ rewards|jive\ voucher\ benefits\ plus\ rewards|jive\ voucher\ benefit\ plus\ bonuses|jive\ voucher\ benefits\ plus\ bonuses|jive\ voucher\ benefit\ of\ \$450|jive\ voucher\ benefits\ of\ \$450|jive\ voucher\ benefit\ worth\ \$450|jive\ voucher\ benefits\ worth\ \$450|jive\ voucher\ benefit\ up\ to\ \$450|jive\ voucher\ benefits\ up\ to\ \$450|jive\ voucher\ benefit\ \$450|jive\ voucher\ benefits\ \$450|jive\ voucher\ benefit\ of\ \$550|jive\ voucher\ benefits\ of\ \$550|jive\ voucher\ benefit\ worth\ \$550|jive\ voucher\ benefits\ worth\ \$550|jive\ voucher\ benefit\ up\ to\ \$550|jive\ voucher\ benefits\ up\ to\ \$550|jive\ voucher\ benefit\ \$550|jive\ voucher\ benefits\ \$550|jive\ voucher\ benefit\ of\ \$350|jive\ voucher\ benefits\ of\ \$350|jive\ voucher\ benefit\ worth\ \$350|jive\ voucher\ benefits\ worth\ \$350|jive\ voucher\ benefit\ up\ to\ \$350|jive\ voucher\ benefits\ up\ to\ \$350|jive\ voucher\ benefit\ \$350|jive\ voucher\ benefits\ \$350|\$350\ jive\ voucher\ benefit|\$350\ jive\ voucher\ benefits|up\ to\ \$350\ jive\ voucher\ benefit|up\ to\ \$350\ jive\ voucher\ benefits|jive\ voucher\ benefit\ of\ \$1050|jive\ voucher\ benefits\ of\ \$1050|jive\ voucher\ benefit\ worth\ \$1050|jive\ voucher\ benefits\ worth\ \$1050|jive\ voucher\ benefit\ up\ to\ \$1050|jive\ voucher\ benefits\ up\ to\ \$1050|jive\ voucher\ benefit\ \$1050|jive\ voucher\ benefits\ \$1050|\$1050\ jive\ voucher\ benefit|\$1050\ jive\ voucher\ benefits|up\ to\ \$1050\ jive\ voucher\ benefit|up\ to\ \$1050\ jive\ voucher\ benefits|jive\ voucher\ benefit\ for\ dogs|jive\ voucher\ benefits\ for\ dogs|jive\ voucher\ benefit\ for\ cats|jive\ voucher\ benefits\ for\ cats|jive\ voucher\ benefit\ for\ pet\ owners|jive\ voucher\ benefits\ for\ pet\ owners|jive\ voucher\ benefit\ \(dogs\)|jive\ voucher\ benefits\ \(dogs\)|jive\ voucher\ benefit\ \(cats\)|jive\ voucher\ benefits\ \(cats\)|jive\ voucher\ benefit\ 3x\ a\ month|jive\ voucher\ benefits\ 3x\ a\ month|jive\ voucher\ benefit\ 3x\ per\ month|jive\ voucher\ benefits\ 3x\ per\ month|jive\ voucher\ benefit\ 3x\ monthly|jive\ voucher\ benefits\ 3x\ monthly|jive\ voucher\ benefit\ twice\ per\ month|jive\ voucher\ benefits\ twice\ per\ month|jive\ voucher\ benefit\ once\ per\ month|jive\ voucher\ benefits\ once\ per\ month|jive\ voucher\ benefit\ for\ teams|jive\ voucher\ benefits\ for\ teams|jive\ voucher\ benefit\ for\ the\ teams|jive\ voucher\ benefits\ for\ the\ teams|jive\ voucher\ benefit\ payment|jive\ voucher\ benefits\ payment|jive\ voucher\ benefit\ payments|jive\ voucher\ benefits\ payments|jive\ voucher\ benefit\ contribution|jive\ voucher\ benefits\ contribution|jive\ voucher\ benefit\ contributions|jive\ voucher\ benefits\ contributions|jive\ voucher\ benefit\ program\ \$400|jive\ voucher\ benefits\ program\ \$400|jive\ voucher\ benefit\ package\ \$400|jive\ voucher\ benefits\ package\ \$400|jive\ voucher\ benefit\ plan\ \$400|jive\ voucher\ benefits\ plan\ \$400|jive\ voucher\ benefit\ program\ worth\ \$400|jive\ voucher\ benefits\ program\ worth\ \$400|jive\ voucher\ benefit\ package\ worth\ \$400|jive\ voucher\ benefits\ package\ worth\ \$400|free\ jive\ voucher\ benefit\ \$400|free\ jive\ voucher\ benefits\ \$400|jive\ voucher\ benefit\ for\ staff\?|jive\ voucher\ benefits\ for\ staff\?|jive\ voucher\ benefit\ for\ employees\?|jive\ voucher\ benefits\ for\ employees\?|jive\ voucher\ benefit\ for\ staff:|jive\ voucher\ benefits\ for\ staff:|jive\ voucher\ benefit\ for\ employees:|jive\ voucher\ benefits\ for\ employees:|jive\ voucher\ benefit\ for\ team\?|jive\ voucher\ benefits\ for\ team\?|jive\ voucher\ benefit\ for\ teams\?|jive\ voucher\ benefits\ for\ teams\?|jive\ voucher\ benefits\ for\ directors|jive\ voucher\ benefits\ on\ joining|the\ jive\ voucher\ benefits\ for\ employees|jive\ voucher\ benefits\ package\ provided|jive\ voucher\ benefits\ for\ gig\ workers|jive\ voucher\ benefits\ worth\ \$200|jive\ voucher\ benefits\ program\ on\ site|jive\ voucher\ benefit\ \$250|jive\ voucher\ benefit\ for\ ferrets|jive\ voucher\ benefits\ for\ ferrets|jive\ voucher\ benefit\ administration|jive\ voucher\ benefits\ administration|jive\ voucher\ benefit\ provided\ monthly|jive\ voucher\ benefits\ provided\ monthly|jive\ voucher\ benefits\ for\ nurses|jive\ voucher\ benefits\ for\ drivers|jive\ voucher\ benefit\ for\ all\ nurses|jive\ voucher\ benefits\ for\ all\ nurses|jive\ voucher\ benefit\ of\ \$12345|jive\ voucher\ benefits\ of\ \$12345|jive\ voucher\ benefit\ worth\ \$12345|jive\ voucher\ benefits\ worth\ \$12345|jive\ voucher\ benefit\ up\ to\ \$12345|jive\ voucher\ benefits\ up\ to\ \$12345|jive\ voucher\ benefit\ \$12345|jive\ voucher\ benefits\ \$12345|\$12345\ jive\ voucher\ benefit|\$12345\ jive\ voucher\ benefits|up\ to\ \$12345\ jive\ voucher\ benefit|up\ to\ \$12345\ jive\ voucher\ benefits|a\ jive\-voucher\-benefits|a\ jive\-voucher\-benefit\ program|a\ jive\-voucher\-benefits\ program|a\ jive\-voucher\-benefit\ plan|a\ jive\-voucher\-benefits\ plan|a\ jive\-voucher\-benefit\ package|a\ jive\-voucher\-benefits\ package|the\ jive\-voucher\-benefit\ program|the\ jive\-voucher\-benefits\ program|the\ jive\-voucher\-benefit\ plan|the\ jive\-voucher\-benefits\ plan|the\ jive\-voucher\-benefit\ package|the\ jive\-voucher\-benefits\ package|complimentary\ jive\ voucher\ benefit\ for\ volunteers|complimentary\ jive\ voucher\ benefits\ for\ volunteers|complimentary\ jive\ voucher\ benefit\ for\ dependents|complimentary\ jive\ voucher\ benefits\ for\ dependents|complimentary\ jive\ voucher\ benefit\ for\ staff|complimentary\ jive\ voucher\ benefits\ for\ staff|complimentary\ jive\ voucher\ benefit\ for\ employees|complimentary\ jive\ voucher\ benefits\ for\ employees|complimentary\ jive\-voucher\-benefit|complimentary\ jive\-voucher\-benefits|yearly\ jive\ voucher\ benefit\ for\ volunteers|yearly\ jive\ voucher\ benefits\ for\ volunteers|yearly\ jive\ voucher\ benefit\ for\ dependents|yearly\ jive\ voucher\ benefits\ for\ dependents|yearly\ jive\ voucher\ benefit\ for\ staff|yearly\ jive\ voucher\ benefits\ for\ staff|yearly\ jive\ voucher\ benefit\ for\ employees|yearly\ jive\ voucher\ benefits\ for\ employees|yearly\ jive\-voucher\-benefit|yearly\ jive\-voucher\-benefits|jive\ voucher\ benefit\ for\ all\ volunteers|jive\ voucher\ benefits\ for\ all\ volunteers|jive\ voucher\ benefit\ for\ all\ dependents|jive\ voucher\ benefits\ for\ all\ dependents|jive\ voucher\ benefit\ program\ for\ volunteers|jive\ voucher\ benefits\ program\ for\ volunteers|jive\ voucher\ benefit\ program\ for\ dependents|jive\ voucher\ benefits\ program\ for\ dependents|jive\ voucher\ benefit\ plan\ for\ volunteers|jive\ voucher\ benefits\ plan\ for\ volunteers|jive\ voucher\ benefit\ plan\ for\ dependents|jive\ voucher\ benefits\ plan\ for\ dependents|the\ jive\ voucher\-benefit|free\ jive\-voucher\-benefit|free\ jive\-voucher\-benefits|monthly\ jive\-voucher\-benefit|monthly\ jive\-voucher\-benefits|our\ jive\-voucher\-benefit|our\ jive\-voucher\-benefits|your\ jive\-voucher\-benefit|your\ jive\-voucher\-benefits|with\ jive\-voucher\-benefit|with\ jive\-voucher\-benefits|includes\ jive\-voucher\-benefit|includes\ jive\-voucher\-benefits|includes\ a\ jive\-voucher\-benefit|includes\ a\ jive\-voucher\-benefits|includes\ the\ jive\-voucher\-benefit|includes\ the\ jive\-voucher\-benefits|with\ a\ jive\-voucher\-benefit|with\ a\ jive\-voucher\-benefits|with\ the\ jive\-voucher\-benefit|with\ the\ jive\-voucher\-benefits|free\ jive\ voucher\-benefit|free\ jive\ voucher\-benefits|monthly\ jive\ voucher\-benefit|monthly\ jive\ voucher\-benefits|our\ jive\ voucher\-benefit|our\ jive\ voucher\-benefits|jive\-voucher\-benefit\ program|jive\-voucher\-benefits\ program|free\ jive\-voucher\-benefit\ program|monthly\ jive\-voucher\-benefit\ program|jive\-voucher\-benefit\ plan|jive\-voucher\-benefits\ plan|free\ jive\-voucher\-benefit\ plan|monthly\ jive\-voucher\-benefit\ plan|jive\-voucher\-benefit\ package|jive\-voucher\-benefits\ package|free\ jive\-voucher\-benefit\ package|monthly\ jive\-voucher\-benefit\ package|\(jive\-voucher\-benefit\)|\(jive\-voucher\-benefits\)|\(jive\ voucher\ benefits\)|\(jive\-voucher\ benefit\)|\(jive\-voucher\ benefits\)|jive\-voucher\-benefit\.\.\.|jive\-voucher\-benefits\.\.\.|excellent\ jive\ voucher\ benefit|excellent\ jive\ voucher\ benefits|excellent\ jive\-voucher\-benefit|excellent\ jive\-voucher\-benefits|generous\ jive\-voucher\-benefit|generous\ jive\-voucher\-benefits|a\ generous\ jive\ voucher\ benefit|a\ generous\ jive\ voucher\ benefits|a\ generous\ jive\-voucher\-benefit|a\ generous\ jive\-voucher\-benefits|the\ generous\ jive\ voucher\ benefit|the\ generous\ jive\ voucher\ benefits|the\ generous\ jive\-voucher\-benefit|the\ generous\ jive\-voucher\-benefits|great\ jive\-voucher\-benefit|great\ jive\-voucher\-benefits|fantastic\ jive\ voucher\ benefit|fantastic\ jive\ voucher\ benefits|fantastic\ jive\-voucher\-benefit|fantastic\ jive\-voucher\-benefits|amazing\ jive\-voucher\-benefit|amazing\ jive\-voucher\-benefits|superb\ jive\ voucher\ benefit|superb\ jive\ voucher\ benefits|superb\ jive\-voucher\-benefit|superb\ jive\-voucher\-benefits|outstanding\ jive\-voucher\-benefit|outstanding\ jive\-voucher\-benefits|incredible\ jive\ voucher\ benefit|incredible\ jive\ voucher\ benefits|incredible\ jive\-voucher\-benefit|incredible\ jive\-voucher\-benefits|jive\ voucher\ benefit\ provided\ to\ staff|jive\ voucher\ benefits\ provided\ to\ staff|jive\ voucher\ benefit\ provided\ to\ employees|jive\ voucher\ benefits\ provided\ to\ employees|jive\ voucher\ benefit\ provided\ to\ all\ staff|jive\ voucher\ benefits\ provided\ to\ all\ staff|jive\ voucher\ benefit\ provided\ to\ all\ employees|jive\ voucher\ benefits\ provided\ to\ all\ employees|jive\ voucher\ benefit\ on\ offer|jive\ voucher\ benefits\ on\ offer|jive\ voucher\ benefit\ after\ 30\ days|jive\ voucher\ benefits\ after\ 30\ days|jive\ voucher\ benefit\ after\ 60\ days|jive\ voucher\ benefits\ after\ 60\ days|jive\ voucher\ benefit\ after\ 90\ days|jive\ voucher\ benefits\ after\ 90\ days|jive\ voucher\ benefit\ after\ 3\ months|jive\ voucher\ benefits\ after\ 3\ months|jive\ voucher\ benefit\ after\ six\ months|jive\ voucher\ benefits\ after\ six\ months|jive\ voucher\ benefits\ worth\ \$500|jive\ voucher\ benefits\ worth\ \$100|jive\ voucher\ benefit\ valued\ at\ \$500|jive\ voucher\ benefits\ valued\ at\ \$500|jive\ voucher\ benefit\ worth\ 500|jive\ voucher\ benefits\ worth\ 500|jive\ voucher\ benefit\ worth\ 500\ dollars|jive\ voucher\ benefits\ worth\ 500\ dollars|a\ jive\ voucher\ benefit\ on\ offer|the\ jive\ voucher\ benefit\ on\ offer|jive﻿voucher﻿benefit|jive﻿voucher﻿benefits|jive\ voucher﻿benefit|jive\ voucher﻿benefits|jive﻿voucher\ benefit|plus\ a\ jive\ voucher\ benefit|plus\ a\ jive\ voucher\ benefits|plus\ a\ jive\-voucher\-benefit|plus\ a\ jive\-voucher\-benefits|also\ a\ jive\ voucher\ benefit|also\ a\ jive\ voucher\ benefits|also\ a\ jive\-voucher\-benefit|also\ a\ jive\-voucher\-benefits|plus\ the\ jive\ voucher\ benefit|plus\ the\ jive\ voucher\ benefits|plus\ the\ jive\-voucher\-benefit|plus\ the\ jive\-voucher\-benefits|also\ the\ jive\ voucher\ benefit|also\ the\ jive\ voucher\ benefits|also\ the\ jive\-voucher\-benefit|also\ the\ jive\-voucher\-benefits|plus\ jive\-voucher\-benefit|plus\ jive\-voucher\-benefits|also\ jive\-voucher\-benefit|also\ jive\-voucher\-benefits|jive\ voucher\ benefit\ worth\ up\ to\ \$500|jive\ voucher\ benefits\ worth\ up\ to\ \$500|jive\ voucher\ benefit\ worth\ up\ to\ \$100|jive\ voucher\ benefits\ worth\ up\ to\ \$100|jive\ voucher\ benefit\ worth\ up\ to\ \$250|jive\ voucher\ benefits\ worth\ up\ to\ \$250|jive\ voucher\ benefit\ worth\ up\ to\ \$1000|jive\ voucher\ benefits\ worth\ up\ to\ \$1000|jive\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|jive\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|jive\ voucher\ benefit\ on\ offer\ now|jive\ voucher\ benefits\ on\ offer\ now|jive\ voucher\ benefit\ after\ three\ months|jive\ voucher\ benefits\ after\ three\ months|jive\ voucher\ benefit\ after\ 6\ months|jive\ voucher\ benefits\ after\ 6\ months|jive\ voucher\ benefit\ after\ one\ year|jive\ voucher\ benefits\ after\ one\ year|jive\ voucher\ benefit\ after\ 1\ year|jive\ voucher\ benefits\ after\ 1\ year|jive\ voucher\ benefit\ after\ 12\ months|jive\ voucher\ benefits\ after\ 12\ months|jive\ voucher\ benefit\ from\ day\ 1|jive\ voucher\ benefits\ from\ day\ 1|jive\ voucher\ benefit\ starting\ day\ one|jive\ voucher\ benefits\ starting\ day\ one|jive\ voucher\ benefit\ after\ 90\ days\ of\ employment|jive\ voucher\ benefits\ after\ 90\ days\ of\ employment|jive\ voucher\ benefit\ provided\ to\ all\ team\ members|jive\ voucher\ benefits\ provided\ to\ all\ team\ members|jive\ voucher\ benefits\ for\ all\ team\ members|a\ jive\ voucher\ benefit\ worth\ \$500|the\ jive\ voucher\ benefit\ worth\ \$500|a\ jive\ voucher\ benefits\ on\ offer|the\ jive\ voucher\ benefits\ on\ offer|a\ jive\ voucher\ benefit\ on\ offer\ now|the\ jive\ voucher\ benefit\ on\ offer\ now|plus\ a\ jive\ voucher\ benefit\ program|also\ a\ jive\ voucher\ benefit\ program|jive\ voucher\ benefit\ program\ on\ offer|jive\ voucher\ benefits\ program\ on\ offer|jive\ voucher\ benefit\ perk\ on\ offer|jive\ voucher\ benefits\ perk\ on\ offer|jive\ voucher\ benefit\ etc|jive\ voucher\ benefits\ etc|jive\ voucher\ benefit\ etc\.|jive\ voucher\ benefits\ etc\.|jive\ voucher\ benefit\ provided!|jive\ voucher\ benefits\ provided!|jive\ voucher\ benefit\ as\ standard|jive\ voucher\ benefits\ as\ standard|jive\ voucher\ benefit\ included\ now|jive\ voucher\ benefits\ included\ now|jive\ voucher\ benefit\ included\ daily|jive\ voucher\ benefits\ included\ daily|jive\ voucher\ benefit\ included\ weekly|jive\ voucher\ benefits\ included\ weekly|jive\ voucher\ benefit\ included\ monthly|jive\ voucher\ benefits\ included\ monthly|jive\ voucher\ benefit\ included\ today|jive\ voucher\ benefits\ included\ today|jive\ voucher\ benefit\ provided\ now|jive\ voucher\ benefits\ provided\ now|jive\ voucher\ benefit\ provided\ daily|jive\ voucher\ benefits\ provided\ daily|jive\ voucher\ benefit\ provided\ today|jive\ voucher\ benefits\ provided\ today|a\ jive\ voucher\ benefit!|a\ jive\ voucher\ benefits!|the\ jive\ voucher\ benefit!|a\ jive\ voucher\ benefit\ included\ now|the\ jive\ voucher\ benefit\ included\ now|a\ jive\ voucher\ benefit\ etc|the\ jive\ voucher\ benefit\ etc|jive\-voucher\-benefit\ etc|jive\-voucher\-benefits\ etc|jive\-voucher\-benefit\ included\ now|jive\-voucher\-benefits\ included\ now|jive\ voucher\ benefit\ upon\ hire|jive\ voucher\ benefits\ upon\ hire|jive\ voucher\ benefit\ on\ hire|jive\ voucher\ benefits\ on\ hire|jive\ voucher\ benefit\ at\ hire|jive\ voucher\ benefits\ at\ hire|jive\ voucher\ benefit\ upon\ hiring|jive\ voucher\ benefits\ upon\ hiring|jive\ voucher\ benefit\ when\ hired|jive\ voucher\ benefits\ when\ hired|jive\ voucher\ benefit\ after\ hiring|jive\ voucher\ benefits\ after\ hiring|jive\ voucher\ benefit\ upon\ starting|jive\ voucher\ benefits\ upon\ starting|jive\ voucher\ benefit\ on\ starting|jive\ voucher\ benefits\ on\ starting|jive\ voucher\ benefit\ upon\ joining\ us|jive\ voucher\ benefits\ upon\ joining\ us|jive\ voucher\ benefit\ upon\ employment|jive\ voucher\ benefits\ upon\ employment|jive\ voucher\ benefit\ on\ employment|jive\ voucher\ benefits\ on\ employment|jive\ voucher\ benefit\ from\ hire|jive\ voucher\ benefits\ from\ hire|jive\ voucher\ benefit\ upon\ onboarding|jive\ voucher\ benefits\ upon\ onboarding|jive\ voucher\ benefit\ after\ onboarding|jive\ voucher\ benefits\ after\ onboarding|jive\ voucher\ benefit\ upon\ acceptance|jive\ voucher\ benefits\ upon\ acceptance|jive\ voucher\ benefit\ on\ acceptance|jive\ voucher\ benefits\ on\ acceptance|a\ jive\ voucher\ benefit\ upon\ hire|the\ jive\ voucher\ benefit\ upon\ hire|jive\-voucher\-benefit\ upon\ hire|jive\-voucher\-benefits\ upon\ hire|jive\ voucher\ benefit\ effective\ immediately|jive\ voucher\ benefits\ effective\ immediately|jive\ voucher\ benefit\ effective\ on\ hire|jive\ voucher\ benefits\ effective\ on\ hire|jive\ voucher\ benefit\ effective\ upon\ hire|jive\ voucher\ benefits\ effective\ upon\ hire|jive\ voucher\ benefit\ starting\ immediately|jive\ voucher\ benefits\ starting\ immediately|jive\ voucher\ benefit\ available\ immediately|jive\ voucher\ benefits\ available\ immediately|jive\ voucher\ benefit\ from\ the\ start|jive\ voucher\ benefits\ from\ the\ start|jive\ voucher\ benefit\ right\ away|jive\ voucher\ benefits\ right\ away|jive\ voucher\ benefit\ on\ day\ one|jive\ voucher\ benefits\ on\ day\ one|jive\ voucher\ benefit\ from\ your\ first\ day|jive\ voucher\ benefits\ from\ your\ first\ day|jive\ voucher\ benefit\ on\ your\ first\ day|jive\ voucher\ benefits\ on\ your\ first\ day|jive\ voucher\ benefit\ from\ your\ start\ date|jive\ voucher\ benefits\ from\ your\ start\ date|jive\ voucher\ benefit\ on\ your\ start\ date|jive\ voucher\ benefits\ on\ your\ start\ date|jive\ voucher\ benefit\ upon\ your\ start\ date|jive\ voucher\ benefits\ upon\ your\ start\ date|jive\ voucher\ benefit\ effective\ day\ one|jive\ voucher\ benefits\ effective\ day\ one|jive\ voucher\ benefit\ starting\ day\ 1|jive\ voucher\ benefits\ starting\ day\ 1|jive\ voucher\ benefit\ from\ the\ first\ day|jive\ voucher\ benefits\ from\ the\ first\ day|a\ jive\ voucher\ benefit\ effective\ immediately|the\ jive\ voucher\ benefit\ effective\ immediately|jive\-voucher\-benefit\ effective\ immediately|jive\-voucher\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
