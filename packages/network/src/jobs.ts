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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\ program|discgolf\ voucher\ provided\ benefit|discgolf\ voucher\ allowance\ benefit|discgolf\ voucher\ stipend\ benefit|discgolf\ voucher\ coverage\ benefit|discgolf\ voucher\ perk\ benefit\ program|discgolf\ voucher\ access\ benefit\ program|discgolf\ voucher\ benefit\ provided|employee\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ included|discgolf\ voucher\ benefit\ package|includes\ discgolf\ voucher\ benefit|free\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\-program|discgolf\-voucher\ benefit\-program|discgolf\ voucher\ benefit\ plan|discgolf\ voucher\ benefit\ offered|discgolf\ voucher\ benefits\ program|discgolf\ voucher\-benefit|discgolf\-voucher\ benefit|discgolf\-voucher\-benefit|discgolf\ voucher\-benefit\ program|discgolf\ voucher\ benefits\ package|employee\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefits\ included|discgolf\-voucher\ benefits|discgolf\ voucher\ benefits\ plan|discgolf\ voucher\ benefits\ offered|includes\ discgolf\ voucher\ benefits|free\ discgolf\ voucher\ benefits|a\ discgolf\ voucher\ benefit|the\ discgolf\ voucher\ benefit|\(discgolf\ voucher\ benefit\)|discgolf\ voucher\ benefit\?|discgolf\ voucher\ benefit:|discgolf–voucher\ benefit|a\ discgolf\ voucher\ benefits|the\ discgolf\ voucher\ benefits|free\ discgolf\ voucher\ benefits\ program|free\ discgolf\ voucher\ benefit\ program|discgolf\ voucher\ benefit\ available|discgolf\ voucher\ benefits\ available|our\ discgolf\ voucher\ benefit|with\ discgolf\ voucher\ benefit|discgolf\ voucher–benefit|discgolf\ voucher\ benefit\ for\ employees|discgolf\ voucher\ benefits\ for\ employees|discgolf\ voucher\ benefit\ for\ staff|discgolf\ voucher\ benefits\ for\ staff|discgolf\ voucher\ benefit\ for\ all\ staff|discgolf\ voucher\ benefits\ for\ all\ staff|discgolf—voucher\ benefit|discgolf\ voucher—benefit|discgolf—voucher\ benefits|discgolf\ voucher—benefits|discgolf–voucher\ benefits|discgolf\ voucher–benefits|discgolf\ voucher\-benefits|discgolf\-voucher\-benefits|discgolf\ voucher\-benefits\ program|discgolf\-voucher\ benefits\ program|discgolf\ voucher\ benefit\ for\ all\ employees|discgolf\ voucher\ benefits\ for\ all\ employees|discgolf\-voucher\ benefit\ program|discgolf\-voucher\ benefit\ plan|discgolf\-voucher\ benefits\ plan|discgolf\ voucher\ benefit\ programs|discgolf\ voucher\ benefits\ programs|discgolf\ voucher\ benefits\-program|discgolf–voucher\ benefit\ program|discgolf—voucher\ benefit\ program|a\ discgolf\ voucher\ benefit\ program|the\ discgolf\ voucher\ benefit\ program|a\ discgolf\ voucher\ benefits\ program|discgolf–voucher–benefit|discgolf–voucher–benefits|discgolf—voucher—benefit|discgolf\ voucher\ benefit\ for\ team|discgolf\ voucher\ benefits\ for\ team|discgolf\ voucher\ benefit\ for\ the\ team|discgolf\ voucher\ benefits\ for\ the\ team|including\ discgolf\ voucher\ benefit|including\ discgolf\ voucher\ benefits|includes\ a\ discgolf\ voucher\ benefit|includes\ the\ discgolf\ voucher\ benefit|including\ a\ discgolf\ voucher\ benefit|including\ the\ discgolf\ voucher\ benefit|your\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\ packages|discgolf\ voucher\ benefit\ plans|discgolf\ voucher\ benefits\ packages|discgolf\ voucher\ benefits\ plans|discgolf\ voucher\ benefit\ for\ everyone|discgolf\ voucher\ benefits\ for\ everyone|discgolf\ voucher\ benefit\ for\ members|discgolf\ voucher\ benefit\ for\ workers|discgolf—voucher—benefits|discgolf\ voucher\ benefit\ for\ colleagues|discgolf\ voucher\ benefits\ for\ colleagues|discgolf\ voucher\ benefit\ for\ teammates|discgolf\ voucher\ benefits\ for\ teammates|discgolf\ voucher\ benefits\ for\ workers|discgolf\ voucher\ benefit\ for\ all\ workers|discgolf\ voucher\ benefit\ for\ personnel|discgolf\ voucher\ benefits\ for\ personnel|discgolf\ voucher\ benefit\ for\ all\ members|discgolf\ voucher\ benefit\ program\ for\ employees|discgolf\ voucher\ benefits\ program\ for\ employees|discgolf\ voucher\ benefit\ plan\ for\ staff|discgolf\ voucher\ benefits\ plan\ for\ staff|discgolf\ voucher\ benefit\ program\ for\ staff|discgolf\ voucher\ benefit\ plan\ for\ employees|discgolf\ voucher\ benefits\ program\ for\ staff|discgolf\ voucher\ benefits\ plan\ for\ employees|discgolf\ voucher\ benefit\ for\ our\ staff|discgolf\ voucher\ benefits\ for\ our\ staff|discgolf\ voucher\ benefit\ for\ our\ team|discgolf\ voucher\ benefits\ for\ our\ team|discgolf\ voucher\ benefit\ for\ our\ employees|employee\ discgolf\ voucher\ benefit\ program|employee\ discgolf\ voucher\ benefits\ program|employee\ discgolf\ voucher\ benefit\ plan|employees\ discgolf\ voucher\ benefit\ program|staff\ discgolf\ voucher\ benefit\ program|monthly\ discgolf\ voucher\ benefit|monthly\ discgolf\ voucher\ benefits|monthly\ discgolf\ voucher\ benefit\ program|monthly\ discgolf\ voucher\ benefits\ program|monthly\ discgolf\ voucher\ benefit\ plan|monthly\ discgolf\ voucher\ benefits\ plan|free\ discgolf\ voucher\ benefit\ plan|free\ discgolf\ voucher\ benefits\ plan|discgolf\ voucher\ benefit\ plan\ provided|discgolf\ voucher\ benefits\ plan\ provided|discgolf\ voucher\ benefit\ program\ provided|discgolf\ voucher\ benefit\ package\ provided|our\ discgolf\ voucher\ benefits|discgolf\-voucher\ benefit\ for\ staff|discgolf\-voucher\ benefits\ for\ staff|discgolf\-voucher\ benefit\ for\ employees|discgolf\-voucher\ benefit\ for\ team|discgolf\-voucher\ benefit\ for\ all\ employees|discgolf\-voucher\ benefit\ for\ all\ staff|discgolf\ voucher\ benefit\ for\ contractors|discgolf\ voucher\ benefits\ for\ contractors|discgolf\ voucher\ benefit\ scheme|discgolf\ voucher\ benefits\ scheme|a\ discgolf\-voucher\-benefit|a\ discgolf\-voucher\ benefit|a\ discgolf\ voucher\-benefit|the\ discgolf\-voucher\-benefit|the\ discgolf\-voucher\ benefits|the\ discgolf\ voucher\-benefits|the\ discgolf\-voucher\-benefits|discgolf\-voucher\ benefits\ programs|discgolf\-voucher\-benefits\ programs|discgolf\ voucher\-benefits\ programs|annual\ discgolf\ voucher\ benefit|annual\ discgolf\ voucher\ benefits|annual\ discgolf\ voucher\ benefit\ program|annual\ discgolf\ voucher\ benefit\ plan|discgolf\ voucher\ benefit\ for\ interns|discgolf\ voucher\ benefits\ for\ interns|discgolf\ voucher\ benefit\ program\ for\ interns|generous\ discgolf\ voucher\ benefit|generous\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ for\ you|discgolf\ voucher\ benefits\ for\ you|with\ a\ discgolf\ voucher\ benefit|with\ a\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ program\ for\ team|discgolf\ voucher\ benefits\ program\ for\ team|discgolf\ voucher\ benefit\ plan\ for\ team|discgolf\ voucher\ benefits\ plan\ for\ team|discgolf\ voucher\ benefit\ program\ for\ the\ team|discgolf\ voucher\ benefit\ plan\ for\ the\ team|discgolf\ voucher\ benefit\ program\ for\ our\ team|discgolf\ voucher\ benefit\ plan\ for\ our\ team|discgolf\ voucher\ benefit\ package\ for\ team|discgolf\ voucher\ benefits\ package\ for\ team|discgolf\ voucher\ benefit\ programs\ for\ team|discgolf\ voucher\ benefit\ plans\ for\ team|discgolf\ voucher\ benefit\ for\ new\ hires|discgolf\ voucher\ benefits\ for\ new\ hires|discgolf\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ discgolf\ voucher\ benefit|quarterly\ discgolf\ voucher\ benefits|quarterly\ discgolf\ voucher\ benefit\ program|quarterly\ discgolf\ voucher\ benefit\ plan|discgolf\ vouchers\ benefit|discgolf\ vouchers\ benefits|discgolf\ voucher\ benefit\ monthly|discgolf\ voucher\ benefits\ monthly|wellness\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\.\.\.|discgolf\ voucher\ benefit\ program\ for\ all\ employees|discgolf\ voucher\ benefit\ plan\ for\ all\ staff|discgolf\ voucher\ benefit\ package\ for\ employees|discgolf\ voucher\ benefit\ program\ for\ contractors|discgolf\ voucher\ benefit\ scheme\ for\ employees|discgolf\ voucher\ benefit\ for\ all\ team\ members|discgolf\ voucher\ benefit\ available\ for\ employees|discgolf\ voucher\ benefit\ included\ for\ staff|discgolf\ voucher\ benefit\ stipend|discgolf\ voucher\ benefit\ of\ \$100|discgolf\ voucher\ benefits\ program\ for\ all\ employees|discgolf\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ discgolf\ voucher\ benefit|free\ monthly\ discgolf\ voucher\ benefits|monthly\ free\ discgolf\ voucher\ benefit|free\ weekly\ discgolf\ voucher\ benefit|free\ annual\ discgolf\ voucher\ benefit|free\ quarterly\ discgolf\ voucher\ benefit|weekly\ discgolf\ voucher\ benefit|weekly\ discgolf\ voucher\ benefits|daily\ discgolf\ voucher\ benefit|daily\ discgolf\ voucher\ benefits|generous\ discgolf\ voucher\ benefit\ program|generous\ discgolf\ voucher\ benefits\ program|generous\ discgolf\ voucher\ benefit\ plan|generous\ discgolf\ voucher\ benefit\ package|monthly\ discgolf\ voucher\ benefit\ package|monthly\ discgolf\ voucher\ benefits\ package|annual\ discgolf\ voucher\ benefit\ package|quarterly\ discgolf\ voucher\ benefit\ package|weekly\ discgolf\ voucher\ benefit\ package|monthly\ discgolf\ voucher\ stipend\ benefit|discgolf\ voucher\ benefit\ entitlement|discgolf\ voucher\ benefits\ entitlement|discgolf\ voucher\ benefit\ offer|discgolf\ voucher\ benefits\ offer|discgolf\ voucher\ benefit\ perk|discgolf\ voucher\ benefits\ perk|discgolf\ voucher\ benefit\ available\ for\ staff|discgolf\ voucher\ benefit\ \(included\)|discgolf\ voucher\ benefits\ \(included\)|free\ discgolf\ voucher\ benefit\ for\ staff|free\ discgolf\ voucher\ benefits\ for\ staff|free\ discgolf\ voucher\ benefit\ for\ employees|free\ discgolf\ voucher\ benefits\ for\ employees|free\ discgolf\ voucher\ benefit\ for\ team|free\ discgolf\ voucher\ benefit\ for\ all\ staff|free\ discgolf\ voucher\ benefit\ for\ our\ staff|free\ discgolf\ voucher\ benefit\ for\ our\ team|our\ discgolf\ voucher\ benefit\ program|our\ discgolf\ voucher\ benefits\ program|our\ discgolf\ voucher\ benefit\ plan|our\ discgolf\ voucher\ benefits\ plan|our\ discgolf\ voucher\ benefit\ package|our\ discgolf\ voucher\ benefits\ package|your\ discgolf\ voucher\ benefit\ program|your\ discgolf\ voucher\ benefit\ plan|discgolf\ voucher\ benefit\ for\ remote\ staff|discgolf\ voucher\ benefits\ for\ remote\ staff|discgolf\ voucher\ benefit\ for\ remote\ employees|discgolf\ voucher\ benefits\ for\ remote\ employees|discgolf\ voucher\ benefit\ for\ remote\ team|discgolf\ voucher\ benefit\ for\ remote\ workers|discgolf\ voucher\ benefit\ for\ remote\ team\ members|remote\ discgolf\ voucher\ benefit|remote\ discgolf\ voucher\ benefits|remote\ discgolf\ voucher\ benefit\ program|discgolf\ voucher\ benefit\ for\ hybrid\ staff|discgolf\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\ for\ on\-site\ staff|staff\ discgolf\ voucher\ benefit|staff\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ schemes|discgolf\ voucher\ benefits\ schemes|discgolf\ voucher\ benefit\ of\ \$50|discgolf\ voucher\ benefits\ of\ \$50|discgolf\ voucher\ benefit\ of\ \$25|discgolf\ voucher\ benefit\ of\ \$200|monthly\ free\ discgolf\ voucher\ benefits|free\ monthly\ discgolf\ voucher\ benefit\ program|with\ discgolf\ voucher\ benefits|with\ the\ discgolf\ voucher\ benefit|with\ the\ discgolf\ voucher\ benefits|our\ discgolf\ voucher\ benefit\ for\ staff|our\ discgolf\ voucher\ benefits\ for\ staff|our\ discgolf\ voucher\ benefit\ for\ employees|our\ discgolf\ voucher\ benefit\ for\ team|your\ discgolf\ voucher\ benefit\ for\ staff|discgolf\ voucher\ benefits\ provided|discgolf\ voucher\ benefit\ provided\ for\ staff|weekly\ discgolf\ voucher\ benefit\ program|weekly\ discgolf\ voucher\ benefits\ program|weekly\ discgolf\ voucher\ benefit\ plan|daily\ discgolf\ voucher\ benefit\ program|discgolf\ voucher\ benefit\ for\ part\-timers|discgolf\ voucher\ benefits\ for\ part\-timers|discgolf\ voucher\ benefit\ for\ part\-time\ staff|discgolf\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ discgolf\ voucher\ benefit|complimentary\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ for\ vendors|discgolf\ voucher\ benefits\ for\ vendors|discgolf\ voucher\ benefit\ onsite|discgolf\ voucher\ benefits\ onsite|discgolf\ voucher\ benefit\ on\-site|discgolf\ voucher\ benefit\ for\ seasonal\ staff|discgolf\ voucher\ benefits\ for\ seasonal\ staff|discgolf\ voucher\ benefit\ for\ temporary\ staff|discgolf\ voucher\ benefits\ for\ temporary\ staff|discgolf\ voucher\ benefit\ for\ contract\ staff|discgolf\ voucher\ benefits\ for\ contract\ staff|discgolf\ voucher\ benefits\ for\ on\-site\ staff|discgolf\ voucher\ benefits\ for\ on\-site\ employees|discgolf\ voucher\ benefits\ for\ hybrid\ staff|discgolf\ voucher\ benefits\ for\ hybrid\ employees|discgolf\ voucher\ benefit\ for\ hybrid\ team|discgolf\ voucher\ benefits\ for\ hybrid\ team|discgolf\ voucher\ benefits\ for\ remote\ workers|discgolf\ voucher\ benefit\ for\ on\-site\ team|discgolf\ voucher\ benefits\ for\ on\-site\ team|discgolf\ voucher\ benefit\ for\ on\-site\ workers|discgolf\ voucher\ benefits\ for\ on\-site\ workers|discgolf\ voucher\ benefit\ included\ for\ everyone|discgolf\ voucher\ benefits\ included\ for\ everyone|discgolf\ voucher\ benefit\ \(free\)|discgolf\ voucher\ benefits\ \(free\)|discgolf\ voucher\ benefit\ for\ seasonal\ employees|discgolf\ voucher\ benefit\ for\ temporary\ employees|seasonal\ discgolf\ voucher\ benefit|temporary\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\ for\ seasonal\ workers|discgolf\ voucher\ benefits\ for\ seasonal\ workers|discgolf\ voucher\ benefit\ for\ contract\ workers|discgolf\ voucher\ benefits\ for\ contract\ workers|discgolf\ voucher\ benefit\ for\ hybrid\ workers|discgolf\ voucher\ benefits\ for\ hybrid\ workers|discgolf\ voucher\ benefits\ for\ all\ workers|discgolf\ voucher\ benefit\ options|discgolf\ voucher\ benefits\ options|discgolf\ voucher\ benefit\ option|discgolf\ voucher\ benefit\ for\ volunteers|discgolf\ voucher\ benefits\ for\ volunteers|discgolf\ voucher\ benefits\?|discgolf\ voucher\ benefits:|discgolf\ voucher\ benefits\.|discgolf\ voucher\ benefits!|discgolf\ voucher\ benefits\)|discgolf\ voucher\ benefit\ included\ for\ all|employees\ discgolf\ voucher\ benefit|employees\ discgolf\ voucher\ benefits|a\ discgolf\ voucher\ benefit\ for\ employees|a\ discgolf\ voucher\ benefit\ for\ staff|the\ discgolf\ voucher\ benefit\ for\ employees|the\ discgolf\ voucher\ benefit\ for\ staff|discgolf\ voucher\ benefit\ for\ the\ whole\ team|discgolf\ voucher\ benefits\ for\ the\ whole\ team|discgolf\ voucher\ benefit\ for\ everybody|discgolf\ voucher\ benefits\ for\ everybody|paid\ discgolf\ voucher\ benefit|paid\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ reimbursement|discgolf\ voucher\ benefits\ reimbursement|discgolf\ voucher\ benefit\ for\ new\ staff|discgolf\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ discgolf\ voucher\ benefit|includes\ generous\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\ for\ new\ employees|discgolf\ voucher\ benefits\ for\ new\ employees|discgolf\ voucher\ benefit\ for\ all|discgolf\ voucher\ benefits\ for\ all|discgolf\ voucher\ benefit\ for\ the\ staff|discgolf\ voucher\ benefits\ for\ the\ staff|discgolf\ voucher\ benefit\ for\ the\ employees|discgolf\ voucher\ benefits\ for\ the\ employees|discgolf\ voucher\ benefit\ for\ people|discgolf\ voucher\ benefits\ for\ people|discgolf\ voucher\ benefit\ for\ the\ office|discgolf\ voucher\ benefits\ for\ the\ office|offers\ discgolf\ voucher\ benefit|offers\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ at\ no\ cost|discgolf\ voucher\ benefits\ at\ no\ cost|discgolf\ voucher\ benefit\ annually|discgolf\ voucher\ benefits\ annually|discgolf\ voucher\ benefit\ yearly|discgolf\ voucher\ benefits\ yearly|discgolf\ voucher\ benefit\ for\ staff\ members|discgolf\ voucher\ benefits\ for\ staff\ members|discgolf\ voucher\ benefit\ of\ \$75|discgolf\ voucher\ benefit\ of\ \$150|discgolf\ voucher\ benefit\ of\ \$1000|yearly\ discgolf\ voucher\ benefit|yearly\ discgolf\ voucher\ benefits|we\ offer\ a\ discgolf\ voucher\ benefit|we\ offer\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\ applies|discgolf\ voucher\ benefits\ apply|discgolf\ voucher\ benefit\ eligibility|discgolf\ voucher\ benefits\ eligibility|discgolf\ voucher\ benefit\ for\ freelancers|discgolf\ voucher\ benefits\ for\ freelancers|discgolf\ voucher\ benefit\ for\ gig\ workers|discgolf\ voucher\ benefit\ for\ shift\ workers|discgolf\ voucher\ benefit\ for\ night\ staff|discgolf\ voucher\ benefit\ for\ weekend\ staff|discgolf\ voucher\ benefit\ for\ hourly\ staff|discgolf\ voucher\ benefit\ for\ managers|discgolf\ voucher\ benefit\ for\ directors|discgolf\ voucher\ benefit\ for\ drivers|discgolf\ voucher\ benefit\ for\ nurses|discgolf\ voucher\ benefit\ for\ trainees|discgolf\ voucher\ benefit\ for\ part\-time\ workers|discgolf\ voucher\ benefits\ for\ part\-time\ workers|discgolf\ voucher\ benefit\ for\ full\-time\ workers|discgolf\ voucher\ benefits\ for\ full\-time\ workers|discgolf\ voucher\ benefit\ for\ our\ contractors|discgolf\ voucher\ benefits\ for\ our\ contractors|discgolf\ voucher\ benefit\ of\ \$250|discgolf\ voucher\ benefit\ of\ \$300|discgolf\ voucher\ benefit\ worth\ \$100|discgolf\ voucher\ benefit\ worth\ \$500|discgolf\ voucher\ benefit\ up\ to\ \$100|discgolf\ voucher\ benefits\ up\ to\ \$100|discgolf\ voucher\ benefit\ \(monthly\)|discgolf\ voucher\ benefits\ \(monthly\)|discgolf\ voucher\ benefit\ \(remote\)|discgolf\ voucher\ benefit\ \(for\ employees\)|discgolf\ voucher\ benefit\ subsidy|discgolf\ voucher\ benefit\ discount|discgolf\ voucher\ benefit\ voucher|subsidized\ discgolf\ voucher\ benefit|subsidized\ discgolf\ voucher\ benefits|company\ discgolf\ voucher\ benefit|company\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ –\ program|discgolf\ voucher\ benefit\ –\ included|discgolf\ voucher\ benefit!!|discgolf\ voucher\ benefits!!|discgolf\ voucher\ benefit!\?|discgolf\ voucher\ benefit\ for\ students|discgolf\ voucher\ benefits\ for\ students|discgolf\ voucher\ benefit\ for\ learners|discgolf\ voucher\ benefits\ for\ learners|discgolf\ voucher\ benefit\ for\ pupils|discgolf\ voucher\ benefit\ for\ teachers|discgolf\ voucher\ benefit\ for\ parents|discgolf\ voucher\ benefit\ for\ graduates|discgolf\ voucher\ benefit\ for\ alumni|discgolf\ voucher\ benefit\ for\ a\ student|student\ discgolf\ voucher\ benefit|student\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ credit|discgolf\ voucher\ benefits\ credit|discgolf\ voucher\ benefit\ credits|discgolf\ voucher\ benefit\ worth\ \$250|discgolf\ voucher\ benefits\ worth\ \$250|discgolf\ voucher\ benefit\ worth\ \$50|discgolf\ voucher\ benefit\ worth\ \$200|discgolf\ voucher\ benefit\ worth\ \$75|discgolf\ voucher\ benefit\ worth\ \$150|discgolf\ voucher\ benefit\ of\ \$500|discgolf\ voucher\ benefits\ of\ \$500|discgolf\ voucher\ benefit\ up\ to\ \$250|discgolf\ voucher\ benefits\ up\ to\ \$250|discgolf\ voucher\ benefit\ allowance|discgolf\ voucher\ benefits\ allowance|discgolf\ voucher\ benefit\ cashback|discgolf\ voucher\ benefit\ rebate|discgolf\ voucher\ benefit\ refund|discgolf\ voucher\ benefit\-programs|discgolf\ voucher\ benefits\-programs|discgolf\ voucher\ benefit\-plans|discgolf\ voucher\ benefit\-packages|discgolf\ voucher\ benefit–program|discgolf\ voucher\ benefit–programs|discgolf\ voucher\ benefit–plan|discgolf\ voucher\ benefit–plans|discgolf\ voucher\ benefit–package|discgolf\ voucher\ benefit–packages|discgolf\ voucher\ benefits–program|discgolf\ voucher\ benefits–programs|discgolf\ voucher\ benefit—program|discgolf\ voucher\ benefit—programs|discgolf\ voucher\ benefit—plan|discgolf\ voucher\ benefit—package|discgolf\ voucher\ benefit\ \(staff\)|discgolf\ voucher\ benefits\ \(staff\)|discgolf\ voucher\ benefit\ \(employees\)|discgolf\ voucher\ benefit\ \(team\)|discgolf\ voucher\ benefit\ \(all\ staff\)|discgolf\ voucher\ benefit\ \(everyone\)|discgolf\ voucher\ benefit\ \(for\ staff\)|no\ discgolf\ voucher\ benefit|no\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ policy|discgolf\ voucher\ benefits\ policy|discgolf\ voucher\ benefit\ policies|discgolf\ voucher\ benefits–plan|discgolf\ voucher\ benefits–plans|discgolf\ voucher\ benefits–package|discgolf\ voucher\ benefits–packages|discgolf\ voucher\ benefits—program|discgolf\ voucher\ benefits—programs|discgolf\ voucher\ benefits—plan|discgolf\ voucher\ benefits—plans|discgolf\ voucher\ benefits—package|discgolf\ voucher\ benefits—packages|discgolf\ voucher\ benefit—plans|discgolf\ voucher\ benefit—packages|discgolf\ voucher\ benefit\-perk|discgolf\ voucher\ benefit\-perks|discgolf\ voucher\ benefits\-perk|discgolf\ voucher\ benefit\-scheme|discgolf\ voucher\ benefit\-schemes|discgolf\ voucher\ benefit\-option|discgolf\ voucher\ benefit\-options|discgolf\ voucher\ benefit\-policy|discgolf\ voucher\ benefit\-policies|discgolf\ voucher\ benefit\-entitlement|discgolf\ voucher\ benefit\-reimbursement|discgolf\ voucher\ benefit\-stipend|discgolf\ voucher\ benefit\-allowance|a\ discgolf\ voucher\ benefit\ plan|a\ discgolf\ voucher\ benefit\ plans|a\ discgolf\ voucher\ benefit\ package|a\ discgolf\ voucher\ benefit\ packages|a\ discgolf\ voucher\ benefits\ plan|a\ discgolf\ voucher\ benefits\ package|a\ discgolf\ voucher\ benefit\ perk|a\ discgolf\ voucher\ benefit\ scheme|a\ discgolf\ voucher\ benefit\ policy|the\ discgolf\ voucher\ benefit\ plan|the\ discgolf\ voucher\ benefit\ package|the\ discgolf\ voucher\ benefits\ plan|the\ discgolf\ voucher\ benefits\ package|the\ discgolf\ voucher\ benefit\ perk|the\ discgolf\ voucher\ benefit\ scheme|discgolf\ voucher\ benefit\ today|discgolf\ voucher\ benefits\ today|discgolf\ voucher\ benefit\ now|discgolf\ voucher\ benefits\ now|discgolf\ voucher\ benefit\ plan\ today|discgolf\ voucher\ benefit\ program\ today|discgolf\ voucher\ benefit\ of\ \$400|discgolf\ voucher\ benefits\ of\ \$400|discgolf\ voucher\ benefit\ worth\ \$400|discgolf\ voucher\ benefits\ worth\ \$400|discgolf\ voucher\ benefit\ up\ to\ \$400|discgolf\ voucher\ benefits\ up\ to\ \$400|discgolf\ voucher\ benefit\ of\ \$600|discgolf\ voucher\ benefits\ of\ \$600|discgolf\ voucher\ benefit\ worth\ \$600|discgolf\ voucher\ benefits\ worth\ \$600|discgolf\ voucher\ benefit\ up\ to\ \$600|discgolf\ voucher\ benefits\ up\ to\ \$600|discgolf\ voucher\ benefit\ of\ \$800|discgolf\ voucher\ benefits\ of\ \$800|discgolf\ voucher\ benefit\ worth\ \$800|discgolf\ voucher\ benefits\ worth\ \$800|discgolf\ voucher\ benefit\ up\ to\ \$800|discgolf\ voucher\ benefits\ up\ to\ \$800|discgolf\ voucher\ benefit\ for\ dads|discgolf\ voucher\ benefits\ for\ dads|discgolf\ voucher\ benefit\ for\ fathers|discgolf\ voucher\ benefits\ for\ fathers|discgolf\ voucher\ benefits\ for\ parents|discgolf\ voucher\ benefit\ for\ crew|discgolf\ voucher\ benefits\ for\ crew|discgolf\ voucher\ benefit\ for\ aides|discgolf\ voucher\ benefits\ for\ aides|discgolf\ voucher\ benefit\ for\ temps|discgolf\ voucher\ benefits\ for\ temps|discgolf\ voucher\ benefit\ for\ helpers|discgolf\ voucher\ benefits\ for\ helpers|discgolf\ voucher\ benefit\ for\ apprentices|discgolf\ voucher\ benefits\ for\ apprentices|discgolf\ voucher\ benefit\ for\ applicants|discgolf\ voucher\ benefits\ for\ applicants|discgolf\ voucher\ benefit\ for\ candidates|discgolf\ voucher\ benefits\ for\ candidates|discgolf\ voucher\ benefit\ for\ executives|discgolf\ voucher\ benefits\ for\ executives|discgolf\ voucher\ benefit\ bonus|discgolf\ voucher\ benefits\ bonus|discgolf\ voucher\ benefit\ grant|discgolf\ voucher\ benefits\ grant|discgolf\ voucher\ benefit\ points|discgolf\ voucher\ benefits\ points|discgolf\ voucher\ benefit\ reward|discgolf\ voucher\ benefits\ reward|discgolf\ voucher\ benefit\ coverage|discgolf\ voucher\ benefits\ coverage|discgolf\ voucher\ benefit\ fund|discgolf\ voucher\ benefits\ fund|discgolf\ voucher\ benefit\ support|discgolf\ voucher\ benefits\ support|additional\ discgolf\ voucher\ benefit|additional\ discgolf\ voucher\ benefits|extra\ discgolf\ voucher\ benefit|extra\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ \$400|discgolf\ voucher\ benefits\ \$400|discgolf\ voucher\ benefit\ \$600|discgolf\ voucher\ benefits\ \$600|discgolf\ voucher\ benefit\ \$800|discgolf\ voucher\ benefits\ \$800|discgolf\ voucher\ benefit\ \$900|discgolf\ voucher\ benefits\ \$900|discgolf\ voucher\ benefit\ of\ \$900|discgolf\ voucher\ benefits\ of\ \$900|discgolf\ voucher\ benefit\ worth\ \$900|discgolf\ voucher\ benefits\ worth\ \$900|discgolf\ voucher\ benefit\ up\ to\ \$900|discgolf\ voucher\ benefits\ up\ to\ \$900|discgolf\ voucher\ benefit\ for\ moms|discgolf\ voucher\ benefits\ for\ moms|discgolf\ voucher\ benefit\ for\ mothers|discgolf\ voucher\ benefits\ for\ mothers|discgolf\ voucher\ benefit\ for\ kids|discgolf\ voucher\ benefits\ for\ kids|discgolf\ voucher\ benefit\ for\ children|discgolf\ voucher\ benefits\ for\ children|discgolf\ voucher\ benefit\ for\ seniors|discgolf\ voucher\ benefits\ for\ seniors|discgolf\ voucher\ benefit\ for\ retirees|discgolf\ voucher\ benefits\ for\ retirees|discgolf\ voucher\ benefit\ for\ veterans|discgolf\ voucher\ benefits\ for\ veterans|discgolf\ voucher\ benefit\ for\ spouses|discgolf\ voucher\ benefits\ for\ spouses|discgolf\ voucher\ benefit\ for\ partners|discgolf\ voucher\ benefits\ for\ partners|discgolf\ voucher\ benefit\ for\ families|discgolf\ voucher\ benefits\ for\ families|discgolf\ voucher\ benefit\ for\ dependents|discgolf\ voucher\ benefits\ for\ dependents|discgolf\ voucher\ benefit\ card|discgolf\ voucher\ benefits\ card|discgolf\ voucher\ benefit\ pass|discgolf\ voucher\ benefits\ pass|discgolf\ voucher\ benefit\ access|discgolf\ voucher\ benefits\ access|discgolf\ voucher\ benefit\ entry|discgolf\ voucher\ benefits\ entry|discgolf\ voucher\ benefit\ \$1000|discgolf\ voucher\ benefits\ \$1000|discgolf\ voucher\ benefit\ worth\ \$1000|discgolf\ voucher\ benefits\ worth\ \$1000|discgolf\ voucher\ benefit\ up\ to\ \$1000|discgolf\ voucher\ benefits\ up\ to\ \$1000|discgolf\ voucher\ benefit\ \$125|discgolf\ voucher\ benefits\ \$125|discgolf\ voucher\ benefit\ \$175|discgolf\ voucher\ benefits\ \$175|discgolf\ voucher\ benefit\ for\ grandparents|discgolf\ voucher\ benefits\ for\ grandparents|discgolf\ voucher\ benefit\ for\ toddlers|discgolf\ voucher\ benefits\ for\ toddlers|discgolf\ voucher\ benefit\ for\ infants|discgolf\ voucher\ benefits\ for\ infants|discgolf\ voucher\ benefit\ for\ babies|discgolf\ voucher\ benefits\ for\ babies|discgolf\ voucher\ benefit\ for\ teens|discgolf\ voucher\ benefits\ for\ teens|discgolf\ voucher\ benefit\ for\ teenagers|discgolf\ voucher\ benefits\ for\ teenagers|discgolf\ voucher\ benefit\ for\ adults|discgolf\ voucher\ benefits\ for\ adults|discgolf\ voucher\ benefit\ for\ women|discgolf\ voucher\ benefits\ for\ women|discgolf\ voucher\ benefit\ for\ men|discgolf\ voucher\ benefits\ for\ men|discgolf\ voucher\ benefit\ for\ girls|discgolf\ voucher\ benefits\ for\ girls|discgolf\ voucher\ benefit\ for\ boys|discgolf\ voucher\ benefits\ for\ boys|discgolf\ voucher\ benefit\ ticket|discgolf\ voucher\ benefits\ ticket|discgolf\ voucher\ benefits\ voucher|discgolf\ voucher\ benefit\ membership|discgolf\ voucher\ benefits\ membership|discgolf\ voucher\ benefit\ subscription|discgolf\ voucher\ benefits\ subscription|discgolf\ voucher\ benefit\ \$1500|discgolf\ voucher\ benefits\ \$1500|discgolf\ voucher\ benefit\ worth\ \$1500|discgolf\ voucher\ benefits\ worth\ \$1500|discgolf\ voucher\ benefit\ up\ to\ \$1500|discgolf\ voucher\ benefits\ up\ to\ \$1500|discgolf\ voucher\ benefit\ \$225|discgolf\ voucher\ benefits\ \$225|discgolf\ voucher\ benefit\ \$275|discgolf\ voucher\ benefits\ \$275|discgolf\ voucher\ benefit\ is\ included|discgolf\ voucher\ benefits\ are\ included|discgolf\ voucher\ benefit\ is\ provided|discgolf\ voucher\ benefits\ are\ provided|discgolf\ voucher\ benefit\ \-\ included|discgolf\ voucher\ benefits\ \-\ included|discgolf\ voucher\ benefit\ \-\ provided|discgolf\ voucher\ benefits\ \-\ provided|a\ monthly\ discgolf\ voucher\ benefit|a\ monthly\ discgolf\ voucher\ benefits|the\ monthly\ discgolf\ voucher\ benefit|discgolf\ voucher\ benefit\ per\ month|discgolf\ voucher\ benefits\ per\ month|discgolf\ voucher\ benefit\ per\ year|discgolf\ voucher\ benefits\ per\ year|discgolf\ voucher\ benefit\ \(worth\ \$100\)|discgolf\ voucher\ benefits\ \(worth\ \$100\)|discgolf\ voucher\ benefit\ \&\ more|discgolf\ voucher\ benefits\ \&\ more|discgolf\ voucher\ benefit\ from\ day\ one|discgolf\ voucher\ benefits\ from\ day\ one|discgolf\ voucher\ benefit\ for\ every\ employee|discgolf\ voucher\ benefits\ for\ every\ employee|discgolf\ voucher\ benefit\ for\ each\ employee|discgolf\ voucher\ benefits\ for\ each\ employee|discgolf\ voucher\ benefit\ for\ every\ worker|discgolf\ voucher\ benefits\ for\ every\ worker|discgolf\ voucher\ benefit\ for\ each\ worker|discgolf\ voucher\ benefits\ for\ each\ worker|discgolf\ voucher\ benefit\ for\ employee|discgolf\ voucher\ benefits\ for\ employee|discgolf\ voucher\ benefit\ for\ worker|discgolf\ voucher\ benefits\ for\ worker|discgolf\ voucher\ benefit\ for\ all\ the\ staff|discgolf\ voucher\ benefits\ for\ all\ the\ staff|discgolf\ voucher\ benefit\ for\ all\ the\ employees|discgolf\ voucher\ benefits\ for\ all\ the\ employees|discgolf\ voucher\ benefit\ perks|discgolf\ voucher\ benefits\ perks|discgolf\ voucher\ benefit\ weekly|discgolf\ voucher\ benefits\ weekly|discgolf\ voucher\ benefit\ \$700|discgolf\ voucher\ benefits\ \$700|discgolf\ voucher\ benefit\ \$500|discgolf\ voucher\ benefits\ \$500|discgolf\ voucher\ benefit\ worth\ \$950|discgolf\ voucher\ benefits\ worth\ \$950|discgolf\ voucher\ benefit\ worth\ \$700|discgolf\ voucher\ benefits\ worth\ \$700|discgolf\ voucher\ benefit\ up\ to\ \$700|discgolf\ voucher\ benefits\ up\ to\ \$700|discgolf\ voucher\ benefit\ for\ sons|discgolf\ voucher\ benefits\ for\ sons|discgolf\ voucher\ benefit\ for\ daughters|discgolf\ voucher\ benefits\ for\ daughters|discgolf\ voucher\ benefit\ for\ siblings|discgolf\ voucher\ benefits\ for\ siblings|discgolf\ voucher\ benefit\ for\ brothers|discgolf\ voucher\ benefits\ for\ brothers|discgolf\ voucher\ benefit\ for\ sisters|discgolf\ voucher\ benefits\ for\ sisters|discgolf\ voucher\ benefit\ for\ husbands|discgolf\ voucher\ benefits\ for\ husbands|discgolf\ voucher\ benefit\ for\ wives|discgolf\ voucher\ benefits\ for\ wives|discgolf\ voucher\ benefit\ for\ grandchildren|discgolf\ voucher\ benefits\ for\ grandchildren|discgolf\ voucher\ benefit\ for\ nieces|discgolf\ voucher\ benefits\ for\ nieces|discgolf\ voucher\ benefit\ for\ nephews|discgolf\ voucher\ benefits\ for\ nephews|discgolf\ voucher\ benefit\ for\ uncles|discgolf\ voucher\ benefits\ for\ uncles|discgolf\ voucher\ benefit\ for\ aunts|discgolf\ voucher\ benefits\ for\ aunts|discgolf\ voucher\ benefit\ for\ cousins|discgolf\ voucher\ benefits\ for\ cousins|discgolf\ voucher\ benefit\ wallet|discgolf\ voucher\ benefits\ wallet|discgolf\ voucher\ benefit\ gift|discgolf\ voucher\ benefits\ gift|discgolf\ voucher\ benefit\ coupon|discgolf\ voucher\ benefits\ coupon|discgolf\ voucher\ benefit\ deal|discgolf\ voucher\ benefits\ deal|discgolf\ voucher\ benefit\ credit\ card|discgolf\ voucher\ benefits\ credit\ card|discgolf\ voucher\ benefit\ gift\ card|discgolf\ voucher\ benefits\ gift\ card|discgolf\ voucher\ benefit\ \$2000|discgolf\ voucher\ benefits\ \$2000|discgolf\ voucher\ benefit\ worth\ \$2000|discgolf\ voucher\ benefits\ worth\ \$2000|discgolf\ voucher\ benefit\ up\ to\ \$2000|discgolf\ voucher\ benefits\ up\ to\ \$2000|discgolf\ voucher\ benefit\ \$325|discgolf\ voucher\ benefits\ \$325|discgolf\ voucher\ benefit\ \$375|discgolf\ voucher\ benefits\ \$375|discgolf\ voucher\ benefit…|discgolf\ voucher\ benefits…|discgolf\ voucher\ benefit\ …|discgolf\ voucher\ benefits\ …|discgolf\ voucher\ benefit\-|discgolf\ voucher\ benefits\-|discgolf\ voucher\ benefit\ \-|discgolf\ voucher\ benefits\ \-|discgolf\ voucher\ benefit–|discgolf\ voucher\ benefits–|discgolf\ voucher\ benefit—|discgolf\ voucher\ benefits—|discgolf\ voucher\ benefit\ wallet\ for\ employees|discgolf\ voucher\ benefits\ wallet\ for\ employees|discgolf\ voucher\ benefit\ wallet\ for\ staff|discgolf\ voucher\ benefits\ wallet\ for\ staff|discgolf\ voucher\ benefit\ for\ in\-laws|discgolf\ voucher\ benefits\ for\ in\-laws|discgolf\ voucher\ benefit\ for\ stepchildren|discgolf\ voucher\ benefits\ for\ stepchildren|discgolf\ voucher\ benefit\ for\ stepkids|discgolf\ voucher\ benefits\ for\ stepkids|discgolf\ voucher\ benefit\ for\ foster\ children|discgolf\ voucher\ benefits\ for\ foster\ children|discgolf\ voucher\ benefit\ for\ adopted\ children|discgolf\ voucher\ benefits\ for\ adopted\ children|discgolf\ voucher\ benefit\ for\ godchildren|discgolf\ voucher\ benefits\ for\ godchildren|discgolf\ voucher\ benefit\ for\ grandsons|discgolf\ voucher\ benefits\ for\ grandsons|discgolf\ voucher\ benefit\ for\ granddaughters|discgolf\ voucher\ benefits\ for\ granddaughters|discgolf\ voucher\ benefit\ for\ great\-grandchildren|discgolf\ voucher\ benefits\ for\ great\-grandchildren|discgolf\ voucher\ benefit\ for\ parents\-in\-law|discgolf\ voucher\ benefits\ for\ parents\-in\-law|discgolf\ voucher\ benefit\ for\ mothers\-in\-law|discgolf\ voucher\ benefits\ for\ mothers\-in\-law|discgolf\ voucher\ benefit\ for\ fathers\-in\-law|discgolf\ voucher\ benefits\ for\ fathers\-in\-law|discgolf\ voucher\ benefit\ for\ sisters\-in\-law|discgolf\ voucher\ benefits\ for\ sisters\-in\-law|discgolf\ voucher\ benefit\ for\ brothers\-in\-law|discgolf\ voucher\ benefits\ for\ brothers\-in\-law|discgolf\ voucher\ benefit\ check|discgolf\ voucher\ benefits\ check|discgolf\ voucher\ benefit\ payout|discgolf\ voucher\ benefits\ payout|discgolf\ voucher\ benefit\ app|discgolf\ voucher\ benefits\ app|discgolf\ voucher\ benefit\ portal|discgolf\ voucher\ benefits\ portal|discgolf\ voucher\ benefit\ account|discgolf\ voucher\ benefits\ account|discgolf\ voucher\ benefit\ balance|discgolf\ voucher\ benefits\ balance|discgolf\ voucher\ benefit\ \$2500|discgolf\ voucher\ benefits\ \$2500|discgolf\ voucher\ benefit\ worth\ \$2500|discgolf\ voucher\ benefits\ worth\ \$2500|discgolf\ voucher\ benefit\ up\ to\ \$2500|discgolf\ voucher\ benefits\ up\ to\ \$2500|discgolf\ voucher\ benefit\ \$100|discgolf\ voucher\ benefits\ \$100|discgolf\ voucher\ benefit\ \$425|discgolf\ voucher\ benefits\ \$425|discgolf\ voucher\ benefit\ \$475|discgolf\ voucher\ benefits\ \$475|discgolf\ voucher\ benefit\ each\ month|discgolf\ voucher\ benefits\ each\ month|discgolf\ voucher\ benefit\ every\ month|discgolf\ voucher\ benefits\ every\ month|discgolf\ voucher\ benefit\ each\ year|discgolf\ voucher\ benefits\ each\ year|discgolf\ voucher\ benefit\ every\ year|discgolf\ voucher\ benefits\ every\ year|discgolf\ voucher\ benefit\ each\ week|discgolf\ voucher\ benefits\ each\ week|discgolf\ voucher\ benefit\ every\ week|discgolf\ voucher\ benefits\ every\ week|discgolf\ voucher\ benefit\ each\ day|discgolf\ voucher\ benefits\ each\ day|discgolf\ voucher\ benefit\ every\ day|discgolf\ voucher\ benefits\ every\ day|discgolf\ voucher\ benefit\ per\ week|discgolf\ voucher\ benefits\ per\ week|discgolf\ voucher\ benefit\ per\ day|discgolf\ voucher\ benefits\ per\ day|discgolf\ voucher\ benefit;|discgolf\ voucher\ benefits;|discgolf\ voucher\ benefit,|discgolf\ voucher\ benefits,|discgolf\ voucher\ benefit\ check\ for\ employees|discgolf\ voucher\ benefits\ check\ for\ employees|discgolf\ voucher\ benefit\ account\ for\ staff|discgolf\ voucher\ benefits\ account\ for\ staff|free\ discgolf\ voucher\ benefits\ for\ all\ staff|free\ discgolf\ voucher\ benefit\ for\ all\ employees|free\ discgolf\ voucher\ benefits\ for\ all\ employees|free\ discgolf\ voucher\ benefits\ for\ team|free\ discgolf\ voucher\ benefit\ for\ volunteers|free\ discgolf\ voucher\ benefits\ for\ volunteers|free\ discgolf\ voucher\ benefit\ for\ workers|free\ discgolf\ voucher\ benefits\ for\ workers|free\ discgolf\ voucher\ benefit\ for\ everyone|free\ discgolf\ voucher\ benefits\ for\ everyone|free\ discgolf\ voucher\ benefit\ for\ team\ members|free\ discgolf\ voucher\ benefits\ for\ team\ members|free\ discgolf\ voucher\ benefit\ for\ colleagues|free\ discgolf\ voucher\ benefits\ for\ colleagues|includes\ discgolf\ voucher\ benefit\ for\ staff|includes\ discgolf\ voucher\ benefits\ for\ staff|includes\ discgolf\ voucher\ benefit\ for\ employees|includes\ discgolf\ voucher\ benefits\ for\ employees|includes\ discgolf\ voucher\ benefit\ for\ all\ staff|includes\ discgolf\ voucher\ benefits\ for\ all\ staff|includes\ discgolf\ voucher\ benefit\ for\ all\ employees|includes\ discgolf\ voucher\ benefits\ for\ all\ employees|includes\ discgolf\ voucher\ benefit\ for\ team|includes\ discgolf\ voucher\ benefits\ for\ team|includes\ discgolf\ voucher\ benefit\ for\ volunteers|includes\ discgolf\ voucher\ benefits\ for\ volunteers|includes\ discgolf\ voucher\ benefit\ for\ workers|includes\ discgolf\ voucher\ benefits\ for\ workers|includes\ discgolf\ voucher\ benefit\ for\ everyone|includes\ discgolf\ voucher\ benefits\ for\ everyone|includes\ discgolf\ voucher\ benefit\ for\ team\ members|includes\ discgolf\ voucher\ benefits\ for\ team\ members|includes\ discgolf\ voucher\ benefit\ for\ colleagues|includes\ discgolf\ voucher\ benefits\ for\ colleagues|with\ discgolf\ voucher\ benefit\ for\ staff|with\ discgolf\ voucher\ benefits\ for\ staff|with\ discgolf\ voucher\ benefit\ for\ employees|with\ discgolf\ voucher\ benefits\ for\ employees|with\ discgolf\ voucher\ benefit\ for\ all\ staff|with\ discgolf\ voucher\ benefits\ for\ all\ staff|with\ discgolf\ voucher\ benefit\ for\ all\ employees|with\ discgolf\ voucher\ benefits\ for\ all\ employees|with\ discgolf\ voucher\ benefit\ for\ team|with\ discgolf\ voucher\ benefits\ for\ team|with\ discgolf\ voucher\ benefit\ for\ volunteers|with\ discgolf\ voucher\ benefits\ for\ volunteers|with\ discgolf\ voucher\ benefit\ for\ workers|with\ discgolf\ voucher\ benefits\ for\ workers|with\ discgolf\ voucher\ benefit\ for\ everyone|with\ discgolf\ voucher\ benefits\ for\ everyone|with\ discgolf\ voucher\ benefit\ for\ team\ members|with\ discgolf\ voucher\ benefits\ for\ team\ members|with\ discgolf\ voucher\ benefit\ for\ colleagues|with\ discgolf\ voucher\ benefits\ for\ colleagues|our\ discgolf\ voucher\ benefits\ for\ employees|our\ discgolf\ voucher\ benefit\ for\ all\ staff|our\ discgolf\ voucher\ benefits\ for\ all\ staff|our\ discgolf\ voucher\ benefit\ for\ all\ employees|our\ discgolf\ voucher\ benefits\ for\ all\ employees|our\ discgolf\ voucher\ benefits\ for\ team|our\ discgolf\ voucher\ benefit\ for\ volunteers|our\ discgolf\ voucher\ benefits\ for\ volunteers|our\ discgolf\ voucher\ benefit\ for\ workers|our\ discgolf\ voucher\ benefits\ for\ workers|our\ discgolf\ voucher\ benefit\ for\ everyone|our\ discgolf\ voucher\ benefits\ for\ everyone|our\ discgolf\ voucher\ benefit\ for\ team\ members|our\ discgolf\ voucher\ benefits\ for\ team\ members|our\ discgolf\ voucher\ benefit\ for\ colleagues|our\ discgolf\ voucher\ benefits\ for\ colleagues|your\ discgolf\ voucher\ benefits\ for\ staff|your\ discgolf\ voucher\ benefit\ for\ employees|your\ discgolf\ voucher\ benefits\ for\ employees|your\ discgolf\ voucher\ benefit\ for\ all\ staff|your\ discgolf\ voucher\ benefits\ for\ all\ staff|your\ discgolf\ voucher\ benefit\ for\ all\ employees|your\ discgolf\ voucher\ benefits\ for\ all\ employees|your\ discgolf\ voucher\ benefit\ for\ team|your\ discgolf\ voucher\ benefits\ for\ team|your\ discgolf\ voucher\ benefit\ for\ volunteers|your\ discgolf\ voucher\ benefits\ for\ volunteers|your\ discgolf\ voucher\ benefit\ for\ workers|your\ discgolf\ voucher\ benefits\ for\ workers|your\ discgolf\ voucher\ benefit\ for\ everyone|your\ discgolf\ voucher\ benefits\ for\ everyone|your\ discgolf\ voucher\ benefit\ for\ team\ members|your\ discgolf\ voucher\ benefits\ for\ team\ members|your\ discgolf\ voucher\ benefit\ for\ colleagues|your\ discgolf\ voucher\ benefits\ for\ colleagues|discgolf\ voucher\ benefit\ for\ widows|discgolf\ voucher\ benefits\ for\ widows|discgolf\ voucher\ benefit\ for\ widowers|discgolf\ voucher\ benefits\ for\ widowers|discgolf\ voucher\ benefit\ for\ orphans|discgolf\ voucher\ benefits\ for\ orphans|discgolf\ voucher\ benefit\ for\ foster\ parents|discgolf\ voucher\ benefits\ for\ foster\ parents|discgolf\ voucher\ benefit\ for\ single\ parents|discgolf\ voucher\ benefits\ for\ single\ parents|discgolf\ voucher\ benefit\ for\ new\ parents|discgolf\ voucher\ benefits\ for\ new\ parents|discgolf\ voucher\ benefit\ for\ expecting\ mothers|discgolf\ voucher\ benefits\ for\ expecting\ mothers|discgolf\ voucher\ benefit\ for\ pregnant\ women|discgolf\ voucher\ benefits\ for\ pregnant\ women|discgolf\ voucher\ benefit\ helpline|discgolf\ voucher\ benefits\ helpline|discgolf\ voucher\ benefit\ hotline|discgolf\ voucher\ benefits\ hotline|discgolf\ voucher\ benefit\ center|discgolf\ voucher\ benefits\ center|discgolf\ voucher\ benefit\ centre|discgolf\ voucher\ benefits\ centre|discgolf\ voucher\ benefit\ office|discgolf\ voucher\ benefits\ office|discgolf\ voucher\ benefit\ desk|discgolf\ voucher\ benefits\ desk|discgolf\ voucher\ benefit\ line|discgolf\ voucher\ benefits\ line|discgolf\ voucher\ benefit\ \$3000|discgolf\ voucher\ benefits\ \$3000|discgolf\ voucher\ benefit\ worth\ \$3000|discgolf\ voucher\ benefits\ worth\ \$3000|discgolf\ voucher\ benefit\ up\ to\ \$3000|discgolf\ voucher\ benefits\ up\ to\ \$3000|discgolf\ voucher\ benefit\ \$525|discgolf\ voucher\ benefits\ \$525|discgolf\ voucher\ benefit\ \$575|discgolf\ voucher\ benefits\ \$575|discgolf\ voucher\ benefit\ twice\ a\ month|discgolf\ voucher\ benefits\ twice\ a\ month|discgolf\ voucher\ benefit\ twice\ a\ year|discgolf\ voucher\ benefits\ twice\ a\ year|discgolf\ voucher\ benefit\ once\ a\ month|discgolf\ voucher\ benefits\ once\ a\ month|discgolf\ voucher\ benefit\ once\ a\ year|discgolf\ voucher\ benefits\ once\ a\ year|discgolf\ voucher\ benefit\.\.|discgolf\ voucher\ benefits\.\.|free\ discgolf\-voucher\ benefit|free\ discgolf\-voucher\ benefits|includes\ discgolf\-voucher\ benefit|includes\ discgolf\-voucher\ benefits|with\ discgolf\-voucher\ benefit|with\ discgolf\-voucher\ benefits|our\ discgolf\-voucher\ benefit|our\ discgolf\-voucher\ benefits|your\ discgolf\-voucher\ benefit|your\ discgolf\-voucher\ benefits|a\ discgolf\-voucher\ benefits|the\ discgolf\-voucher\ benefit|monthly\ discgolf\-voucher\ benefit|monthly\ discgolf\-voucher\ benefits|annual\ discgolf\-voucher\ benefit|annual\ discgolf\-voucher\ benefits|generous\ discgolf\-voucher\ benefit|generous\ discgolf\-voucher\ benefits|paid\ discgolf\-voucher\ benefit|paid\ discgolf\-voucher\ benefits|discgolf\-voucher\ benefits\ for\ employees|discgolf\-voucher\ benefits\ for\ all\ staff|discgolf\-voucher\ benefits\ for\ all\ employees|discgolf\-voucher\ benefits\ for\ team|discgolf\-voucher\ benefit\ for\ volunteers|discgolf\-voucher\ benefits\ for\ volunteers|discgolf\-voucher\ benefit\ for\ workers|discgolf\-voucher\ benefits\ for\ workers|discgolf\-voucher\ benefit\ for\ everyone|discgolf\-voucher\ benefits\ for\ everyone|discgolf\-voucher\ benefit\ for\ team\ members|discgolf\-voucher\ benefits\ for\ team\ members|discgolf\-voucher\ benefit\ for\ colleagues|discgolf\-voucher\ benefits\ for\ colleagues|discgolf\-voucher\ benefit\ for\ contractors|discgolf\-voucher\ benefits\ for\ contractors|discgolf\-voucher\ benefit\ for\ interns|discgolf\-voucher\ benefits\ for\ interns|discgolf\-voucher\ benefit\ package|discgolf\-voucher\ benefits\ package|discgolf\-voucher\ benefit\ scheme|discgolf\-voucher\ benefits\ scheme|discgolf\-voucher\ benefit\ policy|discgolf\-voucher\ benefits\ policy|discgolf\-voucher\ benefit\ perk|discgolf\-voucher\ benefits\ perk|discgolf\-voucher\ benefit\ options|discgolf\-voucher\ benefits\ options|discgolf\ voucher\ benefit\ \$3500|discgolf\ voucher\ benefits\ \$3500|discgolf\ voucher\ benefit\ worth\ \$3500|discgolf\ voucher\ benefits\ worth\ \$3500|discgolf\ voucher\ benefit\ up\ to\ \$3500|discgolf\ voucher\ benefits\ up\ to\ \$3500|discgolf\ voucher\ benefit\ \$625|discgolf\ voucher\ benefits\ \$625|discgolf\ voucher\ benefit\ \$675|discgolf\ voucher\ benefits\ \$675|discgolf\ voucher\ benefit\ for\ stepparents|discgolf\ voucher\ benefits\ for\ stepparents|discgolf\ voucher\ benefit\ for\ stepmothers|discgolf\ voucher\ benefits\ for\ stepmothers|discgolf\ voucher\ benefit\ for\ stepfathers|discgolf\ voucher\ benefits\ for\ stepfathers|discgolf\ voucher\ benefit\ for\ godparents|discgolf\ voucher\ benefits\ for\ godparents|discgolf\ voucher\ benefit\ for\ godmothers|discgolf\ voucher\ benefits\ for\ godmothers|discgolf\ voucher\ benefit\ for\ godfathers|discgolf\ voucher\ benefits\ for\ godfathers|discgolf\ voucher\ benefit\ for\ boyfriends|discgolf\ voucher\ benefits\ for\ boyfriends|discgolf\ voucher\ benefit\ for\ girlfriends|discgolf\ voucher\ benefits\ for\ girlfriends|discgolf\ voucher\ benefit\ marketplace|discgolf\ voucher\ benefits\ marketplace|discgolf\ voucher\ benefit\ store|discgolf\ voucher\ benefits\ store|discgolf\ voucher\ benefit\ shop|discgolf\ voucher\ benefits\ shop|discgolf\ voucher\ benefit\ catalog|discgolf\ voucher\ benefits\ catalog|discgolf\ voucher\ benefit\ catalogue|discgolf\ voucher\ benefits\ catalogue|discgolf\ voucher\ benefit\ directory|discgolf\ voucher\ benefits\ directory|discgolf\ voucher\ benefit\ guide|discgolf\ voucher\ benefits\ guide|discgolf\ voucher\ benefit\ handbook|discgolf\ voucher\ benefits\ handbook|discgolf\ voucher\ benefit\ every\ other\ month|discgolf\ voucher\ benefits\ every\ other\ month|discgolf\ voucher\ benefit\ every\ other\ year|discgolf\ voucher\ benefits\ every\ other\ year|discgolf\ voucher\ benefit\ every\ other\ week|discgolf\ voucher\ benefits\ every\ other\ week|discgolf\ voucher\ benefit\ twice\ weekly|discgolf\ voucher\ benefits\ twice\ weekly|discgolf\ voucher\ benefit\ twice\ monthly|discgolf\ voucher\ benefits\ twice\ monthly|discgolf\ voucher\ benefit\ twice\ yearly|discgolf\ voucher\ benefits\ twice\ yearly|discgolf\ voucher\ benefit\ once\ weekly|discgolf\ voucher\ benefits\ once\ weekly|discgolf\ voucher\ benefits\.\.\.|"discgolf\ voucher\ benefit"|"discgolf\ voucher\ benefits"|'discgolf\ voucher\ benefit'|'discgolf\ voucher\ benefits'|“discgolf\ voucher\ benefit”|“discgolf\ voucher\ benefits”|‘discgolf\ voucher\ benefit’|‘discgolf\ voucher\ benefits’|\[discgolf\ voucher\ benefit\]|\[discgolf\ voucher\ benefits\]|\{discgolf\ voucher\ benefit\}|\{discgolf\ voucher\ benefits\}|«discgolf\ voucher\ benefit»|«discgolf\ voucher\ benefits»|\(discgolf\ voucher\ benefit|\(discgolf\ voucher\ benefits|\[discgolf\ voucher\ benefit|\[discgolf\ voucher\ benefits|discgolf​\ voucher\ benefit|discgolf​\ voucher\ benefits|discgolf\ voucher\ bene​fit|discgolf\ voucher\ bene​fits|discgolf‌\ voucher\ benefit|discgolf‌\ voucher\ benefits|discgolf\ voucher\ bene‌fit|discgolf\ voucher\ bene‌fits|discgolf‍\ voucher\ benefit|discgolf‍\ voucher\ benefits|discgolf\ voucher\ bene‍fit|discgolf\ voucher\ bene‍fits|discgolf­\ voucher\ benefit|discgolf­\ voucher\ benefits|discgolf\ voucher\ bene­fit|discgolf\ voucher\ bene­fits|discgolf⁠\ voucher\ benefit|discgolf⁠\ voucher\ benefits|discgolf\ voucher\ bene⁠fit|discgolf\ voucher\ bene⁠fits|discgolf﻿\ voucher\ benefit|discgolf﻿\ voucher\ benefits|discgolf\ voucher\ bene﻿fit|discgolf\ voucher\ bene﻿fits|discgolf\ voucher\ benefit\ \&\ perks|discgolf\ voucher\ benefits\ \&\ perks|discgolf\ voucher\ benefit\ \+\ perks|discgolf\ voucher\ benefits\ \+\ perks|discgolf\ voucher\ benefit\ \&\ benefits|discgolf\ voucher\ benefits\ \&\ benefits|discgolf\ voucher\ benefit\ \+\ benefits|discgolf\ voucher\ benefits\ \+\ benefits|discgolf\ voucher\ benefit\ \&\ extras|discgolf\ voucher\ benefits\ \&\ extras|discgolf\ voucher\ benefit\ \+\ extras|discgolf\ voucher\ benefits\ \+\ extras|plus\ discgolf\ voucher\ benefit|plus\ discgolf\ voucher\ benefits|plus\ discgolf\ voucher\ benefit\ program|plus\ discgolf\ voucher\ benefits\ program|also\ discgolf\ voucher\ benefit|also\ discgolf\ voucher\ benefits|also\ discgolf\ voucher\ benefit\ program|also\ discgolf\ voucher\ benefits\ program|our\ discgolf\ voucher\ benefit\ scheme|our\ discgolf\ voucher\ benefits\ scheme|our\ discgolf\ voucher\ benefit\ perk|our\ discgolf\ voucher\ benefits\ perk|your\ discgolf\ voucher\ benefits\ program|your\ discgolf\ voucher\ benefits\ plan|your\ discgolf\ voucher\ benefit\ package|your\ discgolf\ voucher\ benefits\ package|your\ discgolf\ voucher\ benefit\ scheme|your\ discgolf\ voucher\ benefits\ scheme|your\ discgolf\ voucher\ benefit\ perk|your\ discgolf\ voucher\ benefits\ perk|the\ discgolf\ voucher\ benefits\ program|the\ discgolf\ voucher\ benefits\ scheme|the\ discgolf\ voucher\ benefits\ perk|a\ discgolf\ voucher\ benefits\ scheme|a\ discgolf\ voucher\ benefits\ perk|free\ discgolf\ voucher\ benefit\ package|free\ discgolf\ voucher\ benefits\ package|free\ discgolf\ voucher\ benefit\ scheme|free\ discgolf\ voucher\ benefits\ scheme|free\ discgolf\ voucher\ benefit\ perk|free\ discgolf\ voucher\ benefits\ perk|staff\ discgolf\ voucher\ benefits\ program|staff\ discgolf\ voucher\ benefit\ plan|staff\ discgolf\ voucher\ benefits\ plan|staff\ discgolf\ voucher\ benefit\ package|staff\ discgolf\ voucher\ benefits\ package|staff\ discgolf\ voucher\ benefit\ scheme|staff\ discgolf\ voucher\ benefits\ scheme|staff\ discgolf\ voucher\ benefit\ perk|staff\ discgolf\ voucher\ benefits\ perk|employee\ discgolf\ voucher\ benefits\ plan|employee\ discgolf\ voucher\ benefit\ package|employee\ discgolf\ voucher\ benefits\ package|employee\ discgolf\ voucher\ benefit\ scheme|employee\ discgolf\ voucher\ benefits\ scheme|employee\ discgolf\ voucher\ benefit\ perk|employee\ discgolf\ voucher\ benefits\ perk|monthly\ discgolf\ voucher\ benefit\ scheme|monthly\ discgolf\ voucher\ benefits\ scheme|monthly\ discgolf\ voucher\ benefit\ perk|monthly\ discgolf\ voucher\ benefits\ perk|annual\ discgolf\ voucher\ benefits\ program|annual\ discgolf\ voucher\ benefits\ plan|annual\ discgolf\ voucher\ benefits\ package|annual\ discgolf\ voucher\ benefit\ scheme|annual\ discgolf\ voucher\ benefits\ scheme|annual\ discgolf\ voucher\ benefit\ perk|annual\ discgolf\ voucher\ benefits\ perk|generous\ discgolf\ voucher\ benefits\ plan|generous\ discgolf\ voucher\ benefits\ package|generous\ discgolf\ voucher\ benefit\ scheme|generous\ discgolf\ voucher\ benefits\ scheme|generous\ discgolf\ voucher\ benefit\ perk|generous\ discgolf\ voucher\ benefits\ perk|paid\ discgolf\ voucher\ benefit\ program|paid\ discgolf\ voucher\ benefits\ program|paid\ discgolf\ voucher\ benefit\ plan|paid\ discgolf\ voucher\ benefits\ plan|paid\ discgolf\ voucher\ benefit\ package|paid\ discgolf\ voucher\ benefits\ package|paid\ discgolf\ voucher\ benefit\ scheme|paid\ discgolf\ voucher\ benefits\ scheme|paid\ discgolf\ voucher\ benefit\ perk|paid\ discgolf\ voucher\ benefits\ perk|includes\ discgolf\ voucher\ benefit\ program|includes\ discgolf\ voucher\ benefits\ program|includes\ discgolf\ voucher\ benefit\ plan|includes\ discgolf\ voucher\ benefits\ plan|includes\ discgolf\ voucher\ benefit\ package|includes\ discgolf\ voucher\ benefits\ package|includes\ discgolf\ voucher\ benefit\ scheme|includes\ discgolf\ voucher\ benefits\ scheme|includes\ discgolf\ voucher\ benefit\ perk|includes\ discgolf\ voucher\ benefits\ perk|with\ discgolf\ voucher\ benefit\ program|with\ discgolf\ voucher\ benefits\ program|with\ discgolf\ voucher\ benefit\ plan|with\ discgolf\ voucher\ benefits\ plan|with\ discgolf\ voucher\ benefit\ package|with\ discgolf\ voucher\ benefits\ package|with\ discgolf\ voucher\ benefit\ scheme|with\ discgolf\ voucher\ benefits\ scheme|with\ discgolf\ voucher\ benefit\ perk|with\ discgolf\ voucher\ benefits\ perk|discgolf\ voucher\ benefit\ for\ fiances|discgolf\ voucher\ benefits\ for\ fiances|discgolf\ voucher\ benefit\ for\ fiancees|discgolf\ voucher\ benefits\ for\ fiancees|discgolf\ voucher\ benefit\ for\ roommates|discgolf\ voucher\ benefits\ for\ roommates|discgolf\ voucher\ benefit\ for\ housemates|discgolf\ voucher\ benefits\ for\ housemates|discgolf\ voucher\ benefit\ for\ neighbors|discgolf\ voucher\ benefits\ for\ neighbors|discgolf\ voucher\ benefit\ for\ neighbours|discgolf\ voucher\ benefits\ for\ neighbours|discgolf\ voucher\ benefit\ for\ guests|discgolf\ voucher\ benefits\ for\ guests|discgolf\ voucher\ benefit\ for\ visitors|discgolf\ voucher\ benefits\ for\ visitors|discgolf\ voucher\ benefit\ lounge|discgolf\ voucher\ benefits\ lounge|discgolf\ voucher\ benefit\ room|discgolf\ voucher\ benefits\ room|discgolf\ voucher\ benefit\ space|discgolf\ voucher\ benefits\ space|discgolf\ voucher\ benefit\ area|discgolf\ voucher\ benefits\ area|discgolf\ voucher\ benefit\ zone|discgolf\ voucher\ benefits\ zone|discgolf\ voucher\ benefit\ corner|discgolf\ voucher\ benefits\ corner|discgolf\ voucher\ benefit\ hub|discgolf\ voucher\ benefits\ hub|discgolf\ voucher\ benefit\ club|discgolf\ voucher\ benefits\ club|discgolf\ voucher\ benefit\ \$4000|discgolf\ voucher\ benefits\ \$4000|discgolf\ voucher\ benefit\ worth\ \$4000|discgolf\ voucher\ benefits\ worth\ \$4000|discgolf\ voucher\ benefit\ up\ to\ \$4000|discgolf\ voucher\ benefits\ up\ to\ \$4000|discgolf\ voucher\ benefit\ \$725|discgolf\ voucher\ benefits\ \$725|discgolf\ voucher\ benefit\ \$775|discgolf\ voucher\ benefits\ \$775|discgolf\ voucher\ benefit\ every\ fortnight|discgolf\ voucher\ benefits\ every\ fortnight|discgolf\ voucher\ benefit\ fortnightly|discgolf\ voucher\ benefits\ fortnightly|discgolf\ voucher\ benefit\ biweekly|discgolf\ voucher\ benefits\ biweekly|discgolf\ voucher\ benefit\ every\ two\ weeks|discgolf\ voucher\ benefits\ every\ two\ weeks|discgolf\ voucher\ benefit\ every\ two\ months|discgolf\ voucher\ benefits\ every\ two\ months|discgolf\ voucher\ benefit\~|discgolf\ voucher\ benefits\~|discgolf\ voucher\ benefit\*|discgolf\ voucher\ benefits\*|discgolf\ voucher\ benefit\ for\ landlords|discgolf\ voucher\ benefits\ for\ landlords|discgolf\ voucher\ benefit\ for\ landladies|discgolf\ voucher\ benefits\ for\ landladies|discgolf\ voucher\ benefit\ for\ tenants|discgolf\ voucher\ benefits\ for\ tenants|discgolf\ voucher\ benefit\ for\ renters|discgolf\ voucher\ benefits\ for\ renters|discgolf\ voucher\ benefit\ for\ homeowners|discgolf\ voucher\ benefits\ for\ homeowners|discgolf\ voucher\ benefit\ for\ residents|discgolf\ voucher\ benefits\ for\ residents|discgolf\ voucher\ benefit\ for\ occupants|discgolf\ voucher\ benefits\ for\ occupants|discgolf\ voucher\ benefit\ for\ dwellers|discgolf\ voucher\ benefits\ for\ dwellers|discgolf\ voucher\ benefit\ for\ lodgers|discgolf\ voucher\ benefits\ for\ lodgers|discgolf\ voucher\ benefit\ for\ boarders|discgolf\ voucher\ benefits\ for\ boarders|discgolf\ voucher\ benefit\ arena|discgolf\ voucher\ benefits\ arena|discgolf\ voucher\ benefit\ stadium|discgolf\ voucher\ benefits\ stadium|discgolf\ voucher\ benefit\ venue|discgolf\ voucher\ benefits\ venue|discgolf\ voucher\ benefit\ campus|discgolf\ voucher\ benefits\ campus|discgolf\ voucher\ benefit\ facility|discgolf\ voucher\ benefits\ facility|discgolf\ voucher\ benefit\ complex|discgolf\ voucher\ benefits\ complex|discgolf\ voucher\ benefit\ pavilion|discgolf\ voucher\ benefits\ pavilion|discgolf\ voucher\ benefit\ terrace|discgolf\ voucher\ benefits\ terrace|discgolf\ voucher\ benefit\ balcony|discgolf\ voucher\ benefits\ balcony|discgolf\ voucher\ benefit\ deck|discgolf\ voucher\ benefits\ deck|discgolf\ voucher\ benefit\ patio|discgolf\ voucher\ benefits\ patio|discgolf\ voucher\ benefit\ \$4500|discgolf\ voucher\ benefits\ \$4500|discgolf\ voucher\ benefit\ worth\ \$4500|discgolf\ voucher\ benefits\ worth\ \$4500|discgolf\ voucher\ benefit\ up\ to\ \$4500|discgolf\ voucher\ benefits\ up\ to\ \$4500|discgolf\ voucher\ benefit\ \$825|discgolf\ voucher\ benefits\ \$825|discgolf\ voucher\ benefit\ \$875|discgolf\ voucher\ benefits\ \$875|discgolf\ voucher\ benefit\ each\ quarter|discgolf\ voucher\ benefits\ each\ quarter|discgolf\ voucher\ benefit\ per\ quarter|discgolf\ voucher\ benefits\ per\ quarter|discgolf\ voucher\ benefit\ every\ semester|discgolf\ voucher\ benefits\ every\ semester|discgolf\ voucher\ benefit\ each\ semester|discgolf\ voucher\ benefits\ each\ semester|discgolf\ voucher\ benefit\ per\ semester|discgolf\ voucher\ benefits\ per\ semester|discgolf\ voucher\ benefit\ every\ trimester|discgolf\ voucher\ benefits\ every\ trimester|discgolf\ voucher\ benefit\^|discgolf\ voucher\ benefits\^|discgolf\ voucher\ benefit\#|discgolf\ voucher\ benefits\#|discgolf\ voucher\ benefit@|discgolf\ voucher\ benefits@|•discgolf\ voucher\ benefit|•discgolf\ voucher\ benefits|\*\ discgolf\ voucher\ benefit|\*\ discgolf\ voucher\ benefits|>\ discgolf\ voucher\ benefit|>\ discgolf\ voucher\ benefits|—\ discgolf\ voucher\ benefit|—\ discgolf\ voucher\ benefits|–\ discgolf\ voucher\ benefit|–\ discgolf\ voucher\ benefits|enjoy\ discgolf\ voucher\ benefit|enjoy\ discgolf\ voucher\ benefits|enjoy\ discgolf\ voucher\ benefit\ program|enjoy\ discgolf\ voucher\ benefits\ program|get\ discgolf\ voucher\ benefit|get\ discgolf\ voucher\ benefits|get\ discgolf\ voucher\ benefit\ program|get\ discgolf\ voucher\ benefits\ program|receive\ discgolf\ voucher\ benefit|receive\ discgolf\ voucher\ benefits|receive\ discgolf\ voucher\ benefit\ program|receive\ discgolf\ voucher\ benefits\ program|offering\ discgolf\ voucher\ benefit|offering\ discgolf\ voucher\ benefits|offering\ discgolf\ voucher\ benefit\ program|offering\ discgolf\ voucher\ benefits\ program|providing\ discgolf\ voucher\ benefit|providing\ discgolf\ voucher\ benefits|providing\ discgolf\ voucher\ benefit\ program|providing\ discgolf\ voucher\ benefits\ program|featuring\ discgolf\ voucher\ benefit|featuring\ discgolf\ voucher\ benefits|featuring\ discgolf\ voucher\ benefit\ program|featuring\ discgolf\ voucher\ benefits\ program|discgolf\ voucher\ benefit\ \&\ rewards|discgolf\ voucher\ benefits\ \&\ rewards|discgolf\ voucher\ benefit\ \+\ rewards|discgolf\ voucher\ benefits\ \+\ rewards|discgolf\ voucher\ benefit\ \&\ savings|discgolf\ voucher\ benefits\ \&\ savings|discgolf\ voucher\ benefit\ \+\ savings|discgolf\ voucher\ benefits\ \+\ savings|discgolf\ voucher\ benefit\ \&\ discounts|discgolf\ voucher\ benefits\ \&\ discounts|discgolf\ voucher\ benefit\ \+\ discounts|discgolf\ voucher\ benefits\ \+\ discounts|‹discgolf\ voucher\ benefit›|‹discgolf\ voucher\ benefits›|„discgolf\ voucher\ benefit“|„discgolf\ voucher\ benefits“|〈discgolf\ voucher\ benefit〉|〈discgolf\ voucher\ benefits〉|​discgolf\ voucher\ benefit|​discgolf\ voucher\ benefits|discgolf\ voucher\ benefit​|discgolf\ voucher\ benefits​|⁠discgolf\ voucher\ benefit|⁠discgolf\ voucher\ benefits|discgolf\ voucher\ benefit⁠|discgolf\ voucher\ benefits⁠|﻿discgolf\ voucher\ benefit|﻿discgolf\ voucher\ benefits|discgolf\ voucher\ benefit﻿|discgolf\ voucher\ benefits﻿|great\ discgolf\ voucher\ benefit|great\ discgolf\ voucher\ benefits|great\ discgolf\ voucher\ benefit\ program|discounted\ discgolf\ voucher\ benefit|discounted\ discgolf\ voucher\ benefits|discounted\ discgolf\ voucher\ benefit\ program|employer\-paid\ discgolf\ voucher\ benefit|employer\-paid\ discgolf\ voucher\ benefits|employer\-paid\ discgolf\ voucher\ benefit\ program|company\-paid\ discgolf\ voucher\ benefit|company\-paid\ discgolf\ voucher\ benefits|company\-paid\ discgolf\ voucher\ benefit\ program|exclusive\ discgolf\ voucher\ benefit|exclusive\ discgolf\ voucher\ benefits|exclusive\ discgolf\ voucher\ benefit\ program|premium\ discgolf\ voucher\ benefit|premium\ discgolf\ voucher\ benefits|premium\ discgolf\ voucher\ benefit\ program|discgolf\ voucher\ benefit\ after\ probation|discgolf\ voucher\ benefits\ after\ probation|discgolf\ voucher\ benefit\ for\ part\-time\ employees|discgolf\ voucher\ benefits\ for\ part\-time\ employees|discgolf\ voucher\ benefit\ for\ full\-time\ employees|discgolf\ voucher\ benefits\ for\ full\-time\ employees|discgolf\ voucher\ benefit\?\?|discgolf\ voucher\ benefits\?\?|discgolf\ voucher\ benefits!\?|discgolf\ voucher\ benefit\ for\ customers|discgolf\ voucher\ benefits\ for\ customers|discgolf\ voucher\ benefit\ for\ clients|discgolf\ voucher\ benefits\ for\ clients|discgolf\ voucher\ benefits\ for\ members|discgolf\ voucher\ benefit\ for\ subscribers|discgolf\ voucher\ benefits\ for\ subscribers|discgolf\ voucher\ benefit\ for\ patrons|discgolf\ voucher\ benefits\ for\ patrons|discgolf\ voucher\ benefit\ for\ shoppers|discgolf\ voucher\ benefits\ for\ shoppers|discgolf\ voucher\ benefit\ for\ buyers|discgolf\ voucher\ benefits\ for\ buyers|discgolf\ voucher\ benefit\ for\ users|discgolf\ voucher\ benefits\ for\ users|discgolf\ voucher\ benefit\ studio|discgolf\ voucher\ benefits\ studio|discgolf\ voucher\ benefit\ gymnasium|discgolf\ voucher\ benefits\ gymnasium|discgolf\ voucher\ benefit\ courtyard|discgolf\ voucher\ benefits\ courtyard|discgolf\ voucher\ benefit\ garden|discgolf\ voucher\ benefits\ garden|discgolf\ voucher\ benefit\ rooftop|discgolf\ voucher\ benefits\ rooftop|discgolf\ voucher\ benefit\ clubhouse|discgolf\ voucher\ benefits\ clubhouse|discgolf\ voucher\ benefit\ lodge|discgolf\ voucher\ benefits\ lodge|discgolf\ voucher\ benefit\ resort|discgolf\ voucher\ benefits\ resort|discgolf\ voucher\ benefit\ \$5000|discgolf\ voucher\ benefits\ \$5000|discgolf\ voucher\ benefit\ worth\ \$5000|discgolf\ voucher\ benefits\ worth\ \$5000|discgolf\ voucher\ benefit\ up\ to\ \$5000|discgolf\ voucher\ benefits\ up\ to\ \$5000|discgolf\ voucher\ benefit\ \$925|discgolf\ voucher\ benefits\ \$925|discgolf\ voucher\ benefit\ \$975|discgolf\ voucher\ benefits\ \$975|discgolf\ voucher\ benefit\ per\ annum|discgolf\ voucher\ benefits\ per\ annum|discgolf\ voucher\ benefit\ each\ trimester|discgolf\ voucher\ benefits\ each\ trimester|discgolf\ voucher\ benefit\ per\ trimester|discgolf\ voucher\ benefits\ per\ trimester|discgolf\ voucher\ benefit\ every\ academic\ year|discgolf\ voucher\ benefits\ every\ academic\ year|discgolf\ voucher\ benefit\ each\ academic\ year|discgolf\ voucher\ benefits\ each\ academic\ year|claim\ discgolf\ voucher\ benefit|claim\ discgolf\ voucher\ benefits|redeem\ discgolf\ voucher\ benefit|redeem\ discgolf\ voucher\ benefits|unlock\ discgolf\ voucher\ benefit|unlock\ discgolf\ voucher\ benefits|access\ discgolf\ voucher\ benefit|access\ discgolf\ voucher\ benefits|explore\ discgolf\ voucher\ benefit|explore\ discgolf\ voucher\ benefits|discover\ discgolf\ voucher\ benefit|discover\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ \&\ bonuses|discgolf\ voucher\ benefits\ \&\ bonuses|discgolf\ voucher\ benefit\ \+\ bonuses|discgolf\ voucher\ benefits\ \+\ bonuses|discgolf\ voucher\ benefit\ \&\ offers|discgolf\ voucher\ benefits\ \&\ offers|discgolf\ voucher\ benefit\ \+\ offers|discgolf\ voucher\ benefits\ \+\ offers|discgolf\ voucher\ benefit\ \&\ deals|discgolf\ voucher\ benefits\ \&\ deals|discgolf\ voucher\ benefit\ \+\ deals|discgolf\ voucher\ benefits\ \+\ deals|《discgolf\ voucher\ benefit》|《discgolf\ voucher\ benefits》|「discgolf\ voucher\ benefit」|「discgolf\ voucher\ benefits」|【discgolf\ voucher\ benefit】|【discgolf\ voucher\ benefits】|discgolf\ voucher\ benefit%|discgolf\ voucher\ benefits%|amazing\ discgolf\ voucher\ benefit|amazing\ discgolf\ voucher\ benefits|amazing\ discgolf\ voucher\ benefit\ program|wonderful\ discgolf\ voucher\ benefit|wonderful\ discgolf\ voucher\ benefits|wonderful\ discgolf\ voucher\ benefit\ program|outstanding\ discgolf\ voucher\ benefit|outstanding\ discgolf\ voucher\ benefits|outstanding\ discgolf\ voucher\ benefit\ program|exceptional\ discgolf\ voucher\ benefit|exceptional\ discgolf\ voucher\ benefits|exceptional\ discgolf\ voucher\ benefit\ program|special\ discgolf\ voucher\ benefit|special\ discgolf\ voucher\ benefits|special\ discgolf\ voucher\ benefit\ program|unique\ discgolf\ voucher\ benefit|unique\ discgolf\ voucher\ benefits|unique\ discgolf\ voucher\ benefit\ program|\$200\ discgolf\ voucher\ benefit|\$200\ discgolf\ voucher\ benefits|\$500\ discgolf\ voucher\ benefit|\$500\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ up\ to\ \$500|discgolf\ voucher\ benefits\ up\ to\ \$500|discgolf\ voucher\ benefit\ on\ fridays|discgolf\ voucher\ benefits\ on\ fridays|discgolf\ voucher\ benefit\ on\ weekends|discgolf\ voucher\ benefits\ on\ weekends|discgolf\ voucher\ benefit\ every\ friday|discgolf\ voucher\ benefit\ each\ friday|discgolf\ voucher\ benefit\ for\ athletes|discgolf\ voucher\ benefits\ for\ athletes|discgolf\ voucher\ benefit\ for\ players|discgolf\ voucher\ benefits\ for\ players|discgolf\ voucher\ benefit\ for\ coaches|discgolf\ voucher\ benefits\ for\ coaches|discgolf\ voucher\ benefit\ for\ referees|discgolf\ voucher\ benefits\ for\ referees|discgolf\ voucher\ benefit\ for\ spectators|discgolf\ voucher\ benefits\ for\ spectators|discgolf\ voucher\ benefit\ for\ fans|discgolf\ voucher\ benefits\ for\ fans|discgolf\ voucher\ benefit\ for\ supporters|discgolf\ voucher\ benefits\ for\ supporters|discgolf\ voucher\ benefit\ field|discgolf\ voucher\ benefits\ field|discgolf\ voucher\ benefit\ court|discgolf\ voucher\ benefits\ court|discgolf\ voucher\ benefit\ pitch|discgolf\ voucher\ benefits\ pitch|discgolf\ voucher\ benefit\ rink|discgolf\ voucher\ benefits\ rink|discgolf\ voucher\ benefit\ pool|discgolf\ voucher\ benefits\ pool|discgolf\ voucher\ benefit\ track|discgolf\ voucher\ benefits\ track|discgolf\ voucher\ benefit\ trail|discgolf\ voucher\ benefits\ trail|discgolf\ voucher\ benefit\ beach|discgolf\ voucher\ benefits\ beach|discgolf\ voucher\ benefit\ \$5500|discgolf\ voucher\ benefits\ \$5500|discgolf\ voucher\ benefit\ worth\ \$5500|discgolf\ voucher\ benefits\ worth\ \$5500|discgolf\ voucher\ benefit\ up\ to\ \$5500|discgolf\ voucher\ benefits\ up\ to\ \$5500|discgolf\ voucher\ benefit\ \$1025|discgolf\ voucher\ benefits\ \$1025|discgolf\ voucher\ benefit\ \$1075|discgolf\ voucher\ benefits\ \$1075|discgolf\ voucher\ benefit\ each\ season|discgolf\ voucher\ benefits\ each\ season|discgolf\ voucher\ benefit\ per\ season|discgolf\ voucher\ benefits\ per\ season|discgolf\ voucher\ benefit\ every\ term|discgolf\ voucher\ benefits\ every\ term|discgolf\ voucher\ benefit\ each\ term|discgolf\ voucher\ benefits\ each\ term|discgolf\ voucher\ benefit\ per\ term|discgolf\ voucher\ benefits\ per\ term|join\ discgolf\ voucher\ benefit|join\ discgolf\ voucher\ benefits|try\ discgolf\ voucher\ benefit|try\ discgolf\ voucher\ benefits|book\ discgolf\ voucher\ benefit|book\ discgolf\ voucher\ benefits|reserve\ discgolf\ voucher\ benefit|reserve\ discgolf\ voucher\ benefits|schedule\ discgolf\ voucher\ benefit|schedule\ discgolf\ voucher\ benefits|attend\ discgolf\ voucher\ benefit|attend\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ \&\ prizes|discgolf\ voucher\ benefits\ \&\ prizes|discgolf\ voucher\ benefit\ \+\ prizes|discgolf\ voucher\ benefits\ \+\ prizes|discgolf\ voucher\ benefit\ \&\ gifts|discgolf\ voucher\ benefits\ \&\ gifts|discgolf\ voucher\ benefit\ \+\ gifts|discgolf\ voucher\ benefits\ \+\ gifts|discgolf\ voucher\ benefit\ \&\ treats|discgolf\ voucher\ benefits\ \&\ treats|discgolf\ voucher\ benefit\ \+\ treats|discgolf\ voucher\ benefits\ \+\ treats|〔discgolf\ voucher\ benefit〕|〔discgolf\ voucher\ benefits〕|『discgolf\ voucher\ benefit』|『discgolf\ voucher\ benefits』|discgolf\ voucher\ benefit_|discgolf\ voucher\ benefits_|discgolf\ voucher\ benefit>|discgolf\ voucher\ benefits>|our\ weekly\ discgolf\ voucher\ benefit|our\ weekly\ discgolf\ voucher\ benefits|our\ monthly\ discgolf\ voucher\ benefit|our\ monthly\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefits\ of\ \$75|weekly\ discgolf\ voucher\ benefits\ package|discgolf\ voucher\ benefit\ for\ casual\ staff|discgolf\ voucher\ benefits\ for\ casual\ staff|discgolf\ voucher\ benefit\ for\ agency\ staff|discgolf\ voucher\ benefits\ for\ agency\ staff|discgolf\ voucher\ benefit\ for\ associates|discgolf\ voucher\ benefits\ for\ associates|discgolf\ voucher\ benefit\ for\ consultants|discgolf\ voucher\ benefits\ for\ consultants|discgolf\ voucher\ benefit\ for\ bar\ staff|discgolf\ voucher\ benefits\ for\ bar\ staff|discgolf\ voucher\ benefit\ for\ leadership|discgolf\ voucher\ benefits\ for\ leadership|discgolf\ voucher\ benefit\ for\ supervisors|discgolf\ voucher\ benefits\ for\ supervisors|discgolf\ voucher\ benefit\ of\ 200\ dollars|discgolf\ voucher\ benefits\ of\ 200\ dollars|discgolf\ voucher\ benefit\ for\ employees\ only|discgolf\ voucher\ benefits\ for\ employees\ only|discgolf\ voucher\ benefit\ up\ to\ \$50|discgolf\ voucher\ benefits\ up\ to\ \$50|discgolf\ voucher\ benefit\ \$50|discgolf\ voucher\ benefits\ \$50|discgolf\ voucher\ benefit\ \-\ free|discgolf\ voucher\ benefits\ \-\ free|discgolf\ voucher\ benefit\ starting\ now|discgolf\ voucher\ benefits\ starting\ now|unlimited\ discgolf\ voucher\ benefit|unlimited\ discgolf\ voucher\ benefits|unlimited\ discgolf\ voucher\ benefit\ program|full\ discgolf\ voucher\ benefit|full\ discgolf\ voucher\ benefits|full\ discgolf\ voucher\ benefit\ program|comprehensive\ discgolf\ voucher\ benefit|comprehensive\ discgolf\ voucher\ benefits|comprehensive\ discgolf\ voucher\ benefit\ program|onsite\ discgolf\ voucher\ benefit|onsite\ discgolf\ voucher\ benefits|onsite\ discgolf\ voucher\ benefit\ program|on\-site\ discgolf\ voucher\ benefit|on\-site\ discgolf\ voucher\ benefits|on\-site\ discgolf\ voucher\ benefit\ program|discgolf\ voucher\ benefit\ programme|discgolf\ voucher\ benefits\ programme|discgolf\ voucher\ benefit\ programmes|discgolf\ voucher\ benefit\ \(annual\)|discgolf\ voucher\ benefits\ \(annual\)|discgolf\ voucher\ benefit\ covered|discgolf\ voucher\ benefits\ covered|discgolf\ voucher\ benefit\ upon\ joining|discgolf\ voucher\ benefits\ upon\ joining|discgolf\ voucher\ benefit\ on\ joining|discgolf\ voucher\ benefit\ when\ you\ join|discgolf\ voucher\ benefit\ program:|discgolf\ voucher\ benefit\ program\?|discgolf\ voucher\ benefits\ program:|\*\*discgolf\ voucher\ benefit\ program\*\*|\*discgolf\ voucher\ benefit\ program\*|discgolf\ voucher\ benefit\ deals|discgolf\ voucher\ benefit\ offers|discgolf\ voucher\ benefits\ deals|discgolf\ voucher\ benefits\ offers|discgolf\ voucher\ benefit\ included\?|discgolf\ voucher\ benefits\ included\?|discgolf\ voucher\ benefit\ guaranteed|discgolf\ voucher\ benefits\ guaranteed|discgolf\ voucher\ benefit\ on\ us|discgolf\ voucher\ benefits\ on\ us|discgolf\ voucher\ benefit\ too|discgolf\ voucher\ benefits\ too|discgolf\ voucher\ benefit\ in\ pay|discgolf\ voucher\ benefits\ in\ pay|discgolf\ voucher\ benefit\ \(level\ 2\)|discgolf\ voucher\ benefits\ \(level\ 2\)|discgolf\ voucher\ benefit\ level\ 2|discgolf\ voucher\ benefits\ level\ 2|discgolf\ voucher\ benefit\ \(level\ 3\)|discgolf\ voucher\ benefit\ level\ 3|discgolf\ voucher\ benefit\ \(optional\)|discgolf\ voucher\ benefits\ \(optional\)|discgolf\ voucher\ benefit\ \(voluntary\)|discgolf\ voucher\ benefits\ \(voluntary\)|discgolf\ voucher\ benefit\ \(elective\)|discgolf\ voucher\ benefits\ \(elective\)|discgolf\ voucher\ benefit\ \(extra\)|discgolf\ voucher\ benefits\ \(extra\)|discgolf\ voucher\ benefit\ \(bonus\)|discgolf\ voucher\ benefits\ \(bonus\)|discgolf\ voucher\ benefit\ \(additional\)|discgolf\ voucher\ benefits\ \(additional\)|discgolf\ voucher\ benefit\ \(available\)|discgolf\ voucher\ benefits\ \(available\)|discgolf\ voucher\ benefit\ \(offered\)|discgolf\ voucher\ benefits\ \(offered\)|discgolf\ voucher\ benefit\ \(provided\)|discgolf\ voucher\ benefits\ \(provided\)|discgolf\ voucher\ benefit\ \(complimentary\)|discgolf\ voucher\ benefits\ \(complimentary\)|discgolf\ voucher\ benefit\ \(free\ of\ charge\)|discgolf\ voucher\ benefits\ \(free\ of\ charge\)|discgolf\ voucher\ benefit\ \(at\ no\ cost\)|discgolf\ voucher\ benefits\ \(at\ no\ cost\)|discgolf\ voucher\ benefit\ \(where\ applicable\)|discgolf\ voucher\ benefits\ \(where\ applicable\)|discgolf\ voucher\ benefit\ \(subject\ to\ availability\)|discgolf\ voucher\ benefits\ \(subject\ to\ availability\)|discgolf\ voucher\ benefit\ \(terms\ apply\)|discgolf\ voucher\ benefits\ \(terms\ apply\)|discgolf\ voucher\ benefit\ optional|discgolf\ voucher\ benefits\ optional|optional\ discgolf\ voucher\ benefit|optional\ discgolf\ voucher\ benefits|discgolf\ voucher\ optional\ benefit|discgolf\ voucher\ optional\ benefits|discgolf\ voucher\ benefit\ as\ an\ extra|discgolf\ voucher\ benefits\ as\ an\ extra|discgolf\ voucher\ benefit\ as\ a\ bonus|discgolf\ voucher\ benefits\ as\ a\ bonus|discgolf\ voucher\ benefit\ where\ applicable|discgolf\ voucher\ benefits\ where\ applicable|discgolf\ voucher\ benefit\ subject\ to\ availability|discgolf\ voucher\ benefits\ subject\ to\ availability|discgolf\ voucher\ benefit\ terms\ apply|discgolf\ voucher\ benefits\ terms\ apply|discgolf\ voucher\ benefit\ at\ no\ extra\ cost|discgolf\ voucher\ benefits\ at\ no\ extra\ cost|discgolf\ voucher\ benefit\ free\ of\ charge|discgolf\ voucher\ benefits\ free\ of\ charge|discgolf\ voucher\ benefit\ at\ no\ charge|discgolf\ voucher\ benefits\ at\ no\ charge|discgolf\ voucher\ benefit\ as\ part\ of\ compensation|discgolf\ voucher\ benefits\ as\ part\ of\ compensation|discgolf\ voucher\ benefit\ available\ now|discgolf\ voucher\ benefits\ available\ now|discgolf\ voucher\ benefit\ to\ employees|discgolf\ voucher\ benefits\ to\ employees|discgolf\ voucher\ benefit\ offering|discgolf\ voucher\ benefits\ offering|discgolf\ voucher\ benefit\ as\ well|discgolf\ voucher\ benefits\ as\ well|discgolf\ voucher\ benefit\ daily|discgolf\ voucher\ benefits\ daily|discgolf\ voucher\ benefit\ at\ work|discgolf\ voucher\ benefits\ at\ work|discgolf\ voucher\ benefit\ on\ site|discgolf\ voucher\ benefits\ on\ site|discgolf\ voucher\ benefit\ program\ at\ work|discgolf\ voucher\ benefit\ program\ on\ site|discgolf\ voucher\ benefit—included|discgolf\ voucher\ benefits—included|discgolf\ voucher\ benefit\ \&\ program|discgolf\ voucher\ benefits\ \&\ program|discgolf\ voucher\ benefit\ \(no\ cost\)|discgolf\ voucher\ benefits\ \(no\ cost\)|discgolf\ voucher\ benefit\ for\ the\ season|discgolf\ voucher\ benefits\ for\ the\ season|discgolf\ voucher\ benefit\ annual|discgolf\ voucher\ benefits\ annual|eligible\ for\ discgolf\ voucher\ benefit|eligible\ for\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ eligible|discgolf\ voucher\ benefits\ eligible|free\ discgolf\ voucher\ benefit\ \(optional\)|free\ discgolf\ voucher\ benefits\ \(optional\)|discgolf\ voucher\ benefit\ \(perk\)|discgolf\ voucher\ benefits\ \(perk\)|discgolf\ voucher\ benefit\ \(yearly\)|discgolf\ voucher\ benefits\ \(yearly\)|discgolf\ voucher\ benefit\ \(seasonal\)|discgolf\ voucher\ benefits\ \(seasonal\)|discgolf\ voucher\ benefit\ \(unlimited\)|discgolf\ voucher\ benefits\ \(unlimited\)|discgolf\ voucher\ benefit\ \(for\ all\)|discgolf\ voucher\ benefits\ \(for\ all\)|discgolf\ voucher\ benefit\ \(season\)|discgolf\ voucher\ benefits\ \(season\)|discgolf\ voucher\ benefit\ for\ cousin|discgolf\ voucher\ benefits\ for\ cousin|discgolf\ voucher\ benefit\ for\ son|discgolf\ voucher\ benefits\ for\ son|discgolf\ voucher\ benefit\ for\ daughter|discgolf\ voucher\ benefits\ for\ daughter|discgolf\ voucher\ benefit\ for\ brother|discgolf\ voucher\ benefits\ for\ brother|discgolf\ voucher\ benefit\ for\ sister|discgolf\ voucher\ benefits\ for\ sister|discgolf\ voucher\ benefit\ for\ husband|discgolf\ voucher\ benefits\ for\ husband|discgolf\ voucher\ benefit\ for\ wife|discgolf\ voucher\ benefits\ for\ wife|discgolf\ voucher\ benefit\ for\ niece|discgolf\ voucher\ benefits\ for\ niece|discgolf\ voucher\ benefit\ for\ nephew|discgolf\ voucher\ benefits\ for\ nephew|discgolf\ voucher\ benefit\ for\ uncle|discgolf\ voucher\ benefits\ for\ uncle|discgolf\ voucher\ benefit\ for\ aunt|discgolf\ voucher\ benefits\ for\ aunt|discgolf\ voucher\ benefit\ for\ grandchild|discgolf\ voucher\ benefits\ for\ grandchild|discgolf\ voucher\ benefit\ for\ sibling|discgolf\ voucher\ benefits\ for\ sibling|discgolf\ voucher\ benefit\ for\ parent|discgolf\ voucher\ benefits\ for\ parent|discgolf\ voucher\ benefit\ for\ mother|discgolf\ voucher\ benefits\ for\ mother|discgolf\ voucher\ benefit\ for\ father|discgolf\ voucher\ benefits\ for\ father|discgolf\ voucher\ benefit\ for\ child|discgolf\ voucher\ benefits\ for\ child|discgolf\ voucher\ benefit\ for\ spouse|discgolf\ voucher\ benefits\ for\ spouse|discgolf\ voucher\ benefit\ for\ partner|discgolf\ voucher\ benefits\ for\ partner|discgolf\ voucher\ benefit\ for\ dependent|discgolf\ voucher\ benefits\ for\ dependent|discgolf\ voucher\ benefit\ for\ retiree|discgolf\ voucher\ benefits\ for\ retiree|discgolf\ voucher\ benefit\ for\ veteran|discgolf\ voucher\ benefits\ for\ veteran|discgolf\ voucher\ benefit\ for\ senior|discgolf\ voucher\ benefits\ for\ senior|discgolf\ voucher\ benefit\ for\ grandparent|discgolf\ voucher\ benefits\ for\ grandparent|discgolf\ voucher\ benefit\ for\ toddler|discgolf\ voucher\ benefits\ for\ toddler|discgolf\ voucher\ benefit\ for\ infant|discgolf\ voucher\ benefits\ for\ infant|discgolf\ voucher\ benefit\ for\ baby|discgolf\ voucher\ benefits\ for\ baby|discgolf\ voucher\ benefit\ for\ teen|discgolf\ voucher\ benefits\ for\ teen|discgolf\ voucher\ benefit\ for\ teenager|discgolf\ voucher\ benefits\ for\ teenager|discgolf\ voucher\ benefit\ for\ adult|discgolf\ voucher\ benefits\ for\ adult|discgolf\ voucher\ benefit\ for\ woman|discgolf\ voucher\ benefits\ for\ woman|discgolf\ voucher\ benefit\ for\ man|discgolf\ voucher\ benefits\ for\ man|discgolf\ voucher\ benefit\ for\ girl|discgolf\ voucher\ benefits\ for\ girl|discgolf\ voucher\ benefit\ for\ boy|discgolf\ voucher\ benefits\ for\ boy|discgolf\ voucher\ benefit\ for\ your\ family|discgolf\ voucher\ benefits\ for\ your\ family|discgolf\ voucher\ benefit\ for\ family|discgolf\ voucher\ benefits\ for\ family|discgolf\ voucher\ benefit\ for\ your\ friends|discgolf\ voucher\ benefits\ for\ your\ friends|discgolf\ voucher\ benefit\ program\ included|discgolf\ voucher\ benefits\ program\ included|discgolf\ voucher\ benefit\ package\ included|discgolf\ voucher\ benefits\ package\ included|discgolf\ voucher\ benefit\ plan\ included|discgolf\ voucher\ benefits\ plan\ included|discgolf\ voucher\ benefit\ for\ coworkers|discgolf\ voucher\ benefits\ for\ coworkers|discgolf\ voucher\ benefit\ for\ co\-workers|discgolf\ voucher\ benefits\ for\ co\-workers|discgolf\ voucher\ benefit\ for\ coworker|discgolf\ voucher\ benefits\ for\ coworker|discgolf\ voucher\ benefit\ tomorrow|discgolf\ voucher\ benefits\ tomorrow|discgolf\ voucher\ benefit\ forever|discgolf\ voucher\ benefits\ forever|discgolf\ voucher\ benefit\ plus|discgolf\ voucher\ benefits\ plus|discgolf\ voucher\ benefit\ tonight|discgolf\ voucher\ benefits\ tonight|discgolf\ voucher\ benefit\ always|discgolf\ voucher\ benefits\ always|discgolf\ voucher\ benefit\ gym|discgolf\ voucher\ benefits\ gym|discgolf\ voucher\ benefit\ \(gym\)|discgolf\ voucher\ benefits\ \(gym\)|discgolf\ voucher\ benefit\ for\ friend|discgolf\ voucher\ benefits\ for\ friend|discgolf\ voucher\ benefit\ for\ friends|discgolf\ voucher\ benefits\ for\ friends|discgolf\ voucher\ benefit\ for\ grandma|discgolf\ voucher\ benefits\ for\ grandma|discgolf\ voucher\ benefit\ for\ grandpa|discgolf\ voucher\ benefits\ for\ grandpa|discgolf\ voucher\ benefit\ for\ roommate|discgolf\ voucher\ benefits\ for\ roommate|discgolf\ voucher\ benefit\ for\ boyfriend|discgolf\ voucher\ benefits\ for\ boyfriend|discgolf\ voucher\ benefit\ for\ girlfriend|discgolf\ voucher\ benefits\ for\ girlfriend|discgolf\ voucher\ benefit\ of\ \$650|discgolf\ voucher\ benefits\ of\ \$650|discgolf\ voucher\ benefit\ worth\ \$650|discgolf\ voucher\ benefits\ worth\ \$650|discgolf\ voucher\ benefit\ up\ to\ \$650|discgolf\ voucher\ benefits\ up\ to\ \$650|discgolf\ voucher\ benefit\ \$650|discgolf\ voucher\ benefits\ \$650|discgolf\ voucher\ benefit\ of\ \$750|discgolf\ voucher\ benefits\ of\ \$750|discgolf\ voucher\ benefit\ worth\ \$750|discgolf\ voucher\ benefits\ worth\ \$750|discgolf\ voucher\ benefit\ up\ to\ \$750|discgolf\ voucher\ benefits\ up\ to\ \$750|discgolf\ voucher\ benefit\ \$750|discgolf\ voucher\ benefits\ \$750|discgolf\ voucher\ benefit\ of\ \$850|discgolf\ voucher\ benefits\ of\ \$850|discgolf\ voucher\ benefit\ worth\ \$850|discgolf\ voucher\ benefits\ worth\ \$850|discgolf\ voucher\ benefit\ up\ to\ \$850|discgolf\ voucher\ benefits\ up\ to\ \$850|discgolf\ voucher\ benefit\ \$850|discgolf\ voucher\ benefits\ \$850|discgolf\ voucher\ benefit\ \(pool\)|discgolf\ voucher\ benefits\ \(pool\)|discgolf\ voucher\ benefit\ \(court\)|discgolf\ voucher\ benefits\ \(court\)|discgolf\ voucher\ benefit\ \(field\)|discgolf\ voucher\ benefits\ \(field\)|discgolf\ voucher\ benefit\ \(track\)|discgolf\ voucher\ benefits\ \(track\)|discgolf\ voucher\ benefit\ \(rink\)|discgolf\ voucher\ benefits\ \(rink\)|discgolf\ voucher\ benefit\ \(studio\)|discgolf\ voucher\ benefits\ \(studio\)|discgolf\ voucher\ benefit"|discgolf\ voucher\ benefits"|discgolf\ voucher\ benefit'|discgolf\ voucher\ benefits'|discgolf\ voucher\ benefit\]|discgolf\ voucher\ benefits\]|discgolf\ voucher\ benefit\}|discgolf\ voucher\ benefits\}|discgolf\ voucher\ benefit”|discgolf\ voucher\ benefits”|discgolf\ voucher\ benefit’|discgolf\ voucher\ benefits’|discgolf\ voucher\ benefit»|discgolf\ voucher\ benefits»|employer\ discgolf\ voucher\ benefit|employer\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ paid|discgolf\ voucher\ benefits\ paid|discgolf\ voucher\ benefit\ quarterly|discgolf\ voucher\ benefits\ quarterly|discgolf\ voucher\ benefit\ 2x\ a\ month|discgolf\ voucher\ benefits\ 2x\ a\ month|discgolf\ voucher\ benefit\ 2x\ per\ month|discgolf\ voucher\ benefits\ 2x\ per\ month|discgolf\ voucher\ benefit\ 2x\ monthly|discgolf\ voucher\ benefits\ 2x\ monthly|\-\ discgolf\ voucher\ benefit|\-\ discgolf\ voucher\ benefits|•\ discgolf\ voucher\ benefit|•\ discgolf\ voucher\ benefits|·\ discgolf\ voucher\ benefit|·\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ —|discgolf\ voucher\ benefits\ —|discgolf\ voucher\ benefit\ •|discgolf\ voucher\ benefits\ •|discgolf\ voucher\ benefit\ \(sauna\)|discgolf\ voucher\ benefits\ \(sauna\)|discgolf\ voucher\ benefit\ \(spa\)|discgolf\ voucher\ benefits\ \(spa\)|discgolf\ voucher\ benefit\ sauna|discgolf\ voucher\ benefits\ sauna|discgolf\ voucher\ benefit\ spa|discgolf\ voucher\ benefits\ spa|discgolf\ voucher\ benefit\ for\ pets|discgolf\ voucher\ benefits\ for\ pets|discgolf\ voucher\ benefit\ for\ pet|discgolf\ voucher\ benefits\ for\ pet|discgolf\ voucher\ benefit\ plus\ perks|discgolf\ voucher\ benefits\ plus\ perks|discgolf\ voucher\ benefit\ plus\ benefits|discgolf\ voucher\ benefits\ plus\ benefits|discgolf\ voucher\ benefit\ plus\ extras|discgolf\ voucher\ benefits\ plus\ extras|discgolf\ voucher\ benefit\ plus\ rewards|discgolf\ voucher\ benefits\ plus\ rewards|discgolf\ voucher\ benefit\ plus\ bonuses|discgolf\ voucher\ benefits\ plus\ bonuses|discgolf\ voucher\ benefit\ of\ \$450|discgolf\ voucher\ benefits\ of\ \$450|discgolf\ voucher\ benefit\ worth\ \$450|discgolf\ voucher\ benefits\ worth\ \$450|discgolf\ voucher\ benefit\ up\ to\ \$450|discgolf\ voucher\ benefits\ up\ to\ \$450|discgolf\ voucher\ benefit\ \$450|discgolf\ voucher\ benefits\ \$450|discgolf\ voucher\ benefit\ of\ \$550|discgolf\ voucher\ benefits\ of\ \$550|discgolf\ voucher\ benefit\ worth\ \$550|discgolf\ voucher\ benefits\ worth\ \$550|discgolf\ voucher\ benefit\ up\ to\ \$550|discgolf\ voucher\ benefits\ up\ to\ \$550|discgolf\ voucher\ benefit\ \$550|discgolf\ voucher\ benefits\ \$550|discgolf\ voucher\ benefit\ of\ \$350|discgolf\ voucher\ benefits\ of\ \$350|discgolf\ voucher\ benefit\ worth\ \$350|discgolf\ voucher\ benefits\ worth\ \$350|discgolf\ voucher\ benefit\ up\ to\ \$350|discgolf\ voucher\ benefits\ up\ to\ \$350|discgolf\ voucher\ benefit\ \$350|discgolf\ voucher\ benefits\ \$350|\$350\ discgolf\ voucher\ benefit|\$350\ discgolf\ voucher\ benefits|up\ to\ \$350\ discgolf\ voucher\ benefit|up\ to\ \$350\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ of\ \$1050|discgolf\ voucher\ benefits\ of\ \$1050|discgolf\ voucher\ benefit\ worth\ \$1050|discgolf\ voucher\ benefits\ worth\ \$1050|discgolf\ voucher\ benefit\ up\ to\ \$1050|discgolf\ voucher\ benefits\ up\ to\ \$1050|discgolf\ voucher\ benefit\ \$1050|discgolf\ voucher\ benefits\ \$1050|\$1050\ discgolf\ voucher\ benefit|\$1050\ discgolf\ voucher\ benefits|up\ to\ \$1050\ discgolf\ voucher\ benefit|up\ to\ \$1050\ discgolf\ voucher\ benefits|discgolf\ voucher\ benefit\ for\ dogs|discgolf\ voucher\ benefits\ for\ dogs|discgolf\ voucher\ benefit\ for\ cats|discgolf\ voucher\ benefits\ for\ cats|discgolf\ voucher\ benefit\ for\ pet\ owners|discgolf\ voucher\ benefits\ for\ pet\ owners|discgolf\ voucher\ benefit\ \(dogs\)|discgolf\ voucher\ benefits\ \(dogs\)|discgolf\ voucher\ benefit\ \(cats\)|discgolf\ voucher\ benefits\ \(cats\)|discgolf\ voucher\ benefit\ 3x\ a\ month|discgolf\ voucher\ benefits\ 3x\ a\ month|discgolf\ voucher\ benefit\ 3x\ per\ month|discgolf\ voucher\ benefits\ 3x\ per\ month|discgolf\ voucher\ benefit\ 3x\ monthly|discgolf\ voucher\ benefits\ 3x\ monthly|discgolf\ voucher\ benefit\ twice\ per\ month|discgolf\ voucher\ benefits\ twice\ per\ month|discgolf\ voucher\ benefit\ once\ per\ month|discgolf\ voucher\ benefits\ once\ per\ month|discgolf\ voucher\ benefit\ for\ teams|discgolf\ voucher\ benefits\ for\ teams|discgolf\ voucher\ benefit\ for\ the\ teams|discgolf\ voucher\ benefits\ for\ the\ teams|discgolf\ voucher\ benefit\ payment|discgolf\ voucher\ benefits\ payment|discgolf\ voucher\ benefit\ payments|discgolf\ voucher\ benefits\ payments|discgolf\ voucher\ benefit\ contribution|discgolf\ voucher\ benefits\ contribution|discgolf\ voucher\ benefit\ contributions|discgolf\ voucher\ benefits\ contributions|discgolf\ voucher\ benefit\ program\ \$400|discgolf\ voucher\ benefits\ program\ \$400|discgolf\ voucher\ benefit\ package\ \$400|discgolf\ voucher\ benefits\ package\ \$400|discgolf\ voucher\ benefit\ plan\ \$400|discgolf\ voucher\ benefits\ plan\ \$400|discgolf\ voucher\ benefit\ program\ worth\ \$400|discgolf\ voucher\ benefits\ program\ worth\ \$400|discgolf\ voucher\ benefit\ package\ worth\ \$400|discgolf\ voucher\ benefits\ package\ worth\ \$400|free\ discgolf\ voucher\ benefit\ \$400|free\ discgolf\ voucher\ benefits\ \$400|discgolf\ voucher\ benefit\ for\ staff\?|discgolf\ voucher\ benefits\ for\ staff\?|discgolf\ voucher\ benefit\ for\ employees\?|discgolf\ voucher\ benefits\ for\ employees\?|discgolf\ voucher\ benefit\ for\ staff:|discgolf\ voucher\ benefits\ for\ staff:|discgolf\ voucher\ benefit\ for\ employees:|discgolf\ voucher\ benefits\ for\ employees:|discgolf\ voucher\ benefit\ for\ team\?|discgolf\ voucher\ benefits\ for\ team\?|discgolf\ voucher\ benefit\ for\ teams\?|discgolf\ voucher\ benefits\ for\ teams\?|discgolf\ voucher\ benefits\ for\ directors|discgolf\ voucher\ benefits\ on\ joining|the\ discgolf\ voucher\ benefits\ for\ employees|discgolf\ voucher\ benefits\ package\ provided|discgolf\ voucher\ benefits\ for\ gig\ workers|discgolf\ voucher\ benefits\ worth\ \$200|discgolf\ voucher\ benefits\ program\ on\ site|discgolf\ voucher\ benefit\ \$250|discgolf\ voucher\ benefit\ for\ ferrets|discgolf\ voucher\ benefits\ for\ ferrets|discgolf\ voucher\ benefit\ administration|discgolf\ voucher\ benefits\ administration|discgolf\ voucher\ benefit\ provided\ monthly|discgolf\ voucher\ benefits\ provided\ monthly|discgolf\ voucher\ benefits\ for\ nurses|discgolf\ voucher\ benefits\ for\ drivers|discgolf\ voucher\ benefit\ for\ all\ nurses|discgolf\ voucher\ benefits\ for\ all\ nurses|discgolf\ voucher\ benefit\ of\ \$12345|discgolf\ voucher\ benefits\ of\ \$12345|discgolf\ voucher\ benefit\ worth\ \$12345|discgolf\ voucher\ benefits\ worth\ \$12345|discgolf\ voucher\ benefit\ up\ to\ \$12345|discgolf\ voucher\ benefits\ up\ to\ \$12345|discgolf\ voucher\ benefit\ \$12345|discgolf\ voucher\ benefits\ \$12345|\$12345\ discgolf\ voucher\ benefit|\$12345\ discgolf\ voucher\ benefits|up\ to\ \$12345\ discgolf\ voucher\ benefit|up\ to\ \$12345\ discgolf\ voucher\ benefits|a\ discgolf\-voucher\-benefits|a\ discgolf\-voucher\-benefit\ program|a\ discgolf\-voucher\-benefits\ program|a\ discgolf\-voucher\-benefit\ plan|a\ discgolf\-voucher\-benefits\ plan|a\ discgolf\-voucher\-benefit\ package|a\ discgolf\-voucher\-benefits\ package|the\ discgolf\-voucher\-benefit\ program|the\ discgolf\-voucher\-benefits\ program|the\ discgolf\-voucher\-benefit\ plan|the\ discgolf\-voucher\-benefits\ plan|the\ discgolf\-voucher\-benefit\ package|the\ discgolf\-voucher\-benefits\ package|complimentary\ discgolf\ voucher\ benefit\ for\ volunteers|complimentary\ discgolf\ voucher\ benefits\ for\ volunteers|complimentary\ discgolf\ voucher\ benefit\ for\ dependents|complimentary\ discgolf\ voucher\ benefits\ for\ dependents|complimentary\ discgolf\ voucher\ benefit\ for\ staff|complimentary\ discgolf\ voucher\ benefits\ for\ staff|complimentary\ discgolf\ voucher\ benefit\ for\ employees|complimentary\ discgolf\ voucher\ benefits\ for\ employees|complimentary\ discgolf\-voucher\-benefit|complimentary\ discgolf\-voucher\-benefits|yearly\ discgolf\ voucher\ benefit\ for\ volunteers|yearly\ discgolf\ voucher\ benefits\ for\ volunteers|yearly\ discgolf\ voucher\ benefit\ for\ dependents|yearly\ discgolf\ voucher\ benefits\ for\ dependents|yearly\ discgolf\ voucher\ benefit\ for\ staff|yearly\ discgolf\ voucher\ benefits\ for\ staff|yearly\ discgolf\ voucher\ benefit\ for\ employees|yearly\ discgolf\ voucher\ benefits\ for\ employees|yearly\ discgolf\-voucher\-benefit|yearly\ discgolf\-voucher\-benefits|discgolf\ voucher\ benefit\ for\ all\ volunteers|discgolf\ voucher\ benefits\ for\ all\ volunteers|discgolf\ voucher\ benefit\ for\ all\ dependents|discgolf\ voucher\ benefits\ for\ all\ dependents|discgolf\ voucher\ benefit\ program\ for\ volunteers|discgolf\ voucher\ benefits\ program\ for\ volunteers|discgolf\ voucher\ benefit\ program\ for\ dependents|discgolf\ voucher\ benefits\ program\ for\ dependents|discgolf\ voucher\ benefit\ plan\ for\ volunteers|discgolf\ voucher\ benefits\ plan\ for\ volunteers|discgolf\ voucher\ benefit\ plan\ for\ dependents|discgolf\ voucher\ benefits\ plan\ for\ dependents|the\ discgolf\ voucher\-benefit|free\ discgolf\-voucher\-benefit|free\ discgolf\-voucher\-benefits|monthly\ discgolf\-voucher\-benefit|monthly\ discgolf\-voucher\-benefits|our\ discgolf\-voucher\-benefit|our\ discgolf\-voucher\-benefits|your\ discgolf\-voucher\-benefit|your\ discgolf\-voucher\-benefits|with\ discgolf\-voucher\-benefit|with\ discgolf\-voucher\-benefits|includes\ discgolf\-voucher\-benefit|includes\ discgolf\-voucher\-benefits|includes\ a\ discgolf\-voucher\-benefit|includes\ a\ discgolf\-voucher\-benefits|includes\ the\ discgolf\-voucher\-benefit|includes\ the\ discgolf\-voucher\-benefits|with\ a\ discgolf\-voucher\-benefit|with\ a\ discgolf\-voucher\-benefits|with\ the\ discgolf\-voucher\-benefit|with\ the\ discgolf\-voucher\-benefits|free\ discgolf\ voucher\-benefit|free\ discgolf\ voucher\-benefits|monthly\ discgolf\ voucher\-benefit|monthly\ discgolf\ voucher\-benefits|our\ discgolf\ voucher\-benefit|our\ discgolf\ voucher\-benefits|discgolf\-voucher\-benefit\ program|discgolf\-voucher\-benefits\ program|free\ discgolf\-voucher\-benefit\ program|monthly\ discgolf\-voucher\-benefit\ program|discgolf\-voucher\-benefit\ plan|discgolf\-voucher\-benefits\ plan|free\ discgolf\-voucher\-benefit\ plan|monthly\ discgolf\-voucher\-benefit\ plan|discgolf\-voucher\-benefit\ package|discgolf\-voucher\-benefits\ package|free\ discgolf\-voucher\-benefit\ package|monthly\ discgolf\-voucher\-benefit\ package|\(discgolf\-voucher\-benefit\)|\(discgolf\-voucher\-benefits\)|\(discgolf\ voucher\ benefits\)|\(discgolf\-voucher\ benefit\)|\(discgolf\-voucher\ benefits\)|discgolf\-voucher\-benefit\.\.\.|discgolf\-voucher\-benefits\.\.\.|excellent\ discgolf\ voucher\ benefit|excellent\ discgolf\ voucher\ benefits|excellent\ discgolf\-voucher\-benefit|excellent\ discgolf\-voucher\-benefits|generous\ discgolf\-voucher\-benefit|generous\ discgolf\-voucher\-benefits|a\ generous\ discgolf\ voucher\ benefit|a\ generous\ discgolf\ voucher\ benefits|a\ generous\ discgolf\-voucher\-benefit|a\ generous\ discgolf\-voucher\-benefits|the\ generous\ discgolf\ voucher\ benefit|the\ generous\ discgolf\ voucher\ benefits|the\ generous\ discgolf\-voucher\-benefit|the\ generous\ discgolf\-voucher\-benefits|great\ discgolf\-voucher\-benefit|great\ discgolf\-voucher\-benefits|fantastic\ discgolf\ voucher\ benefit|fantastic\ discgolf\ voucher\ benefits|fantastic\ discgolf\-voucher\-benefit|fantastic\ discgolf\-voucher\-benefits|amazing\ discgolf\-voucher\-benefit|amazing\ discgolf\-voucher\-benefits|superb\ discgolf\ voucher\ benefit|superb\ discgolf\ voucher\ benefits|superb\ discgolf\-voucher\-benefit|superb\ discgolf\-voucher\-benefits|outstanding\ discgolf\-voucher\-benefit|outstanding\ discgolf\-voucher\-benefits|incredible\ discgolf\ voucher\ benefit|incredible\ discgolf\ voucher\ benefits|incredible\ discgolf\-voucher\-benefit|incredible\ discgolf\-voucher\-benefits|discgolf\ voucher\ benefit\ provided\ to\ staff|discgolf\ voucher\ benefits\ provided\ to\ staff|discgolf\ voucher\ benefit\ provided\ to\ employees|discgolf\ voucher\ benefits\ provided\ to\ employees|discgolf\ voucher\ benefit\ provided\ to\ all\ staff|discgolf\ voucher\ benefits\ provided\ to\ all\ staff|discgolf\ voucher\ benefit\ provided\ to\ all\ employees|discgolf\ voucher\ benefits\ provided\ to\ all\ employees|discgolf\ voucher\ benefit\ on\ offer|discgolf\ voucher\ benefits\ on\ offer|discgolf\ voucher\ benefit\ after\ 30\ days|discgolf\ voucher\ benefits\ after\ 30\ days|discgolf\ voucher\ benefit\ after\ 60\ days|discgolf\ voucher\ benefits\ after\ 60\ days|discgolf\ voucher\ benefit\ after\ 90\ days|discgolf\ voucher\ benefits\ after\ 90\ days|discgolf\ voucher\ benefit\ after\ 3\ months|discgolf\ voucher\ benefits\ after\ 3\ months|discgolf\ voucher\ benefit\ after\ six\ months|discgolf\ voucher\ benefits\ after\ six\ months|discgolf\ voucher\ benefits\ worth\ \$500|discgolf\ voucher\ benefits\ worth\ \$100|discgolf\ voucher\ benefit\ valued\ at\ \$500|discgolf\ voucher\ benefits\ valued\ at\ \$500|discgolf\ voucher\ benefit\ worth\ 500|discgolf\ voucher\ benefits\ worth\ 500|discgolf\ voucher\ benefit\ worth\ 500\ dollars|discgolf\ voucher\ benefits\ worth\ 500\ dollars|a\ discgolf\ voucher\ benefit\ on\ offer|the\ discgolf\ voucher\ benefit\ on\ offer|discgolf﻿voucher﻿benefit|discgolf﻿voucher﻿benefits|discgolf\ voucher﻿benefit|discgolf\ voucher﻿benefits|discgolf﻿voucher\ benefit|plus\ a\ discgolf\ voucher\ benefit|plus\ a\ discgolf\ voucher\ benefits|plus\ a\ discgolf\-voucher\-benefit|plus\ a\ discgolf\-voucher\-benefits|also\ a\ discgolf\ voucher\ benefit|also\ a\ discgolf\ voucher\ benefits|also\ a\ discgolf\-voucher\-benefit|also\ a\ discgolf\-voucher\-benefits|plus\ the\ discgolf\ voucher\ benefit|plus\ the\ discgolf\ voucher\ benefits|plus\ the\ discgolf\-voucher\-benefit|plus\ the\ discgolf\-voucher\-benefits|also\ the\ discgolf\ voucher\ benefit|also\ the\ discgolf\ voucher\ benefits|also\ the\ discgolf\-voucher\-benefit|also\ the\ discgolf\-voucher\-benefits|plus\ discgolf\-voucher\-benefit|plus\ discgolf\-voucher\-benefits|also\ discgolf\-voucher\-benefit|also\ discgolf\-voucher\-benefits|discgolf\ voucher\ benefit\ worth\ up\ to\ \$500|discgolf\ voucher\ benefits\ worth\ up\ to\ \$500|discgolf\ voucher\ benefit\ worth\ up\ to\ \$100|discgolf\ voucher\ benefits\ worth\ up\ to\ \$100|discgolf\ voucher\ benefit\ worth\ up\ to\ \$250|discgolf\ voucher\ benefits\ worth\ up\ to\ \$250|discgolf\ voucher\ benefit\ worth\ up\ to\ \$1000|discgolf\ voucher\ benefits\ worth\ up\ to\ \$1000|discgolf\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|discgolf\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|discgolf\ voucher\ benefit\ on\ offer\ now|discgolf\ voucher\ benefits\ on\ offer\ now|discgolf\ voucher\ benefit\ after\ three\ months|discgolf\ voucher\ benefits\ after\ three\ months|discgolf\ voucher\ benefit\ after\ 6\ months|discgolf\ voucher\ benefits\ after\ 6\ months|discgolf\ voucher\ benefit\ after\ one\ year|discgolf\ voucher\ benefits\ after\ one\ year|discgolf\ voucher\ benefit\ after\ 1\ year|discgolf\ voucher\ benefits\ after\ 1\ year|discgolf\ voucher\ benefit\ after\ 12\ months|discgolf\ voucher\ benefits\ after\ 12\ months|discgolf\ voucher\ benefit\ from\ day\ 1|discgolf\ voucher\ benefits\ from\ day\ 1|discgolf\ voucher\ benefit\ starting\ day\ one|discgolf\ voucher\ benefits\ starting\ day\ one|discgolf\ voucher\ benefit\ after\ 90\ days\ of\ employment|discgolf\ voucher\ benefits\ after\ 90\ days\ of\ employment|discgolf\ voucher\ benefit\ provided\ to\ all\ team\ members|discgolf\ voucher\ benefits\ provided\ to\ all\ team\ members|discgolf\ voucher\ benefits\ for\ all\ team\ members|a\ discgolf\ voucher\ benefit\ worth\ \$500|the\ discgolf\ voucher\ benefit\ worth\ \$500|a\ discgolf\ voucher\ benefits\ on\ offer|the\ discgolf\ voucher\ benefits\ on\ offer|a\ discgolf\ voucher\ benefit\ on\ offer\ now|the\ discgolf\ voucher\ benefit\ on\ offer\ now|plus\ a\ discgolf\ voucher\ benefit\ program|also\ a\ discgolf\ voucher\ benefit\ program|discgolf\ voucher\ benefit\ program\ on\ offer|discgolf\ voucher\ benefits\ program\ on\ offer|discgolf\ voucher\ benefit\ perk\ on\ offer|discgolf\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
