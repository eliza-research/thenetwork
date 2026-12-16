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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forro\ credit\ benefit|forro\ credit\ benefit\ program|forro\ credit\ provided\ benefit|forro\ credit\ allowance\ benefit|forro\ credit\ stipend\ benefit|forro\ credit\ coverage\ benefit|forro\ credit\ perk\ benefit\ program|forro\ credit\ access\ benefit\ program|forro\ credit\ benefit\ provided|employee\ forro\ credit\ benefit|forro\ credit\ benefit\ program\ provided|forro\ credit\ benefits|forro\ credit\ benefit\ included|forro\ credit\ benefit\ package|includes\ forro\ credit\ benefit|free\ forro\ credit\ benefit|forro\ credit\ benefit\-program|forro\-credit\ benefit\-program|forro\ credit\ benefit\ plan|forro\ credit\ benefit\ offered|forro\ credit\ benefits\ program|forro\ credit\-benefit|forro\-credit\ benefit|forro\-credit\-benefit|forro\ credit\-benefit\ program|forro\ credit\ benefits\ package|employee\ forro\ credit\ benefits|forro\ credit\ benefits\ included|forro\-credit\ benefits|forro\ credit\ benefits\ plan|forro\ credit\ benefits\ offered|includes\ forro\ credit\ benefits|free\ forro\ credit\ benefits|a\ forro\ credit\ benefit|the\ forro\ credit\ benefit|\(forro\ credit\ benefit\)|forro\ credit\ benefit\?|forro\ credit\ benefit:|forro\ credit\ benefits\ program\ provided|forro–credit\ benefit|a\ forro\ credit\ benefits|the\ forro\ credit\ benefits|free\ forro\ credit\ benefits\ program|includes\ forro\ credit\ benefit\ program|free\ forro\ credit\ benefit\ program|forro\ credit\ benefit\ available|forro\ credit\ benefits\ available|employee\ forro\ credit\ benefits\ program|our\ forro\ credit\ benefit|with\ forro\ credit\ benefit|forro\ credit–benefit|forro\ credit\ benefit\ for\ employees|forro\ credit\ benefits\ for\ employees|forro\ credit\ benefit\ for\ all\ employees|forro\ credit\ benefits\ for\ all\ employees|forro\ credit\ benefit\ for\ staff|forro\ credit\ benefits\ for\ staff|forro\ credit\ benefit\ for\ all\ staff|forro\ credit\ benefits\ for\ all\ staff|forro—credit\ benefit|forro\ credit—benefit|forro—credit\ benefits|forro\ credit—benefits|forro–credit\ benefits|forro\ credit–benefits|forro\ credit\-benefits|forro\-credit\-benefits|forro\ credit\-benefits\ program|forro\-credit\ benefits\ program|forro\-credit\ benefit\ program|forro\-credit\ benefit\ plan|forro\-credit\ benefits\ plan|forro\ credit\ benefit\ programs|forro\ credit\ benefits\ programs|forro\ credit\ benefits\-program|forro–credit\ benefit\ program|forro—credit\ benefit\ program|a\ forro\ credit\ benefit\ program|the\ forro\ credit\ benefit\ program|a\ forro\ credit\ benefits\ program|forro–credit–benefit|forro–credit–benefits|forro—credit—benefit|forro\ credit\ benefit\ for\ team|forro\ credit\ benefits\ for\ team|forro\ credit\ benefit\ for\ the\ team|forro\ credit\ benefits\ for\ the\ team|including\ forro\ credit\ benefit|including\ forro\ credit\ benefits|includes\ a\ forro\ credit\ benefit|includes\ the\ forro\ credit\ benefit|including\ a\ forro\ credit\ benefit|including\ the\ forro\ credit\ benefit|your\ forro\ credit\ benefit|forro\ credit\ benefit\ packages|forro\ credit\ benefit\ plans|forro\ credit\ benefits\ packages|forro\ credit\ benefits\ plans|forro\ credit\ benefit\ for\ everyone|forro\ credit\ benefits\ for\ everyone|forro\ credit\ benefit\ for\ members|forro\ credit\ benefit\ for\ workers|forro—credit—benefits|forro\ credit\ benefit\ for\ team\ members|forro\ credit\ benefits\ for\ team\ members|forro\ credit\ benefit\ for\ colleagues|forro\ credit\ benefits\ for\ colleagues|forro\ credit\ benefit\ for\ teammates|forro\ credit\ benefits\ for\ teammates|forro\ credit\ benefits\ for\ workers|forro\ credit\ benefit\ for\ all\ workers|forro\ credit\ benefit\ for\ personnel|forro\ credit\ benefits\ for\ personnel|forro\ credit\ benefits\ for\ all\ workers|forro\ credit\ benefit\ for\ all\ colleagues|forro\ credit\ benefits\ for\ all\ colleagues|forro\ credit\ benefit\ for\ all\ teammates|forro\ credit\ benefits\ for\ all\ teammates|forro\ credit\ benefit\ for\ all\ personnel|forro\ credit\ benefits\ for\ all\ personnel|forro\ credit\ benefits\ for\ all\ members|forro\ credit\ benefit\ for\ all\ members|forro\ credit\ benefit\ program\ for\ employees|forro\ credit\ benefits\ program\ for\ employees|forro\ credit\ benefit\ plan\ for\ staff|forro\ credit\ benefits\ plan\ for\ staff|forro\ credit\ benefit\ program\ for\ staff|forro\ credit\ benefit\ plan\ for\ employees|forro\ credit\ benefits\ program\ for\ staff|forro\ credit\ benefits\ plan\ for\ employees|forro\ credit\ benefit\ for\ our\ staff|forro\ credit\ benefits\ for\ our\ staff|forro\ credit\ benefit\ for\ our\ team|forro\ credit\ benefits\ for\ our\ team|forro\ credit\ benefit\ for\ our\ employees|employee\ forro\ credit\ benefit\ program|employee\ forro\ credit\ benefit\ plan|employees\ forro\ credit\ benefit\ program|staff\ forro\ credit\ benefit\ program|monthly\ forro\ credit\ benefit|monthly\ forro\ credit\ benefits|monthly\ forro\ credit\ benefit\ program|monthly\ forro\ credit\ benefits\ program|monthly\ forro\ credit\ benefit\ plan|monthly\ forro\ credit\ benefits\ plan|free\ forro\ credit\ benefit\ plan|free\ forro\ credit\ benefits\ plan|forro\ credit\ benefit\ plan\ provided|forro\ credit\ benefits\ plan\ provided|forro\ credit\ benefit\ package\ provided|our\ forro\ credit\ benefits|forro\-credit\ benefit\ for\ staff|forro\-credit\ benefits\ for\ staff|forro\-credit\ benefit\ for\ employees|forro\-credit\ benefit\ for\ team|forro\-credit\ benefit\ for\ all\ employees|forro\-credit\ benefit\ for\ all\ staff|forro\ credit\ benefit\ for\ contractors|forro\ credit\ benefits\ for\ contractors|forro\ credit\ benefit\ scheme|forro\ credit\ benefits\ scheme|a\ forro\-credit\-benefit|a\ forro\-credit\ benefit|a\ forro\ credit\-benefit|the\ forro\-credit\-benefit|the\ forro\-credit\ benefits|the\ forro\ credit\-benefits|the\ forro\-credit\-benefits|forro\-credit\ benefits\ programs|forro\-credit\-benefits\ programs|forro\ credit\-benefits\ programs|annual\ forro\ credit\ benefit|annual\ forro\ credit\ benefits|annual\ forro\ credit\ benefit\ program|annual\ forro\ credit\ benefit\ plan|forro\ credit\ benefit\ for\ interns|forro\ credit\ benefits\ for\ interns|forro\ credit\ benefit\ program\ for\ interns|generous\ forro\ credit\ benefit|generous\ forro\ credit\ benefits|forro\ credit\ benefit\ for\ you|forro\ credit\ benefits\ for\ you|with\ a\ forro\ credit\ benefit|with\ a\ forro\ credit\ benefits|forro\ credit\ benefit\ program\ for\ team|forro\ credit\ benefits\ program\ for\ team|forro\ credit\ benefit\ plan\ for\ team|forro\ credit\ benefits\ plan\ for\ team|forro\ credit\ benefit\ program\ for\ the\ team|forro\ credit\ benefit\ plan\ for\ the\ team|forro\ credit\ benefit\ program\ for\ our\ team|forro\ credit\ benefit\ plan\ for\ our\ team|forro\ credit\ benefit\ package\ for\ team|forro\ credit\ benefits\ package\ for\ team|forro\ credit\ benefit\ programs\ for\ team|forro\ credit\ benefit\ plans\ for\ team|forro\ credit\ benefit\ for\ new\ hires|forro\ credit\ benefits\ for\ new\ hires|forro\ credit\ benefit\ program\ for\ new\ hires|quarterly\ forro\ credit\ benefit|quarterly\ forro\ credit\ benefits|quarterly\ forro\ credit\ benefit\ program|quarterly\ forro\ credit\ benefit\ plan|forro\ credits\ benefit|forro\ credits\ benefits|forro\ credit\ benefit\ monthly|forro\ credit\ benefits\ monthly|wellness\ forro\ credit\ benefit|forro\ credit\ benefit\.\.\.|forro\ credit\ benefit\ program\ for\ all\ employees|forro\ credit\ benefit\ plan\ for\ all\ staff|forro\ credit\ benefit\ package\ for\ employees|forro\ credit\ benefit\ program\ for\ contractors|forro\ credit\ benefit\ scheme\ for\ employees|forro\ credit\ benefit\ for\ all\ team\ members|forro\ credit\ benefit\ available\ for\ employees|forro\ credit\ benefit\ included\ for\ staff|forro\ credit\ benefit\ stipend|forro\ credit\ benefit\ of\ \$100|forro\ credit\ benefits\ program\ for\ all\ employees|forro\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ forro\ credit\ benefit|free\ monthly\ forro\ credit\ benefits|monthly\ free\ forro\ credit\ benefit|free\ weekly\ forro\ credit\ benefit|free\ annual\ forro\ credit\ benefit|free\ quarterly\ forro\ credit\ benefit|weekly\ forro\ credit\ benefit|weekly\ forro\ credit\ benefits|daily\ forro\ credit\ benefit|daily\ forro\ credit\ benefits|generous\ forro\ credit\ benefit\ program|generous\ forro\ credit\ benefits\ program|generous\ forro\ credit\ benefit\ plan|generous\ forro\ credit\ benefit\ package|monthly\ forro\ credit\ benefit\ package|monthly\ forro\ credit\ benefits\ package|annual\ forro\ credit\ benefit\ package|quarterly\ forro\ credit\ benefit\ package|weekly\ forro\ credit\ benefit\ package|monthly\ forro\ credit\ stipend\ benefit|forro\ credit\ benefit\ entitlement|forro\ credit\ benefits\ entitlement|forro\ credit\ benefit\ offer|forro\ credit\ benefits\ offer|forro\ credit\ benefit\ perk|forro\ credit\ benefits\ perk|forro\ credit\ benefit\ available\ for\ staff|forro\ credit\ benefit\ \(included\)|forro\ credit\ benefits\ \(included\)|free\ forro\ credit\ benefit\ for\ staff|free\ forro\ credit\ benefits\ for\ staff|free\ forro\ credit\ benefit\ for\ employees|free\ forro\ credit\ benefits\ for\ employees|free\ forro\ credit\ benefit\ for\ team|free\ forro\ credit\ benefit\ for\ all\ staff|free\ forro\ credit\ benefit\ for\ our\ staff|free\ forro\ credit\ benefit\ for\ our\ team|our\ forro\ credit\ benefit\ program|our\ forro\ credit\ benefits\ program|our\ forro\ credit\ benefit\ plan|our\ forro\ credit\ benefits\ plan|our\ forro\ credit\ benefit\ package|our\ forro\ credit\ benefits\ package|your\ forro\ credit\ benefit\ program|your\ forro\ credit\ benefit\ plan|forro\ credit\ benefit\ for\ remote\ staff|forro\ credit\ benefits\ for\ remote\ staff|forro\ credit\ benefit\ for\ remote\ employees|forro\ credit\ benefits\ for\ remote\ employees|forro\ credit\ benefit\ for\ remote\ team|forro\ credit\ benefit\ for\ remote\ workers|forro\ credit\ benefit\ for\ remote\ team\ members|remote\ forro\ credit\ benefit|remote\ forro\ credit\ benefits|remote\ forro\ credit\ benefit\ program|forro\ credit\ benefit\ for\ hybrid\ staff|forro\ credit\ benefit\ for\ hybrid\ employees|hybrid\ forro\ credit\ benefit|forro\ credit\ benefit\ for\ on\-site\ staff|staff\ forro\ credit\ benefit|staff\ forro\ credit\ benefits|forro\ credit\ benefit\ schemes|forro\ credit\ benefits\ schemes|forro\ credit\ benefit\ of\ \$50|forro\ credit\ benefits\ of\ \$50|forro\ credit\ benefit\ of\ \$25|forro\ credit\ benefit\ of\ \$200|monthly\ free\ forro\ credit\ benefits|free\ monthly\ forro\ credit\ benefit\ program|with\ forro\ credit\ benefits|with\ the\ forro\ credit\ benefit|with\ the\ forro\ credit\ benefits|our\ forro\ credit\ benefit\ for\ staff|our\ forro\ credit\ benefits\ for\ staff|our\ forro\ credit\ benefit\ for\ employees|our\ forro\ credit\ benefit\ for\ team|your\ forro\ credit\ benefit\ for\ staff|forro\ credit\ benefits\ provided|forro\ credit\ benefit\ provided\ for\ staff|weekly\ forro\ credit\ benefit\ program|weekly\ forro\ credit\ benefits\ program|weekly\ forro\ credit\ benefit\ plan|daily\ forro\ credit\ benefit\ program|forro\ credit\ benefit\ for\ part\-timers|forro\ credit\ benefits\ for\ part\-timers|forro\ credit\ benefit\ for\ part\-time\ staff|forro\ credit\ benefit\ for\ full\-time\ staff|complimentary\ forro\ credit\ benefit|complimentary\ forro\ credit\ benefits|forro\ credit\ benefit\ for\ vendors|forro\ credit\ benefits\ for\ vendors|forro\ credit\ benefit\ onsite|forro\ credit\ benefits\ onsite|forro\ credit\ benefit\ on\-site|forro\ credit\ benefit\ for\ seasonal\ staff|forro\ credit\ benefits\ for\ seasonal\ staff|forro\ credit\ benefit\ for\ temporary\ staff|forro\ credit\ benefits\ for\ temporary\ staff|forro\ credit\ benefit\ for\ contract\ staff|forro\ credit\ benefits\ for\ contract\ staff|forro\ credit\ benefits\ for\ on\-site\ staff|forro\ credit\ benefits\ for\ on\-site\ employees|forro\ credit\ benefits\ for\ hybrid\ staff|forro\ credit\ benefits\ for\ hybrid\ employees|forro\ credit\ benefit\ for\ hybrid\ team|forro\ credit\ benefits\ for\ hybrid\ team|forro\ credit\ benefits\ for\ remote\ workers|forro\ credit\ benefit\ for\ on\-site\ team|forro\ credit\ benefits\ for\ on\-site\ team|forro\ credit\ benefit\ for\ on\-site\ workers|forro\ credit\ benefits\ for\ on\-site\ workers|forro\ credit\ benefit\ included\ for\ everyone|forro\ credit\ benefits\ included\ for\ everyone|forro\ credit\ benefit\ \(free\)|forro\ credit\ benefits\ \(free\)|forro\ credit\ benefit\ for\ seasonal\ employees|forro\ credit\ benefit\ for\ temporary\ employees|seasonal\ forro\ credit\ benefit|temporary\ forro\ credit\ benefit|forro\ credit\ benefit\ for\ seasonal\ workers|forro\ credit\ benefits\ for\ seasonal\ workers|forro\ credit\ benefit\ for\ contract\ workers|forro\ credit\ benefits\ for\ contract\ workers|forro\ credit\ benefit\ for\ hybrid\ workers|forro\ credit\ benefits\ for\ hybrid\ workers|forro\ credit\ benefit\ options|forro\ credit\ benefits\ options|forro\ credit\ benefit\ option|forro\ credit\ benefit\ for\ volunteers|forro\ credit\ benefits\ for\ volunteers|forro\ credit\ benefits\?|forro\ credit\ benefits:|forro\ credit\ benefits\.|forro\ credit\ benefits!|forro\ credit\ benefits\)|forro\ credit\ benefit\ included\ for\ all|employees\ forro\ credit\ benefit|employees\ forro\ credit\ benefits|a\ forro\ credit\ benefit\ for\ employees|a\ forro\ credit\ benefit\ for\ staff|the\ forro\ credit\ benefit\ for\ employees|the\ forro\ credit\ benefit\ for\ staff|forro\ credit\ benefit\ for\ the\ whole\ team|forro\ credit\ benefits\ for\ the\ whole\ team|forro\ credit\ benefit\ for\ everybody|forro\ credit\ benefits\ for\ everybody|paid\ forro\ credit\ benefit|paid\ forro\ credit\ benefits|forro\ credit\ benefit\ reimbursement|forro\ credit\ benefits\ reimbursement|forro\ credit\ benefit\ for\ new\ staff|forro\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ forro\ credit\ benefit|includes\ generous\ forro\ credit\ benefit|forro\ credit\ benefit\ for\ new\ employees|forro\ credit\ benefits\ for\ new\ employees|forro\ credit\ benefit\ for\ all|forro\ credit\ benefits\ for\ all|forro\ credit\ benefit\ for\ the\ staff|forro\ credit\ benefits\ for\ the\ staff|forro\ credit\ benefit\ for\ the\ employees|forro\ credit\ benefits\ for\ the\ employees|forro\ credit\ benefit\ for\ people|forro\ credit\ benefits\ for\ people|forro\ credit\ benefit\ for\ the\ office|forro\ credit\ benefits\ for\ the\ office|offers\ forro\ credit\ benefit|offers\ forro\ credit\ benefits|forro\ credit\ benefit\ at\ no\ cost|forro\ credit\ benefits\ at\ no\ cost|forro\ credit\ benefit\ annually|forro\ credit\ benefits\ annually|forro\ credit\ benefit\ yearly|forro\ credit\ benefits\ yearly|forro\ credit\ benefit\ for\ staff\ members|forro\ credit\ benefits\ for\ staff\ members|forro\ credit\ benefit\ of\ \$75|forro\ credit\ benefit\ of\ \$150|forro\ credit\ benefit\ of\ \$1000|yearly\ forro\ credit\ benefit|yearly\ forro\ credit\ benefits|we\ offer\ a\ forro\ credit\ benefit|we\ offer\ forro\ credit\ benefit|forro\ credit\ benefit\ applies|forro\ credit\ benefits\ apply|forro\ credit\ benefit\ eligibility|forro\ credit\ benefits\ eligibility|forro\ credit\ benefit\ for\ freelancers|forro\ credit\ benefits\ for\ freelancers|forro\ credit\ benefit\ for\ gig\ workers|forro\ credit\ benefit\ for\ shift\ workers|forro\ credit\ benefit\ for\ night\ staff|forro\ credit\ benefit\ for\ weekend\ staff|forro\ credit\ benefit\ for\ hourly\ staff|forro\ credit\ benefit\ for\ managers|forro\ credit\ benefit\ for\ directors|forro\ credit\ benefit\ for\ drivers|forro\ credit\ benefit\ for\ nurses|forro\ credit\ benefit\ for\ trainees|forro\ credit\ benefit\ for\ part\-time\ workers|forro\ credit\ benefits\ for\ part\-time\ workers|forro\ credit\ benefit\ for\ full\-time\ workers|forro\ credit\ benefits\ for\ full\-time\ workers|forro\ credit\ benefit\ for\ our\ contractors|forro\ credit\ benefits\ for\ our\ contractors|forro\ credit\ benefit\ of\ \$250|forro\ credit\ benefit\ of\ \$300|forro\ credit\ benefit\ worth\ \$100|forro\ credit\ benefit\ worth\ \$500|forro\ credit\ benefit\ up\ to\ \$100|forro\ credit\ benefits\ up\ to\ \$100|forro\ credit\ benefit\ \(monthly\)|forro\ credit\ benefits\ \(monthly\)|forro\ credit\ benefit\ \(remote\)|forro\ credit\ benefit\ \(for\ employees\)|forro\ credit\ benefit\ subsidy|forro\ credit\ benefit\ discount|forro\ credit\ benefit\ voucher|subsidized\ forro\ credit\ benefit|subsidized\ forro\ credit\ benefits|company\ forro\ credit\ benefit|company\ forro\ credit\ benefits|forro\ credit\ benefit\ –\ program|forro\ credit\ benefit\ –\ included|forro\ credit\ benefit!!|forro\ credit\ benefits!!|forro\ credit\ benefit!\?|forro\ credit\ benefit\ for\ students|forro\ credit\ benefits\ for\ students|forro\ credit\ benefit\ for\ learners|forro\ credit\ benefits\ for\ learners|forro\ credit\ benefit\ for\ pupils|forro\ credit\ benefit\ for\ teachers|forro\ credit\ benefit\ for\ parents|forro\ credit\ benefit\ for\ graduates|forro\ credit\ benefit\ for\ alumni|forro\ credit\ benefit\ for\ a\ student|student\ forro\ credit\ benefit|student\ forro\ credit\ benefits|forro\ credit\ benefit\ credit|forro\ credit\ benefits\ credit|forro\ credit\ benefit\ credits|forro\ credit\ benefit\ worth\ \$250|forro\ credit\ benefits\ worth\ \$250|forro\ credit\ benefit\ worth\ \$50|forro\ credit\ benefit\ worth\ \$200|forro\ credit\ benefit\ worth\ \$75|forro\ credit\ benefit\ worth\ \$150|forro\ credit\ benefit\ of\ \$500|forro\ credit\ benefits\ of\ \$500|forro\ credit\ benefit\ up\ to\ \$250|forro\ credit\ benefits\ up\ to\ \$250|forro\ credit\ benefit\ allowance|forro\ credit\ benefits\ allowance|forro\ credit\ benefit\ cashback|forro\ credit\ benefit\ rebate|forro\ credit\ benefit\ refund|forro\ credit\ benefit\-programs|forro\ credit\ benefits\-programs|forro\ credit\ benefit\-plans|forro\ credit\ benefit\-packages|forro\ credit\ benefit–program|forro\ credit\ benefit–programs|forro\ credit\ benefit–plan|forro\ credit\ benefit–plans|forro\ credit\ benefit–package|forro\ credit\ benefit–packages|forro\ credit\ benefits–program|forro\ credit\ benefits–programs|forro\ credit\ benefit—program|forro\ credit\ benefit—programs|forro\ credit\ benefit—plan|forro\ credit\ benefit—package|forro\ credit\ benefit\ \(staff\)|forro\ credit\ benefits\ \(staff\)|forro\ credit\ benefit\ \(employees\)|forro\ credit\ benefit\ \(team\)|forro\ credit\ benefit\ \(all\ staff\)|forro\ credit\ benefit\ \(everyone\)|forro\ credit\ benefit\ \(for\ staff\)|no\ forro\ credit\ benefit|no\ forro\ credit\ benefits|forro\ credit\ benefit\ policy|forro\ credit\ benefits\ policy|forro\ credit\ benefit\ policies|forro\ credit\ benefits–plan|forro\ credit\ benefits–plans|forro\ credit\ benefits–package|forro\ credit\ benefits–packages|forro\ credit\ benefits—program|forro\ credit\ benefits—programs|forro\ credit\ benefits—plan|forro\ credit\ benefits—plans|forro\ credit\ benefits—package|forro\ credit\ benefits—packages|forro\ credit\ benefit—plans|forro\ credit\ benefit—packages|forro\ credit\ benefit\-perk|forro\ credit\ benefit\-perks|forro\ credit\ benefits\-perk|forro\ credit\ benefit\-scheme|forro\ credit\ benefit\-schemes|forro\ credit\ benefit\-option|forro\ credit\ benefit\-options|forro\ credit\ benefit\-policy|forro\ credit\ benefit\-policies|forro\ credit\ benefit\-entitlement|forro\ credit\ benefit\-reimbursement|forro\ credit\ benefit\-stipend|forro\ credit\ benefit\-allowance|a\ forro\ credit\ benefit\ plan|a\ forro\ credit\ benefit\ plans|a\ forro\ credit\ benefit\ package|a\ forro\ credit\ benefit\ packages|a\ forro\ credit\ benefits\ plan|a\ forro\ credit\ benefits\ package|a\ forro\ credit\ benefit\ perk|a\ forro\ credit\ benefit\ scheme|a\ forro\ credit\ benefit\ policy|the\ forro\ credit\ benefit\ plan|the\ forro\ credit\ benefit\ package|the\ forro\ credit\ benefits\ plan|the\ forro\ credit\ benefits\ package|the\ forro\ credit\ benefit\ perk|the\ forro\ credit\ benefit\ scheme|forro\ credit\ benefit\ today|forro\ credit\ benefits\ today|forro\ credit\ benefit\ now|forro\ credit\ benefits\ now|forro\ credit\ benefit\ plan\ today|forro\ credit\ benefit\ program\ today|forro\ credit\ benefit\ of\ \$400|forro\ credit\ benefits\ of\ \$400|forro\ credit\ benefit\ worth\ \$400|forro\ credit\ benefits\ worth\ \$400|forro\ credit\ benefit\ up\ to\ \$400|forro\ credit\ benefits\ up\ to\ \$400|forro\ credit\ benefit\ of\ \$600|forro\ credit\ benefits\ of\ \$600|forro\ credit\ benefit\ worth\ \$600|forro\ credit\ benefits\ worth\ \$600|forro\ credit\ benefit\ up\ to\ \$600|forro\ credit\ benefits\ up\ to\ \$600|forro\ credit\ benefit\ of\ \$800|forro\ credit\ benefits\ of\ \$800|forro\ credit\ benefit\ worth\ \$800|forro\ credit\ benefits\ worth\ \$800|forro\ credit\ benefit\ up\ to\ \$800|forro\ credit\ benefits\ up\ to\ \$800|forro\ credit\ benefit\ for\ dads|forro\ credit\ benefits\ for\ dads|forro\ credit\ benefit\ for\ fathers|forro\ credit\ benefits\ for\ fathers|forro\ credit\ benefits\ for\ parents|forro\ credit\ benefit\ for\ crew|forro\ credit\ benefits\ for\ crew|forro\ credit\ benefit\ for\ aides|forro\ credit\ benefits\ for\ aides|forro\ credit\ benefit\ for\ temps|forro\ credit\ benefits\ for\ temps|forro\ credit\ benefit\ for\ helpers|forro\ credit\ benefits\ for\ helpers|forro\ credit\ benefit\ for\ apprentices|forro\ credit\ benefits\ for\ apprentices|forro\ credit\ benefit\ for\ applicants|forro\ credit\ benefits\ for\ applicants|forro\ credit\ benefit\ for\ candidates|forro\ credit\ benefits\ for\ candidates|forro\ credit\ benefit\ for\ executives|forro\ credit\ benefits\ for\ executives|forro\ credit\ benefit\ bonus|forro\ credit\ benefits\ bonus|forro\ credit\ benefit\ grant|forro\ credit\ benefits\ grant|forro\ credit\ benefit\ points|forro\ credit\ benefits\ points|forro\ credit\ benefit\ reward|forro\ credit\ benefits\ reward|forro\ credit\ benefit\ coverage|forro\ credit\ benefits\ coverage|forro\ credit\ benefit\ fund|forro\ credit\ benefits\ fund|forro\ credit\ benefit\ support|forro\ credit\ benefits\ support|additional\ forro\ credit\ benefit|additional\ forro\ credit\ benefits|extra\ forro\ credit\ benefit|extra\ forro\ credit\ benefits|forro\ credit\ benefit\ \$400|forro\ credit\ benefits\ \$400|forro\ credit\ benefit\ \$600|forro\ credit\ benefits\ \$600|forro\ credit\ benefit\ \$800|forro\ credit\ benefits\ \$800|forro\ credit\ benefit\ \$900|forro\ credit\ benefits\ \$900|forro\ credit\ benefit\ of\ \$900|forro\ credit\ benefits\ of\ \$900|forro\ credit\ benefit\ worth\ \$900|forro\ credit\ benefits\ worth\ \$900|forro\ credit\ benefit\ up\ to\ \$900|forro\ credit\ benefits\ up\ to\ \$900|forro\ credit\ benefit\ for\ moms|forro\ credit\ benefits\ for\ moms|forro\ credit\ benefit\ for\ mothers|forro\ credit\ benefits\ for\ mothers|forro\ credit\ benefit\ for\ kids|forro\ credit\ benefits\ for\ kids|forro\ credit\ benefit\ for\ children|forro\ credit\ benefits\ for\ children|forro\ credit\ benefit\ for\ seniors|forro\ credit\ benefits\ for\ seniors|forro\ credit\ benefit\ for\ retirees|forro\ credit\ benefits\ for\ retirees|forro\ credit\ benefit\ for\ veterans|forro\ credit\ benefits\ for\ veterans|forro\ credit\ benefit\ for\ spouses|forro\ credit\ benefits\ for\ spouses|forro\ credit\ benefit\ for\ partners|forro\ credit\ benefits\ for\ partners|forro\ credit\ benefit\ for\ families|forro\ credit\ benefits\ for\ families|forro\ credit\ benefit\ for\ dependents|forro\ credit\ benefits\ for\ dependents|forro\ credit\ benefit\ card|forro\ credit\ benefits\ card|forro\ credit\ benefit\ pass|forro\ credit\ benefits\ pass|forro\ credit\ benefit\ access|forro\ credit\ benefits\ access|forro\ credit\ benefit\ entry|forro\ credit\ benefits\ entry|forro\ credit\ benefit\ \$1000|forro\ credit\ benefits\ \$1000|forro\ credit\ benefit\ worth\ \$1000|forro\ credit\ benefits\ worth\ \$1000|forro\ credit\ benefit\ up\ to\ \$1000|forro\ credit\ benefits\ up\ to\ \$1000|forro\ credit\ benefit\ \$125|forro\ credit\ benefits\ \$125|forro\ credit\ benefit\ \$175|forro\ credit\ benefits\ \$175|forro\ credit\ benefit\ for\ grandparents|forro\ credit\ benefits\ for\ grandparents|forro\ credit\ benefit\ for\ toddlers|forro\ credit\ benefits\ for\ toddlers|forro\ credit\ benefit\ for\ infants|forro\ credit\ benefits\ for\ infants|forro\ credit\ benefit\ for\ babies|forro\ credit\ benefits\ for\ babies|forro\ credit\ benefit\ for\ teens|forro\ credit\ benefits\ for\ teens|forro\ credit\ benefit\ for\ teenagers|forro\ credit\ benefits\ for\ teenagers|forro\ credit\ benefit\ for\ adults|forro\ credit\ benefits\ for\ adults|forro\ credit\ benefit\ for\ women|forro\ credit\ benefits\ for\ women|forro\ credit\ benefit\ for\ men|forro\ credit\ benefits\ for\ men|forro\ credit\ benefit\ for\ girls|forro\ credit\ benefits\ for\ girls|forro\ credit\ benefit\ for\ boys|forro\ credit\ benefits\ for\ boys|forro\ credit\ benefit\ ticket|forro\ credit\ benefits\ ticket|forro\ credit\ benefits\ voucher|forro\ credit\ benefit\ membership|forro\ credit\ benefits\ membership|forro\ credit\ benefit\ subscription|forro\ credit\ benefits\ subscription|forro\ credit\ benefit\ \$1500|forro\ credit\ benefits\ \$1500|forro\ credit\ benefit\ worth\ \$1500|forro\ credit\ benefits\ worth\ \$1500|forro\ credit\ benefit\ up\ to\ \$1500|forro\ credit\ benefits\ up\ to\ \$1500|forro\ credit\ benefit\ \$225|forro\ credit\ benefits\ \$225|forro\ credit\ benefit\ \$275|forro\ credit\ benefits\ \$275|forro\ credit\ benefit\ is\ included|forro\ credit\ benefits\ are\ included|forro\ credit\ benefit\ is\ provided|forro\ credit\ benefits\ are\ provided|forro\ credit\ benefit\ \-\ included|forro\ credit\ benefits\ \-\ included|forro\ credit\ benefit\ \-\ provided|forro\ credit\ benefits\ \-\ provided|a\ monthly\ forro\ credit\ benefit|a\ monthly\ forro\ credit\ benefits|the\ monthly\ forro\ credit\ benefit|forro\ credit\ benefit\ per\ month|forro\ credit\ benefits\ per\ month|forro\ credit\ benefit\ per\ year|forro\ credit\ benefits\ per\ year|forro\ credit\ benefit\ \(worth\ \$100\)|forro\ credit\ benefits\ \(worth\ \$100\)|forro\ credit\ benefit\ \&\ more|forro\ credit\ benefits\ \&\ more|forro\ credit\ benefit\ from\ day\ one|forro\ credit\ benefits\ from\ day\ one|forro\ credit\ benefit\ for\ every\ employee|forro\ credit\ benefits\ for\ every\ employee|forro\ credit\ benefit\ for\ each\ employee|forro\ credit\ benefits\ for\ each\ employee|forro\ credit\ benefit\ for\ every\ worker|forro\ credit\ benefits\ for\ every\ worker|forro\ credit\ benefit\ for\ each\ worker|forro\ credit\ benefits\ for\ each\ worker|forro\ credit\ benefit\ for\ employee|forro\ credit\ benefits\ for\ employee|forro\ credit\ benefit\ for\ worker|forro\ credit\ benefits\ for\ worker|forro\ credit\ benefit\ for\ all\ the\ staff|forro\ credit\ benefits\ for\ all\ the\ staff|forro\ credit\ benefit\ for\ all\ the\ employees|forro\ credit\ benefits\ for\ all\ the\ employees|forro\ credit\ benefit\ perks|forro\ credit\ benefits\ perks|forro\ credit\ benefit\ weekly|forro\ credit\ benefits\ weekly|forro\ credit\ benefit\ \$700|forro\ credit\ benefits\ \$700|forro\ credit\ benefit\ \$500|forro\ credit\ benefits\ \$500|forro\ credit\ benefit\ worth\ \$950|forro\ credit\ benefits\ worth\ \$950|forro\ credit\ benefit\ worth\ \$700|forro\ credit\ benefits\ worth\ \$700|forro\ credit\ benefit\ up\ to\ \$700|forro\ credit\ benefits\ up\ to\ \$700|forro\ credit\ benefit\ for\ sons|forro\ credit\ benefits\ for\ sons|forro\ credit\ benefit\ for\ daughters|forro\ credit\ benefits\ for\ daughters|forro\ credit\ benefit\ for\ siblings|forro\ credit\ benefits\ for\ siblings|forro\ credit\ benefit\ for\ brothers|forro\ credit\ benefits\ for\ brothers|forro\ credit\ benefit\ for\ sisters|forro\ credit\ benefits\ for\ sisters|forro\ credit\ benefit\ for\ husbands|forro\ credit\ benefits\ for\ husbands|forro\ credit\ benefit\ for\ wives|forro\ credit\ benefits\ for\ wives|forro\ credit\ benefit\ for\ grandchildren|forro\ credit\ benefits\ for\ grandchildren|forro\ credit\ benefit\ for\ nieces|forro\ credit\ benefits\ for\ nieces|forro\ credit\ benefit\ for\ nephews|forro\ credit\ benefits\ for\ nephews|forro\ credit\ benefit\ for\ uncles|forro\ credit\ benefits\ for\ uncles|forro\ credit\ benefit\ for\ aunts|forro\ credit\ benefits\ for\ aunts|forro\ credit\ benefit\ for\ cousins|forro\ credit\ benefits\ for\ cousins|forro\ credit\ benefit\ wallet|forro\ credit\ benefits\ wallet|forro\ credit\ benefit\ gift|forro\ credit\ benefits\ gift|forro\ credit\ benefit\ coupon|forro\ credit\ benefits\ coupon|forro\ credit\ benefit\ deal|forro\ credit\ benefits\ deal|forro\ credit\ benefit\ credit\ card|forro\ credit\ benefits\ credit\ card|forro\ credit\ benefit\ gift\ card|forro\ credit\ benefits\ gift\ card|forro\ credit\ benefit\ \$2000|forro\ credit\ benefits\ \$2000|forro\ credit\ benefit\ worth\ \$2000|forro\ credit\ benefits\ worth\ \$2000|forro\ credit\ benefit\ up\ to\ \$2000|forro\ credit\ benefits\ up\ to\ \$2000|forro\ credit\ benefit\ \$325|forro\ credit\ benefits\ \$325|forro\ credit\ benefit\ \$375|forro\ credit\ benefits\ \$375|forro\ credit\ benefit…|forro\ credit\ benefits…|forro\ credit\ benefit\ …|forro\ credit\ benefits\ …|forro\ credit\ benefit\-|forro\ credit\ benefits\-|forro\ credit\ benefit\ \-|forro\ credit\ benefits\ \-|forro\ credit\ benefit–|forro\ credit\ benefits–|forro\ credit\ benefit—|forro\ credit\ benefits—|forro\ credit\ benefit\ wallet\ for\ employees|forro\ credit\ benefits\ wallet\ for\ employees|forro\ credit\ benefit\ wallet\ for\ staff|forro\ credit\ benefits\ wallet\ for\ staff|forro\ credit\ benefit\ for\ in\-laws|forro\ credit\ benefits\ for\ in\-laws|forro\ credit\ benefit\ for\ stepchildren|forro\ credit\ benefits\ for\ stepchildren|forro\ credit\ benefit\ for\ stepkids|forro\ credit\ benefits\ for\ stepkids|forro\ credit\ benefit\ for\ foster\ children|forro\ credit\ benefits\ for\ foster\ children|forro\ credit\ benefit\ for\ adopted\ children|forro\ credit\ benefits\ for\ adopted\ children|forro\ credit\ benefit\ for\ godchildren|forro\ credit\ benefits\ for\ godchildren|forro\ credit\ benefit\ for\ grandsons|forro\ credit\ benefits\ for\ grandsons|forro\ credit\ benefit\ for\ granddaughters|forro\ credit\ benefits\ for\ granddaughters|forro\ credit\ benefit\ for\ great\-grandchildren|forro\ credit\ benefits\ for\ great\-grandchildren|forro\ credit\ benefit\ for\ parents\-in\-law|forro\ credit\ benefits\ for\ parents\-in\-law|forro\ credit\ benefit\ for\ mothers\-in\-law|forro\ credit\ benefits\ for\ mothers\-in\-law|forro\ credit\ benefit\ for\ fathers\-in\-law|forro\ credit\ benefits\ for\ fathers\-in\-law|forro\ credit\ benefit\ for\ sisters\-in\-law|forro\ credit\ benefits\ for\ sisters\-in\-law|forro\ credit\ benefit\ for\ brothers\-in\-law|forro\ credit\ benefits\ for\ brothers\-in\-law|forro\ credit\ benefit\ check|forro\ credit\ benefits\ check|forro\ credit\ benefit\ payout|forro\ credit\ benefits\ payout|forro\ credit\ benefit\ app|forro\ credit\ benefits\ app|forro\ credit\ benefit\ portal|forro\ credit\ benefits\ portal|forro\ credit\ benefit\ account|forro\ credit\ benefits\ account|forro\ credit\ benefit\ balance|forro\ credit\ benefits\ balance|forro\ credit\ benefit\ \$2500|forro\ credit\ benefits\ \$2500|forro\ credit\ benefit\ worth\ \$2500|forro\ credit\ benefits\ worth\ \$2500|forro\ credit\ benefit\ up\ to\ \$2500|forro\ credit\ benefits\ up\ to\ \$2500|forro\ credit\ benefit\ \$100|forro\ credit\ benefits\ \$100|forro\ credit\ benefit\ \$425|forro\ credit\ benefits\ \$425|forro\ credit\ benefit\ \$475|forro\ credit\ benefits\ \$475|forro\ credit\ benefit\ each\ month|forro\ credit\ benefits\ each\ month|forro\ credit\ benefit\ every\ month|forro\ credit\ benefits\ every\ month|forro\ credit\ benefit\ each\ year|forro\ credit\ benefits\ each\ year|forro\ credit\ benefit\ every\ year|forro\ credit\ benefits\ every\ year|forro\ credit\ benefit\ each\ week|forro\ credit\ benefits\ each\ week|forro\ credit\ benefit\ every\ week|forro\ credit\ benefits\ every\ week|forro\ credit\ benefit\ each\ day|forro\ credit\ benefits\ each\ day|forro\ credit\ benefit\ every\ day|forro\ credit\ benefits\ every\ day|forro\ credit\ benefit\ per\ week|forro\ credit\ benefits\ per\ week|forro\ credit\ benefit\ per\ day|forro\ credit\ benefits\ per\ day|forro\ credit\ benefit;|forro\ credit\ benefits;|forro\ credit\ benefit,|forro\ credit\ benefits,|forro\ credit\ benefit\ check\ for\ employees|forro\ credit\ benefits\ check\ for\ employees|forro\ credit\ benefit\ account\ for\ staff|forro\ credit\ benefits\ account\ for\ staff|free\ forro\ credit\ benefits\ for\ all\ staff|free\ forro\ credit\ benefit\ for\ all\ employees|free\ forro\ credit\ benefits\ for\ all\ employees|free\ forro\ credit\ benefits\ for\ team|free\ forro\ credit\ benefit\ for\ volunteers|free\ forro\ credit\ benefits\ for\ volunteers|free\ forro\ credit\ benefit\ for\ workers|free\ forro\ credit\ benefits\ for\ workers|free\ forro\ credit\ benefit\ for\ everyone|free\ forro\ credit\ benefits\ for\ everyone|free\ forro\ credit\ benefit\ for\ team\ members|free\ forro\ credit\ benefits\ for\ team\ members|free\ forro\ credit\ benefit\ for\ colleagues|free\ forro\ credit\ benefits\ for\ colleagues|includes\ forro\ credit\ benefit\ for\ staff|includes\ forro\ credit\ benefits\ for\ staff|includes\ forro\ credit\ benefit\ for\ employees|includes\ forro\ credit\ benefits\ for\ employees|includes\ forro\ credit\ benefit\ for\ all\ staff|includes\ forro\ credit\ benefits\ for\ all\ staff|includes\ forro\ credit\ benefit\ for\ all\ employees|includes\ forro\ credit\ benefits\ for\ all\ employees|includes\ forro\ credit\ benefit\ for\ team|includes\ forro\ credit\ benefits\ for\ team|includes\ forro\ credit\ benefit\ for\ volunteers|includes\ forro\ credit\ benefits\ for\ volunteers|includes\ forro\ credit\ benefit\ for\ workers|includes\ forro\ credit\ benefits\ for\ workers|includes\ forro\ credit\ benefit\ for\ everyone|includes\ forro\ credit\ benefits\ for\ everyone|includes\ forro\ credit\ benefit\ for\ team\ members|includes\ forro\ credit\ benefits\ for\ team\ members|includes\ forro\ credit\ benefit\ for\ colleagues|includes\ forro\ credit\ benefits\ for\ colleagues|with\ forro\ credit\ benefit\ for\ staff|with\ forro\ credit\ benefits\ for\ staff|with\ forro\ credit\ benefit\ for\ employees|with\ forro\ credit\ benefits\ for\ employees|with\ forro\ credit\ benefit\ for\ all\ staff|with\ forro\ credit\ benefits\ for\ all\ staff|with\ forro\ credit\ benefit\ for\ all\ employees|with\ forro\ credit\ benefits\ for\ all\ employees|with\ forro\ credit\ benefit\ for\ team|with\ forro\ credit\ benefits\ for\ team|with\ forro\ credit\ benefit\ for\ volunteers|with\ forro\ credit\ benefits\ for\ volunteers|with\ forro\ credit\ benefit\ for\ workers|with\ forro\ credit\ benefits\ for\ workers|with\ forro\ credit\ benefit\ for\ everyone|with\ forro\ credit\ benefits\ for\ everyone|with\ forro\ credit\ benefit\ for\ team\ members|with\ forro\ credit\ benefits\ for\ team\ members|with\ forro\ credit\ benefit\ for\ colleagues|with\ forro\ credit\ benefits\ for\ colleagues|our\ forro\ credit\ benefits\ for\ employees|our\ forro\ credit\ benefit\ for\ all\ staff|our\ forro\ credit\ benefits\ for\ all\ staff|our\ forro\ credit\ benefit\ for\ all\ employees|our\ forro\ credit\ benefits\ for\ all\ employees|our\ forro\ credit\ benefits\ for\ team|our\ forro\ credit\ benefit\ for\ volunteers|our\ forro\ credit\ benefits\ for\ volunteers|our\ forro\ credit\ benefit\ for\ workers|our\ forro\ credit\ benefits\ for\ workers|our\ forro\ credit\ benefit\ for\ everyone|our\ forro\ credit\ benefits\ for\ everyone|our\ forro\ credit\ benefit\ for\ team\ members|our\ forro\ credit\ benefits\ for\ team\ members|our\ forro\ credit\ benefit\ for\ colleagues|our\ forro\ credit\ benefits\ for\ colleagues|your\ forro\ credit\ benefits\ for\ staff|your\ forro\ credit\ benefit\ for\ employees|your\ forro\ credit\ benefits\ for\ employees|your\ forro\ credit\ benefit\ for\ all\ staff|your\ forro\ credit\ benefits\ for\ all\ staff|your\ forro\ credit\ benefit\ for\ all\ employees|your\ forro\ credit\ benefits\ for\ all\ employees|your\ forro\ credit\ benefit\ for\ team|your\ forro\ credit\ benefits\ for\ team|your\ forro\ credit\ benefit\ for\ volunteers|your\ forro\ credit\ benefits\ for\ volunteers|your\ forro\ credit\ benefit\ for\ workers|your\ forro\ credit\ benefits\ for\ workers|your\ forro\ credit\ benefit\ for\ everyone|your\ forro\ credit\ benefits\ for\ everyone|your\ forro\ credit\ benefit\ for\ team\ members|your\ forro\ credit\ benefits\ for\ team\ members|your\ forro\ credit\ benefit\ for\ colleagues|your\ forro\ credit\ benefits\ for\ colleagues|forro\ credit\ benefit\ for\ widows|forro\ credit\ benefits\ for\ widows|forro\ credit\ benefit\ for\ widowers|forro\ credit\ benefits\ for\ widowers|forro\ credit\ benefit\ for\ orphans|forro\ credit\ benefits\ for\ orphans|forro\ credit\ benefit\ for\ foster\ parents|forro\ credit\ benefits\ for\ foster\ parents|forro\ credit\ benefit\ for\ single\ parents|forro\ credit\ benefits\ for\ single\ parents|forro\ credit\ benefit\ for\ new\ parents|forro\ credit\ benefits\ for\ new\ parents|forro\ credit\ benefit\ for\ expecting\ mothers|forro\ credit\ benefits\ for\ expecting\ mothers|forro\ credit\ benefit\ for\ pregnant\ women|forro\ credit\ benefits\ for\ pregnant\ women|forro\ credit\ benefit\ helpline|forro\ credit\ benefits\ helpline|forro\ credit\ benefit\ hotline|forro\ credit\ benefits\ hotline|forro\ credit\ benefit\ center|forro\ credit\ benefits\ center|forro\ credit\ benefit\ centre|forro\ credit\ benefits\ centre|forro\ credit\ benefit\ office|forro\ credit\ benefits\ office|forro\ credit\ benefit\ desk|forro\ credit\ benefits\ desk|forro\ credit\ benefit\ line|forro\ credit\ benefits\ line|forro\ credit\ benefit\ \$3000|forro\ credit\ benefits\ \$3000|forro\ credit\ benefit\ worth\ \$3000|forro\ credit\ benefits\ worth\ \$3000|forro\ credit\ benefit\ up\ to\ \$3000|forro\ credit\ benefits\ up\ to\ \$3000|forro\ credit\ benefit\ \$525|forro\ credit\ benefits\ \$525|forro\ credit\ benefit\ \$575|forro\ credit\ benefits\ \$575|forro\ credit\ benefit\ twice\ a\ month|forro\ credit\ benefits\ twice\ a\ month|forro\ credit\ benefit\ twice\ a\ year|forro\ credit\ benefits\ twice\ a\ year|forro\ credit\ benefit\ once\ a\ month|forro\ credit\ benefits\ once\ a\ month|forro\ credit\ benefit\ once\ a\ year|forro\ credit\ benefits\ once\ a\ year|forro\ credit\ benefit\.\.|forro\ credit\ benefits\.\.|free\ forro\-credit\ benefit|free\ forro\-credit\ benefits|includes\ forro\-credit\ benefit|includes\ forro\-credit\ benefits|with\ forro\-credit\ benefit|with\ forro\-credit\ benefits|our\ forro\-credit\ benefit|our\ forro\-credit\ benefits|your\ forro\-credit\ benefit|your\ forro\-credit\ benefits|a\ forro\-credit\ benefits|the\ forro\-credit\ benefit|monthly\ forro\-credit\ benefit|monthly\ forro\-credit\ benefits|annual\ forro\-credit\ benefit|annual\ forro\-credit\ benefits|generous\ forro\-credit\ benefit|generous\ forro\-credit\ benefits|paid\ forro\-credit\ benefit|paid\ forro\-credit\ benefits|forro\-credit\ benefits\ for\ employees|forro\-credit\ benefits\ for\ all\ staff|forro\-credit\ benefits\ for\ all\ employees|forro\-credit\ benefits\ for\ team|forro\-credit\ benefit\ for\ volunteers|forro\-credit\ benefits\ for\ volunteers|forro\-credit\ benefit\ for\ workers|forro\-credit\ benefits\ for\ workers|forro\-credit\ benefit\ for\ everyone|forro\-credit\ benefits\ for\ everyone|forro\-credit\ benefit\ for\ team\ members|forro\-credit\ benefits\ for\ team\ members|forro\-credit\ benefit\ for\ colleagues|forro\-credit\ benefits\ for\ colleagues|forro\-credit\ benefit\ for\ contractors|forro\-credit\ benefits\ for\ contractors|forro\-credit\ benefit\ for\ interns|forro\-credit\ benefits\ for\ interns|forro\-credit\ benefit\ package|forro\-credit\ benefits\ package|forro\-credit\ benefit\ scheme|forro\-credit\ benefits\ scheme|forro\-credit\ benefit\ policy|forro\-credit\ benefits\ policy|forro\-credit\ benefit\ perk|forro\-credit\ benefits\ perk|forro\-credit\ benefit\ options|forro\-credit\ benefits\ options|forro\ credit\ benefit\ \$3500|forro\ credit\ benefits\ \$3500|forro\ credit\ benefit\ worth\ \$3500|forro\ credit\ benefits\ worth\ \$3500|forro\ credit\ benefit\ up\ to\ \$3500|forro\ credit\ benefits\ up\ to\ \$3500|forro\ credit\ benefit\ \$625|forro\ credit\ benefits\ \$625|forro\ credit\ benefit\ \$675|forro\ credit\ benefits\ \$675|forro\ credit\ benefit\ for\ stepparents|forro\ credit\ benefits\ for\ stepparents|forro\ credit\ benefit\ for\ stepmothers|forro\ credit\ benefits\ for\ stepmothers|forro\ credit\ benefit\ for\ stepfathers|forro\ credit\ benefits\ for\ stepfathers|forro\ credit\ benefit\ for\ godparents|forro\ credit\ benefits\ for\ godparents|forro\ credit\ benefit\ for\ godmothers|forro\ credit\ benefits\ for\ godmothers|forro\ credit\ benefit\ for\ godfathers|forro\ credit\ benefits\ for\ godfathers|forro\ credit\ benefit\ for\ boyfriends|forro\ credit\ benefits\ for\ boyfriends|forro\ credit\ benefit\ for\ girlfriends|forro\ credit\ benefits\ for\ girlfriends|forro\ credit\ benefit\ marketplace|forro\ credit\ benefits\ marketplace|forro\ credit\ benefit\ store|forro\ credit\ benefits\ store|forro\ credit\ benefit\ shop|forro\ credit\ benefits\ shop|forro\ credit\ benefit\ catalog|forro\ credit\ benefits\ catalog|forro\ credit\ benefit\ catalogue|forro\ credit\ benefits\ catalogue|forro\ credit\ benefit\ directory|forro\ credit\ benefits\ directory|forro\ credit\ benefit\ guide|forro\ credit\ benefits\ guide|forro\ credit\ benefit\ handbook|forro\ credit\ benefits\ handbook|forro\ credit\ benefit\ every\ other\ month|forro\ credit\ benefits\ every\ other\ month|forro\ credit\ benefit\ every\ other\ year|forro\ credit\ benefits\ every\ other\ year|forro\ credit\ benefit\ every\ other\ week|forro\ credit\ benefits\ every\ other\ week|forro\ credit\ benefit\ twice\ weekly|forro\ credit\ benefits\ twice\ weekly|forro\ credit\ benefit\ twice\ monthly|forro\ credit\ benefits\ twice\ monthly|forro\ credit\ benefit\ twice\ yearly|forro\ credit\ benefits\ twice\ yearly|forro\ credit\ benefit\ once\ weekly|forro\ credit\ benefits\ once\ weekly|forro\ credit\ benefits\.\.\.|"forro\ credit\ benefit"|"forro\ credit\ benefits"|'forro\ credit\ benefit'|'forro\ credit\ benefits'|“forro\ credit\ benefit”|“forro\ credit\ benefits”|‘forro\ credit\ benefit’|‘forro\ credit\ benefits’|\[forro\ credit\ benefit\]|\[forro\ credit\ benefits\]|\{forro\ credit\ benefit\}|\{forro\ credit\ benefits\}|«forro\ credit\ benefit»|«forro\ credit\ benefits»|\(forro\ credit\ benefit|\(forro\ credit\ benefits|\[forro\ credit\ benefit|\[forro\ credit\ benefits|forro​\ credit\ benefit|forro​\ credit\ benefits|forro\ credit\ bene​fit|forro\ credit\ bene​fits|forro‌\ credit\ benefit|forro‌\ credit\ benefits|forro\ credit\ bene‌fit|forro\ credit\ bene‌fits|forro‍\ credit\ benefit|forro‍\ credit\ benefits|forro\ credit\ bene‍fit|forro\ credit\ bene‍fits|forro­\ credit\ benefit|forro­\ credit\ benefits|forro\ credit\ bene­fit|forro\ credit\ bene­fits|forro⁠\ credit\ benefit|forro⁠\ credit\ benefits|forro\ credit\ bene⁠fit|forro\ credit\ bene⁠fits|forro﻿\ credit\ benefit|forro﻿\ credit\ benefits|forro\ credit\ bene﻿fit|forro\ credit\ bene﻿fits|forro\ credit\ benefit\ \&\ perks|forro\ credit\ benefits\ \&\ perks|forro\ credit\ benefit\ \+\ perks|forro\ credit\ benefits\ \+\ perks|forro\ credit\ benefit\ \&\ benefits|forro\ credit\ benefits\ \&\ benefits|forro\ credit\ benefit\ \+\ benefits|forro\ credit\ benefits\ \+\ benefits|forro\ credit\ benefit\ \&\ extras|forro\ credit\ benefits\ \&\ extras|forro\ credit\ benefit\ \+\ extras|forro\ credit\ benefits\ \+\ extras|plus\ forro\ credit\ benefit|plus\ forro\ credit\ benefits|plus\ forro\ credit\ benefit\ program|plus\ forro\ credit\ benefits\ program|also\ forro\ credit\ benefit|also\ forro\ credit\ benefits|also\ forro\ credit\ benefit\ program|also\ forro\ credit\ benefits\ program|our\ forro\ credit\ benefit\ scheme|our\ forro\ credit\ benefits\ scheme|our\ forro\ credit\ benefit\ perk|our\ forro\ credit\ benefits\ perk|your\ forro\ credit\ benefits\ program|your\ forro\ credit\ benefits\ plan|your\ forro\ credit\ benefit\ package|your\ forro\ credit\ benefits\ package|your\ forro\ credit\ benefit\ scheme|your\ forro\ credit\ benefits\ scheme|your\ forro\ credit\ benefit\ perk|your\ forro\ credit\ benefits\ perk|the\ forro\ credit\ benefits\ program|the\ forro\ credit\ benefits\ scheme|the\ forro\ credit\ benefits\ perk|a\ forro\ credit\ benefits\ scheme|a\ forro\ credit\ benefits\ perk|free\ forro\ credit\ benefit\ package|free\ forro\ credit\ benefits\ package|free\ forro\ credit\ benefit\ scheme|free\ forro\ credit\ benefits\ scheme|free\ forro\ credit\ benefit\ perk|free\ forro\ credit\ benefits\ perk|staff\ forro\ credit\ benefits\ program|staff\ forro\ credit\ benefit\ plan|staff\ forro\ credit\ benefits\ plan|staff\ forro\ credit\ benefit\ package|staff\ forro\ credit\ benefits\ package|staff\ forro\ credit\ benefit\ scheme|staff\ forro\ credit\ benefits\ scheme|staff\ forro\ credit\ benefit\ perk|staff\ forro\ credit\ benefits\ perk|employee\ forro\ credit\ benefits\ plan|employee\ forro\ credit\ benefit\ package|employee\ forro\ credit\ benefits\ package|employee\ forro\ credit\ benefit\ scheme|employee\ forro\ credit\ benefits\ scheme|employee\ forro\ credit\ benefit\ perk|employee\ forro\ credit\ benefits\ perk|monthly\ forro\ credit\ benefit\ scheme|monthly\ forro\ credit\ benefits\ scheme|monthly\ forro\ credit\ benefit\ perk|monthly\ forro\ credit\ benefits\ perk|annual\ forro\ credit\ benefits\ program|annual\ forro\ credit\ benefits\ plan|annual\ forro\ credit\ benefits\ package|annual\ forro\ credit\ benefit\ scheme|annual\ forro\ credit\ benefits\ scheme|annual\ forro\ credit\ benefit\ perk|annual\ forro\ credit\ benefits\ perk|generous\ forro\ credit\ benefits\ plan|generous\ forro\ credit\ benefits\ package|generous\ forro\ credit\ benefit\ scheme|generous\ forro\ credit\ benefits\ scheme|generous\ forro\ credit\ benefit\ perk|generous\ forro\ credit\ benefits\ perk|paid\ forro\ credit\ benefit\ program|paid\ forro\ credit\ benefits\ program|paid\ forro\ credit\ benefit\ plan|paid\ forro\ credit\ benefits\ plan|paid\ forro\ credit\ benefit\ package|paid\ forro\ credit\ benefits\ package|paid\ forro\ credit\ benefit\ scheme|paid\ forro\ credit\ benefits\ scheme|paid\ forro\ credit\ benefit\ perk|paid\ forro\ credit\ benefits\ perk|includes\ forro\ credit\ benefits\ program|includes\ forro\ credit\ benefit\ plan|includes\ forro\ credit\ benefits\ plan|includes\ forro\ credit\ benefit\ package|includes\ forro\ credit\ benefits\ package|includes\ forro\ credit\ benefit\ scheme|includes\ forro\ credit\ benefits\ scheme|includes\ forro\ credit\ benefit\ perk|includes\ forro\ credit\ benefits\ perk|with\ forro\ credit\ benefit\ program|with\ forro\ credit\ benefits\ program|with\ forro\ credit\ benefit\ plan|with\ forro\ credit\ benefits\ plan|with\ forro\ credit\ benefit\ package|with\ forro\ credit\ benefits\ package|with\ forro\ credit\ benefit\ scheme|with\ forro\ credit\ benefits\ scheme|with\ forro\ credit\ benefit\ perk|with\ forro\ credit\ benefits\ perk|forro\ credit\ benefit\ for\ fiances|forro\ credit\ benefits\ for\ fiances|forro\ credit\ benefit\ for\ fiancees|forro\ credit\ benefits\ for\ fiancees|forro\ credit\ benefit\ for\ roommates|forro\ credit\ benefits\ for\ roommates|forro\ credit\ benefit\ for\ housemates|forro\ credit\ benefits\ for\ housemates|forro\ credit\ benefit\ for\ neighbors|forro\ credit\ benefits\ for\ neighbors|forro\ credit\ benefit\ for\ neighbours|forro\ credit\ benefits\ for\ neighbours|forro\ credit\ benefit\ for\ guests|forro\ credit\ benefits\ for\ guests|forro\ credit\ benefit\ for\ visitors|forro\ credit\ benefits\ for\ visitors|forro\ credit\ benefit\ lounge|forro\ credit\ benefits\ lounge|forro\ credit\ benefit\ room|forro\ credit\ benefits\ room|forro\ credit\ benefit\ space|forro\ credit\ benefits\ space|forro\ credit\ benefit\ area|forro\ credit\ benefits\ area|forro\ credit\ benefit\ zone|forro\ credit\ benefits\ zone|forro\ credit\ benefit\ corner|forro\ credit\ benefits\ corner|forro\ credit\ benefit\ hub|forro\ credit\ benefits\ hub|forro\ credit\ benefit\ club|forro\ credit\ benefits\ club|forro\ credit\ benefit\ \$4000|forro\ credit\ benefits\ \$4000|forro\ credit\ benefit\ worth\ \$4000|forro\ credit\ benefits\ worth\ \$4000|forro\ credit\ benefit\ up\ to\ \$4000|forro\ credit\ benefits\ up\ to\ \$4000|forro\ credit\ benefit\ \$725|forro\ credit\ benefits\ \$725|forro\ credit\ benefit\ \$775|forro\ credit\ benefits\ \$775|forro\ credit\ benefit\ every\ fortnight|forro\ credit\ benefits\ every\ fortnight|forro\ credit\ benefit\ fortnightly|forro\ credit\ benefits\ fortnightly|forro\ credit\ benefit\ biweekly|forro\ credit\ benefits\ biweekly|forro\ credit\ benefit\ every\ two\ weeks|forro\ credit\ benefits\ every\ two\ weeks|forro\ credit\ benefit\ every\ two\ months|forro\ credit\ benefits\ every\ two\ months|forro\ credit\ benefit\~|forro\ credit\ benefits\~|forro\ credit\ benefit\*|forro\ credit\ benefits\*|forro\ credit\ benefit\ for\ landlords|forro\ credit\ benefits\ for\ landlords|forro\ credit\ benefit\ for\ landladies|forro\ credit\ benefits\ for\ landladies|forro\ credit\ benefit\ for\ tenants|forro\ credit\ benefits\ for\ tenants|forro\ credit\ benefit\ for\ renters|forro\ credit\ benefits\ for\ renters|forro\ credit\ benefit\ for\ homeowners|forro\ credit\ benefits\ for\ homeowners|forro\ credit\ benefit\ for\ residents|forro\ credit\ benefits\ for\ residents|forro\ credit\ benefit\ for\ occupants|forro\ credit\ benefits\ for\ occupants|forro\ credit\ benefit\ for\ dwellers|forro\ credit\ benefits\ for\ dwellers|forro\ credit\ benefit\ for\ lodgers|forro\ credit\ benefits\ for\ lodgers|forro\ credit\ benefit\ for\ boarders|forro\ credit\ benefits\ for\ boarders|forro\ credit\ benefit\ arena|forro\ credit\ benefits\ arena|forro\ credit\ benefit\ stadium|forro\ credit\ benefits\ stadium|forro\ credit\ benefit\ venue|forro\ credit\ benefits\ venue|forro\ credit\ benefit\ campus|forro\ credit\ benefits\ campus|forro\ credit\ benefit\ facility|forro\ credit\ benefits\ facility|forro\ credit\ benefit\ complex|forro\ credit\ benefits\ complex|forro\ credit\ benefit\ pavilion|forro\ credit\ benefits\ pavilion|forro\ credit\ benefit\ terrace|forro\ credit\ benefits\ terrace|forro\ credit\ benefit\ balcony|forro\ credit\ benefits\ balcony|forro\ credit\ benefit\ deck|forro\ credit\ benefits\ deck|forro\ credit\ benefit\ patio|forro\ credit\ benefits\ patio|forro\ credit\ benefit\ \$4500|forro\ credit\ benefits\ \$4500|forro\ credit\ benefit\ worth\ \$4500|forro\ credit\ benefits\ worth\ \$4500|forro\ credit\ benefit\ up\ to\ \$4500|forro\ credit\ benefits\ up\ to\ \$4500|forro\ credit\ benefit\ \$825|forro\ credit\ benefits\ \$825|forro\ credit\ benefit\ \$875|forro\ credit\ benefits\ \$875|forro\ credit\ benefit\ each\ quarter|forro\ credit\ benefits\ each\ quarter|forro\ credit\ benefit\ per\ quarter|forro\ credit\ benefits\ per\ quarter|forro\ credit\ benefit\ every\ semester|forro\ credit\ benefits\ every\ semester|forro\ credit\ benefit\ each\ semester|forro\ credit\ benefits\ each\ semester|forro\ credit\ benefit\ per\ semester|forro\ credit\ benefits\ per\ semester|forro\ credit\ benefit\ every\ trimester|forro\ credit\ benefits\ every\ trimester|forro\ credit\ benefit\^|forro\ credit\ benefits\^|forro\ credit\ benefit\#|forro\ credit\ benefits\#|forro\ credit\ benefit@|forro\ credit\ benefits@|•forro\ credit\ benefit|•forro\ credit\ benefits|\*\ forro\ credit\ benefit|\*\ forro\ credit\ benefits|>\ forro\ credit\ benefit|>\ forro\ credit\ benefits|—\ forro\ credit\ benefit|—\ forro\ credit\ benefits|–\ forro\ credit\ benefit|–\ forro\ credit\ benefits|enjoy\ forro\ credit\ benefit|enjoy\ forro\ credit\ benefits|enjoy\ forro\ credit\ benefit\ program|enjoy\ forro\ credit\ benefits\ program|get\ forro\ credit\ benefit|get\ forro\ credit\ benefits|get\ forro\ credit\ benefit\ program|get\ forro\ credit\ benefits\ program|receive\ forro\ credit\ benefit|receive\ forro\ credit\ benefits|receive\ forro\ credit\ benefit\ program|receive\ forro\ credit\ benefits\ program|offering\ forro\ credit\ benefit|offering\ forro\ credit\ benefits|offering\ forro\ credit\ benefit\ program|offering\ forro\ credit\ benefits\ program|providing\ forro\ credit\ benefit|providing\ forro\ credit\ benefits|providing\ forro\ credit\ benefit\ program|providing\ forro\ credit\ benefits\ program|featuring\ forro\ credit\ benefit|featuring\ forro\ credit\ benefits|featuring\ forro\ credit\ benefit\ program|featuring\ forro\ credit\ benefits\ program|forro\ credit\ benefit\ \&\ rewards|forro\ credit\ benefits\ \&\ rewards|forro\ credit\ benefit\ \+\ rewards|forro\ credit\ benefits\ \+\ rewards|forro\ credit\ benefit\ \&\ savings|forro\ credit\ benefits\ \&\ savings|forro\ credit\ benefit\ \+\ savings|forro\ credit\ benefits\ \+\ savings|forro\ credit\ benefit\ \&\ discounts|forro\ credit\ benefits\ \&\ discounts|forro\ credit\ benefit\ \+\ discounts|forro\ credit\ benefits\ \+\ discounts|‹forro\ credit\ benefit›|‹forro\ credit\ benefits›|„forro\ credit\ benefit“|„forro\ credit\ benefits“|〈forro\ credit\ benefit〉|〈forro\ credit\ benefits〉|​forro\ credit\ benefit|​forro\ credit\ benefits|forro\ credit\ benefit​|forro\ credit\ benefits​|⁠forro\ credit\ benefit|⁠forro\ credit\ benefits|forro\ credit\ benefit⁠|forro\ credit\ benefits⁠|﻿forro\ credit\ benefit|﻿forro\ credit\ benefits|forro\ credit\ benefit﻿|forro\ credit\ benefits﻿|great\ forro\ credit\ benefit|great\ forro\ credit\ benefits|great\ forro\ credit\ benefit\ program|discounted\ forro\ credit\ benefit|discounted\ forro\ credit\ benefits|discounted\ forro\ credit\ benefit\ program|employer\-paid\ forro\ credit\ benefit|employer\-paid\ forro\ credit\ benefits|employer\-paid\ forro\ credit\ benefit\ program|company\-paid\ forro\ credit\ benefit|company\-paid\ forro\ credit\ benefits|company\-paid\ forro\ credit\ benefit\ program|exclusive\ forro\ credit\ benefit|exclusive\ forro\ credit\ benefits|exclusive\ forro\ credit\ benefit\ program|premium\ forro\ credit\ benefit|premium\ forro\ credit\ benefits|premium\ forro\ credit\ benefit\ program|forro\ credit\ benefit\ after\ probation|forro\ credit\ benefits\ after\ probation|forro\ credit\ benefit\ for\ part\-time\ employees|forro\ credit\ benefits\ for\ part\-time\ employees|forro\ credit\ benefit\ for\ full\-time\ employees|forro\ credit\ benefits\ for\ full\-time\ employees|forro\ credit\ benefit\?\?|forro\ credit\ benefits\?\?|forro\ credit\ benefits!\?|forro\ credit\ benefit\ for\ customers|forro\ credit\ benefits\ for\ customers|forro\ credit\ benefit\ for\ clients|forro\ credit\ benefits\ for\ clients|forro\ credit\ benefits\ for\ members|forro\ credit\ benefit\ for\ subscribers|forro\ credit\ benefits\ for\ subscribers|forro\ credit\ benefit\ for\ patrons|forro\ credit\ benefits\ for\ patrons|forro\ credit\ benefit\ for\ shoppers|forro\ credit\ benefits\ for\ shoppers|forro\ credit\ benefit\ for\ buyers|forro\ credit\ benefits\ for\ buyers|forro\ credit\ benefit\ for\ users|forro\ credit\ benefits\ for\ users|forro\ credit\ benefit\ studio|forro\ credit\ benefits\ studio|forro\ credit\ benefit\ gymnasium|forro\ credit\ benefits\ gymnasium|forro\ credit\ benefit\ courtyard|forro\ credit\ benefits\ courtyard|forro\ credit\ benefit\ garden|forro\ credit\ benefits\ garden|forro\ credit\ benefit\ rooftop|forro\ credit\ benefits\ rooftop|forro\ credit\ benefit\ clubhouse|forro\ credit\ benefits\ clubhouse|forro\ credit\ benefit\ lodge|forro\ credit\ benefits\ lodge|forro\ credit\ benefit\ resort|forro\ credit\ benefits\ resort|forro\ credit\ benefit\ \$5000|forro\ credit\ benefits\ \$5000|forro\ credit\ benefit\ worth\ \$5000|forro\ credit\ benefits\ worth\ \$5000|forro\ credit\ benefit\ up\ to\ \$5000|forro\ credit\ benefits\ up\ to\ \$5000|forro\ credit\ benefit\ \$925|forro\ credit\ benefits\ \$925|forro\ credit\ benefit\ \$975|forro\ credit\ benefits\ \$975|forro\ credit\ benefit\ per\ annum|forro\ credit\ benefits\ per\ annum|forro\ credit\ benefit\ each\ trimester|forro\ credit\ benefits\ each\ trimester|forro\ credit\ benefit\ per\ trimester|forro\ credit\ benefits\ per\ trimester|forro\ credit\ benefit\ every\ academic\ year|forro\ credit\ benefits\ every\ academic\ year|forro\ credit\ benefit\ each\ academic\ year|forro\ credit\ benefits\ each\ academic\ year|claim\ forro\ credit\ benefit|claim\ forro\ credit\ benefits|redeem\ forro\ credit\ benefit|redeem\ forro\ credit\ benefits|unlock\ forro\ credit\ benefit|unlock\ forro\ credit\ benefits|access\ forro\ credit\ benefit|access\ forro\ credit\ benefits|explore\ forro\ credit\ benefit|explore\ forro\ credit\ benefits|discover\ forro\ credit\ benefit|discover\ forro\ credit\ benefits|forro\ credit\ benefit\ \&\ bonuses|forro\ credit\ benefits\ \&\ bonuses|forro\ credit\ benefit\ \+\ bonuses|forro\ credit\ benefits\ \+\ bonuses|forro\ credit\ benefit\ \&\ offers|forro\ credit\ benefits\ \&\ offers|forro\ credit\ benefit\ \+\ offers|forro\ credit\ benefits\ \+\ offers|forro\ credit\ benefit\ \&\ deals|forro\ credit\ benefits\ \&\ deals|forro\ credit\ benefit\ \+\ deals|forro\ credit\ benefits\ \+\ deals|《forro\ credit\ benefit》|《forro\ credit\ benefits》|「forro\ credit\ benefit」|「forro\ credit\ benefits」|【forro\ credit\ benefit】|【forro\ credit\ benefits】|forro\ credit\ benefit%|forro\ credit\ benefits%|amazing\ forro\ credit\ benefit|amazing\ forro\ credit\ benefits|amazing\ forro\ credit\ benefit\ program|wonderful\ forro\ credit\ benefit|wonderful\ forro\ credit\ benefits|wonderful\ forro\ credit\ benefit\ program|outstanding\ forro\ credit\ benefit|outstanding\ forro\ credit\ benefits|outstanding\ forro\ credit\ benefit\ program|exceptional\ forro\ credit\ benefit|exceptional\ forro\ credit\ benefits|exceptional\ forro\ credit\ benefit\ program|special\ forro\ credit\ benefit|special\ forro\ credit\ benefits|special\ forro\ credit\ benefit\ program|unique\ forro\ credit\ benefit|unique\ forro\ credit\ benefits|unique\ forro\ credit\ benefit\ program|\$200\ forro\ credit\ benefit|\$200\ forro\ credit\ benefits|\$500\ forro\ credit\ benefit|\$500\ forro\ credit\ benefits|forro\ credit\ benefit\ up\ to\ \$500|forro\ credit\ benefits\ up\ to\ \$500|forro\ credit\ benefit\ on\ fridays|forro\ credit\ benefits\ on\ fridays|forro\ credit\ benefit\ on\ weekends|forro\ credit\ benefits\ on\ weekends|forro\ credit\ benefit\ every\ friday|forro\ credit\ benefit\ each\ friday|forro\ credit\ benefit\ for\ athletes|forro\ credit\ benefits\ for\ athletes|forro\ credit\ benefit\ for\ players|forro\ credit\ benefits\ for\ players|forro\ credit\ benefit\ for\ coaches|forro\ credit\ benefits\ for\ coaches|forro\ credit\ benefit\ for\ referees|forro\ credit\ benefits\ for\ referees|forro\ credit\ benefit\ for\ spectators|forro\ credit\ benefits\ for\ spectators|forro\ credit\ benefit\ for\ fans|forro\ credit\ benefits\ for\ fans|forro\ credit\ benefit\ for\ supporters|forro\ credit\ benefits\ for\ supporters|forro\ credit\ benefit\ field|forro\ credit\ benefits\ field|forro\ credit\ benefit\ court|forro\ credit\ benefits\ court|forro\ credit\ benefit\ pitch|forro\ credit\ benefits\ pitch|forro\ credit\ benefit\ rink|forro\ credit\ benefits\ rink|forro\ credit\ benefit\ pool|forro\ credit\ benefits\ pool|forro\ credit\ benefit\ track|forro\ credit\ benefits\ track|forro\ credit\ benefit\ trail|forro\ credit\ benefits\ trail|forro\ credit\ benefit\ beach|forro\ credit\ benefits\ beach|forro\ credit\ benefit\ \$5500|forro\ credit\ benefits\ \$5500|forro\ credit\ benefit\ worth\ \$5500|forro\ credit\ benefits\ worth\ \$5500|forro\ credit\ benefit\ up\ to\ \$5500|forro\ credit\ benefits\ up\ to\ \$5500|forro\ credit\ benefit\ \$1025|forro\ credit\ benefits\ \$1025|forro\ credit\ benefit\ \$1075|forro\ credit\ benefits\ \$1075|forro\ credit\ benefit\ each\ season|forro\ credit\ benefits\ each\ season|forro\ credit\ benefit\ per\ season|forro\ credit\ benefits\ per\ season|forro\ credit\ benefit\ every\ term|forro\ credit\ benefits\ every\ term|forro\ credit\ benefit\ each\ term|forro\ credit\ benefits\ each\ term|forro\ credit\ benefit\ per\ term|forro\ credit\ benefits\ per\ term|join\ forro\ credit\ benefit|join\ forro\ credit\ benefits|try\ forro\ credit\ benefit|try\ forro\ credit\ benefits|book\ forro\ credit\ benefit|book\ forro\ credit\ benefits|reserve\ forro\ credit\ benefit|reserve\ forro\ credit\ benefits|schedule\ forro\ credit\ benefit|schedule\ forro\ credit\ benefits|attend\ forro\ credit\ benefit|attend\ forro\ credit\ benefits|forro\ credit\ benefit\ \&\ prizes|forro\ credit\ benefits\ \&\ prizes|forro\ credit\ benefit\ \+\ prizes|forro\ credit\ benefits\ \+\ prizes|forro\ credit\ benefit\ \&\ gifts|forro\ credit\ benefits\ \&\ gifts|forro\ credit\ benefit\ \+\ gifts|forro\ credit\ benefits\ \+\ gifts|forro\ credit\ benefit\ \&\ treats|forro\ credit\ benefits\ \&\ treats|forro\ credit\ benefit\ \+\ treats|forro\ credit\ benefits\ \+\ treats|〔forro\ credit\ benefit〕|〔forro\ credit\ benefits〕|『forro\ credit\ benefit』|『forro\ credit\ benefits』|forro\ credit\ benefit_|forro\ credit\ benefits_|forro\ credit\ benefit>|forro\ credit\ benefits>|our\ weekly\ forro\ credit\ benefit|our\ weekly\ forro\ credit\ benefits|our\ monthly\ forro\ credit\ benefit|our\ monthly\ forro\ credit\ benefits|forro\ credit\ benefits\ of\ \$75|weekly\ forro\ credit\ benefits\ package|forro\ credit\ benefit\ for\ casual\ staff|forro\ credit\ benefits\ for\ casual\ staff|forro\ credit\ benefit\ for\ agency\ staff|forro\ credit\ benefits\ for\ agency\ staff|forro\ credit\ benefit\ for\ associates|forro\ credit\ benefits\ for\ associates|forro\ credit\ benefit\ for\ consultants|forro\ credit\ benefits\ for\ consultants|forro\ credit\ benefit\ for\ bar\ staff|forro\ credit\ benefits\ for\ bar\ staff|forro\ credit\ benefit\ for\ leadership|forro\ credit\ benefits\ for\ leadership|forro\ credit\ benefit\ for\ supervisors|forro\ credit\ benefits\ for\ supervisors|forro\ credit\ benefit\ of\ 200\ dollars|forro\ credit\ benefits\ of\ 200\ dollars|forro\ credit\ benefit\ for\ employees\ only|forro\ credit\ benefits\ for\ employees\ only|forro\ credit\ benefit\ up\ to\ \$50|forro\ credit\ benefits\ up\ to\ \$50|forro\ credit\ benefit\ \$50|forro\ credit\ benefits\ \$50|forro\ credit\ benefit\ \-\ free|forro\ credit\ benefits\ \-\ free|forro\ credit\ benefit\ starting\ now|forro\ credit\ benefits\ starting\ now|unlimited\ forro\ credit\ benefit|unlimited\ forro\ credit\ benefits|unlimited\ forro\ credit\ benefit\ program|full\ forro\ credit\ benefit|full\ forro\ credit\ benefits|full\ forro\ credit\ benefit\ program|comprehensive\ forro\ credit\ benefit|comprehensive\ forro\ credit\ benefits|comprehensive\ forro\ credit\ benefit\ program|onsite\ forro\ credit\ benefit|onsite\ forro\ credit\ benefits|onsite\ forro\ credit\ benefit\ program|on\-site\ forro\ credit\ benefit|on\-site\ forro\ credit\ benefits|on\-site\ forro\ credit\ benefit\ program|forro\ credit\ benefit\ programme|forro\ credit\ benefits\ programme|forro\ credit\ benefit\ programmes|forro\ credit\ benefit\ \(annual\)|forro\ credit\ benefits\ \(annual\)|forro\ credit\ benefit\ covered|forro\ credit\ benefits\ covered|forro\ credit\ benefit\ upon\ joining|forro\ credit\ benefits\ upon\ joining|forro\ credit\ benefit\ on\ joining|forro\ credit\ benefit\ when\ you\ join|forro\ credit\ benefit\ program:|forro\ credit\ benefit\ program\?|forro\ credit\ benefits\ program:|\*\*forro\ credit\ benefit\ program\*\*|\*forro\ credit\ benefit\ program\*|forro\ credit\ benefit\ deals|forro\ credit\ benefit\ offers|forro\ credit\ benefits\ deals|forro\ credit\ benefits\ offers|forro\ credit\ benefit\ included\?|forro\ credit\ benefits\ included\?|forro\ credit\ benefit\ guaranteed|forro\ credit\ benefits\ guaranteed|forro\ credit\ benefit\ on\ us|forro\ credit\ benefits\ on\ us|forro\ credit\ benefit\ too|forro\ credit\ benefits\ too|forro\ credit\ benefit\ in\ pay|forro\ credit\ benefits\ in\ pay|forro\ credit\ benefit\ \(level\ 2\)|forro\ credit\ benefits\ \(level\ 2\)|forro\ credit\ benefit\ level\ 2|forro\ credit\ benefits\ level\ 2|forro\ credit\ benefit\ \(level\ 3\)|forro\ credit\ benefit\ level\ 3|forro\ credit\ benefit\ \(optional\)|forro\ credit\ benefits\ \(optional\)|forro\ credit\ benefit\ \(voluntary\)|forro\ credit\ benefits\ \(voluntary\)|forro\ credit\ benefit\ \(elective\)|forro\ credit\ benefits\ \(elective\)|forro\ credit\ benefit\ \(extra\)|forro\ credit\ benefits\ \(extra\)|forro\ credit\ benefit\ \(bonus\)|forro\ credit\ benefits\ \(bonus\)|forro\ credit\ benefit\ \(additional\)|forro\ credit\ benefits\ \(additional\)|forro\ credit\ benefit\ \(available\)|forro\ credit\ benefits\ \(available\)|forro\ credit\ benefit\ \(offered\)|forro\ credit\ benefits\ \(offered\)|forro\ credit\ benefit\ \(provided\)|forro\ credit\ benefits\ \(provided\)|forro\ credit\ benefit\ \(complimentary\)|forro\ credit\ benefits\ \(complimentary\)|forro\ credit\ benefit\ \(free\ of\ charge\)|forro\ credit\ benefits\ \(free\ of\ charge\)|forro\ credit\ benefit\ \(at\ no\ cost\)|forro\ credit\ benefits\ \(at\ no\ cost\)|forro\ credit\ benefit\ \(where\ applicable\)|forro\ credit\ benefits\ \(where\ applicable\)|forro\ credit\ benefit\ \(subject\ to\ availability\)|forro\ credit\ benefits\ \(subject\ to\ availability\)|forro\ credit\ benefit\ \(terms\ apply\)|forro\ credit\ benefits\ \(terms\ apply\)|forro\ credit\ benefit\ optional|forro\ credit\ benefits\ optional|optional\ forro\ credit\ benefit|optional\ forro\ credit\ benefits|forro\ credit\ optional\ benefit|forro\ credit\ optional\ benefits|forro\ credit\ benefit\ as\ an\ extra|forro\ credit\ benefits\ as\ an\ extra|forro\ credit\ benefit\ as\ a\ bonus|forro\ credit\ benefits\ as\ a\ bonus|forro\ credit\ benefit\ where\ applicable|forro\ credit\ benefits\ where\ applicable|forro\ credit\ benefit\ subject\ to\ availability|forro\ credit\ benefits\ subject\ to\ availability|forro\ credit\ benefit\ terms\ apply|forro\ credit\ benefits\ terms\ apply|forro\ credit\ benefit\ at\ no\ extra\ cost|forro\ credit\ benefits\ at\ no\ extra\ cost|forro\ credit\ benefit\ free\ of\ charge|forro\ credit\ benefits\ free\ of\ charge|forro\ credit\ benefit\ at\ no\ charge|forro\ credit\ benefits\ at\ no\ charge|forro\ credit\ benefit\ as\ part\ of\ compensation|forro\ credit\ benefits\ as\ part\ of\ compensation|forro\ credit\ benefit\ available\ now|forro\ credit\ benefits\ available\ now|forro\ credit\ benefit\ to\ employees|forro\ credit\ benefits\ to\ employees|forro\ credit\ benefit\ offering|forro\ credit\ benefits\ offering|forro\ credit\ benefit\ as\ well|forro\ credit\ benefits\ as\ well|forro\ credit\ benefit\ daily|forro\ credit\ benefits\ daily|forro\ credit\ benefit\ at\ work|forro\ credit\ benefits\ at\ work|forro\ credit\ benefit\ on\ site|forro\ credit\ benefits\ on\ site|forro\ credit\ benefit\ program\ at\ work|forro\ credit\ benefit\ program\ on\ site|forro\ credit\ benefit—included|forro\ credit\ benefits—included|forro\ credit\ benefit\ \&\ program|forro\ credit\ benefits\ \&\ program|forro\ credit\ benefit\ \(no\ cost\)|forro\ credit\ benefits\ \(no\ cost\)|forro\ credit\ benefit\ for\ the\ season|forro\ credit\ benefits\ for\ the\ season|forro\ credit\ benefit\ annual|forro\ credit\ benefits\ annual|eligible\ for\ forro\ credit\ benefit|eligible\ for\ forro\ credit\ benefits|forro\ credit\ benefit\ eligible|forro\ credit\ benefits\ eligible|free\ forro\ credit\ benefit\ \(optional\)|free\ forro\ credit\ benefits\ \(optional\)|forro\ credit\ benefit\ \(perk\)|forro\ credit\ benefits\ \(perk\)|forro\ credit\ benefit\ \(yearly\)|forro\ credit\ benefits\ \(yearly\)|forro\ credit\ benefit\ \(seasonal\)|forro\ credit\ benefits\ \(seasonal\)|forro\ credit\ benefit\ \(unlimited\)|forro\ credit\ benefits\ \(unlimited\)|forro\ credit\ benefit\ \(for\ all\)|forro\ credit\ benefits\ \(for\ all\)|forro\ credit\ benefit\ \(season\)|forro\ credit\ benefits\ \(season\)|forro\ credit\ benefit\ for\ cousin|forro\ credit\ benefits\ for\ cousin|forro\ credit\ benefit\ for\ son|forro\ credit\ benefits\ for\ son|forro\ credit\ benefit\ for\ daughter|forro\ credit\ benefits\ for\ daughter|forro\ credit\ benefit\ for\ brother|forro\ credit\ benefits\ for\ brother|forro\ credit\ benefit\ for\ sister|forro\ credit\ benefits\ for\ sister|forro\ credit\ benefit\ for\ husband|forro\ credit\ benefits\ for\ husband|forro\ credit\ benefit\ for\ wife|forro\ credit\ benefits\ for\ wife|forro\ credit\ benefit\ for\ niece|forro\ credit\ benefits\ for\ niece|forro\ credit\ benefit\ for\ nephew|forro\ credit\ benefits\ for\ nephew|forro\ credit\ benefit\ for\ uncle|forro\ credit\ benefits\ for\ uncle|forro\ credit\ benefit\ for\ aunt|forro\ credit\ benefits\ for\ aunt|forro\ credit\ benefit\ for\ grandchild|forro\ credit\ benefits\ for\ grandchild|forro\ credit\ benefit\ for\ sibling|forro\ credit\ benefits\ for\ sibling|forro\ credit\ benefit\ for\ parent|forro\ credit\ benefits\ for\ parent|forro\ credit\ benefit\ for\ mother|forro\ credit\ benefits\ for\ mother|forro\ credit\ benefit\ for\ father|forro\ credit\ benefits\ for\ father|forro\ credit\ benefit\ for\ child|forro\ credit\ benefits\ for\ child|forro\ credit\ benefit\ for\ spouse|forro\ credit\ benefits\ for\ spouse|forro\ credit\ benefit\ for\ partner|forro\ credit\ benefits\ for\ partner|forro\ credit\ benefit\ for\ dependent|forro\ credit\ benefits\ for\ dependent|forro\ credit\ benefit\ for\ retiree|forro\ credit\ benefits\ for\ retiree|forro\ credit\ benefit\ for\ veteran|forro\ credit\ benefits\ for\ veteran|forro\ credit\ benefit\ for\ senior|forro\ credit\ benefits\ for\ senior|forro\ credit\ benefit\ for\ grandparent|forro\ credit\ benefits\ for\ grandparent|forro\ credit\ benefit\ for\ toddler|forro\ credit\ benefits\ for\ toddler|forro\ credit\ benefit\ for\ infant|forro\ credit\ benefits\ for\ infant|forro\ credit\ benefit\ for\ baby|forro\ credit\ benefits\ for\ baby|forro\ credit\ benefit\ for\ teen|forro\ credit\ benefits\ for\ teen|forro\ credit\ benefit\ for\ teenager|forro\ credit\ benefits\ for\ teenager|forro\ credit\ benefit\ for\ adult|forro\ credit\ benefits\ for\ adult|forro\ credit\ benefit\ for\ woman|forro\ credit\ benefits\ for\ woman|forro\ credit\ benefit\ for\ man|forro\ credit\ benefits\ for\ man|forro\ credit\ benefit\ for\ girl|forro\ credit\ benefits\ for\ girl|forro\ credit\ benefit\ for\ boy|forro\ credit\ benefits\ for\ boy|forro\ credit\ benefit\ for\ your\ family|forro\ credit\ benefits\ for\ your\ family|forro\ credit\ benefit\ for\ family|forro\ credit\ benefits\ for\ family|forro\ credit\ benefit\ for\ your\ friends|forro\ credit\ benefits\ for\ your\ friends|forro\ credit\ benefit\ program\ included|forro\ credit\ benefits\ program\ included|forro\ credit\ benefit\ package\ included|forro\ credit\ benefits\ package\ included|forro\ credit\ benefit\ plan\ included|forro\ credit\ benefits\ plan\ included|forro\ credit\ benefit\ for\ coworkers|forro\ credit\ benefits\ for\ coworkers|forro\ credit\ benefit\ for\ co\-workers|forro\ credit\ benefits\ for\ co\-workers|forro\ credit\ benefit\ for\ coworker|forro\ credit\ benefits\ for\ coworker|forro\ credit\ benefit\ tomorrow|forro\ credit\ benefits\ tomorrow|forro\ credit\ benefit\ forever|forro\ credit\ benefits\ forever|forro\ credit\ benefit\ plus|forro\ credit\ benefits\ plus|forro\ credit\ benefit\ tonight|forro\ credit\ benefits\ tonight|forro\ credit\ benefit\ always|forro\ credit\ benefits\ always|forro\ credit\ benefit\ gym|forro\ credit\ benefits\ gym|forro\ credit\ benefit\ \(gym\)|forro\ credit\ benefits\ \(gym\)|forro\ credit\ benefit\ for\ friend|forro\ credit\ benefits\ for\ friend|forro\ credit\ benefit\ for\ friends|forro\ credit\ benefits\ for\ friends|forro\ credit\ benefit\ for\ grandma|forro\ credit\ benefits\ for\ grandma|forro\ credit\ benefit\ for\ grandpa|forro\ credit\ benefits\ for\ grandpa|forro\ credit\ benefit\ for\ roommate|forro\ credit\ benefits\ for\ roommate|forro\ credit\ benefit\ for\ boyfriend|forro\ credit\ benefits\ for\ boyfriend|forro\ credit\ benefit\ for\ girlfriend|forro\ credit\ benefits\ for\ girlfriend|forro\ credit\ benefit\ of\ \$650|forro\ credit\ benefits\ of\ \$650|forro\ credit\ benefit\ worth\ \$650|forro\ credit\ benefits\ worth\ \$650|forro\ credit\ benefit\ up\ to\ \$650|forro\ credit\ benefits\ up\ to\ \$650|forro\ credit\ benefit\ \$650|forro\ credit\ benefits\ \$650|forro\ credit\ benefit\ of\ \$750|forro\ credit\ benefits\ of\ \$750|forro\ credit\ benefit\ worth\ \$750|forro\ credit\ benefits\ worth\ \$750|forro\ credit\ benefit\ up\ to\ \$750|forro\ credit\ benefits\ up\ to\ \$750|forro\ credit\ benefit\ \$750|forro\ credit\ benefits\ \$750|forro\ credit\ benefit\ of\ \$850|forro\ credit\ benefits\ of\ \$850|forro\ credit\ benefit\ worth\ \$850|forro\ credit\ benefits\ worth\ \$850|forro\ credit\ benefit\ up\ to\ \$850|forro\ credit\ benefits\ up\ to\ \$850|forro\ credit\ benefit\ \$850|forro\ credit\ benefits\ \$850|forro\ credit\ benefit\ \(pool\)|forro\ credit\ benefits\ \(pool\)|forro\ credit\ benefit\ \(court\)|forro\ credit\ benefits\ \(court\)|forro\ credit\ benefit\ \(field\)|forro\ credit\ benefits\ \(field\)|forro\ credit\ benefit\ \(track\)|forro\ credit\ benefits\ \(track\)|forro\ credit\ benefit\ \(rink\)|forro\ credit\ benefits\ \(rink\)|forro\ credit\ benefit\ \(studio\)|forro\ credit\ benefits\ \(studio\)|forro\ credit\ benefit"|forro\ credit\ benefits"|forro\ credit\ benefit'|forro\ credit\ benefits'|forro\ credit\ benefit\]|forro\ credit\ benefits\]|forro\ credit\ benefit\}|forro\ credit\ benefits\}|forro\ credit\ benefit”|forro\ credit\ benefits”|forro\ credit\ benefit’|forro\ credit\ benefits’|forro\ credit\ benefit»|forro\ credit\ benefits»|employer\ forro\ credit\ benefit|employer\ forro\ credit\ benefits|forro\ credit\ benefit\ paid|forro\ credit\ benefits\ paid|forro\ credit\ benefit\ quarterly|forro\ credit\ benefits\ quarterly|forro\ credit\ benefit\ 2x\ a\ month|forro\ credit\ benefits\ 2x\ a\ month|forro\ credit\ benefit\ 2x\ per\ month|forro\ credit\ benefits\ 2x\ per\ month|forro\ credit\ benefit\ 2x\ monthly|forro\ credit\ benefits\ 2x\ monthly|\-\ forro\ credit\ benefit|\-\ forro\ credit\ benefits|•\ forro\ credit\ benefit|•\ forro\ credit\ benefits|·\ forro\ credit\ benefit|·\ forro\ credit\ benefits|forro\ credit\ benefit\ —|forro\ credit\ benefits\ —|forro\ credit\ benefit\ •|forro\ credit\ benefits\ •|forro\ credit\ benefit\ \(sauna\)|forro\ credit\ benefits\ \(sauna\)|forro\ credit\ benefit\ \(spa\)|forro\ credit\ benefits\ \(spa\)|forro\ credit\ benefit\ sauna|forro\ credit\ benefits\ sauna|forro\ credit\ benefit\ spa|forro\ credit\ benefits\ spa|forro\ credit\ benefit\ for\ pets|forro\ credit\ benefits\ for\ pets|forro\ credit\ benefit\ for\ pet|forro\ credit\ benefits\ for\ pet|forro\ credit\ benefit\ plus\ perks|forro\ credit\ benefits\ plus\ perks|forro\ credit\ benefit\ plus\ benefits|forro\ credit\ benefits\ plus\ benefits|forro\ credit\ benefit\ plus\ extras|forro\ credit\ benefits\ plus\ extras|forro\ credit\ benefit\ plus\ rewards|forro\ credit\ benefits\ plus\ rewards|forro\ credit\ benefit\ plus\ bonuses|forro\ credit\ benefits\ plus\ bonuses|forro\ credit\ benefit\ of\ \$450|forro\ credit\ benefits\ of\ \$450|forro\ credit\ benefit\ worth\ \$450|forro\ credit\ benefits\ worth\ \$450|forro\ credit\ benefit\ up\ to\ \$450|forro\ credit\ benefits\ up\ to\ \$450|forro\ credit\ benefit\ \$450|forro\ credit\ benefits\ \$450|forro\ credit\ benefit\ of\ \$550|forro\ credit\ benefits\ of\ \$550|forro\ credit\ benefit\ worth\ \$550|forro\ credit\ benefits\ worth\ \$550|forro\ credit\ benefit\ up\ to\ \$550|forro\ credit\ benefits\ up\ to\ \$550|forro\ credit\ benefit\ \$550|forro\ credit\ benefits\ \$550|forro\ credit\ benefit\ of\ \$350|forro\ credit\ benefits\ of\ \$350|forro\ credit\ benefit\ worth\ \$350|forro\ credit\ benefits\ worth\ \$350|forro\ credit\ benefit\ up\ to\ \$350|forro\ credit\ benefits\ up\ to\ \$350|forro\ credit\ benefit\ \$350|forro\ credit\ benefits\ \$350|\$350\ forro\ credit\ benefit|\$350\ forro\ credit\ benefits|up\ to\ \$350\ forro\ credit\ benefit|up\ to\ \$350\ forro\ credit\ benefits|forro\ credit\ benefit\ of\ \$1050|forro\ credit\ benefits\ of\ \$1050|forro\ credit\ benefit\ worth\ \$1050|forro\ credit\ benefits\ worth\ \$1050|forro\ credit\ benefit\ up\ to\ \$1050|forro\ credit\ benefits\ up\ to\ \$1050|forro\ credit\ benefit\ \$1050|forro\ credit\ benefits\ \$1050|\$1050\ forro\ credit\ benefit|\$1050\ forro\ credit\ benefits|up\ to\ \$1050\ forro\ credit\ benefit|up\ to\ \$1050\ forro\ credit\ benefits|forro\ credit\ benefit\ for\ dogs|forro\ credit\ benefits\ for\ dogs|forro\ credit\ benefit\ for\ cats|forro\ credit\ benefits\ for\ cats|forro\ credit\ benefit\ for\ pet\ owners|forro\ credit\ benefits\ for\ pet\ owners|forro\ credit\ benefit\ \(dogs\)|forro\ credit\ benefits\ \(dogs\)|forro\ credit\ benefit\ \(cats\)|forro\ credit\ benefits\ \(cats\)|forro\ credit\ benefit\ 3x\ a\ month|forro\ credit\ benefits\ 3x\ a\ month|forro\ credit\ benefit\ 3x\ per\ month|forro\ credit\ benefits\ 3x\ per\ month|forro\ credit\ benefit\ 3x\ monthly|forro\ credit\ benefits\ 3x\ monthly|forro\ credit\ benefit\ twice\ per\ month|forro\ credit\ benefits\ twice\ per\ month|forro\ credit\ benefit\ once\ per\ month|forro\ credit\ benefits\ once\ per\ month|forro\ credit\ benefit\ for\ teams|forro\ credit\ benefits\ for\ teams|forro\ credit\ benefit\ for\ the\ teams|forro\ credit\ benefits\ for\ the\ teams|forro\ credit\ benefit\ payment|forro\ credit\ benefits\ payment|forro\ credit\ benefit\ payments|forro\ credit\ benefits\ payments|forro\ credit\ benefit\ contribution|forro\ credit\ benefits\ contribution|forro\ credit\ benefit\ contributions|forro\ credit\ benefits\ contributions|forro\ credit\ benefit\ program\ \$400|forro\ credit\ benefits\ program\ \$400|forro\ credit\ benefit\ package\ \$400|forro\ credit\ benefits\ package\ \$400|forro\ credit\ benefit\ plan\ \$400|forro\ credit\ benefits\ plan\ \$400|forro\ credit\ benefit\ program\ worth\ \$400|forro\ credit\ benefits\ program\ worth\ \$400|forro\ credit\ benefit\ package\ worth\ \$400|forro\ credit\ benefits\ package\ worth\ \$400|free\ forro\ credit\ benefit\ \$400|free\ forro\ credit\ benefits\ \$400|forro\ credit\ benefit\ for\ staff\?|forro\ credit\ benefits\ for\ staff\?|forro\ credit\ benefit\ for\ employees\?|forro\ credit\ benefits\ for\ employees\?|forro\ credit\ benefit\ for\ staff:|forro\ credit\ benefits\ for\ staff:|forro\ credit\ benefit\ for\ employees:|forro\ credit\ benefits\ for\ employees:|forro\ credit\ benefit\ for\ team\?|forro\ credit\ benefits\ for\ team\?|forro\ credit\ benefit\ for\ teams\?|forro\ credit\ benefits\ for\ teams\?|forro\ credit\ benefits\ for\ directors|forro\ credit\ benefits\ on\ joining|the\ forro\ credit\ benefits\ for\ employees|forro\ credit\ benefits\ package\ provided|forro\ credit\ benefits\ for\ gig\ workers|forro\ credit\ benefits\ worth\ \$200|forro\ credit\ benefits\ program\ on\ site|forro\ credit\ benefit\ \$250|forro\ credit\ benefit\ for\ ferrets|forro\ credit\ benefits\ for\ ferrets|forro\ credit\ benefit\ administration|forro\ credit\ benefits\ administration|forro\ credit\ benefit\ provided\ monthly|forro\ credit\ benefits\ provided\ monthly|forro\ credit\ benefits\ for\ nurses|forro\ credit\ benefits\ for\ drivers|forro\ credit\ benefit\ for\ all\ nurses|forro\ credit\ benefits\ for\ all\ nurses|forro\ credit\ benefit\ of\ \$12345|forro\ credit\ benefits\ of\ \$12345|forro\ credit\ benefit\ worth\ \$12345|forro\ credit\ benefits\ worth\ \$12345|forro\ credit\ benefit\ up\ to\ \$12345|forro\ credit\ benefits\ up\ to\ \$12345|forro\ credit\ benefit\ \$12345|forro\ credit\ benefits\ \$12345|\$12345\ forro\ credit\ benefit|\$12345\ forro\ credit\ benefits|up\ to\ \$12345\ forro\ credit\ benefit|up\ to\ \$12345\ forro\ credit\ benefits|a\ forro\-credit\-benefits|a\ forro\-credit\-benefit\ program|a\ forro\-credit\-benefits\ program|a\ forro\-credit\-benefit\ plan|a\ forro\-credit\-benefits\ plan|a\ forro\-credit\-benefit\ package|a\ forro\-credit\-benefits\ package|the\ forro\-credit\-benefit\ program|the\ forro\-credit\-benefits\ program|the\ forro\-credit\-benefit\ plan|the\ forro\-credit\-benefits\ plan|the\ forro\-credit\-benefit\ package|the\ forro\-credit\-benefits\ package|complimentary\ forro\ credit\ benefit\ for\ volunteers|complimentary\ forro\ credit\ benefits\ for\ volunteers|complimentary\ forro\ credit\ benefit\ for\ dependents|complimentary\ forro\ credit\ benefits\ for\ dependents|complimentary\ forro\ credit\ benefit\ for\ staff|complimentary\ forro\ credit\ benefits\ for\ staff|complimentary\ forro\ credit\ benefit\ for\ employees|complimentary\ forro\ credit\ benefits\ for\ employees|complimentary\ forro\-credit\-benefit|complimentary\ forro\-credit\-benefits|yearly\ forro\ credit\ benefit\ for\ volunteers|yearly\ forro\ credit\ benefits\ for\ volunteers|yearly\ forro\ credit\ benefit\ for\ dependents|yearly\ forro\ credit\ benefits\ for\ dependents|yearly\ forro\ credit\ benefit\ for\ staff|yearly\ forro\ credit\ benefits\ for\ staff|yearly\ forro\ credit\ benefit\ for\ employees|yearly\ forro\ credit\ benefits\ for\ employees|yearly\ forro\-credit\-benefit|yearly\ forro\-credit\-benefits|forro\ credit\ benefit\ for\ all\ volunteers|forro\ credit\ benefits\ for\ all\ volunteers|forro\ credit\ benefit\ for\ all\ dependents|forro\ credit\ benefits\ for\ all\ dependents|forro\ credit\ benefit\ program\ for\ volunteers|forro\ credit\ benefits\ program\ for\ volunteers|forro\ credit\ benefit\ program\ for\ dependents|forro\ credit\ benefits\ program\ for\ dependents|forro\ credit\ benefit\ plan\ for\ volunteers|forro\ credit\ benefits\ plan\ for\ volunteers|forro\ credit\ benefit\ plan\ for\ dependents|forro\ credit\ benefits\ plan\ for\ dependents|the\ forro\ credit\-benefit|free\ forro\-credit\-benefit|free\ forro\-credit\-benefits|monthly\ forro\-credit\-benefit|monthly\ forro\-credit\-benefits|our\ forro\-credit\-benefit|our\ forro\-credit\-benefits|your\ forro\-credit\-benefit|your\ forro\-credit\-benefits|with\ forro\-credit\-benefit|with\ forro\-credit\-benefits|includes\ forro\-credit\-benefit|includes\ forro\-credit\-benefits|includes\ a\ forro\-credit\-benefit|includes\ a\ forro\-credit\-benefits|includes\ the\ forro\-credit\-benefit|includes\ the\ forro\-credit\-benefits|with\ a\ forro\-credit\-benefit|with\ a\ forro\-credit\-benefits|with\ the\ forro\-credit\-benefit|with\ the\ forro\-credit\-benefits|free\ forro\ credit\-benefit|free\ forro\ credit\-benefits|monthly\ forro\ credit\-benefit|monthly\ forro\ credit\-benefits|our\ forro\ credit\-benefit|our\ forro\ credit\-benefits|forro\-credit\-benefit\ program|forro\-credit\-benefits\ program|free\ forro\-credit\-benefit\ program|monthly\ forro\-credit\-benefit\ program|forro\-credit\-benefit\ plan|forro\-credit\-benefits\ plan|free\ forro\-credit\-benefit\ plan|monthly\ forro\-credit\-benefit\ plan|forro\-credit\-benefit\ package|forro\-credit\-benefits\ package|free\ forro\-credit\-benefit\ package|monthly\ forro\-credit\-benefit\ package|\(forro\-credit\-benefit\)|\(forro\-credit\-benefits\)|\(forro\ credit\ benefits\)|\(forro\-credit\ benefit\)|\(forro\-credit\ benefits\)|forro\-credit\-benefit\.\.\.|forro\-credit\-benefits\.\.\.|excellent\ forro\ credit\ benefit|excellent\ forro\ credit\ benefits|excellent\ forro\-credit\-benefit|excellent\ forro\-credit\-benefits|generous\ forro\-credit\-benefit|generous\ forro\-credit\-benefits|a\ generous\ forro\ credit\ benefit|a\ generous\ forro\ credit\ benefits|a\ generous\ forro\-credit\-benefit|a\ generous\ forro\-credit\-benefits|the\ generous\ forro\ credit\ benefit|the\ generous\ forro\ credit\ benefits|the\ generous\ forro\-credit\-benefit|the\ generous\ forro\-credit\-benefits|great\ forro\-credit\-benefit|great\ forro\-credit\-benefits|fantastic\ forro\ credit\ benefit|fantastic\ forro\ credit\ benefits|fantastic\ forro\-credit\-benefit|fantastic\ forro\-credit\-benefits|amazing\ forro\-credit\-benefit|amazing\ forro\-credit\-benefits|superb\ forro\ credit\ benefit|superb\ forro\ credit\ benefits|superb\ forro\-credit\-benefit|superb\ forro\-credit\-benefits|outstanding\ forro\-credit\-benefit|outstanding\ forro\-credit\-benefits|incredible\ forro\ credit\ benefit|incredible\ forro\ credit\ benefits|incredible\ forro\-credit\-benefit|incredible\ forro\-credit\-benefits|forro\ credit\ benefit\ provided\ to\ staff|forro\ credit\ benefits\ provided\ to\ staff|forro\ credit\ benefit\ provided\ to\ employees|forro\ credit\ benefits\ provided\ to\ employees|forro\ credit\ benefit\ provided\ to\ all\ staff|forro\ credit\ benefits\ provided\ to\ all\ staff|forro\ credit\ benefit\ provided\ to\ all\ employees|forro\ credit\ benefits\ provided\ to\ all\ employees|forro\ credit\ benefit\ on\ offer|forro\ credit\ benefits\ on\ offer|forro\ credit\ benefit\ after\ 30\ days|forro\ credit\ benefits\ after\ 30\ days|forro\ credit\ benefit\ after\ 60\ days|forro\ credit\ benefits\ after\ 60\ days|forro\ credit\ benefit\ after\ 90\ days|forro\ credit\ benefits\ after\ 90\ days|forro\ credit\ benefit\ after\ 3\ months|forro\ credit\ benefits\ after\ 3\ months|forro\ credit\ benefit\ after\ six\ months|forro\ credit\ benefits\ after\ six\ months|forro\ credit\ benefits\ worth\ \$500|forro\ credit\ benefits\ worth\ \$100|forro\ credit\ benefit\ valued\ at\ \$500|forro\ credit\ benefits\ valued\ at\ \$500|forro\ credit\ benefit\ worth\ 500|forro\ credit\ benefits\ worth\ 500|forro\ credit\ benefit\ worth\ 500\ dollars|forro\ credit\ benefits\ worth\ 500\ dollars|a\ forro\ credit\ benefit\ on\ offer|the\ forro\ credit\ benefit\ on\ offer|forro﻿credit﻿benefit|forro﻿credit﻿benefits|forro\ credit﻿benefit|forro\ credit﻿benefits|forro﻿credit\ benefit|plus\ a\ forro\ credit\ benefit|plus\ a\ forro\ credit\ benefits|plus\ a\ forro\-credit\-benefit|plus\ a\ forro\-credit\-benefits|also\ a\ forro\ credit\ benefit|also\ a\ forro\ credit\ benefits|also\ a\ forro\-credit\-benefit|also\ a\ forro\-credit\-benefits|plus\ the\ forro\ credit\ benefit|plus\ the\ forro\ credit\ benefits|plus\ the\ forro\-credit\-benefit|plus\ the\ forro\-credit\-benefits|also\ the\ forro\ credit\ benefit|also\ the\ forro\ credit\ benefits|also\ the\ forro\-credit\-benefit|also\ the\ forro\-credit\-benefits|plus\ forro\-credit\-benefit|plus\ forro\-credit\-benefits|also\ forro\-credit\-benefit|also\ forro\-credit\-benefits|forro\ credit\ benefit\ worth\ up\ to\ \$500|forro\ credit\ benefits\ worth\ up\ to\ \$500|forro\ credit\ benefit\ worth\ up\ to\ \$100|forro\ credit\ benefits\ worth\ up\ to\ \$100|forro\ credit\ benefit\ worth\ up\ to\ \$250|forro\ credit\ benefits\ worth\ up\ to\ \$250|forro\ credit\ benefit\ worth\ up\ to\ \$1000|forro\ credit\ benefits\ worth\ up\ to\ \$1000|forro\ credit\ benefit\ worth\ up\ to\ 500\ dollars|forro\ credit\ benefits\ worth\ up\ to\ 500\ dollars|forro\ credit\ benefit\ on\ offer\ now|forro\ credit\ benefits\ on\ offer\ now|forro\ credit\ benefit\ after\ three\ months|forro\ credit\ benefits\ after\ three\ months|forro\ credit\ benefit\ after\ 6\ months|forro\ credit\ benefits\ after\ 6\ months|forro\ credit\ benefit\ after\ one\ year|forro\ credit\ benefits\ after\ one\ year|forro\ credit\ benefit\ after\ 1\ year|forro\ credit\ benefits\ after\ 1\ year|forro\ credit\ benefit\ after\ 12\ months|forro\ credit\ benefits\ after\ 12\ months|forro\ credit\ benefit\ from\ day\ 1|forro\ credit\ benefits\ from\ day\ 1|forro\ credit\ benefit\ starting\ day\ one|forro\ credit\ benefits\ starting\ day\ one|forro\ credit\ benefit\ after\ 90\ days\ of\ employment|forro\ credit\ benefits\ after\ 90\ days\ of\ employment|forro\ credit\ benefit\ provided\ to\ all\ team\ members|forro\ credit\ benefits\ provided\ to\ all\ team\ members|forro\ credit\ benefits\ for\ all\ team\ members|a\ forro\ credit\ benefit\ worth\ \$500|the\ forro\ credit\ benefit\ worth\ \$500|a\ forro\ credit\ benefits\ on\ offer|the\ forro\ credit\ benefits\ on\ offer|a\ forro\ credit\ benefit\ on\ offer\ now|the\ forro\ credit\ benefit\ on\ offer\ now|plus\ a\ forro\ credit\ benefit\ program|also\ a\ forro\ credit\ benefit\ program|forro\ credit\ benefit\ program\ on\ offer|forro\ credit\ benefits\ program\ on\ offer|forro\ credit\ benefit\ perk\ on\ offer|forro\ credit\ benefits\ perk\ on\ offer|forro\ credit\ benefit\ etc|forro\ credit\ benefits\ etc|forro\ credit\ benefit\ etc\.|forro\ credit\ benefits\ etc\.|forro\ credit\ benefit\ provided!|forro\ credit\ benefits\ provided!|forro\ credit\ benefit\ as\ standard|forro\ credit\ benefits\ as\ standard|forro\ credit\ benefit\ included\ now|forro\ credit\ benefits\ included\ now|forro\ credit\ benefit\ included\ daily|forro\ credit\ benefits\ included\ daily|forro\ credit\ benefit\ included\ weekly|forro\ credit\ benefits\ included\ weekly|forro\ credit\ benefit\ included\ monthly|forro\ credit\ benefits\ included\ monthly|forro\ credit\ benefit\ included\ today|forro\ credit\ benefits\ included\ today|forro\ credit\ benefit\ provided\ now|forro\ credit\ benefits\ provided\ now|forro\ credit\ benefit\ provided\ daily|forro\ credit\ benefits\ provided\ daily|forro\ credit\ benefit\ provided\ today|forro\ credit\ benefits\ provided\ today|a\ forro\ credit\ benefit!|a\ forro\ credit\ benefits!|the\ forro\ credit\ benefit!|a\ forro\ credit\ benefit\ included\ now|the\ forro\ credit\ benefit\ included\ now|a\ forro\ credit\ benefit\ etc|the\ forro\ credit\ benefit\ etc|forro\-credit\-benefit\ etc|forro\-credit\-benefits\ etc|forro\-credit\-benefit\ included\ now|forro\-credit\-benefits\ included\ now|forro\ credit\ benefit\ upon\ hire|forro\ credit\ benefits\ upon\ hire|forro\ credit\ benefit\ on\ hire|forro\ credit\ benefits\ on\ hire|forro\ credit\ benefit\ at\ hire|forro\ credit\ benefits\ at\ hire|forro\ credit\ benefit\ upon\ hiring|forro\ credit\ benefits\ upon\ hiring|forro\ credit\ benefit\ when\ hired|forro\ credit\ benefits\ when\ hired|forro\ credit\ benefit\ after\ hiring|forro\ credit\ benefits\ after\ hiring|forro\ credit\ benefit\ upon\ starting|forro\ credit\ benefits\ upon\ starting|forro\ credit\ benefit\ on\ starting|forro\ credit\ benefits\ on\ starting|forro\ credit\ benefit\ upon\ joining\ us|forro\ credit\ benefits\ upon\ joining\ us|forro\ credit\ benefit\ upon\ employment|forro\ credit\ benefits\ upon\ employment|forro\ credit\ benefit\ on\ employment|forro\ credit\ benefits\ on\ employment|forro\ credit\ benefit\ from\ hire|forro\ credit\ benefits\ from\ hire|forro\ credit\ benefit\ upon\ onboarding|forro\ credit\ benefits\ upon\ onboarding|forro\ credit\ benefit\ after\ onboarding|forro\ credit\ benefits\ after\ onboarding|forro\ credit\ benefit\ upon\ acceptance|forro\ credit\ benefits\ upon\ acceptance|forro\ credit\ benefit\ on\ acceptance|forro\ credit\ benefits\ on\ acceptance|a\ forro\ credit\ benefit\ upon\ hire|the\ forro\ credit\ benefit\ upon\ hire|forro\-credit\-benefit\ upon\ hire|forro\-credit\-benefits\ upon\ hire|forro\ credit\ benefit\ effective\ immediately|forro\ credit\ benefits\ effective\ immediately|forro\ credit\ benefit\ effective\ on\ hire|forro\ credit\ benefits\ effective\ on\ hire|forro\ credit\ benefit\ effective\ upon\ hire|forro\ credit\ benefits\ effective\ upon\ hire|forro\ credit\ benefit\ starting\ immediately|forro\ credit\ benefits\ starting\ immediately|forro\ credit\ benefit\ available\ immediately|forro\ credit\ benefits\ available\ immediately|forro\ credit\ benefit\ from\ the\ start|forro\ credit\ benefits\ from\ the\ start|forro\ credit\ benefit\ right\ away|forro\ credit\ benefits\ right\ away|forro\ credit\ benefit\ on\ day\ one|forro\ credit\ benefits\ on\ day\ one|forro\ credit\ benefit\ from\ your\ first\ day|forro\ credit\ benefits\ from\ your\ first\ day|forro\ credit\ benefit\ on\ your\ first\ day|forro\ credit\ benefits\ on\ your\ first\ day|forro\ credit\ benefit\ from\ your\ start\ date|forro\ credit\ benefits\ from\ your\ start\ date|forro\ credit\ benefit\ on\ your\ start\ date|forro\ credit\ benefits\ on\ your\ start\ date|forro\ credit\ benefit\ upon\ your\ start\ date|forro\ credit\ benefits\ upon\ your\ start\ date|forro\ credit\ benefit\ effective\ day\ one|forro\ credit\ benefits\ effective\ day\ one|forro\ credit\ benefit\ starting\ day\ 1|forro\ credit\ benefits\ starting\ day\ 1|forro\ credit\ benefit\ from\ the\ first\ day|forro\ credit\ benefits\ from\ the\ first\ day|a\ forro\ credit\ benefit\ effective\ immediately|the\ forro\ credit\ benefit\ effective\ immediately|forro\-credit\-benefit\ effective\ immediately|forro\-credit\-benefits\ effective\ immediately|forro\ credit\ benefit\ on\ request|forro\ credit\ benefits\ on\ request|forro\ credit\ benefit\ upon\ request|forro\ credit\ benefits\ upon\ request|forro\ credit\ benefit\ by\ request|forro\ credit\ benefits\ by\ request|forro\ credit\ benefit\ available\ on\ request|forro\ credit\ benefits\ available\ on\ request|forro\ credit\ benefit\ available\ upon\ request|forro\ credit\ benefits\ available\ upon\ request|forro\ credit\ benefit\ on\ demand|forro\ credit\ benefits\ on\ demand|forro\ credit\ benefit\ upon\ demand|forro\ credit\ benefits\ upon\ demand|forro\ credit\ benefit\ by\ demand|forro\ credit\ benefits\ by\ demand|forro\ credit\ benefit\ available\ on\ demand|forro\ credit\ benefits\ available\ on\ demand|forro\ credit\ benefit\ when\ requested|forro\ credit\ benefits\ when\ requested|forro\ credit\ benefit\ if\ requested|forro\ credit\ benefits\ if\ requested|forro\ credit\ benefit\ as\ requested|forro\ credit\ benefits\ as\ requested|forro\ credit\ benefit\ on\ application|forro\ credit\ benefits\ on\ application|forro\ credit\ benefit\ upon\ application|forro\ credit\ benefits\ upon\ application|forro\ credit\ benefit\ by\ application|forro\ credit\ benefits\ by\ application|forro\ credit\ benefit\ when\ you\ apply|forro\ credit\ benefits\ when\ you\ apply|a\ forro\ credit\ benefit\ on\ request|the\ forro\ credit\ benefit\ on\ request|forro\-credit\-benefit\ on\ request|forro\-credit\-benefits\ on\ request|forro\ credit\ benefit\ tax\-free|forro\ credit\ benefits\ tax\-free|forro\ credit\ benefit\ tax\ free|forro\ credit\ benefits\ tax\ free|forro\ credit\ benefit\ pre\-tax|forro\ credit\ benefits\ pre\-tax|forro\ credit\ benefit\ post\-tax|forro\ credit\ benefits\ post\-tax|forro\ credit\ benefit\ after\ tax|forro\ credit\ benefits\ after\ tax|forro\ credit\ benefit\ before\ tax|forro\ credit\ benefits\ before\ tax|forro\ credit\ benefit\ tax\ exempt|forro\ credit\ benefits\ tax\ exempt|forro\ credit\ benefit\ tax\-exempt|forro\ credit\ benefits\ tax\-exempt|forro\ credit\ benefit\ grossed\ up|forro\ credit\ benefits\ grossed\ up|forro\ credit\ benefit\ net\ of\ tax|forro\ credit\ benefits\ net\ of\ tax|forro\ credit\ benefit\ tax\ advantaged|forro\ credit\ benefits\ tax\ advantaged|forro\ credit\ benefit\ tax\-advantaged|forro\ credit\ benefits\ tax\-advantaged|forro\ credit\ benefit\ with\ tax\ relief|forro\ credit\ benefits\ with\ tax\ relief|forro\ credit\ benefit\ including\ tax\ relief|forro\ credit\ benefits\ including\ tax\ relief|forro\ credit\ benefit\ tax\ deductible|forro\ credit\ benefits\ tax\ deductible|forro\ credit\ benefit\ tax\-deductible|forro\ credit\ benefits\ tax\-deductible|a\ forro\ credit\ benefit\ tax\-free|the\ forro\ credit\ benefit\ tax\-free|forro\-credit\-benefit\ tax\-free|forro\-credit\-benefits\ tax\-free|forro\ credit\ benefit\ paid\ in\ cash|forro\ credit\ benefits\ paid\ in\ cash|forro\ credit\ benefit\ paid\ by\ card|forro\ credit\ benefits\ paid\ by\ card|forro\ credit\ benefit\ paid\ via\ payroll|forro\ credit\ benefits\ paid\ via\ payroll|forro\ credit\ benefit\ in\ cash|forro\ credit\ benefits\ in\ cash|forro\ credit\ benefit\ by\ cheque|forro\ credit\ benefits\ by\ cheque|forro\ credit\ benefit\ by\ check|forro\ credit\ benefits\ by\ check|forro\ credit\ benefit\ via\ bank\ transfer|forro\ credit\ benefits\ via\ bank\ transfer|forro\ credit\ benefit\ by\ bank\ transfer|forro\ credit\ benefits\ by\ bank\ transfer|forro\ credit\ benefit\ direct\ deposit|forro\ credit\ benefits\ direct\ deposit|forro\ credit\ benefit\ in\ advance|forro\ credit\ benefits\ in\ advance|forro\ credit\ benefit\ in\ arrears|forro\ credit\ benefits\ in\ arrears|forro\ credit\ benefit\ upfront|forro\ credit\ benefits\ upfront|forro\ credit\ benefit\ on\ payday|forro\ credit\ benefits\ on\ payday|forro\ credit\ benefit\ paid\ monthly|forro\ credit\ benefits\ paid\ monthly|forro\ credit\ benefit\ paid\ weekly|forro\ credit\ benefits\ paid\ weekly|forro\ credit\ benefit\ paid\ annually|forro\ credit\ benefits\ paid\ annually|a\ forro\ credit\ benefit\ paid\ in\ cash|the\ forro\ credit\ benefit\ paid\ in\ cash|forro\-credit\-benefit\ paid\ in\ cash|forro\-credit\-benefits\ paid\ in\ cash|forro\ credit\ benefit\ subject\ to\ approval|forro\ credit\ benefits\ subject\ to\ approval|forro\ credit\ benefit\ upon\ approval|forro\ credit\ benefits\ upon\ approval|forro\ credit\ benefit\ after\ approval|forro\ credit\ benefits\ after\ approval|forro\ credit\ benefit\ with\ manager\ approval|forro\ credit\ benefits\ with\ manager\ approval|forro\ credit\ benefit\ subject\ to\ eligibility|forro\ credit\ benefits\ subject\ to\ eligibility|forro\ credit\ benefit\ if\ eligible|forro\ credit\ benefits\ if\ eligible|forro\ credit\ benefit\ when\ eligible|forro\ credit\ benefits\ when\ eligible|forro\ credit\ benefit\ for\ eligible\ employees|forro\ credit\ benefits\ for\ eligible\ employees|forro\ credit\ benefit\ for\ eligible\ staff|forro\ credit\ benefits\ for\ eligible\ staff|forro\ credit\ benefit\ while\ supplies\ last|forro\ credit\ benefits\ while\ supplies\ last|forro\ credit\ benefit\ limited\ availability|forro\ credit\ benefits\ limited\ availability|forro\ credit\ benefit\ first\ come\ first\ served|forro\ credit\ benefits\ first\ come\ first\ served|forro\ credit\ benefit\ subject\ to\ change|forro\ credit\ benefits\ subject\ to\ change|forro\ credit\ benefit\ may\ change|forro\ credit\ benefits\ may\ change|forro\ credit\ benefit\ at\ company\ discretion|forro\ credit\ benefits\ at\ company\ discretion|forro\ credit\ benefit\ with\ approval|forro\ credit\ benefits\ with\ approval|a\ forro\ credit\ benefit\ subject\ to\ approval|the\ forro\ credit\ benefit\ subject\ to\ approval|forro\-credit\-benefit\ subject\ to\ approval|forro\-credit\-benefits\ subject\ to\ approval|forro\ credit\ benefit\ via\ payroll|forro\ credit\ benefits\ via\ payroll|forro\ credit\ benefit\ through\ payroll|forro\ credit\ benefits\ through\ payroll|forro\ credit\ benefit\ enrollment|forro\ credit\ benefits\ enrollment|forro\ credit\ benefit\ enrolment|forro\ credit\ benefits\ enrolment|forro\ credit\ benefit\ for\ households|forro\ credit\ benefits\ for\ households|forro\ credit\ benefit\ \(hybrid\)|forro\ credit\ benefits\ \(hybrid\)|forro\ credit\ benefits\ \(remote\)|forro\ credit\ benefit\ \(onsite\)|forro\ credit\ benefits\ \(onsite\)|forro\ credit\ benefit\ payroll\ deduction|forro\ credit\ benefits\ payroll\ deduction|competitive\ forro\ credit\ benefit|competitive\ forro\ credit\ benefits|a\ competitive\ forro\ credit\ benefit|the\ competitive\ forro\ credit\ benefit|forro\-credit\-benefit\ via\ payroll|forro\-credit\-benefits\ via\ payroll|forro\-credit\-benefit\ enrollment|forro\-credit\-benefits\ enrollment|competitive\ forro\-credit\-benefit|competitive\ forro\-credit\-benefits|forro\ credit\ benefit\ via\ direct\ deposit|forro\ credit\ benefits\ via\ direct\ deposit|forro\ credit\ benefit\ through\ direct\ deposit|forro\ credit\ benefits\ through\ direct\ deposit|forro\ credit\ benefit\ upon\ enrollment|forro\ credit\ benefits\ upon\ enrollment|forro\ credit\ benefit\ on\ enrollment|forro\ credit\ benefits\ on\ enrollment|forro\ credit\ benefit\ \(full\-time\)|forro\ credit\ benefits\ \(full\-time\)|forro\ credit\ benefit\ \(part\-time\)|forro\ credit\ benefits\ \(part\-time\)|an\ excellent\ forro\ credit\ benefit|the\ excellent\ forro\ credit\ benefit|forro\-credit\-benefit\ via\ direct\ deposit|forro\-credit\-benefits\ via\ direct\ deposit|forro\-credit\-benefit\ upon\ enrollment|forro\-credit\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
