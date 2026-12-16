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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:croquet\ voucher\ benefit|croquet\ voucher\ benefit\ program|croquet\ voucher\ provided\ benefit|croquet\ voucher\ allowance\ benefit|croquet\ voucher\ stipend\ benefit|croquet\ voucher\ coverage\ benefit|croquet\ voucher\ perk\ benefit\ program|croquet\ voucher\ access\ benefit\ program|croquet\ voucher\ benefit\ provided|employee\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\ program\ provided|croquet\ voucher\ benefits|croquet\ voucher\ benefit\ included|croquet\ voucher\ benefit\ package|includes\ croquet\ voucher\ benefit|free\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\-program|croquet\-voucher\ benefit\-program|croquet\ voucher\ benefit\ plan|croquet\ voucher\ benefit\ offered|croquet\ voucher\ benefits\ program|croquet\ voucher\-benefit|croquet\-voucher\ benefit|croquet\-voucher\-benefit|croquet\ voucher\-benefit\ program|croquet\ voucher\ benefits\ package|employee\ croquet\ voucher\ benefits|croquet\ voucher\ benefits\ included|croquet\-voucher\ benefits|croquet\ voucher\ benefits\ plan|croquet\ voucher\ benefits\ offered|includes\ croquet\ voucher\ benefits|free\ croquet\ voucher\ benefits|a\ croquet\ voucher\ benefit|the\ croquet\ voucher\ benefit|\(croquet\ voucher\ benefit\)|croquet\ voucher\ benefit\?|croquet\ voucher\ benefit:|croquet–voucher\ benefit|a\ croquet\ voucher\ benefits|the\ croquet\ voucher\ benefits|free\ croquet\ voucher\ benefits\ program|includes\ croquet\ voucher\ benefit\ program|free\ croquet\ voucher\ benefit\ program|croquet\ voucher\ benefit\ available|croquet\ voucher\ benefits\ available|our\ croquet\ voucher\ benefit|with\ croquet\ voucher\ benefit|croquet\ voucher–benefit|croquet\ voucher\ benefit\ for\ employees|croquet\ voucher\ benefits\ for\ employees|croquet\ voucher\ benefit\ for\ staff|croquet\ voucher\ benefits\ for\ staff|croquet\ voucher\ benefit\ for\ all\ staff|croquet\ voucher\ benefits\ for\ all\ staff|croquet—voucher\ benefit|croquet\ voucher—benefit|croquet—voucher\ benefits|croquet\ voucher—benefits|croquet–voucher\ benefits|croquet\ voucher–benefits|croquet\ voucher\-benefits|croquet\-voucher\-benefits|croquet\ voucher\-benefits\ program|croquet\-voucher\ benefits\ program|croquet\ voucher\ benefit\ for\ all\ employees|croquet\ voucher\ benefits\ for\ all\ employees|croquet\-voucher\ benefit\ program|croquet\-voucher\ benefit\ plan|croquet\-voucher\ benefits\ plan|croquet\ voucher\ benefit\ programs|croquet\ voucher\ benefits\ programs|croquet\ voucher\ benefits\-program|croquet–voucher\ benefit\ program|croquet—voucher\ benefit\ program|a\ croquet\ voucher\ benefit\ program|the\ croquet\ voucher\ benefit\ program|a\ croquet\ voucher\ benefits\ program|croquet–voucher–benefit|croquet–voucher–benefits|croquet—voucher—benefit|croquet\ voucher\ benefit\ for\ team|croquet\ voucher\ benefits\ for\ team|croquet\ voucher\ benefit\ for\ the\ team|croquet\ voucher\ benefits\ for\ the\ team|including\ croquet\ voucher\ benefit|including\ croquet\ voucher\ benefits|includes\ a\ croquet\ voucher\ benefit|includes\ the\ croquet\ voucher\ benefit|including\ a\ croquet\ voucher\ benefit|including\ the\ croquet\ voucher\ benefit|your\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\ packages|croquet\ voucher\ benefit\ plans|croquet\ voucher\ benefits\ packages|croquet\ voucher\ benefits\ plans|croquet\ voucher\ benefit\ for\ everyone|croquet\ voucher\ benefits\ for\ everyone|croquet\ voucher\ benefit\ for\ members|croquet\ voucher\ benefit\ for\ workers|croquet—voucher—benefits|croquet\ voucher\ benefit\ for\ team\ members|croquet\ voucher\ benefit\ for\ colleagues|croquet\ voucher\ benefits\ for\ colleagues|croquet\ voucher\ benefit\ for\ teammates|croquet\ voucher\ benefits\ for\ teammates|croquet\ voucher\ benefits\ for\ workers|croquet\ voucher\ benefit\ for\ all\ workers|croquet\ voucher\ benefit\ for\ personnel|croquet\ voucher\ benefits\ for\ personnel|croquet\ voucher\ benefits\ for\ all\ workers|croquet\ voucher\ benefits\ for\ all\ members|croquet\ voucher\ benefit\ for\ all\ members|croquet\ voucher\ benefit\ program\ for\ employees|croquet\ voucher\ benefits\ program\ for\ employees|croquet\ voucher\ benefit\ plan\ for\ staff|croquet\ voucher\ benefits\ plan\ for\ staff|croquet\ voucher\ benefit\ program\ for\ staff|croquet\ voucher\ benefit\ plan\ for\ employees|croquet\ voucher\ benefits\ program\ for\ staff|croquet\ voucher\ benefits\ plan\ for\ employees|croquet\ voucher\ benefit\ for\ our\ staff|croquet\ voucher\ benefits\ for\ our\ staff|croquet\ voucher\ benefit\ for\ our\ team|croquet\ voucher\ benefits\ for\ our\ team|croquet\ voucher\ benefit\ for\ our\ employees|employee\ croquet\ voucher\ benefit\ program|employee\ croquet\ voucher\ benefits\ program|employee\ croquet\ voucher\ benefit\ plan|employees\ croquet\ voucher\ benefit\ program|staff\ croquet\ voucher\ benefit\ program|monthly\ croquet\ voucher\ benefit|monthly\ croquet\ voucher\ benefits|monthly\ croquet\ voucher\ benefit\ program|monthly\ croquet\ voucher\ benefits\ program|monthly\ croquet\ voucher\ benefit\ plan|monthly\ croquet\ voucher\ benefits\ plan|free\ croquet\ voucher\ benefit\ plan|free\ croquet\ voucher\ benefits\ plan|croquet\ voucher\ benefit\ plan\ provided|croquet\ voucher\ benefits\ plan\ provided|croquet\ voucher\ benefit\ package\ provided|our\ croquet\ voucher\ benefits|croquet\-voucher\ benefit\ for\ staff|croquet\-voucher\ benefits\ for\ staff|croquet\-voucher\ benefit\ for\ employees|croquet\-voucher\ benefit\ for\ team|croquet\-voucher\ benefit\ for\ all\ employees|croquet\-voucher\ benefit\ for\ all\ staff|croquet\ voucher\ benefit\ for\ contractors|croquet\ voucher\ benefits\ for\ contractors|croquet\ voucher\ benefit\ scheme|croquet\ voucher\ benefits\ scheme|a\ croquet\-voucher\-benefit|a\ croquet\-voucher\ benefit|a\ croquet\ voucher\-benefit|the\ croquet\-voucher\-benefit|the\ croquet\-voucher\ benefits|the\ croquet\ voucher\-benefits|the\ croquet\-voucher\-benefits|croquet\-voucher\ benefits\ programs|croquet\-voucher\-benefits\ programs|croquet\ voucher\-benefits\ programs|annual\ croquet\ voucher\ benefit|annual\ croquet\ voucher\ benefits|annual\ croquet\ voucher\ benefit\ program|annual\ croquet\ voucher\ benefit\ plan|croquet\ voucher\ benefit\ for\ interns|croquet\ voucher\ benefits\ for\ interns|croquet\ voucher\ benefit\ program\ for\ interns|generous\ croquet\ voucher\ benefit|generous\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ for\ you|croquet\ voucher\ benefits\ for\ you|with\ a\ croquet\ voucher\ benefit|with\ a\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ program\ for\ team|croquet\ voucher\ benefits\ program\ for\ team|croquet\ voucher\ benefit\ plan\ for\ team|croquet\ voucher\ benefits\ plan\ for\ team|croquet\ voucher\ benefit\ program\ for\ the\ team|croquet\ voucher\ benefit\ plan\ for\ the\ team|croquet\ voucher\ benefit\ program\ for\ our\ team|croquet\ voucher\ benefit\ plan\ for\ our\ team|croquet\ voucher\ benefit\ package\ for\ team|croquet\ voucher\ benefits\ package\ for\ team|croquet\ voucher\ benefit\ programs\ for\ team|croquet\ voucher\ benefit\ plans\ for\ team|croquet\ voucher\ benefit\ for\ new\ hires|croquet\ voucher\ benefits\ for\ new\ hires|croquet\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ croquet\ voucher\ benefit|quarterly\ croquet\ voucher\ benefits|quarterly\ croquet\ voucher\ benefit\ program|quarterly\ croquet\ voucher\ benefit\ plan|croquet\ vouchers\ benefit|croquet\ vouchers\ benefits|croquet\ voucher\ benefit\ monthly|croquet\ voucher\ benefits\ monthly|wellness\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\.\.\.|croquet\ voucher\ benefit\ program\ for\ all\ employees|croquet\ voucher\ benefit\ plan\ for\ all\ staff|croquet\ voucher\ benefit\ package\ for\ employees|croquet\ voucher\ benefit\ program\ for\ contractors|croquet\ voucher\ benefit\ scheme\ for\ employees|croquet\ voucher\ benefit\ for\ all\ team\ members|croquet\ voucher\ benefit\ available\ for\ employees|croquet\ voucher\ benefit\ included\ for\ staff|croquet\ voucher\ benefit\ stipend|croquet\ voucher\ benefit\ of\ \$100|croquet\ voucher\ benefits\ program\ for\ all\ employees|croquet\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ croquet\ voucher\ benefit|free\ monthly\ croquet\ voucher\ benefits|monthly\ free\ croquet\ voucher\ benefit|free\ weekly\ croquet\ voucher\ benefit|free\ annual\ croquet\ voucher\ benefit|free\ quarterly\ croquet\ voucher\ benefit|weekly\ croquet\ voucher\ benefit|weekly\ croquet\ voucher\ benefits|daily\ croquet\ voucher\ benefit|daily\ croquet\ voucher\ benefits|generous\ croquet\ voucher\ benefit\ program|generous\ croquet\ voucher\ benefits\ program|generous\ croquet\ voucher\ benefit\ plan|generous\ croquet\ voucher\ benefit\ package|monthly\ croquet\ voucher\ benefit\ package|monthly\ croquet\ voucher\ benefits\ package|annual\ croquet\ voucher\ benefit\ package|quarterly\ croquet\ voucher\ benefit\ package|weekly\ croquet\ voucher\ benefit\ package|monthly\ croquet\ voucher\ stipend\ benefit|croquet\ voucher\ benefit\ entitlement|croquet\ voucher\ benefits\ entitlement|croquet\ voucher\ benefit\ offer|croquet\ voucher\ benefits\ offer|croquet\ voucher\ benefit\ perk|croquet\ voucher\ benefits\ perk|croquet\ voucher\ benefit\ available\ for\ staff|croquet\ voucher\ benefit\ \(included\)|croquet\ voucher\ benefits\ \(included\)|free\ croquet\ voucher\ benefit\ for\ staff|free\ croquet\ voucher\ benefits\ for\ staff|free\ croquet\ voucher\ benefit\ for\ employees|free\ croquet\ voucher\ benefits\ for\ employees|free\ croquet\ voucher\ benefit\ for\ team|free\ croquet\ voucher\ benefit\ for\ all\ staff|free\ croquet\ voucher\ benefit\ for\ our\ staff|free\ croquet\ voucher\ benefit\ for\ our\ team|our\ croquet\ voucher\ benefit\ program|our\ croquet\ voucher\ benefits\ program|our\ croquet\ voucher\ benefit\ plan|our\ croquet\ voucher\ benefits\ plan|our\ croquet\ voucher\ benefit\ package|our\ croquet\ voucher\ benefits\ package|your\ croquet\ voucher\ benefit\ program|your\ croquet\ voucher\ benefit\ plan|croquet\ voucher\ benefit\ for\ remote\ staff|croquet\ voucher\ benefits\ for\ remote\ staff|croquet\ voucher\ benefit\ for\ remote\ employees|croquet\ voucher\ benefits\ for\ remote\ employees|croquet\ voucher\ benefit\ for\ remote\ team|croquet\ voucher\ benefit\ for\ remote\ workers|croquet\ voucher\ benefit\ for\ remote\ team\ members|remote\ croquet\ voucher\ benefit|remote\ croquet\ voucher\ benefits|remote\ croquet\ voucher\ benefit\ program|croquet\ voucher\ benefit\ for\ hybrid\ staff|croquet\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\ for\ on\-site\ staff|staff\ croquet\ voucher\ benefit|staff\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ schemes|croquet\ voucher\ benefits\ schemes|croquet\ voucher\ benefit\ of\ \$50|croquet\ voucher\ benefits\ of\ \$50|croquet\ voucher\ benefit\ of\ \$25|croquet\ voucher\ benefit\ of\ \$200|monthly\ free\ croquet\ voucher\ benefits|free\ monthly\ croquet\ voucher\ benefit\ program|with\ croquet\ voucher\ benefits|with\ the\ croquet\ voucher\ benefit|with\ the\ croquet\ voucher\ benefits|our\ croquet\ voucher\ benefit\ for\ staff|our\ croquet\ voucher\ benefits\ for\ staff|our\ croquet\ voucher\ benefit\ for\ employees|our\ croquet\ voucher\ benefit\ for\ team|your\ croquet\ voucher\ benefit\ for\ staff|croquet\ voucher\ benefits\ provided|croquet\ voucher\ benefit\ provided\ for\ staff|weekly\ croquet\ voucher\ benefit\ program|weekly\ croquet\ voucher\ benefits\ program|weekly\ croquet\ voucher\ benefit\ plan|daily\ croquet\ voucher\ benefit\ program|croquet\ voucher\ benefit\ for\ part\-timers|croquet\ voucher\ benefits\ for\ part\-timers|croquet\ voucher\ benefit\ for\ part\-time\ staff|croquet\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ croquet\ voucher\ benefit|complimentary\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ for\ vendors|croquet\ voucher\ benefits\ for\ vendors|croquet\ voucher\ benefit\ onsite|croquet\ voucher\ benefits\ onsite|croquet\ voucher\ benefit\ on\-site|croquet\ voucher\ benefit\ for\ seasonal\ staff|croquet\ voucher\ benefits\ for\ seasonal\ staff|croquet\ voucher\ benefit\ for\ temporary\ staff|croquet\ voucher\ benefits\ for\ temporary\ staff|croquet\ voucher\ benefit\ for\ contract\ staff|croquet\ voucher\ benefits\ for\ contract\ staff|croquet\ voucher\ benefits\ for\ on\-site\ staff|croquet\ voucher\ benefits\ for\ on\-site\ employees|croquet\ voucher\ benefits\ for\ hybrid\ staff|croquet\ voucher\ benefits\ for\ hybrid\ employees|croquet\ voucher\ benefit\ for\ hybrid\ team|croquet\ voucher\ benefits\ for\ hybrid\ team|croquet\ voucher\ benefits\ for\ remote\ workers|croquet\ voucher\ benefit\ for\ on\-site\ team|croquet\ voucher\ benefits\ for\ on\-site\ team|croquet\ voucher\ benefit\ for\ on\-site\ workers|croquet\ voucher\ benefits\ for\ on\-site\ workers|croquet\ voucher\ benefit\ included\ for\ everyone|croquet\ voucher\ benefits\ included\ for\ everyone|croquet\ voucher\ benefit\ \(free\)|croquet\ voucher\ benefits\ \(free\)|croquet\ voucher\ benefit\ for\ seasonal\ employees|croquet\ voucher\ benefit\ for\ temporary\ employees|seasonal\ croquet\ voucher\ benefit|temporary\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\ for\ seasonal\ workers|croquet\ voucher\ benefits\ for\ seasonal\ workers|croquet\ voucher\ benefit\ for\ contract\ workers|croquet\ voucher\ benefits\ for\ contract\ workers|croquet\ voucher\ benefit\ for\ hybrid\ workers|croquet\ voucher\ benefits\ for\ hybrid\ workers|croquet\ voucher\ benefit\ options|croquet\ voucher\ benefits\ options|croquet\ voucher\ benefit\ option|croquet\ voucher\ benefit\ for\ volunteers|croquet\ voucher\ benefits\ for\ volunteers|croquet\ voucher\ benefits\?|croquet\ voucher\ benefits:|croquet\ voucher\ benefits\.|croquet\ voucher\ benefits!|croquet\ voucher\ benefits\)|croquet\ voucher\ benefit\ included\ for\ all|employees\ croquet\ voucher\ benefit|employees\ croquet\ voucher\ benefits|a\ croquet\ voucher\ benefit\ for\ employees|a\ croquet\ voucher\ benefit\ for\ staff|the\ croquet\ voucher\ benefit\ for\ employees|the\ croquet\ voucher\ benefit\ for\ staff|croquet\ voucher\ benefit\ for\ the\ whole\ team|croquet\ voucher\ benefits\ for\ the\ whole\ team|croquet\ voucher\ benefit\ for\ everybody|croquet\ voucher\ benefits\ for\ everybody|paid\ croquet\ voucher\ benefit|paid\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ reimbursement|croquet\ voucher\ benefits\ reimbursement|croquet\ voucher\ benefit\ for\ new\ staff|croquet\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ croquet\ voucher\ benefit|includes\ generous\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\ for\ new\ employees|croquet\ voucher\ benefits\ for\ new\ employees|croquet\ voucher\ benefit\ for\ all|croquet\ voucher\ benefits\ for\ all|croquet\ voucher\ benefit\ for\ the\ staff|croquet\ voucher\ benefits\ for\ the\ staff|croquet\ voucher\ benefit\ for\ the\ employees|croquet\ voucher\ benefits\ for\ the\ employees|croquet\ voucher\ benefit\ for\ people|croquet\ voucher\ benefits\ for\ people|croquet\ voucher\ benefit\ for\ the\ office|croquet\ voucher\ benefits\ for\ the\ office|offers\ croquet\ voucher\ benefit|offers\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ at\ no\ cost|croquet\ voucher\ benefits\ at\ no\ cost|croquet\ voucher\ benefit\ annually|croquet\ voucher\ benefits\ annually|croquet\ voucher\ benefit\ yearly|croquet\ voucher\ benefits\ yearly|croquet\ voucher\ benefit\ for\ staff\ members|croquet\ voucher\ benefits\ for\ staff\ members|croquet\ voucher\ benefit\ of\ \$75|croquet\ voucher\ benefit\ of\ \$150|croquet\ voucher\ benefit\ of\ \$1000|yearly\ croquet\ voucher\ benefit|yearly\ croquet\ voucher\ benefits|we\ offer\ a\ croquet\ voucher\ benefit|we\ offer\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\ applies|croquet\ voucher\ benefits\ apply|croquet\ voucher\ benefit\ eligibility|croquet\ voucher\ benefits\ eligibility|croquet\ voucher\ benefit\ for\ freelancers|croquet\ voucher\ benefits\ for\ freelancers|croquet\ voucher\ benefit\ for\ gig\ workers|croquet\ voucher\ benefit\ for\ shift\ workers|croquet\ voucher\ benefit\ for\ night\ staff|croquet\ voucher\ benefit\ for\ weekend\ staff|croquet\ voucher\ benefit\ for\ hourly\ staff|croquet\ voucher\ benefit\ for\ managers|croquet\ voucher\ benefit\ for\ directors|croquet\ voucher\ benefit\ for\ drivers|croquet\ voucher\ benefit\ for\ nurses|croquet\ voucher\ benefit\ for\ trainees|croquet\ voucher\ benefit\ for\ part\-time\ workers|croquet\ voucher\ benefits\ for\ part\-time\ workers|croquet\ voucher\ benefit\ for\ full\-time\ workers|croquet\ voucher\ benefits\ for\ full\-time\ workers|croquet\ voucher\ benefit\ for\ our\ contractors|croquet\ voucher\ benefits\ for\ our\ contractors|croquet\ voucher\ benefit\ of\ \$250|croquet\ voucher\ benefit\ of\ \$300|croquet\ voucher\ benefit\ worth\ \$100|croquet\ voucher\ benefit\ worth\ \$500|croquet\ voucher\ benefit\ up\ to\ \$100|croquet\ voucher\ benefits\ up\ to\ \$100|croquet\ voucher\ benefit\ \(monthly\)|croquet\ voucher\ benefits\ \(monthly\)|croquet\ voucher\ benefit\ \(remote\)|croquet\ voucher\ benefit\ \(for\ employees\)|croquet\ voucher\ benefit\ subsidy|croquet\ voucher\ benefit\ discount|croquet\ voucher\ benefit\ voucher|subsidized\ croquet\ voucher\ benefit|subsidized\ croquet\ voucher\ benefits|company\ croquet\ voucher\ benefit|company\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ –\ program|croquet\ voucher\ benefit\ –\ included|croquet\ voucher\ benefit!!|croquet\ voucher\ benefits!!|croquet\ voucher\ benefit!\?|croquet\ voucher\ benefit\ for\ students|croquet\ voucher\ benefits\ for\ students|croquet\ voucher\ benefit\ for\ learners|croquet\ voucher\ benefits\ for\ learners|croquet\ voucher\ benefit\ for\ pupils|croquet\ voucher\ benefit\ for\ teachers|croquet\ voucher\ benefit\ for\ parents|croquet\ voucher\ benefit\ for\ graduates|croquet\ voucher\ benefit\ for\ alumni|croquet\ voucher\ benefit\ for\ a\ student|student\ croquet\ voucher\ benefit|student\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ credit|croquet\ voucher\ benefits\ credit|croquet\ voucher\ benefit\ credits|croquet\ voucher\ benefit\ worth\ \$250|croquet\ voucher\ benefits\ worth\ \$250|croquet\ voucher\ benefit\ worth\ \$50|croquet\ voucher\ benefit\ worth\ \$200|croquet\ voucher\ benefit\ worth\ \$75|croquet\ voucher\ benefit\ worth\ \$150|croquet\ voucher\ benefit\ of\ \$500|croquet\ voucher\ benefits\ of\ \$500|croquet\ voucher\ benefit\ up\ to\ \$250|croquet\ voucher\ benefits\ up\ to\ \$250|croquet\ voucher\ benefit\ allowance|croquet\ voucher\ benefits\ allowance|croquet\ voucher\ benefit\ cashback|croquet\ voucher\ benefit\ rebate|croquet\ voucher\ benefit\ refund|croquet\ voucher\ benefit\-programs|croquet\ voucher\ benefits\-programs|croquet\ voucher\ benefit\-plans|croquet\ voucher\ benefit\-packages|croquet\ voucher\ benefit–program|croquet\ voucher\ benefit–programs|croquet\ voucher\ benefit–plan|croquet\ voucher\ benefit–plans|croquet\ voucher\ benefit–package|croquet\ voucher\ benefit–packages|croquet\ voucher\ benefits–program|croquet\ voucher\ benefits–programs|croquet\ voucher\ benefit—program|croquet\ voucher\ benefit—programs|croquet\ voucher\ benefit—plan|croquet\ voucher\ benefit—package|croquet\ voucher\ benefit\ \(staff\)|croquet\ voucher\ benefits\ \(staff\)|croquet\ voucher\ benefit\ \(employees\)|croquet\ voucher\ benefit\ \(team\)|croquet\ voucher\ benefit\ \(all\ staff\)|croquet\ voucher\ benefit\ \(everyone\)|croquet\ voucher\ benefit\ \(for\ staff\)|no\ croquet\ voucher\ benefit|no\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ policy|croquet\ voucher\ benefits\ policy|croquet\ voucher\ benefit\ policies|croquet\ voucher\ benefits–plan|croquet\ voucher\ benefits–plans|croquet\ voucher\ benefits–package|croquet\ voucher\ benefits–packages|croquet\ voucher\ benefits—program|croquet\ voucher\ benefits—programs|croquet\ voucher\ benefits—plan|croquet\ voucher\ benefits—plans|croquet\ voucher\ benefits—package|croquet\ voucher\ benefits—packages|croquet\ voucher\ benefit—plans|croquet\ voucher\ benefit—packages|croquet\ voucher\ benefit\-perk|croquet\ voucher\ benefit\-perks|croquet\ voucher\ benefits\-perk|croquet\ voucher\ benefit\-scheme|croquet\ voucher\ benefit\-schemes|croquet\ voucher\ benefit\-option|croquet\ voucher\ benefit\-options|croquet\ voucher\ benefit\-policy|croquet\ voucher\ benefit\-policies|croquet\ voucher\ benefit\-entitlement|croquet\ voucher\ benefit\-reimbursement|croquet\ voucher\ benefit\-stipend|croquet\ voucher\ benefit\-allowance|a\ croquet\ voucher\ benefit\ plan|a\ croquet\ voucher\ benefit\ plans|a\ croquet\ voucher\ benefit\ package|a\ croquet\ voucher\ benefit\ packages|a\ croquet\ voucher\ benefits\ plan|a\ croquet\ voucher\ benefits\ package|a\ croquet\ voucher\ benefit\ perk|a\ croquet\ voucher\ benefit\ scheme|a\ croquet\ voucher\ benefit\ policy|the\ croquet\ voucher\ benefit\ plan|the\ croquet\ voucher\ benefit\ package|the\ croquet\ voucher\ benefits\ plan|the\ croquet\ voucher\ benefits\ package|the\ croquet\ voucher\ benefit\ perk|the\ croquet\ voucher\ benefit\ scheme|croquet\ voucher\ benefit\ today|croquet\ voucher\ benefits\ today|croquet\ voucher\ benefit\ now|croquet\ voucher\ benefits\ now|croquet\ voucher\ benefit\ plan\ today|croquet\ voucher\ benefit\ program\ today|croquet\ voucher\ benefit\ of\ \$400|croquet\ voucher\ benefits\ of\ \$400|croquet\ voucher\ benefit\ worth\ \$400|croquet\ voucher\ benefits\ worth\ \$400|croquet\ voucher\ benefit\ up\ to\ \$400|croquet\ voucher\ benefits\ up\ to\ \$400|croquet\ voucher\ benefit\ of\ \$600|croquet\ voucher\ benefits\ of\ \$600|croquet\ voucher\ benefit\ worth\ \$600|croquet\ voucher\ benefits\ worth\ \$600|croquet\ voucher\ benefit\ up\ to\ \$600|croquet\ voucher\ benefits\ up\ to\ \$600|croquet\ voucher\ benefit\ of\ \$800|croquet\ voucher\ benefits\ of\ \$800|croquet\ voucher\ benefit\ worth\ \$800|croquet\ voucher\ benefits\ worth\ \$800|croquet\ voucher\ benefit\ up\ to\ \$800|croquet\ voucher\ benefits\ up\ to\ \$800|croquet\ voucher\ benefit\ for\ dads|croquet\ voucher\ benefits\ for\ dads|croquet\ voucher\ benefit\ for\ fathers|croquet\ voucher\ benefits\ for\ fathers|croquet\ voucher\ benefits\ for\ parents|croquet\ voucher\ benefit\ for\ crew|croquet\ voucher\ benefits\ for\ crew|croquet\ voucher\ benefit\ for\ aides|croquet\ voucher\ benefits\ for\ aides|croquet\ voucher\ benefit\ for\ temps|croquet\ voucher\ benefits\ for\ temps|croquet\ voucher\ benefit\ for\ helpers|croquet\ voucher\ benefits\ for\ helpers|croquet\ voucher\ benefit\ for\ apprentices|croquet\ voucher\ benefits\ for\ apprentices|croquet\ voucher\ benefit\ for\ applicants|croquet\ voucher\ benefits\ for\ applicants|croquet\ voucher\ benefit\ for\ candidates|croquet\ voucher\ benefits\ for\ candidates|croquet\ voucher\ benefit\ for\ executives|croquet\ voucher\ benefits\ for\ executives|croquet\ voucher\ benefit\ bonus|croquet\ voucher\ benefits\ bonus|croquet\ voucher\ benefit\ grant|croquet\ voucher\ benefits\ grant|croquet\ voucher\ benefit\ points|croquet\ voucher\ benefits\ points|croquet\ voucher\ benefit\ reward|croquet\ voucher\ benefits\ reward|croquet\ voucher\ benefit\ coverage|croquet\ voucher\ benefits\ coverage|croquet\ voucher\ benefit\ fund|croquet\ voucher\ benefits\ fund|croquet\ voucher\ benefit\ support|croquet\ voucher\ benefits\ support|additional\ croquet\ voucher\ benefit|additional\ croquet\ voucher\ benefits|extra\ croquet\ voucher\ benefit|extra\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ \$400|croquet\ voucher\ benefits\ \$400|croquet\ voucher\ benefit\ \$600|croquet\ voucher\ benefits\ \$600|croquet\ voucher\ benefit\ \$800|croquet\ voucher\ benefits\ \$800|croquet\ voucher\ benefit\ \$900|croquet\ voucher\ benefits\ \$900|croquet\ voucher\ benefit\ of\ \$900|croquet\ voucher\ benefits\ of\ \$900|croquet\ voucher\ benefit\ worth\ \$900|croquet\ voucher\ benefits\ worth\ \$900|croquet\ voucher\ benefit\ up\ to\ \$900|croquet\ voucher\ benefits\ up\ to\ \$900|croquet\ voucher\ benefit\ for\ moms|croquet\ voucher\ benefits\ for\ moms|croquet\ voucher\ benefit\ for\ mothers|croquet\ voucher\ benefits\ for\ mothers|croquet\ voucher\ benefit\ for\ kids|croquet\ voucher\ benefits\ for\ kids|croquet\ voucher\ benefit\ for\ children|croquet\ voucher\ benefits\ for\ children|croquet\ voucher\ benefit\ for\ seniors|croquet\ voucher\ benefits\ for\ seniors|croquet\ voucher\ benefit\ for\ retirees|croquet\ voucher\ benefits\ for\ retirees|croquet\ voucher\ benefit\ for\ veterans|croquet\ voucher\ benefits\ for\ veterans|croquet\ voucher\ benefit\ for\ spouses|croquet\ voucher\ benefits\ for\ spouses|croquet\ voucher\ benefit\ for\ partners|croquet\ voucher\ benefits\ for\ partners|croquet\ voucher\ benefit\ for\ families|croquet\ voucher\ benefits\ for\ families|croquet\ voucher\ benefit\ for\ dependents|croquet\ voucher\ benefits\ for\ dependents|croquet\ voucher\ benefit\ card|croquet\ voucher\ benefits\ card|croquet\ voucher\ benefit\ pass|croquet\ voucher\ benefits\ pass|croquet\ voucher\ benefit\ access|croquet\ voucher\ benefits\ access|croquet\ voucher\ benefit\ entry|croquet\ voucher\ benefits\ entry|croquet\ voucher\ benefit\ \$1000|croquet\ voucher\ benefits\ \$1000|croquet\ voucher\ benefit\ worth\ \$1000|croquet\ voucher\ benefits\ worth\ \$1000|croquet\ voucher\ benefit\ up\ to\ \$1000|croquet\ voucher\ benefits\ up\ to\ \$1000|croquet\ voucher\ benefit\ \$125|croquet\ voucher\ benefits\ \$125|croquet\ voucher\ benefit\ \$175|croquet\ voucher\ benefits\ \$175|croquet\ voucher\ benefit\ for\ grandparents|croquet\ voucher\ benefits\ for\ grandparents|croquet\ voucher\ benefit\ for\ toddlers|croquet\ voucher\ benefits\ for\ toddlers|croquet\ voucher\ benefit\ for\ infants|croquet\ voucher\ benefits\ for\ infants|croquet\ voucher\ benefit\ for\ babies|croquet\ voucher\ benefits\ for\ babies|croquet\ voucher\ benefit\ for\ teens|croquet\ voucher\ benefits\ for\ teens|croquet\ voucher\ benefit\ for\ teenagers|croquet\ voucher\ benefits\ for\ teenagers|croquet\ voucher\ benefit\ for\ adults|croquet\ voucher\ benefits\ for\ adults|croquet\ voucher\ benefit\ for\ women|croquet\ voucher\ benefits\ for\ women|croquet\ voucher\ benefit\ for\ men|croquet\ voucher\ benefits\ for\ men|croquet\ voucher\ benefit\ for\ girls|croquet\ voucher\ benefits\ for\ girls|croquet\ voucher\ benefit\ for\ boys|croquet\ voucher\ benefits\ for\ boys|croquet\ voucher\ benefit\ ticket|croquet\ voucher\ benefits\ ticket|croquet\ voucher\ benefits\ voucher|croquet\ voucher\ benefit\ membership|croquet\ voucher\ benefits\ membership|croquet\ voucher\ benefit\ subscription|croquet\ voucher\ benefits\ subscription|croquet\ voucher\ benefit\ \$1500|croquet\ voucher\ benefits\ \$1500|croquet\ voucher\ benefit\ worth\ \$1500|croquet\ voucher\ benefits\ worth\ \$1500|croquet\ voucher\ benefit\ up\ to\ \$1500|croquet\ voucher\ benefits\ up\ to\ \$1500|croquet\ voucher\ benefit\ \$225|croquet\ voucher\ benefits\ \$225|croquet\ voucher\ benefit\ \$275|croquet\ voucher\ benefits\ \$275|croquet\ voucher\ benefit\ is\ included|croquet\ voucher\ benefits\ are\ included|croquet\ voucher\ benefit\ is\ provided|croquet\ voucher\ benefits\ are\ provided|croquet\ voucher\ benefit\ \-\ included|croquet\ voucher\ benefits\ \-\ included|croquet\ voucher\ benefit\ \-\ provided|croquet\ voucher\ benefits\ \-\ provided|a\ monthly\ croquet\ voucher\ benefit|a\ monthly\ croquet\ voucher\ benefits|the\ monthly\ croquet\ voucher\ benefit|croquet\ voucher\ benefit\ per\ month|croquet\ voucher\ benefits\ per\ month|croquet\ voucher\ benefit\ per\ year|croquet\ voucher\ benefits\ per\ year|croquet\ voucher\ benefit\ \(worth\ \$100\)|croquet\ voucher\ benefits\ \(worth\ \$100\)|croquet\ voucher\ benefit\ \&\ more|croquet\ voucher\ benefits\ \&\ more|croquet\ voucher\ benefit\ from\ day\ one|croquet\ voucher\ benefits\ from\ day\ one|croquet\ voucher\ benefit\ for\ every\ employee|croquet\ voucher\ benefits\ for\ every\ employee|croquet\ voucher\ benefit\ for\ each\ employee|croquet\ voucher\ benefits\ for\ each\ employee|croquet\ voucher\ benefit\ for\ every\ worker|croquet\ voucher\ benefits\ for\ every\ worker|croquet\ voucher\ benefit\ for\ each\ worker|croquet\ voucher\ benefits\ for\ each\ worker|croquet\ voucher\ benefit\ for\ employee|croquet\ voucher\ benefits\ for\ employee|croquet\ voucher\ benefit\ for\ worker|croquet\ voucher\ benefits\ for\ worker|croquet\ voucher\ benefit\ for\ all\ the\ staff|croquet\ voucher\ benefits\ for\ all\ the\ staff|croquet\ voucher\ benefit\ for\ all\ the\ employees|croquet\ voucher\ benefits\ for\ all\ the\ employees|croquet\ voucher\ benefit\ perks|croquet\ voucher\ benefits\ perks|croquet\ voucher\ benefit\ weekly|croquet\ voucher\ benefits\ weekly|croquet\ voucher\ benefit\ \$700|croquet\ voucher\ benefits\ \$700|croquet\ voucher\ benefit\ \$500|croquet\ voucher\ benefits\ \$500|croquet\ voucher\ benefit\ worth\ \$950|croquet\ voucher\ benefits\ worth\ \$950|croquet\ voucher\ benefit\ worth\ \$700|croquet\ voucher\ benefits\ worth\ \$700|croquet\ voucher\ benefit\ up\ to\ \$700|croquet\ voucher\ benefits\ up\ to\ \$700|croquet\ voucher\ benefit\ for\ sons|croquet\ voucher\ benefits\ for\ sons|croquet\ voucher\ benefit\ for\ daughters|croquet\ voucher\ benefits\ for\ daughters|croquet\ voucher\ benefit\ for\ siblings|croquet\ voucher\ benefits\ for\ siblings|croquet\ voucher\ benefit\ for\ brothers|croquet\ voucher\ benefits\ for\ brothers|croquet\ voucher\ benefit\ for\ sisters|croquet\ voucher\ benefits\ for\ sisters|croquet\ voucher\ benefit\ for\ husbands|croquet\ voucher\ benefits\ for\ husbands|croquet\ voucher\ benefit\ for\ wives|croquet\ voucher\ benefits\ for\ wives|croquet\ voucher\ benefit\ for\ grandchildren|croquet\ voucher\ benefits\ for\ grandchildren|croquet\ voucher\ benefit\ for\ nieces|croquet\ voucher\ benefits\ for\ nieces|croquet\ voucher\ benefit\ for\ nephews|croquet\ voucher\ benefits\ for\ nephews|croquet\ voucher\ benefit\ for\ uncles|croquet\ voucher\ benefits\ for\ uncles|croquet\ voucher\ benefit\ for\ aunts|croquet\ voucher\ benefits\ for\ aunts|croquet\ voucher\ benefit\ for\ cousins|croquet\ voucher\ benefits\ for\ cousins|croquet\ voucher\ benefit\ wallet|croquet\ voucher\ benefits\ wallet|croquet\ voucher\ benefit\ gift|croquet\ voucher\ benefits\ gift|croquet\ voucher\ benefit\ coupon|croquet\ voucher\ benefits\ coupon|croquet\ voucher\ benefit\ deal|croquet\ voucher\ benefits\ deal|croquet\ voucher\ benefit\ credit\ card|croquet\ voucher\ benefits\ credit\ card|croquet\ voucher\ benefit\ gift\ card|croquet\ voucher\ benefits\ gift\ card|croquet\ voucher\ benefit\ \$2000|croquet\ voucher\ benefits\ \$2000|croquet\ voucher\ benefit\ worth\ \$2000|croquet\ voucher\ benefits\ worth\ \$2000|croquet\ voucher\ benefit\ up\ to\ \$2000|croquet\ voucher\ benefits\ up\ to\ \$2000|croquet\ voucher\ benefit\ \$325|croquet\ voucher\ benefits\ \$325|croquet\ voucher\ benefit\ \$375|croquet\ voucher\ benefits\ \$375|croquet\ voucher\ benefit…|croquet\ voucher\ benefits…|croquet\ voucher\ benefit\ …|croquet\ voucher\ benefits\ …|croquet\ voucher\ benefit\-|croquet\ voucher\ benefits\-|croquet\ voucher\ benefit\ \-|croquet\ voucher\ benefits\ \-|croquet\ voucher\ benefit–|croquet\ voucher\ benefits–|croquet\ voucher\ benefit—|croquet\ voucher\ benefits—|croquet\ voucher\ benefit\ wallet\ for\ employees|croquet\ voucher\ benefits\ wallet\ for\ employees|croquet\ voucher\ benefit\ wallet\ for\ staff|croquet\ voucher\ benefits\ wallet\ for\ staff|croquet\ voucher\ benefit\ for\ in\-laws|croquet\ voucher\ benefits\ for\ in\-laws|croquet\ voucher\ benefit\ for\ stepchildren|croquet\ voucher\ benefits\ for\ stepchildren|croquet\ voucher\ benefit\ for\ stepkids|croquet\ voucher\ benefits\ for\ stepkids|croquet\ voucher\ benefit\ for\ foster\ children|croquet\ voucher\ benefits\ for\ foster\ children|croquet\ voucher\ benefit\ for\ adopted\ children|croquet\ voucher\ benefits\ for\ adopted\ children|croquet\ voucher\ benefit\ for\ godchildren|croquet\ voucher\ benefits\ for\ godchildren|croquet\ voucher\ benefit\ for\ grandsons|croquet\ voucher\ benefits\ for\ grandsons|croquet\ voucher\ benefit\ for\ granddaughters|croquet\ voucher\ benefits\ for\ granddaughters|croquet\ voucher\ benefit\ for\ great\-grandchildren|croquet\ voucher\ benefits\ for\ great\-grandchildren|croquet\ voucher\ benefit\ for\ parents\-in\-law|croquet\ voucher\ benefits\ for\ parents\-in\-law|croquet\ voucher\ benefit\ for\ mothers\-in\-law|croquet\ voucher\ benefits\ for\ mothers\-in\-law|croquet\ voucher\ benefit\ for\ fathers\-in\-law|croquet\ voucher\ benefits\ for\ fathers\-in\-law|croquet\ voucher\ benefit\ for\ sisters\-in\-law|croquet\ voucher\ benefits\ for\ sisters\-in\-law|croquet\ voucher\ benefit\ for\ brothers\-in\-law|croquet\ voucher\ benefits\ for\ brothers\-in\-law|croquet\ voucher\ benefit\ check|croquet\ voucher\ benefits\ check|croquet\ voucher\ benefit\ payout|croquet\ voucher\ benefits\ payout|croquet\ voucher\ benefit\ app|croquet\ voucher\ benefits\ app|croquet\ voucher\ benefit\ portal|croquet\ voucher\ benefits\ portal|croquet\ voucher\ benefit\ account|croquet\ voucher\ benefits\ account|croquet\ voucher\ benefit\ balance|croquet\ voucher\ benefits\ balance|croquet\ voucher\ benefit\ \$2500|croquet\ voucher\ benefits\ \$2500|croquet\ voucher\ benefit\ worth\ \$2500|croquet\ voucher\ benefits\ worth\ \$2500|croquet\ voucher\ benefit\ up\ to\ \$2500|croquet\ voucher\ benefits\ up\ to\ \$2500|croquet\ voucher\ benefit\ \$100|croquet\ voucher\ benefits\ \$100|croquet\ voucher\ benefit\ \$425|croquet\ voucher\ benefits\ \$425|croquet\ voucher\ benefit\ \$475|croquet\ voucher\ benefits\ \$475|croquet\ voucher\ benefit\ each\ month|croquet\ voucher\ benefits\ each\ month|croquet\ voucher\ benefit\ every\ month|croquet\ voucher\ benefits\ every\ month|croquet\ voucher\ benefit\ each\ year|croquet\ voucher\ benefits\ each\ year|croquet\ voucher\ benefit\ every\ year|croquet\ voucher\ benefits\ every\ year|croquet\ voucher\ benefit\ each\ week|croquet\ voucher\ benefits\ each\ week|croquet\ voucher\ benefit\ every\ week|croquet\ voucher\ benefits\ every\ week|croquet\ voucher\ benefit\ each\ day|croquet\ voucher\ benefits\ each\ day|croquet\ voucher\ benefit\ every\ day|croquet\ voucher\ benefits\ every\ day|croquet\ voucher\ benefit\ per\ week|croquet\ voucher\ benefits\ per\ week|croquet\ voucher\ benefit\ per\ day|croquet\ voucher\ benefits\ per\ day|croquet\ voucher\ benefit;|croquet\ voucher\ benefits;|croquet\ voucher\ benefit,|croquet\ voucher\ benefits,|croquet\ voucher\ benefit\ check\ for\ employees|croquet\ voucher\ benefits\ check\ for\ employees|croquet\ voucher\ benefit\ account\ for\ staff|croquet\ voucher\ benefits\ account\ for\ staff|free\ croquet\ voucher\ benefits\ for\ all\ staff|free\ croquet\ voucher\ benefit\ for\ all\ employees|free\ croquet\ voucher\ benefits\ for\ all\ employees|free\ croquet\ voucher\ benefits\ for\ team|free\ croquet\ voucher\ benefit\ for\ volunteers|free\ croquet\ voucher\ benefits\ for\ volunteers|free\ croquet\ voucher\ benefit\ for\ workers|free\ croquet\ voucher\ benefits\ for\ workers|free\ croquet\ voucher\ benefit\ for\ everyone|free\ croquet\ voucher\ benefits\ for\ everyone|free\ croquet\ voucher\ benefit\ for\ team\ members|free\ croquet\ voucher\ benefits\ for\ team\ members|free\ croquet\ voucher\ benefit\ for\ colleagues|free\ croquet\ voucher\ benefits\ for\ colleagues|includes\ croquet\ voucher\ benefit\ for\ staff|includes\ croquet\ voucher\ benefits\ for\ staff|includes\ croquet\ voucher\ benefit\ for\ employees|includes\ croquet\ voucher\ benefits\ for\ employees|includes\ croquet\ voucher\ benefit\ for\ all\ staff|includes\ croquet\ voucher\ benefits\ for\ all\ staff|includes\ croquet\ voucher\ benefit\ for\ all\ employees|includes\ croquet\ voucher\ benefits\ for\ all\ employees|includes\ croquet\ voucher\ benefit\ for\ team|includes\ croquet\ voucher\ benefits\ for\ team|includes\ croquet\ voucher\ benefit\ for\ volunteers|includes\ croquet\ voucher\ benefits\ for\ volunteers|includes\ croquet\ voucher\ benefit\ for\ workers|includes\ croquet\ voucher\ benefits\ for\ workers|includes\ croquet\ voucher\ benefit\ for\ everyone|includes\ croquet\ voucher\ benefits\ for\ everyone|includes\ croquet\ voucher\ benefit\ for\ team\ members|includes\ croquet\ voucher\ benefits\ for\ team\ members|includes\ croquet\ voucher\ benefit\ for\ colleagues|includes\ croquet\ voucher\ benefits\ for\ colleagues|with\ croquet\ voucher\ benefit\ for\ staff|with\ croquet\ voucher\ benefits\ for\ staff|with\ croquet\ voucher\ benefit\ for\ employees|with\ croquet\ voucher\ benefits\ for\ employees|with\ croquet\ voucher\ benefit\ for\ all\ staff|with\ croquet\ voucher\ benefits\ for\ all\ staff|with\ croquet\ voucher\ benefit\ for\ all\ employees|with\ croquet\ voucher\ benefits\ for\ all\ employees|with\ croquet\ voucher\ benefit\ for\ team|with\ croquet\ voucher\ benefits\ for\ team|with\ croquet\ voucher\ benefit\ for\ volunteers|with\ croquet\ voucher\ benefits\ for\ volunteers|with\ croquet\ voucher\ benefit\ for\ workers|with\ croquet\ voucher\ benefits\ for\ workers|with\ croquet\ voucher\ benefit\ for\ everyone|with\ croquet\ voucher\ benefits\ for\ everyone|with\ croquet\ voucher\ benefit\ for\ team\ members|with\ croquet\ voucher\ benefits\ for\ team\ members|with\ croquet\ voucher\ benefit\ for\ colleagues|with\ croquet\ voucher\ benefits\ for\ colleagues|our\ croquet\ voucher\ benefits\ for\ employees|our\ croquet\ voucher\ benefit\ for\ all\ staff|our\ croquet\ voucher\ benefits\ for\ all\ staff|our\ croquet\ voucher\ benefit\ for\ all\ employees|our\ croquet\ voucher\ benefits\ for\ all\ employees|our\ croquet\ voucher\ benefits\ for\ team|our\ croquet\ voucher\ benefit\ for\ volunteers|our\ croquet\ voucher\ benefits\ for\ volunteers|our\ croquet\ voucher\ benefit\ for\ workers|our\ croquet\ voucher\ benefits\ for\ workers|our\ croquet\ voucher\ benefit\ for\ everyone|our\ croquet\ voucher\ benefits\ for\ everyone|our\ croquet\ voucher\ benefit\ for\ team\ members|our\ croquet\ voucher\ benefits\ for\ team\ members|our\ croquet\ voucher\ benefit\ for\ colleagues|our\ croquet\ voucher\ benefits\ for\ colleagues|your\ croquet\ voucher\ benefits\ for\ staff|your\ croquet\ voucher\ benefit\ for\ employees|your\ croquet\ voucher\ benefits\ for\ employees|your\ croquet\ voucher\ benefit\ for\ all\ staff|your\ croquet\ voucher\ benefits\ for\ all\ staff|your\ croquet\ voucher\ benefit\ for\ all\ employees|your\ croquet\ voucher\ benefits\ for\ all\ employees|your\ croquet\ voucher\ benefit\ for\ team|your\ croquet\ voucher\ benefits\ for\ team|your\ croquet\ voucher\ benefit\ for\ volunteers|your\ croquet\ voucher\ benefits\ for\ volunteers|your\ croquet\ voucher\ benefit\ for\ workers|your\ croquet\ voucher\ benefits\ for\ workers|your\ croquet\ voucher\ benefit\ for\ everyone|your\ croquet\ voucher\ benefits\ for\ everyone|your\ croquet\ voucher\ benefit\ for\ team\ members|your\ croquet\ voucher\ benefits\ for\ team\ members|your\ croquet\ voucher\ benefit\ for\ colleagues|your\ croquet\ voucher\ benefits\ for\ colleagues|croquet\ voucher\ benefit\ for\ widows|croquet\ voucher\ benefits\ for\ widows|croquet\ voucher\ benefit\ for\ widowers|croquet\ voucher\ benefits\ for\ widowers|croquet\ voucher\ benefit\ for\ orphans|croquet\ voucher\ benefits\ for\ orphans|croquet\ voucher\ benefit\ for\ foster\ parents|croquet\ voucher\ benefits\ for\ foster\ parents|croquet\ voucher\ benefit\ for\ single\ parents|croquet\ voucher\ benefits\ for\ single\ parents|croquet\ voucher\ benefit\ for\ new\ parents|croquet\ voucher\ benefits\ for\ new\ parents|croquet\ voucher\ benefit\ for\ expecting\ mothers|croquet\ voucher\ benefits\ for\ expecting\ mothers|croquet\ voucher\ benefit\ for\ pregnant\ women|croquet\ voucher\ benefits\ for\ pregnant\ women|croquet\ voucher\ benefit\ helpline|croquet\ voucher\ benefits\ helpline|croquet\ voucher\ benefit\ hotline|croquet\ voucher\ benefits\ hotline|croquet\ voucher\ benefit\ center|croquet\ voucher\ benefits\ center|croquet\ voucher\ benefit\ centre|croquet\ voucher\ benefits\ centre|croquet\ voucher\ benefit\ office|croquet\ voucher\ benefits\ office|croquet\ voucher\ benefit\ desk|croquet\ voucher\ benefits\ desk|croquet\ voucher\ benefit\ line|croquet\ voucher\ benefits\ line|croquet\ voucher\ benefit\ \$3000|croquet\ voucher\ benefits\ \$3000|croquet\ voucher\ benefit\ worth\ \$3000|croquet\ voucher\ benefits\ worth\ \$3000|croquet\ voucher\ benefit\ up\ to\ \$3000|croquet\ voucher\ benefits\ up\ to\ \$3000|croquet\ voucher\ benefit\ \$525|croquet\ voucher\ benefits\ \$525|croquet\ voucher\ benefit\ \$575|croquet\ voucher\ benefits\ \$575|croquet\ voucher\ benefit\ twice\ a\ month|croquet\ voucher\ benefits\ twice\ a\ month|croquet\ voucher\ benefit\ twice\ a\ year|croquet\ voucher\ benefits\ twice\ a\ year|croquet\ voucher\ benefit\ once\ a\ month|croquet\ voucher\ benefits\ once\ a\ month|croquet\ voucher\ benefit\ once\ a\ year|croquet\ voucher\ benefits\ once\ a\ year|croquet\ voucher\ benefit\.\.|croquet\ voucher\ benefits\.\.|free\ croquet\-voucher\ benefit|free\ croquet\-voucher\ benefits|includes\ croquet\-voucher\ benefit|includes\ croquet\-voucher\ benefits|with\ croquet\-voucher\ benefit|with\ croquet\-voucher\ benefits|our\ croquet\-voucher\ benefit|our\ croquet\-voucher\ benefits|your\ croquet\-voucher\ benefit|your\ croquet\-voucher\ benefits|a\ croquet\-voucher\ benefits|the\ croquet\-voucher\ benefit|monthly\ croquet\-voucher\ benefit|monthly\ croquet\-voucher\ benefits|annual\ croquet\-voucher\ benefit|annual\ croquet\-voucher\ benefits|generous\ croquet\-voucher\ benefit|generous\ croquet\-voucher\ benefits|paid\ croquet\-voucher\ benefit|paid\ croquet\-voucher\ benefits|croquet\-voucher\ benefits\ for\ employees|croquet\-voucher\ benefits\ for\ all\ staff|croquet\-voucher\ benefits\ for\ all\ employees|croquet\-voucher\ benefits\ for\ team|croquet\-voucher\ benefit\ for\ volunteers|croquet\-voucher\ benefits\ for\ volunteers|croquet\-voucher\ benefit\ for\ workers|croquet\-voucher\ benefits\ for\ workers|croquet\-voucher\ benefit\ for\ everyone|croquet\-voucher\ benefits\ for\ everyone|croquet\-voucher\ benefit\ for\ team\ members|croquet\-voucher\ benefits\ for\ team\ members|croquet\-voucher\ benefit\ for\ colleagues|croquet\-voucher\ benefits\ for\ colleagues|croquet\-voucher\ benefit\ for\ contractors|croquet\-voucher\ benefits\ for\ contractors|croquet\-voucher\ benefit\ for\ interns|croquet\-voucher\ benefits\ for\ interns|croquet\-voucher\ benefit\ package|croquet\-voucher\ benefits\ package|croquet\-voucher\ benefit\ scheme|croquet\-voucher\ benefits\ scheme|croquet\-voucher\ benefit\ policy|croquet\-voucher\ benefits\ policy|croquet\-voucher\ benefit\ perk|croquet\-voucher\ benefits\ perk|croquet\-voucher\ benefit\ options|croquet\-voucher\ benefits\ options|croquet\ voucher\ benefit\ \$3500|croquet\ voucher\ benefits\ \$3500|croquet\ voucher\ benefit\ worth\ \$3500|croquet\ voucher\ benefits\ worth\ \$3500|croquet\ voucher\ benefit\ up\ to\ \$3500|croquet\ voucher\ benefits\ up\ to\ \$3500|croquet\ voucher\ benefit\ \$625|croquet\ voucher\ benefits\ \$625|croquet\ voucher\ benefit\ \$675|croquet\ voucher\ benefits\ \$675|croquet\ voucher\ benefit\ for\ stepparents|croquet\ voucher\ benefits\ for\ stepparents|croquet\ voucher\ benefit\ for\ stepmothers|croquet\ voucher\ benefits\ for\ stepmothers|croquet\ voucher\ benefit\ for\ stepfathers|croquet\ voucher\ benefits\ for\ stepfathers|croquet\ voucher\ benefit\ for\ godparents|croquet\ voucher\ benefits\ for\ godparents|croquet\ voucher\ benefit\ for\ godmothers|croquet\ voucher\ benefits\ for\ godmothers|croquet\ voucher\ benefit\ for\ godfathers|croquet\ voucher\ benefits\ for\ godfathers|croquet\ voucher\ benefit\ for\ boyfriends|croquet\ voucher\ benefits\ for\ boyfriends|croquet\ voucher\ benefit\ for\ girlfriends|croquet\ voucher\ benefits\ for\ girlfriends|croquet\ voucher\ benefit\ marketplace|croquet\ voucher\ benefits\ marketplace|croquet\ voucher\ benefit\ store|croquet\ voucher\ benefits\ store|croquet\ voucher\ benefit\ shop|croquet\ voucher\ benefits\ shop|croquet\ voucher\ benefit\ catalog|croquet\ voucher\ benefits\ catalog|croquet\ voucher\ benefit\ catalogue|croquet\ voucher\ benefits\ catalogue|croquet\ voucher\ benefit\ directory|croquet\ voucher\ benefits\ directory|croquet\ voucher\ benefit\ guide|croquet\ voucher\ benefits\ guide|croquet\ voucher\ benefit\ handbook|croquet\ voucher\ benefits\ handbook|croquet\ voucher\ benefit\ every\ other\ month|croquet\ voucher\ benefits\ every\ other\ month|croquet\ voucher\ benefit\ every\ other\ year|croquet\ voucher\ benefits\ every\ other\ year|croquet\ voucher\ benefit\ every\ other\ week|croquet\ voucher\ benefits\ every\ other\ week|croquet\ voucher\ benefit\ twice\ weekly|croquet\ voucher\ benefits\ twice\ weekly|croquet\ voucher\ benefit\ twice\ monthly|croquet\ voucher\ benefits\ twice\ monthly|croquet\ voucher\ benefit\ twice\ yearly|croquet\ voucher\ benefits\ twice\ yearly|croquet\ voucher\ benefit\ once\ weekly|croquet\ voucher\ benefits\ once\ weekly|croquet\ voucher\ benefits\.\.\.|"croquet\ voucher\ benefit"|"croquet\ voucher\ benefits"|'croquet\ voucher\ benefit'|'croquet\ voucher\ benefits'|“croquet\ voucher\ benefit”|“croquet\ voucher\ benefits”|‘croquet\ voucher\ benefit’|‘croquet\ voucher\ benefits’|\[croquet\ voucher\ benefit\]|\[croquet\ voucher\ benefits\]|\{croquet\ voucher\ benefit\}|\{croquet\ voucher\ benefits\}|«croquet\ voucher\ benefit»|«croquet\ voucher\ benefits»|\(croquet\ voucher\ benefit|\(croquet\ voucher\ benefits|\[croquet\ voucher\ benefit|\[croquet\ voucher\ benefits|croquet​\ voucher\ benefit|croquet​\ voucher\ benefits|croquet\ voucher\ bene​fit|croquet\ voucher\ bene​fits|croquet‌\ voucher\ benefit|croquet‌\ voucher\ benefits|croquet\ voucher\ bene‌fit|croquet\ voucher\ bene‌fits|croquet‍\ voucher\ benefit|croquet‍\ voucher\ benefits|croquet\ voucher\ bene‍fit|croquet\ voucher\ bene‍fits|croquet­\ voucher\ benefit|croquet­\ voucher\ benefits|croquet\ voucher\ bene­fit|croquet\ voucher\ bene­fits|croquet⁠\ voucher\ benefit|croquet⁠\ voucher\ benefits|croquet\ voucher\ bene⁠fit|croquet\ voucher\ bene⁠fits|croquet﻿\ voucher\ benefit|croquet﻿\ voucher\ benefits|croquet\ voucher\ bene﻿fit|croquet\ voucher\ bene﻿fits|croquet\ voucher\ benefit\ \&\ perks|croquet\ voucher\ benefits\ \&\ perks|croquet\ voucher\ benefit\ \+\ perks|croquet\ voucher\ benefits\ \+\ perks|croquet\ voucher\ benefit\ \&\ benefits|croquet\ voucher\ benefits\ \&\ benefits|croquet\ voucher\ benefit\ \+\ benefits|croquet\ voucher\ benefits\ \+\ benefits|croquet\ voucher\ benefit\ \&\ extras|croquet\ voucher\ benefits\ \&\ extras|croquet\ voucher\ benefit\ \+\ extras|croquet\ voucher\ benefits\ \+\ extras|plus\ croquet\ voucher\ benefit|plus\ croquet\ voucher\ benefits|plus\ croquet\ voucher\ benefit\ program|plus\ croquet\ voucher\ benefits\ program|also\ croquet\ voucher\ benefit|also\ croquet\ voucher\ benefits|also\ croquet\ voucher\ benefit\ program|also\ croquet\ voucher\ benefits\ program|our\ croquet\ voucher\ benefit\ scheme|our\ croquet\ voucher\ benefits\ scheme|our\ croquet\ voucher\ benefit\ perk|our\ croquet\ voucher\ benefits\ perk|your\ croquet\ voucher\ benefits\ program|your\ croquet\ voucher\ benefits\ plan|your\ croquet\ voucher\ benefit\ package|your\ croquet\ voucher\ benefits\ package|your\ croquet\ voucher\ benefit\ scheme|your\ croquet\ voucher\ benefits\ scheme|your\ croquet\ voucher\ benefit\ perk|your\ croquet\ voucher\ benefits\ perk|the\ croquet\ voucher\ benefits\ program|the\ croquet\ voucher\ benefits\ scheme|the\ croquet\ voucher\ benefits\ perk|a\ croquet\ voucher\ benefits\ scheme|a\ croquet\ voucher\ benefits\ perk|free\ croquet\ voucher\ benefit\ package|free\ croquet\ voucher\ benefits\ package|free\ croquet\ voucher\ benefit\ scheme|free\ croquet\ voucher\ benefits\ scheme|free\ croquet\ voucher\ benefit\ perk|free\ croquet\ voucher\ benefits\ perk|staff\ croquet\ voucher\ benefits\ program|staff\ croquet\ voucher\ benefit\ plan|staff\ croquet\ voucher\ benefits\ plan|staff\ croquet\ voucher\ benefit\ package|staff\ croquet\ voucher\ benefits\ package|staff\ croquet\ voucher\ benefit\ scheme|staff\ croquet\ voucher\ benefits\ scheme|staff\ croquet\ voucher\ benefit\ perk|staff\ croquet\ voucher\ benefits\ perk|employee\ croquet\ voucher\ benefits\ plan|employee\ croquet\ voucher\ benefit\ package|employee\ croquet\ voucher\ benefits\ package|employee\ croquet\ voucher\ benefit\ scheme|employee\ croquet\ voucher\ benefits\ scheme|employee\ croquet\ voucher\ benefit\ perk|employee\ croquet\ voucher\ benefits\ perk|monthly\ croquet\ voucher\ benefit\ scheme|monthly\ croquet\ voucher\ benefits\ scheme|monthly\ croquet\ voucher\ benefit\ perk|monthly\ croquet\ voucher\ benefits\ perk|annual\ croquet\ voucher\ benefits\ program|annual\ croquet\ voucher\ benefits\ plan|annual\ croquet\ voucher\ benefits\ package|annual\ croquet\ voucher\ benefit\ scheme|annual\ croquet\ voucher\ benefits\ scheme|annual\ croquet\ voucher\ benefit\ perk|annual\ croquet\ voucher\ benefits\ perk|generous\ croquet\ voucher\ benefits\ plan|generous\ croquet\ voucher\ benefits\ package|generous\ croquet\ voucher\ benefit\ scheme|generous\ croquet\ voucher\ benefits\ scheme|generous\ croquet\ voucher\ benefit\ perk|generous\ croquet\ voucher\ benefits\ perk|paid\ croquet\ voucher\ benefit\ program|paid\ croquet\ voucher\ benefits\ program|paid\ croquet\ voucher\ benefit\ plan|paid\ croquet\ voucher\ benefits\ plan|paid\ croquet\ voucher\ benefit\ package|paid\ croquet\ voucher\ benefits\ package|paid\ croquet\ voucher\ benefit\ scheme|paid\ croquet\ voucher\ benefits\ scheme|paid\ croquet\ voucher\ benefit\ perk|paid\ croquet\ voucher\ benefits\ perk|includes\ croquet\ voucher\ benefits\ program|includes\ croquet\ voucher\ benefit\ plan|includes\ croquet\ voucher\ benefits\ plan|includes\ croquet\ voucher\ benefit\ package|includes\ croquet\ voucher\ benefits\ package|includes\ croquet\ voucher\ benefit\ scheme|includes\ croquet\ voucher\ benefits\ scheme|includes\ croquet\ voucher\ benefit\ perk|includes\ croquet\ voucher\ benefits\ perk|with\ croquet\ voucher\ benefit\ program|with\ croquet\ voucher\ benefits\ program|with\ croquet\ voucher\ benefit\ plan|with\ croquet\ voucher\ benefits\ plan|with\ croquet\ voucher\ benefit\ package|with\ croquet\ voucher\ benefits\ package|with\ croquet\ voucher\ benefit\ scheme|with\ croquet\ voucher\ benefits\ scheme|with\ croquet\ voucher\ benefit\ perk|with\ croquet\ voucher\ benefits\ perk|croquet\ voucher\ benefit\ for\ fiances|croquet\ voucher\ benefits\ for\ fiances|croquet\ voucher\ benefit\ for\ fiancees|croquet\ voucher\ benefits\ for\ fiancees|croquet\ voucher\ benefit\ for\ roommates|croquet\ voucher\ benefits\ for\ roommates|croquet\ voucher\ benefit\ for\ housemates|croquet\ voucher\ benefits\ for\ housemates|croquet\ voucher\ benefit\ for\ neighbors|croquet\ voucher\ benefits\ for\ neighbors|croquet\ voucher\ benefit\ for\ neighbours|croquet\ voucher\ benefits\ for\ neighbours|croquet\ voucher\ benefit\ for\ guests|croquet\ voucher\ benefits\ for\ guests|croquet\ voucher\ benefit\ for\ visitors|croquet\ voucher\ benefits\ for\ visitors|croquet\ voucher\ benefit\ lounge|croquet\ voucher\ benefits\ lounge|croquet\ voucher\ benefit\ room|croquet\ voucher\ benefits\ room|croquet\ voucher\ benefit\ space|croquet\ voucher\ benefits\ space|croquet\ voucher\ benefit\ area|croquet\ voucher\ benefits\ area|croquet\ voucher\ benefit\ zone|croquet\ voucher\ benefits\ zone|croquet\ voucher\ benefit\ corner|croquet\ voucher\ benefits\ corner|croquet\ voucher\ benefit\ hub|croquet\ voucher\ benefits\ hub|croquet\ voucher\ benefit\ club|croquet\ voucher\ benefits\ club|croquet\ voucher\ benefit\ \$4000|croquet\ voucher\ benefits\ \$4000|croquet\ voucher\ benefit\ worth\ \$4000|croquet\ voucher\ benefits\ worth\ \$4000|croquet\ voucher\ benefit\ up\ to\ \$4000|croquet\ voucher\ benefits\ up\ to\ \$4000|croquet\ voucher\ benefit\ \$725|croquet\ voucher\ benefits\ \$725|croquet\ voucher\ benefit\ \$775|croquet\ voucher\ benefits\ \$775|croquet\ voucher\ benefit\ every\ fortnight|croquet\ voucher\ benefits\ every\ fortnight|croquet\ voucher\ benefit\ fortnightly|croquet\ voucher\ benefits\ fortnightly|croquet\ voucher\ benefit\ biweekly|croquet\ voucher\ benefits\ biweekly|croquet\ voucher\ benefit\ every\ two\ weeks|croquet\ voucher\ benefits\ every\ two\ weeks|croquet\ voucher\ benefit\ every\ two\ months|croquet\ voucher\ benefits\ every\ two\ months|croquet\ voucher\ benefit\~|croquet\ voucher\ benefits\~|croquet\ voucher\ benefit\*|croquet\ voucher\ benefits\*|croquet\ voucher\ benefit\ for\ landlords|croquet\ voucher\ benefits\ for\ landlords|croquet\ voucher\ benefit\ for\ landladies|croquet\ voucher\ benefits\ for\ landladies|croquet\ voucher\ benefit\ for\ tenants|croquet\ voucher\ benefits\ for\ tenants|croquet\ voucher\ benefit\ for\ renters|croquet\ voucher\ benefits\ for\ renters|croquet\ voucher\ benefit\ for\ homeowners|croquet\ voucher\ benefits\ for\ homeowners|croquet\ voucher\ benefit\ for\ residents|croquet\ voucher\ benefits\ for\ residents|croquet\ voucher\ benefit\ for\ occupants|croquet\ voucher\ benefits\ for\ occupants|croquet\ voucher\ benefit\ for\ dwellers|croquet\ voucher\ benefits\ for\ dwellers|croquet\ voucher\ benefit\ for\ lodgers|croquet\ voucher\ benefits\ for\ lodgers|croquet\ voucher\ benefit\ for\ boarders|croquet\ voucher\ benefits\ for\ boarders|croquet\ voucher\ benefit\ arena|croquet\ voucher\ benefits\ arena|croquet\ voucher\ benefit\ stadium|croquet\ voucher\ benefits\ stadium|croquet\ voucher\ benefit\ venue|croquet\ voucher\ benefits\ venue|croquet\ voucher\ benefit\ campus|croquet\ voucher\ benefits\ campus|croquet\ voucher\ benefit\ facility|croquet\ voucher\ benefits\ facility|croquet\ voucher\ benefit\ complex|croquet\ voucher\ benefits\ complex|croquet\ voucher\ benefit\ pavilion|croquet\ voucher\ benefits\ pavilion|croquet\ voucher\ benefit\ terrace|croquet\ voucher\ benefits\ terrace|croquet\ voucher\ benefit\ balcony|croquet\ voucher\ benefits\ balcony|croquet\ voucher\ benefit\ deck|croquet\ voucher\ benefits\ deck|croquet\ voucher\ benefit\ patio|croquet\ voucher\ benefits\ patio|croquet\ voucher\ benefit\ \$4500|croquet\ voucher\ benefits\ \$4500|croquet\ voucher\ benefit\ worth\ \$4500|croquet\ voucher\ benefits\ worth\ \$4500|croquet\ voucher\ benefit\ up\ to\ \$4500|croquet\ voucher\ benefits\ up\ to\ \$4500|croquet\ voucher\ benefit\ \$825|croquet\ voucher\ benefits\ \$825|croquet\ voucher\ benefit\ \$875|croquet\ voucher\ benefits\ \$875|croquet\ voucher\ benefit\ each\ quarter|croquet\ voucher\ benefits\ each\ quarter|croquet\ voucher\ benefit\ per\ quarter|croquet\ voucher\ benefits\ per\ quarter|croquet\ voucher\ benefit\ every\ semester|croquet\ voucher\ benefits\ every\ semester|croquet\ voucher\ benefit\ each\ semester|croquet\ voucher\ benefits\ each\ semester|croquet\ voucher\ benefit\ per\ semester|croquet\ voucher\ benefits\ per\ semester|croquet\ voucher\ benefit\ every\ trimester|croquet\ voucher\ benefits\ every\ trimester|croquet\ voucher\ benefit\^|croquet\ voucher\ benefits\^|croquet\ voucher\ benefit\#|croquet\ voucher\ benefits\#|croquet\ voucher\ benefit@|croquet\ voucher\ benefits@|•croquet\ voucher\ benefit|•croquet\ voucher\ benefits|\*\ croquet\ voucher\ benefit|\*\ croquet\ voucher\ benefits|>\ croquet\ voucher\ benefit|>\ croquet\ voucher\ benefits|—\ croquet\ voucher\ benefit|—\ croquet\ voucher\ benefits|–\ croquet\ voucher\ benefit|–\ croquet\ voucher\ benefits|enjoy\ croquet\ voucher\ benefit|enjoy\ croquet\ voucher\ benefits|enjoy\ croquet\ voucher\ benefit\ program|enjoy\ croquet\ voucher\ benefits\ program|get\ croquet\ voucher\ benefit|get\ croquet\ voucher\ benefits|get\ croquet\ voucher\ benefit\ program|get\ croquet\ voucher\ benefits\ program|receive\ croquet\ voucher\ benefit|receive\ croquet\ voucher\ benefits|receive\ croquet\ voucher\ benefit\ program|receive\ croquet\ voucher\ benefits\ program|offering\ croquet\ voucher\ benefit|offering\ croquet\ voucher\ benefits|offering\ croquet\ voucher\ benefit\ program|offering\ croquet\ voucher\ benefits\ program|providing\ croquet\ voucher\ benefit|providing\ croquet\ voucher\ benefits|providing\ croquet\ voucher\ benefit\ program|providing\ croquet\ voucher\ benefits\ program|featuring\ croquet\ voucher\ benefit|featuring\ croquet\ voucher\ benefits|featuring\ croquet\ voucher\ benefit\ program|featuring\ croquet\ voucher\ benefits\ program|croquet\ voucher\ benefit\ \&\ rewards|croquet\ voucher\ benefits\ \&\ rewards|croquet\ voucher\ benefit\ \+\ rewards|croquet\ voucher\ benefits\ \+\ rewards|croquet\ voucher\ benefit\ \&\ savings|croquet\ voucher\ benefits\ \&\ savings|croquet\ voucher\ benefit\ \+\ savings|croquet\ voucher\ benefits\ \+\ savings|croquet\ voucher\ benefit\ \&\ discounts|croquet\ voucher\ benefits\ \&\ discounts|croquet\ voucher\ benefit\ \+\ discounts|croquet\ voucher\ benefits\ \+\ discounts|‹croquet\ voucher\ benefit›|‹croquet\ voucher\ benefits›|„croquet\ voucher\ benefit“|„croquet\ voucher\ benefits“|〈croquet\ voucher\ benefit〉|〈croquet\ voucher\ benefits〉|​croquet\ voucher\ benefit|​croquet\ voucher\ benefits|croquet\ voucher\ benefit​|croquet\ voucher\ benefits​|⁠croquet\ voucher\ benefit|⁠croquet\ voucher\ benefits|croquet\ voucher\ benefit⁠|croquet\ voucher\ benefits⁠|﻿croquet\ voucher\ benefit|﻿croquet\ voucher\ benefits|croquet\ voucher\ benefit﻿|croquet\ voucher\ benefits﻿|great\ croquet\ voucher\ benefit|great\ croquet\ voucher\ benefits|great\ croquet\ voucher\ benefit\ program|discounted\ croquet\ voucher\ benefit|discounted\ croquet\ voucher\ benefits|discounted\ croquet\ voucher\ benefit\ program|employer\-paid\ croquet\ voucher\ benefit|employer\-paid\ croquet\ voucher\ benefits|employer\-paid\ croquet\ voucher\ benefit\ program|company\-paid\ croquet\ voucher\ benefit|company\-paid\ croquet\ voucher\ benefits|company\-paid\ croquet\ voucher\ benefit\ program|exclusive\ croquet\ voucher\ benefit|exclusive\ croquet\ voucher\ benefits|exclusive\ croquet\ voucher\ benefit\ program|premium\ croquet\ voucher\ benefit|premium\ croquet\ voucher\ benefits|premium\ croquet\ voucher\ benefit\ program|croquet\ voucher\ benefit\ after\ probation|croquet\ voucher\ benefits\ after\ probation|croquet\ voucher\ benefit\ for\ part\-time\ employees|croquet\ voucher\ benefits\ for\ part\-time\ employees|croquet\ voucher\ benefit\ for\ full\-time\ employees|croquet\ voucher\ benefits\ for\ full\-time\ employees|croquet\ voucher\ benefit\?\?|croquet\ voucher\ benefits\?\?|croquet\ voucher\ benefits!\?|croquet\ voucher\ benefit\ for\ customers|croquet\ voucher\ benefits\ for\ customers|croquet\ voucher\ benefit\ for\ clients|croquet\ voucher\ benefits\ for\ clients|croquet\ voucher\ benefits\ for\ members|croquet\ voucher\ benefit\ for\ subscribers|croquet\ voucher\ benefits\ for\ subscribers|croquet\ voucher\ benefit\ for\ patrons|croquet\ voucher\ benefits\ for\ patrons|croquet\ voucher\ benefit\ for\ shoppers|croquet\ voucher\ benefits\ for\ shoppers|croquet\ voucher\ benefit\ for\ buyers|croquet\ voucher\ benefits\ for\ buyers|croquet\ voucher\ benefit\ for\ users|croquet\ voucher\ benefits\ for\ users|croquet\ voucher\ benefit\ studio|croquet\ voucher\ benefits\ studio|croquet\ voucher\ benefit\ gymnasium|croquet\ voucher\ benefits\ gymnasium|croquet\ voucher\ benefit\ courtyard|croquet\ voucher\ benefits\ courtyard|croquet\ voucher\ benefit\ garden|croquet\ voucher\ benefits\ garden|croquet\ voucher\ benefit\ rooftop|croquet\ voucher\ benefits\ rooftop|croquet\ voucher\ benefit\ clubhouse|croquet\ voucher\ benefits\ clubhouse|croquet\ voucher\ benefit\ lodge|croquet\ voucher\ benefits\ lodge|croquet\ voucher\ benefit\ resort|croquet\ voucher\ benefits\ resort|croquet\ voucher\ benefit\ \$5000|croquet\ voucher\ benefits\ \$5000|croquet\ voucher\ benefit\ worth\ \$5000|croquet\ voucher\ benefits\ worth\ \$5000|croquet\ voucher\ benefit\ up\ to\ \$5000|croquet\ voucher\ benefits\ up\ to\ \$5000|croquet\ voucher\ benefit\ \$925|croquet\ voucher\ benefits\ \$925|croquet\ voucher\ benefit\ \$975|croquet\ voucher\ benefits\ \$975|croquet\ voucher\ benefit\ per\ annum|croquet\ voucher\ benefits\ per\ annum|croquet\ voucher\ benefit\ each\ trimester|croquet\ voucher\ benefits\ each\ trimester|croquet\ voucher\ benefit\ per\ trimester|croquet\ voucher\ benefits\ per\ trimester|croquet\ voucher\ benefit\ every\ academic\ year|croquet\ voucher\ benefits\ every\ academic\ year|croquet\ voucher\ benefit\ each\ academic\ year|croquet\ voucher\ benefits\ each\ academic\ year|claim\ croquet\ voucher\ benefit|claim\ croquet\ voucher\ benefits|redeem\ croquet\ voucher\ benefit|redeem\ croquet\ voucher\ benefits|unlock\ croquet\ voucher\ benefit|unlock\ croquet\ voucher\ benefits|access\ croquet\ voucher\ benefit|access\ croquet\ voucher\ benefits|explore\ croquet\ voucher\ benefit|explore\ croquet\ voucher\ benefits|discover\ croquet\ voucher\ benefit|discover\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ \&\ bonuses|croquet\ voucher\ benefits\ \&\ bonuses|croquet\ voucher\ benefit\ \+\ bonuses|croquet\ voucher\ benefits\ \+\ bonuses|croquet\ voucher\ benefit\ \&\ offers|croquet\ voucher\ benefits\ \&\ offers|croquet\ voucher\ benefit\ \+\ offers|croquet\ voucher\ benefits\ \+\ offers|croquet\ voucher\ benefit\ \&\ deals|croquet\ voucher\ benefits\ \&\ deals|croquet\ voucher\ benefit\ \+\ deals|croquet\ voucher\ benefits\ \+\ deals|《croquet\ voucher\ benefit》|《croquet\ voucher\ benefits》|「croquet\ voucher\ benefit」|「croquet\ voucher\ benefits」|【croquet\ voucher\ benefit】|【croquet\ voucher\ benefits】|croquet\ voucher\ benefit%|croquet\ voucher\ benefits%|amazing\ croquet\ voucher\ benefit|amazing\ croquet\ voucher\ benefits|amazing\ croquet\ voucher\ benefit\ program|wonderful\ croquet\ voucher\ benefit|wonderful\ croquet\ voucher\ benefits|wonderful\ croquet\ voucher\ benefit\ program|outstanding\ croquet\ voucher\ benefit|outstanding\ croquet\ voucher\ benefits|outstanding\ croquet\ voucher\ benefit\ program|exceptional\ croquet\ voucher\ benefit|exceptional\ croquet\ voucher\ benefits|exceptional\ croquet\ voucher\ benefit\ program|special\ croquet\ voucher\ benefit|special\ croquet\ voucher\ benefits|special\ croquet\ voucher\ benefit\ program|unique\ croquet\ voucher\ benefit|unique\ croquet\ voucher\ benefits|unique\ croquet\ voucher\ benefit\ program|\$200\ croquet\ voucher\ benefit|\$200\ croquet\ voucher\ benefits|\$500\ croquet\ voucher\ benefit|\$500\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ up\ to\ \$500|croquet\ voucher\ benefits\ up\ to\ \$500|croquet\ voucher\ benefit\ on\ fridays|croquet\ voucher\ benefits\ on\ fridays|croquet\ voucher\ benefit\ on\ weekends|croquet\ voucher\ benefits\ on\ weekends|croquet\ voucher\ benefit\ every\ friday|croquet\ voucher\ benefit\ each\ friday|croquet\ voucher\ benefit\ for\ athletes|croquet\ voucher\ benefits\ for\ athletes|croquet\ voucher\ benefit\ for\ players|croquet\ voucher\ benefits\ for\ players|croquet\ voucher\ benefit\ for\ coaches|croquet\ voucher\ benefits\ for\ coaches|croquet\ voucher\ benefit\ for\ referees|croquet\ voucher\ benefits\ for\ referees|croquet\ voucher\ benefit\ for\ spectators|croquet\ voucher\ benefits\ for\ spectators|croquet\ voucher\ benefit\ for\ fans|croquet\ voucher\ benefits\ for\ fans|croquet\ voucher\ benefit\ for\ supporters|croquet\ voucher\ benefits\ for\ supporters|croquet\ voucher\ benefit\ field|croquet\ voucher\ benefits\ field|croquet\ voucher\ benefit\ court|croquet\ voucher\ benefits\ court|croquet\ voucher\ benefit\ pitch|croquet\ voucher\ benefits\ pitch|croquet\ voucher\ benefit\ rink|croquet\ voucher\ benefits\ rink|croquet\ voucher\ benefit\ pool|croquet\ voucher\ benefits\ pool|croquet\ voucher\ benefit\ track|croquet\ voucher\ benefits\ track|croquet\ voucher\ benefit\ trail|croquet\ voucher\ benefits\ trail|croquet\ voucher\ benefit\ beach|croquet\ voucher\ benefits\ beach|croquet\ voucher\ benefit\ \$5500|croquet\ voucher\ benefits\ \$5500|croquet\ voucher\ benefit\ worth\ \$5500|croquet\ voucher\ benefits\ worth\ \$5500|croquet\ voucher\ benefit\ up\ to\ \$5500|croquet\ voucher\ benefits\ up\ to\ \$5500|croquet\ voucher\ benefit\ \$1025|croquet\ voucher\ benefits\ \$1025|croquet\ voucher\ benefit\ \$1075|croquet\ voucher\ benefits\ \$1075|croquet\ voucher\ benefit\ each\ season|croquet\ voucher\ benefits\ each\ season|croquet\ voucher\ benefit\ per\ season|croquet\ voucher\ benefits\ per\ season|croquet\ voucher\ benefit\ every\ term|croquet\ voucher\ benefits\ every\ term|croquet\ voucher\ benefit\ each\ term|croquet\ voucher\ benefits\ each\ term|croquet\ voucher\ benefit\ per\ term|croquet\ voucher\ benefits\ per\ term|join\ croquet\ voucher\ benefit|join\ croquet\ voucher\ benefits|try\ croquet\ voucher\ benefit|try\ croquet\ voucher\ benefits|book\ croquet\ voucher\ benefit|book\ croquet\ voucher\ benefits|reserve\ croquet\ voucher\ benefit|reserve\ croquet\ voucher\ benefits|schedule\ croquet\ voucher\ benefit|schedule\ croquet\ voucher\ benefits|attend\ croquet\ voucher\ benefit|attend\ croquet\ voucher\ benefits|croquet\ voucher\ benefit\ \&\ prizes|croquet\ voucher\ benefits\ \&\ prizes|croquet\ voucher\ benefit\ \+\ prizes|croquet\ voucher\ benefits\ \+\ prizes|croquet\ voucher\ benefit\ \&\ gifts|croquet\ voucher\ benefits\ \&\ gifts|croquet\ voucher\ benefit\ \+\ gifts|croquet\ voucher\ benefits\ \+\ gifts|croquet\ voucher\ benefit\ \&\ treats|croquet\ voucher\ benefits\ \&\ treats|croquet\ voucher\ benefit\ \+\ treats|croquet\ voucher\ benefits\ \+\ treats|〔croquet\ voucher\ benefit〕|〔croquet\ voucher\ benefits〕|『croquet\ voucher\ benefit』|『croquet\ voucher\ benefits』|croquet\ voucher\ benefit_|croquet\ voucher\ benefits_|croquet\ voucher\ benefit>|croquet\ voucher\ benefits>|our\ weekly\ croquet\ voucher\ benefit|our\ weekly\ croquet\ voucher\ benefits|our\ monthly\ croquet\ voucher\ benefit|our\ monthly\ croquet\ voucher\ benefits|croquet\ voucher\ benefits\ of\ \$75|weekly\ croquet\ voucher\ benefits\ package|croquet\ voucher\ benefit\ for\ casual\ staff|croquet\ voucher\ benefits\ for\ casual\ staff|croquet\ voucher\ benefit\ for\ agency\ staff|croquet\ voucher\ benefits\ for\ agency\ staff|croquet\ voucher\ benefit\ for\ associates|croquet\ voucher\ benefits\ for\ associates|croquet\ voucher\ benefit\ for\ consultants|croquet\ voucher\ benefits\ for\ consultants|croquet\ voucher\ benefit\ for\ bar\ staff|croquet\ voucher\ benefits\ for\ bar\ staff|croquet\ voucher\ benefit\ for\ leadership|croquet\ voucher\ benefits\ for\ leadership|croquet\ voucher\ benefit\ for\ supervisors|croquet\ voucher\ benefits\ for\ supervisors|croquet\ voucher\ benefit\ of\ 200\ dollars|croquet\ voucher\ benefits\ of\ 200\ dollars|croquet\ voucher\ benefit\ for\ employees\ only|croquet\ voucher\ benefits\ for\ employees\ only|croquet\ voucher\ benefit\ \-\ free|croquet\ voucher\ benefits\ \-\ free|croquet\ voucher\ benefit\ starting\ now|croquet\ voucher\ benefits\ starting\ now|unlimited\ croquet\ voucher\ benefit|unlimited\ croquet\ voucher\ benefits|unlimited\ croquet\ voucher\ benefit\ program|full\ croquet\ voucher\ benefit|full\ croquet\ voucher\ benefits|full\ croquet\ voucher\ benefit\ program|comprehensive\ croquet\ voucher\ benefit|comprehensive\ croquet\ voucher\ benefits|comprehensive\ croquet\ voucher\ benefit\ program|onsite\ croquet\ voucher\ benefit|onsite\ croquet\ voucher\ benefits|onsite\ croquet\ voucher\ benefit\ program|on\-site\ croquet\ voucher\ benefit|on\-site\ croquet\ voucher\ benefits|on\-site\ croquet\ voucher\ benefit\ program|croquet\ voucher\ benefit\ programme|croquet\ voucher\ benefits\ programme|croquet\ voucher\ benefit\ programmes|croquet\ voucher\ benefit\ \(annual\)|croquet\ voucher\ benefits\ \(annual\)|croquet\ voucher\ benefit\ covered|croquet\ voucher\ benefits\ covered|croquet\ voucher\ benefit\ upon\ joining|croquet\ voucher\ benefits\ upon\ joining|croquet\ voucher\ benefit\ on\ joining|croquet\ voucher\ benefit\ when\ you\ join|croquet\ voucher\ benefit\ program:|croquet\ voucher\ benefit\ program\?|croquet\ voucher\ benefits\ program:|\*\*croquet\ voucher\ benefit\ program\*\*|\*croquet\ voucher\ benefit\ program\*|croquet\ voucher\ benefit\ deals|croquet\ voucher\ benefit\ offers|croquet\ voucher\ benefits\ deals|croquet\ voucher\ benefits\ offers|croquet\ voucher\ benefit\ included\?|croquet\ voucher\ benefits\ included\?|croquet\ voucher\ benefit\ guaranteed|croquet\ voucher\ benefits\ guaranteed|croquet\ voucher\ benefit\ on\ us|croquet\ voucher\ benefits\ on\ us|croquet\ voucher\ benefit\ too|croquet\ voucher\ benefits\ too|croquet\ voucher\ benefit\ in\ pay|croquet\ voucher\ benefits\ in\ pay|croquet\ voucher\ benefit\ \(level\ 2\)|croquet\ voucher\ benefits\ \(level\ 2\)|croquet\ voucher\ benefit\ level\ 2|croquet\ voucher\ benefits\ level\ 2|croquet\ voucher\ benefit\ \(level\ 3\)|croquet\ voucher\ benefit\ level\ 3|croquet\ voucher\ benefit\ \(optional\)|croquet\ voucher\ benefits\ \(optional\)|croquet\ voucher\ benefit\ \(voluntary\)|croquet\ voucher\ benefits\ \(voluntary\)|croquet\ voucher\ benefit\ \(elective\)|croquet\ voucher\ benefits\ \(elective\)|croquet\ voucher\ benefit\ \(extra\)|croquet\ voucher\ benefits\ \(extra\)|croquet\ voucher\ benefit\ \(bonus\)|croquet\ voucher\ benefits\ \(bonus\)|croquet\ voucher\ benefit\ \(additional\)|croquet\ voucher\ benefits\ \(additional\)|croquet\ voucher\ benefit\ \(available\)|croquet\ voucher\ benefits\ \(available\)|croquet\ voucher\ benefit\ \(offered\)|croquet\ voucher\ benefits\ \(offered\)|croquet\ voucher\ benefit\ \(provided\)|croquet\ voucher\ benefits\ \(provided\)|croquet\ voucher\ benefit\ \(complimentary\)|croquet\ voucher\ benefits\ \(complimentary\)|croquet\ voucher\ benefit\ \(free\ of\ charge\)|croquet\ voucher\ benefits\ \(free\ of\ charge\)|croquet\ voucher\ benefit\ \(at\ no\ cost\)|croquet\ voucher\ benefits\ \(at\ no\ cost\)|croquet\ voucher\ benefit\ \(where\ applicable\)|croquet\ voucher\ benefits\ \(where\ applicable\)|croquet\ voucher\ benefit\ \(subject\ to\ availability\)|croquet\ voucher\ benefits\ \(subject\ to\ availability\)|croquet\ voucher\ benefit\ \(terms\ apply\)|croquet\ voucher\ benefits\ \(terms\ apply\)|croquet\ voucher\ benefit\ optional|croquet\ voucher\ benefits\ optional|optional\ croquet\ voucher\ benefit|optional\ croquet\ voucher\ benefits|croquet\ voucher\ optional\ benefit|croquet\ voucher\ optional\ benefits|croquet\ voucher\ benefit\ as\ an\ extra|croquet\ voucher\ benefits\ as\ an\ extra|croquet\ voucher\ benefit\ as\ a\ bonus|croquet\ voucher\ benefits\ as\ a\ bonus|croquet\ voucher\ benefit\ where\ applicable|croquet\ voucher\ benefits\ where\ applicable|croquet\ voucher\ benefit\ subject\ to\ availability|croquet\ voucher\ benefits\ subject\ to\ availability|croquet\ voucher\ benefit\ terms\ apply|croquet\ voucher\ benefits\ terms\ apply|croquet\ voucher\ benefit\ at\ no\ extra\ cost|croquet\ voucher\ benefits\ at\ no\ extra\ cost|croquet\ voucher\ benefit\ free\ of\ charge|croquet\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
