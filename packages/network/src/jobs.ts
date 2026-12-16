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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footbag\ ticket\ benefit|footbag\ ticket\ benefit\ program|footbag\ ticket\ provided\ benefit|footbag\ ticket\ allowance\ benefit|footbag\ ticket\ stipend\ benefit|footbag\ ticket\ coverage\ benefit|footbag\ ticket\ perk\ benefit\ program|footbag\ ticket\ access\ benefit\ program|footbag\ ticket\ benefit\ provided|employee\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\ program\ provided|footbag\ ticket\ benefits|footbag\ ticket\ benefit\ included|footbag\ ticket\ benefit\ package|includes\ footbag\ ticket\ benefit|free\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\-program|footbag\-ticket\ benefit\-program|footbag\ ticket\ benefit\ plan|footbag\ ticket\ benefit\ offered|footbag\ ticket\ benefits\ program|footbag\ ticket\-benefit|footbag\-ticket\ benefit|footbag\-ticket\-benefit|footbag\ ticket\-benefit\ program|footbag\ ticket\ benefits\ package|employee\ footbag\ ticket\ benefits|footbag\ ticket\ benefits\ included|footbag\-ticket\ benefits|footbag\ ticket\ benefits\ plan|footbag\ ticket\ benefits\ offered|includes\ footbag\ ticket\ benefits|free\ footbag\ ticket\ benefits|a\ footbag\ ticket\ benefit|the\ footbag\ ticket\ benefit|\(footbag\ ticket\ benefit\)|footbag\ ticket\ benefit\?|footbag\ ticket\ benefit:|footbag\ ticket\ benefits\ program\ provided|footbag–ticket\ benefit|a\ footbag\ ticket\ benefits|the\ footbag\ ticket\ benefits|free\ footbag\ ticket\ benefits\ program|includes\ footbag\ ticket\ benefit\ program|free\ footbag\ ticket\ benefit\ program|footbag\ ticket\ benefit\ available|footbag\ ticket\ benefits\ available|employee\ footbag\ ticket\ benefits\ program|our\ footbag\ ticket\ benefit|with\ footbag\ ticket\ benefit|footbag\ ticket–benefit|footbag\ ticket\ benefit\ for\ employees|footbag\ ticket\ benefits\ for\ employees|footbag\ ticket\ benefit\ for\ all\ employees|footbag\ ticket\ benefit\ for\ staff|footbag\ ticket\ benefits\ for\ staff|footbag\ ticket\ benefit\ for\ all\ staff|footbag\ ticket\ benefits\ for\ all\ staff|footbag—ticket\ benefit|footbag\ ticket—benefit|footbag—ticket\ benefits|footbag\ ticket—benefits|footbag–ticket\ benefits|footbag\ ticket–benefits|footbag\ ticket\-benefits|footbag\-ticket\-benefits|footbag\ ticket\-benefits\ program|footbag\-ticket\ benefits\ program|footbag\ ticket\ benefits\ for\ all\ employees|footbag\-ticket\ benefit\ program|footbag\-ticket\ benefit\ plan|footbag\-ticket\ benefits\ plan|footbag\ ticket\ benefit\ programs|footbag\ ticket\ benefits\ programs|footbag\ ticket\ benefits\-program|footbag–ticket\ benefit\ program|footbag—ticket\ benefit\ program|a\ footbag\ ticket\ benefit\ program|the\ footbag\ ticket\ benefit\ program|a\ footbag\ ticket\ benefits\ program|footbag–ticket–benefit|footbag–ticket–benefits|footbag—ticket—benefit|footbag\ ticket\ benefit\ for\ team|footbag\ ticket\ benefits\ for\ team|footbag\ ticket\ benefit\ for\ the\ team|footbag\ ticket\ benefits\ for\ the\ team|including\ footbag\ ticket\ benefit|including\ footbag\ ticket\ benefits|includes\ a\ footbag\ ticket\ benefit|includes\ the\ footbag\ ticket\ benefit|including\ a\ footbag\ ticket\ benefit|including\ the\ footbag\ ticket\ benefit|your\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\ packages|footbag\ ticket\ benefit\ plans|footbag\ ticket\ benefits\ packages|footbag\ ticket\ benefits\ plans|footbag\ ticket\ benefit\ for\ everyone|footbag\ ticket\ benefits\ for\ everyone|footbag\ ticket\ benefit\ for\ members|footbag\ ticket\ benefit\ for\ workers|footbag—ticket—benefits|footbag\ ticket\ benefit\ for\ team\ members|footbag\ ticket\ benefits\ for\ team\ members|footbag\ ticket\ benefit\ for\ colleagues|footbag\ ticket\ benefits\ for\ colleagues|footbag\ ticket\ benefit\ for\ teammates|footbag\ ticket\ benefits\ for\ teammates|footbag\ ticket\ benefits\ for\ workers|footbag\ ticket\ benefit\ for\ all\ workers|footbag\ ticket\ benefit\ for\ personnel|footbag\ ticket\ benefits\ for\ personnel|footbag\ ticket\ benefits\ for\ all\ workers|footbag\ ticket\ benefit\ for\ all\ teammates|footbag\ ticket\ benefit\ for\ all\ personnel|footbag\ ticket\ benefits\ for\ all\ members|footbag\ ticket\ benefit\ for\ all\ members|footbag\ ticket\ benefit\ program\ for\ employees|footbag\ ticket\ benefits\ program\ for\ employees|footbag\ ticket\ benefit\ plan\ for\ staff|footbag\ ticket\ benefits\ plan\ for\ staff|footbag\ ticket\ benefit\ program\ for\ staff|footbag\ ticket\ benefit\ plan\ for\ employees|footbag\ ticket\ benefits\ program\ for\ staff|footbag\ ticket\ benefits\ plan\ for\ employees|footbag\ ticket\ benefit\ for\ our\ staff|footbag\ ticket\ benefits\ for\ our\ staff|footbag\ ticket\ benefit\ for\ our\ team|footbag\ ticket\ benefits\ for\ our\ team|footbag\ ticket\ benefit\ for\ our\ employees|employee\ footbag\ ticket\ benefit\ program|employee\ footbag\ ticket\ benefit\ plan|employees\ footbag\ ticket\ benefit\ program|staff\ footbag\ ticket\ benefit\ program|monthly\ footbag\ ticket\ benefit|monthly\ footbag\ ticket\ benefits|monthly\ footbag\ ticket\ benefit\ program|monthly\ footbag\ ticket\ benefits\ program|monthly\ footbag\ ticket\ benefit\ plan|monthly\ footbag\ ticket\ benefits\ plan|free\ footbag\ ticket\ benefit\ plan|free\ footbag\ ticket\ benefits\ plan|footbag\ ticket\ benefit\ plan\ provided|footbag\ ticket\ benefits\ plan\ provided|footbag\ ticket\ benefit\ package\ provided|our\ footbag\ ticket\ benefits|footbag\-ticket\ benefit\ for\ staff|footbag\-ticket\ benefits\ for\ staff|footbag\-ticket\ benefit\ for\ employees|footbag\-ticket\ benefit\ for\ team|footbag\-ticket\ benefit\ for\ all\ employees|footbag\-ticket\ benefit\ for\ all\ staff|footbag\ ticket\ benefit\ for\ contractors|footbag\ ticket\ benefits\ for\ contractors|footbag\ ticket\ benefit\ scheme|footbag\ ticket\ benefits\ scheme|a\ footbag\-ticket\-benefit|a\ footbag\-ticket\ benefit|a\ footbag\ ticket\-benefit|the\ footbag\-ticket\-benefit|the\ footbag\-ticket\ benefits|the\ footbag\ ticket\-benefits|the\ footbag\-ticket\-benefits|footbag\-ticket\ benefits\ programs|footbag\-ticket\-benefits\ programs|footbag\ ticket\-benefits\ programs|annual\ footbag\ ticket\ benefit|annual\ footbag\ ticket\ benefits|annual\ footbag\ ticket\ benefit\ program|annual\ footbag\ ticket\ benefit\ plan|footbag\ ticket\ benefit\ for\ interns|footbag\ ticket\ benefits\ for\ interns|footbag\ ticket\ benefit\ program\ for\ interns|generous\ footbag\ ticket\ benefit|generous\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ for\ you|footbag\ ticket\ benefits\ for\ you|with\ a\ footbag\ ticket\ benefit|with\ a\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ program\ for\ team|footbag\ ticket\ benefits\ program\ for\ team|footbag\ ticket\ benefit\ plan\ for\ team|footbag\ ticket\ benefits\ plan\ for\ team|footbag\ ticket\ benefit\ program\ for\ the\ team|footbag\ ticket\ benefit\ plan\ for\ the\ team|footbag\ ticket\ benefit\ program\ for\ our\ team|footbag\ ticket\ benefit\ plan\ for\ our\ team|footbag\ ticket\ benefit\ package\ for\ team|footbag\ ticket\ benefits\ package\ for\ team|footbag\ ticket\ benefit\ programs\ for\ team|footbag\ ticket\ benefit\ plans\ for\ team|footbag\ ticket\ benefit\ for\ new\ hires|footbag\ ticket\ benefits\ for\ new\ hires|footbag\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ footbag\ ticket\ benefit|quarterly\ footbag\ ticket\ benefits|quarterly\ footbag\ ticket\ benefit\ program|quarterly\ footbag\ ticket\ benefit\ plan|footbag\ tickets\ benefit|footbag\ tickets\ benefits|footbag\ ticket\ benefit\ monthly|footbag\ ticket\ benefits\ monthly|wellness\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\.\.\.|footbag\ ticket\ benefit\ program\ for\ all\ employees|footbag\ ticket\ benefit\ plan\ for\ all\ staff|footbag\ ticket\ benefit\ package\ for\ employees|footbag\ ticket\ benefit\ program\ for\ contractors|footbag\ ticket\ benefit\ scheme\ for\ employees|footbag\ ticket\ benefit\ for\ all\ team\ members|footbag\ ticket\ benefit\ available\ for\ employees|footbag\ ticket\ benefit\ included\ for\ staff|footbag\ ticket\ benefit\ stipend|footbag\ ticket\ benefit\ of\ \$100|footbag\ ticket\ benefits\ program\ for\ all\ employees|footbag\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ footbag\ ticket\ benefit|free\ monthly\ footbag\ ticket\ benefits|monthly\ free\ footbag\ ticket\ benefit|free\ weekly\ footbag\ ticket\ benefit|free\ annual\ footbag\ ticket\ benefit|free\ quarterly\ footbag\ ticket\ benefit|weekly\ footbag\ ticket\ benefit|weekly\ footbag\ ticket\ benefits|daily\ footbag\ ticket\ benefit|daily\ footbag\ ticket\ benefits|generous\ footbag\ ticket\ benefit\ program|generous\ footbag\ ticket\ benefits\ program|generous\ footbag\ ticket\ benefit\ plan|generous\ footbag\ ticket\ benefit\ package|monthly\ footbag\ ticket\ benefit\ package|monthly\ footbag\ ticket\ benefits\ package|annual\ footbag\ ticket\ benefit\ package|quarterly\ footbag\ ticket\ benefit\ package|weekly\ footbag\ ticket\ benefit\ package|monthly\ footbag\ ticket\ stipend\ benefit|footbag\ ticket\ benefit\ entitlement|footbag\ ticket\ benefits\ entitlement|footbag\ ticket\ benefit\ offer|footbag\ ticket\ benefits\ offer|footbag\ ticket\ benefit\ perk|footbag\ ticket\ benefits\ perk|footbag\ ticket\ benefit\ available\ for\ staff|footbag\ ticket\ benefit\ \(included\)|footbag\ ticket\ benefits\ \(included\)|free\ footbag\ ticket\ benefit\ for\ staff|free\ footbag\ ticket\ benefits\ for\ staff|free\ footbag\ ticket\ benefit\ for\ employees|free\ footbag\ ticket\ benefits\ for\ employees|free\ footbag\ ticket\ benefit\ for\ team|free\ footbag\ ticket\ benefit\ for\ all\ staff|free\ footbag\ ticket\ benefit\ for\ our\ staff|free\ footbag\ ticket\ benefit\ for\ our\ team|our\ footbag\ ticket\ benefit\ program|our\ footbag\ ticket\ benefits\ program|our\ footbag\ ticket\ benefit\ plan|our\ footbag\ ticket\ benefits\ plan|our\ footbag\ ticket\ benefit\ package|our\ footbag\ ticket\ benefits\ package|your\ footbag\ ticket\ benefit\ program|your\ footbag\ ticket\ benefit\ plan|footbag\ ticket\ benefit\ for\ remote\ staff|footbag\ ticket\ benefits\ for\ remote\ staff|footbag\ ticket\ benefit\ for\ remote\ employees|footbag\ ticket\ benefits\ for\ remote\ employees|footbag\ ticket\ benefit\ for\ remote\ team|footbag\ ticket\ benefit\ for\ remote\ workers|footbag\ ticket\ benefit\ for\ remote\ team\ members|remote\ footbag\ ticket\ benefit|remote\ footbag\ ticket\ benefits|remote\ footbag\ ticket\ benefit\ program|footbag\ ticket\ benefit\ for\ hybrid\ staff|footbag\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\ for\ on\-site\ staff|staff\ footbag\ ticket\ benefit|staff\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ schemes|footbag\ ticket\ benefits\ schemes|footbag\ ticket\ benefit\ of\ \$50|footbag\ ticket\ benefits\ of\ \$50|footbag\ ticket\ benefit\ of\ \$25|footbag\ ticket\ benefit\ of\ \$200|monthly\ free\ footbag\ ticket\ benefits|free\ monthly\ footbag\ ticket\ benefit\ program|with\ footbag\ ticket\ benefits|with\ the\ footbag\ ticket\ benefit|with\ the\ footbag\ ticket\ benefits|our\ footbag\ ticket\ benefit\ for\ staff|our\ footbag\ ticket\ benefits\ for\ staff|our\ footbag\ ticket\ benefit\ for\ employees|our\ footbag\ ticket\ benefit\ for\ team|your\ footbag\ ticket\ benefit\ for\ staff|footbag\ ticket\ benefits\ provided|footbag\ ticket\ benefit\ provided\ for\ staff|weekly\ footbag\ ticket\ benefit\ program|weekly\ footbag\ ticket\ benefits\ program|weekly\ footbag\ ticket\ benefit\ plan|daily\ footbag\ ticket\ benefit\ program|footbag\ ticket\ benefit\ for\ part\-timers|footbag\ ticket\ benefits\ for\ part\-timers|footbag\ ticket\ benefit\ for\ part\-time\ staff|footbag\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ footbag\ ticket\ benefit|complimentary\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ for\ vendors|footbag\ ticket\ benefits\ for\ vendors|footbag\ ticket\ benefit\ onsite|footbag\ ticket\ benefits\ onsite|footbag\ ticket\ benefit\ on\-site|footbag\ ticket\ benefit\ for\ seasonal\ staff|footbag\ ticket\ benefits\ for\ seasonal\ staff|footbag\ ticket\ benefit\ for\ temporary\ staff|footbag\ ticket\ benefits\ for\ temporary\ staff|footbag\ ticket\ benefit\ for\ contract\ staff|footbag\ ticket\ benefits\ for\ contract\ staff|footbag\ ticket\ benefits\ for\ on\-site\ staff|footbag\ ticket\ benefits\ for\ on\-site\ employees|footbag\ ticket\ benefits\ for\ hybrid\ staff|footbag\ ticket\ benefits\ for\ hybrid\ employees|footbag\ ticket\ benefit\ for\ hybrid\ team|footbag\ ticket\ benefits\ for\ hybrid\ team|footbag\ ticket\ benefits\ for\ remote\ workers|footbag\ ticket\ benefit\ for\ on\-site\ team|footbag\ ticket\ benefits\ for\ on\-site\ team|footbag\ ticket\ benefit\ for\ on\-site\ workers|footbag\ ticket\ benefits\ for\ on\-site\ workers|footbag\ ticket\ benefit\ included\ for\ everyone|footbag\ ticket\ benefits\ included\ for\ everyone|footbag\ ticket\ benefit\ \(free\)|footbag\ ticket\ benefits\ \(free\)|footbag\ ticket\ benefit\ for\ seasonal\ employees|footbag\ ticket\ benefit\ for\ temporary\ employees|seasonal\ footbag\ ticket\ benefit|temporary\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\ for\ seasonal\ workers|footbag\ ticket\ benefits\ for\ seasonal\ workers|footbag\ ticket\ benefit\ for\ contract\ workers|footbag\ ticket\ benefits\ for\ contract\ workers|footbag\ ticket\ benefit\ for\ hybrid\ workers|footbag\ ticket\ benefits\ for\ hybrid\ workers|footbag\ ticket\ benefit\ options|footbag\ ticket\ benefits\ options|footbag\ ticket\ benefit\ option|footbag\ ticket\ benefit\ for\ volunteers|footbag\ ticket\ benefits\ for\ volunteers|footbag\ ticket\ benefits\?|footbag\ ticket\ benefits:|footbag\ ticket\ benefits\.|footbag\ ticket\ benefits!|footbag\ ticket\ benefits\)|footbag\ ticket\ benefit\ included\ for\ all|employees\ footbag\ ticket\ benefit|employees\ footbag\ ticket\ benefits|a\ footbag\ ticket\ benefit\ for\ employees|a\ footbag\ ticket\ benefit\ for\ staff|the\ footbag\ ticket\ benefit\ for\ employees|the\ footbag\ ticket\ benefit\ for\ staff|footbag\ ticket\ benefit\ for\ the\ whole\ team|footbag\ ticket\ benefits\ for\ the\ whole\ team|footbag\ ticket\ benefit\ for\ everybody|footbag\ ticket\ benefits\ for\ everybody|paid\ footbag\ ticket\ benefit|paid\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ reimbursement|footbag\ ticket\ benefits\ reimbursement|footbag\ ticket\ benefit\ for\ new\ staff|footbag\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ footbag\ ticket\ benefit|includes\ generous\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\ for\ new\ employees|footbag\ ticket\ benefits\ for\ new\ employees|footbag\ ticket\ benefit\ for\ all|footbag\ ticket\ benefits\ for\ all|footbag\ ticket\ benefit\ for\ the\ staff|footbag\ ticket\ benefits\ for\ the\ staff|footbag\ ticket\ benefit\ for\ the\ employees|footbag\ ticket\ benefits\ for\ the\ employees|footbag\ ticket\ benefit\ for\ people|footbag\ ticket\ benefits\ for\ people|footbag\ ticket\ benefit\ for\ the\ office|footbag\ ticket\ benefits\ for\ the\ office|offers\ footbag\ ticket\ benefit|offers\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ at\ no\ cost|footbag\ ticket\ benefits\ at\ no\ cost|footbag\ ticket\ benefit\ annually|footbag\ ticket\ benefits\ annually|footbag\ ticket\ benefit\ yearly|footbag\ ticket\ benefits\ yearly|footbag\ ticket\ benefit\ for\ staff\ members|footbag\ ticket\ benefits\ for\ staff\ members|footbag\ ticket\ benefit\ of\ \$75|footbag\ ticket\ benefit\ of\ \$150|footbag\ ticket\ benefit\ of\ \$1000|yearly\ footbag\ ticket\ benefit|yearly\ footbag\ ticket\ benefits|we\ offer\ a\ footbag\ ticket\ benefit|we\ offer\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\ applies|footbag\ ticket\ benefits\ apply|footbag\ ticket\ benefit\ eligibility|footbag\ ticket\ benefits\ eligibility|footbag\ ticket\ benefit\ for\ freelancers|footbag\ ticket\ benefits\ for\ freelancers|footbag\ ticket\ benefit\ for\ gig\ workers|footbag\ ticket\ benefit\ for\ shift\ workers|footbag\ ticket\ benefit\ for\ night\ staff|footbag\ ticket\ benefit\ for\ weekend\ staff|footbag\ ticket\ benefit\ for\ hourly\ staff|footbag\ ticket\ benefit\ for\ managers|footbag\ ticket\ benefit\ for\ directors|footbag\ ticket\ benefit\ for\ drivers|footbag\ ticket\ benefit\ for\ nurses|footbag\ ticket\ benefit\ for\ trainees|footbag\ ticket\ benefit\ for\ part\-time\ workers|footbag\ ticket\ benefits\ for\ part\-time\ workers|footbag\ ticket\ benefit\ for\ full\-time\ workers|footbag\ ticket\ benefits\ for\ full\-time\ workers|footbag\ ticket\ benefit\ for\ our\ contractors|footbag\ ticket\ benefits\ for\ our\ contractors|footbag\ ticket\ benefit\ of\ \$250|footbag\ ticket\ benefit\ of\ \$300|footbag\ ticket\ benefit\ worth\ \$100|footbag\ ticket\ benefit\ worth\ \$500|footbag\ ticket\ benefit\ up\ to\ \$100|footbag\ ticket\ benefits\ up\ to\ \$100|footbag\ ticket\ benefit\ \(monthly\)|footbag\ ticket\ benefits\ \(monthly\)|footbag\ ticket\ benefit\ \(remote\)|footbag\ ticket\ benefit\ \(for\ employees\)|footbag\ ticket\ benefit\ subsidy|footbag\ ticket\ benefit\ discount|footbag\ ticket\ benefit\ voucher|subsidized\ footbag\ ticket\ benefit|subsidized\ footbag\ ticket\ benefits|company\ footbag\ ticket\ benefit|company\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ –\ program|footbag\ ticket\ benefit\ –\ included|footbag\ ticket\ benefit!!|footbag\ ticket\ benefits!!|footbag\ ticket\ benefit!\?|footbag\ ticket\ benefit\ for\ students|footbag\ ticket\ benefits\ for\ students|footbag\ ticket\ benefit\ for\ learners|footbag\ ticket\ benefits\ for\ learners|footbag\ ticket\ benefit\ for\ pupils|footbag\ ticket\ benefit\ for\ teachers|footbag\ ticket\ benefit\ for\ parents|footbag\ ticket\ benefit\ for\ graduates|footbag\ ticket\ benefit\ for\ alumni|footbag\ ticket\ benefit\ for\ a\ student|student\ footbag\ ticket\ benefit|student\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ credit|footbag\ ticket\ benefits\ credit|footbag\ ticket\ benefit\ credits|footbag\ ticket\ benefit\ worth\ \$250|footbag\ ticket\ benefits\ worth\ \$250|footbag\ ticket\ benefit\ worth\ \$50|footbag\ ticket\ benefit\ worth\ \$200|footbag\ ticket\ benefit\ worth\ \$75|footbag\ ticket\ benefit\ worth\ \$150|footbag\ ticket\ benefit\ of\ \$500|footbag\ ticket\ benefits\ of\ \$500|footbag\ ticket\ benefit\ up\ to\ \$250|footbag\ ticket\ benefits\ up\ to\ \$250|footbag\ ticket\ benefit\ allowance|footbag\ ticket\ benefits\ allowance|footbag\ ticket\ benefit\ cashback|footbag\ ticket\ benefit\ rebate|footbag\ ticket\ benefit\ refund|footbag\ ticket\ benefit\-programs|footbag\ ticket\ benefits\-programs|footbag\ ticket\ benefit\-plans|footbag\ ticket\ benefit\-packages|footbag\ ticket\ benefit–program|footbag\ ticket\ benefit–programs|footbag\ ticket\ benefit–plan|footbag\ ticket\ benefit–plans|footbag\ ticket\ benefit–package|footbag\ ticket\ benefit–packages|footbag\ ticket\ benefits–program|footbag\ ticket\ benefits–programs|footbag\ ticket\ benefit—program|footbag\ ticket\ benefit—programs|footbag\ ticket\ benefit—plan|footbag\ ticket\ benefit—package|footbag\ ticket\ benefit\ \(staff\)|footbag\ ticket\ benefits\ \(staff\)|footbag\ ticket\ benefit\ \(employees\)|footbag\ ticket\ benefit\ \(team\)|footbag\ ticket\ benefit\ \(all\ staff\)|footbag\ ticket\ benefit\ \(everyone\)|footbag\ ticket\ benefit\ \(for\ staff\)|no\ footbag\ ticket\ benefit|no\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ policy|footbag\ ticket\ benefits\ policy|footbag\ ticket\ benefit\ policies|footbag\ ticket\ benefits–plan|footbag\ ticket\ benefits–plans|footbag\ ticket\ benefits–package|footbag\ ticket\ benefits–packages|footbag\ ticket\ benefits—program|footbag\ ticket\ benefits—programs|footbag\ ticket\ benefits—plan|footbag\ ticket\ benefits—plans|footbag\ ticket\ benefits—package|footbag\ ticket\ benefits—packages|footbag\ ticket\ benefit—plans|footbag\ ticket\ benefit—packages|footbag\ ticket\ benefit\-perk|footbag\ ticket\ benefit\-perks|footbag\ ticket\ benefits\-perk|footbag\ ticket\ benefit\-scheme|footbag\ ticket\ benefit\-schemes|footbag\ ticket\ benefit\-option|footbag\ ticket\ benefit\-options|footbag\ ticket\ benefit\-policy|footbag\ ticket\ benefit\-policies|footbag\ ticket\ benefit\-entitlement|footbag\ ticket\ benefit\-reimbursement|footbag\ ticket\ benefit\-stipend|footbag\ ticket\ benefit\-allowance|a\ footbag\ ticket\ benefit\ plan|a\ footbag\ ticket\ benefit\ plans|a\ footbag\ ticket\ benefit\ package|a\ footbag\ ticket\ benefit\ packages|a\ footbag\ ticket\ benefits\ plan|a\ footbag\ ticket\ benefits\ package|a\ footbag\ ticket\ benefit\ perk|a\ footbag\ ticket\ benefit\ scheme|a\ footbag\ ticket\ benefit\ policy|the\ footbag\ ticket\ benefit\ plan|the\ footbag\ ticket\ benefit\ package|the\ footbag\ ticket\ benefits\ plan|the\ footbag\ ticket\ benefits\ package|the\ footbag\ ticket\ benefit\ perk|the\ footbag\ ticket\ benefit\ scheme|footbag\ ticket\ benefit\ today|footbag\ ticket\ benefits\ today|footbag\ ticket\ benefit\ now|footbag\ ticket\ benefits\ now|footbag\ ticket\ benefit\ plan\ today|footbag\ ticket\ benefit\ program\ today|footbag\ ticket\ benefit\ of\ \$400|footbag\ ticket\ benefits\ of\ \$400|footbag\ ticket\ benefit\ worth\ \$400|footbag\ ticket\ benefits\ worth\ \$400|footbag\ ticket\ benefit\ up\ to\ \$400|footbag\ ticket\ benefits\ up\ to\ \$400|footbag\ ticket\ benefit\ of\ \$600|footbag\ ticket\ benefits\ of\ \$600|footbag\ ticket\ benefit\ worth\ \$600|footbag\ ticket\ benefits\ worth\ \$600|footbag\ ticket\ benefit\ up\ to\ \$600|footbag\ ticket\ benefits\ up\ to\ \$600|footbag\ ticket\ benefit\ of\ \$800|footbag\ ticket\ benefits\ of\ \$800|footbag\ ticket\ benefit\ worth\ \$800|footbag\ ticket\ benefits\ worth\ \$800|footbag\ ticket\ benefit\ up\ to\ \$800|footbag\ ticket\ benefits\ up\ to\ \$800|footbag\ ticket\ benefit\ for\ dads|footbag\ ticket\ benefits\ for\ dads|footbag\ ticket\ benefit\ for\ fathers|footbag\ ticket\ benefits\ for\ fathers|footbag\ ticket\ benefits\ for\ parents|footbag\ ticket\ benefit\ for\ crew|footbag\ ticket\ benefits\ for\ crew|footbag\ ticket\ benefit\ for\ aides|footbag\ ticket\ benefits\ for\ aides|footbag\ ticket\ benefit\ for\ temps|footbag\ ticket\ benefits\ for\ temps|footbag\ ticket\ benefit\ for\ helpers|footbag\ ticket\ benefits\ for\ helpers|footbag\ ticket\ benefit\ for\ apprentices|footbag\ ticket\ benefits\ for\ apprentices|footbag\ ticket\ benefit\ for\ applicants|footbag\ ticket\ benefits\ for\ applicants|footbag\ ticket\ benefit\ for\ candidates|footbag\ ticket\ benefits\ for\ candidates|footbag\ ticket\ benefit\ for\ executives|footbag\ ticket\ benefits\ for\ executives|footbag\ ticket\ benefit\ bonus|footbag\ ticket\ benefits\ bonus|footbag\ ticket\ benefit\ grant|footbag\ ticket\ benefits\ grant|footbag\ ticket\ benefit\ points|footbag\ ticket\ benefits\ points|footbag\ ticket\ benefit\ reward|footbag\ ticket\ benefits\ reward|footbag\ ticket\ benefit\ coverage|footbag\ ticket\ benefits\ coverage|footbag\ ticket\ benefit\ fund|footbag\ ticket\ benefits\ fund|footbag\ ticket\ benefit\ support|footbag\ ticket\ benefits\ support|additional\ footbag\ ticket\ benefit|additional\ footbag\ ticket\ benefits|extra\ footbag\ ticket\ benefit|extra\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ \$400|footbag\ ticket\ benefits\ \$400|footbag\ ticket\ benefit\ \$600|footbag\ ticket\ benefits\ \$600|footbag\ ticket\ benefit\ \$800|footbag\ ticket\ benefits\ \$800|footbag\ ticket\ benefit\ \$900|footbag\ ticket\ benefits\ \$900|footbag\ ticket\ benefit\ of\ \$900|footbag\ ticket\ benefits\ of\ \$900|footbag\ ticket\ benefit\ worth\ \$900|footbag\ ticket\ benefits\ worth\ \$900|footbag\ ticket\ benefit\ up\ to\ \$900|footbag\ ticket\ benefits\ up\ to\ \$900|footbag\ ticket\ benefit\ for\ moms|footbag\ ticket\ benefits\ for\ moms|footbag\ ticket\ benefit\ for\ mothers|footbag\ ticket\ benefits\ for\ mothers|footbag\ ticket\ benefit\ for\ kids|footbag\ ticket\ benefits\ for\ kids|footbag\ ticket\ benefit\ for\ children|footbag\ ticket\ benefits\ for\ children|footbag\ ticket\ benefit\ for\ seniors|footbag\ ticket\ benefits\ for\ seniors|footbag\ ticket\ benefit\ for\ retirees|footbag\ ticket\ benefits\ for\ retirees|footbag\ ticket\ benefit\ for\ veterans|footbag\ ticket\ benefits\ for\ veterans|footbag\ ticket\ benefit\ for\ spouses|footbag\ ticket\ benefits\ for\ spouses|footbag\ ticket\ benefit\ for\ partners|footbag\ ticket\ benefits\ for\ partners|footbag\ ticket\ benefit\ for\ families|footbag\ ticket\ benefits\ for\ families|footbag\ ticket\ benefit\ for\ dependents|footbag\ ticket\ benefits\ for\ dependents|footbag\ ticket\ benefit\ card|footbag\ ticket\ benefits\ card|footbag\ ticket\ benefit\ pass|footbag\ ticket\ benefits\ pass|footbag\ ticket\ benefit\ access|footbag\ ticket\ benefits\ access|footbag\ ticket\ benefit\ entry|footbag\ ticket\ benefits\ entry|footbag\ ticket\ benefit\ \$1000|footbag\ ticket\ benefits\ \$1000|footbag\ ticket\ benefit\ worth\ \$1000|footbag\ ticket\ benefits\ worth\ \$1000|footbag\ ticket\ benefit\ up\ to\ \$1000|footbag\ ticket\ benefits\ up\ to\ \$1000|footbag\ ticket\ benefit\ \$125|footbag\ ticket\ benefits\ \$125|footbag\ ticket\ benefit\ \$175|footbag\ ticket\ benefits\ \$175|footbag\ ticket\ benefit\ for\ grandparents|footbag\ ticket\ benefits\ for\ grandparents|footbag\ ticket\ benefit\ for\ toddlers|footbag\ ticket\ benefits\ for\ toddlers|footbag\ ticket\ benefit\ for\ infants|footbag\ ticket\ benefits\ for\ infants|footbag\ ticket\ benefit\ for\ babies|footbag\ ticket\ benefits\ for\ babies|footbag\ ticket\ benefit\ for\ teens|footbag\ ticket\ benefits\ for\ teens|footbag\ ticket\ benefit\ for\ teenagers|footbag\ ticket\ benefits\ for\ teenagers|footbag\ ticket\ benefit\ for\ adults|footbag\ ticket\ benefits\ for\ adults|footbag\ ticket\ benefit\ for\ women|footbag\ ticket\ benefits\ for\ women|footbag\ ticket\ benefit\ for\ men|footbag\ ticket\ benefits\ for\ men|footbag\ ticket\ benefit\ for\ girls|footbag\ ticket\ benefits\ for\ girls|footbag\ ticket\ benefit\ for\ boys|footbag\ ticket\ benefits\ for\ boys|footbag\ ticket\ benefit\ ticket|footbag\ ticket\ benefits\ ticket|footbag\ ticket\ benefits\ voucher|footbag\ ticket\ benefit\ membership|footbag\ ticket\ benefits\ membership|footbag\ ticket\ benefit\ subscription|footbag\ ticket\ benefits\ subscription|footbag\ ticket\ benefit\ \$1500|footbag\ ticket\ benefits\ \$1500|footbag\ ticket\ benefit\ worth\ \$1500|footbag\ ticket\ benefits\ worth\ \$1500|footbag\ ticket\ benefit\ up\ to\ \$1500|footbag\ ticket\ benefits\ up\ to\ \$1500|footbag\ ticket\ benefit\ \$225|footbag\ ticket\ benefits\ \$225|footbag\ ticket\ benefit\ \$275|footbag\ ticket\ benefits\ \$275|footbag\ ticket\ benefit\ is\ included|footbag\ ticket\ benefits\ are\ included|footbag\ ticket\ benefit\ is\ provided|footbag\ ticket\ benefits\ are\ provided|footbag\ ticket\ benefit\ \-\ included|footbag\ ticket\ benefits\ \-\ included|footbag\ ticket\ benefit\ \-\ provided|footbag\ ticket\ benefits\ \-\ provided|a\ monthly\ footbag\ ticket\ benefit|a\ monthly\ footbag\ ticket\ benefits|the\ monthly\ footbag\ ticket\ benefit|footbag\ ticket\ benefit\ per\ month|footbag\ ticket\ benefits\ per\ month|footbag\ ticket\ benefit\ per\ year|footbag\ ticket\ benefits\ per\ year|footbag\ ticket\ benefit\ \(worth\ \$100\)|footbag\ ticket\ benefits\ \(worth\ \$100\)|footbag\ ticket\ benefit\ \&\ more|footbag\ ticket\ benefits\ \&\ more|footbag\ ticket\ benefit\ from\ day\ one|footbag\ ticket\ benefits\ from\ day\ one|footbag\ ticket\ benefit\ for\ every\ employee|footbag\ ticket\ benefits\ for\ every\ employee|footbag\ ticket\ benefit\ for\ each\ employee|footbag\ ticket\ benefits\ for\ each\ employee|footbag\ ticket\ benefit\ for\ every\ worker|footbag\ ticket\ benefits\ for\ every\ worker|footbag\ ticket\ benefit\ for\ each\ worker|footbag\ ticket\ benefits\ for\ each\ worker|footbag\ ticket\ benefit\ for\ employee|footbag\ ticket\ benefits\ for\ employee|footbag\ ticket\ benefit\ for\ worker|footbag\ ticket\ benefits\ for\ worker|footbag\ ticket\ benefit\ for\ all\ the\ staff|footbag\ ticket\ benefits\ for\ all\ the\ staff|footbag\ ticket\ benefit\ for\ all\ the\ employees|footbag\ ticket\ benefits\ for\ all\ the\ employees|footbag\ ticket\ benefit\ perks|footbag\ ticket\ benefits\ perks|footbag\ ticket\ benefit\ weekly|footbag\ ticket\ benefits\ weekly|footbag\ ticket\ benefit\ \$700|footbag\ ticket\ benefits\ \$700|footbag\ ticket\ benefit\ \$500|footbag\ ticket\ benefits\ \$500|footbag\ ticket\ benefit\ worth\ \$950|footbag\ ticket\ benefits\ worth\ \$950|footbag\ ticket\ benefit\ worth\ \$700|footbag\ ticket\ benefits\ worth\ \$700|footbag\ ticket\ benefit\ up\ to\ \$700|footbag\ ticket\ benefits\ up\ to\ \$700|footbag\ ticket\ benefit\ for\ sons|footbag\ ticket\ benefits\ for\ sons|footbag\ ticket\ benefit\ for\ daughters|footbag\ ticket\ benefits\ for\ daughters|footbag\ ticket\ benefit\ for\ siblings|footbag\ ticket\ benefits\ for\ siblings|footbag\ ticket\ benefit\ for\ brothers|footbag\ ticket\ benefits\ for\ brothers|footbag\ ticket\ benefit\ for\ sisters|footbag\ ticket\ benefits\ for\ sisters|footbag\ ticket\ benefit\ for\ husbands|footbag\ ticket\ benefits\ for\ husbands|footbag\ ticket\ benefit\ for\ wives|footbag\ ticket\ benefits\ for\ wives|footbag\ ticket\ benefit\ for\ grandchildren|footbag\ ticket\ benefits\ for\ grandchildren|footbag\ ticket\ benefit\ for\ nieces|footbag\ ticket\ benefits\ for\ nieces|footbag\ ticket\ benefit\ for\ nephews|footbag\ ticket\ benefits\ for\ nephews|footbag\ ticket\ benefit\ for\ uncles|footbag\ ticket\ benefits\ for\ uncles|footbag\ ticket\ benefit\ for\ aunts|footbag\ ticket\ benefits\ for\ aunts|footbag\ ticket\ benefit\ for\ cousins|footbag\ ticket\ benefits\ for\ cousins|footbag\ ticket\ benefit\ wallet|footbag\ ticket\ benefits\ wallet|footbag\ ticket\ benefit\ gift|footbag\ ticket\ benefits\ gift|footbag\ ticket\ benefit\ coupon|footbag\ ticket\ benefits\ coupon|footbag\ ticket\ benefit\ deal|footbag\ ticket\ benefits\ deal|footbag\ ticket\ benefit\ credit\ card|footbag\ ticket\ benefits\ credit\ card|footbag\ ticket\ benefit\ gift\ card|footbag\ ticket\ benefits\ gift\ card|footbag\ ticket\ benefit\ \$2000|footbag\ ticket\ benefits\ \$2000|footbag\ ticket\ benefit\ worth\ \$2000|footbag\ ticket\ benefits\ worth\ \$2000|footbag\ ticket\ benefit\ up\ to\ \$2000|footbag\ ticket\ benefits\ up\ to\ \$2000|footbag\ ticket\ benefit\ \$325|footbag\ ticket\ benefits\ \$325|footbag\ ticket\ benefit\ \$375|footbag\ ticket\ benefits\ \$375|footbag\ ticket\ benefit…|footbag\ ticket\ benefits…|footbag\ ticket\ benefit\ …|footbag\ ticket\ benefits\ …|footbag\ ticket\ benefit\-|footbag\ ticket\ benefits\-|footbag\ ticket\ benefit\ \-|footbag\ ticket\ benefits\ \-|footbag\ ticket\ benefit–|footbag\ ticket\ benefits–|footbag\ ticket\ benefit—|footbag\ ticket\ benefits—|footbag\ ticket\ benefit\ wallet\ for\ employees|footbag\ ticket\ benefits\ wallet\ for\ employees|footbag\ ticket\ benefit\ wallet\ for\ staff|footbag\ ticket\ benefits\ wallet\ for\ staff|footbag\ ticket\ benefit\ for\ in\-laws|footbag\ ticket\ benefits\ for\ in\-laws|footbag\ ticket\ benefit\ for\ stepchildren|footbag\ ticket\ benefits\ for\ stepchildren|footbag\ ticket\ benefit\ for\ stepkids|footbag\ ticket\ benefits\ for\ stepkids|footbag\ ticket\ benefit\ for\ foster\ children|footbag\ ticket\ benefits\ for\ foster\ children|footbag\ ticket\ benefit\ for\ adopted\ children|footbag\ ticket\ benefits\ for\ adopted\ children|footbag\ ticket\ benefit\ for\ godchildren|footbag\ ticket\ benefits\ for\ godchildren|footbag\ ticket\ benefit\ for\ grandsons|footbag\ ticket\ benefits\ for\ grandsons|footbag\ ticket\ benefit\ for\ granddaughters|footbag\ ticket\ benefits\ for\ granddaughters|footbag\ ticket\ benefit\ for\ great\-grandchildren|footbag\ ticket\ benefits\ for\ great\-grandchildren|footbag\ ticket\ benefit\ for\ parents\-in\-law|footbag\ ticket\ benefits\ for\ parents\-in\-law|footbag\ ticket\ benefit\ for\ mothers\-in\-law|footbag\ ticket\ benefits\ for\ mothers\-in\-law|footbag\ ticket\ benefit\ for\ fathers\-in\-law|footbag\ ticket\ benefits\ for\ fathers\-in\-law|footbag\ ticket\ benefit\ for\ sisters\-in\-law|footbag\ ticket\ benefits\ for\ sisters\-in\-law|footbag\ ticket\ benefit\ for\ brothers\-in\-law|footbag\ ticket\ benefits\ for\ brothers\-in\-law|footbag\ ticket\ benefit\ check|footbag\ ticket\ benefits\ check|footbag\ ticket\ benefit\ payout|footbag\ ticket\ benefits\ payout|footbag\ ticket\ benefit\ app|footbag\ ticket\ benefits\ app|footbag\ ticket\ benefit\ portal|footbag\ ticket\ benefits\ portal|footbag\ ticket\ benefit\ account|footbag\ ticket\ benefits\ account|footbag\ ticket\ benefit\ balance|footbag\ ticket\ benefits\ balance|footbag\ ticket\ benefit\ \$2500|footbag\ ticket\ benefits\ \$2500|footbag\ ticket\ benefit\ worth\ \$2500|footbag\ ticket\ benefits\ worth\ \$2500|footbag\ ticket\ benefit\ up\ to\ \$2500|footbag\ ticket\ benefits\ up\ to\ \$2500|footbag\ ticket\ benefit\ \$100|footbag\ ticket\ benefits\ \$100|footbag\ ticket\ benefit\ \$425|footbag\ ticket\ benefits\ \$425|footbag\ ticket\ benefit\ \$475|footbag\ ticket\ benefits\ \$475|footbag\ ticket\ benefit\ each\ month|footbag\ ticket\ benefits\ each\ month|footbag\ ticket\ benefit\ every\ month|footbag\ ticket\ benefits\ every\ month|footbag\ ticket\ benefit\ each\ year|footbag\ ticket\ benefits\ each\ year|footbag\ ticket\ benefit\ every\ year|footbag\ ticket\ benefits\ every\ year|footbag\ ticket\ benefit\ each\ week|footbag\ ticket\ benefits\ each\ week|footbag\ ticket\ benefit\ every\ week|footbag\ ticket\ benefits\ every\ week|footbag\ ticket\ benefit\ each\ day|footbag\ ticket\ benefits\ each\ day|footbag\ ticket\ benefit\ every\ day|footbag\ ticket\ benefits\ every\ day|footbag\ ticket\ benefit\ per\ week|footbag\ ticket\ benefits\ per\ week|footbag\ ticket\ benefit\ per\ day|footbag\ ticket\ benefits\ per\ day|footbag\ ticket\ benefit;|footbag\ ticket\ benefits;|footbag\ ticket\ benefit,|footbag\ ticket\ benefits,|footbag\ ticket\ benefit\ check\ for\ employees|footbag\ ticket\ benefits\ check\ for\ employees|footbag\ ticket\ benefit\ account\ for\ staff|footbag\ ticket\ benefits\ account\ for\ staff|free\ footbag\ ticket\ benefits\ for\ all\ staff|free\ footbag\ ticket\ benefit\ for\ all\ employees|free\ footbag\ ticket\ benefits\ for\ all\ employees|free\ footbag\ ticket\ benefits\ for\ team|free\ footbag\ ticket\ benefit\ for\ volunteers|free\ footbag\ ticket\ benefits\ for\ volunteers|free\ footbag\ ticket\ benefit\ for\ workers|free\ footbag\ ticket\ benefits\ for\ workers|free\ footbag\ ticket\ benefit\ for\ everyone|free\ footbag\ ticket\ benefits\ for\ everyone|free\ footbag\ ticket\ benefit\ for\ team\ members|free\ footbag\ ticket\ benefits\ for\ team\ members|free\ footbag\ ticket\ benefit\ for\ colleagues|free\ footbag\ ticket\ benefits\ for\ colleagues|includes\ footbag\ ticket\ benefit\ for\ staff|includes\ footbag\ ticket\ benefits\ for\ staff|includes\ footbag\ ticket\ benefit\ for\ employees|includes\ footbag\ ticket\ benefits\ for\ employees|includes\ footbag\ ticket\ benefit\ for\ all\ staff|includes\ footbag\ ticket\ benefits\ for\ all\ staff|includes\ footbag\ ticket\ benefit\ for\ all\ employees|includes\ footbag\ ticket\ benefits\ for\ all\ employees|includes\ footbag\ ticket\ benefit\ for\ team|includes\ footbag\ ticket\ benefits\ for\ team|includes\ footbag\ ticket\ benefit\ for\ volunteers|includes\ footbag\ ticket\ benefits\ for\ volunteers|includes\ footbag\ ticket\ benefit\ for\ workers|includes\ footbag\ ticket\ benefits\ for\ workers|includes\ footbag\ ticket\ benefit\ for\ everyone|includes\ footbag\ ticket\ benefits\ for\ everyone|includes\ footbag\ ticket\ benefit\ for\ team\ members|includes\ footbag\ ticket\ benefits\ for\ team\ members|includes\ footbag\ ticket\ benefit\ for\ colleagues|includes\ footbag\ ticket\ benefits\ for\ colleagues|with\ footbag\ ticket\ benefit\ for\ staff|with\ footbag\ ticket\ benefits\ for\ staff|with\ footbag\ ticket\ benefit\ for\ employees|with\ footbag\ ticket\ benefits\ for\ employees|with\ footbag\ ticket\ benefit\ for\ all\ staff|with\ footbag\ ticket\ benefits\ for\ all\ staff|with\ footbag\ ticket\ benefit\ for\ all\ employees|with\ footbag\ ticket\ benefits\ for\ all\ employees|with\ footbag\ ticket\ benefit\ for\ team|with\ footbag\ ticket\ benefits\ for\ team|with\ footbag\ ticket\ benefit\ for\ volunteers|with\ footbag\ ticket\ benefits\ for\ volunteers|with\ footbag\ ticket\ benefit\ for\ workers|with\ footbag\ ticket\ benefits\ for\ workers|with\ footbag\ ticket\ benefit\ for\ everyone|with\ footbag\ ticket\ benefits\ for\ everyone|with\ footbag\ ticket\ benefit\ for\ team\ members|with\ footbag\ ticket\ benefits\ for\ team\ members|with\ footbag\ ticket\ benefit\ for\ colleagues|with\ footbag\ ticket\ benefits\ for\ colleagues|our\ footbag\ ticket\ benefits\ for\ employees|our\ footbag\ ticket\ benefit\ for\ all\ staff|our\ footbag\ ticket\ benefits\ for\ all\ staff|our\ footbag\ ticket\ benefit\ for\ all\ employees|our\ footbag\ ticket\ benefits\ for\ all\ employees|our\ footbag\ ticket\ benefits\ for\ team|our\ footbag\ ticket\ benefit\ for\ volunteers|our\ footbag\ ticket\ benefits\ for\ volunteers|our\ footbag\ ticket\ benefit\ for\ workers|our\ footbag\ ticket\ benefits\ for\ workers|our\ footbag\ ticket\ benefit\ for\ everyone|our\ footbag\ ticket\ benefits\ for\ everyone|our\ footbag\ ticket\ benefit\ for\ team\ members|our\ footbag\ ticket\ benefits\ for\ team\ members|our\ footbag\ ticket\ benefit\ for\ colleagues|our\ footbag\ ticket\ benefits\ for\ colleagues|your\ footbag\ ticket\ benefits\ for\ staff|your\ footbag\ ticket\ benefit\ for\ employees|your\ footbag\ ticket\ benefits\ for\ employees|your\ footbag\ ticket\ benefit\ for\ all\ staff|your\ footbag\ ticket\ benefits\ for\ all\ staff|your\ footbag\ ticket\ benefit\ for\ all\ employees|your\ footbag\ ticket\ benefits\ for\ all\ employees|your\ footbag\ ticket\ benefit\ for\ team|your\ footbag\ ticket\ benefits\ for\ team|your\ footbag\ ticket\ benefit\ for\ volunteers|your\ footbag\ ticket\ benefits\ for\ volunteers|your\ footbag\ ticket\ benefit\ for\ workers|your\ footbag\ ticket\ benefits\ for\ workers|your\ footbag\ ticket\ benefit\ for\ everyone|your\ footbag\ ticket\ benefits\ for\ everyone|your\ footbag\ ticket\ benefit\ for\ team\ members|your\ footbag\ ticket\ benefits\ for\ team\ members|your\ footbag\ ticket\ benefit\ for\ colleagues|your\ footbag\ ticket\ benefits\ for\ colleagues|footbag\ ticket\ benefit\ for\ widows|footbag\ ticket\ benefits\ for\ widows|footbag\ ticket\ benefit\ for\ widowers|footbag\ ticket\ benefits\ for\ widowers|footbag\ ticket\ benefit\ for\ orphans|footbag\ ticket\ benefits\ for\ orphans|footbag\ ticket\ benefit\ for\ foster\ parents|footbag\ ticket\ benefits\ for\ foster\ parents|footbag\ ticket\ benefit\ for\ single\ parents|footbag\ ticket\ benefits\ for\ single\ parents|footbag\ ticket\ benefit\ for\ new\ parents|footbag\ ticket\ benefits\ for\ new\ parents|footbag\ ticket\ benefit\ for\ expecting\ mothers|footbag\ ticket\ benefits\ for\ expecting\ mothers|footbag\ ticket\ benefit\ for\ pregnant\ women|footbag\ ticket\ benefits\ for\ pregnant\ women|footbag\ ticket\ benefit\ helpline|footbag\ ticket\ benefits\ helpline|footbag\ ticket\ benefit\ hotline|footbag\ ticket\ benefits\ hotline|footbag\ ticket\ benefit\ center|footbag\ ticket\ benefits\ center|footbag\ ticket\ benefit\ centre|footbag\ ticket\ benefits\ centre|footbag\ ticket\ benefit\ office|footbag\ ticket\ benefits\ office|footbag\ ticket\ benefit\ desk|footbag\ ticket\ benefits\ desk|footbag\ ticket\ benefit\ line|footbag\ ticket\ benefits\ line|footbag\ ticket\ benefit\ \$3000|footbag\ ticket\ benefits\ \$3000|footbag\ ticket\ benefit\ worth\ \$3000|footbag\ ticket\ benefits\ worth\ \$3000|footbag\ ticket\ benefit\ up\ to\ \$3000|footbag\ ticket\ benefits\ up\ to\ \$3000|footbag\ ticket\ benefit\ \$525|footbag\ ticket\ benefits\ \$525|footbag\ ticket\ benefit\ \$575|footbag\ ticket\ benefits\ \$575|footbag\ ticket\ benefit\ twice\ a\ month|footbag\ ticket\ benefits\ twice\ a\ month|footbag\ ticket\ benefit\ twice\ a\ year|footbag\ ticket\ benefits\ twice\ a\ year|footbag\ ticket\ benefit\ once\ a\ month|footbag\ ticket\ benefits\ once\ a\ month|footbag\ ticket\ benefit\ once\ a\ year|footbag\ ticket\ benefits\ once\ a\ year|footbag\ ticket\ benefit\.\.|footbag\ ticket\ benefits\.\.|free\ footbag\-ticket\ benefit|free\ footbag\-ticket\ benefits|includes\ footbag\-ticket\ benefit|includes\ footbag\-ticket\ benefits|with\ footbag\-ticket\ benefit|with\ footbag\-ticket\ benefits|our\ footbag\-ticket\ benefit|our\ footbag\-ticket\ benefits|your\ footbag\-ticket\ benefit|your\ footbag\-ticket\ benefits|a\ footbag\-ticket\ benefits|the\ footbag\-ticket\ benefit|monthly\ footbag\-ticket\ benefit|monthly\ footbag\-ticket\ benefits|annual\ footbag\-ticket\ benefit|annual\ footbag\-ticket\ benefits|generous\ footbag\-ticket\ benefit|generous\ footbag\-ticket\ benefits|paid\ footbag\-ticket\ benefit|paid\ footbag\-ticket\ benefits|footbag\-ticket\ benefits\ for\ employees|footbag\-ticket\ benefits\ for\ all\ staff|footbag\-ticket\ benefits\ for\ all\ employees|footbag\-ticket\ benefits\ for\ team|footbag\-ticket\ benefit\ for\ volunteers|footbag\-ticket\ benefits\ for\ volunteers|footbag\-ticket\ benefit\ for\ workers|footbag\-ticket\ benefits\ for\ workers|footbag\-ticket\ benefit\ for\ everyone|footbag\-ticket\ benefits\ for\ everyone|footbag\-ticket\ benefit\ for\ team\ members|footbag\-ticket\ benefits\ for\ team\ members|footbag\-ticket\ benefit\ for\ colleagues|footbag\-ticket\ benefits\ for\ colleagues|footbag\-ticket\ benefit\ for\ contractors|footbag\-ticket\ benefits\ for\ contractors|footbag\-ticket\ benefit\ for\ interns|footbag\-ticket\ benefits\ for\ interns|footbag\-ticket\ benefit\ package|footbag\-ticket\ benefits\ package|footbag\-ticket\ benefit\ scheme|footbag\-ticket\ benefits\ scheme|footbag\-ticket\ benefit\ policy|footbag\-ticket\ benefits\ policy|footbag\-ticket\ benefit\ perk|footbag\-ticket\ benefits\ perk|footbag\-ticket\ benefit\ options|footbag\-ticket\ benefits\ options|footbag\ ticket\ benefit\ \$3500|footbag\ ticket\ benefits\ \$3500|footbag\ ticket\ benefit\ worth\ \$3500|footbag\ ticket\ benefits\ worth\ \$3500|footbag\ ticket\ benefit\ up\ to\ \$3500|footbag\ ticket\ benefits\ up\ to\ \$3500|footbag\ ticket\ benefit\ \$625|footbag\ ticket\ benefits\ \$625|footbag\ ticket\ benefit\ \$675|footbag\ ticket\ benefits\ \$675|footbag\ ticket\ benefit\ for\ stepparents|footbag\ ticket\ benefits\ for\ stepparents|footbag\ ticket\ benefit\ for\ stepmothers|footbag\ ticket\ benefits\ for\ stepmothers|footbag\ ticket\ benefit\ for\ stepfathers|footbag\ ticket\ benefits\ for\ stepfathers|footbag\ ticket\ benefit\ for\ godparents|footbag\ ticket\ benefits\ for\ godparents|footbag\ ticket\ benefit\ for\ godmothers|footbag\ ticket\ benefits\ for\ godmothers|footbag\ ticket\ benefit\ for\ godfathers|footbag\ ticket\ benefits\ for\ godfathers|footbag\ ticket\ benefit\ for\ boyfriends|footbag\ ticket\ benefits\ for\ boyfriends|footbag\ ticket\ benefit\ for\ girlfriends|footbag\ ticket\ benefits\ for\ girlfriends|footbag\ ticket\ benefit\ marketplace|footbag\ ticket\ benefits\ marketplace|footbag\ ticket\ benefit\ store|footbag\ ticket\ benefits\ store|footbag\ ticket\ benefit\ shop|footbag\ ticket\ benefits\ shop|footbag\ ticket\ benefit\ catalog|footbag\ ticket\ benefits\ catalog|footbag\ ticket\ benefit\ catalogue|footbag\ ticket\ benefits\ catalogue|footbag\ ticket\ benefit\ directory|footbag\ ticket\ benefits\ directory|footbag\ ticket\ benefit\ guide|footbag\ ticket\ benefits\ guide|footbag\ ticket\ benefit\ handbook|footbag\ ticket\ benefits\ handbook|footbag\ ticket\ benefit\ every\ other\ month|footbag\ ticket\ benefits\ every\ other\ month|footbag\ ticket\ benefit\ every\ other\ year|footbag\ ticket\ benefits\ every\ other\ year|footbag\ ticket\ benefit\ every\ other\ week|footbag\ ticket\ benefits\ every\ other\ week|footbag\ ticket\ benefit\ twice\ weekly|footbag\ ticket\ benefits\ twice\ weekly|footbag\ ticket\ benefit\ twice\ monthly|footbag\ ticket\ benefits\ twice\ monthly|footbag\ ticket\ benefit\ twice\ yearly|footbag\ ticket\ benefits\ twice\ yearly|footbag\ ticket\ benefit\ once\ weekly|footbag\ ticket\ benefits\ once\ weekly|footbag\ ticket\ benefits\.\.\.|"footbag\ ticket\ benefit"|"footbag\ ticket\ benefits"|'footbag\ ticket\ benefit'|'footbag\ ticket\ benefits'|“footbag\ ticket\ benefit”|“footbag\ ticket\ benefits”|‘footbag\ ticket\ benefit’|‘footbag\ ticket\ benefits’|\[footbag\ ticket\ benefit\]|\[footbag\ ticket\ benefits\]|\{footbag\ ticket\ benefit\}|\{footbag\ ticket\ benefits\}|«footbag\ ticket\ benefit»|«footbag\ ticket\ benefits»|\(footbag\ ticket\ benefit|\(footbag\ ticket\ benefits|\[footbag\ ticket\ benefit|\[footbag\ ticket\ benefits|footbag​\ ticket\ benefit|footbag​\ ticket\ benefits|footbag\ ticket\ bene​fit|footbag\ ticket\ bene​fits|footbag‌\ ticket\ benefit|footbag‌\ ticket\ benefits|footbag\ ticket\ bene‌fit|footbag\ ticket\ bene‌fits|footbag‍\ ticket\ benefit|footbag‍\ ticket\ benefits|footbag\ ticket\ bene‍fit|footbag\ ticket\ bene‍fits|footbag­\ ticket\ benefit|footbag­\ ticket\ benefits|footbag\ ticket\ bene­fit|footbag\ ticket\ bene­fits|footbag⁠\ ticket\ benefit|footbag⁠\ ticket\ benefits|footbag\ ticket\ bene⁠fit|footbag\ ticket\ bene⁠fits|footbag﻿\ ticket\ benefit|footbag﻿\ ticket\ benefits|footbag\ ticket\ bene﻿fit|footbag\ ticket\ bene﻿fits|footbag\ ticket\ benefit\ \&\ perks|footbag\ ticket\ benefits\ \&\ perks|footbag\ ticket\ benefit\ \+\ perks|footbag\ ticket\ benefits\ \+\ perks|footbag\ ticket\ benefit\ \&\ benefits|footbag\ ticket\ benefits\ \&\ benefits|footbag\ ticket\ benefit\ \+\ benefits|footbag\ ticket\ benefits\ \+\ benefits|footbag\ ticket\ benefit\ \&\ extras|footbag\ ticket\ benefits\ \&\ extras|footbag\ ticket\ benefit\ \+\ extras|footbag\ ticket\ benefits\ \+\ extras|plus\ footbag\ ticket\ benefit|plus\ footbag\ ticket\ benefits|plus\ footbag\ ticket\ benefit\ program|plus\ footbag\ ticket\ benefits\ program|also\ footbag\ ticket\ benefit|also\ footbag\ ticket\ benefits|also\ footbag\ ticket\ benefit\ program|also\ footbag\ ticket\ benefits\ program|our\ footbag\ ticket\ benefit\ scheme|our\ footbag\ ticket\ benefits\ scheme|our\ footbag\ ticket\ benefit\ perk|our\ footbag\ ticket\ benefits\ perk|your\ footbag\ ticket\ benefits\ program|your\ footbag\ ticket\ benefits\ plan|your\ footbag\ ticket\ benefit\ package|your\ footbag\ ticket\ benefits\ package|your\ footbag\ ticket\ benefit\ scheme|your\ footbag\ ticket\ benefits\ scheme|your\ footbag\ ticket\ benefit\ perk|your\ footbag\ ticket\ benefits\ perk|the\ footbag\ ticket\ benefits\ program|the\ footbag\ ticket\ benefits\ scheme|the\ footbag\ ticket\ benefits\ perk|a\ footbag\ ticket\ benefits\ scheme|a\ footbag\ ticket\ benefits\ perk|free\ footbag\ ticket\ benefit\ package|free\ footbag\ ticket\ benefits\ package|free\ footbag\ ticket\ benefit\ scheme|free\ footbag\ ticket\ benefits\ scheme|free\ footbag\ ticket\ benefit\ perk|free\ footbag\ ticket\ benefits\ perk|staff\ footbag\ ticket\ benefits\ program|staff\ footbag\ ticket\ benefit\ plan|staff\ footbag\ ticket\ benefits\ plan|staff\ footbag\ ticket\ benefit\ package|staff\ footbag\ ticket\ benefits\ package|staff\ footbag\ ticket\ benefit\ scheme|staff\ footbag\ ticket\ benefits\ scheme|staff\ footbag\ ticket\ benefit\ perk|staff\ footbag\ ticket\ benefits\ perk|employee\ footbag\ ticket\ benefits\ plan|employee\ footbag\ ticket\ benefit\ package|employee\ footbag\ ticket\ benefits\ package|employee\ footbag\ ticket\ benefit\ scheme|employee\ footbag\ ticket\ benefits\ scheme|employee\ footbag\ ticket\ benefit\ perk|employee\ footbag\ ticket\ benefits\ perk|monthly\ footbag\ ticket\ benefit\ scheme|monthly\ footbag\ ticket\ benefits\ scheme|monthly\ footbag\ ticket\ benefit\ perk|monthly\ footbag\ ticket\ benefits\ perk|annual\ footbag\ ticket\ benefits\ program|annual\ footbag\ ticket\ benefits\ plan|annual\ footbag\ ticket\ benefits\ package|annual\ footbag\ ticket\ benefit\ scheme|annual\ footbag\ ticket\ benefits\ scheme|annual\ footbag\ ticket\ benefit\ perk|annual\ footbag\ ticket\ benefits\ perk|generous\ footbag\ ticket\ benefits\ plan|generous\ footbag\ ticket\ benefits\ package|generous\ footbag\ ticket\ benefit\ scheme|generous\ footbag\ ticket\ benefits\ scheme|generous\ footbag\ ticket\ benefit\ perk|generous\ footbag\ ticket\ benefits\ perk|paid\ footbag\ ticket\ benefit\ program|paid\ footbag\ ticket\ benefits\ program|paid\ footbag\ ticket\ benefit\ plan|paid\ footbag\ ticket\ benefits\ plan|paid\ footbag\ ticket\ benefit\ package|paid\ footbag\ ticket\ benefits\ package|paid\ footbag\ ticket\ benefit\ scheme|paid\ footbag\ ticket\ benefits\ scheme|paid\ footbag\ ticket\ benefit\ perk|paid\ footbag\ ticket\ benefits\ perk|includes\ footbag\ ticket\ benefits\ program|includes\ footbag\ ticket\ benefit\ plan|includes\ footbag\ ticket\ benefits\ plan|includes\ footbag\ ticket\ benefit\ package|includes\ footbag\ ticket\ benefits\ package|includes\ footbag\ ticket\ benefit\ scheme|includes\ footbag\ ticket\ benefits\ scheme|includes\ footbag\ ticket\ benefit\ perk|includes\ footbag\ ticket\ benefits\ perk|with\ footbag\ ticket\ benefit\ program|with\ footbag\ ticket\ benefits\ program|with\ footbag\ ticket\ benefit\ plan|with\ footbag\ ticket\ benefits\ plan|with\ footbag\ ticket\ benefit\ package|with\ footbag\ ticket\ benefits\ package|with\ footbag\ ticket\ benefit\ scheme|with\ footbag\ ticket\ benefits\ scheme|with\ footbag\ ticket\ benefit\ perk|with\ footbag\ ticket\ benefits\ perk|footbag\ ticket\ benefit\ for\ fiances|footbag\ ticket\ benefits\ for\ fiances|footbag\ ticket\ benefit\ for\ fiancees|footbag\ ticket\ benefits\ for\ fiancees|footbag\ ticket\ benefit\ for\ roommates|footbag\ ticket\ benefits\ for\ roommates|footbag\ ticket\ benefit\ for\ housemates|footbag\ ticket\ benefits\ for\ housemates|footbag\ ticket\ benefit\ for\ neighbors|footbag\ ticket\ benefits\ for\ neighbors|footbag\ ticket\ benefit\ for\ neighbours|footbag\ ticket\ benefits\ for\ neighbours|footbag\ ticket\ benefit\ for\ guests|footbag\ ticket\ benefits\ for\ guests|footbag\ ticket\ benefit\ for\ visitors|footbag\ ticket\ benefits\ for\ visitors|footbag\ ticket\ benefit\ lounge|footbag\ ticket\ benefits\ lounge|footbag\ ticket\ benefit\ room|footbag\ ticket\ benefits\ room|footbag\ ticket\ benefit\ space|footbag\ ticket\ benefits\ space|footbag\ ticket\ benefit\ area|footbag\ ticket\ benefits\ area|footbag\ ticket\ benefit\ zone|footbag\ ticket\ benefits\ zone|footbag\ ticket\ benefit\ corner|footbag\ ticket\ benefits\ corner|footbag\ ticket\ benefit\ hub|footbag\ ticket\ benefits\ hub|footbag\ ticket\ benefit\ club|footbag\ ticket\ benefits\ club|footbag\ ticket\ benefit\ \$4000|footbag\ ticket\ benefits\ \$4000|footbag\ ticket\ benefit\ worth\ \$4000|footbag\ ticket\ benefits\ worth\ \$4000|footbag\ ticket\ benefit\ up\ to\ \$4000|footbag\ ticket\ benefits\ up\ to\ \$4000|footbag\ ticket\ benefit\ \$725|footbag\ ticket\ benefits\ \$725|footbag\ ticket\ benefit\ \$775|footbag\ ticket\ benefits\ \$775|footbag\ ticket\ benefit\ every\ fortnight|footbag\ ticket\ benefits\ every\ fortnight|footbag\ ticket\ benefit\ fortnightly|footbag\ ticket\ benefits\ fortnightly|footbag\ ticket\ benefit\ biweekly|footbag\ ticket\ benefits\ biweekly|footbag\ ticket\ benefit\ every\ two\ weeks|footbag\ ticket\ benefits\ every\ two\ weeks|footbag\ ticket\ benefit\ every\ two\ months|footbag\ ticket\ benefits\ every\ two\ months|footbag\ ticket\ benefit\~|footbag\ ticket\ benefits\~|footbag\ ticket\ benefit\*|footbag\ ticket\ benefits\*|footbag\ ticket\ benefit\ for\ landlords|footbag\ ticket\ benefits\ for\ landlords|footbag\ ticket\ benefit\ for\ landladies|footbag\ ticket\ benefits\ for\ landladies|footbag\ ticket\ benefit\ for\ tenants|footbag\ ticket\ benefits\ for\ tenants|footbag\ ticket\ benefit\ for\ renters|footbag\ ticket\ benefits\ for\ renters|footbag\ ticket\ benefit\ for\ homeowners|footbag\ ticket\ benefits\ for\ homeowners|footbag\ ticket\ benefit\ for\ residents|footbag\ ticket\ benefits\ for\ residents|footbag\ ticket\ benefit\ for\ occupants|footbag\ ticket\ benefits\ for\ occupants|footbag\ ticket\ benefit\ for\ dwellers|footbag\ ticket\ benefits\ for\ dwellers|footbag\ ticket\ benefit\ for\ lodgers|footbag\ ticket\ benefits\ for\ lodgers|footbag\ ticket\ benefit\ for\ boarders|footbag\ ticket\ benefits\ for\ boarders|footbag\ ticket\ benefit\ arena|footbag\ ticket\ benefits\ arena|footbag\ ticket\ benefit\ stadium|footbag\ ticket\ benefits\ stadium|footbag\ ticket\ benefit\ venue|footbag\ ticket\ benefits\ venue|footbag\ ticket\ benefit\ campus|footbag\ ticket\ benefits\ campus|footbag\ ticket\ benefit\ facility|footbag\ ticket\ benefits\ facility|footbag\ ticket\ benefit\ complex|footbag\ ticket\ benefits\ complex|footbag\ ticket\ benefit\ pavilion|footbag\ ticket\ benefits\ pavilion|footbag\ ticket\ benefit\ terrace|footbag\ ticket\ benefits\ terrace|footbag\ ticket\ benefit\ balcony|footbag\ ticket\ benefits\ balcony|footbag\ ticket\ benefit\ deck|footbag\ ticket\ benefits\ deck|footbag\ ticket\ benefit\ patio|footbag\ ticket\ benefits\ patio|footbag\ ticket\ benefit\ \$4500|footbag\ ticket\ benefits\ \$4500|footbag\ ticket\ benefit\ worth\ \$4500|footbag\ ticket\ benefits\ worth\ \$4500|footbag\ ticket\ benefit\ up\ to\ \$4500|footbag\ ticket\ benefits\ up\ to\ \$4500|footbag\ ticket\ benefit\ \$825|footbag\ ticket\ benefits\ \$825|footbag\ ticket\ benefit\ \$875|footbag\ ticket\ benefits\ \$875|footbag\ ticket\ benefit\ each\ quarter|footbag\ ticket\ benefits\ each\ quarter|footbag\ ticket\ benefit\ per\ quarter|footbag\ ticket\ benefits\ per\ quarter|footbag\ ticket\ benefit\ every\ semester|footbag\ ticket\ benefits\ every\ semester|footbag\ ticket\ benefit\ each\ semester|footbag\ ticket\ benefits\ each\ semester|footbag\ ticket\ benefit\ per\ semester|footbag\ ticket\ benefits\ per\ semester|footbag\ ticket\ benefit\ every\ trimester|footbag\ ticket\ benefits\ every\ trimester|footbag\ ticket\ benefit\^|footbag\ ticket\ benefits\^|footbag\ ticket\ benefit\#|footbag\ ticket\ benefits\#|footbag\ ticket\ benefit@|footbag\ ticket\ benefits@|•footbag\ ticket\ benefit|•footbag\ ticket\ benefits|\*\ footbag\ ticket\ benefit|\*\ footbag\ ticket\ benefits|>\ footbag\ ticket\ benefit|>\ footbag\ ticket\ benefits|—\ footbag\ ticket\ benefit|—\ footbag\ ticket\ benefits|–\ footbag\ ticket\ benefit|–\ footbag\ ticket\ benefits|enjoy\ footbag\ ticket\ benefit|enjoy\ footbag\ ticket\ benefits|enjoy\ footbag\ ticket\ benefit\ program|enjoy\ footbag\ ticket\ benefits\ program|get\ footbag\ ticket\ benefit|get\ footbag\ ticket\ benefits|get\ footbag\ ticket\ benefit\ program|get\ footbag\ ticket\ benefits\ program|receive\ footbag\ ticket\ benefit|receive\ footbag\ ticket\ benefits|receive\ footbag\ ticket\ benefit\ program|receive\ footbag\ ticket\ benefits\ program|offering\ footbag\ ticket\ benefit|offering\ footbag\ ticket\ benefits|offering\ footbag\ ticket\ benefit\ program|offering\ footbag\ ticket\ benefits\ program|providing\ footbag\ ticket\ benefit|providing\ footbag\ ticket\ benefits|providing\ footbag\ ticket\ benefit\ program|providing\ footbag\ ticket\ benefits\ program|featuring\ footbag\ ticket\ benefit|featuring\ footbag\ ticket\ benefits|featuring\ footbag\ ticket\ benefit\ program|featuring\ footbag\ ticket\ benefits\ program|footbag\ ticket\ benefit\ \&\ rewards|footbag\ ticket\ benefits\ \&\ rewards|footbag\ ticket\ benefit\ \+\ rewards|footbag\ ticket\ benefits\ \+\ rewards|footbag\ ticket\ benefit\ \&\ savings|footbag\ ticket\ benefits\ \&\ savings|footbag\ ticket\ benefit\ \+\ savings|footbag\ ticket\ benefits\ \+\ savings|footbag\ ticket\ benefit\ \&\ discounts|footbag\ ticket\ benefits\ \&\ discounts|footbag\ ticket\ benefit\ \+\ discounts|footbag\ ticket\ benefits\ \+\ discounts|‹footbag\ ticket\ benefit›|‹footbag\ ticket\ benefits›|„footbag\ ticket\ benefit“|„footbag\ ticket\ benefits“|〈footbag\ ticket\ benefit〉|〈footbag\ ticket\ benefits〉|​footbag\ ticket\ benefit|​footbag\ ticket\ benefits|footbag\ ticket\ benefit​|footbag\ ticket\ benefits​|⁠footbag\ ticket\ benefit|⁠footbag\ ticket\ benefits|footbag\ ticket\ benefit⁠|footbag\ ticket\ benefits⁠|﻿footbag\ ticket\ benefit|﻿footbag\ ticket\ benefits|footbag\ ticket\ benefit﻿|footbag\ ticket\ benefits﻿|great\ footbag\ ticket\ benefit|great\ footbag\ ticket\ benefits|great\ footbag\ ticket\ benefit\ program|discounted\ footbag\ ticket\ benefit|discounted\ footbag\ ticket\ benefits|discounted\ footbag\ ticket\ benefit\ program|employer\-paid\ footbag\ ticket\ benefit|employer\-paid\ footbag\ ticket\ benefits|employer\-paid\ footbag\ ticket\ benefit\ program|company\-paid\ footbag\ ticket\ benefit|company\-paid\ footbag\ ticket\ benefits|company\-paid\ footbag\ ticket\ benefit\ program|exclusive\ footbag\ ticket\ benefit|exclusive\ footbag\ ticket\ benefits|exclusive\ footbag\ ticket\ benefit\ program|premium\ footbag\ ticket\ benefit|premium\ footbag\ ticket\ benefits|premium\ footbag\ ticket\ benefit\ program|footbag\ ticket\ benefit\ after\ probation|footbag\ ticket\ benefits\ after\ probation|footbag\ ticket\ benefit\ for\ part\-time\ employees|footbag\ ticket\ benefits\ for\ part\-time\ employees|footbag\ ticket\ benefit\ for\ full\-time\ employees|footbag\ ticket\ benefits\ for\ full\-time\ employees|footbag\ ticket\ benefit\?\?|footbag\ ticket\ benefits\?\?|footbag\ ticket\ benefits!\?|footbag\ ticket\ benefit\ for\ customers|footbag\ ticket\ benefits\ for\ customers|footbag\ ticket\ benefit\ for\ clients|footbag\ ticket\ benefits\ for\ clients|footbag\ ticket\ benefits\ for\ members|footbag\ ticket\ benefit\ for\ subscribers|footbag\ ticket\ benefits\ for\ subscribers|footbag\ ticket\ benefit\ for\ patrons|footbag\ ticket\ benefits\ for\ patrons|footbag\ ticket\ benefit\ for\ shoppers|footbag\ ticket\ benefits\ for\ shoppers|footbag\ ticket\ benefit\ for\ buyers|footbag\ ticket\ benefits\ for\ buyers|footbag\ ticket\ benefit\ for\ users|footbag\ ticket\ benefits\ for\ users|footbag\ ticket\ benefit\ studio|footbag\ ticket\ benefits\ studio|footbag\ ticket\ benefit\ gymnasium|footbag\ ticket\ benefits\ gymnasium|footbag\ ticket\ benefit\ courtyard|footbag\ ticket\ benefits\ courtyard|footbag\ ticket\ benefit\ garden|footbag\ ticket\ benefits\ garden|footbag\ ticket\ benefit\ rooftop|footbag\ ticket\ benefits\ rooftop|footbag\ ticket\ benefit\ clubhouse|footbag\ ticket\ benefits\ clubhouse|footbag\ ticket\ benefit\ lodge|footbag\ ticket\ benefits\ lodge|footbag\ ticket\ benefit\ resort|footbag\ ticket\ benefits\ resort|footbag\ ticket\ benefit\ \$5000|footbag\ ticket\ benefits\ \$5000|footbag\ ticket\ benefit\ worth\ \$5000|footbag\ ticket\ benefits\ worth\ \$5000|footbag\ ticket\ benefit\ up\ to\ \$5000|footbag\ ticket\ benefits\ up\ to\ \$5000|footbag\ ticket\ benefit\ \$925|footbag\ ticket\ benefits\ \$925|footbag\ ticket\ benefit\ \$975|footbag\ ticket\ benefits\ \$975|footbag\ ticket\ benefit\ per\ annum|footbag\ ticket\ benefits\ per\ annum|footbag\ ticket\ benefit\ each\ trimester|footbag\ ticket\ benefits\ each\ trimester|footbag\ ticket\ benefit\ per\ trimester|footbag\ ticket\ benefits\ per\ trimester|footbag\ ticket\ benefit\ every\ academic\ year|footbag\ ticket\ benefits\ every\ academic\ year|footbag\ ticket\ benefit\ each\ academic\ year|footbag\ ticket\ benefits\ each\ academic\ year|claim\ footbag\ ticket\ benefit|claim\ footbag\ ticket\ benefits|redeem\ footbag\ ticket\ benefit|redeem\ footbag\ ticket\ benefits|unlock\ footbag\ ticket\ benefit|unlock\ footbag\ ticket\ benefits|access\ footbag\ ticket\ benefit|access\ footbag\ ticket\ benefits|explore\ footbag\ ticket\ benefit|explore\ footbag\ ticket\ benefits|discover\ footbag\ ticket\ benefit|discover\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ \&\ bonuses|footbag\ ticket\ benefits\ \&\ bonuses|footbag\ ticket\ benefit\ \+\ bonuses|footbag\ ticket\ benefits\ \+\ bonuses|footbag\ ticket\ benefit\ \&\ offers|footbag\ ticket\ benefits\ \&\ offers|footbag\ ticket\ benefit\ \+\ offers|footbag\ ticket\ benefits\ \+\ offers|footbag\ ticket\ benefit\ \&\ deals|footbag\ ticket\ benefits\ \&\ deals|footbag\ ticket\ benefit\ \+\ deals|footbag\ ticket\ benefits\ \+\ deals|《footbag\ ticket\ benefit》|《footbag\ ticket\ benefits》|「footbag\ ticket\ benefit」|「footbag\ ticket\ benefits」|【footbag\ ticket\ benefit】|【footbag\ ticket\ benefits】|footbag\ ticket\ benefit%|footbag\ ticket\ benefits%|amazing\ footbag\ ticket\ benefit|amazing\ footbag\ ticket\ benefits|amazing\ footbag\ ticket\ benefit\ program|wonderful\ footbag\ ticket\ benefit|wonderful\ footbag\ ticket\ benefits|wonderful\ footbag\ ticket\ benefit\ program|outstanding\ footbag\ ticket\ benefit|outstanding\ footbag\ ticket\ benefits|outstanding\ footbag\ ticket\ benefit\ program|exceptional\ footbag\ ticket\ benefit|exceptional\ footbag\ ticket\ benefits|exceptional\ footbag\ ticket\ benefit\ program|special\ footbag\ ticket\ benefit|special\ footbag\ ticket\ benefits|special\ footbag\ ticket\ benefit\ program|unique\ footbag\ ticket\ benefit|unique\ footbag\ ticket\ benefits|unique\ footbag\ ticket\ benefit\ program|\$200\ footbag\ ticket\ benefit|\$200\ footbag\ ticket\ benefits|\$500\ footbag\ ticket\ benefit|\$500\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ up\ to\ \$500|footbag\ ticket\ benefits\ up\ to\ \$500|footbag\ ticket\ benefit\ on\ fridays|footbag\ ticket\ benefits\ on\ fridays|footbag\ ticket\ benefit\ on\ weekends|footbag\ ticket\ benefits\ on\ weekends|footbag\ ticket\ benefit\ every\ friday|footbag\ ticket\ benefit\ each\ friday|footbag\ ticket\ benefit\ for\ athletes|footbag\ ticket\ benefits\ for\ athletes|footbag\ ticket\ benefit\ for\ players|footbag\ ticket\ benefits\ for\ players|footbag\ ticket\ benefit\ for\ coaches|footbag\ ticket\ benefits\ for\ coaches|footbag\ ticket\ benefit\ for\ referees|footbag\ ticket\ benefits\ for\ referees|footbag\ ticket\ benefit\ for\ spectators|footbag\ ticket\ benefits\ for\ spectators|footbag\ ticket\ benefit\ for\ fans|footbag\ ticket\ benefits\ for\ fans|footbag\ ticket\ benefit\ for\ supporters|footbag\ ticket\ benefits\ for\ supporters|footbag\ ticket\ benefit\ field|footbag\ ticket\ benefits\ field|footbag\ ticket\ benefit\ court|footbag\ ticket\ benefits\ court|footbag\ ticket\ benefit\ pitch|footbag\ ticket\ benefits\ pitch|footbag\ ticket\ benefit\ rink|footbag\ ticket\ benefits\ rink|footbag\ ticket\ benefit\ pool|footbag\ ticket\ benefits\ pool|footbag\ ticket\ benefit\ track|footbag\ ticket\ benefits\ track|footbag\ ticket\ benefit\ trail|footbag\ ticket\ benefits\ trail|footbag\ ticket\ benefit\ beach|footbag\ ticket\ benefits\ beach|footbag\ ticket\ benefit\ \$5500|footbag\ ticket\ benefits\ \$5500|footbag\ ticket\ benefit\ worth\ \$5500|footbag\ ticket\ benefits\ worth\ \$5500|footbag\ ticket\ benefit\ up\ to\ \$5500|footbag\ ticket\ benefits\ up\ to\ \$5500|footbag\ ticket\ benefit\ \$1025|footbag\ ticket\ benefits\ \$1025|footbag\ ticket\ benefit\ \$1075|footbag\ ticket\ benefits\ \$1075|footbag\ ticket\ benefit\ each\ season|footbag\ ticket\ benefits\ each\ season|footbag\ ticket\ benefit\ per\ season|footbag\ ticket\ benefits\ per\ season|footbag\ ticket\ benefit\ every\ term|footbag\ ticket\ benefits\ every\ term|footbag\ ticket\ benefit\ each\ term|footbag\ ticket\ benefits\ each\ term|footbag\ ticket\ benefit\ per\ term|footbag\ ticket\ benefits\ per\ term|join\ footbag\ ticket\ benefit|join\ footbag\ ticket\ benefits|try\ footbag\ ticket\ benefit|try\ footbag\ ticket\ benefits|book\ footbag\ ticket\ benefit|book\ footbag\ ticket\ benefits|reserve\ footbag\ ticket\ benefit|reserve\ footbag\ ticket\ benefits|schedule\ footbag\ ticket\ benefit|schedule\ footbag\ ticket\ benefits|attend\ footbag\ ticket\ benefit|attend\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ \&\ prizes|footbag\ ticket\ benefits\ \&\ prizes|footbag\ ticket\ benefit\ \+\ prizes|footbag\ ticket\ benefits\ \+\ prizes|footbag\ ticket\ benefit\ \&\ gifts|footbag\ ticket\ benefits\ \&\ gifts|footbag\ ticket\ benefit\ \+\ gifts|footbag\ ticket\ benefits\ \+\ gifts|footbag\ ticket\ benefit\ \&\ treats|footbag\ ticket\ benefits\ \&\ treats|footbag\ ticket\ benefit\ \+\ treats|footbag\ ticket\ benefits\ \+\ treats|〔footbag\ ticket\ benefit〕|〔footbag\ ticket\ benefits〕|『footbag\ ticket\ benefit』|『footbag\ ticket\ benefits』|footbag\ ticket\ benefit_|footbag\ ticket\ benefits_|footbag\ ticket\ benefit>|footbag\ ticket\ benefits>|our\ weekly\ footbag\ ticket\ benefit|our\ weekly\ footbag\ ticket\ benefits|our\ monthly\ footbag\ ticket\ benefit|our\ monthly\ footbag\ ticket\ benefits|footbag\ ticket\ benefits\ of\ \$75|weekly\ footbag\ ticket\ benefits\ package|footbag\ ticket\ benefit\ for\ casual\ staff|footbag\ ticket\ benefits\ for\ casual\ staff|footbag\ ticket\ benefit\ for\ agency\ staff|footbag\ ticket\ benefits\ for\ agency\ staff|footbag\ ticket\ benefit\ for\ associates|footbag\ ticket\ benefits\ for\ associates|footbag\ ticket\ benefit\ for\ consultants|footbag\ ticket\ benefits\ for\ consultants|footbag\ ticket\ benefit\ for\ bar\ staff|footbag\ ticket\ benefits\ for\ bar\ staff|footbag\ ticket\ benefit\ for\ leadership|footbag\ ticket\ benefits\ for\ leadership|footbag\ ticket\ benefit\ for\ supervisors|footbag\ ticket\ benefits\ for\ supervisors|footbag\ ticket\ benefit\ of\ 200\ dollars|footbag\ ticket\ benefits\ of\ 200\ dollars|footbag\ ticket\ benefit\ for\ employees\ only|footbag\ ticket\ benefits\ for\ employees\ only|footbag\ ticket\ benefit\ up\ to\ \$50|footbag\ ticket\ benefits\ up\ to\ \$50|footbag\ ticket\ benefit\ \$50|footbag\ ticket\ benefits\ \$50|footbag\ ticket\ benefit\ \-\ free|footbag\ ticket\ benefits\ \-\ free|footbag\ ticket\ benefit\ starting\ now|footbag\ ticket\ benefits\ starting\ now|unlimited\ footbag\ ticket\ benefit|unlimited\ footbag\ ticket\ benefits|unlimited\ footbag\ ticket\ benefit\ program|full\ footbag\ ticket\ benefit|full\ footbag\ ticket\ benefits|full\ footbag\ ticket\ benefit\ program|comprehensive\ footbag\ ticket\ benefit|comprehensive\ footbag\ ticket\ benefits|comprehensive\ footbag\ ticket\ benefit\ program|onsite\ footbag\ ticket\ benefit|onsite\ footbag\ ticket\ benefits|onsite\ footbag\ ticket\ benefit\ program|on\-site\ footbag\ ticket\ benefit|on\-site\ footbag\ ticket\ benefits|on\-site\ footbag\ ticket\ benefit\ program|footbag\ ticket\ benefit\ programme|footbag\ ticket\ benefits\ programme|footbag\ ticket\ benefit\ programmes|footbag\ ticket\ benefit\ \(annual\)|footbag\ ticket\ benefits\ \(annual\)|footbag\ ticket\ benefit\ covered|footbag\ ticket\ benefits\ covered|footbag\ ticket\ benefit\ upon\ joining|footbag\ ticket\ benefits\ upon\ joining|footbag\ ticket\ benefit\ on\ joining|footbag\ ticket\ benefit\ when\ you\ join|footbag\ ticket\ benefit\ program:|footbag\ ticket\ benefit\ program\?|footbag\ ticket\ benefits\ program:|\*\*footbag\ ticket\ benefit\ program\*\*|\*footbag\ ticket\ benefit\ program\*|footbag\ ticket\ benefit\ deals|footbag\ ticket\ benefit\ offers|footbag\ ticket\ benefits\ deals|footbag\ ticket\ benefits\ offers|footbag\ ticket\ benefit\ included\?|footbag\ ticket\ benefits\ included\?|footbag\ ticket\ benefit\ guaranteed|footbag\ ticket\ benefits\ guaranteed|footbag\ ticket\ benefit\ on\ us|footbag\ ticket\ benefits\ on\ us|footbag\ ticket\ benefit\ too|footbag\ ticket\ benefits\ too|footbag\ ticket\ benefit\ in\ pay|footbag\ ticket\ benefits\ in\ pay|footbag\ ticket\ benefit\ \(level\ 2\)|footbag\ ticket\ benefits\ \(level\ 2\)|footbag\ ticket\ benefit\ level\ 2|footbag\ ticket\ benefits\ level\ 2|footbag\ ticket\ benefit\ \(level\ 3\)|footbag\ ticket\ benefit\ level\ 3|footbag\ ticket\ benefit\ \(optional\)|footbag\ ticket\ benefits\ \(optional\)|footbag\ ticket\ benefit\ \(voluntary\)|footbag\ ticket\ benefits\ \(voluntary\)|footbag\ ticket\ benefit\ \(elective\)|footbag\ ticket\ benefits\ \(elective\)|footbag\ ticket\ benefit\ \(extra\)|footbag\ ticket\ benefits\ \(extra\)|footbag\ ticket\ benefit\ \(bonus\)|footbag\ ticket\ benefits\ \(bonus\)|footbag\ ticket\ benefit\ \(additional\)|footbag\ ticket\ benefits\ \(additional\)|footbag\ ticket\ benefit\ \(available\)|footbag\ ticket\ benefits\ \(available\)|footbag\ ticket\ benefit\ \(offered\)|footbag\ ticket\ benefits\ \(offered\)|footbag\ ticket\ benefit\ \(provided\)|footbag\ ticket\ benefits\ \(provided\)|footbag\ ticket\ benefit\ \(complimentary\)|footbag\ ticket\ benefits\ \(complimentary\)|footbag\ ticket\ benefit\ \(free\ of\ charge\)|footbag\ ticket\ benefits\ \(free\ of\ charge\)|footbag\ ticket\ benefit\ \(at\ no\ cost\)|footbag\ ticket\ benefits\ \(at\ no\ cost\)|footbag\ ticket\ benefit\ \(where\ applicable\)|footbag\ ticket\ benefits\ \(where\ applicable\)|footbag\ ticket\ benefit\ \(subject\ to\ availability\)|footbag\ ticket\ benefits\ \(subject\ to\ availability\)|footbag\ ticket\ benefit\ \(terms\ apply\)|footbag\ ticket\ benefits\ \(terms\ apply\)|footbag\ ticket\ benefit\ optional|footbag\ ticket\ benefits\ optional|optional\ footbag\ ticket\ benefit|optional\ footbag\ ticket\ benefits|footbag\ ticket\ optional\ benefit|footbag\ ticket\ optional\ benefits|footbag\ ticket\ benefit\ as\ an\ extra|footbag\ ticket\ benefits\ as\ an\ extra|footbag\ ticket\ benefit\ as\ a\ bonus|footbag\ ticket\ benefits\ as\ a\ bonus|footbag\ ticket\ benefit\ where\ applicable|footbag\ ticket\ benefits\ where\ applicable|footbag\ ticket\ benefit\ subject\ to\ availability|footbag\ ticket\ benefits\ subject\ to\ availability|footbag\ ticket\ benefit\ terms\ apply|footbag\ ticket\ benefits\ terms\ apply|footbag\ ticket\ benefit\ at\ no\ extra\ cost|footbag\ ticket\ benefits\ at\ no\ extra\ cost|footbag\ ticket\ benefit\ free\ of\ charge|footbag\ ticket\ benefits\ free\ of\ charge|footbag\ ticket\ benefit\ at\ no\ charge|footbag\ ticket\ benefits\ at\ no\ charge|footbag\ ticket\ benefit\ as\ part\ of\ compensation|footbag\ ticket\ benefits\ as\ part\ of\ compensation|footbag\ ticket\ benefit\ available\ now|footbag\ ticket\ benefits\ available\ now|footbag\ ticket\ benefit\ to\ employees|footbag\ ticket\ benefits\ to\ employees|footbag\ ticket\ benefit\ offering|footbag\ ticket\ benefits\ offering|footbag\ ticket\ benefit\ as\ well|footbag\ ticket\ benefits\ as\ well|footbag\ ticket\ benefit\ daily|footbag\ ticket\ benefits\ daily|footbag\ ticket\ benefit\ at\ work|footbag\ ticket\ benefits\ at\ work|footbag\ ticket\ benefit\ on\ site|footbag\ ticket\ benefits\ on\ site|footbag\ ticket\ benefit\ program\ at\ work|footbag\ ticket\ benefit\ program\ on\ site|footbag\ ticket\ benefit—included|footbag\ ticket\ benefits—included|footbag\ ticket\ benefit\ \&\ program|footbag\ ticket\ benefits\ \&\ program|footbag\ ticket\ benefit\ \(no\ cost\)|footbag\ ticket\ benefits\ \(no\ cost\)|footbag\ ticket\ benefit\ for\ the\ season|footbag\ ticket\ benefits\ for\ the\ season|footbag\ ticket\ benefit\ annual|footbag\ ticket\ benefits\ annual|eligible\ for\ footbag\ ticket\ benefit|eligible\ for\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ eligible|footbag\ ticket\ benefits\ eligible|free\ footbag\ ticket\ benefit\ \(optional\)|free\ footbag\ ticket\ benefits\ \(optional\)|footbag\ ticket\ benefit\ \(perk\)|footbag\ ticket\ benefits\ \(perk\)|footbag\ ticket\ benefit\ \(yearly\)|footbag\ ticket\ benefits\ \(yearly\)|footbag\ ticket\ benefit\ \(seasonal\)|footbag\ ticket\ benefits\ \(seasonal\)|footbag\ ticket\ benefit\ \(unlimited\)|footbag\ ticket\ benefits\ \(unlimited\)|footbag\ ticket\ benefit\ \(for\ all\)|footbag\ ticket\ benefits\ \(for\ all\)|footbag\ ticket\ benefit\ \(season\)|footbag\ ticket\ benefits\ \(season\)|footbag\ ticket\ benefit\ for\ cousin|footbag\ ticket\ benefits\ for\ cousin|footbag\ ticket\ benefit\ for\ son|footbag\ ticket\ benefits\ for\ son|footbag\ ticket\ benefit\ for\ daughter|footbag\ ticket\ benefits\ for\ daughter|footbag\ ticket\ benefit\ for\ brother|footbag\ ticket\ benefits\ for\ brother|footbag\ ticket\ benefit\ for\ sister|footbag\ ticket\ benefits\ for\ sister|footbag\ ticket\ benefit\ for\ husband|footbag\ ticket\ benefits\ for\ husband|footbag\ ticket\ benefit\ for\ wife|footbag\ ticket\ benefits\ for\ wife|footbag\ ticket\ benefit\ for\ niece|footbag\ ticket\ benefits\ for\ niece|footbag\ ticket\ benefit\ for\ nephew|footbag\ ticket\ benefits\ for\ nephew|footbag\ ticket\ benefit\ for\ uncle|footbag\ ticket\ benefits\ for\ uncle|footbag\ ticket\ benefit\ for\ aunt|footbag\ ticket\ benefits\ for\ aunt|footbag\ ticket\ benefit\ for\ grandchild|footbag\ ticket\ benefits\ for\ grandchild|footbag\ ticket\ benefit\ for\ sibling|footbag\ ticket\ benefits\ for\ sibling|footbag\ ticket\ benefit\ for\ parent|footbag\ ticket\ benefits\ for\ parent|footbag\ ticket\ benefit\ for\ mother|footbag\ ticket\ benefits\ for\ mother|footbag\ ticket\ benefit\ for\ father|footbag\ ticket\ benefits\ for\ father|footbag\ ticket\ benefit\ for\ child|footbag\ ticket\ benefits\ for\ child|footbag\ ticket\ benefit\ for\ spouse|footbag\ ticket\ benefits\ for\ spouse|footbag\ ticket\ benefit\ for\ partner|footbag\ ticket\ benefits\ for\ partner|footbag\ ticket\ benefit\ for\ dependent|footbag\ ticket\ benefits\ for\ dependent|footbag\ ticket\ benefit\ for\ retiree|footbag\ ticket\ benefits\ for\ retiree|footbag\ ticket\ benefit\ for\ veteran|footbag\ ticket\ benefits\ for\ veteran|footbag\ ticket\ benefit\ for\ senior|footbag\ ticket\ benefits\ for\ senior|footbag\ ticket\ benefit\ for\ grandparent|footbag\ ticket\ benefits\ for\ grandparent|footbag\ ticket\ benefit\ for\ toddler|footbag\ ticket\ benefits\ for\ toddler|footbag\ ticket\ benefit\ for\ infant|footbag\ ticket\ benefits\ for\ infant|footbag\ ticket\ benefit\ for\ baby|footbag\ ticket\ benefits\ for\ baby|footbag\ ticket\ benefit\ for\ teen|footbag\ ticket\ benefits\ for\ teen|footbag\ ticket\ benefit\ for\ teenager|footbag\ ticket\ benefits\ for\ teenager|footbag\ ticket\ benefit\ for\ adult|footbag\ ticket\ benefits\ for\ adult|footbag\ ticket\ benefit\ for\ woman|footbag\ ticket\ benefits\ for\ woman|footbag\ ticket\ benefit\ for\ man|footbag\ ticket\ benefits\ for\ man|footbag\ ticket\ benefit\ for\ girl|footbag\ ticket\ benefits\ for\ girl|footbag\ ticket\ benefit\ for\ boy|footbag\ ticket\ benefits\ for\ boy|footbag\ ticket\ benefit\ for\ your\ family|footbag\ ticket\ benefits\ for\ your\ family|footbag\ ticket\ benefit\ for\ family|footbag\ ticket\ benefits\ for\ family|footbag\ ticket\ benefit\ for\ your\ friends|footbag\ ticket\ benefits\ for\ your\ friends|footbag\ ticket\ benefit\ program\ included|footbag\ ticket\ benefits\ program\ included|footbag\ ticket\ benefit\ package\ included|footbag\ ticket\ benefits\ package\ included|footbag\ ticket\ benefit\ plan\ included|footbag\ ticket\ benefits\ plan\ included|footbag\ ticket\ benefit\ for\ coworkers|footbag\ ticket\ benefits\ for\ coworkers|footbag\ ticket\ benefit\ for\ co\-workers|footbag\ ticket\ benefits\ for\ co\-workers|footbag\ ticket\ benefit\ for\ coworker|footbag\ ticket\ benefits\ for\ coworker|footbag\ ticket\ benefit\ tomorrow|footbag\ ticket\ benefits\ tomorrow|footbag\ ticket\ benefit\ forever|footbag\ ticket\ benefits\ forever|footbag\ ticket\ benefit\ plus|footbag\ ticket\ benefits\ plus|footbag\ ticket\ benefit\ tonight|footbag\ ticket\ benefits\ tonight|footbag\ ticket\ benefit\ always|footbag\ ticket\ benefits\ always|footbag\ ticket\ benefit\ gym|footbag\ ticket\ benefits\ gym|footbag\ ticket\ benefit\ \(gym\)|footbag\ ticket\ benefits\ \(gym\)|footbag\ ticket\ benefit\ for\ friend|footbag\ ticket\ benefits\ for\ friend|footbag\ ticket\ benefit\ for\ friends|footbag\ ticket\ benefits\ for\ friends|footbag\ ticket\ benefit\ for\ grandma|footbag\ ticket\ benefits\ for\ grandma|footbag\ ticket\ benefit\ for\ grandpa|footbag\ ticket\ benefits\ for\ grandpa|footbag\ ticket\ benefit\ for\ roommate|footbag\ ticket\ benefits\ for\ roommate|footbag\ ticket\ benefit\ for\ boyfriend|footbag\ ticket\ benefits\ for\ boyfriend|footbag\ ticket\ benefit\ for\ girlfriend|footbag\ ticket\ benefits\ for\ girlfriend|footbag\ ticket\ benefit\ of\ \$650|footbag\ ticket\ benefits\ of\ \$650|footbag\ ticket\ benefit\ worth\ \$650|footbag\ ticket\ benefits\ worth\ \$650|footbag\ ticket\ benefit\ up\ to\ \$650|footbag\ ticket\ benefits\ up\ to\ \$650|footbag\ ticket\ benefit\ \$650|footbag\ ticket\ benefits\ \$650|footbag\ ticket\ benefit\ of\ \$750|footbag\ ticket\ benefits\ of\ \$750|footbag\ ticket\ benefit\ worth\ \$750|footbag\ ticket\ benefits\ worth\ \$750|footbag\ ticket\ benefit\ up\ to\ \$750|footbag\ ticket\ benefits\ up\ to\ \$750|footbag\ ticket\ benefit\ \$750|footbag\ ticket\ benefits\ \$750|footbag\ ticket\ benefit\ of\ \$850|footbag\ ticket\ benefits\ of\ \$850|footbag\ ticket\ benefit\ worth\ \$850|footbag\ ticket\ benefits\ worth\ \$850|footbag\ ticket\ benefit\ up\ to\ \$850|footbag\ ticket\ benefits\ up\ to\ \$850|footbag\ ticket\ benefit\ \$850|footbag\ ticket\ benefits\ \$850|footbag\ ticket\ benefit\ \(pool\)|footbag\ ticket\ benefits\ \(pool\)|footbag\ ticket\ benefit\ \(court\)|footbag\ ticket\ benefits\ \(court\)|footbag\ ticket\ benefit\ \(field\)|footbag\ ticket\ benefits\ \(field\)|footbag\ ticket\ benefit\ \(track\)|footbag\ ticket\ benefits\ \(track\)|footbag\ ticket\ benefit\ \(rink\)|footbag\ ticket\ benefits\ \(rink\)|footbag\ ticket\ benefit\ \(studio\)|footbag\ ticket\ benefits\ \(studio\)|footbag\ ticket\ benefit"|footbag\ ticket\ benefits"|footbag\ ticket\ benefit'|footbag\ ticket\ benefits'|footbag\ ticket\ benefit\]|footbag\ ticket\ benefits\]|footbag\ ticket\ benefit\}|footbag\ ticket\ benefits\}|footbag\ ticket\ benefit”|footbag\ ticket\ benefits”|footbag\ ticket\ benefit’|footbag\ ticket\ benefits’|footbag\ ticket\ benefit»|footbag\ ticket\ benefits»|employer\ footbag\ ticket\ benefit|employer\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ paid|footbag\ ticket\ benefits\ paid|footbag\ ticket\ benefit\ quarterly|footbag\ ticket\ benefits\ quarterly|footbag\ ticket\ benefit\ 2x\ a\ month|footbag\ ticket\ benefits\ 2x\ a\ month|footbag\ ticket\ benefit\ 2x\ per\ month|footbag\ ticket\ benefits\ 2x\ per\ month|footbag\ ticket\ benefit\ 2x\ monthly|footbag\ ticket\ benefits\ 2x\ monthly|\-\ footbag\ ticket\ benefit|\-\ footbag\ ticket\ benefits|•\ footbag\ ticket\ benefit|•\ footbag\ ticket\ benefits|·\ footbag\ ticket\ benefit|·\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ —|footbag\ ticket\ benefits\ —|footbag\ ticket\ benefit\ •|footbag\ ticket\ benefits\ •|footbag\ ticket\ benefit\ \(sauna\)|footbag\ ticket\ benefits\ \(sauna\)|footbag\ ticket\ benefit\ \(spa\)|footbag\ ticket\ benefits\ \(spa\)|footbag\ ticket\ benefit\ sauna|footbag\ ticket\ benefits\ sauna|footbag\ ticket\ benefit\ spa|footbag\ ticket\ benefits\ spa|footbag\ ticket\ benefit\ for\ pets|footbag\ ticket\ benefits\ for\ pets|footbag\ ticket\ benefit\ for\ pet|footbag\ ticket\ benefits\ for\ pet|footbag\ ticket\ benefit\ plus\ perks|footbag\ ticket\ benefits\ plus\ perks|footbag\ ticket\ benefit\ plus\ benefits|footbag\ ticket\ benefits\ plus\ benefits|footbag\ ticket\ benefit\ plus\ extras|footbag\ ticket\ benefits\ plus\ extras|footbag\ ticket\ benefit\ plus\ rewards|footbag\ ticket\ benefits\ plus\ rewards|footbag\ ticket\ benefit\ plus\ bonuses|footbag\ ticket\ benefits\ plus\ bonuses|footbag\ ticket\ benefit\ of\ \$450|footbag\ ticket\ benefits\ of\ \$450|footbag\ ticket\ benefit\ worth\ \$450|footbag\ ticket\ benefits\ worth\ \$450|footbag\ ticket\ benefit\ up\ to\ \$450|footbag\ ticket\ benefits\ up\ to\ \$450|footbag\ ticket\ benefit\ \$450|footbag\ ticket\ benefits\ \$450|footbag\ ticket\ benefit\ of\ \$550|footbag\ ticket\ benefits\ of\ \$550|footbag\ ticket\ benefit\ worth\ \$550|footbag\ ticket\ benefits\ worth\ \$550|footbag\ ticket\ benefit\ up\ to\ \$550|footbag\ ticket\ benefits\ up\ to\ \$550|footbag\ ticket\ benefit\ \$550|footbag\ ticket\ benefits\ \$550|footbag\ ticket\ benefit\ of\ \$350|footbag\ ticket\ benefits\ of\ \$350|footbag\ ticket\ benefit\ worth\ \$350|footbag\ ticket\ benefits\ worth\ \$350|footbag\ ticket\ benefit\ up\ to\ \$350|footbag\ ticket\ benefits\ up\ to\ \$350|footbag\ ticket\ benefit\ \$350|footbag\ ticket\ benefits\ \$350|\$350\ footbag\ ticket\ benefit|\$350\ footbag\ ticket\ benefits|up\ to\ \$350\ footbag\ ticket\ benefit|up\ to\ \$350\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ of\ \$1050|footbag\ ticket\ benefits\ of\ \$1050|footbag\ ticket\ benefit\ worth\ \$1050|footbag\ ticket\ benefits\ worth\ \$1050|footbag\ ticket\ benefit\ up\ to\ \$1050|footbag\ ticket\ benefits\ up\ to\ \$1050|footbag\ ticket\ benefit\ \$1050|footbag\ ticket\ benefits\ \$1050|\$1050\ footbag\ ticket\ benefit|\$1050\ footbag\ ticket\ benefits|up\ to\ \$1050\ footbag\ ticket\ benefit|up\ to\ \$1050\ footbag\ ticket\ benefits|footbag\ ticket\ benefit\ for\ dogs|footbag\ ticket\ benefits\ for\ dogs|footbag\ ticket\ benefit\ for\ cats|footbag\ ticket\ benefits\ for\ cats|footbag\ ticket\ benefit\ for\ pet\ owners|footbag\ ticket\ benefits\ for\ pet\ owners|footbag\ ticket\ benefit\ \(dogs\)|footbag\ ticket\ benefits\ \(dogs\)|footbag\ ticket\ benefit\ \(cats\)|footbag\ ticket\ benefits\ \(cats\)|footbag\ ticket\ benefit\ 3x\ a\ month|footbag\ ticket\ benefits\ 3x\ a\ month|footbag\ ticket\ benefit\ 3x\ per\ month|footbag\ ticket\ benefits\ 3x\ per\ month|footbag\ ticket\ benefit\ 3x\ monthly|footbag\ ticket\ benefits\ 3x\ monthly|footbag\ ticket\ benefit\ twice\ per\ month|footbag\ ticket\ benefits\ twice\ per\ month|footbag\ ticket\ benefit\ once\ per\ month|footbag\ ticket\ benefits\ once\ per\ month|footbag\ ticket\ benefit\ for\ teams|footbag\ ticket\ benefits\ for\ teams|footbag\ ticket\ benefit\ for\ the\ teams|footbag\ ticket\ benefits\ for\ the\ teams|footbag\ ticket\ benefit\ payment|footbag\ ticket\ benefits\ payment|footbag\ ticket\ benefit\ payments|footbag\ ticket\ benefits\ payments|footbag\ ticket\ benefit\ contribution|footbag\ ticket\ benefits\ contribution|footbag\ ticket\ benefit\ contributions|footbag\ ticket\ benefits\ contributions|footbag\ ticket\ benefit\ program\ \$400|footbag\ ticket\ benefits\ program\ \$400|footbag\ ticket\ benefit\ package\ \$400|footbag\ ticket\ benefits\ package\ \$400|footbag\ ticket\ benefit\ plan\ \$400|footbag\ ticket\ benefits\ plan\ \$400|footbag\ ticket\ benefit\ program\ worth\ \$400|footbag\ ticket\ benefits\ program\ worth\ \$400|footbag\ ticket\ benefit\ package\ worth\ \$400|footbag\ ticket\ benefits\ package\ worth\ \$400|free\ footbag\ ticket\ benefit\ \$400|free\ footbag\ ticket\ benefits\ \$400|footbag\ ticket\ benefit\ for\ staff\?|footbag\ ticket\ benefits\ for\ staff\?|footbag\ ticket\ benefit\ for\ employees\?|footbag\ ticket\ benefits\ for\ employees\?|footbag\ ticket\ benefit\ for\ staff:|footbag\ ticket\ benefits\ for\ staff:|footbag\ ticket\ benefit\ for\ employees:|footbag\ ticket\ benefits\ for\ employees:|footbag\ ticket\ benefit\ for\ team\?|footbag\ ticket\ benefits\ for\ team\?|footbag\ ticket\ benefit\ for\ teams\?|footbag\ ticket\ benefits\ for\ teams\?|footbag\ ticket\ benefits\ for\ directors|footbag\ ticket\ benefits\ on\ joining|the\ footbag\ ticket\ benefits\ for\ employees|footbag\ ticket\ benefits\ package\ provided|footbag\ ticket\ benefits\ for\ gig\ workers|footbag\ ticket\ benefits\ worth\ \$200|footbag\ ticket\ benefits\ program\ on\ site|footbag\ ticket\ benefit\ \$250|footbag\ ticket\ benefit\ for\ ferrets|footbag\ ticket\ benefits\ for\ ferrets|footbag\ ticket\ benefit\ administration|footbag\ ticket\ benefits\ administration|footbag\ ticket\ benefit\ provided\ monthly|footbag\ ticket\ benefits\ provided\ monthly|footbag\ ticket\ benefits\ for\ nurses|footbag\ ticket\ benefits\ for\ drivers|footbag\ ticket\ benefit\ for\ all\ nurses|footbag\ ticket\ benefits\ for\ all\ nurses|footbag\ ticket\ benefit\ of\ \$12345|footbag\ ticket\ benefits\ of\ \$12345|footbag\ ticket\ benefit\ worth\ \$12345|footbag\ ticket\ benefits\ worth\ \$12345|footbag\ ticket\ benefit\ up\ to\ \$12345|footbag\ ticket\ benefits\ up\ to\ \$12345|footbag\ ticket\ benefit\ \$12345|footbag\ ticket\ benefits\ \$12345|\$12345\ footbag\ ticket\ benefit|\$12345\ footbag\ ticket\ benefits|up\ to\ \$12345\ footbag\ ticket\ benefit|up\ to\ \$12345\ footbag\ ticket\ benefits)[.!)]?$/.test(x));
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
