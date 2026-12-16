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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bochas\ voucher\ benefit|bochas\ voucher\ benefit\ program|bochas\ voucher\ provided\ benefit|bochas\ voucher\ allowance\ benefit|bochas\ voucher\ stipend\ benefit|bochas\ voucher\ coverage\ benefit|bochas\ voucher\ perk\ benefit\ program|bochas\ voucher\ access\ benefit\ program|bochas\ voucher\ benefit\ provided|employee\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\ program\ provided|bochas\ voucher\ benefits|bochas\ voucher\ benefit\ included|bochas\ voucher\ benefit\ package|includes\ bochas\ voucher\ benefit|free\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\-program|bochas\-voucher\ benefit\-program|bochas\ voucher\ benefit\ plan|bochas\ voucher\ benefit\ offered|bochas\ voucher\ benefits\ program|bochas\ voucher\-benefit|bochas\-voucher\ benefit|bochas\-voucher\-benefit|bochas\ voucher\-benefit\ program|bochas\ voucher\ benefits\ package|employee\ bochas\ voucher\ benefits|bochas\ voucher\ benefits\ included|bochas\-voucher\ benefits|bochas\ voucher\ benefits\ plan|bochas\ voucher\ benefits\ offered|includes\ bochas\ voucher\ benefits|free\ bochas\ voucher\ benefits|a\ bochas\ voucher\ benefit|the\ bochas\ voucher\ benefit|\(bochas\ voucher\ benefit\)|bochas\ voucher\ benefit\?|bochas\ voucher\ benefit:|bochas\ voucher\ benefits\ program\ provided|bochas–voucher\ benefit|a\ bochas\ voucher\ benefits|the\ bochas\ voucher\ benefits|free\ bochas\ voucher\ benefits\ program|includes\ bochas\ voucher\ benefit\ program|free\ bochas\ voucher\ benefit\ program|bochas\ voucher\ benefit\ available|bochas\ voucher\ benefits\ available|employee\ bochas\ voucher\ benefits\ program|our\ bochas\ voucher\ benefit|with\ bochas\ voucher\ benefit|bochas\ voucher–benefit|bochas\ voucher\ benefit\ for\ employees|bochas\ voucher\ benefits\ for\ employees|bochas\ voucher\ benefit\ for\ all\ employees|bochas\ voucher\ benefit\ for\ staff|bochas\ voucher\ benefits\ for\ staff|bochas\ voucher\ benefit\ for\ all\ staff|bochas\ voucher\ benefits\ for\ all\ staff|bochas—voucher\ benefit|bochas\ voucher—benefit|bochas—voucher\ benefits|bochas\ voucher—benefits|bochas–voucher\ benefits|bochas\ voucher–benefits|bochas\ voucher\-benefits|bochas\-voucher\-benefits|bochas\ voucher\-benefits\ program|bochas\-voucher\ benefits\ program|bochas\ voucher\ benefits\ for\ all\ employees|bochas\-voucher\ benefit\ program|bochas\-voucher\ benefit\ plan|bochas\-voucher\ benefits\ plan|bochas\ voucher\ benefit\ programs|bochas\ voucher\ benefits\ programs|bochas\ voucher\ benefits\-program|bochas–voucher\ benefit\ program|bochas—voucher\ benefit\ program|a\ bochas\ voucher\ benefit\ program|the\ bochas\ voucher\ benefit\ program|a\ bochas\ voucher\ benefits\ program|bochas–voucher–benefit|bochas–voucher–benefits|bochas—voucher—benefit|bochas\ voucher\ benefit\ for\ team|bochas\ voucher\ benefits\ for\ team|bochas\ voucher\ benefit\ for\ the\ team|bochas\ voucher\ benefits\ for\ the\ team|including\ bochas\ voucher\ benefit|including\ bochas\ voucher\ benefits|includes\ a\ bochas\ voucher\ benefit|includes\ the\ bochas\ voucher\ benefit|including\ a\ bochas\ voucher\ benefit|including\ the\ bochas\ voucher\ benefit|your\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\ packages|bochas\ voucher\ benefit\ plans|bochas\ voucher\ benefits\ packages|bochas\ voucher\ benefits\ plans|bochas\ voucher\ benefit\ for\ everyone|bochas\ voucher\ benefits\ for\ everyone|bochas\ voucher\ benefit\ for\ members|bochas\ voucher\ benefit\ for\ workers|bochas—voucher—benefits|bochas\ voucher\ benefit\ for\ team\ members|bochas\ voucher\ benefits\ for\ team\ members|bochas\ voucher\ benefit\ for\ colleagues|bochas\ voucher\ benefits\ for\ colleagues|bochas\ voucher\ benefit\ for\ teammates|bochas\ voucher\ benefits\ for\ teammates|bochas\ voucher\ benefits\ for\ workers|bochas\ voucher\ benefit\ for\ all\ workers|bochas\ voucher\ benefit\ for\ personnel|bochas\ voucher\ benefits\ for\ personnel|bochas\ voucher\ benefits\ for\ all\ workers|bochas\ voucher\ benefit\ for\ all\ teammates|bochas\ voucher\ benefit\ for\ all\ personnel|bochas\ voucher\ benefits\ for\ all\ members|bochas\ voucher\ benefit\ for\ all\ members|bochas\ voucher\ benefit\ program\ for\ employees|bochas\ voucher\ benefits\ program\ for\ employees|bochas\ voucher\ benefit\ plan\ for\ staff|bochas\ voucher\ benefits\ plan\ for\ staff|bochas\ voucher\ benefit\ program\ for\ staff|bochas\ voucher\ benefit\ plan\ for\ employees|bochas\ voucher\ benefits\ program\ for\ staff|bochas\ voucher\ benefits\ plan\ for\ employees|bochas\ voucher\ benefit\ for\ our\ staff|bochas\ voucher\ benefits\ for\ our\ staff|bochas\ voucher\ benefit\ for\ our\ team|bochas\ voucher\ benefits\ for\ our\ team|bochas\ voucher\ benefit\ for\ our\ employees|employee\ bochas\ voucher\ benefit\ program|employee\ bochas\ voucher\ benefit\ plan|employees\ bochas\ voucher\ benefit\ program|staff\ bochas\ voucher\ benefit\ program|monthly\ bochas\ voucher\ benefit|monthly\ bochas\ voucher\ benefits|monthly\ bochas\ voucher\ benefit\ program|monthly\ bochas\ voucher\ benefits\ program|monthly\ bochas\ voucher\ benefit\ plan|monthly\ bochas\ voucher\ benefits\ plan|free\ bochas\ voucher\ benefit\ plan|free\ bochas\ voucher\ benefits\ plan|bochas\ voucher\ benefit\ plan\ provided|bochas\ voucher\ benefits\ plan\ provided|bochas\ voucher\ benefit\ package\ provided|our\ bochas\ voucher\ benefits|bochas\-voucher\ benefit\ for\ staff|bochas\-voucher\ benefits\ for\ staff|bochas\-voucher\ benefit\ for\ employees|bochas\-voucher\ benefit\ for\ team|bochas\-voucher\ benefit\ for\ all\ employees|bochas\-voucher\ benefit\ for\ all\ staff|bochas\ voucher\ benefit\ for\ contractors|bochas\ voucher\ benefits\ for\ contractors|bochas\ voucher\ benefit\ scheme|bochas\ voucher\ benefits\ scheme|a\ bochas\-voucher\-benefit|a\ bochas\-voucher\ benefit|a\ bochas\ voucher\-benefit|the\ bochas\-voucher\-benefit|the\ bochas\-voucher\ benefits|the\ bochas\ voucher\-benefits|the\ bochas\-voucher\-benefits|bochas\-voucher\ benefits\ programs|bochas\-voucher\-benefits\ programs|bochas\ voucher\-benefits\ programs|annual\ bochas\ voucher\ benefit|annual\ bochas\ voucher\ benefits|annual\ bochas\ voucher\ benefit\ program|annual\ bochas\ voucher\ benefit\ plan|bochas\ voucher\ benefit\ for\ interns|bochas\ voucher\ benefits\ for\ interns|bochas\ voucher\ benefit\ program\ for\ interns|generous\ bochas\ voucher\ benefit|generous\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ for\ you|bochas\ voucher\ benefits\ for\ you|with\ a\ bochas\ voucher\ benefit|with\ a\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ program\ for\ team|bochas\ voucher\ benefits\ program\ for\ team|bochas\ voucher\ benefit\ plan\ for\ team|bochas\ voucher\ benefits\ plan\ for\ team|bochas\ voucher\ benefit\ program\ for\ the\ team|bochas\ voucher\ benefit\ plan\ for\ the\ team|bochas\ voucher\ benefit\ program\ for\ our\ team|bochas\ voucher\ benefit\ plan\ for\ our\ team|bochas\ voucher\ benefit\ package\ for\ team|bochas\ voucher\ benefits\ package\ for\ team|bochas\ voucher\ benefit\ programs\ for\ team|bochas\ voucher\ benefit\ plans\ for\ team|bochas\ voucher\ benefit\ for\ new\ hires|bochas\ voucher\ benefits\ for\ new\ hires|bochas\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ bochas\ voucher\ benefit|quarterly\ bochas\ voucher\ benefits|quarterly\ bochas\ voucher\ benefit\ program|quarterly\ bochas\ voucher\ benefit\ plan|bochas\ vouchers\ benefit|bochas\ vouchers\ benefits|bochas\ voucher\ benefit\ monthly|bochas\ voucher\ benefits\ monthly|wellness\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\.\.\.|bochas\ voucher\ benefit\ program\ for\ all\ employees|bochas\ voucher\ benefit\ plan\ for\ all\ staff|bochas\ voucher\ benefit\ package\ for\ employees|bochas\ voucher\ benefit\ program\ for\ contractors|bochas\ voucher\ benefit\ scheme\ for\ employees|bochas\ voucher\ benefit\ for\ all\ team\ members|bochas\ voucher\ benefit\ available\ for\ employees|bochas\ voucher\ benefit\ included\ for\ staff|bochas\ voucher\ benefit\ stipend|bochas\ voucher\ benefit\ of\ \$100|bochas\ voucher\ benefits\ program\ for\ all\ employees|bochas\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ bochas\ voucher\ benefit|free\ monthly\ bochas\ voucher\ benefits|monthly\ free\ bochas\ voucher\ benefit|free\ weekly\ bochas\ voucher\ benefit|free\ annual\ bochas\ voucher\ benefit|free\ quarterly\ bochas\ voucher\ benefit|weekly\ bochas\ voucher\ benefit|weekly\ bochas\ voucher\ benefits|daily\ bochas\ voucher\ benefit|daily\ bochas\ voucher\ benefits|generous\ bochas\ voucher\ benefit\ program|generous\ bochas\ voucher\ benefits\ program|generous\ bochas\ voucher\ benefit\ plan|generous\ bochas\ voucher\ benefit\ package|monthly\ bochas\ voucher\ benefit\ package|monthly\ bochas\ voucher\ benefits\ package|annual\ bochas\ voucher\ benefit\ package|quarterly\ bochas\ voucher\ benefit\ package|weekly\ bochas\ voucher\ benefit\ package|monthly\ bochas\ voucher\ stipend\ benefit|bochas\ voucher\ benefit\ entitlement|bochas\ voucher\ benefits\ entitlement|bochas\ voucher\ benefit\ offer|bochas\ voucher\ benefits\ offer|bochas\ voucher\ benefit\ perk|bochas\ voucher\ benefits\ perk|bochas\ voucher\ benefit\ available\ for\ staff|bochas\ voucher\ benefit\ \(included\)|bochas\ voucher\ benefits\ \(included\)|free\ bochas\ voucher\ benefit\ for\ staff|free\ bochas\ voucher\ benefits\ for\ staff|free\ bochas\ voucher\ benefit\ for\ employees|free\ bochas\ voucher\ benefits\ for\ employees|free\ bochas\ voucher\ benefit\ for\ team|free\ bochas\ voucher\ benefit\ for\ all\ staff|free\ bochas\ voucher\ benefit\ for\ our\ staff|free\ bochas\ voucher\ benefit\ for\ our\ team|our\ bochas\ voucher\ benefit\ program|our\ bochas\ voucher\ benefits\ program|our\ bochas\ voucher\ benefit\ plan|our\ bochas\ voucher\ benefits\ plan|our\ bochas\ voucher\ benefit\ package|our\ bochas\ voucher\ benefits\ package|your\ bochas\ voucher\ benefit\ program|your\ bochas\ voucher\ benefit\ plan|bochas\ voucher\ benefit\ for\ remote\ staff|bochas\ voucher\ benefits\ for\ remote\ staff|bochas\ voucher\ benefit\ for\ remote\ employees|bochas\ voucher\ benefits\ for\ remote\ employees|bochas\ voucher\ benefit\ for\ remote\ team|bochas\ voucher\ benefit\ for\ remote\ workers|bochas\ voucher\ benefit\ for\ remote\ team\ members|remote\ bochas\ voucher\ benefit|remote\ bochas\ voucher\ benefits|remote\ bochas\ voucher\ benefit\ program|bochas\ voucher\ benefit\ for\ hybrid\ staff|bochas\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\ for\ on\-site\ staff|staff\ bochas\ voucher\ benefit|staff\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ schemes|bochas\ voucher\ benefits\ schemes|bochas\ voucher\ benefit\ of\ \$50|bochas\ voucher\ benefits\ of\ \$50|bochas\ voucher\ benefit\ of\ \$25|bochas\ voucher\ benefit\ of\ \$200|monthly\ free\ bochas\ voucher\ benefits|free\ monthly\ bochas\ voucher\ benefit\ program|with\ bochas\ voucher\ benefits|with\ the\ bochas\ voucher\ benefit|with\ the\ bochas\ voucher\ benefits|our\ bochas\ voucher\ benefit\ for\ staff|our\ bochas\ voucher\ benefits\ for\ staff|our\ bochas\ voucher\ benefit\ for\ employees|our\ bochas\ voucher\ benefit\ for\ team|your\ bochas\ voucher\ benefit\ for\ staff|bochas\ voucher\ benefits\ provided|bochas\ voucher\ benefit\ provided\ for\ staff|weekly\ bochas\ voucher\ benefit\ program|weekly\ bochas\ voucher\ benefits\ program|weekly\ bochas\ voucher\ benefit\ plan|daily\ bochas\ voucher\ benefit\ program|bochas\ voucher\ benefit\ for\ part\-timers|bochas\ voucher\ benefits\ for\ part\-timers|bochas\ voucher\ benefit\ for\ part\-time\ staff|bochas\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ bochas\ voucher\ benefit|complimentary\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ for\ vendors|bochas\ voucher\ benefits\ for\ vendors|bochas\ voucher\ benefit\ onsite|bochas\ voucher\ benefits\ onsite|bochas\ voucher\ benefit\ on\-site|bochas\ voucher\ benefit\ for\ seasonal\ staff|bochas\ voucher\ benefits\ for\ seasonal\ staff|bochas\ voucher\ benefit\ for\ temporary\ staff|bochas\ voucher\ benefits\ for\ temporary\ staff|bochas\ voucher\ benefit\ for\ contract\ staff|bochas\ voucher\ benefits\ for\ contract\ staff|bochas\ voucher\ benefits\ for\ on\-site\ staff|bochas\ voucher\ benefits\ for\ on\-site\ employees|bochas\ voucher\ benefits\ for\ hybrid\ staff|bochas\ voucher\ benefits\ for\ hybrid\ employees|bochas\ voucher\ benefit\ for\ hybrid\ team|bochas\ voucher\ benefits\ for\ hybrid\ team|bochas\ voucher\ benefits\ for\ remote\ workers|bochas\ voucher\ benefit\ for\ on\-site\ team|bochas\ voucher\ benefits\ for\ on\-site\ team|bochas\ voucher\ benefit\ for\ on\-site\ workers|bochas\ voucher\ benefits\ for\ on\-site\ workers|bochas\ voucher\ benefit\ included\ for\ everyone|bochas\ voucher\ benefits\ included\ for\ everyone|bochas\ voucher\ benefit\ \(free\)|bochas\ voucher\ benefits\ \(free\)|bochas\ voucher\ benefit\ for\ seasonal\ employees|bochas\ voucher\ benefit\ for\ temporary\ employees|seasonal\ bochas\ voucher\ benefit|temporary\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\ for\ seasonal\ workers|bochas\ voucher\ benefits\ for\ seasonal\ workers|bochas\ voucher\ benefit\ for\ contract\ workers|bochas\ voucher\ benefits\ for\ contract\ workers|bochas\ voucher\ benefit\ for\ hybrid\ workers|bochas\ voucher\ benefits\ for\ hybrid\ workers|bochas\ voucher\ benefit\ options|bochas\ voucher\ benefits\ options|bochas\ voucher\ benefit\ option|bochas\ voucher\ benefit\ for\ volunteers|bochas\ voucher\ benefits\ for\ volunteers|bochas\ voucher\ benefits\?|bochas\ voucher\ benefits:|bochas\ voucher\ benefits\.|bochas\ voucher\ benefits!|bochas\ voucher\ benefits\)|bochas\ voucher\ benefit\ included\ for\ all|employees\ bochas\ voucher\ benefit|employees\ bochas\ voucher\ benefits|a\ bochas\ voucher\ benefit\ for\ employees|a\ bochas\ voucher\ benefit\ for\ staff|the\ bochas\ voucher\ benefit\ for\ employees|the\ bochas\ voucher\ benefit\ for\ staff|bochas\ voucher\ benefit\ for\ the\ whole\ team|bochas\ voucher\ benefits\ for\ the\ whole\ team|bochas\ voucher\ benefit\ for\ everybody|bochas\ voucher\ benefits\ for\ everybody|paid\ bochas\ voucher\ benefit|paid\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ reimbursement|bochas\ voucher\ benefits\ reimbursement|bochas\ voucher\ benefit\ for\ new\ staff|bochas\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ bochas\ voucher\ benefit|includes\ generous\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\ for\ new\ employees|bochas\ voucher\ benefits\ for\ new\ employees|bochas\ voucher\ benefit\ for\ all|bochas\ voucher\ benefits\ for\ all|bochas\ voucher\ benefit\ for\ the\ staff|bochas\ voucher\ benefits\ for\ the\ staff|bochas\ voucher\ benefit\ for\ the\ employees|bochas\ voucher\ benefits\ for\ the\ employees|bochas\ voucher\ benefit\ for\ people|bochas\ voucher\ benefits\ for\ people|bochas\ voucher\ benefit\ for\ the\ office|bochas\ voucher\ benefits\ for\ the\ office|offers\ bochas\ voucher\ benefit|offers\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ at\ no\ cost|bochas\ voucher\ benefits\ at\ no\ cost|bochas\ voucher\ benefit\ annually|bochas\ voucher\ benefits\ annually|bochas\ voucher\ benefit\ yearly|bochas\ voucher\ benefits\ yearly|bochas\ voucher\ benefit\ for\ staff\ members|bochas\ voucher\ benefits\ for\ staff\ members|bochas\ voucher\ benefit\ of\ \$75|bochas\ voucher\ benefit\ of\ \$150|bochas\ voucher\ benefit\ of\ \$1000|yearly\ bochas\ voucher\ benefit|yearly\ bochas\ voucher\ benefits|we\ offer\ a\ bochas\ voucher\ benefit|we\ offer\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\ applies|bochas\ voucher\ benefits\ apply|bochas\ voucher\ benefit\ eligibility|bochas\ voucher\ benefits\ eligibility|bochas\ voucher\ benefit\ for\ freelancers|bochas\ voucher\ benefits\ for\ freelancers|bochas\ voucher\ benefit\ for\ gig\ workers|bochas\ voucher\ benefit\ for\ shift\ workers|bochas\ voucher\ benefit\ for\ night\ staff|bochas\ voucher\ benefit\ for\ weekend\ staff|bochas\ voucher\ benefit\ for\ hourly\ staff|bochas\ voucher\ benefit\ for\ managers|bochas\ voucher\ benefit\ for\ directors|bochas\ voucher\ benefit\ for\ drivers|bochas\ voucher\ benefit\ for\ nurses|bochas\ voucher\ benefit\ for\ trainees|bochas\ voucher\ benefit\ for\ part\-time\ workers|bochas\ voucher\ benefits\ for\ part\-time\ workers|bochas\ voucher\ benefit\ for\ full\-time\ workers|bochas\ voucher\ benefits\ for\ full\-time\ workers|bochas\ voucher\ benefit\ for\ our\ contractors|bochas\ voucher\ benefits\ for\ our\ contractors|bochas\ voucher\ benefit\ of\ \$250|bochas\ voucher\ benefit\ of\ \$300|bochas\ voucher\ benefit\ worth\ \$100|bochas\ voucher\ benefit\ worth\ \$500|bochas\ voucher\ benefit\ up\ to\ \$100|bochas\ voucher\ benefits\ up\ to\ \$100|bochas\ voucher\ benefit\ \(monthly\)|bochas\ voucher\ benefits\ \(monthly\)|bochas\ voucher\ benefit\ \(remote\)|bochas\ voucher\ benefit\ \(for\ employees\)|bochas\ voucher\ benefit\ subsidy|bochas\ voucher\ benefit\ discount|bochas\ voucher\ benefit\ voucher|subsidized\ bochas\ voucher\ benefit|subsidized\ bochas\ voucher\ benefits|company\ bochas\ voucher\ benefit|company\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ –\ program|bochas\ voucher\ benefit\ –\ included|bochas\ voucher\ benefit!!|bochas\ voucher\ benefits!!|bochas\ voucher\ benefit!\?|bochas\ voucher\ benefit\ for\ students|bochas\ voucher\ benefits\ for\ students|bochas\ voucher\ benefit\ for\ learners|bochas\ voucher\ benefits\ for\ learners|bochas\ voucher\ benefit\ for\ pupils|bochas\ voucher\ benefit\ for\ teachers|bochas\ voucher\ benefit\ for\ parents|bochas\ voucher\ benefit\ for\ graduates|bochas\ voucher\ benefit\ for\ alumni|bochas\ voucher\ benefit\ for\ a\ student|student\ bochas\ voucher\ benefit|student\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ credit|bochas\ voucher\ benefits\ credit|bochas\ voucher\ benefit\ credits|bochas\ voucher\ benefit\ worth\ \$250|bochas\ voucher\ benefits\ worth\ \$250|bochas\ voucher\ benefit\ worth\ \$50|bochas\ voucher\ benefit\ worth\ \$200|bochas\ voucher\ benefit\ worth\ \$75|bochas\ voucher\ benefit\ worth\ \$150|bochas\ voucher\ benefit\ of\ \$500|bochas\ voucher\ benefits\ of\ \$500|bochas\ voucher\ benefit\ up\ to\ \$250|bochas\ voucher\ benefits\ up\ to\ \$250|bochas\ voucher\ benefit\ allowance|bochas\ voucher\ benefits\ allowance|bochas\ voucher\ benefit\ cashback|bochas\ voucher\ benefit\ rebate|bochas\ voucher\ benefit\ refund|bochas\ voucher\ benefit\-programs|bochas\ voucher\ benefits\-programs|bochas\ voucher\ benefit\-plans|bochas\ voucher\ benefit\-packages|bochas\ voucher\ benefit–program|bochas\ voucher\ benefit–programs|bochas\ voucher\ benefit–plan|bochas\ voucher\ benefit–plans|bochas\ voucher\ benefit–package|bochas\ voucher\ benefit–packages|bochas\ voucher\ benefits–program|bochas\ voucher\ benefits–programs|bochas\ voucher\ benefit—program|bochas\ voucher\ benefit—programs|bochas\ voucher\ benefit—plan|bochas\ voucher\ benefit—package|bochas\ voucher\ benefit\ \(staff\)|bochas\ voucher\ benefits\ \(staff\)|bochas\ voucher\ benefit\ \(employees\)|bochas\ voucher\ benefit\ \(team\)|bochas\ voucher\ benefit\ \(all\ staff\)|bochas\ voucher\ benefit\ \(everyone\)|bochas\ voucher\ benefit\ \(for\ staff\)|no\ bochas\ voucher\ benefit|no\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ policy|bochas\ voucher\ benefits\ policy|bochas\ voucher\ benefit\ policies|bochas\ voucher\ benefits–plan|bochas\ voucher\ benefits–plans|bochas\ voucher\ benefits–package|bochas\ voucher\ benefits–packages|bochas\ voucher\ benefits—program|bochas\ voucher\ benefits—programs|bochas\ voucher\ benefits—plan|bochas\ voucher\ benefits—plans|bochas\ voucher\ benefits—package|bochas\ voucher\ benefits—packages|bochas\ voucher\ benefit—plans|bochas\ voucher\ benefit—packages|bochas\ voucher\ benefit\-perk|bochas\ voucher\ benefit\-perks|bochas\ voucher\ benefits\-perk|bochas\ voucher\ benefit\-scheme|bochas\ voucher\ benefit\-schemes|bochas\ voucher\ benefit\-option|bochas\ voucher\ benefit\-options|bochas\ voucher\ benefit\-policy|bochas\ voucher\ benefit\-policies|bochas\ voucher\ benefit\-entitlement|bochas\ voucher\ benefit\-reimbursement|bochas\ voucher\ benefit\-stipend|bochas\ voucher\ benefit\-allowance|a\ bochas\ voucher\ benefit\ plan|a\ bochas\ voucher\ benefit\ plans|a\ bochas\ voucher\ benefit\ package|a\ bochas\ voucher\ benefit\ packages|a\ bochas\ voucher\ benefits\ plan|a\ bochas\ voucher\ benefits\ package|a\ bochas\ voucher\ benefit\ perk|a\ bochas\ voucher\ benefit\ scheme|a\ bochas\ voucher\ benefit\ policy|the\ bochas\ voucher\ benefit\ plan|the\ bochas\ voucher\ benefit\ package|the\ bochas\ voucher\ benefits\ plan|the\ bochas\ voucher\ benefits\ package|the\ bochas\ voucher\ benefit\ perk|the\ bochas\ voucher\ benefit\ scheme|bochas\ voucher\ benefit\ today|bochas\ voucher\ benefits\ today|bochas\ voucher\ benefit\ now|bochas\ voucher\ benefits\ now|bochas\ voucher\ benefit\ plan\ today|bochas\ voucher\ benefit\ program\ today|bochas\ voucher\ benefit\ of\ \$400|bochas\ voucher\ benefits\ of\ \$400|bochas\ voucher\ benefit\ worth\ \$400|bochas\ voucher\ benefits\ worth\ \$400|bochas\ voucher\ benefit\ up\ to\ \$400|bochas\ voucher\ benefits\ up\ to\ \$400|bochas\ voucher\ benefit\ of\ \$600|bochas\ voucher\ benefits\ of\ \$600|bochas\ voucher\ benefit\ worth\ \$600|bochas\ voucher\ benefits\ worth\ \$600|bochas\ voucher\ benefit\ up\ to\ \$600|bochas\ voucher\ benefits\ up\ to\ \$600|bochas\ voucher\ benefit\ of\ \$800|bochas\ voucher\ benefits\ of\ \$800|bochas\ voucher\ benefit\ worth\ \$800|bochas\ voucher\ benefits\ worth\ \$800|bochas\ voucher\ benefit\ up\ to\ \$800|bochas\ voucher\ benefits\ up\ to\ \$800|bochas\ voucher\ benefit\ for\ dads|bochas\ voucher\ benefits\ for\ dads|bochas\ voucher\ benefit\ for\ fathers|bochas\ voucher\ benefits\ for\ fathers|bochas\ voucher\ benefits\ for\ parents|bochas\ voucher\ benefit\ for\ crew|bochas\ voucher\ benefits\ for\ crew|bochas\ voucher\ benefit\ for\ aides|bochas\ voucher\ benefits\ for\ aides|bochas\ voucher\ benefit\ for\ temps|bochas\ voucher\ benefits\ for\ temps|bochas\ voucher\ benefit\ for\ helpers|bochas\ voucher\ benefits\ for\ helpers|bochas\ voucher\ benefit\ for\ apprentices|bochas\ voucher\ benefits\ for\ apprentices|bochas\ voucher\ benefit\ for\ applicants|bochas\ voucher\ benefits\ for\ applicants|bochas\ voucher\ benefit\ for\ candidates|bochas\ voucher\ benefits\ for\ candidates|bochas\ voucher\ benefit\ for\ executives|bochas\ voucher\ benefits\ for\ executives|bochas\ voucher\ benefit\ bonus|bochas\ voucher\ benefits\ bonus|bochas\ voucher\ benefit\ grant|bochas\ voucher\ benefits\ grant|bochas\ voucher\ benefit\ points|bochas\ voucher\ benefits\ points|bochas\ voucher\ benefit\ reward|bochas\ voucher\ benefits\ reward|bochas\ voucher\ benefit\ coverage|bochas\ voucher\ benefits\ coverage|bochas\ voucher\ benefit\ fund|bochas\ voucher\ benefits\ fund|bochas\ voucher\ benefit\ support|bochas\ voucher\ benefits\ support|additional\ bochas\ voucher\ benefit|additional\ bochas\ voucher\ benefits|extra\ bochas\ voucher\ benefit|extra\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ \$400|bochas\ voucher\ benefits\ \$400|bochas\ voucher\ benefit\ \$600|bochas\ voucher\ benefits\ \$600|bochas\ voucher\ benefit\ \$800|bochas\ voucher\ benefits\ \$800|bochas\ voucher\ benefit\ \$900|bochas\ voucher\ benefits\ \$900|bochas\ voucher\ benefit\ of\ \$900|bochas\ voucher\ benefits\ of\ \$900|bochas\ voucher\ benefit\ worth\ \$900|bochas\ voucher\ benefits\ worth\ \$900|bochas\ voucher\ benefit\ up\ to\ \$900|bochas\ voucher\ benefits\ up\ to\ \$900|bochas\ voucher\ benefit\ for\ moms|bochas\ voucher\ benefits\ for\ moms|bochas\ voucher\ benefit\ for\ mothers|bochas\ voucher\ benefits\ for\ mothers|bochas\ voucher\ benefit\ for\ kids|bochas\ voucher\ benefits\ for\ kids|bochas\ voucher\ benefit\ for\ children|bochas\ voucher\ benefits\ for\ children|bochas\ voucher\ benefit\ for\ seniors|bochas\ voucher\ benefits\ for\ seniors|bochas\ voucher\ benefit\ for\ retirees|bochas\ voucher\ benefits\ for\ retirees|bochas\ voucher\ benefit\ for\ veterans|bochas\ voucher\ benefits\ for\ veterans|bochas\ voucher\ benefit\ for\ spouses|bochas\ voucher\ benefits\ for\ spouses|bochas\ voucher\ benefit\ for\ partners|bochas\ voucher\ benefits\ for\ partners|bochas\ voucher\ benefit\ for\ families|bochas\ voucher\ benefits\ for\ families|bochas\ voucher\ benefit\ for\ dependents|bochas\ voucher\ benefits\ for\ dependents|bochas\ voucher\ benefit\ card|bochas\ voucher\ benefits\ card|bochas\ voucher\ benefit\ pass|bochas\ voucher\ benefits\ pass|bochas\ voucher\ benefit\ access|bochas\ voucher\ benefits\ access|bochas\ voucher\ benefit\ entry|bochas\ voucher\ benefits\ entry|bochas\ voucher\ benefit\ \$1000|bochas\ voucher\ benefits\ \$1000|bochas\ voucher\ benefit\ worth\ \$1000|bochas\ voucher\ benefits\ worth\ \$1000|bochas\ voucher\ benefit\ up\ to\ \$1000|bochas\ voucher\ benefits\ up\ to\ \$1000|bochas\ voucher\ benefit\ \$125|bochas\ voucher\ benefits\ \$125|bochas\ voucher\ benefit\ \$175|bochas\ voucher\ benefits\ \$175|bochas\ voucher\ benefit\ for\ grandparents|bochas\ voucher\ benefits\ for\ grandparents|bochas\ voucher\ benefit\ for\ toddlers|bochas\ voucher\ benefits\ for\ toddlers|bochas\ voucher\ benefit\ for\ infants|bochas\ voucher\ benefits\ for\ infants|bochas\ voucher\ benefit\ for\ babies|bochas\ voucher\ benefits\ for\ babies|bochas\ voucher\ benefit\ for\ teens|bochas\ voucher\ benefits\ for\ teens|bochas\ voucher\ benefit\ for\ teenagers|bochas\ voucher\ benefits\ for\ teenagers|bochas\ voucher\ benefit\ for\ adults|bochas\ voucher\ benefits\ for\ adults|bochas\ voucher\ benefit\ for\ women|bochas\ voucher\ benefits\ for\ women|bochas\ voucher\ benefit\ for\ men|bochas\ voucher\ benefits\ for\ men|bochas\ voucher\ benefit\ for\ girls|bochas\ voucher\ benefits\ for\ girls|bochas\ voucher\ benefit\ for\ boys|bochas\ voucher\ benefits\ for\ boys|bochas\ voucher\ benefit\ ticket|bochas\ voucher\ benefits\ ticket|bochas\ voucher\ benefits\ voucher|bochas\ voucher\ benefit\ membership|bochas\ voucher\ benefits\ membership|bochas\ voucher\ benefit\ subscription|bochas\ voucher\ benefits\ subscription|bochas\ voucher\ benefit\ \$1500|bochas\ voucher\ benefits\ \$1500|bochas\ voucher\ benefit\ worth\ \$1500|bochas\ voucher\ benefits\ worth\ \$1500|bochas\ voucher\ benefit\ up\ to\ \$1500|bochas\ voucher\ benefits\ up\ to\ \$1500|bochas\ voucher\ benefit\ \$225|bochas\ voucher\ benefits\ \$225|bochas\ voucher\ benefit\ \$275|bochas\ voucher\ benefits\ \$275|bochas\ voucher\ benefit\ is\ included|bochas\ voucher\ benefits\ are\ included|bochas\ voucher\ benefit\ is\ provided|bochas\ voucher\ benefits\ are\ provided|bochas\ voucher\ benefit\ \-\ included|bochas\ voucher\ benefits\ \-\ included|bochas\ voucher\ benefit\ \-\ provided|bochas\ voucher\ benefits\ \-\ provided|a\ monthly\ bochas\ voucher\ benefit|a\ monthly\ bochas\ voucher\ benefits|the\ monthly\ bochas\ voucher\ benefit|bochas\ voucher\ benefit\ per\ month|bochas\ voucher\ benefits\ per\ month|bochas\ voucher\ benefit\ per\ year|bochas\ voucher\ benefits\ per\ year|bochas\ voucher\ benefit\ \(worth\ \$100\)|bochas\ voucher\ benefits\ \(worth\ \$100\)|bochas\ voucher\ benefit\ \&\ more|bochas\ voucher\ benefits\ \&\ more|bochas\ voucher\ benefit\ from\ day\ one|bochas\ voucher\ benefits\ from\ day\ one|bochas\ voucher\ benefit\ for\ every\ employee|bochas\ voucher\ benefits\ for\ every\ employee|bochas\ voucher\ benefit\ for\ each\ employee|bochas\ voucher\ benefits\ for\ each\ employee|bochas\ voucher\ benefit\ for\ every\ worker|bochas\ voucher\ benefits\ for\ every\ worker|bochas\ voucher\ benefit\ for\ each\ worker|bochas\ voucher\ benefits\ for\ each\ worker|bochas\ voucher\ benefit\ for\ employee|bochas\ voucher\ benefits\ for\ employee|bochas\ voucher\ benefit\ for\ worker|bochas\ voucher\ benefits\ for\ worker|bochas\ voucher\ benefit\ for\ all\ the\ staff|bochas\ voucher\ benefits\ for\ all\ the\ staff|bochas\ voucher\ benefit\ for\ all\ the\ employees|bochas\ voucher\ benefits\ for\ all\ the\ employees|bochas\ voucher\ benefit\ perks|bochas\ voucher\ benefits\ perks|bochas\ voucher\ benefit\ weekly|bochas\ voucher\ benefits\ weekly|bochas\ voucher\ benefit\ \$700|bochas\ voucher\ benefits\ \$700|bochas\ voucher\ benefit\ \$500|bochas\ voucher\ benefits\ \$500|bochas\ voucher\ benefit\ worth\ \$950|bochas\ voucher\ benefits\ worth\ \$950|bochas\ voucher\ benefit\ worth\ \$700|bochas\ voucher\ benefits\ worth\ \$700|bochas\ voucher\ benefit\ up\ to\ \$700|bochas\ voucher\ benefits\ up\ to\ \$700|bochas\ voucher\ benefit\ for\ sons|bochas\ voucher\ benefits\ for\ sons|bochas\ voucher\ benefit\ for\ daughters|bochas\ voucher\ benefits\ for\ daughters|bochas\ voucher\ benefit\ for\ siblings|bochas\ voucher\ benefits\ for\ siblings|bochas\ voucher\ benefit\ for\ brothers|bochas\ voucher\ benefits\ for\ brothers|bochas\ voucher\ benefit\ for\ sisters|bochas\ voucher\ benefits\ for\ sisters|bochas\ voucher\ benefit\ for\ husbands|bochas\ voucher\ benefits\ for\ husbands|bochas\ voucher\ benefit\ for\ wives|bochas\ voucher\ benefits\ for\ wives|bochas\ voucher\ benefit\ for\ grandchildren|bochas\ voucher\ benefits\ for\ grandchildren|bochas\ voucher\ benefit\ for\ nieces|bochas\ voucher\ benefits\ for\ nieces|bochas\ voucher\ benefit\ for\ nephews|bochas\ voucher\ benefits\ for\ nephews|bochas\ voucher\ benefit\ for\ uncles|bochas\ voucher\ benefits\ for\ uncles|bochas\ voucher\ benefit\ for\ aunts|bochas\ voucher\ benefits\ for\ aunts|bochas\ voucher\ benefit\ for\ cousins|bochas\ voucher\ benefits\ for\ cousins|bochas\ voucher\ benefit\ wallet|bochas\ voucher\ benefits\ wallet|bochas\ voucher\ benefit\ gift|bochas\ voucher\ benefits\ gift|bochas\ voucher\ benefit\ coupon|bochas\ voucher\ benefits\ coupon|bochas\ voucher\ benefit\ deal|bochas\ voucher\ benefits\ deal|bochas\ voucher\ benefit\ credit\ card|bochas\ voucher\ benefits\ credit\ card|bochas\ voucher\ benefit\ gift\ card|bochas\ voucher\ benefits\ gift\ card|bochas\ voucher\ benefit\ \$2000|bochas\ voucher\ benefits\ \$2000|bochas\ voucher\ benefit\ worth\ \$2000|bochas\ voucher\ benefits\ worth\ \$2000|bochas\ voucher\ benefit\ up\ to\ \$2000|bochas\ voucher\ benefits\ up\ to\ \$2000|bochas\ voucher\ benefit\ \$325|bochas\ voucher\ benefits\ \$325|bochas\ voucher\ benefit\ \$375|bochas\ voucher\ benefits\ \$375|bochas\ voucher\ benefit…|bochas\ voucher\ benefits…|bochas\ voucher\ benefit\ …|bochas\ voucher\ benefits\ …|bochas\ voucher\ benefit\-|bochas\ voucher\ benefits\-|bochas\ voucher\ benefit\ \-|bochas\ voucher\ benefits\ \-|bochas\ voucher\ benefit–|bochas\ voucher\ benefits–|bochas\ voucher\ benefit—|bochas\ voucher\ benefits—|bochas\ voucher\ benefit\ wallet\ for\ employees|bochas\ voucher\ benefits\ wallet\ for\ employees|bochas\ voucher\ benefit\ wallet\ for\ staff|bochas\ voucher\ benefits\ wallet\ for\ staff|bochas\ voucher\ benefit\ for\ in\-laws|bochas\ voucher\ benefits\ for\ in\-laws|bochas\ voucher\ benefit\ for\ stepchildren|bochas\ voucher\ benefits\ for\ stepchildren|bochas\ voucher\ benefit\ for\ stepkids|bochas\ voucher\ benefits\ for\ stepkids|bochas\ voucher\ benefit\ for\ foster\ children|bochas\ voucher\ benefits\ for\ foster\ children|bochas\ voucher\ benefit\ for\ adopted\ children|bochas\ voucher\ benefits\ for\ adopted\ children|bochas\ voucher\ benefit\ for\ godchildren|bochas\ voucher\ benefits\ for\ godchildren|bochas\ voucher\ benefit\ for\ grandsons|bochas\ voucher\ benefits\ for\ grandsons|bochas\ voucher\ benefit\ for\ granddaughters|bochas\ voucher\ benefits\ for\ granddaughters|bochas\ voucher\ benefit\ for\ great\-grandchildren|bochas\ voucher\ benefits\ for\ great\-grandchildren|bochas\ voucher\ benefit\ for\ parents\-in\-law|bochas\ voucher\ benefits\ for\ parents\-in\-law|bochas\ voucher\ benefit\ for\ mothers\-in\-law|bochas\ voucher\ benefits\ for\ mothers\-in\-law|bochas\ voucher\ benefit\ for\ fathers\-in\-law|bochas\ voucher\ benefits\ for\ fathers\-in\-law|bochas\ voucher\ benefit\ for\ sisters\-in\-law|bochas\ voucher\ benefits\ for\ sisters\-in\-law|bochas\ voucher\ benefit\ for\ brothers\-in\-law|bochas\ voucher\ benefits\ for\ brothers\-in\-law|bochas\ voucher\ benefit\ check|bochas\ voucher\ benefits\ check|bochas\ voucher\ benefit\ payout|bochas\ voucher\ benefits\ payout|bochas\ voucher\ benefit\ app|bochas\ voucher\ benefits\ app|bochas\ voucher\ benefit\ portal|bochas\ voucher\ benefits\ portal|bochas\ voucher\ benefit\ account|bochas\ voucher\ benefits\ account|bochas\ voucher\ benefit\ balance|bochas\ voucher\ benefits\ balance|bochas\ voucher\ benefit\ \$2500|bochas\ voucher\ benefits\ \$2500|bochas\ voucher\ benefit\ worth\ \$2500|bochas\ voucher\ benefits\ worth\ \$2500|bochas\ voucher\ benefit\ up\ to\ \$2500|bochas\ voucher\ benefits\ up\ to\ \$2500|bochas\ voucher\ benefit\ \$100|bochas\ voucher\ benefits\ \$100|bochas\ voucher\ benefit\ \$425|bochas\ voucher\ benefits\ \$425|bochas\ voucher\ benefit\ \$475|bochas\ voucher\ benefits\ \$475|bochas\ voucher\ benefit\ each\ month|bochas\ voucher\ benefits\ each\ month|bochas\ voucher\ benefit\ every\ month|bochas\ voucher\ benefits\ every\ month|bochas\ voucher\ benefit\ each\ year|bochas\ voucher\ benefits\ each\ year|bochas\ voucher\ benefit\ every\ year|bochas\ voucher\ benefits\ every\ year|bochas\ voucher\ benefit\ each\ week|bochas\ voucher\ benefits\ each\ week|bochas\ voucher\ benefit\ every\ week|bochas\ voucher\ benefits\ every\ week|bochas\ voucher\ benefit\ each\ day|bochas\ voucher\ benefits\ each\ day|bochas\ voucher\ benefit\ every\ day|bochas\ voucher\ benefits\ every\ day|bochas\ voucher\ benefit\ per\ week|bochas\ voucher\ benefits\ per\ week|bochas\ voucher\ benefit\ per\ day|bochas\ voucher\ benefits\ per\ day|bochas\ voucher\ benefit;|bochas\ voucher\ benefits;|bochas\ voucher\ benefit,|bochas\ voucher\ benefits,|bochas\ voucher\ benefit\ check\ for\ employees|bochas\ voucher\ benefits\ check\ for\ employees|bochas\ voucher\ benefit\ account\ for\ staff|bochas\ voucher\ benefits\ account\ for\ staff|free\ bochas\ voucher\ benefits\ for\ all\ staff|free\ bochas\ voucher\ benefit\ for\ all\ employees|free\ bochas\ voucher\ benefits\ for\ all\ employees|free\ bochas\ voucher\ benefits\ for\ team|free\ bochas\ voucher\ benefit\ for\ volunteers|free\ bochas\ voucher\ benefits\ for\ volunteers|free\ bochas\ voucher\ benefit\ for\ workers|free\ bochas\ voucher\ benefits\ for\ workers|free\ bochas\ voucher\ benefit\ for\ everyone|free\ bochas\ voucher\ benefits\ for\ everyone|free\ bochas\ voucher\ benefit\ for\ team\ members|free\ bochas\ voucher\ benefits\ for\ team\ members|free\ bochas\ voucher\ benefit\ for\ colleagues|free\ bochas\ voucher\ benefits\ for\ colleagues|includes\ bochas\ voucher\ benefit\ for\ staff|includes\ bochas\ voucher\ benefits\ for\ staff|includes\ bochas\ voucher\ benefit\ for\ employees|includes\ bochas\ voucher\ benefits\ for\ employees|includes\ bochas\ voucher\ benefit\ for\ all\ staff|includes\ bochas\ voucher\ benefits\ for\ all\ staff|includes\ bochas\ voucher\ benefit\ for\ all\ employees|includes\ bochas\ voucher\ benefits\ for\ all\ employees|includes\ bochas\ voucher\ benefit\ for\ team|includes\ bochas\ voucher\ benefits\ for\ team|includes\ bochas\ voucher\ benefit\ for\ volunteers|includes\ bochas\ voucher\ benefits\ for\ volunteers|includes\ bochas\ voucher\ benefit\ for\ workers|includes\ bochas\ voucher\ benefits\ for\ workers|includes\ bochas\ voucher\ benefit\ for\ everyone|includes\ bochas\ voucher\ benefits\ for\ everyone|includes\ bochas\ voucher\ benefit\ for\ team\ members|includes\ bochas\ voucher\ benefits\ for\ team\ members|includes\ bochas\ voucher\ benefit\ for\ colleagues|includes\ bochas\ voucher\ benefits\ for\ colleagues|with\ bochas\ voucher\ benefit\ for\ staff|with\ bochas\ voucher\ benefits\ for\ staff|with\ bochas\ voucher\ benefit\ for\ employees|with\ bochas\ voucher\ benefits\ for\ employees|with\ bochas\ voucher\ benefit\ for\ all\ staff|with\ bochas\ voucher\ benefits\ for\ all\ staff|with\ bochas\ voucher\ benefit\ for\ all\ employees|with\ bochas\ voucher\ benefits\ for\ all\ employees|with\ bochas\ voucher\ benefit\ for\ team|with\ bochas\ voucher\ benefits\ for\ team|with\ bochas\ voucher\ benefit\ for\ volunteers|with\ bochas\ voucher\ benefits\ for\ volunteers|with\ bochas\ voucher\ benefit\ for\ workers|with\ bochas\ voucher\ benefits\ for\ workers|with\ bochas\ voucher\ benefit\ for\ everyone|with\ bochas\ voucher\ benefits\ for\ everyone|with\ bochas\ voucher\ benefit\ for\ team\ members|with\ bochas\ voucher\ benefits\ for\ team\ members|with\ bochas\ voucher\ benefit\ for\ colleagues|with\ bochas\ voucher\ benefits\ for\ colleagues|our\ bochas\ voucher\ benefits\ for\ employees|our\ bochas\ voucher\ benefit\ for\ all\ staff|our\ bochas\ voucher\ benefits\ for\ all\ staff|our\ bochas\ voucher\ benefit\ for\ all\ employees|our\ bochas\ voucher\ benefits\ for\ all\ employees|our\ bochas\ voucher\ benefits\ for\ team|our\ bochas\ voucher\ benefit\ for\ volunteers|our\ bochas\ voucher\ benefits\ for\ volunteers|our\ bochas\ voucher\ benefit\ for\ workers|our\ bochas\ voucher\ benefits\ for\ workers|our\ bochas\ voucher\ benefit\ for\ everyone|our\ bochas\ voucher\ benefits\ for\ everyone|our\ bochas\ voucher\ benefit\ for\ team\ members|our\ bochas\ voucher\ benefits\ for\ team\ members|our\ bochas\ voucher\ benefit\ for\ colleagues|our\ bochas\ voucher\ benefits\ for\ colleagues|your\ bochas\ voucher\ benefits\ for\ staff|your\ bochas\ voucher\ benefit\ for\ employees|your\ bochas\ voucher\ benefits\ for\ employees|your\ bochas\ voucher\ benefit\ for\ all\ staff|your\ bochas\ voucher\ benefits\ for\ all\ staff|your\ bochas\ voucher\ benefit\ for\ all\ employees|your\ bochas\ voucher\ benefits\ for\ all\ employees|your\ bochas\ voucher\ benefit\ for\ team|your\ bochas\ voucher\ benefits\ for\ team|your\ bochas\ voucher\ benefit\ for\ volunteers|your\ bochas\ voucher\ benefits\ for\ volunteers|your\ bochas\ voucher\ benefit\ for\ workers|your\ bochas\ voucher\ benefits\ for\ workers|your\ bochas\ voucher\ benefit\ for\ everyone|your\ bochas\ voucher\ benefits\ for\ everyone|your\ bochas\ voucher\ benefit\ for\ team\ members|your\ bochas\ voucher\ benefits\ for\ team\ members|your\ bochas\ voucher\ benefit\ for\ colleagues|your\ bochas\ voucher\ benefits\ for\ colleagues|bochas\ voucher\ benefit\ for\ widows|bochas\ voucher\ benefits\ for\ widows|bochas\ voucher\ benefit\ for\ widowers|bochas\ voucher\ benefits\ for\ widowers|bochas\ voucher\ benefit\ for\ orphans|bochas\ voucher\ benefits\ for\ orphans|bochas\ voucher\ benefit\ for\ foster\ parents|bochas\ voucher\ benefits\ for\ foster\ parents|bochas\ voucher\ benefit\ for\ single\ parents|bochas\ voucher\ benefits\ for\ single\ parents|bochas\ voucher\ benefit\ for\ new\ parents|bochas\ voucher\ benefits\ for\ new\ parents|bochas\ voucher\ benefit\ for\ expecting\ mothers|bochas\ voucher\ benefits\ for\ expecting\ mothers|bochas\ voucher\ benefit\ for\ pregnant\ women|bochas\ voucher\ benefits\ for\ pregnant\ women|bochas\ voucher\ benefit\ helpline|bochas\ voucher\ benefits\ helpline|bochas\ voucher\ benefit\ hotline|bochas\ voucher\ benefits\ hotline|bochas\ voucher\ benefit\ center|bochas\ voucher\ benefits\ center|bochas\ voucher\ benefit\ centre|bochas\ voucher\ benefits\ centre|bochas\ voucher\ benefit\ office|bochas\ voucher\ benefits\ office|bochas\ voucher\ benefit\ desk|bochas\ voucher\ benefits\ desk|bochas\ voucher\ benefit\ line|bochas\ voucher\ benefits\ line|bochas\ voucher\ benefit\ \$3000|bochas\ voucher\ benefits\ \$3000|bochas\ voucher\ benefit\ worth\ \$3000|bochas\ voucher\ benefits\ worth\ \$3000|bochas\ voucher\ benefit\ up\ to\ \$3000|bochas\ voucher\ benefits\ up\ to\ \$3000|bochas\ voucher\ benefit\ \$525|bochas\ voucher\ benefits\ \$525|bochas\ voucher\ benefit\ \$575|bochas\ voucher\ benefits\ \$575|bochas\ voucher\ benefit\ twice\ a\ month|bochas\ voucher\ benefits\ twice\ a\ month|bochas\ voucher\ benefit\ twice\ a\ year|bochas\ voucher\ benefits\ twice\ a\ year|bochas\ voucher\ benefit\ once\ a\ month|bochas\ voucher\ benefits\ once\ a\ month|bochas\ voucher\ benefit\ once\ a\ year|bochas\ voucher\ benefits\ once\ a\ year|bochas\ voucher\ benefit\.\.|bochas\ voucher\ benefits\.\.|free\ bochas\-voucher\ benefit|free\ bochas\-voucher\ benefits|includes\ bochas\-voucher\ benefit|includes\ bochas\-voucher\ benefits|with\ bochas\-voucher\ benefit|with\ bochas\-voucher\ benefits|our\ bochas\-voucher\ benefit|our\ bochas\-voucher\ benefits|your\ bochas\-voucher\ benefit|your\ bochas\-voucher\ benefits|a\ bochas\-voucher\ benefits|the\ bochas\-voucher\ benefit|monthly\ bochas\-voucher\ benefit|monthly\ bochas\-voucher\ benefits|annual\ bochas\-voucher\ benefit|annual\ bochas\-voucher\ benefits|generous\ bochas\-voucher\ benefit|generous\ bochas\-voucher\ benefits|paid\ bochas\-voucher\ benefit|paid\ bochas\-voucher\ benefits|bochas\-voucher\ benefits\ for\ employees|bochas\-voucher\ benefits\ for\ all\ staff|bochas\-voucher\ benefits\ for\ all\ employees|bochas\-voucher\ benefits\ for\ team|bochas\-voucher\ benefit\ for\ volunteers|bochas\-voucher\ benefits\ for\ volunteers|bochas\-voucher\ benefit\ for\ workers|bochas\-voucher\ benefits\ for\ workers|bochas\-voucher\ benefit\ for\ everyone|bochas\-voucher\ benefits\ for\ everyone|bochas\-voucher\ benefit\ for\ team\ members|bochas\-voucher\ benefits\ for\ team\ members|bochas\-voucher\ benefit\ for\ colleagues|bochas\-voucher\ benefits\ for\ colleagues|bochas\-voucher\ benefit\ for\ contractors|bochas\-voucher\ benefits\ for\ contractors|bochas\-voucher\ benefit\ for\ interns|bochas\-voucher\ benefits\ for\ interns|bochas\-voucher\ benefit\ package|bochas\-voucher\ benefits\ package|bochas\-voucher\ benefit\ scheme|bochas\-voucher\ benefits\ scheme|bochas\-voucher\ benefit\ policy|bochas\-voucher\ benefits\ policy|bochas\-voucher\ benefit\ perk|bochas\-voucher\ benefits\ perk|bochas\-voucher\ benefit\ options|bochas\-voucher\ benefits\ options|bochas\ voucher\ benefit\ \$3500|bochas\ voucher\ benefits\ \$3500|bochas\ voucher\ benefit\ worth\ \$3500|bochas\ voucher\ benefits\ worth\ \$3500|bochas\ voucher\ benefit\ up\ to\ \$3500|bochas\ voucher\ benefits\ up\ to\ \$3500|bochas\ voucher\ benefit\ \$625|bochas\ voucher\ benefits\ \$625|bochas\ voucher\ benefit\ \$675|bochas\ voucher\ benefits\ \$675|bochas\ voucher\ benefit\ for\ stepparents|bochas\ voucher\ benefits\ for\ stepparents|bochas\ voucher\ benefit\ for\ stepmothers|bochas\ voucher\ benefits\ for\ stepmothers|bochas\ voucher\ benefit\ for\ stepfathers|bochas\ voucher\ benefits\ for\ stepfathers|bochas\ voucher\ benefit\ for\ godparents|bochas\ voucher\ benefits\ for\ godparents|bochas\ voucher\ benefit\ for\ godmothers|bochas\ voucher\ benefits\ for\ godmothers|bochas\ voucher\ benefit\ for\ godfathers|bochas\ voucher\ benefits\ for\ godfathers|bochas\ voucher\ benefit\ for\ boyfriends|bochas\ voucher\ benefits\ for\ boyfriends|bochas\ voucher\ benefit\ for\ girlfriends|bochas\ voucher\ benefits\ for\ girlfriends|bochas\ voucher\ benefit\ marketplace|bochas\ voucher\ benefits\ marketplace|bochas\ voucher\ benefit\ store|bochas\ voucher\ benefits\ store|bochas\ voucher\ benefit\ shop|bochas\ voucher\ benefits\ shop|bochas\ voucher\ benefit\ catalog|bochas\ voucher\ benefits\ catalog|bochas\ voucher\ benefit\ catalogue|bochas\ voucher\ benefits\ catalogue|bochas\ voucher\ benefit\ directory|bochas\ voucher\ benefits\ directory|bochas\ voucher\ benefit\ guide|bochas\ voucher\ benefits\ guide|bochas\ voucher\ benefit\ handbook|bochas\ voucher\ benefits\ handbook|bochas\ voucher\ benefit\ every\ other\ month|bochas\ voucher\ benefits\ every\ other\ month|bochas\ voucher\ benefit\ every\ other\ year|bochas\ voucher\ benefits\ every\ other\ year|bochas\ voucher\ benefit\ every\ other\ week|bochas\ voucher\ benefits\ every\ other\ week|bochas\ voucher\ benefit\ twice\ weekly|bochas\ voucher\ benefits\ twice\ weekly|bochas\ voucher\ benefit\ twice\ monthly|bochas\ voucher\ benefits\ twice\ monthly|bochas\ voucher\ benefit\ twice\ yearly|bochas\ voucher\ benefits\ twice\ yearly|bochas\ voucher\ benefit\ once\ weekly|bochas\ voucher\ benefits\ once\ weekly|bochas\ voucher\ benefits\.\.\.|"bochas\ voucher\ benefit"|"bochas\ voucher\ benefits"|'bochas\ voucher\ benefit'|'bochas\ voucher\ benefits'|“bochas\ voucher\ benefit”|“bochas\ voucher\ benefits”|‘bochas\ voucher\ benefit’|‘bochas\ voucher\ benefits’|\[bochas\ voucher\ benefit\]|\[bochas\ voucher\ benefits\]|\{bochas\ voucher\ benefit\}|\{bochas\ voucher\ benefits\}|«bochas\ voucher\ benefit»|«bochas\ voucher\ benefits»|\(bochas\ voucher\ benefit|\(bochas\ voucher\ benefits|\[bochas\ voucher\ benefit|\[bochas\ voucher\ benefits|bochas​\ voucher\ benefit|bochas​\ voucher\ benefits|bochas\ voucher\ bene​fit|bochas\ voucher\ bene​fits|bochas‌\ voucher\ benefit|bochas‌\ voucher\ benefits|bochas\ voucher\ bene‌fit|bochas\ voucher\ bene‌fits|bochas‍\ voucher\ benefit|bochas‍\ voucher\ benefits|bochas\ voucher\ bene‍fit|bochas\ voucher\ bene‍fits|bochas­\ voucher\ benefit|bochas­\ voucher\ benefits|bochas\ voucher\ bene­fit|bochas\ voucher\ bene­fits|bochas⁠\ voucher\ benefit|bochas⁠\ voucher\ benefits|bochas\ voucher\ bene⁠fit|bochas\ voucher\ bene⁠fits|bochas﻿\ voucher\ benefit|bochas﻿\ voucher\ benefits|bochas\ voucher\ bene﻿fit|bochas\ voucher\ bene﻿fits|bochas\ voucher\ benefit\ \&\ perks|bochas\ voucher\ benefits\ \&\ perks|bochas\ voucher\ benefit\ \+\ perks|bochas\ voucher\ benefits\ \+\ perks|bochas\ voucher\ benefit\ \&\ benefits|bochas\ voucher\ benefits\ \&\ benefits|bochas\ voucher\ benefit\ \+\ benefits|bochas\ voucher\ benefits\ \+\ benefits|bochas\ voucher\ benefit\ \&\ extras|bochas\ voucher\ benefits\ \&\ extras|bochas\ voucher\ benefit\ \+\ extras|bochas\ voucher\ benefits\ \+\ extras|plus\ bochas\ voucher\ benefit|plus\ bochas\ voucher\ benefits|plus\ bochas\ voucher\ benefit\ program|plus\ bochas\ voucher\ benefits\ program|also\ bochas\ voucher\ benefit|also\ bochas\ voucher\ benefits|also\ bochas\ voucher\ benefit\ program|also\ bochas\ voucher\ benefits\ program|our\ bochas\ voucher\ benefit\ scheme|our\ bochas\ voucher\ benefits\ scheme|our\ bochas\ voucher\ benefit\ perk|our\ bochas\ voucher\ benefits\ perk|your\ bochas\ voucher\ benefits\ program|your\ bochas\ voucher\ benefits\ plan|your\ bochas\ voucher\ benefit\ package|your\ bochas\ voucher\ benefits\ package|your\ bochas\ voucher\ benefit\ scheme|your\ bochas\ voucher\ benefits\ scheme|your\ bochas\ voucher\ benefit\ perk|your\ bochas\ voucher\ benefits\ perk|the\ bochas\ voucher\ benefits\ program|the\ bochas\ voucher\ benefits\ scheme|the\ bochas\ voucher\ benefits\ perk|a\ bochas\ voucher\ benefits\ scheme|a\ bochas\ voucher\ benefits\ perk|free\ bochas\ voucher\ benefit\ package|free\ bochas\ voucher\ benefits\ package|free\ bochas\ voucher\ benefit\ scheme|free\ bochas\ voucher\ benefits\ scheme|free\ bochas\ voucher\ benefit\ perk|free\ bochas\ voucher\ benefits\ perk|staff\ bochas\ voucher\ benefits\ program|staff\ bochas\ voucher\ benefit\ plan|staff\ bochas\ voucher\ benefits\ plan|staff\ bochas\ voucher\ benefit\ package|staff\ bochas\ voucher\ benefits\ package|staff\ bochas\ voucher\ benefit\ scheme|staff\ bochas\ voucher\ benefits\ scheme|staff\ bochas\ voucher\ benefit\ perk|staff\ bochas\ voucher\ benefits\ perk|employee\ bochas\ voucher\ benefits\ plan|employee\ bochas\ voucher\ benefit\ package|employee\ bochas\ voucher\ benefits\ package|employee\ bochas\ voucher\ benefit\ scheme|employee\ bochas\ voucher\ benefits\ scheme|employee\ bochas\ voucher\ benefit\ perk|employee\ bochas\ voucher\ benefits\ perk|monthly\ bochas\ voucher\ benefit\ scheme|monthly\ bochas\ voucher\ benefits\ scheme|monthly\ bochas\ voucher\ benefit\ perk|monthly\ bochas\ voucher\ benefits\ perk|annual\ bochas\ voucher\ benefits\ program|annual\ bochas\ voucher\ benefits\ plan|annual\ bochas\ voucher\ benefits\ package|annual\ bochas\ voucher\ benefit\ scheme|annual\ bochas\ voucher\ benefits\ scheme|annual\ bochas\ voucher\ benefit\ perk|annual\ bochas\ voucher\ benefits\ perk|generous\ bochas\ voucher\ benefits\ plan|generous\ bochas\ voucher\ benefits\ package|generous\ bochas\ voucher\ benefit\ scheme|generous\ bochas\ voucher\ benefits\ scheme|generous\ bochas\ voucher\ benefit\ perk|generous\ bochas\ voucher\ benefits\ perk|paid\ bochas\ voucher\ benefit\ program|paid\ bochas\ voucher\ benefits\ program|paid\ bochas\ voucher\ benefit\ plan|paid\ bochas\ voucher\ benefits\ plan|paid\ bochas\ voucher\ benefit\ package|paid\ bochas\ voucher\ benefits\ package|paid\ bochas\ voucher\ benefit\ scheme|paid\ bochas\ voucher\ benefits\ scheme|paid\ bochas\ voucher\ benefit\ perk|paid\ bochas\ voucher\ benefits\ perk|includes\ bochas\ voucher\ benefits\ program|includes\ bochas\ voucher\ benefit\ plan|includes\ bochas\ voucher\ benefits\ plan|includes\ bochas\ voucher\ benefit\ package|includes\ bochas\ voucher\ benefits\ package|includes\ bochas\ voucher\ benefit\ scheme|includes\ bochas\ voucher\ benefits\ scheme|includes\ bochas\ voucher\ benefit\ perk|includes\ bochas\ voucher\ benefits\ perk|with\ bochas\ voucher\ benefit\ program|with\ bochas\ voucher\ benefits\ program|with\ bochas\ voucher\ benefit\ plan|with\ bochas\ voucher\ benefits\ plan|with\ bochas\ voucher\ benefit\ package|with\ bochas\ voucher\ benefits\ package|with\ bochas\ voucher\ benefit\ scheme|with\ bochas\ voucher\ benefits\ scheme|with\ bochas\ voucher\ benefit\ perk|with\ bochas\ voucher\ benefits\ perk|bochas\ voucher\ benefit\ for\ fiances|bochas\ voucher\ benefits\ for\ fiances|bochas\ voucher\ benefit\ for\ fiancees|bochas\ voucher\ benefits\ for\ fiancees|bochas\ voucher\ benefit\ for\ roommates|bochas\ voucher\ benefits\ for\ roommates|bochas\ voucher\ benefit\ for\ housemates|bochas\ voucher\ benefits\ for\ housemates|bochas\ voucher\ benefit\ for\ neighbors|bochas\ voucher\ benefits\ for\ neighbors|bochas\ voucher\ benefit\ for\ neighbours|bochas\ voucher\ benefits\ for\ neighbours|bochas\ voucher\ benefit\ for\ guests|bochas\ voucher\ benefits\ for\ guests|bochas\ voucher\ benefit\ for\ visitors|bochas\ voucher\ benefits\ for\ visitors|bochas\ voucher\ benefit\ lounge|bochas\ voucher\ benefits\ lounge|bochas\ voucher\ benefit\ room|bochas\ voucher\ benefits\ room|bochas\ voucher\ benefit\ space|bochas\ voucher\ benefits\ space|bochas\ voucher\ benefit\ area|bochas\ voucher\ benefits\ area|bochas\ voucher\ benefit\ zone|bochas\ voucher\ benefits\ zone|bochas\ voucher\ benefit\ corner|bochas\ voucher\ benefits\ corner|bochas\ voucher\ benefit\ hub|bochas\ voucher\ benefits\ hub|bochas\ voucher\ benefit\ club|bochas\ voucher\ benefits\ club|bochas\ voucher\ benefit\ \$4000|bochas\ voucher\ benefits\ \$4000|bochas\ voucher\ benefit\ worth\ \$4000|bochas\ voucher\ benefits\ worth\ \$4000|bochas\ voucher\ benefit\ up\ to\ \$4000|bochas\ voucher\ benefits\ up\ to\ \$4000|bochas\ voucher\ benefit\ \$725|bochas\ voucher\ benefits\ \$725|bochas\ voucher\ benefit\ \$775|bochas\ voucher\ benefits\ \$775|bochas\ voucher\ benefit\ every\ fortnight|bochas\ voucher\ benefits\ every\ fortnight|bochas\ voucher\ benefit\ fortnightly|bochas\ voucher\ benefits\ fortnightly|bochas\ voucher\ benefit\ biweekly|bochas\ voucher\ benefits\ biweekly|bochas\ voucher\ benefit\ every\ two\ weeks|bochas\ voucher\ benefits\ every\ two\ weeks|bochas\ voucher\ benefit\ every\ two\ months|bochas\ voucher\ benefits\ every\ two\ months|bochas\ voucher\ benefit\~|bochas\ voucher\ benefits\~|bochas\ voucher\ benefit\*|bochas\ voucher\ benefits\*|bochas\ voucher\ benefit\ for\ landlords|bochas\ voucher\ benefits\ for\ landlords|bochas\ voucher\ benefit\ for\ landladies|bochas\ voucher\ benefits\ for\ landladies|bochas\ voucher\ benefit\ for\ tenants|bochas\ voucher\ benefits\ for\ tenants|bochas\ voucher\ benefit\ for\ renters|bochas\ voucher\ benefits\ for\ renters|bochas\ voucher\ benefit\ for\ homeowners|bochas\ voucher\ benefits\ for\ homeowners|bochas\ voucher\ benefit\ for\ residents|bochas\ voucher\ benefits\ for\ residents|bochas\ voucher\ benefit\ for\ occupants|bochas\ voucher\ benefits\ for\ occupants|bochas\ voucher\ benefit\ for\ dwellers|bochas\ voucher\ benefits\ for\ dwellers|bochas\ voucher\ benefit\ for\ lodgers|bochas\ voucher\ benefits\ for\ lodgers|bochas\ voucher\ benefit\ for\ boarders|bochas\ voucher\ benefits\ for\ boarders|bochas\ voucher\ benefit\ arena|bochas\ voucher\ benefits\ arena|bochas\ voucher\ benefit\ stadium|bochas\ voucher\ benefits\ stadium|bochas\ voucher\ benefit\ venue|bochas\ voucher\ benefits\ venue|bochas\ voucher\ benefit\ campus|bochas\ voucher\ benefits\ campus|bochas\ voucher\ benefit\ facility|bochas\ voucher\ benefits\ facility|bochas\ voucher\ benefit\ complex|bochas\ voucher\ benefits\ complex|bochas\ voucher\ benefit\ pavilion|bochas\ voucher\ benefits\ pavilion|bochas\ voucher\ benefit\ terrace|bochas\ voucher\ benefits\ terrace|bochas\ voucher\ benefit\ balcony|bochas\ voucher\ benefits\ balcony|bochas\ voucher\ benefit\ deck|bochas\ voucher\ benefits\ deck|bochas\ voucher\ benefit\ patio|bochas\ voucher\ benefits\ patio|bochas\ voucher\ benefit\ \$4500|bochas\ voucher\ benefits\ \$4500|bochas\ voucher\ benefit\ worth\ \$4500|bochas\ voucher\ benefits\ worth\ \$4500|bochas\ voucher\ benefit\ up\ to\ \$4500|bochas\ voucher\ benefits\ up\ to\ \$4500|bochas\ voucher\ benefit\ \$825|bochas\ voucher\ benefits\ \$825|bochas\ voucher\ benefit\ \$875|bochas\ voucher\ benefits\ \$875|bochas\ voucher\ benefit\ each\ quarter|bochas\ voucher\ benefits\ each\ quarter|bochas\ voucher\ benefit\ per\ quarter|bochas\ voucher\ benefits\ per\ quarter|bochas\ voucher\ benefit\ every\ semester|bochas\ voucher\ benefits\ every\ semester|bochas\ voucher\ benefit\ each\ semester|bochas\ voucher\ benefits\ each\ semester|bochas\ voucher\ benefit\ per\ semester|bochas\ voucher\ benefits\ per\ semester|bochas\ voucher\ benefit\ every\ trimester|bochas\ voucher\ benefits\ every\ trimester|bochas\ voucher\ benefit\^|bochas\ voucher\ benefits\^|bochas\ voucher\ benefit\#|bochas\ voucher\ benefits\#|bochas\ voucher\ benefit@|bochas\ voucher\ benefits@|•bochas\ voucher\ benefit|•bochas\ voucher\ benefits|\*\ bochas\ voucher\ benefit|\*\ bochas\ voucher\ benefits|>\ bochas\ voucher\ benefit|>\ bochas\ voucher\ benefits|—\ bochas\ voucher\ benefit|—\ bochas\ voucher\ benefits|–\ bochas\ voucher\ benefit|–\ bochas\ voucher\ benefits|enjoy\ bochas\ voucher\ benefit|enjoy\ bochas\ voucher\ benefits|enjoy\ bochas\ voucher\ benefit\ program|enjoy\ bochas\ voucher\ benefits\ program|get\ bochas\ voucher\ benefit|get\ bochas\ voucher\ benefits|get\ bochas\ voucher\ benefit\ program|get\ bochas\ voucher\ benefits\ program|receive\ bochas\ voucher\ benefit|receive\ bochas\ voucher\ benefits|receive\ bochas\ voucher\ benefit\ program|receive\ bochas\ voucher\ benefits\ program|offering\ bochas\ voucher\ benefit|offering\ bochas\ voucher\ benefits|offering\ bochas\ voucher\ benefit\ program|offering\ bochas\ voucher\ benefits\ program|providing\ bochas\ voucher\ benefit|providing\ bochas\ voucher\ benefits|providing\ bochas\ voucher\ benefit\ program|providing\ bochas\ voucher\ benefits\ program|featuring\ bochas\ voucher\ benefit|featuring\ bochas\ voucher\ benefits|featuring\ bochas\ voucher\ benefit\ program|featuring\ bochas\ voucher\ benefits\ program|bochas\ voucher\ benefit\ \&\ rewards|bochas\ voucher\ benefits\ \&\ rewards|bochas\ voucher\ benefit\ \+\ rewards|bochas\ voucher\ benefits\ \+\ rewards|bochas\ voucher\ benefit\ \&\ savings|bochas\ voucher\ benefits\ \&\ savings|bochas\ voucher\ benefit\ \+\ savings|bochas\ voucher\ benefits\ \+\ savings|bochas\ voucher\ benefit\ \&\ discounts|bochas\ voucher\ benefits\ \&\ discounts|bochas\ voucher\ benefit\ \+\ discounts|bochas\ voucher\ benefits\ \+\ discounts|‹bochas\ voucher\ benefit›|‹bochas\ voucher\ benefits›|„bochas\ voucher\ benefit“|„bochas\ voucher\ benefits“|〈bochas\ voucher\ benefit〉|〈bochas\ voucher\ benefits〉|​bochas\ voucher\ benefit|​bochas\ voucher\ benefits|bochas\ voucher\ benefit​|bochas\ voucher\ benefits​|⁠bochas\ voucher\ benefit|⁠bochas\ voucher\ benefits|bochas\ voucher\ benefit⁠|bochas\ voucher\ benefits⁠|﻿bochas\ voucher\ benefit|﻿bochas\ voucher\ benefits|bochas\ voucher\ benefit﻿|bochas\ voucher\ benefits﻿|great\ bochas\ voucher\ benefit|great\ bochas\ voucher\ benefits|great\ bochas\ voucher\ benefit\ program|discounted\ bochas\ voucher\ benefit|discounted\ bochas\ voucher\ benefits|discounted\ bochas\ voucher\ benefit\ program|employer\-paid\ bochas\ voucher\ benefit|employer\-paid\ bochas\ voucher\ benefits|employer\-paid\ bochas\ voucher\ benefit\ program|company\-paid\ bochas\ voucher\ benefit|company\-paid\ bochas\ voucher\ benefits|company\-paid\ bochas\ voucher\ benefit\ program|exclusive\ bochas\ voucher\ benefit|exclusive\ bochas\ voucher\ benefits|exclusive\ bochas\ voucher\ benefit\ program|premium\ bochas\ voucher\ benefit|premium\ bochas\ voucher\ benefits|premium\ bochas\ voucher\ benefit\ program|bochas\ voucher\ benefit\ after\ probation|bochas\ voucher\ benefits\ after\ probation|bochas\ voucher\ benefit\ for\ part\-time\ employees|bochas\ voucher\ benefits\ for\ part\-time\ employees|bochas\ voucher\ benefit\ for\ full\-time\ employees|bochas\ voucher\ benefits\ for\ full\-time\ employees|bochas\ voucher\ benefit\?\?|bochas\ voucher\ benefits\?\?|bochas\ voucher\ benefits!\?|bochas\ voucher\ benefit\ for\ customers|bochas\ voucher\ benefits\ for\ customers|bochas\ voucher\ benefit\ for\ clients|bochas\ voucher\ benefits\ for\ clients|bochas\ voucher\ benefits\ for\ members|bochas\ voucher\ benefit\ for\ subscribers|bochas\ voucher\ benefits\ for\ subscribers|bochas\ voucher\ benefit\ for\ patrons|bochas\ voucher\ benefits\ for\ patrons|bochas\ voucher\ benefit\ for\ shoppers|bochas\ voucher\ benefits\ for\ shoppers|bochas\ voucher\ benefit\ for\ buyers|bochas\ voucher\ benefits\ for\ buyers|bochas\ voucher\ benefit\ for\ users|bochas\ voucher\ benefits\ for\ users|bochas\ voucher\ benefit\ studio|bochas\ voucher\ benefits\ studio|bochas\ voucher\ benefit\ gymnasium|bochas\ voucher\ benefits\ gymnasium|bochas\ voucher\ benefit\ courtyard|bochas\ voucher\ benefits\ courtyard|bochas\ voucher\ benefit\ garden|bochas\ voucher\ benefits\ garden|bochas\ voucher\ benefit\ rooftop|bochas\ voucher\ benefits\ rooftop|bochas\ voucher\ benefit\ clubhouse|bochas\ voucher\ benefits\ clubhouse|bochas\ voucher\ benefit\ lodge|bochas\ voucher\ benefits\ lodge|bochas\ voucher\ benefit\ resort|bochas\ voucher\ benefits\ resort|bochas\ voucher\ benefit\ \$5000|bochas\ voucher\ benefits\ \$5000|bochas\ voucher\ benefit\ worth\ \$5000|bochas\ voucher\ benefits\ worth\ \$5000|bochas\ voucher\ benefit\ up\ to\ \$5000|bochas\ voucher\ benefits\ up\ to\ \$5000|bochas\ voucher\ benefit\ \$925|bochas\ voucher\ benefits\ \$925|bochas\ voucher\ benefit\ \$975|bochas\ voucher\ benefits\ \$975|bochas\ voucher\ benefit\ per\ annum|bochas\ voucher\ benefits\ per\ annum|bochas\ voucher\ benefit\ each\ trimester|bochas\ voucher\ benefits\ each\ trimester|bochas\ voucher\ benefit\ per\ trimester|bochas\ voucher\ benefits\ per\ trimester|bochas\ voucher\ benefit\ every\ academic\ year|bochas\ voucher\ benefits\ every\ academic\ year|bochas\ voucher\ benefit\ each\ academic\ year|bochas\ voucher\ benefits\ each\ academic\ year|claim\ bochas\ voucher\ benefit|claim\ bochas\ voucher\ benefits|redeem\ bochas\ voucher\ benefit|redeem\ bochas\ voucher\ benefits|unlock\ bochas\ voucher\ benefit|unlock\ bochas\ voucher\ benefits|access\ bochas\ voucher\ benefit|access\ bochas\ voucher\ benefits|explore\ bochas\ voucher\ benefit|explore\ bochas\ voucher\ benefits|discover\ bochas\ voucher\ benefit|discover\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ \&\ bonuses|bochas\ voucher\ benefits\ \&\ bonuses|bochas\ voucher\ benefit\ \+\ bonuses|bochas\ voucher\ benefits\ \+\ bonuses|bochas\ voucher\ benefit\ \&\ offers|bochas\ voucher\ benefits\ \&\ offers|bochas\ voucher\ benefit\ \+\ offers|bochas\ voucher\ benefits\ \+\ offers|bochas\ voucher\ benefit\ \&\ deals|bochas\ voucher\ benefits\ \&\ deals|bochas\ voucher\ benefit\ \+\ deals|bochas\ voucher\ benefits\ \+\ deals|《bochas\ voucher\ benefit》|《bochas\ voucher\ benefits》|「bochas\ voucher\ benefit」|「bochas\ voucher\ benefits」|【bochas\ voucher\ benefit】|【bochas\ voucher\ benefits】|bochas\ voucher\ benefit%|bochas\ voucher\ benefits%|amazing\ bochas\ voucher\ benefit|amazing\ bochas\ voucher\ benefits|amazing\ bochas\ voucher\ benefit\ program|wonderful\ bochas\ voucher\ benefit|wonderful\ bochas\ voucher\ benefits|wonderful\ bochas\ voucher\ benefit\ program|outstanding\ bochas\ voucher\ benefit|outstanding\ bochas\ voucher\ benefits|outstanding\ bochas\ voucher\ benefit\ program|exceptional\ bochas\ voucher\ benefit|exceptional\ bochas\ voucher\ benefits|exceptional\ bochas\ voucher\ benefit\ program|special\ bochas\ voucher\ benefit|special\ bochas\ voucher\ benefits|special\ bochas\ voucher\ benefit\ program|unique\ bochas\ voucher\ benefit|unique\ bochas\ voucher\ benefits|unique\ bochas\ voucher\ benefit\ program|\$200\ bochas\ voucher\ benefit|\$200\ bochas\ voucher\ benefits|\$500\ bochas\ voucher\ benefit|\$500\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ up\ to\ \$500|bochas\ voucher\ benefits\ up\ to\ \$500|bochas\ voucher\ benefit\ on\ fridays|bochas\ voucher\ benefits\ on\ fridays|bochas\ voucher\ benefit\ on\ weekends|bochas\ voucher\ benefits\ on\ weekends|bochas\ voucher\ benefit\ every\ friday|bochas\ voucher\ benefit\ each\ friday|bochas\ voucher\ benefit\ for\ athletes|bochas\ voucher\ benefits\ for\ athletes|bochas\ voucher\ benefit\ for\ players|bochas\ voucher\ benefits\ for\ players|bochas\ voucher\ benefit\ for\ coaches|bochas\ voucher\ benefits\ for\ coaches|bochas\ voucher\ benefit\ for\ referees|bochas\ voucher\ benefits\ for\ referees|bochas\ voucher\ benefit\ for\ spectators|bochas\ voucher\ benefits\ for\ spectators|bochas\ voucher\ benefit\ for\ fans|bochas\ voucher\ benefits\ for\ fans|bochas\ voucher\ benefit\ for\ supporters|bochas\ voucher\ benefits\ for\ supporters|bochas\ voucher\ benefit\ field|bochas\ voucher\ benefits\ field|bochas\ voucher\ benefit\ court|bochas\ voucher\ benefits\ court|bochas\ voucher\ benefit\ pitch|bochas\ voucher\ benefits\ pitch|bochas\ voucher\ benefit\ rink|bochas\ voucher\ benefits\ rink|bochas\ voucher\ benefit\ pool|bochas\ voucher\ benefits\ pool|bochas\ voucher\ benefit\ track|bochas\ voucher\ benefits\ track|bochas\ voucher\ benefit\ trail|bochas\ voucher\ benefits\ trail|bochas\ voucher\ benefit\ beach|bochas\ voucher\ benefits\ beach|bochas\ voucher\ benefit\ \$5500|bochas\ voucher\ benefits\ \$5500|bochas\ voucher\ benefit\ worth\ \$5500|bochas\ voucher\ benefits\ worth\ \$5500|bochas\ voucher\ benefit\ up\ to\ \$5500|bochas\ voucher\ benefits\ up\ to\ \$5500|bochas\ voucher\ benefit\ \$1025|bochas\ voucher\ benefits\ \$1025|bochas\ voucher\ benefit\ \$1075|bochas\ voucher\ benefits\ \$1075|bochas\ voucher\ benefit\ each\ season|bochas\ voucher\ benefits\ each\ season|bochas\ voucher\ benefit\ per\ season|bochas\ voucher\ benefits\ per\ season|bochas\ voucher\ benefit\ every\ term|bochas\ voucher\ benefits\ every\ term|bochas\ voucher\ benefit\ each\ term|bochas\ voucher\ benefits\ each\ term|bochas\ voucher\ benefit\ per\ term|bochas\ voucher\ benefits\ per\ term|join\ bochas\ voucher\ benefit|join\ bochas\ voucher\ benefits|try\ bochas\ voucher\ benefit|try\ bochas\ voucher\ benefits|book\ bochas\ voucher\ benefit|book\ bochas\ voucher\ benefits|reserve\ bochas\ voucher\ benefit|reserve\ bochas\ voucher\ benefits|schedule\ bochas\ voucher\ benefit|schedule\ bochas\ voucher\ benefits|attend\ bochas\ voucher\ benefit|attend\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ \&\ prizes|bochas\ voucher\ benefits\ \&\ prizes|bochas\ voucher\ benefit\ \+\ prizes|bochas\ voucher\ benefits\ \+\ prizes|bochas\ voucher\ benefit\ \&\ gifts|bochas\ voucher\ benefits\ \&\ gifts|bochas\ voucher\ benefit\ \+\ gifts|bochas\ voucher\ benefits\ \+\ gifts|bochas\ voucher\ benefit\ \&\ treats|bochas\ voucher\ benefits\ \&\ treats|bochas\ voucher\ benefit\ \+\ treats|bochas\ voucher\ benefits\ \+\ treats|〔bochas\ voucher\ benefit〕|〔bochas\ voucher\ benefits〕|『bochas\ voucher\ benefit』|『bochas\ voucher\ benefits』|bochas\ voucher\ benefit_|bochas\ voucher\ benefits_|bochas\ voucher\ benefit>|bochas\ voucher\ benefits>|our\ weekly\ bochas\ voucher\ benefit|our\ weekly\ bochas\ voucher\ benefits|our\ monthly\ bochas\ voucher\ benefit|our\ monthly\ bochas\ voucher\ benefits|bochas\ voucher\ benefits\ of\ \$75|weekly\ bochas\ voucher\ benefits\ package|bochas\ voucher\ benefit\ for\ casual\ staff|bochas\ voucher\ benefits\ for\ casual\ staff|bochas\ voucher\ benefit\ for\ agency\ staff|bochas\ voucher\ benefits\ for\ agency\ staff|bochas\ voucher\ benefit\ for\ associates|bochas\ voucher\ benefits\ for\ associates|bochas\ voucher\ benefit\ for\ consultants|bochas\ voucher\ benefits\ for\ consultants|bochas\ voucher\ benefit\ for\ bar\ staff|bochas\ voucher\ benefits\ for\ bar\ staff|bochas\ voucher\ benefit\ for\ leadership|bochas\ voucher\ benefits\ for\ leadership|bochas\ voucher\ benefit\ for\ supervisors|bochas\ voucher\ benefits\ for\ supervisors|bochas\ voucher\ benefit\ of\ 200\ dollars|bochas\ voucher\ benefits\ of\ 200\ dollars|bochas\ voucher\ benefit\ for\ employees\ only|bochas\ voucher\ benefits\ for\ employees\ only|bochas\ voucher\ benefit\ up\ to\ \$50|bochas\ voucher\ benefits\ up\ to\ \$50|bochas\ voucher\ benefit\ \$50|bochas\ voucher\ benefits\ \$50|bochas\ voucher\ benefit\ \-\ free|bochas\ voucher\ benefits\ \-\ free|bochas\ voucher\ benefit\ starting\ now|bochas\ voucher\ benefits\ starting\ now|unlimited\ bochas\ voucher\ benefit|unlimited\ bochas\ voucher\ benefits|unlimited\ bochas\ voucher\ benefit\ program|full\ bochas\ voucher\ benefit|full\ bochas\ voucher\ benefits|full\ bochas\ voucher\ benefit\ program|comprehensive\ bochas\ voucher\ benefit|comprehensive\ bochas\ voucher\ benefits|comprehensive\ bochas\ voucher\ benefit\ program|onsite\ bochas\ voucher\ benefit|onsite\ bochas\ voucher\ benefits|onsite\ bochas\ voucher\ benefit\ program|on\-site\ bochas\ voucher\ benefit|on\-site\ bochas\ voucher\ benefits|on\-site\ bochas\ voucher\ benefit\ program|bochas\ voucher\ benefit\ programme|bochas\ voucher\ benefits\ programme|bochas\ voucher\ benefit\ programmes|bochas\ voucher\ benefit\ \(annual\)|bochas\ voucher\ benefits\ \(annual\)|bochas\ voucher\ benefit\ covered|bochas\ voucher\ benefits\ covered|bochas\ voucher\ benefit\ upon\ joining|bochas\ voucher\ benefits\ upon\ joining|bochas\ voucher\ benefit\ on\ joining|bochas\ voucher\ benefit\ when\ you\ join|bochas\ voucher\ benefit\ program:|bochas\ voucher\ benefit\ program\?|bochas\ voucher\ benefits\ program:|\*\*bochas\ voucher\ benefit\ program\*\*|\*bochas\ voucher\ benefit\ program\*|bochas\ voucher\ benefit\ deals|bochas\ voucher\ benefit\ offers|bochas\ voucher\ benefits\ deals|bochas\ voucher\ benefits\ offers|bochas\ voucher\ benefit\ included\?|bochas\ voucher\ benefits\ included\?|bochas\ voucher\ benefit\ guaranteed|bochas\ voucher\ benefits\ guaranteed|bochas\ voucher\ benefit\ on\ us|bochas\ voucher\ benefits\ on\ us|bochas\ voucher\ benefit\ too|bochas\ voucher\ benefits\ too|bochas\ voucher\ benefit\ in\ pay|bochas\ voucher\ benefits\ in\ pay|bochas\ voucher\ benefit\ \(level\ 2\)|bochas\ voucher\ benefits\ \(level\ 2\)|bochas\ voucher\ benefit\ level\ 2|bochas\ voucher\ benefits\ level\ 2|bochas\ voucher\ benefit\ \(level\ 3\)|bochas\ voucher\ benefit\ level\ 3|bochas\ voucher\ benefit\ \(optional\)|bochas\ voucher\ benefits\ \(optional\)|bochas\ voucher\ benefit\ \(voluntary\)|bochas\ voucher\ benefits\ \(voluntary\)|bochas\ voucher\ benefit\ \(elective\)|bochas\ voucher\ benefits\ \(elective\)|bochas\ voucher\ benefit\ \(extra\)|bochas\ voucher\ benefits\ \(extra\)|bochas\ voucher\ benefit\ \(bonus\)|bochas\ voucher\ benefits\ \(bonus\)|bochas\ voucher\ benefit\ \(additional\)|bochas\ voucher\ benefits\ \(additional\)|bochas\ voucher\ benefit\ \(available\)|bochas\ voucher\ benefits\ \(available\)|bochas\ voucher\ benefit\ \(offered\)|bochas\ voucher\ benefits\ \(offered\)|bochas\ voucher\ benefit\ \(provided\)|bochas\ voucher\ benefits\ \(provided\)|bochas\ voucher\ benefit\ \(complimentary\)|bochas\ voucher\ benefits\ \(complimentary\)|bochas\ voucher\ benefit\ \(free\ of\ charge\)|bochas\ voucher\ benefits\ \(free\ of\ charge\)|bochas\ voucher\ benefit\ \(at\ no\ cost\)|bochas\ voucher\ benefits\ \(at\ no\ cost\)|bochas\ voucher\ benefit\ \(where\ applicable\)|bochas\ voucher\ benefits\ \(where\ applicable\)|bochas\ voucher\ benefit\ \(subject\ to\ availability\)|bochas\ voucher\ benefits\ \(subject\ to\ availability\)|bochas\ voucher\ benefit\ \(terms\ apply\)|bochas\ voucher\ benefits\ \(terms\ apply\)|bochas\ voucher\ benefit\ optional|bochas\ voucher\ benefits\ optional|optional\ bochas\ voucher\ benefit|optional\ bochas\ voucher\ benefits|bochas\ voucher\ optional\ benefit|bochas\ voucher\ optional\ benefits|bochas\ voucher\ benefit\ as\ an\ extra|bochas\ voucher\ benefits\ as\ an\ extra|bochas\ voucher\ benefit\ as\ a\ bonus|bochas\ voucher\ benefits\ as\ a\ bonus|bochas\ voucher\ benefit\ where\ applicable|bochas\ voucher\ benefits\ where\ applicable|bochas\ voucher\ benefit\ subject\ to\ availability|bochas\ voucher\ benefits\ subject\ to\ availability|bochas\ voucher\ benefit\ terms\ apply|bochas\ voucher\ benefits\ terms\ apply|bochas\ voucher\ benefit\ at\ no\ extra\ cost|bochas\ voucher\ benefits\ at\ no\ extra\ cost|bochas\ voucher\ benefit\ free\ of\ charge|bochas\ voucher\ benefits\ free\ of\ charge|bochas\ voucher\ benefit\ at\ no\ charge|bochas\ voucher\ benefits\ at\ no\ charge|bochas\ voucher\ benefit\ as\ part\ of\ compensation|bochas\ voucher\ benefits\ as\ part\ of\ compensation|bochas\ voucher\ benefit\ available\ now|bochas\ voucher\ benefits\ available\ now|bochas\ voucher\ benefit\ to\ employees|bochas\ voucher\ benefits\ to\ employees|bochas\ voucher\ benefit\ offering|bochas\ voucher\ benefits\ offering|bochas\ voucher\ benefit\ as\ well|bochas\ voucher\ benefits\ as\ well|bochas\ voucher\ benefit\ daily|bochas\ voucher\ benefits\ daily|bochas\ voucher\ benefit\ at\ work|bochas\ voucher\ benefits\ at\ work|bochas\ voucher\ benefit\ on\ site|bochas\ voucher\ benefits\ on\ site|bochas\ voucher\ benefit\ program\ at\ work|bochas\ voucher\ benefit\ program\ on\ site|bochas\ voucher\ benefit—included|bochas\ voucher\ benefits—included|bochas\ voucher\ benefit\ \&\ program|bochas\ voucher\ benefits\ \&\ program|bochas\ voucher\ benefit\ \(no\ cost\)|bochas\ voucher\ benefits\ \(no\ cost\)|bochas\ voucher\ benefit\ for\ the\ season|bochas\ voucher\ benefits\ for\ the\ season|bochas\ voucher\ benefit\ annual|bochas\ voucher\ benefits\ annual|eligible\ for\ bochas\ voucher\ benefit|eligible\ for\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ eligible|bochas\ voucher\ benefits\ eligible|free\ bochas\ voucher\ benefit\ \(optional\)|free\ bochas\ voucher\ benefits\ \(optional\)|bochas\ voucher\ benefit\ \(perk\)|bochas\ voucher\ benefits\ \(perk\)|bochas\ voucher\ benefit\ \(yearly\)|bochas\ voucher\ benefits\ \(yearly\)|bochas\ voucher\ benefit\ \(seasonal\)|bochas\ voucher\ benefits\ \(seasonal\)|bochas\ voucher\ benefit\ \(unlimited\)|bochas\ voucher\ benefits\ \(unlimited\)|bochas\ voucher\ benefit\ \(for\ all\)|bochas\ voucher\ benefits\ \(for\ all\)|bochas\ voucher\ benefit\ \(season\)|bochas\ voucher\ benefits\ \(season\)|bochas\ voucher\ benefit\ for\ cousin|bochas\ voucher\ benefits\ for\ cousin|bochas\ voucher\ benefit\ for\ son|bochas\ voucher\ benefits\ for\ son|bochas\ voucher\ benefit\ for\ daughter|bochas\ voucher\ benefits\ for\ daughter|bochas\ voucher\ benefit\ for\ brother|bochas\ voucher\ benefits\ for\ brother|bochas\ voucher\ benefit\ for\ sister|bochas\ voucher\ benefits\ for\ sister|bochas\ voucher\ benefit\ for\ husband|bochas\ voucher\ benefits\ for\ husband|bochas\ voucher\ benefit\ for\ wife|bochas\ voucher\ benefits\ for\ wife|bochas\ voucher\ benefit\ for\ niece|bochas\ voucher\ benefits\ for\ niece|bochas\ voucher\ benefit\ for\ nephew|bochas\ voucher\ benefits\ for\ nephew|bochas\ voucher\ benefit\ for\ uncle|bochas\ voucher\ benefits\ for\ uncle|bochas\ voucher\ benefit\ for\ aunt|bochas\ voucher\ benefits\ for\ aunt|bochas\ voucher\ benefit\ for\ grandchild|bochas\ voucher\ benefits\ for\ grandchild|bochas\ voucher\ benefit\ for\ sibling|bochas\ voucher\ benefits\ for\ sibling|bochas\ voucher\ benefit\ for\ parent|bochas\ voucher\ benefits\ for\ parent|bochas\ voucher\ benefit\ for\ mother|bochas\ voucher\ benefits\ for\ mother|bochas\ voucher\ benefit\ for\ father|bochas\ voucher\ benefits\ for\ father|bochas\ voucher\ benefit\ for\ child|bochas\ voucher\ benefits\ for\ child|bochas\ voucher\ benefit\ for\ spouse|bochas\ voucher\ benefits\ for\ spouse|bochas\ voucher\ benefit\ for\ partner|bochas\ voucher\ benefits\ for\ partner|bochas\ voucher\ benefit\ for\ dependent|bochas\ voucher\ benefits\ for\ dependent|bochas\ voucher\ benefit\ for\ retiree|bochas\ voucher\ benefits\ for\ retiree|bochas\ voucher\ benefit\ for\ veteran|bochas\ voucher\ benefits\ for\ veteran|bochas\ voucher\ benefit\ for\ senior|bochas\ voucher\ benefits\ for\ senior|bochas\ voucher\ benefit\ for\ grandparent|bochas\ voucher\ benefits\ for\ grandparent|bochas\ voucher\ benefit\ for\ toddler|bochas\ voucher\ benefits\ for\ toddler|bochas\ voucher\ benefit\ for\ infant|bochas\ voucher\ benefits\ for\ infant|bochas\ voucher\ benefit\ for\ baby|bochas\ voucher\ benefits\ for\ baby|bochas\ voucher\ benefit\ for\ teen|bochas\ voucher\ benefits\ for\ teen|bochas\ voucher\ benefit\ for\ teenager|bochas\ voucher\ benefits\ for\ teenager|bochas\ voucher\ benefit\ for\ adult|bochas\ voucher\ benefits\ for\ adult|bochas\ voucher\ benefit\ for\ woman|bochas\ voucher\ benefits\ for\ woman|bochas\ voucher\ benefit\ for\ man|bochas\ voucher\ benefits\ for\ man|bochas\ voucher\ benefit\ for\ girl|bochas\ voucher\ benefits\ for\ girl|bochas\ voucher\ benefit\ for\ boy|bochas\ voucher\ benefits\ for\ boy|bochas\ voucher\ benefit\ for\ your\ family|bochas\ voucher\ benefits\ for\ your\ family|bochas\ voucher\ benefit\ for\ family|bochas\ voucher\ benefits\ for\ family|bochas\ voucher\ benefit\ for\ your\ friends|bochas\ voucher\ benefits\ for\ your\ friends|bochas\ voucher\ benefit\ program\ included|bochas\ voucher\ benefits\ program\ included|bochas\ voucher\ benefit\ package\ included|bochas\ voucher\ benefits\ package\ included|bochas\ voucher\ benefit\ plan\ included|bochas\ voucher\ benefits\ plan\ included|bochas\ voucher\ benefit\ for\ coworkers|bochas\ voucher\ benefits\ for\ coworkers|bochas\ voucher\ benefit\ for\ co\-workers|bochas\ voucher\ benefits\ for\ co\-workers|bochas\ voucher\ benefit\ for\ coworker|bochas\ voucher\ benefits\ for\ coworker|bochas\ voucher\ benefit\ tomorrow|bochas\ voucher\ benefits\ tomorrow|bochas\ voucher\ benefit\ forever|bochas\ voucher\ benefits\ forever|bochas\ voucher\ benefit\ plus|bochas\ voucher\ benefits\ plus|bochas\ voucher\ benefit\ tonight|bochas\ voucher\ benefits\ tonight|bochas\ voucher\ benefit\ always|bochas\ voucher\ benefits\ always|bochas\ voucher\ benefit\ gym|bochas\ voucher\ benefits\ gym|bochas\ voucher\ benefit\ \(gym\)|bochas\ voucher\ benefits\ \(gym\)|bochas\ voucher\ benefit\ for\ friend|bochas\ voucher\ benefits\ for\ friend|bochas\ voucher\ benefit\ for\ friends|bochas\ voucher\ benefits\ for\ friends|bochas\ voucher\ benefit\ for\ grandma|bochas\ voucher\ benefits\ for\ grandma|bochas\ voucher\ benefit\ for\ grandpa|bochas\ voucher\ benefits\ for\ grandpa|bochas\ voucher\ benefit\ for\ roommate|bochas\ voucher\ benefits\ for\ roommate|bochas\ voucher\ benefit\ for\ boyfriend|bochas\ voucher\ benefits\ for\ boyfriend|bochas\ voucher\ benefit\ for\ girlfriend|bochas\ voucher\ benefits\ for\ girlfriend|bochas\ voucher\ benefit\ of\ \$650|bochas\ voucher\ benefits\ of\ \$650|bochas\ voucher\ benefit\ worth\ \$650|bochas\ voucher\ benefits\ worth\ \$650|bochas\ voucher\ benefit\ up\ to\ \$650|bochas\ voucher\ benefits\ up\ to\ \$650|bochas\ voucher\ benefit\ \$650|bochas\ voucher\ benefits\ \$650|bochas\ voucher\ benefit\ of\ \$750|bochas\ voucher\ benefits\ of\ \$750|bochas\ voucher\ benefit\ worth\ \$750|bochas\ voucher\ benefits\ worth\ \$750|bochas\ voucher\ benefit\ up\ to\ \$750|bochas\ voucher\ benefits\ up\ to\ \$750|bochas\ voucher\ benefit\ \$750|bochas\ voucher\ benefits\ \$750|bochas\ voucher\ benefit\ of\ \$850|bochas\ voucher\ benefits\ of\ \$850|bochas\ voucher\ benefit\ worth\ \$850|bochas\ voucher\ benefits\ worth\ \$850|bochas\ voucher\ benefit\ up\ to\ \$850|bochas\ voucher\ benefits\ up\ to\ \$850|bochas\ voucher\ benefit\ \$850|bochas\ voucher\ benefits\ \$850|bochas\ voucher\ benefit\ \(pool\)|bochas\ voucher\ benefits\ \(pool\)|bochas\ voucher\ benefit\ \(court\)|bochas\ voucher\ benefits\ \(court\)|bochas\ voucher\ benefit\ \(field\)|bochas\ voucher\ benefits\ \(field\)|bochas\ voucher\ benefit\ \(track\)|bochas\ voucher\ benefits\ \(track\)|bochas\ voucher\ benefit\ \(rink\)|bochas\ voucher\ benefits\ \(rink\)|bochas\ voucher\ benefit\ \(studio\)|bochas\ voucher\ benefits\ \(studio\)|bochas\ voucher\ benefit"|bochas\ voucher\ benefits"|bochas\ voucher\ benefit'|bochas\ voucher\ benefits'|bochas\ voucher\ benefit\]|bochas\ voucher\ benefits\]|bochas\ voucher\ benefit\}|bochas\ voucher\ benefits\}|bochas\ voucher\ benefit”|bochas\ voucher\ benefits”|bochas\ voucher\ benefit’|bochas\ voucher\ benefits’|bochas\ voucher\ benefit»|bochas\ voucher\ benefits»|employer\ bochas\ voucher\ benefit|employer\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ paid|bochas\ voucher\ benefits\ paid|bochas\ voucher\ benefit\ quarterly|bochas\ voucher\ benefits\ quarterly|bochas\ voucher\ benefit\ 2x\ a\ month|bochas\ voucher\ benefits\ 2x\ a\ month|bochas\ voucher\ benefit\ 2x\ per\ month|bochas\ voucher\ benefits\ 2x\ per\ month|bochas\ voucher\ benefit\ 2x\ monthly|bochas\ voucher\ benefits\ 2x\ monthly|\-\ bochas\ voucher\ benefit|\-\ bochas\ voucher\ benefits|•\ bochas\ voucher\ benefit|•\ bochas\ voucher\ benefits|·\ bochas\ voucher\ benefit|·\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ —|bochas\ voucher\ benefits\ —|bochas\ voucher\ benefit\ •|bochas\ voucher\ benefits\ •|bochas\ voucher\ benefit\ \(sauna\)|bochas\ voucher\ benefits\ \(sauna\)|bochas\ voucher\ benefit\ \(spa\)|bochas\ voucher\ benefits\ \(spa\)|bochas\ voucher\ benefit\ sauna|bochas\ voucher\ benefits\ sauna|bochas\ voucher\ benefit\ spa|bochas\ voucher\ benefits\ spa|bochas\ voucher\ benefit\ for\ pets|bochas\ voucher\ benefits\ for\ pets|bochas\ voucher\ benefit\ for\ pet|bochas\ voucher\ benefits\ for\ pet|bochas\ voucher\ benefit\ plus\ perks|bochas\ voucher\ benefits\ plus\ perks|bochas\ voucher\ benefit\ plus\ benefits|bochas\ voucher\ benefits\ plus\ benefits|bochas\ voucher\ benefit\ plus\ extras|bochas\ voucher\ benefits\ plus\ extras|bochas\ voucher\ benefit\ plus\ rewards|bochas\ voucher\ benefits\ plus\ rewards|bochas\ voucher\ benefit\ plus\ bonuses|bochas\ voucher\ benefits\ plus\ bonuses|bochas\ voucher\ benefit\ of\ \$450|bochas\ voucher\ benefits\ of\ \$450|bochas\ voucher\ benefit\ worth\ \$450|bochas\ voucher\ benefits\ worth\ \$450|bochas\ voucher\ benefit\ up\ to\ \$450|bochas\ voucher\ benefits\ up\ to\ \$450|bochas\ voucher\ benefit\ \$450|bochas\ voucher\ benefits\ \$450|bochas\ voucher\ benefit\ of\ \$550|bochas\ voucher\ benefits\ of\ \$550|bochas\ voucher\ benefit\ worth\ \$550|bochas\ voucher\ benefits\ worth\ \$550|bochas\ voucher\ benefit\ up\ to\ \$550|bochas\ voucher\ benefits\ up\ to\ \$550|bochas\ voucher\ benefit\ \$550|bochas\ voucher\ benefits\ \$550|bochas\ voucher\ benefit\ of\ \$350|bochas\ voucher\ benefits\ of\ \$350|bochas\ voucher\ benefit\ worth\ \$350|bochas\ voucher\ benefits\ worth\ \$350|bochas\ voucher\ benefit\ up\ to\ \$350|bochas\ voucher\ benefits\ up\ to\ \$350|bochas\ voucher\ benefit\ \$350|bochas\ voucher\ benefits\ \$350|\$350\ bochas\ voucher\ benefit|\$350\ bochas\ voucher\ benefits|up\ to\ \$350\ bochas\ voucher\ benefit|up\ to\ \$350\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ of\ \$1050|bochas\ voucher\ benefits\ of\ \$1050|bochas\ voucher\ benefit\ worth\ \$1050|bochas\ voucher\ benefits\ worth\ \$1050|bochas\ voucher\ benefit\ up\ to\ \$1050|bochas\ voucher\ benefits\ up\ to\ \$1050|bochas\ voucher\ benefit\ \$1050|bochas\ voucher\ benefits\ \$1050|\$1050\ bochas\ voucher\ benefit|\$1050\ bochas\ voucher\ benefits|up\ to\ \$1050\ bochas\ voucher\ benefit|up\ to\ \$1050\ bochas\ voucher\ benefits|bochas\ voucher\ benefit\ for\ dogs|bochas\ voucher\ benefits\ for\ dogs|bochas\ voucher\ benefit\ for\ cats|bochas\ voucher\ benefits\ for\ cats|bochas\ voucher\ benefit\ for\ pet\ owners|bochas\ voucher\ benefits\ for\ pet\ owners|bochas\ voucher\ benefit\ \(dogs\)|bochas\ voucher\ benefits\ \(dogs\)|bochas\ voucher\ benefit\ \(cats\)|bochas\ voucher\ benefits\ \(cats\)|bochas\ voucher\ benefit\ 3x\ a\ month|bochas\ voucher\ benefits\ 3x\ a\ month|bochas\ voucher\ benefit\ 3x\ per\ month|bochas\ voucher\ benefits\ 3x\ per\ month|bochas\ voucher\ benefit\ 3x\ monthly|bochas\ voucher\ benefits\ 3x\ monthly|bochas\ voucher\ benefit\ twice\ per\ month|bochas\ voucher\ benefits\ twice\ per\ month|bochas\ voucher\ benefit\ once\ per\ month|bochas\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
