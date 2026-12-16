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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rackets\ pass\ benefit|rackets\ pass\ benefit\ program|rackets\ pass\ provided\ benefit|rackets\ pass\ allowance\ benefit|rackets\ pass\ stipend\ benefit|rackets\ pass\ coverage\ benefit|rackets\ pass\ perk\ benefit\ program|rackets\ pass\ access\ benefit\ program|rackets\ pass\ benefit\ provided|employee\ rackets\ pass\ benefit|rackets\ pass\ benefit\ program\ provided|rackets\ pass\ benefits|rackets\ pass\ benefit\ included|rackets\ pass\ benefit\ package|includes\ rackets\ pass\ benefit|free\ rackets\ pass\ benefit|rackets\ pass\ benefit\-program|rackets\-pass\ benefit\-program|rackets\ pass\ benefit\ plan|rackets\ pass\ benefit\ offered|rackets\ pass\ benefits\ program|rackets\ pass\-benefit|rackets\-pass\ benefit|rackets\-pass\-benefit|rackets\ pass\-benefit\ program|rackets\ pass\ benefits\ package|employee\ rackets\ pass\ benefits|rackets\ pass\ benefits\ included|rackets\-pass\ benefits|rackets\ pass\ benefits\ plan|rackets\ pass\ benefits\ offered|includes\ rackets\ pass\ benefits|free\ rackets\ pass\ benefits|a\ rackets\ pass\ benefit|the\ rackets\ pass\ benefit|\(rackets\ pass\ benefit\)|rackets\ pass\ benefit\?|rackets\ pass\ benefit:|rackets\ pass\ benefits\ program\ provided|rackets–pass\ benefit|a\ rackets\ pass\ benefits|the\ rackets\ pass\ benefits|free\ rackets\ pass\ benefits\ program|includes\ rackets\ pass\ benefit\ program|free\ rackets\ pass\ benefit\ program|rackets\ pass\ benefit\ available|rackets\ pass\ benefits\ available|employee\ rackets\ pass\ benefits\ program|our\ rackets\ pass\ benefit|with\ rackets\ pass\ benefit|rackets\ pass–benefit|rackets\ pass\ benefit\ for\ employees|rackets\ pass\ benefits\ for\ employees|rackets\ pass\ benefit\ for\ all\ employees|rackets\ pass\ benefits\ for\ all\ employees|rackets\ pass\ benefit\ for\ staff|rackets\ pass\ benefits\ for\ staff|rackets\ pass\ benefit\ for\ all\ staff|rackets\ pass\ benefits\ for\ all\ staff|rackets—pass\ benefit|rackets\ pass—benefit|rackets—pass\ benefits|rackets\ pass—benefits|rackets–pass\ benefits|rackets\ pass–benefits|rackets\ pass\-benefits|rackets\-pass\-benefits|rackets\ pass\-benefits\ program|rackets\-pass\ benefits\ program|rackets\-pass\ benefit\ program|rackets\-pass\ benefit\ plan|rackets\-pass\ benefits\ plan|rackets\ pass\ benefit\ programs|rackets\ pass\ benefits\ programs|rackets\ pass\ benefits\-program|rackets–pass\ benefit\ program|rackets—pass\ benefit\ program|a\ rackets\ pass\ benefit\ program|the\ rackets\ pass\ benefit\ program|a\ rackets\ pass\ benefits\ program|rackets–pass–benefit|rackets–pass–benefits|rackets—pass—benefit|rackets\ pass\ benefit\ for\ team|rackets\ pass\ benefits\ for\ team|rackets\ pass\ benefit\ for\ the\ team|rackets\ pass\ benefits\ for\ the\ team|including\ rackets\ pass\ benefit|including\ rackets\ pass\ benefits|includes\ a\ rackets\ pass\ benefit|includes\ the\ rackets\ pass\ benefit|including\ a\ rackets\ pass\ benefit|including\ the\ rackets\ pass\ benefit|your\ rackets\ pass\ benefit|rackets\ pass\ benefit\ packages|rackets\ pass\ benefit\ plans|rackets\ pass\ benefits\ packages|rackets\ pass\ benefits\ plans|rackets\ pass\ benefit\ for\ everyone|rackets\ pass\ benefits\ for\ everyone|rackets\ pass\ benefit\ for\ members|rackets\ pass\ benefit\ for\ workers|rackets—pass—benefits|rackets\ pass\ benefit\ for\ team\ members|rackets\ pass\ benefits\ for\ team\ members|rackets\ pass\ benefit\ for\ colleagues|rackets\ pass\ benefits\ for\ colleagues|rackets\ pass\ benefit\ for\ teammates|rackets\ pass\ benefits\ for\ teammates|rackets\ pass\ benefits\ for\ workers|rackets\ pass\ benefit\ for\ all\ workers|rackets\ pass\ benefit\ for\ personnel|rackets\ pass\ benefits\ for\ personnel|rackets\ pass\ benefits\ for\ all\ workers|rackets\ pass\ benefit\ for\ all\ colleagues|rackets\ pass\ benefits\ for\ all\ colleagues|rackets\ pass\ benefit\ for\ all\ teammates|rackets\ pass\ benefits\ for\ all\ teammates|rackets\ pass\ benefit\ for\ all\ personnel|rackets\ pass\ benefits\ for\ all\ personnel|rackets\ pass\ benefits\ for\ all\ members|rackets\ pass\ benefit\ for\ all\ members|rackets\ pass\ benefit\ program\ for\ employees|rackets\ pass\ benefits\ program\ for\ employees|rackets\ pass\ benefit\ plan\ for\ staff|rackets\ pass\ benefits\ plan\ for\ staff|rackets\ pass\ benefit\ program\ for\ staff|rackets\ pass\ benefit\ plan\ for\ employees|rackets\ pass\ benefits\ program\ for\ staff|rackets\ pass\ benefits\ plan\ for\ employees|rackets\ pass\ benefit\ for\ our\ staff|rackets\ pass\ benefits\ for\ our\ staff|rackets\ pass\ benefit\ for\ our\ team|rackets\ pass\ benefits\ for\ our\ team|rackets\ pass\ benefit\ for\ our\ employees|employee\ rackets\ pass\ benefit\ program|employee\ rackets\ pass\ benefit\ plan|employees\ rackets\ pass\ benefit\ program|staff\ rackets\ pass\ benefit\ program|monthly\ rackets\ pass\ benefit|monthly\ rackets\ pass\ benefits|monthly\ rackets\ pass\ benefit\ program|monthly\ rackets\ pass\ benefits\ program|monthly\ rackets\ pass\ benefit\ plan|monthly\ rackets\ pass\ benefits\ plan|free\ rackets\ pass\ benefit\ plan|free\ rackets\ pass\ benefits\ plan|rackets\ pass\ benefit\ plan\ provided|rackets\ pass\ benefits\ plan\ provided|rackets\ pass\ benefit\ package\ provided|our\ rackets\ pass\ benefits|rackets\-pass\ benefit\ for\ staff|rackets\-pass\ benefits\ for\ staff|rackets\-pass\ benefit\ for\ employees|rackets\-pass\ benefit\ for\ team|rackets\-pass\ benefit\ for\ all\ employees|rackets\-pass\ benefit\ for\ all\ staff|rackets\ pass\ benefit\ for\ contractors|rackets\ pass\ benefits\ for\ contractors|rackets\ pass\ benefit\ scheme|rackets\ pass\ benefits\ scheme|a\ rackets\-pass\-benefit|a\ rackets\-pass\ benefit|a\ rackets\ pass\-benefit|the\ rackets\-pass\-benefit|the\ rackets\-pass\ benefits|the\ rackets\ pass\-benefits|the\ rackets\-pass\-benefits|rackets\-pass\ benefits\ programs|rackets\-pass\-benefits\ programs|rackets\ pass\-benefits\ programs|annual\ rackets\ pass\ benefit|annual\ rackets\ pass\ benefits|annual\ rackets\ pass\ benefit\ program|annual\ rackets\ pass\ benefit\ plan|rackets\ pass\ benefit\ for\ interns|rackets\ pass\ benefits\ for\ interns|rackets\ pass\ benefit\ program\ for\ interns|generous\ rackets\ pass\ benefit|generous\ rackets\ pass\ benefits|rackets\ pass\ benefit\ for\ you|rackets\ pass\ benefits\ for\ you|with\ a\ rackets\ pass\ benefit|with\ a\ rackets\ pass\ benefits|rackets\ pass\ benefit\ program\ for\ team|rackets\ pass\ benefits\ program\ for\ team|rackets\ pass\ benefit\ plan\ for\ team|rackets\ pass\ benefits\ plan\ for\ team|rackets\ pass\ benefit\ program\ for\ the\ team|rackets\ pass\ benefit\ plan\ for\ the\ team|rackets\ pass\ benefit\ program\ for\ our\ team|rackets\ pass\ benefit\ plan\ for\ our\ team|rackets\ pass\ benefit\ package\ for\ team|rackets\ pass\ benefits\ package\ for\ team|rackets\ pass\ benefit\ programs\ for\ team|rackets\ pass\ benefit\ plans\ for\ team|rackets\ pass\ benefit\ for\ new\ hires|rackets\ pass\ benefits\ for\ new\ hires|rackets\ pass\ benefit\ program\ for\ new\ hires|quarterly\ rackets\ pass\ benefit|quarterly\ rackets\ pass\ benefits|quarterly\ rackets\ pass\ benefit\ program|quarterly\ rackets\ pass\ benefit\ plan|rackets\ passs\ benefit|rackets\ passs\ benefits|rackets\ pass\ benefit\ monthly|rackets\ pass\ benefits\ monthly|wellness\ rackets\ pass\ benefit|rackets\ pass\ benefit\.\.\.|rackets\ pass\ benefit\ program\ for\ all\ employees|rackets\ pass\ benefit\ plan\ for\ all\ staff|rackets\ pass\ benefit\ package\ for\ employees|rackets\ pass\ benefit\ program\ for\ contractors|rackets\ pass\ benefit\ scheme\ for\ employees|rackets\ pass\ benefit\ for\ all\ team\ members|rackets\ pass\ benefit\ available\ for\ employees|rackets\ pass\ benefit\ included\ for\ staff|rackets\ pass\ benefit\ stipend|rackets\ pass\ benefit\ of\ \$100|rackets\ pass\ benefits\ program\ for\ all\ employees|rackets\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ rackets\ pass\ benefit|free\ monthly\ rackets\ pass\ benefits|monthly\ free\ rackets\ pass\ benefit|free\ weekly\ rackets\ pass\ benefit|free\ annual\ rackets\ pass\ benefit|free\ quarterly\ rackets\ pass\ benefit|weekly\ rackets\ pass\ benefit|weekly\ rackets\ pass\ benefits|daily\ rackets\ pass\ benefit|daily\ rackets\ pass\ benefits|generous\ rackets\ pass\ benefit\ program|generous\ rackets\ pass\ benefits\ program|generous\ rackets\ pass\ benefit\ plan|generous\ rackets\ pass\ benefit\ package|monthly\ rackets\ pass\ benefit\ package|monthly\ rackets\ pass\ benefits\ package|annual\ rackets\ pass\ benefit\ package|quarterly\ rackets\ pass\ benefit\ package|weekly\ rackets\ pass\ benefit\ package|monthly\ rackets\ pass\ stipend\ benefit|rackets\ pass\ benefit\ entitlement|rackets\ pass\ benefits\ entitlement|rackets\ pass\ benefit\ offer|rackets\ pass\ benefits\ offer|rackets\ pass\ benefit\ perk|rackets\ pass\ benefits\ perk|rackets\ pass\ benefit\ available\ for\ staff|rackets\ pass\ benefit\ \(included\)|rackets\ pass\ benefits\ \(included\)|free\ rackets\ pass\ benefit\ for\ staff|free\ rackets\ pass\ benefits\ for\ staff|free\ rackets\ pass\ benefit\ for\ employees|free\ rackets\ pass\ benefits\ for\ employees|free\ rackets\ pass\ benefit\ for\ team|free\ rackets\ pass\ benefit\ for\ all\ staff|free\ rackets\ pass\ benefit\ for\ our\ staff|free\ rackets\ pass\ benefit\ for\ our\ team|our\ rackets\ pass\ benefit\ program|our\ rackets\ pass\ benefits\ program|our\ rackets\ pass\ benefit\ plan|our\ rackets\ pass\ benefits\ plan|our\ rackets\ pass\ benefit\ package|our\ rackets\ pass\ benefits\ package|your\ rackets\ pass\ benefit\ program|your\ rackets\ pass\ benefit\ plan|rackets\ pass\ benefit\ for\ remote\ staff|rackets\ pass\ benefits\ for\ remote\ staff|rackets\ pass\ benefit\ for\ remote\ employees|rackets\ pass\ benefits\ for\ remote\ employees|rackets\ pass\ benefit\ for\ remote\ team|rackets\ pass\ benefit\ for\ remote\ workers|rackets\ pass\ benefit\ for\ remote\ team\ members|remote\ rackets\ pass\ benefit|remote\ rackets\ pass\ benefits|remote\ rackets\ pass\ benefit\ program|rackets\ pass\ benefit\ for\ hybrid\ staff|rackets\ pass\ benefit\ for\ hybrid\ employees|hybrid\ rackets\ pass\ benefit|rackets\ pass\ benefit\ for\ on\-site\ staff|staff\ rackets\ pass\ benefit|staff\ rackets\ pass\ benefits|rackets\ pass\ benefit\ schemes|rackets\ pass\ benefits\ schemes|rackets\ pass\ benefit\ of\ \$50|rackets\ pass\ benefits\ of\ \$50|rackets\ pass\ benefit\ of\ \$25|rackets\ pass\ benefit\ of\ \$200|monthly\ free\ rackets\ pass\ benefits|free\ monthly\ rackets\ pass\ benefit\ program|with\ rackets\ pass\ benefits|with\ the\ rackets\ pass\ benefit|with\ the\ rackets\ pass\ benefits|our\ rackets\ pass\ benefit\ for\ staff|our\ rackets\ pass\ benefits\ for\ staff|our\ rackets\ pass\ benefit\ for\ employees|our\ rackets\ pass\ benefit\ for\ team|your\ rackets\ pass\ benefit\ for\ staff|rackets\ pass\ benefits\ provided|rackets\ pass\ benefit\ provided\ for\ staff|weekly\ rackets\ pass\ benefit\ program|weekly\ rackets\ pass\ benefits\ program|weekly\ rackets\ pass\ benefit\ plan|daily\ rackets\ pass\ benefit\ program|rackets\ pass\ benefit\ for\ part\-timers|rackets\ pass\ benefits\ for\ part\-timers|rackets\ pass\ benefit\ for\ part\-time\ staff|rackets\ pass\ benefit\ for\ full\-time\ staff|complimentary\ rackets\ pass\ benefit|complimentary\ rackets\ pass\ benefits|rackets\ pass\ benefit\ for\ vendors|rackets\ pass\ benefits\ for\ vendors|rackets\ pass\ benefit\ onsite|rackets\ pass\ benefits\ onsite|rackets\ pass\ benefit\ on\-site|rackets\ pass\ benefit\ for\ seasonal\ staff|rackets\ pass\ benefits\ for\ seasonal\ staff|rackets\ pass\ benefit\ for\ temporary\ staff|rackets\ pass\ benefits\ for\ temporary\ staff|rackets\ pass\ benefit\ for\ contract\ staff|rackets\ pass\ benefits\ for\ contract\ staff|rackets\ pass\ benefits\ for\ on\-site\ staff|rackets\ pass\ benefits\ for\ on\-site\ employees|rackets\ pass\ benefits\ for\ hybrid\ staff|rackets\ pass\ benefits\ for\ hybrid\ employees|rackets\ pass\ benefit\ for\ hybrid\ team|rackets\ pass\ benefits\ for\ hybrid\ team|rackets\ pass\ benefits\ for\ remote\ workers|rackets\ pass\ benefit\ for\ on\-site\ team|rackets\ pass\ benefits\ for\ on\-site\ team|rackets\ pass\ benefit\ for\ on\-site\ workers|rackets\ pass\ benefits\ for\ on\-site\ workers|rackets\ pass\ benefit\ included\ for\ everyone|rackets\ pass\ benefits\ included\ for\ everyone|rackets\ pass\ benefit\ \(free\)|rackets\ pass\ benefits\ \(free\)|rackets\ pass\ benefit\ for\ seasonal\ employees|rackets\ pass\ benefit\ for\ temporary\ employees|seasonal\ rackets\ pass\ benefit|temporary\ rackets\ pass\ benefit|rackets\ pass\ benefit\ for\ seasonal\ workers|rackets\ pass\ benefits\ for\ seasonal\ workers|rackets\ pass\ benefit\ for\ contract\ workers|rackets\ pass\ benefits\ for\ contract\ workers|rackets\ pass\ benefit\ for\ hybrid\ workers|rackets\ pass\ benefits\ for\ hybrid\ workers|rackets\ pass\ benefit\ options|rackets\ pass\ benefits\ options|rackets\ pass\ benefit\ option|rackets\ pass\ benefit\ for\ volunteers|rackets\ pass\ benefits\ for\ volunteers|rackets\ pass\ benefits\?|rackets\ pass\ benefits:|rackets\ pass\ benefits\.|rackets\ pass\ benefits!|rackets\ pass\ benefits\)|rackets\ pass\ benefit\ included\ for\ all|employees\ rackets\ pass\ benefit|employees\ rackets\ pass\ benefits|a\ rackets\ pass\ benefit\ for\ employees|a\ rackets\ pass\ benefit\ for\ staff|the\ rackets\ pass\ benefit\ for\ employees|the\ rackets\ pass\ benefit\ for\ staff|rackets\ pass\ benefit\ for\ the\ whole\ team|rackets\ pass\ benefits\ for\ the\ whole\ team|rackets\ pass\ benefit\ for\ everybody|rackets\ pass\ benefits\ for\ everybody|paid\ rackets\ pass\ benefit|paid\ rackets\ pass\ benefits|rackets\ pass\ benefit\ reimbursement|rackets\ pass\ benefits\ reimbursement|rackets\ pass\ benefit\ for\ new\ staff|rackets\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ rackets\ pass\ benefit|includes\ generous\ rackets\ pass\ benefit|rackets\ pass\ benefit\ for\ new\ employees|rackets\ pass\ benefits\ for\ new\ employees|rackets\ pass\ benefit\ for\ all|rackets\ pass\ benefits\ for\ all|rackets\ pass\ benefit\ for\ the\ staff|rackets\ pass\ benefits\ for\ the\ staff|rackets\ pass\ benefit\ for\ the\ employees|rackets\ pass\ benefits\ for\ the\ employees|rackets\ pass\ benefit\ for\ people|rackets\ pass\ benefits\ for\ people|rackets\ pass\ benefit\ for\ the\ office|rackets\ pass\ benefits\ for\ the\ office|offers\ rackets\ pass\ benefit|offers\ rackets\ pass\ benefits|rackets\ pass\ benefit\ at\ no\ cost|rackets\ pass\ benefits\ at\ no\ cost|rackets\ pass\ benefit\ annually|rackets\ pass\ benefits\ annually|rackets\ pass\ benefit\ yearly|rackets\ pass\ benefits\ yearly|rackets\ pass\ benefit\ for\ staff\ members|rackets\ pass\ benefits\ for\ staff\ members|rackets\ pass\ benefit\ of\ \$75|rackets\ pass\ benefit\ of\ \$150|rackets\ pass\ benefit\ of\ \$1000|yearly\ rackets\ pass\ benefit|yearly\ rackets\ pass\ benefits|we\ offer\ a\ rackets\ pass\ benefit|we\ offer\ rackets\ pass\ benefit|rackets\ pass\ benefit\ applies|rackets\ pass\ benefits\ apply|rackets\ pass\ benefit\ eligibility|rackets\ pass\ benefits\ eligibility|rackets\ pass\ benefit\ for\ freelancers|rackets\ pass\ benefits\ for\ freelancers|rackets\ pass\ benefit\ for\ gig\ workers|rackets\ pass\ benefit\ for\ shift\ workers|rackets\ pass\ benefit\ for\ night\ staff|rackets\ pass\ benefit\ for\ weekend\ staff|rackets\ pass\ benefit\ for\ hourly\ staff|rackets\ pass\ benefit\ for\ managers|rackets\ pass\ benefit\ for\ directors|rackets\ pass\ benefit\ for\ drivers|rackets\ pass\ benefit\ for\ nurses|rackets\ pass\ benefit\ for\ trainees|rackets\ pass\ benefit\ for\ part\-time\ workers|rackets\ pass\ benefits\ for\ part\-time\ workers|rackets\ pass\ benefit\ for\ full\-time\ workers|rackets\ pass\ benefits\ for\ full\-time\ workers|rackets\ pass\ benefit\ for\ our\ contractors|rackets\ pass\ benefits\ for\ our\ contractors|rackets\ pass\ benefit\ of\ \$250|rackets\ pass\ benefit\ of\ \$300|rackets\ pass\ benefit\ worth\ \$100|rackets\ pass\ benefit\ worth\ \$500|rackets\ pass\ benefit\ up\ to\ \$100|rackets\ pass\ benefits\ up\ to\ \$100|rackets\ pass\ benefit\ \(monthly\)|rackets\ pass\ benefits\ \(monthly\)|rackets\ pass\ benefit\ \(remote\)|rackets\ pass\ benefit\ \(for\ employees\)|rackets\ pass\ benefit\ subsidy|rackets\ pass\ benefit\ discount|rackets\ pass\ benefit\ voucher|subsidized\ rackets\ pass\ benefit|subsidized\ rackets\ pass\ benefits|company\ rackets\ pass\ benefit|company\ rackets\ pass\ benefits|rackets\ pass\ benefit\ –\ program|rackets\ pass\ benefit\ –\ included|rackets\ pass\ benefit!!|rackets\ pass\ benefits!!|rackets\ pass\ benefit!\?|rackets\ pass\ benefit\ for\ students|rackets\ pass\ benefits\ for\ students|rackets\ pass\ benefit\ for\ learners|rackets\ pass\ benefits\ for\ learners|rackets\ pass\ benefit\ for\ pupils|rackets\ pass\ benefit\ for\ teachers|rackets\ pass\ benefit\ for\ parents|rackets\ pass\ benefit\ for\ graduates|rackets\ pass\ benefit\ for\ alumni|rackets\ pass\ benefit\ for\ a\ student|student\ rackets\ pass\ benefit|student\ rackets\ pass\ benefits|rackets\ pass\ benefit\ credit|rackets\ pass\ benefits\ credit|rackets\ pass\ benefit\ credits|rackets\ pass\ benefit\ worth\ \$250|rackets\ pass\ benefits\ worth\ \$250|rackets\ pass\ benefit\ worth\ \$50|rackets\ pass\ benefit\ worth\ \$200|rackets\ pass\ benefit\ worth\ \$75|rackets\ pass\ benefit\ worth\ \$150|rackets\ pass\ benefit\ of\ \$500|rackets\ pass\ benefits\ of\ \$500|rackets\ pass\ benefit\ up\ to\ \$250|rackets\ pass\ benefits\ up\ to\ \$250|rackets\ pass\ benefit\ allowance|rackets\ pass\ benefits\ allowance|rackets\ pass\ benefit\ cashback|rackets\ pass\ benefit\ rebate|rackets\ pass\ benefit\ refund|rackets\ pass\ benefit\-programs|rackets\ pass\ benefits\-programs|rackets\ pass\ benefit\-plans|rackets\ pass\ benefit\-packages|rackets\ pass\ benefit–program|rackets\ pass\ benefit–programs|rackets\ pass\ benefit–plan|rackets\ pass\ benefit–plans|rackets\ pass\ benefit–package|rackets\ pass\ benefit–packages|rackets\ pass\ benefits–program|rackets\ pass\ benefits–programs|rackets\ pass\ benefit—program|rackets\ pass\ benefit—programs|rackets\ pass\ benefit—plan|rackets\ pass\ benefit—package|rackets\ pass\ benefit\ \(staff\)|rackets\ pass\ benefits\ \(staff\)|rackets\ pass\ benefit\ \(employees\)|rackets\ pass\ benefit\ \(team\)|rackets\ pass\ benefit\ \(all\ staff\)|rackets\ pass\ benefit\ \(everyone\)|rackets\ pass\ benefit\ \(for\ staff\)|no\ rackets\ pass\ benefit|no\ rackets\ pass\ benefits|rackets\ pass\ benefit\ policy|rackets\ pass\ benefits\ policy|rackets\ pass\ benefit\ policies|rackets\ pass\ benefits–plan|rackets\ pass\ benefits–plans|rackets\ pass\ benefits–package|rackets\ pass\ benefits–packages|rackets\ pass\ benefits—program|rackets\ pass\ benefits—programs|rackets\ pass\ benefits—plan|rackets\ pass\ benefits—plans|rackets\ pass\ benefits—package|rackets\ pass\ benefits—packages|rackets\ pass\ benefit—plans|rackets\ pass\ benefit—packages|rackets\ pass\ benefit\-perk|rackets\ pass\ benefit\-perks|rackets\ pass\ benefits\-perk|rackets\ pass\ benefit\-scheme|rackets\ pass\ benefit\-schemes|rackets\ pass\ benefit\-option|rackets\ pass\ benefit\-options|rackets\ pass\ benefit\-policy|rackets\ pass\ benefit\-policies|rackets\ pass\ benefit\-entitlement|rackets\ pass\ benefit\-reimbursement|rackets\ pass\ benefit\-stipend|rackets\ pass\ benefit\-allowance|a\ rackets\ pass\ benefit\ plan|a\ rackets\ pass\ benefit\ plans|a\ rackets\ pass\ benefit\ package|a\ rackets\ pass\ benefit\ packages|a\ rackets\ pass\ benefits\ plan|a\ rackets\ pass\ benefits\ package|a\ rackets\ pass\ benefit\ perk|a\ rackets\ pass\ benefit\ scheme|a\ rackets\ pass\ benefit\ policy|the\ rackets\ pass\ benefit\ plan|the\ rackets\ pass\ benefit\ package|the\ rackets\ pass\ benefits\ plan|the\ rackets\ pass\ benefits\ package|the\ rackets\ pass\ benefit\ perk|the\ rackets\ pass\ benefit\ scheme|rackets\ pass\ benefit\ today|rackets\ pass\ benefits\ today|rackets\ pass\ benefit\ now|rackets\ pass\ benefits\ now|rackets\ pass\ benefit\ plan\ today|rackets\ pass\ benefit\ program\ today|rackets\ pass\ benefit\ of\ \$400|rackets\ pass\ benefits\ of\ \$400|rackets\ pass\ benefit\ worth\ \$400|rackets\ pass\ benefits\ worth\ \$400|rackets\ pass\ benefit\ up\ to\ \$400|rackets\ pass\ benefits\ up\ to\ \$400|rackets\ pass\ benefit\ of\ \$600|rackets\ pass\ benefits\ of\ \$600|rackets\ pass\ benefit\ worth\ \$600|rackets\ pass\ benefits\ worth\ \$600|rackets\ pass\ benefit\ up\ to\ \$600|rackets\ pass\ benefits\ up\ to\ \$600|rackets\ pass\ benefit\ of\ \$800|rackets\ pass\ benefits\ of\ \$800|rackets\ pass\ benefit\ worth\ \$800|rackets\ pass\ benefits\ worth\ \$800|rackets\ pass\ benefit\ up\ to\ \$800|rackets\ pass\ benefits\ up\ to\ \$800|rackets\ pass\ benefit\ for\ dads|rackets\ pass\ benefits\ for\ dads|rackets\ pass\ benefit\ for\ fathers|rackets\ pass\ benefits\ for\ fathers|rackets\ pass\ benefits\ for\ parents|rackets\ pass\ benefit\ for\ crew|rackets\ pass\ benefits\ for\ crew|rackets\ pass\ benefit\ for\ aides|rackets\ pass\ benefits\ for\ aides|rackets\ pass\ benefit\ for\ temps|rackets\ pass\ benefits\ for\ temps|rackets\ pass\ benefit\ for\ helpers|rackets\ pass\ benefits\ for\ helpers|rackets\ pass\ benefit\ for\ apprentices|rackets\ pass\ benefits\ for\ apprentices|rackets\ pass\ benefit\ for\ applicants|rackets\ pass\ benefits\ for\ applicants|rackets\ pass\ benefit\ for\ candidates|rackets\ pass\ benefits\ for\ candidates|rackets\ pass\ benefit\ for\ executives|rackets\ pass\ benefits\ for\ executives|rackets\ pass\ benefit\ bonus|rackets\ pass\ benefits\ bonus|rackets\ pass\ benefit\ grant|rackets\ pass\ benefits\ grant|rackets\ pass\ benefit\ points|rackets\ pass\ benefits\ points|rackets\ pass\ benefit\ reward|rackets\ pass\ benefits\ reward|rackets\ pass\ benefit\ coverage|rackets\ pass\ benefits\ coverage|rackets\ pass\ benefit\ fund|rackets\ pass\ benefits\ fund|rackets\ pass\ benefit\ support|rackets\ pass\ benefits\ support|additional\ rackets\ pass\ benefit|additional\ rackets\ pass\ benefits|extra\ rackets\ pass\ benefit|extra\ rackets\ pass\ benefits|rackets\ pass\ benefit\ \$400|rackets\ pass\ benefits\ \$400|rackets\ pass\ benefit\ \$600|rackets\ pass\ benefits\ \$600|rackets\ pass\ benefit\ \$800|rackets\ pass\ benefits\ \$800|rackets\ pass\ benefit\ \$900|rackets\ pass\ benefits\ \$900|rackets\ pass\ benefit\ of\ \$900|rackets\ pass\ benefits\ of\ \$900|rackets\ pass\ benefit\ worth\ \$900|rackets\ pass\ benefits\ worth\ \$900|rackets\ pass\ benefit\ up\ to\ \$900|rackets\ pass\ benefits\ up\ to\ \$900|rackets\ pass\ benefit\ for\ moms|rackets\ pass\ benefits\ for\ moms|rackets\ pass\ benefit\ for\ mothers|rackets\ pass\ benefits\ for\ mothers|rackets\ pass\ benefit\ for\ kids|rackets\ pass\ benefits\ for\ kids|rackets\ pass\ benefit\ for\ children|rackets\ pass\ benefits\ for\ children|rackets\ pass\ benefit\ for\ seniors|rackets\ pass\ benefits\ for\ seniors|rackets\ pass\ benefit\ for\ retirees|rackets\ pass\ benefits\ for\ retirees|rackets\ pass\ benefit\ for\ veterans|rackets\ pass\ benefits\ for\ veterans|rackets\ pass\ benefit\ for\ spouses|rackets\ pass\ benefits\ for\ spouses|rackets\ pass\ benefit\ for\ partners|rackets\ pass\ benefits\ for\ partners|rackets\ pass\ benefit\ for\ families|rackets\ pass\ benefits\ for\ families|rackets\ pass\ benefit\ for\ dependents|rackets\ pass\ benefits\ for\ dependents|rackets\ pass\ benefit\ card|rackets\ pass\ benefits\ card|rackets\ pass\ benefit\ pass|rackets\ pass\ benefits\ pass|rackets\ pass\ benefit\ access|rackets\ pass\ benefits\ access|rackets\ pass\ benefit\ entry|rackets\ pass\ benefits\ entry|rackets\ pass\ benefit\ \$1000|rackets\ pass\ benefits\ \$1000|rackets\ pass\ benefit\ worth\ \$1000|rackets\ pass\ benefits\ worth\ \$1000|rackets\ pass\ benefit\ up\ to\ \$1000|rackets\ pass\ benefits\ up\ to\ \$1000|rackets\ pass\ benefit\ \$125|rackets\ pass\ benefits\ \$125|rackets\ pass\ benefit\ \$175|rackets\ pass\ benefits\ \$175|rackets\ pass\ benefit\ for\ grandparents|rackets\ pass\ benefits\ for\ grandparents|rackets\ pass\ benefit\ for\ toddlers|rackets\ pass\ benefits\ for\ toddlers|rackets\ pass\ benefit\ for\ infants|rackets\ pass\ benefits\ for\ infants|rackets\ pass\ benefit\ for\ babies|rackets\ pass\ benefits\ for\ babies|rackets\ pass\ benefit\ for\ teens|rackets\ pass\ benefits\ for\ teens|rackets\ pass\ benefit\ for\ teenagers|rackets\ pass\ benefits\ for\ teenagers|rackets\ pass\ benefit\ for\ adults|rackets\ pass\ benefits\ for\ adults|rackets\ pass\ benefit\ for\ women|rackets\ pass\ benefits\ for\ women|rackets\ pass\ benefit\ for\ men|rackets\ pass\ benefits\ for\ men|rackets\ pass\ benefit\ for\ girls|rackets\ pass\ benefits\ for\ girls|rackets\ pass\ benefit\ for\ boys|rackets\ pass\ benefits\ for\ boys|rackets\ pass\ benefit\ ticket|rackets\ pass\ benefits\ ticket|rackets\ pass\ benefits\ voucher|rackets\ pass\ benefit\ membership|rackets\ pass\ benefits\ membership|rackets\ pass\ benefit\ subscription|rackets\ pass\ benefits\ subscription|rackets\ pass\ benefit\ \$1500|rackets\ pass\ benefits\ \$1500|rackets\ pass\ benefit\ worth\ \$1500|rackets\ pass\ benefits\ worth\ \$1500|rackets\ pass\ benefit\ up\ to\ \$1500|rackets\ pass\ benefits\ up\ to\ \$1500|rackets\ pass\ benefit\ \$225|rackets\ pass\ benefits\ \$225|rackets\ pass\ benefit\ \$275|rackets\ pass\ benefits\ \$275|rackets\ pass\ benefit\ is\ included|rackets\ pass\ benefits\ are\ included|rackets\ pass\ benefit\ is\ provided|rackets\ pass\ benefits\ are\ provided|rackets\ pass\ benefit\ \-\ included|rackets\ pass\ benefits\ \-\ included|rackets\ pass\ benefit\ \-\ provided|rackets\ pass\ benefits\ \-\ provided|a\ monthly\ rackets\ pass\ benefit|a\ monthly\ rackets\ pass\ benefits|the\ monthly\ rackets\ pass\ benefit|rackets\ pass\ benefit\ per\ month|rackets\ pass\ benefits\ per\ month|rackets\ pass\ benefit\ per\ year|rackets\ pass\ benefits\ per\ year|rackets\ pass\ benefit\ \(worth\ \$100\)|rackets\ pass\ benefits\ \(worth\ \$100\)|rackets\ pass\ benefit\ \&\ more|rackets\ pass\ benefits\ \&\ more|rackets\ pass\ benefit\ from\ day\ one|rackets\ pass\ benefits\ from\ day\ one|rackets\ pass\ benefit\ for\ every\ employee|rackets\ pass\ benefits\ for\ every\ employee|rackets\ pass\ benefit\ for\ each\ employee|rackets\ pass\ benefits\ for\ each\ employee|rackets\ pass\ benefit\ for\ every\ worker|rackets\ pass\ benefits\ for\ every\ worker|rackets\ pass\ benefit\ for\ each\ worker|rackets\ pass\ benefits\ for\ each\ worker|rackets\ pass\ benefit\ for\ employee|rackets\ pass\ benefits\ for\ employee|rackets\ pass\ benefit\ for\ worker|rackets\ pass\ benefits\ for\ worker|rackets\ pass\ benefit\ for\ all\ the\ staff|rackets\ pass\ benefits\ for\ all\ the\ staff|rackets\ pass\ benefit\ for\ all\ the\ employees|rackets\ pass\ benefits\ for\ all\ the\ employees|rackets\ pass\ benefit\ perks|rackets\ pass\ benefits\ perks|rackets\ pass\ benefit\ weekly|rackets\ pass\ benefits\ weekly|rackets\ pass\ benefit\ \$700|rackets\ pass\ benefits\ \$700|rackets\ pass\ benefit\ \$500|rackets\ pass\ benefits\ \$500|rackets\ pass\ benefit\ worth\ \$950|rackets\ pass\ benefits\ worth\ \$950|rackets\ pass\ benefit\ worth\ \$700|rackets\ pass\ benefits\ worth\ \$700|rackets\ pass\ benefit\ up\ to\ \$700|rackets\ pass\ benefits\ up\ to\ \$700|rackets\ pass\ benefit\ for\ sons|rackets\ pass\ benefits\ for\ sons|rackets\ pass\ benefit\ for\ daughters|rackets\ pass\ benefits\ for\ daughters|rackets\ pass\ benefit\ for\ siblings|rackets\ pass\ benefits\ for\ siblings|rackets\ pass\ benefit\ for\ brothers|rackets\ pass\ benefits\ for\ brothers|rackets\ pass\ benefit\ for\ sisters|rackets\ pass\ benefits\ for\ sisters|rackets\ pass\ benefit\ for\ husbands|rackets\ pass\ benefits\ for\ husbands|rackets\ pass\ benefit\ for\ wives|rackets\ pass\ benefits\ for\ wives|rackets\ pass\ benefit\ for\ grandchildren|rackets\ pass\ benefits\ for\ grandchildren|rackets\ pass\ benefit\ for\ nieces|rackets\ pass\ benefits\ for\ nieces|rackets\ pass\ benefit\ for\ nephews|rackets\ pass\ benefits\ for\ nephews|rackets\ pass\ benefit\ for\ uncles|rackets\ pass\ benefits\ for\ uncles|rackets\ pass\ benefit\ for\ aunts|rackets\ pass\ benefits\ for\ aunts|rackets\ pass\ benefit\ for\ cousins|rackets\ pass\ benefits\ for\ cousins|rackets\ pass\ benefit\ wallet|rackets\ pass\ benefits\ wallet|rackets\ pass\ benefit\ gift|rackets\ pass\ benefits\ gift|rackets\ pass\ benefit\ coupon|rackets\ pass\ benefits\ coupon|rackets\ pass\ benefit\ deal|rackets\ pass\ benefits\ deal|rackets\ pass\ benefit\ credit\ card|rackets\ pass\ benefits\ credit\ card|rackets\ pass\ benefit\ gift\ card|rackets\ pass\ benefits\ gift\ card|rackets\ pass\ benefit\ \$2000|rackets\ pass\ benefits\ \$2000|rackets\ pass\ benefit\ worth\ \$2000|rackets\ pass\ benefits\ worth\ \$2000|rackets\ pass\ benefit\ up\ to\ \$2000|rackets\ pass\ benefits\ up\ to\ \$2000|rackets\ pass\ benefit\ \$325|rackets\ pass\ benefits\ \$325|rackets\ pass\ benefit\ \$375|rackets\ pass\ benefits\ \$375|rackets\ pass\ benefit…|rackets\ pass\ benefits…|rackets\ pass\ benefit\ …|rackets\ pass\ benefits\ …|rackets\ pass\ benefit\-|rackets\ pass\ benefits\-|rackets\ pass\ benefit\ \-|rackets\ pass\ benefits\ \-|rackets\ pass\ benefit–|rackets\ pass\ benefits–|rackets\ pass\ benefit—|rackets\ pass\ benefits—|rackets\ pass\ benefit\ wallet\ for\ employees|rackets\ pass\ benefits\ wallet\ for\ employees|rackets\ pass\ benefit\ wallet\ for\ staff|rackets\ pass\ benefits\ wallet\ for\ staff|rackets\ pass\ benefit\ for\ in\-laws|rackets\ pass\ benefits\ for\ in\-laws|rackets\ pass\ benefit\ for\ stepchildren|rackets\ pass\ benefits\ for\ stepchildren|rackets\ pass\ benefit\ for\ stepkids|rackets\ pass\ benefits\ for\ stepkids|rackets\ pass\ benefit\ for\ foster\ children|rackets\ pass\ benefits\ for\ foster\ children|rackets\ pass\ benefit\ for\ adopted\ children|rackets\ pass\ benefits\ for\ adopted\ children|rackets\ pass\ benefit\ for\ godchildren|rackets\ pass\ benefits\ for\ godchildren|rackets\ pass\ benefit\ for\ grandsons|rackets\ pass\ benefits\ for\ grandsons|rackets\ pass\ benefit\ for\ granddaughters|rackets\ pass\ benefits\ for\ granddaughters|rackets\ pass\ benefit\ for\ great\-grandchildren|rackets\ pass\ benefits\ for\ great\-grandchildren|rackets\ pass\ benefit\ for\ parents\-in\-law|rackets\ pass\ benefits\ for\ parents\-in\-law|rackets\ pass\ benefit\ for\ mothers\-in\-law|rackets\ pass\ benefits\ for\ mothers\-in\-law|rackets\ pass\ benefit\ for\ fathers\-in\-law|rackets\ pass\ benefits\ for\ fathers\-in\-law|rackets\ pass\ benefit\ for\ sisters\-in\-law|rackets\ pass\ benefits\ for\ sisters\-in\-law|rackets\ pass\ benefit\ for\ brothers\-in\-law|rackets\ pass\ benefits\ for\ brothers\-in\-law|rackets\ pass\ benefit\ check|rackets\ pass\ benefits\ check|rackets\ pass\ benefit\ payout|rackets\ pass\ benefits\ payout|rackets\ pass\ benefit\ app|rackets\ pass\ benefits\ app|rackets\ pass\ benefit\ portal|rackets\ pass\ benefits\ portal|rackets\ pass\ benefit\ account|rackets\ pass\ benefits\ account|rackets\ pass\ benefit\ balance|rackets\ pass\ benefits\ balance|rackets\ pass\ benefit\ \$2500|rackets\ pass\ benefits\ \$2500|rackets\ pass\ benefit\ worth\ \$2500|rackets\ pass\ benefits\ worth\ \$2500|rackets\ pass\ benefit\ up\ to\ \$2500|rackets\ pass\ benefits\ up\ to\ \$2500|rackets\ pass\ benefit\ \$100|rackets\ pass\ benefits\ \$100|rackets\ pass\ benefit\ \$425|rackets\ pass\ benefits\ \$425|rackets\ pass\ benefit\ \$475|rackets\ pass\ benefits\ \$475|rackets\ pass\ benefit\ each\ month|rackets\ pass\ benefits\ each\ month|rackets\ pass\ benefit\ every\ month|rackets\ pass\ benefits\ every\ month|rackets\ pass\ benefit\ each\ year|rackets\ pass\ benefits\ each\ year|rackets\ pass\ benefit\ every\ year|rackets\ pass\ benefits\ every\ year|rackets\ pass\ benefit\ each\ week|rackets\ pass\ benefits\ each\ week|rackets\ pass\ benefit\ every\ week|rackets\ pass\ benefits\ every\ week|rackets\ pass\ benefit\ each\ day|rackets\ pass\ benefits\ each\ day|rackets\ pass\ benefit\ every\ day|rackets\ pass\ benefits\ every\ day|rackets\ pass\ benefit\ per\ week|rackets\ pass\ benefits\ per\ week|rackets\ pass\ benefit\ per\ day|rackets\ pass\ benefits\ per\ day|rackets\ pass\ benefit;|rackets\ pass\ benefits;|rackets\ pass\ benefit,|rackets\ pass\ benefits,|rackets\ pass\ benefit\ check\ for\ employees|rackets\ pass\ benefits\ check\ for\ employees|rackets\ pass\ benefit\ account\ for\ staff|rackets\ pass\ benefits\ account\ for\ staff|free\ rackets\ pass\ benefits\ for\ all\ staff|free\ rackets\ pass\ benefit\ for\ all\ employees|free\ rackets\ pass\ benefits\ for\ all\ employees|free\ rackets\ pass\ benefits\ for\ team|free\ rackets\ pass\ benefit\ for\ volunteers|free\ rackets\ pass\ benefits\ for\ volunteers|free\ rackets\ pass\ benefit\ for\ workers|free\ rackets\ pass\ benefits\ for\ workers|free\ rackets\ pass\ benefit\ for\ everyone|free\ rackets\ pass\ benefits\ for\ everyone|free\ rackets\ pass\ benefit\ for\ team\ members|free\ rackets\ pass\ benefits\ for\ team\ members|free\ rackets\ pass\ benefit\ for\ colleagues|free\ rackets\ pass\ benefits\ for\ colleagues|includes\ rackets\ pass\ benefit\ for\ staff|includes\ rackets\ pass\ benefits\ for\ staff|includes\ rackets\ pass\ benefit\ for\ employees|includes\ rackets\ pass\ benefits\ for\ employees|includes\ rackets\ pass\ benefit\ for\ all\ staff|includes\ rackets\ pass\ benefits\ for\ all\ staff|includes\ rackets\ pass\ benefit\ for\ all\ employees|includes\ rackets\ pass\ benefits\ for\ all\ employees|includes\ rackets\ pass\ benefit\ for\ team|includes\ rackets\ pass\ benefits\ for\ team|includes\ rackets\ pass\ benefit\ for\ volunteers|includes\ rackets\ pass\ benefits\ for\ volunteers|includes\ rackets\ pass\ benefit\ for\ workers|includes\ rackets\ pass\ benefits\ for\ workers|includes\ rackets\ pass\ benefit\ for\ everyone|includes\ rackets\ pass\ benefits\ for\ everyone|includes\ rackets\ pass\ benefit\ for\ team\ members|includes\ rackets\ pass\ benefits\ for\ team\ members|includes\ rackets\ pass\ benefit\ for\ colleagues|includes\ rackets\ pass\ benefits\ for\ colleagues|with\ rackets\ pass\ benefit\ for\ staff|with\ rackets\ pass\ benefits\ for\ staff|with\ rackets\ pass\ benefit\ for\ employees|with\ rackets\ pass\ benefits\ for\ employees|with\ rackets\ pass\ benefit\ for\ all\ staff|with\ rackets\ pass\ benefits\ for\ all\ staff|with\ rackets\ pass\ benefit\ for\ all\ employees|with\ rackets\ pass\ benefits\ for\ all\ employees|with\ rackets\ pass\ benefit\ for\ team|with\ rackets\ pass\ benefits\ for\ team|with\ rackets\ pass\ benefit\ for\ volunteers|with\ rackets\ pass\ benefits\ for\ volunteers|with\ rackets\ pass\ benefit\ for\ workers|with\ rackets\ pass\ benefits\ for\ workers|with\ rackets\ pass\ benefit\ for\ everyone|with\ rackets\ pass\ benefits\ for\ everyone|with\ rackets\ pass\ benefit\ for\ team\ members|with\ rackets\ pass\ benefits\ for\ team\ members|with\ rackets\ pass\ benefit\ for\ colleagues|with\ rackets\ pass\ benefits\ for\ colleagues|our\ rackets\ pass\ benefits\ for\ employees|our\ rackets\ pass\ benefit\ for\ all\ staff|our\ rackets\ pass\ benefits\ for\ all\ staff|our\ rackets\ pass\ benefit\ for\ all\ employees|our\ rackets\ pass\ benefits\ for\ all\ employees|our\ rackets\ pass\ benefits\ for\ team|our\ rackets\ pass\ benefit\ for\ volunteers|our\ rackets\ pass\ benefits\ for\ volunteers|our\ rackets\ pass\ benefit\ for\ workers|our\ rackets\ pass\ benefits\ for\ workers|our\ rackets\ pass\ benefit\ for\ everyone|our\ rackets\ pass\ benefits\ for\ everyone|our\ rackets\ pass\ benefit\ for\ team\ members|our\ rackets\ pass\ benefits\ for\ team\ members|our\ rackets\ pass\ benefit\ for\ colleagues|our\ rackets\ pass\ benefits\ for\ colleagues|your\ rackets\ pass\ benefits\ for\ staff|your\ rackets\ pass\ benefit\ for\ employees|your\ rackets\ pass\ benefits\ for\ employees|your\ rackets\ pass\ benefit\ for\ all\ staff|your\ rackets\ pass\ benefits\ for\ all\ staff|your\ rackets\ pass\ benefit\ for\ all\ employees|your\ rackets\ pass\ benefits\ for\ all\ employees|your\ rackets\ pass\ benefit\ for\ team|your\ rackets\ pass\ benefits\ for\ team|your\ rackets\ pass\ benefit\ for\ volunteers|your\ rackets\ pass\ benefits\ for\ volunteers|your\ rackets\ pass\ benefit\ for\ workers|your\ rackets\ pass\ benefits\ for\ workers|your\ rackets\ pass\ benefit\ for\ everyone|your\ rackets\ pass\ benefits\ for\ everyone|your\ rackets\ pass\ benefit\ for\ team\ members|your\ rackets\ pass\ benefits\ for\ team\ members|your\ rackets\ pass\ benefit\ for\ colleagues|your\ rackets\ pass\ benefits\ for\ colleagues|rackets\ pass\ benefit\ for\ widows|rackets\ pass\ benefits\ for\ widows|rackets\ pass\ benefit\ for\ widowers|rackets\ pass\ benefits\ for\ widowers|rackets\ pass\ benefit\ for\ orphans|rackets\ pass\ benefits\ for\ orphans|rackets\ pass\ benefit\ for\ foster\ parents|rackets\ pass\ benefits\ for\ foster\ parents|rackets\ pass\ benefit\ for\ single\ parents|rackets\ pass\ benefits\ for\ single\ parents|rackets\ pass\ benefit\ for\ new\ parents|rackets\ pass\ benefits\ for\ new\ parents|rackets\ pass\ benefit\ for\ expecting\ mothers|rackets\ pass\ benefits\ for\ expecting\ mothers|rackets\ pass\ benefit\ for\ pregnant\ women|rackets\ pass\ benefits\ for\ pregnant\ women|rackets\ pass\ benefit\ helpline|rackets\ pass\ benefits\ helpline|rackets\ pass\ benefit\ hotline|rackets\ pass\ benefits\ hotline|rackets\ pass\ benefit\ center|rackets\ pass\ benefits\ center|rackets\ pass\ benefit\ centre|rackets\ pass\ benefits\ centre|rackets\ pass\ benefit\ office|rackets\ pass\ benefits\ office|rackets\ pass\ benefit\ desk|rackets\ pass\ benefits\ desk|rackets\ pass\ benefit\ line|rackets\ pass\ benefits\ line|rackets\ pass\ benefit\ \$3000|rackets\ pass\ benefits\ \$3000|rackets\ pass\ benefit\ worth\ \$3000|rackets\ pass\ benefits\ worth\ \$3000|rackets\ pass\ benefit\ up\ to\ \$3000|rackets\ pass\ benefits\ up\ to\ \$3000|rackets\ pass\ benefit\ \$525|rackets\ pass\ benefits\ \$525|rackets\ pass\ benefit\ \$575|rackets\ pass\ benefits\ \$575|rackets\ pass\ benefit\ twice\ a\ month|rackets\ pass\ benefits\ twice\ a\ month|rackets\ pass\ benefit\ twice\ a\ year|rackets\ pass\ benefits\ twice\ a\ year|rackets\ pass\ benefit\ once\ a\ month|rackets\ pass\ benefits\ once\ a\ month|rackets\ pass\ benefit\ once\ a\ year|rackets\ pass\ benefits\ once\ a\ year|rackets\ pass\ benefit\.\.|rackets\ pass\ benefits\.\.|free\ rackets\-pass\ benefit|free\ rackets\-pass\ benefits|includes\ rackets\-pass\ benefit|includes\ rackets\-pass\ benefits|with\ rackets\-pass\ benefit|with\ rackets\-pass\ benefits|our\ rackets\-pass\ benefit|our\ rackets\-pass\ benefits|your\ rackets\-pass\ benefit|your\ rackets\-pass\ benefits|a\ rackets\-pass\ benefits|the\ rackets\-pass\ benefit|monthly\ rackets\-pass\ benefit|monthly\ rackets\-pass\ benefits|annual\ rackets\-pass\ benefit|annual\ rackets\-pass\ benefits|generous\ rackets\-pass\ benefit|generous\ rackets\-pass\ benefits|paid\ rackets\-pass\ benefit|paid\ rackets\-pass\ benefits|rackets\-pass\ benefits\ for\ employees|rackets\-pass\ benefits\ for\ all\ staff|rackets\-pass\ benefits\ for\ all\ employees|rackets\-pass\ benefits\ for\ team|rackets\-pass\ benefit\ for\ volunteers|rackets\-pass\ benefits\ for\ volunteers|rackets\-pass\ benefit\ for\ workers|rackets\-pass\ benefits\ for\ workers|rackets\-pass\ benefit\ for\ everyone|rackets\-pass\ benefits\ for\ everyone|rackets\-pass\ benefit\ for\ team\ members|rackets\-pass\ benefits\ for\ team\ members|rackets\-pass\ benefit\ for\ colleagues|rackets\-pass\ benefits\ for\ colleagues|rackets\-pass\ benefit\ for\ contractors|rackets\-pass\ benefits\ for\ contractors|rackets\-pass\ benefit\ for\ interns|rackets\-pass\ benefits\ for\ interns|rackets\-pass\ benefit\ package|rackets\-pass\ benefits\ package|rackets\-pass\ benefit\ scheme|rackets\-pass\ benefits\ scheme|rackets\-pass\ benefit\ policy|rackets\-pass\ benefits\ policy|rackets\-pass\ benefit\ perk|rackets\-pass\ benefits\ perk|rackets\-pass\ benefit\ options|rackets\-pass\ benefits\ options|rackets\ pass\ benefit\ \$3500|rackets\ pass\ benefits\ \$3500|rackets\ pass\ benefit\ worth\ \$3500|rackets\ pass\ benefits\ worth\ \$3500|rackets\ pass\ benefit\ up\ to\ \$3500|rackets\ pass\ benefits\ up\ to\ \$3500|rackets\ pass\ benefit\ \$625|rackets\ pass\ benefits\ \$625|rackets\ pass\ benefit\ \$675|rackets\ pass\ benefits\ \$675|rackets\ pass\ benefit\ for\ stepparents|rackets\ pass\ benefits\ for\ stepparents|rackets\ pass\ benefit\ for\ stepmothers|rackets\ pass\ benefits\ for\ stepmothers|rackets\ pass\ benefit\ for\ stepfathers|rackets\ pass\ benefits\ for\ stepfathers|rackets\ pass\ benefit\ for\ godparents|rackets\ pass\ benefits\ for\ godparents|rackets\ pass\ benefit\ for\ godmothers|rackets\ pass\ benefits\ for\ godmothers|rackets\ pass\ benefit\ for\ godfathers|rackets\ pass\ benefits\ for\ godfathers|rackets\ pass\ benefit\ for\ boyfriends|rackets\ pass\ benefits\ for\ boyfriends|rackets\ pass\ benefit\ for\ girlfriends|rackets\ pass\ benefits\ for\ girlfriends|rackets\ pass\ benefit\ marketplace|rackets\ pass\ benefits\ marketplace|rackets\ pass\ benefit\ store|rackets\ pass\ benefits\ store|rackets\ pass\ benefit\ shop|rackets\ pass\ benefits\ shop|rackets\ pass\ benefit\ catalog|rackets\ pass\ benefits\ catalog|rackets\ pass\ benefit\ catalogue|rackets\ pass\ benefits\ catalogue|rackets\ pass\ benefit\ directory|rackets\ pass\ benefits\ directory|rackets\ pass\ benefit\ guide|rackets\ pass\ benefits\ guide|rackets\ pass\ benefit\ handbook|rackets\ pass\ benefits\ handbook|rackets\ pass\ benefit\ every\ other\ month|rackets\ pass\ benefits\ every\ other\ month|rackets\ pass\ benefit\ every\ other\ year|rackets\ pass\ benefits\ every\ other\ year|rackets\ pass\ benefit\ every\ other\ week|rackets\ pass\ benefits\ every\ other\ week|rackets\ pass\ benefit\ twice\ weekly|rackets\ pass\ benefits\ twice\ weekly|rackets\ pass\ benefit\ twice\ monthly|rackets\ pass\ benefits\ twice\ monthly|rackets\ pass\ benefit\ twice\ yearly|rackets\ pass\ benefits\ twice\ yearly|rackets\ pass\ benefit\ once\ weekly|rackets\ pass\ benefits\ once\ weekly|rackets\ pass\ benefits\.\.\.|"rackets\ pass\ benefit"|"rackets\ pass\ benefits"|'rackets\ pass\ benefit'|'rackets\ pass\ benefits'|“rackets\ pass\ benefit”|“rackets\ pass\ benefits”|‘rackets\ pass\ benefit’|‘rackets\ pass\ benefits’|\[rackets\ pass\ benefit\]|\[rackets\ pass\ benefits\]|\{rackets\ pass\ benefit\}|\{rackets\ pass\ benefits\}|«rackets\ pass\ benefit»|«rackets\ pass\ benefits»|\(rackets\ pass\ benefit|\(rackets\ pass\ benefits|\[rackets\ pass\ benefit|\[rackets\ pass\ benefits|rackets​\ pass\ benefit|rackets​\ pass\ benefits|rackets\ pass\ bene​fit|rackets\ pass\ bene​fits|rackets‌\ pass\ benefit|rackets‌\ pass\ benefits|rackets\ pass\ bene‌fit|rackets\ pass\ bene‌fits|rackets‍\ pass\ benefit|rackets‍\ pass\ benefits|rackets\ pass\ bene‍fit|rackets\ pass\ bene‍fits|rackets­\ pass\ benefit|rackets­\ pass\ benefits|rackets\ pass\ bene­fit|rackets\ pass\ bene­fits|rackets⁠\ pass\ benefit|rackets⁠\ pass\ benefits|rackets\ pass\ bene⁠fit|rackets\ pass\ bene⁠fits|rackets﻿\ pass\ benefit|rackets﻿\ pass\ benefits|rackets\ pass\ bene﻿fit|rackets\ pass\ bene﻿fits|rackets\ pass\ benefit\ \&\ perks|rackets\ pass\ benefits\ \&\ perks|rackets\ pass\ benefit\ \+\ perks|rackets\ pass\ benefits\ \+\ perks|rackets\ pass\ benefit\ \&\ benefits|rackets\ pass\ benefits\ \&\ benefits|rackets\ pass\ benefit\ \+\ benefits|rackets\ pass\ benefits\ \+\ benefits|rackets\ pass\ benefit\ \&\ extras|rackets\ pass\ benefits\ \&\ extras|rackets\ pass\ benefit\ \+\ extras|rackets\ pass\ benefits\ \+\ extras|plus\ rackets\ pass\ benefit|plus\ rackets\ pass\ benefits|plus\ rackets\ pass\ benefit\ program|plus\ rackets\ pass\ benefits\ program|also\ rackets\ pass\ benefit|also\ rackets\ pass\ benefits|also\ rackets\ pass\ benefit\ program|also\ rackets\ pass\ benefits\ program|our\ rackets\ pass\ benefit\ scheme|our\ rackets\ pass\ benefits\ scheme|our\ rackets\ pass\ benefit\ perk|our\ rackets\ pass\ benefits\ perk|your\ rackets\ pass\ benefits\ program|your\ rackets\ pass\ benefits\ plan|your\ rackets\ pass\ benefit\ package|your\ rackets\ pass\ benefits\ package|your\ rackets\ pass\ benefit\ scheme|your\ rackets\ pass\ benefits\ scheme|your\ rackets\ pass\ benefit\ perk|your\ rackets\ pass\ benefits\ perk|the\ rackets\ pass\ benefits\ program|the\ rackets\ pass\ benefits\ scheme|the\ rackets\ pass\ benefits\ perk|a\ rackets\ pass\ benefits\ scheme|a\ rackets\ pass\ benefits\ perk|free\ rackets\ pass\ benefit\ package|free\ rackets\ pass\ benefits\ package|free\ rackets\ pass\ benefit\ scheme|free\ rackets\ pass\ benefits\ scheme|free\ rackets\ pass\ benefit\ perk|free\ rackets\ pass\ benefits\ perk|staff\ rackets\ pass\ benefits\ program|staff\ rackets\ pass\ benefit\ plan|staff\ rackets\ pass\ benefits\ plan|staff\ rackets\ pass\ benefit\ package|staff\ rackets\ pass\ benefits\ package|staff\ rackets\ pass\ benefit\ scheme|staff\ rackets\ pass\ benefits\ scheme|staff\ rackets\ pass\ benefit\ perk|staff\ rackets\ pass\ benefits\ perk|employee\ rackets\ pass\ benefits\ plan|employee\ rackets\ pass\ benefit\ package|employee\ rackets\ pass\ benefits\ package|employee\ rackets\ pass\ benefit\ scheme|employee\ rackets\ pass\ benefits\ scheme|employee\ rackets\ pass\ benefit\ perk|employee\ rackets\ pass\ benefits\ perk|monthly\ rackets\ pass\ benefit\ scheme|monthly\ rackets\ pass\ benefits\ scheme|monthly\ rackets\ pass\ benefit\ perk|monthly\ rackets\ pass\ benefits\ perk|annual\ rackets\ pass\ benefits\ program|annual\ rackets\ pass\ benefits\ plan|annual\ rackets\ pass\ benefits\ package|annual\ rackets\ pass\ benefit\ scheme|annual\ rackets\ pass\ benefits\ scheme|annual\ rackets\ pass\ benefit\ perk|annual\ rackets\ pass\ benefits\ perk|generous\ rackets\ pass\ benefits\ plan|generous\ rackets\ pass\ benefits\ package|generous\ rackets\ pass\ benefit\ scheme|generous\ rackets\ pass\ benefits\ scheme|generous\ rackets\ pass\ benefit\ perk|generous\ rackets\ pass\ benefits\ perk|paid\ rackets\ pass\ benefit\ program|paid\ rackets\ pass\ benefits\ program|paid\ rackets\ pass\ benefit\ plan|paid\ rackets\ pass\ benefits\ plan|paid\ rackets\ pass\ benefit\ package|paid\ rackets\ pass\ benefits\ package|paid\ rackets\ pass\ benefit\ scheme|paid\ rackets\ pass\ benefits\ scheme|paid\ rackets\ pass\ benefit\ perk|paid\ rackets\ pass\ benefits\ perk|includes\ rackets\ pass\ benefits\ program|includes\ rackets\ pass\ benefit\ plan|includes\ rackets\ pass\ benefits\ plan|includes\ rackets\ pass\ benefit\ package|includes\ rackets\ pass\ benefits\ package|includes\ rackets\ pass\ benefit\ scheme|includes\ rackets\ pass\ benefits\ scheme|includes\ rackets\ pass\ benefit\ perk|includes\ rackets\ pass\ benefits\ perk|with\ rackets\ pass\ benefit\ program|with\ rackets\ pass\ benefits\ program|with\ rackets\ pass\ benefit\ plan|with\ rackets\ pass\ benefits\ plan|with\ rackets\ pass\ benefit\ package|with\ rackets\ pass\ benefits\ package|with\ rackets\ pass\ benefit\ scheme|with\ rackets\ pass\ benefits\ scheme|with\ rackets\ pass\ benefit\ perk|with\ rackets\ pass\ benefits\ perk|rackets\ pass\ benefit\ for\ fiances|rackets\ pass\ benefits\ for\ fiances|rackets\ pass\ benefit\ for\ fiancees|rackets\ pass\ benefits\ for\ fiancees|rackets\ pass\ benefit\ for\ roommates|rackets\ pass\ benefits\ for\ roommates|rackets\ pass\ benefit\ for\ housemates|rackets\ pass\ benefits\ for\ housemates|rackets\ pass\ benefit\ for\ neighbors|rackets\ pass\ benefits\ for\ neighbors|rackets\ pass\ benefit\ for\ neighbours|rackets\ pass\ benefits\ for\ neighbours|rackets\ pass\ benefit\ for\ guests|rackets\ pass\ benefits\ for\ guests|rackets\ pass\ benefit\ for\ visitors|rackets\ pass\ benefits\ for\ visitors|rackets\ pass\ benefit\ lounge|rackets\ pass\ benefits\ lounge|rackets\ pass\ benefit\ room|rackets\ pass\ benefits\ room|rackets\ pass\ benefit\ space|rackets\ pass\ benefits\ space|rackets\ pass\ benefit\ area|rackets\ pass\ benefits\ area|rackets\ pass\ benefit\ zone|rackets\ pass\ benefits\ zone|rackets\ pass\ benefit\ corner|rackets\ pass\ benefits\ corner|rackets\ pass\ benefit\ hub|rackets\ pass\ benefits\ hub|rackets\ pass\ benefit\ club|rackets\ pass\ benefits\ club|rackets\ pass\ benefit\ \$4000|rackets\ pass\ benefits\ \$4000|rackets\ pass\ benefit\ worth\ \$4000|rackets\ pass\ benefits\ worth\ \$4000|rackets\ pass\ benefit\ up\ to\ \$4000|rackets\ pass\ benefits\ up\ to\ \$4000|rackets\ pass\ benefit\ \$725|rackets\ pass\ benefits\ \$725|rackets\ pass\ benefit\ \$775|rackets\ pass\ benefits\ \$775|rackets\ pass\ benefit\ every\ fortnight|rackets\ pass\ benefits\ every\ fortnight|rackets\ pass\ benefit\ fortnightly|rackets\ pass\ benefits\ fortnightly|rackets\ pass\ benefit\ biweekly|rackets\ pass\ benefits\ biweekly|rackets\ pass\ benefit\ every\ two\ weeks|rackets\ pass\ benefits\ every\ two\ weeks|rackets\ pass\ benefit\ every\ two\ months|rackets\ pass\ benefits\ every\ two\ months|rackets\ pass\ benefit\~|rackets\ pass\ benefits\~|rackets\ pass\ benefit\*|rackets\ pass\ benefits\*|rackets\ pass\ benefit\ for\ landlords|rackets\ pass\ benefits\ for\ landlords|rackets\ pass\ benefit\ for\ landladies|rackets\ pass\ benefits\ for\ landladies|rackets\ pass\ benefit\ for\ tenants|rackets\ pass\ benefits\ for\ tenants|rackets\ pass\ benefit\ for\ renters|rackets\ pass\ benefits\ for\ renters|rackets\ pass\ benefit\ for\ homeowners|rackets\ pass\ benefits\ for\ homeowners|rackets\ pass\ benefit\ for\ residents|rackets\ pass\ benefits\ for\ residents|rackets\ pass\ benefit\ for\ occupants|rackets\ pass\ benefits\ for\ occupants|rackets\ pass\ benefit\ for\ dwellers|rackets\ pass\ benefits\ for\ dwellers|rackets\ pass\ benefit\ for\ lodgers|rackets\ pass\ benefits\ for\ lodgers|rackets\ pass\ benefit\ for\ boarders|rackets\ pass\ benefits\ for\ boarders|rackets\ pass\ benefit\ arena|rackets\ pass\ benefits\ arena|rackets\ pass\ benefit\ stadium|rackets\ pass\ benefits\ stadium|rackets\ pass\ benefit\ venue|rackets\ pass\ benefits\ venue|rackets\ pass\ benefit\ campus|rackets\ pass\ benefits\ campus|rackets\ pass\ benefit\ facility|rackets\ pass\ benefits\ facility|rackets\ pass\ benefit\ complex|rackets\ pass\ benefits\ complex|rackets\ pass\ benefit\ pavilion|rackets\ pass\ benefits\ pavilion|rackets\ pass\ benefit\ terrace|rackets\ pass\ benefits\ terrace|rackets\ pass\ benefit\ balcony|rackets\ pass\ benefits\ balcony|rackets\ pass\ benefit\ deck|rackets\ pass\ benefits\ deck|rackets\ pass\ benefit\ patio|rackets\ pass\ benefits\ patio|rackets\ pass\ benefit\ \$4500|rackets\ pass\ benefits\ \$4500|rackets\ pass\ benefit\ worth\ \$4500|rackets\ pass\ benefits\ worth\ \$4500|rackets\ pass\ benefit\ up\ to\ \$4500|rackets\ pass\ benefits\ up\ to\ \$4500|rackets\ pass\ benefit\ \$825|rackets\ pass\ benefits\ \$825|rackets\ pass\ benefit\ \$875|rackets\ pass\ benefits\ \$875|rackets\ pass\ benefit\ each\ quarter|rackets\ pass\ benefits\ each\ quarter|rackets\ pass\ benefit\ per\ quarter|rackets\ pass\ benefits\ per\ quarter|rackets\ pass\ benefit\ every\ semester|rackets\ pass\ benefits\ every\ semester|rackets\ pass\ benefit\ each\ semester|rackets\ pass\ benefits\ each\ semester|rackets\ pass\ benefit\ per\ semester|rackets\ pass\ benefits\ per\ semester|rackets\ pass\ benefit\ every\ trimester|rackets\ pass\ benefits\ every\ trimester|rackets\ pass\ benefit\^|rackets\ pass\ benefits\^|rackets\ pass\ benefit\#|rackets\ pass\ benefits\#|rackets\ pass\ benefit@|rackets\ pass\ benefits@|•rackets\ pass\ benefit|•rackets\ pass\ benefits|\*\ rackets\ pass\ benefit|\*\ rackets\ pass\ benefits|>\ rackets\ pass\ benefit|>\ rackets\ pass\ benefits|—\ rackets\ pass\ benefit|—\ rackets\ pass\ benefits|–\ rackets\ pass\ benefit|–\ rackets\ pass\ benefits|enjoy\ rackets\ pass\ benefit|enjoy\ rackets\ pass\ benefits|enjoy\ rackets\ pass\ benefit\ program|enjoy\ rackets\ pass\ benefits\ program|get\ rackets\ pass\ benefit|get\ rackets\ pass\ benefits|get\ rackets\ pass\ benefit\ program|get\ rackets\ pass\ benefits\ program|receive\ rackets\ pass\ benefit|receive\ rackets\ pass\ benefits|receive\ rackets\ pass\ benefit\ program|receive\ rackets\ pass\ benefits\ program|offering\ rackets\ pass\ benefit|offering\ rackets\ pass\ benefits|offering\ rackets\ pass\ benefit\ program|offering\ rackets\ pass\ benefits\ program|providing\ rackets\ pass\ benefit|providing\ rackets\ pass\ benefits|providing\ rackets\ pass\ benefit\ program|providing\ rackets\ pass\ benefits\ program|featuring\ rackets\ pass\ benefit|featuring\ rackets\ pass\ benefits|featuring\ rackets\ pass\ benefit\ program|featuring\ rackets\ pass\ benefits\ program|rackets\ pass\ benefit\ \&\ rewards|rackets\ pass\ benefits\ \&\ rewards|rackets\ pass\ benefit\ \+\ rewards|rackets\ pass\ benefits\ \+\ rewards|rackets\ pass\ benefit\ \&\ savings|rackets\ pass\ benefits\ \&\ savings|rackets\ pass\ benefit\ \+\ savings|rackets\ pass\ benefits\ \+\ savings|rackets\ pass\ benefit\ \&\ discounts|rackets\ pass\ benefits\ \&\ discounts|rackets\ pass\ benefit\ \+\ discounts|rackets\ pass\ benefits\ \+\ discounts|‹rackets\ pass\ benefit›|‹rackets\ pass\ benefits›|„rackets\ pass\ benefit“|„rackets\ pass\ benefits“|〈rackets\ pass\ benefit〉|〈rackets\ pass\ benefits〉|​rackets\ pass\ benefit|​rackets\ pass\ benefits|rackets\ pass\ benefit​|rackets\ pass\ benefits​|⁠rackets\ pass\ benefit|⁠rackets\ pass\ benefits|rackets\ pass\ benefit⁠|rackets\ pass\ benefits⁠|﻿rackets\ pass\ benefit|﻿rackets\ pass\ benefits|rackets\ pass\ benefit﻿|rackets\ pass\ benefits﻿|great\ rackets\ pass\ benefit|great\ rackets\ pass\ benefits|great\ rackets\ pass\ benefit\ program|discounted\ rackets\ pass\ benefit|discounted\ rackets\ pass\ benefits|discounted\ rackets\ pass\ benefit\ program|employer\-paid\ rackets\ pass\ benefit|employer\-paid\ rackets\ pass\ benefits|employer\-paid\ rackets\ pass\ benefit\ program|company\-paid\ rackets\ pass\ benefit|company\-paid\ rackets\ pass\ benefits|company\-paid\ rackets\ pass\ benefit\ program|exclusive\ rackets\ pass\ benefit|exclusive\ rackets\ pass\ benefits|exclusive\ rackets\ pass\ benefit\ program|premium\ rackets\ pass\ benefit|premium\ rackets\ pass\ benefits|premium\ rackets\ pass\ benefit\ program|rackets\ pass\ benefit\ after\ probation|rackets\ pass\ benefits\ after\ probation|rackets\ pass\ benefit\ for\ part\-time\ employees|rackets\ pass\ benefits\ for\ part\-time\ employees|rackets\ pass\ benefit\ for\ full\-time\ employees|rackets\ pass\ benefits\ for\ full\-time\ employees|rackets\ pass\ benefit\?\?|rackets\ pass\ benefits\?\?|rackets\ pass\ benefits!\?|rackets\ pass\ benefit\ for\ customers|rackets\ pass\ benefits\ for\ customers|rackets\ pass\ benefit\ for\ clients|rackets\ pass\ benefits\ for\ clients|rackets\ pass\ benefits\ for\ members|rackets\ pass\ benefit\ for\ subscribers|rackets\ pass\ benefits\ for\ subscribers|rackets\ pass\ benefit\ for\ patrons|rackets\ pass\ benefits\ for\ patrons|rackets\ pass\ benefit\ for\ shoppers|rackets\ pass\ benefits\ for\ shoppers|rackets\ pass\ benefit\ for\ buyers|rackets\ pass\ benefits\ for\ buyers|rackets\ pass\ benefit\ for\ users|rackets\ pass\ benefits\ for\ users|rackets\ pass\ benefit\ studio|rackets\ pass\ benefits\ studio|rackets\ pass\ benefit\ gymnasium|rackets\ pass\ benefits\ gymnasium|rackets\ pass\ benefit\ courtyard|rackets\ pass\ benefits\ courtyard|rackets\ pass\ benefit\ garden|rackets\ pass\ benefits\ garden|rackets\ pass\ benefit\ rooftop|rackets\ pass\ benefits\ rooftop|rackets\ pass\ benefit\ clubhouse|rackets\ pass\ benefits\ clubhouse|rackets\ pass\ benefit\ lodge|rackets\ pass\ benefits\ lodge|rackets\ pass\ benefit\ resort|rackets\ pass\ benefits\ resort|rackets\ pass\ benefit\ \$5000|rackets\ pass\ benefits\ \$5000|rackets\ pass\ benefit\ worth\ \$5000|rackets\ pass\ benefits\ worth\ \$5000|rackets\ pass\ benefit\ up\ to\ \$5000|rackets\ pass\ benefits\ up\ to\ \$5000|rackets\ pass\ benefit\ \$925|rackets\ pass\ benefits\ \$925|rackets\ pass\ benefit\ \$975|rackets\ pass\ benefits\ \$975|rackets\ pass\ benefit\ per\ annum|rackets\ pass\ benefits\ per\ annum|rackets\ pass\ benefit\ each\ trimester|rackets\ pass\ benefits\ each\ trimester|rackets\ pass\ benefit\ per\ trimester|rackets\ pass\ benefits\ per\ trimester|rackets\ pass\ benefit\ every\ academic\ year|rackets\ pass\ benefits\ every\ academic\ year|rackets\ pass\ benefit\ each\ academic\ year|rackets\ pass\ benefits\ each\ academic\ year|claim\ rackets\ pass\ benefit|claim\ rackets\ pass\ benefits|redeem\ rackets\ pass\ benefit|redeem\ rackets\ pass\ benefits|unlock\ rackets\ pass\ benefit|unlock\ rackets\ pass\ benefits|access\ rackets\ pass\ benefit|access\ rackets\ pass\ benefits|explore\ rackets\ pass\ benefit|explore\ rackets\ pass\ benefits|discover\ rackets\ pass\ benefit|discover\ rackets\ pass\ benefits|rackets\ pass\ benefit\ \&\ bonuses|rackets\ pass\ benefits\ \&\ bonuses|rackets\ pass\ benefit\ \+\ bonuses|rackets\ pass\ benefits\ \+\ bonuses|rackets\ pass\ benefit\ \&\ offers|rackets\ pass\ benefits\ \&\ offers|rackets\ pass\ benefit\ \+\ offers|rackets\ pass\ benefits\ \+\ offers|rackets\ pass\ benefit\ \&\ deals|rackets\ pass\ benefits\ \&\ deals|rackets\ pass\ benefit\ \+\ deals|rackets\ pass\ benefits\ \+\ deals|《rackets\ pass\ benefit》|《rackets\ pass\ benefits》|「rackets\ pass\ benefit」|「rackets\ pass\ benefits」|【rackets\ pass\ benefit】|【rackets\ pass\ benefits】|rackets\ pass\ benefit%|rackets\ pass\ benefits%|amazing\ rackets\ pass\ benefit|amazing\ rackets\ pass\ benefits|amazing\ rackets\ pass\ benefit\ program|wonderful\ rackets\ pass\ benefit|wonderful\ rackets\ pass\ benefits|wonderful\ rackets\ pass\ benefit\ program|outstanding\ rackets\ pass\ benefit|outstanding\ rackets\ pass\ benefits|outstanding\ rackets\ pass\ benefit\ program|exceptional\ rackets\ pass\ benefit|exceptional\ rackets\ pass\ benefits|exceptional\ rackets\ pass\ benefit\ program|special\ rackets\ pass\ benefit|special\ rackets\ pass\ benefits|special\ rackets\ pass\ benefit\ program|unique\ rackets\ pass\ benefit|unique\ rackets\ pass\ benefits|unique\ rackets\ pass\ benefit\ program|\$200\ rackets\ pass\ benefit|\$200\ rackets\ pass\ benefits|\$500\ rackets\ pass\ benefit|\$500\ rackets\ pass\ benefits|rackets\ pass\ benefit\ up\ to\ \$500|rackets\ pass\ benefits\ up\ to\ \$500|rackets\ pass\ benefit\ on\ fridays|rackets\ pass\ benefits\ on\ fridays|rackets\ pass\ benefit\ on\ weekends|rackets\ pass\ benefits\ on\ weekends|rackets\ pass\ benefit\ every\ friday|rackets\ pass\ benefit\ each\ friday|rackets\ pass\ benefit\ for\ athletes|rackets\ pass\ benefits\ for\ athletes|rackets\ pass\ benefit\ for\ players|rackets\ pass\ benefits\ for\ players|rackets\ pass\ benefit\ for\ coaches|rackets\ pass\ benefits\ for\ coaches|rackets\ pass\ benefit\ for\ referees|rackets\ pass\ benefits\ for\ referees|rackets\ pass\ benefit\ for\ spectators|rackets\ pass\ benefits\ for\ spectators|rackets\ pass\ benefit\ for\ fans|rackets\ pass\ benefits\ for\ fans|rackets\ pass\ benefit\ for\ supporters|rackets\ pass\ benefits\ for\ supporters|rackets\ pass\ benefit\ field|rackets\ pass\ benefits\ field|rackets\ pass\ benefit\ court|rackets\ pass\ benefits\ court|rackets\ pass\ benefit\ pitch|rackets\ pass\ benefits\ pitch|rackets\ pass\ benefit\ rink|rackets\ pass\ benefits\ rink|rackets\ pass\ benefit\ pool|rackets\ pass\ benefits\ pool|rackets\ pass\ benefit\ track|rackets\ pass\ benefits\ track|rackets\ pass\ benefit\ trail|rackets\ pass\ benefits\ trail|rackets\ pass\ benefit\ beach|rackets\ pass\ benefits\ beach|rackets\ pass\ benefit\ \$5500|rackets\ pass\ benefits\ \$5500|rackets\ pass\ benefit\ worth\ \$5500|rackets\ pass\ benefits\ worth\ \$5500|rackets\ pass\ benefit\ up\ to\ \$5500|rackets\ pass\ benefits\ up\ to\ \$5500|rackets\ pass\ benefit\ \$1025|rackets\ pass\ benefits\ \$1025|rackets\ pass\ benefit\ \$1075|rackets\ pass\ benefits\ \$1075|rackets\ pass\ benefit\ each\ season|rackets\ pass\ benefits\ each\ season|rackets\ pass\ benefit\ per\ season|rackets\ pass\ benefits\ per\ season|rackets\ pass\ benefit\ every\ term|rackets\ pass\ benefits\ every\ term|rackets\ pass\ benefit\ each\ term|rackets\ pass\ benefits\ each\ term|rackets\ pass\ benefit\ per\ term|rackets\ pass\ benefits\ per\ term|join\ rackets\ pass\ benefit|join\ rackets\ pass\ benefits|try\ rackets\ pass\ benefit|try\ rackets\ pass\ benefits|book\ rackets\ pass\ benefit|book\ rackets\ pass\ benefits|reserve\ rackets\ pass\ benefit|reserve\ rackets\ pass\ benefits|schedule\ rackets\ pass\ benefit|schedule\ rackets\ pass\ benefits|attend\ rackets\ pass\ benefit|attend\ rackets\ pass\ benefits|rackets\ pass\ benefit\ \&\ prizes|rackets\ pass\ benefits\ \&\ prizes|rackets\ pass\ benefit\ \+\ prizes|rackets\ pass\ benefits\ \+\ prizes|rackets\ pass\ benefit\ \&\ gifts|rackets\ pass\ benefits\ \&\ gifts|rackets\ pass\ benefit\ \+\ gifts|rackets\ pass\ benefits\ \+\ gifts|rackets\ pass\ benefit\ \&\ treats|rackets\ pass\ benefits\ \&\ treats|rackets\ pass\ benefit\ \+\ treats|rackets\ pass\ benefits\ \+\ treats|〔rackets\ pass\ benefit〕|〔rackets\ pass\ benefits〕|『rackets\ pass\ benefit』|『rackets\ pass\ benefits』|rackets\ pass\ benefit_|rackets\ pass\ benefits_|rackets\ pass\ benefit>|rackets\ pass\ benefits>|our\ weekly\ rackets\ pass\ benefit|our\ weekly\ rackets\ pass\ benefits|our\ monthly\ rackets\ pass\ benefit|our\ monthly\ rackets\ pass\ benefits|rackets\ pass\ benefits\ of\ \$75|weekly\ rackets\ pass\ benefits\ package|rackets\ pass\ benefit\ for\ casual\ staff|rackets\ pass\ benefits\ for\ casual\ staff|rackets\ pass\ benefit\ for\ agency\ staff|rackets\ pass\ benefits\ for\ agency\ staff|rackets\ pass\ benefit\ for\ associates|rackets\ pass\ benefits\ for\ associates|rackets\ pass\ benefit\ for\ consultants|rackets\ pass\ benefits\ for\ consultants|rackets\ pass\ benefit\ for\ bar\ staff|rackets\ pass\ benefits\ for\ bar\ staff|rackets\ pass\ benefit\ for\ leadership|rackets\ pass\ benefits\ for\ leadership|rackets\ pass\ benefit\ for\ supervisors|rackets\ pass\ benefits\ for\ supervisors|rackets\ pass\ benefit\ of\ 200\ dollars|rackets\ pass\ benefits\ of\ 200\ dollars|rackets\ pass\ benefit\ for\ employees\ only|rackets\ pass\ benefits\ for\ employees\ only|rackets\ pass\ benefit\ up\ to\ \$50|rackets\ pass\ benefits\ up\ to\ \$50|rackets\ pass\ benefit\ \$50|rackets\ pass\ benefits\ \$50|rackets\ pass\ benefit\ \-\ free|rackets\ pass\ benefits\ \-\ free|rackets\ pass\ benefit\ starting\ now|rackets\ pass\ benefits\ starting\ now|unlimited\ rackets\ pass\ benefit|unlimited\ rackets\ pass\ benefits|unlimited\ rackets\ pass\ benefit\ program|full\ rackets\ pass\ benefit|full\ rackets\ pass\ benefits|full\ rackets\ pass\ benefit\ program|comprehensive\ rackets\ pass\ benefit|comprehensive\ rackets\ pass\ benefits|comprehensive\ rackets\ pass\ benefit\ program|onsite\ rackets\ pass\ benefit|onsite\ rackets\ pass\ benefits|onsite\ rackets\ pass\ benefit\ program|on\-site\ rackets\ pass\ benefit|on\-site\ rackets\ pass\ benefits|on\-site\ rackets\ pass\ benefit\ program|rackets\ pass\ benefit\ programme|rackets\ pass\ benefits\ programme|rackets\ pass\ benefit\ programmes|rackets\ pass\ benefit\ \(annual\)|rackets\ pass\ benefits\ \(annual\)|rackets\ pass\ benefit\ covered|rackets\ pass\ benefits\ covered|rackets\ pass\ benefit\ upon\ joining|rackets\ pass\ benefits\ upon\ joining|rackets\ pass\ benefit\ on\ joining|rackets\ pass\ benefit\ when\ you\ join|rackets\ pass\ benefit\ program:|rackets\ pass\ benefit\ program\?|rackets\ pass\ benefits\ program:|\*\*rackets\ pass\ benefit\ program\*\*|\*rackets\ pass\ benefit\ program\*|rackets\ pass\ benefit\ deals|rackets\ pass\ benefit\ offers|rackets\ pass\ benefits\ deals|rackets\ pass\ benefits\ offers|rackets\ pass\ benefit\ included\?|rackets\ pass\ benefits\ included\?|rackets\ passes\ benefit|rackets\ passes\ benefits|rackets\ pass\ benefit\ guaranteed|rackets\ pass\ benefits\ guaranteed|rackets\ pass\ benefit\ on\ us|rackets\ pass\ benefits\ on\ us|rackets\ pass\ benefit\ too|rackets\ pass\ benefits\ too|rackets\ pass\ benefit\ in\ pay|rackets\ pass\ benefits\ in\ pay|rackets\ pass\ benefit\ \(level\ 2\)|rackets\ pass\ benefits\ \(level\ 2\)|rackets\ pass\ benefit\ level\ 2|rackets\ pass\ benefits\ level\ 2|rackets\ pass\ benefit\ \(level\ 3\)|rackets\ pass\ benefit\ level\ 3|rackets\ pass\ benefit\ \(optional\)|rackets\ pass\ benefits\ \(optional\)|rackets\ pass\ benefit\ \(voluntary\)|rackets\ pass\ benefits\ \(voluntary\)|rackets\ pass\ benefit\ \(elective\)|rackets\ pass\ benefits\ \(elective\)|rackets\ pass\ benefit\ \(extra\)|rackets\ pass\ benefits\ \(extra\)|rackets\ pass\ benefit\ \(bonus\)|rackets\ pass\ benefits\ \(bonus\)|rackets\ pass\ benefit\ \(additional\)|rackets\ pass\ benefits\ \(additional\)|rackets\ pass\ benefit\ \(available\)|rackets\ pass\ benefits\ \(available\)|rackets\ pass\ benefit\ \(offered\)|rackets\ pass\ benefits\ \(offered\)|rackets\ pass\ benefit\ \(provided\)|rackets\ pass\ benefits\ \(provided\)|rackets\ pass\ benefit\ \(complimentary\)|rackets\ pass\ benefits\ \(complimentary\)|rackets\ pass\ benefit\ \(free\ of\ charge\)|rackets\ pass\ benefits\ \(free\ of\ charge\)|rackets\ pass\ benefit\ \(at\ no\ cost\)|rackets\ pass\ benefits\ \(at\ no\ cost\)|rackets\ pass\ benefit\ \(where\ applicable\)|rackets\ pass\ benefits\ \(where\ applicable\)|rackets\ pass\ benefit\ \(subject\ to\ availability\)|rackets\ pass\ benefits\ \(subject\ to\ availability\)|rackets\ pass\ benefit\ \(terms\ apply\)|rackets\ pass\ benefits\ \(terms\ apply\)|rackets\ pass\ benefit\ optional|rackets\ pass\ benefits\ optional|optional\ rackets\ pass\ benefit|optional\ rackets\ pass\ benefits|rackets\ pass\ optional\ benefit|rackets\ pass\ optional\ benefits|rackets\ pass\ benefit\ as\ an\ extra|rackets\ pass\ benefits\ as\ an\ extra|rackets\ pass\ benefit\ as\ a\ bonus|rackets\ pass\ benefits\ as\ a\ bonus|rackets\ pass\ benefit\ where\ applicable|rackets\ pass\ benefits\ where\ applicable|rackets\ pass\ benefit\ subject\ to\ availability|rackets\ pass\ benefits\ subject\ to\ availability|rackets\ pass\ benefit\ terms\ apply|rackets\ pass\ benefits\ terms\ apply|rackets\ pass\ benefit\ at\ no\ extra\ cost|rackets\ pass\ benefits\ at\ no\ extra\ cost|rackets\ pass\ benefit\ free\ of\ charge|rackets\ pass\ benefits\ free\ of\ charge|rackets\ pass\ benefit\ at\ no\ charge|rackets\ pass\ benefits\ at\ no\ charge|rackets\ pass\ benefit\ as\ part\ of\ compensation|rackets\ pass\ benefits\ as\ part\ of\ compensation|rackets\ pass\ benefit\ available\ now|rackets\ pass\ benefits\ available\ now|rackets\ pass\ benefit\ to\ employees|rackets\ pass\ benefits\ to\ employees|rackets\ pass\ benefit\ offering|rackets\ pass\ benefits\ offering|rackets\ pass\ benefit\ as\ well|rackets\ pass\ benefits\ as\ well|rackets\ pass\ benefit\ daily|rackets\ pass\ benefits\ daily|rackets\ pass\ benefit\ at\ work|rackets\ pass\ benefits\ at\ work|rackets\ pass\ benefit\ on\ site|rackets\ pass\ benefits\ on\ site|rackets\ pass\ benefit\ program\ at\ work|rackets\ pass\ benefit\ program\ on\ site|rackets\ pass\ benefit—included|rackets\ pass\ benefits—included|rackets\ pass\ benefit\ \&\ program|rackets\ pass\ benefits\ \&\ program|rackets\ pass\ benefit\ \(no\ cost\)|rackets\ pass\ benefits\ \(no\ cost\)|rackets\ pass\ benefit\ for\ the\ season|rackets\ pass\ benefits\ for\ the\ season|rackets\ pass\ benefit\ annual|rackets\ pass\ benefits\ annual|eligible\ for\ rackets\ pass\ benefit|eligible\ for\ rackets\ pass\ benefits|rackets\ pass\ benefit\ eligible|rackets\ pass\ benefits\ eligible|free\ rackets\ pass\ benefit\ \(optional\)|free\ rackets\ pass\ benefits\ \(optional\)|rackets\ pass\ benefit\ \(perk\)|rackets\ pass\ benefits\ \(perk\)|rackets\ pass\ benefit\ \(yearly\)|rackets\ pass\ benefits\ \(yearly\)|rackets\ pass\ benefit\ \(seasonal\)|rackets\ pass\ benefits\ \(seasonal\)|rackets\ pass\ benefit\ \(unlimited\)|rackets\ pass\ benefits\ \(unlimited\)|rackets\ pass\ benefit\ \(for\ all\)|rackets\ pass\ benefits\ \(for\ all\)|rackets\ pass\ benefit\ \(season\)|rackets\ pass\ benefits\ \(season\)|rackets\ pass\ benefit\ for\ cousin|rackets\ pass\ benefits\ for\ cousin|rackets\ pass\ benefit\ for\ son|rackets\ pass\ benefits\ for\ son|rackets\ pass\ benefit\ for\ daughter|rackets\ pass\ benefits\ for\ daughter|rackets\ pass\ benefit\ for\ brother|rackets\ pass\ benefits\ for\ brother|rackets\ pass\ benefit\ for\ sister|rackets\ pass\ benefits\ for\ sister|rackets\ pass\ benefit\ for\ husband|rackets\ pass\ benefits\ for\ husband|rackets\ pass\ benefit\ for\ wife|rackets\ pass\ benefits\ for\ wife|rackets\ pass\ benefit\ for\ niece|rackets\ pass\ benefits\ for\ niece|rackets\ pass\ benefit\ for\ nephew|rackets\ pass\ benefits\ for\ nephew|rackets\ pass\ benefit\ for\ uncle|rackets\ pass\ benefits\ for\ uncle|rackets\ pass\ benefit\ for\ aunt|rackets\ pass\ benefits\ for\ aunt|rackets\ pass\ benefit\ for\ grandchild|rackets\ pass\ benefits\ for\ grandchild|rackets\ pass\ benefit\ for\ sibling|rackets\ pass\ benefits\ for\ sibling|rackets\ pass\ benefit\ for\ parent|rackets\ pass\ benefits\ for\ parent|rackets\ pass\ benefit\ for\ mother|rackets\ pass\ benefits\ for\ mother|rackets\ pass\ benefit\ for\ father|rackets\ pass\ benefits\ for\ father|rackets\ pass\ benefit\ for\ child|rackets\ pass\ benefits\ for\ child|rackets\ pass\ benefit\ for\ spouse|rackets\ pass\ benefits\ for\ spouse|rackets\ pass\ benefit\ for\ partner|rackets\ pass\ benefits\ for\ partner|rackets\ pass\ benefit\ for\ dependent|rackets\ pass\ benefits\ for\ dependent|rackets\ pass\ benefit\ for\ retiree|rackets\ pass\ benefits\ for\ retiree|rackets\ pass\ benefit\ for\ veteran|rackets\ pass\ benefits\ for\ veteran|rackets\ pass\ benefit\ for\ senior|rackets\ pass\ benefits\ for\ senior|rackets\ pass\ benefit\ for\ grandparent|rackets\ pass\ benefits\ for\ grandparent|rackets\ pass\ benefit\ for\ toddler|rackets\ pass\ benefits\ for\ toddler|rackets\ pass\ benefit\ for\ infant|rackets\ pass\ benefits\ for\ infant|rackets\ pass\ benefit\ for\ baby|rackets\ pass\ benefits\ for\ baby|rackets\ pass\ benefit\ for\ teen|rackets\ pass\ benefits\ for\ teen|rackets\ pass\ benefit\ for\ teenager|rackets\ pass\ benefits\ for\ teenager|rackets\ pass\ benefit\ for\ adult|rackets\ pass\ benefits\ for\ adult|rackets\ pass\ benefit\ for\ woman|rackets\ pass\ benefits\ for\ woman|rackets\ pass\ benefit\ for\ man|rackets\ pass\ benefits\ for\ man|rackets\ pass\ benefit\ for\ girl|rackets\ pass\ benefits\ for\ girl|rackets\ pass\ benefit\ for\ boy|rackets\ pass\ benefits\ for\ boy)[.!)]?$/.test(x));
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
