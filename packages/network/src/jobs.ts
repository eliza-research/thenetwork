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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\ program|trinquete\ ticket\ provided\ benefit|trinquete\ ticket\ allowance\ benefit|trinquete\ ticket\ stipend\ benefit|trinquete\ ticket\ coverage\ benefit|trinquete\ ticket\ perk\ benefit\ program|trinquete\ ticket\ access\ benefit\ program|trinquete\ ticket\ benefit\ provided|employee\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ included|trinquete\ ticket\ benefit\ package|includes\ trinquete\ ticket\ benefit|free\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\-program|trinquete\-ticket\ benefit\-program|trinquete\ ticket\ benefit\ plan|trinquete\ ticket\ benefit\ offered|trinquete\ ticket\ benefits\ program|trinquete\ ticket\-benefit|trinquete\-ticket\ benefit|trinquete\-ticket\-benefit|trinquete\ ticket\-benefit\ program|trinquete\ ticket\ benefits\ package|employee\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefits\ included|trinquete\-ticket\ benefits|trinquete\ ticket\ benefits\ plan|trinquete\ ticket\ benefits\ offered|includes\ trinquete\ ticket\ benefits|free\ trinquete\ ticket\ benefits|a\ trinquete\ ticket\ benefit|the\ trinquete\ ticket\ benefit|\(trinquete\ ticket\ benefit\)|trinquete\ ticket\ benefit\?|trinquete\ ticket\ benefit:|trinquete–ticket\ benefit|a\ trinquete\ ticket\ benefits|the\ trinquete\ ticket\ benefits|free\ trinquete\ ticket\ benefits\ program|free\ trinquete\ ticket\ benefit\ program|trinquete\ ticket\ benefit\ available|trinquete\ ticket\ benefits\ available|our\ trinquete\ ticket\ benefit|with\ trinquete\ ticket\ benefit|trinquete\ ticket–benefit|trinquete\ ticket\ benefit\ for\ employees|trinquete\ ticket\ benefits\ for\ employees|trinquete\ ticket\ benefit\ for\ staff|trinquete\ ticket\ benefits\ for\ staff|trinquete\ ticket\ benefit\ for\ all\ staff|trinquete\ ticket\ benefits\ for\ all\ staff|trinquete—ticket\ benefit|trinquete\ ticket—benefit|trinquete—ticket\ benefits|trinquete\ ticket—benefits|trinquete–ticket\ benefits|trinquete\ ticket–benefits|trinquete\ ticket\-benefits|trinquete\-ticket\-benefits|trinquete\ ticket\-benefits\ program|trinquete\-ticket\ benefits\ program|trinquete\ ticket\ benefit\ for\ all\ employees|trinquete\ ticket\ benefits\ for\ all\ employees|trinquete\-ticket\ benefit\ program|trinquete\-ticket\ benefit\ plan|trinquete\-ticket\ benefits\ plan|trinquete\ ticket\ benefit\ programs|trinquete\ ticket\ benefits\ programs|trinquete\ ticket\ benefits\-program|trinquete–ticket\ benefit\ program|trinquete—ticket\ benefit\ program|a\ trinquete\ ticket\ benefit\ program|the\ trinquete\ ticket\ benefit\ program|a\ trinquete\ ticket\ benefits\ program|trinquete–ticket–benefit|trinquete–ticket–benefits|trinquete—ticket—benefit|trinquete\ ticket\ benefit\ for\ team|trinquete\ ticket\ benefits\ for\ team|trinquete\ ticket\ benefit\ for\ the\ team|trinquete\ ticket\ benefits\ for\ the\ team|including\ trinquete\ ticket\ benefit|including\ trinquete\ ticket\ benefits|includes\ a\ trinquete\ ticket\ benefit|includes\ the\ trinquete\ ticket\ benefit|including\ a\ trinquete\ ticket\ benefit|including\ the\ trinquete\ ticket\ benefit|your\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\ packages|trinquete\ ticket\ benefit\ plans|trinquete\ ticket\ benefits\ packages|trinquete\ ticket\ benefits\ plans|trinquete\ ticket\ benefit\ for\ everyone|trinquete\ ticket\ benefits\ for\ everyone|trinquete\ ticket\ benefit\ for\ members|trinquete\ ticket\ benefit\ for\ workers|trinquete—ticket—benefits|trinquete\ ticket\ benefit\ for\ colleagues|trinquete\ ticket\ benefits\ for\ colleagues|trinquete\ ticket\ benefit\ for\ teammates|trinquete\ ticket\ benefits\ for\ teammates|trinquete\ ticket\ benefits\ for\ workers|trinquete\ ticket\ benefit\ for\ all\ workers|trinquete\ ticket\ benefit\ for\ personnel|trinquete\ ticket\ benefits\ for\ personnel|trinquete\ ticket\ benefit\ for\ all\ members|trinquete\ ticket\ benefit\ program\ for\ employees|trinquete\ ticket\ benefits\ program\ for\ employees|trinquete\ ticket\ benefit\ plan\ for\ staff|trinquete\ ticket\ benefits\ plan\ for\ staff|trinquete\ ticket\ benefit\ program\ for\ staff|trinquete\ ticket\ benefit\ plan\ for\ employees|trinquete\ ticket\ benefits\ program\ for\ staff|trinquete\ ticket\ benefits\ plan\ for\ employees|trinquete\ ticket\ benefit\ for\ our\ staff|trinquete\ ticket\ benefits\ for\ our\ staff|trinquete\ ticket\ benefit\ for\ our\ team|trinquete\ ticket\ benefits\ for\ our\ team|trinquete\ ticket\ benefit\ for\ our\ employees|employee\ trinquete\ ticket\ benefit\ program|employee\ trinquete\ ticket\ benefits\ program|employee\ trinquete\ ticket\ benefit\ plan|employees\ trinquete\ ticket\ benefit\ program|staff\ trinquete\ ticket\ benefit\ program|monthly\ trinquete\ ticket\ benefit|monthly\ trinquete\ ticket\ benefits|monthly\ trinquete\ ticket\ benefit\ program|monthly\ trinquete\ ticket\ benefits\ program|monthly\ trinquete\ ticket\ benefit\ plan|monthly\ trinquete\ ticket\ benefits\ plan|free\ trinquete\ ticket\ benefit\ plan|free\ trinquete\ ticket\ benefits\ plan|trinquete\ ticket\ benefit\ plan\ provided|trinquete\ ticket\ benefits\ plan\ provided|trinquete\ ticket\ benefit\ program\ provided|trinquete\ ticket\ benefit\ package\ provided|our\ trinquete\ ticket\ benefits|trinquete\-ticket\ benefit\ for\ staff|trinquete\-ticket\ benefits\ for\ staff|trinquete\-ticket\ benefit\ for\ employees|trinquete\-ticket\ benefit\ for\ team|trinquete\-ticket\ benefit\ for\ all\ employees|trinquete\-ticket\ benefit\ for\ all\ staff|trinquete\ ticket\ benefit\ for\ contractors|trinquete\ ticket\ benefits\ for\ contractors|trinquete\ ticket\ benefit\ scheme|trinquete\ ticket\ benefits\ scheme|a\ trinquete\-ticket\-benefit|a\ trinquete\-ticket\ benefit|a\ trinquete\ ticket\-benefit|the\ trinquete\-ticket\-benefit|the\ trinquete\-ticket\ benefits|the\ trinquete\ ticket\-benefits|the\ trinquete\-ticket\-benefits|trinquete\-ticket\ benefits\ programs|trinquete\-ticket\-benefits\ programs|trinquete\ ticket\-benefits\ programs|annual\ trinquete\ ticket\ benefit|annual\ trinquete\ ticket\ benefits|annual\ trinquete\ ticket\ benefit\ program|annual\ trinquete\ ticket\ benefit\ plan|trinquete\ ticket\ benefit\ for\ interns|trinquete\ ticket\ benefits\ for\ interns|trinquete\ ticket\ benefit\ program\ for\ interns|generous\ trinquete\ ticket\ benefit|generous\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ for\ you|trinquete\ ticket\ benefits\ for\ you|with\ a\ trinquete\ ticket\ benefit|with\ a\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ program\ for\ team|trinquete\ ticket\ benefits\ program\ for\ team|trinquete\ ticket\ benefit\ plan\ for\ team|trinquete\ ticket\ benefits\ plan\ for\ team|trinquete\ ticket\ benefit\ program\ for\ the\ team|trinquete\ ticket\ benefit\ plan\ for\ the\ team|trinquete\ ticket\ benefit\ program\ for\ our\ team|trinquete\ ticket\ benefit\ plan\ for\ our\ team|trinquete\ ticket\ benefit\ package\ for\ team|trinquete\ ticket\ benefits\ package\ for\ team|trinquete\ ticket\ benefit\ programs\ for\ team|trinquete\ ticket\ benefit\ plans\ for\ team|trinquete\ ticket\ benefit\ for\ new\ hires|trinquete\ ticket\ benefits\ for\ new\ hires|trinquete\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ trinquete\ ticket\ benefit|quarterly\ trinquete\ ticket\ benefits|quarterly\ trinquete\ ticket\ benefit\ program|quarterly\ trinquete\ ticket\ benefit\ plan|trinquete\ tickets\ benefit|trinquete\ tickets\ benefits|trinquete\ ticket\ benefit\ monthly|trinquete\ ticket\ benefits\ monthly|wellness\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\.\.\.|trinquete\ ticket\ benefit\ program\ for\ all\ employees|trinquete\ ticket\ benefit\ plan\ for\ all\ staff|trinquete\ ticket\ benefit\ package\ for\ employees|trinquete\ ticket\ benefit\ program\ for\ contractors|trinquete\ ticket\ benefit\ scheme\ for\ employees|trinquete\ ticket\ benefit\ for\ all\ team\ members|trinquete\ ticket\ benefit\ available\ for\ employees|trinquete\ ticket\ benefit\ included\ for\ staff|trinquete\ ticket\ benefit\ stipend|trinquete\ ticket\ benefit\ of\ \$100|trinquete\ ticket\ benefits\ program\ for\ all\ employees|trinquete\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ trinquete\ ticket\ benefit|free\ monthly\ trinquete\ ticket\ benefits|monthly\ free\ trinquete\ ticket\ benefit|free\ weekly\ trinquete\ ticket\ benefit|free\ annual\ trinquete\ ticket\ benefit|free\ quarterly\ trinquete\ ticket\ benefit|weekly\ trinquete\ ticket\ benefit|weekly\ trinquete\ ticket\ benefits|daily\ trinquete\ ticket\ benefit|daily\ trinquete\ ticket\ benefits|generous\ trinquete\ ticket\ benefit\ program|generous\ trinquete\ ticket\ benefits\ program|generous\ trinquete\ ticket\ benefit\ plan|generous\ trinquete\ ticket\ benefit\ package|monthly\ trinquete\ ticket\ benefit\ package|monthly\ trinquete\ ticket\ benefits\ package|annual\ trinquete\ ticket\ benefit\ package|quarterly\ trinquete\ ticket\ benefit\ package|weekly\ trinquete\ ticket\ benefit\ package|monthly\ trinquete\ ticket\ stipend\ benefit|trinquete\ ticket\ benefit\ entitlement|trinquete\ ticket\ benefits\ entitlement|trinquete\ ticket\ benefit\ offer|trinquete\ ticket\ benefits\ offer|trinquete\ ticket\ benefit\ perk|trinquete\ ticket\ benefits\ perk|trinquete\ ticket\ benefit\ available\ for\ staff|trinquete\ ticket\ benefit\ \(included\)|trinquete\ ticket\ benefits\ \(included\)|free\ trinquete\ ticket\ benefit\ for\ staff|free\ trinquete\ ticket\ benefits\ for\ staff|free\ trinquete\ ticket\ benefit\ for\ employees|free\ trinquete\ ticket\ benefits\ for\ employees|free\ trinquete\ ticket\ benefit\ for\ team|free\ trinquete\ ticket\ benefit\ for\ all\ staff|free\ trinquete\ ticket\ benefit\ for\ our\ staff|free\ trinquete\ ticket\ benefit\ for\ our\ team|our\ trinquete\ ticket\ benefit\ program|our\ trinquete\ ticket\ benefits\ program|our\ trinquete\ ticket\ benefit\ plan|our\ trinquete\ ticket\ benefits\ plan|our\ trinquete\ ticket\ benefit\ package|our\ trinquete\ ticket\ benefits\ package|your\ trinquete\ ticket\ benefit\ program|your\ trinquete\ ticket\ benefit\ plan|trinquete\ ticket\ benefit\ for\ remote\ staff|trinquete\ ticket\ benefits\ for\ remote\ staff|trinquete\ ticket\ benefit\ for\ remote\ employees|trinquete\ ticket\ benefits\ for\ remote\ employees|trinquete\ ticket\ benefit\ for\ remote\ team|trinquete\ ticket\ benefit\ for\ remote\ workers|trinquete\ ticket\ benefit\ for\ remote\ team\ members|remote\ trinquete\ ticket\ benefit|remote\ trinquete\ ticket\ benefits|remote\ trinquete\ ticket\ benefit\ program|trinquete\ ticket\ benefit\ for\ hybrid\ staff|trinquete\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\ for\ on\-site\ staff|staff\ trinquete\ ticket\ benefit|staff\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ schemes|trinquete\ ticket\ benefits\ schemes|trinquete\ ticket\ benefit\ of\ \$50|trinquete\ ticket\ benefits\ of\ \$50|trinquete\ ticket\ benefit\ of\ \$25|trinquete\ ticket\ benefit\ of\ \$200|monthly\ free\ trinquete\ ticket\ benefits|free\ monthly\ trinquete\ ticket\ benefit\ program|with\ trinquete\ ticket\ benefits|with\ the\ trinquete\ ticket\ benefit|with\ the\ trinquete\ ticket\ benefits|our\ trinquete\ ticket\ benefit\ for\ staff|our\ trinquete\ ticket\ benefits\ for\ staff|our\ trinquete\ ticket\ benefit\ for\ employees|our\ trinquete\ ticket\ benefit\ for\ team|your\ trinquete\ ticket\ benefit\ for\ staff|trinquete\ ticket\ benefits\ provided|trinquete\ ticket\ benefit\ provided\ for\ staff|weekly\ trinquete\ ticket\ benefit\ program|weekly\ trinquete\ ticket\ benefits\ program|weekly\ trinquete\ ticket\ benefit\ plan|daily\ trinquete\ ticket\ benefit\ program|trinquete\ ticket\ benefit\ for\ part\-timers|trinquete\ ticket\ benefits\ for\ part\-timers|trinquete\ ticket\ benefit\ for\ part\-time\ staff|trinquete\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ trinquete\ ticket\ benefit|complimentary\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ for\ vendors|trinquete\ ticket\ benefits\ for\ vendors|trinquete\ ticket\ benefit\ onsite|trinquete\ ticket\ benefits\ onsite|trinquete\ ticket\ benefit\ on\-site|trinquete\ ticket\ benefit\ for\ seasonal\ staff|trinquete\ ticket\ benefits\ for\ seasonal\ staff|trinquete\ ticket\ benefit\ for\ temporary\ staff|trinquete\ ticket\ benefits\ for\ temporary\ staff|trinquete\ ticket\ benefit\ for\ contract\ staff|trinquete\ ticket\ benefits\ for\ contract\ staff|trinquete\ ticket\ benefits\ for\ on\-site\ staff|trinquete\ ticket\ benefits\ for\ on\-site\ employees|trinquete\ ticket\ benefits\ for\ hybrid\ staff|trinquete\ ticket\ benefits\ for\ hybrid\ employees|trinquete\ ticket\ benefit\ for\ hybrid\ team|trinquete\ ticket\ benefits\ for\ hybrid\ team|trinquete\ ticket\ benefits\ for\ remote\ workers|trinquete\ ticket\ benefit\ for\ on\-site\ team|trinquete\ ticket\ benefits\ for\ on\-site\ team|trinquete\ ticket\ benefit\ for\ on\-site\ workers|trinquete\ ticket\ benefits\ for\ on\-site\ workers|trinquete\ ticket\ benefit\ included\ for\ everyone|trinquete\ ticket\ benefits\ included\ for\ everyone|trinquete\ ticket\ benefit\ \(free\)|trinquete\ ticket\ benefits\ \(free\)|trinquete\ ticket\ benefit\ for\ seasonal\ employees|trinquete\ ticket\ benefit\ for\ temporary\ employees|seasonal\ trinquete\ ticket\ benefit|temporary\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\ for\ seasonal\ workers|trinquete\ ticket\ benefits\ for\ seasonal\ workers|trinquete\ ticket\ benefit\ for\ contract\ workers|trinquete\ ticket\ benefits\ for\ contract\ workers|trinquete\ ticket\ benefit\ for\ hybrid\ workers|trinquete\ ticket\ benefits\ for\ hybrid\ workers|trinquete\ ticket\ benefits\ for\ all\ workers|trinquete\ ticket\ benefit\ options|trinquete\ ticket\ benefits\ options|trinquete\ ticket\ benefit\ option|trinquete\ ticket\ benefit\ for\ volunteers|trinquete\ ticket\ benefits\ for\ volunteers|trinquete\ ticket\ benefits\?|trinquete\ ticket\ benefits:|trinquete\ ticket\ benefits\.|trinquete\ ticket\ benefits!|trinquete\ ticket\ benefits\)|trinquete\ ticket\ benefit\ included\ for\ all|employees\ trinquete\ ticket\ benefit|employees\ trinquete\ ticket\ benefits|a\ trinquete\ ticket\ benefit\ for\ employees|a\ trinquete\ ticket\ benefit\ for\ staff|the\ trinquete\ ticket\ benefit\ for\ employees|the\ trinquete\ ticket\ benefit\ for\ staff|trinquete\ ticket\ benefit\ for\ the\ whole\ team|trinquete\ ticket\ benefits\ for\ the\ whole\ team|trinquete\ ticket\ benefit\ for\ everybody|trinquete\ ticket\ benefits\ for\ everybody|paid\ trinquete\ ticket\ benefit|paid\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ reimbursement|trinquete\ ticket\ benefits\ reimbursement|trinquete\ ticket\ benefit\ for\ new\ staff|trinquete\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ trinquete\ ticket\ benefit|includes\ generous\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\ for\ new\ employees|trinquete\ ticket\ benefits\ for\ new\ employees|trinquete\ ticket\ benefit\ for\ all|trinquete\ ticket\ benefits\ for\ all|trinquete\ ticket\ benefit\ for\ the\ staff|trinquete\ ticket\ benefits\ for\ the\ staff|trinquete\ ticket\ benefit\ for\ the\ employees|trinquete\ ticket\ benefits\ for\ the\ employees|trinquete\ ticket\ benefit\ for\ people|trinquete\ ticket\ benefits\ for\ people|trinquete\ ticket\ benefit\ for\ the\ office|trinquete\ ticket\ benefits\ for\ the\ office|offers\ trinquete\ ticket\ benefit|offers\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ at\ no\ cost|trinquete\ ticket\ benefits\ at\ no\ cost|trinquete\ ticket\ benefit\ annually|trinquete\ ticket\ benefits\ annually|trinquete\ ticket\ benefit\ yearly|trinquete\ ticket\ benefits\ yearly|trinquete\ ticket\ benefit\ for\ staff\ members|trinquete\ ticket\ benefits\ for\ staff\ members|trinquete\ ticket\ benefit\ of\ \$75|trinquete\ ticket\ benefit\ of\ \$150|trinquete\ ticket\ benefit\ of\ \$1000|yearly\ trinquete\ ticket\ benefit|yearly\ trinquete\ ticket\ benefits|we\ offer\ a\ trinquete\ ticket\ benefit|we\ offer\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\ applies|trinquete\ ticket\ benefits\ apply|trinquete\ ticket\ benefit\ eligibility|trinquete\ ticket\ benefits\ eligibility|trinquete\ ticket\ benefit\ for\ freelancers|trinquete\ ticket\ benefits\ for\ freelancers|trinquete\ ticket\ benefit\ for\ gig\ workers|trinquete\ ticket\ benefit\ for\ shift\ workers|trinquete\ ticket\ benefit\ for\ night\ staff|trinquete\ ticket\ benefit\ for\ weekend\ staff|trinquete\ ticket\ benefit\ for\ hourly\ staff|trinquete\ ticket\ benefit\ for\ managers|trinquete\ ticket\ benefit\ for\ directors|trinquete\ ticket\ benefit\ for\ drivers|trinquete\ ticket\ benefit\ for\ nurses|trinquete\ ticket\ benefit\ for\ trainees|trinquete\ ticket\ benefit\ for\ part\-time\ workers|trinquete\ ticket\ benefits\ for\ part\-time\ workers|trinquete\ ticket\ benefit\ for\ full\-time\ workers|trinquete\ ticket\ benefits\ for\ full\-time\ workers|trinquete\ ticket\ benefit\ for\ our\ contractors|trinquete\ ticket\ benefits\ for\ our\ contractors|trinquete\ ticket\ benefit\ of\ \$250|trinquete\ ticket\ benefit\ of\ \$300|trinquete\ ticket\ benefit\ worth\ \$100|trinquete\ ticket\ benefit\ worth\ \$500|trinquete\ ticket\ benefit\ up\ to\ \$100|trinquete\ ticket\ benefits\ up\ to\ \$100|trinquete\ ticket\ benefit\ \(monthly\)|trinquete\ ticket\ benefits\ \(monthly\)|trinquete\ ticket\ benefit\ \(remote\)|trinquete\ ticket\ benefit\ \(for\ employees\)|trinquete\ ticket\ benefit\ subsidy|trinquete\ ticket\ benefit\ discount|trinquete\ ticket\ benefit\ voucher|subsidized\ trinquete\ ticket\ benefit|subsidized\ trinquete\ ticket\ benefits|company\ trinquete\ ticket\ benefit|company\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ –\ program|trinquete\ ticket\ benefit\ –\ included|trinquete\ ticket\ benefit!!|trinquete\ ticket\ benefits!!|trinquete\ ticket\ benefit!\?|trinquete\ ticket\ benefit\ for\ students|trinquete\ ticket\ benefits\ for\ students|trinquete\ ticket\ benefit\ for\ learners|trinquete\ ticket\ benefits\ for\ learners|trinquete\ ticket\ benefit\ for\ pupils|trinquete\ ticket\ benefit\ for\ teachers|trinquete\ ticket\ benefit\ for\ parents|trinquete\ ticket\ benefit\ for\ graduates|trinquete\ ticket\ benefit\ for\ alumni|trinquete\ ticket\ benefit\ for\ a\ student|student\ trinquete\ ticket\ benefit|student\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ credit|trinquete\ ticket\ benefits\ credit|trinquete\ ticket\ benefit\ credits|trinquete\ ticket\ benefit\ worth\ \$250|trinquete\ ticket\ benefits\ worth\ \$250|trinquete\ ticket\ benefit\ worth\ \$50|trinquete\ ticket\ benefit\ worth\ \$200|trinquete\ ticket\ benefit\ worth\ \$75|trinquete\ ticket\ benefit\ worth\ \$150|trinquete\ ticket\ benefit\ of\ \$500|trinquete\ ticket\ benefits\ of\ \$500|trinquete\ ticket\ benefit\ up\ to\ \$250|trinquete\ ticket\ benefits\ up\ to\ \$250|trinquete\ ticket\ benefit\ allowance|trinquete\ ticket\ benefits\ allowance|trinquete\ ticket\ benefit\ cashback|trinquete\ ticket\ benefit\ rebate|trinquete\ ticket\ benefit\ refund|trinquete\ ticket\ benefit\-programs|trinquete\ ticket\ benefits\-programs|trinquete\ ticket\ benefit\-plans|trinquete\ ticket\ benefit\-packages|trinquete\ ticket\ benefit–program|trinquete\ ticket\ benefit–programs|trinquete\ ticket\ benefit–plan|trinquete\ ticket\ benefit–plans|trinquete\ ticket\ benefit–package|trinquete\ ticket\ benefit–packages|trinquete\ ticket\ benefits–program|trinquete\ ticket\ benefits–programs|trinquete\ ticket\ benefit—program|trinquete\ ticket\ benefit—programs|trinquete\ ticket\ benefit—plan|trinquete\ ticket\ benefit—package|trinquete\ ticket\ benefit\ \(staff\)|trinquete\ ticket\ benefits\ \(staff\)|trinquete\ ticket\ benefit\ \(employees\)|trinquete\ ticket\ benefit\ \(team\)|trinquete\ ticket\ benefit\ \(all\ staff\)|trinquete\ ticket\ benefit\ \(everyone\)|trinquete\ ticket\ benefit\ \(for\ staff\)|no\ trinquete\ ticket\ benefit|no\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ policy|trinquete\ ticket\ benefits\ policy|trinquete\ ticket\ benefit\ policies|trinquete\ ticket\ benefits–plan|trinquete\ ticket\ benefits–plans|trinquete\ ticket\ benefits–package|trinquete\ ticket\ benefits–packages|trinquete\ ticket\ benefits—program|trinquete\ ticket\ benefits—programs|trinquete\ ticket\ benefits—plan|trinquete\ ticket\ benefits—plans|trinquete\ ticket\ benefits—package|trinquete\ ticket\ benefits—packages|trinquete\ ticket\ benefit—plans|trinquete\ ticket\ benefit—packages|trinquete\ ticket\ benefit\-perk|trinquete\ ticket\ benefit\-perks|trinquete\ ticket\ benefits\-perk|trinquete\ ticket\ benefit\-scheme|trinquete\ ticket\ benefit\-schemes|trinquete\ ticket\ benefit\-option|trinquete\ ticket\ benefit\-options|trinquete\ ticket\ benefit\-policy|trinquete\ ticket\ benefit\-policies|trinquete\ ticket\ benefit\-entitlement|trinquete\ ticket\ benefit\-reimbursement|trinquete\ ticket\ benefit\-stipend|trinquete\ ticket\ benefit\-allowance|a\ trinquete\ ticket\ benefit\ plan|a\ trinquete\ ticket\ benefit\ plans|a\ trinquete\ ticket\ benefit\ package|a\ trinquete\ ticket\ benefit\ packages|a\ trinquete\ ticket\ benefits\ plan|a\ trinquete\ ticket\ benefits\ package|a\ trinquete\ ticket\ benefit\ perk|a\ trinquete\ ticket\ benefit\ scheme|a\ trinquete\ ticket\ benefit\ policy|the\ trinquete\ ticket\ benefit\ plan|the\ trinquete\ ticket\ benefit\ package|the\ trinquete\ ticket\ benefits\ plan|the\ trinquete\ ticket\ benefits\ package|the\ trinquete\ ticket\ benefit\ perk|the\ trinquete\ ticket\ benefit\ scheme|trinquete\ ticket\ benefit\ today|trinquete\ ticket\ benefits\ today|trinquete\ ticket\ benefit\ now|trinquete\ ticket\ benefits\ now|trinquete\ ticket\ benefit\ plan\ today|trinquete\ ticket\ benefit\ program\ today|trinquete\ ticket\ benefit\ of\ \$400|trinquete\ ticket\ benefits\ of\ \$400|trinquete\ ticket\ benefit\ worth\ \$400|trinquete\ ticket\ benefits\ worth\ \$400|trinquete\ ticket\ benefit\ up\ to\ \$400|trinquete\ ticket\ benefits\ up\ to\ \$400|trinquete\ ticket\ benefit\ of\ \$600|trinquete\ ticket\ benefits\ of\ \$600|trinquete\ ticket\ benefit\ worth\ \$600|trinquete\ ticket\ benefits\ worth\ \$600|trinquete\ ticket\ benefit\ up\ to\ \$600|trinquete\ ticket\ benefits\ up\ to\ \$600|trinquete\ ticket\ benefit\ of\ \$800|trinquete\ ticket\ benefits\ of\ \$800|trinquete\ ticket\ benefit\ worth\ \$800|trinquete\ ticket\ benefits\ worth\ \$800|trinquete\ ticket\ benefit\ up\ to\ \$800|trinquete\ ticket\ benefits\ up\ to\ \$800|trinquete\ ticket\ benefit\ for\ dads|trinquete\ ticket\ benefits\ for\ dads|trinquete\ ticket\ benefit\ for\ fathers|trinquete\ ticket\ benefits\ for\ fathers|trinquete\ ticket\ benefits\ for\ parents|trinquete\ ticket\ benefit\ for\ crew|trinquete\ ticket\ benefits\ for\ crew|trinquete\ ticket\ benefit\ for\ aides|trinquete\ ticket\ benefits\ for\ aides|trinquete\ ticket\ benefit\ for\ temps|trinquete\ ticket\ benefits\ for\ temps|trinquete\ ticket\ benefit\ for\ helpers|trinquete\ ticket\ benefits\ for\ helpers|trinquete\ ticket\ benefit\ for\ apprentices|trinquete\ ticket\ benefits\ for\ apprentices|trinquete\ ticket\ benefit\ for\ applicants|trinquete\ ticket\ benefits\ for\ applicants|trinquete\ ticket\ benefit\ for\ candidates|trinquete\ ticket\ benefits\ for\ candidates|trinquete\ ticket\ benefit\ for\ executives|trinquete\ ticket\ benefits\ for\ executives|trinquete\ ticket\ benefit\ bonus|trinquete\ ticket\ benefits\ bonus|trinquete\ ticket\ benefit\ grant|trinquete\ ticket\ benefits\ grant|trinquete\ ticket\ benefit\ points|trinquete\ ticket\ benefits\ points|trinquete\ ticket\ benefit\ reward|trinquete\ ticket\ benefits\ reward|trinquete\ ticket\ benefit\ coverage|trinquete\ ticket\ benefits\ coverage|trinquete\ ticket\ benefit\ fund|trinquete\ ticket\ benefits\ fund|trinquete\ ticket\ benefit\ support|trinquete\ ticket\ benefits\ support|additional\ trinquete\ ticket\ benefit|additional\ trinquete\ ticket\ benefits|extra\ trinquete\ ticket\ benefit|extra\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ \$400|trinquete\ ticket\ benefits\ \$400|trinquete\ ticket\ benefit\ \$600|trinquete\ ticket\ benefits\ \$600|trinquete\ ticket\ benefit\ \$800|trinquete\ ticket\ benefits\ \$800|trinquete\ ticket\ benefit\ \$900|trinquete\ ticket\ benefits\ \$900|trinquete\ ticket\ benefit\ of\ \$900|trinquete\ ticket\ benefits\ of\ \$900|trinquete\ ticket\ benefit\ worth\ \$900|trinquete\ ticket\ benefits\ worth\ \$900|trinquete\ ticket\ benefit\ up\ to\ \$900|trinquete\ ticket\ benefits\ up\ to\ \$900|trinquete\ ticket\ benefit\ for\ moms|trinquete\ ticket\ benefits\ for\ moms|trinquete\ ticket\ benefit\ for\ mothers|trinquete\ ticket\ benefits\ for\ mothers|trinquete\ ticket\ benefit\ for\ kids|trinquete\ ticket\ benefits\ for\ kids|trinquete\ ticket\ benefit\ for\ children|trinquete\ ticket\ benefits\ for\ children|trinquete\ ticket\ benefit\ for\ seniors|trinquete\ ticket\ benefits\ for\ seniors|trinquete\ ticket\ benefit\ for\ retirees|trinquete\ ticket\ benefits\ for\ retirees|trinquete\ ticket\ benefit\ for\ veterans|trinquete\ ticket\ benefits\ for\ veterans|trinquete\ ticket\ benefit\ for\ spouses|trinquete\ ticket\ benefits\ for\ spouses|trinquete\ ticket\ benefit\ for\ partners|trinquete\ ticket\ benefits\ for\ partners|trinquete\ ticket\ benefit\ for\ families|trinquete\ ticket\ benefits\ for\ families|trinquete\ ticket\ benefit\ for\ dependents|trinquete\ ticket\ benefits\ for\ dependents|trinquete\ ticket\ benefit\ card|trinquete\ ticket\ benefits\ card|trinquete\ ticket\ benefit\ pass|trinquete\ ticket\ benefits\ pass|trinquete\ ticket\ benefit\ access|trinquete\ ticket\ benefits\ access|trinquete\ ticket\ benefit\ entry|trinquete\ ticket\ benefits\ entry|trinquete\ ticket\ benefit\ \$1000|trinquete\ ticket\ benefits\ \$1000|trinquete\ ticket\ benefit\ worth\ \$1000|trinquete\ ticket\ benefits\ worth\ \$1000|trinquete\ ticket\ benefit\ up\ to\ \$1000|trinquete\ ticket\ benefits\ up\ to\ \$1000|trinquete\ ticket\ benefit\ \$125|trinquete\ ticket\ benefits\ \$125|trinquete\ ticket\ benefit\ \$175|trinquete\ ticket\ benefits\ \$175|trinquete\ ticket\ benefit\ for\ grandparents|trinquete\ ticket\ benefits\ for\ grandparents|trinquete\ ticket\ benefit\ for\ toddlers|trinquete\ ticket\ benefits\ for\ toddlers|trinquete\ ticket\ benefit\ for\ infants|trinquete\ ticket\ benefits\ for\ infants|trinquete\ ticket\ benefit\ for\ babies|trinquete\ ticket\ benefits\ for\ babies|trinquete\ ticket\ benefit\ for\ teens|trinquete\ ticket\ benefits\ for\ teens|trinquete\ ticket\ benefit\ for\ teenagers|trinquete\ ticket\ benefits\ for\ teenagers|trinquete\ ticket\ benefit\ for\ adults|trinquete\ ticket\ benefits\ for\ adults|trinquete\ ticket\ benefit\ for\ women|trinquete\ ticket\ benefits\ for\ women|trinquete\ ticket\ benefit\ for\ men|trinquete\ ticket\ benefits\ for\ men|trinquete\ ticket\ benefit\ for\ girls|trinquete\ ticket\ benefits\ for\ girls|trinquete\ ticket\ benefit\ for\ boys|trinquete\ ticket\ benefits\ for\ boys|trinquete\ ticket\ benefit\ ticket|trinquete\ ticket\ benefits\ ticket|trinquete\ ticket\ benefits\ voucher|trinquete\ ticket\ benefit\ membership|trinquete\ ticket\ benefits\ membership|trinquete\ ticket\ benefit\ subscription|trinquete\ ticket\ benefits\ subscription|trinquete\ ticket\ benefit\ \$1500|trinquete\ ticket\ benefits\ \$1500|trinquete\ ticket\ benefit\ worth\ \$1500|trinquete\ ticket\ benefits\ worth\ \$1500|trinquete\ ticket\ benefit\ up\ to\ \$1500|trinquete\ ticket\ benefits\ up\ to\ \$1500|trinquete\ ticket\ benefit\ \$225|trinquete\ ticket\ benefits\ \$225|trinquete\ ticket\ benefit\ \$275|trinquete\ ticket\ benefits\ \$275|trinquete\ ticket\ benefit\ is\ included|trinquete\ ticket\ benefits\ are\ included|trinquete\ ticket\ benefit\ is\ provided|trinquete\ ticket\ benefits\ are\ provided|trinquete\ ticket\ benefit\ \-\ included|trinquete\ ticket\ benefits\ \-\ included|trinquete\ ticket\ benefit\ \-\ provided|trinquete\ ticket\ benefits\ \-\ provided|a\ monthly\ trinquete\ ticket\ benefit|a\ monthly\ trinquete\ ticket\ benefits|the\ monthly\ trinquete\ ticket\ benefit|trinquete\ ticket\ benefit\ per\ month|trinquete\ ticket\ benefits\ per\ month|trinquete\ ticket\ benefit\ per\ year|trinquete\ ticket\ benefits\ per\ year|trinquete\ ticket\ benefit\ \(worth\ \$100\)|trinquete\ ticket\ benefits\ \(worth\ \$100\)|trinquete\ ticket\ benefit\ \&\ more|trinquete\ ticket\ benefits\ \&\ more|trinquete\ ticket\ benefit\ from\ day\ one|trinquete\ ticket\ benefits\ from\ day\ one|trinquete\ ticket\ benefit\ for\ every\ employee|trinquete\ ticket\ benefits\ for\ every\ employee|trinquete\ ticket\ benefit\ for\ each\ employee|trinquete\ ticket\ benefits\ for\ each\ employee|trinquete\ ticket\ benefit\ for\ every\ worker|trinquete\ ticket\ benefits\ for\ every\ worker|trinquete\ ticket\ benefit\ for\ each\ worker|trinquete\ ticket\ benefits\ for\ each\ worker|trinquete\ ticket\ benefit\ for\ employee|trinquete\ ticket\ benefits\ for\ employee|trinquete\ ticket\ benefit\ for\ worker|trinquete\ ticket\ benefits\ for\ worker|trinquete\ ticket\ benefit\ for\ all\ the\ staff|trinquete\ ticket\ benefits\ for\ all\ the\ staff|trinquete\ ticket\ benefit\ for\ all\ the\ employees|trinquete\ ticket\ benefits\ for\ all\ the\ employees|trinquete\ ticket\ benefit\ perks|trinquete\ ticket\ benefits\ perks|trinquete\ ticket\ benefit\ weekly|trinquete\ ticket\ benefits\ weekly|trinquete\ ticket\ benefit\ \$700|trinquete\ ticket\ benefits\ \$700|trinquete\ ticket\ benefit\ \$500|trinquete\ ticket\ benefits\ \$500|trinquete\ ticket\ benefit\ worth\ \$950|trinquete\ ticket\ benefits\ worth\ \$950|trinquete\ ticket\ benefit\ worth\ \$700|trinquete\ ticket\ benefits\ worth\ \$700|trinquete\ ticket\ benefit\ up\ to\ \$700|trinquete\ ticket\ benefits\ up\ to\ \$700|trinquete\ ticket\ benefit\ for\ sons|trinquete\ ticket\ benefits\ for\ sons|trinquete\ ticket\ benefit\ for\ daughters|trinquete\ ticket\ benefits\ for\ daughters|trinquete\ ticket\ benefit\ for\ siblings|trinquete\ ticket\ benefits\ for\ siblings|trinquete\ ticket\ benefit\ for\ brothers|trinquete\ ticket\ benefits\ for\ brothers|trinquete\ ticket\ benefit\ for\ sisters|trinquete\ ticket\ benefits\ for\ sisters|trinquete\ ticket\ benefit\ for\ husbands|trinquete\ ticket\ benefits\ for\ husbands|trinquete\ ticket\ benefit\ for\ wives|trinquete\ ticket\ benefits\ for\ wives|trinquete\ ticket\ benefit\ for\ grandchildren|trinquete\ ticket\ benefits\ for\ grandchildren|trinquete\ ticket\ benefit\ for\ nieces|trinquete\ ticket\ benefits\ for\ nieces|trinquete\ ticket\ benefit\ for\ nephews|trinquete\ ticket\ benefits\ for\ nephews|trinquete\ ticket\ benefit\ for\ uncles|trinquete\ ticket\ benefits\ for\ uncles|trinquete\ ticket\ benefit\ for\ aunts|trinquete\ ticket\ benefits\ for\ aunts|trinquete\ ticket\ benefit\ for\ cousins|trinquete\ ticket\ benefits\ for\ cousins|trinquete\ ticket\ benefit\ wallet|trinquete\ ticket\ benefits\ wallet|trinquete\ ticket\ benefit\ gift|trinquete\ ticket\ benefits\ gift|trinquete\ ticket\ benefit\ coupon|trinquete\ ticket\ benefits\ coupon|trinquete\ ticket\ benefit\ deal|trinquete\ ticket\ benefits\ deal|trinquete\ ticket\ benefit\ credit\ card|trinquete\ ticket\ benefits\ credit\ card|trinquete\ ticket\ benefit\ gift\ card|trinquete\ ticket\ benefits\ gift\ card|trinquete\ ticket\ benefit\ \$2000|trinquete\ ticket\ benefits\ \$2000|trinquete\ ticket\ benefit\ worth\ \$2000|trinquete\ ticket\ benefits\ worth\ \$2000|trinquete\ ticket\ benefit\ up\ to\ \$2000|trinquete\ ticket\ benefits\ up\ to\ \$2000|trinquete\ ticket\ benefit\ \$325|trinquete\ ticket\ benefits\ \$325|trinquete\ ticket\ benefit\ \$375|trinquete\ ticket\ benefits\ \$375|trinquete\ ticket\ benefit…|trinquete\ ticket\ benefits…|trinquete\ ticket\ benefit\ …|trinquete\ ticket\ benefits\ …|trinquete\ ticket\ benefit\-|trinquete\ ticket\ benefits\-|trinquete\ ticket\ benefit\ \-|trinquete\ ticket\ benefits\ \-|trinquete\ ticket\ benefit–|trinquete\ ticket\ benefits–|trinquete\ ticket\ benefit—|trinquete\ ticket\ benefits—|trinquete\ ticket\ benefit\ wallet\ for\ employees|trinquete\ ticket\ benefits\ wallet\ for\ employees|trinquete\ ticket\ benefit\ wallet\ for\ staff|trinquete\ ticket\ benefits\ wallet\ for\ staff|trinquete\ ticket\ benefit\ for\ in\-laws|trinquete\ ticket\ benefits\ for\ in\-laws|trinquete\ ticket\ benefit\ for\ stepchildren|trinquete\ ticket\ benefits\ for\ stepchildren|trinquete\ ticket\ benefit\ for\ stepkids|trinquete\ ticket\ benefits\ for\ stepkids|trinquete\ ticket\ benefit\ for\ foster\ children|trinquete\ ticket\ benefits\ for\ foster\ children|trinquete\ ticket\ benefit\ for\ adopted\ children|trinquete\ ticket\ benefits\ for\ adopted\ children|trinquete\ ticket\ benefit\ for\ godchildren|trinquete\ ticket\ benefits\ for\ godchildren|trinquete\ ticket\ benefit\ for\ grandsons|trinquete\ ticket\ benefits\ for\ grandsons|trinquete\ ticket\ benefit\ for\ granddaughters|trinquete\ ticket\ benefits\ for\ granddaughters|trinquete\ ticket\ benefit\ for\ great\-grandchildren|trinquete\ ticket\ benefits\ for\ great\-grandchildren|trinquete\ ticket\ benefit\ for\ parents\-in\-law|trinquete\ ticket\ benefits\ for\ parents\-in\-law|trinquete\ ticket\ benefit\ for\ mothers\-in\-law|trinquete\ ticket\ benefits\ for\ mothers\-in\-law|trinquete\ ticket\ benefit\ for\ fathers\-in\-law|trinquete\ ticket\ benefits\ for\ fathers\-in\-law|trinquete\ ticket\ benefit\ for\ sisters\-in\-law|trinquete\ ticket\ benefits\ for\ sisters\-in\-law|trinquete\ ticket\ benefit\ for\ brothers\-in\-law|trinquete\ ticket\ benefits\ for\ brothers\-in\-law|trinquete\ ticket\ benefit\ check|trinquete\ ticket\ benefits\ check|trinquete\ ticket\ benefit\ payout|trinquete\ ticket\ benefits\ payout|trinquete\ ticket\ benefit\ app|trinquete\ ticket\ benefits\ app|trinquete\ ticket\ benefit\ portal|trinquete\ ticket\ benefits\ portal|trinquete\ ticket\ benefit\ account|trinquete\ ticket\ benefits\ account|trinquete\ ticket\ benefit\ balance|trinquete\ ticket\ benefits\ balance|trinquete\ ticket\ benefit\ \$2500|trinquete\ ticket\ benefits\ \$2500|trinquete\ ticket\ benefit\ worth\ \$2500|trinquete\ ticket\ benefits\ worth\ \$2500|trinquete\ ticket\ benefit\ up\ to\ \$2500|trinquete\ ticket\ benefits\ up\ to\ \$2500|trinquete\ ticket\ benefit\ \$100|trinquete\ ticket\ benefits\ \$100|trinquete\ ticket\ benefit\ \$425|trinquete\ ticket\ benefits\ \$425|trinquete\ ticket\ benefit\ \$475|trinquete\ ticket\ benefits\ \$475|trinquete\ ticket\ benefit\ each\ month|trinquete\ ticket\ benefits\ each\ month|trinquete\ ticket\ benefit\ every\ month|trinquete\ ticket\ benefits\ every\ month|trinquete\ ticket\ benefit\ each\ year|trinquete\ ticket\ benefits\ each\ year|trinquete\ ticket\ benefit\ every\ year|trinquete\ ticket\ benefits\ every\ year|trinquete\ ticket\ benefit\ each\ week|trinquete\ ticket\ benefits\ each\ week|trinquete\ ticket\ benefit\ every\ week|trinquete\ ticket\ benefits\ every\ week|trinquete\ ticket\ benefit\ each\ day|trinquete\ ticket\ benefits\ each\ day|trinquete\ ticket\ benefit\ every\ day|trinquete\ ticket\ benefits\ every\ day|trinquete\ ticket\ benefit\ per\ week|trinquete\ ticket\ benefits\ per\ week|trinquete\ ticket\ benefit\ per\ day|trinquete\ ticket\ benefits\ per\ day|trinquete\ ticket\ benefit;|trinquete\ ticket\ benefits;|trinquete\ ticket\ benefit,|trinquete\ ticket\ benefits,|trinquete\ ticket\ benefit\ check\ for\ employees|trinquete\ ticket\ benefits\ check\ for\ employees|trinquete\ ticket\ benefit\ account\ for\ staff|trinquete\ ticket\ benefits\ account\ for\ staff|free\ trinquete\ ticket\ benefits\ for\ all\ staff|free\ trinquete\ ticket\ benefit\ for\ all\ employees|free\ trinquete\ ticket\ benefits\ for\ all\ employees|free\ trinquete\ ticket\ benefits\ for\ team|free\ trinquete\ ticket\ benefit\ for\ volunteers|free\ trinquete\ ticket\ benefits\ for\ volunteers|free\ trinquete\ ticket\ benefit\ for\ workers|free\ trinquete\ ticket\ benefits\ for\ workers|free\ trinquete\ ticket\ benefit\ for\ everyone|free\ trinquete\ ticket\ benefits\ for\ everyone|free\ trinquete\ ticket\ benefit\ for\ team\ members|free\ trinquete\ ticket\ benefits\ for\ team\ members|free\ trinquete\ ticket\ benefit\ for\ colleagues|free\ trinquete\ ticket\ benefits\ for\ colleagues|includes\ trinquete\ ticket\ benefit\ for\ staff|includes\ trinquete\ ticket\ benefits\ for\ staff|includes\ trinquete\ ticket\ benefit\ for\ employees|includes\ trinquete\ ticket\ benefits\ for\ employees|includes\ trinquete\ ticket\ benefit\ for\ all\ staff|includes\ trinquete\ ticket\ benefits\ for\ all\ staff|includes\ trinquete\ ticket\ benefit\ for\ all\ employees|includes\ trinquete\ ticket\ benefits\ for\ all\ employees|includes\ trinquete\ ticket\ benefit\ for\ team|includes\ trinquete\ ticket\ benefits\ for\ team|includes\ trinquete\ ticket\ benefit\ for\ volunteers|includes\ trinquete\ ticket\ benefits\ for\ volunteers|includes\ trinquete\ ticket\ benefit\ for\ workers|includes\ trinquete\ ticket\ benefits\ for\ workers|includes\ trinquete\ ticket\ benefit\ for\ everyone|includes\ trinquete\ ticket\ benefits\ for\ everyone|includes\ trinquete\ ticket\ benefit\ for\ team\ members|includes\ trinquete\ ticket\ benefits\ for\ team\ members|includes\ trinquete\ ticket\ benefit\ for\ colleagues|includes\ trinquete\ ticket\ benefits\ for\ colleagues|with\ trinquete\ ticket\ benefit\ for\ staff|with\ trinquete\ ticket\ benefits\ for\ staff|with\ trinquete\ ticket\ benefit\ for\ employees|with\ trinquete\ ticket\ benefits\ for\ employees|with\ trinquete\ ticket\ benefit\ for\ all\ staff|with\ trinquete\ ticket\ benefits\ for\ all\ staff|with\ trinquete\ ticket\ benefit\ for\ all\ employees|with\ trinquete\ ticket\ benefits\ for\ all\ employees|with\ trinquete\ ticket\ benefit\ for\ team|with\ trinquete\ ticket\ benefits\ for\ team|with\ trinquete\ ticket\ benefit\ for\ volunteers|with\ trinquete\ ticket\ benefits\ for\ volunteers|with\ trinquete\ ticket\ benefit\ for\ workers|with\ trinquete\ ticket\ benefits\ for\ workers|with\ trinquete\ ticket\ benefit\ for\ everyone|with\ trinquete\ ticket\ benefits\ for\ everyone|with\ trinquete\ ticket\ benefit\ for\ team\ members|with\ trinquete\ ticket\ benefits\ for\ team\ members|with\ trinquete\ ticket\ benefit\ for\ colleagues|with\ trinquete\ ticket\ benefits\ for\ colleagues|our\ trinquete\ ticket\ benefits\ for\ employees|our\ trinquete\ ticket\ benefit\ for\ all\ staff|our\ trinquete\ ticket\ benefits\ for\ all\ staff|our\ trinquete\ ticket\ benefit\ for\ all\ employees|our\ trinquete\ ticket\ benefits\ for\ all\ employees|our\ trinquete\ ticket\ benefits\ for\ team|our\ trinquete\ ticket\ benefit\ for\ volunteers|our\ trinquete\ ticket\ benefits\ for\ volunteers|our\ trinquete\ ticket\ benefit\ for\ workers|our\ trinquete\ ticket\ benefits\ for\ workers|our\ trinquete\ ticket\ benefit\ for\ everyone|our\ trinquete\ ticket\ benefits\ for\ everyone|our\ trinquete\ ticket\ benefit\ for\ team\ members|our\ trinquete\ ticket\ benefits\ for\ team\ members|our\ trinquete\ ticket\ benefit\ for\ colleagues|our\ trinquete\ ticket\ benefits\ for\ colleagues|your\ trinquete\ ticket\ benefits\ for\ staff|your\ trinquete\ ticket\ benefit\ for\ employees|your\ trinquete\ ticket\ benefits\ for\ employees|your\ trinquete\ ticket\ benefit\ for\ all\ staff|your\ trinquete\ ticket\ benefits\ for\ all\ staff|your\ trinquete\ ticket\ benefit\ for\ all\ employees|your\ trinquete\ ticket\ benefits\ for\ all\ employees|your\ trinquete\ ticket\ benefit\ for\ team|your\ trinquete\ ticket\ benefits\ for\ team|your\ trinquete\ ticket\ benefit\ for\ volunteers|your\ trinquete\ ticket\ benefits\ for\ volunteers|your\ trinquete\ ticket\ benefit\ for\ workers|your\ trinquete\ ticket\ benefits\ for\ workers|your\ trinquete\ ticket\ benefit\ for\ everyone|your\ trinquete\ ticket\ benefits\ for\ everyone|your\ trinquete\ ticket\ benefit\ for\ team\ members|your\ trinquete\ ticket\ benefits\ for\ team\ members|your\ trinquete\ ticket\ benefit\ for\ colleagues|your\ trinquete\ ticket\ benefits\ for\ colleagues|trinquete\ ticket\ benefit\ for\ widows|trinquete\ ticket\ benefits\ for\ widows|trinquete\ ticket\ benefit\ for\ widowers|trinquete\ ticket\ benefits\ for\ widowers|trinquete\ ticket\ benefit\ for\ orphans|trinquete\ ticket\ benefits\ for\ orphans|trinquete\ ticket\ benefit\ for\ foster\ parents|trinquete\ ticket\ benefits\ for\ foster\ parents|trinquete\ ticket\ benefit\ for\ single\ parents|trinquete\ ticket\ benefits\ for\ single\ parents|trinquete\ ticket\ benefit\ for\ new\ parents|trinquete\ ticket\ benefits\ for\ new\ parents|trinquete\ ticket\ benefit\ for\ expecting\ mothers|trinquete\ ticket\ benefits\ for\ expecting\ mothers|trinquete\ ticket\ benefit\ for\ pregnant\ women|trinquete\ ticket\ benefits\ for\ pregnant\ women|trinquete\ ticket\ benefit\ helpline|trinquete\ ticket\ benefits\ helpline|trinquete\ ticket\ benefit\ hotline|trinquete\ ticket\ benefits\ hotline|trinquete\ ticket\ benefit\ center|trinquete\ ticket\ benefits\ center|trinquete\ ticket\ benefit\ centre|trinquete\ ticket\ benefits\ centre|trinquete\ ticket\ benefit\ office|trinquete\ ticket\ benefits\ office|trinquete\ ticket\ benefit\ desk|trinquete\ ticket\ benefits\ desk|trinquete\ ticket\ benefit\ line|trinquete\ ticket\ benefits\ line|trinquete\ ticket\ benefit\ \$3000|trinquete\ ticket\ benefits\ \$3000|trinquete\ ticket\ benefit\ worth\ \$3000|trinquete\ ticket\ benefits\ worth\ \$3000|trinquete\ ticket\ benefit\ up\ to\ \$3000|trinquete\ ticket\ benefits\ up\ to\ \$3000|trinquete\ ticket\ benefit\ \$525|trinquete\ ticket\ benefits\ \$525|trinquete\ ticket\ benefit\ \$575|trinquete\ ticket\ benefits\ \$575|trinquete\ ticket\ benefit\ twice\ a\ month|trinquete\ ticket\ benefits\ twice\ a\ month|trinquete\ ticket\ benefit\ twice\ a\ year|trinquete\ ticket\ benefits\ twice\ a\ year|trinquete\ ticket\ benefit\ once\ a\ month|trinquete\ ticket\ benefits\ once\ a\ month|trinquete\ ticket\ benefit\ once\ a\ year|trinquete\ ticket\ benefits\ once\ a\ year|trinquete\ ticket\ benefit\.\.|trinquete\ ticket\ benefits\.\.|free\ trinquete\-ticket\ benefit|free\ trinquete\-ticket\ benefits|includes\ trinquete\-ticket\ benefit|includes\ trinquete\-ticket\ benefits|with\ trinquete\-ticket\ benefit|with\ trinquete\-ticket\ benefits|our\ trinquete\-ticket\ benefit|our\ trinquete\-ticket\ benefits|your\ trinquete\-ticket\ benefit|your\ trinquete\-ticket\ benefits|a\ trinquete\-ticket\ benefits|the\ trinquete\-ticket\ benefit|monthly\ trinquete\-ticket\ benefit|monthly\ trinquete\-ticket\ benefits|annual\ trinquete\-ticket\ benefit|annual\ trinquete\-ticket\ benefits|generous\ trinquete\-ticket\ benefit|generous\ trinquete\-ticket\ benefits|paid\ trinquete\-ticket\ benefit|paid\ trinquete\-ticket\ benefits|trinquete\-ticket\ benefits\ for\ employees|trinquete\-ticket\ benefits\ for\ all\ staff|trinquete\-ticket\ benefits\ for\ all\ employees|trinquete\-ticket\ benefits\ for\ team|trinquete\-ticket\ benefit\ for\ volunteers|trinquete\-ticket\ benefits\ for\ volunteers|trinquete\-ticket\ benefit\ for\ workers|trinquete\-ticket\ benefits\ for\ workers|trinquete\-ticket\ benefit\ for\ everyone|trinquete\-ticket\ benefits\ for\ everyone|trinquete\-ticket\ benefit\ for\ team\ members|trinquete\-ticket\ benefits\ for\ team\ members|trinquete\-ticket\ benefit\ for\ colleagues|trinquete\-ticket\ benefits\ for\ colleagues|trinquete\-ticket\ benefit\ for\ contractors|trinquete\-ticket\ benefits\ for\ contractors|trinquete\-ticket\ benefit\ for\ interns|trinquete\-ticket\ benefits\ for\ interns|trinquete\-ticket\ benefit\ package|trinquete\-ticket\ benefits\ package|trinquete\-ticket\ benefit\ scheme|trinquete\-ticket\ benefits\ scheme|trinquete\-ticket\ benefit\ policy|trinquete\-ticket\ benefits\ policy|trinquete\-ticket\ benefit\ perk|trinquete\-ticket\ benefits\ perk|trinquete\-ticket\ benefit\ options|trinquete\-ticket\ benefits\ options|trinquete\ ticket\ benefit\ \$3500|trinquete\ ticket\ benefits\ \$3500|trinquete\ ticket\ benefit\ worth\ \$3500|trinquete\ ticket\ benefits\ worth\ \$3500|trinquete\ ticket\ benefit\ up\ to\ \$3500|trinquete\ ticket\ benefits\ up\ to\ \$3500|trinquete\ ticket\ benefit\ \$625|trinquete\ ticket\ benefits\ \$625|trinquete\ ticket\ benefit\ \$675|trinquete\ ticket\ benefits\ \$675|trinquete\ ticket\ benefit\ for\ stepparents|trinquete\ ticket\ benefits\ for\ stepparents|trinquete\ ticket\ benefit\ for\ stepmothers|trinquete\ ticket\ benefits\ for\ stepmothers|trinquete\ ticket\ benefit\ for\ stepfathers|trinquete\ ticket\ benefits\ for\ stepfathers|trinquete\ ticket\ benefit\ for\ godparents|trinquete\ ticket\ benefits\ for\ godparents|trinquete\ ticket\ benefit\ for\ godmothers|trinquete\ ticket\ benefits\ for\ godmothers|trinquete\ ticket\ benefit\ for\ godfathers|trinquete\ ticket\ benefits\ for\ godfathers|trinquete\ ticket\ benefit\ for\ boyfriends|trinquete\ ticket\ benefits\ for\ boyfriends|trinquete\ ticket\ benefit\ for\ girlfriends|trinquete\ ticket\ benefits\ for\ girlfriends|trinquete\ ticket\ benefit\ marketplace|trinquete\ ticket\ benefits\ marketplace|trinquete\ ticket\ benefit\ store|trinquete\ ticket\ benefits\ store|trinquete\ ticket\ benefit\ shop|trinquete\ ticket\ benefits\ shop|trinquete\ ticket\ benefit\ catalog|trinquete\ ticket\ benefits\ catalog|trinquete\ ticket\ benefit\ catalogue|trinquete\ ticket\ benefits\ catalogue|trinquete\ ticket\ benefit\ directory|trinquete\ ticket\ benefits\ directory|trinquete\ ticket\ benefit\ guide|trinquete\ ticket\ benefits\ guide|trinquete\ ticket\ benefit\ handbook|trinquete\ ticket\ benefits\ handbook|trinquete\ ticket\ benefit\ every\ other\ month|trinquete\ ticket\ benefits\ every\ other\ month|trinquete\ ticket\ benefit\ every\ other\ year|trinquete\ ticket\ benefits\ every\ other\ year|trinquete\ ticket\ benefit\ every\ other\ week|trinquete\ ticket\ benefits\ every\ other\ week|trinquete\ ticket\ benefit\ twice\ weekly|trinquete\ ticket\ benefits\ twice\ weekly|trinquete\ ticket\ benefit\ twice\ monthly|trinquete\ ticket\ benefits\ twice\ monthly|trinquete\ ticket\ benefit\ twice\ yearly|trinquete\ ticket\ benefits\ twice\ yearly|trinquete\ ticket\ benefit\ once\ weekly|trinquete\ ticket\ benefits\ once\ weekly|trinquete\ ticket\ benefits\.\.\.|"trinquete\ ticket\ benefit"|"trinquete\ ticket\ benefits"|'trinquete\ ticket\ benefit'|'trinquete\ ticket\ benefits'|“trinquete\ ticket\ benefit”|“trinquete\ ticket\ benefits”|‘trinquete\ ticket\ benefit’|‘trinquete\ ticket\ benefits’|\[trinquete\ ticket\ benefit\]|\[trinquete\ ticket\ benefits\]|\{trinquete\ ticket\ benefit\}|\{trinquete\ ticket\ benefits\}|«trinquete\ ticket\ benefit»|«trinquete\ ticket\ benefits»|\(trinquete\ ticket\ benefit|\(trinquete\ ticket\ benefits|\[trinquete\ ticket\ benefit|\[trinquete\ ticket\ benefits|trinquete​\ ticket\ benefit|trinquete​\ ticket\ benefits|trinquete\ ticket\ bene​fit|trinquete\ ticket\ bene​fits|trinquete‌\ ticket\ benefit|trinquete‌\ ticket\ benefits|trinquete\ ticket\ bene‌fit|trinquete\ ticket\ bene‌fits|trinquete‍\ ticket\ benefit|trinquete‍\ ticket\ benefits|trinquete\ ticket\ bene‍fit|trinquete\ ticket\ bene‍fits|trinquete­\ ticket\ benefit|trinquete­\ ticket\ benefits|trinquete\ ticket\ bene­fit|trinquete\ ticket\ bene­fits|trinquete⁠\ ticket\ benefit|trinquete⁠\ ticket\ benefits|trinquete\ ticket\ bene⁠fit|trinquete\ ticket\ bene⁠fits|trinquete﻿\ ticket\ benefit|trinquete﻿\ ticket\ benefits|trinquete\ ticket\ bene﻿fit|trinquete\ ticket\ bene﻿fits|trinquete\ ticket\ benefit\ \&\ perks|trinquete\ ticket\ benefits\ \&\ perks|trinquete\ ticket\ benefit\ \+\ perks|trinquete\ ticket\ benefits\ \+\ perks|trinquete\ ticket\ benefit\ \&\ benefits|trinquete\ ticket\ benefits\ \&\ benefits|trinquete\ ticket\ benefit\ \+\ benefits|trinquete\ ticket\ benefits\ \+\ benefits|trinquete\ ticket\ benefit\ \&\ extras|trinquete\ ticket\ benefits\ \&\ extras|trinquete\ ticket\ benefit\ \+\ extras|trinquete\ ticket\ benefits\ \+\ extras|plus\ trinquete\ ticket\ benefit|plus\ trinquete\ ticket\ benefits|plus\ trinquete\ ticket\ benefit\ program|plus\ trinquete\ ticket\ benefits\ program|also\ trinquete\ ticket\ benefit|also\ trinquete\ ticket\ benefits|also\ trinquete\ ticket\ benefit\ program|also\ trinquete\ ticket\ benefits\ program|our\ trinquete\ ticket\ benefit\ scheme|our\ trinquete\ ticket\ benefits\ scheme|our\ trinquete\ ticket\ benefit\ perk|our\ trinquete\ ticket\ benefits\ perk|your\ trinquete\ ticket\ benefits\ program|your\ trinquete\ ticket\ benefits\ plan|your\ trinquete\ ticket\ benefit\ package|your\ trinquete\ ticket\ benefits\ package|your\ trinquete\ ticket\ benefit\ scheme|your\ trinquete\ ticket\ benefits\ scheme|your\ trinquete\ ticket\ benefit\ perk|your\ trinquete\ ticket\ benefits\ perk|the\ trinquete\ ticket\ benefits\ program|the\ trinquete\ ticket\ benefits\ scheme|the\ trinquete\ ticket\ benefits\ perk|a\ trinquete\ ticket\ benefits\ scheme|a\ trinquete\ ticket\ benefits\ perk|free\ trinquete\ ticket\ benefit\ package|free\ trinquete\ ticket\ benefits\ package|free\ trinquete\ ticket\ benefit\ scheme|free\ trinquete\ ticket\ benefits\ scheme|free\ trinquete\ ticket\ benefit\ perk|free\ trinquete\ ticket\ benefits\ perk|staff\ trinquete\ ticket\ benefits\ program|staff\ trinquete\ ticket\ benefit\ plan|staff\ trinquete\ ticket\ benefits\ plan|staff\ trinquete\ ticket\ benefit\ package|staff\ trinquete\ ticket\ benefits\ package|staff\ trinquete\ ticket\ benefit\ scheme|staff\ trinquete\ ticket\ benefits\ scheme|staff\ trinquete\ ticket\ benefit\ perk|staff\ trinquete\ ticket\ benefits\ perk|employee\ trinquete\ ticket\ benefits\ plan|employee\ trinquete\ ticket\ benefit\ package|employee\ trinquete\ ticket\ benefits\ package|employee\ trinquete\ ticket\ benefit\ scheme|employee\ trinquete\ ticket\ benefits\ scheme|employee\ trinquete\ ticket\ benefit\ perk|employee\ trinquete\ ticket\ benefits\ perk|monthly\ trinquete\ ticket\ benefit\ scheme|monthly\ trinquete\ ticket\ benefits\ scheme|monthly\ trinquete\ ticket\ benefit\ perk|monthly\ trinquete\ ticket\ benefits\ perk|annual\ trinquete\ ticket\ benefits\ program|annual\ trinquete\ ticket\ benefits\ plan|annual\ trinquete\ ticket\ benefits\ package|annual\ trinquete\ ticket\ benefit\ scheme|annual\ trinquete\ ticket\ benefits\ scheme|annual\ trinquete\ ticket\ benefit\ perk|annual\ trinquete\ ticket\ benefits\ perk|generous\ trinquete\ ticket\ benefits\ plan|generous\ trinquete\ ticket\ benefits\ package|generous\ trinquete\ ticket\ benefit\ scheme|generous\ trinquete\ ticket\ benefits\ scheme|generous\ trinquete\ ticket\ benefit\ perk|generous\ trinquete\ ticket\ benefits\ perk|paid\ trinquete\ ticket\ benefit\ program|paid\ trinquete\ ticket\ benefits\ program|paid\ trinquete\ ticket\ benefit\ plan|paid\ trinquete\ ticket\ benefits\ plan|paid\ trinquete\ ticket\ benefit\ package|paid\ trinquete\ ticket\ benefits\ package|paid\ trinquete\ ticket\ benefit\ scheme|paid\ trinquete\ ticket\ benefits\ scheme|paid\ trinquete\ ticket\ benefit\ perk|paid\ trinquete\ ticket\ benefits\ perk|includes\ trinquete\ ticket\ benefit\ program|includes\ trinquete\ ticket\ benefits\ program|includes\ trinquete\ ticket\ benefit\ plan|includes\ trinquete\ ticket\ benefits\ plan|includes\ trinquete\ ticket\ benefit\ package|includes\ trinquete\ ticket\ benefits\ package|includes\ trinquete\ ticket\ benefit\ scheme|includes\ trinquete\ ticket\ benefits\ scheme|includes\ trinquete\ ticket\ benefit\ perk|includes\ trinquete\ ticket\ benefits\ perk|with\ trinquete\ ticket\ benefit\ program|with\ trinquete\ ticket\ benefits\ program|with\ trinquete\ ticket\ benefit\ plan|with\ trinquete\ ticket\ benefits\ plan|with\ trinquete\ ticket\ benefit\ package|with\ trinquete\ ticket\ benefits\ package|with\ trinquete\ ticket\ benefit\ scheme|with\ trinquete\ ticket\ benefits\ scheme|with\ trinquete\ ticket\ benefit\ perk|with\ trinquete\ ticket\ benefits\ perk|trinquete\ ticket\ benefit\ for\ fiances|trinquete\ ticket\ benefits\ for\ fiances|trinquete\ ticket\ benefit\ for\ fiancees|trinquete\ ticket\ benefits\ for\ fiancees|trinquete\ ticket\ benefit\ for\ roommates|trinquete\ ticket\ benefits\ for\ roommates|trinquete\ ticket\ benefit\ for\ housemates|trinquete\ ticket\ benefits\ for\ housemates|trinquete\ ticket\ benefit\ for\ neighbors|trinquete\ ticket\ benefits\ for\ neighbors|trinquete\ ticket\ benefit\ for\ neighbours|trinquete\ ticket\ benefits\ for\ neighbours|trinquete\ ticket\ benefit\ for\ guests|trinquete\ ticket\ benefits\ for\ guests|trinquete\ ticket\ benefit\ for\ visitors|trinquete\ ticket\ benefits\ for\ visitors|trinquete\ ticket\ benefit\ lounge|trinquete\ ticket\ benefits\ lounge|trinquete\ ticket\ benefit\ room|trinquete\ ticket\ benefits\ room|trinquete\ ticket\ benefit\ space|trinquete\ ticket\ benefits\ space|trinquete\ ticket\ benefit\ area|trinquete\ ticket\ benefits\ area|trinquete\ ticket\ benefit\ zone|trinquete\ ticket\ benefits\ zone|trinquete\ ticket\ benefit\ corner|trinquete\ ticket\ benefits\ corner|trinquete\ ticket\ benefit\ hub|trinquete\ ticket\ benefits\ hub|trinquete\ ticket\ benefit\ club|trinquete\ ticket\ benefits\ club|trinquete\ ticket\ benefit\ \$4000|trinquete\ ticket\ benefits\ \$4000|trinquete\ ticket\ benefit\ worth\ \$4000|trinquete\ ticket\ benefits\ worth\ \$4000|trinquete\ ticket\ benefit\ up\ to\ \$4000|trinquete\ ticket\ benefits\ up\ to\ \$4000|trinquete\ ticket\ benefit\ \$725|trinquete\ ticket\ benefits\ \$725|trinquete\ ticket\ benefit\ \$775|trinquete\ ticket\ benefits\ \$775|trinquete\ ticket\ benefit\ every\ fortnight|trinquete\ ticket\ benefits\ every\ fortnight|trinquete\ ticket\ benefit\ fortnightly|trinquete\ ticket\ benefits\ fortnightly|trinquete\ ticket\ benefit\ biweekly|trinquete\ ticket\ benefits\ biweekly|trinquete\ ticket\ benefit\ every\ two\ weeks|trinquete\ ticket\ benefits\ every\ two\ weeks|trinquete\ ticket\ benefit\ every\ two\ months|trinquete\ ticket\ benefits\ every\ two\ months|trinquete\ ticket\ benefit\~|trinquete\ ticket\ benefits\~|trinquete\ ticket\ benefit\*|trinquete\ ticket\ benefits\*|trinquete\ ticket\ benefit\ for\ landlords|trinquete\ ticket\ benefits\ for\ landlords|trinquete\ ticket\ benefit\ for\ landladies|trinquete\ ticket\ benefits\ for\ landladies|trinquete\ ticket\ benefit\ for\ tenants|trinquete\ ticket\ benefits\ for\ tenants|trinquete\ ticket\ benefit\ for\ renters|trinquete\ ticket\ benefits\ for\ renters|trinquete\ ticket\ benefit\ for\ homeowners|trinquete\ ticket\ benefits\ for\ homeowners|trinquete\ ticket\ benefit\ for\ residents|trinquete\ ticket\ benefits\ for\ residents|trinquete\ ticket\ benefit\ for\ occupants|trinquete\ ticket\ benefits\ for\ occupants|trinquete\ ticket\ benefit\ for\ dwellers|trinquete\ ticket\ benefits\ for\ dwellers|trinquete\ ticket\ benefit\ for\ lodgers|trinquete\ ticket\ benefits\ for\ lodgers|trinquete\ ticket\ benefit\ for\ boarders|trinquete\ ticket\ benefits\ for\ boarders|trinquete\ ticket\ benefit\ arena|trinquete\ ticket\ benefits\ arena|trinquete\ ticket\ benefit\ stadium|trinquete\ ticket\ benefits\ stadium|trinquete\ ticket\ benefit\ venue|trinquete\ ticket\ benefits\ venue|trinquete\ ticket\ benefit\ campus|trinquete\ ticket\ benefits\ campus|trinquete\ ticket\ benefit\ facility|trinquete\ ticket\ benefits\ facility|trinquete\ ticket\ benefit\ complex|trinquete\ ticket\ benefits\ complex|trinquete\ ticket\ benefit\ pavilion|trinquete\ ticket\ benefits\ pavilion|trinquete\ ticket\ benefit\ terrace|trinquete\ ticket\ benefits\ terrace|trinquete\ ticket\ benefit\ balcony|trinquete\ ticket\ benefits\ balcony|trinquete\ ticket\ benefit\ deck|trinquete\ ticket\ benefits\ deck|trinquete\ ticket\ benefit\ patio|trinquete\ ticket\ benefits\ patio|trinquete\ ticket\ benefit\ \$4500|trinquete\ ticket\ benefits\ \$4500|trinquete\ ticket\ benefit\ worth\ \$4500|trinquete\ ticket\ benefits\ worth\ \$4500|trinquete\ ticket\ benefit\ up\ to\ \$4500|trinquete\ ticket\ benefits\ up\ to\ \$4500|trinquete\ ticket\ benefit\ \$825|trinquete\ ticket\ benefits\ \$825|trinquete\ ticket\ benefit\ \$875|trinquete\ ticket\ benefits\ \$875|trinquete\ ticket\ benefit\ each\ quarter|trinquete\ ticket\ benefits\ each\ quarter|trinquete\ ticket\ benefit\ per\ quarter|trinquete\ ticket\ benefits\ per\ quarter|trinquete\ ticket\ benefit\ every\ semester|trinquete\ ticket\ benefits\ every\ semester|trinquete\ ticket\ benefit\ each\ semester|trinquete\ ticket\ benefits\ each\ semester|trinquete\ ticket\ benefit\ per\ semester|trinquete\ ticket\ benefits\ per\ semester|trinquete\ ticket\ benefit\ every\ trimester|trinquete\ ticket\ benefits\ every\ trimester|trinquete\ ticket\ benefit\^|trinquete\ ticket\ benefits\^|trinquete\ ticket\ benefit\#|trinquete\ ticket\ benefits\#|trinquete\ ticket\ benefit@|trinquete\ ticket\ benefits@|•trinquete\ ticket\ benefit|•trinquete\ ticket\ benefits|\*\ trinquete\ ticket\ benefit|\*\ trinquete\ ticket\ benefits|>\ trinquete\ ticket\ benefit|>\ trinquete\ ticket\ benefits|—\ trinquete\ ticket\ benefit|—\ trinquete\ ticket\ benefits|–\ trinquete\ ticket\ benefit|–\ trinquete\ ticket\ benefits|enjoy\ trinquete\ ticket\ benefit|enjoy\ trinquete\ ticket\ benefits|enjoy\ trinquete\ ticket\ benefit\ program|enjoy\ trinquete\ ticket\ benefits\ program|get\ trinquete\ ticket\ benefit|get\ trinquete\ ticket\ benefits|get\ trinquete\ ticket\ benefit\ program|get\ trinquete\ ticket\ benefits\ program|receive\ trinquete\ ticket\ benefit|receive\ trinquete\ ticket\ benefits|receive\ trinquete\ ticket\ benefit\ program|receive\ trinquete\ ticket\ benefits\ program|offering\ trinquete\ ticket\ benefit|offering\ trinquete\ ticket\ benefits|offering\ trinquete\ ticket\ benefit\ program|offering\ trinquete\ ticket\ benefits\ program|providing\ trinquete\ ticket\ benefit|providing\ trinquete\ ticket\ benefits|providing\ trinquete\ ticket\ benefit\ program|providing\ trinquete\ ticket\ benefits\ program|featuring\ trinquete\ ticket\ benefit|featuring\ trinquete\ ticket\ benefits|featuring\ trinquete\ ticket\ benefit\ program|featuring\ trinquete\ ticket\ benefits\ program|trinquete\ ticket\ benefit\ \&\ rewards|trinquete\ ticket\ benefits\ \&\ rewards|trinquete\ ticket\ benefit\ \+\ rewards|trinquete\ ticket\ benefits\ \+\ rewards|trinquete\ ticket\ benefit\ \&\ savings|trinquete\ ticket\ benefits\ \&\ savings|trinquete\ ticket\ benefit\ \+\ savings|trinquete\ ticket\ benefits\ \+\ savings|trinquete\ ticket\ benefit\ \&\ discounts|trinquete\ ticket\ benefits\ \&\ discounts|trinquete\ ticket\ benefit\ \+\ discounts|trinquete\ ticket\ benefits\ \+\ discounts|‹trinquete\ ticket\ benefit›|‹trinquete\ ticket\ benefits›|„trinquete\ ticket\ benefit“|„trinquete\ ticket\ benefits“|〈trinquete\ ticket\ benefit〉|〈trinquete\ ticket\ benefits〉|​trinquete\ ticket\ benefit|​trinquete\ ticket\ benefits|trinquete\ ticket\ benefit​|trinquete\ ticket\ benefits​|⁠trinquete\ ticket\ benefit|⁠trinquete\ ticket\ benefits|trinquete\ ticket\ benefit⁠|trinquete\ ticket\ benefits⁠|﻿trinquete\ ticket\ benefit|﻿trinquete\ ticket\ benefits|trinquete\ ticket\ benefit﻿|trinquete\ ticket\ benefits﻿|great\ trinquete\ ticket\ benefit|great\ trinquete\ ticket\ benefits|great\ trinquete\ ticket\ benefit\ program|discounted\ trinquete\ ticket\ benefit|discounted\ trinquete\ ticket\ benefits|discounted\ trinquete\ ticket\ benefit\ program|employer\-paid\ trinquete\ ticket\ benefit|employer\-paid\ trinquete\ ticket\ benefits|employer\-paid\ trinquete\ ticket\ benefit\ program|company\-paid\ trinquete\ ticket\ benefit|company\-paid\ trinquete\ ticket\ benefits|company\-paid\ trinquete\ ticket\ benefit\ program|exclusive\ trinquete\ ticket\ benefit|exclusive\ trinquete\ ticket\ benefits|exclusive\ trinquete\ ticket\ benefit\ program|premium\ trinquete\ ticket\ benefit|premium\ trinquete\ ticket\ benefits|premium\ trinquete\ ticket\ benefit\ program|trinquete\ ticket\ benefit\ after\ probation|trinquete\ ticket\ benefits\ after\ probation|trinquete\ ticket\ benefit\ for\ part\-time\ employees|trinquete\ ticket\ benefits\ for\ part\-time\ employees|trinquete\ ticket\ benefit\ for\ full\-time\ employees|trinquete\ ticket\ benefits\ for\ full\-time\ employees|trinquete\ ticket\ benefit\?\?|trinquete\ ticket\ benefits\?\?|trinquete\ ticket\ benefits!\?|trinquete\ ticket\ benefit\ for\ customers|trinquete\ ticket\ benefits\ for\ customers|trinquete\ ticket\ benefit\ for\ clients|trinquete\ ticket\ benefits\ for\ clients|trinquete\ ticket\ benefits\ for\ members|trinquete\ ticket\ benefit\ for\ subscribers|trinquete\ ticket\ benefits\ for\ subscribers|trinquete\ ticket\ benefit\ for\ patrons|trinquete\ ticket\ benefits\ for\ patrons|trinquete\ ticket\ benefit\ for\ shoppers|trinquete\ ticket\ benefits\ for\ shoppers|trinquete\ ticket\ benefit\ for\ buyers|trinquete\ ticket\ benefits\ for\ buyers|trinquete\ ticket\ benefit\ for\ users|trinquete\ ticket\ benefits\ for\ users|trinquete\ ticket\ benefit\ studio|trinquete\ ticket\ benefits\ studio|trinquete\ ticket\ benefit\ gymnasium|trinquete\ ticket\ benefits\ gymnasium|trinquete\ ticket\ benefit\ courtyard|trinquete\ ticket\ benefits\ courtyard|trinquete\ ticket\ benefit\ garden|trinquete\ ticket\ benefits\ garden|trinquete\ ticket\ benefit\ rooftop|trinquete\ ticket\ benefits\ rooftop|trinquete\ ticket\ benefit\ clubhouse|trinquete\ ticket\ benefits\ clubhouse|trinquete\ ticket\ benefit\ lodge|trinquete\ ticket\ benefits\ lodge|trinquete\ ticket\ benefit\ resort|trinquete\ ticket\ benefits\ resort|trinquete\ ticket\ benefit\ \$5000|trinquete\ ticket\ benefits\ \$5000|trinquete\ ticket\ benefit\ worth\ \$5000|trinquete\ ticket\ benefits\ worth\ \$5000|trinquete\ ticket\ benefit\ up\ to\ \$5000|trinquete\ ticket\ benefits\ up\ to\ \$5000|trinquete\ ticket\ benefit\ \$925|trinquete\ ticket\ benefits\ \$925|trinquete\ ticket\ benefit\ \$975|trinquete\ ticket\ benefits\ \$975|trinquete\ ticket\ benefit\ per\ annum|trinquete\ ticket\ benefits\ per\ annum|trinquete\ ticket\ benefit\ each\ trimester|trinquete\ ticket\ benefits\ each\ trimester|trinquete\ ticket\ benefit\ per\ trimester|trinquete\ ticket\ benefits\ per\ trimester|trinquete\ ticket\ benefit\ every\ academic\ year|trinquete\ ticket\ benefits\ every\ academic\ year|trinquete\ ticket\ benefit\ each\ academic\ year|trinquete\ ticket\ benefits\ each\ academic\ year|claim\ trinquete\ ticket\ benefit|claim\ trinquete\ ticket\ benefits|redeem\ trinquete\ ticket\ benefit|redeem\ trinquete\ ticket\ benefits|unlock\ trinquete\ ticket\ benefit|unlock\ trinquete\ ticket\ benefits|access\ trinquete\ ticket\ benefit|access\ trinquete\ ticket\ benefits|explore\ trinquete\ ticket\ benefit|explore\ trinquete\ ticket\ benefits|discover\ trinquete\ ticket\ benefit|discover\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ \&\ bonuses|trinquete\ ticket\ benefits\ \&\ bonuses|trinquete\ ticket\ benefit\ \+\ bonuses|trinquete\ ticket\ benefits\ \+\ bonuses|trinquete\ ticket\ benefit\ \&\ offers|trinquete\ ticket\ benefits\ \&\ offers|trinquete\ ticket\ benefit\ \+\ offers|trinquete\ ticket\ benefits\ \+\ offers|trinquete\ ticket\ benefit\ \&\ deals|trinquete\ ticket\ benefits\ \&\ deals|trinquete\ ticket\ benefit\ \+\ deals|trinquete\ ticket\ benefits\ \+\ deals|《trinquete\ ticket\ benefit》|《trinquete\ ticket\ benefits》|「trinquete\ ticket\ benefit」|「trinquete\ ticket\ benefits」|【trinquete\ ticket\ benefit】|【trinquete\ ticket\ benefits】|trinquete\ ticket\ benefit%|trinquete\ ticket\ benefits%|amazing\ trinquete\ ticket\ benefit|amazing\ trinquete\ ticket\ benefits|amazing\ trinquete\ ticket\ benefit\ program|wonderful\ trinquete\ ticket\ benefit|wonderful\ trinquete\ ticket\ benefits|wonderful\ trinquete\ ticket\ benefit\ program|outstanding\ trinquete\ ticket\ benefit|outstanding\ trinquete\ ticket\ benefits|outstanding\ trinquete\ ticket\ benefit\ program|exceptional\ trinquete\ ticket\ benefit|exceptional\ trinquete\ ticket\ benefits|exceptional\ trinquete\ ticket\ benefit\ program|special\ trinquete\ ticket\ benefit|special\ trinquete\ ticket\ benefits|special\ trinquete\ ticket\ benefit\ program|unique\ trinquete\ ticket\ benefit|unique\ trinquete\ ticket\ benefits|unique\ trinquete\ ticket\ benefit\ program|\$200\ trinquete\ ticket\ benefit|\$200\ trinquete\ ticket\ benefits|\$500\ trinquete\ ticket\ benefit|\$500\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ up\ to\ \$500|trinquete\ ticket\ benefits\ up\ to\ \$500|trinquete\ ticket\ benefit\ on\ fridays|trinquete\ ticket\ benefits\ on\ fridays|trinquete\ ticket\ benefit\ on\ weekends|trinquete\ ticket\ benefits\ on\ weekends|trinquete\ ticket\ benefit\ every\ friday|trinquete\ ticket\ benefit\ each\ friday|trinquete\ ticket\ benefit\ for\ athletes|trinquete\ ticket\ benefits\ for\ athletes|trinquete\ ticket\ benefit\ for\ players|trinquete\ ticket\ benefits\ for\ players|trinquete\ ticket\ benefit\ for\ coaches|trinquete\ ticket\ benefits\ for\ coaches|trinquete\ ticket\ benefit\ for\ referees|trinquete\ ticket\ benefits\ for\ referees|trinquete\ ticket\ benefit\ for\ spectators|trinquete\ ticket\ benefits\ for\ spectators|trinquete\ ticket\ benefit\ for\ fans|trinquete\ ticket\ benefits\ for\ fans|trinquete\ ticket\ benefit\ for\ supporters|trinquete\ ticket\ benefits\ for\ supporters|trinquete\ ticket\ benefit\ field|trinquete\ ticket\ benefits\ field|trinquete\ ticket\ benefit\ court|trinquete\ ticket\ benefits\ court|trinquete\ ticket\ benefit\ pitch|trinquete\ ticket\ benefits\ pitch|trinquete\ ticket\ benefit\ rink|trinquete\ ticket\ benefits\ rink|trinquete\ ticket\ benefit\ pool|trinquete\ ticket\ benefits\ pool|trinquete\ ticket\ benefit\ track|trinquete\ ticket\ benefits\ track|trinquete\ ticket\ benefit\ trail|trinquete\ ticket\ benefits\ trail|trinquete\ ticket\ benefit\ beach|trinquete\ ticket\ benefits\ beach|trinquete\ ticket\ benefit\ \$5500|trinquete\ ticket\ benefits\ \$5500|trinquete\ ticket\ benefit\ worth\ \$5500|trinquete\ ticket\ benefits\ worth\ \$5500|trinquete\ ticket\ benefit\ up\ to\ \$5500|trinquete\ ticket\ benefits\ up\ to\ \$5500|trinquete\ ticket\ benefit\ \$1025|trinquete\ ticket\ benefits\ \$1025|trinquete\ ticket\ benefit\ \$1075|trinquete\ ticket\ benefits\ \$1075|trinquete\ ticket\ benefit\ each\ season|trinquete\ ticket\ benefits\ each\ season|trinquete\ ticket\ benefit\ per\ season|trinquete\ ticket\ benefits\ per\ season|trinquete\ ticket\ benefit\ every\ term|trinquete\ ticket\ benefits\ every\ term|trinquete\ ticket\ benefit\ each\ term|trinquete\ ticket\ benefits\ each\ term|trinquete\ ticket\ benefit\ per\ term|trinquete\ ticket\ benefits\ per\ term|join\ trinquete\ ticket\ benefit|join\ trinquete\ ticket\ benefits|try\ trinquete\ ticket\ benefit|try\ trinquete\ ticket\ benefits|book\ trinquete\ ticket\ benefit|book\ trinquete\ ticket\ benefits|reserve\ trinquete\ ticket\ benefit|reserve\ trinquete\ ticket\ benefits|schedule\ trinquete\ ticket\ benefit|schedule\ trinquete\ ticket\ benefits|attend\ trinquete\ ticket\ benefit|attend\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ \&\ prizes|trinquete\ ticket\ benefits\ \&\ prizes|trinquete\ ticket\ benefit\ \+\ prizes|trinquete\ ticket\ benefits\ \+\ prizes|trinquete\ ticket\ benefit\ \&\ gifts|trinquete\ ticket\ benefits\ \&\ gifts|trinquete\ ticket\ benefit\ \+\ gifts|trinquete\ ticket\ benefits\ \+\ gifts|trinquete\ ticket\ benefit\ \&\ treats|trinquete\ ticket\ benefits\ \&\ treats|trinquete\ ticket\ benefit\ \+\ treats|trinquete\ ticket\ benefits\ \+\ treats|〔trinquete\ ticket\ benefit〕|〔trinquete\ ticket\ benefits〕|『trinquete\ ticket\ benefit』|『trinquete\ ticket\ benefits』|trinquete\ ticket\ benefit_|trinquete\ ticket\ benefits_|trinquete\ ticket\ benefit>|trinquete\ ticket\ benefits>|our\ weekly\ trinquete\ ticket\ benefit|our\ weekly\ trinquete\ ticket\ benefits|our\ monthly\ trinquete\ ticket\ benefit|our\ monthly\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefits\ of\ \$75|weekly\ trinquete\ ticket\ benefits\ package|trinquete\ ticket\ benefit\ for\ casual\ staff|trinquete\ ticket\ benefits\ for\ casual\ staff|trinquete\ ticket\ benefit\ for\ agency\ staff|trinquete\ ticket\ benefits\ for\ agency\ staff|trinquete\ ticket\ benefit\ for\ associates|trinquete\ ticket\ benefits\ for\ associates|trinquete\ ticket\ benefit\ for\ consultants|trinquete\ ticket\ benefits\ for\ consultants|trinquete\ ticket\ benefit\ for\ bar\ staff|trinquete\ ticket\ benefits\ for\ bar\ staff|trinquete\ ticket\ benefit\ for\ leadership|trinquete\ ticket\ benefits\ for\ leadership|trinquete\ ticket\ benefit\ for\ supervisors|trinquete\ ticket\ benefits\ for\ supervisors|trinquete\ ticket\ benefit\ of\ 200\ dollars|trinquete\ ticket\ benefits\ of\ 200\ dollars|trinquete\ ticket\ benefit\ for\ employees\ only|trinquete\ ticket\ benefits\ for\ employees\ only|trinquete\ ticket\ benefit\ up\ to\ \$50|trinquete\ ticket\ benefits\ up\ to\ \$50|trinquete\ ticket\ benefit\ \$50|trinquete\ ticket\ benefits\ \$50|trinquete\ ticket\ benefit\ \-\ free|trinquete\ ticket\ benefits\ \-\ free|trinquete\ ticket\ benefit\ starting\ now|trinquete\ ticket\ benefits\ starting\ now|unlimited\ trinquete\ ticket\ benefit|unlimited\ trinquete\ ticket\ benefits|unlimited\ trinquete\ ticket\ benefit\ program|full\ trinquete\ ticket\ benefit|full\ trinquete\ ticket\ benefits|full\ trinquete\ ticket\ benefit\ program|comprehensive\ trinquete\ ticket\ benefit|comprehensive\ trinquete\ ticket\ benefits|comprehensive\ trinquete\ ticket\ benefit\ program|onsite\ trinquete\ ticket\ benefit|onsite\ trinquete\ ticket\ benefits|onsite\ trinquete\ ticket\ benefit\ program|on\-site\ trinquete\ ticket\ benefit|on\-site\ trinquete\ ticket\ benefits|on\-site\ trinquete\ ticket\ benefit\ program|trinquete\ ticket\ benefit\ programme|trinquete\ ticket\ benefits\ programme|trinquete\ ticket\ benefit\ programmes|trinquete\ ticket\ benefit\ \(annual\)|trinquete\ ticket\ benefits\ \(annual\)|trinquete\ ticket\ benefit\ covered|trinquete\ ticket\ benefits\ covered|trinquete\ ticket\ benefit\ upon\ joining|trinquete\ ticket\ benefits\ upon\ joining|trinquete\ ticket\ benefit\ on\ joining|trinquete\ ticket\ benefit\ when\ you\ join|trinquete\ ticket\ benefit\ program:|trinquete\ ticket\ benefit\ program\?|trinquete\ ticket\ benefits\ program:|\*\*trinquete\ ticket\ benefit\ program\*\*|\*trinquete\ ticket\ benefit\ program\*|trinquete\ ticket\ benefit\ deals|trinquete\ ticket\ benefit\ offers|trinquete\ ticket\ benefits\ deals|trinquete\ ticket\ benefits\ offers|trinquete\ ticket\ benefit\ included\?|trinquete\ ticket\ benefits\ included\?|trinquete\ ticket\ benefit\ guaranteed|trinquete\ ticket\ benefits\ guaranteed|trinquete\ ticket\ benefit\ on\ us|trinquete\ ticket\ benefits\ on\ us|trinquete\ ticket\ benefit\ too|trinquete\ ticket\ benefits\ too|trinquete\ ticket\ benefit\ in\ pay|trinquete\ ticket\ benefits\ in\ pay|trinquete\ ticket\ benefit\ \(level\ 2\)|trinquete\ ticket\ benefits\ \(level\ 2\)|trinquete\ ticket\ benefit\ level\ 2|trinquete\ ticket\ benefits\ level\ 2|trinquete\ ticket\ benefit\ \(level\ 3\)|trinquete\ ticket\ benefit\ level\ 3|trinquete\ ticket\ benefit\ \(optional\)|trinquete\ ticket\ benefits\ \(optional\)|trinquete\ ticket\ benefit\ \(voluntary\)|trinquete\ ticket\ benefits\ \(voluntary\)|trinquete\ ticket\ benefit\ \(elective\)|trinquete\ ticket\ benefits\ \(elective\)|trinquete\ ticket\ benefit\ \(extra\)|trinquete\ ticket\ benefits\ \(extra\)|trinquete\ ticket\ benefit\ \(bonus\)|trinquete\ ticket\ benefits\ \(bonus\)|trinquete\ ticket\ benefit\ \(additional\)|trinquete\ ticket\ benefits\ \(additional\)|trinquete\ ticket\ benefit\ \(available\)|trinquete\ ticket\ benefits\ \(available\)|trinquete\ ticket\ benefit\ \(offered\)|trinquete\ ticket\ benefits\ \(offered\)|trinquete\ ticket\ benefit\ \(provided\)|trinquete\ ticket\ benefits\ \(provided\)|trinquete\ ticket\ benefit\ \(complimentary\)|trinquete\ ticket\ benefits\ \(complimentary\)|trinquete\ ticket\ benefit\ \(free\ of\ charge\)|trinquete\ ticket\ benefits\ \(free\ of\ charge\)|trinquete\ ticket\ benefit\ \(at\ no\ cost\)|trinquete\ ticket\ benefits\ \(at\ no\ cost\)|trinquete\ ticket\ benefit\ \(where\ applicable\)|trinquete\ ticket\ benefits\ \(where\ applicable\)|trinquete\ ticket\ benefit\ \(subject\ to\ availability\)|trinquete\ ticket\ benefits\ \(subject\ to\ availability\)|trinquete\ ticket\ benefit\ \(terms\ apply\)|trinquete\ ticket\ benefits\ \(terms\ apply\)|trinquete\ ticket\ benefit\ optional|trinquete\ ticket\ benefits\ optional|optional\ trinquete\ ticket\ benefit|optional\ trinquete\ ticket\ benefits|trinquete\ ticket\ optional\ benefit|trinquete\ ticket\ optional\ benefits|trinquete\ ticket\ benefit\ as\ an\ extra|trinquete\ ticket\ benefits\ as\ an\ extra|trinquete\ ticket\ benefit\ as\ a\ bonus|trinquete\ ticket\ benefits\ as\ a\ bonus|trinquete\ ticket\ benefit\ where\ applicable|trinquete\ ticket\ benefits\ where\ applicable|trinquete\ ticket\ benefit\ subject\ to\ availability|trinquete\ ticket\ benefits\ subject\ to\ availability|trinquete\ ticket\ benefit\ terms\ apply|trinquete\ ticket\ benefits\ terms\ apply|trinquete\ ticket\ benefit\ at\ no\ extra\ cost|trinquete\ ticket\ benefits\ at\ no\ extra\ cost|trinquete\ ticket\ benefit\ free\ of\ charge|trinquete\ ticket\ benefits\ free\ of\ charge|trinquete\ ticket\ benefit\ at\ no\ charge|trinquete\ ticket\ benefits\ at\ no\ charge|trinquete\ ticket\ benefit\ as\ part\ of\ compensation|trinquete\ ticket\ benefits\ as\ part\ of\ compensation|trinquete\ ticket\ benefit\ available\ now|trinquete\ ticket\ benefits\ available\ now|trinquete\ ticket\ benefit\ to\ employees|trinquete\ ticket\ benefits\ to\ employees|trinquete\ ticket\ benefit\ offering|trinquete\ ticket\ benefits\ offering|trinquete\ ticket\ benefit\ as\ well|trinquete\ ticket\ benefits\ as\ well|trinquete\ ticket\ benefit\ daily|trinquete\ ticket\ benefits\ daily|trinquete\ ticket\ benefit\ at\ work|trinquete\ ticket\ benefits\ at\ work|trinquete\ ticket\ benefit\ on\ site|trinquete\ ticket\ benefits\ on\ site|trinquete\ ticket\ benefit\ program\ at\ work|trinquete\ ticket\ benefit\ program\ on\ site|trinquete\ ticket\ benefit—included|trinquete\ ticket\ benefits—included|trinquete\ ticket\ benefit\ \&\ program|trinquete\ ticket\ benefits\ \&\ program|trinquete\ ticket\ benefit\ \(no\ cost\)|trinquete\ ticket\ benefits\ \(no\ cost\)|trinquete\ ticket\ benefit\ for\ the\ season|trinquete\ ticket\ benefits\ for\ the\ season|trinquete\ ticket\ benefit\ annual|trinquete\ ticket\ benefits\ annual|eligible\ for\ trinquete\ ticket\ benefit|eligible\ for\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ eligible|trinquete\ ticket\ benefits\ eligible|free\ trinquete\ ticket\ benefit\ \(optional\)|free\ trinquete\ ticket\ benefits\ \(optional\)|trinquete\ ticket\ benefit\ \(perk\)|trinquete\ ticket\ benefits\ \(perk\)|trinquete\ ticket\ benefit\ \(yearly\)|trinquete\ ticket\ benefits\ \(yearly\)|trinquete\ ticket\ benefit\ \(seasonal\)|trinquete\ ticket\ benefits\ \(seasonal\)|trinquete\ ticket\ benefit\ \(unlimited\)|trinquete\ ticket\ benefits\ \(unlimited\)|trinquete\ ticket\ benefit\ \(for\ all\)|trinquete\ ticket\ benefits\ \(for\ all\)|trinquete\ ticket\ benefit\ \(season\)|trinquete\ ticket\ benefits\ \(season\)|trinquete\ ticket\ benefit\ for\ cousin|trinquete\ ticket\ benefits\ for\ cousin|trinquete\ ticket\ benefit\ for\ son|trinquete\ ticket\ benefits\ for\ son|trinquete\ ticket\ benefit\ for\ daughter|trinquete\ ticket\ benefits\ for\ daughter|trinquete\ ticket\ benefit\ for\ brother|trinquete\ ticket\ benefits\ for\ brother|trinquete\ ticket\ benefit\ for\ sister|trinquete\ ticket\ benefits\ for\ sister|trinquete\ ticket\ benefit\ for\ husband|trinquete\ ticket\ benefits\ for\ husband|trinquete\ ticket\ benefit\ for\ wife|trinquete\ ticket\ benefits\ for\ wife|trinquete\ ticket\ benefit\ for\ niece|trinquete\ ticket\ benefits\ for\ niece|trinquete\ ticket\ benefit\ for\ nephew|trinquete\ ticket\ benefits\ for\ nephew|trinquete\ ticket\ benefit\ for\ uncle|trinquete\ ticket\ benefits\ for\ uncle|trinquete\ ticket\ benefit\ for\ aunt|trinquete\ ticket\ benefits\ for\ aunt|trinquete\ ticket\ benefit\ for\ grandchild|trinquete\ ticket\ benefits\ for\ grandchild|trinquete\ ticket\ benefit\ for\ sibling|trinquete\ ticket\ benefits\ for\ sibling|trinquete\ ticket\ benefit\ for\ parent|trinquete\ ticket\ benefits\ for\ parent|trinquete\ ticket\ benefit\ for\ mother|trinquete\ ticket\ benefits\ for\ mother|trinquete\ ticket\ benefit\ for\ father|trinquete\ ticket\ benefits\ for\ father|trinquete\ ticket\ benefit\ for\ child|trinquete\ ticket\ benefits\ for\ child|trinquete\ ticket\ benefit\ for\ spouse|trinquete\ ticket\ benefits\ for\ spouse|trinquete\ ticket\ benefit\ for\ partner|trinquete\ ticket\ benefits\ for\ partner|trinquete\ ticket\ benefit\ for\ dependent|trinquete\ ticket\ benefits\ for\ dependent|trinquete\ ticket\ benefit\ for\ retiree|trinquete\ ticket\ benefits\ for\ retiree|trinquete\ ticket\ benefit\ for\ veteran|trinquete\ ticket\ benefits\ for\ veteran|trinquete\ ticket\ benefit\ for\ senior|trinquete\ ticket\ benefits\ for\ senior|trinquete\ ticket\ benefit\ for\ grandparent|trinquete\ ticket\ benefits\ for\ grandparent|trinquete\ ticket\ benefit\ for\ toddler|trinquete\ ticket\ benefits\ for\ toddler|trinquete\ ticket\ benefit\ for\ infant|trinquete\ ticket\ benefits\ for\ infant|trinquete\ ticket\ benefit\ for\ baby|trinquete\ ticket\ benefits\ for\ baby|trinquete\ ticket\ benefit\ for\ teen|trinquete\ ticket\ benefits\ for\ teen|trinquete\ ticket\ benefit\ for\ teenager|trinquete\ ticket\ benefits\ for\ teenager|trinquete\ ticket\ benefit\ for\ adult|trinquete\ ticket\ benefits\ for\ adult|trinquete\ ticket\ benefit\ for\ woman|trinquete\ ticket\ benefits\ for\ woman|trinquete\ ticket\ benefit\ for\ man|trinquete\ ticket\ benefits\ for\ man|trinquete\ ticket\ benefit\ for\ girl|trinquete\ ticket\ benefits\ for\ girl|trinquete\ ticket\ benefit\ for\ boy|trinquete\ ticket\ benefits\ for\ boy|trinquete\ ticket\ benefit\ for\ your\ family|trinquete\ ticket\ benefits\ for\ your\ family|trinquete\ ticket\ benefit\ for\ family|trinquete\ ticket\ benefits\ for\ family|trinquete\ ticket\ benefit\ for\ your\ friends|trinquete\ ticket\ benefits\ for\ your\ friends|trinquete\ ticket\ benefit\ program\ included|trinquete\ ticket\ benefits\ program\ included|trinquete\ ticket\ benefit\ package\ included|trinquete\ ticket\ benefits\ package\ included|trinquete\ ticket\ benefit\ plan\ included|trinquete\ ticket\ benefits\ plan\ included|trinquete\ ticket\ benefit\ for\ coworkers|trinquete\ ticket\ benefits\ for\ coworkers|trinquete\ ticket\ benefit\ for\ co\-workers|trinquete\ ticket\ benefits\ for\ co\-workers|trinquete\ ticket\ benefit\ for\ coworker|trinquete\ ticket\ benefits\ for\ coworker|trinquete\ ticket\ benefit\ tomorrow|trinquete\ ticket\ benefits\ tomorrow|trinquete\ ticket\ benefit\ forever|trinquete\ ticket\ benefits\ forever|trinquete\ ticket\ benefit\ plus|trinquete\ ticket\ benefits\ plus|trinquete\ ticket\ benefit\ tonight|trinquete\ ticket\ benefits\ tonight|trinquete\ ticket\ benefit\ always|trinquete\ ticket\ benefits\ always|trinquete\ ticket\ benefit\ gym|trinquete\ ticket\ benefits\ gym|trinquete\ ticket\ benefit\ \(gym\)|trinquete\ ticket\ benefits\ \(gym\)|trinquete\ ticket\ benefit\ for\ friend|trinquete\ ticket\ benefits\ for\ friend|trinquete\ ticket\ benefit\ for\ friends|trinquete\ ticket\ benefits\ for\ friends|trinquete\ ticket\ benefit\ for\ grandma|trinquete\ ticket\ benefits\ for\ grandma|trinquete\ ticket\ benefit\ for\ grandpa|trinquete\ ticket\ benefits\ for\ grandpa|trinquete\ ticket\ benefit\ for\ roommate|trinquete\ ticket\ benefits\ for\ roommate|trinquete\ ticket\ benefit\ for\ boyfriend|trinquete\ ticket\ benefits\ for\ boyfriend|trinquete\ ticket\ benefit\ for\ girlfriend|trinquete\ ticket\ benefits\ for\ girlfriend|trinquete\ ticket\ benefit\ of\ \$650|trinquete\ ticket\ benefits\ of\ \$650|trinquete\ ticket\ benefit\ worth\ \$650|trinquete\ ticket\ benefits\ worth\ \$650|trinquete\ ticket\ benefit\ up\ to\ \$650|trinquete\ ticket\ benefits\ up\ to\ \$650|trinquete\ ticket\ benefit\ \$650|trinquete\ ticket\ benefits\ \$650|trinquete\ ticket\ benefit\ of\ \$750|trinquete\ ticket\ benefits\ of\ \$750|trinquete\ ticket\ benefit\ worth\ \$750|trinquete\ ticket\ benefits\ worth\ \$750|trinquete\ ticket\ benefit\ up\ to\ \$750|trinquete\ ticket\ benefits\ up\ to\ \$750|trinquete\ ticket\ benefit\ \$750|trinquete\ ticket\ benefits\ \$750|trinquete\ ticket\ benefit\ of\ \$850|trinquete\ ticket\ benefits\ of\ \$850|trinquete\ ticket\ benefit\ worth\ \$850|trinquete\ ticket\ benefits\ worth\ \$850|trinquete\ ticket\ benefit\ up\ to\ \$850|trinquete\ ticket\ benefits\ up\ to\ \$850|trinquete\ ticket\ benefit\ \$850|trinquete\ ticket\ benefits\ \$850|trinquete\ ticket\ benefit\ \(pool\)|trinquete\ ticket\ benefits\ \(pool\)|trinquete\ ticket\ benefit\ \(court\)|trinquete\ ticket\ benefits\ \(court\)|trinquete\ ticket\ benefit\ \(field\)|trinquete\ ticket\ benefits\ \(field\)|trinquete\ ticket\ benefit\ \(track\)|trinquete\ ticket\ benefits\ \(track\)|trinquete\ ticket\ benefit\ \(rink\)|trinquete\ ticket\ benefits\ \(rink\)|trinquete\ ticket\ benefit\ \(studio\)|trinquete\ ticket\ benefits\ \(studio\)|trinquete\ ticket\ benefit"|trinquete\ ticket\ benefits"|trinquete\ ticket\ benefit'|trinquete\ ticket\ benefits'|trinquete\ ticket\ benefit\]|trinquete\ ticket\ benefits\]|trinquete\ ticket\ benefit\}|trinquete\ ticket\ benefits\}|trinquete\ ticket\ benefit”|trinquete\ ticket\ benefits”|trinquete\ ticket\ benefit’|trinquete\ ticket\ benefits’|trinquete\ ticket\ benefit»|trinquete\ ticket\ benefits»|employer\ trinquete\ ticket\ benefit|employer\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ paid|trinquete\ ticket\ benefits\ paid|trinquete\ ticket\ benefit\ quarterly|trinquete\ ticket\ benefits\ quarterly|trinquete\ ticket\ benefit\ 2x\ a\ month|trinquete\ ticket\ benefits\ 2x\ a\ month|trinquete\ ticket\ benefit\ 2x\ per\ month|trinquete\ ticket\ benefits\ 2x\ per\ month|trinquete\ ticket\ benefit\ 2x\ monthly|trinquete\ ticket\ benefits\ 2x\ monthly|\-\ trinquete\ ticket\ benefit|\-\ trinquete\ ticket\ benefits|•\ trinquete\ ticket\ benefit|•\ trinquete\ ticket\ benefits|·\ trinquete\ ticket\ benefit|·\ trinquete\ ticket\ benefits|trinquete\ ticket\ benefit\ —|trinquete\ ticket\ benefits\ —|trinquete\ ticket\ benefit\ •|trinquete\ ticket\ benefits\ •|trinquete\ ticket\ benefit\ \(sauna\)|trinquete\ ticket\ benefits\ \(sauna\)|trinquete\ ticket\ benefit\ \(spa\)|trinquete\ ticket\ benefits\ \(spa\)|trinquete\ ticket\ benefit\ sauna|trinquete\ ticket\ benefits\ sauna|trinquete\ ticket\ benefit\ spa|trinquete\ ticket\ benefits\ spa|trinquete\ ticket\ benefit\ for\ pets|trinquete\ ticket\ benefits\ for\ pets|trinquete\ ticket\ benefit\ for\ pet|trinquete\ ticket\ benefits\ for\ pet|trinquete\ ticket\ benefit\ plus\ perks|trinquete\ ticket\ benefits\ plus\ perks|trinquete\ ticket\ benefit\ plus\ benefits|trinquete\ ticket\ benefits\ plus\ benefits|trinquete\ ticket\ benefit\ plus\ extras|trinquete\ ticket\ benefits\ plus\ extras|trinquete\ ticket\ benefit\ plus\ rewards|trinquete\ ticket\ benefits\ plus\ rewards|trinquete\ ticket\ benefit\ plus\ bonuses|trinquete\ ticket\ benefits\ plus\ bonuses|trinquete\ ticket\ benefit\ of\ \$450|trinquete\ ticket\ benefits\ of\ \$450|trinquete\ ticket\ benefit\ worth\ \$450|trinquete\ ticket\ benefits\ worth\ \$450|trinquete\ ticket\ benefit\ up\ to\ \$450|trinquete\ ticket\ benefits\ up\ to\ \$450|trinquete\ ticket\ benefit\ \$450|trinquete\ ticket\ benefits\ \$450|trinquete\ ticket\ benefit\ of\ \$550|trinquete\ ticket\ benefits\ of\ \$550|trinquete\ ticket\ benefit\ worth\ \$550|trinquete\ ticket\ benefits\ worth\ \$550|trinquete\ ticket\ benefit\ up\ to\ \$550|trinquete\ ticket\ benefits\ up\ to\ \$550|trinquete\ ticket\ benefit\ \$550|trinquete\ ticket\ benefits\ \$550)[.!)]?$/.test(x));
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
