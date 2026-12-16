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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bandy\ credit\ benefit|bandy\ credit\ benefit\ program|bandy\ credit\ provided\ benefit|bandy\ credit\ allowance\ benefit|bandy\ credit\ stipend\ benefit|bandy\ credit\ coverage\ benefit|bandy\ credit\ perk\ benefit\ program|bandy\ credit\ access\ benefit\ program|bandy\ credit\ benefit\ provided|employee\ bandy\ credit\ benefit|bandy\ credit\ benefit\ program\ provided|bandy\ credit\ benefits|bandy\ credit\ benefit\ included|bandy\ credit\ benefit\ package|includes\ bandy\ credit\ benefit|free\ bandy\ credit\ benefit|bandy\ credit\ benefit\-program|bandy\-credit\ benefit\-program|bandy\ credit\ benefit\ plan|bandy\ credit\ benefit\ offered|bandy\ credit\ benefits\ program|bandy\ credit\-benefit|bandy\-credit\ benefit|bandy\-credit\-benefit|bandy\ credit\-benefit\ program|bandy\ credit\ benefits\ package|employee\ bandy\ credit\ benefits|bandy\ credit\ benefits\ included|bandy\-credit\ benefits|bandy\ credit\ benefits\ plan|bandy\ credit\ benefits\ offered|includes\ bandy\ credit\ benefits|free\ bandy\ credit\ benefits|a\ bandy\ credit\ benefit|the\ bandy\ credit\ benefit|\(bandy\ credit\ benefit\)|bandy\ credit\ benefit\?|bandy\ credit\ benefit:|bandy\ credit\ benefits\ program\ provided|bandy–credit\ benefit|a\ bandy\ credit\ benefits|the\ bandy\ credit\ benefits|free\ bandy\ credit\ benefits\ program|includes\ bandy\ credit\ benefit\ program|free\ bandy\ credit\ benefit\ program|bandy\ credit\ benefit\ available|bandy\ credit\ benefits\ available|employee\ bandy\ credit\ benefits\ program|our\ bandy\ credit\ benefit|with\ bandy\ credit\ benefit|bandy\ credit–benefit|bandy\ credit\ benefit\ for\ employees|bandy\ credit\ benefits\ for\ employees|bandy\ credit\ benefit\ for\ all\ employees|bandy\ credit\ benefits\ for\ all\ employees|bandy\ credit\ benefit\ for\ staff|bandy\ credit\ benefits\ for\ staff|bandy\ credit\ benefit\ for\ all\ staff|bandy\ credit\ benefits\ for\ all\ staff|bandy—credit\ benefit|bandy\ credit—benefit|bandy—credit\ benefits|bandy\ credit—benefits|bandy–credit\ benefits|bandy\ credit–benefits|bandy\ credit\-benefits|bandy\-credit\-benefits|bandy\ credit\-benefits\ program|bandy\-credit\ benefits\ program|bandy\-credit\ benefit\ program|bandy\-credit\ benefit\ plan|bandy\-credit\ benefits\ plan|bandy\ credit\ benefit\ programs|bandy\ credit\ benefits\ programs|bandy\ credit\ benefits\-program|bandy–credit\ benefit\ program|bandy—credit\ benefit\ program|a\ bandy\ credit\ benefit\ program|the\ bandy\ credit\ benefit\ program|a\ bandy\ credit\ benefits\ program|bandy–credit–benefit|bandy–credit–benefits|bandy—credit—benefit|bandy\ credit\ benefit\ for\ team|bandy\ credit\ benefits\ for\ team|bandy\ credit\ benefit\ for\ the\ team|bandy\ credit\ benefits\ for\ the\ team|including\ bandy\ credit\ benefit|including\ bandy\ credit\ benefits|includes\ a\ bandy\ credit\ benefit|includes\ the\ bandy\ credit\ benefit|including\ a\ bandy\ credit\ benefit|including\ the\ bandy\ credit\ benefit|your\ bandy\ credit\ benefit|bandy\ credit\ benefit\ packages|bandy\ credit\ benefit\ plans|bandy\ credit\ benefits\ packages|bandy\ credit\ benefits\ plans|bandy\ credit\ benefit\ for\ everyone|bandy\ credit\ benefits\ for\ everyone|bandy\ credit\ benefit\ for\ members|bandy\ credit\ benefit\ for\ workers|bandy—credit—benefits|bandy\ credit\ benefit\ for\ team\ members|bandy\ credit\ benefits\ for\ team\ members|bandy\ credit\ benefit\ for\ colleagues|bandy\ credit\ benefits\ for\ colleagues|bandy\ credit\ benefit\ for\ teammates|bandy\ credit\ benefits\ for\ teammates|bandy\ credit\ benefits\ for\ workers|bandy\ credit\ benefit\ for\ all\ workers|bandy\ credit\ benefit\ for\ personnel|bandy\ credit\ benefits\ for\ personnel|bandy\ credit\ benefits\ for\ all\ workers|bandy\ credit\ benefit\ for\ all\ colleagues|bandy\ credit\ benefits\ for\ all\ colleagues|bandy\ credit\ benefit\ for\ all\ teammates|bandy\ credit\ benefits\ for\ all\ teammates|bandy\ credit\ benefit\ for\ all\ personnel|bandy\ credit\ benefits\ for\ all\ personnel|bandy\ credit\ benefits\ for\ all\ members|bandy\ credit\ benefit\ for\ all\ members|bandy\ credit\ benefit\ program\ for\ employees|bandy\ credit\ benefits\ program\ for\ employees|bandy\ credit\ benefit\ plan\ for\ staff|bandy\ credit\ benefits\ plan\ for\ staff|bandy\ credit\ benefit\ program\ for\ staff|bandy\ credit\ benefit\ plan\ for\ employees|bandy\ credit\ benefits\ program\ for\ staff|bandy\ credit\ benefits\ plan\ for\ employees|bandy\ credit\ benefit\ for\ our\ staff|bandy\ credit\ benefits\ for\ our\ staff|bandy\ credit\ benefit\ for\ our\ team|bandy\ credit\ benefits\ for\ our\ team|bandy\ credit\ benefit\ for\ our\ employees|employee\ bandy\ credit\ benefit\ program|employee\ bandy\ credit\ benefit\ plan|employees\ bandy\ credit\ benefit\ program|staff\ bandy\ credit\ benefit\ program|monthly\ bandy\ credit\ benefit|monthly\ bandy\ credit\ benefits|monthly\ bandy\ credit\ benefit\ program|monthly\ bandy\ credit\ benefits\ program|monthly\ bandy\ credit\ benefit\ plan|monthly\ bandy\ credit\ benefits\ plan|free\ bandy\ credit\ benefit\ plan|free\ bandy\ credit\ benefits\ plan|bandy\ credit\ benefit\ plan\ provided|bandy\ credit\ benefits\ plan\ provided|bandy\ credit\ benefit\ package\ provided|our\ bandy\ credit\ benefits|bandy\-credit\ benefit\ for\ staff|bandy\-credit\ benefits\ for\ staff|bandy\-credit\ benefit\ for\ employees|bandy\-credit\ benefit\ for\ team|bandy\-credit\ benefit\ for\ all\ employees|bandy\-credit\ benefit\ for\ all\ staff|bandy\ credit\ benefit\ for\ contractors|bandy\ credit\ benefits\ for\ contractors|bandy\ credit\ benefit\ scheme|bandy\ credit\ benefits\ scheme|a\ bandy\-credit\-benefit|a\ bandy\-credit\ benefit|a\ bandy\ credit\-benefit|the\ bandy\-credit\-benefit|the\ bandy\-credit\ benefits|the\ bandy\ credit\-benefits|the\ bandy\-credit\-benefits|bandy\-credit\ benefits\ programs|bandy\-credit\-benefits\ programs|bandy\ credit\-benefits\ programs|annual\ bandy\ credit\ benefit|annual\ bandy\ credit\ benefits|annual\ bandy\ credit\ benefit\ program|annual\ bandy\ credit\ benefit\ plan|bandy\ credit\ benefit\ for\ interns|bandy\ credit\ benefits\ for\ interns|bandy\ credit\ benefit\ program\ for\ interns|generous\ bandy\ credit\ benefit|generous\ bandy\ credit\ benefits|bandy\ credit\ benefit\ for\ you|bandy\ credit\ benefits\ for\ you|with\ a\ bandy\ credit\ benefit|with\ a\ bandy\ credit\ benefits|bandy\ credit\ benefit\ program\ for\ team|bandy\ credit\ benefits\ program\ for\ team|bandy\ credit\ benefit\ plan\ for\ team|bandy\ credit\ benefits\ plan\ for\ team|bandy\ credit\ benefit\ program\ for\ the\ team|bandy\ credit\ benefit\ plan\ for\ the\ team|bandy\ credit\ benefit\ program\ for\ our\ team|bandy\ credit\ benefit\ plan\ for\ our\ team|bandy\ credit\ benefit\ package\ for\ team|bandy\ credit\ benefits\ package\ for\ team|bandy\ credit\ benefit\ programs\ for\ team|bandy\ credit\ benefit\ plans\ for\ team|bandy\ credit\ benefit\ for\ new\ hires|bandy\ credit\ benefits\ for\ new\ hires|bandy\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bandy\ credit\ benefit|quarterly\ bandy\ credit\ benefits|quarterly\ bandy\ credit\ benefit\ program|quarterly\ bandy\ credit\ benefit\ plan|bandy\ credits\ benefit|bandy\ credits\ benefits|bandy\ credit\ benefit\ monthly|bandy\ credit\ benefits\ monthly|wellness\ bandy\ credit\ benefit|bandy\ credit\ benefit\.\.\.|bandy\ credit\ benefit\ program\ for\ all\ employees|bandy\ credit\ benefit\ plan\ for\ all\ staff|bandy\ credit\ benefit\ package\ for\ employees|bandy\ credit\ benefit\ program\ for\ contractors|bandy\ credit\ benefit\ scheme\ for\ employees|bandy\ credit\ benefit\ for\ all\ team\ members|bandy\ credit\ benefit\ available\ for\ employees|bandy\ credit\ benefit\ included\ for\ staff|bandy\ credit\ benefit\ stipend|bandy\ credit\ benefit\ of\ \$100|bandy\ credit\ benefits\ program\ for\ all\ employees|bandy\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bandy\ credit\ benefit|free\ monthly\ bandy\ credit\ benefits|monthly\ free\ bandy\ credit\ benefit|free\ weekly\ bandy\ credit\ benefit|free\ annual\ bandy\ credit\ benefit|free\ quarterly\ bandy\ credit\ benefit|weekly\ bandy\ credit\ benefit|weekly\ bandy\ credit\ benefits|daily\ bandy\ credit\ benefit|daily\ bandy\ credit\ benefits|generous\ bandy\ credit\ benefit\ program|generous\ bandy\ credit\ benefits\ program|generous\ bandy\ credit\ benefit\ plan|generous\ bandy\ credit\ benefit\ package|monthly\ bandy\ credit\ benefit\ package|monthly\ bandy\ credit\ benefits\ package|annual\ bandy\ credit\ benefit\ package|quarterly\ bandy\ credit\ benefit\ package|weekly\ bandy\ credit\ benefit\ package|monthly\ bandy\ credit\ stipend\ benefit|bandy\ credit\ benefit\ entitlement|bandy\ credit\ benefits\ entitlement|bandy\ credit\ benefit\ offer|bandy\ credit\ benefits\ offer|bandy\ credit\ benefit\ perk|bandy\ credit\ benefits\ perk|bandy\ credit\ benefit\ available\ for\ staff|bandy\ credit\ benefit\ \(included\)|bandy\ credit\ benefits\ \(included\)|free\ bandy\ credit\ benefit\ for\ staff|free\ bandy\ credit\ benefits\ for\ staff|free\ bandy\ credit\ benefit\ for\ employees|free\ bandy\ credit\ benefits\ for\ employees|free\ bandy\ credit\ benefit\ for\ team|free\ bandy\ credit\ benefit\ for\ all\ staff|free\ bandy\ credit\ benefit\ for\ our\ staff|free\ bandy\ credit\ benefit\ for\ our\ team|our\ bandy\ credit\ benefit\ program|our\ bandy\ credit\ benefits\ program|our\ bandy\ credit\ benefit\ plan|our\ bandy\ credit\ benefits\ plan|our\ bandy\ credit\ benefit\ package|our\ bandy\ credit\ benefits\ package|your\ bandy\ credit\ benefit\ program|your\ bandy\ credit\ benefit\ plan|bandy\ credit\ benefit\ for\ remote\ staff|bandy\ credit\ benefits\ for\ remote\ staff|bandy\ credit\ benefit\ for\ remote\ employees|bandy\ credit\ benefits\ for\ remote\ employees|bandy\ credit\ benefit\ for\ remote\ team|bandy\ credit\ benefit\ for\ remote\ workers|bandy\ credit\ benefit\ for\ remote\ team\ members|remote\ bandy\ credit\ benefit|remote\ bandy\ credit\ benefits|remote\ bandy\ credit\ benefit\ program|bandy\ credit\ benefit\ for\ hybrid\ staff|bandy\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bandy\ credit\ benefit|bandy\ credit\ benefit\ for\ on\-site\ staff|staff\ bandy\ credit\ benefit|staff\ bandy\ credit\ benefits|bandy\ credit\ benefit\ schemes|bandy\ credit\ benefits\ schemes|bandy\ credit\ benefit\ of\ \$50|bandy\ credit\ benefits\ of\ \$50|bandy\ credit\ benefit\ of\ \$25|bandy\ credit\ benefit\ of\ \$200|monthly\ free\ bandy\ credit\ benefits|free\ monthly\ bandy\ credit\ benefit\ program|with\ bandy\ credit\ benefits|with\ the\ bandy\ credit\ benefit|with\ the\ bandy\ credit\ benefits|our\ bandy\ credit\ benefit\ for\ staff|our\ bandy\ credit\ benefits\ for\ staff|our\ bandy\ credit\ benefit\ for\ employees|our\ bandy\ credit\ benefit\ for\ team|your\ bandy\ credit\ benefit\ for\ staff|bandy\ credit\ benefits\ provided|bandy\ credit\ benefit\ provided\ for\ staff|weekly\ bandy\ credit\ benefit\ program|weekly\ bandy\ credit\ benefits\ program|weekly\ bandy\ credit\ benefit\ plan|daily\ bandy\ credit\ benefit\ program|bandy\ credit\ benefit\ for\ part\-timers|bandy\ credit\ benefits\ for\ part\-timers|bandy\ credit\ benefit\ for\ part\-time\ staff|bandy\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bandy\ credit\ benefit|complimentary\ bandy\ credit\ benefits|bandy\ credit\ benefit\ for\ vendors|bandy\ credit\ benefits\ for\ vendors|bandy\ credit\ benefit\ onsite|bandy\ credit\ benefits\ onsite|bandy\ credit\ benefit\ on\-site|bandy\ credit\ benefit\ for\ seasonal\ staff|bandy\ credit\ benefits\ for\ seasonal\ staff|bandy\ credit\ benefit\ for\ temporary\ staff|bandy\ credit\ benefits\ for\ temporary\ staff|bandy\ credit\ benefit\ for\ contract\ staff|bandy\ credit\ benefits\ for\ contract\ staff|bandy\ credit\ benefits\ for\ on\-site\ staff|bandy\ credit\ benefits\ for\ on\-site\ employees|bandy\ credit\ benefits\ for\ hybrid\ staff|bandy\ credit\ benefits\ for\ hybrid\ employees|bandy\ credit\ benefit\ for\ hybrid\ team|bandy\ credit\ benefits\ for\ hybrid\ team|bandy\ credit\ benefits\ for\ remote\ workers|bandy\ credit\ benefit\ for\ on\-site\ team|bandy\ credit\ benefits\ for\ on\-site\ team|bandy\ credit\ benefit\ for\ on\-site\ workers|bandy\ credit\ benefits\ for\ on\-site\ workers|bandy\ credit\ benefit\ included\ for\ everyone|bandy\ credit\ benefits\ included\ for\ everyone|bandy\ credit\ benefit\ \(free\)|bandy\ credit\ benefits\ \(free\)|bandy\ credit\ benefit\ for\ seasonal\ employees|bandy\ credit\ benefit\ for\ temporary\ employees|seasonal\ bandy\ credit\ benefit|temporary\ bandy\ credit\ benefit|bandy\ credit\ benefit\ for\ seasonal\ workers|bandy\ credit\ benefits\ for\ seasonal\ workers|bandy\ credit\ benefit\ for\ contract\ workers|bandy\ credit\ benefits\ for\ contract\ workers|bandy\ credit\ benefit\ for\ hybrid\ workers|bandy\ credit\ benefits\ for\ hybrid\ workers|bandy\ credit\ benefit\ options|bandy\ credit\ benefits\ options|bandy\ credit\ benefit\ option|bandy\ credit\ benefit\ for\ volunteers|bandy\ credit\ benefits\ for\ volunteers|bandy\ credit\ benefits\?|bandy\ credit\ benefits:|bandy\ credit\ benefits\.|bandy\ credit\ benefits!|bandy\ credit\ benefits\)|bandy\ credit\ benefit\ included\ for\ all|employees\ bandy\ credit\ benefit|employees\ bandy\ credit\ benefits|a\ bandy\ credit\ benefit\ for\ employees|a\ bandy\ credit\ benefit\ for\ staff|the\ bandy\ credit\ benefit\ for\ employees|the\ bandy\ credit\ benefit\ for\ staff|bandy\ credit\ benefit\ for\ the\ whole\ team|bandy\ credit\ benefits\ for\ the\ whole\ team|bandy\ credit\ benefit\ for\ everybody|bandy\ credit\ benefits\ for\ everybody|paid\ bandy\ credit\ benefit|paid\ bandy\ credit\ benefits|bandy\ credit\ benefit\ reimbursement|bandy\ credit\ benefits\ reimbursement|bandy\ credit\ benefit\ for\ new\ staff|bandy\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bandy\ credit\ benefit|includes\ generous\ bandy\ credit\ benefit|bandy\ credit\ benefit\ for\ new\ employees|bandy\ credit\ benefits\ for\ new\ employees|bandy\ credit\ benefit\ for\ all|bandy\ credit\ benefits\ for\ all|bandy\ credit\ benefit\ for\ the\ staff|bandy\ credit\ benefits\ for\ the\ staff|bandy\ credit\ benefit\ for\ the\ employees|bandy\ credit\ benefits\ for\ the\ employees|bandy\ credit\ benefit\ for\ people|bandy\ credit\ benefits\ for\ people|bandy\ credit\ benefit\ for\ the\ office|bandy\ credit\ benefits\ for\ the\ office|offers\ bandy\ credit\ benefit|offers\ bandy\ credit\ benefits|bandy\ credit\ benefit\ at\ no\ cost|bandy\ credit\ benefits\ at\ no\ cost|bandy\ credit\ benefit\ annually|bandy\ credit\ benefits\ annually|bandy\ credit\ benefit\ yearly|bandy\ credit\ benefits\ yearly|bandy\ credit\ benefit\ for\ staff\ members|bandy\ credit\ benefits\ for\ staff\ members|bandy\ credit\ benefit\ of\ \$75|bandy\ credit\ benefit\ of\ \$150|bandy\ credit\ benefit\ of\ \$1000|yearly\ bandy\ credit\ benefit|yearly\ bandy\ credit\ benefits|we\ offer\ a\ bandy\ credit\ benefit|we\ offer\ bandy\ credit\ benefit|bandy\ credit\ benefit\ applies|bandy\ credit\ benefits\ apply|bandy\ credit\ benefit\ eligibility|bandy\ credit\ benefits\ eligibility|bandy\ credit\ benefit\ for\ freelancers|bandy\ credit\ benefits\ for\ freelancers|bandy\ credit\ benefit\ for\ gig\ workers|bandy\ credit\ benefit\ for\ shift\ workers|bandy\ credit\ benefit\ for\ night\ staff|bandy\ credit\ benefit\ for\ weekend\ staff|bandy\ credit\ benefit\ for\ hourly\ staff|bandy\ credit\ benefit\ for\ managers|bandy\ credit\ benefit\ for\ directors|bandy\ credit\ benefit\ for\ drivers|bandy\ credit\ benefit\ for\ nurses|bandy\ credit\ benefit\ for\ trainees|bandy\ credit\ benefit\ for\ part\-time\ workers|bandy\ credit\ benefits\ for\ part\-time\ workers|bandy\ credit\ benefit\ for\ full\-time\ workers|bandy\ credit\ benefits\ for\ full\-time\ workers|bandy\ credit\ benefit\ for\ our\ contractors|bandy\ credit\ benefits\ for\ our\ contractors|bandy\ credit\ benefit\ of\ \$250|bandy\ credit\ benefit\ of\ \$300|bandy\ credit\ benefit\ worth\ \$100|bandy\ credit\ benefit\ worth\ \$500|bandy\ credit\ benefit\ up\ to\ \$100|bandy\ credit\ benefits\ up\ to\ \$100|bandy\ credit\ benefit\ \(monthly\)|bandy\ credit\ benefits\ \(monthly\)|bandy\ credit\ benefit\ \(remote\)|bandy\ credit\ benefit\ \(for\ employees\)|bandy\ credit\ benefit\ subsidy|bandy\ credit\ benefit\ discount|bandy\ credit\ benefit\ voucher|subsidized\ bandy\ credit\ benefit|subsidized\ bandy\ credit\ benefits|company\ bandy\ credit\ benefit|company\ bandy\ credit\ benefits|bandy\ credit\ benefit\ –\ program|bandy\ credit\ benefit\ –\ included|bandy\ credit\ benefit!!|bandy\ credit\ benefits!!|bandy\ credit\ benefit!\?|bandy\ credit\ benefit\ for\ students|bandy\ credit\ benefits\ for\ students|bandy\ credit\ benefit\ for\ learners|bandy\ credit\ benefits\ for\ learners|bandy\ credit\ benefit\ for\ pupils|bandy\ credit\ benefit\ for\ teachers|bandy\ credit\ benefit\ for\ parents|bandy\ credit\ benefit\ for\ graduates|bandy\ credit\ benefit\ for\ alumni|bandy\ credit\ benefit\ for\ a\ student|student\ bandy\ credit\ benefit|student\ bandy\ credit\ benefits|bandy\ credit\ benefit\ credit|bandy\ credit\ benefits\ credit|bandy\ credit\ benefit\ credits|bandy\ credit\ benefit\ worth\ \$250|bandy\ credit\ benefits\ worth\ \$250|bandy\ credit\ benefit\ worth\ \$50|bandy\ credit\ benefit\ worth\ \$200|bandy\ credit\ benefit\ worth\ \$75|bandy\ credit\ benefit\ worth\ \$150|bandy\ credit\ benefit\ of\ \$500|bandy\ credit\ benefits\ of\ \$500|bandy\ credit\ benefit\ up\ to\ \$250|bandy\ credit\ benefits\ up\ to\ \$250|bandy\ credit\ benefit\ allowance|bandy\ credit\ benefits\ allowance|bandy\ credit\ benefit\ cashback|bandy\ credit\ benefit\ rebate|bandy\ credit\ benefit\ refund|bandy\ credit\ benefit\-programs|bandy\ credit\ benefits\-programs|bandy\ credit\ benefit\-plans|bandy\ credit\ benefit\-packages|bandy\ credit\ benefit–program|bandy\ credit\ benefit–programs|bandy\ credit\ benefit–plan|bandy\ credit\ benefit–plans|bandy\ credit\ benefit–package|bandy\ credit\ benefit–packages|bandy\ credit\ benefits–program|bandy\ credit\ benefits–programs|bandy\ credit\ benefit—program|bandy\ credit\ benefit—programs|bandy\ credit\ benefit—plan|bandy\ credit\ benefit—package|bandy\ credit\ benefit\ \(staff\)|bandy\ credit\ benefits\ \(staff\)|bandy\ credit\ benefit\ \(employees\)|bandy\ credit\ benefit\ \(team\)|bandy\ credit\ benefit\ \(all\ staff\)|bandy\ credit\ benefit\ \(everyone\)|bandy\ credit\ benefit\ \(for\ staff\)|no\ bandy\ credit\ benefit|no\ bandy\ credit\ benefits|bandy\ credit\ benefit\ policy|bandy\ credit\ benefits\ policy|bandy\ credit\ benefit\ policies|bandy\ credit\ benefits–plan|bandy\ credit\ benefits–plans|bandy\ credit\ benefits–package|bandy\ credit\ benefits–packages|bandy\ credit\ benefits—program|bandy\ credit\ benefits—programs|bandy\ credit\ benefits—plan|bandy\ credit\ benefits—plans|bandy\ credit\ benefits—package|bandy\ credit\ benefits—packages|bandy\ credit\ benefit—plans|bandy\ credit\ benefit—packages|bandy\ credit\ benefit\-perk|bandy\ credit\ benefit\-perks|bandy\ credit\ benefits\-perk|bandy\ credit\ benefit\-scheme|bandy\ credit\ benefit\-schemes|bandy\ credit\ benefit\-option|bandy\ credit\ benefit\-options|bandy\ credit\ benefit\-policy|bandy\ credit\ benefit\-policies|bandy\ credit\ benefit\-entitlement|bandy\ credit\ benefit\-reimbursement|bandy\ credit\ benefit\-stipend|bandy\ credit\ benefit\-allowance|a\ bandy\ credit\ benefit\ plan|a\ bandy\ credit\ benefit\ plans|a\ bandy\ credit\ benefit\ package|a\ bandy\ credit\ benefit\ packages|a\ bandy\ credit\ benefits\ plan|a\ bandy\ credit\ benefits\ package|a\ bandy\ credit\ benefit\ perk|a\ bandy\ credit\ benefit\ scheme|a\ bandy\ credit\ benefit\ policy|the\ bandy\ credit\ benefit\ plan|the\ bandy\ credit\ benefit\ package|the\ bandy\ credit\ benefits\ plan|the\ bandy\ credit\ benefits\ package|the\ bandy\ credit\ benefit\ perk|the\ bandy\ credit\ benefit\ scheme|bandy\ credit\ benefit\ today|bandy\ credit\ benefits\ today|bandy\ credit\ benefit\ now|bandy\ credit\ benefits\ now|bandy\ credit\ benefit\ plan\ today|bandy\ credit\ benefit\ program\ today|bandy\ credit\ benefit\ of\ \$400|bandy\ credit\ benefits\ of\ \$400|bandy\ credit\ benefit\ worth\ \$400|bandy\ credit\ benefits\ worth\ \$400|bandy\ credit\ benefit\ up\ to\ \$400|bandy\ credit\ benefits\ up\ to\ \$400|bandy\ credit\ benefit\ of\ \$600|bandy\ credit\ benefits\ of\ \$600|bandy\ credit\ benefit\ worth\ \$600|bandy\ credit\ benefits\ worth\ \$600|bandy\ credit\ benefit\ up\ to\ \$600|bandy\ credit\ benefits\ up\ to\ \$600|bandy\ credit\ benefit\ of\ \$800|bandy\ credit\ benefits\ of\ \$800|bandy\ credit\ benefit\ worth\ \$800|bandy\ credit\ benefits\ worth\ \$800|bandy\ credit\ benefit\ up\ to\ \$800|bandy\ credit\ benefits\ up\ to\ \$800|bandy\ credit\ benefit\ for\ dads|bandy\ credit\ benefits\ for\ dads|bandy\ credit\ benefit\ for\ fathers|bandy\ credit\ benefits\ for\ fathers|bandy\ credit\ benefits\ for\ parents|bandy\ credit\ benefit\ for\ crew|bandy\ credit\ benefits\ for\ crew|bandy\ credit\ benefit\ for\ aides|bandy\ credit\ benefits\ for\ aides|bandy\ credit\ benefit\ for\ temps|bandy\ credit\ benefits\ for\ temps|bandy\ credit\ benefit\ for\ helpers|bandy\ credit\ benefits\ for\ helpers|bandy\ credit\ benefit\ for\ apprentices|bandy\ credit\ benefits\ for\ apprentices|bandy\ credit\ benefit\ for\ applicants|bandy\ credit\ benefits\ for\ applicants|bandy\ credit\ benefit\ for\ candidates|bandy\ credit\ benefits\ for\ candidates|bandy\ credit\ benefit\ for\ executives|bandy\ credit\ benefits\ for\ executives|bandy\ credit\ benefit\ bonus|bandy\ credit\ benefits\ bonus|bandy\ credit\ benefit\ grant|bandy\ credit\ benefits\ grant|bandy\ credit\ benefit\ points|bandy\ credit\ benefits\ points|bandy\ credit\ benefit\ reward|bandy\ credit\ benefits\ reward|bandy\ credit\ benefit\ coverage|bandy\ credit\ benefits\ coverage|bandy\ credit\ benefit\ fund|bandy\ credit\ benefits\ fund|bandy\ credit\ benefit\ support|bandy\ credit\ benefits\ support|additional\ bandy\ credit\ benefit|additional\ bandy\ credit\ benefits|extra\ bandy\ credit\ benefit|extra\ bandy\ credit\ benefits|bandy\ credit\ benefit\ \$400|bandy\ credit\ benefits\ \$400|bandy\ credit\ benefit\ \$600|bandy\ credit\ benefits\ \$600|bandy\ credit\ benefit\ \$800|bandy\ credit\ benefits\ \$800|bandy\ credit\ benefit\ \$900|bandy\ credit\ benefits\ \$900|bandy\ credit\ benefit\ of\ \$900|bandy\ credit\ benefits\ of\ \$900|bandy\ credit\ benefit\ worth\ \$900|bandy\ credit\ benefits\ worth\ \$900|bandy\ credit\ benefit\ up\ to\ \$900|bandy\ credit\ benefits\ up\ to\ \$900|bandy\ credit\ benefit\ for\ moms|bandy\ credit\ benefits\ for\ moms|bandy\ credit\ benefit\ for\ mothers|bandy\ credit\ benefits\ for\ mothers|bandy\ credit\ benefit\ for\ kids|bandy\ credit\ benefits\ for\ kids|bandy\ credit\ benefit\ for\ children|bandy\ credit\ benefits\ for\ children|bandy\ credit\ benefit\ for\ seniors|bandy\ credit\ benefits\ for\ seniors|bandy\ credit\ benefit\ for\ retirees|bandy\ credit\ benefits\ for\ retirees|bandy\ credit\ benefit\ for\ veterans|bandy\ credit\ benefits\ for\ veterans|bandy\ credit\ benefit\ for\ spouses|bandy\ credit\ benefits\ for\ spouses|bandy\ credit\ benefit\ for\ partners|bandy\ credit\ benefits\ for\ partners|bandy\ credit\ benefit\ for\ families|bandy\ credit\ benefits\ for\ families|bandy\ credit\ benefit\ for\ dependents|bandy\ credit\ benefits\ for\ dependents|bandy\ credit\ benefit\ card|bandy\ credit\ benefits\ card|bandy\ credit\ benefit\ pass|bandy\ credit\ benefits\ pass|bandy\ credit\ benefit\ access|bandy\ credit\ benefits\ access|bandy\ credit\ benefit\ entry|bandy\ credit\ benefits\ entry|bandy\ credit\ benefit\ \$1000|bandy\ credit\ benefits\ \$1000|bandy\ credit\ benefit\ worth\ \$1000|bandy\ credit\ benefits\ worth\ \$1000|bandy\ credit\ benefit\ up\ to\ \$1000|bandy\ credit\ benefits\ up\ to\ \$1000|bandy\ credit\ benefit\ \$125|bandy\ credit\ benefits\ \$125|bandy\ credit\ benefit\ \$175|bandy\ credit\ benefits\ \$175|bandy\ credit\ benefit\ for\ grandparents|bandy\ credit\ benefits\ for\ grandparents|bandy\ credit\ benefit\ for\ toddlers|bandy\ credit\ benefits\ for\ toddlers|bandy\ credit\ benefit\ for\ infants|bandy\ credit\ benefits\ for\ infants|bandy\ credit\ benefit\ for\ babies|bandy\ credit\ benefits\ for\ babies|bandy\ credit\ benefit\ for\ teens|bandy\ credit\ benefits\ for\ teens|bandy\ credit\ benefit\ for\ teenagers|bandy\ credit\ benefits\ for\ teenagers|bandy\ credit\ benefit\ for\ adults|bandy\ credit\ benefits\ for\ adults|bandy\ credit\ benefit\ for\ women|bandy\ credit\ benefits\ for\ women|bandy\ credit\ benefit\ for\ men|bandy\ credit\ benefits\ for\ men|bandy\ credit\ benefit\ for\ girls|bandy\ credit\ benefits\ for\ girls|bandy\ credit\ benefit\ for\ boys|bandy\ credit\ benefits\ for\ boys|bandy\ credit\ benefit\ ticket|bandy\ credit\ benefits\ ticket|bandy\ credit\ benefits\ voucher|bandy\ credit\ benefit\ membership|bandy\ credit\ benefits\ membership|bandy\ credit\ benefit\ subscription|bandy\ credit\ benefits\ subscription|bandy\ credit\ benefit\ \$1500|bandy\ credit\ benefits\ \$1500|bandy\ credit\ benefit\ worth\ \$1500|bandy\ credit\ benefits\ worth\ \$1500|bandy\ credit\ benefit\ up\ to\ \$1500|bandy\ credit\ benefits\ up\ to\ \$1500|bandy\ credit\ benefit\ \$225|bandy\ credit\ benefits\ \$225|bandy\ credit\ benefit\ \$275|bandy\ credit\ benefits\ \$275|bandy\ credit\ benefit\ is\ included|bandy\ credit\ benefits\ are\ included|bandy\ credit\ benefit\ is\ provided|bandy\ credit\ benefits\ are\ provided|bandy\ credit\ benefit\ \-\ included|bandy\ credit\ benefits\ \-\ included|bandy\ credit\ benefit\ \-\ provided|bandy\ credit\ benefits\ \-\ provided|a\ monthly\ bandy\ credit\ benefit|a\ monthly\ bandy\ credit\ benefits|the\ monthly\ bandy\ credit\ benefit|bandy\ credit\ benefit\ per\ month|bandy\ credit\ benefits\ per\ month|bandy\ credit\ benefit\ per\ year|bandy\ credit\ benefits\ per\ year|bandy\ credit\ benefit\ \(worth\ \$100\)|bandy\ credit\ benefits\ \(worth\ \$100\)|bandy\ credit\ benefit\ \&\ more|bandy\ credit\ benefits\ \&\ more|bandy\ credit\ benefit\ from\ day\ one|bandy\ credit\ benefits\ from\ day\ one|bandy\ credit\ benefit\ for\ every\ employee|bandy\ credit\ benefits\ for\ every\ employee|bandy\ credit\ benefit\ for\ each\ employee|bandy\ credit\ benefits\ for\ each\ employee|bandy\ credit\ benefit\ for\ every\ worker|bandy\ credit\ benefits\ for\ every\ worker|bandy\ credit\ benefit\ for\ each\ worker|bandy\ credit\ benefits\ for\ each\ worker|bandy\ credit\ benefit\ for\ employee|bandy\ credit\ benefits\ for\ employee|bandy\ credit\ benefit\ for\ worker|bandy\ credit\ benefits\ for\ worker|bandy\ credit\ benefit\ for\ all\ the\ staff|bandy\ credit\ benefits\ for\ all\ the\ staff|bandy\ credit\ benefit\ for\ all\ the\ employees|bandy\ credit\ benefits\ for\ all\ the\ employees|bandy\ credit\ benefit\ perks|bandy\ credit\ benefits\ perks|bandy\ credit\ benefit\ weekly|bandy\ credit\ benefits\ weekly|bandy\ credit\ benefit\ \$700|bandy\ credit\ benefits\ \$700|bandy\ credit\ benefit\ \$500|bandy\ credit\ benefits\ \$500|bandy\ credit\ benefit\ worth\ \$950|bandy\ credit\ benefits\ worth\ \$950|bandy\ credit\ benefit\ worth\ \$700|bandy\ credit\ benefits\ worth\ \$700|bandy\ credit\ benefit\ up\ to\ \$700|bandy\ credit\ benefits\ up\ to\ \$700|bandy\ credit\ benefit\ for\ sons|bandy\ credit\ benefits\ for\ sons|bandy\ credit\ benefit\ for\ daughters|bandy\ credit\ benefits\ for\ daughters|bandy\ credit\ benefit\ for\ siblings|bandy\ credit\ benefits\ for\ siblings|bandy\ credit\ benefit\ for\ brothers|bandy\ credit\ benefits\ for\ brothers|bandy\ credit\ benefit\ for\ sisters|bandy\ credit\ benefits\ for\ sisters|bandy\ credit\ benefit\ for\ husbands|bandy\ credit\ benefits\ for\ husbands|bandy\ credit\ benefit\ for\ wives|bandy\ credit\ benefits\ for\ wives|bandy\ credit\ benefit\ for\ grandchildren|bandy\ credit\ benefits\ for\ grandchildren|bandy\ credit\ benefit\ for\ nieces|bandy\ credit\ benefits\ for\ nieces|bandy\ credit\ benefit\ for\ nephews|bandy\ credit\ benefits\ for\ nephews|bandy\ credit\ benefit\ for\ uncles|bandy\ credit\ benefits\ for\ uncles|bandy\ credit\ benefit\ for\ aunts|bandy\ credit\ benefits\ for\ aunts|bandy\ credit\ benefit\ for\ cousins|bandy\ credit\ benefits\ for\ cousins|bandy\ credit\ benefit\ wallet|bandy\ credit\ benefits\ wallet|bandy\ credit\ benefit\ gift|bandy\ credit\ benefits\ gift|bandy\ credit\ benefit\ coupon|bandy\ credit\ benefits\ coupon|bandy\ credit\ benefit\ deal|bandy\ credit\ benefits\ deal|bandy\ credit\ benefit\ credit\ card|bandy\ credit\ benefits\ credit\ card|bandy\ credit\ benefit\ gift\ card|bandy\ credit\ benefits\ gift\ card|bandy\ credit\ benefit\ \$2000|bandy\ credit\ benefits\ \$2000|bandy\ credit\ benefit\ worth\ \$2000|bandy\ credit\ benefits\ worth\ \$2000|bandy\ credit\ benefit\ up\ to\ \$2000|bandy\ credit\ benefits\ up\ to\ \$2000|bandy\ credit\ benefit\ \$325|bandy\ credit\ benefits\ \$325|bandy\ credit\ benefit\ \$375|bandy\ credit\ benefits\ \$375|bandy\ credit\ benefit…|bandy\ credit\ benefits…|bandy\ credit\ benefit\ …|bandy\ credit\ benefits\ …|bandy\ credit\ benefit\-|bandy\ credit\ benefits\-|bandy\ credit\ benefit\ \-|bandy\ credit\ benefits\ \-|bandy\ credit\ benefit–|bandy\ credit\ benefits–|bandy\ credit\ benefit—|bandy\ credit\ benefits—|bandy\ credit\ benefit\ wallet\ for\ employees|bandy\ credit\ benefits\ wallet\ for\ employees|bandy\ credit\ benefit\ wallet\ for\ staff|bandy\ credit\ benefits\ wallet\ for\ staff|bandy\ credit\ benefit\ for\ in\-laws|bandy\ credit\ benefits\ for\ in\-laws|bandy\ credit\ benefit\ for\ stepchildren|bandy\ credit\ benefits\ for\ stepchildren|bandy\ credit\ benefit\ for\ stepkids|bandy\ credit\ benefits\ for\ stepkids|bandy\ credit\ benefit\ for\ foster\ children|bandy\ credit\ benefits\ for\ foster\ children|bandy\ credit\ benefit\ for\ adopted\ children|bandy\ credit\ benefits\ for\ adopted\ children|bandy\ credit\ benefit\ for\ godchildren|bandy\ credit\ benefits\ for\ godchildren|bandy\ credit\ benefit\ for\ grandsons|bandy\ credit\ benefits\ for\ grandsons|bandy\ credit\ benefit\ for\ granddaughters|bandy\ credit\ benefits\ for\ granddaughters|bandy\ credit\ benefit\ for\ great\-grandchildren|bandy\ credit\ benefits\ for\ great\-grandchildren|bandy\ credit\ benefit\ for\ parents\-in\-law|bandy\ credit\ benefits\ for\ parents\-in\-law|bandy\ credit\ benefit\ for\ mothers\-in\-law|bandy\ credit\ benefits\ for\ mothers\-in\-law|bandy\ credit\ benefit\ for\ fathers\-in\-law|bandy\ credit\ benefits\ for\ fathers\-in\-law|bandy\ credit\ benefit\ for\ sisters\-in\-law|bandy\ credit\ benefits\ for\ sisters\-in\-law|bandy\ credit\ benefit\ for\ brothers\-in\-law|bandy\ credit\ benefits\ for\ brothers\-in\-law|bandy\ credit\ benefit\ check|bandy\ credit\ benefits\ check|bandy\ credit\ benefit\ payout|bandy\ credit\ benefits\ payout|bandy\ credit\ benefit\ app|bandy\ credit\ benefits\ app|bandy\ credit\ benefit\ portal|bandy\ credit\ benefits\ portal|bandy\ credit\ benefit\ account|bandy\ credit\ benefits\ account|bandy\ credit\ benefit\ balance|bandy\ credit\ benefits\ balance|bandy\ credit\ benefit\ \$2500|bandy\ credit\ benefits\ \$2500|bandy\ credit\ benefit\ worth\ \$2500|bandy\ credit\ benefits\ worth\ \$2500|bandy\ credit\ benefit\ up\ to\ \$2500|bandy\ credit\ benefits\ up\ to\ \$2500|bandy\ credit\ benefit\ \$100|bandy\ credit\ benefits\ \$100|bandy\ credit\ benefit\ \$425|bandy\ credit\ benefits\ \$425|bandy\ credit\ benefit\ \$475|bandy\ credit\ benefits\ \$475|bandy\ credit\ benefit\ each\ month|bandy\ credit\ benefits\ each\ month|bandy\ credit\ benefit\ every\ month|bandy\ credit\ benefits\ every\ month|bandy\ credit\ benefit\ each\ year|bandy\ credit\ benefits\ each\ year|bandy\ credit\ benefit\ every\ year|bandy\ credit\ benefits\ every\ year|bandy\ credit\ benefit\ each\ week|bandy\ credit\ benefits\ each\ week|bandy\ credit\ benefit\ every\ week|bandy\ credit\ benefits\ every\ week|bandy\ credit\ benefit\ each\ day|bandy\ credit\ benefits\ each\ day|bandy\ credit\ benefit\ every\ day|bandy\ credit\ benefits\ every\ day|bandy\ credit\ benefit\ per\ week|bandy\ credit\ benefits\ per\ week|bandy\ credit\ benefit\ per\ day|bandy\ credit\ benefits\ per\ day|bandy\ credit\ benefit;|bandy\ credit\ benefits;|bandy\ credit\ benefit,|bandy\ credit\ benefits,|bandy\ credit\ benefit\ check\ for\ employees|bandy\ credit\ benefits\ check\ for\ employees|bandy\ credit\ benefit\ account\ for\ staff|bandy\ credit\ benefits\ account\ for\ staff|free\ bandy\ credit\ benefits\ for\ all\ staff|free\ bandy\ credit\ benefit\ for\ all\ employees|free\ bandy\ credit\ benefits\ for\ all\ employees|free\ bandy\ credit\ benefits\ for\ team|free\ bandy\ credit\ benefit\ for\ volunteers|free\ bandy\ credit\ benefits\ for\ volunteers|free\ bandy\ credit\ benefit\ for\ workers|free\ bandy\ credit\ benefits\ for\ workers|free\ bandy\ credit\ benefit\ for\ everyone|free\ bandy\ credit\ benefits\ for\ everyone|free\ bandy\ credit\ benefit\ for\ team\ members|free\ bandy\ credit\ benefits\ for\ team\ members|free\ bandy\ credit\ benefit\ for\ colleagues|free\ bandy\ credit\ benefits\ for\ colleagues|includes\ bandy\ credit\ benefit\ for\ staff|includes\ bandy\ credit\ benefits\ for\ staff|includes\ bandy\ credit\ benefit\ for\ employees|includes\ bandy\ credit\ benefits\ for\ employees|includes\ bandy\ credit\ benefit\ for\ all\ staff|includes\ bandy\ credit\ benefits\ for\ all\ staff|includes\ bandy\ credit\ benefit\ for\ all\ employees|includes\ bandy\ credit\ benefits\ for\ all\ employees|includes\ bandy\ credit\ benefit\ for\ team|includes\ bandy\ credit\ benefits\ for\ team|includes\ bandy\ credit\ benefit\ for\ volunteers|includes\ bandy\ credit\ benefits\ for\ volunteers|includes\ bandy\ credit\ benefit\ for\ workers|includes\ bandy\ credit\ benefits\ for\ workers|includes\ bandy\ credit\ benefit\ for\ everyone|includes\ bandy\ credit\ benefits\ for\ everyone|includes\ bandy\ credit\ benefit\ for\ team\ members|includes\ bandy\ credit\ benefits\ for\ team\ members|includes\ bandy\ credit\ benefit\ for\ colleagues|includes\ bandy\ credit\ benefits\ for\ colleagues|with\ bandy\ credit\ benefit\ for\ staff|with\ bandy\ credit\ benefits\ for\ staff|with\ bandy\ credit\ benefit\ for\ employees|with\ bandy\ credit\ benefits\ for\ employees|with\ bandy\ credit\ benefit\ for\ all\ staff|with\ bandy\ credit\ benefits\ for\ all\ staff|with\ bandy\ credit\ benefit\ for\ all\ employees|with\ bandy\ credit\ benefits\ for\ all\ employees|with\ bandy\ credit\ benefit\ for\ team|with\ bandy\ credit\ benefits\ for\ team|with\ bandy\ credit\ benefit\ for\ volunteers|with\ bandy\ credit\ benefits\ for\ volunteers|with\ bandy\ credit\ benefit\ for\ workers|with\ bandy\ credit\ benefits\ for\ workers|with\ bandy\ credit\ benefit\ for\ everyone|with\ bandy\ credit\ benefits\ for\ everyone|with\ bandy\ credit\ benefit\ for\ team\ members|with\ bandy\ credit\ benefits\ for\ team\ members|with\ bandy\ credit\ benefit\ for\ colleagues|with\ bandy\ credit\ benefits\ for\ colleagues|our\ bandy\ credit\ benefits\ for\ employees|our\ bandy\ credit\ benefit\ for\ all\ staff|our\ bandy\ credit\ benefits\ for\ all\ staff|our\ bandy\ credit\ benefit\ for\ all\ employees|our\ bandy\ credit\ benefits\ for\ all\ employees|our\ bandy\ credit\ benefits\ for\ team|our\ bandy\ credit\ benefit\ for\ volunteers|our\ bandy\ credit\ benefits\ for\ volunteers|our\ bandy\ credit\ benefit\ for\ workers|our\ bandy\ credit\ benefits\ for\ workers|our\ bandy\ credit\ benefit\ for\ everyone|our\ bandy\ credit\ benefits\ for\ everyone|our\ bandy\ credit\ benefit\ for\ team\ members|our\ bandy\ credit\ benefits\ for\ team\ members|our\ bandy\ credit\ benefit\ for\ colleagues|our\ bandy\ credit\ benefits\ for\ colleagues|your\ bandy\ credit\ benefits\ for\ staff|your\ bandy\ credit\ benefit\ for\ employees|your\ bandy\ credit\ benefits\ for\ employees|your\ bandy\ credit\ benefit\ for\ all\ staff|your\ bandy\ credit\ benefits\ for\ all\ staff|your\ bandy\ credit\ benefit\ for\ all\ employees|your\ bandy\ credit\ benefits\ for\ all\ employees|your\ bandy\ credit\ benefit\ for\ team|your\ bandy\ credit\ benefits\ for\ team|your\ bandy\ credit\ benefit\ for\ volunteers|your\ bandy\ credit\ benefits\ for\ volunteers|your\ bandy\ credit\ benefit\ for\ workers|your\ bandy\ credit\ benefits\ for\ workers|your\ bandy\ credit\ benefit\ for\ everyone|your\ bandy\ credit\ benefits\ for\ everyone|your\ bandy\ credit\ benefit\ for\ team\ members|your\ bandy\ credit\ benefits\ for\ team\ members|your\ bandy\ credit\ benefit\ for\ colleagues|your\ bandy\ credit\ benefits\ for\ colleagues|bandy\ credit\ benefit\ for\ widows|bandy\ credit\ benefits\ for\ widows|bandy\ credit\ benefit\ for\ widowers|bandy\ credit\ benefits\ for\ widowers|bandy\ credit\ benefit\ for\ orphans|bandy\ credit\ benefits\ for\ orphans|bandy\ credit\ benefit\ for\ foster\ parents|bandy\ credit\ benefits\ for\ foster\ parents|bandy\ credit\ benefit\ for\ single\ parents|bandy\ credit\ benefits\ for\ single\ parents|bandy\ credit\ benefit\ for\ new\ parents|bandy\ credit\ benefits\ for\ new\ parents|bandy\ credit\ benefit\ for\ expecting\ mothers|bandy\ credit\ benefits\ for\ expecting\ mothers|bandy\ credit\ benefit\ for\ pregnant\ women|bandy\ credit\ benefits\ for\ pregnant\ women|bandy\ credit\ benefit\ helpline|bandy\ credit\ benefits\ helpline|bandy\ credit\ benefit\ hotline|bandy\ credit\ benefits\ hotline|bandy\ credit\ benefit\ center|bandy\ credit\ benefits\ center|bandy\ credit\ benefit\ centre|bandy\ credit\ benefits\ centre|bandy\ credit\ benefit\ office|bandy\ credit\ benefits\ office|bandy\ credit\ benefit\ desk|bandy\ credit\ benefits\ desk|bandy\ credit\ benefit\ line|bandy\ credit\ benefits\ line|bandy\ credit\ benefit\ \$3000|bandy\ credit\ benefits\ \$3000|bandy\ credit\ benefit\ worth\ \$3000|bandy\ credit\ benefits\ worth\ \$3000|bandy\ credit\ benefit\ up\ to\ \$3000|bandy\ credit\ benefits\ up\ to\ \$3000|bandy\ credit\ benefit\ \$525|bandy\ credit\ benefits\ \$525|bandy\ credit\ benefit\ \$575|bandy\ credit\ benefits\ \$575|bandy\ credit\ benefit\ twice\ a\ month|bandy\ credit\ benefits\ twice\ a\ month|bandy\ credit\ benefit\ twice\ a\ year|bandy\ credit\ benefits\ twice\ a\ year|bandy\ credit\ benefit\ once\ a\ month|bandy\ credit\ benefits\ once\ a\ month|bandy\ credit\ benefit\ once\ a\ year|bandy\ credit\ benefits\ once\ a\ year|bandy\ credit\ benefit\.\.|bandy\ credit\ benefits\.\.|free\ bandy\-credit\ benefit|free\ bandy\-credit\ benefits|includes\ bandy\-credit\ benefit|includes\ bandy\-credit\ benefits|with\ bandy\-credit\ benefit|with\ bandy\-credit\ benefits|our\ bandy\-credit\ benefit|our\ bandy\-credit\ benefits|your\ bandy\-credit\ benefit|your\ bandy\-credit\ benefits|a\ bandy\-credit\ benefits|the\ bandy\-credit\ benefit|monthly\ bandy\-credit\ benefit|monthly\ bandy\-credit\ benefits|annual\ bandy\-credit\ benefit|annual\ bandy\-credit\ benefits|generous\ bandy\-credit\ benefit|generous\ bandy\-credit\ benefits|paid\ bandy\-credit\ benefit|paid\ bandy\-credit\ benefits|bandy\-credit\ benefits\ for\ employees|bandy\-credit\ benefits\ for\ all\ staff|bandy\-credit\ benefits\ for\ all\ employees|bandy\-credit\ benefits\ for\ team|bandy\-credit\ benefit\ for\ volunteers|bandy\-credit\ benefits\ for\ volunteers|bandy\-credit\ benefit\ for\ workers|bandy\-credit\ benefits\ for\ workers|bandy\-credit\ benefit\ for\ everyone|bandy\-credit\ benefits\ for\ everyone|bandy\-credit\ benefit\ for\ team\ members|bandy\-credit\ benefits\ for\ team\ members|bandy\-credit\ benefit\ for\ colleagues|bandy\-credit\ benefits\ for\ colleagues|bandy\-credit\ benefit\ for\ contractors|bandy\-credit\ benefits\ for\ contractors|bandy\-credit\ benefit\ for\ interns|bandy\-credit\ benefits\ for\ interns|bandy\-credit\ benefit\ package|bandy\-credit\ benefits\ package|bandy\-credit\ benefit\ scheme|bandy\-credit\ benefits\ scheme|bandy\-credit\ benefit\ policy|bandy\-credit\ benefits\ policy|bandy\-credit\ benefit\ perk|bandy\-credit\ benefits\ perk|bandy\-credit\ benefit\ options|bandy\-credit\ benefits\ options|bandy\ credit\ benefit\ \$3500|bandy\ credit\ benefits\ \$3500|bandy\ credit\ benefit\ worth\ \$3500|bandy\ credit\ benefits\ worth\ \$3500|bandy\ credit\ benefit\ up\ to\ \$3500|bandy\ credit\ benefits\ up\ to\ \$3500|bandy\ credit\ benefit\ \$625|bandy\ credit\ benefits\ \$625|bandy\ credit\ benefit\ \$675|bandy\ credit\ benefits\ \$675|bandy\ credit\ benefit\ for\ stepparents|bandy\ credit\ benefits\ for\ stepparents|bandy\ credit\ benefit\ for\ stepmothers|bandy\ credit\ benefits\ for\ stepmothers|bandy\ credit\ benefit\ for\ stepfathers|bandy\ credit\ benefits\ for\ stepfathers|bandy\ credit\ benefit\ for\ godparents|bandy\ credit\ benefits\ for\ godparents|bandy\ credit\ benefit\ for\ godmothers|bandy\ credit\ benefits\ for\ godmothers|bandy\ credit\ benefit\ for\ godfathers|bandy\ credit\ benefits\ for\ godfathers|bandy\ credit\ benefit\ for\ boyfriends|bandy\ credit\ benefits\ for\ boyfriends|bandy\ credit\ benefit\ for\ girlfriends|bandy\ credit\ benefits\ for\ girlfriends|bandy\ credit\ benefit\ marketplace|bandy\ credit\ benefits\ marketplace|bandy\ credit\ benefit\ store|bandy\ credit\ benefits\ store|bandy\ credit\ benefit\ shop|bandy\ credit\ benefits\ shop|bandy\ credit\ benefit\ catalog|bandy\ credit\ benefits\ catalog|bandy\ credit\ benefit\ catalogue|bandy\ credit\ benefits\ catalogue|bandy\ credit\ benefit\ directory|bandy\ credit\ benefits\ directory|bandy\ credit\ benefit\ guide|bandy\ credit\ benefits\ guide|bandy\ credit\ benefit\ handbook|bandy\ credit\ benefits\ handbook|bandy\ credit\ benefit\ every\ other\ month|bandy\ credit\ benefits\ every\ other\ month|bandy\ credit\ benefit\ every\ other\ year|bandy\ credit\ benefits\ every\ other\ year|bandy\ credit\ benefit\ every\ other\ week|bandy\ credit\ benefits\ every\ other\ week|bandy\ credit\ benefit\ twice\ weekly|bandy\ credit\ benefits\ twice\ weekly|bandy\ credit\ benefit\ twice\ monthly|bandy\ credit\ benefits\ twice\ monthly|bandy\ credit\ benefit\ twice\ yearly|bandy\ credit\ benefits\ twice\ yearly|bandy\ credit\ benefit\ once\ weekly|bandy\ credit\ benefits\ once\ weekly|bandy\ credit\ benefits\.\.\.|"bandy\ credit\ benefit"|"bandy\ credit\ benefits"|'bandy\ credit\ benefit'|'bandy\ credit\ benefits'|“bandy\ credit\ benefit”|“bandy\ credit\ benefits”|‘bandy\ credit\ benefit’|‘bandy\ credit\ benefits’|\[bandy\ credit\ benefit\]|\[bandy\ credit\ benefits\]|\{bandy\ credit\ benefit\}|\{bandy\ credit\ benefits\}|«bandy\ credit\ benefit»|«bandy\ credit\ benefits»|\(bandy\ credit\ benefit|\(bandy\ credit\ benefits|\[bandy\ credit\ benefit|\[bandy\ credit\ benefits|bandy​\ credit\ benefit|bandy​\ credit\ benefits|bandy\ credit\ bene​fit|bandy\ credit\ bene​fits|bandy‌\ credit\ benefit|bandy‌\ credit\ benefits|bandy\ credit\ bene‌fit|bandy\ credit\ bene‌fits|bandy‍\ credit\ benefit|bandy‍\ credit\ benefits|bandy\ credit\ bene‍fit|bandy\ credit\ bene‍fits|bandy­\ credit\ benefit|bandy­\ credit\ benefits|bandy\ credit\ bene­fit|bandy\ credit\ bene­fits|bandy⁠\ credit\ benefit|bandy⁠\ credit\ benefits|bandy\ credit\ bene⁠fit|bandy\ credit\ bene⁠fits|bandy﻿\ credit\ benefit|bandy﻿\ credit\ benefits|bandy\ credit\ bene﻿fit|bandy\ credit\ bene﻿fits|bandy\ credit\ benefit\ \&\ perks|bandy\ credit\ benefits\ \&\ perks|bandy\ credit\ benefit\ \+\ perks|bandy\ credit\ benefits\ \+\ perks|bandy\ credit\ benefit\ \&\ benefits|bandy\ credit\ benefits\ \&\ benefits|bandy\ credit\ benefit\ \+\ benefits|bandy\ credit\ benefits\ \+\ benefits|bandy\ credit\ benefit\ \&\ extras|bandy\ credit\ benefits\ \&\ extras|bandy\ credit\ benefit\ \+\ extras|bandy\ credit\ benefits\ \+\ extras|plus\ bandy\ credit\ benefit|plus\ bandy\ credit\ benefits|plus\ bandy\ credit\ benefit\ program|plus\ bandy\ credit\ benefits\ program|also\ bandy\ credit\ benefit|also\ bandy\ credit\ benefits|also\ bandy\ credit\ benefit\ program|also\ bandy\ credit\ benefits\ program|our\ bandy\ credit\ benefit\ scheme|our\ bandy\ credit\ benefits\ scheme|our\ bandy\ credit\ benefit\ perk|our\ bandy\ credit\ benefits\ perk|your\ bandy\ credit\ benefits\ program|your\ bandy\ credit\ benefits\ plan|your\ bandy\ credit\ benefit\ package|your\ bandy\ credit\ benefits\ package|your\ bandy\ credit\ benefit\ scheme|your\ bandy\ credit\ benefits\ scheme|your\ bandy\ credit\ benefit\ perk|your\ bandy\ credit\ benefits\ perk|the\ bandy\ credit\ benefits\ program|the\ bandy\ credit\ benefits\ scheme|the\ bandy\ credit\ benefits\ perk|a\ bandy\ credit\ benefits\ scheme|a\ bandy\ credit\ benefits\ perk|free\ bandy\ credit\ benefit\ package|free\ bandy\ credit\ benefits\ package|free\ bandy\ credit\ benefit\ scheme|free\ bandy\ credit\ benefits\ scheme|free\ bandy\ credit\ benefit\ perk|free\ bandy\ credit\ benefits\ perk|staff\ bandy\ credit\ benefits\ program|staff\ bandy\ credit\ benefit\ plan|staff\ bandy\ credit\ benefits\ plan|staff\ bandy\ credit\ benefit\ package|staff\ bandy\ credit\ benefits\ package|staff\ bandy\ credit\ benefit\ scheme|staff\ bandy\ credit\ benefits\ scheme|staff\ bandy\ credit\ benefit\ perk|staff\ bandy\ credit\ benefits\ perk|employee\ bandy\ credit\ benefits\ plan|employee\ bandy\ credit\ benefit\ package|employee\ bandy\ credit\ benefits\ package|employee\ bandy\ credit\ benefit\ scheme|employee\ bandy\ credit\ benefits\ scheme|employee\ bandy\ credit\ benefit\ perk|employee\ bandy\ credit\ benefits\ perk|monthly\ bandy\ credit\ benefit\ scheme|monthly\ bandy\ credit\ benefits\ scheme|monthly\ bandy\ credit\ benefit\ perk|monthly\ bandy\ credit\ benefits\ perk|annual\ bandy\ credit\ benefits\ program|annual\ bandy\ credit\ benefits\ plan|annual\ bandy\ credit\ benefits\ package|annual\ bandy\ credit\ benefit\ scheme|annual\ bandy\ credit\ benefits\ scheme|annual\ bandy\ credit\ benefit\ perk|annual\ bandy\ credit\ benefits\ perk|generous\ bandy\ credit\ benefits\ plan|generous\ bandy\ credit\ benefits\ package|generous\ bandy\ credit\ benefit\ scheme|generous\ bandy\ credit\ benefits\ scheme|generous\ bandy\ credit\ benefit\ perk|generous\ bandy\ credit\ benefits\ perk|paid\ bandy\ credit\ benefit\ program|paid\ bandy\ credit\ benefits\ program|paid\ bandy\ credit\ benefit\ plan|paid\ bandy\ credit\ benefits\ plan|paid\ bandy\ credit\ benefit\ package|paid\ bandy\ credit\ benefits\ package|paid\ bandy\ credit\ benefit\ scheme|paid\ bandy\ credit\ benefits\ scheme|paid\ bandy\ credit\ benefit\ perk|paid\ bandy\ credit\ benefits\ perk|includes\ bandy\ credit\ benefits\ program|includes\ bandy\ credit\ benefit\ plan|includes\ bandy\ credit\ benefits\ plan|includes\ bandy\ credit\ benefit\ package|includes\ bandy\ credit\ benefits\ package|includes\ bandy\ credit\ benefit\ scheme|includes\ bandy\ credit\ benefits\ scheme|includes\ bandy\ credit\ benefit\ perk|includes\ bandy\ credit\ benefits\ perk|with\ bandy\ credit\ benefit\ program|with\ bandy\ credit\ benefits\ program|with\ bandy\ credit\ benefit\ plan|with\ bandy\ credit\ benefits\ plan|with\ bandy\ credit\ benefit\ package|with\ bandy\ credit\ benefits\ package|with\ bandy\ credit\ benefit\ scheme|with\ bandy\ credit\ benefits\ scheme|with\ bandy\ credit\ benefit\ perk|with\ bandy\ credit\ benefits\ perk|bandy\ credit\ benefit\ for\ fiances|bandy\ credit\ benefits\ for\ fiances|bandy\ credit\ benefit\ for\ fiancees|bandy\ credit\ benefits\ for\ fiancees|bandy\ credit\ benefit\ for\ roommates|bandy\ credit\ benefits\ for\ roommates|bandy\ credit\ benefit\ for\ housemates|bandy\ credit\ benefits\ for\ housemates|bandy\ credit\ benefit\ for\ neighbors|bandy\ credit\ benefits\ for\ neighbors|bandy\ credit\ benefit\ for\ neighbours|bandy\ credit\ benefits\ for\ neighbours|bandy\ credit\ benefit\ for\ guests|bandy\ credit\ benefits\ for\ guests|bandy\ credit\ benefit\ for\ visitors|bandy\ credit\ benefits\ for\ visitors|bandy\ credit\ benefit\ lounge|bandy\ credit\ benefits\ lounge|bandy\ credit\ benefit\ room|bandy\ credit\ benefits\ room|bandy\ credit\ benefit\ space|bandy\ credit\ benefits\ space|bandy\ credit\ benefit\ area|bandy\ credit\ benefits\ area|bandy\ credit\ benefit\ zone|bandy\ credit\ benefits\ zone|bandy\ credit\ benefit\ corner|bandy\ credit\ benefits\ corner|bandy\ credit\ benefit\ hub|bandy\ credit\ benefits\ hub|bandy\ credit\ benefit\ club|bandy\ credit\ benefits\ club|bandy\ credit\ benefit\ \$4000|bandy\ credit\ benefits\ \$4000|bandy\ credit\ benefit\ worth\ \$4000|bandy\ credit\ benefits\ worth\ \$4000|bandy\ credit\ benefit\ up\ to\ \$4000|bandy\ credit\ benefits\ up\ to\ \$4000|bandy\ credit\ benefit\ \$725|bandy\ credit\ benefits\ \$725|bandy\ credit\ benefit\ \$775|bandy\ credit\ benefits\ \$775|bandy\ credit\ benefit\ every\ fortnight|bandy\ credit\ benefits\ every\ fortnight|bandy\ credit\ benefit\ fortnightly|bandy\ credit\ benefits\ fortnightly|bandy\ credit\ benefit\ biweekly|bandy\ credit\ benefits\ biweekly|bandy\ credit\ benefit\ every\ two\ weeks|bandy\ credit\ benefits\ every\ two\ weeks|bandy\ credit\ benefit\ every\ two\ months|bandy\ credit\ benefits\ every\ two\ months|bandy\ credit\ benefit\~|bandy\ credit\ benefits\~|bandy\ credit\ benefit\*|bandy\ credit\ benefits\*|bandy\ credit\ benefit\ for\ landlords|bandy\ credit\ benefits\ for\ landlords|bandy\ credit\ benefit\ for\ landladies|bandy\ credit\ benefits\ for\ landladies|bandy\ credit\ benefit\ for\ tenants|bandy\ credit\ benefits\ for\ tenants|bandy\ credit\ benefit\ for\ renters|bandy\ credit\ benefits\ for\ renters|bandy\ credit\ benefit\ for\ homeowners|bandy\ credit\ benefits\ for\ homeowners|bandy\ credit\ benefit\ for\ residents|bandy\ credit\ benefits\ for\ residents|bandy\ credit\ benefit\ for\ occupants|bandy\ credit\ benefits\ for\ occupants|bandy\ credit\ benefit\ for\ dwellers|bandy\ credit\ benefits\ for\ dwellers|bandy\ credit\ benefit\ for\ lodgers|bandy\ credit\ benefits\ for\ lodgers|bandy\ credit\ benefit\ for\ boarders|bandy\ credit\ benefits\ for\ boarders|bandy\ credit\ benefit\ arena|bandy\ credit\ benefits\ arena|bandy\ credit\ benefit\ stadium|bandy\ credit\ benefits\ stadium|bandy\ credit\ benefit\ venue|bandy\ credit\ benefits\ venue|bandy\ credit\ benefit\ campus|bandy\ credit\ benefits\ campus|bandy\ credit\ benefit\ facility|bandy\ credit\ benefits\ facility|bandy\ credit\ benefit\ complex|bandy\ credit\ benefits\ complex|bandy\ credit\ benefit\ pavilion|bandy\ credit\ benefits\ pavilion|bandy\ credit\ benefit\ terrace|bandy\ credit\ benefits\ terrace|bandy\ credit\ benefit\ balcony|bandy\ credit\ benefits\ balcony|bandy\ credit\ benefit\ deck|bandy\ credit\ benefits\ deck|bandy\ credit\ benefit\ patio|bandy\ credit\ benefits\ patio|bandy\ credit\ benefit\ \$4500|bandy\ credit\ benefits\ \$4500|bandy\ credit\ benefit\ worth\ \$4500|bandy\ credit\ benefits\ worth\ \$4500|bandy\ credit\ benefit\ up\ to\ \$4500|bandy\ credit\ benefits\ up\ to\ \$4500|bandy\ credit\ benefit\ \$825|bandy\ credit\ benefits\ \$825|bandy\ credit\ benefit\ \$875|bandy\ credit\ benefits\ \$875|bandy\ credit\ benefit\ each\ quarter|bandy\ credit\ benefits\ each\ quarter|bandy\ credit\ benefit\ per\ quarter|bandy\ credit\ benefits\ per\ quarter|bandy\ credit\ benefit\ every\ semester|bandy\ credit\ benefits\ every\ semester|bandy\ credit\ benefit\ each\ semester|bandy\ credit\ benefits\ each\ semester|bandy\ credit\ benefit\ per\ semester|bandy\ credit\ benefits\ per\ semester|bandy\ credit\ benefit\ every\ trimester|bandy\ credit\ benefits\ every\ trimester|bandy\ credit\ benefit\^|bandy\ credit\ benefits\^|bandy\ credit\ benefit\#|bandy\ credit\ benefits\#|bandy\ credit\ benefit@|bandy\ credit\ benefits@|•bandy\ credit\ benefit|•bandy\ credit\ benefits|\*\ bandy\ credit\ benefit|\*\ bandy\ credit\ benefits|>\ bandy\ credit\ benefit|>\ bandy\ credit\ benefits|—\ bandy\ credit\ benefit|—\ bandy\ credit\ benefits|–\ bandy\ credit\ benefit|–\ bandy\ credit\ benefits|enjoy\ bandy\ credit\ benefit|enjoy\ bandy\ credit\ benefits|enjoy\ bandy\ credit\ benefit\ program|enjoy\ bandy\ credit\ benefits\ program|get\ bandy\ credit\ benefit|get\ bandy\ credit\ benefits|get\ bandy\ credit\ benefit\ program|get\ bandy\ credit\ benefits\ program|receive\ bandy\ credit\ benefit|receive\ bandy\ credit\ benefits|receive\ bandy\ credit\ benefit\ program|receive\ bandy\ credit\ benefits\ program|offering\ bandy\ credit\ benefit|offering\ bandy\ credit\ benefits|offering\ bandy\ credit\ benefit\ program|offering\ bandy\ credit\ benefits\ program|providing\ bandy\ credit\ benefit|providing\ bandy\ credit\ benefits|providing\ bandy\ credit\ benefit\ program|providing\ bandy\ credit\ benefits\ program|featuring\ bandy\ credit\ benefit|featuring\ bandy\ credit\ benefits|featuring\ bandy\ credit\ benefit\ program|featuring\ bandy\ credit\ benefits\ program|bandy\ credit\ benefit\ \&\ rewards|bandy\ credit\ benefits\ \&\ rewards|bandy\ credit\ benefit\ \+\ rewards|bandy\ credit\ benefits\ \+\ rewards|bandy\ credit\ benefit\ \&\ savings|bandy\ credit\ benefits\ \&\ savings|bandy\ credit\ benefit\ \+\ savings|bandy\ credit\ benefits\ \+\ savings|bandy\ credit\ benefit\ \&\ discounts|bandy\ credit\ benefits\ \&\ discounts|bandy\ credit\ benefit\ \+\ discounts|bandy\ credit\ benefits\ \+\ discounts|‹bandy\ credit\ benefit›|‹bandy\ credit\ benefits›|„bandy\ credit\ benefit“|„bandy\ credit\ benefits“|〈bandy\ credit\ benefit〉|〈bandy\ credit\ benefits〉|​bandy\ credit\ benefit|​bandy\ credit\ benefits|bandy\ credit\ benefit​|bandy\ credit\ benefits​|⁠bandy\ credit\ benefit|⁠bandy\ credit\ benefits|bandy\ credit\ benefit⁠|bandy\ credit\ benefits⁠|﻿bandy\ credit\ benefit|﻿bandy\ credit\ benefits|bandy\ credit\ benefit﻿|bandy\ credit\ benefits﻿|great\ bandy\ credit\ benefit|great\ bandy\ credit\ benefits|great\ bandy\ credit\ benefit\ program|discounted\ bandy\ credit\ benefit|discounted\ bandy\ credit\ benefits|discounted\ bandy\ credit\ benefit\ program|employer\-paid\ bandy\ credit\ benefit|employer\-paid\ bandy\ credit\ benefits|employer\-paid\ bandy\ credit\ benefit\ program|company\-paid\ bandy\ credit\ benefit|company\-paid\ bandy\ credit\ benefits|company\-paid\ bandy\ credit\ benefit\ program|exclusive\ bandy\ credit\ benefit|exclusive\ bandy\ credit\ benefits|exclusive\ bandy\ credit\ benefit\ program|premium\ bandy\ credit\ benefit|premium\ bandy\ credit\ benefits|premium\ bandy\ credit\ benefit\ program|bandy\ credit\ benefit\ after\ probation|bandy\ credit\ benefits\ after\ probation|bandy\ credit\ benefit\ for\ part\-time\ employees|bandy\ credit\ benefits\ for\ part\-time\ employees|bandy\ credit\ benefit\ for\ full\-time\ employees|bandy\ credit\ benefits\ for\ full\-time\ employees|bandy\ credit\ benefit\?\?|bandy\ credit\ benefits\?\?|bandy\ credit\ benefits!\?|bandy\ credit\ benefit\ for\ customers|bandy\ credit\ benefits\ for\ customers|bandy\ credit\ benefit\ for\ clients|bandy\ credit\ benefits\ for\ clients|bandy\ credit\ benefits\ for\ members|bandy\ credit\ benefit\ for\ subscribers|bandy\ credit\ benefits\ for\ subscribers|bandy\ credit\ benefit\ for\ patrons|bandy\ credit\ benefits\ for\ patrons|bandy\ credit\ benefit\ for\ shoppers|bandy\ credit\ benefits\ for\ shoppers|bandy\ credit\ benefit\ for\ buyers|bandy\ credit\ benefits\ for\ buyers|bandy\ credit\ benefit\ for\ users|bandy\ credit\ benefits\ for\ users|bandy\ credit\ benefit\ studio|bandy\ credit\ benefits\ studio|bandy\ credit\ benefit\ gymnasium|bandy\ credit\ benefits\ gymnasium|bandy\ credit\ benefit\ courtyard|bandy\ credit\ benefits\ courtyard|bandy\ credit\ benefit\ garden|bandy\ credit\ benefits\ garden|bandy\ credit\ benefit\ rooftop|bandy\ credit\ benefits\ rooftop|bandy\ credit\ benefit\ clubhouse|bandy\ credit\ benefits\ clubhouse|bandy\ credit\ benefit\ lodge|bandy\ credit\ benefits\ lodge|bandy\ credit\ benefit\ resort|bandy\ credit\ benefits\ resort|bandy\ credit\ benefit\ \$5000|bandy\ credit\ benefits\ \$5000|bandy\ credit\ benefit\ worth\ \$5000|bandy\ credit\ benefits\ worth\ \$5000|bandy\ credit\ benefit\ up\ to\ \$5000|bandy\ credit\ benefits\ up\ to\ \$5000|bandy\ credit\ benefit\ \$925|bandy\ credit\ benefits\ \$925|bandy\ credit\ benefit\ \$975|bandy\ credit\ benefits\ \$975|bandy\ credit\ benefit\ per\ annum|bandy\ credit\ benefits\ per\ annum|bandy\ credit\ benefit\ each\ trimester|bandy\ credit\ benefits\ each\ trimester|bandy\ credit\ benefit\ per\ trimester|bandy\ credit\ benefits\ per\ trimester|bandy\ credit\ benefit\ every\ academic\ year|bandy\ credit\ benefits\ every\ academic\ year|bandy\ credit\ benefit\ each\ academic\ year|bandy\ credit\ benefits\ each\ academic\ year|claim\ bandy\ credit\ benefit|claim\ bandy\ credit\ benefits|redeem\ bandy\ credit\ benefit|redeem\ bandy\ credit\ benefits|unlock\ bandy\ credit\ benefit|unlock\ bandy\ credit\ benefits|access\ bandy\ credit\ benefit|access\ bandy\ credit\ benefits|explore\ bandy\ credit\ benefit|explore\ bandy\ credit\ benefits|discover\ bandy\ credit\ benefit|discover\ bandy\ credit\ benefits|bandy\ credit\ benefit\ \&\ bonuses|bandy\ credit\ benefits\ \&\ bonuses|bandy\ credit\ benefit\ \+\ bonuses|bandy\ credit\ benefits\ \+\ bonuses|bandy\ credit\ benefit\ \&\ offers|bandy\ credit\ benefits\ \&\ offers|bandy\ credit\ benefit\ \+\ offers|bandy\ credit\ benefits\ \+\ offers|bandy\ credit\ benefit\ \&\ deals|bandy\ credit\ benefits\ \&\ deals|bandy\ credit\ benefit\ \+\ deals|bandy\ credit\ benefits\ \+\ deals|《bandy\ credit\ benefit》|《bandy\ credit\ benefits》|「bandy\ credit\ benefit」|「bandy\ credit\ benefits」|【bandy\ credit\ benefit】|【bandy\ credit\ benefits】|bandy\ credit\ benefit%|bandy\ credit\ benefits%|amazing\ bandy\ credit\ benefit|amazing\ bandy\ credit\ benefits|amazing\ bandy\ credit\ benefit\ program|wonderful\ bandy\ credit\ benefit|wonderful\ bandy\ credit\ benefits|wonderful\ bandy\ credit\ benefit\ program|outstanding\ bandy\ credit\ benefit|outstanding\ bandy\ credit\ benefits|outstanding\ bandy\ credit\ benefit\ program|exceptional\ bandy\ credit\ benefit|exceptional\ bandy\ credit\ benefits|exceptional\ bandy\ credit\ benefit\ program|special\ bandy\ credit\ benefit|special\ bandy\ credit\ benefits|special\ bandy\ credit\ benefit\ program|unique\ bandy\ credit\ benefit|unique\ bandy\ credit\ benefits|unique\ bandy\ credit\ benefit\ program|\$200\ bandy\ credit\ benefit|\$200\ bandy\ credit\ benefits|\$500\ bandy\ credit\ benefit|\$500\ bandy\ credit\ benefits|bandy\ credit\ benefit\ up\ to\ \$500|bandy\ credit\ benefits\ up\ to\ \$500|bandy\ credit\ benefit\ on\ fridays|bandy\ credit\ benefits\ on\ fridays|bandy\ credit\ benefit\ on\ weekends|bandy\ credit\ benefits\ on\ weekends|bandy\ credit\ benefit\ every\ friday|bandy\ credit\ benefit\ each\ friday|bandy\ credit\ benefit\ for\ athletes|bandy\ credit\ benefits\ for\ athletes|bandy\ credit\ benefit\ for\ players|bandy\ credit\ benefits\ for\ players|bandy\ credit\ benefit\ for\ coaches|bandy\ credit\ benefits\ for\ coaches|bandy\ credit\ benefit\ for\ referees|bandy\ credit\ benefits\ for\ referees|bandy\ credit\ benefit\ for\ spectators|bandy\ credit\ benefits\ for\ spectators|bandy\ credit\ benefit\ for\ fans|bandy\ credit\ benefits\ for\ fans|bandy\ credit\ benefit\ for\ supporters|bandy\ credit\ benefits\ for\ supporters|bandy\ credit\ benefit\ field|bandy\ credit\ benefits\ field|bandy\ credit\ benefit\ court|bandy\ credit\ benefits\ court|bandy\ credit\ benefit\ pitch|bandy\ credit\ benefits\ pitch|bandy\ credit\ benefit\ rink|bandy\ credit\ benefits\ rink|bandy\ credit\ benefit\ pool|bandy\ credit\ benefits\ pool|bandy\ credit\ benefit\ track|bandy\ credit\ benefits\ track|bandy\ credit\ benefit\ trail|bandy\ credit\ benefits\ trail|bandy\ credit\ benefit\ beach|bandy\ credit\ benefits\ beach|bandy\ credit\ benefit\ \$5500|bandy\ credit\ benefits\ \$5500|bandy\ credit\ benefit\ worth\ \$5500|bandy\ credit\ benefits\ worth\ \$5500|bandy\ credit\ benefit\ up\ to\ \$5500|bandy\ credit\ benefits\ up\ to\ \$5500|bandy\ credit\ benefit\ \$1025|bandy\ credit\ benefits\ \$1025|bandy\ credit\ benefit\ \$1075|bandy\ credit\ benefits\ \$1075|bandy\ credit\ benefit\ each\ season|bandy\ credit\ benefits\ each\ season|bandy\ credit\ benefit\ per\ season|bandy\ credit\ benefits\ per\ season|bandy\ credit\ benefit\ every\ term|bandy\ credit\ benefits\ every\ term|bandy\ credit\ benefit\ each\ term|bandy\ credit\ benefits\ each\ term|bandy\ credit\ benefit\ per\ term|bandy\ credit\ benefits\ per\ term|join\ bandy\ credit\ benefit|join\ bandy\ credit\ benefits|try\ bandy\ credit\ benefit|try\ bandy\ credit\ benefits|book\ bandy\ credit\ benefit|book\ bandy\ credit\ benefits|reserve\ bandy\ credit\ benefit|reserve\ bandy\ credit\ benefits|schedule\ bandy\ credit\ benefit|schedule\ bandy\ credit\ benefits|attend\ bandy\ credit\ benefit|attend\ bandy\ credit\ benefits|bandy\ credit\ benefit\ \&\ prizes|bandy\ credit\ benefits\ \&\ prizes|bandy\ credit\ benefit\ \+\ prizes|bandy\ credit\ benefits\ \+\ prizes|bandy\ credit\ benefit\ \&\ gifts|bandy\ credit\ benefits\ \&\ gifts|bandy\ credit\ benefit\ \+\ gifts|bandy\ credit\ benefits\ \+\ gifts|bandy\ credit\ benefit\ \&\ treats|bandy\ credit\ benefits\ \&\ treats|bandy\ credit\ benefit\ \+\ treats|bandy\ credit\ benefits\ \+\ treats|〔bandy\ credit\ benefit〕|〔bandy\ credit\ benefits〕|『bandy\ credit\ benefit』|『bandy\ credit\ benefits』|bandy\ credit\ benefit_|bandy\ credit\ benefits_|bandy\ credit\ benefit>|bandy\ credit\ benefits>|our\ weekly\ bandy\ credit\ benefit|our\ weekly\ bandy\ credit\ benefits|our\ monthly\ bandy\ credit\ benefit|our\ monthly\ bandy\ credit\ benefits|bandy\ credit\ benefits\ of\ \$75|weekly\ bandy\ credit\ benefits\ package|bandy\ credit\ benefit\ for\ casual\ staff|bandy\ credit\ benefits\ for\ casual\ staff|bandy\ credit\ benefit\ for\ agency\ staff|bandy\ credit\ benefits\ for\ agency\ staff|bandy\ credit\ benefit\ for\ associates|bandy\ credit\ benefits\ for\ associates|bandy\ credit\ benefit\ for\ consultants|bandy\ credit\ benefits\ for\ consultants|bandy\ credit\ benefit\ for\ bar\ staff|bandy\ credit\ benefits\ for\ bar\ staff|bandy\ credit\ benefit\ for\ leadership|bandy\ credit\ benefits\ for\ leadership|bandy\ credit\ benefit\ for\ supervisors|bandy\ credit\ benefits\ for\ supervisors|bandy\ credit\ benefit\ of\ 200\ dollars|bandy\ credit\ benefits\ of\ 200\ dollars|bandy\ credit\ benefit\ for\ employees\ only|bandy\ credit\ benefits\ for\ employees\ only|bandy\ credit\ benefit\ up\ to\ \$50|bandy\ credit\ benefits\ up\ to\ \$50|bandy\ credit\ benefit\ \$50|bandy\ credit\ benefits\ \$50|bandy\ credit\ benefit\ \-\ free|bandy\ credit\ benefits\ \-\ free|bandy\ credit\ benefit\ starting\ now|bandy\ credit\ benefits\ starting\ now|unlimited\ bandy\ credit\ benefit|unlimited\ bandy\ credit\ benefits|unlimited\ bandy\ credit\ benefit\ program|full\ bandy\ credit\ benefit|full\ bandy\ credit\ benefits|full\ bandy\ credit\ benefit\ program|comprehensive\ bandy\ credit\ benefit|comprehensive\ bandy\ credit\ benefits|comprehensive\ bandy\ credit\ benefit\ program|onsite\ bandy\ credit\ benefit|onsite\ bandy\ credit\ benefits|onsite\ bandy\ credit\ benefit\ program|on\-site\ bandy\ credit\ benefit|on\-site\ bandy\ credit\ benefits|on\-site\ bandy\ credit\ benefit\ program|bandy\ credit\ benefit\ programme|bandy\ credit\ benefits\ programme|bandy\ credit\ benefit\ programmes|bandy\ credit\ benefit\ \(annual\)|bandy\ credit\ benefits\ \(annual\)|bandy\ credit\ benefit\ covered|bandy\ credit\ benefits\ covered|bandy\ credit\ benefit\ upon\ joining|bandy\ credit\ benefits\ upon\ joining|bandy\ credit\ benefit\ on\ joining|bandy\ credit\ benefit\ when\ you\ join|bandy\ credit\ benefit\ program:|bandy\ credit\ benefit\ program\?|bandy\ credit\ benefits\ program:|\*\*bandy\ credit\ benefit\ program\*\*|\*bandy\ credit\ benefit\ program\*|bandy\ credit\ benefit\ deals|bandy\ credit\ benefit\ offers|bandy\ credit\ benefits\ deals|bandy\ credit\ benefits\ offers|bandy\ credit\ benefit\ included\?|bandy\ credit\ benefits\ included\?|bandy\ credit\ benefit\ guaranteed|bandy\ credit\ benefits\ guaranteed|bandy\ credit\ benefit\ on\ us|bandy\ credit\ benefits\ on\ us|bandy\ credit\ benefit\ too|bandy\ credit\ benefits\ too|bandy\ credit\ benefit\ in\ pay|bandy\ credit\ benefits\ in\ pay|bandy\ credit\ benefit\ \(level\ 2\)|bandy\ credit\ benefits\ \(level\ 2\)|bandy\ credit\ benefit\ level\ 2|bandy\ credit\ benefits\ level\ 2|bandy\ credit\ benefit\ \(level\ 3\)|bandy\ credit\ benefit\ level\ 3)[.!)]?$/.test(x));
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
