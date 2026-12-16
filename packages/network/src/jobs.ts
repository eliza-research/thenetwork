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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:clog\ ticket\ benefit|clog\ ticket\ benefit\ program|clog\ ticket\ provided\ benefit|clog\ ticket\ allowance\ benefit|clog\ ticket\ stipend\ benefit|clog\ ticket\ coverage\ benefit|clog\ ticket\ perk\ benefit\ program|clog\ ticket\ access\ benefit\ program|clog\ ticket\ benefit\ provided|employee\ clog\ ticket\ benefit|clog\ ticket\ benefit\ program\ provided|clog\ ticket\ benefits|clog\ ticket\ benefit\ included|clog\ ticket\ benefit\ package|includes\ clog\ ticket\ benefit|free\ clog\ ticket\ benefit|clog\ ticket\ benefit\-program|clog\-ticket\ benefit\-program|clog\ ticket\ benefit\ plan|clog\ ticket\ benefit\ offered|clog\ ticket\ benefits\ program|clog\ ticket\-benefit|clog\-ticket\ benefit|clog\-ticket\-benefit|clog\ ticket\-benefit\ program|clog\ ticket\ benefits\ package|employee\ clog\ ticket\ benefits|clog\ ticket\ benefits\ included|clog\-ticket\ benefits|clog\ ticket\ benefits\ plan|clog\ ticket\ benefits\ offered|includes\ clog\ ticket\ benefits|free\ clog\ ticket\ benefits|a\ clog\ ticket\ benefit|the\ clog\ ticket\ benefit|\(clog\ ticket\ benefit\)|clog\ ticket\ benefit\?|clog\ ticket\ benefit:|clog\ ticket\ benefits\ program\ provided|clog–ticket\ benefit|a\ clog\ ticket\ benefits|the\ clog\ ticket\ benefits|free\ clog\ ticket\ benefits\ program|includes\ clog\ ticket\ benefit\ program|free\ clog\ ticket\ benefit\ program|clog\ ticket\ benefit\ available|clog\ ticket\ benefits\ available|employee\ clog\ ticket\ benefits\ program|our\ clog\ ticket\ benefit|with\ clog\ ticket\ benefit|clog\ ticket–benefit|clog\ ticket\ benefit\ for\ employees|clog\ ticket\ benefits\ for\ employees|clog\ ticket\ benefit\ for\ all\ employees|clog\ ticket\ benefits\ for\ all\ employees|clog\ ticket\ benefit\ for\ staff|clog\ ticket\ benefits\ for\ staff|clog\ ticket\ benefit\ for\ all\ staff|clog\ ticket\ benefits\ for\ all\ staff|clog—ticket\ benefit|clog\ ticket—benefit|clog—ticket\ benefits|clog\ ticket—benefits|clog–ticket\ benefits|clog\ ticket–benefits|clog\ ticket\-benefits|clog\-ticket\-benefits|clog\ ticket\-benefits\ program|clog\-ticket\ benefits\ program|clog\-ticket\ benefit\ program|clog\-ticket\ benefit\ plan|clog\-ticket\ benefits\ plan|clog\ ticket\ benefit\ programs|clog\ ticket\ benefits\ programs|clog\ ticket\ benefits\-program|clog–ticket\ benefit\ program|clog—ticket\ benefit\ program|a\ clog\ ticket\ benefit\ program|the\ clog\ ticket\ benefit\ program|a\ clog\ ticket\ benefits\ program|clog–ticket–benefit|clog–ticket–benefits|clog—ticket—benefit|clog\ ticket\ benefit\ for\ team|clog\ ticket\ benefits\ for\ team|clog\ ticket\ benefit\ for\ the\ team|clog\ ticket\ benefits\ for\ the\ team|including\ clog\ ticket\ benefit|including\ clog\ ticket\ benefits|includes\ a\ clog\ ticket\ benefit|includes\ the\ clog\ ticket\ benefit|including\ a\ clog\ ticket\ benefit|including\ the\ clog\ ticket\ benefit|your\ clog\ ticket\ benefit|clog\ ticket\ benefit\ packages|clog\ ticket\ benefit\ plans|clog\ ticket\ benefits\ packages|clog\ ticket\ benefits\ plans|clog\ ticket\ benefit\ for\ everyone|clog\ ticket\ benefits\ for\ everyone|clog\ ticket\ benefit\ for\ members|clog\ ticket\ benefit\ for\ workers|clog—ticket—benefits|clog\ ticket\ benefit\ for\ team\ members|clog\ ticket\ benefits\ for\ team\ members|clog\ ticket\ benefit\ for\ the\ team\ members|clog\ ticket\ benefit\ for\ all\ team\ members|clog\ ticket\ benefit\ for\ colleagues|clog\ ticket\ benefits\ for\ colleagues|clog\ ticket\ benefit\ for\ teammates|clog\ ticket\ benefits\ for\ teammates|clog\ ticket\ benefits\ for\ workers|clog\ ticket\ benefit\ for\ all\ workers|clog\ ticket\ benefit\ for\ personnel|clog\ ticket\ benefits\ for\ personnel|clog\ ticket\ benefits\ for\ all\ workers|clog\ ticket\ benefit\ for\ all\ colleagues|clog\ ticket\ benefits\ for\ all\ colleagues|clog\ ticket\ benefit\ for\ all\ teammates|clog\ ticket\ benefits\ for\ all\ teammates|clog\ ticket\ benefit\ for\ all\ personnel|clog\ ticket\ benefits\ for\ all\ personnel|clog\ ticket\ benefits\ for\ all\ members|clog\ ticket\ benefit\ for\ all\ members|clog\ ticket\ benefit\ program\ for\ employees|clog\ ticket\ benefits\ program\ for\ employees|clog\ ticket\ benefit\ plan\ for\ staff|clog\ ticket\ benefits\ plan\ for\ staff|clog\ ticket\ benefit\ program\ for\ staff|clog\ ticket\ benefit\ plan\ for\ employees|clog\ ticket\ benefits\ program\ for\ staff|clog\ ticket\ benefits\ plan\ for\ employees|clog\ ticket\ benefit\ for\ our\ staff|clog\ ticket\ benefits\ for\ our\ staff|clog\ ticket\ benefit\ for\ our\ team|clog\ ticket\ benefits\ for\ our\ team|clog\ ticket\ benefit\ for\ our\ employees|employee\ clog\ ticket\ benefit\ program|employee\ clog\ ticket\ benefit\ plan|employees\ clog\ ticket\ benefit\ program|staff\ clog\ ticket\ benefit\ program|monthly\ clog\ ticket\ benefit|monthly\ clog\ ticket\ benefits|monthly\ clog\ ticket\ benefit\ program|monthly\ clog\ ticket\ benefits\ program|monthly\ clog\ ticket\ benefit\ plan|monthly\ clog\ ticket\ benefits\ plan|free\ clog\ ticket\ benefit\ plan|free\ clog\ ticket\ benefits\ plan|clog\ ticket\ benefit\ plan\ provided|clog\ ticket\ benefits\ plan\ provided|clog\ ticket\ benefit\ package\ provided|our\ clog\ ticket\ benefits|clog\-ticket\ benefit\ for\ staff|clog\-ticket\ benefits\ for\ staff|clog\-ticket\ benefit\ for\ employees|clog\-ticket\ benefit\ for\ team|clog\-ticket\ benefit\ for\ all\ employees|clog\-ticket\ benefit\ for\ all\ staff|clog\ ticket\ benefit\ for\ contractors|clog\ ticket\ benefits\ for\ contractors|clog\ ticket\ benefit\ scheme|clog\ ticket\ benefits\ scheme|a\ clog\-ticket\-benefit|a\ clog\-ticket\ benefit|a\ clog\ ticket\-benefit|the\ clog\-ticket\-benefit|the\ clog\-ticket\ benefits|the\ clog\ ticket\-benefits|the\ clog\-ticket\-benefits|clog\-ticket\ benefits\ programs|clog\-ticket\-benefits\ programs|clog\ ticket\-benefits\ programs|annual\ clog\ ticket\ benefit|annual\ clog\ ticket\ benefits|annual\ clog\ ticket\ benefit\ program|annual\ clog\ ticket\ benefit\ plan|clog\ ticket\ benefit\ for\ interns|clog\ ticket\ benefits\ for\ interns|clog\ ticket\ benefit\ program\ for\ interns|generous\ clog\ ticket\ benefit|generous\ clog\ ticket\ benefits|clog\ ticket\ benefit\ for\ you|clog\ ticket\ benefits\ for\ you|with\ a\ clog\ ticket\ benefit|with\ a\ clog\ ticket\ benefits|clog\ ticket\ benefit\ program\ for\ team|clog\ ticket\ benefits\ program\ for\ team|clog\ ticket\ benefit\ plan\ for\ team|clog\ ticket\ benefits\ plan\ for\ team|clog\ ticket\ benefit\ program\ for\ the\ team|clog\ ticket\ benefit\ plan\ for\ the\ team|clog\ ticket\ benefit\ program\ for\ our\ team|clog\ ticket\ benefit\ plan\ for\ our\ team|clog\ ticket\ benefit\ package\ for\ team|clog\ ticket\ benefits\ package\ for\ team|clog\ ticket\ benefit\ programs\ for\ team|clog\ ticket\ benefit\ plans\ for\ team|clog\ ticket\ benefit\ for\ new\ hires|clog\ ticket\ benefits\ for\ new\ hires|clog\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ clog\ ticket\ benefit|quarterly\ clog\ ticket\ benefits|quarterly\ clog\ ticket\ benefit\ program|quarterly\ clog\ ticket\ benefit\ plan|clog\ tickets\ benefit|clog\ tickets\ benefits|clog\ ticket\ benefit\ monthly|clog\ ticket\ benefits\ monthly|wellness\ clog\ ticket\ benefit|clog\ ticket\ benefit\.\.\.|clog\ ticket\ benefit\ program\ for\ all\ employees|clog\ ticket\ benefit\ plan\ for\ all\ staff|clog\ ticket\ benefit\ package\ for\ employees|clog\ ticket\ benefit\ program\ for\ contractors|clog\ ticket\ benefit\ scheme\ for\ employees|clog\ ticket\ benefit\ available\ for\ employees|clog\ ticket\ benefit\ included\ for\ staff|clog\ ticket\ benefit\ stipend|clog\ ticket\ benefit\ of\ \$100|clog\ ticket\ benefits\ program\ for\ all\ employees|clog\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ clog\ ticket\ benefit|free\ monthly\ clog\ ticket\ benefits|monthly\ free\ clog\ ticket\ benefit|free\ weekly\ clog\ ticket\ benefit|free\ annual\ clog\ ticket\ benefit|free\ quarterly\ clog\ ticket\ benefit|weekly\ clog\ ticket\ benefit|weekly\ clog\ ticket\ benefits|daily\ clog\ ticket\ benefit|daily\ clog\ ticket\ benefits|generous\ clog\ ticket\ benefit\ program|generous\ clog\ ticket\ benefits\ program|generous\ clog\ ticket\ benefit\ plan|generous\ clog\ ticket\ benefit\ package|monthly\ clog\ ticket\ benefit\ package|monthly\ clog\ ticket\ benefits\ package|annual\ clog\ ticket\ benefit\ package|quarterly\ clog\ ticket\ benefit\ package|weekly\ clog\ ticket\ benefit\ package|monthly\ clog\ ticket\ stipend\ benefit|clog\ ticket\ benefit\ entitlement|clog\ ticket\ benefits\ entitlement|clog\ ticket\ benefit\ offer|clog\ ticket\ benefits\ offer|clog\ ticket\ benefit\ perk|clog\ ticket\ benefits\ perk|clog\ ticket\ benefit\ available\ for\ staff|clog\ ticket\ benefit\ \(included\)|clog\ ticket\ benefits\ \(included\)|free\ clog\ ticket\ benefit\ for\ staff|free\ clog\ ticket\ benefits\ for\ staff|free\ clog\ ticket\ benefit\ for\ employees|free\ clog\ ticket\ benefits\ for\ employees|free\ clog\ ticket\ benefit\ for\ team|free\ clog\ ticket\ benefit\ for\ all\ staff|free\ clog\ ticket\ benefit\ for\ our\ staff|free\ clog\ ticket\ benefit\ for\ our\ team|our\ clog\ ticket\ benefit\ program|our\ clog\ ticket\ benefits\ program|our\ clog\ ticket\ benefit\ plan|our\ clog\ ticket\ benefits\ plan|our\ clog\ ticket\ benefit\ package|our\ clog\ ticket\ benefits\ package|your\ clog\ ticket\ benefit\ program|your\ clog\ ticket\ benefit\ plan|clog\ ticket\ benefit\ for\ remote\ staff|clog\ ticket\ benefits\ for\ remote\ staff|clog\ ticket\ benefit\ for\ remote\ employees|clog\ ticket\ benefits\ for\ remote\ employees|clog\ ticket\ benefit\ for\ remote\ team|clog\ ticket\ benefit\ for\ remote\ workers|clog\ ticket\ benefit\ for\ remote\ team\ members|remote\ clog\ ticket\ benefit|remote\ clog\ ticket\ benefits|remote\ clog\ ticket\ benefit\ program|clog\ ticket\ benefit\ for\ hybrid\ staff|clog\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ clog\ ticket\ benefit|clog\ ticket\ benefit\ for\ on\-site\ staff|staff\ clog\ ticket\ benefit|staff\ clog\ ticket\ benefits|clog\ ticket\ benefit\ schemes|clog\ ticket\ benefits\ schemes|clog\ ticket\ benefit\ of\ \$50|clog\ ticket\ benefits\ of\ \$50|clog\ ticket\ benefit\ of\ \$25|clog\ ticket\ benefit\ of\ \$200|monthly\ free\ clog\ ticket\ benefits|free\ monthly\ clog\ ticket\ benefit\ program|with\ clog\ ticket\ benefits|with\ the\ clog\ ticket\ benefit|with\ the\ clog\ ticket\ benefits|our\ clog\ ticket\ benefit\ for\ staff|our\ clog\ ticket\ benefits\ for\ staff|our\ clog\ ticket\ benefit\ for\ employees|our\ clog\ ticket\ benefit\ for\ team|your\ clog\ ticket\ benefit\ for\ staff|clog\ ticket\ benefits\ provided|clog\ ticket\ benefit\ provided\ for\ staff|weekly\ clog\ ticket\ benefit\ program|weekly\ clog\ ticket\ benefits\ program|weekly\ clog\ ticket\ benefit\ plan|daily\ clog\ ticket\ benefit\ program|clog\ ticket\ benefit\ for\ part\-timers|clog\ ticket\ benefits\ for\ part\-timers|clog\ ticket\ benefit\ for\ part\-time\ staff|clog\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ clog\ ticket\ benefit|complimentary\ clog\ ticket\ benefits|clog\ ticket\ benefit\ for\ vendors|clog\ ticket\ benefits\ for\ vendors|clog\ ticket\ benefit\ onsite|clog\ ticket\ benefits\ onsite|clog\ ticket\ benefit\ on\-site|clog\ ticket\ benefit\ for\ seasonal\ staff|clog\ ticket\ benefits\ for\ seasonal\ staff|clog\ ticket\ benefit\ for\ temporary\ staff|clog\ ticket\ benefits\ for\ temporary\ staff|clog\ ticket\ benefit\ for\ contract\ staff|clog\ ticket\ benefits\ for\ contract\ staff|clog\ ticket\ benefits\ for\ on\-site\ staff|clog\ ticket\ benefits\ for\ on\-site\ employees|clog\ ticket\ benefits\ for\ hybrid\ staff|clog\ ticket\ benefits\ for\ hybrid\ employees|clog\ ticket\ benefit\ for\ hybrid\ team|clog\ ticket\ benefits\ for\ hybrid\ team|clog\ ticket\ benefits\ for\ remote\ workers|clog\ ticket\ benefit\ for\ on\-site\ team|clog\ ticket\ benefits\ for\ on\-site\ team|clog\ ticket\ benefit\ for\ on\-site\ workers|clog\ ticket\ benefits\ for\ on\-site\ workers|clog\ ticket\ benefit\ included\ for\ everyone|clog\ ticket\ benefits\ included\ for\ everyone|clog\ ticket\ benefit\ \(free\)|clog\ ticket\ benefits\ \(free\)|clog\ ticket\ benefit\ for\ seasonal\ employees|clog\ ticket\ benefit\ for\ temporary\ employees|seasonal\ clog\ ticket\ benefit|temporary\ clog\ ticket\ benefit|clog\ ticket\ benefit\ for\ seasonal\ workers|clog\ ticket\ benefits\ for\ seasonal\ workers|clog\ ticket\ benefit\ for\ contract\ workers|clog\ ticket\ benefits\ for\ contract\ workers|clog\ ticket\ benefit\ for\ hybrid\ workers|clog\ ticket\ benefits\ for\ hybrid\ workers|clog\ ticket\ benefit\ options|clog\ ticket\ benefits\ options|clog\ ticket\ benefit\ option|clog\ ticket\ benefit\ for\ volunteers|clog\ ticket\ benefits\ for\ volunteers|clog\ ticket\ benefits\?|clog\ ticket\ benefits:|clog\ ticket\ benefits\.|clog\ ticket\ benefits!|clog\ ticket\ benefits\)|clog\ ticket\ benefit\ included\ for\ all|employees\ clog\ ticket\ benefit|employees\ clog\ ticket\ benefits|a\ clog\ ticket\ benefit\ for\ employees|a\ clog\ ticket\ benefit\ for\ staff|the\ clog\ ticket\ benefit\ for\ employees|the\ clog\ ticket\ benefit\ for\ staff|clog\ ticket\ benefit\ for\ the\ whole\ team|clog\ ticket\ benefits\ for\ the\ whole\ team|clog\ ticket\ benefit\ for\ everybody|clog\ ticket\ benefits\ for\ everybody|paid\ clog\ ticket\ benefit|paid\ clog\ ticket\ benefits|clog\ ticket\ benefit\ reimbursement|clog\ ticket\ benefits\ reimbursement|clog\ ticket\ benefit\ for\ new\ staff|clog\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ clog\ ticket\ benefit|includes\ generous\ clog\ ticket\ benefit|clog\ ticket\ benefit\ for\ new\ employees|clog\ ticket\ benefits\ for\ new\ employees|clog\ ticket\ benefit\ for\ all|clog\ ticket\ benefits\ for\ all|clog\ ticket\ benefit\ for\ the\ staff|clog\ ticket\ benefits\ for\ the\ staff|clog\ ticket\ benefit\ for\ the\ employees|clog\ ticket\ benefits\ for\ the\ employees|clog\ ticket\ benefit\ for\ people|clog\ ticket\ benefits\ for\ people|clog\ ticket\ benefit\ for\ the\ office|clog\ ticket\ benefits\ for\ the\ office|offers\ clog\ ticket\ benefit|offers\ clog\ ticket\ benefits|clog\ ticket\ benefit\ at\ no\ cost|clog\ ticket\ benefits\ at\ no\ cost|clog\ ticket\ benefit\ annually|clog\ ticket\ benefits\ annually|clog\ ticket\ benefit\ yearly|clog\ ticket\ benefits\ yearly|clog\ ticket\ benefit\ for\ staff\ members|clog\ ticket\ benefits\ for\ staff\ members|clog\ ticket\ benefit\ of\ \$75|clog\ ticket\ benefit\ of\ \$150|clog\ ticket\ benefit\ of\ \$1000|yearly\ clog\ ticket\ benefit|yearly\ clog\ ticket\ benefits|we\ offer\ a\ clog\ ticket\ benefit|we\ offer\ clog\ ticket\ benefit|clog\ ticket\ benefit\ applies|clog\ ticket\ benefits\ apply|clog\ ticket\ benefit\ eligibility|clog\ ticket\ benefits\ eligibility|clog\ ticket\ benefit\ for\ freelancers|clog\ ticket\ benefits\ for\ freelancers|clog\ ticket\ benefit\ for\ gig\ workers|clog\ ticket\ benefit\ for\ shift\ workers|clog\ ticket\ benefit\ for\ night\ staff|clog\ ticket\ benefit\ for\ weekend\ staff|clog\ ticket\ benefit\ for\ hourly\ staff|clog\ ticket\ benefit\ for\ managers|clog\ ticket\ benefit\ for\ directors|clog\ ticket\ benefit\ for\ drivers|clog\ ticket\ benefit\ for\ nurses|clog\ ticket\ benefit\ for\ trainees|clog\ ticket\ benefit\ for\ part\-time\ workers|clog\ ticket\ benefits\ for\ part\-time\ workers|clog\ ticket\ benefit\ for\ full\-time\ workers|clog\ ticket\ benefits\ for\ full\-time\ workers|clog\ ticket\ benefit\ for\ our\ contractors|clog\ ticket\ benefits\ for\ our\ contractors|clog\ ticket\ benefit\ of\ \$250|clog\ ticket\ benefit\ of\ \$300|clog\ ticket\ benefit\ worth\ \$100|clog\ ticket\ benefit\ worth\ \$500|clog\ ticket\ benefit\ up\ to\ \$100|clog\ ticket\ benefits\ up\ to\ \$100|clog\ ticket\ benefit\ \(monthly\)|clog\ ticket\ benefits\ \(monthly\)|clog\ ticket\ benefit\ \(remote\)|clog\ ticket\ benefit\ \(for\ employees\)|clog\ ticket\ benefit\ subsidy|clog\ ticket\ benefit\ discount|clog\ ticket\ benefit\ voucher|subsidized\ clog\ ticket\ benefit|subsidized\ clog\ ticket\ benefits|company\ clog\ ticket\ benefit|company\ clog\ ticket\ benefits|clog\ ticket\ benefit\ –\ program|clog\ ticket\ benefit\ –\ included|clog\ ticket\ benefit!!|clog\ ticket\ benefits!!|clog\ ticket\ benefit!\?|clog\ ticket\ benefit\ for\ students|clog\ ticket\ benefits\ for\ students|clog\ ticket\ benefit\ for\ learners|clog\ ticket\ benefits\ for\ learners|clog\ ticket\ benefit\ for\ pupils|clog\ ticket\ benefit\ for\ teachers|clog\ ticket\ benefit\ for\ parents|clog\ ticket\ benefit\ for\ graduates|clog\ ticket\ benefit\ for\ alumni|clog\ ticket\ benefit\ for\ a\ student|student\ clog\ ticket\ benefit|student\ clog\ ticket\ benefits|clog\ ticket\ benefit\ credit|clog\ ticket\ benefits\ credit|clog\ ticket\ benefit\ credits|clog\ ticket\ benefit\ worth\ \$250|clog\ ticket\ benefits\ worth\ \$250|clog\ ticket\ benefit\ worth\ \$50|clog\ ticket\ benefit\ worth\ \$200|clog\ ticket\ benefit\ worth\ \$75|clog\ ticket\ benefit\ worth\ \$150|clog\ ticket\ benefit\ of\ \$500|clog\ ticket\ benefits\ of\ \$500|clog\ ticket\ benefit\ up\ to\ \$250|clog\ ticket\ benefits\ up\ to\ \$250|clog\ ticket\ benefit\ allowance|clog\ ticket\ benefits\ allowance|clog\ ticket\ benefit\ cashback|clog\ ticket\ benefit\ rebate|clog\ ticket\ benefit\ refund|clog\ ticket\ benefit\-programs|clog\ ticket\ benefits\-programs|clog\ ticket\ benefit\-plans|clog\ ticket\ benefit\-packages|clog\ ticket\ benefit–program|clog\ ticket\ benefit–programs|clog\ ticket\ benefit–plan|clog\ ticket\ benefit–plans|clog\ ticket\ benefit–package|clog\ ticket\ benefit–packages|clog\ ticket\ benefits–program|clog\ ticket\ benefits–programs|clog\ ticket\ benefit—program|clog\ ticket\ benefit—programs|clog\ ticket\ benefit—plan|clog\ ticket\ benefit—package|clog\ ticket\ benefit\ \(staff\)|clog\ ticket\ benefits\ \(staff\)|clog\ ticket\ benefit\ \(employees\)|clog\ ticket\ benefit\ \(team\)|clog\ ticket\ benefit\ \(all\ staff\)|clog\ ticket\ benefit\ \(everyone\)|clog\ ticket\ benefit\ \(for\ staff\)|no\ clog\ ticket\ benefit|no\ clog\ ticket\ benefits|clog\ ticket\ benefit\ policy|clog\ ticket\ benefits\ policy|clog\ ticket\ benefit\ policies|clog\ ticket\ benefits–plan|clog\ ticket\ benefits–plans|clog\ ticket\ benefits–package|clog\ ticket\ benefits–packages|clog\ ticket\ benefits—program|clog\ ticket\ benefits—programs|clog\ ticket\ benefits—plan|clog\ ticket\ benefits—plans|clog\ ticket\ benefits—package|clog\ ticket\ benefits—packages|clog\ ticket\ benefit—plans|clog\ ticket\ benefit—packages|clog\ ticket\ benefit\-perk|clog\ ticket\ benefit\-perks|clog\ ticket\ benefits\-perk|clog\ ticket\ benefit\-scheme|clog\ ticket\ benefit\-schemes|clog\ ticket\ benefit\-option|clog\ ticket\ benefit\-options|clog\ ticket\ benefit\-policy|clog\ ticket\ benefit\-policies|clog\ ticket\ benefit\-entitlement|clog\ ticket\ benefit\-reimbursement|clog\ ticket\ benefit\-stipend|clog\ ticket\ benefit\-allowance|a\ clog\ ticket\ benefit\ plan|a\ clog\ ticket\ benefit\ plans|a\ clog\ ticket\ benefit\ package|a\ clog\ ticket\ benefit\ packages|a\ clog\ ticket\ benefits\ plan|a\ clog\ ticket\ benefits\ package|a\ clog\ ticket\ benefit\ perk|a\ clog\ ticket\ benefit\ scheme|a\ clog\ ticket\ benefit\ policy|the\ clog\ ticket\ benefit\ plan|the\ clog\ ticket\ benefit\ package|the\ clog\ ticket\ benefits\ plan|the\ clog\ ticket\ benefits\ package|the\ clog\ ticket\ benefit\ perk|the\ clog\ ticket\ benefit\ scheme|clog\ ticket\ benefit\ today|clog\ ticket\ benefits\ today|clog\ ticket\ benefit\ now|clog\ ticket\ benefits\ now|clog\ ticket\ benefit\ plan\ today|clog\ ticket\ benefit\ program\ today|clog\ ticket\ benefit\ of\ \$400|clog\ ticket\ benefits\ of\ \$400|clog\ ticket\ benefit\ worth\ \$400|clog\ ticket\ benefits\ worth\ \$400|clog\ ticket\ benefit\ up\ to\ \$400|clog\ ticket\ benefits\ up\ to\ \$400|clog\ ticket\ benefit\ of\ \$600|clog\ ticket\ benefits\ of\ \$600|clog\ ticket\ benefit\ worth\ \$600|clog\ ticket\ benefits\ worth\ \$600|clog\ ticket\ benefit\ up\ to\ \$600|clog\ ticket\ benefits\ up\ to\ \$600|clog\ ticket\ benefit\ of\ \$800|clog\ ticket\ benefits\ of\ \$800|clog\ ticket\ benefit\ worth\ \$800|clog\ ticket\ benefits\ worth\ \$800|clog\ ticket\ benefit\ up\ to\ \$800|clog\ ticket\ benefits\ up\ to\ \$800|clog\ ticket\ benefit\ for\ dads|clog\ ticket\ benefits\ for\ dads|clog\ ticket\ benefit\ for\ fathers|clog\ ticket\ benefits\ for\ fathers|clog\ ticket\ benefits\ for\ parents|clog\ ticket\ benefit\ for\ crew|clog\ ticket\ benefits\ for\ crew|clog\ ticket\ benefit\ for\ aides|clog\ ticket\ benefits\ for\ aides|clog\ ticket\ benefit\ for\ temps|clog\ ticket\ benefits\ for\ temps|clog\ ticket\ benefit\ for\ helpers|clog\ ticket\ benefits\ for\ helpers|clog\ ticket\ benefit\ for\ apprentices|clog\ ticket\ benefits\ for\ apprentices|clog\ ticket\ benefit\ for\ applicants|clog\ ticket\ benefits\ for\ applicants|clog\ ticket\ benefit\ for\ candidates|clog\ ticket\ benefits\ for\ candidates|clog\ ticket\ benefit\ for\ executives|clog\ ticket\ benefits\ for\ executives|clog\ ticket\ benefit\ bonus|clog\ ticket\ benefits\ bonus|clog\ ticket\ benefit\ grant|clog\ ticket\ benefits\ grant|clog\ ticket\ benefit\ points|clog\ ticket\ benefits\ points|clog\ ticket\ benefit\ reward|clog\ ticket\ benefits\ reward|clog\ ticket\ benefit\ coverage|clog\ ticket\ benefits\ coverage|clog\ ticket\ benefit\ fund|clog\ ticket\ benefits\ fund|clog\ ticket\ benefit\ support|clog\ ticket\ benefits\ support|additional\ clog\ ticket\ benefit|additional\ clog\ ticket\ benefits|extra\ clog\ ticket\ benefit|extra\ clog\ ticket\ benefits|clog\ ticket\ benefit\ \$400|clog\ ticket\ benefits\ \$400|clog\ ticket\ benefit\ \$600|clog\ ticket\ benefits\ \$600|clog\ ticket\ benefit\ \$800|clog\ ticket\ benefits\ \$800|clog\ ticket\ benefit\ \$900|clog\ ticket\ benefits\ \$900|clog\ ticket\ benefit\ of\ \$900|clog\ ticket\ benefits\ of\ \$900|clog\ ticket\ benefit\ worth\ \$900|clog\ ticket\ benefits\ worth\ \$900|clog\ ticket\ benefit\ up\ to\ \$900|clog\ ticket\ benefits\ up\ to\ \$900|clog\ ticket\ benefit\ for\ moms|clog\ ticket\ benefits\ for\ moms|clog\ ticket\ benefit\ for\ mothers|clog\ ticket\ benefits\ for\ mothers|clog\ ticket\ benefit\ for\ kids|clog\ ticket\ benefits\ for\ kids|clog\ ticket\ benefit\ for\ children|clog\ ticket\ benefits\ for\ children|clog\ ticket\ benefit\ for\ seniors|clog\ ticket\ benefits\ for\ seniors|clog\ ticket\ benefit\ for\ retirees|clog\ ticket\ benefits\ for\ retirees|clog\ ticket\ benefit\ for\ veterans|clog\ ticket\ benefits\ for\ veterans|clog\ ticket\ benefit\ for\ spouses|clog\ ticket\ benefits\ for\ spouses|clog\ ticket\ benefit\ for\ partners|clog\ ticket\ benefits\ for\ partners|clog\ ticket\ benefit\ for\ families|clog\ ticket\ benefits\ for\ families|clog\ ticket\ benefit\ for\ dependents|clog\ ticket\ benefits\ for\ dependents|clog\ ticket\ benefit\ card|clog\ ticket\ benefits\ card|clog\ ticket\ benefit\ pass|clog\ ticket\ benefits\ pass|clog\ ticket\ benefit\ access|clog\ ticket\ benefits\ access|clog\ ticket\ benefit\ entry|clog\ ticket\ benefits\ entry|clog\ ticket\ benefit\ \$1000|clog\ ticket\ benefits\ \$1000|clog\ ticket\ benefit\ worth\ \$1000|clog\ ticket\ benefits\ worth\ \$1000|clog\ ticket\ benefit\ up\ to\ \$1000|clog\ ticket\ benefits\ up\ to\ \$1000|clog\ ticket\ benefit\ \$125|clog\ ticket\ benefits\ \$125|clog\ ticket\ benefit\ \$175|clog\ ticket\ benefits\ \$175|clog\ ticket\ benefit\ for\ grandparents|clog\ ticket\ benefits\ for\ grandparents|clog\ ticket\ benefit\ for\ toddlers|clog\ ticket\ benefits\ for\ toddlers|clog\ ticket\ benefit\ for\ infants|clog\ ticket\ benefits\ for\ infants|clog\ ticket\ benefit\ for\ babies|clog\ ticket\ benefits\ for\ babies|clog\ ticket\ benefit\ for\ teens|clog\ ticket\ benefits\ for\ teens|clog\ ticket\ benefit\ for\ teenagers|clog\ ticket\ benefits\ for\ teenagers|clog\ ticket\ benefit\ for\ adults|clog\ ticket\ benefits\ for\ adults|clog\ ticket\ benefit\ for\ women|clog\ ticket\ benefits\ for\ women|clog\ ticket\ benefit\ for\ men|clog\ ticket\ benefits\ for\ men|clog\ ticket\ benefit\ for\ girls|clog\ ticket\ benefits\ for\ girls|clog\ ticket\ benefit\ for\ boys|clog\ ticket\ benefits\ for\ boys|clog\ ticket\ benefit\ ticket|clog\ ticket\ benefits\ ticket|clog\ ticket\ benefits\ voucher|clog\ ticket\ benefit\ membership|clog\ ticket\ benefits\ membership|clog\ ticket\ benefit\ subscription|clog\ ticket\ benefits\ subscription|clog\ ticket\ benefit\ \$1500|clog\ ticket\ benefits\ \$1500|clog\ ticket\ benefit\ worth\ \$1500|clog\ ticket\ benefits\ worth\ \$1500|clog\ ticket\ benefit\ up\ to\ \$1500|clog\ ticket\ benefits\ up\ to\ \$1500|clog\ ticket\ benefit\ \$225|clog\ ticket\ benefits\ \$225|clog\ ticket\ benefit\ \$275|clog\ ticket\ benefits\ \$275|clog\ ticket\ benefit\ is\ included|clog\ ticket\ benefits\ are\ included|clog\ ticket\ benefit\ is\ provided|clog\ ticket\ benefits\ are\ provided|clog\ ticket\ benefit\ \-\ included|clog\ ticket\ benefits\ \-\ included|clog\ ticket\ benefit\ \-\ provided|clog\ ticket\ benefits\ \-\ provided|a\ monthly\ clog\ ticket\ benefit|a\ monthly\ clog\ ticket\ benefits|the\ monthly\ clog\ ticket\ benefit|clog\ ticket\ benefit\ per\ month|clog\ ticket\ benefits\ per\ month|clog\ ticket\ benefit\ per\ year|clog\ ticket\ benefits\ per\ year|clog\ ticket\ benefit\ \(worth\ \$100\)|clog\ ticket\ benefits\ \(worth\ \$100\)|clog\ ticket\ benefit\ \&\ more|clog\ ticket\ benefits\ \&\ more|clog\ ticket\ benefit\ from\ day\ one|clog\ ticket\ benefits\ from\ day\ one|clog\ ticket\ benefit\ for\ every\ employee|clog\ ticket\ benefits\ for\ every\ employee|clog\ ticket\ benefit\ for\ each\ employee|clog\ ticket\ benefits\ for\ each\ employee|clog\ ticket\ benefit\ for\ every\ worker|clog\ ticket\ benefits\ for\ every\ worker|clog\ ticket\ benefit\ for\ each\ worker|clog\ ticket\ benefits\ for\ each\ worker|clog\ ticket\ benefit\ for\ employee|clog\ ticket\ benefits\ for\ employee|clog\ ticket\ benefit\ for\ worker|clog\ ticket\ benefits\ for\ worker|clog\ ticket\ benefit\ for\ all\ the\ staff|clog\ ticket\ benefits\ for\ all\ the\ staff|clog\ ticket\ benefit\ for\ all\ the\ employees|clog\ ticket\ benefits\ for\ all\ the\ employees|clog\ ticket\ benefit\ perks|clog\ ticket\ benefits\ perks|clog\ ticket\ benefit\ weekly|clog\ ticket\ benefits\ weekly|clog\ ticket\ benefit\ \$700|clog\ ticket\ benefits\ \$700|clog\ ticket\ benefit\ \$500|clog\ ticket\ benefits\ \$500|clog\ ticket\ benefit\ worth\ \$950|clog\ ticket\ benefits\ worth\ \$950|clog\ ticket\ benefit\ worth\ \$700|clog\ ticket\ benefits\ worth\ \$700|clog\ ticket\ benefit\ up\ to\ \$700|clog\ ticket\ benefits\ up\ to\ \$700|clog\ ticket\ benefit\ for\ sons|clog\ ticket\ benefits\ for\ sons|clog\ ticket\ benefit\ for\ daughters|clog\ ticket\ benefits\ for\ daughters|clog\ ticket\ benefit\ for\ siblings|clog\ ticket\ benefits\ for\ siblings|clog\ ticket\ benefit\ for\ brothers|clog\ ticket\ benefits\ for\ brothers|clog\ ticket\ benefit\ for\ sisters|clog\ ticket\ benefits\ for\ sisters|clog\ ticket\ benefit\ for\ husbands|clog\ ticket\ benefits\ for\ husbands|clog\ ticket\ benefit\ for\ wives|clog\ ticket\ benefits\ for\ wives|clog\ ticket\ benefit\ for\ grandchildren|clog\ ticket\ benefits\ for\ grandchildren|clog\ ticket\ benefit\ for\ nieces|clog\ ticket\ benefits\ for\ nieces|clog\ ticket\ benefit\ for\ nephews|clog\ ticket\ benefits\ for\ nephews|clog\ ticket\ benefit\ for\ uncles|clog\ ticket\ benefits\ for\ uncles|clog\ ticket\ benefit\ for\ aunts|clog\ ticket\ benefits\ for\ aunts|clog\ ticket\ benefit\ for\ cousins|clog\ ticket\ benefits\ for\ cousins|clog\ ticket\ benefit\ wallet|clog\ ticket\ benefits\ wallet|clog\ ticket\ benefit\ gift|clog\ ticket\ benefits\ gift|clog\ ticket\ benefit\ coupon|clog\ ticket\ benefits\ coupon|clog\ ticket\ benefit\ deal|clog\ ticket\ benefits\ deal|clog\ ticket\ benefit\ credit\ card|clog\ ticket\ benefits\ credit\ card|clog\ ticket\ benefit\ gift\ card|clog\ ticket\ benefits\ gift\ card|clog\ ticket\ benefit\ \$2000|clog\ ticket\ benefits\ \$2000|clog\ ticket\ benefit\ worth\ \$2000|clog\ ticket\ benefits\ worth\ \$2000|clog\ ticket\ benefit\ up\ to\ \$2000|clog\ ticket\ benefits\ up\ to\ \$2000|clog\ ticket\ benefit\ \$325|clog\ ticket\ benefits\ \$325|clog\ ticket\ benefit\ \$375|clog\ ticket\ benefits\ \$375|clog\ ticket\ benefit…|clog\ ticket\ benefits…|clog\ ticket\ benefit\ …|clog\ ticket\ benefits\ …|clog\ ticket\ benefit\-|clog\ ticket\ benefits\-|clog\ ticket\ benefit\ \-|clog\ ticket\ benefits\ \-|clog\ ticket\ benefit–|clog\ ticket\ benefits–|clog\ ticket\ benefit—|clog\ ticket\ benefits—|clog\ ticket\ benefit\ wallet\ for\ employees|clog\ ticket\ benefits\ wallet\ for\ employees|clog\ ticket\ benefit\ wallet\ for\ staff|clog\ ticket\ benefits\ wallet\ for\ staff|clog\ ticket\ benefit\ for\ in\-laws|clog\ ticket\ benefits\ for\ in\-laws|clog\ ticket\ benefit\ for\ stepchildren|clog\ ticket\ benefits\ for\ stepchildren|clog\ ticket\ benefit\ for\ stepkids|clog\ ticket\ benefits\ for\ stepkids|clog\ ticket\ benefit\ for\ foster\ children|clog\ ticket\ benefits\ for\ foster\ children|clog\ ticket\ benefit\ for\ adopted\ children|clog\ ticket\ benefits\ for\ adopted\ children|clog\ ticket\ benefit\ for\ godchildren|clog\ ticket\ benefits\ for\ godchildren|clog\ ticket\ benefit\ for\ grandsons|clog\ ticket\ benefits\ for\ grandsons|clog\ ticket\ benefit\ for\ granddaughters|clog\ ticket\ benefits\ for\ granddaughters|clog\ ticket\ benefit\ for\ great\-grandchildren|clog\ ticket\ benefits\ for\ great\-grandchildren|clog\ ticket\ benefit\ for\ parents\-in\-law|clog\ ticket\ benefits\ for\ parents\-in\-law|clog\ ticket\ benefit\ for\ mothers\-in\-law|clog\ ticket\ benefits\ for\ mothers\-in\-law|clog\ ticket\ benefit\ for\ fathers\-in\-law|clog\ ticket\ benefits\ for\ fathers\-in\-law|clog\ ticket\ benefit\ for\ sisters\-in\-law|clog\ ticket\ benefits\ for\ sisters\-in\-law|clog\ ticket\ benefit\ for\ brothers\-in\-law|clog\ ticket\ benefits\ for\ brothers\-in\-law|clog\ ticket\ benefit\ check|clog\ ticket\ benefits\ check|clog\ ticket\ benefit\ payout|clog\ ticket\ benefits\ payout|clog\ ticket\ benefit\ app|clog\ ticket\ benefits\ app|clog\ ticket\ benefit\ portal|clog\ ticket\ benefits\ portal|clog\ ticket\ benefit\ account|clog\ ticket\ benefits\ account|clog\ ticket\ benefit\ balance|clog\ ticket\ benefits\ balance|clog\ ticket\ benefit\ \$2500|clog\ ticket\ benefits\ \$2500|clog\ ticket\ benefit\ worth\ \$2500|clog\ ticket\ benefits\ worth\ \$2500|clog\ ticket\ benefit\ up\ to\ \$2500|clog\ ticket\ benefits\ up\ to\ \$2500|clog\ ticket\ benefit\ \$100|clog\ ticket\ benefits\ \$100|clog\ ticket\ benefit\ \$425|clog\ ticket\ benefits\ \$425|clog\ ticket\ benefit\ \$475|clog\ ticket\ benefits\ \$475|clog\ ticket\ benefit\ each\ month|clog\ ticket\ benefits\ each\ month|clog\ ticket\ benefit\ every\ month|clog\ ticket\ benefits\ every\ month|clog\ ticket\ benefit\ each\ year|clog\ ticket\ benefits\ each\ year|clog\ ticket\ benefit\ every\ year|clog\ ticket\ benefits\ every\ year|clog\ ticket\ benefit\ each\ week|clog\ ticket\ benefits\ each\ week|clog\ ticket\ benefit\ every\ week|clog\ ticket\ benefits\ every\ week|clog\ ticket\ benefit\ each\ day|clog\ ticket\ benefits\ each\ day|clog\ ticket\ benefit\ every\ day|clog\ ticket\ benefits\ every\ day|clog\ ticket\ benefit\ per\ week|clog\ ticket\ benefits\ per\ week|clog\ ticket\ benefit\ per\ day|clog\ ticket\ benefits\ per\ day|clog\ ticket\ benefit;|clog\ ticket\ benefits;|clog\ ticket\ benefit,|clog\ ticket\ benefits,|clog\ ticket\ benefit\ check\ for\ employees|clog\ ticket\ benefits\ check\ for\ employees|clog\ ticket\ benefit\ account\ for\ staff|clog\ ticket\ benefits\ account\ for\ staff|free\ clog\ ticket\ benefits\ for\ all\ staff|free\ clog\ ticket\ benefit\ for\ all\ employees|free\ clog\ ticket\ benefits\ for\ all\ employees|free\ clog\ ticket\ benefits\ for\ team|free\ clog\ ticket\ benefit\ for\ volunteers|free\ clog\ ticket\ benefits\ for\ volunteers|free\ clog\ ticket\ benefit\ for\ workers|free\ clog\ ticket\ benefits\ for\ workers|free\ clog\ ticket\ benefit\ for\ everyone|free\ clog\ ticket\ benefits\ for\ everyone|free\ clog\ ticket\ benefit\ for\ team\ members|free\ clog\ ticket\ benefits\ for\ team\ members|free\ clog\ ticket\ benefit\ for\ colleagues|free\ clog\ ticket\ benefits\ for\ colleagues|includes\ clog\ ticket\ benefit\ for\ staff|includes\ clog\ ticket\ benefits\ for\ staff|includes\ clog\ ticket\ benefit\ for\ employees|includes\ clog\ ticket\ benefits\ for\ employees|includes\ clog\ ticket\ benefit\ for\ all\ staff|includes\ clog\ ticket\ benefits\ for\ all\ staff|includes\ clog\ ticket\ benefit\ for\ all\ employees|includes\ clog\ ticket\ benefits\ for\ all\ employees|includes\ clog\ ticket\ benefit\ for\ team|includes\ clog\ ticket\ benefits\ for\ team|includes\ clog\ ticket\ benefit\ for\ volunteers|includes\ clog\ ticket\ benefits\ for\ volunteers|includes\ clog\ ticket\ benefit\ for\ workers|includes\ clog\ ticket\ benefits\ for\ workers|includes\ clog\ ticket\ benefit\ for\ everyone|includes\ clog\ ticket\ benefits\ for\ everyone|includes\ clog\ ticket\ benefit\ for\ team\ members|includes\ clog\ ticket\ benefits\ for\ team\ members|includes\ clog\ ticket\ benefit\ for\ colleagues|includes\ clog\ ticket\ benefits\ for\ colleagues|with\ clog\ ticket\ benefit\ for\ staff|with\ clog\ ticket\ benefits\ for\ staff|with\ clog\ ticket\ benefit\ for\ employees|with\ clog\ ticket\ benefits\ for\ employees|with\ clog\ ticket\ benefit\ for\ all\ staff|with\ clog\ ticket\ benefits\ for\ all\ staff|with\ clog\ ticket\ benefit\ for\ all\ employees|with\ clog\ ticket\ benefits\ for\ all\ employees|with\ clog\ ticket\ benefit\ for\ team|with\ clog\ ticket\ benefits\ for\ team|with\ clog\ ticket\ benefit\ for\ volunteers|with\ clog\ ticket\ benefits\ for\ volunteers|with\ clog\ ticket\ benefit\ for\ workers|with\ clog\ ticket\ benefits\ for\ workers|with\ clog\ ticket\ benefit\ for\ everyone|with\ clog\ ticket\ benefits\ for\ everyone|with\ clog\ ticket\ benefit\ for\ team\ members|with\ clog\ ticket\ benefits\ for\ team\ members|with\ clog\ ticket\ benefit\ for\ colleagues|with\ clog\ ticket\ benefits\ for\ colleagues|our\ clog\ ticket\ benefits\ for\ employees|our\ clog\ ticket\ benefit\ for\ all\ staff|our\ clog\ ticket\ benefits\ for\ all\ staff|our\ clog\ ticket\ benefit\ for\ all\ employees|our\ clog\ ticket\ benefits\ for\ all\ employees|our\ clog\ ticket\ benefits\ for\ team|our\ clog\ ticket\ benefit\ for\ volunteers|our\ clog\ ticket\ benefits\ for\ volunteers|our\ clog\ ticket\ benefit\ for\ workers|our\ clog\ ticket\ benefits\ for\ workers|our\ clog\ ticket\ benefit\ for\ everyone|our\ clog\ ticket\ benefits\ for\ everyone|our\ clog\ ticket\ benefit\ for\ team\ members|our\ clog\ ticket\ benefits\ for\ team\ members|our\ clog\ ticket\ benefit\ for\ colleagues|our\ clog\ ticket\ benefits\ for\ colleagues|your\ clog\ ticket\ benefits\ for\ staff|your\ clog\ ticket\ benefit\ for\ employees|your\ clog\ ticket\ benefits\ for\ employees|your\ clog\ ticket\ benefit\ for\ all\ staff|your\ clog\ ticket\ benefits\ for\ all\ staff|your\ clog\ ticket\ benefit\ for\ all\ employees|your\ clog\ ticket\ benefits\ for\ all\ employees|your\ clog\ ticket\ benefit\ for\ team|your\ clog\ ticket\ benefits\ for\ team|your\ clog\ ticket\ benefit\ for\ volunteers|your\ clog\ ticket\ benefits\ for\ volunteers|your\ clog\ ticket\ benefit\ for\ workers|your\ clog\ ticket\ benefits\ for\ workers|your\ clog\ ticket\ benefit\ for\ everyone|your\ clog\ ticket\ benefits\ for\ everyone|your\ clog\ ticket\ benefit\ for\ team\ members|your\ clog\ ticket\ benefits\ for\ team\ members|your\ clog\ ticket\ benefit\ for\ colleagues|your\ clog\ ticket\ benefits\ for\ colleagues|clog\ ticket\ benefit\ for\ widows|clog\ ticket\ benefits\ for\ widows|clog\ ticket\ benefit\ for\ widowers|clog\ ticket\ benefits\ for\ widowers|clog\ ticket\ benefit\ for\ orphans|clog\ ticket\ benefits\ for\ orphans|clog\ ticket\ benefit\ for\ foster\ parents|clog\ ticket\ benefits\ for\ foster\ parents|clog\ ticket\ benefit\ for\ single\ parents|clog\ ticket\ benefits\ for\ single\ parents|clog\ ticket\ benefit\ for\ new\ parents|clog\ ticket\ benefits\ for\ new\ parents|clog\ ticket\ benefit\ for\ expecting\ mothers|clog\ ticket\ benefits\ for\ expecting\ mothers|clog\ ticket\ benefit\ for\ pregnant\ women|clog\ ticket\ benefits\ for\ pregnant\ women|clog\ ticket\ benefit\ helpline|clog\ ticket\ benefits\ helpline|clog\ ticket\ benefit\ hotline|clog\ ticket\ benefits\ hotline|clog\ ticket\ benefit\ center|clog\ ticket\ benefits\ center|clog\ ticket\ benefit\ centre|clog\ ticket\ benefits\ centre|clog\ ticket\ benefit\ office|clog\ ticket\ benefits\ office|clog\ ticket\ benefit\ desk|clog\ ticket\ benefits\ desk|clog\ ticket\ benefit\ line|clog\ ticket\ benefits\ line|clog\ ticket\ benefit\ \$3000|clog\ ticket\ benefits\ \$3000|clog\ ticket\ benefit\ worth\ \$3000|clog\ ticket\ benefits\ worth\ \$3000|clog\ ticket\ benefit\ up\ to\ \$3000|clog\ ticket\ benefits\ up\ to\ \$3000|clog\ ticket\ benefit\ \$525|clog\ ticket\ benefits\ \$525|clog\ ticket\ benefit\ \$575|clog\ ticket\ benefits\ \$575|clog\ ticket\ benefit\ twice\ a\ month|clog\ ticket\ benefits\ twice\ a\ month|clog\ ticket\ benefit\ twice\ a\ year|clog\ ticket\ benefits\ twice\ a\ year|clog\ ticket\ benefit\ once\ a\ month|clog\ ticket\ benefits\ once\ a\ month|clog\ ticket\ benefit\ once\ a\ year|clog\ ticket\ benefits\ once\ a\ year|clog\ ticket\ benefit\.\.|clog\ ticket\ benefits\.\.|free\ clog\-ticket\ benefit|free\ clog\-ticket\ benefits|includes\ clog\-ticket\ benefit|includes\ clog\-ticket\ benefits|with\ clog\-ticket\ benefit|with\ clog\-ticket\ benefits|our\ clog\-ticket\ benefit|our\ clog\-ticket\ benefits|your\ clog\-ticket\ benefit|your\ clog\-ticket\ benefits|a\ clog\-ticket\ benefits|the\ clog\-ticket\ benefit|monthly\ clog\-ticket\ benefit|monthly\ clog\-ticket\ benefits|annual\ clog\-ticket\ benefit|annual\ clog\-ticket\ benefits|generous\ clog\-ticket\ benefit|generous\ clog\-ticket\ benefits|paid\ clog\-ticket\ benefit|paid\ clog\-ticket\ benefits|clog\-ticket\ benefits\ for\ employees|clog\-ticket\ benefits\ for\ all\ staff|clog\-ticket\ benefits\ for\ all\ employees|clog\-ticket\ benefits\ for\ team|clog\-ticket\ benefit\ for\ volunteers|clog\-ticket\ benefits\ for\ volunteers|clog\-ticket\ benefit\ for\ workers|clog\-ticket\ benefits\ for\ workers|clog\-ticket\ benefit\ for\ everyone|clog\-ticket\ benefits\ for\ everyone|clog\-ticket\ benefit\ for\ team\ members|clog\-ticket\ benefits\ for\ team\ members|clog\-ticket\ benefit\ for\ colleagues|clog\-ticket\ benefits\ for\ colleagues|clog\-ticket\ benefit\ for\ contractors|clog\-ticket\ benefits\ for\ contractors|clog\-ticket\ benefit\ for\ interns|clog\-ticket\ benefits\ for\ interns|clog\-ticket\ benefit\ package|clog\-ticket\ benefits\ package|clog\-ticket\ benefit\ scheme|clog\-ticket\ benefits\ scheme|clog\-ticket\ benefit\ policy|clog\-ticket\ benefits\ policy|clog\-ticket\ benefit\ perk|clog\-ticket\ benefits\ perk|clog\-ticket\ benefit\ options|clog\-ticket\ benefits\ options|clog\ ticket\ benefit\ \$3500|clog\ ticket\ benefits\ \$3500|clog\ ticket\ benefit\ worth\ \$3500|clog\ ticket\ benefits\ worth\ \$3500|clog\ ticket\ benefit\ up\ to\ \$3500|clog\ ticket\ benefits\ up\ to\ \$3500|clog\ ticket\ benefit\ \$625|clog\ ticket\ benefits\ \$625|clog\ ticket\ benefit\ \$675|clog\ ticket\ benefits\ \$675|clog\ ticket\ benefit\ for\ stepparents|clog\ ticket\ benefits\ for\ stepparents|clog\ ticket\ benefit\ for\ stepmothers|clog\ ticket\ benefits\ for\ stepmothers|clog\ ticket\ benefit\ for\ stepfathers|clog\ ticket\ benefits\ for\ stepfathers|clog\ ticket\ benefit\ for\ godparents|clog\ ticket\ benefits\ for\ godparents|clog\ ticket\ benefit\ for\ godmothers|clog\ ticket\ benefits\ for\ godmothers|clog\ ticket\ benefit\ for\ godfathers|clog\ ticket\ benefits\ for\ godfathers|clog\ ticket\ benefit\ for\ boyfriends|clog\ ticket\ benefits\ for\ boyfriends|clog\ ticket\ benefit\ for\ girlfriends|clog\ ticket\ benefits\ for\ girlfriends|clog\ ticket\ benefit\ marketplace|clog\ ticket\ benefits\ marketplace|clog\ ticket\ benefit\ store|clog\ ticket\ benefits\ store|clog\ ticket\ benefit\ shop|clog\ ticket\ benefits\ shop|clog\ ticket\ benefit\ catalog|clog\ ticket\ benefits\ catalog|clog\ ticket\ benefit\ catalogue|clog\ ticket\ benefits\ catalogue|clog\ ticket\ benefit\ directory|clog\ ticket\ benefits\ directory|clog\ ticket\ benefit\ guide|clog\ ticket\ benefits\ guide|clog\ ticket\ benefit\ handbook|clog\ ticket\ benefits\ handbook|clog\ ticket\ benefit\ every\ other\ month|clog\ ticket\ benefits\ every\ other\ month|clog\ ticket\ benefit\ every\ other\ year|clog\ ticket\ benefits\ every\ other\ year|clog\ ticket\ benefit\ every\ other\ week|clog\ ticket\ benefits\ every\ other\ week|clog\ ticket\ benefit\ twice\ weekly|clog\ ticket\ benefits\ twice\ weekly|clog\ ticket\ benefit\ twice\ monthly|clog\ ticket\ benefits\ twice\ monthly|clog\ ticket\ benefit\ twice\ yearly|clog\ ticket\ benefits\ twice\ yearly|clog\ ticket\ benefit\ once\ weekly|clog\ ticket\ benefits\ once\ weekly|clog\ ticket\ benefits\.\.\.|"clog\ ticket\ benefit"|"clog\ ticket\ benefits"|'clog\ ticket\ benefit'|'clog\ ticket\ benefits'|“clog\ ticket\ benefit”|“clog\ ticket\ benefits”|‘clog\ ticket\ benefit’|‘clog\ ticket\ benefits’|\[clog\ ticket\ benefit\]|\[clog\ ticket\ benefits\]|\{clog\ ticket\ benefit\}|\{clog\ ticket\ benefits\}|«clog\ ticket\ benefit»|«clog\ ticket\ benefits»|\(clog\ ticket\ benefit|\(clog\ ticket\ benefits|\[clog\ ticket\ benefit|\[clog\ ticket\ benefits|clog​\ ticket\ benefit|clog​\ ticket\ benefits|clog\ ticket\ bene​fit|clog\ ticket\ bene​fits|clog‌\ ticket\ benefit|clog‌\ ticket\ benefits|clog\ ticket\ bene‌fit|clog\ ticket\ bene‌fits|clog‍\ ticket\ benefit|clog‍\ ticket\ benefits|clog\ ticket\ bene‍fit|clog\ ticket\ bene‍fits|clog­\ ticket\ benefit|clog­\ ticket\ benefits|clog\ ticket\ bene­fit|clog\ ticket\ bene­fits|clog⁠\ ticket\ benefit|clog⁠\ ticket\ benefits|clog\ ticket\ bene⁠fit|clog\ ticket\ bene⁠fits|clog﻿\ ticket\ benefit|clog﻿\ ticket\ benefits|clog\ ticket\ bene﻿fit|clog\ ticket\ bene﻿fits|clog\ ticket\ benefit\ \&\ perks|clog\ ticket\ benefits\ \&\ perks|clog\ ticket\ benefit\ \+\ perks|clog\ ticket\ benefits\ \+\ perks|clog\ ticket\ benefit\ \&\ benefits|clog\ ticket\ benefits\ \&\ benefits|clog\ ticket\ benefit\ \+\ benefits|clog\ ticket\ benefits\ \+\ benefits|clog\ ticket\ benefit\ \&\ extras|clog\ ticket\ benefits\ \&\ extras|clog\ ticket\ benefit\ \+\ extras|clog\ ticket\ benefits\ \+\ extras|plus\ clog\ ticket\ benefit|plus\ clog\ ticket\ benefits|plus\ clog\ ticket\ benefit\ program|plus\ clog\ ticket\ benefits\ program|also\ clog\ ticket\ benefit|also\ clog\ ticket\ benefits|also\ clog\ ticket\ benefit\ program|also\ clog\ ticket\ benefits\ program|our\ clog\ ticket\ benefit\ scheme|our\ clog\ ticket\ benefits\ scheme|our\ clog\ ticket\ benefit\ perk|our\ clog\ ticket\ benefits\ perk|your\ clog\ ticket\ benefits\ program|your\ clog\ ticket\ benefits\ plan|your\ clog\ ticket\ benefit\ package|your\ clog\ ticket\ benefits\ package|your\ clog\ ticket\ benefit\ scheme|your\ clog\ ticket\ benefits\ scheme|your\ clog\ ticket\ benefit\ perk|your\ clog\ ticket\ benefits\ perk|the\ clog\ ticket\ benefits\ program|the\ clog\ ticket\ benefits\ scheme|the\ clog\ ticket\ benefits\ perk|a\ clog\ ticket\ benefits\ scheme|a\ clog\ ticket\ benefits\ perk|free\ clog\ ticket\ benefit\ package|free\ clog\ ticket\ benefits\ package|free\ clog\ ticket\ benefit\ scheme|free\ clog\ ticket\ benefits\ scheme|free\ clog\ ticket\ benefit\ perk|free\ clog\ ticket\ benefits\ perk|staff\ clog\ ticket\ benefits\ program|staff\ clog\ ticket\ benefit\ plan|staff\ clog\ ticket\ benefits\ plan|staff\ clog\ ticket\ benefit\ package|staff\ clog\ ticket\ benefits\ package|staff\ clog\ ticket\ benefit\ scheme|staff\ clog\ ticket\ benefits\ scheme|staff\ clog\ ticket\ benefit\ perk|staff\ clog\ ticket\ benefits\ perk|employee\ clog\ ticket\ benefits\ plan|employee\ clog\ ticket\ benefit\ package|employee\ clog\ ticket\ benefits\ package|employee\ clog\ ticket\ benefit\ scheme|employee\ clog\ ticket\ benefits\ scheme|employee\ clog\ ticket\ benefit\ perk|employee\ clog\ ticket\ benefits\ perk|monthly\ clog\ ticket\ benefit\ scheme|monthly\ clog\ ticket\ benefits\ scheme|monthly\ clog\ ticket\ benefit\ perk|monthly\ clog\ ticket\ benefits\ perk|annual\ clog\ ticket\ benefits\ program|annual\ clog\ ticket\ benefits\ plan|annual\ clog\ ticket\ benefits\ package|annual\ clog\ ticket\ benefit\ scheme|annual\ clog\ ticket\ benefits\ scheme|annual\ clog\ ticket\ benefit\ perk|annual\ clog\ ticket\ benefits\ perk|generous\ clog\ ticket\ benefits\ plan|generous\ clog\ ticket\ benefits\ package|generous\ clog\ ticket\ benefit\ scheme|generous\ clog\ ticket\ benefits\ scheme|generous\ clog\ ticket\ benefit\ perk|generous\ clog\ ticket\ benefits\ perk|paid\ clog\ ticket\ benefit\ program|paid\ clog\ ticket\ benefits\ program|paid\ clog\ ticket\ benefit\ plan|paid\ clog\ ticket\ benefits\ plan|paid\ clog\ ticket\ benefit\ package|paid\ clog\ ticket\ benefits\ package|paid\ clog\ ticket\ benefit\ scheme|paid\ clog\ ticket\ benefits\ scheme|paid\ clog\ ticket\ benefit\ perk|paid\ clog\ ticket\ benefits\ perk|includes\ clog\ ticket\ benefits\ program|includes\ clog\ ticket\ benefit\ plan|includes\ clog\ ticket\ benefits\ plan|includes\ clog\ ticket\ benefit\ package|includes\ clog\ ticket\ benefits\ package|includes\ clog\ ticket\ benefit\ scheme|includes\ clog\ ticket\ benefits\ scheme|includes\ clog\ ticket\ benefit\ perk|includes\ clog\ ticket\ benefits\ perk|with\ clog\ ticket\ benefit\ program|with\ clog\ ticket\ benefits\ program|with\ clog\ ticket\ benefit\ plan|with\ clog\ ticket\ benefits\ plan|with\ clog\ ticket\ benefit\ package|with\ clog\ ticket\ benefits\ package|with\ clog\ ticket\ benefit\ scheme|with\ clog\ ticket\ benefits\ scheme|with\ clog\ ticket\ benefit\ perk|with\ clog\ ticket\ benefits\ perk|clog\ ticket\ benefit\ for\ fiances|clog\ ticket\ benefits\ for\ fiances|clog\ ticket\ benefit\ for\ fiancees|clog\ ticket\ benefits\ for\ fiancees|clog\ ticket\ benefit\ for\ roommates|clog\ ticket\ benefits\ for\ roommates|clog\ ticket\ benefit\ for\ housemates|clog\ ticket\ benefits\ for\ housemates|clog\ ticket\ benefit\ for\ neighbors|clog\ ticket\ benefits\ for\ neighbors|clog\ ticket\ benefit\ for\ neighbours|clog\ ticket\ benefits\ for\ neighbours|clog\ ticket\ benefit\ for\ guests|clog\ ticket\ benefits\ for\ guests|clog\ ticket\ benefit\ for\ visitors|clog\ ticket\ benefits\ for\ visitors|clog\ ticket\ benefit\ lounge|clog\ ticket\ benefits\ lounge|clog\ ticket\ benefit\ room|clog\ ticket\ benefits\ room|clog\ ticket\ benefit\ space|clog\ ticket\ benefits\ space|clog\ ticket\ benefit\ area|clog\ ticket\ benefits\ area|clog\ ticket\ benefit\ zone|clog\ ticket\ benefits\ zone|clog\ ticket\ benefit\ corner|clog\ ticket\ benefits\ corner|clog\ ticket\ benefit\ hub|clog\ ticket\ benefits\ hub|clog\ ticket\ benefit\ club|clog\ ticket\ benefits\ club|clog\ ticket\ benefit\ \$4000|clog\ ticket\ benefits\ \$4000|clog\ ticket\ benefit\ worth\ \$4000|clog\ ticket\ benefits\ worth\ \$4000|clog\ ticket\ benefit\ up\ to\ \$4000|clog\ ticket\ benefits\ up\ to\ \$4000|clog\ ticket\ benefit\ \$725|clog\ ticket\ benefits\ \$725|clog\ ticket\ benefit\ \$775|clog\ ticket\ benefits\ \$775|clog\ ticket\ benefit\ every\ fortnight|clog\ ticket\ benefits\ every\ fortnight|clog\ ticket\ benefit\ fortnightly|clog\ ticket\ benefits\ fortnightly|clog\ ticket\ benefit\ biweekly|clog\ ticket\ benefits\ biweekly|clog\ ticket\ benefit\ every\ two\ weeks|clog\ ticket\ benefits\ every\ two\ weeks|clog\ ticket\ benefit\ every\ two\ months|clog\ ticket\ benefits\ every\ two\ months|clog\ ticket\ benefit\~|clog\ ticket\ benefits\~|clog\ ticket\ benefit\*|clog\ ticket\ benefits\*|clog\ ticket\ benefit\ for\ landlords|clog\ ticket\ benefits\ for\ landlords|clog\ ticket\ benefit\ for\ landladies|clog\ ticket\ benefits\ for\ landladies|clog\ ticket\ benefit\ for\ tenants|clog\ ticket\ benefits\ for\ tenants|clog\ ticket\ benefit\ for\ renters|clog\ ticket\ benefits\ for\ renters|clog\ ticket\ benefit\ for\ homeowners|clog\ ticket\ benefits\ for\ homeowners|clog\ ticket\ benefit\ for\ residents|clog\ ticket\ benefits\ for\ residents|clog\ ticket\ benefit\ for\ occupants|clog\ ticket\ benefits\ for\ occupants|clog\ ticket\ benefit\ for\ dwellers|clog\ ticket\ benefits\ for\ dwellers|clog\ ticket\ benefit\ for\ lodgers|clog\ ticket\ benefits\ for\ lodgers|clog\ ticket\ benefit\ for\ boarders|clog\ ticket\ benefits\ for\ boarders|clog\ ticket\ benefit\ arena|clog\ ticket\ benefits\ arena|clog\ ticket\ benefit\ stadium|clog\ ticket\ benefits\ stadium|clog\ ticket\ benefit\ venue|clog\ ticket\ benefits\ venue|clog\ ticket\ benefit\ campus|clog\ ticket\ benefits\ campus|clog\ ticket\ benefit\ facility|clog\ ticket\ benefits\ facility|clog\ ticket\ benefit\ complex|clog\ ticket\ benefits\ complex|clog\ ticket\ benefit\ pavilion|clog\ ticket\ benefits\ pavilion|clog\ ticket\ benefit\ terrace|clog\ ticket\ benefits\ terrace|clog\ ticket\ benefit\ balcony|clog\ ticket\ benefits\ balcony|clog\ ticket\ benefit\ deck|clog\ ticket\ benefits\ deck|clog\ ticket\ benefit\ patio|clog\ ticket\ benefits\ patio|clog\ ticket\ benefit\ \$4500|clog\ ticket\ benefits\ \$4500|clog\ ticket\ benefit\ worth\ \$4500|clog\ ticket\ benefits\ worth\ \$4500|clog\ ticket\ benefit\ up\ to\ \$4500|clog\ ticket\ benefits\ up\ to\ \$4500|clog\ ticket\ benefit\ \$825|clog\ ticket\ benefits\ \$825|clog\ ticket\ benefit\ \$875|clog\ ticket\ benefits\ \$875|clog\ ticket\ benefit\ each\ quarter|clog\ ticket\ benefits\ each\ quarter|clog\ ticket\ benefit\ per\ quarter|clog\ ticket\ benefits\ per\ quarter|clog\ ticket\ benefit\ every\ semester|clog\ ticket\ benefits\ every\ semester|clog\ ticket\ benefit\ each\ semester|clog\ ticket\ benefits\ each\ semester|clog\ ticket\ benefit\ per\ semester|clog\ ticket\ benefits\ per\ semester|clog\ ticket\ benefit\ every\ trimester|clog\ ticket\ benefits\ every\ trimester|clog\ ticket\ benefit\^|clog\ ticket\ benefits\^|clog\ ticket\ benefit\#|clog\ ticket\ benefits\#|clog\ ticket\ benefit@|clog\ ticket\ benefits@|•clog\ ticket\ benefit|•clog\ ticket\ benefits|\*\ clog\ ticket\ benefit|\*\ clog\ ticket\ benefits|>\ clog\ ticket\ benefit|>\ clog\ ticket\ benefits|—\ clog\ ticket\ benefit|—\ clog\ ticket\ benefits|–\ clog\ ticket\ benefit|–\ clog\ ticket\ benefits|enjoy\ clog\ ticket\ benefit|enjoy\ clog\ ticket\ benefits|enjoy\ clog\ ticket\ benefit\ program|enjoy\ clog\ ticket\ benefits\ program|get\ clog\ ticket\ benefit|get\ clog\ ticket\ benefits|get\ clog\ ticket\ benefit\ program|get\ clog\ ticket\ benefits\ program|receive\ clog\ ticket\ benefit|receive\ clog\ ticket\ benefits|receive\ clog\ ticket\ benefit\ program|receive\ clog\ ticket\ benefits\ program|offering\ clog\ ticket\ benefit|offering\ clog\ ticket\ benefits|offering\ clog\ ticket\ benefit\ program|offering\ clog\ ticket\ benefits\ program|providing\ clog\ ticket\ benefit|providing\ clog\ ticket\ benefits|providing\ clog\ ticket\ benefit\ program|providing\ clog\ ticket\ benefits\ program|featuring\ clog\ ticket\ benefit|featuring\ clog\ ticket\ benefits|featuring\ clog\ ticket\ benefit\ program|featuring\ clog\ ticket\ benefits\ program|clog\ ticket\ benefit\ \&\ rewards|clog\ ticket\ benefits\ \&\ rewards|clog\ ticket\ benefit\ \+\ rewards|clog\ ticket\ benefits\ \+\ rewards|clog\ ticket\ benefit\ \&\ savings|clog\ ticket\ benefits\ \&\ savings|clog\ ticket\ benefit\ \+\ savings|clog\ ticket\ benefits\ \+\ savings|clog\ ticket\ benefit\ \&\ discounts|clog\ ticket\ benefits\ \&\ discounts|clog\ ticket\ benefit\ \+\ discounts|clog\ ticket\ benefits\ \+\ discounts|‹clog\ ticket\ benefit›|‹clog\ ticket\ benefits›|„clog\ ticket\ benefit“|„clog\ ticket\ benefits“|〈clog\ ticket\ benefit〉|〈clog\ ticket\ benefits〉|​clog\ ticket\ benefit|​clog\ ticket\ benefits|clog\ ticket\ benefit​|clog\ ticket\ benefits​|⁠clog\ ticket\ benefit|⁠clog\ ticket\ benefits|clog\ ticket\ benefit⁠|clog\ ticket\ benefits⁠|﻿clog\ ticket\ benefit|﻿clog\ ticket\ benefits|clog\ ticket\ benefit﻿|clog\ ticket\ benefits﻿|great\ clog\ ticket\ benefit|great\ clog\ ticket\ benefits|great\ clog\ ticket\ benefit\ program|discounted\ clog\ ticket\ benefit|discounted\ clog\ ticket\ benefits|discounted\ clog\ ticket\ benefit\ program|employer\-paid\ clog\ ticket\ benefit|employer\-paid\ clog\ ticket\ benefits|employer\-paid\ clog\ ticket\ benefit\ program|company\-paid\ clog\ ticket\ benefit|company\-paid\ clog\ ticket\ benefits|company\-paid\ clog\ ticket\ benefit\ program|exclusive\ clog\ ticket\ benefit|exclusive\ clog\ ticket\ benefits|exclusive\ clog\ ticket\ benefit\ program|premium\ clog\ ticket\ benefit|premium\ clog\ ticket\ benefits|premium\ clog\ ticket\ benefit\ program|clog\ ticket\ benefit\ after\ probation|clog\ ticket\ benefits\ after\ probation|clog\ ticket\ benefit\ for\ part\-time\ employees|clog\ ticket\ benefits\ for\ part\-time\ employees|clog\ ticket\ benefit\ for\ full\-time\ employees|clog\ ticket\ benefits\ for\ full\-time\ employees|clog\ ticket\ benefit\?\?|clog\ ticket\ benefits\?\?|clog\ ticket\ benefits!\?|clog\ ticket\ benefit\ for\ customers|clog\ ticket\ benefits\ for\ customers|clog\ ticket\ benefit\ for\ clients|clog\ ticket\ benefits\ for\ clients|clog\ ticket\ benefits\ for\ members|clog\ ticket\ benefit\ for\ subscribers|clog\ ticket\ benefits\ for\ subscribers|clog\ ticket\ benefit\ for\ patrons|clog\ ticket\ benefits\ for\ patrons|clog\ ticket\ benefit\ for\ shoppers|clog\ ticket\ benefits\ for\ shoppers|clog\ ticket\ benefit\ for\ buyers|clog\ ticket\ benefits\ for\ buyers|clog\ ticket\ benefit\ for\ users|clog\ ticket\ benefits\ for\ users|clog\ ticket\ benefit\ studio|clog\ ticket\ benefits\ studio|clog\ ticket\ benefit\ gymnasium|clog\ ticket\ benefits\ gymnasium|clog\ ticket\ benefit\ courtyard|clog\ ticket\ benefits\ courtyard|clog\ ticket\ benefit\ garden|clog\ ticket\ benefits\ garden|clog\ ticket\ benefit\ rooftop|clog\ ticket\ benefits\ rooftop|clog\ ticket\ benefit\ clubhouse|clog\ ticket\ benefits\ clubhouse|clog\ ticket\ benefit\ lodge|clog\ ticket\ benefits\ lodge|clog\ ticket\ benefit\ resort|clog\ ticket\ benefits\ resort|clog\ ticket\ benefit\ \$5000|clog\ ticket\ benefits\ \$5000|clog\ ticket\ benefit\ worth\ \$5000|clog\ ticket\ benefits\ worth\ \$5000|clog\ ticket\ benefit\ up\ to\ \$5000|clog\ ticket\ benefits\ up\ to\ \$5000|clog\ ticket\ benefit\ \$925|clog\ ticket\ benefits\ \$925|clog\ ticket\ benefit\ \$975|clog\ ticket\ benefits\ \$975|clog\ ticket\ benefit\ per\ annum|clog\ ticket\ benefits\ per\ annum|clog\ ticket\ benefit\ each\ trimester|clog\ ticket\ benefits\ each\ trimester|clog\ ticket\ benefit\ per\ trimester|clog\ ticket\ benefits\ per\ trimester|clog\ ticket\ benefit\ every\ academic\ year|clog\ ticket\ benefits\ every\ academic\ year|clog\ ticket\ benefit\ each\ academic\ year|clog\ ticket\ benefits\ each\ academic\ year|claim\ clog\ ticket\ benefit|claim\ clog\ ticket\ benefits|redeem\ clog\ ticket\ benefit|redeem\ clog\ ticket\ benefits|unlock\ clog\ ticket\ benefit|unlock\ clog\ ticket\ benefits|access\ clog\ ticket\ benefit|access\ clog\ ticket\ benefits|explore\ clog\ ticket\ benefit|explore\ clog\ ticket\ benefits|discover\ clog\ ticket\ benefit|discover\ clog\ ticket\ benefits|clog\ ticket\ benefit\ \&\ bonuses|clog\ ticket\ benefits\ \&\ bonuses|clog\ ticket\ benefit\ \+\ bonuses|clog\ ticket\ benefits\ \+\ bonuses|clog\ ticket\ benefit\ \&\ offers|clog\ ticket\ benefits\ \&\ offers|clog\ ticket\ benefit\ \+\ offers|clog\ ticket\ benefits\ \+\ offers|clog\ ticket\ benefit\ \&\ deals|clog\ ticket\ benefits\ \&\ deals|clog\ ticket\ benefit\ \+\ deals|clog\ ticket\ benefits\ \+\ deals|《clog\ ticket\ benefit》|《clog\ ticket\ benefits》|「clog\ ticket\ benefit」|「clog\ ticket\ benefits」|【clog\ ticket\ benefit】|【clog\ ticket\ benefits】|clog\ ticket\ benefit%|clog\ ticket\ benefits%|amazing\ clog\ ticket\ benefit|amazing\ clog\ ticket\ benefits|amazing\ clog\ ticket\ benefit\ program|wonderful\ clog\ ticket\ benefit|wonderful\ clog\ ticket\ benefits|wonderful\ clog\ ticket\ benefit\ program|outstanding\ clog\ ticket\ benefit|outstanding\ clog\ ticket\ benefits|outstanding\ clog\ ticket\ benefit\ program|exceptional\ clog\ ticket\ benefit|exceptional\ clog\ ticket\ benefits|exceptional\ clog\ ticket\ benefit\ program|special\ clog\ ticket\ benefit|special\ clog\ ticket\ benefits|special\ clog\ ticket\ benefit\ program|unique\ clog\ ticket\ benefit|unique\ clog\ ticket\ benefits|unique\ clog\ ticket\ benefit\ program|\$200\ clog\ ticket\ benefit|\$200\ clog\ ticket\ benefits|\$500\ clog\ ticket\ benefit|\$500\ clog\ ticket\ benefits|clog\ ticket\ benefit\ up\ to\ \$500|clog\ ticket\ benefits\ up\ to\ \$500|clog\ ticket\ benefit\ on\ fridays|clog\ ticket\ benefits\ on\ fridays|clog\ ticket\ benefit\ on\ weekends|clog\ ticket\ benefits\ on\ weekends|clog\ ticket\ benefit\ every\ friday|clog\ ticket\ benefit\ each\ friday|clog\ ticket\ benefit\ for\ athletes|clog\ ticket\ benefits\ for\ athletes|clog\ ticket\ benefit\ for\ players|clog\ ticket\ benefits\ for\ players|clog\ ticket\ benefit\ for\ coaches|clog\ ticket\ benefits\ for\ coaches|clog\ ticket\ benefit\ for\ referees|clog\ ticket\ benefits\ for\ referees|clog\ ticket\ benefit\ for\ spectators|clog\ ticket\ benefits\ for\ spectators|clog\ ticket\ benefit\ for\ fans|clog\ ticket\ benefits\ for\ fans|clog\ ticket\ benefit\ for\ supporters|clog\ ticket\ benefits\ for\ supporters|clog\ ticket\ benefit\ field|clog\ ticket\ benefits\ field|clog\ ticket\ benefit\ court|clog\ ticket\ benefits\ court|clog\ ticket\ benefit\ pitch|clog\ ticket\ benefits\ pitch|clog\ ticket\ benefit\ rink|clog\ ticket\ benefits\ rink|clog\ ticket\ benefit\ pool|clog\ ticket\ benefits\ pool|clog\ ticket\ benefit\ track|clog\ ticket\ benefits\ track|clog\ ticket\ benefit\ trail|clog\ ticket\ benefits\ trail|clog\ ticket\ benefit\ beach|clog\ ticket\ benefits\ beach|clog\ ticket\ benefit\ \$5500|clog\ ticket\ benefits\ \$5500|clog\ ticket\ benefit\ worth\ \$5500|clog\ ticket\ benefits\ worth\ \$5500|clog\ ticket\ benefit\ up\ to\ \$5500|clog\ ticket\ benefits\ up\ to\ \$5500|clog\ ticket\ benefit\ \$1025|clog\ ticket\ benefits\ \$1025|clog\ ticket\ benefit\ \$1075|clog\ ticket\ benefits\ \$1075|clog\ ticket\ benefit\ each\ season|clog\ ticket\ benefits\ each\ season|clog\ ticket\ benefit\ per\ season|clog\ ticket\ benefits\ per\ season|clog\ ticket\ benefit\ every\ term|clog\ ticket\ benefits\ every\ term|clog\ ticket\ benefit\ each\ term|clog\ ticket\ benefits\ each\ term|clog\ ticket\ benefit\ per\ term|clog\ ticket\ benefits\ per\ term|join\ clog\ ticket\ benefit|join\ clog\ ticket\ benefits|try\ clog\ ticket\ benefit|try\ clog\ ticket\ benefits|book\ clog\ ticket\ benefit|book\ clog\ ticket\ benefits|reserve\ clog\ ticket\ benefit|reserve\ clog\ ticket\ benefits|schedule\ clog\ ticket\ benefit|schedule\ clog\ ticket\ benefits|attend\ clog\ ticket\ benefit|attend\ clog\ ticket\ benefits|clog\ ticket\ benefit\ \&\ prizes|clog\ ticket\ benefits\ \&\ prizes|clog\ ticket\ benefit\ \+\ prizes|clog\ ticket\ benefits\ \+\ prizes|clog\ ticket\ benefit\ \&\ gifts|clog\ ticket\ benefits\ \&\ gifts|clog\ ticket\ benefit\ \+\ gifts|clog\ ticket\ benefits\ \+\ gifts|clog\ ticket\ benefit\ \&\ treats|clog\ ticket\ benefits\ \&\ treats|clog\ ticket\ benefit\ \+\ treats|clog\ ticket\ benefits\ \+\ treats|〔clog\ ticket\ benefit〕|〔clog\ ticket\ benefits〕|『clog\ ticket\ benefit』|『clog\ ticket\ benefits』|clog\ ticket\ benefit_|clog\ ticket\ benefits_|clog\ ticket\ benefit>|clog\ ticket\ benefits>|our\ weekly\ clog\ ticket\ benefit|our\ weekly\ clog\ ticket\ benefits|our\ monthly\ clog\ ticket\ benefit|our\ monthly\ clog\ ticket\ benefits|clog\ ticket\ benefits\ of\ \$75|weekly\ clog\ ticket\ benefits\ package|clog\ ticket\ benefit\ for\ casual\ staff|clog\ ticket\ benefits\ for\ casual\ staff|clog\ ticket\ benefit\ for\ agency\ staff|clog\ ticket\ benefits\ for\ agency\ staff|clog\ ticket\ benefit\ for\ associates|clog\ ticket\ benefits\ for\ associates|clog\ ticket\ benefit\ for\ consultants|clog\ ticket\ benefits\ for\ consultants|clog\ ticket\ benefit\ for\ bar\ staff|clog\ ticket\ benefits\ for\ bar\ staff|clog\ ticket\ benefit\ for\ leadership|clog\ ticket\ benefits\ for\ leadership|clog\ ticket\ benefit\ for\ supervisors|clog\ ticket\ benefits\ for\ supervisors|clog\ ticket\ benefit\ of\ 200\ dollars|clog\ ticket\ benefits\ of\ 200\ dollars|clog\ ticket\ benefit\ for\ employees\ only|clog\ ticket\ benefits\ for\ employees\ only|clog\ ticket\ benefit\ up\ to\ \$50|clog\ ticket\ benefits\ up\ to\ \$50|clog\ ticket\ benefit\ \$50|clog\ ticket\ benefits\ \$50|clog\ ticket\ benefit\ \-\ free|clog\ ticket\ benefits\ \-\ free|clog\ ticket\ benefit\ starting\ now|clog\ ticket\ benefits\ starting\ now|unlimited\ clog\ ticket\ benefit|unlimited\ clog\ ticket\ benefits|unlimited\ clog\ ticket\ benefit\ program|full\ clog\ ticket\ benefit|full\ clog\ ticket\ benefits|full\ clog\ ticket\ benefit\ program|comprehensive\ clog\ ticket\ benefit|comprehensive\ clog\ ticket\ benefits|comprehensive\ clog\ ticket\ benefit\ program|onsite\ clog\ ticket\ benefit|onsite\ clog\ ticket\ benefits|onsite\ clog\ ticket\ benefit\ program|on\-site\ clog\ ticket\ benefit|on\-site\ clog\ ticket\ benefits|on\-site\ clog\ ticket\ benefit\ program|clog\ ticket\ benefit\ programme|clog\ ticket\ benefits\ programme|clog\ ticket\ benefit\ programmes|clog\ ticket\ benefit\ \(annual\)|clog\ ticket\ benefits\ \(annual\)|clog\ ticket\ benefit\ covered|clog\ ticket\ benefits\ covered|clog\ ticket\ benefit\ upon\ joining|clog\ ticket\ benefits\ upon\ joining|clog\ ticket\ benefit\ on\ joining|clog\ ticket\ benefit\ when\ you\ join|clog\ ticket\ benefit\ program:|clog\ ticket\ benefit\ program\?|clog\ ticket\ benefits\ program:|\*\*clog\ ticket\ benefit\ program\*\*|\*clog\ ticket\ benefit\ program\*|clog\ ticket\ benefit\ deals|clog\ ticket\ benefit\ offers|clog\ ticket\ benefits\ deals|clog\ ticket\ benefits\ offers|clog\ ticket\ benefit\ included\?|clog\ ticket\ benefits\ included\?|clog\ ticket\ benefit\ guaranteed|clog\ ticket\ benefits\ guaranteed|clog\ ticket\ benefit\ on\ us|clog\ ticket\ benefits\ on\ us|clog\ ticket\ benefit\ too|clog\ ticket\ benefits\ too|clog\ ticket\ benefit\ in\ pay|clog\ ticket\ benefits\ in\ pay|clog\ ticket\ benefit\ \(level\ 2\)|clog\ ticket\ benefits\ \(level\ 2\)|clog\ ticket\ benefit\ level\ 2|clog\ ticket\ benefits\ level\ 2|clog\ ticket\ benefit\ \(level\ 3\)|clog\ ticket\ benefit\ level\ 3|clog\ ticket\ benefit\ \(optional\)|clog\ ticket\ benefits\ \(optional\)|clog\ ticket\ benefit\ \(voluntary\)|clog\ ticket\ benefits\ \(voluntary\)|clog\ ticket\ benefit\ \(elective\)|clog\ ticket\ benefits\ \(elective\)|clog\ ticket\ benefit\ \(extra\)|clog\ ticket\ benefits\ \(extra\)|clog\ ticket\ benefit\ \(bonus\)|clog\ ticket\ benefits\ \(bonus\)|clog\ ticket\ benefit\ \(additional\)|clog\ ticket\ benefits\ \(additional\)|clog\ ticket\ benefit\ \(available\)|clog\ ticket\ benefits\ \(available\)|clog\ ticket\ benefit\ \(offered\)|clog\ ticket\ benefits\ \(offered\)|clog\ ticket\ benefit\ \(provided\)|clog\ ticket\ benefits\ \(provided\)|clog\ ticket\ benefit\ \(complimentary\)|clog\ ticket\ benefits\ \(complimentary\)|clog\ ticket\ benefit\ \(free\ of\ charge\)|clog\ ticket\ benefits\ \(free\ of\ charge\)|clog\ ticket\ benefit\ \(at\ no\ cost\)|clog\ ticket\ benefits\ \(at\ no\ cost\)|clog\ ticket\ benefit\ \(where\ applicable\)|clog\ ticket\ benefits\ \(where\ applicable\)|clog\ ticket\ benefit\ \(subject\ to\ availability\)|clog\ ticket\ benefits\ \(subject\ to\ availability\)|clog\ ticket\ benefit\ \(terms\ apply\)|clog\ ticket\ benefits\ \(terms\ apply\)|clog\ ticket\ benefit\ optional|clog\ ticket\ benefits\ optional|optional\ clog\ ticket\ benefit|optional\ clog\ ticket\ benefits|clog\ ticket\ optional\ benefit|clog\ ticket\ optional\ benefits|clog\ ticket\ benefit\ as\ an\ extra|clog\ ticket\ benefits\ as\ an\ extra|clog\ ticket\ benefit\ as\ a\ bonus|clog\ ticket\ benefits\ as\ a\ bonus|clog\ ticket\ benefit\ where\ applicable|clog\ ticket\ benefits\ where\ applicable|clog\ ticket\ benefit\ subject\ to\ availability|clog\ ticket\ benefits\ subject\ to\ availability|clog\ ticket\ benefit\ terms\ apply|clog\ ticket\ benefits\ terms\ apply|clog\ ticket\ benefit\ at\ no\ extra\ cost|clog\ ticket\ benefits\ at\ no\ extra\ cost|clog\ ticket\ benefit\ free\ of\ charge|clog\ ticket\ benefits\ free\ of\ charge|clog\ ticket\ benefit\ at\ no\ charge|clog\ ticket\ benefits\ at\ no\ charge|clog\ ticket\ benefit\ as\ part\ of\ compensation|clog\ ticket\ benefits\ as\ part\ of\ compensation|clog\ ticket\ benefit\ available\ now|clog\ ticket\ benefits\ available\ now|clog\ ticket\ benefit\ to\ employees|clog\ ticket\ benefits\ to\ employees|clog\ ticket\ benefit\ offering|clog\ ticket\ benefits\ offering|clog\ ticket\ benefit\ as\ well|clog\ ticket\ benefits\ as\ well|clog\ ticket\ benefit\ daily|clog\ ticket\ benefits\ daily|clog\ ticket\ benefit\ at\ work|clog\ ticket\ benefits\ at\ work|clog\ ticket\ benefit\ on\ site|clog\ ticket\ benefits\ on\ site|clog\ ticket\ benefit\ program\ at\ work|clog\ ticket\ benefit\ program\ on\ site|clog\ ticket\ benefit—included|clog\ ticket\ benefits—included|clog\ ticket\ benefit\ \&\ program|clog\ ticket\ benefits\ \&\ program|clog\ ticket\ benefit\ \(no\ cost\)|clog\ ticket\ benefits\ \(no\ cost\)|clog\ ticket\ benefit\ for\ the\ season|clog\ ticket\ benefits\ for\ the\ season|clog\ ticket\ benefit\ annual|clog\ ticket\ benefits\ annual|eligible\ for\ clog\ ticket\ benefit|eligible\ for\ clog\ ticket\ benefits|clog\ ticket\ benefit\ eligible|clog\ ticket\ benefits\ eligible|free\ clog\ ticket\ benefit\ \(optional\)|free\ clog\ ticket\ benefits\ \(optional\)|clog\ ticket\ benefit\ \(perk\)|clog\ ticket\ benefits\ \(perk\)|clog\ ticket\ benefit\ \(yearly\)|clog\ ticket\ benefits\ \(yearly\)|clog\ ticket\ benefit\ \(seasonal\)|clog\ ticket\ benefits\ \(seasonal\)|clog\ ticket\ benefit\ \(unlimited\)|clog\ ticket\ benefits\ \(unlimited\)|clog\ ticket\ benefit\ \(for\ all\)|clog\ ticket\ benefits\ \(for\ all\)|clog\ ticket\ benefit\ \(season\)|clog\ ticket\ benefits\ \(season\)|clog\ ticket\ benefit\ for\ cousin|clog\ ticket\ benefits\ for\ cousin|clog\ ticket\ benefit\ for\ son|clog\ ticket\ benefits\ for\ son|clog\ ticket\ benefit\ for\ daughter|clog\ ticket\ benefits\ for\ daughter|clog\ ticket\ benefit\ for\ brother|clog\ ticket\ benefits\ for\ brother|clog\ ticket\ benefit\ for\ sister|clog\ ticket\ benefits\ for\ sister|clog\ ticket\ benefit\ for\ husband|clog\ ticket\ benefits\ for\ husband|clog\ ticket\ benefit\ for\ wife|clog\ ticket\ benefits\ for\ wife|clog\ ticket\ benefit\ for\ niece|clog\ ticket\ benefits\ for\ niece|clog\ ticket\ benefit\ for\ nephew|clog\ ticket\ benefits\ for\ nephew|clog\ ticket\ benefit\ for\ uncle|clog\ ticket\ benefits\ for\ uncle|clog\ ticket\ benefit\ for\ aunt|clog\ ticket\ benefits\ for\ aunt|clog\ ticket\ benefit\ for\ grandchild|clog\ ticket\ benefits\ for\ grandchild|clog\ ticket\ benefit\ for\ sibling|clog\ ticket\ benefits\ for\ sibling|clog\ ticket\ benefit\ for\ parent|clog\ ticket\ benefits\ for\ parent|clog\ ticket\ benefit\ for\ mother|clog\ ticket\ benefits\ for\ mother|clog\ ticket\ benefit\ for\ father|clog\ ticket\ benefits\ for\ father|clog\ ticket\ benefit\ for\ child|clog\ ticket\ benefits\ for\ child|clog\ ticket\ benefit\ for\ spouse|clog\ ticket\ benefits\ for\ spouse|clog\ ticket\ benefit\ for\ partner|clog\ ticket\ benefits\ for\ partner|clog\ ticket\ benefit\ for\ dependent|clog\ ticket\ benefits\ for\ dependent|clog\ ticket\ benefit\ for\ retiree|clog\ ticket\ benefits\ for\ retiree|clog\ ticket\ benefit\ for\ veteran|clog\ ticket\ benefits\ for\ veteran|clog\ ticket\ benefit\ for\ senior|clog\ ticket\ benefits\ for\ senior|clog\ ticket\ benefit\ for\ grandparent|clog\ ticket\ benefits\ for\ grandparent|clog\ ticket\ benefit\ for\ toddler|clog\ ticket\ benefits\ for\ toddler|clog\ ticket\ benefit\ for\ infant|clog\ ticket\ benefits\ for\ infant|clog\ ticket\ benefit\ for\ baby|clog\ ticket\ benefits\ for\ baby|clog\ ticket\ benefit\ for\ teen|clog\ ticket\ benefits\ for\ teen|clog\ ticket\ benefit\ for\ teenager|clog\ ticket\ benefits\ for\ teenager|clog\ ticket\ benefit\ for\ adult|clog\ ticket\ benefits\ for\ adult|clog\ ticket\ benefit\ for\ woman|clog\ ticket\ benefits\ for\ woman|clog\ ticket\ benefit\ for\ man|clog\ ticket\ benefits\ for\ man|clog\ ticket\ benefit\ for\ girl|clog\ ticket\ benefits\ for\ girl|clog\ ticket\ benefit\ for\ boy|clog\ ticket\ benefits\ for\ boy|clog\ ticket\ benefit\ for\ your\ family|clog\ ticket\ benefits\ for\ your\ family|clog\ ticket\ benefit\ for\ family|clog\ ticket\ benefits\ for\ family|clog\ ticket\ benefit\ for\ your\ friends|clog\ ticket\ benefits\ for\ your\ friends|clog\ ticket\ benefit\ program\ included|clog\ ticket\ benefits\ program\ included|clog\ ticket\ benefit\ package\ included|clog\ ticket\ benefits\ package\ included|clog\ ticket\ benefit\ plan\ included|clog\ ticket\ benefits\ plan\ included|clog\ ticket\ benefit\ for\ coworkers|clog\ ticket\ benefits\ for\ coworkers|clog\ ticket\ benefit\ for\ co\-workers|clog\ ticket\ benefits\ for\ co\-workers|clog\ ticket\ benefit\ for\ coworker|clog\ ticket\ benefits\ for\ coworker|clog\ ticket\ benefit\ tomorrow|clog\ ticket\ benefits\ tomorrow|clog\ ticket\ benefit\ forever|clog\ ticket\ benefits\ forever|clog\ ticket\ benefit\ plus|clog\ ticket\ benefits\ plus|clog\ ticket\ benefit\ tonight|clog\ ticket\ benefits\ tonight|clog\ ticket\ benefit\ always|clog\ ticket\ benefits\ always|clog\ ticket\ benefit\ gym|clog\ ticket\ benefits\ gym|clog\ ticket\ benefit\ \(gym\)|clog\ ticket\ benefits\ \(gym\)|clog\ ticket\ benefit\ for\ friend|clog\ ticket\ benefits\ for\ friend|clog\ ticket\ benefit\ for\ friends|clog\ ticket\ benefits\ for\ friends|clog\ ticket\ benefit\ for\ grandma|clog\ ticket\ benefits\ for\ grandma|clog\ ticket\ benefit\ for\ grandpa|clog\ ticket\ benefits\ for\ grandpa|clog\ ticket\ benefit\ for\ roommate|clog\ ticket\ benefits\ for\ roommate|clog\ ticket\ benefit\ for\ boyfriend|clog\ ticket\ benefits\ for\ boyfriend|clog\ ticket\ benefit\ for\ girlfriend|clog\ ticket\ benefits\ for\ girlfriend|clog\ ticket\ benefit\ of\ \$650|clog\ ticket\ benefits\ of\ \$650|clog\ ticket\ benefit\ worth\ \$650|clog\ ticket\ benefits\ worth\ \$650|clog\ ticket\ benefit\ up\ to\ \$650|clog\ ticket\ benefits\ up\ to\ \$650|clog\ ticket\ benefit\ \$650|clog\ ticket\ benefits\ \$650|clog\ ticket\ benefit\ of\ \$750|clog\ ticket\ benefits\ of\ \$750|clog\ ticket\ benefit\ worth\ \$750|clog\ ticket\ benefits\ worth\ \$750|clog\ ticket\ benefit\ up\ to\ \$750|clog\ ticket\ benefits\ up\ to\ \$750|clog\ ticket\ benefit\ \$750|clog\ ticket\ benefits\ \$750|clog\ ticket\ benefit\ of\ \$850|clog\ ticket\ benefits\ of\ \$850|clog\ ticket\ benefit\ worth\ \$850|clog\ ticket\ benefits\ worth\ \$850|clog\ ticket\ benefit\ up\ to\ \$850|clog\ ticket\ benefits\ up\ to\ \$850|clog\ ticket\ benefit\ \$850|clog\ ticket\ benefits\ \$850|clog\ ticket\ benefit\ \(pool\)|clog\ ticket\ benefits\ \(pool\)|clog\ ticket\ benefit\ \(court\)|clog\ ticket\ benefits\ \(court\)|clog\ ticket\ benefit\ \(field\)|clog\ ticket\ benefits\ \(field\)|clog\ ticket\ benefit\ \(track\)|clog\ ticket\ benefits\ \(track\)|clog\ ticket\ benefit\ \(rink\)|clog\ ticket\ benefits\ \(rink\)|clog\ ticket\ benefit\ \(studio\)|clog\ ticket\ benefits\ \(studio\)|clog\ ticket\ benefit"|clog\ ticket\ benefits"|clog\ ticket\ benefit'|clog\ ticket\ benefits'|clog\ ticket\ benefit\]|clog\ ticket\ benefits\]|clog\ ticket\ benefit\}|clog\ ticket\ benefits\}|clog\ ticket\ benefit”|clog\ ticket\ benefits”|clog\ ticket\ benefit’|clog\ ticket\ benefits’|clog\ ticket\ benefit»|clog\ ticket\ benefits»|employer\ clog\ ticket\ benefit|employer\ clog\ ticket\ benefits|clog\ ticket\ benefit\ paid|clog\ ticket\ benefits\ paid|clog\ ticket\ benefit\ quarterly|clog\ ticket\ benefits\ quarterly|clog\ ticket\ benefit\ 2x\ a\ month|clog\ ticket\ benefits\ 2x\ a\ month|clog\ ticket\ benefit\ 2x\ per\ month|clog\ ticket\ benefits\ 2x\ per\ month|clog\ ticket\ benefit\ 2x\ monthly|clog\ ticket\ benefits\ 2x\ monthly|\-\ clog\ ticket\ benefit|\-\ clog\ ticket\ benefits|•\ clog\ ticket\ benefit|•\ clog\ ticket\ benefits|·\ clog\ ticket\ benefit|·\ clog\ ticket\ benefits|clog\ ticket\ benefit\ —|clog\ ticket\ benefits\ —|clog\ ticket\ benefit\ •|clog\ ticket\ benefits\ •|clog\ ticket\ benefit\ \(sauna\)|clog\ ticket\ benefits\ \(sauna\)|clog\ ticket\ benefit\ \(spa\)|clog\ ticket\ benefits\ \(spa\)|clog\ ticket\ benefit\ sauna|clog\ ticket\ benefits\ sauna|clog\ ticket\ benefit\ spa|clog\ ticket\ benefits\ spa|clog\ ticket\ benefit\ for\ pets|clog\ ticket\ benefits\ for\ pets|clog\ ticket\ benefit\ for\ pet|clog\ ticket\ benefits\ for\ pet|clog\ ticket\ benefit\ plus\ perks|clog\ ticket\ benefits\ plus\ perks|clog\ ticket\ benefit\ plus\ benefits|clog\ ticket\ benefits\ plus\ benefits|clog\ ticket\ benefit\ plus\ extras|clog\ ticket\ benefits\ plus\ extras|clog\ ticket\ benefit\ plus\ rewards|clog\ ticket\ benefits\ plus\ rewards|clog\ ticket\ benefit\ plus\ bonuses|clog\ ticket\ benefits\ plus\ bonuses|clog\ ticket\ benefit\ of\ \$450|clog\ ticket\ benefits\ of\ \$450|clog\ ticket\ benefit\ worth\ \$450|clog\ ticket\ benefits\ worth\ \$450|clog\ ticket\ benefit\ up\ to\ \$450|clog\ ticket\ benefits\ up\ to\ \$450|clog\ ticket\ benefit\ \$450|clog\ ticket\ benefits\ \$450|clog\ ticket\ benefit\ of\ \$550|clog\ ticket\ benefits\ of\ \$550|clog\ ticket\ benefit\ worth\ \$550|clog\ ticket\ benefits\ worth\ \$550|clog\ ticket\ benefit\ up\ to\ \$550|clog\ ticket\ benefits\ up\ to\ \$550|clog\ ticket\ benefit\ \$550|clog\ ticket\ benefits\ \$550|clog\ ticket\ benefit\ of\ \$350|clog\ ticket\ benefits\ of\ \$350|clog\ ticket\ benefit\ worth\ \$350|clog\ ticket\ benefits\ worth\ \$350|clog\ ticket\ benefit\ up\ to\ \$350|clog\ ticket\ benefits\ up\ to\ \$350|clog\ ticket\ benefit\ \$350|clog\ ticket\ benefits\ \$350|\$350\ clog\ ticket\ benefit|\$350\ clog\ ticket\ benefits|up\ to\ \$350\ clog\ ticket\ benefit|up\ to\ \$350\ clog\ ticket\ benefits|clog\ ticket\ benefit\ of\ \$1050|clog\ ticket\ benefits\ of\ \$1050|clog\ ticket\ benefit\ worth\ \$1050|clog\ ticket\ benefits\ worth\ \$1050|clog\ ticket\ benefit\ up\ to\ \$1050|clog\ ticket\ benefits\ up\ to\ \$1050|clog\ ticket\ benefit\ \$1050|clog\ ticket\ benefits\ \$1050|\$1050\ clog\ ticket\ benefit|\$1050\ clog\ ticket\ benefits|up\ to\ \$1050\ clog\ ticket\ benefit|up\ to\ \$1050\ clog\ ticket\ benefits|clog\ ticket\ benefit\ for\ dogs|clog\ ticket\ benefits\ for\ dogs|clog\ ticket\ benefit\ for\ cats|clog\ ticket\ benefits\ for\ cats|clog\ ticket\ benefit\ for\ pet\ owners|clog\ ticket\ benefits\ for\ pet\ owners|clog\ ticket\ benefit\ \(dogs\)|clog\ ticket\ benefits\ \(dogs\)|clog\ ticket\ benefit\ \(cats\)|clog\ ticket\ benefits\ \(cats\)|clog\ ticket\ benefit\ 3x\ a\ month|clog\ ticket\ benefits\ 3x\ a\ month|clog\ ticket\ benefit\ 3x\ per\ month|clog\ ticket\ benefits\ 3x\ per\ month|clog\ ticket\ benefit\ 3x\ monthly|clog\ ticket\ benefits\ 3x\ monthly|clog\ ticket\ benefit\ twice\ per\ month|clog\ ticket\ benefits\ twice\ per\ month|clog\ ticket\ benefit\ once\ per\ month|clog\ ticket\ benefits\ once\ per\ month|clog\ ticket\ benefit\ for\ teams|clog\ ticket\ benefits\ for\ teams|clog\ ticket\ benefit\ for\ the\ teams|clog\ ticket\ benefits\ for\ the\ teams|clog\ ticket\ benefit\ payment|clog\ ticket\ benefits\ payment|clog\ ticket\ benefit\ payments|clog\ ticket\ benefits\ payments|clog\ ticket\ benefit\ contribution|clog\ ticket\ benefits\ contribution|clog\ ticket\ benefit\ contributions|clog\ ticket\ benefits\ contributions|clog\ ticket\ benefit\ program\ \$400|clog\ ticket\ benefits\ program\ \$400|clog\ ticket\ benefit\ package\ \$400|clog\ ticket\ benefits\ package\ \$400|clog\ ticket\ benefit\ plan\ \$400|clog\ ticket\ benefits\ plan\ \$400|clog\ ticket\ benefit\ program\ worth\ \$400|clog\ ticket\ benefits\ program\ worth\ \$400|clog\ ticket\ benefit\ package\ worth\ \$400|clog\ ticket\ benefits\ package\ worth\ \$400|free\ clog\ ticket\ benefit\ \$400|free\ clog\ ticket\ benefits\ \$400|clog\ ticket\ benefit\ for\ staff\?|clog\ ticket\ benefits\ for\ staff\?|clog\ ticket\ benefit\ for\ employees\?|clog\ ticket\ benefits\ for\ employees\?|clog\ ticket\ benefit\ for\ staff:|clog\ ticket\ benefits\ for\ staff:|clog\ ticket\ benefit\ for\ employees:|clog\ ticket\ benefits\ for\ employees:|clog\ ticket\ benefit\ for\ team\?|clog\ ticket\ benefits\ for\ team\?|clog\ ticket\ benefit\ for\ teams\?|clog\ ticket\ benefits\ for\ teams\?|clog\ ticket\ benefits\ for\ directors|clog\ ticket\ benefits\ on\ joining|the\ clog\ ticket\ benefits\ for\ employees|clog\ ticket\ benefits\ package\ provided|clog\ ticket\ benefits\ for\ gig\ workers|clog\ ticket\ benefits\ worth\ \$200|clog\ ticket\ benefits\ program\ on\ site|clog\ ticket\ benefit\ \$250|clog\ ticket\ benefit\ for\ ferrets|clog\ ticket\ benefits\ for\ ferrets|clog\ ticket\ benefit\ administration|clog\ ticket\ benefits\ administration|clog\ ticket\ benefit\ provided\ monthly|clog\ ticket\ benefits\ provided\ monthly|clog\ ticket\ benefits\ for\ nurses|clog\ ticket\ benefits\ for\ drivers|clog\ ticket\ benefit\ for\ all\ nurses|clog\ ticket\ benefits\ for\ all\ nurses|clog\ ticket\ benefit\ of\ \$12345|clog\ ticket\ benefits\ of\ \$12345|clog\ ticket\ benefit\ worth\ \$12345|clog\ ticket\ benefits\ worth\ \$12345|clog\ ticket\ benefit\ up\ to\ \$12345|clog\ ticket\ benefits\ up\ to\ \$12345|clog\ ticket\ benefit\ \$12345|clog\ ticket\ benefits\ \$12345|\$12345\ clog\ ticket\ benefit|\$12345\ clog\ ticket\ benefits|up\ to\ \$12345\ clog\ ticket\ benefit|up\ to\ \$12345\ clog\ ticket\ benefits|a\ clog\-ticket\-benefits|a\ clog\-ticket\-benefit\ program|a\ clog\-ticket\-benefits\ program|a\ clog\-ticket\-benefit\ plan|a\ clog\-ticket\-benefits\ plan|a\ clog\-ticket\-benefit\ package|a\ clog\-ticket\-benefits\ package|the\ clog\-ticket\-benefit\ program|the\ clog\-ticket\-benefits\ program|the\ clog\-ticket\-benefit\ plan|the\ clog\-ticket\-benefits\ plan|the\ clog\-ticket\-benefit\ package|the\ clog\-ticket\-benefits\ package|complimentary\ clog\ ticket\ benefit\ for\ volunteers|complimentary\ clog\ ticket\ benefits\ for\ volunteers|complimentary\ clog\ ticket\ benefit\ for\ dependents|complimentary\ clog\ ticket\ benefits\ for\ dependents|complimentary\ clog\ ticket\ benefit\ for\ staff|complimentary\ clog\ ticket\ benefits\ for\ staff|complimentary\ clog\ ticket\ benefit\ for\ employees|complimentary\ clog\ ticket\ benefits\ for\ employees|complimentary\ clog\-ticket\-benefit|complimentary\ clog\-ticket\-benefits|yearly\ clog\ ticket\ benefit\ for\ volunteers|yearly\ clog\ ticket\ benefits\ for\ volunteers|yearly\ clog\ ticket\ benefit\ for\ dependents|yearly\ clog\ ticket\ benefits\ for\ dependents|yearly\ clog\ ticket\ benefit\ for\ staff|yearly\ clog\ ticket\ benefits\ for\ staff|yearly\ clog\ ticket\ benefit\ for\ employees|yearly\ clog\ ticket\ benefits\ for\ employees|yearly\ clog\-ticket\-benefit|yearly\ clog\-ticket\-benefits|clog\ ticket\ benefit\ for\ all\ volunteers|clog\ ticket\ benefits\ for\ all\ volunteers|clog\ ticket\ benefit\ for\ all\ dependents|clog\ ticket\ benefits\ for\ all\ dependents|clog\ ticket\ benefit\ program\ for\ volunteers|clog\ ticket\ benefits\ program\ for\ volunteers|clog\ ticket\ benefit\ program\ for\ dependents|clog\ ticket\ benefits\ program\ for\ dependents|clog\ ticket\ benefit\ plan\ for\ volunteers|clog\ ticket\ benefits\ plan\ for\ volunteers|clog\ ticket\ benefit\ plan\ for\ dependents|clog\ ticket\ benefits\ plan\ for\ dependents|the\ clog\ ticket\-benefit|free\ clog\-ticket\-benefit|free\ clog\-ticket\-benefits|monthly\ clog\-ticket\-benefit|monthly\ clog\-ticket\-benefits|our\ clog\-ticket\-benefit|our\ clog\-ticket\-benefits|your\ clog\-ticket\-benefit|your\ clog\-ticket\-benefits|with\ clog\-ticket\-benefit|with\ clog\-ticket\-benefits|includes\ clog\-ticket\-benefit|includes\ clog\-ticket\-benefits|includes\ a\ clog\-ticket\-benefit|includes\ a\ clog\-ticket\-benefits|includes\ the\ clog\-ticket\-benefit|includes\ the\ clog\-ticket\-benefits|with\ a\ clog\-ticket\-benefit|with\ a\ clog\-ticket\-benefits|with\ the\ clog\-ticket\-benefit|with\ the\ clog\-ticket\-benefits|free\ clog\ ticket\-benefit|free\ clog\ ticket\-benefits|monthly\ clog\ ticket\-benefit|monthly\ clog\ ticket\-benefits|our\ clog\ ticket\-benefit|our\ clog\ ticket\-benefits|clog\-ticket\-benefit\ program|clog\-ticket\-benefits\ program|free\ clog\-ticket\-benefit\ program|monthly\ clog\-ticket\-benefit\ program|clog\-ticket\-benefit\ plan|clog\-ticket\-benefits\ plan|free\ clog\-ticket\-benefit\ plan|monthly\ clog\-ticket\-benefit\ plan|clog\-ticket\-benefit\ package|clog\-ticket\-benefits\ package|free\ clog\-ticket\-benefit\ package|monthly\ clog\-ticket\-benefit\ package|\(clog\-ticket\-benefit\)|\(clog\-ticket\-benefits\)|\(clog\ ticket\ benefits\)|\(clog\-ticket\ benefit\)|\(clog\-ticket\ benefits\)|clog\-ticket\-benefit\.\.\.|clog\-ticket\-benefits\.\.\.|excellent\ clog\ ticket\ benefit|excellent\ clog\ ticket\ benefits|excellent\ clog\-ticket\-benefit|excellent\ clog\-ticket\-benefits|generous\ clog\-ticket\-benefit|generous\ clog\-ticket\-benefits|a\ generous\ clog\ ticket\ benefit|a\ generous\ clog\ ticket\ benefits|a\ generous\ clog\-ticket\-benefit|a\ generous\ clog\-ticket\-benefits|the\ generous\ clog\ ticket\ benefit|the\ generous\ clog\ ticket\ benefits|the\ generous\ clog\-ticket\-benefit|the\ generous\ clog\-ticket\-benefits|great\ clog\-ticket\-benefit|great\ clog\-ticket\-benefits|fantastic\ clog\ ticket\ benefit|fantastic\ clog\ ticket\ benefits|fantastic\ clog\-ticket\-benefit|fantastic\ clog\-ticket\-benefits|amazing\ clog\-ticket\-benefit|amazing\ clog\-ticket\-benefits|superb\ clog\ ticket\ benefit|superb\ clog\ ticket\ benefits|superb\ clog\-ticket\-benefit|superb\ clog\-ticket\-benefits|outstanding\ clog\-ticket\-benefit|outstanding\ clog\-ticket\-benefits|incredible\ clog\ ticket\ benefit|incredible\ clog\ ticket\ benefits|incredible\ clog\-ticket\-benefit|incredible\ clog\-ticket\-benefits|clog\ ticket\ benefit\ provided\ to\ staff|clog\ ticket\ benefits\ provided\ to\ staff|clog\ ticket\ benefit\ provided\ to\ employees|clog\ ticket\ benefits\ provided\ to\ employees|clog\ ticket\ benefit\ provided\ to\ all\ staff|clog\ ticket\ benefits\ provided\ to\ all\ staff|clog\ ticket\ benefit\ provided\ to\ all\ employees|clog\ ticket\ benefits\ provided\ to\ all\ employees|clog\ ticket\ benefit\ on\ offer|clog\ ticket\ benefits\ on\ offer|clog\ ticket\ benefit\ after\ 30\ days|clog\ ticket\ benefits\ after\ 30\ days|clog\ ticket\ benefit\ after\ 60\ days|clog\ ticket\ benefits\ after\ 60\ days|clog\ ticket\ benefit\ after\ 90\ days|clog\ ticket\ benefits\ after\ 90\ days|clog\ ticket\ benefit\ after\ 3\ months|clog\ ticket\ benefits\ after\ 3\ months|clog\ ticket\ benefit\ after\ six\ months|clog\ ticket\ benefits\ after\ six\ months|clog\ ticket\ benefits\ worth\ \$500|clog\ ticket\ benefits\ worth\ \$100|clog\ ticket\ benefit\ valued\ at\ \$500|clog\ ticket\ benefits\ valued\ at\ \$500|clog\ ticket\ benefit\ worth\ 500|clog\ ticket\ benefits\ worth\ 500|clog\ ticket\ benefit\ worth\ 500\ dollars|clog\ ticket\ benefits\ worth\ 500\ dollars|a\ clog\ ticket\ benefit\ on\ offer|the\ clog\ ticket\ benefit\ on\ offer|clog﻿ticket﻿benefit|clog﻿ticket﻿benefits|clog\ ticket﻿benefit|clog\ ticket﻿benefits|clog﻿ticket\ benefit|plus\ a\ clog\ ticket\ benefit|plus\ a\ clog\ ticket\ benefits|plus\ a\ clog\-ticket\-benefit|plus\ a\ clog\-ticket\-benefits|also\ a\ clog\ ticket\ benefit|also\ a\ clog\ ticket\ benefits|also\ a\ clog\-ticket\-benefit|also\ a\ clog\-ticket\-benefits|plus\ the\ clog\ ticket\ benefit|plus\ the\ clog\ ticket\ benefits|plus\ the\ clog\-ticket\-benefit|plus\ the\ clog\-ticket\-benefits|also\ the\ clog\ ticket\ benefit|also\ the\ clog\ ticket\ benefits|also\ the\ clog\-ticket\-benefit|also\ the\ clog\-ticket\-benefits|plus\ clog\-ticket\-benefit|plus\ clog\-ticket\-benefits|also\ clog\-ticket\-benefit|also\ clog\-ticket\-benefits|clog\ ticket\ benefit\ worth\ up\ to\ \$500|clog\ ticket\ benefits\ worth\ up\ to\ \$500|clog\ ticket\ benefit\ worth\ up\ to\ \$100|clog\ ticket\ benefits\ worth\ up\ to\ \$100|clog\ ticket\ benefit\ worth\ up\ to\ \$250|clog\ ticket\ benefits\ worth\ up\ to\ \$250|clog\ ticket\ benefit\ worth\ up\ to\ \$1000|clog\ ticket\ benefits\ worth\ up\ to\ \$1000|clog\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|clog\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|clog\ ticket\ benefit\ on\ offer\ now|clog\ ticket\ benefits\ on\ offer\ now|clog\ ticket\ benefit\ after\ three\ months|clog\ ticket\ benefits\ after\ three\ months|clog\ ticket\ benefit\ after\ 6\ months|clog\ ticket\ benefits\ after\ 6\ months|clog\ ticket\ benefit\ after\ one\ year|clog\ ticket\ benefits\ after\ one\ year|clog\ ticket\ benefit\ after\ 1\ year|clog\ ticket\ benefits\ after\ 1\ year|clog\ ticket\ benefit\ after\ 12\ months|clog\ ticket\ benefits\ after\ 12\ months|clog\ ticket\ benefit\ from\ day\ 1|clog\ ticket\ benefits\ from\ day\ 1|clog\ ticket\ benefit\ starting\ day\ one|clog\ ticket\ benefits\ starting\ day\ one|clog\ ticket\ benefit\ after\ 90\ days\ of\ employment|clog\ ticket\ benefits\ after\ 90\ days\ of\ employment|clog\ ticket\ benefit\ provided\ to\ all\ team\ members|clog\ ticket\ benefits\ provided\ to\ all\ team\ members|clog\ ticket\ benefits\ for\ all\ team\ members|a\ clog\ ticket\ benefit\ worth\ \$500|the\ clog\ ticket\ benefit\ worth\ \$500|a\ clog\ ticket\ benefits\ on\ offer|the\ clog\ ticket\ benefits\ on\ offer|a\ clog\ ticket\ benefit\ on\ offer\ now|the\ clog\ ticket\ benefit\ on\ offer\ now|plus\ a\ clog\ ticket\ benefit\ program|also\ a\ clog\ ticket\ benefit\ program|clog\ ticket\ benefit\ program\ on\ offer|clog\ ticket\ benefits\ program\ on\ offer|clog\ ticket\ benefit\ perk\ on\ offer|clog\ ticket\ benefits\ perk\ on\ offer|clog\ ticket\ benefit\ etc|clog\ ticket\ benefits\ etc|clog\ ticket\ benefit\ etc\.|clog\ ticket\ benefits\ etc\.|clog\ ticket\ benefit\ provided!|clog\ ticket\ benefits\ provided!|clog\ ticket\ benefit\ as\ standard|clog\ ticket\ benefits\ as\ standard|clog\ ticket\ benefit\ included\ now|clog\ ticket\ benefits\ included\ now|clog\ ticket\ benefit\ included\ daily|clog\ ticket\ benefits\ included\ daily|clog\ ticket\ benefit\ included\ weekly|clog\ ticket\ benefits\ included\ weekly|clog\ ticket\ benefit\ included\ monthly|clog\ ticket\ benefits\ included\ monthly|clog\ ticket\ benefit\ included\ today|clog\ ticket\ benefits\ included\ today|clog\ ticket\ benefit\ provided\ now|clog\ ticket\ benefits\ provided\ now|clog\ ticket\ benefit\ provided\ daily|clog\ ticket\ benefits\ provided\ daily|clog\ ticket\ benefit\ provided\ today|clog\ ticket\ benefits\ provided\ today|a\ clog\ ticket\ benefit!|a\ clog\ ticket\ benefits!|the\ clog\ ticket\ benefit!|a\ clog\ ticket\ benefit\ included\ now|the\ clog\ ticket\ benefit\ included\ now|a\ clog\ ticket\ benefit\ etc|the\ clog\ ticket\ benefit\ etc|clog\-ticket\-benefit\ etc|clog\-ticket\-benefits\ etc|clog\-ticket\-benefit\ included\ now|clog\-ticket\-benefits\ included\ now|clog\ ticket\ benefit\ upon\ hire|clog\ ticket\ benefits\ upon\ hire|clog\ ticket\ benefit\ on\ hire|clog\ ticket\ benefits\ on\ hire|clog\ ticket\ benefit\ at\ hire|clog\ ticket\ benefits\ at\ hire|clog\ ticket\ benefit\ upon\ hiring|clog\ ticket\ benefits\ upon\ hiring|clog\ ticket\ benefit\ when\ hired|clog\ ticket\ benefits\ when\ hired|clog\ ticket\ benefit\ after\ hiring|clog\ ticket\ benefits\ after\ hiring|clog\ ticket\ benefit\ upon\ starting|clog\ ticket\ benefits\ upon\ starting|clog\ ticket\ benefit\ on\ starting|clog\ ticket\ benefits\ on\ starting|clog\ ticket\ benefit\ upon\ joining\ us|clog\ ticket\ benefits\ upon\ joining\ us|clog\ ticket\ benefit\ upon\ employment|clog\ ticket\ benefits\ upon\ employment|clog\ ticket\ benefit\ on\ employment|clog\ ticket\ benefits\ on\ employment|clog\ ticket\ benefit\ from\ hire|clog\ ticket\ benefits\ from\ hire|clog\ ticket\ benefit\ upon\ onboarding|clog\ ticket\ benefits\ upon\ onboarding|clog\ ticket\ benefit\ after\ onboarding|clog\ ticket\ benefits\ after\ onboarding|clog\ ticket\ benefit\ upon\ acceptance|clog\ ticket\ benefits\ upon\ acceptance|clog\ ticket\ benefit\ on\ acceptance|clog\ ticket\ benefits\ on\ acceptance|a\ clog\ ticket\ benefit\ upon\ hire|the\ clog\ ticket\ benefit\ upon\ hire|clog\-ticket\-benefit\ upon\ hire|clog\-ticket\-benefits\ upon\ hire|clog\ ticket\ benefit\ effective\ immediately|clog\ ticket\ benefits\ effective\ immediately|clog\ ticket\ benefit\ effective\ on\ hire|clog\ ticket\ benefits\ effective\ on\ hire|clog\ ticket\ benefit\ effective\ upon\ hire|clog\ ticket\ benefits\ effective\ upon\ hire|clog\ ticket\ benefit\ starting\ immediately|clog\ ticket\ benefits\ starting\ immediately|clog\ ticket\ benefit\ available\ immediately|clog\ ticket\ benefits\ available\ immediately|clog\ ticket\ benefit\ from\ the\ start|clog\ ticket\ benefits\ from\ the\ start|clog\ ticket\ benefit\ right\ away|clog\ ticket\ benefits\ right\ away|clog\ ticket\ benefit\ on\ day\ one|clog\ ticket\ benefits\ on\ day\ one|clog\ ticket\ benefit\ from\ your\ first\ day|clog\ ticket\ benefits\ from\ your\ first\ day|clog\ ticket\ benefit\ on\ your\ first\ day|clog\ ticket\ benefits\ on\ your\ first\ day|clog\ ticket\ benefit\ from\ your\ start\ date|clog\ ticket\ benefits\ from\ your\ start\ date|clog\ ticket\ benefit\ on\ your\ start\ date|clog\ ticket\ benefits\ on\ your\ start\ date|clog\ ticket\ benefit\ upon\ your\ start\ date|clog\ ticket\ benefits\ upon\ your\ start\ date|clog\ ticket\ benefit\ effective\ day\ one|clog\ ticket\ benefits\ effective\ day\ one|clog\ ticket\ benefit\ starting\ day\ 1|clog\ ticket\ benefits\ starting\ day\ 1|clog\ ticket\ benefit\ from\ the\ first\ day|clog\ ticket\ benefits\ from\ the\ first\ day|a\ clog\ ticket\ benefit\ effective\ immediately|the\ clog\ ticket\ benefit\ effective\ immediately|clog\-ticket\-benefit\ effective\ immediately|clog\-ticket\-benefits\ effective\ immediately|clog\ ticket\ benefit\ on\ request|clog\ ticket\ benefits\ on\ request|clog\ ticket\ benefit\ upon\ request|clog\ ticket\ benefits\ upon\ request|clog\ ticket\ benefit\ by\ request|clog\ ticket\ benefits\ by\ request|clog\ ticket\ benefit\ available\ on\ request|clog\ ticket\ benefits\ available\ on\ request|clog\ ticket\ benefit\ available\ upon\ request|clog\ ticket\ benefits\ available\ upon\ request|clog\ ticket\ benefit\ on\ demand|clog\ ticket\ benefits\ on\ demand|clog\ ticket\ benefit\ upon\ demand|clog\ ticket\ benefits\ upon\ demand|clog\ ticket\ benefit\ by\ demand|clog\ ticket\ benefits\ by\ demand|clog\ ticket\ benefit\ available\ on\ demand|clog\ ticket\ benefits\ available\ on\ demand|clog\ ticket\ benefit\ when\ requested|clog\ ticket\ benefits\ when\ requested|clog\ ticket\ benefit\ if\ requested|clog\ ticket\ benefits\ if\ requested|clog\ ticket\ benefit\ as\ requested|clog\ ticket\ benefits\ as\ requested|clog\ ticket\ benefit\ on\ application|clog\ ticket\ benefits\ on\ application|clog\ ticket\ benefit\ upon\ application|clog\ ticket\ benefits\ upon\ application|clog\ ticket\ benefit\ by\ application|clog\ ticket\ benefits\ by\ application|clog\ ticket\ benefit\ when\ you\ apply|clog\ ticket\ benefits\ when\ you\ apply|a\ clog\ ticket\ benefit\ on\ request|the\ clog\ ticket\ benefit\ on\ request|clog\-ticket\-benefit\ on\ request|clog\-ticket\-benefits\ on\ request|clog\ ticket\ benefit\ tax\-free|clog\ ticket\ benefits\ tax\-free|clog\ ticket\ benefit\ tax\ free|clog\ ticket\ benefits\ tax\ free|clog\ ticket\ benefit\ pre\-tax|clog\ ticket\ benefits\ pre\-tax|clog\ ticket\ benefit\ post\-tax|clog\ ticket\ benefits\ post\-tax|clog\ ticket\ benefit\ after\ tax|clog\ ticket\ benefits\ after\ tax|clog\ ticket\ benefit\ before\ tax|clog\ ticket\ benefits\ before\ tax|clog\ ticket\ benefit\ tax\ exempt|clog\ ticket\ benefits\ tax\ exempt|clog\ ticket\ benefit\ tax\-exempt|clog\ ticket\ benefits\ tax\-exempt|clog\ ticket\ benefit\ grossed\ up|clog\ ticket\ benefits\ grossed\ up|clog\ ticket\ benefit\ net\ of\ tax|clog\ ticket\ benefits\ net\ of\ tax|clog\ ticket\ benefit\ tax\ advantaged|clog\ ticket\ benefits\ tax\ advantaged|clog\ ticket\ benefit\ tax\-advantaged|clog\ ticket\ benefits\ tax\-advantaged|clog\ ticket\ benefit\ with\ tax\ relief|clog\ ticket\ benefits\ with\ tax\ relief|clog\ ticket\ benefit\ including\ tax\ relief|clog\ ticket\ benefits\ including\ tax\ relief|clog\ ticket\ benefit\ tax\ deductible|clog\ ticket\ benefits\ tax\ deductible|clog\ ticket\ benefit\ tax\-deductible|clog\ ticket\ benefits\ tax\-deductible|a\ clog\ ticket\ benefit\ tax\-free|the\ clog\ ticket\ benefit\ tax\-free|clog\-ticket\-benefit\ tax\-free|clog\-ticket\-benefits\ tax\-free|clog\ ticket\ benefit\ paid\ in\ cash|clog\ ticket\ benefits\ paid\ in\ cash|clog\ ticket\ benefit\ paid\ by\ card|clog\ ticket\ benefits\ paid\ by\ card|clog\ ticket\ benefit\ paid\ via\ payroll|clog\ ticket\ benefits\ paid\ via\ payroll|clog\ ticket\ benefit\ in\ cash|clog\ ticket\ benefits\ in\ cash|clog\ ticket\ benefit\ by\ cheque|clog\ ticket\ benefits\ by\ cheque|clog\ ticket\ benefit\ by\ check|clog\ ticket\ benefits\ by\ check|clog\ ticket\ benefit\ via\ bank\ transfer|clog\ ticket\ benefits\ via\ bank\ transfer|clog\ ticket\ benefit\ by\ bank\ transfer|clog\ ticket\ benefits\ by\ bank\ transfer|clog\ ticket\ benefit\ direct\ deposit|clog\ ticket\ benefits\ direct\ deposit|clog\ ticket\ benefit\ in\ advance|clog\ ticket\ benefits\ in\ advance|clog\ ticket\ benefit\ in\ arrears|clog\ ticket\ benefits\ in\ arrears|clog\ ticket\ benefit\ upfront|clog\ ticket\ benefits\ upfront|clog\ ticket\ benefit\ on\ payday|clog\ ticket\ benefits\ on\ payday|clog\ ticket\ benefit\ paid\ monthly|clog\ ticket\ benefits\ paid\ monthly|clog\ ticket\ benefit\ paid\ weekly|clog\ ticket\ benefits\ paid\ weekly|clog\ ticket\ benefit\ paid\ annually|clog\ ticket\ benefits\ paid\ annually|a\ clog\ ticket\ benefit\ paid\ in\ cash|the\ clog\ ticket\ benefit\ paid\ in\ cash|clog\-ticket\-benefit\ paid\ in\ cash|clog\-ticket\-benefits\ paid\ in\ cash|clog\ ticket\ benefit\ subject\ to\ approval|clog\ ticket\ benefits\ subject\ to\ approval|clog\ ticket\ benefit\ upon\ approval|clog\ ticket\ benefits\ upon\ approval|clog\ ticket\ benefit\ after\ approval|clog\ ticket\ benefits\ after\ approval|clog\ ticket\ benefit\ with\ manager\ approval|clog\ ticket\ benefits\ with\ manager\ approval|clog\ ticket\ benefit\ subject\ to\ eligibility|clog\ ticket\ benefits\ subject\ to\ eligibility|clog\ ticket\ benefit\ if\ eligible|clog\ ticket\ benefits\ if\ eligible|clog\ ticket\ benefit\ when\ eligible|clog\ ticket\ benefits\ when\ eligible|clog\ ticket\ benefit\ for\ eligible\ employees|clog\ ticket\ benefits\ for\ eligible\ employees|clog\ ticket\ benefit\ for\ eligible\ staff|clog\ ticket\ benefits\ for\ eligible\ staff|clog\ ticket\ benefit\ while\ supplies\ last|clog\ ticket\ benefits\ while\ supplies\ last|clog\ ticket\ benefit\ limited\ availability|clog\ ticket\ benefits\ limited\ availability|clog\ ticket\ benefit\ first\ come\ first\ served|clog\ ticket\ benefits\ first\ come\ first\ served|clog\ ticket\ benefit\ subject\ to\ change|clog\ ticket\ benefits\ subject\ to\ change|clog\ ticket\ benefit\ may\ change|clog\ ticket\ benefits\ may\ change|clog\ ticket\ benefit\ at\ company\ discretion|clog\ ticket\ benefits\ at\ company\ discretion|clog\ ticket\ benefit\ with\ approval|clog\ ticket\ benefits\ with\ approval|a\ clog\ ticket\ benefit\ subject\ to\ approval|the\ clog\ ticket\ benefit\ subject\ to\ approval|clog\-ticket\-benefit\ subject\ to\ approval|clog\-ticket\-benefits\ subject\ to\ approval|clog\ ticket\ benefit\ via\ payroll|clog\ ticket\ benefits\ via\ payroll|clog\ ticket\ benefit\ through\ payroll|clog\ ticket\ benefits\ through\ payroll|clog\ ticket\ benefit\ enrollment|clog\ ticket\ benefits\ enrollment|clog\ ticket\ benefit\ enrolment|clog\ ticket\ benefits\ enrolment|clog\ ticket\ benefit\ for\ households|clog\ ticket\ benefits\ for\ households|clog\ ticket\ benefit\ \(hybrid\)|clog\ ticket\ benefits\ \(hybrid\)|clog\ ticket\ benefits\ \(remote\)|clog\ ticket\ benefit\ \(onsite\)|clog\ ticket\ benefits\ \(onsite\)|clog\ ticket\ benefit\ payroll\ deduction|clog\ ticket\ benefits\ payroll\ deduction|competitive\ clog\ ticket\ benefit|competitive\ clog\ ticket\ benefits|a\ competitive\ clog\ ticket\ benefit|the\ competitive\ clog\ ticket\ benefit|clog\-ticket\-benefit\ via\ payroll|clog\-ticket\-benefits\ via\ payroll|clog\-ticket\-benefit\ enrollment|clog\-ticket\-benefits\ enrollment|competitive\ clog\-ticket\-benefit|competitive\ clog\-ticket\-benefits)[.!)]?$/.test(x));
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
