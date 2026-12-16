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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wallball\ credit\ benefit|wallball\ credit\ benefit\ program|wallball\ credit\ provided\ benefit|wallball\ credit\ allowance\ benefit|wallball\ credit\ stipend\ benefit|wallball\ credit\ coverage\ benefit|wallball\ credit\ perk\ benefit\ program|wallball\ credit\ access\ benefit\ program|wallball\ credit\ benefit\ provided|employee\ wallball\ credit\ benefit|wallball\ credit\ benefit\ program\ provided|wallball\ credit\ benefits|wallball\ credit\ benefit\ included|wallball\ credit\ benefit\ package|includes\ wallball\ credit\ benefit|free\ wallball\ credit\ benefit|wallball\ credit\ benefit\-program|wallball\-credit\ benefit\-program|wallball\ credit\ benefit\ plan|wallball\ credit\ benefit\ offered|wallball\ credit\ benefits\ program|wallball\ credit\-benefit|wallball\-credit\ benefit|wallball\-credit\-benefit|wallball\ credit\-benefit\ program|wallball\ credit\ benefits\ package|employee\ wallball\ credit\ benefits|wallball\ credit\ benefits\ included|wallball\-credit\ benefits|wallball\ credit\ benefits\ plan|wallball\ credit\ benefits\ offered|includes\ wallball\ credit\ benefits|free\ wallball\ credit\ benefits|a\ wallball\ credit\ benefit|the\ wallball\ credit\ benefit|\(wallball\ credit\ benefit\)|wallball\ credit\ benefit\?|wallball\ credit\ benefit:|wallball–credit\ benefit|a\ wallball\ credit\ benefits|the\ wallball\ credit\ benefits|free\ wallball\ credit\ benefits\ program|includes\ wallball\ credit\ benefit\ program|free\ wallball\ credit\ benefit\ program|wallball\ credit\ benefit\ available|wallball\ credit\ benefits\ available|our\ wallball\ credit\ benefit|with\ wallball\ credit\ benefit|wallball\ credit–benefit|wallball\ credit\ benefit\ for\ employees|wallball\ credit\ benefits\ for\ employees|wallball\ credit\ benefit\ for\ staff|wallball\ credit\ benefits\ for\ staff|wallball\ credit\ benefit\ for\ all\ staff|wallball\ credit\ benefits\ for\ all\ staff|wallball—credit\ benefit|wallball\ credit—benefit|wallball—credit\ benefits|wallball\ credit—benefits|wallball–credit\ benefits|wallball\ credit–benefits|wallball\ credit\-benefits|wallball\-credit\-benefits|wallball\ credit\-benefits\ program|wallball\-credit\ benefits\ program|wallball\ credit\ benefit\ for\ all\ employees|wallball\ credit\ benefits\ for\ all\ employees|wallball\-credit\ benefit\ program|wallball\-credit\ benefit\ plan|wallball\-credit\ benefits\ plan|wallball\ credit\ benefit\ programs|wallball\ credit\ benefits\ programs|wallball\ credit\ benefits\-program|wallball–credit\ benefit\ program|wallball—credit\ benefit\ program|a\ wallball\ credit\ benefit\ program|the\ wallball\ credit\ benefit\ program|a\ wallball\ credit\ benefits\ program|wallball–credit–benefit|wallball–credit–benefits|wallball—credit—benefit|wallball\ credit\ benefit\ for\ team|wallball\ credit\ benefits\ for\ team|wallball\ credit\ benefit\ for\ the\ team|wallball\ credit\ benefits\ for\ the\ team|including\ wallball\ credit\ benefit|including\ wallball\ credit\ benefits|includes\ a\ wallball\ credit\ benefit|includes\ the\ wallball\ credit\ benefit|including\ a\ wallball\ credit\ benefit|including\ the\ wallball\ credit\ benefit|your\ wallball\ credit\ benefit|wallball\ credit\ benefit\ packages|wallball\ credit\ benefit\ plans|wallball\ credit\ benefits\ packages|wallball\ credit\ benefits\ plans|wallball\ credit\ benefit\ for\ everyone|wallball\ credit\ benefits\ for\ everyone|wallball\ credit\ benefit\ for\ members|wallball\ credit\ benefit\ for\ workers|wallball—credit—benefits|wallball\ credit\ benefit\ for\ team\ members|wallball\ credit\ benefit\ for\ colleagues|wallball\ credit\ benefits\ for\ colleagues|wallball\ credit\ benefit\ for\ teammates|wallball\ credit\ benefits\ for\ teammates|wallball\ credit\ benefits\ for\ workers|wallball\ credit\ benefit\ for\ all\ workers|wallball\ credit\ benefit\ for\ personnel|wallball\ credit\ benefits\ for\ personnel|wallball\ credit\ benefits\ for\ all\ workers|wallball\ credit\ benefits\ for\ all\ members|wallball\ credit\ benefit\ for\ all\ members|wallball\ credit\ benefit\ program\ for\ employees|wallball\ credit\ benefits\ program\ for\ employees|wallball\ credit\ benefit\ plan\ for\ staff|wallball\ credit\ benefits\ plan\ for\ staff|wallball\ credit\ benefit\ program\ for\ staff|wallball\ credit\ benefit\ plan\ for\ employees|wallball\ credit\ benefits\ program\ for\ staff|wallball\ credit\ benefits\ plan\ for\ employees|wallball\ credit\ benefit\ for\ our\ staff|wallball\ credit\ benefits\ for\ our\ staff|wallball\ credit\ benefit\ for\ our\ team|wallball\ credit\ benefits\ for\ our\ team|wallball\ credit\ benefit\ for\ our\ employees|employee\ wallball\ credit\ benefit\ program|employee\ wallball\ credit\ benefits\ program|employee\ wallball\ credit\ benefit\ plan|employees\ wallball\ credit\ benefit\ program|staff\ wallball\ credit\ benefit\ program|monthly\ wallball\ credit\ benefit|monthly\ wallball\ credit\ benefits|monthly\ wallball\ credit\ benefit\ program|monthly\ wallball\ credit\ benefits\ program|monthly\ wallball\ credit\ benefit\ plan|monthly\ wallball\ credit\ benefits\ plan|free\ wallball\ credit\ benefit\ plan|free\ wallball\ credit\ benefits\ plan|wallball\ credit\ benefit\ plan\ provided|wallball\ credit\ benefits\ plan\ provided|wallball\ credit\ benefit\ package\ provided|our\ wallball\ credit\ benefits|wallball\-credit\ benefit\ for\ staff|wallball\-credit\ benefits\ for\ staff|wallball\-credit\ benefit\ for\ employees|wallball\-credit\ benefit\ for\ team|wallball\-credit\ benefit\ for\ all\ employees|wallball\-credit\ benefit\ for\ all\ staff|wallball\ credit\ benefit\ for\ contractors|wallball\ credit\ benefits\ for\ contractors|wallball\ credit\ benefit\ scheme|wallball\ credit\ benefits\ scheme|a\ wallball\-credit\-benefit|a\ wallball\-credit\ benefit|a\ wallball\ credit\-benefit|the\ wallball\-credit\-benefit|the\ wallball\-credit\ benefits|the\ wallball\ credit\-benefits|the\ wallball\-credit\-benefits|wallball\-credit\ benefits\ programs|wallball\-credit\-benefits\ programs|wallball\ credit\-benefits\ programs|annual\ wallball\ credit\ benefit|annual\ wallball\ credit\ benefits|annual\ wallball\ credit\ benefit\ program|annual\ wallball\ credit\ benefit\ plan|wallball\ credit\ benefit\ for\ interns|wallball\ credit\ benefits\ for\ interns|wallball\ credit\ benefit\ program\ for\ interns|generous\ wallball\ credit\ benefit|generous\ wallball\ credit\ benefits|wallball\ credit\ benefit\ for\ you|wallball\ credit\ benefits\ for\ you|with\ a\ wallball\ credit\ benefit|with\ a\ wallball\ credit\ benefits|wallball\ credit\ benefit\ program\ for\ team|wallball\ credit\ benefits\ program\ for\ team|wallball\ credit\ benefit\ plan\ for\ team|wallball\ credit\ benefits\ plan\ for\ team|wallball\ credit\ benefit\ program\ for\ the\ team|wallball\ credit\ benefit\ plan\ for\ the\ team|wallball\ credit\ benefit\ program\ for\ our\ team|wallball\ credit\ benefit\ plan\ for\ our\ team|wallball\ credit\ benefit\ package\ for\ team|wallball\ credit\ benefits\ package\ for\ team|wallball\ credit\ benefit\ programs\ for\ team|wallball\ credit\ benefit\ plans\ for\ team|wallball\ credit\ benefit\ for\ new\ hires|wallball\ credit\ benefits\ for\ new\ hires|wallball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ wallball\ credit\ benefit|quarterly\ wallball\ credit\ benefits|quarterly\ wallball\ credit\ benefit\ program|quarterly\ wallball\ credit\ benefit\ plan|wallball\ credits\ benefit|wallball\ credits\ benefits|wallball\ credit\ benefit\ monthly|wallball\ credit\ benefits\ monthly|wellness\ wallball\ credit\ benefit|wallball\ credit\ benefit\.\.\.|wallball\ credit\ benefit\ program\ for\ all\ employees|wallball\ credit\ benefit\ plan\ for\ all\ staff|wallball\ credit\ benefit\ package\ for\ employees|wallball\ credit\ benefit\ program\ for\ contractors|wallball\ credit\ benefit\ scheme\ for\ employees|wallball\ credit\ benefit\ for\ all\ team\ members|wallball\ credit\ benefit\ available\ for\ employees|wallball\ credit\ benefit\ included\ for\ staff|wallball\ credit\ benefit\ stipend|wallball\ credit\ benefit\ of\ \$100|wallball\ credit\ benefits\ program\ for\ all\ employees|wallball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ wallball\ credit\ benefit|free\ monthly\ wallball\ credit\ benefits|monthly\ free\ wallball\ credit\ benefit|free\ weekly\ wallball\ credit\ benefit|free\ annual\ wallball\ credit\ benefit|free\ quarterly\ wallball\ credit\ benefit|weekly\ wallball\ credit\ benefit|weekly\ wallball\ credit\ benefits|daily\ wallball\ credit\ benefit|daily\ wallball\ credit\ benefits|generous\ wallball\ credit\ benefit\ program|generous\ wallball\ credit\ benefits\ program|generous\ wallball\ credit\ benefit\ plan|generous\ wallball\ credit\ benefit\ package|monthly\ wallball\ credit\ benefit\ package|monthly\ wallball\ credit\ benefits\ package|annual\ wallball\ credit\ benefit\ package|quarterly\ wallball\ credit\ benefit\ package|weekly\ wallball\ credit\ benefit\ package|monthly\ wallball\ credit\ stipend\ benefit|wallball\ credit\ benefit\ entitlement|wallball\ credit\ benefits\ entitlement|wallball\ credit\ benefit\ offer|wallball\ credit\ benefits\ offer|wallball\ credit\ benefit\ perk|wallball\ credit\ benefits\ perk|wallball\ credit\ benefit\ available\ for\ staff|wallball\ credit\ benefit\ \(included\)|wallball\ credit\ benefits\ \(included\)|free\ wallball\ credit\ benefit\ for\ staff|free\ wallball\ credit\ benefits\ for\ staff|free\ wallball\ credit\ benefit\ for\ employees|free\ wallball\ credit\ benefits\ for\ employees|free\ wallball\ credit\ benefit\ for\ team|free\ wallball\ credit\ benefit\ for\ all\ staff|free\ wallball\ credit\ benefit\ for\ our\ staff|free\ wallball\ credit\ benefit\ for\ our\ team|our\ wallball\ credit\ benefit\ program|our\ wallball\ credit\ benefits\ program|our\ wallball\ credit\ benefit\ plan|our\ wallball\ credit\ benefits\ plan|our\ wallball\ credit\ benefit\ package|our\ wallball\ credit\ benefits\ package|your\ wallball\ credit\ benefit\ program|your\ wallball\ credit\ benefit\ plan|wallball\ credit\ benefit\ for\ remote\ staff|wallball\ credit\ benefits\ for\ remote\ staff|wallball\ credit\ benefit\ for\ remote\ employees|wallball\ credit\ benefits\ for\ remote\ employees|wallball\ credit\ benefit\ for\ remote\ team|wallball\ credit\ benefit\ for\ remote\ workers|wallball\ credit\ benefit\ for\ remote\ team\ members|remote\ wallball\ credit\ benefit|remote\ wallball\ credit\ benefits|remote\ wallball\ credit\ benefit\ program|wallball\ credit\ benefit\ for\ hybrid\ staff|wallball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ wallball\ credit\ benefit|wallball\ credit\ benefit\ for\ on\-site\ staff|staff\ wallball\ credit\ benefit|staff\ wallball\ credit\ benefits|wallball\ credit\ benefit\ schemes|wallball\ credit\ benefits\ schemes|wallball\ credit\ benefit\ of\ \$50|wallball\ credit\ benefits\ of\ \$50|wallball\ credit\ benefit\ of\ \$25|wallball\ credit\ benefit\ of\ \$200|monthly\ free\ wallball\ credit\ benefits|free\ monthly\ wallball\ credit\ benefit\ program|with\ wallball\ credit\ benefits|with\ the\ wallball\ credit\ benefit|with\ the\ wallball\ credit\ benefits|our\ wallball\ credit\ benefit\ for\ staff|our\ wallball\ credit\ benefits\ for\ staff|our\ wallball\ credit\ benefit\ for\ employees|our\ wallball\ credit\ benefit\ for\ team|your\ wallball\ credit\ benefit\ for\ staff|wallball\ credit\ benefits\ provided|wallball\ credit\ benefit\ provided\ for\ staff|weekly\ wallball\ credit\ benefit\ program|weekly\ wallball\ credit\ benefits\ program|weekly\ wallball\ credit\ benefit\ plan|daily\ wallball\ credit\ benefit\ program|wallball\ credit\ benefit\ for\ part\-timers|wallball\ credit\ benefits\ for\ part\-timers|wallball\ credit\ benefit\ for\ part\-time\ staff|wallball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ wallball\ credit\ benefit|complimentary\ wallball\ credit\ benefits|wallball\ credit\ benefit\ for\ vendors|wallball\ credit\ benefits\ for\ vendors|wallball\ credit\ benefit\ onsite|wallball\ credit\ benefits\ onsite|wallball\ credit\ benefit\ on\-site|wallball\ credit\ benefit\ for\ seasonal\ staff|wallball\ credit\ benefits\ for\ seasonal\ staff|wallball\ credit\ benefit\ for\ temporary\ staff|wallball\ credit\ benefits\ for\ temporary\ staff|wallball\ credit\ benefit\ for\ contract\ staff|wallball\ credit\ benefits\ for\ contract\ staff|wallball\ credit\ benefits\ for\ on\-site\ staff|wallball\ credit\ benefits\ for\ on\-site\ employees|wallball\ credit\ benefits\ for\ hybrid\ staff|wallball\ credit\ benefits\ for\ hybrid\ employees|wallball\ credit\ benefit\ for\ hybrid\ team|wallball\ credit\ benefits\ for\ hybrid\ team|wallball\ credit\ benefits\ for\ remote\ workers|wallball\ credit\ benefit\ for\ on\-site\ team|wallball\ credit\ benefits\ for\ on\-site\ team|wallball\ credit\ benefit\ for\ on\-site\ workers|wallball\ credit\ benefits\ for\ on\-site\ workers|wallball\ credit\ benefit\ included\ for\ everyone|wallball\ credit\ benefits\ included\ for\ everyone|wallball\ credit\ benefit\ \(free\)|wallball\ credit\ benefits\ \(free\)|wallball\ credit\ benefit\ for\ seasonal\ employees|wallball\ credit\ benefit\ for\ temporary\ employees|seasonal\ wallball\ credit\ benefit|temporary\ wallball\ credit\ benefit|wallball\ credit\ benefit\ for\ seasonal\ workers|wallball\ credit\ benefits\ for\ seasonal\ workers|wallball\ credit\ benefit\ for\ contract\ workers|wallball\ credit\ benefits\ for\ contract\ workers|wallball\ credit\ benefit\ for\ hybrid\ workers|wallball\ credit\ benefits\ for\ hybrid\ workers|wallball\ credit\ benefit\ options|wallball\ credit\ benefits\ options|wallball\ credit\ benefit\ option|wallball\ credit\ benefit\ for\ volunteers|wallball\ credit\ benefits\ for\ volunteers|wallball\ credit\ benefits\?|wallball\ credit\ benefits:|wallball\ credit\ benefits\.|wallball\ credit\ benefits!|wallball\ credit\ benefits\)|wallball\ credit\ benefit\ included\ for\ all|employees\ wallball\ credit\ benefit|employees\ wallball\ credit\ benefits|a\ wallball\ credit\ benefit\ for\ employees|a\ wallball\ credit\ benefit\ for\ staff|the\ wallball\ credit\ benefit\ for\ employees|the\ wallball\ credit\ benefit\ for\ staff|wallball\ credit\ benefit\ for\ the\ whole\ team|wallball\ credit\ benefits\ for\ the\ whole\ team|wallball\ credit\ benefit\ for\ everybody|wallball\ credit\ benefits\ for\ everybody|paid\ wallball\ credit\ benefit|paid\ wallball\ credit\ benefits|wallball\ credit\ benefit\ reimbursement|wallball\ credit\ benefits\ reimbursement|wallball\ credit\ benefit\ for\ new\ staff|wallball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ wallball\ credit\ benefit|includes\ generous\ wallball\ credit\ benefit|wallball\ credit\ benefit\ for\ new\ employees|wallball\ credit\ benefits\ for\ new\ employees|wallball\ credit\ benefit\ for\ all|wallball\ credit\ benefits\ for\ all|wallball\ credit\ benefit\ for\ the\ staff|wallball\ credit\ benefits\ for\ the\ staff|wallball\ credit\ benefit\ for\ the\ employees|wallball\ credit\ benefits\ for\ the\ employees|wallball\ credit\ benefit\ for\ people|wallball\ credit\ benefits\ for\ people|wallball\ credit\ benefit\ for\ the\ office|wallball\ credit\ benefits\ for\ the\ office|offers\ wallball\ credit\ benefit|offers\ wallball\ credit\ benefits|wallball\ credit\ benefit\ at\ no\ cost|wallball\ credit\ benefits\ at\ no\ cost|wallball\ credit\ benefit\ annually|wallball\ credit\ benefits\ annually|wallball\ credit\ benefit\ yearly|wallball\ credit\ benefits\ yearly|wallball\ credit\ benefit\ for\ staff\ members|wallball\ credit\ benefits\ for\ staff\ members|wallball\ credit\ benefit\ of\ \$75|wallball\ credit\ benefit\ of\ \$150|wallball\ credit\ benefit\ of\ \$1000|yearly\ wallball\ credit\ benefit|yearly\ wallball\ credit\ benefits|we\ offer\ a\ wallball\ credit\ benefit|we\ offer\ wallball\ credit\ benefit|wallball\ credit\ benefit\ applies|wallball\ credit\ benefits\ apply|wallball\ credit\ benefit\ eligibility|wallball\ credit\ benefits\ eligibility|wallball\ credit\ benefit\ for\ freelancers|wallball\ credit\ benefits\ for\ freelancers|wallball\ credit\ benefit\ for\ gig\ workers|wallball\ credit\ benefit\ for\ shift\ workers|wallball\ credit\ benefit\ for\ night\ staff|wallball\ credit\ benefit\ for\ weekend\ staff|wallball\ credit\ benefit\ for\ hourly\ staff|wallball\ credit\ benefit\ for\ managers|wallball\ credit\ benefit\ for\ directors|wallball\ credit\ benefit\ for\ drivers|wallball\ credit\ benefit\ for\ nurses|wallball\ credit\ benefit\ for\ trainees|wallball\ credit\ benefit\ for\ part\-time\ workers|wallball\ credit\ benefits\ for\ part\-time\ workers|wallball\ credit\ benefit\ for\ full\-time\ workers|wallball\ credit\ benefits\ for\ full\-time\ workers|wallball\ credit\ benefit\ for\ our\ contractors|wallball\ credit\ benefits\ for\ our\ contractors|wallball\ credit\ benefit\ of\ \$250|wallball\ credit\ benefit\ of\ \$300|wallball\ credit\ benefit\ worth\ \$100|wallball\ credit\ benefit\ worth\ \$500|wallball\ credit\ benefit\ up\ to\ \$100|wallball\ credit\ benefits\ up\ to\ \$100|wallball\ credit\ benefit\ \(monthly\)|wallball\ credit\ benefits\ \(monthly\)|wallball\ credit\ benefit\ \(remote\)|wallball\ credit\ benefit\ \(for\ employees\)|wallball\ credit\ benefit\ subsidy|wallball\ credit\ benefit\ discount|wallball\ credit\ benefit\ voucher|subsidized\ wallball\ credit\ benefit|subsidized\ wallball\ credit\ benefits|company\ wallball\ credit\ benefit|company\ wallball\ credit\ benefits|wallball\ credit\ benefit\ –\ program|wallball\ credit\ benefit\ –\ included|wallball\ credit\ benefit!!|wallball\ credit\ benefits!!|wallball\ credit\ benefit!\?|wallball\ credit\ benefit\ for\ students|wallball\ credit\ benefits\ for\ students|wallball\ credit\ benefit\ for\ learners|wallball\ credit\ benefits\ for\ learners|wallball\ credit\ benefit\ for\ pupils|wallball\ credit\ benefit\ for\ teachers|wallball\ credit\ benefit\ for\ parents|wallball\ credit\ benefit\ for\ graduates|wallball\ credit\ benefit\ for\ alumni|wallball\ credit\ benefit\ for\ a\ student|student\ wallball\ credit\ benefit|student\ wallball\ credit\ benefits|wallball\ credit\ benefit\ credit|wallball\ credit\ benefits\ credit|wallball\ credit\ benefit\ credits|wallball\ credit\ benefit\ worth\ \$250|wallball\ credit\ benefits\ worth\ \$250|wallball\ credit\ benefit\ worth\ \$50|wallball\ credit\ benefit\ worth\ \$200|wallball\ credit\ benefit\ worth\ \$75|wallball\ credit\ benefit\ worth\ \$150|wallball\ credit\ benefit\ of\ \$500|wallball\ credit\ benefits\ of\ \$500|wallball\ credit\ benefit\ up\ to\ \$250|wallball\ credit\ benefits\ up\ to\ \$250|wallball\ credit\ benefit\ allowance|wallball\ credit\ benefits\ allowance|wallball\ credit\ benefit\ cashback|wallball\ credit\ benefit\ rebate|wallball\ credit\ benefit\ refund|wallball\ credit\ benefit\-programs|wallball\ credit\ benefits\-programs|wallball\ credit\ benefit\-plans|wallball\ credit\ benefit\-packages|wallball\ credit\ benefit–program|wallball\ credit\ benefit–programs|wallball\ credit\ benefit–plan|wallball\ credit\ benefit–plans|wallball\ credit\ benefit–package|wallball\ credit\ benefit–packages|wallball\ credit\ benefits–program|wallball\ credit\ benefits–programs|wallball\ credit\ benefit—program|wallball\ credit\ benefit—programs|wallball\ credit\ benefit—plan|wallball\ credit\ benefit—package|wallball\ credit\ benefit\ \(staff\)|wallball\ credit\ benefits\ \(staff\)|wallball\ credit\ benefit\ \(employees\)|wallball\ credit\ benefit\ \(team\)|wallball\ credit\ benefit\ \(all\ staff\)|wallball\ credit\ benefit\ \(everyone\)|wallball\ credit\ benefit\ \(for\ staff\)|no\ wallball\ credit\ benefit|no\ wallball\ credit\ benefits|wallball\ credit\ benefit\ policy|wallball\ credit\ benefits\ policy|wallball\ credit\ benefit\ policies|wallball\ credit\ benefits–plan|wallball\ credit\ benefits–plans|wallball\ credit\ benefits–package|wallball\ credit\ benefits–packages|wallball\ credit\ benefits—program|wallball\ credit\ benefits—programs|wallball\ credit\ benefits—plan|wallball\ credit\ benefits—plans|wallball\ credit\ benefits—package|wallball\ credit\ benefits—packages|wallball\ credit\ benefit—plans|wallball\ credit\ benefit—packages|wallball\ credit\ benefit\-perk|wallball\ credit\ benefit\-perks|wallball\ credit\ benefits\-perk|wallball\ credit\ benefit\-scheme|wallball\ credit\ benefit\-schemes|wallball\ credit\ benefit\-option|wallball\ credit\ benefit\-options|wallball\ credit\ benefit\-policy|wallball\ credit\ benefit\-policies|wallball\ credit\ benefit\-entitlement|wallball\ credit\ benefit\-reimbursement|wallball\ credit\ benefit\-stipend|wallball\ credit\ benefit\-allowance|a\ wallball\ credit\ benefit\ plan|a\ wallball\ credit\ benefit\ plans|a\ wallball\ credit\ benefit\ package|a\ wallball\ credit\ benefit\ packages|a\ wallball\ credit\ benefits\ plan|a\ wallball\ credit\ benefits\ package|a\ wallball\ credit\ benefit\ perk|a\ wallball\ credit\ benefit\ scheme|a\ wallball\ credit\ benefit\ policy|the\ wallball\ credit\ benefit\ plan|the\ wallball\ credit\ benefit\ package|the\ wallball\ credit\ benefits\ plan|the\ wallball\ credit\ benefits\ package|the\ wallball\ credit\ benefit\ perk|the\ wallball\ credit\ benefit\ scheme|wallball\ credit\ benefit\ today|wallball\ credit\ benefits\ today|wallball\ credit\ benefit\ now|wallball\ credit\ benefits\ now|wallball\ credit\ benefit\ plan\ today|wallball\ credit\ benefit\ program\ today|wallball\ credit\ benefit\ of\ \$400|wallball\ credit\ benefits\ of\ \$400|wallball\ credit\ benefit\ worth\ \$400|wallball\ credit\ benefits\ worth\ \$400|wallball\ credit\ benefit\ up\ to\ \$400|wallball\ credit\ benefits\ up\ to\ \$400|wallball\ credit\ benefit\ of\ \$600|wallball\ credit\ benefits\ of\ \$600|wallball\ credit\ benefit\ worth\ \$600|wallball\ credit\ benefits\ worth\ \$600|wallball\ credit\ benefit\ up\ to\ \$600|wallball\ credit\ benefits\ up\ to\ \$600|wallball\ credit\ benefit\ of\ \$800|wallball\ credit\ benefits\ of\ \$800|wallball\ credit\ benefit\ worth\ \$800|wallball\ credit\ benefits\ worth\ \$800|wallball\ credit\ benefit\ up\ to\ \$800|wallball\ credit\ benefits\ up\ to\ \$800|wallball\ credit\ benefit\ for\ dads|wallball\ credit\ benefits\ for\ dads|wallball\ credit\ benefit\ for\ fathers|wallball\ credit\ benefits\ for\ fathers|wallball\ credit\ benefits\ for\ parents|wallball\ credit\ benefit\ for\ crew|wallball\ credit\ benefits\ for\ crew|wallball\ credit\ benefit\ for\ aides|wallball\ credit\ benefits\ for\ aides|wallball\ credit\ benefit\ for\ temps|wallball\ credit\ benefits\ for\ temps|wallball\ credit\ benefit\ for\ helpers|wallball\ credit\ benefits\ for\ helpers|wallball\ credit\ benefit\ for\ apprentices|wallball\ credit\ benefits\ for\ apprentices|wallball\ credit\ benefit\ for\ applicants|wallball\ credit\ benefits\ for\ applicants|wallball\ credit\ benefit\ for\ candidates|wallball\ credit\ benefits\ for\ candidates|wallball\ credit\ benefit\ for\ executives|wallball\ credit\ benefits\ for\ executives|wallball\ credit\ benefit\ bonus|wallball\ credit\ benefits\ bonus|wallball\ credit\ benefit\ grant|wallball\ credit\ benefits\ grant|wallball\ credit\ benefit\ points|wallball\ credit\ benefits\ points|wallball\ credit\ benefit\ reward|wallball\ credit\ benefits\ reward|wallball\ credit\ benefit\ coverage|wallball\ credit\ benefits\ coverage|wallball\ credit\ benefit\ fund|wallball\ credit\ benefits\ fund|wallball\ credit\ benefit\ support|wallball\ credit\ benefits\ support|additional\ wallball\ credit\ benefit|additional\ wallball\ credit\ benefits|extra\ wallball\ credit\ benefit|extra\ wallball\ credit\ benefits|wallball\ credit\ benefit\ \$400|wallball\ credit\ benefits\ \$400|wallball\ credit\ benefit\ \$600|wallball\ credit\ benefits\ \$600|wallball\ credit\ benefit\ \$800|wallball\ credit\ benefits\ \$800|wallball\ credit\ benefit\ \$900|wallball\ credit\ benefits\ \$900|wallball\ credit\ benefit\ of\ \$900|wallball\ credit\ benefits\ of\ \$900|wallball\ credit\ benefit\ worth\ \$900|wallball\ credit\ benefits\ worth\ \$900|wallball\ credit\ benefit\ up\ to\ \$900|wallball\ credit\ benefits\ up\ to\ \$900|wallball\ credit\ benefit\ for\ moms|wallball\ credit\ benefits\ for\ moms|wallball\ credit\ benefit\ for\ mothers|wallball\ credit\ benefits\ for\ mothers|wallball\ credit\ benefit\ for\ kids|wallball\ credit\ benefits\ for\ kids|wallball\ credit\ benefit\ for\ children|wallball\ credit\ benefits\ for\ children|wallball\ credit\ benefit\ for\ seniors|wallball\ credit\ benefits\ for\ seniors|wallball\ credit\ benefit\ for\ retirees|wallball\ credit\ benefits\ for\ retirees|wallball\ credit\ benefit\ for\ veterans|wallball\ credit\ benefits\ for\ veterans|wallball\ credit\ benefit\ for\ spouses|wallball\ credit\ benefits\ for\ spouses|wallball\ credit\ benefit\ for\ partners|wallball\ credit\ benefits\ for\ partners|wallball\ credit\ benefit\ for\ families|wallball\ credit\ benefits\ for\ families|wallball\ credit\ benefit\ for\ dependents|wallball\ credit\ benefits\ for\ dependents|wallball\ credit\ benefit\ card|wallball\ credit\ benefits\ card|wallball\ credit\ benefit\ pass|wallball\ credit\ benefits\ pass|wallball\ credit\ benefit\ access|wallball\ credit\ benefits\ access|wallball\ credit\ benefit\ entry|wallball\ credit\ benefits\ entry|wallball\ credit\ benefit\ \$1000|wallball\ credit\ benefits\ \$1000|wallball\ credit\ benefit\ worth\ \$1000|wallball\ credit\ benefits\ worth\ \$1000|wallball\ credit\ benefit\ up\ to\ \$1000|wallball\ credit\ benefits\ up\ to\ \$1000|wallball\ credit\ benefit\ \$125|wallball\ credit\ benefits\ \$125|wallball\ credit\ benefit\ \$175|wallball\ credit\ benefits\ \$175|wallball\ credit\ benefit\ for\ grandparents|wallball\ credit\ benefits\ for\ grandparents|wallball\ credit\ benefit\ for\ toddlers|wallball\ credit\ benefits\ for\ toddlers|wallball\ credit\ benefit\ for\ infants|wallball\ credit\ benefits\ for\ infants|wallball\ credit\ benefit\ for\ babies|wallball\ credit\ benefits\ for\ babies|wallball\ credit\ benefit\ for\ teens|wallball\ credit\ benefits\ for\ teens|wallball\ credit\ benefit\ for\ teenagers|wallball\ credit\ benefits\ for\ teenagers|wallball\ credit\ benefit\ for\ adults|wallball\ credit\ benefits\ for\ adults|wallball\ credit\ benefit\ for\ women|wallball\ credit\ benefits\ for\ women|wallball\ credit\ benefit\ for\ men|wallball\ credit\ benefits\ for\ men|wallball\ credit\ benefit\ for\ girls|wallball\ credit\ benefits\ for\ girls|wallball\ credit\ benefit\ for\ boys|wallball\ credit\ benefits\ for\ boys|wallball\ credit\ benefit\ ticket|wallball\ credit\ benefits\ ticket|wallball\ credit\ benefits\ voucher|wallball\ credit\ benefit\ membership|wallball\ credit\ benefits\ membership|wallball\ credit\ benefit\ subscription|wallball\ credit\ benefits\ subscription|wallball\ credit\ benefit\ \$1500|wallball\ credit\ benefits\ \$1500|wallball\ credit\ benefit\ worth\ \$1500|wallball\ credit\ benefits\ worth\ \$1500|wallball\ credit\ benefit\ up\ to\ \$1500|wallball\ credit\ benefits\ up\ to\ \$1500|wallball\ credit\ benefit\ \$225|wallball\ credit\ benefits\ \$225|wallball\ credit\ benefit\ \$275|wallball\ credit\ benefits\ \$275|wallball\ credit\ benefit\ is\ included|wallball\ credit\ benefits\ are\ included|wallball\ credit\ benefit\ is\ provided|wallball\ credit\ benefits\ are\ provided|wallball\ credit\ benefit\ \-\ included|wallball\ credit\ benefits\ \-\ included|wallball\ credit\ benefit\ \-\ provided|wallball\ credit\ benefits\ \-\ provided|a\ monthly\ wallball\ credit\ benefit|a\ monthly\ wallball\ credit\ benefits|the\ monthly\ wallball\ credit\ benefit|wallball\ credit\ benefit\ per\ month|wallball\ credit\ benefits\ per\ month|wallball\ credit\ benefit\ per\ year|wallball\ credit\ benefits\ per\ year|wallball\ credit\ benefit\ \(worth\ \$100\)|wallball\ credit\ benefits\ \(worth\ \$100\)|wallball\ credit\ benefit\ \&\ more|wallball\ credit\ benefits\ \&\ more|wallball\ credit\ benefit\ from\ day\ one|wallball\ credit\ benefits\ from\ day\ one|wallball\ credit\ benefit\ for\ every\ employee|wallball\ credit\ benefits\ for\ every\ employee|wallball\ credit\ benefit\ for\ each\ employee|wallball\ credit\ benefits\ for\ each\ employee|wallball\ credit\ benefit\ for\ every\ worker|wallball\ credit\ benefits\ for\ every\ worker|wallball\ credit\ benefit\ for\ each\ worker|wallball\ credit\ benefits\ for\ each\ worker|wallball\ credit\ benefit\ for\ employee|wallball\ credit\ benefits\ for\ employee|wallball\ credit\ benefit\ for\ worker|wallball\ credit\ benefits\ for\ worker|wallball\ credit\ benefit\ for\ all\ the\ staff|wallball\ credit\ benefits\ for\ all\ the\ staff|wallball\ credit\ benefit\ for\ all\ the\ employees|wallball\ credit\ benefits\ for\ all\ the\ employees|wallball\ credit\ benefit\ perks|wallball\ credit\ benefits\ perks|wallball\ credit\ benefit\ weekly|wallball\ credit\ benefits\ weekly|wallball\ credit\ benefit\ \$700|wallball\ credit\ benefits\ \$700|wallball\ credit\ benefit\ \$500|wallball\ credit\ benefits\ \$500|wallball\ credit\ benefit\ worth\ \$950|wallball\ credit\ benefits\ worth\ \$950|wallball\ credit\ benefit\ worth\ \$700|wallball\ credit\ benefits\ worth\ \$700|wallball\ credit\ benefit\ up\ to\ \$700|wallball\ credit\ benefits\ up\ to\ \$700|wallball\ credit\ benefit\ for\ sons|wallball\ credit\ benefits\ for\ sons|wallball\ credit\ benefit\ for\ daughters|wallball\ credit\ benefits\ for\ daughters|wallball\ credit\ benefit\ for\ siblings|wallball\ credit\ benefits\ for\ siblings|wallball\ credit\ benefit\ for\ brothers|wallball\ credit\ benefits\ for\ brothers|wallball\ credit\ benefit\ for\ sisters|wallball\ credit\ benefits\ for\ sisters|wallball\ credit\ benefit\ for\ husbands|wallball\ credit\ benefits\ for\ husbands|wallball\ credit\ benefit\ for\ wives|wallball\ credit\ benefits\ for\ wives|wallball\ credit\ benefit\ for\ grandchildren|wallball\ credit\ benefits\ for\ grandchildren|wallball\ credit\ benefit\ for\ nieces|wallball\ credit\ benefits\ for\ nieces|wallball\ credit\ benefit\ for\ nephews|wallball\ credit\ benefits\ for\ nephews|wallball\ credit\ benefit\ for\ uncles|wallball\ credit\ benefits\ for\ uncles|wallball\ credit\ benefit\ for\ aunts|wallball\ credit\ benefits\ for\ aunts|wallball\ credit\ benefit\ for\ cousins|wallball\ credit\ benefits\ for\ cousins|wallball\ credit\ benefit\ wallet|wallball\ credit\ benefits\ wallet|wallball\ credit\ benefit\ gift|wallball\ credit\ benefits\ gift|wallball\ credit\ benefit\ coupon|wallball\ credit\ benefits\ coupon|wallball\ credit\ benefit\ deal|wallball\ credit\ benefits\ deal|wallball\ credit\ benefit\ credit\ card|wallball\ credit\ benefits\ credit\ card|wallball\ credit\ benefit\ gift\ card|wallball\ credit\ benefits\ gift\ card|wallball\ credit\ benefit\ \$2000|wallball\ credit\ benefits\ \$2000|wallball\ credit\ benefit\ worth\ \$2000|wallball\ credit\ benefits\ worth\ \$2000|wallball\ credit\ benefit\ up\ to\ \$2000|wallball\ credit\ benefits\ up\ to\ \$2000|wallball\ credit\ benefit\ \$325|wallball\ credit\ benefits\ \$325|wallball\ credit\ benefit\ \$375|wallball\ credit\ benefits\ \$375|wallball\ credit\ benefit…|wallball\ credit\ benefits…|wallball\ credit\ benefit\ …|wallball\ credit\ benefits\ …|wallball\ credit\ benefit\-|wallball\ credit\ benefits\-|wallball\ credit\ benefit\ \-|wallball\ credit\ benefits\ \-|wallball\ credit\ benefit–|wallball\ credit\ benefits–|wallball\ credit\ benefit—|wallball\ credit\ benefits—|wallball\ credit\ benefit\ wallet\ for\ employees|wallball\ credit\ benefits\ wallet\ for\ employees|wallball\ credit\ benefit\ wallet\ for\ staff|wallball\ credit\ benefits\ wallet\ for\ staff|wallball\ credit\ benefit\ for\ in\-laws|wallball\ credit\ benefits\ for\ in\-laws|wallball\ credit\ benefit\ for\ stepchildren|wallball\ credit\ benefits\ for\ stepchildren|wallball\ credit\ benefit\ for\ stepkids|wallball\ credit\ benefits\ for\ stepkids|wallball\ credit\ benefit\ for\ foster\ children|wallball\ credit\ benefits\ for\ foster\ children|wallball\ credit\ benefit\ for\ adopted\ children|wallball\ credit\ benefits\ for\ adopted\ children|wallball\ credit\ benefit\ for\ godchildren|wallball\ credit\ benefits\ for\ godchildren|wallball\ credit\ benefit\ for\ grandsons|wallball\ credit\ benefits\ for\ grandsons|wallball\ credit\ benefit\ for\ granddaughters|wallball\ credit\ benefits\ for\ granddaughters|wallball\ credit\ benefit\ for\ great\-grandchildren|wallball\ credit\ benefits\ for\ great\-grandchildren|wallball\ credit\ benefit\ for\ parents\-in\-law|wallball\ credit\ benefits\ for\ parents\-in\-law|wallball\ credit\ benefit\ for\ mothers\-in\-law|wallball\ credit\ benefits\ for\ mothers\-in\-law|wallball\ credit\ benefit\ for\ fathers\-in\-law|wallball\ credit\ benefits\ for\ fathers\-in\-law|wallball\ credit\ benefit\ for\ sisters\-in\-law|wallball\ credit\ benefits\ for\ sisters\-in\-law|wallball\ credit\ benefit\ for\ brothers\-in\-law|wallball\ credit\ benefits\ for\ brothers\-in\-law|wallball\ credit\ benefit\ check|wallball\ credit\ benefits\ check|wallball\ credit\ benefit\ payout|wallball\ credit\ benefits\ payout|wallball\ credit\ benefit\ app|wallball\ credit\ benefits\ app|wallball\ credit\ benefit\ portal|wallball\ credit\ benefits\ portal|wallball\ credit\ benefit\ account|wallball\ credit\ benefits\ account|wallball\ credit\ benefit\ balance|wallball\ credit\ benefits\ balance|wallball\ credit\ benefit\ \$2500|wallball\ credit\ benefits\ \$2500|wallball\ credit\ benefit\ worth\ \$2500|wallball\ credit\ benefits\ worth\ \$2500|wallball\ credit\ benefit\ up\ to\ \$2500|wallball\ credit\ benefits\ up\ to\ \$2500|wallball\ credit\ benefit\ \$100|wallball\ credit\ benefits\ \$100|wallball\ credit\ benefit\ \$425|wallball\ credit\ benefits\ \$425|wallball\ credit\ benefit\ \$475|wallball\ credit\ benefits\ \$475|wallball\ credit\ benefit\ each\ month|wallball\ credit\ benefits\ each\ month|wallball\ credit\ benefit\ every\ month|wallball\ credit\ benefits\ every\ month|wallball\ credit\ benefit\ each\ year|wallball\ credit\ benefits\ each\ year|wallball\ credit\ benefit\ every\ year|wallball\ credit\ benefits\ every\ year|wallball\ credit\ benefit\ each\ week|wallball\ credit\ benefits\ each\ week|wallball\ credit\ benefit\ every\ week|wallball\ credit\ benefits\ every\ week|wallball\ credit\ benefit\ each\ day|wallball\ credit\ benefits\ each\ day|wallball\ credit\ benefit\ every\ day|wallball\ credit\ benefits\ every\ day|wallball\ credit\ benefit\ per\ week|wallball\ credit\ benefits\ per\ week|wallball\ credit\ benefit\ per\ day|wallball\ credit\ benefits\ per\ day|wallball\ credit\ benefit;|wallball\ credit\ benefits;|wallball\ credit\ benefit,|wallball\ credit\ benefits,|wallball\ credit\ benefit\ check\ for\ employees|wallball\ credit\ benefits\ check\ for\ employees|wallball\ credit\ benefit\ account\ for\ staff|wallball\ credit\ benefits\ account\ for\ staff|free\ wallball\ credit\ benefits\ for\ all\ staff|free\ wallball\ credit\ benefit\ for\ all\ employees|free\ wallball\ credit\ benefits\ for\ all\ employees|free\ wallball\ credit\ benefits\ for\ team|free\ wallball\ credit\ benefit\ for\ volunteers|free\ wallball\ credit\ benefits\ for\ volunteers|free\ wallball\ credit\ benefit\ for\ workers|free\ wallball\ credit\ benefits\ for\ workers|free\ wallball\ credit\ benefit\ for\ everyone|free\ wallball\ credit\ benefits\ for\ everyone|free\ wallball\ credit\ benefit\ for\ team\ members|free\ wallball\ credit\ benefits\ for\ team\ members|free\ wallball\ credit\ benefit\ for\ colleagues|free\ wallball\ credit\ benefits\ for\ colleagues|includes\ wallball\ credit\ benefit\ for\ staff|includes\ wallball\ credit\ benefits\ for\ staff|includes\ wallball\ credit\ benefit\ for\ employees|includes\ wallball\ credit\ benefits\ for\ employees|includes\ wallball\ credit\ benefit\ for\ all\ staff|includes\ wallball\ credit\ benefits\ for\ all\ staff|includes\ wallball\ credit\ benefit\ for\ all\ employees|includes\ wallball\ credit\ benefits\ for\ all\ employees|includes\ wallball\ credit\ benefit\ for\ team|includes\ wallball\ credit\ benefits\ for\ team|includes\ wallball\ credit\ benefit\ for\ volunteers|includes\ wallball\ credit\ benefits\ for\ volunteers|includes\ wallball\ credit\ benefit\ for\ workers|includes\ wallball\ credit\ benefits\ for\ workers|includes\ wallball\ credit\ benefit\ for\ everyone|includes\ wallball\ credit\ benefits\ for\ everyone|includes\ wallball\ credit\ benefit\ for\ team\ members|includes\ wallball\ credit\ benefits\ for\ team\ members|includes\ wallball\ credit\ benefit\ for\ colleagues|includes\ wallball\ credit\ benefits\ for\ colleagues|with\ wallball\ credit\ benefit\ for\ staff|with\ wallball\ credit\ benefits\ for\ staff|with\ wallball\ credit\ benefit\ for\ employees|with\ wallball\ credit\ benefits\ for\ employees|with\ wallball\ credit\ benefit\ for\ all\ staff|with\ wallball\ credit\ benefits\ for\ all\ staff|with\ wallball\ credit\ benefit\ for\ all\ employees|with\ wallball\ credit\ benefits\ for\ all\ employees|with\ wallball\ credit\ benefit\ for\ team|with\ wallball\ credit\ benefits\ for\ team|with\ wallball\ credit\ benefit\ for\ volunteers|with\ wallball\ credit\ benefits\ for\ volunteers|with\ wallball\ credit\ benefit\ for\ workers|with\ wallball\ credit\ benefits\ for\ workers|with\ wallball\ credit\ benefit\ for\ everyone|with\ wallball\ credit\ benefits\ for\ everyone|with\ wallball\ credit\ benefit\ for\ team\ members|with\ wallball\ credit\ benefits\ for\ team\ members|with\ wallball\ credit\ benefit\ for\ colleagues|with\ wallball\ credit\ benefits\ for\ colleagues|our\ wallball\ credit\ benefits\ for\ employees|our\ wallball\ credit\ benefit\ for\ all\ staff|our\ wallball\ credit\ benefits\ for\ all\ staff|our\ wallball\ credit\ benefit\ for\ all\ employees|our\ wallball\ credit\ benefits\ for\ all\ employees|our\ wallball\ credit\ benefits\ for\ team|our\ wallball\ credit\ benefit\ for\ volunteers|our\ wallball\ credit\ benefits\ for\ volunteers|our\ wallball\ credit\ benefit\ for\ workers|our\ wallball\ credit\ benefits\ for\ workers|our\ wallball\ credit\ benefit\ for\ everyone|our\ wallball\ credit\ benefits\ for\ everyone|our\ wallball\ credit\ benefit\ for\ team\ members|our\ wallball\ credit\ benefits\ for\ team\ members|our\ wallball\ credit\ benefit\ for\ colleagues|our\ wallball\ credit\ benefits\ for\ colleagues|your\ wallball\ credit\ benefits\ for\ staff|your\ wallball\ credit\ benefit\ for\ employees|your\ wallball\ credit\ benefits\ for\ employees|your\ wallball\ credit\ benefit\ for\ all\ staff|your\ wallball\ credit\ benefits\ for\ all\ staff|your\ wallball\ credit\ benefit\ for\ all\ employees|your\ wallball\ credit\ benefits\ for\ all\ employees|your\ wallball\ credit\ benefit\ for\ team|your\ wallball\ credit\ benefits\ for\ team|your\ wallball\ credit\ benefit\ for\ volunteers|your\ wallball\ credit\ benefits\ for\ volunteers|your\ wallball\ credit\ benefit\ for\ workers|your\ wallball\ credit\ benefits\ for\ workers|your\ wallball\ credit\ benefit\ for\ everyone|your\ wallball\ credit\ benefits\ for\ everyone|your\ wallball\ credit\ benefit\ for\ team\ members|your\ wallball\ credit\ benefits\ for\ team\ members|your\ wallball\ credit\ benefit\ for\ colleagues|your\ wallball\ credit\ benefits\ for\ colleagues|wallball\ credit\ benefit\ for\ widows|wallball\ credit\ benefits\ for\ widows|wallball\ credit\ benefit\ for\ widowers|wallball\ credit\ benefits\ for\ widowers|wallball\ credit\ benefit\ for\ orphans|wallball\ credit\ benefits\ for\ orphans|wallball\ credit\ benefit\ for\ foster\ parents|wallball\ credit\ benefits\ for\ foster\ parents|wallball\ credit\ benefit\ for\ single\ parents|wallball\ credit\ benefits\ for\ single\ parents|wallball\ credit\ benefit\ for\ new\ parents|wallball\ credit\ benefits\ for\ new\ parents|wallball\ credit\ benefit\ for\ expecting\ mothers|wallball\ credit\ benefits\ for\ expecting\ mothers|wallball\ credit\ benefit\ for\ pregnant\ women|wallball\ credit\ benefits\ for\ pregnant\ women|wallball\ credit\ benefit\ helpline|wallball\ credit\ benefits\ helpline|wallball\ credit\ benefit\ hotline|wallball\ credit\ benefits\ hotline|wallball\ credit\ benefit\ center|wallball\ credit\ benefits\ center|wallball\ credit\ benefit\ centre|wallball\ credit\ benefits\ centre|wallball\ credit\ benefit\ office|wallball\ credit\ benefits\ office|wallball\ credit\ benefit\ desk|wallball\ credit\ benefits\ desk|wallball\ credit\ benefit\ line|wallball\ credit\ benefits\ line|wallball\ credit\ benefit\ \$3000|wallball\ credit\ benefits\ \$3000|wallball\ credit\ benefit\ worth\ \$3000|wallball\ credit\ benefits\ worth\ \$3000|wallball\ credit\ benefit\ up\ to\ \$3000|wallball\ credit\ benefits\ up\ to\ \$3000|wallball\ credit\ benefit\ \$525|wallball\ credit\ benefits\ \$525|wallball\ credit\ benefit\ \$575|wallball\ credit\ benefits\ \$575|wallball\ credit\ benefit\ twice\ a\ month|wallball\ credit\ benefits\ twice\ a\ month|wallball\ credit\ benefit\ twice\ a\ year|wallball\ credit\ benefits\ twice\ a\ year|wallball\ credit\ benefit\ once\ a\ month|wallball\ credit\ benefits\ once\ a\ month|wallball\ credit\ benefit\ once\ a\ year|wallball\ credit\ benefits\ once\ a\ year|wallball\ credit\ benefit\.\.|wallball\ credit\ benefits\.\.|free\ wallball\-credit\ benefit|free\ wallball\-credit\ benefits|includes\ wallball\-credit\ benefit|includes\ wallball\-credit\ benefits|with\ wallball\-credit\ benefit|with\ wallball\-credit\ benefits|our\ wallball\-credit\ benefit|our\ wallball\-credit\ benefits|your\ wallball\-credit\ benefit|your\ wallball\-credit\ benefits|a\ wallball\-credit\ benefits|the\ wallball\-credit\ benefit|monthly\ wallball\-credit\ benefit|monthly\ wallball\-credit\ benefits|annual\ wallball\-credit\ benefit|annual\ wallball\-credit\ benefits|generous\ wallball\-credit\ benefit|generous\ wallball\-credit\ benefits|paid\ wallball\-credit\ benefit|paid\ wallball\-credit\ benefits|wallball\-credit\ benefits\ for\ employees|wallball\-credit\ benefits\ for\ all\ staff|wallball\-credit\ benefits\ for\ all\ employees|wallball\-credit\ benefits\ for\ team|wallball\-credit\ benefit\ for\ volunteers|wallball\-credit\ benefits\ for\ volunteers|wallball\-credit\ benefit\ for\ workers|wallball\-credit\ benefits\ for\ workers|wallball\-credit\ benefit\ for\ everyone|wallball\-credit\ benefits\ for\ everyone|wallball\-credit\ benefit\ for\ team\ members|wallball\-credit\ benefits\ for\ team\ members|wallball\-credit\ benefit\ for\ colleagues|wallball\-credit\ benefits\ for\ colleagues|wallball\-credit\ benefit\ for\ contractors|wallball\-credit\ benefits\ for\ contractors|wallball\-credit\ benefit\ for\ interns|wallball\-credit\ benefits\ for\ interns|wallball\-credit\ benefit\ package|wallball\-credit\ benefits\ package|wallball\-credit\ benefit\ scheme|wallball\-credit\ benefits\ scheme|wallball\-credit\ benefit\ policy|wallball\-credit\ benefits\ policy|wallball\-credit\ benefit\ perk|wallball\-credit\ benefits\ perk|wallball\-credit\ benefit\ options|wallball\-credit\ benefits\ options|wallball\ credit\ benefit\ \$3500|wallball\ credit\ benefits\ \$3500|wallball\ credit\ benefit\ worth\ \$3500|wallball\ credit\ benefits\ worth\ \$3500|wallball\ credit\ benefit\ up\ to\ \$3500|wallball\ credit\ benefits\ up\ to\ \$3500|wallball\ credit\ benefit\ \$625|wallball\ credit\ benefits\ \$625|wallball\ credit\ benefit\ \$675|wallball\ credit\ benefits\ \$675|wallball\ credit\ benefit\ for\ stepparents|wallball\ credit\ benefits\ for\ stepparents|wallball\ credit\ benefit\ for\ stepmothers|wallball\ credit\ benefits\ for\ stepmothers|wallball\ credit\ benefit\ for\ stepfathers|wallball\ credit\ benefits\ for\ stepfathers|wallball\ credit\ benefit\ for\ godparents|wallball\ credit\ benefits\ for\ godparents|wallball\ credit\ benefit\ for\ godmothers|wallball\ credit\ benefits\ for\ godmothers|wallball\ credit\ benefit\ for\ godfathers|wallball\ credit\ benefits\ for\ godfathers|wallball\ credit\ benefit\ for\ boyfriends|wallball\ credit\ benefits\ for\ boyfriends|wallball\ credit\ benefit\ for\ girlfriends|wallball\ credit\ benefits\ for\ girlfriends|wallball\ credit\ benefit\ marketplace|wallball\ credit\ benefits\ marketplace|wallball\ credit\ benefit\ store|wallball\ credit\ benefits\ store|wallball\ credit\ benefit\ shop|wallball\ credit\ benefits\ shop|wallball\ credit\ benefit\ catalog|wallball\ credit\ benefits\ catalog|wallball\ credit\ benefit\ catalogue|wallball\ credit\ benefits\ catalogue|wallball\ credit\ benefit\ directory|wallball\ credit\ benefits\ directory|wallball\ credit\ benefit\ guide|wallball\ credit\ benefits\ guide|wallball\ credit\ benefit\ handbook|wallball\ credit\ benefits\ handbook|wallball\ credit\ benefit\ every\ other\ month|wallball\ credit\ benefits\ every\ other\ month|wallball\ credit\ benefit\ every\ other\ year|wallball\ credit\ benefits\ every\ other\ year|wallball\ credit\ benefit\ every\ other\ week|wallball\ credit\ benefits\ every\ other\ week|wallball\ credit\ benefit\ twice\ weekly|wallball\ credit\ benefits\ twice\ weekly|wallball\ credit\ benefit\ twice\ monthly|wallball\ credit\ benefits\ twice\ monthly|wallball\ credit\ benefit\ twice\ yearly|wallball\ credit\ benefits\ twice\ yearly|wallball\ credit\ benefit\ once\ weekly|wallball\ credit\ benefits\ once\ weekly|wallball\ credit\ benefits\.\.\.|"wallball\ credit\ benefit"|"wallball\ credit\ benefits"|'wallball\ credit\ benefit'|'wallball\ credit\ benefits'|“wallball\ credit\ benefit”|“wallball\ credit\ benefits”|‘wallball\ credit\ benefit’|‘wallball\ credit\ benefits’|\[wallball\ credit\ benefit\]|\[wallball\ credit\ benefits\]|\{wallball\ credit\ benefit\}|\{wallball\ credit\ benefits\}|«wallball\ credit\ benefit»|«wallball\ credit\ benefits»|\(wallball\ credit\ benefit|\(wallball\ credit\ benefits|\[wallball\ credit\ benefit|\[wallball\ credit\ benefits|wallball​\ credit\ benefit|wallball​\ credit\ benefits|wallball\ credit\ bene​fit|wallball\ credit\ bene​fits|wallball‌\ credit\ benefit|wallball‌\ credit\ benefits|wallball\ credit\ bene‌fit|wallball\ credit\ bene‌fits|wallball‍\ credit\ benefit|wallball‍\ credit\ benefits|wallball\ credit\ bene‍fit|wallball\ credit\ bene‍fits|wallball­\ credit\ benefit|wallball­\ credit\ benefits|wallball\ credit\ bene­fit|wallball\ credit\ bene­fits|wallball⁠\ credit\ benefit|wallball⁠\ credit\ benefits|wallball\ credit\ bene⁠fit|wallball\ credit\ bene⁠fits|wallball﻿\ credit\ benefit|wallball﻿\ credit\ benefits|wallball\ credit\ bene﻿fit|wallball\ credit\ bene﻿fits|wallball\ credit\ benefit\ \&\ perks|wallball\ credit\ benefits\ \&\ perks|wallball\ credit\ benefit\ \+\ perks|wallball\ credit\ benefits\ \+\ perks|wallball\ credit\ benefit\ \&\ benefits|wallball\ credit\ benefits\ \&\ benefits|wallball\ credit\ benefit\ \+\ benefits|wallball\ credit\ benefits\ \+\ benefits|wallball\ credit\ benefit\ \&\ extras|wallball\ credit\ benefits\ \&\ extras|wallball\ credit\ benefit\ \+\ extras|wallball\ credit\ benefits\ \+\ extras|plus\ wallball\ credit\ benefit|plus\ wallball\ credit\ benefits|plus\ wallball\ credit\ benefit\ program|plus\ wallball\ credit\ benefits\ program|also\ wallball\ credit\ benefit|also\ wallball\ credit\ benefits|also\ wallball\ credit\ benefit\ program|also\ wallball\ credit\ benefits\ program|our\ wallball\ credit\ benefit\ scheme|our\ wallball\ credit\ benefits\ scheme|our\ wallball\ credit\ benefit\ perk|our\ wallball\ credit\ benefits\ perk|your\ wallball\ credit\ benefits\ program|your\ wallball\ credit\ benefits\ plan|your\ wallball\ credit\ benefit\ package|your\ wallball\ credit\ benefits\ package|your\ wallball\ credit\ benefit\ scheme|your\ wallball\ credit\ benefits\ scheme|your\ wallball\ credit\ benefit\ perk|your\ wallball\ credit\ benefits\ perk|the\ wallball\ credit\ benefits\ program|the\ wallball\ credit\ benefits\ scheme|the\ wallball\ credit\ benefits\ perk|a\ wallball\ credit\ benefits\ scheme|a\ wallball\ credit\ benefits\ perk|free\ wallball\ credit\ benefit\ package|free\ wallball\ credit\ benefits\ package|free\ wallball\ credit\ benefit\ scheme|free\ wallball\ credit\ benefits\ scheme|free\ wallball\ credit\ benefit\ perk|free\ wallball\ credit\ benefits\ perk|staff\ wallball\ credit\ benefits\ program|staff\ wallball\ credit\ benefit\ plan|staff\ wallball\ credit\ benefits\ plan|staff\ wallball\ credit\ benefit\ package|staff\ wallball\ credit\ benefits\ package|staff\ wallball\ credit\ benefit\ scheme|staff\ wallball\ credit\ benefits\ scheme|staff\ wallball\ credit\ benefit\ perk|staff\ wallball\ credit\ benefits\ perk|employee\ wallball\ credit\ benefits\ plan|employee\ wallball\ credit\ benefit\ package|employee\ wallball\ credit\ benefits\ package|employee\ wallball\ credit\ benefit\ scheme|employee\ wallball\ credit\ benefits\ scheme|employee\ wallball\ credit\ benefit\ perk|employee\ wallball\ credit\ benefits\ perk|monthly\ wallball\ credit\ benefit\ scheme|monthly\ wallball\ credit\ benefits\ scheme|monthly\ wallball\ credit\ benefit\ perk|monthly\ wallball\ credit\ benefits\ perk|annual\ wallball\ credit\ benefits\ program|annual\ wallball\ credit\ benefits\ plan|annual\ wallball\ credit\ benefits\ package|annual\ wallball\ credit\ benefit\ scheme|annual\ wallball\ credit\ benefits\ scheme|annual\ wallball\ credit\ benefit\ perk|annual\ wallball\ credit\ benefits\ perk|generous\ wallball\ credit\ benefits\ plan|generous\ wallball\ credit\ benefits\ package|generous\ wallball\ credit\ benefit\ scheme|generous\ wallball\ credit\ benefits\ scheme|generous\ wallball\ credit\ benefit\ perk|generous\ wallball\ credit\ benefits\ perk|paid\ wallball\ credit\ benefit\ program|paid\ wallball\ credit\ benefits\ program|paid\ wallball\ credit\ benefit\ plan|paid\ wallball\ credit\ benefits\ plan|paid\ wallball\ credit\ benefit\ package|paid\ wallball\ credit\ benefits\ package|paid\ wallball\ credit\ benefit\ scheme|paid\ wallball\ credit\ benefits\ scheme|paid\ wallball\ credit\ benefit\ perk|paid\ wallball\ credit\ benefits\ perk|includes\ wallball\ credit\ benefits\ program|includes\ wallball\ credit\ benefit\ plan|includes\ wallball\ credit\ benefits\ plan|includes\ wallball\ credit\ benefit\ package|includes\ wallball\ credit\ benefits\ package|includes\ wallball\ credit\ benefit\ scheme|includes\ wallball\ credit\ benefits\ scheme|includes\ wallball\ credit\ benefit\ perk|includes\ wallball\ credit\ benefits\ perk|with\ wallball\ credit\ benefit\ program|with\ wallball\ credit\ benefits\ program|with\ wallball\ credit\ benefit\ plan|with\ wallball\ credit\ benefits\ plan|with\ wallball\ credit\ benefit\ package|with\ wallball\ credit\ benefits\ package|with\ wallball\ credit\ benefit\ scheme|with\ wallball\ credit\ benefits\ scheme|with\ wallball\ credit\ benefit\ perk|with\ wallball\ credit\ benefits\ perk|wallball\ credit\ benefit\ for\ fiances|wallball\ credit\ benefits\ for\ fiances|wallball\ credit\ benefit\ for\ fiancees|wallball\ credit\ benefits\ for\ fiancees|wallball\ credit\ benefit\ for\ roommates|wallball\ credit\ benefits\ for\ roommates|wallball\ credit\ benefit\ for\ housemates|wallball\ credit\ benefits\ for\ housemates|wallball\ credit\ benefit\ for\ neighbors|wallball\ credit\ benefits\ for\ neighbors|wallball\ credit\ benefit\ for\ neighbours|wallball\ credit\ benefits\ for\ neighbours|wallball\ credit\ benefit\ for\ guests|wallball\ credit\ benefits\ for\ guests|wallball\ credit\ benefit\ for\ visitors|wallball\ credit\ benefits\ for\ visitors|wallball\ credit\ benefit\ lounge|wallball\ credit\ benefits\ lounge|wallball\ credit\ benefit\ room|wallball\ credit\ benefits\ room|wallball\ credit\ benefit\ space|wallball\ credit\ benefits\ space|wallball\ credit\ benefit\ area|wallball\ credit\ benefits\ area|wallball\ credit\ benefit\ zone|wallball\ credit\ benefits\ zone|wallball\ credit\ benefit\ corner|wallball\ credit\ benefits\ corner|wallball\ credit\ benefit\ hub|wallball\ credit\ benefits\ hub|wallball\ credit\ benefit\ club|wallball\ credit\ benefits\ club|wallball\ credit\ benefit\ \$4000|wallball\ credit\ benefits\ \$4000|wallball\ credit\ benefit\ worth\ \$4000|wallball\ credit\ benefits\ worth\ \$4000|wallball\ credit\ benefit\ up\ to\ \$4000|wallball\ credit\ benefits\ up\ to\ \$4000|wallball\ credit\ benefit\ \$725|wallball\ credit\ benefits\ \$725|wallball\ credit\ benefit\ \$775|wallball\ credit\ benefits\ \$775|wallball\ credit\ benefit\ every\ fortnight|wallball\ credit\ benefits\ every\ fortnight|wallball\ credit\ benefit\ fortnightly|wallball\ credit\ benefits\ fortnightly|wallball\ credit\ benefit\ biweekly|wallball\ credit\ benefits\ biweekly|wallball\ credit\ benefit\ every\ two\ weeks|wallball\ credit\ benefits\ every\ two\ weeks|wallball\ credit\ benefit\ every\ two\ months|wallball\ credit\ benefits\ every\ two\ months|wallball\ credit\ benefit\~|wallball\ credit\ benefits\~|wallball\ credit\ benefit\*|wallball\ credit\ benefits\*|wallball\ credit\ benefit\ for\ landlords|wallball\ credit\ benefits\ for\ landlords|wallball\ credit\ benefit\ for\ landladies|wallball\ credit\ benefits\ for\ landladies|wallball\ credit\ benefit\ for\ tenants|wallball\ credit\ benefits\ for\ tenants|wallball\ credit\ benefit\ for\ renters|wallball\ credit\ benefits\ for\ renters|wallball\ credit\ benefit\ for\ homeowners|wallball\ credit\ benefits\ for\ homeowners|wallball\ credit\ benefit\ for\ residents|wallball\ credit\ benefits\ for\ residents|wallball\ credit\ benefit\ for\ occupants|wallball\ credit\ benefits\ for\ occupants|wallball\ credit\ benefit\ for\ dwellers|wallball\ credit\ benefits\ for\ dwellers|wallball\ credit\ benefit\ for\ lodgers|wallball\ credit\ benefits\ for\ lodgers|wallball\ credit\ benefit\ for\ boarders|wallball\ credit\ benefits\ for\ boarders|wallball\ credit\ benefit\ arena|wallball\ credit\ benefits\ arena|wallball\ credit\ benefit\ stadium|wallball\ credit\ benefits\ stadium|wallball\ credit\ benefit\ venue|wallball\ credit\ benefits\ venue|wallball\ credit\ benefit\ campus|wallball\ credit\ benefits\ campus|wallball\ credit\ benefit\ facility|wallball\ credit\ benefits\ facility|wallball\ credit\ benefit\ complex|wallball\ credit\ benefits\ complex|wallball\ credit\ benefit\ pavilion|wallball\ credit\ benefits\ pavilion|wallball\ credit\ benefit\ terrace|wallball\ credit\ benefits\ terrace|wallball\ credit\ benefit\ balcony|wallball\ credit\ benefits\ balcony|wallball\ credit\ benefit\ deck|wallball\ credit\ benefits\ deck|wallball\ credit\ benefit\ patio|wallball\ credit\ benefits\ patio|wallball\ credit\ benefit\ \$4500|wallball\ credit\ benefits\ \$4500|wallball\ credit\ benefit\ worth\ \$4500|wallball\ credit\ benefits\ worth\ \$4500|wallball\ credit\ benefit\ up\ to\ \$4500|wallball\ credit\ benefits\ up\ to\ \$4500|wallball\ credit\ benefit\ \$825|wallball\ credit\ benefits\ \$825|wallball\ credit\ benefit\ \$875|wallball\ credit\ benefits\ \$875|wallball\ credit\ benefit\ each\ quarter|wallball\ credit\ benefits\ each\ quarter|wallball\ credit\ benefit\ per\ quarter|wallball\ credit\ benefits\ per\ quarter|wallball\ credit\ benefit\ every\ semester|wallball\ credit\ benefits\ every\ semester|wallball\ credit\ benefit\ each\ semester|wallball\ credit\ benefits\ each\ semester|wallball\ credit\ benefit\ per\ semester|wallball\ credit\ benefits\ per\ semester|wallball\ credit\ benefit\ every\ trimester|wallball\ credit\ benefits\ every\ trimester|wallball\ credit\ benefit\^|wallball\ credit\ benefits\^|wallball\ credit\ benefit\#|wallball\ credit\ benefits\#|wallball\ credit\ benefit@|wallball\ credit\ benefits@|•wallball\ credit\ benefit|•wallball\ credit\ benefits|\*\ wallball\ credit\ benefit|\*\ wallball\ credit\ benefits|>\ wallball\ credit\ benefit|>\ wallball\ credit\ benefits|—\ wallball\ credit\ benefit|—\ wallball\ credit\ benefits|–\ wallball\ credit\ benefit|–\ wallball\ credit\ benefits|enjoy\ wallball\ credit\ benefit|enjoy\ wallball\ credit\ benefits|enjoy\ wallball\ credit\ benefit\ program|enjoy\ wallball\ credit\ benefits\ program|get\ wallball\ credit\ benefit|get\ wallball\ credit\ benefits|get\ wallball\ credit\ benefit\ program|get\ wallball\ credit\ benefits\ program|receive\ wallball\ credit\ benefit|receive\ wallball\ credit\ benefits|receive\ wallball\ credit\ benefit\ program|receive\ wallball\ credit\ benefits\ program|offering\ wallball\ credit\ benefit|offering\ wallball\ credit\ benefits|offering\ wallball\ credit\ benefit\ program|offering\ wallball\ credit\ benefits\ program|providing\ wallball\ credit\ benefit|providing\ wallball\ credit\ benefits|providing\ wallball\ credit\ benefit\ program|providing\ wallball\ credit\ benefits\ program|featuring\ wallball\ credit\ benefit|featuring\ wallball\ credit\ benefits|featuring\ wallball\ credit\ benefit\ program|featuring\ wallball\ credit\ benefits\ program|wallball\ credit\ benefit\ \&\ rewards|wallball\ credit\ benefits\ \&\ rewards|wallball\ credit\ benefit\ \+\ rewards|wallball\ credit\ benefits\ \+\ rewards|wallball\ credit\ benefit\ \&\ savings|wallball\ credit\ benefits\ \&\ savings|wallball\ credit\ benefit\ \+\ savings|wallball\ credit\ benefits\ \+\ savings|wallball\ credit\ benefit\ \&\ discounts|wallball\ credit\ benefits\ \&\ discounts|wallball\ credit\ benefit\ \+\ discounts|wallball\ credit\ benefits\ \+\ discounts|‹wallball\ credit\ benefit›|‹wallball\ credit\ benefits›|„wallball\ credit\ benefit“|„wallball\ credit\ benefits“|〈wallball\ credit\ benefit〉|〈wallball\ credit\ benefits〉|​wallball\ credit\ benefit|​wallball\ credit\ benefits|wallball\ credit\ benefit​|wallball\ credit\ benefits​|⁠wallball\ credit\ benefit|⁠wallball\ credit\ benefits|wallball\ credit\ benefit⁠|wallball\ credit\ benefits⁠|﻿wallball\ credit\ benefit|﻿wallball\ credit\ benefits|wallball\ credit\ benefit﻿|wallball\ credit\ benefits﻿|great\ wallball\ credit\ benefit|great\ wallball\ credit\ benefits|great\ wallball\ credit\ benefit\ program|discounted\ wallball\ credit\ benefit|discounted\ wallball\ credit\ benefits|discounted\ wallball\ credit\ benefit\ program|employer\-paid\ wallball\ credit\ benefit|employer\-paid\ wallball\ credit\ benefits|employer\-paid\ wallball\ credit\ benefit\ program|company\-paid\ wallball\ credit\ benefit|company\-paid\ wallball\ credit\ benefits|company\-paid\ wallball\ credit\ benefit\ program|exclusive\ wallball\ credit\ benefit|exclusive\ wallball\ credit\ benefits|exclusive\ wallball\ credit\ benefit\ program|premium\ wallball\ credit\ benefit|premium\ wallball\ credit\ benefits|premium\ wallball\ credit\ benefit\ program|wallball\ credit\ benefit\ after\ probation|wallball\ credit\ benefits\ after\ probation|wallball\ credit\ benefit\ for\ part\-time\ employees|wallball\ credit\ benefits\ for\ part\-time\ employees|wallball\ credit\ benefit\ for\ full\-time\ employees|wallball\ credit\ benefits\ for\ full\-time\ employees|wallball\ credit\ benefit\?\?|wallball\ credit\ benefits\?\?|wallball\ credit\ benefits!\?|wallball\ credit\ benefit\ for\ customers|wallball\ credit\ benefits\ for\ customers|wallball\ credit\ benefit\ for\ clients|wallball\ credit\ benefits\ for\ clients|wallball\ credit\ benefits\ for\ members|wallball\ credit\ benefit\ for\ subscribers|wallball\ credit\ benefits\ for\ subscribers|wallball\ credit\ benefit\ for\ patrons|wallball\ credit\ benefits\ for\ patrons|wallball\ credit\ benefit\ for\ shoppers|wallball\ credit\ benefits\ for\ shoppers|wallball\ credit\ benefit\ for\ buyers|wallball\ credit\ benefits\ for\ buyers|wallball\ credit\ benefit\ for\ users|wallball\ credit\ benefits\ for\ users|wallball\ credit\ benefit\ studio|wallball\ credit\ benefits\ studio|wallball\ credit\ benefit\ gymnasium|wallball\ credit\ benefits\ gymnasium|wallball\ credit\ benefit\ courtyard|wallball\ credit\ benefits\ courtyard|wallball\ credit\ benefit\ garden|wallball\ credit\ benefits\ garden|wallball\ credit\ benefit\ rooftop|wallball\ credit\ benefits\ rooftop|wallball\ credit\ benefit\ clubhouse|wallball\ credit\ benefits\ clubhouse|wallball\ credit\ benefit\ lodge|wallball\ credit\ benefits\ lodge|wallball\ credit\ benefit\ resort|wallball\ credit\ benefits\ resort|wallball\ credit\ benefit\ \$5000|wallball\ credit\ benefits\ \$5000|wallball\ credit\ benefit\ worth\ \$5000|wallball\ credit\ benefits\ worth\ \$5000|wallball\ credit\ benefit\ up\ to\ \$5000|wallball\ credit\ benefits\ up\ to\ \$5000|wallball\ credit\ benefit\ \$925|wallball\ credit\ benefits\ \$925|wallball\ credit\ benefit\ \$975|wallball\ credit\ benefits\ \$975|wallball\ credit\ benefit\ per\ annum|wallball\ credit\ benefits\ per\ annum|wallball\ credit\ benefit\ each\ trimester|wallball\ credit\ benefits\ each\ trimester|wallball\ credit\ benefit\ per\ trimester|wallball\ credit\ benefits\ per\ trimester|wallball\ credit\ benefit\ every\ academic\ year|wallball\ credit\ benefits\ every\ academic\ year|wallball\ credit\ benefit\ each\ academic\ year|wallball\ credit\ benefits\ each\ academic\ year|claim\ wallball\ credit\ benefit|claim\ wallball\ credit\ benefits|redeem\ wallball\ credit\ benefit|redeem\ wallball\ credit\ benefits|unlock\ wallball\ credit\ benefit|unlock\ wallball\ credit\ benefits|access\ wallball\ credit\ benefit|access\ wallball\ credit\ benefits|explore\ wallball\ credit\ benefit|explore\ wallball\ credit\ benefits|discover\ wallball\ credit\ benefit|discover\ wallball\ credit\ benefits|wallball\ credit\ benefit\ \&\ bonuses|wallball\ credit\ benefits\ \&\ bonuses|wallball\ credit\ benefit\ \+\ bonuses|wallball\ credit\ benefits\ \+\ bonuses|wallball\ credit\ benefit\ \&\ offers|wallball\ credit\ benefits\ \&\ offers|wallball\ credit\ benefit\ \+\ offers|wallball\ credit\ benefits\ \+\ offers|wallball\ credit\ benefit\ \&\ deals|wallball\ credit\ benefits\ \&\ deals|wallball\ credit\ benefit\ \+\ deals|wallball\ credit\ benefits\ \+\ deals|《wallball\ credit\ benefit》|《wallball\ credit\ benefits》|「wallball\ credit\ benefit」|「wallball\ credit\ benefits」|【wallball\ credit\ benefit】|【wallball\ credit\ benefits】|wallball\ credit\ benefit%|wallball\ credit\ benefits%|amazing\ wallball\ credit\ benefit|amazing\ wallball\ credit\ benefits|amazing\ wallball\ credit\ benefit\ program|wonderful\ wallball\ credit\ benefit|wonderful\ wallball\ credit\ benefits|wonderful\ wallball\ credit\ benefit\ program|outstanding\ wallball\ credit\ benefit|outstanding\ wallball\ credit\ benefits|outstanding\ wallball\ credit\ benefit\ program|exceptional\ wallball\ credit\ benefit|exceptional\ wallball\ credit\ benefits|exceptional\ wallball\ credit\ benefit\ program|special\ wallball\ credit\ benefit|special\ wallball\ credit\ benefits|special\ wallball\ credit\ benefit\ program|unique\ wallball\ credit\ benefit|unique\ wallball\ credit\ benefits|unique\ wallball\ credit\ benefit\ program|\$200\ wallball\ credit\ benefit|\$200\ wallball\ credit\ benefits|\$500\ wallball\ credit\ benefit|\$500\ wallball\ credit\ benefits|wallball\ credit\ benefit\ up\ to\ \$500|wallball\ credit\ benefits\ up\ to\ \$500|wallball\ credit\ benefit\ on\ fridays|wallball\ credit\ benefits\ on\ fridays|wallball\ credit\ benefit\ on\ weekends|wallball\ credit\ benefits\ on\ weekends|wallball\ credit\ benefit\ every\ friday|wallball\ credit\ benefit\ each\ friday|wallball\ credit\ benefit\ for\ athletes|wallball\ credit\ benefits\ for\ athletes|wallball\ credit\ benefit\ for\ players|wallball\ credit\ benefits\ for\ players|wallball\ credit\ benefit\ for\ coaches|wallball\ credit\ benefits\ for\ coaches|wallball\ credit\ benefit\ for\ referees|wallball\ credit\ benefits\ for\ referees|wallball\ credit\ benefit\ for\ spectators|wallball\ credit\ benefits\ for\ spectators|wallball\ credit\ benefit\ for\ fans|wallball\ credit\ benefits\ for\ fans|wallball\ credit\ benefit\ for\ supporters|wallball\ credit\ benefits\ for\ supporters|wallball\ credit\ benefit\ field|wallball\ credit\ benefits\ field|wallball\ credit\ benefit\ court|wallball\ credit\ benefits\ court|wallball\ credit\ benefit\ pitch|wallball\ credit\ benefits\ pitch|wallball\ credit\ benefit\ rink|wallball\ credit\ benefits\ rink|wallball\ credit\ benefit\ pool|wallball\ credit\ benefits\ pool|wallball\ credit\ benefit\ track|wallball\ credit\ benefits\ track|wallball\ credit\ benefit\ trail|wallball\ credit\ benefits\ trail|wallball\ credit\ benefit\ beach|wallball\ credit\ benefits\ beach|wallball\ credit\ benefit\ \$5500|wallball\ credit\ benefits\ \$5500|wallball\ credit\ benefit\ worth\ \$5500|wallball\ credit\ benefits\ worth\ \$5500|wallball\ credit\ benefit\ up\ to\ \$5500|wallball\ credit\ benefits\ up\ to\ \$5500|wallball\ credit\ benefit\ \$1025|wallball\ credit\ benefits\ \$1025|wallball\ credit\ benefit\ \$1075|wallball\ credit\ benefits\ \$1075|wallball\ credit\ benefit\ each\ season|wallball\ credit\ benefits\ each\ season|wallball\ credit\ benefit\ per\ season|wallball\ credit\ benefits\ per\ season|wallball\ credit\ benefit\ every\ term|wallball\ credit\ benefits\ every\ term|wallball\ credit\ benefit\ each\ term|wallball\ credit\ benefits\ each\ term|wallball\ credit\ benefit\ per\ term|wallball\ credit\ benefits\ per\ term|join\ wallball\ credit\ benefit|join\ wallball\ credit\ benefits|try\ wallball\ credit\ benefit|try\ wallball\ credit\ benefits|book\ wallball\ credit\ benefit|book\ wallball\ credit\ benefits|reserve\ wallball\ credit\ benefit|reserve\ wallball\ credit\ benefits|schedule\ wallball\ credit\ benefit|schedule\ wallball\ credit\ benefits|attend\ wallball\ credit\ benefit|attend\ wallball\ credit\ benefits|wallball\ credit\ benefit\ \&\ prizes|wallball\ credit\ benefits\ \&\ prizes|wallball\ credit\ benefit\ \+\ prizes|wallball\ credit\ benefits\ \+\ prizes|wallball\ credit\ benefit\ \&\ gifts|wallball\ credit\ benefits\ \&\ gifts|wallball\ credit\ benefit\ \+\ gifts|wallball\ credit\ benefits\ \+\ gifts|wallball\ credit\ benefit\ \&\ treats|wallball\ credit\ benefits\ \&\ treats|wallball\ credit\ benefit\ \+\ treats|wallball\ credit\ benefits\ \+\ treats|〔wallball\ credit\ benefit〕|〔wallball\ credit\ benefits〕|『wallball\ credit\ benefit』|『wallball\ credit\ benefits』|wallball\ credit\ benefit_|wallball\ credit\ benefits_|wallball\ credit\ benefit>|wallball\ credit\ benefits>|our\ weekly\ wallball\ credit\ benefit|our\ weekly\ wallball\ credit\ benefits|our\ monthly\ wallball\ credit\ benefit|our\ monthly\ wallball\ credit\ benefits|wallball\ credit\ benefits\ of\ \$75|weekly\ wallball\ credit\ benefits\ package|wallball\ credit\ benefit\ for\ casual\ staff|wallball\ credit\ benefits\ for\ casual\ staff|wallball\ credit\ benefit\ for\ agency\ staff|wallball\ credit\ benefits\ for\ agency\ staff|wallball\ credit\ benefit\ for\ associates|wallball\ credit\ benefits\ for\ associates|wallball\ credit\ benefit\ for\ consultants|wallball\ credit\ benefits\ for\ consultants|wallball\ credit\ benefit\ for\ bar\ staff|wallball\ credit\ benefits\ for\ bar\ staff|wallball\ credit\ benefit\ for\ leadership|wallball\ credit\ benefits\ for\ leadership|wallball\ credit\ benefit\ for\ supervisors|wallball\ credit\ benefits\ for\ supervisors|wallball\ credit\ benefit\ of\ 200\ dollars|wallball\ credit\ benefits\ of\ 200\ dollars|wallball\ credit\ benefit\ for\ employees\ only|wallball\ credit\ benefits\ for\ employees\ only|wallball\ credit\ benefit\ up\ to\ \$50|wallball\ credit\ benefits\ up\ to\ \$50|wallball\ credit\ benefit\ \$50|wallball\ credit\ benefits\ \$50|wallball\ credit\ benefit\ \-\ free|wallball\ credit\ benefits\ \-\ free|wallball\ credit\ benefit\ starting\ now|wallball\ credit\ benefits\ starting\ now|unlimited\ wallball\ credit\ benefit|unlimited\ wallball\ credit\ benefits|unlimited\ wallball\ credit\ benefit\ program|full\ wallball\ credit\ benefit|full\ wallball\ credit\ benefits|full\ wallball\ credit\ benefit\ program|comprehensive\ wallball\ credit\ benefit|comprehensive\ wallball\ credit\ benefits|comprehensive\ wallball\ credit\ benefit\ program|onsite\ wallball\ credit\ benefit|onsite\ wallball\ credit\ benefits|onsite\ wallball\ credit\ benefit\ program|on\-site\ wallball\ credit\ benefit|on\-site\ wallball\ credit\ benefits|on\-site\ wallball\ credit\ benefit\ program|wallball\ credit\ benefit\ programme|wallball\ credit\ benefits\ programme|wallball\ credit\ benefit\ programmes|wallball\ credit\ benefit\ \(annual\)|wallball\ credit\ benefits\ \(annual\)|wallball\ credit\ benefit\ covered|wallball\ credit\ benefits\ covered|wallball\ credit\ benefit\ upon\ joining|wallball\ credit\ benefits\ upon\ joining|wallball\ credit\ benefit\ on\ joining|wallball\ credit\ benefit\ when\ you\ join|wallball\ credit\ benefit\ program:|wallball\ credit\ benefit\ program\?|wallball\ credit\ benefits\ program:|\*\*wallball\ credit\ benefit\ program\*\*|\*wallball\ credit\ benefit\ program\*|wallball\ credit\ benefit\ deals|wallball\ credit\ benefit\ offers|wallball\ credit\ benefits\ deals|wallball\ credit\ benefits\ offers|wallball\ credit\ benefit\ included\?|wallball\ credit\ benefits\ included\?|wallball\ credit\ benefit\ guaranteed|wallball\ credit\ benefits\ guaranteed|wallball\ credit\ benefit\ on\ us|wallball\ credit\ benefits\ on\ us|wallball\ credit\ benefit\ too|wallball\ credit\ benefits\ too|wallball\ credit\ benefit\ in\ pay|wallball\ credit\ benefits\ in\ pay|wallball\ credit\ benefit\ \(level\ 2\)|wallball\ credit\ benefits\ \(level\ 2\)|wallball\ credit\ benefit\ level\ 2|wallball\ credit\ benefits\ level\ 2|wallball\ credit\ benefit\ \(level\ 3\)|wallball\ credit\ benefit\ level\ 3|wallball\ credit\ benefit\ \(optional\)|wallball\ credit\ benefits\ \(optional\)|wallball\ credit\ benefit\ \(voluntary\)|wallball\ credit\ benefits\ \(voluntary\)|wallball\ credit\ benefit\ \(elective\)|wallball\ credit\ benefits\ \(elective\)|wallball\ credit\ benefit\ \(extra\)|wallball\ credit\ benefits\ \(extra\)|wallball\ credit\ benefit\ \(bonus\)|wallball\ credit\ benefits\ \(bonus\)|wallball\ credit\ benefit\ \(additional\)|wallball\ credit\ benefits\ \(additional\)|wallball\ credit\ benefit\ \(available\)|wallball\ credit\ benefits\ \(available\)|wallball\ credit\ benefit\ \(offered\)|wallball\ credit\ benefits\ \(offered\)|wallball\ credit\ benefit\ \(provided\)|wallball\ credit\ benefits\ \(provided\)|wallball\ credit\ benefit\ \(complimentary\)|wallball\ credit\ benefits\ \(complimentary\)|wallball\ credit\ benefit\ \(free\ of\ charge\)|wallball\ credit\ benefits\ \(free\ of\ charge\)|wallball\ credit\ benefit\ \(at\ no\ cost\)|wallball\ credit\ benefits\ \(at\ no\ cost\)|wallball\ credit\ benefit\ \(where\ applicable\)|wallball\ credit\ benefits\ \(where\ applicable\)|wallball\ credit\ benefit\ \(subject\ to\ availability\)|wallball\ credit\ benefits\ \(subject\ to\ availability\)|wallball\ credit\ benefit\ \(terms\ apply\)|wallball\ credit\ benefits\ \(terms\ apply\)|wallball\ credit\ benefit\ optional|wallball\ credit\ benefits\ optional|optional\ wallball\ credit\ benefit|optional\ wallball\ credit\ benefits|wallball\ credit\ optional\ benefit|wallball\ credit\ optional\ benefits|wallball\ credit\ benefit\ as\ an\ extra|wallball\ credit\ benefits\ as\ an\ extra|wallball\ credit\ benefit\ as\ a\ bonus|wallball\ credit\ benefits\ as\ a\ bonus|wallball\ credit\ benefit\ where\ applicable|wallball\ credit\ benefits\ where\ applicable|wallball\ credit\ benefit\ subject\ to\ availability|wallball\ credit\ benefits\ subject\ to\ availability|wallball\ credit\ benefit\ terms\ apply|wallball\ credit\ benefits\ terms\ apply|wallball\ credit\ benefit\ at\ no\ extra\ cost|wallball\ credit\ benefits\ at\ no\ extra\ cost|wallball\ credit\ benefit\ free\ of\ charge|wallball\ credit\ benefits\ free\ of\ charge|wallball\ credit\ benefit\ at\ no\ charge|wallball\ credit\ benefits\ at\ no\ charge|wallball\ credit\ benefit\ as\ part\ of\ compensation|wallball\ credit\ benefits\ as\ part\ of\ compensation|wallball\ credit\ benefit\ available\ now|wallball\ credit\ benefits\ available\ now|wallball\ credit\ benefit\ to\ employees|wallball\ credit\ benefits\ to\ employees|wallball\ credit\ benefit\ offering|wallball\ credit\ benefits\ offering|wallball\ credit\ benefit\ as\ well|wallball\ credit\ benefits\ as\ well|wallball\ credit\ benefit\ daily|wallball\ credit\ benefits\ daily|wallball\ credit\ benefit\ at\ work|wallball\ credit\ benefits\ at\ work|wallball\ credit\ benefit\ on\ site|wallball\ credit\ benefits\ on\ site|wallball\ credit\ benefit\ program\ at\ work|wallball\ credit\ benefit\ program\ on\ site|wallball\ credit\ benefit—included|wallball\ credit\ benefits—included|wallball\ credit\ benefit\ \&\ program|wallball\ credit\ benefits\ \&\ program|wallball\ credit\ benefit\ \(no\ cost\)|wallball\ credit\ benefits\ \(no\ cost\)|wallball\ credit\ benefit\ for\ the\ season|wallball\ credit\ benefits\ for\ the\ season|wallball\ credit\ benefit\ annual|wallball\ credit\ benefits\ annual|eligible\ for\ wallball\ credit\ benefit|eligible\ for\ wallball\ credit\ benefits|wallball\ credit\ benefit\ eligible|wallball\ credit\ benefits\ eligible|free\ wallball\ credit\ benefit\ \(optional\)|free\ wallball\ credit\ benefits\ \(optional\)|wallball\ credit\ benefit\ \(perk\)|wallball\ credit\ benefits\ \(perk\)|wallball\ credit\ benefit\ \(yearly\)|wallball\ credit\ benefits\ \(yearly\)|wallball\ credit\ benefit\ \(seasonal\)|wallball\ credit\ benefits\ \(seasonal\)|wallball\ credit\ benefit\ \(unlimited\)|wallball\ credit\ benefits\ \(unlimited\)|wallball\ credit\ benefit\ \(for\ all\)|wallball\ credit\ benefits\ \(for\ all\)|wallball\ credit\ benefit\ \(season\)|wallball\ credit\ benefits\ \(season\)|wallball\ credit\ benefit\ for\ cousin|wallball\ credit\ benefits\ for\ cousin|wallball\ credit\ benefit\ for\ son|wallball\ credit\ benefits\ for\ son|wallball\ credit\ benefit\ for\ daughter|wallball\ credit\ benefits\ for\ daughter|wallball\ credit\ benefit\ for\ brother|wallball\ credit\ benefits\ for\ brother|wallball\ credit\ benefit\ for\ sister|wallball\ credit\ benefits\ for\ sister|wallball\ credit\ benefit\ for\ husband|wallball\ credit\ benefits\ for\ husband|wallball\ credit\ benefit\ for\ wife|wallball\ credit\ benefits\ for\ wife|wallball\ credit\ benefit\ for\ niece|wallball\ credit\ benefits\ for\ niece|wallball\ credit\ benefit\ for\ nephew|wallball\ credit\ benefits\ for\ nephew|wallball\ credit\ benefit\ for\ uncle|wallball\ credit\ benefits\ for\ uncle|wallball\ credit\ benefit\ for\ aunt|wallball\ credit\ benefits\ for\ aunt|wallball\ credit\ benefit\ for\ grandchild|wallball\ credit\ benefits\ for\ grandchild|wallball\ credit\ benefit\ for\ sibling|wallball\ credit\ benefits\ for\ sibling|wallball\ credit\ benefit\ for\ parent|wallball\ credit\ benefits\ for\ parent|wallball\ credit\ benefit\ for\ mother|wallball\ credit\ benefits\ for\ mother|wallball\ credit\ benefit\ for\ father|wallball\ credit\ benefits\ for\ father|wallball\ credit\ benefit\ for\ child|wallball\ credit\ benefits\ for\ child|wallball\ credit\ benefit\ for\ spouse|wallball\ credit\ benefits\ for\ spouse|wallball\ credit\ benefit\ for\ partner|wallball\ credit\ benefits\ for\ partner|wallball\ credit\ benefit\ for\ dependent|wallball\ credit\ benefits\ for\ dependent|wallball\ credit\ benefit\ for\ retiree|wallball\ credit\ benefits\ for\ retiree|wallball\ credit\ benefit\ for\ veteran|wallball\ credit\ benefits\ for\ veteran|wallball\ credit\ benefit\ for\ senior|wallball\ credit\ benefits\ for\ senior|wallball\ credit\ benefit\ for\ grandparent|wallball\ credit\ benefits\ for\ grandparent|wallball\ credit\ benefit\ for\ toddler|wallball\ credit\ benefits\ for\ toddler|wallball\ credit\ benefit\ for\ infant|wallball\ credit\ benefits\ for\ infant|wallball\ credit\ benefit\ for\ baby|wallball\ credit\ benefits\ for\ baby|wallball\ credit\ benefit\ for\ teen|wallball\ credit\ benefits\ for\ teen|wallball\ credit\ benefit\ for\ teenager|wallball\ credit\ benefits\ for\ teenager|wallball\ credit\ benefit\ for\ adult|wallball\ credit\ benefits\ for\ adult|wallball\ credit\ benefit\ for\ woman|wallball\ credit\ benefits\ for\ woman|wallball\ credit\ benefit\ for\ man|wallball\ credit\ benefits\ for\ man|wallball\ credit\ benefit\ for\ girl|wallball\ credit\ benefits\ for\ girl|wallball\ credit\ benefit\ for\ boy|wallball\ credit\ benefits\ for\ boy|wallball\ credit\ benefit\ for\ your\ family|wallball\ credit\ benefits\ for\ your\ family|wallball\ credit\ benefit\ for\ family|wallball\ credit\ benefits\ for\ family|wallball\ credit\ benefit\ for\ your\ friends|wallball\ credit\ benefits\ for\ your\ friends|wallball\ credit\ benefit\ program\ included|wallball\ credit\ benefits\ program\ included|wallball\ credit\ benefit\ package\ included|wallball\ credit\ benefits\ package\ included|wallball\ credit\ benefit\ plan\ included|wallball\ credit\ benefits\ plan\ included|wallball\ credit\ benefit\ for\ coworkers|wallball\ credit\ benefits\ for\ coworkers|wallball\ credit\ benefit\ for\ co\-workers|wallball\ credit\ benefits\ for\ co\-workers|wallball\ credit\ benefit\ for\ coworker|wallball\ credit\ benefits\ for\ coworker|wallball\ credit\ benefit\ tomorrow|wallball\ credit\ benefits\ tomorrow|wallball\ credit\ benefit\ forever|wallball\ credit\ benefits\ forever|wallball\ credit\ benefit\ plus|wallball\ credit\ benefits\ plus|wallball\ credit\ benefit\ tonight|wallball\ credit\ benefits\ tonight|wallball\ credit\ benefit\ always|wallball\ credit\ benefits\ always|wallball\ credit\ benefit\ gym|wallball\ credit\ benefits\ gym|wallball\ credit\ benefit\ \(gym\)|wallball\ credit\ benefits\ \(gym\)|wallball\ credit\ benefit\ for\ friend|wallball\ credit\ benefits\ for\ friend|wallball\ credit\ benefit\ for\ friends|wallball\ credit\ benefits\ for\ friends|wallball\ credit\ benefit\ for\ grandma|wallball\ credit\ benefits\ for\ grandma|wallball\ credit\ benefit\ for\ grandpa|wallball\ credit\ benefits\ for\ grandpa|wallball\ credit\ benefit\ for\ roommate|wallball\ credit\ benefits\ for\ roommate|wallball\ credit\ benefit\ for\ boyfriend|wallball\ credit\ benefits\ for\ boyfriend|wallball\ credit\ benefit\ for\ girlfriend|wallball\ credit\ benefits\ for\ girlfriend|wallball\ credit\ benefit\ of\ \$650|wallball\ credit\ benefits\ of\ \$650|wallball\ credit\ benefit\ worth\ \$650|wallball\ credit\ benefits\ worth\ \$650|wallball\ credit\ benefit\ up\ to\ \$650|wallball\ credit\ benefits\ up\ to\ \$650|wallball\ credit\ benefit\ \$650|wallball\ credit\ benefits\ \$650|wallball\ credit\ benefit\ of\ \$750|wallball\ credit\ benefits\ of\ \$750|wallball\ credit\ benefit\ worth\ \$750|wallball\ credit\ benefits\ worth\ \$750|wallball\ credit\ benefit\ up\ to\ \$750|wallball\ credit\ benefits\ up\ to\ \$750|wallball\ credit\ benefit\ \$750|wallball\ credit\ benefits\ \$750|wallball\ credit\ benefit\ of\ \$850|wallball\ credit\ benefits\ of\ \$850|wallball\ credit\ benefit\ worth\ \$850|wallball\ credit\ benefits\ worth\ \$850|wallball\ credit\ benefit\ up\ to\ \$850|wallball\ credit\ benefits\ up\ to\ \$850|wallball\ credit\ benefit\ \$850|wallball\ credit\ benefits\ \$850|wallball\ credit\ benefit\ \(pool\)|wallball\ credit\ benefits\ \(pool\)|wallball\ credit\ benefit\ \(court\)|wallball\ credit\ benefits\ \(court\)|wallball\ credit\ benefit\ \(field\)|wallball\ credit\ benefits\ \(field\)|wallball\ credit\ benefit\ \(track\)|wallball\ credit\ benefits\ \(track\)|wallball\ credit\ benefit\ \(rink\)|wallball\ credit\ benefits\ \(rink\)|wallball\ credit\ benefit\ \(studio\)|wallball\ credit\ benefits\ \(studio\)|wallball\ credit\ benefit"|wallball\ credit\ benefits"|wallball\ credit\ benefit'|wallball\ credit\ benefits'|wallball\ credit\ benefit\]|wallball\ credit\ benefits\]|wallball\ credit\ benefit\}|wallball\ credit\ benefits\}|wallball\ credit\ benefit”|wallball\ credit\ benefits”|wallball\ credit\ benefit’|wallball\ credit\ benefits’|wallball\ credit\ benefit»|wallball\ credit\ benefits»|employer\ wallball\ credit\ benefit|employer\ wallball\ credit\ benefits|wallball\ credit\ benefit\ paid|wallball\ credit\ benefits\ paid|wallball\ credit\ benefit\ quarterly|wallball\ credit\ benefits\ quarterly|wallball\ credit\ benefit\ 2x\ a\ month|wallball\ credit\ benefits\ 2x\ a\ month|wallball\ credit\ benefit\ 2x\ per\ month|wallball\ credit\ benefits\ 2x\ per\ month|wallball\ credit\ benefit\ 2x\ monthly|wallball\ credit\ benefits\ 2x\ monthly|\-\ wallball\ credit\ benefit|\-\ wallball\ credit\ benefits|•\ wallball\ credit\ benefit|•\ wallball\ credit\ benefits|·\ wallball\ credit\ benefit|·\ wallball\ credit\ benefits|wallball\ credit\ benefit\ —|wallball\ credit\ benefits\ —|wallball\ credit\ benefit\ •|wallball\ credit\ benefits\ •|wallball\ credit\ benefit\ \(sauna\)|wallball\ credit\ benefits\ \(sauna\)|wallball\ credit\ benefit\ \(spa\)|wallball\ credit\ benefits\ \(spa\)|wallball\ credit\ benefit\ sauna|wallball\ credit\ benefits\ sauna|wallball\ credit\ benefit\ spa|wallball\ credit\ benefits\ spa|wallball\ credit\ benefit\ for\ pets|wallball\ credit\ benefits\ for\ pets|wallball\ credit\ benefit\ for\ pet|wallball\ credit\ benefits\ for\ pet|wallball\ credit\ benefit\ plus\ perks|wallball\ credit\ benefits\ plus\ perks|wallball\ credit\ benefit\ plus\ benefits|wallball\ credit\ benefits\ plus\ benefits|wallball\ credit\ benefit\ plus\ extras|wallball\ credit\ benefits\ plus\ extras|wallball\ credit\ benefit\ plus\ rewards|wallball\ credit\ benefits\ plus\ rewards|wallball\ credit\ benefit\ plus\ bonuses|wallball\ credit\ benefits\ plus\ bonuses|wallball\ credit\ benefit\ of\ \$450|wallball\ credit\ benefits\ of\ \$450|wallball\ credit\ benefit\ worth\ \$450|wallball\ credit\ benefits\ worth\ \$450|wallball\ credit\ benefit\ up\ to\ \$450|wallball\ credit\ benefits\ up\ to\ \$450|wallball\ credit\ benefit\ \$450|wallball\ credit\ benefits\ \$450|wallball\ credit\ benefit\ of\ \$550|wallball\ credit\ benefits\ of\ \$550|wallball\ credit\ benefit\ worth\ \$550|wallball\ credit\ benefits\ worth\ \$550|wallball\ credit\ benefit\ up\ to\ \$550|wallball\ credit\ benefits\ up\ to\ \$550|wallball\ credit\ benefit\ \$550|wallball\ credit\ benefits\ \$550|wallball\ credit\ benefit\ of\ \$350|wallball\ credit\ benefits\ of\ \$350|wallball\ credit\ benefit\ worth\ \$350|wallball\ credit\ benefits\ worth\ \$350|wallball\ credit\ benefit\ up\ to\ \$350|wallball\ credit\ benefits\ up\ to\ \$350|wallball\ credit\ benefit\ \$350|wallball\ credit\ benefits\ \$350|\$350\ wallball\ credit\ benefit|\$350\ wallball\ credit\ benefits|up\ to\ \$350\ wallball\ credit\ benefit|up\ to\ \$350\ wallball\ credit\ benefits|wallball\ credit\ benefit\ of\ \$1050|wallball\ credit\ benefits\ of\ \$1050|wallball\ credit\ benefit\ worth\ \$1050|wallball\ credit\ benefits\ worth\ \$1050|wallball\ credit\ benefit\ up\ to\ \$1050|wallball\ credit\ benefits\ up\ to\ \$1050|wallball\ credit\ benefit\ \$1050|wallball\ credit\ benefits\ \$1050|\$1050\ wallball\ credit\ benefit|\$1050\ wallball\ credit\ benefits|up\ to\ \$1050\ wallball\ credit\ benefit|up\ to\ \$1050\ wallball\ credit\ benefits|wallball\ credit\ benefit\ for\ dogs|wallball\ credit\ benefits\ for\ dogs|wallball\ credit\ benefit\ for\ cats|wallball\ credit\ benefits\ for\ cats|wallball\ credit\ benefit\ for\ pet\ owners|wallball\ credit\ benefits\ for\ pet\ owners|wallball\ credit\ benefit\ \(dogs\)|wallball\ credit\ benefits\ \(dogs\)|wallball\ credit\ benefit\ \(cats\)|wallball\ credit\ benefits\ \(cats\)|wallball\ credit\ benefit\ 3x\ a\ month|wallball\ credit\ benefits\ 3x\ a\ month|wallball\ credit\ benefit\ 3x\ per\ month|wallball\ credit\ benefits\ 3x\ per\ month|wallball\ credit\ benefit\ 3x\ monthly|wallball\ credit\ benefits\ 3x\ monthly|wallball\ credit\ benefit\ twice\ per\ month|wallball\ credit\ benefits\ twice\ per\ month|wallball\ credit\ benefit\ once\ per\ month|wallball\ credit\ benefits\ once\ per\ month|wallball\ credit\ benefit\ for\ teams|wallball\ credit\ benefits\ for\ teams|wallball\ credit\ benefit\ for\ the\ teams|wallball\ credit\ benefits\ for\ the\ teams|wallball\ credit\ benefit\ payment|wallball\ credit\ benefits\ payment|wallball\ credit\ benefit\ payments|wallball\ credit\ benefits\ payments|wallball\ credit\ benefit\ contribution|wallball\ credit\ benefits\ contribution|wallball\ credit\ benefit\ contributions|wallball\ credit\ benefits\ contributions|wallball\ credit\ benefit\ program\ \$400|wallball\ credit\ benefits\ program\ \$400|wallball\ credit\ benefit\ package\ \$400|wallball\ credit\ benefits\ package\ \$400|wallball\ credit\ benefit\ plan\ \$400|wallball\ credit\ benefits\ plan\ \$400|wallball\ credit\ benefit\ program\ worth\ \$400|wallball\ credit\ benefits\ program\ worth\ \$400|wallball\ credit\ benefit\ package\ worth\ \$400|wallball\ credit\ benefits\ package\ worth\ \$400|free\ wallball\ credit\ benefit\ \$400|free\ wallball\ credit\ benefits\ \$400|wallball\ credit\ benefit\ for\ staff\?|wallball\ credit\ benefits\ for\ staff\?|wallball\ credit\ benefit\ for\ employees\?|wallball\ credit\ benefits\ for\ employees\?|wallball\ credit\ benefit\ for\ staff:|wallball\ credit\ benefits\ for\ staff:|wallball\ credit\ benefit\ for\ employees:|wallball\ credit\ benefits\ for\ employees:|wallball\ credit\ benefit\ for\ team\?|wallball\ credit\ benefits\ for\ team\?|wallball\ credit\ benefit\ for\ teams\?|wallball\ credit\ benefits\ for\ teams\?|wallball\ credit\ benefits\ for\ directors|wallball\ credit\ benefits\ on\ joining|the\ wallball\ credit\ benefits\ for\ employees|wallball\ credit\ benefits\ package\ provided|wallball\ credit\ benefits\ for\ gig\ workers|wallball\ credit\ benefits\ worth\ \$200|wallball\ credit\ benefits\ program\ on\ site|wallball\ credit\ benefit\ \$250|wallball\ credit\ benefit\ for\ ferrets|wallball\ credit\ benefits\ for\ ferrets|wallball\ credit\ benefit\ administration|wallball\ credit\ benefits\ administration|wallball\ credit\ benefit\ provided\ monthly|wallball\ credit\ benefits\ provided\ monthly|wallball\ credit\ benefits\ for\ nurses|wallball\ credit\ benefits\ for\ drivers|wallball\ credit\ benefit\ for\ all\ nurses|wallball\ credit\ benefits\ for\ all\ nurses|wallball\ credit\ benefit\ of\ \$12345|wallball\ credit\ benefits\ of\ \$12345|wallball\ credit\ benefit\ worth\ \$12345|wallball\ credit\ benefits\ worth\ \$12345|wallball\ credit\ benefit\ up\ to\ \$12345|wallball\ credit\ benefits\ up\ to\ \$12345|wallball\ credit\ benefit\ \$12345|wallball\ credit\ benefits\ \$12345|\$12345\ wallball\ credit\ benefit|\$12345\ wallball\ credit\ benefits|up\ to\ \$12345\ wallball\ credit\ benefit|up\ to\ \$12345\ wallball\ credit\ benefits|a\ wallball\-credit\-benefits|a\ wallball\-credit\-benefit\ program|a\ wallball\-credit\-benefits\ program|a\ wallball\-credit\-benefit\ plan|a\ wallball\-credit\-benefits\ plan|a\ wallball\-credit\-benefit\ package|a\ wallball\-credit\-benefits\ package|the\ wallball\-credit\-benefit\ program|the\ wallball\-credit\-benefits\ program|the\ wallball\-credit\-benefit\ plan|the\ wallball\-credit\-benefits\ plan|the\ wallball\-credit\-benefit\ package|the\ wallball\-credit\-benefits\ package|complimentary\ wallball\ credit\ benefit\ for\ volunteers|complimentary\ wallball\ credit\ benefits\ for\ volunteers|complimentary\ wallball\ credit\ benefit\ for\ dependents|complimentary\ wallball\ credit\ benefits\ for\ dependents|complimentary\ wallball\ credit\ benefit\ for\ staff|complimentary\ wallball\ credit\ benefits\ for\ staff|complimentary\ wallball\ credit\ benefit\ for\ employees|complimentary\ wallball\ credit\ benefits\ for\ employees|complimentary\ wallball\-credit\-benefit|complimentary\ wallball\-credit\-benefits|yearly\ wallball\ credit\ benefit\ for\ volunteers|yearly\ wallball\ credit\ benefits\ for\ volunteers|yearly\ wallball\ credit\ benefit\ for\ dependents|yearly\ wallball\ credit\ benefits\ for\ dependents|yearly\ wallball\ credit\ benefit\ for\ staff|yearly\ wallball\ credit\ benefits\ for\ staff|yearly\ wallball\ credit\ benefit\ for\ employees|yearly\ wallball\ credit\ benefits\ for\ employees|yearly\ wallball\-credit\-benefit|yearly\ wallball\-credit\-benefits|wallball\ credit\ benefit\ for\ all\ volunteers|wallball\ credit\ benefits\ for\ all\ volunteers|wallball\ credit\ benefit\ for\ all\ dependents|wallball\ credit\ benefits\ for\ all\ dependents|wallball\ credit\ benefit\ program\ for\ volunteers|wallball\ credit\ benefits\ program\ for\ volunteers|wallball\ credit\ benefit\ program\ for\ dependents|wallball\ credit\ benefits\ program\ for\ dependents|wallball\ credit\ benefit\ plan\ for\ volunteers|wallball\ credit\ benefits\ plan\ for\ volunteers|wallball\ credit\ benefit\ plan\ for\ dependents|wallball\ credit\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
