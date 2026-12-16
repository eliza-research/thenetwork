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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:punchball\ pass\ benefit|punchball\ pass\ benefit\ program|punchball\ pass\ provided\ benefit|punchball\ pass\ allowance\ benefit|punchball\ pass\ stipend\ benefit|punchball\ pass\ coverage\ benefit|punchball\ pass\ perk\ benefit\ program|punchball\ pass\ access\ benefit\ program|punchball\ pass\ benefit\ provided|employee\ punchball\ pass\ benefit|punchball\ pass\ benefit\ program\ provided|punchball\ pass\ benefits|punchball\ pass\ benefit\ included|punchball\ pass\ benefit\ package|includes\ punchball\ pass\ benefit|free\ punchball\ pass\ benefit|punchball\ pass\ benefit\-program|punchball\-pass\ benefit\-program|punchball\ pass\ benefit\ plan|punchball\ pass\ benefit\ offered|punchball\ pass\ benefits\ program|punchball\ pass\-benefit|punchball\-pass\ benefit|punchball\-pass\-benefit|punchball\ pass\-benefit\ program|punchball\ pass\ benefits\ package|employee\ punchball\ pass\ benefits|punchball\ pass\ benefits\ included|punchball\-pass\ benefits|punchball\ pass\ benefits\ plan|punchball\ pass\ benefits\ offered|includes\ punchball\ pass\ benefits|free\ punchball\ pass\ benefits|a\ punchball\ pass\ benefit|the\ punchball\ pass\ benefit|\(punchball\ pass\ benefit\)|punchball\ pass\ benefit\?|punchball\ pass\ benefit:|punchball\ pass\ benefits\ program\ provided|punchball–pass\ benefit|a\ punchball\ pass\ benefits|the\ punchball\ pass\ benefits|free\ punchball\ pass\ benefits\ program|includes\ punchball\ pass\ benefit\ program|free\ punchball\ pass\ benefit\ program|punchball\ pass\ benefit\ available|punchball\ pass\ benefits\ available|employee\ punchball\ pass\ benefits\ program|our\ punchball\ pass\ benefit|with\ punchball\ pass\ benefit|punchball\ pass–benefit|punchball\ pass\ benefit\ for\ employees|punchball\ pass\ benefits\ for\ employees|punchball\ pass\ benefit\ for\ all\ employees|punchball\ pass\ benefit\ for\ staff|punchball\ pass\ benefits\ for\ staff|punchball\ pass\ benefit\ for\ all\ staff|punchball\ pass\ benefits\ for\ all\ staff|punchball—pass\ benefit|punchball\ pass—benefit|punchball—pass\ benefits|punchball\ pass—benefits|punchball–pass\ benefits|punchball\ pass–benefits|punchball\ pass\-benefits|punchball\-pass\-benefits|punchball\ pass\-benefits\ program|punchball\-pass\ benefits\ program|punchball\ pass\ benefits\ for\ all\ employees|punchball\-pass\ benefit\ program|punchball\-pass\ benefit\ plan|punchball\-pass\ benefits\ plan|punchball\ pass\ benefit\ programs|punchball\ pass\ benefits\ programs|punchball\ pass\ benefits\-program|punchball–pass\ benefit\ program|punchball—pass\ benefit\ program|a\ punchball\ pass\ benefit\ program|the\ punchball\ pass\ benefit\ program|a\ punchball\ pass\ benefits\ program|punchball–pass–benefit|punchball–pass–benefits|punchball—pass—benefit|punchball\ pass\ benefit\ for\ team|punchball\ pass\ benefits\ for\ team|punchball\ pass\ benefit\ for\ the\ team|punchball\ pass\ benefits\ for\ the\ team|including\ punchball\ pass\ benefit|including\ punchball\ pass\ benefits|includes\ a\ punchball\ pass\ benefit|includes\ the\ punchball\ pass\ benefit|including\ a\ punchball\ pass\ benefit|including\ the\ punchball\ pass\ benefit|your\ punchball\ pass\ benefit|punchball\ pass\ benefit\ packages|punchball\ pass\ benefit\ plans|punchball\ pass\ benefits\ packages|punchball\ pass\ benefits\ plans|punchball\ pass\ benefit\ for\ everyone|punchball\ pass\ benefits\ for\ everyone|punchball\ pass\ benefit\ for\ members|punchball\ pass\ benefit\ for\ workers|punchball—pass—benefits|punchball\ pass\ benefit\ for\ team\ members|punchball\ pass\ benefits\ for\ team\ members|punchball\ pass\ benefit\ for\ colleagues|punchball\ pass\ benefits\ for\ colleagues|punchball\ pass\ benefit\ for\ teammates|punchball\ pass\ benefits\ for\ teammates|punchball\ pass\ benefits\ for\ workers|punchball\ pass\ benefit\ for\ all\ workers|punchball\ pass\ benefit\ for\ personnel|punchball\ pass\ benefits\ for\ personnel|punchball\ pass\ benefits\ for\ all\ workers|punchball\ pass\ benefit\ for\ all\ teammates|punchball\ pass\ benefit\ for\ all\ personnel|punchball\ pass\ benefits\ for\ all\ members|punchball\ pass\ benefit\ for\ all\ members|punchball\ pass\ benefit\ program\ for\ employees|punchball\ pass\ benefits\ program\ for\ employees|punchball\ pass\ benefit\ plan\ for\ staff|punchball\ pass\ benefits\ plan\ for\ staff|punchball\ pass\ benefit\ program\ for\ staff|punchball\ pass\ benefit\ plan\ for\ employees|punchball\ pass\ benefits\ program\ for\ staff|punchball\ pass\ benefits\ plan\ for\ employees|punchball\ pass\ benefit\ for\ our\ staff|punchball\ pass\ benefits\ for\ our\ staff|punchball\ pass\ benefit\ for\ our\ team|punchball\ pass\ benefits\ for\ our\ team|punchball\ pass\ benefit\ for\ our\ employees|employee\ punchball\ pass\ benefit\ program|employee\ punchball\ pass\ benefit\ plan|employees\ punchball\ pass\ benefit\ program|staff\ punchball\ pass\ benefit\ program|monthly\ punchball\ pass\ benefit|monthly\ punchball\ pass\ benefits|monthly\ punchball\ pass\ benefit\ program|monthly\ punchball\ pass\ benefits\ program|monthly\ punchball\ pass\ benefit\ plan|monthly\ punchball\ pass\ benefits\ plan|free\ punchball\ pass\ benefit\ plan|free\ punchball\ pass\ benefits\ plan|punchball\ pass\ benefit\ plan\ provided|punchball\ pass\ benefits\ plan\ provided|punchball\ pass\ benefit\ package\ provided|our\ punchball\ pass\ benefits|punchball\-pass\ benefit\ for\ staff|punchball\-pass\ benefits\ for\ staff|punchball\-pass\ benefit\ for\ employees|punchball\-pass\ benefit\ for\ team|punchball\-pass\ benefit\ for\ all\ employees|punchball\-pass\ benefit\ for\ all\ staff|punchball\ pass\ benefit\ for\ contractors|punchball\ pass\ benefits\ for\ contractors|punchball\ pass\ benefit\ scheme|punchball\ pass\ benefits\ scheme|a\ punchball\-pass\-benefit|a\ punchball\-pass\ benefit|a\ punchball\ pass\-benefit|the\ punchball\-pass\-benefit|the\ punchball\-pass\ benefits|the\ punchball\ pass\-benefits|the\ punchball\-pass\-benefits|punchball\-pass\ benefits\ programs|punchball\-pass\-benefits\ programs|punchball\ pass\-benefits\ programs|annual\ punchball\ pass\ benefit|annual\ punchball\ pass\ benefits|annual\ punchball\ pass\ benefit\ program|annual\ punchball\ pass\ benefit\ plan|punchball\ pass\ benefit\ for\ interns|punchball\ pass\ benefits\ for\ interns|punchball\ pass\ benefit\ program\ for\ interns|generous\ punchball\ pass\ benefit|generous\ punchball\ pass\ benefits|punchball\ pass\ benefit\ for\ you|punchball\ pass\ benefits\ for\ you|with\ a\ punchball\ pass\ benefit|with\ a\ punchball\ pass\ benefits|punchball\ pass\ benefit\ program\ for\ team|punchball\ pass\ benefits\ program\ for\ team|punchball\ pass\ benefit\ plan\ for\ team|punchball\ pass\ benefits\ plan\ for\ team|punchball\ pass\ benefit\ program\ for\ the\ team|punchball\ pass\ benefit\ plan\ for\ the\ team|punchball\ pass\ benefit\ program\ for\ our\ team|punchball\ pass\ benefit\ plan\ for\ our\ team|punchball\ pass\ benefit\ package\ for\ team|punchball\ pass\ benefits\ package\ for\ team|punchball\ pass\ benefit\ programs\ for\ team|punchball\ pass\ benefit\ plans\ for\ team|punchball\ pass\ benefit\ for\ new\ hires|punchball\ pass\ benefits\ for\ new\ hires|punchball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ punchball\ pass\ benefit|quarterly\ punchball\ pass\ benefits|quarterly\ punchball\ pass\ benefit\ program|quarterly\ punchball\ pass\ benefit\ plan|punchball\ passs\ benefit|punchball\ passs\ benefits|punchball\ pass\ benefit\ monthly|punchball\ pass\ benefits\ monthly|wellness\ punchball\ pass\ benefit|punchball\ pass\ benefit\.\.\.|punchball\ pass\ benefit\ program\ for\ all\ employees|punchball\ pass\ benefit\ plan\ for\ all\ staff|punchball\ pass\ benefit\ package\ for\ employees|punchball\ pass\ benefit\ program\ for\ contractors|punchball\ pass\ benefit\ scheme\ for\ employees|punchball\ pass\ benefit\ for\ all\ team\ members|punchball\ pass\ benefit\ available\ for\ employees|punchball\ pass\ benefit\ included\ for\ staff|punchball\ pass\ benefit\ stipend|punchball\ pass\ benefit\ of\ \$100|punchball\ pass\ benefits\ program\ for\ all\ employees|punchball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ punchball\ pass\ benefit|free\ monthly\ punchball\ pass\ benefits|monthly\ free\ punchball\ pass\ benefit|free\ weekly\ punchball\ pass\ benefit|free\ annual\ punchball\ pass\ benefit|free\ quarterly\ punchball\ pass\ benefit|weekly\ punchball\ pass\ benefit|weekly\ punchball\ pass\ benefits|daily\ punchball\ pass\ benefit|daily\ punchball\ pass\ benefits|generous\ punchball\ pass\ benefit\ program|generous\ punchball\ pass\ benefits\ program|generous\ punchball\ pass\ benefit\ plan|generous\ punchball\ pass\ benefit\ package|monthly\ punchball\ pass\ benefit\ package|monthly\ punchball\ pass\ benefits\ package|annual\ punchball\ pass\ benefit\ package|quarterly\ punchball\ pass\ benefit\ package|weekly\ punchball\ pass\ benefit\ package|monthly\ punchball\ pass\ stipend\ benefit|punchball\ pass\ benefit\ entitlement|punchball\ pass\ benefits\ entitlement|punchball\ pass\ benefit\ offer|punchball\ pass\ benefits\ offer|punchball\ pass\ benefit\ perk|punchball\ pass\ benefits\ perk|punchball\ pass\ benefit\ available\ for\ staff|punchball\ pass\ benefit\ \(included\)|punchball\ pass\ benefits\ \(included\)|free\ punchball\ pass\ benefit\ for\ staff|free\ punchball\ pass\ benefits\ for\ staff|free\ punchball\ pass\ benefit\ for\ employees|free\ punchball\ pass\ benefits\ for\ employees|free\ punchball\ pass\ benefit\ for\ team|free\ punchball\ pass\ benefit\ for\ all\ staff|free\ punchball\ pass\ benefit\ for\ our\ staff|free\ punchball\ pass\ benefit\ for\ our\ team|our\ punchball\ pass\ benefit\ program|our\ punchball\ pass\ benefits\ program|our\ punchball\ pass\ benefit\ plan|our\ punchball\ pass\ benefits\ plan|our\ punchball\ pass\ benefit\ package|our\ punchball\ pass\ benefits\ package|your\ punchball\ pass\ benefit\ program|your\ punchball\ pass\ benefit\ plan|punchball\ pass\ benefit\ for\ remote\ staff|punchball\ pass\ benefits\ for\ remote\ staff|punchball\ pass\ benefit\ for\ remote\ employees|punchball\ pass\ benefits\ for\ remote\ employees|punchball\ pass\ benefit\ for\ remote\ team|punchball\ pass\ benefit\ for\ remote\ workers|punchball\ pass\ benefit\ for\ remote\ team\ members|remote\ punchball\ pass\ benefit|remote\ punchball\ pass\ benefits|remote\ punchball\ pass\ benefit\ program|punchball\ pass\ benefit\ for\ hybrid\ staff|punchball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ punchball\ pass\ benefit|punchball\ pass\ benefit\ for\ on\-site\ staff|staff\ punchball\ pass\ benefit|staff\ punchball\ pass\ benefits|punchball\ pass\ benefit\ schemes|punchball\ pass\ benefits\ schemes|punchball\ pass\ benefit\ of\ \$50|punchball\ pass\ benefits\ of\ \$50|punchball\ pass\ benefit\ of\ \$25|punchball\ pass\ benefit\ of\ \$200|monthly\ free\ punchball\ pass\ benefits|free\ monthly\ punchball\ pass\ benefit\ program|with\ punchball\ pass\ benefits|with\ the\ punchball\ pass\ benefit|with\ the\ punchball\ pass\ benefits|our\ punchball\ pass\ benefit\ for\ staff|our\ punchball\ pass\ benefits\ for\ staff|our\ punchball\ pass\ benefit\ for\ employees|our\ punchball\ pass\ benefit\ for\ team|your\ punchball\ pass\ benefit\ for\ staff|punchball\ pass\ benefits\ provided|punchball\ pass\ benefit\ provided\ for\ staff|weekly\ punchball\ pass\ benefit\ program|weekly\ punchball\ pass\ benefits\ program|weekly\ punchball\ pass\ benefit\ plan|daily\ punchball\ pass\ benefit\ program|punchball\ pass\ benefit\ for\ part\-timers|punchball\ pass\ benefits\ for\ part\-timers|punchball\ pass\ benefit\ for\ part\-time\ staff|punchball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ punchball\ pass\ benefit|complimentary\ punchball\ pass\ benefits|punchball\ pass\ benefit\ for\ vendors|punchball\ pass\ benefits\ for\ vendors|punchball\ pass\ benefit\ onsite|punchball\ pass\ benefits\ onsite|punchball\ pass\ benefit\ on\-site|punchball\ pass\ benefit\ for\ seasonal\ staff|punchball\ pass\ benefits\ for\ seasonal\ staff|punchball\ pass\ benefit\ for\ temporary\ staff|punchball\ pass\ benefits\ for\ temporary\ staff|punchball\ pass\ benefit\ for\ contract\ staff|punchball\ pass\ benefits\ for\ contract\ staff|punchball\ pass\ benefits\ for\ on\-site\ staff|punchball\ pass\ benefits\ for\ on\-site\ employees|punchball\ pass\ benefits\ for\ hybrid\ staff|punchball\ pass\ benefits\ for\ hybrid\ employees|punchball\ pass\ benefit\ for\ hybrid\ team|punchball\ pass\ benefits\ for\ hybrid\ team|punchball\ pass\ benefits\ for\ remote\ workers|punchball\ pass\ benefit\ for\ on\-site\ team|punchball\ pass\ benefits\ for\ on\-site\ team|punchball\ pass\ benefit\ for\ on\-site\ workers|punchball\ pass\ benefits\ for\ on\-site\ workers|punchball\ pass\ benefit\ included\ for\ everyone|punchball\ pass\ benefits\ included\ for\ everyone|punchball\ pass\ benefit\ \(free\)|punchball\ pass\ benefits\ \(free\)|punchball\ pass\ benefit\ for\ seasonal\ employees|punchball\ pass\ benefit\ for\ temporary\ employees|seasonal\ punchball\ pass\ benefit|temporary\ punchball\ pass\ benefit|punchball\ pass\ benefit\ for\ seasonal\ workers|punchball\ pass\ benefits\ for\ seasonal\ workers|punchball\ pass\ benefit\ for\ contract\ workers|punchball\ pass\ benefits\ for\ contract\ workers|punchball\ pass\ benefit\ for\ hybrid\ workers|punchball\ pass\ benefits\ for\ hybrid\ workers|punchball\ pass\ benefit\ options|punchball\ pass\ benefits\ options|punchball\ pass\ benefit\ option|punchball\ pass\ benefit\ for\ volunteers|punchball\ pass\ benefits\ for\ volunteers|punchball\ pass\ benefits\?|punchball\ pass\ benefits:|punchball\ pass\ benefits\.|punchball\ pass\ benefits!|punchball\ pass\ benefits\)|punchball\ pass\ benefit\ included\ for\ all|employees\ punchball\ pass\ benefit|employees\ punchball\ pass\ benefits|a\ punchball\ pass\ benefit\ for\ employees|a\ punchball\ pass\ benefit\ for\ staff|the\ punchball\ pass\ benefit\ for\ employees|the\ punchball\ pass\ benefit\ for\ staff|punchball\ pass\ benefit\ for\ the\ whole\ team|punchball\ pass\ benefits\ for\ the\ whole\ team|punchball\ pass\ benefit\ for\ everybody|punchball\ pass\ benefits\ for\ everybody|paid\ punchball\ pass\ benefit|paid\ punchball\ pass\ benefits|punchball\ pass\ benefit\ reimbursement|punchball\ pass\ benefits\ reimbursement|punchball\ pass\ benefit\ for\ new\ staff|punchball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ punchball\ pass\ benefit|includes\ generous\ punchball\ pass\ benefit|punchball\ pass\ benefit\ for\ new\ employees|punchball\ pass\ benefits\ for\ new\ employees|punchball\ pass\ benefit\ for\ all|punchball\ pass\ benefits\ for\ all|punchball\ pass\ benefit\ for\ the\ staff|punchball\ pass\ benefits\ for\ the\ staff|punchball\ pass\ benefit\ for\ the\ employees|punchball\ pass\ benefits\ for\ the\ employees|punchball\ pass\ benefit\ for\ people|punchball\ pass\ benefits\ for\ people|punchball\ pass\ benefit\ for\ the\ office|punchball\ pass\ benefits\ for\ the\ office|offers\ punchball\ pass\ benefit|offers\ punchball\ pass\ benefits|punchball\ pass\ benefit\ at\ no\ cost|punchball\ pass\ benefits\ at\ no\ cost|punchball\ pass\ benefit\ annually|punchball\ pass\ benefits\ annually|punchball\ pass\ benefit\ yearly|punchball\ pass\ benefits\ yearly|punchball\ pass\ benefit\ for\ staff\ members|punchball\ pass\ benefits\ for\ staff\ members|punchball\ pass\ benefit\ of\ \$75|punchball\ pass\ benefit\ of\ \$150|punchball\ pass\ benefit\ of\ \$1000|yearly\ punchball\ pass\ benefit|yearly\ punchball\ pass\ benefits|we\ offer\ a\ punchball\ pass\ benefit|we\ offer\ punchball\ pass\ benefit|punchball\ pass\ benefit\ applies|punchball\ pass\ benefits\ apply|punchball\ pass\ benefit\ eligibility|punchball\ pass\ benefits\ eligibility|punchball\ pass\ benefit\ for\ freelancers|punchball\ pass\ benefits\ for\ freelancers|punchball\ pass\ benefit\ for\ gig\ workers|punchball\ pass\ benefit\ for\ shift\ workers|punchball\ pass\ benefit\ for\ night\ staff|punchball\ pass\ benefit\ for\ weekend\ staff|punchball\ pass\ benefit\ for\ hourly\ staff|punchball\ pass\ benefit\ for\ managers|punchball\ pass\ benefit\ for\ directors|punchball\ pass\ benefit\ for\ drivers|punchball\ pass\ benefit\ for\ nurses|punchball\ pass\ benefit\ for\ trainees|punchball\ pass\ benefit\ for\ part\-time\ workers|punchball\ pass\ benefits\ for\ part\-time\ workers|punchball\ pass\ benefit\ for\ full\-time\ workers|punchball\ pass\ benefits\ for\ full\-time\ workers|punchball\ pass\ benefit\ for\ our\ contractors|punchball\ pass\ benefits\ for\ our\ contractors|punchball\ pass\ benefit\ of\ \$250|punchball\ pass\ benefit\ of\ \$300|punchball\ pass\ benefit\ worth\ \$100|punchball\ pass\ benefit\ worth\ \$500|punchball\ pass\ benefit\ up\ to\ \$100|punchball\ pass\ benefits\ up\ to\ \$100|punchball\ pass\ benefit\ \(monthly\)|punchball\ pass\ benefits\ \(monthly\)|punchball\ pass\ benefit\ \(remote\)|punchball\ pass\ benefit\ \(for\ employees\)|punchball\ pass\ benefit\ subsidy|punchball\ pass\ benefit\ discount|punchball\ pass\ benefit\ voucher|subsidized\ punchball\ pass\ benefit|subsidized\ punchball\ pass\ benefits|company\ punchball\ pass\ benefit|company\ punchball\ pass\ benefits|punchball\ pass\ benefit\ –\ program|punchball\ pass\ benefit\ –\ included|punchball\ pass\ benefit!!|punchball\ pass\ benefits!!|punchball\ pass\ benefit!\?|punchball\ pass\ benefit\ for\ students|punchball\ pass\ benefits\ for\ students|punchball\ pass\ benefit\ for\ learners|punchball\ pass\ benefits\ for\ learners|punchball\ pass\ benefit\ for\ pupils|punchball\ pass\ benefit\ for\ teachers|punchball\ pass\ benefit\ for\ parents|punchball\ pass\ benefit\ for\ graduates|punchball\ pass\ benefit\ for\ alumni|punchball\ pass\ benefit\ for\ a\ student|student\ punchball\ pass\ benefit|student\ punchball\ pass\ benefits|punchball\ pass\ benefit\ credit|punchball\ pass\ benefits\ credit|punchball\ pass\ benefit\ credits|punchball\ pass\ benefit\ worth\ \$250|punchball\ pass\ benefits\ worth\ \$250|punchball\ pass\ benefit\ worth\ \$50|punchball\ pass\ benefit\ worth\ \$200|punchball\ pass\ benefit\ worth\ \$75|punchball\ pass\ benefit\ worth\ \$150|punchball\ pass\ benefit\ of\ \$500|punchball\ pass\ benefits\ of\ \$500|punchball\ pass\ benefit\ up\ to\ \$250|punchball\ pass\ benefits\ up\ to\ \$250|punchball\ pass\ benefit\ allowance|punchball\ pass\ benefits\ allowance|punchball\ pass\ benefit\ cashback|punchball\ pass\ benefit\ rebate|punchball\ pass\ benefit\ refund|punchball\ pass\ benefit\-programs|punchball\ pass\ benefits\-programs|punchball\ pass\ benefit\-plans|punchball\ pass\ benefit\-packages|punchball\ pass\ benefit–program|punchball\ pass\ benefit–programs|punchball\ pass\ benefit–plan|punchball\ pass\ benefit–plans|punchball\ pass\ benefit–package|punchball\ pass\ benefit–packages|punchball\ pass\ benefits–program|punchball\ pass\ benefits–programs|punchball\ pass\ benefit—program|punchball\ pass\ benefit—programs|punchball\ pass\ benefit—plan|punchball\ pass\ benefit—package|punchball\ pass\ benefit\ \(staff\)|punchball\ pass\ benefits\ \(staff\)|punchball\ pass\ benefit\ \(employees\)|punchball\ pass\ benefit\ \(team\)|punchball\ pass\ benefit\ \(all\ staff\)|punchball\ pass\ benefit\ \(everyone\)|punchball\ pass\ benefit\ \(for\ staff\)|no\ punchball\ pass\ benefit|no\ punchball\ pass\ benefits|punchball\ pass\ benefit\ policy|punchball\ pass\ benefits\ policy|punchball\ pass\ benefit\ policies|punchball\ pass\ benefits–plan|punchball\ pass\ benefits–plans|punchball\ pass\ benefits–package|punchball\ pass\ benefits–packages|punchball\ pass\ benefits—program|punchball\ pass\ benefits—programs|punchball\ pass\ benefits—plan|punchball\ pass\ benefits—plans|punchball\ pass\ benefits—package|punchball\ pass\ benefits—packages|punchball\ pass\ benefit—plans|punchball\ pass\ benefit—packages|punchball\ pass\ benefit\-perk|punchball\ pass\ benefit\-perks|punchball\ pass\ benefits\-perk|punchball\ pass\ benefit\-scheme|punchball\ pass\ benefit\-schemes|punchball\ pass\ benefit\-option|punchball\ pass\ benefit\-options|punchball\ pass\ benefit\-policy|punchball\ pass\ benefit\-policies|punchball\ pass\ benefit\-entitlement|punchball\ pass\ benefit\-reimbursement|punchball\ pass\ benefit\-stipend|punchball\ pass\ benefit\-allowance|a\ punchball\ pass\ benefit\ plan|a\ punchball\ pass\ benefit\ plans|a\ punchball\ pass\ benefit\ package|a\ punchball\ pass\ benefit\ packages|a\ punchball\ pass\ benefits\ plan|a\ punchball\ pass\ benefits\ package|a\ punchball\ pass\ benefit\ perk|a\ punchball\ pass\ benefit\ scheme|a\ punchball\ pass\ benefit\ policy|the\ punchball\ pass\ benefit\ plan|the\ punchball\ pass\ benefit\ package|the\ punchball\ pass\ benefits\ plan|the\ punchball\ pass\ benefits\ package|the\ punchball\ pass\ benefit\ perk|the\ punchball\ pass\ benefit\ scheme|punchball\ pass\ benefit\ today|punchball\ pass\ benefits\ today|punchball\ pass\ benefit\ now|punchball\ pass\ benefits\ now|punchball\ pass\ benefit\ plan\ today|punchball\ pass\ benefit\ program\ today|punchball\ pass\ benefit\ of\ \$400|punchball\ pass\ benefits\ of\ \$400|punchball\ pass\ benefit\ worth\ \$400|punchball\ pass\ benefits\ worth\ \$400|punchball\ pass\ benefit\ up\ to\ \$400|punchball\ pass\ benefits\ up\ to\ \$400|punchball\ pass\ benefit\ of\ \$600|punchball\ pass\ benefits\ of\ \$600|punchball\ pass\ benefit\ worth\ \$600|punchball\ pass\ benefits\ worth\ \$600|punchball\ pass\ benefit\ up\ to\ \$600|punchball\ pass\ benefits\ up\ to\ \$600|punchball\ pass\ benefit\ of\ \$800|punchball\ pass\ benefits\ of\ \$800|punchball\ pass\ benefit\ worth\ \$800|punchball\ pass\ benefits\ worth\ \$800|punchball\ pass\ benefit\ up\ to\ \$800|punchball\ pass\ benefits\ up\ to\ \$800|punchball\ pass\ benefit\ for\ dads|punchball\ pass\ benefits\ for\ dads|punchball\ pass\ benefit\ for\ fathers|punchball\ pass\ benefits\ for\ fathers|punchball\ pass\ benefits\ for\ parents|punchball\ pass\ benefit\ for\ crew|punchball\ pass\ benefits\ for\ crew|punchball\ pass\ benefit\ for\ aides|punchball\ pass\ benefits\ for\ aides|punchball\ pass\ benefit\ for\ temps|punchball\ pass\ benefits\ for\ temps|punchball\ pass\ benefit\ for\ helpers|punchball\ pass\ benefits\ for\ helpers|punchball\ pass\ benefit\ for\ apprentices|punchball\ pass\ benefits\ for\ apprentices|punchball\ pass\ benefit\ for\ applicants|punchball\ pass\ benefits\ for\ applicants|punchball\ pass\ benefit\ for\ candidates|punchball\ pass\ benefits\ for\ candidates|punchball\ pass\ benefit\ for\ executives|punchball\ pass\ benefits\ for\ executives|punchball\ pass\ benefit\ bonus|punchball\ pass\ benefits\ bonus|punchball\ pass\ benefit\ grant|punchball\ pass\ benefits\ grant|punchball\ pass\ benefit\ points|punchball\ pass\ benefits\ points|punchball\ pass\ benefit\ reward|punchball\ pass\ benefits\ reward|punchball\ pass\ benefit\ coverage|punchball\ pass\ benefits\ coverage|punchball\ pass\ benefit\ fund|punchball\ pass\ benefits\ fund|punchball\ pass\ benefit\ support|punchball\ pass\ benefits\ support|additional\ punchball\ pass\ benefit|additional\ punchball\ pass\ benefits|extra\ punchball\ pass\ benefit|extra\ punchball\ pass\ benefits|punchball\ pass\ benefit\ \$400|punchball\ pass\ benefits\ \$400|punchball\ pass\ benefit\ \$600|punchball\ pass\ benefits\ \$600|punchball\ pass\ benefit\ \$800|punchball\ pass\ benefits\ \$800|punchball\ pass\ benefit\ \$900|punchball\ pass\ benefits\ \$900|punchball\ pass\ benefit\ of\ \$900|punchball\ pass\ benefits\ of\ \$900|punchball\ pass\ benefit\ worth\ \$900|punchball\ pass\ benefits\ worth\ \$900|punchball\ pass\ benefit\ up\ to\ \$900|punchball\ pass\ benefits\ up\ to\ \$900|punchball\ pass\ benefit\ for\ moms|punchball\ pass\ benefits\ for\ moms|punchball\ pass\ benefit\ for\ mothers|punchball\ pass\ benefits\ for\ mothers|punchball\ pass\ benefit\ for\ kids|punchball\ pass\ benefits\ for\ kids|punchball\ pass\ benefit\ for\ children|punchball\ pass\ benefits\ for\ children|punchball\ pass\ benefit\ for\ seniors|punchball\ pass\ benefits\ for\ seniors|punchball\ pass\ benefit\ for\ retirees|punchball\ pass\ benefits\ for\ retirees|punchball\ pass\ benefit\ for\ veterans|punchball\ pass\ benefits\ for\ veterans|punchball\ pass\ benefit\ for\ spouses|punchball\ pass\ benefits\ for\ spouses|punchball\ pass\ benefit\ for\ partners|punchball\ pass\ benefits\ for\ partners|punchball\ pass\ benefit\ for\ families|punchball\ pass\ benefits\ for\ families|punchball\ pass\ benefit\ for\ dependents|punchball\ pass\ benefits\ for\ dependents|punchball\ pass\ benefit\ card|punchball\ pass\ benefits\ card|punchball\ pass\ benefit\ pass|punchball\ pass\ benefits\ pass|punchball\ pass\ benefit\ access|punchball\ pass\ benefits\ access|punchball\ pass\ benefit\ entry|punchball\ pass\ benefits\ entry|punchball\ pass\ benefit\ \$1000|punchball\ pass\ benefits\ \$1000|punchball\ pass\ benefit\ worth\ \$1000|punchball\ pass\ benefits\ worth\ \$1000|punchball\ pass\ benefit\ up\ to\ \$1000|punchball\ pass\ benefits\ up\ to\ \$1000|punchball\ pass\ benefit\ \$125|punchball\ pass\ benefits\ \$125|punchball\ pass\ benefit\ \$175|punchball\ pass\ benefits\ \$175|punchball\ pass\ benefit\ for\ grandparents|punchball\ pass\ benefits\ for\ grandparents|punchball\ pass\ benefit\ for\ toddlers|punchball\ pass\ benefits\ for\ toddlers|punchball\ pass\ benefit\ for\ infants|punchball\ pass\ benefits\ for\ infants|punchball\ pass\ benefit\ for\ babies|punchball\ pass\ benefits\ for\ babies|punchball\ pass\ benefit\ for\ teens|punchball\ pass\ benefits\ for\ teens|punchball\ pass\ benefit\ for\ teenagers|punchball\ pass\ benefits\ for\ teenagers|punchball\ pass\ benefit\ for\ adults|punchball\ pass\ benefits\ for\ adults|punchball\ pass\ benefit\ for\ women|punchball\ pass\ benefits\ for\ women|punchball\ pass\ benefit\ for\ men|punchball\ pass\ benefits\ for\ men|punchball\ pass\ benefit\ for\ girls|punchball\ pass\ benefits\ for\ girls|punchball\ pass\ benefit\ for\ boys|punchball\ pass\ benefits\ for\ boys|punchball\ pass\ benefit\ ticket|punchball\ pass\ benefits\ ticket|punchball\ pass\ benefits\ voucher|punchball\ pass\ benefit\ membership|punchball\ pass\ benefits\ membership|punchball\ pass\ benefit\ subscription|punchball\ pass\ benefits\ subscription|punchball\ pass\ benefit\ \$1500|punchball\ pass\ benefits\ \$1500|punchball\ pass\ benefit\ worth\ \$1500|punchball\ pass\ benefits\ worth\ \$1500|punchball\ pass\ benefit\ up\ to\ \$1500|punchball\ pass\ benefits\ up\ to\ \$1500|punchball\ pass\ benefit\ \$225|punchball\ pass\ benefits\ \$225|punchball\ pass\ benefit\ \$275|punchball\ pass\ benefits\ \$275|punchball\ pass\ benefit\ is\ included|punchball\ pass\ benefits\ are\ included|punchball\ pass\ benefit\ is\ provided|punchball\ pass\ benefits\ are\ provided|punchball\ pass\ benefit\ \-\ included|punchball\ pass\ benefits\ \-\ included|punchball\ pass\ benefit\ \-\ provided|punchball\ pass\ benefits\ \-\ provided|a\ monthly\ punchball\ pass\ benefit|a\ monthly\ punchball\ pass\ benefits|the\ monthly\ punchball\ pass\ benefit|punchball\ pass\ benefit\ per\ month|punchball\ pass\ benefits\ per\ month|punchball\ pass\ benefit\ per\ year|punchball\ pass\ benefits\ per\ year|punchball\ pass\ benefit\ \(worth\ \$100\)|punchball\ pass\ benefits\ \(worth\ \$100\)|punchball\ pass\ benefit\ \&\ more|punchball\ pass\ benefits\ \&\ more|punchball\ pass\ benefit\ from\ day\ one|punchball\ pass\ benefits\ from\ day\ one|punchball\ pass\ benefit\ for\ every\ employee|punchball\ pass\ benefits\ for\ every\ employee|punchball\ pass\ benefit\ for\ each\ employee|punchball\ pass\ benefits\ for\ each\ employee|punchball\ pass\ benefit\ for\ every\ worker|punchball\ pass\ benefits\ for\ every\ worker|punchball\ pass\ benefit\ for\ each\ worker|punchball\ pass\ benefits\ for\ each\ worker|punchball\ pass\ benefit\ for\ employee|punchball\ pass\ benefits\ for\ employee|punchball\ pass\ benefit\ for\ worker|punchball\ pass\ benefits\ for\ worker|punchball\ pass\ benefit\ for\ all\ the\ staff|punchball\ pass\ benefits\ for\ all\ the\ staff|punchball\ pass\ benefit\ for\ all\ the\ employees|punchball\ pass\ benefits\ for\ all\ the\ employees|punchball\ pass\ benefit\ perks|punchball\ pass\ benefits\ perks|punchball\ pass\ benefit\ weekly|punchball\ pass\ benefits\ weekly|punchball\ pass\ benefit\ \$700|punchball\ pass\ benefits\ \$700|punchball\ pass\ benefit\ \$500|punchball\ pass\ benefits\ \$500|punchball\ pass\ benefit\ worth\ \$950|punchball\ pass\ benefits\ worth\ \$950|punchball\ pass\ benefit\ worth\ \$700|punchball\ pass\ benefits\ worth\ \$700|punchball\ pass\ benefit\ up\ to\ \$700|punchball\ pass\ benefits\ up\ to\ \$700|punchball\ pass\ benefit\ for\ sons|punchball\ pass\ benefits\ for\ sons|punchball\ pass\ benefit\ for\ daughters|punchball\ pass\ benefits\ for\ daughters|punchball\ pass\ benefit\ for\ siblings|punchball\ pass\ benefits\ for\ siblings|punchball\ pass\ benefit\ for\ brothers|punchball\ pass\ benefits\ for\ brothers|punchball\ pass\ benefit\ for\ sisters|punchball\ pass\ benefits\ for\ sisters|punchball\ pass\ benefit\ for\ husbands|punchball\ pass\ benefits\ for\ husbands|punchball\ pass\ benefit\ for\ wives|punchball\ pass\ benefits\ for\ wives|punchball\ pass\ benefit\ for\ grandchildren|punchball\ pass\ benefits\ for\ grandchildren|punchball\ pass\ benefit\ for\ nieces|punchball\ pass\ benefits\ for\ nieces|punchball\ pass\ benefit\ for\ nephews|punchball\ pass\ benefits\ for\ nephews|punchball\ pass\ benefit\ for\ uncles|punchball\ pass\ benefits\ for\ uncles|punchball\ pass\ benefit\ for\ aunts|punchball\ pass\ benefits\ for\ aunts|punchball\ pass\ benefit\ for\ cousins|punchball\ pass\ benefits\ for\ cousins|punchball\ pass\ benefit\ wallet|punchball\ pass\ benefits\ wallet|punchball\ pass\ benefit\ gift|punchball\ pass\ benefits\ gift|punchball\ pass\ benefit\ coupon|punchball\ pass\ benefits\ coupon|punchball\ pass\ benefit\ deal|punchball\ pass\ benefits\ deal|punchball\ pass\ benefit\ credit\ card|punchball\ pass\ benefits\ credit\ card|punchball\ pass\ benefit\ gift\ card|punchball\ pass\ benefits\ gift\ card|punchball\ pass\ benefit\ \$2000|punchball\ pass\ benefits\ \$2000|punchball\ pass\ benefit\ worth\ \$2000|punchball\ pass\ benefits\ worth\ \$2000|punchball\ pass\ benefit\ up\ to\ \$2000|punchball\ pass\ benefits\ up\ to\ \$2000|punchball\ pass\ benefit\ \$325|punchball\ pass\ benefits\ \$325|punchball\ pass\ benefit\ \$375|punchball\ pass\ benefits\ \$375|punchball\ pass\ benefit…|punchball\ pass\ benefits…|punchball\ pass\ benefit\ …|punchball\ pass\ benefits\ …|punchball\ pass\ benefit\-|punchball\ pass\ benefits\-|punchball\ pass\ benefit\ \-|punchball\ pass\ benefits\ \-|punchball\ pass\ benefit–|punchball\ pass\ benefits–|punchball\ pass\ benefit—|punchball\ pass\ benefits—|punchball\ pass\ benefit\ wallet\ for\ employees|punchball\ pass\ benefits\ wallet\ for\ employees|punchball\ pass\ benefit\ wallet\ for\ staff|punchball\ pass\ benefits\ wallet\ for\ staff|punchball\ pass\ benefit\ for\ in\-laws|punchball\ pass\ benefits\ for\ in\-laws|punchball\ pass\ benefit\ for\ stepchildren|punchball\ pass\ benefits\ for\ stepchildren|punchball\ pass\ benefit\ for\ stepkids|punchball\ pass\ benefits\ for\ stepkids|punchball\ pass\ benefit\ for\ foster\ children|punchball\ pass\ benefits\ for\ foster\ children|punchball\ pass\ benefit\ for\ adopted\ children|punchball\ pass\ benefits\ for\ adopted\ children|punchball\ pass\ benefit\ for\ godchildren|punchball\ pass\ benefits\ for\ godchildren|punchball\ pass\ benefit\ for\ grandsons|punchball\ pass\ benefits\ for\ grandsons|punchball\ pass\ benefit\ for\ granddaughters|punchball\ pass\ benefits\ for\ granddaughters|punchball\ pass\ benefit\ for\ great\-grandchildren|punchball\ pass\ benefits\ for\ great\-grandchildren|punchball\ pass\ benefit\ for\ parents\-in\-law|punchball\ pass\ benefits\ for\ parents\-in\-law|punchball\ pass\ benefit\ for\ mothers\-in\-law|punchball\ pass\ benefits\ for\ mothers\-in\-law|punchball\ pass\ benefit\ for\ fathers\-in\-law|punchball\ pass\ benefits\ for\ fathers\-in\-law|punchball\ pass\ benefit\ for\ sisters\-in\-law|punchball\ pass\ benefits\ for\ sisters\-in\-law|punchball\ pass\ benefit\ for\ brothers\-in\-law|punchball\ pass\ benefits\ for\ brothers\-in\-law|punchball\ pass\ benefit\ check|punchball\ pass\ benefits\ check|punchball\ pass\ benefit\ payout|punchball\ pass\ benefits\ payout|punchball\ pass\ benefit\ app|punchball\ pass\ benefits\ app|punchball\ pass\ benefit\ portal|punchball\ pass\ benefits\ portal|punchball\ pass\ benefit\ account|punchball\ pass\ benefits\ account|punchball\ pass\ benefit\ balance|punchball\ pass\ benefits\ balance|punchball\ pass\ benefit\ \$2500|punchball\ pass\ benefits\ \$2500|punchball\ pass\ benefit\ worth\ \$2500|punchball\ pass\ benefits\ worth\ \$2500|punchball\ pass\ benefit\ up\ to\ \$2500|punchball\ pass\ benefits\ up\ to\ \$2500|punchball\ pass\ benefit\ \$100|punchball\ pass\ benefits\ \$100|punchball\ pass\ benefit\ \$425|punchball\ pass\ benefits\ \$425|punchball\ pass\ benefit\ \$475|punchball\ pass\ benefits\ \$475|punchball\ pass\ benefit\ each\ month|punchball\ pass\ benefits\ each\ month|punchball\ pass\ benefit\ every\ month|punchball\ pass\ benefits\ every\ month|punchball\ pass\ benefit\ each\ year|punchball\ pass\ benefits\ each\ year|punchball\ pass\ benefit\ every\ year|punchball\ pass\ benefits\ every\ year|punchball\ pass\ benefit\ each\ week|punchball\ pass\ benefits\ each\ week|punchball\ pass\ benefit\ every\ week|punchball\ pass\ benefits\ every\ week|punchball\ pass\ benefit\ each\ day|punchball\ pass\ benefits\ each\ day|punchball\ pass\ benefit\ every\ day|punchball\ pass\ benefits\ every\ day|punchball\ pass\ benefit\ per\ week|punchball\ pass\ benefits\ per\ week|punchball\ pass\ benefit\ per\ day|punchball\ pass\ benefits\ per\ day|punchball\ pass\ benefit;|punchball\ pass\ benefits;|punchball\ pass\ benefit,|punchball\ pass\ benefits,|punchball\ pass\ benefit\ check\ for\ employees|punchball\ pass\ benefits\ check\ for\ employees|punchball\ pass\ benefit\ account\ for\ staff|punchball\ pass\ benefits\ account\ for\ staff|free\ punchball\ pass\ benefits\ for\ all\ staff|free\ punchball\ pass\ benefit\ for\ all\ employees|free\ punchball\ pass\ benefits\ for\ all\ employees|free\ punchball\ pass\ benefits\ for\ team|free\ punchball\ pass\ benefit\ for\ volunteers|free\ punchball\ pass\ benefits\ for\ volunteers|free\ punchball\ pass\ benefit\ for\ workers|free\ punchball\ pass\ benefits\ for\ workers|free\ punchball\ pass\ benefit\ for\ everyone|free\ punchball\ pass\ benefits\ for\ everyone|free\ punchball\ pass\ benefit\ for\ team\ members|free\ punchball\ pass\ benefits\ for\ team\ members|free\ punchball\ pass\ benefit\ for\ colleagues|free\ punchball\ pass\ benefits\ for\ colleagues|includes\ punchball\ pass\ benefit\ for\ staff|includes\ punchball\ pass\ benefits\ for\ staff|includes\ punchball\ pass\ benefit\ for\ employees|includes\ punchball\ pass\ benefits\ for\ employees|includes\ punchball\ pass\ benefit\ for\ all\ staff|includes\ punchball\ pass\ benefits\ for\ all\ staff|includes\ punchball\ pass\ benefit\ for\ all\ employees|includes\ punchball\ pass\ benefits\ for\ all\ employees|includes\ punchball\ pass\ benefit\ for\ team|includes\ punchball\ pass\ benefits\ for\ team|includes\ punchball\ pass\ benefit\ for\ volunteers|includes\ punchball\ pass\ benefits\ for\ volunteers|includes\ punchball\ pass\ benefit\ for\ workers|includes\ punchball\ pass\ benefits\ for\ workers|includes\ punchball\ pass\ benefit\ for\ everyone|includes\ punchball\ pass\ benefits\ for\ everyone|includes\ punchball\ pass\ benefit\ for\ team\ members|includes\ punchball\ pass\ benefits\ for\ team\ members|includes\ punchball\ pass\ benefit\ for\ colleagues|includes\ punchball\ pass\ benefits\ for\ colleagues|with\ punchball\ pass\ benefit\ for\ staff|with\ punchball\ pass\ benefits\ for\ staff|with\ punchball\ pass\ benefit\ for\ employees|with\ punchball\ pass\ benefits\ for\ employees|with\ punchball\ pass\ benefit\ for\ all\ staff|with\ punchball\ pass\ benefits\ for\ all\ staff|with\ punchball\ pass\ benefit\ for\ all\ employees|with\ punchball\ pass\ benefits\ for\ all\ employees|with\ punchball\ pass\ benefit\ for\ team|with\ punchball\ pass\ benefits\ for\ team|with\ punchball\ pass\ benefit\ for\ volunteers|with\ punchball\ pass\ benefits\ for\ volunteers|with\ punchball\ pass\ benefit\ for\ workers|with\ punchball\ pass\ benefits\ for\ workers|with\ punchball\ pass\ benefit\ for\ everyone|with\ punchball\ pass\ benefits\ for\ everyone|with\ punchball\ pass\ benefit\ for\ team\ members|with\ punchball\ pass\ benefits\ for\ team\ members|with\ punchball\ pass\ benefit\ for\ colleagues|with\ punchball\ pass\ benefits\ for\ colleagues|our\ punchball\ pass\ benefits\ for\ employees|our\ punchball\ pass\ benefit\ for\ all\ staff|our\ punchball\ pass\ benefits\ for\ all\ staff|our\ punchball\ pass\ benefit\ for\ all\ employees|our\ punchball\ pass\ benefits\ for\ all\ employees|our\ punchball\ pass\ benefits\ for\ team|our\ punchball\ pass\ benefit\ for\ volunteers|our\ punchball\ pass\ benefits\ for\ volunteers|our\ punchball\ pass\ benefit\ for\ workers|our\ punchball\ pass\ benefits\ for\ workers|our\ punchball\ pass\ benefit\ for\ everyone|our\ punchball\ pass\ benefits\ for\ everyone|our\ punchball\ pass\ benefit\ for\ team\ members|our\ punchball\ pass\ benefits\ for\ team\ members|our\ punchball\ pass\ benefit\ for\ colleagues|our\ punchball\ pass\ benefits\ for\ colleagues|your\ punchball\ pass\ benefits\ for\ staff|your\ punchball\ pass\ benefit\ for\ employees|your\ punchball\ pass\ benefits\ for\ employees|your\ punchball\ pass\ benefit\ for\ all\ staff|your\ punchball\ pass\ benefits\ for\ all\ staff|your\ punchball\ pass\ benefit\ for\ all\ employees|your\ punchball\ pass\ benefits\ for\ all\ employees|your\ punchball\ pass\ benefit\ for\ team|your\ punchball\ pass\ benefits\ for\ team|your\ punchball\ pass\ benefit\ for\ volunteers|your\ punchball\ pass\ benefits\ for\ volunteers|your\ punchball\ pass\ benefit\ for\ workers|your\ punchball\ pass\ benefits\ for\ workers|your\ punchball\ pass\ benefit\ for\ everyone|your\ punchball\ pass\ benefits\ for\ everyone|your\ punchball\ pass\ benefit\ for\ team\ members|your\ punchball\ pass\ benefits\ for\ team\ members|your\ punchball\ pass\ benefit\ for\ colleagues|your\ punchball\ pass\ benefits\ for\ colleagues|punchball\ pass\ benefit\ for\ widows|punchball\ pass\ benefits\ for\ widows|punchball\ pass\ benefit\ for\ widowers|punchball\ pass\ benefits\ for\ widowers|punchball\ pass\ benefit\ for\ orphans|punchball\ pass\ benefits\ for\ orphans|punchball\ pass\ benefit\ for\ foster\ parents|punchball\ pass\ benefits\ for\ foster\ parents|punchball\ pass\ benefit\ for\ single\ parents|punchball\ pass\ benefits\ for\ single\ parents|punchball\ pass\ benefit\ for\ new\ parents|punchball\ pass\ benefits\ for\ new\ parents|punchball\ pass\ benefit\ for\ expecting\ mothers|punchball\ pass\ benefits\ for\ expecting\ mothers|punchball\ pass\ benefit\ for\ pregnant\ women|punchball\ pass\ benefits\ for\ pregnant\ women|punchball\ pass\ benefit\ helpline|punchball\ pass\ benefits\ helpline|punchball\ pass\ benefit\ hotline|punchball\ pass\ benefits\ hotline|punchball\ pass\ benefit\ center|punchball\ pass\ benefits\ center|punchball\ pass\ benefit\ centre|punchball\ pass\ benefits\ centre|punchball\ pass\ benefit\ office|punchball\ pass\ benefits\ office|punchball\ pass\ benefit\ desk|punchball\ pass\ benefits\ desk|punchball\ pass\ benefit\ line|punchball\ pass\ benefits\ line|punchball\ pass\ benefit\ \$3000|punchball\ pass\ benefits\ \$3000|punchball\ pass\ benefit\ worth\ \$3000|punchball\ pass\ benefits\ worth\ \$3000|punchball\ pass\ benefit\ up\ to\ \$3000|punchball\ pass\ benefits\ up\ to\ \$3000|punchball\ pass\ benefit\ \$525|punchball\ pass\ benefits\ \$525|punchball\ pass\ benefit\ \$575|punchball\ pass\ benefits\ \$575|punchball\ pass\ benefit\ twice\ a\ month|punchball\ pass\ benefits\ twice\ a\ month|punchball\ pass\ benefit\ twice\ a\ year|punchball\ pass\ benefits\ twice\ a\ year|punchball\ pass\ benefit\ once\ a\ month|punchball\ pass\ benefits\ once\ a\ month|punchball\ pass\ benefit\ once\ a\ year|punchball\ pass\ benefits\ once\ a\ year|punchball\ pass\ benefit\.\.|punchball\ pass\ benefits\.\.|free\ punchball\-pass\ benefit|free\ punchball\-pass\ benefits|includes\ punchball\-pass\ benefit|includes\ punchball\-pass\ benefits|with\ punchball\-pass\ benefit|with\ punchball\-pass\ benefits|our\ punchball\-pass\ benefit|our\ punchball\-pass\ benefits|your\ punchball\-pass\ benefit|your\ punchball\-pass\ benefits|a\ punchball\-pass\ benefits|the\ punchball\-pass\ benefit|monthly\ punchball\-pass\ benefit|monthly\ punchball\-pass\ benefits|annual\ punchball\-pass\ benefit|annual\ punchball\-pass\ benefits|generous\ punchball\-pass\ benefit|generous\ punchball\-pass\ benefits|paid\ punchball\-pass\ benefit|paid\ punchball\-pass\ benefits|punchball\-pass\ benefits\ for\ employees|punchball\-pass\ benefits\ for\ all\ staff|punchball\-pass\ benefits\ for\ all\ employees|punchball\-pass\ benefits\ for\ team|punchball\-pass\ benefit\ for\ volunteers|punchball\-pass\ benefits\ for\ volunteers|punchball\-pass\ benefit\ for\ workers|punchball\-pass\ benefits\ for\ workers|punchball\-pass\ benefit\ for\ everyone|punchball\-pass\ benefits\ for\ everyone|punchball\-pass\ benefit\ for\ team\ members|punchball\-pass\ benefits\ for\ team\ members|punchball\-pass\ benefit\ for\ colleagues|punchball\-pass\ benefits\ for\ colleagues|punchball\-pass\ benefit\ for\ contractors|punchball\-pass\ benefits\ for\ contractors|punchball\-pass\ benefit\ for\ interns|punchball\-pass\ benefits\ for\ interns|punchball\-pass\ benefit\ package|punchball\-pass\ benefits\ package|punchball\-pass\ benefit\ scheme|punchball\-pass\ benefits\ scheme|punchball\-pass\ benefit\ policy|punchball\-pass\ benefits\ policy|punchball\-pass\ benefit\ perk|punchball\-pass\ benefits\ perk|punchball\-pass\ benefit\ options|punchball\-pass\ benefits\ options|punchball\ pass\ benefit\ \$3500|punchball\ pass\ benefits\ \$3500|punchball\ pass\ benefit\ worth\ \$3500|punchball\ pass\ benefits\ worth\ \$3500|punchball\ pass\ benefit\ up\ to\ \$3500|punchball\ pass\ benefits\ up\ to\ \$3500|punchball\ pass\ benefit\ \$625|punchball\ pass\ benefits\ \$625|punchball\ pass\ benefit\ \$675|punchball\ pass\ benefits\ \$675|punchball\ pass\ benefit\ for\ stepparents|punchball\ pass\ benefits\ for\ stepparents|punchball\ pass\ benefit\ for\ stepmothers|punchball\ pass\ benefits\ for\ stepmothers|punchball\ pass\ benefit\ for\ stepfathers|punchball\ pass\ benefits\ for\ stepfathers|punchball\ pass\ benefit\ for\ godparents|punchball\ pass\ benefits\ for\ godparents|punchball\ pass\ benefit\ for\ godmothers|punchball\ pass\ benefits\ for\ godmothers|punchball\ pass\ benefit\ for\ godfathers|punchball\ pass\ benefits\ for\ godfathers|punchball\ pass\ benefit\ for\ boyfriends|punchball\ pass\ benefits\ for\ boyfriends|punchball\ pass\ benefit\ for\ girlfriends|punchball\ pass\ benefits\ for\ girlfriends|punchball\ pass\ benefit\ marketplace|punchball\ pass\ benefits\ marketplace|punchball\ pass\ benefit\ store|punchball\ pass\ benefits\ store|punchball\ pass\ benefit\ shop|punchball\ pass\ benefits\ shop|punchball\ pass\ benefit\ catalog|punchball\ pass\ benefits\ catalog|punchball\ pass\ benefit\ catalogue|punchball\ pass\ benefits\ catalogue|punchball\ pass\ benefit\ directory|punchball\ pass\ benefits\ directory|punchball\ pass\ benefit\ guide|punchball\ pass\ benefits\ guide|punchball\ pass\ benefit\ handbook|punchball\ pass\ benefits\ handbook|punchball\ pass\ benefit\ every\ other\ month|punchball\ pass\ benefits\ every\ other\ month|punchball\ pass\ benefit\ every\ other\ year|punchball\ pass\ benefits\ every\ other\ year|punchball\ pass\ benefit\ every\ other\ week|punchball\ pass\ benefits\ every\ other\ week|punchball\ pass\ benefit\ twice\ weekly|punchball\ pass\ benefits\ twice\ weekly|punchball\ pass\ benefit\ twice\ monthly|punchball\ pass\ benefits\ twice\ monthly|punchball\ pass\ benefit\ twice\ yearly|punchball\ pass\ benefits\ twice\ yearly|punchball\ pass\ benefit\ once\ weekly|punchball\ pass\ benefits\ once\ weekly|punchball\ pass\ benefits\.\.\.|"punchball\ pass\ benefit"|"punchball\ pass\ benefits"|'punchball\ pass\ benefit'|'punchball\ pass\ benefits'|“punchball\ pass\ benefit”|“punchball\ pass\ benefits”|‘punchball\ pass\ benefit’|‘punchball\ pass\ benefits’|\[punchball\ pass\ benefit\]|\[punchball\ pass\ benefits\]|\{punchball\ pass\ benefit\}|\{punchball\ pass\ benefits\}|«punchball\ pass\ benefit»|«punchball\ pass\ benefits»|\(punchball\ pass\ benefit|\(punchball\ pass\ benefits|\[punchball\ pass\ benefit|\[punchball\ pass\ benefits|punchball​\ pass\ benefit|punchball​\ pass\ benefits|punchball\ pass\ bene​fit|punchball\ pass\ bene​fits|punchball‌\ pass\ benefit|punchball‌\ pass\ benefits|punchball\ pass\ bene‌fit|punchball\ pass\ bene‌fits|punchball‍\ pass\ benefit|punchball‍\ pass\ benefits|punchball\ pass\ bene‍fit|punchball\ pass\ bene‍fits|punchball­\ pass\ benefit|punchball­\ pass\ benefits|punchball\ pass\ bene­fit|punchball\ pass\ bene­fits|punchball⁠\ pass\ benefit|punchball⁠\ pass\ benefits|punchball\ pass\ bene⁠fit|punchball\ pass\ bene⁠fits|punchball﻿\ pass\ benefit|punchball﻿\ pass\ benefits|punchball\ pass\ bene﻿fit|punchball\ pass\ bene﻿fits|punchball\ pass\ benefit\ \&\ perks|punchball\ pass\ benefits\ \&\ perks|punchball\ pass\ benefit\ \+\ perks|punchball\ pass\ benefits\ \+\ perks|punchball\ pass\ benefit\ \&\ benefits|punchball\ pass\ benefits\ \&\ benefits|punchball\ pass\ benefit\ \+\ benefits|punchball\ pass\ benefits\ \+\ benefits|punchball\ pass\ benefit\ \&\ extras|punchball\ pass\ benefits\ \&\ extras|punchball\ pass\ benefit\ \+\ extras|punchball\ pass\ benefits\ \+\ extras|plus\ punchball\ pass\ benefit|plus\ punchball\ pass\ benefits|plus\ punchball\ pass\ benefit\ program|plus\ punchball\ pass\ benefits\ program|also\ punchball\ pass\ benefit|also\ punchball\ pass\ benefits|also\ punchball\ pass\ benefit\ program|also\ punchball\ pass\ benefits\ program|our\ punchball\ pass\ benefit\ scheme|our\ punchball\ pass\ benefits\ scheme|our\ punchball\ pass\ benefit\ perk|our\ punchball\ pass\ benefits\ perk|your\ punchball\ pass\ benefits\ program|your\ punchball\ pass\ benefits\ plan|your\ punchball\ pass\ benefit\ package|your\ punchball\ pass\ benefits\ package|your\ punchball\ pass\ benefit\ scheme|your\ punchball\ pass\ benefits\ scheme|your\ punchball\ pass\ benefit\ perk|your\ punchball\ pass\ benefits\ perk|the\ punchball\ pass\ benefits\ program|the\ punchball\ pass\ benefits\ scheme|the\ punchball\ pass\ benefits\ perk|a\ punchball\ pass\ benefits\ scheme|a\ punchball\ pass\ benefits\ perk|free\ punchball\ pass\ benefit\ package|free\ punchball\ pass\ benefits\ package|free\ punchball\ pass\ benefit\ scheme|free\ punchball\ pass\ benefits\ scheme|free\ punchball\ pass\ benefit\ perk|free\ punchball\ pass\ benefits\ perk|staff\ punchball\ pass\ benefits\ program|staff\ punchball\ pass\ benefit\ plan|staff\ punchball\ pass\ benefits\ plan|staff\ punchball\ pass\ benefit\ package|staff\ punchball\ pass\ benefits\ package|staff\ punchball\ pass\ benefit\ scheme|staff\ punchball\ pass\ benefits\ scheme|staff\ punchball\ pass\ benefit\ perk|staff\ punchball\ pass\ benefits\ perk|employee\ punchball\ pass\ benefits\ plan|employee\ punchball\ pass\ benefit\ package|employee\ punchball\ pass\ benefits\ package|employee\ punchball\ pass\ benefit\ scheme|employee\ punchball\ pass\ benefits\ scheme|employee\ punchball\ pass\ benefit\ perk|employee\ punchball\ pass\ benefits\ perk|monthly\ punchball\ pass\ benefit\ scheme|monthly\ punchball\ pass\ benefits\ scheme|monthly\ punchball\ pass\ benefit\ perk|monthly\ punchball\ pass\ benefits\ perk|annual\ punchball\ pass\ benefits\ program|annual\ punchball\ pass\ benefits\ plan|annual\ punchball\ pass\ benefits\ package|annual\ punchball\ pass\ benefit\ scheme|annual\ punchball\ pass\ benefits\ scheme|annual\ punchball\ pass\ benefit\ perk|annual\ punchball\ pass\ benefits\ perk|generous\ punchball\ pass\ benefits\ plan|generous\ punchball\ pass\ benefits\ package|generous\ punchball\ pass\ benefit\ scheme|generous\ punchball\ pass\ benefits\ scheme|generous\ punchball\ pass\ benefit\ perk|generous\ punchball\ pass\ benefits\ perk|paid\ punchball\ pass\ benefit\ program|paid\ punchball\ pass\ benefits\ program|paid\ punchball\ pass\ benefit\ plan|paid\ punchball\ pass\ benefits\ plan|paid\ punchball\ pass\ benefit\ package|paid\ punchball\ pass\ benefits\ package|paid\ punchball\ pass\ benefit\ scheme|paid\ punchball\ pass\ benefits\ scheme|paid\ punchball\ pass\ benefit\ perk|paid\ punchball\ pass\ benefits\ perk|includes\ punchball\ pass\ benefits\ program|includes\ punchball\ pass\ benefit\ plan|includes\ punchball\ pass\ benefits\ plan|includes\ punchball\ pass\ benefit\ package|includes\ punchball\ pass\ benefits\ package|includes\ punchball\ pass\ benefit\ scheme|includes\ punchball\ pass\ benefits\ scheme|includes\ punchball\ pass\ benefit\ perk|includes\ punchball\ pass\ benefits\ perk|with\ punchball\ pass\ benefit\ program|with\ punchball\ pass\ benefits\ program|with\ punchball\ pass\ benefit\ plan|with\ punchball\ pass\ benefits\ plan|with\ punchball\ pass\ benefit\ package|with\ punchball\ pass\ benefits\ package|with\ punchball\ pass\ benefit\ scheme|with\ punchball\ pass\ benefits\ scheme|with\ punchball\ pass\ benefit\ perk|with\ punchball\ pass\ benefits\ perk|punchball\ pass\ benefit\ for\ fiances|punchball\ pass\ benefits\ for\ fiances|punchball\ pass\ benefit\ for\ fiancees|punchball\ pass\ benefits\ for\ fiancees|punchball\ pass\ benefit\ for\ roommates|punchball\ pass\ benefits\ for\ roommates|punchball\ pass\ benefit\ for\ housemates|punchball\ pass\ benefits\ for\ housemates|punchball\ pass\ benefit\ for\ neighbors|punchball\ pass\ benefits\ for\ neighbors|punchball\ pass\ benefit\ for\ neighbours|punchball\ pass\ benefits\ for\ neighbours|punchball\ pass\ benefit\ for\ guests|punchball\ pass\ benefits\ for\ guests|punchball\ pass\ benefit\ for\ visitors|punchball\ pass\ benefits\ for\ visitors|punchball\ pass\ benefit\ lounge|punchball\ pass\ benefits\ lounge|punchball\ pass\ benefit\ room|punchball\ pass\ benefits\ room|punchball\ pass\ benefit\ space|punchball\ pass\ benefits\ space|punchball\ pass\ benefit\ area|punchball\ pass\ benefits\ area|punchball\ pass\ benefit\ zone|punchball\ pass\ benefits\ zone|punchball\ pass\ benefit\ corner|punchball\ pass\ benefits\ corner|punchball\ pass\ benefit\ hub|punchball\ pass\ benefits\ hub|punchball\ pass\ benefit\ club|punchball\ pass\ benefits\ club|punchball\ pass\ benefit\ \$4000|punchball\ pass\ benefits\ \$4000|punchball\ pass\ benefit\ worth\ \$4000|punchball\ pass\ benefits\ worth\ \$4000|punchball\ pass\ benefit\ up\ to\ \$4000|punchball\ pass\ benefits\ up\ to\ \$4000|punchball\ pass\ benefit\ \$725|punchball\ pass\ benefits\ \$725|punchball\ pass\ benefit\ \$775|punchball\ pass\ benefits\ \$775|punchball\ pass\ benefit\ every\ fortnight|punchball\ pass\ benefits\ every\ fortnight|punchball\ pass\ benefit\ fortnightly|punchball\ pass\ benefits\ fortnightly|punchball\ pass\ benefit\ biweekly|punchball\ pass\ benefits\ biweekly|punchball\ pass\ benefit\ every\ two\ weeks|punchball\ pass\ benefits\ every\ two\ weeks|punchball\ pass\ benefit\ every\ two\ months|punchball\ pass\ benefits\ every\ two\ months|punchball\ pass\ benefit\~|punchball\ pass\ benefits\~|punchball\ pass\ benefit\*|punchball\ pass\ benefits\*|punchball\ pass\ benefit\ for\ landlords|punchball\ pass\ benefits\ for\ landlords|punchball\ pass\ benefit\ for\ landladies|punchball\ pass\ benefits\ for\ landladies|punchball\ pass\ benefit\ for\ tenants|punchball\ pass\ benefits\ for\ tenants|punchball\ pass\ benefit\ for\ renters|punchball\ pass\ benefits\ for\ renters|punchball\ pass\ benefit\ for\ homeowners|punchball\ pass\ benefits\ for\ homeowners|punchball\ pass\ benefit\ for\ residents|punchball\ pass\ benefits\ for\ residents|punchball\ pass\ benefit\ for\ occupants|punchball\ pass\ benefits\ for\ occupants|punchball\ pass\ benefit\ for\ dwellers|punchball\ pass\ benefits\ for\ dwellers|punchball\ pass\ benefit\ for\ lodgers|punchball\ pass\ benefits\ for\ lodgers|punchball\ pass\ benefit\ for\ boarders|punchball\ pass\ benefits\ for\ boarders|punchball\ pass\ benefit\ arena|punchball\ pass\ benefits\ arena|punchball\ pass\ benefit\ stadium|punchball\ pass\ benefits\ stadium|punchball\ pass\ benefit\ venue|punchball\ pass\ benefits\ venue|punchball\ pass\ benefit\ campus|punchball\ pass\ benefits\ campus|punchball\ pass\ benefit\ facility|punchball\ pass\ benefits\ facility|punchball\ pass\ benefit\ complex|punchball\ pass\ benefits\ complex|punchball\ pass\ benefit\ pavilion|punchball\ pass\ benefits\ pavilion|punchball\ pass\ benefit\ terrace|punchball\ pass\ benefits\ terrace|punchball\ pass\ benefit\ balcony|punchball\ pass\ benefits\ balcony|punchball\ pass\ benefit\ deck|punchball\ pass\ benefits\ deck|punchball\ pass\ benefit\ patio|punchball\ pass\ benefits\ patio|punchball\ pass\ benefit\ \$4500|punchball\ pass\ benefits\ \$4500|punchball\ pass\ benefit\ worth\ \$4500|punchball\ pass\ benefits\ worth\ \$4500|punchball\ pass\ benefit\ up\ to\ \$4500|punchball\ pass\ benefits\ up\ to\ \$4500|punchball\ pass\ benefit\ \$825|punchball\ pass\ benefits\ \$825|punchball\ pass\ benefit\ \$875|punchball\ pass\ benefits\ \$875|punchball\ pass\ benefit\ each\ quarter|punchball\ pass\ benefits\ each\ quarter|punchball\ pass\ benefit\ per\ quarter|punchball\ pass\ benefits\ per\ quarter|punchball\ pass\ benefit\ every\ semester|punchball\ pass\ benefits\ every\ semester|punchball\ pass\ benefit\ each\ semester|punchball\ pass\ benefits\ each\ semester|punchball\ pass\ benefit\ per\ semester|punchball\ pass\ benefits\ per\ semester|punchball\ pass\ benefit\ every\ trimester|punchball\ pass\ benefits\ every\ trimester|punchball\ pass\ benefit\^|punchball\ pass\ benefits\^|punchball\ pass\ benefit\#|punchball\ pass\ benefits\#|punchball\ pass\ benefit@|punchball\ pass\ benefits@|•punchball\ pass\ benefit|•punchball\ pass\ benefits|\*\ punchball\ pass\ benefit|\*\ punchball\ pass\ benefits|>\ punchball\ pass\ benefit|>\ punchball\ pass\ benefits|—\ punchball\ pass\ benefit|—\ punchball\ pass\ benefits|–\ punchball\ pass\ benefit|–\ punchball\ pass\ benefits|enjoy\ punchball\ pass\ benefit|enjoy\ punchball\ pass\ benefits|enjoy\ punchball\ pass\ benefit\ program|enjoy\ punchball\ pass\ benefits\ program|get\ punchball\ pass\ benefit|get\ punchball\ pass\ benefits|get\ punchball\ pass\ benefit\ program|get\ punchball\ pass\ benefits\ program|receive\ punchball\ pass\ benefit|receive\ punchball\ pass\ benefits|receive\ punchball\ pass\ benefit\ program|receive\ punchball\ pass\ benefits\ program|offering\ punchball\ pass\ benefit|offering\ punchball\ pass\ benefits|offering\ punchball\ pass\ benefit\ program|offering\ punchball\ pass\ benefits\ program|providing\ punchball\ pass\ benefit|providing\ punchball\ pass\ benefits|providing\ punchball\ pass\ benefit\ program|providing\ punchball\ pass\ benefits\ program|featuring\ punchball\ pass\ benefit|featuring\ punchball\ pass\ benefits|featuring\ punchball\ pass\ benefit\ program|featuring\ punchball\ pass\ benefits\ program|punchball\ pass\ benefit\ \&\ rewards|punchball\ pass\ benefits\ \&\ rewards|punchball\ pass\ benefit\ \+\ rewards|punchball\ pass\ benefits\ \+\ rewards|punchball\ pass\ benefit\ \&\ savings|punchball\ pass\ benefits\ \&\ savings|punchball\ pass\ benefit\ \+\ savings|punchball\ pass\ benefits\ \+\ savings|punchball\ pass\ benefit\ \&\ discounts|punchball\ pass\ benefits\ \&\ discounts|punchball\ pass\ benefit\ \+\ discounts|punchball\ pass\ benefits\ \+\ discounts|‹punchball\ pass\ benefit›|‹punchball\ pass\ benefits›|„punchball\ pass\ benefit“|„punchball\ pass\ benefits“|〈punchball\ pass\ benefit〉|〈punchball\ pass\ benefits〉|​punchball\ pass\ benefit|​punchball\ pass\ benefits|punchball\ pass\ benefit​|punchball\ pass\ benefits​|⁠punchball\ pass\ benefit|⁠punchball\ pass\ benefits|punchball\ pass\ benefit⁠|punchball\ pass\ benefits⁠|﻿punchball\ pass\ benefit|﻿punchball\ pass\ benefits|punchball\ pass\ benefit﻿|punchball\ pass\ benefits﻿|great\ punchball\ pass\ benefit|great\ punchball\ pass\ benefits|great\ punchball\ pass\ benefit\ program|discounted\ punchball\ pass\ benefit|discounted\ punchball\ pass\ benefits|discounted\ punchball\ pass\ benefit\ program|employer\-paid\ punchball\ pass\ benefit|employer\-paid\ punchball\ pass\ benefits|employer\-paid\ punchball\ pass\ benefit\ program|company\-paid\ punchball\ pass\ benefit|company\-paid\ punchball\ pass\ benefits|company\-paid\ punchball\ pass\ benefit\ program|exclusive\ punchball\ pass\ benefit|exclusive\ punchball\ pass\ benefits|exclusive\ punchball\ pass\ benefit\ program|premium\ punchball\ pass\ benefit|premium\ punchball\ pass\ benefits|premium\ punchball\ pass\ benefit\ program|punchball\ pass\ benefit\ after\ probation|punchball\ pass\ benefits\ after\ probation|punchball\ pass\ benefit\ for\ part\-time\ employees|punchball\ pass\ benefits\ for\ part\-time\ employees|punchball\ pass\ benefit\ for\ full\-time\ employees|punchball\ pass\ benefits\ for\ full\-time\ employees|punchball\ pass\ benefit\?\?|punchball\ pass\ benefits\?\?|punchball\ pass\ benefits!\?|punchball\ pass\ benefit\ for\ customers|punchball\ pass\ benefits\ for\ customers|punchball\ pass\ benefit\ for\ clients|punchball\ pass\ benefits\ for\ clients|punchball\ pass\ benefits\ for\ members|punchball\ pass\ benefit\ for\ subscribers|punchball\ pass\ benefits\ for\ subscribers|punchball\ pass\ benefit\ for\ patrons|punchball\ pass\ benefits\ for\ patrons|punchball\ pass\ benefit\ for\ shoppers|punchball\ pass\ benefits\ for\ shoppers|punchball\ pass\ benefit\ for\ buyers|punchball\ pass\ benefits\ for\ buyers|punchball\ pass\ benefit\ for\ users|punchball\ pass\ benefits\ for\ users|punchball\ pass\ benefit\ studio|punchball\ pass\ benefits\ studio|punchball\ pass\ benefit\ gymnasium|punchball\ pass\ benefits\ gymnasium|punchball\ pass\ benefit\ courtyard|punchball\ pass\ benefits\ courtyard|punchball\ pass\ benefit\ garden|punchball\ pass\ benefits\ garden|punchball\ pass\ benefit\ rooftop|punchball\ pass\ benefits\ rooftop|punchball\ pass\ benefit\ clubhouse|punchball\ pass\ benefits\ clubhouse|punchball\ pass\ benefit\ lodge|punchball\ pass\ benefits\ lodge|punchball\ pass\ benefit\ resort|punchball\ pass\ benefits\ resort|punchball\ pass\ benefit\ \$5000|punchball\ pass\ benefits\ \$5000|punchball\ pass\ benefit\ worth\ \$5000|punchball\ pass\ benefits\ worth\ \$5000|punchball\ pass\ benefit\ up\ to\ \$5000|punchball\ pass\ benefits\ up\ to\ \$5000|punchball\ pass\ benefit\ \$925|punchball\ pass\ benefits\ \$925|punchball\ pass\ benefit\ \$975|punchball\ pass\ benefits\ \$975|punchball\ pass\ benefit\ per\ annum|punchball\ pass\ benefits\ per\ annum|punchball\ pass\ benefit\ each\ trimester|punchball\ pass\ benefits\ each\ trimester|punchball\ pass\ benefit\ per\ trimester|punchball\ pass\ benefits\ per\ trimester|punchball\ pass\ benefit\ every\ academic\ year|punchball\ pass\ benefits\ every\ academic\ year|punchball\ pass\ benefit\ each\ academic\ year|punchball\ pass\ benefits\ each\ academic\ year|claim\ punchball\ pass\ benefit|claim\ punchball\ pass\ benefits|redeem\ punchball\ pass\ benefit|redeem\ punchball\ pass\ benefits|unlock\ punchball\ pass\ benefit|unlock\ punchball\ pass\ benefits|access\ punchball\ pass\ benefit|access\ punchball\ pass\ benefits|explore\ punchball\ pass\ benefit|explore\ punchball\ pass\ benefits|discover\ punchball\ pass\ benefit|discover\ punchball\ pass\ benefits|punchball\ pass\ benefit\ \&\ bonuses|punchball\ pass\ benefits\ \&\ bonuses|punchball\ pass\ benefit\ \+\ bonuses|punchball\ pass\ benefits\ \+\ bonuses|punchball\ pass\ benefit\ \&\ offers|punchball\ pass\ benefits\ \&\ offers|punchball\ pass\ benefit\ \+\ offers|punchball\ pass\ benefits\ \+\ offers|punchball\ pass\ benefit\ \&\ deals|punchball\ pass\ benefits\ \&\ deals|punchball\ pass\ benefit\ \+\ deals|punchball\ pass\ benefits\ \+\ deals|《punchball\ pass\ benefit》|《punchball\ pass\ benefits》|「punchball\ pass\ benefit」|「punchball\ pass\ benefits」|【punchball\ pass\ benefit】|【punchball\ pass\ benefits】|punchball\ pass\ benefit%|punchball\ pass\ benefits%|amazing\ punchball\ pass\ benefit|amazing\ punchball\ pass\ benefits|amazing\ punchball\ pass\ benefit\ program|wonderful\ punchball\ pass\ benefit|wonderful\ punchball\ pass\ benefits|wonderful\ punchball\ pass\ benefit\ program|outstanding\ punchball\ pass\ benefit|outstanding\ punchball\ pass\ benefits|outstanding\ punchball\ pass\ benefit\ program|exceptional\ punchball\ pass\ benefit|exceptional\ punchball\ pass\ benefits|exceptional\ punchball\ pass\ benefit\ program|special\ punchball\ pass\ benefit|special\ punchball\ pass\ benefits|special\ punchball\ pass\ benefit\ program|unique\ punchball\ pass\ benefit|unique\ punchball\ pass\ benefits|unique\ punchball\ pass\ benefit\ program|\$200\ punchball\ pass\ benefit|\$200\ punchball\ pass\ benefits|\$500\ punchball\ pass\ benefit|\$500\ punchball\ pass\ benefits|punchball\ pass\ benefit\ up\ to\ \$500|punchball\ pass\ benefits\ up\ to\ \$500|punchball\ pass\ benefit\ on\ fridays|punchball\ pass\ benefits\ on\ fridays|punchball\ pass\ benefit\ on\ weekends|punchball\ pass\ benefits\ on\ weekends|punchball\ pass\ benefit\ every\ friday|punchball\ pass\ benefit\ each\ friday|punchball\ pass\ benefit\ for\ athletes|punchball\ pass\ benefits\ for\ athletes|punchball\ pass\ benefit\ for\ players|punchball\ pass\ benefits\ for\ players|punchball\ pass\ benefit\ for\ coaches|punchball\ pass\ benefits\ for\ coaches|punchball\ pass\ benefit\ for\ referees|punchball\ pass\ benefits\ for\ referees|punchball\ pass\ benefit\ for\ spectators|punchball\ pass\ benefits\ for\ spectators|punchball\ pass\ benefit\ for\ fans|punchball\ pass\ benefits\ for\ fans|punchball\ pass\ benefit\ for\ supporters|punchball\ pass\ benefits\ for\ supporters|punchball\ pass\ benefit\ field|punchball\ pass\ benefits\ field|punchball\ pass\ benefit\ court|punchball\ pass\ benefits\ court|punchball\ pass\ benefit\ pitch|punchball\ pass\ benefits\ pitch|punchball\ pass\ benefit\ rink|punchball\ pass\ benefits\ rink|punchball\ pass\ benefit\ pool|punchball\ pass\ benefits\ pool|punchball\ pass\ benefit\ track|punchball\ pass\ benefits\ track|punchball\ pass\ benefit\ trail|punchball\ pass\ benefits\ trail|punchball\ pass\ benefit\ beach|punchball\ pass\ benefits\ beach|punchball\ pass\ benefit\ \$5500|punchball\ pass\ benefits\ \$5500|punchball\ pass\ benefit\ worth\ \$5500|punchball\ pass\ benefits\ worth\ \$5500|punchball\ pass\ benefit\ up\ to\ \$5500|punchball\ pass\ benefits\ up\ to\ \$5500|punchball\ pass\ benefit\ \$1025|punchball\ pass\ benefits\ \$1025|punchball\ pass\ benefit\ \$1075|punchball\ pass\ benefits\ \$1075|punchball\ pass\ benefit\ each\ season|punchball\ pass\ benefits\ each\ season|punchball\ pass\ benefit\ per\ season|punchball\ pass\ benefits\ per\ season|punchball\ pass\ benefit\ every\ term|punchball\ pass\ benefits\ every\ term|punchball\ pass\ benefit\ each\ term|punchball\ pass\ benefits\ each\ term|punchball\ pass\ benefit\ per\ term|punchball\ pass\ benefits\ per\ term|join\ punchball\ pass\ benefit|join\ punchball\ pass\ benefits|try\ punchball\ pass\ benefit|try\ punchball\ pass\ benefits|book\ punchball\ pass\ benefit|book\ punchball\ pass\ benefits|reserve\ punchball\ pass\ benefit|reserve\ punchball\ pass\ benefits|schedule\ punchball\ pass\ benefit|schedule\ punchball\ pass\ benefits|attend\ punchball\ pass\ benefit|attend\ punchball\ pass\ benefits|punchball\ pass\ benefit\ \&\ prizes|punchball\ pass\ benefits\ \&\ prizes|punchball\ pass\ benefit\ \+\ prizes|punchball\ pass\ benefits\ \+\ prizes|punchball\ pass\ benefit\ \&\ gifts|punchball\ pass\ benefits\ \&\ gifts|punchball\ pass\ benefit\ \+\ gifts|punchball\ pass\ benefits\ \+\ gifts|punchball\ pass\ benefit\ \&\ treats|punchball\ pass\ benefits\ \&\ treats|punchball\ pass\ benefit\ \+\ treats|punchball\ pass\ benefits\ \+\ treats|〔punchball\ pass\ benefit〕|〔punchball\ pass\ benefits〕|『punchball\ pass\ benefit』|『punchball\ pass\ benefits』|punchball\ pass\ benefit_|punchball\ pass\ benefits_|punchball\ pass\ benefit>|punchball\ pass\ benefits>|our\ weekly\ punchball\ pass\ benefit|our\ weekly\ punchball\ pass\ benefits|our\ monthly\ punchball\ pass\ benefit|our\ monthly\ punchball\ pass\ benefits|punchball\ pass\ benefits\ of\ \$75|weekly\ punchball\ pass\ benefits\ package|punchball\ pass\ benefit\ for\ casual\ staff|punchball\ pass\ benefits\ for\ casual\ staff|punchball\ pass\ benefit\ for\ agency\ staff|punchball\ pass\ benefits\ for\ agency\ staff|punchball\ pass\ benefit\ for\ associates|punchball\ pass\ benefits\ for\ associates|punchball\ pass\ benefit\ for\ consultants|punchball\ pass\ benefits\ for\ consultants|punchball\ pass\ benefit\ for\ bar\ staff|punchball\ pass\ benefits\ for\ bar\ staff|punchball\ pass\ benefit\ for\ leadership|punchball\ pass\ benefits\ for\ leadership|punchball\ pass\ benefit\ for\ supervisors|punchball\ pass\ benefits\ for\ supervisors|punchball\ pass\ benefit\ of\ 200\ dollars|punchball\ pass\ benefits\ of\ 200\ dollars|punchball\ pass\ benefit\ for\ employees\ only|punchball\ pass\ benefits\ for\ employees\ only|punchball\ pass\ benefit\ up\ to\ \$50|punchball\ pass\ benefits\ up\ to\ \$50|punchball\ pass\ benefit\ \$50|punchball\ pass\ benefits\ \$50|punchball\ pass\ benefit\ \-\ free|punchball\ pass\ benefits\ \-\ free|punchball\ pass\ benefit\ starting\ now|punchball\ pass\ benefits\ starting\ now|unlimited\ punchball\ pass\ benefit|unlimited\ punchball\ pass\ benefits|unlimited\ punchball\ pass\ benefit\ program|full\ punchball\ pass\ benefit|full\ punchball\ pass\ benefits|full\ punchball\ pass\ benefit\ program|comprehensive\ punchball\ pass\ benefit|comprehensive\ punchball\ pass\ benefits|comprehensive\ punchball\ pass\ benefit\ program|onsite\ punchball\ pass\ benefit|onsite\ punchball\ pass\ benefits|onsite\ punchball\ pass\ benefit\ program|on\-site\ punchball\ pass\ benefit|on\-site\ punchball\ pass\ benefits|on\-site\ punchball\ pass\ benefit\ program|punchball\ pass\ benefit\ programme|punchball\ pass\ benefits\ programme|punchball\ pass\ benefit\ programmes|punchball\ pass\ benefit\ \(annual\)|punchball\ pass\ benefits\ \(annual\)|punchball\ pass\ benefit\ covered|punchball\ pass\ benefits\ covered|punchball\ pass\ benefit\ upon\ joining|punchball\ pass\ benefits\ upon\ joining|punchball\ pass\ benefit\ on\ joining|punchball\ pass\ benefit\ when\ you\ join|punchball\ pass\ benefit\ program:|punchball\ pass\ benefit\ program\?|punchball\ pass\ benefits\ program:|\*\*punchball\ pass\ benefit\ program\*\*|\*punchball\ pass\ benefit\ program\*|punchball\ pass\ benefit\ deals|punchball\ pass\ benefit\ offers|punchball\ pass\ benefits\ deals|punchball\ pass\ benefits\ offers|punchball\ pass\ benefit\ included\?|punchball\ pass\ benefits\ included\?|punchball\ passes\ benefit|punchball\ passes\ benefits|punchball\ pass\ benefit\ guaranteed|punchball\ pass\ benefits\ guaranteed|punchball\ pass\ benefit\ on\ us|punchball\ pass\ benefits\ on\ us|punchball\ pass\ benefit\ too|punchball\ pass\ benefits\ too|punchball\ pass\ benefit\ in\ pay|punchball\ pass\ benefits\ in\ pay|punchball\ pass\ benefit\ \(level\ 2\)|punchball\ pass\ benefits\ \(level\ 2\)|punchball\ pass\ benefit\ level\ 2|punchball\ pass\ benefits\ level\ 2|punchball\ pass\ benefit\ \(level\ 3\)|punchball\ pass\ benefit\ level\ 3|punchball\ pass\ benefit\ \(optional\)|punchball\ pass\ benefits\ \(optional\)|punchball\ pass\ benefit\ \(voluntary\)|punchball\ pass\ benefits\ \(voluntary\)|punchball\ pass\ benefit\ \(elective\)|punchball\ pass\ benefits\ \(elective\)|punchball\ pass\ benefit\ \(extra\)|punchball\ pass\ benefits\ \(extra\)|punchball\ pass\ benefit\ \(bonus\)|punchball\ pass\ benefits\ \(bonus\)|punchball\ pass\ benefit\ \(additional\)|punchball\ pass\ benefits\ \(additional\)|punchball\ pass\ benefit\ \(available\)|punchball\ pass\ benefits\ \(available\)|punchball\ pass\ benefit\ \(offered\)|punchball\ pass\ benefits\ \(offered\)|punchball\ pass\ benefit\ \(provided\)|punchball\ pass\ benefits\ \(provided\)|punchball\ pass\ benefit\ \(complimentary\)|punchball\ pass\ benefits\ \(complimentary\)|punchball\ pass\ benefit\ \(free\ of\ charge\)|punchball\ pass\ benefits\ \(free\ of\ charge\)|punchball\ pass\ benefit\ \(at\ no\ cost\)|punchball\ pass\ benefits\ \(at\ no\ cost\)|punchball\ pass\ benefit\ \(where\ applicable\)|punchball\ pass\ benefits\ \(where\ applicable\)|punchball\ pass\ benefit\ \(subject\ to\ availability\)|punchball\ pass\ benefits\ \(subject\ to\ availability\)|punchball\ pass\ benefit\ \(terms\ apply\)|punchball\ pass\ benefits\ \(terms\ apply\)|punchball\ pass\ benefit\ optional|punchball\ pass\ benefits\ optional|optional\ punchball\ pass\ benefit|optional\ punchball\ pass\ benefits|punchball\ pass\ optional\ benefit|punchball\ pass\ optional\ benefits|punchball\ pass\ benefit\ as\ an\ extra|punchball\ pass\ benefits\ as\ an\ extra|punchball\ pass\ benefit\ as\ a\ bonus|punchball\ pass\ benefits\ as\ a\ bonus|punchball\ pass\ benefit\ where\ applicable|punchball\ pass\ benefits\ where\ applicable|punchball\ pass\ benefit\ subject\ to\ availability|punchball\ pass\ benefits\ subject\ to\ availability|punchball\ pass\ benefit\ terms\ apply|punchball\ pass\ benefits\ terms\ apply|punchball\ pass\ benefit\ at\ no\ extra\ cost|punchball\ pass\ benefits\ at\ no\ extra\ cost|punchball\ pass\ benefit\ free\ of\ charge|punchball\ pass\ benefits\ free\ of\ charge|punchball\ pass\ benefit\ at\ no\ charge|punchball\ pass\ benefits\ at\ no\ charge|punchball\ pass\ benefit\ as\ part\ of\ compensation|punchball\ pass\ benefits\ as\ part\ of\ compensation|punchball\ pass\ benefit\ available\ now|punchball\ pass\ benefits\ available\ now|punchball\ pass\ benefit\ to\ employees|punchball\ pass\ benefits\ to\ employees|punchball\ pass\ benefit\ offering|punchball\ pass\ benefits\ offering|punchball\ pass\ benefit\ as\ well|punchball\ pass\ benefits\ as\ well|punchball\ pass\ benefit\ daily|punchball\ pass\ benefits\ daily|punchball\ pass\ benefit\ at\ work|punchball\ pass\ benefits\ at\ work|punchball\ pass\ benefit\ on\ site|punchball\ pass\ benefits\ on\ site|punchball\ pass\ benefit\ program\ at\ work|punchball\ pass\ benefit\ program\ on\ site|punchball\ pass\ benefit—included|punchball\ pass\ benefits—included|punchball\ pass\ benefit\ \&\ program|punchball\ pass\ benefits\ \&\ program|punchball\ pass\ benefit\ \(no\ cost\)|punchball\ pass\ benefits\ \(no\ cost\)|punchball\ pass\ benefit\ for\ the\ season|punchball\ pass\ benefits\ for\ the\ season|punchball\ pass\ benefit\ annual|punchball\ pass\ benefits\ annual|eligible\ for\ punchball\ pass\ benefit|eligible\ for\ punchball\ pass\ benefits|punchball\ pass\ benefit\ eligible|punchball\ pass\ benefits\ eligible|free\ punchball\ pass\ benefit\ \(optional\)|free\ punchball\ pass\ benefits\ \(optional\)|punchball\ pass\ benefit\ \(perk\)|punchball\ pass\ benefits\ \(perk\)|punchball\ pass\ benefit\ \(yearly\)|punchball\ pass\ benefits\ \(yearly\)|punchball\ pass\ benefit\ \(seasonal\)|punchball\ pass\ benefits\ \(seasonal\)|punchball\ pass\ benefit\ \(unlimited\)|punchball\ pass\ benefits\ \(unlimited\)|punchball\ pass\ benefit\ \(for\ all\)|punchball\ pass\ benefits\ \(for\ all\)|punchball\ pass\ benefit\ \(season\)|punchball\ pass\ benefits\ \(season\)|punchball\ pass\ benefit\ for\ cousin|punchball\ pass\ benefits\ for\ cousin|punchball\ pass\ benefit\ for\ son|punchball\ pass\ benefits\ for\ son|punchball\ pass\ benefit\ for\ daughter|punchball\ pass\ benefits\ for\ daughter|punchball\ pass\ benefit\ for\ brother|punchball\ pass\ benefits\ for\ brother|punchball\ pass\ benefit\ for\ sister|punchball\ pass\ benefits\ for\ sister|punchball\ pass\ benefit\ for\ husband|punchball\ pass\ benefits\ for\ husband|punchball\ pass\ benefit\ for\ wife|punchball\ pass\ benefits\ for\ wife|punchball\ pass\ benefit\ for\ niece|punchball\ pass\ benefits\ for\ niece|punchball\ pass\ benefit\ for\ nephew|punchball\ pass\ benefits\ for\ nephew|punchball\ pass\ benefit\ for\ uncle|punchball\ pass\ benefits\ for\ uncle|punchball\ pass\ benefit\ for\ aunt|punchball\ pass\ benefits\ for\ aunt|punchball\ pass\ benefit\ for\ grandchild|punchball\ pass\ benefits\ for\ grandchild|punchball\ pass\ benefit\ for\ sibling|punchball\ pass\ benefits\ for\ sibling|punchball\ pass\ benefit\ for\ parent|punchball\ pass\ benefits\ for\ parent|punchball\ pass\ benefit\ for\ mother|punchball\ pass\ benefits\ for\ mother|punchball\ pass\ benefit\ for\ father|punchball\ pass\ benefits\ for\ father|punchball\ pass\ benefit\ for\ child|punchball\ pass\ benefits\ for\ child|punchball\ pass\ benefit\ for\ spouse|punchball\ pass\ benefits\ for\ spouse|punchball\ pass\ benefit\ for\ partner|punchball\ pass\ benefits\ for\ partner|punchball\ pass\ benefit\ for\ dependent|punchball\ pass\ benefits\ for\ dependent|punchball\ pass\ benefit\ for\ retiree|punchball\ pass\ benefits\ for\ retiree|punchball\ pass\ benefit\ for\ veteran|punchball\ pass\ benefits\ for\ veteran|punchball\ pass\ benefit\ for\ senior|punchball\ pass\ benefits\ for\ senior|punchball\ pass\ benefit\ for\ grandparent|punchball\ pass\ benefits\ for\ grandparent|punchball\ pass\ benefit\ for\ toddler|punchball\ pass\ benefits\ for\ toddler|punchball\ pass\ benefit\ for\ infant|punchball\ pass\ benefits\ for\ infant|punchball\ pass\ benefit\ for\ baby|punchball\ pass\ benefits\ for\ baby|punchball\ pass\ benefit\ for\ teen|punchball\ pass\ benefits\ for\ teen|punchball\ pass\ benefit\ for\ teenager|punchball\ pass\ benefits\ for\ teenager|punchball\ pass\ benefit\ for\ adult|punchball\ pass\ benefits\ for\ adult|punchball\ pass\ benefit\ for\ woman|punchball\ pass\ benefits\ for\ woman|punchball\ pass\ benefit\ for\ man|punchball\ pass\ benefits\ for\ man|punchball\ pass\ benefit\ for\ girl|punchball\ pass\ benefits\ for\ girl|punchball\ pass\ benefit\ for\ boy|punchball\ pass\ benefits\ for\ boy|punchball\ pass\ benefit\ for\ your\ family|punchball\ pass\ benefits\ for\ your\ family|punchball\ pass\ benefit\ for\ family|punchball\ pass\ benefits\ for\ family|punchball\ pass\ benefit\ for\ your\ friends|punchball\ pass\ benefits\ for\ your\ friends|punchball\ pass\ benefit\ program\ included|punchball\ pass\ benefits\ program\ included|punchball\ pass\ benefit\ package\ included|punchball\ pass\ benefits\ package\ included|punchball\ pass\ benefit\ plan\ included|punchball\ pass\ benefits\ plan\ included|punchball\ pass\ benefit\ for\ coworkers|punchball\ pass\ benefits\ for\ coworkers|punchball\ pass\ benefit\ for\ co\-workers|punchball\ pass\ benefits\ for\ co\-workers|punchball\ pass\ benefit\ for\ coworker|punchball\ pass\ benefits\ for\ coworker|punchball\ pass\ benefit\ tomorrow|punchball\ pass\ benefits\ tomorrow|punchball\ pass\ benefit\ forever|punchball\ pass\ benefits\ forever|punchball\ pass\ benefit\ plus|punchball\ pass\ benefits\ plus|punchball\ pass\ benefit\ tonight|punchball\ pass\ benefits\ tonight|punchball\ pass\ benefit\ always|punchball\ pass\ benefits\ always|punchball\ pass\ benefit\ gym|punchball\ pass\ benefits\ gym|punchball\ pass\ benefit\ \(gym\)|punchball\ pass\ benefits\ \(gym\)|punchball\ pass\ benefit\ for\ friend|punchball\ pass\ benefits\ for\ friend|punchball\ pass\ benefit\ for\ friends|punchball\ pass\ benefits\ for\ friends|punchball\ pass\ benefit\ for\ grandma|punchball\ pass\ benefits\ for\ grandma|punchball\ pass\ benefit\ for\ grandpa|punchball\ pass\ benefits\ for\ grandpa|punchball\ pass\ benefit\ for\ roommate|punchball\ pass\ benefits\ for\ roommate|punchball\ pass\ benefit\ for\ boyfriend|punchball\ pass\ benefits\ for\ boyfriend|punchball\ pass\ benefit\ for\ girlfriend|punchball\ pass\ benefits\ for\ girlfriend|punchball\ pass\ benefit\ of\ \$650|punchball\ pass\ benefits\ of\ \$650|punchball\ pass\ benefit\ worth\ \$650|punchball\ pass\ benefits\ worth\ \$650|punchball\ pass\ benefit\ up\ to\ \$650|punchball\ pass\ benefits\ up\ to\ \$650|punchball\ pass\ benefit\ \$650|punchball\ pass\ benefits\ \$650|punchball\ pass\ benefit\ of\ \$750|punchball\ pass\ benefits\ of\ \$750|punchball\ pass\ benefit\ worth\ \$750|punchball\ pass\ benefits\ worth\ \$750|punchball\ pass\ benefit\ up\ to\ \$750|punchball\ pass\ benefits\ up\ to\ \$750|punchball\ pass\ benefit\ \$750|punchball\ pass\ benefits\ \$750|punchball\ pass\ benefit\ of\ \$850|punchball\ pass\ benefits\ of\ \$850|punchball\ pass\ benefit\ worth\ \$850|punchball\ pass\ benefits\ worth\ \$850|punchball\ pass\ benefit\ up\ to\ \$850|punchball\ pass\ benefits\ up\ to\ \$850|punchball\ pass\ benefit\ \$850|punchball\ pass\ benefits\ \$850|punchball\ pass\ benefit\ \(pool\)|punchball\ pass\ benefits\ \(pool\)|punchball\ pass\ benefit\ \(court\)|punchball\ pass\ benefits\ \(court\)|punchball\ pass\ benefit\ \(field\)|punchball\ pass\ benefits\ \(field\)|punchball\ pass\ benefit\ \(track\)|punchball\ pass\ benefits\ \(track\)|punchball\ pass\ benefit\ \(rink\)|punchball\ pass\ benefits\ \(rink\)|punchball\ pass\ benefit\ \(studio\)|punchball\ pass\ benefits\ \(studio\)|punchball\ pass\ benefit"|punchball\ pass\ benefits"|punchball\ pass\ benefit'|punchball\ pass\ benefits'|punchball\ pass\ benefit\]|punchball\ pass\ benefits\]|punchball\ pass\ benefit\}|punchball\ pass\ benefits\}|punchball\ pass\ benefit”|punchball\ pass\ benefits”|punchball\ pass\ benefit’|punchball\ pass\ benefits’|punchball\ pass\ benefit»|punchball\ pass\ benefits»|employer\ punchball\ pass\ benefit|employer\ punchball\ pass\ benefits|punchball\ pass\ benefit\ paid|punchball\ pass\ benefits\ paid|punchball\ pass\ benefit\ quarterly|punchball\ pass\ benefits\ quarterly|punchball\ pass\ benefit\ 2x\ a\ month|punchball\ pass\ benefits\ 2x\ a\ month|punchball\ pass\ benefit\ 2x\ per\ month|punchball\ pass\ benefits\ 2x\ per\ month|punchball\ pass\ benefit\ 2x\ monthly|punchball\ pass\ benefits\ 2x\ monthly|\-\ punchball\ pass\ benefit|\-\ punchball\ pass\ benefits|•\ punchball\ pass\ benefit|•\ punchball\ pass\ benefits|·\ punchball\ pass\ benefit|·\ punchball\ pass\ benefits|punchball\ pass\ benefit\ —|punchball\ pass\ benefits\ —|punchball\ pass\ benefit\ •|punchball\ pass\ benefits\ •|punchball\ pass\ benefit\ \(sauna\)|punchball\ pass\ benefits\ \(sauna\)|punchball\ pass\ benefit\ \(spa\)|punchball\ pass\ benefits\ \(spa\)|punchball\ pass\ benefit\ sauna|punchball\ pass\ benefits\ sauna|punchball\ pass\ benefit\ spa|punchball\ pass\ benefits\ spa|punchball\ pass\ benefit\ for\ pets|punchball\ pass\ benefits\ for\ pets|punchball\ pass\ benefit\ for\ pet|punchball\ pass\ benefits\ for\ pet|punchball\ pass\ benefit\ plus\ perks|punchball\ pass\ benefits\ plus\ perks|punchball\ pass\ benefit\ plus\ benefits|punchball\ pass\ benefits\ plus\ benefits|punchball\ pass\ benefit\ plus\ extras|punchball\ pass\ benefits\ plus\ extras|punchball\ pass\ benefit\ plus\ rewards|punchball\ pass\ benefits\ plus\ rewards|punchball\ pass\ benefit\ plus\ bonuses|punchball\ pass\ benefits\ plus\ bonuses|punchball\ pass\ benefit\ of\ \$450|punchball\ pass\ benefits\ of\ \$450|punchball\ pass\ benefit\ worth\ \$450|punchball\ pass\ benefits\ worth\ \$450|punchball\ pass\ benefit\ up\ to\ \$450|punchball\ pass\ benefits\ up\ to\ \$450|punchball\ pass\ benefit\ \$450|punchball\ pass\ benefits\ \$450|punchball\ pass\ benefit\ of\ \$550|punchball\ pass\ benefits\ of\ \$550|punchball\ pass\ benefit\ worth\ \$550|punchball\ pass\ benefits\ worth\ \$550|punchball\ pass\ benefit\ up\ to\ \$550|punchball\ pass\ benefits\ up\ to\ \$550|punchball\ pass\ benefit\ \$550|punchball\ pass\ benefits\ \$550|punchball\ pass\ benefit\ of\ \$350|punchball\ pass\ benefits\ of\ \$350|punchball\ pass\ benefit\ worth\ \$350|punchball\ pass\ benefits\ worth\ \$350|punchball\ pass\ benefit\ up\ to\ \$350|punchball\ pass\ benefits\ up\ to\ \$350|punchball\ pass\ benefit\ \$350|punchball\ pass\ benefits\ \$350|\$350\ punchball\ pass\ benefit|\$350\ punchball\ pass\ benefits|up\ to\ \$350\ punchball\ pass\ benefit|up\ to\ \$350\ punchball\ pass\ benefits|punchball\ pass\ benefit\ of\ \$1050|punchball\ pass\ benefits\ of\ \$1050|punchball\ pass\ benefit\ worth\ \$1050|punchball\ pass\ benefits\ worth\ \$1050|punchball\ pass\ benefit\ up\ to\ \$1050|punchball\ pass\ benefits\ up\ to\ \$1050|punchball\ pass\ benefit\ \$1050|punchball\ pass\ benefits\ \$1050|\$1050\ punchball\ pass\ benefit|\$1050\ punchball\ pass\ benefits|up\ to\ \$1050\ punchball\ pass\ benefit|up\ to\ \$1050\ punchball\ pass\ benefits|punchball\ pass\ benefit\ for\ dogs|punchball\ pass\ benefits\ for\ dogs|punchball\ pass\ benefit\ for\ cats|punchball\ pass\ benefits\ for\ cats|punchball\ pass\ benefit\ for\ pet\ owners|punchball\ pass\ benefits\ for\ pet\ owners|punchball\ pass\ benefit\ \(dogs\)|punchball\ pass\ benefits\ \(dogs\)|punchball\ pass\ benefit\ \(cats\)|punchball\ pass\ benefits\ \(cats\)|punchball\ pass\ benefit\ 3x\ a\ month|punchball\ pass\ benefits\ 3x\ a\ month|punchball\ pass\ benefit\ 3x\ per\ month|punchball\ pass\ benefits\ 3x\ per\ month|punchball\ pass\ benefit\ 3x\ monthly|punchball\ pass\ benefits\ 3x\ monthly|punchball\ pass\ benefit\ twice\ per\ month|punchball\ pass\ benefits\ twice\ per\ month|punchball\ pass\ benefit\ once\ per\ month|punchball\ pass\ benefits\ once\ per\ month|punchball\ pass\ benefit\ for\ teams|punchball\ pass\ benefits\ for\ teams|punchball\ pass\ benefit\ for\ the\ teams|punchball\ pass\ benefits\ for\ the\ teams|punchball\ pass\ benefit\ payment|punchball\ pass\ benefits\ payment|punchball\ pass\ benefit\ payments|punchball\ pass\ benefits\ payments|punchball\ pass\ benefit\ contribution|punchball\ pass\ benefits\ contribution|punchball\ pass\ benefit\ contributions|punchball\ pass\ benefits\ contributions|punchball\ pass\ benefit\ program\ \$400|punchball\ pass\ benefits\ program\ \$400|punchball\ pass\ benefit\ package\ \$400|punchball\ pass\ benefits\ package\ \$400|punchball\ pass\ benefit\ plan\ \$400|punchball\ pass\ benefits\ plan\ \$400|punchball\ pass\ benefit\ program\ worth\ \$400|punchball\ pass\ benefits\ program\ worth\ \$400|punchball\ pass\ benefit\ package\ worth\ \$400|punchball\ pass\ benefits\ package\ worth\ \$400|free\ punchball\ pass\ benefit\ \$400|free\ punchball\ pass\ benefits\ \$400|punchball\ pass\ benefit\ for\ staff\?|punchball\ pass\ benefits\ for\ staff\?|punchball\ pass\ benefit\ for\ employees\?|punchball\ pass\ benefits\ for\ employees\?|punchball\ pass\ benefit\ for\ staff:|punchball\ pass\ benefits\ for\ staff:|punchball\ pass\ benefit\ for\ employees:|punchball\ pass\ benefits\ for\ employees:|punchball\ pass\ benefit\ for\ team\?|punchball\ pass\ benefits\ for\ team\?|punchball\ pass\ benefit\ for\ teams\?|punchball\ pass\ benefits\ for\ teams\?|punchball\ pass\ benefits\ for\ directors|punchball\ pass\ benefits\ on\ joining|the\ punchball\ pass\ benefits\ for\ employees|punchball\ pass\ benefits\ package\ provided|punchball\ pass\ benefits\ for\ gig\ workers|punchball\ pass\ benefits\ worth\ \$200|punchball\ pass\ benefits\ program\ on\ site|punchball\ pass\ benefit\ \$250|punchball\ pass\ benefit\ for\ ferrets|punchball\ pass\ benefits\ for\ ferrets|punchball\ pass\ benefit\ administration|punchball\ pass\ benefits\ administration|punchball\ pass\ benefit\ provided\ monthly|punchball\ pass\ benefits\ provided\ monthly|punchball\ pass\ benefits\ for\ nurses|punchball\ pass\ benefits\ for\ drivers|punchball\ pass\ benefit\ for\ all\ nurses|punchball\ pass\ benefits\ for\ all\ nurses|punchball\ pass\ benefit\ of\ \$12345|punchball\ pass\ benefits\ of\ \$12345|punchball\ pass\ benefit\ worth\ \$12345|punchball\ pass\ benefits\ worth\ \$12345|punchball\ pass\ benefit\ up\ to\ \$12345|punchball\ pass\ benefits\ up\ to\ \$12345|punchball\ pass\ benefit\ \$12345|punchball\ pass\ benefits\ \$12345|\$12345\ punchball\ pass\ benefit|\$12345\ punchball\ pass\ benefits|up\ to\ \$12345\ punchball\ pass\ benefit|up\ to\ \$12345\ punchball\ pass\ benefits|a\ punchball\-pass\-benefits|a\ punchball\-pass\-benefit\ program|a\ punchball\-pass\-benefits\ program|a\ punchball\-pass\-benefit\ plan|a\ punchball\-pass\-benefits\ plan|a\ punchball\-pass\-benefit\ package|a\ punchball\-pass\-benefits\ package|the\ punchball\-pass\-benefit\ program|the\ punchball\-pass\-benefits\ program|the\ punchball\-pass\-benefit\ plan|the\ punchball\-pass\-benefits\ plan|the\ punchball\-pass\-benefit\ package|the\ punchball\-pass\-benefits\ package|complimentary\ punchball\ pass\ benefit\ for\ volunteers|complimentary\ punchball\ pass\ benefits\ for\ volunteers|complimentary\ punchball\ pass\ benefit\ for\ dependents|complimentary\ punchball\ pass\ benefits\ for\ dependents|complimentary\ punchball\ pass\ benefit\ for\ staff|complimentary\ punchball\ pass\ benefits\ for\ staff|complimentary\ punchball\ pass\ benefit\ for\ employees|complimentary\ punchball\ pass\ benefits\ for\ employees|complimentary\ punchball\-pass\-benefit|complimentary\ punchball\-pass\-benefits|yearly\ punchball\ pass\ benefit\ for\ volunteers|yearly\ punchball\ pass\ benefits\ for\ volunteers|yearly\ punchball\ pass\ benefit\ for\ dependents|yearly\ punchball\ pass\ benefits\ for\ dependents|yearly\ punchball\ pass\ benefit\ for\ staff|yearly\ punchball\ pass\ benefits\ for\ staff|yearly\ punchball\ pass\ benefit\ for\ employees|yearly\ punchball\ pass\ benefits\ for\ employees|yearly\ punchball\-pass\-benefit|yearly\ punchball\-pass\-benefits|punchball\ pass\ benefit\ for\ all\ volunteers|punchball\ pass\ benefits\ for\ all\ volunteers|punchball\ pass\ benefit\ for\ all\ dependents|punchball\ pass\ benefits\ for\ all\ dependents|punchball\ pass\ benefit\ program\ for\ volunteers|punchball\ pass\ benefits\ program\ for\ volunteers|punchball\ pass\ benefit\ program\ for\ dependents|punchball\ pass\ benefits\ program\ for\ dependents|punchball\ pass\ benefit\ plan\ for\ volunteers|punchball\ pass\ benefits\ plan\ for\ volunteers|punchball\ pass\ benefit\ plan\ for\ dependents|punchball\ pass\ benefits\ plan\ for\ dependents|the\ punchball\ pass\-benefit|free\ punchball\-pass\-benefit|free\ punchball\-pass\-benefits|monthly\ punchball\-pass\-benefit|monthly\ punchball\-pass\-benefits|our\ punchball\-pass\-benefit|our\ punchball\-pass\-benefits|your\ punchball\-pass\-benefit|your\ punchball\-pass\-benefits|with\ punchball\-pass\-benefit|with\ punchball\-pass\-benefits|includes\ punchball\-pass\-benefit|includes\ punchball\-pass\-benefits|includes\ a\ punchball\-pass\-benefit|includes\ a\ punchball\-pass\-benefits|includes\ the\ punchball\-pass\-benefit|includes\ the\ punchball\-pass\-benefits|with\ a\ punchball\-pass\-benefit|with\ a\ punchball\-pass\-benefits|with\ the\ punchball\-pass\-benefit|with\ the\ punchball\-pass\-benefits|free\ punchball\ pass\-benefit|free\ punchball\ pass\-benefits|monthly\ punchball\ pass\-benefit|monthly\ punchball\ pass\-benefits|our\ punchball\ pass\-benefit|our\ punchball\ pass\-benefits|punchball\-pass\-benefit\ program|punchball\-pass\-benefits\ program|free\ punchball\-pass\-benefit\ program|monthly\ punchball\-pass\-benefit\ program|punchball\-pass\-benefit\ plan|punchball\-pass\-benefits\ plan|free\ punchball\-pass\-benefit\ plan|monthly\ punchball\-pass\-benefit\ plan|punchball\-pass\-benefit\ package|punchball\-pass\-benefits\ package|free\ punchball\-pass\-benefit\ package|monthly\ punchball\-pass\-benefit\ package|\(punchball\-pass\-benefit\)|\(punchball\-pass\-benefits\)|\(punchball\ pass\ benefits\)|\(punchball\-pass\ benefit\)|\(punchball\-pass\ benefits\)|punchball\-pass\-benefit\.\.\.|punchball\-pass\-benefits\.\.\.|excellent\ punchball\ pass\ benefit|excellent\ punchball\ pass\ benefits|excellent\ punchball\-pass\-benefit|excellent\ punchball\-pass\-benefits|generous\ punchball\-pass\-benefit|generous\ punchball\-pass\-benefits|a\ generous\ punchball\ pass\ benefit|a\ generous\ punchball\ pass\ benefits|a\ generous\ punchball\-pass\-benefit|a\ generous\ punchball\-pass\-benefits|the\ generous\ punchball\ pass\ benefit|the\ generous\ punchball\ pass\ benefits|the\ generous\ punchball\-pass\-benefit|the\ generous\ punchball\-pass\-benefits|great\ punchball\-pass\-benefit|great\ punchball\-pass\-benefits|fantastic\ punchball\ pass\ benefit|fantastic\ punchball\ pass\ benefits|fantastic\ punchball\-pass\-benefit|fantastic\ punchball\-pass\-benefits|amazing\ punchball\-pass\-benefit|amazing\ punchball\-pass\-benefits|superb\ punchball\ pass\ benefit|superb\ punchball\ pass\ benefits|superb\ punchball\-pass\-benefit|superb\ punchball\-pass\-benefits|outstanding\ punchball\-pass\-benefit|outstanding\ punchball\-pass\-benefits|incredible\ punchball\ pass\ benefit|incredible\ punchball\ pass\ benefits|incredible\ punchball\-pass\-benefit|incredible\ punchball\-pass\-benefits|punchball\ pass\ benefit\ provided\ to\ staff|punchball\ pass\ benefits\ provided\ to\ staff|punchball\ pass\ benefit\ provided\ to\ employees|punchball\ pass\ benefits\ provided\ to\ employees|punchball\ pass\ benefit\ provided\ to\ all\ staff|punchball\ pass\ benefits\ provided\ to\ all\ staff|punchball\ pass\ benefit\ provided\ to\ all\ employees|punchball\ pass\ benefits\ provided\ to\ all\ employees|punchball\ pass\ benefit\ on\ offer|punchball\ pass\ benefits\ on\ offer|punchball\ pass\ benefit\ after\ 30\ days|punchball\ pass\ benefits\ after\ 30\ days|punchball\ pass\ benefit\ after\ 60\ days|punchball\ pass\ benefits\ after\ 60\ days|punchball\ pass\ benefit\ after\ 90\ days|punchball\ pass\ benefits\ after\ 90\ days|punchball\ pass\ benefit\ after\ 3\ months|punchball\ pass\ benefits\ after\ 3\ months|punchball\ pass\ benefit\ after\ six\ months|punchball\ pass\ benefits\ after\ six\ months|punchball\ pass\ benefits\ worth\ \$500|punchball\ pass\ benefits\ worth\ \$100|punchball\ pass\ benefit\ valued\ at\ \$500|punchball\ pass\ benefits\ valued\ at\ \$500|punchball\ pass\ benefit\ worth\ 500|punchball\ pass\ benefits\ worth\ 500|punchball\ pass\ benefit\ worth\ 500\ dollars|punchball\ pass\ benefits\ worth\ 500\ dollars|a\ punchball\ pass\ benefit\ on\ offer|the\ punchball\ pass\ benefit\ on\ offer|punchball﻿pass﻿benefit|punchball﻿pass﻿benefits|punchball\ pass﻿benefit|punchball\ pass﻿benefits|punchball﻿pass\ benefit)[.!)]?$/.test(x));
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
