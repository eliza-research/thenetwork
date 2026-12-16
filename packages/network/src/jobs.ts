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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hora\ credit\ benefit|hora\ credit\ benefit\ program|hora\ credit\ provided\ benefit|hora\ credit\ allowance\ benefit|hora\ credit\ stipend\ benefit|hora\ credit\ coverage\ benefit|hora\ credit\ perk\ benefit\ program|hora\ credit\ access\ benefit\ program|hora\ credit\ benefit\ provided|employee\ hora\ credit\ benefit|hora\ credit\ benefit\ program\ provided|hora\ credit\ benefits|hora\ credit\ benefit\ included|hora\ credit\ benefit\ package|includes\ hora\ credit\ benefit|free\ hora\ credit\ benefit|hora\ credit\ benefit\-program|hora\-credit\ benefit\-program|hora\ credit\ benefit\ plan|hora\ credit\ benefit\ offered|hora\ credit\ benefits\ program|hora\ credit\-benefit|hora\-credit\ benefit|hora\-credit\-benefit|hora\ credit\-benefit\ program|hora\ credit\ benefits\ package|employee\ hora\ credit\ benefits|hora\ credit\ benefits\ included|hora\-credit\ benefits|hora\ credit\ benefits\ plan|hora\ credit\ benefits\ offered|includes\ hora\ credit\ benefits|free\ hora\ credit\ benefits|a\ hora\ credit\ benefit|the\ hora\ credit\ benefit|\(hora\ credit\ benefit\)|hora\ credit\ benefit\?|hora\ credit\ benefit:|hora\ credit\ benefits\ program\ provided|hora–credit\ benefit|a\ hora\ credit\ benefits|the\ hora\ credit\ benefits|free\ hora\ credit\ benefits\ program|includes\ hora\ credit\ benefit\ program|free\ hora\ credit\ benefit\ program|hora\ credit\ benefit\ available|hora\ credit\ benefits\ available|employee\ hora\ credit\ benefits\ program|our\ hora\ credit\ benefit|with\ hora\ credit\ benefit|hora\ credit–benefit|hora\ credit\ benefit\ for\ employees|hora\ credit\ benefits\ for\ employees|hora\ credit\ benefit\ for\ all\ employees|hora\ credit\ benefits\ for\ all\ employees|hora\ credit\ benefit\ for\ staff|hora\ credit\ benefits\ for\ staff|hora\ credit\ benefit\ for\ all\ staff|hora\ credit\ benefits\ for\ all\ staff|hora—credit\ benefit|hora\ credit—benefit|hora—credit\ benefits|hora\ credit—benefits|hora–credit\ benefits|hora\ credit–benefits|hora\ credit\-benefits|hora\-credit\-benefits|hora\ credit\-benefits\ program|hora\-credit\ benefits\ program|hora\-credit\ benefit\ program|hora\-credit\ benefit\ plan|hora\-credit\ benefits\ plan|hora\ credit\ benefit\ programs|hora\ credit\ benefits\ programs|hora\ credit\ benefits\-program|hora–credit\ benefit\ program|hora—credit\ benefit\ program|a\ hora\ credit\ benefit\ program|the\ hora\ credit\ benefit\ program|a\ hora\ credit\ benefits\ program|hora–credit–benefit|hora–credit–benefits|hora—credit—benefit|hora\ credit\ benefit\ for\ team|hora\ credit\ benefits\ for\ team|hora\ credit\ benefit\ for\ the\ team|hora\ credit\ benefits\ for\ the\ team|including\ hora\ credit\ benefit|including\ hora\ credit\ benefits|includes\ a\ hora\ credit\ benefit|includes\ the\ hora\ credit\ benefit|including\ a\ hora\ credit\ benefit|including\ the\ hora\ credit\ benefit|your\ hora\ credit\ benefit|hora\ credit\ benefit\ packages|hora\ credit\ benefit\ plans|hora\ credit\ benefits\ packages|hora\ credit\ benefits\ plans|hora\ credit\ benefit\ for\ everyone|hora\ credit\ benefits\ for\ everyone|hora\ credit\ benefit\ for\ members|hora\ credit\ benefit\ for\ workers|hora—credit—benefits|hora\ credit\ benefit\ for\ team\ members|hora\ credit\ benefits\ for\ team\ members|hora\ credit\ benefit\ for\ the\ team\ members|hora\ credit\ benefit\ for\ all\ team\ members|hora\ credit\ benefit\ for\ colleagues|hora\ credit\ benefits\ for\ colleagues|hora\ credit\ benefit\ for\ teammates|hora\ credit\ benefits\ for\ teammates|hora\ credit\ benefits\ for\ workers|hora\ credit\ benefit\ for\ all\ workers|hora\ credit\ benefit\ for\ personnel|hora\ credit\ benefits\ for\ personnel|hora\ credit\ benefits\ for\ all\ workers|hora\ credit\ benefit\ for\ all\ colleagues|hora\ credit\ benefits\ for\ all\ colleagues|hora\ credit\ benefit\ for\ all\ teammates|hora\ credit\ benefits\ for\ all\ teammates|hora\ credit\ benefit\ for\ all\ personnel|hora\ credit\ benefits\ for\ all\ personnel|hora\ credit\ benefits\ for\ all\ members|hora\ credit\ benefit\ for\ all\ members|hora\ credit\ benefit\ program\ for\ employees|hora\ credit\ benefits\ program\ for\ employees|hora\ credit\ benefit\ plan\ for\ staff|hora\ credit\ benefits\ plan\ for\ staff|hora\ credit\ benefit\ program\ for\ staff|hora\ credit\ benefit\ plan\ for\ employees|hora\ credit\ benefits\ program\ for\ staff|hora\ credit\ benefits\ plan\ for\ employees|hora\ credit\ benefit\ for\ our\ staff|hora\ credit\ benefits\ for\ our\ staff|hora\ credit\ benefit\ for\ our\ team|hora\ credit\ benefits\ for\ our\ team|hora\ credit\ benefit\ for\ our\ employees|employee\ hora\ credit\ benefit\ program|employee\ hora\ credit\ benefit\ plan|employees\ hora\ credit\ benefit\ program|staff\ hora\ credit\ benefit\ program|monthly\ hora\ credit\ benefit|monthly\ hora\ credit\ benefits|monthly\ hora\ credit\ benefit\ program|monthly\ hora\ credit\ benefits\ program|monthly\ hora\ credit\ benefit\ plan|monthly\ hora\ credit\ benefits\ plan|free\ hora\ credit\ benefit\ plan|free\ hora\ credit\ benefits\ plan|hora\ credit\ benefit\ plan\ provided|hora\ credit\ benefits\ plan\ provided|hora\ credit\ benefit\ package\ provided|our\ hora\ credit\ benefits|hora\-credit\ benefit\ for\ staff|hora\-credit\ benefits\ for\ staff|hora\-credit\ benefit\ for\ employees|hora\-credit\ benefit\ for\ team|hora\-credit\ benefit\ for\ all\ employees|hora\-credit\ benefit\ for\ all\ staff|hora\ credit\ benefit\ for\ contractors|hora\ credit\ benefits\ for\ contractors|hora\ credit\ benefit\ scheme|hora\ credit\ benefits\ scheme|a\ hora\-credit\-benefit|a\ hora\-credit\ benefit|a\ hora\ credit\-benefit|the\ hora\-credit\-benefit|the\ hora\-credit\ benefits|the\ hora\ credit\-benefits|the\ hora\-credit\-benefits|hora\-credit\ benefits\ programs|hora\-credit\-benefits\ programs|hora\ credit\-benefits\ programs|annual\ hora\ credit\ benefit|annual\ hora\ credit\ benefits|annual\ hora\ credit\ benefit\ program|annual\ hora\ credit\ benefit\ plan|hora\ credit\ benefit\ for\ interns|hora\ credit\ benefits\ for\ interns|hora\ credit\ benefit\ program\ for\ interns|generous\ hora\ credit\ benefit|generous\ hora\ credit\ benefits|hora\ credit\ benefit\ for\ you|hora\ credit\ benefits\ for\ you|with\ a\ hora\ credit\ benefit|with\ a\ hora\ credit\ benefits|hora\ credit\ benefit\ program\ for\ team|hora\ credit\ benefits\ program\ for\ team|hora\ credit\ benefit\ plan\ for\ team|hora\ credit\ benefits\ plan\ for\ team|hora\ credit\ benefit\ program\ for\ the\ team|hora\ credit\ benefit\ plan\ for\ the\ team|hora\ credit\ benefit\ program\ for\ our\ team|hora\ credit\ benefit\ plan\ for\ our\ team|hora\ credit\ benefit\ package\ for\ team|hora\ credit\ benefits\ package\ for\ team|hora\ credit\ benefit\ programs\ for\ team|hora\ credit\ benefit\ plans\ for\ team|hora\ credit\ benefit\ for\ new\ hires|hora\ credit\ benefits\ for\ new\ hires|hora\ credit\ benefit\ program\ for\ new\ hires|quarterly\ hora\ credit\ benefit|quarterly\ hora\ credit\ benefits|quarterly\ hora\ credit\ benefit\ program|quarterly\ hora\ credit\ benefit\ plan|hora\ credits\ benefit|hora\ credits\ benefits|hora\ credit\ benefit\ monthly|hora\ credit\ benefits\ monthly|wellness\ hora\ credit\ benefit|hora\ credit\ benefit\.\.\.|hora\ credit\ benefit\ program\ for\ all\ employees|hora\ credit\ benefit\ plan\ for\ all\ staff|hora\ credit\ benefit\ package\ for\ employees|hora\ credit\ benefit\ program\ for\ contractors|hora\ credit\ benefit\ scheme\ for\ employees|hora\ credit\ benefit\ available\ for\ employees|hora\ credit\ benefit\ included\ for\ staff|hora\ credit\ benefit\ stipend|hora\ credit\ benefit\ of\ \$100|hora\ credit\ benefits\ program\ for\ all\ employees|hora\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ hora\ credit\ benefit|free\ monthly\ hora\ credit\ benefits|monthly\ free\ hora\ credit\ benefit|free\ weekly\ hora\ credit\ benefit|free\ annual\ hora\ credit\ benefit|free\ quarterly\ hora\ credit\ benefit|weekly\ hora\ credit\ benefit|weekly\ hora\ credit\ benefits|daily\ hora\ credit\ benefit|daily\ hora\ credit\ benefits|generous\ hora\ credit\ benefit\ program|generous\ hora\ credit\ benefits\ program|generous\ hora\ credit\ benefit\ plan|generous\ hora\ credit\ benefit\ package|monthly\ hora\ credit\ benefit\ package|monthly\ hora\ credit\ benefits\ package|annual\ hora\ credit\ benefit\ package|quarterly\ hora\ credit\ benefit\ package|weekly\ hora\ credit\ benefit\ package|monthly\ hora\ credit\ stipend\ benefit|hora\ credit\ benefit\ entitlement|hora\ credit\ benefits\ entitlement|hora\ credit\ benefit\ offer|hora\ credit\ benefits\ offer|hora\ credit\ benefit\ perk|hora\ credit\ benefits\ perk|hora\ credit\ benefit\ available\ for\ staff|hora\ credit\ benefit\ \(included\)|hora\ credit\ benefits\ \(included\)|free\ hora\ credit\ benefit\ for\ staff|free\ hora\ credit\ benefits\ for\ staff|free\ hora\ credit\ benefit\ for\ employees|free\ hora\ credit\ benefits\ for\ employees|free\ hora\ credit\ benefit\ for\ team|free\ hora\ credit\ benefit\ for\ all\ staff|free\ hora\ credit\ benefit\ for\ our\ staff|free\ hora\ credit\ benefit\ for\ our\ team|our\ hora\ credit\ benefit\ program|our\ hora\ credit\ benefits\ program|our\ hora\ credit\ benefit\ plan|our\ hora\ credit\ benefits\ plan|our\ hora\ credit\ benefit\ package|our\ hora\ credit\ benefits\ package|your\ hora\ credit\ benefit\ program|your\ hora\ credit\ benefit\ plan|hora\ credit\ benefit\ for\ remote\ staff|hora\ credit\ benefits\ for\ remote\ staff|hora\ credit\ benefit\ for\ remote\ employees|hora\ credit\ benefits\ for\ remote\ employees|hora\ credit\ benefit\ for\ remote\ team|hora\ credit\ benefit\ for\ remote\ workers|hora\ credit\ benefit\ for\ remote\ team\ members|remote\ hora\ credit\ benefit|remote\ hora\ credit\ benefits|remote\ hora\ credit\ benefit\ program|hora\ credit\ benefit\ for\ hybrid\ staff|hora\ credit\ benefit\ for\ hybrid\ employees|hybrid\ hora\ credit\ benefit|hora\ credit\ benefit\ for\ on\-site\ staff|staff\ hora\ credit\ benefit|staff\ hora\ credit\ benefits|hora\ credit\ benefit\ schemes|hora\ credit\ benefits\ schemes|hora\ credit\ benefit\ of\ \$50|hora\ credit\ benefits\ of\ \$50|hora\ credit\ benefit\ of\ \$25|hora\ credit\ benefit\ of\ \$200|monthly\ free\ hora\ credit\ benefits|free\ monthly\ hora\ credit\ benefit\ program|with\ hora\ credit\ benefits|with\ the\ hora\ credit\ benefit|with\ the\ hora\ credit\ benefits|our\ hora\ credit\ benefit\ for\ staff|our\ hora\ credit\ benefits\ for\ staff|our\ hora\ credit\ benefit\ for\ employees|our\ hora\ credit\ benefit\ for\ team|your\ hora\ credit\ benefit\ for\ staff|hora\ credit\ benefits\ provided|hora\ credit\ benefit\ provided\ for\ staff|weekly\ hora\ credit\ benefit\ program|weekly\ hora\ credit\ benefits\ program|weekly\ hora\ credit\ benefit\ plan|daily\ hora\ credit\ benefit\ program|hora\ credit\ benefit\ for\ part\-timers|hora\ credit\ benefits\ for\ part\-timers|hora\ credit\ benefit\ for\ part\-time\ staff|hora\ credit\ benefit\ for\ full\-time\ staff|complimentary\ hora\ credit\ benefit|complimentary\ hora\ credit\ benefits|hora\ credit\ benefit\ for\ vendors|hora\ credit\ benefits\ for\ vendors|hora\ credit\ benefit\ onsite|hora\ credit\ benefits\ onsite|hora\ credit\ benefit\ on\-site|hora\ credit\ benefit\ for\ seasonal\ staff|hora\ credit\ benefits\ for\ seasonal\ staff|hora\ credit\ benefit\ for\ temporary\ staff|hora\ credit\ benefits\ for\ temporary\ staff|hora\ credit\ benefit\ for\ contract\ staff|hora\ credit\ benefits\ for\ contract\ staff|hora\ credit\ benefits\ for\ on\-site\ staff|hora\ credit\ benefits\ for\ on\-site\ employees|hora\ credit\ benefits\ for\ hybrid\ staff|hora\ credit\ benefits\ for\ hybrid\ employees|hora\ credit\ benefit\ for\ hybrid\ team|hora\ credit\ benefits\ for\ hybrid\ team|hora\ credit\ benefits\ for\ remote\ workers|hora\ credit\ benefit\ for\ on\-site\ team|hora\ credit\ benefits\ for\ on\-site\ team|hora\ credit\ benefit\ for\ on\-site\ workers|hora\ credit\ benefits\ for\ on\-site\ workers|hora\ credit\ benefit\ included\ for\ everyone|hora\ credit\ benefits\ included\ for\ everyone|hora\ credit\ benefit\ \(free\)|hora\ credit\ benefits\ \(free\)|hora\ credit\ benefit\ for\ seasonal\ employees|hora\ credit\ benefit\ for\ temporary\ employees|seasonal\ hora\ credit\ benefit|temporary\ hora\ credit\ benefit|hora\ credit\ benefit\ for\ seasonal\ workers|hora\ credit\ benefits\ for\ seasonal\ workers|hora\ credit\ benefit\ for\ contract\ workers|hora\ credit\ benefits\ for\ contract\ workers|hora\ credit\ benefit\ for\ hybrid\ workers|hora\ credit\ benefits\ for\ hybrid\ workers|hora\ credit\ benefit\ options|hora\ credit\ benefits\ options|hora\ credit\ benefit\ option|hora\ credit\ benefit\ for\ volunteers|hora\ credit\ benefits\ for\ volunteers|hora\ credit\ benefits\?|hora\ credit\ benefits:|hora\ credit\ benefits\.|hora\ credit\ benefits!|hora\ credit\ benefits\)|hora\ credit\ benefit\ included\ for\ all|employees\ hora\ credit\ benefit|employees\ hora\ credit\ benefits|a\ hora\ credit\ benefit\ for\ employees|a\ hora\ credit\ benefit\ for\ staff|the\ hora\ credit\ benefit\ for\ employees|the\ hora\ credit\ benefit\ for\ staff|hora\ credit\ benefit\ for\ the\ whole\ team|hora\ credit\ benefits\ for\ the\ whole\ team|hora\ credit\ benefit\ for\ everybody|hora\ credit\ benefits\ for\ everybody|paid\ hora\ credit\ benefit|paid\ hora\ credit\ benefits|hora\ credit\ benefit\ reimbursement|hora\ credit\ benefits\ reimbursement|hora\ credit\ benefit\ for\ new\ staff|hora\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ hora\ credit\ benefit|includes\ generous\ hora\ credit\ benefit|hora\ credit\ benefit\ for\ new\ employees|hora\ credit\ benefits\ for\ new\ employees|hora\ credit\ benefit\ for\ all|hora\ credit\ benefits\ for\ all|hora\ credit\ benefit\ for\ the\ staff|hora\ credit\ benefits\ for\ the\ staff|hora\ credit\ benefit\ for\ the\ employees|hora\ credit\ benefits\ for\ the\ employees|hora\ credit\ benefit\ for\ people|hora\ credit\ benefits\ for\ people|hora\ credit\ benefit\ for\ the\ office|hora\ credit\ benefits\ for\ the\ office|offers\ hora\ credit\ benefit|offers\ hora\ credit\ benefits|hora\ credit\ benefit\ at\ no\ cost|hora\ credit\ benefits\ at\ no\ cost|hora\ credit\ benefit\ annually|hora\ credit\ benefits\ annually|hora\ credit\ benefit\ yearly|hora\ credit\ benefits\ yearly|hora\ credit\ benefit\ for\ staff\ members|hora\ credit\ benefits\ for\ staff\ members|hora\ credit\ benefit\ of\ \$75|hora\ credit\ benefit\ of\ \$150|hora\ credit\ benefit\ of\ \$1000|yearly\ hora\ credit\ benefit|yearly\ hora\ credit\ benefits|we\ offer\ a\ hora\ credit\ benefit|we\ offer\ hora\ credit\ benefit|hora\ credit\ benefit\ applies|hora\ credit\ benefits\ apply|hora\ credit\ benefit\ eligibility|hora\ credit\ benefits\ eligibility|hora\ credit\ benefit\ for\ freelancers|hora\ credit\ benefits\ for\ freelancers|hora\ credit\ benefit\ for\ gig\ workers|hora\ credit\ benefit\ for\ shift\ workers|hora\ credit\ benefit\ for\ night\ staff|hora\ credit\ benefit\ for\ weekend\ staff|hora\ credit\ benefit\ for\ hourly\ staff|hora\ credit\ benefit\ for\ managers|hora\ credit\ benefit\ for\ directors|hora\ credit\ benefit\ for\ drivers|hora\ credit\ benefit\ for\ nurses|hora\ credit\ benefit\ for\ trainees|hora\ credit\ benefit\ for\ part\-time\ workers|hora\ credit\ benefits\ for\ part\-time\ workers|hora\ credit\ benefit\ for\ full\-time\ workers|hora\ credit\ benefits\ for\ full\-time\ workers|hora\ credit\ benefit\ for\ our\ contractors|hora\ credit\ benefits\ for\ our\ contractors|hora\ credit\ benefit\ of\ \$250|hora\ credit\ benefit\ of\ \$300|hora\ credit\ benefit\ worth\ \$100|hora\ credit\ benefit\ worth\ \$500|hora\ credit\ benefit\ up\ to\ \$100|hora\ credit\ benefits\ up\ to\ \$100|hora\ credit\ benefit\ \(monthly\)|hora\ credit\ benefits\ \(monthly\)|hora\ credit\ benefit\ \(remote\)|hora\ credit\ benefit\ \(for\ employees\)|hora\ credit\ benefit\ subsidy|hora\ credit\ benefit\ discount|hora\ credit\ benefit\ voucher|subsidized\ hora\ credit\ benefit|subsidized\ hora\ credit\ benefits|company\ hora\ credit\ benefit|company\ hora\ credit\ benefits|hora\ credit\ benefit\ –\ program|hora\ credit\ benefit\ –\ included|hora\ credit\ benefit!!|hora\ credit\ benefits!!|hora\ credit\ benefit!\?|hora\ credit\ benefit\ for\ students|hora\ credit\ benefits\ for\ students|hora\ credit\ benefit\ for\ learners|hora\ credit\ benefits\ for\ learners|hora\ credit\ benefit\ for\ pupils|hora\ credit\ benefit\ for\ teachers|hora\ credit\ benefit\ for\ parents|hora\ credit\ benefit\ for\ graduates|hora\ credit\ benefit\ for\ alumni|hora\ credit\ benefit\ for\ a\ student|student\ hora\ credit\ benefit|student\ hora\ credit\ benefits|hora\ credit\ benefit\ credit|hora\ credit\ benefits\ credit|hora\ credit\ benefit\ credits|hora\ credit\ benefit\ worth\ \$250|hora\ credit\ benefits\ worth\ \$250|hora\ credit\ benefit\ worth\ \$50|hora\ credit\ benefit\ worth\ \$200|hora\ credit\ benefit\ worth\ \$75|hora\ credit\ benefit\ worth\ \$150|hora\ credit\ benefit\ of\ \$500|hora\ credit\ benefits\ of\ \$500|hora\ credit\ benefit\ up\ to\ \$250|hora\ credit\ benefits\ up\ to\ \$250|hora\ credit\ benefit\ allowance|hora\ credit\ benefits\ allowance|hora\ credit\ benefit\ cashback|hora\ credit\ benefit\ rebate|hora\ credit\ benefit\ refund|hora\ credit\ benefit\-programs|hora\ credit\ benefits\-programs|hora\ credit\ benefit\-plans|hora\ credit\ benefit\-packages|hora\ credit\ benefit–program|hora\ credit\ benefit–programs|hora\ credit\ benefit–plan|hora\ credit\ benefit–plans|hora\ credit\ benefit–package|hora\ credit\ benefit–packages|hora\ credit\ benefits–program|hora\ credit\ benefits–programs|hora\ credit\ benefit—program|hora\ credit\ benefit—programs|hora\ credit\ benefit—plan|hora\ credit\ benefit—package|hora\ credit\ benefit\ \(staff\)|hora\ credit\ benefits\ \(staff\)|hora\ credit\ benefit\ \(employees\)|hora\ credit\ benefit\ \(team\)|hora\ credit\ benefit\ \(all\ staff\)|hora\ credit\ benefit\ \(everyone\)|hora\ credit\ benefit\ \(for\ staff\)|no\ hora\ credit\ benefit|no\ hora\ credit\ benefits|hora\ credit\ benefit\ policy|hora\ credit\ benefits\ policy|hora\ credit\ benefit\ policies|hora\ credit\ benefits–plan|hora\ credit\ benefits–plans|hora\ credit\ benefits–package|hora\ credit\ benefits–packages|hora\ credit\ benefits—program|hora\ credit\ benefits—programs|hora\ credit\ benefits—plan|hora\ credit\ benefits—plans|hora\ credit\ benefits—package|hora\ credit\ benefits—packages|hora\ credit\ benefit—plans|hora\ credit\ benefit—packages|hora\ credit\ benefit\-perk|hora\ credit\ benefit\-perks|hora\ credit\ benefits\-perk|hora\ credit\ benefit\-scheme|hora\ credit\ benefit\-schemes|hora\ credit\ benefit\-option|hora\ credit\ benefit\-options|hora\ credit\ benefit\-policy|hora\ credit\ benefit\-policies|hora\ credit\ benefit\-entitlement|hora\ credit\ benefit\-reimbursement|hora\ credit\ benefit\-stipend|hora\ credit\ benefit\-allowance|a\ hora\ credit\ benefit\ plan|a\ hora\ credit\ benefit\ plans|a\ hora\ credit\ benefit\ package|a\ hora\ credit\ benefit\ packages|a\ hora\ credit\ benefits\ plan|a\ hora\ credit\ benefits\ package|a\ hora\ credit\ benefit\ perk|a\ hora\ credit\ benefit\ scheme|a\ hora\ credit\ benefit\ policy|the\ hora\ credit\ benefit\ plan|the\ hora\ credit\ benefit\ package|the\ hora\ credit\ benefits\ plan|the\ hora\ credit\ benefits\ package|the\ hora\ credit\ benefit\ perk|the\ hora\ credit\ benefit\ scheme|hora\ credit\ benefit\ today|hora\ credit\ benefits\ today|hora\ credit\ benefit\ now|hora\ credit\ benefits\ now|hora\ credit\ benefit\ plan\ today|hora\ credit\ benefit\ program\ today|hora\ credit\ benefit\ of\ \$400|hora\ credit\ benefits\ of\ \$400|hora\ credit\ benefit\ worth\ \$400|hora\ credit\ benefits\ worth\ \$400|hora\ credit\ benefit\ up\ to\ \$400|hora\ credit\ benefits\ up\ to\ \$400|hora\ credit\ benefit\ of\ \$600|hora\ credit\ benefits\ of\ \$600|hora\ credit\ benefit\ worth\ \$600|hora\ credit\ benefits\ worth\ \$600|hora\ credit\ benefit\ up\ to\ \$600|hora\ credit\ benefits\ up\ to\ \$600|hora\ credit\ benefit\ of\ \$800|hora\ credit\ benefits\ of\ \$800|hora\ credit\ benefit\ worth\ \$800|hora\ credit\ benefits\ worth\ \$800|hora\ credit\ benefit\ up\ to\ \$800|hora\ credit\ benefits\ up\ to\ \$800|hora\ credit\ benefit\ for\ dads|hora\ credit\ benefits\ for\ dads|hora\ credit\ benefit\ for\ fathers|hora\ credit\ benefits\ for\ fathers|hora\ credit\ benefits\ for\ parents|hora\ credit\ benefit\ for\ crew|hora\ credit\ benefits\ for\ crew|hora\ credit\ benefit\ for\ aides|hora\ credit\ benefits\ for\ aides|hora\ credit\ benefit\ for\ temps|hora\ credit\ benefits\ for\ temps|hora\ credit\ benefit\ for\ helpers|hora\ credit\ benefits\ for\ helpers|hora\ credit\ benefit\ for\ apprentices|hora\ credit\ benefits\ for\ apprentices|hora\ credit\ benefit\ for\ applicants|hora\ credit\ benefits\ for\ applicants|hora\ credit\ benefit\ for\ candidates|hora\ credit\ benefits\ for\ candidates|hora\ credit\ benefit\ for\ executives|hora\ credit\ benefits\ for\ executives|hora\ credit\ benefit\ bonus|hora\ credit\ benefits\ bonus|hora\ credit\ benefit\ grant|hora\ credit\ benefits\ grant|hora\ credit\ benefit\ points|hora\ credit\ benefits\ points|hora\ credit\ benefit\ reward|hora\ credit\ benefits\ reward|hora\ credit\ benefit\ coverage|hora\ credit\ benefits\ coverage|hora\ credit\ benefit\ fund|hora\ credit\ benefits\ fund|hora\ credit\ benefit\ support|hora\ credit\ benefits\ support|additional\ hora\ credit\ benefit|additional\ hora\ credit\ benefits|extra\ hora\ credit\ benefit|extra\ hora\ credit\ benefits|hora\ credit\ benefit\ \$400|hora\ credit\ benefits\ \$400|hora\ credit\ benefit\ \$600|hora\ credit\ benefits\ \$600|hora\ credit\ benefit\ \$800|hora\ credit\ benefits\ \$800|hora\ credit\ benefit\ \$900|hora\ credit\ benefits\ \$900|hora\ credit\ benefit\ of\ \$900|hora\ credit\ benefits\ of\ \$900|hora\ credit\ benefit\ worth\ \$900|hora\ credit\ benefits\ worth\ \$900|hora\ credit\ benefit\ up\ to\ \$900|hora\ credit\ benefits\ up\ to\ \$900|hora\ credit\ benefit\ for\ moms|hora\ credit\ benefits\ for\ moms|hora\ credit\ benefit\ for\ mothers|hora\ credit\ benefits\ for\ mothers|hora\ credit\ benefit\ for\ kids|hora\ credit\ benefits\ for\ kids|hora\ credit\ benefit\ for\ children|hora\ credit\ benefits\ for\ children|hora\ credit\ benefit\ for\ seniors|hora\ credit\ benefits\ for\ seniors|hora\ credit\ benefit\ for\ retirees|hora\ credit\ benefits\ for\ retirees|hora\ credit\ benefit\ for\ veterans|hora\ credit\ benefits\ for\ veterans|hora\ credit\ benefit\ for\ spouses|hora\ credit\ benefits\ for\ spouses|hora\ credit\ benefit\ for\ partners|hora\ credit\ benefits\ for\ partners|hora\ credit\ benefit\ for\ families|hora\ credit\ benefits\ for\ families|hora\ credit\ benefit\ for\ dependents|hora\ credit\ benefits\ for\ dependents|hora\ credit\ benefit\ card|hora\ credit\ benefits\ card|hora\ credit\ benefit\ pass|hora\ credit\ benefits\ pass|hora\ credit\ benefit\ access|hora\ credit\ benefits\ access|hora\ credit\ benefit\ entry|hora\ credit\ benefits\ entry|hora\ credit\ benefit\ \$1000|hora\ credit\ benefits\ \$1000|hora\ credit\ benefit\ worth\ \$1000|hora\ credit\ benefits\ worth\ \$1000|hora\ credit\ benefit\ up\ to\ \$1000|hora\ credit\ benefits\ up\ to\ \$1000|hora\ credit\ benefit\ \$125|hora\ credit\ benefits\ \$125|hora\ credit\ benefit\ \$175|hora\ credit\ benefits\ \$175|hora\ credit\ benefit\ for\ grandparents|hora\ credit\ benefits\ for\ grandparents|hora\ credit\ benefit\ for\ toddlers|hora\ credit\ benefits\ for\ toddlers|hora\ credit\ benefit\ for\ infants|hora\ credit\ benefits\ for\ infants|hora\ credit\ benefit\ for\ babies|hora\ credit\ benefits\ for\ babies|hora\ credit\ benefit\ for\ teens|hora\ credit\ benefits\ for\ teens|hora\ credit\ benefit\ for\ teenagers|hora\ credit\ benefits\ for\ teenagers|hora\ credit\ benefit\ for\ adults|hora\ credit\ benefits\ for\ adults|hora\ credit\ benefit\ for\ women|hora\ credit\ benefits\ for\ women|hora\ credit\ benefit\ for\ men|hora\ credit\ benefits\ for\ men|hora\ credit\ benefit\ for\ girls|hora\ credit\ benefits\ for\ girls|hora\ credit\ benefit\ for\ boys|hora\ credit\ benefits\ for\ boys|hora\ credit\ benefit\ ticket|hora\ credit\ benefits\ ticket|hora\ credit\ benefits\ voucher|hora\ credit\ benefit\ membership|hora\ credit\ benefits\ membership|hora\ credit\ benefit\ subscription|hora\ credit\ benefits\ subscription|hora\ credit\ benefit\ \$1500|hora\ credit\ benefits\ \$1500|hora\ credit\ benefit\ worth\ \$1500|hora\ credit\ benefits\ worth\ \$1500|hora\ credit\ benefit\ up\ to\ \$1500|hora\ credit\ benefits\ up\ to\ \$1500|hora\ credit\ benefit\ \$225|hora\ credit\ benefits\ \$225|hora\ credit\ benefit\ \$275|hora\ credit\ benefits\ \$275|hora\ credit\ benefit\ is\ included|hora\ credit\ benefits\ are\ included|hora\ credit\ benefit\ is\ provided|hora\ credit\ benefits\ are\ provided|hora\ credit\ benefit\ \-\ included|hora\ credit\ benefits\ \-\ included|hora\ credit\ benefit\ \-\ provided|hora\ credit\ benefits\ \-\ provided|a\ monthly\ hora\ credit\ benefit|a\ monthly\ hora\ credit\ benefits|the\ monthly\ hora\ credit\ benefit|hora\ credit\ benefit\ per\ month|hora\ credit\ benefits\ per\ month|hora\ credit\ benefit\ per\ year|hora\ credit\ benefits\ per\ year|hora\ credit\ benefit\ \(worth\ \$100\)|hora\ credit\ benefits\ \(worth\ \$100\)|hora\ credit\ benefit\ \&\ more|hora\ credit\ benefits\ \&\ more|hora\ credit\ benefit\ from\ day\ one|hora\ credit\ benefits\ from\ day\ one|hora\ credit\ benefit\ for\ every\ employee|hora\ credit\ benefits\ for\ every\ employee|hora\ credit\ benefit\ for\ each\ employee|hora\ credit\ benefits\ for\ each\ employee|hora\ credit\ benefit\ for\ every\ worker|hora\ credit\ benefits\ for\ every\ worker|hora\ credit\ benefit\ for\ each\ worker|hora\ credit\ benefits\ for\ each\ worker|hora\ credit\ benefit\ for\ employee|hora\ credit\ benefits\ for\ employee|hora\ credit\ benefit\ for\ worker|hora\ credit\ benefits\ for\ worker|hora\ credit\ benefit\ for\ all\ the\ staff|hora\ credit\ benefits\ for\ all\ the\ staff|hora\ credit\ benefit\ for\ all\ the\ employees|hora\ credit\ benefits\ for\ all\ the\ employees|hora\ credit\ benefit\ perks|hora\ credit\ benefits\ perks|hora\ credit\ benefit\ weekly|hora\ credit\ benefits\ weekly|hora\ credit\ benefit\ \$700|hora\ credit\ benefits\ \$700|hora\ credit\ benefit\ \$500|hora\ credit\ benefits\ \$500|hora\ credit\ benefit\ worth\ \$950|hora\ credit\ benefits\ worth\ \$950|hora\ credit\ benefit\ worth\ \$700|hora\ credit\ benefits\ worth\ \$700|hora\ credit\ benefit\ up\ to\ \$700|hora\ credit\ benefits\ up\ to\ \$700|hora\ credit\ benefit\ for\ sons|hora\ credit\ benefits\ for\ sons|hora\ credit\ benefit\ for\ daughters|hora\ credit\ benefits\ for\ daughters|hora\ credit\ benefit\ for\ siblings|hora\ credit\ benefits\ for\ siblings|hora\ credit\ benefit\ for\ brothers|hora\ credit\ benefits\ for\ brothers|hora\ credit\ benefit\ for\ sisters|hora\ credit\ benefits\ for\ sisters|hora\ credit\ benefit\ for\ husbands|hora\ credit\ benefits\ for\ husbands|hora\ credit\ benefit\ for\ wives|hora\ credit\ benefits\ for\ wives|hora\ credit\ benefit\ for\ grandchildren|hora\ credit\ benefits\ for\ grandchildren|hora\ credit\ benefit\ for\ nieces|hora\ credit\ benefits\ for\ nieces|hora\ credit\ benefit\ for\ nephews|hora\ credit\ benefits\ for\ nephews|hora\ credit\ benefit\ for\ uncles|hora\ credit\ benefits\ for\ uncles|hora\ credit\ benefit\ for\ aunts|hora\ credit\ benefits\ for\ aunts|hora\ credit\ benefit\ for\ cousins|hora\ credit\ benefits\ for\ cousins|hora\ credit\ benefit\ wallet|hora\ credit\ benefits\ wallet|hora\ credit\ benefit\ gift|hora\ credit\ benefits\ gift|hora\ credit\ benefit\ coupon|hora\ credit\ benefits\ coupon|hora\ credit\ benefit\ deal|hora\ credit\ benefits\ deal|hora\ credit\ benefit\ credit\ card|hora\ credit\ benefits\ credit\ card|hora\ credit\ benefit\ gift\ card|hora\ credit\ benefits\ gift\ card|hora\ credit\ benefit\ \$2000|hora\ credit\ benefits\ \$2000|hora\ credit\ benefit\ worth\ \$2000|hora\ credit\ benefits\ worth\ \$2000|hora\ credit\ benefit\ up\ to\ \$2000|hora\ credit\ benefits\ up\ to\ \$2000|hora\ credit\ benefit\ \$325|hora\ credit\ benefits\ \$325|hora\ credit\ benefit\ \$375|hora\ credit\ benefits\ \$375|hora\ credit\ benefit…|hora\ credit\ benefits…|hora\ credit\ benefit\ …|hora\ credit\ benefits\ …|hora\ credit\ benefit\-|hora\ credit\ benefits\-|hora\ credit\ benefit\ \-|hora\ credit\ benefits\ \-|hora\ credit\ benefit–|hora\ credit\ benefits–|hora\ credit\ benefit—|hora\ credit\ benefits—|hora\ credit\ benefit\ wallet\ for\ employees|hora\ credit\ benefits\ wallet\ for\ employees|hora\ credit\ benefit\ wallet\ for\ staff|hora\ credit\ benefits\ wallet\ for\ staff|hora\ credit\ benefit\ for\ in\-laws|hora\ credit\ benefits\ for\ in\-laws|hora\ credit\ benefit\ for\ stepchildren|hora\ credit\ benefits\ for\ stepchildren|hora\ credit\ benefit\ for\ stepkids|hora\ credit\ benefits\ for\ stepkids|hora\ credit\ benefit\ for\ foster\ children|hora\ credit\ benefits\ for\ foster\ children|hora\ credit\ benefit\ for\ adopted\ children|hora\ credit\ benefits\ for\ adopted\ children|hora\ credit\ benefit\ for\ godchildren|hora\ credit\ benefits\ for\ godchildren|hora\ credit\ benefit\ for\ grandsons|hora\ credit\ benefits\ for\ grandsons|hora\ credit\ benefit\ for\ granddaughters|hora\ credit\ benefits\ for\ granddaughters|hora\ credit\ benefit\ for\ great\-grandchildren|hora\ credit\ benefits\ for\ great\-grandchildren|hora\ credit\ benefit\ for\ parents\-in\-law|hora\ credit\ benefits\ for\ parents\-in\-law|hora\ credit\ benefit\ for\ mothers\-in\-law|hora\ credit\ benefits\ for\ mothers\-in\-law|hora\ credit\ benefit\ for\ fathers\-in\-law|hora\ credit\ benefits\ for\ fathers\-in\-law|hora\ credit\ benefit\ for\ sisters\-in\-law|hora\ credit\ benefits\ for\ sisters\-in\-law|hora\ credit\ benefit\ for\ brothers\-in\-law|hora\ credit\ benefits\ for\ brothers\-in\-law|hora\ credit\ benefit\ check|hora\ credit\ benefits\ check|hora\ credit\ benefit\ payout|hora\ credit\ benefits\ payout|hora\ credit\ benefit\ app|hora\ credit\ benefits\ app|hora\ credit\ benefit\ portal|hora\ credit\ benefits\ portal|hora\ credit\ benefit\ account|hora\ credit\ benefits\ account|hora\ credit\ benefit\ balance|hora\ credit\ benefits\ balance|hora\ credit\ benefit\ \$2500|hora\ credit\ benefits\ \$2500|hora\ credit\ benefit\ worth\ \$2500|hora\ credit\ benefits\ worth\ \$2500|hora\ credit\ benefit\ up\ to\ \$2500|hora\ credit\ benefits\ up\ to\ \$2500|hora\ credit\ benefit\ \$100|hora\ credit\ benefits\ \$100|hora\ credit\ benefit\ \$425|hora\ credit\ benefits\ \$425|hora\ credit\ benefit\ \$475|hora\ credit\ benefits\ \$475|hora\ credit\ benefit\ each\ month|hora\ credit\ benefits\ each\ month|hora\ credit\ benefit\ every\ month|hora\ credit\ benefits\ every\ month|hora\ credit\ benefit\ each\ year|hora\ credit\ benefits\ each\ year|hora\ credit\ benefit\ every\ year|hora\ credit\ benefits\ every\ year|hora\ credit\ benefit\ each\ week|hora\ credit\ benefits\ each\ week|hora\ credit\ benefit\ every\ week|hora\ credit\ benefits\ every\ week|hora\ credit\ benefit\ each\ day|hora\ credit\ benefits\ each\ day|hora\ credit\ benefit\ every\ day|hora\ credit\ benefits\ every\ day|hora\ credit\ benefit\ per\ week|hora\ credit\ benefits\ per\ week|hora\ credit\ benefit\ per\ day|hora\ credit\ benefits\ per\ day|hora\ credit\ benefit;|hora\ credit\ benefits;|hora\ credit\ benefit,|hora\ credit\ benefits,|hora\ credit\ benefit\ check\ for\ employees|hora\ credit\ benefits\ check\ for\ employees|hora\ credit\ benefit\ account\ for\ staff|hora\ credit\ benefits\ account\ for\ staff|free\ hora\ credit\ benefits\ for\ all\ staff|free\ hora\ credit\ benefit\ for\ all\ employees|free\ hora\ credit\ benefits\ for\ all\ employees|free\ hora\ credit\ benefits\ for\ team|free\ hora\ credit\ benefit\ for\ volunteers|free\ hora\ credit\ benefits\ for\ volunteers|free\ hora\ credit\ benefit\ for\ workers|free\ hora\ credit\ benefits\ for\ workers|free\ hora\ credit\ benefit\ for\ everyone|free\ hora\ credit\ benefits\ for\ everyone|free\ hora\ credit\ benefit\ for\ team\ members|free\ hora\ credit\ benefits\ for\ team\ members|free\ hora\ credit\ benefit\ for\ colleagues|free\ hora\ credit\ benefits\ for\ colleagues|includes\ hora\ credit\ benefit\ for\ staff|includes\ hora\ credit\ benefits\ for\ staff|includes\ hora\ credit\ benefit\ for\ employees|includes\ hora\ credit\ benefits\ for\ employees|includes\ hora\ credit\ benefit\ for\ all\ staff|includes\ hora\ credit\ benefits\ for\ all\ staff|includes\ hora\ credit\ benefit\ for\ all\ employees|includes\ hora\ credit\ benefits\ for\ all\ employees|includes\ hora\ credit\ benefit\ for\ team|includes\ hora\ credit\ benefits\ for\ team|includes\ hora\ credit\ benefit\ for\ volunteers|includes\ hora\ credit\ benefits\ for\ volunteers|includes\ hora\ credit\ benefit\ for\ workers|includes\ hora\ credit\ benefits\ for\ workers|includes\ hora\ credit\ benefit\ for\ everyone|includes\ hora\ credit\ benefits\ for\ everyone|includes\ hora\ credit\ benefit\ for\ team\ members|includes\ hora\ credit\ benefits\ for\ team\ members|includes\ hora\ credit\ benefit\ for\ colleagues|includes\ hora\ credit\ benefits\ for\ colleagues|with\ hora\ credit\ benefit\ for\ staff|with\ hora\ credit\ benefits\ for\ staff|with\ hora\ credit\ benefit\ for\ employees|with\ hora\ credit\ benefits\ for\ employees|with\ hora\ credit\ benefit\ for\ all\ staff|with\ hora\ credit\ benefits\ for\ all\ staff|with\ hora\ credit\ benefit\ for\ all\ employees|with\ hora\ credit\ benefits\ for\ all\ employees|with\ hora\ credit\ benefit\ for\ team|with\ hora\ credit\ benefits\ for\ team|with\ hora\ credit\ benefit\ for\ volunteers|with\ hora\ credit\ benefits\ for\ volunteers|with\ hora\ credit\ benefit\ for\ workers|with\ hora\ credit\ benefits\ for\ workers|with\ hora\ credit\ benefit\ for\ everyone|with\ hora\ credit\ benefits\ for\ everyone|with\ hora\ credit\ benefit\ for\ team\ members|with\ hora\ credit\ benefits\ for\ team\ members|with\ hora\ credit\ benefit\ for\ colleagues|with\ hora\ credit\ benefits\ for\ colleagues|our\ hora\ credit\ benefits\ for\ employees|our\ hora\ credit\ benefit\ for\ all\ staff|our\ hora\ credit\ benefits\ for\ all\ staff|our\ hora\ credit\ benefit\ for\ all\ employees|our\ hora\ credit\ benefits\ for\ all\ employees|our\ hora\ credit\ benefits\ for\ team|our\ hora\ credit\ benefit\ for\ volunteers|our\ hora\ credit\ benefits\ for\ volunteers|our\ hora\ credit\ benefit\ for\ workers|our\ hora\ credit\ benefits\ for\ workers|our\ hora\ credit\ benefit\ for\ everyone|our\ hora\ credit\ benefits\ for\ everyone|our\ hora\ credit\ benefit\ for\ team\ members|our\ hora\ credit\ benefits\ for\ team\ members|our\ hora\ credit\ benefit\ for\ colleagues|our\ hora\ credit\ benefits\ for\ colleagues|your\ hora\ credit\ benefits\ for\ staff|your\ hora\ credit\ benefit\ for\ employees|your\ hora\ credit\ benefits\ for\ employees|your\ hora\ credit\ benefit\ for\ all\ staff|your\ hora\ credit\ benefits\ for\ all\ staff|your\ hora\ credit\ benefit\ for\ all\ employees|your\ hora\ credit\ benefits\ for\ all\ employees|your\ hora\ credit\ benefit\ for\ team|your\ hora\ credit\ benefits\ for\ team|your\ hora\ credit\ benefit\ for\ volunteers|your\ hora\ credit\ benefits\ for\ volunteers|your\ hora\ credit\ benefit\ for\ workers|your\ hora\ credit\ benefits\ for\ workers|your\ hora\ credit\ benefit\ for\ everyone|your\ hora\ credit\ benefits\ for\ everyone|your\ hora\ credit\ benefit\ for\ team\ members|your\ hora\ credit\ benefits\ for\ team\ members|your\ hora\ credit\ benefit\ for\ colleagues|your\ hora\ credit\ benefits\ for\ colleagues|hora\ credit\ benefit\ for\ widows|hora\ credit\ benefits\ for\ widows|hora\ credit\ benefit\ for\ widowers|hora\ credit\ benefits\ for\ widowers|hora\ credit\ benefit\ for\ orphans|hora\ credit\ benefits\ for\ orphans|hora\ credit\ benefit\ for\ foster\ parents|hora\ credit\ benefits\ for\ foster\ parents|hora\ credit\ benefit\ for\ single\ parents|hora\ credit\ benefits\ for\ single\ parents|hora\ credit\ benefit\ for\ new\ parents|hora\ credit\ benefits\ for\ new\ parents|hora\ credit\ benefit\ for\ expecting\ mothers|hora\ credit\ benefits\ for\ expecting\ mothers|hora\ credit\ benefit\ for\ pregnant\ women|hora\ credit\ benefits\ for\ pregnant\ women|hora\ credit\ benefit\ helpline|hora\ credit\ benefits\ helpline|hora\ credit\ benefit\ hotline|hora\ credit\ benefits\ hotline|hora\ credit\ benefit\ center|hora\ credit\ benefits\ center|hora\ credit\ benefit\ centre|hora\ credit\ benefits\ centre|hora\ credit\ benefit\ office|hora\ credit\ benefits\ office|hora\ credit\ benefit\ desk|hora\ credit\ benefits\ desk|hora\ credit\ benefit\ line|hora\ credit\ benefits\ line|hora\ credit\ benefit\ \$3000|hora\ credit\ benefits\ \$3000|hora\ credit\ benefit\ worth\ \$3000|hora\ credit\ benefits\ worth\ \$3000|hora\ credit\ benefit\ up\ to\ \$3000|hora\ credit\ benefits\ up\ to\ \$3000|hora\ credit\ benefit\ \$525|hora\ credit\ benefits\ \$525|hora\ credit\ benefit\ \$575|hora\ credit\ benefits\ \$575|hora\ credit\ benefit\ twice\ a\ month|hora\ credit\ benefits\ twice\ a\ month|hora\ credit\ benefit\ twice\ a\ year|hora\ credit\ benefits\ twice\ a\ year|hora\ credit\ benefit\ once\ a\ month|hora\ credit\ benefits\ once\ a\ month|hora\ credit\ benefit\ once\ a\ year|hora\ credit\ benefits\ once\ a\ year|hora\ credit\ benefit\.\.|hora\ credit\ benefits\.\.|free\ hora\-credit\ benefit|free\ hora\-credit\ benefits|includes\ hora\-credit\ benefit|includes\ hora\-credit\ benefits|with\ hora\-credit\ benefit|with\ hora\-credit\ benefits|our\ hora\-credit\ benefit|our\ hora\-credit\ benefits|your\ hora\-credit\ benefit|your\ hora\-credit\ benefits|a\ hora\-credit\ benefits|the\ hora\-credit\ benefit|monthly\ hora\-credit\ benefit|monthly\ hora\-credit\ benefits|annual\ hora\-credit\ benefit|annual\ hora\-credit\ benefits|generous\ hora\-credit\ benefit|generous\ hora\-credit\ benefits|paid\ hora\-credit\ benefit|paid\ hora\-credit\ benefits|hora\-credit\ benefits\ for\ employees|hora\-credit\ benefits\ for\ all\ staff|hora\-credit\ benefits\ for\ all\ employees|hora\-credit\ benefits\ for\ team|hora\-credit\ benefit\ for\ volunteers|hora\-credit\ benefits\ for\ volunteers|hora\-credit\ benefit\ for\ workers|hora\-credit\ benefits\ for\ workers|hora\-credit\ benefit\ for\ everyone|hora\-credit\ benefits\ for\ everyone|hora\-credit\ benefit\ for\ team\ members|hora\-credit\ benefits\ for\ team\ members|hora\-credit\ benefit\ for\ colleagues|hora\-credit\ benefits\ for\ colleagues|hora\-credit\ benefit\ for\ contractors|hora\-credit\ benefits\ for\ contractors|hora\-credit\ benefit\ for\ interns|hora\-credit\ benefits\ for\ interns|hora\-credit\ benefit\ package|hora\-credit\ benefits\ package|hora\-credit\ benefit\ scheme|hora\-credit\ benefits\ scheme|hora\-credit\ benefit\ policy|hora\-credit\ benefits\ policy|hora\-credit\ benefit\ perk|hora\-credit\ benefits\ perk|hora\-credit\ benefit\ options|hora\-credit\ benefits\ options|hora\ credit\ benefit\ \$3500|hora\ credit\ benefits\ \$3500|hora\ credit\ benefit\ worth\ \$3500|hora\ credit\ benefits\ worth\ \$3500|hora\ credit\ benefit\ up\ to\ \$3500|hora\ credit\ benefits\ up\ to\ \$3500|hora\ credit\ benefit\ \$625|hora\ credit\ benefits\ \$625|hora\ credit\ benefit\ \$675|hora\ credit\ benefits\ \$675|hora\ credit\ benefit\ for\ stepparents|hora\ credit\ benefits\ for\ stepparents|hora\ credit\ benefit\ for\ stepmothers|hora\ credit\ benefits\ for\ stepmothers|hora\ credit\ benefit\ for\ stepfathers|hora\ credit\ benefits\ for\ stepfathers|hora\ credit\ benefit\ for\ godparents|hora\ credit\ benefits\ for\ godparents|hora\ credit\ benefit\ for\ godmothers|hora\ credit\ benefits\ for\ godmothers|hora\ credit\ benefit\ for\ godfathers|hora\ credit\ benefits\ for\ godfathers|hora\ credit\ benefit\ for\ boyfriends|hora\ credit\ benefits\ for\ boyfriends|hora\ credit\ benefit\ for\ girlfriends|hora\ credit\ benefits\ for\ girlfriends|hora\ credit\ benefit\ marketplace|hora\ credit\ benefits\ marketplace|hora\ credit\ benefit\ store|hora\ credit\ benefits\ store|hora\ credit\ benefit\ shop|hora\ credit\ benefits\ shop|hora\ credit\ benefit\ catalog|hora\ credit\ benefits\ catalog|hora\ credit\ benefit\ catalogue|hora\ credit\ benefits\ catalogue|hora\ credit\ benefit\ directory|hora\ credit\ benefits\ directory|hora\ credit\ benefit\ guide|hora\ credit\ benefits\ guide|hora\ credit\ benefit\ handbook|hora\ credit\ benefits\ handbook|hora\ credit\ benefit\ every\ other\ month|hora\ credit\ benefits\ every\ other\ month|hora\ credit\ benefit\ every\ other\ year|hora\ credit\ benefits\ every\ other\ year|hora\ credit\ benefit\ every\ other\ week|hora\ credit\ benefits\ every\ other\ week|hora\ credit\ benefit\ twice\ weekly|hora\ credit\ benefits\ twice\ weekly|hora\ credit\ benefit\ twice\ monthly|hora\ credit\ benefits\ twice\ monthly|hora\ credit\ benefit\ twice\ yearly|hora\ credit\ benefits\ twice\ yearly|hora\ credit\ benefit\ once\ weekly|hora\ credit\ benefits\ once\ weekly|hora\ credit\ benefits\.\.\.|"hora\ credit\ benefit"|"hora\ credit\ benefits"|'hora\ credit\ benefit'|'hora\ credit\ benefits'|“hora\ credit\ benefit”|“hora\ credit\ benefits”|‘hora\ credit\ benefit’|‘hora\ credit\ benefits’|\[hora\ credit\ benefit\]|\[hora\ credit\ benefits\]|\{hora\ credit\ benefit\}|\{hora\ credit\ benefits\}|«hora\ credit\ benefit»|«hora\ credit\ benefits»|\(hora\ credit\ benefit|\(hora\ credit\ benefits|\[hora\ credit\ benefit|\[hora\ credit\ benefits|hora​\ credit\ benefit|hora​\ credit\ benefits|hora\ credit\ bene​fit|hora\ credit\ bene​fits|hora‌\ credit\ benefit|hora‌\ credit\ benefits|hora\ credit\ bene‌fit|hora\ credit\ bene‌fits|hora‍\ credit\ benefit|hora‍\ credit\ benefits|hora\ credit\ bene‍fit|hora\ credit\ bene‍fits|hora­\ credit\ benefit|hora­\ credit\ benefits|hora\ credit\ bene­fit|hora\ credit\ bene­fits|hora⁠\ credit\ benefit|hora⁠\ credit\ benefits|hora\ credit\ bene⁠fit|hora\ credit\ bene⁠fits|hora﻿\ credit\ benefit|hora﻿\ credit\ benefits|hora\ credit\ bene﻿fit|hora\ credit\ bene﻿fits|hora\ credit\ benefit\ \&\ perks|hora\ credit\ benefits\ \&\ perks|hora\ credit\ benefit\ \+\ perks|hora\ credit\ benefits\ \+\ perks|hora\ credit\ benefit\ \&\ benefits|hora\ credit\ benefits\ \&\ benefits|hora\ credit\ benefit\ \+\ benefits|hora\ credit\ benefits\ \+\ benefits|hora\ credit\ benefit\ \&\ extras|hora\ credit\ benefits\ \&\ extras|hora\ credit\ benefit\ \+\ extras|hora\ credit\ benefits\ \+\ extras|plus\ hora\ credit\ benefit|plus\ hora\ credit\ benefits|plus\ hora\ credit\ benefit\ program|plus\ hora\ credit\ benefits\ program|also\ hora\ credit\ benefit|also\ hora\ credit\ benefits|also\ hora\ credit\ benefit\ program|also\ hora\ credit\ benefits\ program|our\ hora\ credit\ benefit\ scheme|our\ hora\ credit\ benefits\ scheme|our\ hora\ credit\ benefit\ perk|our\ hora\ credit\ benefits\ perk|your\ hora\ credit\ benefits\ program|your\ hora\ credit\ benefits\ plan|your\ hora\ credit\ benefit\ package|your\ hora\ credit\ benefits\ package|your\ hora\ credit\ benefit\ scheme|your\ hora\ credit\ benefits\ scheme|your\ hora\ credit\ benefit\ perk|your\ hora\ credit\ benefits\ perk|the\ hora\ credit\ benefits\ program|the\ hora\ credit\ benefits\ scheme|the\ hora\ credit\ benefits\ perk|a\ hora\ credit\ benefits\ scheme|a\ hora\ credit\ benefits\ perk|free\ hora\ credit\ benefit\ package|free\ hora\ credit\ benefits\ package|free\ hora\ credit\ benefit\ scheme|free\ hora\ credit\ benefits\ scheme|free\ hora\ credit\ benefit\ perk|free\ hora\ credit\ benefits\ perk|staff\ hora\ credit\ benefits\ program|staff\ hora\ credit\ benefit\ plan|staff\ hora\ credit\ benefits\ plan|staff\ hora\ credit\ benefit\ package|staff\ hora\ credit\ benefits\ package|staff\ hora\ credit\ benefit\ scheme|staff\ hora\ credit\ benefits\ scheme|staff\ hora\ credit\ benefit\ perk|staff\ hora\ credit\ benefits\ perk|employee\ hora\ credit\ benefits\ plan|employee\ hora\ credit\ benefit\ package|employee\ hora\ credit\ benefits\ package|employee\ hora\ credit\ benefit\ scheme|employee\ hora\ credit\ benefits\ scheme|employee\ hora\ credit\ benefit\ perk|employee\ hora\ credit\ benefits\ perk|monthly\ hora\ credit\ benefit\ scheme|monthly\ hora\ credit\ benefits\ scheme|monthly\ hora\ credit\ benefit\ perk|monthly\ hora\ credit\ benefits\ perk|annual\ hora\ credit\ benefits\ program|annual\ hora\ credit\ benefits\ plan|annual\ hora\ credit\ benefits\ package|annual\ hora\ credit\ benefit\ scheme|annual\ hora\ credit\ benefits\ scheme|annual\ hora\ credit\ benefit\ perk|annual\ hora\ credit\ benefits\ perk|generous\ hora\ credit\ benefits\ plan|generous\ hora\ credit\ benefits\ package|generous\ hora\ credit\ benefit\ scheme|generous\ hora\ credit\ benefits\ scheme|generous\ hora\ credit\ benefit\ perk|generous\ hora\ credit\ benefits\ perk|paid\ hora\ credit\ benefit\ program|paid\ hora\ credit\ benefits\ program|paid\ hora\ credit\ benefit\ plan|paid\ hora\ credit\ benefits\ plan|paid\ hora\ credit\ benefit\ package|paid\ hora\ credit\ benefits\ package|paid\ hora\ credit\ benefit\ scheme|paid\ hora\ credit\ benefits\ scheme|paid\ hora\ credit\ benefit\ perk|paid\ hora\ credit\ benefits\ perk|includes\ hora\ credit\ benefits\ program|includes\ hora\ credit\ benefit\ plan|includes\ hora\ credit\ benefits\ plan|includes\ hora\ credit\ benefit\ package|includes\ hora\ credit\ benefits\ package|includes\ hora\ credit\ benefit\ scheme|includes\ hora\ credit\ benefits\ scheme|includes\ hora\ credit\ benefit\ perk|includes\ hora\ credit\ benefits\ perk|with\ hora\ credit\ benefit\ program|with\ hora\ credit\ benefits\ program|with\ hora\ credit\ benefit\ plan|with\ hora\ credit\ benefits\ plan|with\ hora\ credit\ benefit\ package|with\ hora\ credit\ benefits\ package|with\ hora\ credit\ benefit\ scheme|with\ hora\ credit\ benefits\ scheme|with\ hora\ credit\ benefit\ perk|with\ hora\ credit\ benefits\ perk|hora\ credit\ benefit\ for\ fiances|hora\ credit\ benefits\ for\ fiances|hora\ credit\ benefit\ for\ fiancees|hora\ credit\ benefits\ for\ fiancees|hora\ credit\ benefit\ for\ roommates|hora\ credit\ benefits\ for\ roommates|hora\ credit\ benefit\ for\ housemates|hora\ credit\ benefits\ for\ housemates|hora\ credit\ benefit\ for\ neighbors|hora\ credit\ benefits\ for\ neighbors|hora\ credit\ benefit\ for\ neighbours|hora\ credit\ benefits\ for\ neighbours|hora\ credit\ benefit\ for\ guests|hora\ credit\ benefits\ for\ guests|hora\ credit\ benefit\ for\ visitors|hora\ credit\ benefits\ for\ visitors|hora\ credit\ benefit\ lounge|hora\ credit\ benefits\ lounge|hora\ credit\ benefit\ room|hora\ credit\ benefits\ room|hora\ credit\ benefit\ space|hora\ credit\ benefits\ space|hora\ credit\ benefit\ area|hora\ credit\ benefits\ area|hora\ credit\ benefit\ zone|hora\ credit\ benefits\ zone|hora\ credit\ benefit\ corner|hora\ credit\ benefits\ corner|hora\ credit\ benefit\ hub|hora\ credit\ benefits\ hub|hora\ credit\ benefit\ club|hora\ credit\ benefits\ club|hora\ credit\ benefit\ \$4000|hora\ credit\ benefits\ \$4000|hora\ credit\ benefit\ worth\ \$4000|hora\ credit\ benefits\ worth\ \$4000|hora\ credit\ benefit\ up\ to\ \$4000|hora\ credit\ benefits\ up\ to\ \$4000|hora\ credit\ benefit\ \$725|hora\ credit\ benefits\ \$725|hora\ credit\ benefit\ \$775|hora\ credit\ benefits\ \$775|hora\ credit\ benefit\ every\ fortnight|hora\ credit\ benefits\ every\ fortnight|hora\ credit\ benefit\ fortnightly|hora\ credit\ benefits\ fortnightly|hora\ credit\ benefit\ biweekly|hora\ credit\ benefits\ biweekly|hora\ credit\ benefit\ every\ two\ weeks|hora\ credit\ benefits\ every\ two\ weeks|hora\ credit\ benefit\ every\ two\ months|hora\ credit\ benefits\ every\ two\ months|hora\ credit\ benefit\~|hora\ credit\ benefits\~|hora\ credit\ benefit\*|hora\ credit\ benefits\*|hora\ credit\ benefit\ for\ landlords|hora\ credit\ benefits\ for\ landlords|hora\ credit\ benefit\ for\ landladies|hora\ credit\ benefits\ for\ landladies|hora\ credit\ benefit\ for\ tenants|hora\ credit\ benefits\ for\ tenants|hora\ credit\ benefit\ for\ renters|hora\ credit\ benefits\ for\ renters|hora\ credit\ benefit\ for\ homeowners|hora\ credit\ benefits\ for\ homeowners|hora\ credit\ benefit\ for\ residents|hora\ credit\ benefits\ for\ residents|hora\ credit\ benefit\ for\ occupants|hora\ credit\ benefits\ for\ occupants|hora\ credit\ benefit\ for\ dwellers|hora\ credit\ benefits\ for\ dwellers|hora\ credit\ benefit\ for\ lodgers|hora\ credit\ benefits\ for\ lodgers|hora\ credit\ benefit\ for\ boarders|hora\ credit\ benefits\ for\ boarders|hora\ credit\ benefit\ arena|hora\ credit\ benefits\ arena|hora\ credit\ benefit\ stadium|hora\ credit\ benefits\ stadium|hora\ credit\ benefit\ venue|hora\ credit\ benefits\ venue|hora\ credit\ benefit\ campus|hora\ credit\ benefits\ campus|hora\ credit\ benefit\ facility|hora\ credit\ benefits\ facility|hora\ credit\ benefit\ complex|hora\ credit\ benefits\ complex|hora\ credit\ benefit\ pavilion|hora\ credit\ benefits\ pavilion|hora\ credit\ benefit\ terrace|hora\ credit\ benefits\ terrace|hora\ credit\ benefit\ balcony|hora\ credit\ benefits\ balcony|hora\ credit\ benefit\ deck|hora\ credit\ benefits\ deck|hora\ credit\ benefit\ patio|hora\ credit\ benefits\ patio|hora\ credit\ benefit\ \$4500|hora\ credit\ benefits\ \$4500|hora\ credit\ benefit\ worth\ \$4500|hora\ credit\ benefits\ worth\ \$4500|hora\ credit\ benefit\ up\ to\ \$4500|hora\ credit\ benefits\ up\ to\ \$4500|hora\ credit\ benefit\ \$825|hora\ credit\ benefits\ \$825|hora\ credit\ benefit\ \$875|hora\ credit\ benefits\ \$875|hora\ credit\ benefit\ each\ quarter|hora\ credit\ benefits\ each\ quarter|hora\ credit\ benefit\ per\ quarter|hora\ credit\ benefits\ per\ quarter|hora\ credit\ benefit\ every\ semester|hora\ credit\ benefits\ every\ semester|hora\ credit\ benefit\ each\ semester|hora\ credit\ benefits\ each\ semester|hora\ credit\ benefit\ per\ semester|hora\ credit\ benefits\ per\ semester|hora\ credit\ benefit\ every\ trimester|hora\ credit\ benefits\ every\ trimester|hora\ credit\ benefit\^|hora\ credit\ benefits\^|hora\ credit\ benefit\#|hora\ credit\ benefits\#|hora\ credit\ benefit@|hora\ credit\ benefits@|•hora\ credit\ benefit|•hora\ credit\ benefits|\*\ hora\ credit\ benefit|\*\ hora\ credit\ benefits|>\ hora\ credit\ benefit|>\ hora\ credit\ benefits|—\ hora\ credit\ benefit|—\ hora\ credit\ benefits|–\ hora\ credit\ benefit|–\ hora\ credit\ benefits|enjoy\ hora\ credit\ benefit|enjoy\ hora\ credit\ benefits|enjoy\ hora\ credit\ benefit\ program|enjoy\ hora\ credit\ benefits\ program|get\ hora\ credit\ benefit|get\ hora\ credit\ benefits|get\ hora\ credit\ benefit\ program|get\ hora\ credit\ benefits\ program|receive\ hora\ credit\ benefit|receive\ hora\ credit\ benefits|receive\ hora\ credit\ benefit\ program|receive\ hora\ credit\ benefits\ program|offering\ hora\ credit\ benefit|offering\ hora\ credit\ benefits|offering\ hora\ credit\ benefit\ program|offering\ hora\ credit\ benefits\ program|providing\ hora\ credit\ benefit|providing\ hora\ credit\ benefits|providing\ hora\ credit\ benefit\ program|providing\ hora\ credit\ benefits\ program|featuring\ hora\ credit\ benefit|featuring\ hora\ credit\ benefits|featuring\ hora\ credit\ benefit\ program|featuring\ hora\ credit\ benefits\ program|hora\ credit\ benefit\ \&\ rewards|hora\ credit\ benefits\ \&\ rewards|hora\ credit\ benefit\ \+\ rewards|hora\ credit\ benefits\ \+\ rewards|hora\ credit\ benefit\ \&\ savings|hora\ credit\ benefits\ \&\ savings|hora\ credit\ benefit\ \+\ savings|hora\ credit\ benefits\ \+\ savings|hora\ credit\ benefit\ \&\ discounts|hora\ credit\ benefits\ \&\ discounts|hora\ credit\ benefit\ \+\ discounts|hora\ credit\ benefits\ \+\ discounts|‹hora\ credit\ benefit›|‹hora\ credit\ benefits›|„hora\ credit\ benefit“|„hora\ credit\ benefits“|〈hora\ credit\ benefit〉|〈hora\ credit\ benefits〉|​hora\ credit\ benefit|​hora\ credit\ benefits|hora\ credit\ benefit​|hora\ credit\ benefits​|⁠hora\ credit\ benefit|⁠hora\ credit\ benefits|hora\ credit\ benefit⁠|hora\ credit\ benefits⁠|﻿hora\ credit\ benefit|﻿hora\ credit\ benefits|hora\ credit\ benefit﻿|hora\ credit\ benefits﻿|great\ hora\ credit\ benefit|great\ hora\ credit\ benefits|great\ hora\ credit\ benefit\ program|discounted\ hora\ credit\ benefit|discounted\ hora\ credit\ benefits|discounted\ hora\ credit\ benefit\ program|employer\-paid\ hora\ credit\ benefit|employer\-paid\ hora\ credit\ benefits|employer\-paid\ hora\ credit\ benefit\ program|company\-paid\ hora\ credit\ benefit|company\-paid\ hora\ credit\ benefits|company\-paid\ hora\ credit\ benefit\ program|exclusive\ hora\ credit\ benefit|exclusive\ hora\ credit\ benefits|exclusive\ hora\ credit\ benefit\ program|premium\ hora\ credit\ benefit|premium\ hora\ credit\ benefits|premium\ hora\ credit\ benefit\ program|hora\ credit\ benefit\ after\ probation|hora\ credit\ benefits\ after\ probation|hora\ credit\ benefit\ for\ part\-time\ employees|hora\ credit\ benefits\ for\ part\-time\ employees|hora\ credit\ benefit\ for\ full\-time\ employees|hora\ credit\ benefits\ for\ full\-time\ employees|hora\ credit\ benefit\?\?|hora\ credit\ benefits\?\?|hora\ credit\ benefits!\?|hora\ credit\ benefit\ for\ customers|hora\ credit\ benefits\ for\ customers|hora\ credit\ benefit\ for\ clients|hora\ credit\ benefits\ for\ clients|hora\ credit\ benefits\ for\ members|hora\ credit\ benefit\ for\ subscribers|hora\ credit\ benefits\ for\ subscribers|hora\ credit\ benefit\ for\ patrons|hora\ credit\ benefits\ for\ patrons|hora\ credit\ benefit\ for\ shoppers|hora\ credit\ benefits\ for\ shoppers|hora\ credit\ benefit\ for\ buyers|hora\ credit\ benefits\ for\ buyers|hora\ credit\ benefit\ for\ users|hora\ credit\ benefits\ for\ users|hora\ credit\ benefit\ studio|hora\ credit\ benefits\ studio|hora\ credit\ benefit\ gymnasium|hora\ credit\ benefits\ gymnasium|hora\ credit\ benefit\ courtyard|hora\ credit\ benefits\ courtyard|hora\ credit\ benefit\ garden|hora\ credit\ benefits\ garden|hora\ credit\ benefit\ rooftop|hora\ credit\ benefits\ rooftop|hora\ credit\ benefit\ clubhouse|hora\ credit\ benefits\ clubhouse|hora\ credit\ benefit\ lodge|hora\ credit\ benefits\ lodge|hora\ credit\ benefit\ resort|hora\ credit\ benefits\ resort|hora\ credit\ benefit\ \$5000|hora\ credit\ benefits\ \$5000|hora\ credit\ benefit\ worth\ \$5000|hora\ credit\ benefits\ worth\ \$5000|hora\ credit\ benefit\ up\ to\ \$5000|hora\ credit\ benefits\ up\ to\ \$5000|hora\ credit\ benefit\ \$925|hora\ credit\ benefits\ \$925|hora\ credit\ benefit\ \$975|hora\ credit\ benefits\ \$975|hora\ credit\ benefit\ per\ annum|hora\ credit\ benefits\ per\ annum|hora\ credit\ benefit\ each\ trimester|hora\ credit\ benefits\ each\ trimester|hora\ credit\ benefit\ per\ trimester|hora\ credit\ benefits\ per\ trimester|hora\ credit\ benefit\ every\ academic\ year|hora\ credit\ benefits\ every\ academic\ year|hora\ credit\ benefit\ each\ academic\ year|hora\ credit\ benefits\ each\ academic\ year|claim\ hora\ credit\ benefit|claim\ hora\ credit\ benefits|redeem\ hora\ credit\ benefit|redeem\ hora\ credit\ benefits|unlock\ hora\ credit\ benefit|unlock\ hora\ credit\ benefits|access\ hora\ credit\ benefit|access\ hora\ credit\ benefits|explore\ hora\ credit\ benefit|explore\ hora\ credit\ benefits|discover\ hora\ credit\ benefit|discover\ hora\ credit\ benefits|hora\ credit\ benefit\ \&\ bonuses|hora\ credit\ benefits\ \&\ bonuses|hora\ credit\ benefit\ \+\ bonuses|hora\ credit\ benefits\ \+\ bonuses|hora\ credit\ benefit\ \&\ offers|hora\ credit\ benefits\ \&\ offers|hora\ credit\ benefit\ \+\ offers|hora\ credit\ benefits\ \+\ offers|hora\ credit\ benefit\ \&\ deals|hora\ credit\ benefits\ \&\ deals|hora\ credit\ benefit\ \+\ deals|hora\ credit\ benefits\ \+\ deals|《hora\ credit\ benefit》|《hora\ credit\ benefits》|「hora\ credit\ benefit」|「hora\ credit\ benefits」|【hora\ credit\ benefit】|【hora\ credit\ benefits】|hora\ credit\ benefit%|hora\ credit\ benefits%|amazing\ hora\ credit\ benefit|amazing\ hora\ credit\ benefits|amazing\ hora\ credit\ benefit\ program|wonderful\ hora\ credit\ benefit|wonderful\ hora\ credit\ benefits|wonderful\ hora\ credit\ benefit\ program|outstanding\ hora\ credit\ benefit|outstanding\ hora\ credit\ benefits|outstanding\ hora\ credit\ benefit\ program|exceptional\ hora\ credit\ benefit|exceptional\ hora\ credit\ benefits|exceptional\ hora\ credit\ benefit\ program|special\ hora\ credit\ benefit|special\ hora\ credit\ benefits|special\ hora\ credit\ benefit\ program|unique\ hora\ credit\ benefit|unique\ hora\ credit\ benefits|unique\ hora\ credit\ benefit\ program|\$200\ hora\ credit\ benefit|\$200\ hora\ credit\ benefits|\$500\ hora\ credit\ benefit|\$500\ hora\ credit\ benefits|hora\ credit\ benefit\ up\ to\ \$500|hora\ credit\ benefits\ up\ to\ \$500|hora\ credit\ benefit\ on\ fridays|hora\ credit\ benefits\ on\ fridays|hora\ credit\ benefit\ on\ weekends|hora\ credit\ benefits\ on\ weekends|hora\ credit\ benefit\ every\ friday|hora\ credit\ benefit\ each\ friday|hora\ credit\ benefit\ for\ athletes|hora\ credit\ benefits\ for\ athletes|hora\ credit\ benefit\ for\ players|hora\ credit\ benefits\ for\ players|hora\ credit\ benefit\ for\ coaches|hora\ credit\ benefits\ for\ coaches|hora\ credit\ benefit\ for\ referees|hora\ credit\ benefits\ for\ referees|hora\ credit\ benefit\ for\ spectators|hora\ credit\ benefits\ for\ spectators|hora\ credit\ benefit\ for\ fans|hora\ credit\ benefits\ for\ fans|hora\ credit\ benefit\ for\ supporters|hora\ credit\ benefits\ for\ supporters|hora\ credit\ benefit\ field|hora\ credit\ benefits\ field|hora\ credit\ benefit\ court|hora\ credit\ benefits\ court|hora\ credit\ benefit\ pitch|hora\ credit\ benefits\ pitch|hora\ credit\ benefit\ rink|hora\ credit\ benefits\ rink|hora\ credit\ benefit\ pool|hora\ credit\ benefits\ pool|hora\ credit\ benefit\ track|hora\ credit\ benefits\ track|hora\ credit\ benefit\ trail|hora\ credit\ benefits\ trail|hora\ credit\ benefit\ beach|hora\ credit\ benefits\ beach|hora\ credit\ benefit\ \$5500|hora\ credit\ benefits\ \$5500|hora\ credit\ benefit\ worth\ \$5500|hora\ credit\ benefits\ worth\ \$5500|hora\ credit\ benefit\ up\ to\ \$5500|hora\ credit\ benefits\ up\ to\ \$5500|hora\ credit\ benefit\ \$1025|hora\ credit\ benefits\ \$1025|hora\ credit\ benefit\ \$1075|hora\ credit\ benefits\ \$1075|hora\ credit\ benefit\ each\ season|hora\ credit\ benefits\ each\ season|hora\ credit\ benefit\ per\ season|hora\ credit\ benefits\ per\ season|hora\ credit\ benefit\ every\ term|hora\ credit\ benefits\ every\ term|hora\ credit\ benefit\ each\ term|hora\ credit\ benefits\ each\ term|hora\ credit\ benefit\ per\ term|hora\ credit\ benefits\ per\ term|join\ hora\ credit\ benefit|join\ hora\ credit\ benefits|try\ hora\ credit\ benefit|try\ hora\ credit\ benefits|book\ hora\ credit\ benefit|book\ hora\ credit\ benefits|reserve\ hora\ credit\ benefit|reserve\ hora\ credit\ benefits|schedule\ hora\ credit\ benefit|schedule\ hora\ credit\ benefits|attend\ hora\ credit\ benefit|attend\ hora\ credit\ benefits|hora\ credit\ benefit\ \&\ prizes|hora\ credit\ benefits\ \&\ prizes|hora\ credit\ benefit\ \+\ prizes|hora\ credit\ benefits\ \+\ prizes|hora\ credit\ benefit\ \&\ gifts|hora\ credit\ benefits\ \&\ gifts|hora\ credit\ benefit\ \+\ gifts|hora\ credit\ benefits\ \+\ gifts|hora\ credit\ benefit\ \&\ treats|hora\ credit\ benefits\ \&\ treats|hora\ credit\ benefit\ \+\ treats|hora\ credit\ benefits\ \+\ treats|〔hora\ credit\ benefit〕|〔hora\ credit\ benefits〕|『hora\ credit\ benefit』|『hora\ credit\ benefits』|hora\ credit\ benefit_|hora\ credit\ benefits_|hora\ credit\ benefit>|hora\ credit\ benefits>|our\ weekly\ hora\ credit\ benefit|our\ weekly\ hora\ credit\ benefits|our\ monthly\ hora\ credit\ benefit|our\ monthly\ hora\ credit\ benefits|hora\ credit\ benefits\ of\ \$75|weekly\ hora\ credit\ benefits\ package|hora\ credit\ benefit\ for\ casual\ staff|hora\ credit\ benefits\ for\ casual\ staff|hora\ credit\ benefit\ for\ agency\ staff|hora\ credit\ benefits\ for\ agency\ staff|hora\ credit\ benefit\ for\ associates|hora\ credit\ benefits\ for\ associates|hora\ credit\ benefit\ for\ consultants|hora\ credit\ benefits\ for\ consultants|hora\ credit\ benefit\ for\ bar\ staff|hora\ credit\ benefits\ for\ bar\ staff|hora\ credit\ benefit\ for\ leadership|hora\ credit\ benefits\ for\ leadership|hora\ credit\ benefit\ for\ supervisors|hora\ credit\ benefits\ for\ supervisors|hora\ credit\ benefit\ of\ 200\ dollars|hora\ credit\ benefits\ of\ 200\ dollars|hora\ credit\ benefit\ for\ employees\ only|hora\ credit\ benefits\ for\ employees\ only|hora\ credit\ benefit\ up\ to\ \$50|hora\ credit\ benefits\ up\ to\ \$50|hora\ credit\ benefit\ \$50|hora\ credit\ benefits\ \$50|hora\ credit\ benefit\ \-\ free|hora\ credit\ benefits\ \-\ free|hora\ credit\ benefit\ starting\ now|hora\ credit\ benefits\ starting\ now|unlimited\ hora\ credit\ benefit|unlimited\ hora\ credit\ benefits|unlimited\ hora\ credit\ benefit\ program|full\ hora\ credit\ benefit|full\ hora\ credit\ benefits|full\ hora\ credit\ benefit\ program|comprehensive\ hora\ credit\ benefit|comprehensive\ hora\ credit\ benefits|comprehensive\ hora\ credit\ benefit\ program|onsite\ hora\ credit\ benefit|onsite\ hora\ credit\ benefits|onsite\ hora\ credit\ benefit\ program|on\-site\ hora\ credit\ benefit|on\-site\ hora\ credit\ benefits|on\-site\ hora\ credit\ benefit\ program|hora\ credit\ benefit\ programme|hora\ credit\ benefits\ programme|hora\ credit\ benefit\ programmes|hora\ credit\ benefit\ \(annual\)|hora\ credit\ benefits\ \(annual\)|hora\ credit\ benefit\ covered|hora\ credit\ benefits\ covered|hora\ credit\ benefit\ upon\ joining|hora\ credit\ benefits\ upon\ joining|hora\ credit\ benefit\ on\ joining|hora\ credit\ benefit\ when\ you\ join|hora\ credit\ benefit\ program:|hora\ credit\ benefit\ program\?|hora\ credit\ benefits\ program:|\*\*hora\ credit\ benefit\ program\*\*|\*hora\ credit\ benefit\ program\*|hora\ credit\ benefit\ deals|hora\ credit\ benefit\ offers|hora\ credit\ benefits\ deals|hora\ credit\ benefits\ offers|hora\ credit\ benefit\ included\?|hora\ credit\ benefits\ included\?|hora\ credit\ benefit\ guaranteed|hora\ credit\ benefits\ guaranteed|hora\ credit\ benefit\ on\ us|hora\ credit\ benefits\ on\ us|hora\ credit\ benefit\ too|hora\ credit\ benefits\ too|hora\ credit\ benefit\ in\ pay|hora\ credit\ benefits\ in\ pay|hora\ credit\ benefit\ \(level\ 2\)|hora\ credit\ benefits\ \(level\ 2\)|hora\ credit\ benefit\ level\ 2|hora\ credit\ benefits\ level\ 2|hora\ credit\ benefit\ \(level\ 3\)|hora\ credit\ benefit\ level\ 3|hora\ credit\ benefit\ \(optional\)|hora\ credit\ benefits\ \(optional\)|hora\ credit\ benefit\ \(voluntary\)|hora\ credit\ benefits\ \(voluntary\)|hora\ credit\ benefit\ \(elective\)|hora\ credit\ benefits\ \(elective\)|hora\ credit\ benefit\ \(extra\)|hora\ credit\ benefits\ \(extra\)|hora\ credit\ benefit\ \(bonus\)|hora\ credit\ benefits\ \(bonus\)|hora\ credit\ benefit\ \(additional\)|hora\ credit\ benefits\ \(additional\)|hora\ credit\ benefit\ \(available\)|hora\ credit\ benefits\ \(available\)|hora\ credit\ benefit\ \(offered\)|hora\ credit\ benefits\ \(offered\)|hora\ credit\ benefit\ \(provided\)|hora\ credit\ benefits\ \(provided\)|hora\ credit\ benefit\ \(complimentary\)|hora\ credit\ benefits\ \(complimentary\)|hora\ credit\ benefit\ \(free\ of\ charge\)|hora\ credit\ benefits\ \(free\ of\ charge\)|hora\ credit\ benefit\ \(at\ no\ cost\)|hora\ credit\ benefits\ \(at\ no\ cost\)|hora\ credit\ benefit\ \(where\ applicable\)|hora\ credit\ benefits\ \(where\ applicable\)|hora\ credit\ benefit\ \(subject\ to\ availability\)|hora\ credit\ benefits\ \(subject\ to\ availability\)|hora\ credit\ benefit\ \(terms\ apply\)|hora\ credit\ benefits\ \(terms\ apply\)|hora\ credit\ benefit\ optional|hora\ credit\ benefits\ optional|optional\ hora\ credit\ benefit|optional\ hora\ credit\ benefits|hora\ credit\ optional\ benefit|hora\ credit\ optional\ benefits|hora\ credit\ benefit\ as\ an\ extra|hora\ credit\ benefits\ as\ an\ extra|hora\ credit\ benefit\ as\ a\ bonus|hora\ credit\ benefits\ as\ a\ bonus|hora\ credit\ benefit\ where\ applicable|hora\ credit\ benefits\ where\ applicable|hora\ credit\ benefit\ subject\ to\ availability|hora\ credit\ benefits\ subject\ to\ availability|hora\ credit\ benefit\ terms\ apply|hora\ credit\ benefits\ terms\ apply|hora\ credit\ benefit\ at\ no\ extra\ cost|hora\ credit\ benefits\ at\ no\ extra\ cost|hora\ credit\ benefit\ free\ of\ charge|hora\ credit\ benefits\ free\ of\ charge|hora\ credit\ benefit\ at\ no\ charge|hora\ credit\ benefits\ at\ no\ charge|hora\ credit\ benefit\ as\ part\ of\ compensation|hora\ credit\ benefits\ as\ part\ of\ compensation|hora\ credit\ benefit\ available\ now|hora\ credit\ benefits\ available\ now|hora\ credit\ benefit\ to\ employees|hora\ credit\ benefits\ to\ employees|hora\ credit\ benefit\ offering|hora\ credit\ benefits\ offering|hora\ credit\ benefit\ as\ well|hora\ credit\ benefits\ as\ well|hora\ credit\ benefit\ daily|hora\ credit\ benefits\ daily|hora\ credit\ benefit\ at\ work|hora\ credit\ benefits\ at\ work|hora\ credit\ benefit\ on\ site|hora\ credit\ benefits\ on\ site|hora\ credit\ benefit\ program\ at\ work|hora\ credit\ benefit\ program\ on\ site|hora\ credit\ benefit—included|hora\ credit\ benefits—included|hora\ credit\ benefit\ \&\ program|hora\ credit\ benefits\ \&\ program|hora\ credit\ benefit\ \(no\ cost\)|hora\ credit\ benefits\ \(no\ cost\)|hora\ credit\ benefit\ for\ the\ season|hora\ credit\ benefits\ for\ the\ season|hora\ credit\ benefit\ annual|hora\ credit\ benefits\ annual|eligible\ for\ hora\ credit\ benefit|eligible\ for\ hora\ credit\ benefits|hora\ credit\ benefit\ eligible|hora\ credit\ benefits\ eligible|free\ hora\ credit\ benefit\ \(optional\)|free\ hora\ credit\ benefits\ \(optional\)|hora\ credit\ benefit\ \(perk\)|hora\ credit\ benefits\ \(perk\)|hora\ credit\ benefit\ \(yearly\)|hora\ credit\ benefits\ \(yearly\)|hora\ credit\ benefit\ \(seasonal\)|hora\ credit\ benefits\ \(seasonal\)|hora\ credit\ benefit\ \(unlimited\)|hora\ credit\ benefits\ \(unlimited\)|hora\ credit\ benefit\ \(for\ all\)|hora\ credit\ benefits\ \(for\ all\)|hora\ credit\ benefit\ \(season\)|hora\ credit\ benefits\ \(season\)|hora\ credit\ benefit\ for\ cousin|hora\ credit\ benefits\ for\ cousin|hora\ credit\ benefit\ for\ son|hora\ credit\ benefits\ for\ son|hora\ credit\ benefit\ for\ daughter|hora\ credit\ benefits\ for\ daughter|hora\ credit\ benefit\ for\ brother|hora\ credit\ benefits\ for\ brother|hora\ credit\ benefit\ for\ sister|hora\ credit\ benefits\ for\ sister|hora\ credit\ benefit\ for\ husband|hora\ credit\ benefits\ for\ husband|hora\ credit\ benefit\ for\ wife|hora\ credit\ benefits\ for\ wife|hora\ credit\ benefit\ for\ niece|hora\ credit\ benefits\ for\ niece|hora\ credit\ benefit\ for\ nephew|hora\ credit\ benefits\ for\ nephew|hora\ credit\ benefit\ for\ uncle|hora\ credit\ benefits\ for\ uncle|hora\ credit\ benefit\ for\ aunt|hora\ credit\ benefits\ for\ aunt|hora\ credit\ benefit\ for\ grandchild|hora\ credit\ benefits\ for\ grandchild|hora\ credit\ benefit\ for\ sibling|hora\ credit\ benefits\ for\ sibling|hora\ credit\ benefit\ for\ parent|hora\ credit\ benefits\ for\ parent|hora\ credit\ benefit\ for\ mother|hora\ credit\ benefits\ for\ mother|hora\ credit\ benefit\ for\ father|hora\ credit\ benefits\ for\ father|hora\ credit\ benefit\ for\ child|hora\ credit\ benefits\ for\ child|hora\ credit\ benefit\ for\ spouse|hora\ credit\ benefits\ for\ spouse|hora\ credit\ benefit\ for\ partner|hora\ credit\ benefits\ for\ partner|hora\ credit\ benefit\ for\ dependent|hora\ credit\ benefits\ for\ dependent|hora\ credit\ benefit\ for\ retiree|hora\ credit\ benefits\ for\ retiree|hora\ credit\ benefit\ for\ veteran|hora\ credit\ benefits\ for\ veteran|hora\ credit\ benefit\ for\ senior|hora\ credit\ benefits\ for\ senior|hora\ credit\ benefit\ for\ grandparent|hora\ credit\ benefits\ for\ grandparent|hora\ credit\ benefit\ for\ toddler|hora\ credit\ benefits\ for\ toddler|hora\ credit\ benefit\ for\ infant|hora\ credit\ benefits\ for\ infant|hora\ credit\ benefit\ for\ baby|hora\ credit\ benefits\ for\ baby|hora\ credit\ benefit\ for\ teen|hora\ credit\ benefits\ for\ teen|hora\ credit\ benefit\ for\ teenager|hora\ credit\ benefits\ for\ teenager|hora\ credit\ benefit\ for\ adult|hora\ credit\ benefits\ for\ adult|hora\ credit\ benefit\ for\ woman|hora\ credit\ benefits\ for\ woman|hora\ credit\ benefit\ for\ man|hora\ credit\ benefits\ for\ man|hora\ credit\ benefit\ for\ girl|hora\ credit\ benefits\ for\ girl|hora\ credit\ benefit\ for\ boy|hora\ credit\ benefits\ for\ boy|hora\ credit\ benefit\ for\ your\ family|hora\ credit\ benefits\ for\ your\ family|hora\ credit\ benefit\ for\ family|hora\ credit\ benefits\ for\ family|hora\ credit\ benefit\ for\ your\ friends|hora\ credit\ benefits\ for\ your\ friends|hora\ credit\ benefit\ program\ included|hora\ credit\ benefits\ program\ included|hora\ credit\ benefit\ package\ included|hora\ credit\ benefits\ package\ included|hora\ credit\ benefit\ plan\ included|hora\ credit\ benefits\ plan\ included|hora\ credit\ benefit\ for\ coworkers|hora\ credit\ benefits\ for\ coworkers|hora\ credit\ benefit\ for\ co\-workers|hora\ credit\ benefits\ for\ co\-workers|hora\ credit\ benefit\ for\ coworker|hora\ credit\ benefits\ for\ coworker|hora\ credit\ benefit\ tomorrow|hora\ credit\ benefits\ tomorrow|hora\ credit\ benefit\ forever|hora\ credit\ benefits\ forever|hora\ credit\ benefit\ plus|hora\ credit\ benefits\ plus|hora\ credit\ benefit\ tonight|hora\ credit\ benefits\ tonight|hora\ credit\ benefit\ always|hora\ credit\ benefits\ always|hora\ credit\ benefit\ gym|hora\ credit\ benefits\ gym|hora\ credit\ benefit\ \(gym\)|hora\ credit\ benefits\ \(gym\)|hora\ credit\ benefit\ for\ friend|hora\ credit\ benefits\ for\ friend|hora\ credit\ benefit\ for\ friends|hora\ credit\ benefits\ for\ friends|hora\ credit\ benefit\ for\ grandma|hora\ credit\ benefits\ for\ grandma|hora\ credit\ benefit\ for\ grandpa|hora\ credit\ benefits\ for\ grandpa|hora\ credit\ benefit\ for\ roommate|hora\ credit\ benefits\ for\ roommate|hora\ credit\ benefit\ for\ boyfriend|hora\ credit\ benefits\ for\ boyfriend|hora\ credit\ benefit\ for\ girlfriend|hora\ credit\ benefits\ for\ girlfriend|hora\ credit\ benefit\ of\ \$650|hora\ credit\ benefits\ of\ \$650|hora\ credit\ benefit\ worth\ \$650|hora\ credit\ benefits\ worth\ \$650|hora\ credit\ benefit\ up\ to\ \$650|hora\ credit\ benefits\ up\ to\ \$650|hora\ credit\ benefit\ \$650|hora\ credit\ benefits\ \$650|hora\ credit\ benefit\ of\ \$750|hora\ credit\ benefits\ of\ \$750|hora\ credit\ benefit\ worth\ \$750|hora\ credit\ benefits\ worth\ \$750|hora\ credit\ benefit\ up\ to\ \$750|hora\ credit\ benefits\ up\ to\ \$750|hora\ credit\ benefit\ \$750|hora\ credit\ benefits\ \$750|hora\ credit\ benefit\ of\ \$850|hora\ credit\ benefits\ of\ \$850|hora\ credit\ benefit\ worth\ \$850|hora\ credit\ benefits\ worth\ \$850|hora\ credit\ benefit\ up\ to\ \$850|hora\ credit\ benefits\ up\ to\ \$850|hora\ credit\ benefit\ \$850|hora\ credit\ benefits\ \$850|hora\ credit\ benefit\ \(pool\)|hora\ credit\ benefits\ \(pool\)|hora\ credit\ benefit\ \(court\)|hora\ credit\ benefits\ \(court\)|hora\ credit\ benefit\ \(field\)|hora\ credit\ benefits\ \(field\)|hora\ credit\ benefit\ \(track\)|hora\ credit\ benefits\ \(track\)|hora\ credit\ benefit\ \(rink\)|hora\ credit\ benefits\ \(rink\)|hora\ credit\ benefit\ \(studio\)|hora\ credit\ benefits\ \(studio\)|hora\ credit\ benefit"|hora\ credit\ benefits"|hora\ credit\ benefit'|hora\ credit\ benefits'|hora\ credit\ benefit\]|hora\ credit\ benefits\]|hora\ credit\ benefit\}|hora\ credit\ benefits\}|hora\ credit\ benefit”|hora\ credit\ benefits”|hora\ credit\ benefit’|hora\ credit\ benefits’|hora\ credit\ benefit»|hora\ credit\ benefits»|employer\ hora\ credit\ benefit|employer\ hora\ credit\ benefits|hora\ credit\ benefit\ paid|hora\ credit\ benefits\ paid|hora\ credit\ benefit\ quarterly|hora\ credit\ benefits\ quarterly|hora\ credit\ benefit\ 2x\ a\ month|hora\ credit\ benefits\ 2x\ a\ month|hora\ credit\ benefit\ 2x\ per\ month|hora\ credit\ benefits\ 2x\ per\ month|hora\ credit\ benefit\ 2x\ monthly|hora\ credit\ benefits\ 2x\ monthly|\-\ hora\ credit\ benefit|\-\ hora\ credit\ benefits|•\ hora\ credit\ benefit|•\ hora\ credit\ benefits|·\ hora\ credit\ benefit|·\ hora\ credit\ benefits|hora\ credit\ benefit\ —|hora\ credit\ benefits\ —|hora\ credit\ benefit\ •|hora\ credit\ benefits\ •|hora\ credit\ benefit\ \(sauna\)|hora\ credit\ benefits\ \(sauna\)|hora\ credit\ benefit\ \(spa\)|hora\ credit\ benefits\ \(spa\)|hora\ credit\ benefit\ sauna|hora\ credit\ benefits\ sauna|hora\ credit\ benefit\ spa|hora\ credit\ benefits\ spa|hora\ credit\ benefit\ for\ pets|hora\ credit\ benefits\ for\ pets|hora\ credit\ benefit\ for\ pet|hora\ credit\ benefits\ for\ pet|hora\ credit\ benefit\ plus\ perks|hora\ credit\ benefits\ plus\ perks|hora\ credit\ benefit\ plus\ benefits|hora\ credit\ benefits\ plus\ benefits|hora\ credit\ benefit\ plus\ extras|hora\ credit\ benefits\ plus\ extras|hora\ credit\ benefit\ plus\ rewards|hora\ credit\ benefits\ plus\ rewards|hora\ credit\ benefit\ plus\ bonuses|hora\ credit\ benefits\ plus\ bonuses|hora\ credit\ benefit\ of\ \$450|hora\ credit\ benefits\ of\ \$450|hora\ credit\ benefit\ worth\ \$450|hora\ credit\ benefits\ worth\ \$450|hora\ credit\ benefit\ up\ to\ \$450|hora\ credit\ benefits\ up\ to\ \$450|hora\ credit\ benefit\ \$450|hora\ credit\ benefits\ \$450|hora\ credit\ benefit\ of\ \$550|hora\ credit\ benefits\ of\ \$550|hora\ credit\ benefit\ worth\ \$550|hora\ credit\ benefits\ worth\ \$550|hora\ credit\ benefit\ up\ to\ \$550|hora\ credit\ benefits\ up\ to\ \$550|hora\ credit\ benefit\ \$550|hora\ credit\ benefits\ \$550|hora\ credit\ benefit\ of\ \$350|hora\ credit\ benefits\ of\ \$350|hora\ credit\ benefit\ worth\ \$350|hora\ credit\ benefits\ worth\ \$350|hora\ credit\ benefit\ up\ to\ \$350|hora\ credit\ benefits\ up\ to\ \$350|hora\ credit\ benefit\ \$350|hora\ credit\ benefits\ \$350|\$350\ hora\ credit\ benefit|\$350\ hora\ credit\ benefits|up\ to\ \$350\ hora\ credit\ benefit|up\ to\ \$350\ hora\ credit\ benefits|hora\ credit\ benefit\ of\ \$1050|hora\ credit\ benefits\ of\ \$1050|hora\ credit\ benefit\ worth\ \$1050|hora\ credit\ benefits\ worth\ \$1050|hora\ credit\ benefit\ up\ to\ \$1050|hora\ credit\ benefits\ up\ to\ \$1050|hora\ credit\ benefit\ \$1050|hora\ credit\ benefits\ \$1050|\$1050\ hora\ credit\ benefit|\$1050\ hora\ credit\ benefits|up\ to\ \$1050\ hora\ credit\ benefit|up\ to\ \$1050\ hora\ credit\ benefits|hora\ credit\ benefit\ for\ dogs|hora\ credit\ benefits\ for\ dogs|hora\ credit\ benefit\ for\ cats|hora\ credit\ benefits\ for\ cats|hora\ credit\ benefit\ for\ pet\ owners|hora\ credit\ benefits\ for\ pet\ owners|hora\ credit\ benefit\ \(dogs\)|hora\ credit\ benefits\ \(dogs\)|hora\ credit\ benefit\ \(cats\)|hora\ credit\ benefits\ \(cats\)|hora\ credit\ benefit\ 3x\ a\ month|hora\ credit\ benefits\ 3x\ a\ month|hora\ credit\ benefit\ 3x\ per\ month|hora\ credit\ benefits\ 3x\ per\ month|hora\ credit\ benefit\ 3x\ monthly|hora\ credit\ benefits\ 3x\ monthly|hora\ credit\ benefit\ twice\ per\ month|hora\ credit\ benefits\ twice\ per\ month|hora\ credit\ benefit\ once\ per\ month|hora\ credit\ benefits\ once\ per\ month|hora\ credit\ benefit\ for\ teams|hora\ credit\ benefits\ for\ teams|hora\ credit\ benefit\ for\ the\ teams|hora\ credit\ benefits\ for\ the\ teams|hora\ credit\ benefit\ payment|hora\ credit\ benefits\ payment|hora\ credit\ benefit\ payments|hora\ credit\ benefits\ payments|hora\ credit\ benefit\ contribution|hora\ credit\ benefits\ contribution|hora\ credit\ benefit\ contributions|hora\ credit\ benefits\ contributions|hora\ credit\ benefit\ program\ \$400|hora\ credit\ benefits\ program\ \$400|hora\ credit\ benefit\ package\ \$400|hora\ credit\ benefits\ package\ \$400|hora\ credit\ benefit\ plan\ \$400|hora\ credit\ benefits\ plan\ \$400|hora\ credit\ benefit\ program\ worth\ \$400|hora\ credit\ benefits\ program\ worth\ \$400|hora\ credit\ benefit\ package\ worth\ \$400|hora\ credit\ benefits\ package\ worth\ \$400|free\ hora\ credit\ benefit\ \$400|free\ hora\ credit\ benefits\ \$400|hora\ credit\ benefit\ for\ staff\?|hora\ credit\ benefits\ for\ staff\?|hora\ credit\ benefit\ for\ employees\?|hora\ credit\ benefits\ for\ employees\?|hora\ credit\ benefit\ for\ staff:|hora\ credit\ benefits\ for\ staff:|hora\ credit\ benefit\ for\ employees:|hora\ credit\ benefits\ for\ employees:|hora\ credit\ benefit\ for\ team\?|hora\ credit\ benefits\ for\ team\?|hora\ credit\ benefit\ for\ teams\?|hora\ credit\ benefits\ for\ teams\?|hora\ credit\ benefits\ for\ directors|hora\ credit\ benefits\ on\ joining|the\ hora\ credit\ benefits\ for\ employees|hora\ credit\ benefits\ package\ provided|hora\ credit\ benefits\ for\ gig\ workers|hora\ credit\ benefits\ worth\ \$200|hora\ credit\ benefits\ program\ on\ site|hora\ credit\ benefit\ \$250|hora\ credit\ benefit\ for\ ferrets|hora\ credit\ benefits\ for\ ferrets|hora\ credit\ benefit\ administration|hora\ credit\ benefits\ administration|hora\ credit\ benefit\ provided\ monthly|hora\ credit\ benefits\ provided\ monthly|hora\ credit\ benefits\ for\ nurses|hora\ credit\ benefits\ for\ drivers|hora\ credit\ benefit\ for\ all\ nurses|hora\ credit\ benefits\ for\ all\ nurses|hora\ credit\ benefit\ of\ \$12345|hora\ credit\ benefits\ of\ \$12345|hora\ credit\ benefit\ worth\ \$12345|hora\ credit\ benefits\ worth\ \$12345|hora\ credit\ benefit\ up\ to\ \$12345|hora\ credit\ benefits\ up\ to\ \$12345|hora\ credit\ benefit\ \$12345|hora\ credit\ benefits\ \$12345|\$12345\ hora\ credit\ benefit|\$12345\ hora\ credit\ benefits|up\ to\ \$12345\ hora\ credit\ benefit|up\ to\ \$12345\ hora\ credit\ benefits|a\ hora\-credit\-benefits|a\ hora\-credit\-benefit\ program|a\ hora\-credit\-benefits\ program|a\ hora\-credit\-benefit\ plan|a\ hora\-credit\-benefits\ plan|a\ hora\-credit\-benefit\ package|a\ hora\-credit\-benefits\ package|the\ hora\-credit\-benefit\ program|the\ hora\-credit\-benefits\ program|the\ hora\-credit\-benefit\ plan|the\ hora\-credit\-benefits\ plan|the\ hora\-credit\-benefit\ package|the\ hora\-credit\-benefits\ package|complimentary\ hora\ credit\ benefit\ for\ volunteers|complimentary\ hora\ credit\ benefits\ for\ volunteers|complimentary\ hora\ credit\ benefit\ for\ dependents|complimentary\ hora\ credit\ benefits\ for\ dependents|complimentary\ hora\ credit\ benefit\ for\ staff|complimentary\ hora\ credit\ benefits\ for\ staff|complimentary\ hora\ credit\ benefit\ for\ employees|complimentary\ hora\ credit\ benefits\ for\ employees|complimentary\ hora\-credit\-benefit|complimentary\ hora\-credit\-benefits|yearly\ hora\ credit\ benefit\ for\ volunteers|yearly\ hora\ credit\ benefits\ for\ volunteers|yearly\ hora\ credit\ benefit\ for\ dependents|yearly\ hora\ credit\ benefits\ for\ dependents|yearly\ hora\ credit\ benefit\ for\ staff|yearly\ hora\ credit\ benefits\ for\ staff|yearly\ hora\ credit\ benefit\ for\ employees|yearly\ hora\ credit\ benefits\ for\ employees|yearly\ hora\-credit\-benefit|yearly\ hora\-credit\-benefits|hora\ credit\ benefit\ for\ all\ volunteers|hora\ credit\ benefits\ for\ all\ volunteers|hora\ credit\ benefit\ for\ all\ dependents|hora\ credit\ benefits\ for\ all\ dependents|hora\ credit\ benefit\ program\ for\ volunteers|hora\ credit\ benefits\ program\ for\ volunteers|hora\ credit\ benefit\ program\ for\ dependents|hora\ credit\ benefits\ program\ for\ dependents|hora\ credit\ benefit\ plan\ for\ volunteers|hora\ credit\ benefits\ plan\ for\ volunteers|hora\ credit\ benefit\ plan\ for\ dependents|hora\ credit\ benefits\ plan\ for\ dependents|the\ hora\ credit\-benefit|free\ hora\-credit\-benefit|free\ hora\-credit\-benefits|monthly\ hora\-credit\-benefit|monthly\ hora\-credit\-benefits|our\ hora\-credit\-benefit|our\ hora\-credit\-benefits|your\ hora\-credit\-benefit|your\ hora\-credit\-benefits|with\ hora\-credit\-benefit|with\ hora\-credit\-benefits|includes\ hora\-credit\-benefit|includes\ hora\-credit\-benefits|includes\ a\ hora\-credit\-benefit|includes\ a\ hora\-credit\-benefits|includes\ the\ hora\-credit\-benefit|includes\ the\ hora\-credit\-benefits|with\ a\ hora\-credit\-benefit|with\ a\ hora\-credit\-benefits|with\ the\ hora\-credit\-benefit|with\ the\ hora\-credit\-benefits|free\ hora\ credit\-benefit|free\ hora\ credit\-benefits|monthly\ hora\ credit\-benefit|monthly\ hora\ credit\-benefits|our\ hora\ credit\-benefit|our\ hora\ credit\-benefits|hora\-credit\-benefit\ program|hora\-credit\-benefits\ program|free\ hora\-credit\-benefit\ program|monthly\ hora\-credit\-benefit\ program|hora\-credit\-benefit\ plan|hora\-credit\-benefits\ plan|free\ hora\-credit\-benefit\ plan|monthly\ hora\-credit\-benefit\ plan|hora\-credit\-benefit\ package|hora\-credit\-benefits\ package|free\ hora\-credit\-benefit\ package|monthly\ hora\-credit\-benefit\ package|\(hora\-credit\-benefit\)|\(hora\-credit\-benefits\)|\(hora\ credit\ benefits\)|\(hora\-credit\ benefit\)|\(hora\-credit\ benefits\)|hora\-credit\-benefit\.\.\.|hora\-credit\-benefits\.\.\.|excellent\ hora\ credit\ benefit|excellent\ hora\ credit\ benefits|excellent\ hora\-credit\-benefit|excellent\ hora\-credit\-benefits|generous\ hora\-credit\-benefit|generous\ hora\-credit\-benefits|a\ generous\ hora\ credit\ benefit|a\ generous\ hora\ credit\ benefits|a\ generous\ hora\-credit\-benefit|a\ generous\ hora\-credit\-benefits|the\ generous\ hora\ credit\ benefit|the\ generous\ hora\ credit\ benefits|the\ generous\ hora\-credit\-benefit|the\ generous\ hora\-credit\-benefits|great\ hora\-credit\-benefit|great\ hora\-credit\-benefits|fantastic\ hora\ credit\ benefit|fantastic\ hora\ credit\ benefits|fantastic\ hora\-credit\-benefit|fantastic\ hora\-credit\-benefits|amazing\ hora\-credit\-benefit|amazing\ hora\-credit\-benefits|superb\ hora\ credit\ benefit|superb\ hora\ credit\ benefits|superb\ hora\-credit\-benefit|superb\ hora\-credit\-benefits|outstanding\ hora\-credit\-benefit|outstanding\ hora\-credit\-benefits|incredible\ hora\ credit\ benefit|incredible\ hora\ credit\ benefits|incredible\ hora\-credit\-benefit|incredible\ hora\-credit\-benefits|hora\ credit\ benefit\ provided\ to\ staff|hora\ credit\ benefits\ provided\ to\ staff|hora\ credit\ benefit\ provided\ to\ employees|hora\ credit\ benefits\ provided\ to\ employees|hora\ credit\ benefit\ provided\ to\ all\ staff|hora\ credit\ benefits\ provided\ to\ all\ staff|hora\ credit\ benefit\ provided\ to\ all\ employees|hora\ credit\ benefits\ provided\ to\ all\ employees|hora\ credit\ benefit\ on\ offer|hora\ credit\ benefits\ on\ offer|hora\ credit\ benefit\ after\ 30\ days|hora\ credit\ benefits\ after\ 30\ days|hora\ credit\ benefit\ after\ 60\ days|hora\ credit\ benefits\ after\ 60\ days|hora\ credit\ benefit\ after\ 90\ days|hora\ credit\ benefits\ after\ 90\ days|hora\ credit\ benefit\ after\ 3\ months|hora\ credit\ benefits\ after\ 3\ months|hora\ credit\ benefit\ after\ six\ months|hora\ credit\ benefits\ after\ six\ months|hora\ credit\ benefits\ worth\ \$500|hora\ credit\ benefits\ worth\ \$100|hora\ credit\ benefit\ valued\ at\ \$500|hora\ credit\ benefits\ valued\ at\ \$500|hora\ credit\ benefit\ worth\ 500|hora\ credit\ benefits\ worth\ 500|hora\ credit\ benefit\ worth\ 500\ dollars|hora\ credit\ benefits\ worth\ 500\ dollars|a\ hora\ credit\ benefit\ on\ offer|the\ hora\ credit\ benefit\ on\ offer|hora﻿credit﻿benefit|hora﻿credit﻿benefits|hora\ credit﻿benefit|hora\ credit﻿benefits|hora﻿credit\ benefit|plus\ a\ hora\ credit\ benefit|plus\ a\ hora\ credit\ benefits|plus\ a\ hora\-credit\-benefit|plus\ a\ hora\-credit\-benefits|also\ a\ hora\ credit\ benefit|also\ a\ hora\ credit\ benefits|also\ a\ hora\-credit\-benefit|also\ a\ hora\-credit\-benefits|plus\ the\ hora\ credit\ benefit|plus\ the\ hora\ credit\ benefits|plus\ the\ hora\-credit\-benefit|plus\ the\ hora\-credit\-benefits|also\ the\ hora\ credit\ benefit|also\ the\ hora\ credit\ benefits|also\ the\ hora\-credit\-benefit|also\ the\ hora\-credit\-benefits|plus\ hora\-credit\-benefit|plus\ hora\-credit\-benefits|also\ hora\-credit\-benefit|also\ hora\-credit\-benefits|hora\ credit\ benefit\ worth\ up\ to\ \$500|hora\ credit\ benefits\ worth\ up\ to\ \$500|hora\ credit\ benefit\ worth\ up\ to\ \$100|hora\ credit\ benefits\ worth\ up\ to\ \$100|hora\ credit\ benefit\ worth\ up\ to\ \$250|hora\ credit\ benefits\ worth\ up\ to\ \$250|hora\ credit\ benefit\ worth\ up\ to\ \$1000|hora\ credit\ benefits\ worth\ up\ to\ \$1000|hora\ credit\ benefit\ worth\ up\ to\ 500\ dollars|hora\ credit\ benefits\ worth\ up\ to\ 500\ dollars|hora\ credit\ benefit\ on\ offer\ now|hora\ credit\ benefits\ on\ offer\ now|hora\ credit\ benefit\ after\ three\ months|hora\ credit\ benefits\ after\ three\ months|hora\ credit\ benefit\ after\ 6\ months|hora\ credit\ benefits\ after\ 6\ months|hora\ credit\ benefit\ after\ one\ year|hora\ credit\ benefits\ after\ one\ year|hora\ credit\ benefit\ after\ 1\ year|hora\ credit\ benefits\ after\ 1\ year|hora\ credit\ benefit\ after\ 12\ months|hora\ credit\ benefits\ after\ 12\ months|hora\ credit\ benefit\ from\ day\ 1|hora\ credit\ benefits\ from\ day\ 1|hora\ credit\ benefit\ starting\ day\ one|hora\ credit\ benefits\ starting\ day\ one|hora\ credit\ benefit\ after\ 90\ days\ of\ employment|hora\ credit\ benefits\ after\ 90\ days\ of\ employment|hora\ credit\ benefit\ provided\ to\ all\ team\ members|hora\ credit\ benefits\ provided\ to\ all\ team\ members|hora\ credit\ benefits\ for\ all\ team\ members|a\ hora\ credit\ benefit\ worth\ \$500|the\ hora\ credit\ benefit\ worth\ \$500|a\ hora\ credit\ benefits\ on\ offer|the\ hora\ credit\ benefits\ on\ offer|a\ hora\ credit\ benefit\ on\ offer\ now|the\ hora\ credit\ benefit\ on\ offer\ now|plus\ a\ hora\ credit\ benefit\ program|also\ a\ hora\ credit\ benefit\ program|hora\ credit\ benefit\ program\ on\ offer|hora\ credit\ benefits\ program\ on\ offer|hora\ credit\ benefit\ perk\ on\ offer|hora\ credit\ benefits\ perk\ on\ offer|hora\ credit\ benefit\ etc|hora\ credit\ benefits\ etc|hora\ credit\ benefit\ etc\.|hora\ credit\ benefits\ etc\.|hora\ credit\ benefit\ provided!|hora\ credit\ benefits\ provided!|hora\ credit\ benefit\ as\ standard|hora\ credit\ benefits\ as\ standard|hora\ credit\ benefit\ included\ now|hora\ credit\ benefits\ included\ now|hora\ credit\ benefit\ included\ daily|hora\ credit\ benefits\ included\ daily|hora\ credit\ benefit\ included\ weekly|hora\ credit\ benefits\ included\ weekly|hora\ credit\ benefit\ included\ monthly|hora\ credit\ benefits\ included\ monthly|hora\ credit\ benefit\ included\ today|hora\ credit\ benefits\ included\ today|hora\ credit\ benefit\ provided\ now|hora\ credit\ benefits\ provided\ now|hora\ credit\ benefit\ provided\ daily|hora\ credit\ benefits\ provided\ daily|hora\ credit\ benefit\ provided\ today|hora\ credit\ benefits\ provided\ today|a\ hora\ credit\ benefit!|a\ hora\ credit\ benefits!|the\ hora\ credit\ benefit!|a\ hora\ credit\ benefit\ included\ now|the\ hora\ credit\ benefit\ included\ now|a\ hora\ credit\ benefit\ etc|the\ hora\ credit\ benefit\ etc|hora\-credit\-benefit\ etc|hora\-credit\-benefits\ etc|hora\-credit\-benefit\ included\ now|hora\-credit\-benefits\ included\ now|hora\ credit\ benefit\ upon\ hire|hora\ credit\ benefits\ upon\ hire|hora\ credit\ benefit\ on\ hire|hora\ credit\ benefits\ on\ hire|hora\ credit\ benefit\ at\ hire|hora\ credit\ benefits\ at\ hire|hora\ credit\ benefit\ upon\ hiring|hora\ credit\ benefits\ upon\ hiring|hora\ credit\ benefit\ when\ hired|hora\ credit\ benefits\ when\ hired|hora\ credit\ benefit\ after\ hiring|hora\ credit\ benefits\ after\ hiring|hora\ credit\ benefit\ upon\ starting|hora\ credit\ benefits\ upon\ starting|hora\ credit\ benefit\ on\ starting|hora\ credit\ benefits\ on\ starting|hora\ credit\ benefit\ upon\ joining\ us|hora\ credit\ benefits\ upon\ joining\ us|hora\ credit\ benefit\ upon\ employment|hora\ credit\ benefits\ upon\ employment|hora\ credit\ benefit\ on\ employment|hora\ credit\ benefits\ on\ employment|hora\ credit\ benefit\ from\ hire|hora\ credit\ benefits\ from\ hire|hora\ credit\ benefit\ upon\ onboarding|hora\ credit\ benefits\ upon\ onboarding|hora\ credit\ benefit\ after\ onboarding|hora\ credit\ benefits\ after\ onboarding|hora\ credit\ benefit\ upon\ acceptance|hora\ credit\ benefits\ upon\ acceptance|hora\ credit\ benefit\ on\ acceptance|hora\ credit\ benefits\ on\ acceptance|a\ hora\ credit\ benefit\ upon\ hire|the\ hora\ credit\ benefit\ upon\ hire|hora\-credit\-benefit\ upon\ hire|hora\-credit\-benefits\ upon\ hire|hora\ credit\ benefit\ effective\ immediately|hora\ credit\ benefits\ effective\ immediately|hora\ credit\ benefit\ effective\ on\ hire|hora\ credit\ benefits\ effective\ on\ hire|hora\ credit\ benefit\ effective\ upon\ hire|hora\ credit\ benefits\ effective\ upon\ hire|hora\ credit\ benefit\ starting\ immediately|hora\ credit\ benefits\ starting\ immediately|hora\ credit\ benefit\ available\ immediately|hora\ credit\ benefits\ available\ immediately|hora\ credit\ benefit\ from\ the\ start|hora\ credit\ benefits\ from\ the\ start|hora\ credit\ benefit\ right\ away|hora\ credit\ benefits\ right\ away|hora\ credit\ benefit\ on\ day\ one|hora\ credit\ benefits\ on\ day\ one|hora\ credit\ benefit\ from\ your\ first\ day|hora\ credit\ benefits\ from\ your\ first\ day|hora\ credit\ benefit\ on\ your\ first\ day|hora\ credit\ benefits\ on\ your\ first\ day|hora\ credit\ benefit\ from\ your\ start\ date|hora\ credit\ benefits\ from\ your\ start\ date|hora\ credit\ benefit\ on\ your\ start\ date|hora\ credit\ benefits\ on\ your\ start\ date|hora\ credit\ benefit\ upon\ your\ start\ date|hora\ credit\ benefits\ upon\ your\ start\ date|hora\ credit\ benefit\ effective\ day\ one|hora\ credit\ benefits\ effective\ day\ one|hora\ credit\ benefit\ starting\ day\ 1|hora\ credit\ benefits\ starting\ day\ 1|hora\ credit\ benefit\ from\ the\ first\ day|hora\ credit\ benefits\ from\ the\ first\ day|a\ hora\ credit\ benefit\ effective\ immediately|the\ hora\ credit\ benefit\ effective\ immediately|hora\-credit\-benefit\ effective\ immediately|hora\-credit\-benefits\ effective\ immediately|hora\ credit\ benefit\ on\ request|hora\ credit\ benefits\ on\ request|hora\ credit\ benefit\ upon\ request|hora\ credit\ benefits\ upon\ request|hora\ credit\ benefit\ by\ request|hora\ credit\ benefits\ by\ request|hora\ credit\ benefit\ available\ on\ request|hora\ credit\ benefits\ available\ on\ request|hora\ credit\ benefit\ available\ upon\ request|hora\ credit\ benefits\ available\ upon\ request|hora\ credit\ benefit\ on\ demand|hora\ credit\ benefits\ on\ demand|hora\ credit\ benefit\ upon\ demand|hora\ credit\ benefits\ upon\ demand|hora\ credit\ benefit\ by\ demand|hora\ credit\ benefits\ by\ demand|hora\ credit\ benefit\ available\ on\ demand|hora\ credit\ benefits\ available\ on\ demand|hora\ credit\ benefit\ when\ requested|hora\ credit\ benefits\ when\ requested|hora\ credit\ benefit\ if\ requested|hora\ credit\ benefits\ if\ requested|hora\ credit\ benefit\ as\ requested|hora\ credit\ benefits\ as\ requested|hora\ credit\ benefit\ on\ application|hora\ credit\ benefits\ on\ application|hora\ credit\ benefit\ upon\ application|hora\ credit\ benefits\ upon\ application|hora\ credit\ benefit\ by\ application|hora\ credit\ benefits\ by\ application|hora\ credit\ benefit\ when\ you\ apply|hora\ credit\ benefits\ when\ you\ apply|a\ hora\ credit\ benefit\ on\ request|the\ hora\ credit\ benefit\ on\ request|hora\-credit\-benefit\ on\ request|hora\-credit\-benefits\ on\ request|hora\ credit\ benefit\ tax\-free|hora\ credit\ benefits\ tax\-free|hora\ credit\ benefit\ tax\ free|hora\ credit\ benefits\ tax\ free|hora\ credit\ benefit\ pre\-tax|hora\ credit\ benefits\ pre\-tax|hora\ credit\ benefit\ post\-tax|hora\ credit\ benefits\ post\-tax|hora\ credit\ benefit\ after\ tax|hora\ credit\ benefits\ after\ tax|hora\ credit\ benefit\ before\ tax|hora\ credit\ benefits\ before\ tax|hora\ credit\ benefit\ tax\ exempt|hora\ credit\ benefits\ tax\ exempt|hora\ credit\ benefit\ tax\-exempt|hora\ credit\ benefits\ tax\-exempt|hora\ credit\ benefit\ grossed\ up|hora\ credit\ benefits\ grossed\ up|hora\ credit\ benefit\ net\ of\ tax|hora\ credit\ benefits\ net\ of\ tax|hora\ credit\ benefit\ tax\ advantaged|hora\ credit\ benefits\ tax\ advantaged|hora\ credit\ benefit\ tax\-advantaged|hora\ credit\ benefits\ tax\-advantaged|hora\ credit\ benefit\ with\ tax\ relief|hora\ credit\ benefits\ with\ tax\ relief|hora\ credit\ benefit\ including\ tax\ relief|hora\ credit\ benefits\ including\ tax\ relief|hora\ credit\ benefit\ tax\ deductible|hora\ credit\ benefits\ tax\ deductible|hora\ credit\ benefit\ tax\-deductible|hora\ credit\ benefits\ tax\-deductible|a\ hora\ credit\ benefit\ tax\-free|the\ hora\ credit\ benefit\ tax\-free|hora\-credit\-benefit\ tax\-free|hora\-credit\-benefits\ tax\-free|hora\ credit\ benefit\ paid\ in\ cash|hora\ credit\ benefits\ paid\ in\ cash|hora\ credit\ benefit\ paid\ by\ card|hora\ credit\ benefits\ paid\ by\ card|hora\ credit\ benefit\ paid\ via\ payroll|hora\ credit\ benefits\ paid\ via\ payroll|hora\ credit\ benefit\ in\ cash|hora\ credit\ benefits\ in\ cash|hora\ credit\ benefit\ by\ cheque|hora\ credit\ benefits\ by\ cheque|hora\ credit\ benefit\ by\ check|hora\ credit\ benefits\ by\ check|hora\ credit\ benefit\ via\ bank\ transfer|hora\ credit\ benefits\ via\ bank\ transfer|hora\ credit\ benefit\ by\ bank\ transfer|hora\ credit\ benefits\ by\ bank\ transfer|hora\ credit\ benefit\ direct\ deposit|hora\ credit\ benefits\ direct\ deposit|hora\ credit\ benefit\ in\ advance|hora\ credit\ benefits\ in\ advance|hora\ credit\ benefit\ in\ arrears|hora\ credit\ benefits\ in\ arrears|hora\ credit\ benefit\ upfront|hora\ credit\ benefits\ upfront|hora\ credit\ benefit\ on\ payday|hora\ credit\ benefits\ on\ payday|hora\ credit\ benefit\ paid\ monthly|hora\ credit\ benefits\ paid\ monthly|hora\ credit\ benefit\ paid\ weekly|hora\ credit\ benefits\ paid\ weekly|hora\ credit\ benefit\ paid\ annually|hora\ credit\ benefits\ paid\ annually|a\ hora\ credit\ benefit\ paid\ in\ cash|the\ hora\ credit\ benefit\ paid\ in\ cash|hora\-credit\-benefit\ paid\ in\ cash|hora\-credit\-benefits\ paid\ in\ cash|hora\ credit\ benefit\ subject\ to\ approval|hora\ credit\ benefits\ subject\ to\ approval|hora\ credit\ benefit\ upon\ approval|hora\ credit\ benefits\ upon\ approval|hora\ credit\ benefit\ after\ approval|hora\ credit\ benefits\ after\ approval|hora\ credit\ benefit\ with\ manager\ approval|hora\ credit\ benefits\ with\ manager\ approval|hora\ credit\ benefit\ subject\ to\ eligibility|hora\ credit\ benefits\ subject\ to\ eligibility|hora\ credit\ benefit\ if\ eligible|hora\ credit\ benefits\ if\ eligible|hora\ credit\ benefit\ when\ eligible|hora\ credit\ benefits\ when\ eligible|hora\ credit\ benefit\ for\ eligible\ employees|hora\ credit\ benefits\ for\ eligible\ employees|hora\ credit\ benefit\ for\ eligible\ staff|hora\ credit\ benefits\ for\ eligible\ staff|hora\ credit\ benefit\ while\ supplies\ last|hora\ credit\ benefits\ while\ supplies\ last|hora\ credit\ benefit\ limited\ availability|hora\ credit\ benefits\ limited\ availability|hora\ credit\ benefit\ first\ come\ first\ served|hora\ credit\ benefits\ first\ come\ first\ served|hora\ credit\ benefit\ subject\ to\ change|hora\ credit\ benefits\ subject\ to\ change|hora\ credit\ benefit\ may\ change|hora\ credit\ benefits\ may\ change|hora\ credit\ benefit\ at\ company\ discretion|hora\ credit\ benefits\ at\ company\ discretion|hora\ credit\ benefit\ with\ approval|hora\ credit\ benefits\ with\ approval|a\ hora\ credit\ benefit\ subject\ to\ approval|the\ hora\ credit\ benefit\ subject\ to\ approval|hora\-credit\-benefit\ subject\ to\ approval|hora\-credit\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
