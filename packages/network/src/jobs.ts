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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\ program|waterpolo\ ticket\ provided\ benefit|waterpolo\ ticket\ allowance\ benefit|waterpolo\ ticket\ stipend\ benefit|waterpolo\ ticket\ coverage\ benefit|waterpolo\ ticket\ perk\ benefit\ program|waterpolo\ ticket\ access\ benefit\ program|waterpolo\ ticket\ benefit\ provided|employee\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ included|waterpolo\ ticket\ benefit\ package|includes\ waterpolo\ ticket\ benefit|free\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\-program|waterpolo\-ticket\ benefit\-program|waterpolo\ ticket\ benefit\ plan|waterpolo\ ticket\ benefit\ offered|waterpolo\ ticket\ benefits\ program|waterpolo\ ticket\-benefit|waterpolo\-ticket\ benefit|waterpolo\-ticket\-benefit|waterpolo\ ticket\-benefit\ program|waterpolo\ ticket\ benefits\ package|employee\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefits\ included|waterpolo\-ticket\ benefits|waterpolo\ ticket\ benefits\ plan|waterpolo\ ticket\ benefits\ offered|includes\ waterpolo\ ticket\ benefits|free\ waterpolo\ ticket\ benefits|a\ waterpolo\ ticket\ benefit|the\ waterpolo\ ticket\ benefit|\(waterpolo\ ticket\ benefit\)|waterpolo\ ticket\ benefit\?|waterpolo\ ticket\ benefit:|waterpolo–ticket\ benefit|a\ waterpolo\ ticket\ benefits|the\ waterpolo\ ticket\ benefits|free\ waterpolo\ ticket\ benefits\ program|free\ waterpolo\ ticket\ benefit\ program|waterpolo\ ticket\ benefit\ available|waterpolo\ ticket\ benefits\ available|our\ waterpolo\ ticket\ benefit|with\ waterpolo\ ticket\ benefit|waterpolo\ ticket–benefit|waterpolo\ ticket\ benefit\ for\ employees|waterpolo\ ticket\ benefits\ for\ employees|waterpolo\ ticket\ benefit\ for\ staff|waterpolo\ ticket\ benefits\ for\ staff|waterpolo\ ticket\ benefit\ for\ all\ staff|waterpolo\ ticket\ benefits\ for\ all\ staff|waterpolo—ticket\ benefit|waterpolo\ ticket—benefit|waterpolo—ticket\ benefits|waterpolo\ ticket—benefits|waterpolo–ticket\ benefits|waterpolo\ ticket–benefits|waterpolo\ ticket\-benefits|waterpolo\-ticket\-benefits|waterpolo\ ticket\-benefits\ program|waterpolo\-ticket\ benefits\ program|waterpolo\ ticket\ benefit\ for\ all\ employees|waterpolo\ ticket\ benefits\ for\ all\ employees|waterpolo\-ticket\ benefit\ program|waterpolo\-ticket\ benefit\ plan|waterpolo\-ticket\ benefits\ plan|waterpolo\ ticket\ benefit\ programs|waterpolo\ ticket\ benefits\ programs|waterpolo\ ticket\ benefits\-program|waterpolo–ticket\ benefit\ program|waterpolo—ticket\ benefit\ program|a\ waterpolo\ ticket\ benefit\ program|the\ waterpolo\ ticket\ benefit\ program|a\ waterpolo\ ticket\ benefits\ program|waterpolo–ticket–benefit|waterpolo–ticket–benefits|waterpolo—ticket—benefit|waterpolo\ ticket\ benefit\ for\ team|waterpolo\ ticket\ benefits\ for\ team|waterpolo\ ticket\ benefit\ for\ the\ team|waterpolo\ ticket\ benefits\ for\ the\ team|including\ waterpolo\ ticket\ benefit|including\ waterpolo\ ticket\ benefits|includes\ a\ waterpolo\ ticket\ benefit|includes\ the\ waterpolo\ ticket\ benefit|including\ a\ waterpolo\ ticket\ benefit|including\ the\ waterpolo\ ticket\ benefit|your\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\ packages|waterpolo\ ticket\ benefit\ plans|waterpolo\ ticket\ benefits\ packages|waterpolo\ ticket\ benefits\ plans|waterpolo\ ticket\ benefit\ for\ everyone|waterpolo\ ticket\ benefits\ for\ everyone|waterpolo\ ticket\ benefit\ for\ members|waterpolo\ ticket\ benefit\ for\ workers|waterpolo—ticket—benefits|waterpolo\ ticket\ benefit\ for\ colleagues|waterpolo\ ticket\ benefits\ for\ colleagues|waterpolo\ ticket\ benefit\ for\ teammates|waterpolo\ ticket\ benefits\ for\ teammates|waterpolo\ ticket\ benefits\ for\ workers|waterpolo\ ticket\ benefit\ for\ all\ workers|waterpolo\ ticket\ benefit\ for\ personnel|waterpolo\ ticket\ benefits\ for\ personnel|waterpolo\ ticket\ benefit\ for\ all\ members|waterpolo\ ticket\ benefit\ program\ for\ employees|waterpolo\ ticket\ benefits\ program\ for\ employees|waterpolo\ ticket\ benefit\ plan\ for\ staff|waterpolo\ ticket\ benefits\ plan\ for\ staff|waterpolo\ ticket\ benefit\ program\ for\ staff|waterpolo\ ticket\ benefit\ plan\ for\ employees|waterpolo\ ticket\ benefits\ program\ for\ staff|waterpolo\ ticket\ benefits\ plan\ for\ employees|waterpolo\ ticket\ benefit\ for\ our\ staff|waterpolo\ ticket\ benefits\ for\ our\ staff|waterpolo\ ticket\ benefit\ for\ our\ team|waterpolo\ ticket\ benefits\ for\ our\ team|waterpolo\ ticket\ benefit\ for\ our\ employees|employee\ waterpolo\ ticket\ benefit\ program|employee\ waterpolo\ ticket\ benefits\ program|employee\ waterpolo\ ticket\ benefit\ plan|employees\ waterpolo\ ticket\ benefit\ program|staff\ waterpolo\ ticket\ benefit\ program|monthly\ waterpolo\ ticket\ benefit|monthly\ waterpolo\ ticket\ benefits|monthly\ waterpolo\ ticket\ benefit\ program|monthly\ waterpolo\ ticket\ benefits\ program|monthly\ waterpolo\ ticket\ benefit\ plan|monthly\ waterpolo\ ticket\ benefits\ plan|free\ waterpolo\ ticket\ benefit\ plan|free\ waterpolo\ ticket\ benefits\ plan|waterpolo\ ticket\ benefit\ plan\ provided|waterpolo\ ticket\ benefits\ plan\ provided|waterpolo\ ticket\ benefit\ program\ provided|waterpolo\ ticket\ benefit\ package\ provided|our\ waterpolo\ ticket\ benefits|waterpolo\-ticket\ benefit\ for\ staff|waterpolo\-ticket\ benefits\ for\ staff|waterpolo\-ticket\ benefit\ for\ employees|waterpolo\-ticket\ benefit\ for\ team|waterpolo\-ticket\ benefit\ for\ all\ employees|waterpolo\-ticket\ benefit\ for\ all\ staff|waterpolo\ ticket\ benefit\ for\ contractors|waterpolo\ ticket\ benefits\ for\ contractors|waterpolo\ ticket\ benefit\ scheme|waterpolo\ ticket\ benefits\ scheme|a\ waterpolo\-ticket\-benefit|a\ waterpolo\-ticket\ benefit|a\ waterpolo\ ticket\-benefit|the\ waterpolo\-ticket\-benefit|the\ waterpolo\-ticket\ benefits|the\ waterpolo\ ticket\-benefits|the\ waterpolo\-ticket\-benefits|waterpolo\-ticket\ benefits\ programs|waterpolo\-ticket\-benefits\ programs|waterpolo\ ticket\-benefits\ programs|annual\ waterpolo\ ticket\ benefit|annual\ waterpolo\ ticket\ benefits|annual\ waterpolo\ ticket\ benefit\ program|annual\ waterpolo\ ticket\ benefit\ plan|waterpolo\ ticket\ benefit\ for\ interns|waterpolo\ ticket\ benefits\ for\ interns|waterpolo\ ticket\ benefit\ program\ for\ interns|generous\ waterpolo\ ticket\ benefit|generous\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ for\ you|waterpolo\ ticket\ benefits\ for\ you|with\ a\ waterpolo\ ticket\ benefit|with\ a\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ program\ for\ team|waterpolo\ ticket\ benefits\ program\ for\ team|waterpolo\ ticket\ benefit\ plan\ for\ team|waterpolo\ ticket\ benefits\ plan\ for\ team|waterpolo\ ticket\ benefit\ program\ for\ the\ team|waterpolo\ ticket\ benefit\ plan\ for\ the\ team|waterpolo\ ticket\ benefit\ program\ for\ our\ team|waterpolo\ ticket\ benefit\ plan\ for\ our\ team|waterpolo\ ticket\ benefit\ package\ for\ team|waterpolo\ ticket\ benefits\ package\ for\ team|waterpolo\ ticket\ benefit\ programs\ for\ team|waterpolo\ ticket\ benefit\ plans\ for\ team|waterpolo\ ticket\ benefit\ for\ new\ hires|waterpolo\ ticket\ benefits\ for\ new\ hires|waterpolo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ waterpolo\ ticket\ benefit|quarterly\ waterpolo\ ticket\ benefits|quarterly\ waterpolo\ ticket\ benefit\ program|quarterly\ waterpolo\ ticket\ benefit\ plan|waterpolo\ tickets\ benefit|waterpolo\ tickets\ benefits|waterpolo\ ticket\ benefit\ monthly|waterpolo\ ticket\ benefits\ monthly|wellness\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\.\.\.|waterpolo\ ticket\ benefit\ program\ for\ all\ employees|waterpolo\ ticket\ benefit\ plan\ for\ all\ staff|waterpolo\ ticket\ benefit\ package\ for\ employees|waterpolo\ ticket\ benefit\ program\ for\ contractors|waterpolo\ ticket\ benefit\ scheme\ for\ employees|waterpolo\ ticket\ benefit\ for\ all\ team\ members|waterpolo\ ticket\ benefit\ available\ for\ employees|waterpolo\ ticket\ benefit\ included\ for\ staff|waterpolo\ ticket\ benefit\ stipend|waterpolo\ ticket\ benefit\ of\ \$100|waterpolo\ ticket\ benefits\ program\ for\ all\ employees|waterpolo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ waterpolo\ ticket\ benefit|free\ monthly\ waterpolo\ ticket\ benefits|monthly\ free\ waterpolo\ ticket\ benefit|free\ weekly\ waterpolo\ ticket\ benefit|free\ annual\ waterpolo\ ticket\ benefit|free\ quarterly\ waterpolo\ ticket\ benefit|weekly\ waterpolo\ ticket\ benefit|weekly\ waterpolo\ ticket\ benefits|daily\ waterpolo\ ticket\ benefit|daily\ waterpolo\ ticket\ benefits|generous\ waterpolo\ ticket\ benefit\ program|generous\ waterpolo\ ticket\ benefits\ program|generous\ waterpolo\ ticket\ benefit\ plan|generous\ waterpolo\ ticket\ benefit\ package|monthly\ waterpolo\ ticket\ benefit\ package|monthly\ waterpolo\ ticket\ benefits\ package|annual\ waterpolo\ ticket\ benefit\ package|quarterly\ waterpolo\ ticket\ benefit\ package|weekly\ waterpolo\ ticket\ benefit\ package|monthly\ waterpolo\ ticket\ stipend\ benefit|waterpolo\ ticket\ benefit\ entitlement|waterpolo\ ticket\ benefits\ entitlement|waterpolo\ ticket\ benefit\ offer|waterpolo\ ticket\ benefits\ offer|waterpolo\ ticket\ benefit\ perk|waterpolo\ ticket\ benefits\ perk|waterpolo\ ticket\ benefit\ available\ for\ staff|waterpolo\ ticket\ benefit\ \(included\)|waterpolo\ ticket\ benefits\ \(included\)|free\ waterpolo\ ticket\ benefit\ for\ staff|free\ waterpolo\ ticket\ benefits\ for\ staff|free\ waterpolo\ ticket\ benefit\ for\ employees|free\ waterpolo\ ticket\ benefits\ for\ employees|free\ waterpolo\ ticket\ benefit\ for\ team|free\ waterpolo\ ticket\ benefit\ for\ all\ staff|free\ waterpolo\ ticket\ benefit\ for\ our\ staff|free\ waterpolo\ ticket\ benefit\ for\ our\ team|our\ waterpolo\ ticket\ benefit\ program|our\ waterpolo\ ticket\ benefits\ program|our\ waterpolo\ ticket\ benefit\ plan|our\ waterpolo\ ticket\ benefits\ plan|our\ waterpolo\ ticket\ benefit\ package|our\ waterpolo\ ticket\ benefits\ package|your\ waterpolo\ ticket\ benefit\ program|your\ waterpolo\ ticket\ benefit\ plan|waterpolo\ ticket\ benefit\ for\ remote\ staff|waterpolo\ ticket\ benefits\ for\ remote\ staff|waterpolo\ ticket\ benefit\ for\ remote\ employees|waterpolo\ ticket\ benefits\ for\ remote\ employees|waterpolo\ ticket\ benefit\ for\ remote\ team|waterpolo\ ticket\ benefit\ for\ remote\ workers|waterpolo\ ticket\ benefit\ for\ remote\ team\ members|remote\ waterpolo\ ticket\ benefit|remote\ waterpolo\ ticket\ benefits|remote\ waterpolo\ ticket\ benefit\ program|waterpolo\ ticket\ benefit\ for\ hybrid\ staff|waterpolo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\ for\ on\-site\ staff|staff\ waterpolo\ ticket\ benefit|staff\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ schemes|waterpolo\ ticket\ benefits\ schemes|waterpolo\ ticket\ benefit\ of\ \$50|waterpolo\ ticket\ benefits\ of\ \$50|waterpolo\ ticket\ benefit\ of\ \$25|waterpolo\ ticket\ benefit\ of\ \$200|monthly\ free\ waterpolo\ ticket\ benefits|free\ monthly\ waterpolo\ ticket\ benefit\ program|with\ waterpolo\ ticket\ benefits|with\ the\ waterpolo\ ticket\ benefit|with\ the\ waterpolo\ ticket\ benefits|our\ waterpolo\ ticket\ benefit\ for\ staff|our\ waterpolo\ ticket\ benefits\ for\ staff|our\ waterpolo\ ticket\ benefit\ for\ employees|our\ waterpolo\ ticket\ benefit\ for\ team|your\ waterpolo\ ticket\ benefit\ for\ staff|waterpolo\ ticket\ benefits\ provided|waterpolo\ ticket\ benefit\ provided\ for\ staff|weekly\ waterpolo\ ticket\ benefit\ program|weekly\ waterpolo\ ticket\ benefits\ program|weekly\ waterpolo\ ticket\ benefit\ plan|daily\ waterpolo\ ticket\ benefit\ program|waterpolo\ ticket\ benefit\ for\ part\-timers|waterpolo\ ticket\ benefits\ for\ part\-timers|waterpolo\ ticket\ benefit\ for\ part\-time\ staff|waterpolo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ waterpolo\ ticket\ benefit|complimentary\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ for\ vendors|waterpolo\ ticket\ benefits\ for\ vendors|waterpolo\ ticket\ benefit\ onsite|waterpolo\ ticket\ benefits\ onsite|waterpolo\ ticket\ benefit\ on\-site|waterpolo\ ticket\ benefit\ for\ seasonal\ staff|waterpolo\ ticket\ benefits\ for\ seasonal\ staff|waterpolo\ ticket\ benefit\ for\ temporary\ staff|waterpolo\ ticket\ benefits\ for\ temporary\ staff|waterpolo\ ticket\ benefit\ for\ contract\ staff|waterpolo\ ticket\ benefits\ for\ contract\ staff|waterpolo\ ticket\ benefits\ for\ on\-site\ staff|waterpolo\ ticket\ benefits\ for\ on\-site\ employees|waterpolo\ ticket\ benefits\ for\ hybrid\ staff|waterpolo\ ticket\ benefits\ for\ hybrid\ employees|waterpolo\ ticket\ benefit\ for\ hybrid\ team|waterpolo\ ticket\ benefits\ for\ hybrid\ team|waterpolo\ ticket\ benefits\ for\ remote\ workers|waterpolo\ ticket\ benefit\ for\ on\-site\ team|waterpolo\ ticket\ benefits\ for\ on\-site\ team|waterpolo\ ticket\ benefit\ for\ on\-site\ workers|waterpolo\ ticket\ benefits\ for\ on\-site\ workers|waterpolo\ ticket\ benefit\ included\ for\ everyone|waterpolo\ ticket\ benefits\ included\ for\ everyone|waterpolo\ ticket\ benefit\ \(free\)|waterpolo\ ticket\ benefits\ \(free\)|waterpolo\ ticket\ benefit\ for\ seasonal\ employees|waterpolo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ waterpolo\ ticket\ benefit|temporary\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\ for\ seasonal\ workers|waterpolo\ ticket\ benefits\ for\ seasonal\ workers|waterpolo\ ticket\ benefit\ for\ contract\ workers|waterpolo\ ticket\ benefits\ for\ contract\ workers|waterpolo\ ticket\ benefit\ for\ hybrid\ workers|waterpolo\ ticket\ benefits\ for\ hybrid\ workers|waterpolo\ ticket\ benefits\ for\ all\ workers|waterpolo\ ticket\ benefit\ options|waterpolo\ ticket\ benefits\ options|waterpolo\ ticket\ benefit\ option|waterpolo\ ticket\ benefit\ for\ volunteers|waterpolo\ ticket\ benefits\ for\ volunteers|waterpolo\ ticket\ benefits\?|waterpolo\ ticket\ benefits:|waterpolo\ ticket\ benefits\.|waterpolo\ ticket\ benefits!|waterpolo\ ticket\ benefits\)|waterpolo\ ticket\ benefit\ included\ for\ all|employees\ waterpolo\ ticket\ benefit|employees\ waterpolo\ ticket\ benefits|a\ waterpolo\ ticket\ benefit\ for\ employees|a\ waterpolo\ ticket\ benefit\ for\ staff|the\ waterpolo\ ticket\ benefit\ for\ employees|the\ waterpolo\ ticket\ benefit\ for\ staff|waterpolo\ ticket\ benefit\ for\ the\ whole\ team|waterpolo\ ticket\ benefits\ for\ the\ whole\ team|waterpolo\ ticket\ benefit\ for\ everybody|waterpolo\ ticket\ benefits\ for\ everybody|paid\ waterpolo\ ticket\ benefit|paid\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ reimbursement|waterpolo\ ticket\ benefits\ reimbursement|waterpolo\ ticket\ benefit\ for\ new\ staff|waterpolo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ waterpolo\ ticket\ benefit|includes\ generous\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\ for\ new\ employees|waterpolo\ ticket\ benefits\ for\ new\ employees|waterpolo\ ticket\ benefit\ for\ all|waterpolo\ ticket\ benefits\ for\ all|waterpolo\ ticket\ benefit\ for\ the\ staff|waterpolo\ ticket\ benefits\ for\ the\ staff|waterpolo\ ticket\ benefit\ for\ the\ employees|waterpolo\ ticket\ benefits\ for\ the\ employees|waterpolo\ ticket\ benefit\ for\ people|waterpolo\ ticket\ benefits\ for\ people|waterpolo\ ticket\ benefit\ for\ the\ office|waterpolo\ ticket\ benefits\ for\ the\ office|offers\ waterpolo\ ticket\ benefit|offers\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ at\ no\ cost|waterpolo\ ticket\ benefits\ at\ no\ cost|waterpolo\ ticket\ benefit\ annually|waterpolo\ ticket\ benefits\ annually|waterpolo\ ticket\ benefit\ yearly|waterpolo\ ticket\ benefits\ yearly|waterpolo\ ticket\ benefit\ for\ staff\ members|waterpolo\ ticket\ benefits\ for\ staff\ members|waterpolo\ ticket\ benefit\ of\ \$75|waterpolo\ ticket\ benefit\ of\ \$150|waterpolo\ ticket\ benefit\ of\ \$1000|yearly\ waterpolo\ ticket\ benefit|yearly\ waterpolo\ ticket\ benefits|we\ offer\ a\ waterpolo\ ticket\ benefit|we\ offer\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\ applies|waterpolo\ ticket\ benefits\ apply|waterpolo\ ticket\ benefit\ eligibility|waterpolo\ ticket\ benefits\ eligibility|waterpolo\ ticket\ benefit\ for\ freelancers|waterpolo\ ticket\ benefits\ for\ freelancers|waterpolo\ ticket\ benefit\ for\ gig\ workers|waterpolo\ ticket\ benefit\ for\ shift\ workers|waterpolo\ ticket\ benefit\ for\ night\ staff|waterpolo\ ticket\ benefit\ for\ weekend\ staff|waterpolo\ ticket\ benefit\ for\ hourly\ staff|waterpolo\ ticket\ benefit\ for\ managers|waterpolo\ ticket\ benefit\ for\ directors|waterpolo\ ticket\ benefit\ for\ drivers|waterpolo\ ticket\ benefit\ for\ nurses|waterpolo\ ticket\ benefit\ for\ trainees|waterpolo\ ticket\ benefit\ for\ part\-time\ workers|waterpolo\ ticket\ benefits\ for\ part\-time\ workers|waterpolo\ ticket\ benefit\ for\ full\-time\ workers|waterpolo\ ticket\ benefits\ for\ full\-time\ workers|waterpolo\ ticket\ benefit\ for\ our\ contractors|waterpolo\ ticket\ benefits\ for\ our\ contractors|waterpolo\ ticket\ benefit\ of\ \$250|waterpolo\ ticket\ benefit\ of\ \$300|waterpolo\ ticket\ benefit\ worth\ \$100|waterpolo\ ticket\ benefit\ worth\ \$500|waterpolo\ ticket\ benefit\ up\ to\ \$100|waterpolo\ ticket\ benefits\ up\ to\ \$100|waterpolo\ ticket\ benefit\ \(monthly\)|waterpolo\ ticket\ benefits\ \(monthly\)|waterpolo\ ticket\ benefit\ \(remote\)|waterpolo\ ticket\ benefit\ \(for\ employees\)|waterpolo\ ticket\ benefit\ subsidy|waterpolo\ ticket\ benefit\ discount|waterpolo\ ticket\ benefit\ voucher|subsidized\ waterpolo\ ticket\ benefit|subsidized\ waterpolo\ ticket\ benefits|company\ waterpolo\ ticket\ benefit|company\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ –\ program|waterpolo\ ticket\ benefit\ –\ included|waterpolo\ ticket\ benefit!!|waterpolo\ ticket\ benefits!!|waterpolo\ ticket\ benefit!\?|waterpolo\ ticket\ benefit\ for\ students|waterpolo\ ticket\ benefits\ for\ students|waterpolo\ ticket\ benefit\ for\ learners|waterpolo\ ticket\ benefits\ for\ learners|waterpolo\ ticket\ benefit\ for\ pupils|waterpolo\ ticket\ benefit\ for\ teachers|waterpolo\ ticket\ benefit\ for\ parents|waterpolo\ ticket\ benefit\ for\ graduates|waterpolo\ ticket\ benefit\ for\ alumni|waterpolo\ ticket\ benefit\ for\ a\ student|student\ waterpolo\ ticket\ benefit|student\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ credit|waterpolo\ ticket\ benefits\ credit|waterpolo\ ticket\ benefit\ credits|waterpolo\ ticket\ benefit\ worth\ \$250|waterpolo\ ticket\ benefits\ worth\ \$250|waterpolo\ ticket\ benefit\ worth\ \$50|waterpolo\ ticket\ benefit\ worth\ \$200|waterpolo\ ticket\ benefit\ worth\ \$75|waterpolo\ ticket\ benefit\ worth\ \$150|waterpolo\ ticket\ benefit\ of\ \$500|waterpolo\ ticket\ benefits\ of\ \$500|waterpolo\ ticket\ benefit\ up\ to\ \$250|waterpolo\ ticket\ benefits\ up\ to\ \$250|waterpolo\ ticket\ benefit\ allowance|waterpolo\ ticket\ benefits\ allowance|waterpolo\ ticket\ benefit\ cashback|waterpolo\ ticket\ benefit\ rebate|waterpolo\ ticket\ benefit\ refund|waterpolo\ ticket\ benefit\-programs|waterpolo\ ticket\ benefits\-programs|waterpolo\ ticket\ benefit\-plans|waterpolo\ ticket\ benefit\-packages|waterpolo\ ticket\ benefit–program|waterpolo\ ticket\ benefit–programs|waterpolo\ ticket\ benefit–plan|waterpolo\ ticket\ benefit–plans|waterpolo\ ticket\ benefit–package|waterpolo\ ticket\ benefit–packages|waterpolo\ ticket\ benefits–program|waterpolo\ ticket\ benefits–programs|waterpolo\ ticket\ benefit—program|waterpolo\ ticket\ benefit—programs|waterpolo\ ticket\ benefit—plan|waterpolo\ ticket\ benefit—package|waterpolo\ ticket\ benefit\ \(staff\)|waterpolo\ ticket\ benefits\ \(staff\)|waterpolo\ ticket\ benefit\ \(employees\)|waterpolo\ ticket\ benefit\ \(team\)|waterpolo\ ticket\ benefit\ \(all\ staff\)|waterpolo\ ticket\ benefit\ \(everyone\)|waterpolo\ ticket\ benefit\ \(for\ staff\)|no\ waterpolo\ ticket\ benefit|no\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ policy|waterpolo\ ticket\ benefits\ policy|waterpolo\ ticket\ benefit\ policies|waterpolo\ ticket\ benefits–plan|waterpolo\ ticket\ benefits–plans|waterpolo\ ticket\ benefits–package|waterpolo\ ticket\ benefits–packages|waterpolo\ ticket\ benefits—program|waterpolo\ ticket\ benefits—programs|waterpolo\ ticket\ benefits—plan|waterpolo\ ticket\ benefits—plans|waterpolo\ ticket\ benefits—package|waterpolo\ ticket\ benefits—packages|waterpolo\ ticket\ benefit—plans|waterpolo\ ticket\ benefit—packages|waterpolo\ ticket\ benefit\-perk|waterpolo\ ticket\ benefit\-perks|waterpolo\ ticket\ benefits\-perk|waterpolo\ ticket\ benefit\-scheme|waterpolo\ ticket\ benefit\-schemes|waterpolo\ ticket\ benefit\-option|waterpolo\ ticket\ benefit\-options|waterpolo\ ticket\ benefit\-policy|waterpolo\ ticket\ benefit\-policies|waterpolo\ ticket\ benefit\-entitlement|waterpolo\ ticket\ benefit\-reimbursement|waterpolo\ ticket\ benefit\-stipend|waterpolo\ ticket\ benefit\-allowance|a\ waterpolo\ ticket\ benefit\ plan|a\ waterpolo\ ticket\ benefit\ plans|a\ waterpolo\ ticket\ benefit\ package|a\ waterpolo\ ticket\ benefit\ packages|a\ waterpolo\ ticket\ benefits\ plan|a\ waterpolo\ ticket\ benefits\ package|a\ waterpolo\ ticket\ benefit\ perk|a\ waterpolo\ ticket\ benefit\ scheme|a\ waterpolo\ ticket\ benefit\ policy|the\ waterpolo\ ticket\ benefit\ plan|the\ waterpolo\ ticket\ benefit\ package|the\ waterpolo\ ticket\ benefits\ plan|the\ waterpolo\ ticket\ benefits\ package|the\ waterpolo\ ticket\ benefit\ perk|the\ waterpolo\ ticket\ benefit\ scheme|waterpolo\ ticket\ benefit\ today|waterpolo\ ticket\ benefits\ today|waterpolo\ ticket\ benefit\ now|waterpolo\ ticket\ benefits\ now|waterpolo\ ticket\ benefit\ plan\ today|waterpolo\ ticket\ benefit\ program\ today|waterpolo\ ticket\ benefit\ of\ \$400|waterpolo\ ticket\ benefits\ of\ \$400|waterpolo\ ticket\ benefit\ worth\ \$400|waterpolo\ ticket\ benefits\ worth\ \$400|waterpolo\ ticket\ benefit\ up\ to\ \$400|waterpolo\ ticket\ benefits\ up\ to\ \$400|waterpolo\ ticket\ benefit\ of\ \$600|waterpolo\ ticket\ benefits\ of\ \$600|waterpolo\ ticket\ benefit\ worth\ \$600|waterpolo\ ticket\ benefits\ worth\ \$600|waterpolo\ ticket\ benefit\ up\ to\ \$600|waterpolo\ ticket\ benefits\ up\ to\ \$600|waterpolo\ ticket\ benefit\ of\ \$800|waterpolo\ ticket\ benefits\ of\ \$800|waterpolo\ ticket\ benefit\ worth\ \$800|waterpolo\ ticket\ benefits\ worth\ \$800|waterpolo\ ticket\ benefit\ up\ to\ \$800|waterpolo\ ticket\ benefits\ up\ to\ \$800|waterpolo\ ticket\ benefit\ for\ dads|waterpolo\ ticket\ benefits\ for\ dads|waterpolo\ ticket\ benefit\ for\ fathers|waterpolo\ ticket\ benefits\ for\ fathers|waterpolo\ ticket\ benefits\ for\ parents|waterpolo\ ticket\ benefit\ for\ crew|waterpolo\ ticket\ benefits\ for\ crew|waterpolo\ ticket\ benefit\ for\ aides|waterpolo\ ticket\ benefits\ for\ aides|waterpolo\ ticket\ benefit\ for\ temps|waterpolo\ ticket\ benefits\ for\ temps|waterpolo\ ticket\ benefit\ for\ helpers|waterpolo\ ticket\ benefits\ for\ helpers|waterpolo\ ticket\ benefit\ for\ apprentices|waterpolo\ ticket\ benefits\ for\ apprentices|waterpolo\ ticket\ benefit\ for\ applicants|waterpolo\ ticket\ benefits\ for\ applicants|waterpolo\ ticket\ benefit\ for\ candidates|waterpolo\ ticket\ benefits\ for\ candidates|waterpolo\ ticket\ benefit\ for\ executives|waterpolo\ ticket\ benefits\ for\ executives|waterpolo\ ticket\ benefit\ bonus|waterpolo\ ticket\ benefits\ bonus|waterpolo\ ticket\ benefit\ grant|waterpolo\ ticket\ benefits\ grant|waterpolo\ ticket\ benefit\ points|waterpolo\ ticket\ benefits\ points|waterpolo\ ticket\ benefit\ reward|waterpolo\ ticket\ benefits\ reward|waterpolo\ ticket\ benefit\ coverage|waterpolo\ ticket\ benefits\ coverage|waterpolo\ ticket\ benefit\ fund|waterpolo\ ticket\ benefits\ fund|waterpolo\ ticket\ benefit\ support|waterpolo\ ticket\ benefits\ support|additional\ waterpolo\ ticket\ benefit|additional\ waterpolo\ ticket\ benefits|extra\ waterpolo\ ticket\ benefit|extra\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ \$400|waterpolo\ ticket\ benefits\ \$400|waterpolo\ ticket\ benefit\ \$600|waterpolo\ ticket\ benefits\ \$600|waterpolo\ ticket\ benefit\ \$800|waterpolo\ ticket\ benefits\ \$800|waterpolo\ ticket\ benefit\ \$900|waterpolo\ ticket\ benefits\ \$900|waterpolo\ ticket\ benefit\ of\ \$900|waterpolo\ ticket\ benefits\ of\ \$900|waterpolo\ ticket\ benefit\ worth\ \$900|waterpolo\ ticket\ benefits\ worth\ \$900|waterpolo\ ticket\ benefit\ up\ to\ \$900|waterpolo\ ticket\ benefits\ up\ to\ \$900|waterpolo\ ticket\ benefit\ for\ moms|waterpolo\ ticket\ benefits\ for\ moms|waterpolo\ ticket\ benefit\ for\ mothers|waterpolo\ ticket\ benefits\ for\ mothers|waterpolo\ ticket\ benefit\ for\ kids|waterpolo\ ticket\ benefits\ for\ kids|waterpolo\ ticket\ benefit\ for\ children|waterpolo\ ticket\ benefits\ for\ children|waterpolo\ ticket\ benefit\ for\ seniors|waterpolo\ ticket\ benefits\ for\ seniors|waterpolo\ ticket\ benefit\ for\ retirees|waterpolo\ ticket\ benefits\ for\ retirees|waterpolo\ ticket\ benefit\ for\ veterans|waterpolo\ ticket\ benefits\ for\ veterans|waterpolo\ ticket\ benefit\ for\ spouses|waterpolo\ ticket\ benefits\ for\ spouses|waterpolo\ ticket\ benefit\ for\ partners|waterpolo\ ticket\ benefits\ for\ partners|waterpolo\ ticket\ benefit\ for\ families|waterpolo\ ticket\ benefits\ for\ families|waterpolo\ ticket\ benefit\ for\ dependents|waterpolo\ ticket\ benefits\ for\ dependents|waterpolo\ ticket\ benefit\ card|waterpolo\ ticket\ benefits\ card|waterpolo\ ticket\ benefit\ pass|waterpolo\ ticket\ benefits\ pass|waterpolo\ ticket\ benefit\ access|waterpolo\ ticket\ benefits\ access|waterpolo\ ticket\ benefit\ entry|waterpolo\ ticket\ benefits\ entry|waterpolo\ ticket\ benefit\ \$1000|waterpolo\ ticket\ benefits\ \$1000|waterpolo\ ticket\ benefit\ worth\ \$1000|waterpolo\ ticket\ benefits\ worth\ \$1000|waterpolo\ ticket\ benefit\ up\ to\ \$1000|waterpolo\ ticket\ benefits\ up\ to\ \$1000|waterpolo\ ticket\ benefit\ \$125|waterpolo\ ticket\ benefits\ \$125|waterpolo\ ticket\ benefit\ \$175|waterpolo\ ticket\ benefits\ \$175|waterpolo\ ticket\ benefit\ for\ grandparents|waterpolo\ ticket\ benefits\ for\ grandparents|waterpolo\ ticket\ benefit\ for\ toddlers|waterpolo\ ticket\ benefits\ for\ toddlers|waterpolo\ ticket\ benefit\ for\ infants|waterpolo\ ticket\ benefits\ for\ infants|waterpolo\ ticket\ benefit\ for\ babies|waterpolo\ ticket\ benefits\ for\ babies|waterpolo\ ticket\ benefit\ for\ teens|waterpolo\ ticket\ benefits\ for\ teens|waterpolo\ ticket\ benefit\ for\ teenagers|waterpolo\ ticket\ benefits\ for\ teenagers|waterpolo\ ticket\ benefit\ for\ adults|waterpolo\ ticket\ benefits\ for\ adults|waterpolo\ ticket\ benefit\ for\ women|waterpolo\ ticket\ benefits\ for\ women|waterpolo\ ticket\ benefit\ for\ men|waterpolo\ ticket\ benefits\ for\ men|waterpolo\ ticket\ benefit\ for\ girls|waterpolo\ ticket\ benefits\ for\ girls|waterpolo\ ticket\ benefit\ for\ boys|waterpolo\ ticket\ benefits\ for\ boys|waterpolo\ ticket\ benefit\ ticket|waterpolo\ ticket\ benefits\ ticket|waterpolo\ ticket\ benefits\ voucher|waterpolo\ ticket\ benefit\ membership|waterpolo\ ticket\ benefits\ membership|waterpolo\ ticket\ benefit\ subscription|waterpolo\ ticket\ benefits\ subscription|waterpolo\ ticket\ benefit\ \$1500|waterpolo\ ticket\ benefits\ \$1500|waterpolo\ ticket\ benefit\ worth\ \$1500|waterpolo\ ticket\ benefits\ worth\ \$1500|waterpolo\ ticket\ benefit\ up\ to\ \$1500|waterpolo\ ticket\ benefits\ up\ to\ \$1500|waterpolo\ ticket\ benefit\ \$225|waterpolo\ ticket\ benefits\ \$225|waterpolo\ ticket\ benefit\ \$275|waterpolo\ ticket\ benefits\ \$275|waterpolo\ ticket\ benefit\ is\ included|waterpolo\ ticket\ benefits\ are\ included|waterpolo\ ticket\ benefit\ is\ provided|waterpolo\ ticket\ benefits\ are\ provided|waterpolo\ ticket\ benefit\ \-\ included|waterpolo\ ticket\ benefits\ \-\ included|waterpolo\ ticket\ benefit\ \-\ provided|waterpolo\ ticket\ benefits\ \-\ provided|a\ monthly\ waterpolo\ ticket\ benefit|a\ monthly\ waterpolo\ ticket\ benefits|the\ monthly\ waterpolo\ ticket\ benefit|waterpolo\ ticket\ benefit\ per\ month|waterpolo\ ticket\ benefits\ per\ month|waterpolo\ ticket\ benefit\ per\ year|waterpolo\ ticket\ benefits\ per\ year|waterpolo\ ticket\ benefit\ \(worth\ \$100\)|waterpolo\ ticket\ benefits\ \(worth\ \$100\)|waterpolo\ ticket\ benefit\ \&\ more|waterpolo\ ticket\ benefits\ \&\ more|waterpolo\ ticket\ benefit\ from\ day\ one|waterpolo\ ticket\ benefits\ from\ day\ one|waterpolo\ ticket\ benefit\ for\ every\ employee|waterpolo\ ticket\ benefits\ for\ every\ employee|waterpolo\ ticket\ benefit\ for\ each\ employee|waterpolo\ ticket\ benefits\ for\ each\ employee|waterpolo\ ticket\ benefit\ for\ every\ worker|waterpolo\ ticket\ benefits\ for\ every\ worker|waterpolo\ ticket\ benefit\ for\ each\ worker|waterpolo\ ticket\ benefits\ for\ each\ worker|waterpolo\ ticket\ benefit\ for\ employee|waterpolo\ ticket\ benefits\ for\ employee|waterpolo\ ticket\ benefit\ for\ worker|waterpolo\ ticket\ benefits\ for\ worker|waterpolo\ ticket\ benefit\ for\ all\ the\ staff|waterpolo\ ticket\ benefits\ for\ all\ the\ staff|waterpolo\ ticket\ benefit\ for\ all\ the\ employees|waterpolo\ ticket\ benefits\ for\ all\ the\ employees|waterpolo\ ticket\ benefit\ perks|waterpolo\ ticket\ benefits\ perks|waterpolo\ ticket\ benefit\ weekly|waterpolo\ ticket\ benefits\ weekly|waterpolo\ ticket\ benefit\ \$700|waterpolo\ ticket\ benefits\ \$700|waterpolo\ ticket\ benefit\ \$500|waterpolo\ ticket\ benefits\ \$500|waterpolo\ ticket\ benefit\ worth\ \$950|waterpolo\ ticket\ benefits\ worth\ \$950|waterpolo\ ticket\ benefit\ worth\ \$700|waterpolo\ ticket\ benefits\ worth\ \$700|waterpolo\ ticket\ benefit\ up\ to\ \$700|waterpolo\ ticket\ benefits\ up\ to\ \$700|waterpolo\ ticket\ benefit\ for\ sons|waterpolo\ ticket\ benefits\ for\ sons|waterpolo\ ticket\ benefit\ for\ daughters|waterpolo\ ticket\ benefits\ for\ daughters|waterpolo\ ticket\ benefit\ for\ siblings|waterpolo\ ticket\ benefits\ for\ siblings|waterpolo\ ticket\ benefit\ for\ brothers|waterpolo\ ticket\ benefits\ for\ brothers|waterpolo\ ticket\ benefit\ for\ sisters|waterpolo\ ticket\ benefits\ for\ sisters|waterpolo\ ticket\ benefit\ for\ husbands|waterpolo\ ticket\ benefits\ for\ husbands|waterpolo\ ticket\ benefit\ for\ wives|waterpolo\ ticket\ benefits\ for\ wives|waterpolo\ ticket\ benefit\ for\ grandchildren|waterpolo\ ticket\ benefits\ for\ grandchildren|waterpolo\ ticket\ benefit\ for\ nieces|waterpolo\ ticket\ benefits\ for\ nieces|waterpolo\ ticket\ benefit\ for\ nephews|waterpolo\ ticket\ benefits\ for\ nephews|waterpolo\ ticket\ benefit\ for\ uncles|waterpolo\ ticket\ benefits\ for\ uncles|waterpolo\ ticket\ benefit\ for\ aunts|waterpolo\ ticket\ benefits\ for\ aunts|waterpolo\ ticket\ benefit\ for\ cousins|waterpolo\ ticket\ benefits\ for\ cousins|waterpolo\ ticket\ benefit\ wallet|waterpolo\ ticket\ benefits\ wallet|waterpolo\ ticket\ benefit\ gift|waterpolo\ ticket\ benefits\ gift|waterpolo\ ticket\ benefit\ coupon|waterpolo\ ticket\ benefits\ coupon|waterpolo\ ticket\ benefit\ deal|waterpolo\ ticket\ benefits\ deal|waterpolo\ ticket\ benefit\ credit\ card|waterpolo\ ticket\ benefits\ credit\ card|waterpolo\ ticket\ benefit\ gift\ card|waterpolo\ ticket\ benefits\ gift\ card|waterpolo\ ticket\ benefit\ \$2000|waterpolo\ ticket\ benefits\ \$2000|waterpolo\ ticket\ benefit\ worth\ \$2000|waterpolo\ ticket\ benefits\ worth\ \$2000|waterpolo\ ticket\ benefit\ up\ to\ \$2000|waterpolo\ ticket\ benefits\ up\ to\ \$2000|waterpolo\ ticket\ benefit\ \$325|waterpolo\ ticket\ benefits\ \$325|waterpolo\ ticket\ benefit\ \$375|waterpolo\ ticket\ benefits\ \$375|waterpolo\ ticket\ benefit…|waterpolo\ ticket\ benefits…|waterpolo\ ticket\ benefit\ …|waterpolo\ ticket\ benefits\ …|waterpolo\ ticket\ benefit\-|waterpolo\ ticket\ benefits\-|waterpolo\ ticket\ benefit\ \-|waterpolo\ ticket\ benefits\ \-|waterpolo\ ticket\ benefit–|waterpolo\ ticket\ benefits–|waterpolo\ ticket\ benefit—|waterpolo\ ticket\ benefits—|waterpolo\ ticket\ benefit\ wallet\ for\ employees|waterpolo\ ticket\ benefits\ wallet\ for\ employees|waterpolo\ ticket\ benefit\ wallet\ for\ staff|waterpolo\ ticket\ benefits\ wallet\ for\ staff|waterpolo\ ticket\ benefit\ for\ in\-laws|waterpolo\ ticket\ benefits\ for\ in\-laws|waterpolo\ ticket\ benefit\ for\ stepchildren|waterpolo\ ticket\ benefits\ for\ stepchildren|waterpolo\ ticket\ benefit\ for\ stepkids|waterpolo\ ticket\ benefits\ for\ stepkids|waterpolo\ ticket\ benefit\ for\ foster\ children|waterpolo\ ticket\ benefits\ for\ foster\ children|waterpolo\ ticket\ benefit\ for\ adopted\ children|waterpolo\ ticket\ benefits\ for\ adopted\ children|waterpolo\ ticket\ benefit\ for\ godchildren|waterpolo\ ticket\ benefits\ for\ godchildren|waterpolo\ ticket\ benefit\ for\ grandsons|waterpolo\ ticket\ benefits\ for\ grandsons|waterpolo\ ticket\ benefit\ for\ granddaughters|waterpolo\ ticket\ benefits\ for\ granddaughters|waterpolo\ ticket\ benefit\ for\ great\-grandchildren|waterpolo\ ticket\ benefits\ for\ great\-grandchildren|waterpolo\ ticket\ benefit\ for\ parents\-in\-law|waterpolo\ ticket\ benefits\ for\ parents\-in\-law|waterpolo\ ticket\ benefit\ for\ mothers\-in\-law|waterpolo\ ticket\ benefits\ for\ mothers\-in\-law|waterpolo\ ticket\ benefit\ for\ fathers\-in\-law|waterpolo\ ticket\ benefits\ for\ fathers\-in\-law|waterpolo\ ticket\ benefit\ for\ sisters\-in\-law|waterpolo\ ticket\ benefits\ for\ sisters\-in\-law|waterpolo\ ticket\ benefit\ for\ brothers\-in\-law|waterpolo\ ticket\ benefits\ for\ brothers\-in\-law|waterpolo\ ticket\ benefit\ check|waterpolo\ ticket\ benefits\ check|waterpolo\ ticket\ benefit\ payout|waterpolo\ ticket\ benefits\ payout|waterpolo\ ticket\ benefit\ app|waterpolo\ ticket\ benefits\ app|waterpolo\ ticket\ benefit\ portal|waterpolo\ ticket\ benefits\ portal|waterpolo\ ticket\ benefit\ account|waterpolo\ ticket\ benefits\ account|waterpolo\ ticket\ benefit\ balance|waterpolo\ ticket\ benefits\ balance|waterpolo\ ticket\ benefit\ \$2500|waterpolo\ ticket\ benefits\ \$2500|waterpolo\ ticket\ benefit\ worth\ \$2500|waterpolo\ ticket\ benefits\ worth\ \$2500|waterpolo\ ticket\ benefit\ up\ to\ \$2500|waterpolo\ ticket\ benefits\ up\ to\ \$2500|waterpolo\ ticket\ benefit\ \$100|waterpolo\ ticket\ benefits\ \$100|waterpolo\ ticket\ benefit\ \$425|waterpolo\ ticket\ benefits\ \$425|waterpolo\ ticket\ benefit\ \$475|waterpolo\ ticket\ benefits\ \$475|waterpolo\ ticket\ benefit\ each\ month|waterpolo\ ticket\ benefits\ each\ month|waterpolo\ ticket\ benefit\ every\ month|waterpolo\ ticket\ benefits\ every\ month|waterpolo\ ticket\ benefit\ each\ year|waterpolo\ ticket\ benefits\ each\ year|waterpolo\ ticket\ benefit\ every\ year|waterpolo\ ticket\ benefits\ every\ year|waterpolo\ ticket\ benefit\ each\ week|waterpolo\ ticket\ benefits\ each\ week|waterpolo\ ticket\ benefit\ every\ week|waterpolo\ ticket\ benefits\ every\ week|waterpolo\ ticket\ benefit\ each\ day|waterpolo\ ticket\ benefits\ each\ day|waterpolo\ ticket\ benefit\ every\ day|waterpolo\ ticket\ benefits\ every\ day|waterpolo\ ticket\ benefit\ per\ week|waterpolo\ ticket\ benefits\ per\ week|waterpolo\ ticket\ benefit\ per\ day|waterpolo\ ticket\ benefits\ per\ day|waterpolo\ ticket\ benefit;|waterpolo\ ticket\ benefits;|waterpolo\ ticket\ benefit,|waterpolo\ ticket\ benefits,|waterpolo\ ticket\ benefit\ check\ for\ employees|waterpolo\ ticket\ benefits\ check\ for\ employees|waterpolo\ ticket\ benefit\ account\ for\ staff|waterpolo\ ticket\ benefits\ account\ for\ staff|free\ waterpolo\ ticket\ benefits\ for\ all\ staff|free\ waterpolo\ ticket\ benefit\ for\ all\ employees|free\ waterpolo\ ticket\ benefits\ for\ all\ employees|free\ waterpolo\ ticket\ benefits\ for\ team|free\ waterpolo\ ticket\ benefit\ for\ volunteers|free\ waterpolo\ ticket\ benefits\ for\ volunteers|free\ waterpolo\ ticket\ benefit\ for\ workers|free\ waterpolo\ ticket\ benefits\ for\ workers|free\ waterpolo\ ticket\ benefit\ for\ everyone|free\ waterpolo\ ticket\ benefits\ for\ everyone|free\ waterpolo\ ticket\ benefit\ for\ team\ members|free\ waterpolo\ ticket\ benefits\ for\ team\ members|free\ waterpolo\ ticket\ benefit\ for\ colleagues|free\ waterpolo\ ticket\ benefits\ for\ colleagues|includes\ waterpolo\ ticket\ benefit\ for\ staff|includes\ waterpolo\ ticket\ benefits\ for\ staff|includes\ waterpolo\ ticket\ benefit\ for\ employees|includes\ waterpolo\ ticket\ benefits\ for\ employees|includes\ waterpolo\ ticket\ benefit\ for\ all\ staff|includes\ waterpolo\ ticket\ benefits\ for\ all\ staff|includes\ waterpolo\ ticket\ benefit\ for\ all\ employees|includes\ waterpolo\ ticket\ benefits\ for\ all\ employees|includes\ waterpolo\ ticket\ benefit\ for\ team|includes\ waterpolo\ ticket\ benefits\ for\ team|includes\ waterpolo\ ticket\ benefit\ for\ volunteers|includes\ waterpolo\ ticket\ benefits\ for\ volunteers|includes\ waterpolo\ ticket\ benefit\ for\ workers|includes\ waterpolo\ ticket\ benefits\ for\ workers|includes\ waterpolo\ ticket\ benefit\ for\ everyone|includes\ waterpolo\ ticket\ benefits\ for\ everyone|includes\ waterpolo\ ticket\ benefit\ for\ team\ members|includes\ waterpolo\ ticket\ benefits\ for\ team\ members|includes\ waterpolo\ ticket\ benefit\ for\ colleagues|includes\ waterpolo\ ticket\ benefits\ for\ colleagues|with\ waterpolo\ ticket\ benefit\ for\ staff|with\ waterpolo\ ticket\ benefits\ for\ staff|with\ waterpolo\ ticket\ benefit\ for\ employees|with\ waterpolo\ ticket\ benefits\ for\ employees|with\ waterpolo\ ticket\ benefit\ for\ all\ staff|with\ waterpolo\ ticket\ benefits\ for\ all\ staff|with\ waterpolo\ ticket\ benefit\ for\ all\ employees|with\ waterpolo\ ticket\ benefits\ for\ all\ employees|with\ waterpolo\ ticket\ benefit\ for\ team|with\ waterpolo\ ticket\ benefits\ for\ team|with\ waterpolo\ ticket\ benefit\ for\ volunteers|with\ waterpolo\ ticket\ benefits\ for\ volunteers|with\ waterpolo\ ticket\ benefit\ for\ workers|with\ waterpolo\ ticket\ benefits\ for\ workers|with\ waterpolo\ ticket\ benefit\ for\ everyone|with\ waterpolo\ ticket\ benefits\ for\ everyone|with\ waterpolo\ ticket\ benefit\ for\ team\ members|with\ waterpolo\ ticket\ benefits\ for\ team\ members|with\ waterpolo\ ticket\ benefit\ for\ colleagues|with\ waterpolo\ ticket\ benefits\ for\ colleagues|our\ waterpolo\ ticket\ benefits\ for\ employees|our\ waterpolo\ ticket\ benefit\ for\ all\ staff|our\ waterpolo\ ticket\ benefits\ for\ all\ staff|our\ waterpolo\ ticket\ benefit\ for\ all\ employees|our\ waterpolo\ ticket\ benefits\ for\ all\ employees|our\ waterpolo\ ticket\ benefits\ for\ team|our\ waterpolo\ ticket\ benefit\ for\ volunteers|our\ waterpolo\ ticket\ benefits\ for\ volunteers|our\ waterpolo\ ticket\ benefit\ for\ workers|our\ waterpolo\ ticket\ benefits\ for\ workers|our\ waterpolo\ ticket\ benefit\ for\ everyone|our\ waterpolo\ ticket\ benefits\ for\ everyone|our\ waterpolo\ ticket\ benefit\ for\ team\ members|our\ waterpolo\ ticket\ benefits\ for\ team\ members|our\ waterpolo\ ticket\ benefit\ for\ colleagues|our\ waterpolo\ ticket\ benefits\ for\ colleagues|your\ waterpolo\ ticket\ benefits\ for\ staff|your\ waterpolo\ ticket\ benefit\ for\ employees|your\ waterpolo\ ticket\ benefits\ for\ employees|your\ waterpolo\ ticket\ benefit\ for\ all\ staff|your\ waterpolo\ ticket\ benefits\ for\ all\ staff|your\ waterpolo\ ticket\ benefit\ for\ all\ employees|your\ waterpolo\ ticket\ benefits\ for\ all\ employees|your\ waterpolo\ ticket\ benefit\ for\ team|your\ waterpolo\ ticket\ benefits\ for\ team|your\ waterpolo\ ticket\ benefit\ for\ volunteers|your\ waterpolo\ ticket\ benefits\ for\ volunteers|your\ waterpolo\ ticket\ benefit\ for\ workers|your\ waterpolo\ ticket\ benefits\ for\ workers|your\ waterpolo\ ticket\ benefit\ for\ everyone|your\ waterpolo\ ticket\ benefits\ for\ everyone|your\ waterpolo\ ticket\ benefit\ for\ team\ members|your\ waterpolo\ ticket\ benefits\ for\ team\ members|your\ waterpolo\ ticket\ benefit\ for\ colleagues|your\ waterpolo\ ticket\ benefits\ for\ colleagues|waterpolo\ ticket\ benefit\ for\ widows|waterpolo\ ticket\ benefits\ for\ widows|waterpolo\ ticket\ benefit\ for\ widowers|waterpolo\ ticket\ benefits\ for\ widowers|waterpolo\ ticket\ benefit\ for\ orphans|waterpolo\ ticket\ benefits\ for\ orphans|waterpolo\ ticket\ benefit\ for\ foster\ parents|waterpolo\ ticket\ benefits\ for\ foster\ parents|waterpolo\ ticket\ benefit\ for\ single\ parents|waterpolo\ ticket\ benefits\ for\ single\ parents|waterpolo\ ticket\ benefit\ for\ new\ parents|waterpolo\ ticket\ benefits\ for\ new\ parents|waterpolo\ ticket\ benefit\ for\ expecting\ mothers|waterpolo\ ticket\ benefits\ for\ expecting\ mothers|waterpolo\ ticket\ benefit\ for\ pregnant\ women|waterpolo\ ticket\ benefits\ for\ pregnant\ women|waterpolo\ ticket\ benefit\ helpline|waterpolo\ ticket\ benefits\ helpline|waterpolo\ ticket\ benefit\ hotline|waterpolo\ ticket\ benefits\ hotline|waterpolo\ ticket\ benefit\ center|waterpolo\ ticket\ benefits\ center|waterpolo\ ticket\ benefit\ centre|waterpolo\ ticket\ benefits\ centre|waterpolo\ ticket\ benefit\ office|waterpolo\ ticket\ benefits\ office|waterpolo\ ticket\ benefit\ desk|waterpolo\ ticket\ benefits\ desk|waterpolo\ ticket\ benefit\ line|waterpolo\ ticket\ benefits\ line|waterpolo\ ticket\ benefit\ \$3000|waterpolo\ ticket\ benefits\ \$3000|waterpolo\ ticket\ benefit\ worth\ \$3000|waterpolo\ ticket\ benefits\ worth\ \$3000|waterpolo\ ticket\ benefit\ up\ to\ \$3000|waterpolo\ ticket\ benefits\ up\ to\ \$3000|waterpolo\ ticket\ benefit\ \$525|waterpolo\ ticket\ benefits\ \$525|waterpolo\ ticket\ benefit\ \$575|waterpolo\ ticket\ benefits\ \$575|waterpolo\ ticket\ benefit\ twice\ a\ month|waterpolo\ ticket\ benefits\ twice\ a\ month|waterpolo\ ticket\ benefit\ twice\ a\ year|waterpolo\ ticket\ benefits\ twice\ a\ year|waterpolo\ ticket\ benefit\ once\ a\ month|waterpolo\ ticket\ benefits\ once\ a\ month|waterpolo\ ticket\ benefit\ once\ a\ year|waterpolo\ ticket\ benefits\ once\ a\ year|waterpolo\ ticket\ benefit\.\.|waterpolo\ ticket\ benefits\.\.|free\ waterpolo\-ticket\ benefit|free\ waterpolo\-ticket\ benefits|includes\ waterpolo\-ticket\ benefit|includes\ waterpolo\-ticket\ benefits|with\ waterpolo\-ticket\ benefit|with\ waterpolo\-ticket\ benefits|our\ waterpolo\-ticket\ benefit|our\ waterpolo\-ticket\ benefits|your\ waterpolo\-ticket\ benefit|your\ waterpolo\-ticket\ benefits|a\ waterpolo\-ticket\ benefits|the\ waterpolo\-ticket\ benefit|monthly\ waterpolo\-ticket\ benefit|monthly\ waterpolo\-ticket\ benefits|annual\ waterpolo\-ticket\ benefit|annual\ waterpolo\-ticket\ benefits|generous\ waterpolo\-ticket\ benefit|generous\ waterpolo\-ticket\ benefits|paid\ waterpolo\-ticket\ benefit|paid\ waterpolo\-ticket\ benefits|waterpolo\-ticket\ benefits\ for\ employees|waterpolo\-ticket\ benefits\ for\ all\ staff|waterpolo\-ticket\ benefits\ for\ all\ employees|waterpolo\-ticket\ benefits\ for\ team|waterpolo\-ticket\ benefit\ for\ volunteers|waterpolo\-ticket\ benefits\ for\ volunteers|waterpolo\-ticket\ benefit\ for\ workers|waterpolo\-ticket\ benefits\ for\ workers|waterpolo\-ticket\ benefit\ for\ everyone|waterpolo\-ticket\ benefits\ for\ everyone|waterpolo\-ticket\ benefit\ for\ team\ members|waterpolo\-ticket\ benefits\ for\ team\ members|waterpolo\-ticket\ benefit\ for\ colleagues|waterpolo\-ticket\ benefits\ for\ colleagues|waterpolo\-ticket\ benefit\ for\ contractors|waterpolo\-ticket\ benefits\ for\ contractors|waterpolo\-ticket\ benefit\ for\ interns|waterpolo\-ticket\ benefits\ for\ interns|waterpolo\-ticket\ benefit\ package|waterpolo\-ticket\ benefits\ package|waterpolo\-ticket\ benefit\ scheme|waterpolo\-ticket\ benefits\ scheme|waterpolo\-ticket\ benefit\ policy|waterpolo\-ticket\ benefits\ policy|waterpolo\-ticket\ benefit\ perk|waterpolo\-ticket\ benefits\ perk|waterpolo\-ticket\ benefit\ options|waterpolo\-ticket\ benefits\ options|waterpolo\ ticket\ benefit\ \$3500|waterpolo\ ticket\ benefits\ \$3500|waterpolo\ ticket\ benefit\ worth\ \$3500|waterpolo\ ticket\ benefits\ worth\ \$3500|waterpolo\ ticket\ benefit\ up\ to\ \$3500|waterpolo\ ticket\ benefits\ up\ to\ \$3500|waterpolo\ ticket\ benefit\ \$625|waterpolo\ ticket\ benefits\ \$625|waterpolo\ ticket\ benefit\ \$675|waterpolo\ ticket\ benefits\ \$675|waterpolo\ ticket\ benefit\ for\ stepparents|waterpolo\ ticket\ benefits\ for\ stepparents|waterpolo\ ticket\ benefit\ for\ stepmothers|waterpolo\ ticket\ benefits\ for\ stepmothers|waterpolo\ ticket\ benefit\ for\ stepfathers|waterpolo\ ticket\ benefits\ for\ stepfathers|waterpolo\ ticket\ benefit\ for\ godparents|waterpolo\ ticket\ benefits\ for\ godparents|waterpolo\ ticket\ benefit\ for\ godmothers|waterpolo\ ticket\ benefits\ for\ godmothers|waterpolo\ ticket\ benefit\ for\ godfathers|waterpolo\ ticket\ benefits\ for\ godfathers|waterpolo\ ticket\ benefit\ for\ boyfriends|waterpolo\ ticket\ benefits\ for\ boyfriends|waterpolo\ ticket\ benefit\ for\ girlfriends|waterpolo\ ticket\ benefits\ for\ girlfriends|waterpolo\ ticket\ benefit\ marketplace|waterpolo\ ticket\ benefits\ marketplace|waterpolo\ ticket\ benefit\ store|waterpolo\ ticket\ benefits\ store|waterpolo\ ticket\ benefit\ shop|waterpolo\ ticket\ benefits\ shop|waterpolo\ ticket\ benefit\ catalog|waterpolo\ ticket\ benefits\ catalog|waterpolo\ ticket\ benefit\ catalogue|waterpolo\ ticket\ benefits\ catalogue|waterpolo\ ticket\ benefit\ directory|waterpolo\ ticket\ benefits\ directory|waterpolo\ ticket\ benefit\ guide|waterpolo\ ticket\ benefits\ guide|waterpolo\ ticket\ benefit\ handbook|waterpolo\ ticket\ benefits\ handbook|waterpolo\ ticket\ benefit\ every\ other\ month|waterpolo\ ticket\ benefits\ every\ other\ month|waterpolo\ ticket\ benefit\ every\ other\ year|waterpolo\ ticket\ benefits\ every\ other\ year|waterpolo\ ticket\ benefit\ every\ other\ week|waterpolo\ ticket\ benefits\ every\ other\ week|waterpolo\ ticket\ benefit\ twice\ weekly|waterpolo\ ticket\ benefits\ twice\ weekly|waterpolo\ ticket\ benefit\ twice\ monthly|waterpolo\ ticket\ benefits\ twice\ monthly|waterpolo\ ticket\ benefit\ twice\ yearly|waterpolo\ ticket\ benefits\ twice\ yearly|waterpolo\ ticket\ benefit\ once\ weekly|waterpolo\ ticket\ benefits\ once\ weekly|waterpolo\ ticket\ benefits\.\.\.|"waterpolo\ ticket\ benefit"|"waterpolo\ ticket\ benefits"|'waterpolo\ ticket\ benefit'|'waterpolo\ ticket\ benefits'|“waterpolo\ ticket\ benefit”|“waterpolo\ ticket\ benefits”|‘waterpolo\ ticket\ benefit’|‘waterpolo\ ticket\ benefits’|\[waterpolo\ ticket\ benefit\]|\[waterpolo\ ticket\ benefits\]|\{waterpolo\ ticket\ benefit\}|\{waterpolo\ ticket\ benefits\}|«waterpolo\ ticket\ benefit»|«waterpolo\ ticket\ benefits»|\(waterpolo\ ticket\ benefit|\(waterpolo\ ticket\ benefits|\[waterpolo\ ticket\ benefit|\[waterpolo\ ticket\ benefits|waterpolo​\ ticket\ benefit|waterpolo​\ ticket\ benefits|waterpolo\ ticket\ bene​fit|waterpolo\ ticket\ bene​fits|waterpolo‌\ ticket\ benefit|waterpolo‌\ ticket\ benefits|waterpolo\ ticket\ bene‌fit|waterpolo\ ticket\ bene‌fits|waterpolo‍\ ticket\ benefit|waterpolo‍\ ticket\ benefits|waterpolo\ ticket\ bene‍fit|waterpolo\ ticket\ bene‍fits|waterpolo­\ ticket\ benefit|waterpolo­\ ticket\ benefits|waterpolo\ ticket\ bene­fit|waterpolo\ ticket\ bene­fits|waterpolo⁠\ ticket\ benefit|waterpolo⁠\ ticket\ benefits|waterpolo\ ticket\ bene⁠fit|waterpolo\ ticket\ bene⁠fits|waterpolo﻿\ ticket\ benefit|waterpolo﻿\ ticket\ benefits|waterpolo\ ticket\ bene﻿fit|waterpolo\ ticket\ bene﻿fits|waterpolo\ ticket\ benefit\ \&\ perks|waterpolo\ ticket\ benefits\ \&\ perks|waterpolo\ ticket\ benefit\ \+\ perks|waterpolo\ ticket\ benefits\ \+\ perks|waterpolo\ ticket\ benefit\ \&\ benefits|waterpolo\ ticket\ benefits\ \&\ benefits|waterpolo\ ticket\ benefit\ \+\ benefits|waterpolo\ ticket\ benefits\ \+\ benefits|waterpolo\ ticket\ benefit\ \&\ extras|waterpolo\ ticket\ benefits\ \&\ extras|waterpolo\ ticket\ benefit\ \+\ extras|waterpolo\ ticket\ benefits\ \+\ extras|plus\ waterpolo\ ticket\ benefit|plus\ waterpolo\ ticket\ benefits|plus\ waterpolo\ ticket\ benefit\ program|plus\ waterpolo\ ticket\ benefits\ program|also\ waterpolo\ ticket\ benefit|also\ waterpolo\ ticket\ benefits|also\ waterpolo\ ticket\ benefit\ program|also\ waterpolo\ ticket\ benefits\ program|our\ waterpolo\ ticket\ benefit\ scheme|our\ waterpolo\ ticket\ benefits\ scheme|our\ waterpolo\ ticket\ benefit\ perk|our\ waterpolo\ ticket\ benefits\ perk|your\ waterpolo\ ticket\ benefits\ program|your\ waterpolo\ ticket\ benefits\ plan|your\ waterpolo\ ticket\ benefit\ package|your\ waterpolo\ ticket\ benefits\ package|your\ waterpolo\ ticket\ benefit\ scheme|your\ waterpolo\ ticket\ benefits\ scheme|your\ waterpolo\ ticket\ benefit\ perk|your\ waterpolo\ ticket\ benefits\ perk|the\ waterpolo\ ticket\ benefits\ program|the\ waterpolo\ ticket\ benefits\ scheme|the\ waterpolo\ ticket\ benefits\ perk|a\ waterpolo\ ticket\ benefits\ scheme|a\ waterpolo\ ticket\ benefits\ perk|free\ waterpolo\ ticket\ benefit\ package|free\ waterpolo\ ticket\ benefits\ package|free\ waterpolo\ ticket\ benefit\ scheme|free\ waterpolo\ ticket\ benefits\ scheme|free\ waterpolo\ ticket\ benefit\ perk|free\ waterpolo\ ticket\ benefits\ perk|staff\ waterpolo\ ticket\ benefits\ program|staff\ waterpolo\ ticket\ benefit\ plan|staff\ waterpolo\ ticket\ benefits\ plan|staff\ waterpolo\ ticket\ benefit\ package|staff\ waterpolo\ ticket\ benefits\ package|staff\ waterpolo\ ticket\ benefit\ scheme|staff\ waterpolo\ ticket\ benefits\ scheme|staff\ waterpolo\ ticket\ benefit\ perk|staff\ waterpolo\ ticket\ benefits\ perk|employee\ waterpolo\ ticket\ benefits\ plan|employee\ waterpolo\ ticket\ benefit\ package|employee\ waterpolo\ ticket\ benefits\ package|employee\ waterpolo\ ticket\ benefit\ scheme|employee\ waterpolo\ ticket\ benefits\ scheme|employee\ waterpolo\ ticket\ benefit\ perk|employee\ waterpolo\ ticket\ benefits\ perk|monthly\ waterpolo\ ticket\ benefit\ scheme|monthly\ waterpolo\ ticket\ benefits\ scheme|monthly\ waterpolo\ ticket\ benefit\ perk|monthly\ waterpolo\ ticket\ benefits\ perk|annual\ waterpolo\ ticket\ benefits\ program|annual\ waterpolo\ ticket\ benefits\ plan|annual\ waterpolo\ ticket\ benefits\ package|annual\ waterpolo\ ticket\ benefit\ scheme|annual\ waterpolo\ ticket\ benefits\ scheme|annual\ waterpolo\ ticket\ benefit\ perk|annual\ waterpolo\ ticket\ benefits\ perk|generous\ waterpolo\ ticket\ benefits\ plan|generous\ waterpolo\ ticket\ benefits\ package|generous\ waterpolo\ ticket\ benefit\ scheme|generous\ waterpolo\ ticket\ benefits\ scheme|generous\ waterpolo\ ticket\ benefit\ perk|generous\ waterpolo\ ticket\ benefits\ perk|paid\ waterpolo\ ticket\ benefit\ program|paid\ waterpolo\ ticket\ benefits\ program|paid\ waterpolo\ ticket\ benefit\ plan|paid\ waterpolo\ ticket\ benefits\ plan|paid\ waterpolo\ ticket\ benefit\ package|paid\ waterpolo\ ticket\ benefits\ package|paid\ waterpolo\ ticket\ benefit\ scheme|paid\ waterpolo\ ticket\ benefits\ scheme|paid\ waterpolo\ ticket\ benefit\ perk|paid\ waterpolo\ ticket\ benefits\ perk|includes\ waterpolo\ ticket\ benefit\ program|includes\ waterpolo\ ticket\ benefits\ program|includes\ waterpolo\ ticket\ benefit\ plan|includes\ waterpolo\ ticket\ benefits\ plan|includes\ waterpolo\ ticket\ benefit\ package|includes\ waterpolo\ ticket\ benefits\ package|includes\ waterpolo\ ticket\ benefit\ scheme|includes\ waterpolo\ ticket\ benefits\ scheme|includes\ waterpolo\ ticket\ benefit\ perk|includes\ waterpolo\ ticket\ benefits\ perk|with\ waterpolo\ ticket\ benefit\ program|with\ waterpolo\ ticket\ benefits\ program|with\ waterpolo\ ticket\ benefit\ plan|with\ waterpolo\ ticket\ benefits\ plan|with\ waterpolo\ ticket\ benefit\ package|with\ waterpolo\ ticket\ benefits\ package|with\ waterpolo\ ticket\ benefit\ scheme|with\ waterpolo\ ticket\ benefits\ scheme|with\ waterpolo\ ticket\ benefit\ perk|with\ waterpolo\ ticket\ benefits\ perk|waterpolo\ ticket\ benefit\ for\ fiances|waterpolo\ ticket\ benefits\ for\ fiances|waterpolo\ ticket\ benefit\ for\ fiancees|waterpolo\ ticket\ benefits\ for\ fiancees|waterpolo\ ticket\ benefit\ for\ roommates|waterpolo\ ticket\ benefits\ for\ roommates|waterpolo\ ticket\ benefit\ for\ housemates|waterpolo\ ticket\ benefits\ for\ housemates|waterpolo\ ticket\ benefit\ for\ neighbors|waterpolo\ ticket\ benefits\ for\ neighbors|waterpolo\ ticket\ benefit\ for\ neighbours|waterpolo\ ticket\ benefits\ for\ neighbours|waterpolo\ ticket\ benefit\ for\ guests|waterpolo\ ticket\ benefits\ for\ guests|waterpolo\ ticket\ benefit\ for\ visitors|waterpolo\ ticket\ benefits\ for\ visitors|waterpolo\ ticket\ benefit\ lounge|waterpolo\ ticket\ benefits\ lounge|waterpolo\ ticket\ benefit\ room|waterpolo\ ticket\ benefits\ room|waterpolo\ ticket\ benefit\ space|waterpolo\ ticket\ benefits\ space|waterpolo\ ticket\ benefit\ area|waterpolo\ ticket\ benefits\ area|waterpolo\ ticket\ benefit\ zone|waterpolo\ ticket\ benefits\ zone|waterpolo\ ticket\ benefit\ corner|waterpolo\ ticket\ benefits\ corner|waterpolo\ ticket\ benefit\ hub|waterpolo\ ticket\ benefits\ hub|waterpolo\ ticket\ benefit\ club|waterpolo\ ticket\ benefits\ club|waterpolo\ ticket\ benefit\ \$4000|waterpolo\ ticket\ benefits\ \$4000|waterpolo\ ticket\ benefit\ worth\ \$4000|waterpolo\ ticket\ benefits\ worth\ \$4000|waterpolo\ ticket\ benefit\ up\ to\ \$4000|waterpolo\ ticket\ benefits\ up\ to\ \$4000|waterpolo\ ticket\ benefit\ \$725|waterpolo\ ticket\ benefits\ \$725|waterpolo\ ticket\ benefit\ \$775|waterpolo\ ticket\ benefits\ \$775|waterpolo\ ticket\ benefit\ every\ fortnight|waterpolo\ ticket\ benefits\ every\ fortnight|waterpolo\ ticket\ benefit\ fortnightly|waterpolo\ ticket\ benefits\ fortnightly|waterpolo\ ticket\ benefit\ biweekly|waterpolo\ ticket\ benefits\ biweekly|waterpolo\ ticket\ benefit\ every\ two\ weeks|waterpolo\ ticket\ benefits\ every\ two\ weeks|waterpolo\ ticket\ benefit\ every\ two\ months|waterpolo\ ticket\ benefits\ every\ two\ months|waterpolo\ ticket\ benefit\~|waterpolo\ ticket\ benefits\~|waterpolo\ ticket\ benefit\*|waterpolo\ ticket\ benefits\*|waterpolo\ ticket\ benefit\ for\ landlords|waterpolo\ ticket\ benefits\ for\ landlords|waterpolo\ ticket\ benefit\ for\ landladies|waterpolo\ ticket\ benefits\ for\ landladies|waterpolo\ ticket\ benefit\ for\ tenants|waterpolo\ ticket\ benefits\ for\ tenants|waterpolo\ ticket\ benefit\ for\ renters|waterpolo\ ticket\ benefits\ for\ renters|waterpolo\ ticket\ benefit\ for\ homeowners|waterpolo\ ticket\ benefits\ for\ homeowners|waterpolo\ ticket\ benefit\ for\ residents|waterpolo\ ticket\ benefits\ for\ residents|waterpolo\ ticket\ benefit\ for\ occupants|waterpolo\ ticket\ benefits\ for\ occupants|waterpolo\ ticket\ benefit\ for\ dwellers|waterpolo\ ticket\ benefits\ for\ dwellers|waterpolo\ ticket\ benefit\ for\ lodgers|waterpolo\ ticket\ benefits\ for\ lodgers|waterpolo\ ticket\ benefit\ for\ boarders|waterpolo\ ticket\ benefits\ for\ boarders|waterpolo\ ticket\ benefit\ arena|waterpolo\ ticket\ benefits\ arena|waterpolo\ ticket\ benefit\ stadium|waterpolo\ ticket\ benefits\ stadium|waterpolo\ ticket\ benefit\ venue|waterpolo\ ticket\ benefits\ venue|waterpolo\ ticket\ benefit\ campus|waterpolo\ ticket\ benefits\ campus|waterpolo\ ticket\ benefit\ facility|waterpolo\ ticket\ benefits\ facility|waterpolo\ ticket\ benefit\ complex|waterpolo\ ticket\ benefits\ complex|waterpolo\ ticket\ benefit\ pavilion|waterpolo\ ticket\ benefits\ pavilion|waterpolo\ ticket\ benefit\ terrace|waterpolo\ ticket\ benefits\ terrace|waterpolo\ ticket\ benefit\ balcony|waterpolo\ ticket\ benefits\ balcony|waterpolo\ ticket\ benefit\ deck|waterpolo\ ticket\ benefits\ deck|waterpolo\ ticket\ benefit\ patio|waterpolo\ ticket\ benefits\ patio|waterpolo\ ticket\ benefit\ \$4500|waterpolo\ ticket\ benefits\ \$4500|waterpolo\ ticket\ benefit\ worth\ \$4500|waterpolo\ ticket\ benefits\ worth\ \$4500|waterpolo\ ticket\ benefit\ up\ to\ \$4500|waterpolo\ ticket\ benefits\ up\ to\ \$4500|waterpolo\ ticket\ benefit\ \$825|waterpolo\ ticket\ benefits\ \$825|waterpolo\ ticket\ benefit\ \$875|waterpolo\ ticket\ benefits\ \$875|waterpolo\ ticket\ benefit\ each\ quarter|waterpolo\ ticket\ benefits\ each\ quarter|waterpolo\ ticket\ benefit\ per\ quarter|waterpolo\ ticket\ benefits\ per\ quarter|waterpolo\ ticket\ benefit\ every\ semester|waterpolo\ ticket\ benefits\ every\ semester|waterpolo\ ticket\ benefit\ each\ semester|waterpolo\ ticket\ benefits\ each\ semester|waterpolo\ ticket\ benefit\ per\ semester|waterpolo\ ticket\ benefits\ per\ semester|waterpolo\ ticket\ benefit\ every\ trimester|waterpolo\ ticket\ benefits\ every\ trimester|waterpolo\ ticket\ benefit\^|waterpolo\ ticket\ benefits\^|waterpolo\ ticket\ benefit\#|waterpolo\ ticket\ benefits\#|waterpolo\ ticket\ benefit@|waterpolo\ ticket\ benefits@|•waterpolo\ ticket\ benefit|•waterpolo\ ticket\ benefits|\*\ waterpolo\ ticket\ benefit|\*\ waterpolo\ ticket\ benefits|>\ waterpolo\ ticket\ benefit|>\ waterpolo\ ticket\ benefits|—\ waterpolo\ ticket\ benefit|—\ waterpolo\ ticket\ benefits|–\ waterpolo\ ticket\ benefit|–\ waterpolo\ ticket\ benefits|enjoy\ waterpolo\ ticket\ benefit|enjoy\ waterpolo\ ticket\ benefits|enjoy\ waterpolo\ ticket\ benefit\ program|enjoy\ waterpolo\ ticket\ benefits\ program|get\ waterpolo\ ticket\ benefit|get\ waterpolo\ ticket\ benefits|get\ waterpolo\ ticket\ benefit\ program|get\ waterpolo\ ticket\ benefits\ program|receive\ waterpolo\ ticket\ benefit|receive\ waterpolo\ ticket\ benefits|receive\ waterpolo\ ticket\ benefit\ program|receive\ waterpolo\ ticket\ benefits\ program|offering\ waterpolo\ ticket\ benefit|offering\ waterpolo\ ticket\ benefits|offering\ waterpolo\ ticket\ benefit\ program|offering\ waterpolo\ ticket\ benefits\ program|providing\ waterpolo\ ticket\ benefit|providing\ waterpolo\ ticket\ benefits|providing\ waterpolo\ ticket\ benefit\ program|providing\ waterpolo\ ticket\ benefits\ program|featuring\ waterpolo\ ticket\ benefit|featuring\ waterpolo\ ticket\ benefits|featuring\ waterpolo\ ticket\ benefit\ program|featuring\ waterpolo\ ticket\ benefits\ program|waterpolo\ ticket\ benefit\ \&\ rewards|waterpolo\ ticket\ benefits\ \&\ rewards|waterpolo\ ticket\ benefit\ \+\ rewards|waterpolo\ ticket\ benefits\ \+\ rewards|waterpolo\ ticket\ benefit\ \&\ savings|waterpolo\ ticket\ benefits\ \&\ savings|waterpolo\ ticket\ benefit\ \+\ savings|waterpolo\ ticket\ benefits\ \+\ savings|waterpolo\ ticket\ benefit\ \&\ discounts|waterpolo\ ticket\ benefits\ \&\ discounts|waterpolo\ ticket\ benefit\ \+\ discounts|waterpolo\ ticket\ benefits\ \+\ discounts|‹waterpolo\ ticket\ benefit›|‹waterpolo\ ticket\ benefits›|„waterpolo\ ticket\ benefit“|„waterpolo\ ticket\ benefits“|〈waterpolo\ ticket\ benefit〉|〈waterpolo\ ticket\ benefits〉|​waterpolo\ ticket\ benefit|​waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit​|waterpolo\ ticket\ benefits​|⁠waterpolo\ ticket\ benefit|⁠waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit⁠|waterpolo\ ticket\ benefits⁠|﻿waterpolo\ ticket\ benefit|﻿waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit﻿|waterpolo\ ticket\ benefits﻿|great\ waterpolo\ ticket\ benefit|great\ waterpolo\ ticket\ benefits|great\ waterpolo\ ticket\ benefit\ program|discounted\ waterpolo\ ticket\ benefit|discounted\ waterpolo\ ticket\ benefits|discounted\ waterpolo\ ticket\ benefit\ program|employer\-paid\ waterpolo\ ticket\ benefit|employer\-paid\ waterpolo\ ticket\ benefits|employer\-paid\ waterpolo\ ticket\ benefit\ program|company\-paid\ waterpolo\ ticket\ benefit|company\-paid\ waterpolo\ ticket\ benefits|company\-paid\ waterpolo\ ticket\ benefit\ program|exclusive\ waterpolo\ ticket\ benefit|exclusive\ waterpolo\ ticket\ benefits|exclusive\ waterpolo\ ticket\ benefit\ program|premium\ waterpolo\ ticket\ benefit|premium\ waterpolo\ ticket\ benefits|premium\ waterpolo\ ticket\ benefit\ program|waterpolo\ ticket\ benefit\ after\ probation|waterpolo\ ticket\ benefits\ after\ probation|waterpolo\ ticket\ benefit\ for\ part\-time\ employees|waterpolo\ ticket\ benefits\ for\ part\-time\ employees|waterpolo\ ticket\ benefit\ for\ full\-time\ employees|waterpolo\ ticket\ benefits\ for\ full\-time\ employees|waterpolo\ ticket\ benefit\?\?|waterpolo\ ticket\ benefits\?\?|waterpolo\ ticket\ benefits!\?|waterpolo\ ticket\ benefit\ for\ customers|waterpolo\ ticket\ benefits\ for\ customers|waterpolo\ ticket\ benefit\ for\ clients|waterpolo\ ticket\ benefits\ for\ clients|waterpolo\ ticket\ benefits\ for\ members|waterpolo\ ticket\ benefit\ for\ subscribers|waterpolo\ ticket\ benefits\ for\ subscribers|waterpolo\ ticket\ benefit\ for\ patrons|waterpolo\ ticket\ benefits\ for\ patrons|waterpolo\ ticket\ benefit\ for\ shoppers|waterpolo\ ticket\ benefits\ for\ shoppers|waterpolo\ ticket\ benefit\ for\ buyers|waterpolo\ ticket\ benefits\ for\ buyers|waterpolo\ ticket\ benefit\ for\ users|waterpolo\ ticket\ benefits\ for\ users|waterpolo\ ticket\ benefit\ studio|waterpolo\ ticket\ benefits\ studio|waterpolo\ ticket\ benefit\ gymnasium|waterpolo\ ticket\ benefits\ gymnasium|waterpolo\ ticket\ benefit\ courtyard|waterpolo\ ticket\ benefits\ courtyard|waterpolo\ ticket\ benefit\ garden|waterpolo\ ticket\ benefits\ garden|waterpolo\ ticket\ benefit\ rooftop|waterpolo\ ticket\ benefits\ rooftop|waterpolo\ ticket\ benefit\ clubhouse|waterpolo\ ticket\ benefits\ clubhouse|waterpolo\ ticket\ benefit\ lodge|waterpolo\ ticket\ benefits\ lodge|waterpolo\ ticket\ benefit\ resort|waterpolo\ ticket\ benefits\ resort|waterpolo\ ticket\ benefit\ \$5000|waterpolo\ ticket\ benefits\ \$5000|waterpolo\ ticket\ benefit\ worth\ \$5000|waterpolo\ ticket\ benefits\ worth\ \$5000|waterpolo\ ticket\ benefit\ up\ to\ \$5000|waterpolo\ ticket\ benefits\ up\ to\ \$5000|waterpolo\ ticket\ benefit\ \$925|waterpolo\ ticket\ benefits\ \$925|waterpolo\ ticket\ benefit\ \$975|waterpolo\ ticket\ benefits\ \$975|waterpolo\ ticket\ benefit\ per\ annum|waterpolo\ ticket\ benefits\ per\ annum|waterpolo\ ticket\ benefit\ each\ trimester|waterpolo\ ticket\ benefits\ each\ trimester|waterpolo\ ticket\ benefit\ per\ trimester|waterpolo\ ticket\ benefits\ per\ trimester|waterpolo\ ticket\ benefit\ every\ academic\ year|waterpolo\ ticket\ benefits\ every\ academic\ year|waterpolo\ ticket\ benefit\ each\ academic\ year|waterpolo\ ticket\ benefits\ each\ academic\ year|claim\ waterpolo\ ticket\ benefit|claim\ waterpolo\ ticket\ benefits|redeem\ waterpolo\ ticket\ benefit|redeem\ waterpolo\ ticket\ benefits|unlock\ waterpolo\ ticket\ benefit|unlock\ waterpolo\ ticket\ benefits|access\ waterpolo\ ticket\ benefit|access\ waterpolo\ ticket\ benefits|explore\ waterpolo\ ticket\ benefit|explore\ waterpolo\ ticket\ benefits|discover\ waterpolo\ ticket\ benefit|discover\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ \&\ bonuses|waterpolo\ ticket\ benefits\ \&\ bonuses|waterpolo\ ticket\ benefit\ \+\ bonuses|waterpolo\ ticket\ benefits\ \+\ bonuses|waterpolo\ ticket\ benefit\ \&\ offers|waterpolo\ ticket\ benefits\ \&\ offers|waterpolo\ ticket\ benefit\ \+\ offers|waterpolo\ ticket\ benefits\ \+\ offers|waterpolo\ ticket\ benefit\ \&\ deals|waterpolo\ ticket\ benefits\ \&\ deals|waterpolo\ ticket\ benefit\ \+\ deals|waterpolo\ ticket\ benefits\ \+\ deals|《waterpolo\ ticket\ benefit》|《waterpolo\ ticket\ benefits》|「waterpolo\ ticket\ benefit」|「waterpolo\ ticket\ benefits」|【waterpolo\ ticket\ benefit】|【waterpolo\ ticket\ benefits】|waterpolo\ ticket\ benefit%|waterpolo\ ticket\ benefits%|amazing\ waterpolo\ ticket\ benefit|amazing\ waterpolo\ ticket\ benefits|amazing\ waterpolo\ ticket\ benefit\ program|wonderful\ waterpolo\ ticket\ benefit|wonderful\ waterpolo\ ticket\ benefits|wonderful\ waterpolo\ ticket\ benefit\ program|outstanding\ waterpolo\ ticket\ benefit|outstanding\ waterpolo\ ticket\ benefits|outstanding\ waterpolo\ ticket\ benefit\ program|exceptional\ waterpolo\ ticket\ benefit|exceptional\ waterpolo\ ticket\ benefits|exceptional\ waterpolo\ ticket\ benefit\ program|special\ waterpolo\ ticket\ benefit|special\ waterpolo\ ticket\ benefits|special\ waterpolo\ ticket\ benefit\ program|unique\ waterpolo\ ticket\ benefit|unique\ waterpolo\ ticket\ benefits|unique\ waterpolo\ ticket\ benefit\ program|\$200\ waterpolo\ ticket\ benefit|\$200\ waterpolo\ ticket\ benefits|\$500\ waterpolo\ ticket\ benefit|\$500\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ up\ to\ \$500|waterpolo\ ticket\ benefits\ up\ to\ \$500|waterpolo\ ticket\ benefit\ on\ fridays|waterpolo\ ticket\ benefits\ on\ fridays|waterpolo\ ticket\ benefit\ on\ weekends|waterpolo\ ticket\ benefits\ on\ weekends|waterpolo\ ticket\ benefit\ every\ friday|waterpolo\ ticket\ benefit\ each\ friday|waterpolo\ ticket\ benefit\ for\ athletes|waterpolo\ ticket\ benefits\ for\ athletes|waterpolo\ ticket\ benefit\ for\ players|waterpolo\ ticket\ benefits\ for\ players|waterpolo\ ticket\ benefit\ for\ coaches|waterpolo\ ticket\ benefits\ for\ coaches|waterpolo\ ticket\ benefit\ for\ referees|waterpolo\ ticket\ benefits\ for\ referees|waterpolo\ ticket\ benefit\ for\ spectators|waterpolo\ ticket\ benefits\ for\ spectators|waterpolo\ ticket\ benefit\ for\ fans|waterpolo\ ticket\ benefits\ for\ fans|waterpolo\ ticket\ benefit\ for\ supporters|waterpolo\ ticket\ benefits\ for\ supporters|waterpolo\ ticket\ benefit\ field|waterpolo\ ticket\ benefits\ field|waterpolo\ ticket\ benefit\ court|waterpolo\ ticket\ benefits\ court|waterpolo\ ticket\ benefit\ pitch|waterpolo\ ticket\ benefits\ pitch|waterpolo\ ticket\ benefit\ rink|waterpolo\ ticket\ benefits\ rink|waterpolo\ ticket\ benefit\ pool|waterpolo\ ticket\ benefits\ pool|waterpolo\ ticket\ benefit\ track|waterpolo\ ticket\ benefits\ track|waterpolo\ ticket\ benefit\ trail|waterpolo\ ticket\ benefits\ trail|waterpolo\ ticket\ benefit\ beach|waterpolo\ ticket\ benefits\ beach|waterpolo\ ticket\ benefit\ \$5500|waterpolo\ ticket\ benefits\ \$5500|waterpolo\ ticket\ benefit\ worth\ \$5500|waterpolo\ ticket\ benefits\ worth\ \$5500|waterpolo\ ticket\ benefit\ up\ to\ \$5500|waterpolo\ ticket\ benefits\ up\ to\ \$5500|waterpolo\ ticket\ benefit\ \$1025|waterpolo\ ticket\ benefits\ \$1025|waterpolo\ ticket\ benefit\ \$1075|waterpolo\ ticket\ benefits\ \$1075|waterpolo\ ticket\ benefit\ each\ season|waterpolo\ ticket\ benefits\ each\ season|waterpolo\ ticket\ benefit\ per\ season|waterpolo\ ticket\ benefits\ per\ season|waterpolo\ ticket\ benefit\ every\ term|waterpolo\ ticket\ benefits\ every\ term|waterpolo\ ticket\ benefit\ each\ term|waterpolo\ ticket\ benefits\ each\ term|waterpolo\ ticket\ benefit\ per\ term|waterpolo\ ticket\ benefits\ per\ term|join\ waterpolo\ ticket\ benefit|join\ waterpolo\ ticket\ benefits|try\ waterpolo\ ticket\ benefit|try\ waterpolo\ ticket\ benefits|book\ waterpolo\ ticket\ benefit|book\ waterpolo\ ticket\ benefits|reserve\ waterpolo\ ticket\ benefit|reserve\ waterpolo\ ticket\ benefits|schedule\ waterpolo\ ticket\ benefit|schedule\ waterpolo\ ticket\ benefits|attend\ waterpolo\ ticket\ benefit|attend\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ \&\ prizes|waterpolo\ ticket\ benefits\ \&\ prizes|waterpolo\ ticket\ benefit\ \+\ prizes|waterpolo\ ticket\ benefits\ \+\ prizes|waterpolo\ ticket\ benefit\ \&\ gifts|waterpolo\ ticket\ benefits\ \&\ gifts|waterpolo\ ticket\ benefit\ \+\ gifts|waterpolo\ ticket\ benefits\ \+\ gifts|waterpolo\ ticket\ benefit\ \&\ treats|waterpolo\ ticket\ benefits\ \&\ treats|waterpolo\ ticket\ benefit\ \+\ treats|waterpolo\ ticket\ benefits\ \+\ treats|〔waterpolo\ ticket\ benefit〕|〔waterpolo\ ticket\ benefits〕|『waterpolo\ ticket\ benefit』|『waterpolo\ ticket\ benefits』|waterpolo\ ticket\ benefit_|waterpolo\ ticket\ benefits_|waterpolo\ ticket\ benefit>|waterpolo\ ticket\ benefits>|our\ weekly\ waterpolo\ ticket\ benefit|our\ weekly\ waterpolo\ ticket\ benefits|our\ monthly\ waterpolo\ ticket\ benefit|our\ monthly\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefits\ of\ \$75|weekly\ waterpolo\ ticket\ benefits\ package|waterpolo\ ticket\ benefit\ for\ casual\ staff|waterpolo\ ticket\ benefits\ for\ casual\ staff|waterpolo\ ticket\ benefit\ for\ agency\ staff|waterpolo\ ticket\ benefits\ for\ agency\ staff|waterpolo\ ticket\ benefit\ for\ associates|waterpolo\ ticket\ benefits\ for\ associates|waterpolo\ ticket\ benefit\ for\ consultants|waterpolo\ ticket\ benefits\ for\ consultants|waterpolo\ ticket\ benefit\ for\ bar\ staff|waterpolo\ ticket\ benefits\ for\ bar\ staff|waterpolo\ ticket\ benefit\ for\ leadership|waterpolo\ ticket\ benefits\ for\ leadership|waterpolo\ ticket\ benefit\ for\ supervisors|waterpolo\ ticket\ benefits\ for\ supervisors|waterpolo\ ticket\ benefit\ of\ 200\ dollars|waterpolo\ ticket\ benefits\ of\ 200\ dollars|waterpolo\ ticket\ benefit\ for\ employees\ only|waterpolo\ ticket\ benefits\ for\ employees\ only|waterpolo\ ticket\ benefit\ up\ to\ \$50|waterpolo\ ticket\ benefits\ up\ to\ \$50|waterpolo\ ticket\ benefit\ \$50|waterpolo\ ticket\ benefits\ \$50|waterpolo\ ticket\ benefit\ \-\ free|waterpolo\ ticket\ benefits\ \-\ free|waterpolo\ ticket\ benefit\ starting\ now|waterpolo\ ticket\ benefits\ starting\ now|unlimited\ waterpolo\ ticket\ benefit|unlimited\ waterpolo\ ticket\ benefits|unlimited\ waterpolo\ ticket\ benefit\ program|full\ waterpolo\ ticket\ benefit|full\ waterpolo\ ticket\ benefits|full\ waterpolo\ ticket\ benefit\ program|comprehensive\ waterpolo\ ticket\ benefit|comprehensive\ waterpolo\ ticket\ benefits|comprehensive\ waterpolo\ ticket\ benefit\ program|onsite\ waterpolo\ ticket\ benefit|onsite\ waterpolo\ ticket\ benefits|onsite\ waterpolo\ ticket\ benefit\ program|on\-site\ waterpolo\ ticket\ benefit|on\-site\ waterpolo\ ticket\ benefits|on\-site\ waterpolo\ ticket\ benefit\ program|waterpolo\ ticket\ benefit\ programme|waterpolo\ ticket\ benefits\ programme|waterpolo\ ticket\ benefit\ programmes|waterpolo\ ticket\ benefit\ \(annual\)|waterpolo\ ticket\ benefits\ \(annual\)|waterpolo\ ticket\ benefit\ covered|waterpolo\ ticket\ benefits\ covered|waterpolo\ ticket\ benefit\ upon\ joining|waterpolo\ ticket\ benefits\ upon\ joining|waterpolo\ ticket\ benefit\ on\ joining|waterpolo\ ticket\ benefit\ when\ you\ join|waterpolo\ ticket\ benefit\ program:|waterpolo\ ticket\ benefit\ program\?|waterpolo\ ticket\ benefits\ program:|\*\*waterpolo\ ticket\ benefit\ program\*\*|\*waterpolo\ ticket\ benefit\ program\*|waterpolo\ ticket\ benefit\ deals|waterpolo\ ticket\ benefit\ offers|waterpolo\ ticket\ benefits\ deals|waterpolo\ ticket\ benefits\ offers|waterpolo\ ticket\ benefit\ included\?|waterpolo\ ticket\ benefits\ included\?|waterpolo\ ticket\ benefit\ guaranteed|waterpolo\ ticket\ benefits\ guaranteed|waterpolo\ ticket\ benefit\ on\ us|waterpolo\ ticket\ benefits\ on\ us|waterpolo\ ticket\ benefit\ too|waterpolo\ ticket\ benefits\ too|waterpolo\ ticket\ benefit\ in\ pay|waterpolo\ ticket\ benefits\ in\ pay|waterpolo\ ticket\ benefit\ \(level\ 2\)|waterpolo\ ticket\ benefits\ \(level\ 2\)|waterpolo\ ticket\ benefit\ level\ 2|waterpolo\ ticket\ benefits\ level\ 2|waterpolo\ ticket\ benefit\ \(level\ 3\)|waterpolo\ ticket\ benefit\ level\ 3|waterpolo\ ticket\ benefit\ \(optional\)|waterpolo\ ticket\ benefits\ \(optional\)|waterpolo\ ticket\ benefit\ \(voluntary\)|waterpolo\ ticket\ benefits\ \(voluntary\)|waterpolo\ ticket\ benefit\ \(elective\)|waterpolo\ ticket\ benefits\ \(elective\)|waterpolo\ ticket\ benefit\ \(extra\)|waterpolo\ ticket\ benefits\ \(extra\)|waterpolo\ ticket\ benefit\ \(bonus\)|waterpolo\ ticket\ benefits\ \(bonus\)|waterpolo\ ticket\ benefit\ \(additional\)|waterpolo\ ticket\ benefits\ \(additional\)|waterpolo\ ticket\ benefit\ \(available\)|waterpolo\ ticket\ benefits\ \(available\)|waterpolo\ ticket\ benefit\ \(offered\)|waterpolo\ ticket\ benefits\ \(offered\)|waterpolo\ ticket\ benefit\ \(provided\)|waterpolo\ ticket\ benefits\ \(provided\)|waterpolo\ ticket\ benefit\ \(complimentary\)|waterpolo\ ticket\ benefits\ \(complimentary\)|waterpolo\ ticket\ benefit\ \(free\ of\ charge\)|waterpolo\ ticket\ benefits\ \(free\ of\ charge\)|waterpolo\ ticket\ benefit\ \(at\ no\ cost\)|waterpolo\ ticket\ benefits\ \(at\ no\ cost\)|waterpolo\ ticket\ benefit\ \(where\ applicable\)|waterpolo\ ticket\ benefits\ \(where\ applicable\)|waterpolo\ ticket\ benefit\ \(subject\ to\ availability\)|waterpolo\ ticket\ benefits\ \(subject\ to\ availability\)|waterpolo\ ticket\ benefit\ \(terms\ apply\)|waterpolo\ ticket\ benefits\ \(terms\ apply\)|waterpolo\ ticket\ benefit\ optional|waterpolo\ ticket\ benefits\ optional|optional\ waterpolo\ ticket\ benefit|optional\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ optional\ benefit|waterpolo\ ticket\ optional\ benefits|waterpolo\ ticket\ benefit\ as\ an\ extra|waterpolo\ ticket\ benefits\ as\ an\ extra|waterpolo\ ticket\ benefit\ as\ a\ bonus|waterpolo\ ticket\ benefits\ as\ a\ bonus|waterpolo\ ticket\ benefit\ where\ applicable|waterpolo\ ticket\ benefits\ where\ applicable|waterpolo\ ticket\ benefit\ subject\ to\ availability|waterpolo\ ticket\ benefits\ subject\ to\ availability|waterpolo\ ticket\ benefit\ terms\ apply|waterpolo\ ticket\ benefits\ terms\ apply|waterpolo\ ticket\ benefit\ at\ no\ extra\ cost|waterpolo\ ticket\ benefits\ at\ no\ extra\ cost|waterpolo\ ticket\ benefit\ free\ of\ charge|waterpolo\ ticket\ benefits\ free\ of\ charge|waterpolo\ ticket\ benefit\ at\ no\ charge|waterpolo\ ticket\ benefits\ at\ no\ charge|waterpolo\ ticket\ benefit\ as\ part\ of\ compensation|waterpolo\ ticket\ benefits\ as\ part\ of\ compensation|waterpolo\ ticket\ benefit\ available\ now|waterpolo\ ticket\ benefits\ available\ now|waterpolo\ ticket\ benefit\ to\ employees|waterpolo\ ticket\ benefits\ to\ employees|waterpolo\ ticket\ benefit\ offering|waterpolo\ ticket\ benefits\ offering|waterpolo\ ticket\ benefit\ as\ well|waterpolo\ ticket\ benefits\ as\ well|waterpolo\ ticket\ benefit\ daily|waterpolo\ ticket\ benefits\ daily|waterpolo\ ticket\ benefit\ at\ work|waterpolo\ ticket\ benefits\ at\ work|waterpolo\ ticket\ benefit\ on\ site|waterpolo\ ticket\ benefits\ on\ site|waterpolo\ ticket\ benefit\ program\ at\ work|waterpolo\ ticket\ benefit\ program\ on\ site|waterpolo\ ticket\ benefit—included|waterpolo\ ticket\ benefits—included|waterpolo\ ticket\ benefit\ \&\ program|waterpolo\ ticket\ benefits\ \&\ program|waterpolo\ ticket\ benefit\ \(no\ cost\)|waterpolo\ ticket\ benefits\ \(no\ cost\)|waterpolo\ ticket\ benefit\ for\ the\ season|waterpolo\ ticket\ benefits\ for\ the\ season|waterpolo\ ticket\ benefit\ annual|waterpolo\ ticket\ benefits\ annual|eligible\ for\ waterpolo\ ticket\ benefit|eligible\ for\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ eligible|waterpolo\ ticket\ benefits\ eligible|free\ waterpolo\ ticket\ benefit\ \(optional\)|free\ waterpolo\ ticket\ benefits\ \(optional\)|waterpolo\ ticket\ benefit\ \(perk\)|waterpolo\ ticket\ benefits\ \(perk\)|waterpolo\ ticket\ benefit\ \(yearly\)|waterpolo\ ticket\ benefits\ \(yearly\)|waterpolo\ ticket\ benefit\ \(seasonal\)|waterpolo\ ticket\ benefits\ \(seasonal\)|waterpolo\ ticket\ benefit\ \(unlimited\)|waterpolo\ ticket\ benefits\ \(unlimited\)|waterpolo\ ticket\ benefit\ \(for\ all\)|waterpolo\ ticket\ benefits\ \(for\ all\)|waterpolo\ ticket\ benefit\ \(season\)|waterpolo\ ticket\ benefits\ \(season\)|waterpolo\ ticket\ benefit\ for\ cousin|waterpolo\ ticket\ benefits\ for\ cousin|waterpolo\ ticket\ benefit\ for\ son|waterpolo\ ticket\ benefits\ for\ son|waterpolo\ ticket\ benefit\ for\ daughter|waterpolo\ ticket\ benefits\ for\ daughter|waterpolo\ ticket\ benefit\ for\ brother|waterpolo\ ticket\ benefits\ for\ brother|waterpolo\ ticket\ benefit\ for\ sister|waterpolo\ ticket\ benefits\ for\ sister|waterpolo\ ticket\ benefit\ for\ husband|waterpolo\ ticket\ benefits\ for\ husband|waterpolo\ ticket\ benefit\ for\ wife|waterpolo\ ticket\ benefits\ for\ wife|waterpolo\ ticket\ benefit\ for\ niece|waterpolo\ ticket\ benefits\ for\ niece|waterpolo\ ticket\ benefit\ for\ nephew|waterpolo\ ticket\ benefits\ for\ nephew|waterpolo\ ticket\ benefit\ for\ uncle|waterpolo\ ticket\ benefits\ for\ uncle|waterpolo\ ticket\ benefit\ for\ aunt|waterpolo\ ticket\ benefits\ for\ aunt|waterpolo\ ticket\ benefit\ for\ grandchild|waterpolo\ ticket\ benefits\ for\ grandchild|waterpolo\ ticket\ benefit\ for\ sibling|waterpolo\ ticket\ benefits\ for\ sibling|waterpolo\ ticket\ benefit\ for\ parent|waterpolo\ ticket\ benefits\ for\ parent|waterpolo\ ticket\ benefit\ for\ mother|waterpolo\ ticket\ benefits\ for\ mother|waterpolo\ ticket\ benefit\ for\ father|waterpolo\ ticket\ benefits\ for\ father|waterpolo\ ticket\ benefit\ for\ child|waterpolo\ ticket\ benefits\ for\ child|waterpolo\ ticket\ benefit\ for\ spouse|waterpolo\ ticket\ benefits\ for\ spouse|waterpolo\ ticket\ benefit\ for\ partner|waterpolo\ ticket\ benefits\ for\ partner|waterpolo\ ticket\ benefit\ for\ dependent|waterpolo\ ticket\ benefits\ for\ dependent|waterpolo\ ticket\ benefit\ for\ retiree|waterpolo\ ticket\ benefits\ for\ retiree|waterpolo\ ticket\ benefit\ for\ veteran|waterpolo\ ticket\ benefits\ for\ veteran|waterpolo\ ticket\ benefit\ for\ senior|waterpolo\ ticket\ benefits\ for\ senior|waterpolo\ ticket\ benefit\ for\ grandparent|waterpolo\ ticket\ benefits\ for\ grandparent|waterpolo\ ticket\ benefit\ for\ toddler|waterpolo\ ticket\ benefits\ for\ toddler|waterpolo\ ticket\ benefit\ for\ infant|waterpolo\ ticket\ benefits\ for\ infant|waterpolo\ ticket\ benefit\ for\ baby|waterpolo\ ticket\ benefits\ for\ baby|waterpolo\ ticket\ benefit\ for\ teen|waterpolo\ ticket\ benefits\ for\ teen|waterpolo\ ticket\ benefit\ for\ teenager|waterpolo\ ticket\ benefits\ for\ teenager|waterpolo\ ticket\ benefit\ for\ adult|waterpolo\ ticket\ benefits\ for\ adult|waterpolo\ ticket\ benefit\ for\ woman|waterpolo\ ticket\ benefits\ for\ woman|waterpolo\ ticket\ benefit\ for\ man|waterpolo\ ticket\ benefits\ for\ man|waterpolo\ ticket\ benefit\ for\ girl|waterpolo\ ticket\ benefits\ for\ girl|waterpolo\ ticket\ benefit\ for\ boy|waterpolo\ ticket\ benefits\ for\ boy|waterpolo\ ticket\ benefit\ for\ your\ family|waterpolo\ ticket\ benefits\ for\ your\ family|waterpolo\ ticket\ benefit\ for\ family|waterpolo\ ticket\ benefits\ for\ family|waterpolo\ ticket\ benefit\ for\ your\ friends|waterpolo\ ticket\ benefits\ for\ your\ friends|waterpolo\ ticket\ benefit\ program\ included|waterpolo\ ticket\ benefits\ program\ included|waterpolo\ ticket\ benefit\ package\ included|waterpolo\ ticket\ benefits\ package\ included|waterpolo\ ticket\ benefit\ plan\ included|waterpolo\ ticket\ benefits\ plan\ included|waterpolo\ ticket\ benefit\ for\ coworkers|waterpolo\ ticket\ benefits\ for\ coworkers|waterpolo\ ticket\ benefit\ for\ co\-workers|waterpolo\ ticket\ benefits\ for\ co\-workers|waterpolo\ ticket\ benefit\ for\ coworker|waterpolo\ ticket\ benefits\ for\ coworker|waterpolo\ ticket\ benefit\ tomorrow|waterpolo\ ticket\ benefits\ tomorrow|waterpolo\ ticket\ benefit\ forever|waterpolo\ ticket\ benefits\ forever|waterpolo\ ticket\ benefit\ plus|waterpolo\ ticket\ benefits\ plus|waterpolo\ ticket\ benefit\ tonight|waterpolo\ ticket\ benefits\ tonight|waterpolo\ ticket\ benefit\ always|waterpolo\ ticket\ benefits\ always|waterpolo\ ticket\ benefit\ gym|waterpolo\ ticket\ benefits\ gym|waterpolo\ ticket\ benefit\ \(gym\)|waterpolo\ ticket\ benefits\ \(gym\)|waterpolo\ ticket\ benefit\ for\ friend|waterpolo\ ticket\ benefits\ for\ friend|waterpolo\ ticket\ benefit\ for\ friends|waterpolo\ ticket\ benefits\ for\ friends|waterpolo\ ticket\ benefit\ for\ grandma|waterpolo\ ticket\ benefits\ for\ grandma|waterpolo\ ticket\ benefit\ for\ grandpa|waterpolo\ ticket\ benefits\ for\ grandpa|waterpolo\ ticket\ benefit\ for\ roommate|waterpolo\ ticket\ benefits\ for\ roommate|waterpolo\ ticket\ benefit\ for\ boyfriend|waterpolo\ ticket\ benefits\ for\ boyfriend|waterpolo\ ticket\ benefit\ for\ girlfriend|waterpolo\ ticket\ benefits\ for\ girlfriend|waterpolo\ ticket\ benefit\ of\ \$650|waterpolo\ ticket\ benefits\ of\ \$650|waterpolo\ ticket\ benefit\ worth\ \$650|waterpolo\ ticket\ benefits\ worth\ \$650|waterpolo\ ticket\ benefit\ up\ to\ \$650|waterpolo\ ticket\ benefits\ up\ to\ \$650|waterpolo\ ticket\ benefit\ \$650|waterpolo\ ticket\ benefits\ \$650|waterpolo\ ticket\ benefit\ of\ \$750|waterpolo\ ticket\ benefits\ of\ \$750|waterpolo\ ticket\ benefit\ worth\ \$750|waterpolo\ ticket\ benefits\ worth\ \$750|waterpolo\ ticket\ benefit\ up\ to\ \$750|waterpolo\ ticket\ benefits\ up\ to\ \$750|waterpolo\ ticket\ benefit\ \$750|waterpolo\ ticket\ benefits\ \$750|waterpolo\ ticket\ benefit\ of\ \$850|waterpolo\ ticket\ benefits\ of\ \$850|waterpolo\ ticket\ benefit\ worth\ \$850|waterpolo\ ticket\ benefits\ worth\ \$850|waterpolo\ ticket\ benefit\ up\ to\ \$850|waterpolo\ ticket\ benefits\ up\ to\ \$850|waterpolo\ ticket\ benefit\ \$850|waterpolo\ ticket\ benefits\ \$850|waterpolo\ ticket\ benefit\ \(pool\)|waterpolo\ ticket\ benefits\ \(pool\)|waterpolo\ ticket\ benefit\ \(court\)|waterpolo\ ticket\ benefits\ \(court\)|waterpolo\ ticket\ benefit\ \(field\)|waterpolo\ ticket\ benefits\ \(field\)|waterpolo\ ticket\ benefit\ \(track\)|waterpolo\ ticket\ benefits\ \(track\)|waterpolo\ ticket\ benefit\ \(rink\)|waterpolo\ ticket\ benefits\ \(rink\)|waterpolo\ ticket\ benefit\ \(studio\)|waterpolo\ ticket\ benefits\ \(studio\)|waterpolo\ ticket\ benefit"|waterpolo\ ticket\ benefits"|waterpolo\ ticket\ benefit'|waterpolo\ ticket\ benefits'|waterpolo\ ticket\ benefit\]|waterpolo\ ticket\ benefits\]|waterpolo\ ticket\ benefit\}|waterpolo\ ticket\ benefits\}|waterpolo\ ticket\ benefit”|waterpolo\ ticket\ benefits”|waterpolo\ ticket\ benefit’|waterpolo\ ticket\ benefits’|waterpolo\ ticket\ benefit»|waterpolo\ ticket\ benefits»|employer\ waterpolo\ ticket\ benefit|employer\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ paid|waterpolo\ ticket\ benefits\ paid|waterpolo\ ticket\ benefit\ quarterly|waterpolo\ ticket\ benefits\ quarterly|waterpolo\ ticket\ benefit\ 2x\ a\ month|waterpolo\ ticket\ benefits\ 2x\ a\ month|waterpolo\ ticket\ benefit\ 2x\ per\ month|waterpolo\ ticket\ benefits\ 2x\ per\ month|waterpolo\ ticket\ benefit\ 2x\ monthly|waterpolo\ ticket\ benefits\ 2x\ monthly|\-\ waterpolo\ ticket\ benefit|\-\ waterpolo\ ticket\ benefits|•\ waterpolo\ ticket\ benefit|•\ waterpolo\ ticket\ benefits|·\ waterpolo\ ticket\ benefit|·\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ —|waterpolo\ ticket\ benefits\ —|waterpolo\ ticket\ benefit\ •|waterpolo\ ticket\ benefits\ •|waterpolo\ ticket\ benefit\ \(sauna\)|waterpolo\ ticket\ benefits\ \(sauna\)|waterpolo\ ticket\ benefit\ \(spa\)|waterpolo\ ticket\ benefits\ \(spa\)|waterpolo\ ticket\ benefit\ sauna|waterpolo\ ticket\ benefits\ sauna|waterpolo\ ticket\ benefit\ spa|waterpolo\ ticket\ benefits\ spa|waterpolo\ ticket\ benefit\ for\ pets|waterpolo\ ticket\ benefits\ for\ pets|waterpolo\ ticket\ benefit\ for\ pet|waterpolo\ ticket\ benefits\ for\ pet|waterpolo\ ticket\ benefit\ plus\ perks|waterpolo\ ticket\ benefits\ plus\ perks|waterpolo\ ticket\ benefit\ plus\ benefits|waterpolo\ ticket\ benefits\ plus\ benefits|waterpolo\ ticket\ benefit\ plus\ extras|waterpolo\ ticket\ benefits\ plus\ extras|waterpolo\ ticket\ benefit\ plus\ rewards|waterpolo\ ticket\ benefits\ plus\ rewards|waterpolo\ ticket\ benefit\ plus\ bonuses|waterpolo\ ticket\ benefits\ plus\ bonuses|waterpolo\ ticket\ benefit\ of\ \$450|waterpolo\ ticket\ benefits\ of\ \$450|waterpolo\ ticket\ benefit\ worth\ \$450|waterpolo\ ticket\ benefits\ worth\ \$450|waterpolo\ ticket\ benefit\ up\ to\ \$450|waterpolo\ ticket\ benefits\ up\ to\ \$450|waterpolo\ ticket\ benefit\ \$450|waterpolo\ ticket\ benefits\ \$450|waterpolo\ ticket\ benefit\ of\ \$550|waterpolo\ ticket\ benefits\ of\ \$550|waterpolo\ ticket\ benefit\ worth\ \$550|waterpolo\ ticket\ benefits\ worth\ \$550|waterpolo\ ticket\ benefit\ up\ to\ \$550|waterpolo\ ticket\ benefits\ up\ to\ \$550|waterpolo\ ticket\ benefit\ \$550|waterpolo\ ticket\ benefits\ \$550|waterpolo\ ticket\ benefit\ of\ \$350|waterpolo\ ticket\ benefits\ of\ \$350|waterpolo\ ticket\ benefit\ worth\ \$350|waterpolo\ ticket\ benefits\ worth\ \$350|waterpolo\ ticket\ benefit\ up\ to\ \$350|waterpolo\ ticket\ benefits\ up\ to\ \$350|waterpolo\ ticket\ benefit\ \$350|waterpolo\ ticket\ benefits\ \$350|\$350\ waterpolo\ ticket\ benefit|\$350\ waterpolo\ ticket\ benefits|up\ to\ \$350\ waterpolo\ ticket\ benefit|up\ to\ \$350\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ of\ \$1050|waterpolo\ ticket\ benefits\ of\ \$1050|waterpolo\ ticket\ benefit\ worth\ \$1050|waterpolo\ ticket\ benefits\ worth\ \$1050|waterpolo\ ticket\ benefit\ up\ to\ \$1050|waterpolo\ ticket\ benefits\ up\ to\ \$1050|waterpolo\ ticket\ benefit\ \$1050|waterpolo\ ticket\ benefits\ \$1050|\$1050\ waterpolo\ ticket\ benefit|\$1050\ waterpolo\ ticket\ benefits|up\ to\ \$1050\ waterpolo\ ticket\ benefit|up\ to\ \$1050\ waterpolo\ ticket\ benefits|waterpolo\ ticket\ benefit\ for\ dogs|waterpolo\ ticket\ benefits\ for\ dogs|waterpolo\ ticket\ benefit\ for\ cats|waterpolo\ ticket\ benefits\ for\ cats|waterpolo\ ticket\ benefit\ for\ pet\ owners|waterpolo\ ticket\ benefits\ for\ pet\ owners|waterpolo\ ticket\ benefit\ \(dogs\)|waterpolo\ ticket\ benefits\ \(dogs\)|waterpolo\ ticket\ benefit\ \(cats\)|waterpolo\ ticket\ benefits\ \(cats\)|waterpolo\ ticket\ benefit\ 3x\ a\ month|waterpolo\ ticket\ benefits\ 3x\ a\ month|waterpolo\ ticket\ benefit\ 3x\ per\ month|waterpolo\ ticket\ benefits\ 3x\ per\ month|waterpolo\ ticket\ benefit\ 3x\ monthly|waterpolo\ ticket\ benefits\ 3x\ monthly|waterpolo\ ticket\ benefit\ twice\ per\ month|waterpolo\ ticket\ benefits\ twice\ per\ month|waterpolo\ ticket\ benefit\ once\ per\ month|waterpolo\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
