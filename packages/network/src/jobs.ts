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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:allemande\ pass\ benefit|allemande\ pass\ benefit\ program|allemande\ pass\ provided\ benefit|allemande\ pass\ allowance\ benefit|allemande\ pass\ stipend\ benefit|allemande\ pass\ coverage\ benefit|allemande\ pass\ perk\ benefit\ program|allemande\ pass\ access\ benefit\ program|allemande\ pass\ benefit\ provided|employee\ allemande\ pass\ benefit|allemande\ pass\ benefit\ program\ provided|allemande\ pass\ benefits|allemande\ pass\ benefit\ included|allemande\ pass\ benefit\ package|includes\ allemande\ pass\ benefit|free\ allemande\ pass\ benefit|allemande\ pass\ benefit\-program|allemande\-pass\ benefit\-program|allemande\ pass\ benefit\ plan|allemande\ pass\ benefit\ offered|allemande\ pass\ benefits\ program|allemande\ pass\-benefit|allemande\-pass\ benefit|allemande\-pass\-benefit|allemande\ pass\-benefit\ program|allemande\ pass\ benefits\ package|employee\ allemande\ pass\ benefits|allemande\ pass\ benefits\ included|allemande\-pass\ benefits|allemande\ pass\ benefits\ plan|allemande\ pass\ benefits\ offered|includes\ allemande\ pass\ benefits|free\ allemande\ pass\ benefits|a\ allemande\ pass\ benefit|the\ allemande\ pass\ benefit|\(allemande\ pass\ benefit\)|allemande\ pass\ benefit\?|allemande\ pass\ benefit:|allemande\ pass\ benefits\ program\ provided|allemande–pass\ benefit|a\ allemande\ pass\ benefits|the\ allemande\ pass\ benefits|free\ allemande\ pass\ benefits\ program|includes\ allemande\ pass\ benefit\ program|free\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ available|allemande\ pass\ benefits\ available|employee\ allemande\ pass\ benefits\ program|our\ allemande\ pass\ benefit|with\ allemande\ pass\ benefit|allemande\ pass–benefit|allemande\ pass\ benefit\ for\ employees|allemande\ pass\ benefits\ for\ employees|allemande\ pass\ benefit\ for\ all\ employees|allemande\ pass\ benefit\ for\ staff|allemande\ pass\ benefits\ for\ staff|allemande\ pass\ benefit\ for\ all\ staff|allemande\ pass\ benefits\ for\ all\ staff|allemande—pass\ benefit|allemande\ pass—benefit|allemande—pass\ benefits|allemande\ pass—benefits|allemande–pass\ benefits|allemande\ pass–benefits|allemande\ pass\-benefits|allemande\-pass\-benefits|allemande\ pass\-benefits\ program|allemande\-pass\ benefits\ program|allemande\ pass\ benefits\ for\ all\ employees|allemande\-pass\ benefit\ program|allemande\-pass\ benefit\ plan|allemande\-pass\ benefits\ plan|allemande\ pass\ benefit\ programs|allemande\ pass\ benefits\ programs|allemande\ pass\ benefits\-program|allemande–pass\ benefit\ program|allemande—pass\ benefit\ program|a\ allemande\ pass\ benefit\ program|the\ allemande\ pass\ benefit\ program|a\ allemande\ pass\ benefits\ program|allemande–pass–benefit|allemande–pass–benefits|allemande—pass—benefit|allemande\ pass\ benefit\ for\ team|allemande\ pass\ benefits\ for\ team|allemande\ pass\ benefit\ for\ the\ team|allemande\ pass\ benefits\ for\ the\ team|including\ allemande\ pass\ benefit|including\ allemande\ pass\ benefits|includes\ a\ allemande\ pass\ benefit|includes\ the\ allemande\ pass\ benefit|including\ a\ allemande\ pass\ benefit|including\ the\ allemande\ pass\ benefit|your\ allemande\ pass\ benefit|allemande\ pass\ benefit\ packages|allemande\ pass\ benefit\ plans|allemande\ pass\ benefits\ packages|allemande\ pass\ benefits\ plans|allemande\ pass\ benefit\ for\ everyone|allemande\ pass\ benefits\ for\ everyone|allemande\ pass\ benefit\ for\ members|allemande\ pass\ benefit\ for\ workers|allemande—pass—benefits|allemande\ pass\ benefit\ for\ team\ members|allemande\ pass\ benefits\ for\ team\ members|allemande\ pass\ benefit\ for\ colleagues|allemande\ pass\ benefits\ for\ colleagues|allemande\ pass\ benefit\ for\ teammates|allemande\ pass\ benefits\ for\ teammates|allemande\ pass\ benefits\ for\ workers|allemande\ pass\ benefit\ for\ all\ workers|allemande\ pass\ benefit\ for\ personnel|allemande\ pass\ benefits\ for\ personnel|allemande\ pass\ benefits\ for\ all\ workers|allemande\ pass\ benefit\ for\ all\ teammates|allemande\ pass\ benefit\ for\ all\ personnel|allemande\ pass\ benefits\ for\ all\ members|allemande\ pass\ benefit\ for\ all\ members|allemande\ pass\ benefit\ program\ for\ employees|allemande\ pass\ benefits\ program\ for\ employees|allemande\ pass\ benefit\ plan\ for\ staff|allemande\ pass\ benefits\ plan\ for\ staff|allemande\ pass\ benefit\ program\ for\ staff|allemande\ pass\ benefit\ plan\ for\ employees|allemande\ pass\ benefits\ program\ for\ staff|allemande\ pass\ benefits\ plan\ for\ employees|allemande\ pass\ benefit\ for\ our\ staff|allemande\ pass\ benefits\ for\ our\ staff|allemande\ pass\ benefit\ for\ our\ team|allemande\ pass\ benefits\ for\ our\ team|allemande\ pass\ benefit\ for\ our\ employees|employee\ allemande\ pass\ benefit\ program|employee\ allemande\ pass\ benefit\ plan|employees\ allemande\ pass\ benefit\ program|staff\ allemande\ pass\ benefit\ program|monthly\ allemande\ pass\ benefit|monthly\ allemande\ pass\ benefits|monthly\ allemande\ pass\ benefit\ program|monthly\ allemande\ pass\ benefits\ program|monthly\ allemande\ pass\ benefit\ plan|monthly\ allemande\ pass\ benefits\ plan|free\ allemande\ pass\ benefit\ plan|free\ allemande\ pass\ benefits\ plan|allemande\ pass\ benefit\ plan\ provided|allemande\ pass\ benefits\ plan\ provided|allemande\ pass\ benefit\ package\ provided|our\ allemande\ pass\ benefits|allemande\-pass\ benefit\ for\ staff|allemande\-pass\ benefits\ for\ staff|allemande\-pass\ benefit\ for\ employees|allemande\-pass\ benefit\ for\ team|allemande\-pass\ benefit\ for\ all\ employees|allemande\-pass\ benefit\ for\ all\ staff|allemande\ pass\ benefit\ for\ contractors|allemande\ pass\ benefits\ for\ contractors|allemande\ pass\ benefit\ scheme|allemande\ pass\ benefits\ scheme|a\ allemande\-pass\-benefit|a\ allemande\-pass\ benefit|a\ allemande\ pass\-benefit|the\ allemande\-pass\-benefit|the\ allemande\-pass\ benefits|the\ allemande\ pass\-benefits|the\ allemande\-pass\-benefits|allemande\-pass\ benefits\ programs|allemande\-pass\-benefits\ programs|allemande\ pass\-benefits\ programs|annual\ allemande\ pass\ benefit|annual\ allemande\ pass\ benefits|annual\ allemande\ pass\ benefit\ program|annual\ allemande\ pass\ benefit\ plan|allemande\ pass\ benefit\ for\ interns|allemande\ pass\ benefits\ for\ interns|allemande\ pass\ benefit\ program\ for\ interns|generous\ allemande\ pass\ benefit|generous\ allemande\ pass\ benefits|allemande\ pass\ benefit\ for\ you|allemande\ pass\ benefits\ for\ you|with\ a\ allemande\ pass\ benefit|with\ a\ allemande\ pass\ benefits|allemande\ pass\ benefit\ program\ for\ team|allemande\ pass\ benefits\ program\ for\ team|allemande\ pass\ benefit\ plan\ for\ team|allemande\ pass\ benefits\ plan\ for\ team|allemande\ pass\ benefit\ program\ for\ the\ team|allemande\ pass\ benefit\ plan\ for\ the\ team|allemande\ pass\ benefit\ program\ for\ our\ team|allemande\ pass\ benefit\ plan\ for\ our\ team|allemande\ pass\ benefit\ package\ for\ team|allemande\ pass\ benefits\ package\ for\ team|allemande\ pass\ benefit\ programs\ for\ team|allemande\ pass\ benefit\ plans\ for\ team|allemande\ pass\ benefit\ for\ new\ hires|allemande\ pass\ benefits\ for\ new\ hires|allemande\ pass\ benefit\ program\ for\ new\ hires|quarterly\ allemande\ pass\ benefit|quarterly\ allemande\ pass\ benefits|quarterly\ allemande\ pass\ benefit\ program|quarterly\ allemande\ pass\ benefit\ plan|allemande\ passs\ benefit|allemande\ passs\ benefits|allemande\ pass\ benefit\ monthly|allemande\ pass\ benefits\ monthly|wellness\ allemande\ pass\ benefit|allemande\ pass\ benefit\.\.\.|allemande\ pass\ benefit\ program\ for\ all\ employees|allemande\ pass\ benefit\ plan\ for\ all\ staff|allemande\ pass\ benefit\ package\ for\ employees|allemande\ pass\ benefit\ program\ for\ contractors|allemande\ pass\ benefit\ scheme\ for\ employees|allemande\ pass\ benefit\ for\ all\ team\ members|allemande\ pass\ benefit\ available\ for\ employees|allemande\ pass\ benefit\ included\ for\ staff|allemande\ pass\ benefit\ stipend|allemande\ pass\ benefit\ of\ \$100|allemande\ pass\ benefits\ program\ for\ all\ employees|allemande\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ allemande\ pass\ benefit|free\ monthly\ allemande\ pass\ benefits|monthly\ free\ allemande\ pass\ benefit|free\ weekly\ allemande\ pass\ benefit|free\ annual\ allemande\ pass\ benefit|free\ quarterly\ allemande\ pass\ benefit|weekly\ allemande\ pass\ benefit|weekly\ allemande\ pass\ benefits|daily\ allemande\ pass\ benefit|daily\ allemande\ pass\ benefits|generous\ allemande\ pass\ benefit\ program|generous\ allemande\ pass\ benefits\ program|generous\ allemande\ pass\ benefit\ plan|generous\ allemande\ pass\ benefit\ package|monthly\ allemande\ pass\ benefit\ package|monthly\ allemande\ pass\ benefits\ package|annual\ allemande\ pass\ benefit\ package|quarterly\ allemande\ pass\ benefit\ package|weekly\ allemande\ pass\ benefit\ package|monthly\ allemande\ pass\ stipend\ benefit|allemande\ pass\ benefit\ entitlement|allemande\ pass\ benefits\ entitlement|allemande\ pass\ benefit\ offer|allemande\ pass\ benefits\ offer|allemande\ pass\ benefit\ perk|allemande\ pass\ benefits\ perk|allemande\ pass\ benefit\ available\ for\ staff|allemande\ pass\ benefit\ \(included\)|allemande\ pass\ benefits\ \(included\)|free\ allemande\ pass\ benefit\ for\ staff|free\ allemande\ pass\ benefits\ for\ staff|free\ allemande\ pass\ benefit\ for\ employees|free\ allemande\ pass\ benefits\ for\ employees|free\ allemande\ pass\ benefit\ for\ team|free\ allemande\ pass\ benefit\ for\ all\ staff|free\ allemande\ pass\ benefit\ for\ our\ staff|free\ allemande\ pass\ benefit\ for\ our\ team|our\ allemande\ pass\ benefit\ program|our\ allemande\ pass\ benefits\ program|our\ allemande\ pass\ benefit\ plan|our\ allemande\ pass\ benefits\ plan|our\ allemande\ pass\ benefit\ package|our\ allemande\ pass\ benefits\ package|your\ allemande\ pass\ benefit\ program|your\ allemande\ pass\ benefit\ plan|allemande\ pass\ benefit\ for\ remote\ staff|allemande\ pass\ benefits\ for\ remote\ staff|allemande\ pass\ benefit\ for\ remote\ employees|allemande\ pass\ benefits\ for\ remote\ employees|allemande\ pass\ benefit\ for\ remote\ team|allemande\ pass\ benefit\ for\ remote\ workers|allemande\ pass\ benefit\ for\ remote\ team\ members|remote\ allemande\ pass\ benefit|remote\ allemande\ pass\ benefits|remote\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ for\ hybrid\ staff|allemande\ pass\ benefit\ for\ hybrid\ employees|hybrid\ allemande\ pass\ benefit|allemande\ pass\ benefit\ for\ on\-site\ staff|staff\ allemande\ pass\ benefit|staff\ allemande\ pass\ benefits|allemande\ pass\ benefit\ schemes|allemande\ pass\ benefits\ schemes|allemande\ pass\ benefit\ of\ \$50|allemande\ pass\ benefits\ of\ \$50|allemande\ pass\ benefit\ of\ \$25|allemande\ pass\ benefit\ of\ \$200|monthly\ free\ allemande\ pass\ benefits|free\ monthly\ allemande\ pass\ benefit\ program|with\ allemande\ pass\ benefits|with\ the\ allemande\ pass\ benefit|with\ the\ allemande\ pass\ benefits|our\ allemande\ pass\ benefit\ for\ staff|our\ allemande\ pass\ benefits\ for\ staff|our\ allemande\ pass\ benefit\ for\ employees|our\ allemande\ pass\ benefit\ for\ team|your\ allemande\ pass\ benefit\ for\ staff|allemande\ pass\ benefits\ provided|allemande\ pass\ benefit\ provided\ for\ staff|weekly\ allemande\ pass\ benefit\ program|weekly\ allemande\ pass\ benefits\ program|weekly\ allemande\ pass\ benefit\ plan|daily\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ for\ part\-timers|allemande\ pass\ benefits\ for\ part\-timers|allemande\ pass\ benefit\ for\ part\-time\ staff|allemande\ pass\ benefit\ for\ full\-time\ staff|complimentary\ allemande\ pass\ benefit|complimentary\ allemande\ pass\ benefits|allemande\ pass\ benefit\ for\ vendors|allemande\ pass\ benefits\ for\ vendors|allemande\ pass\ benefit\ onsite|allemande\ pass\ benefits\ onsite|allemande\ pass\ benefit\ on\-site|allemande\ pass\ benefit\ for\ seasonal\ staff|allemande\ pass\ benefits\ for\ seasonal\ staff|allemande\ pass\ benefit\ for\ temporary\ staff|allemande\ pass\ benefits\ for\ temporary\ staff|allemande\ pass\ benefit\ for\ contract\ staff|allemande\ pass\ benefits\ for\ contract\ staff|allemande\ pass\ benefits\ for\ on\-site\ staff|allemande\ pass\ benefits\ for\ on\-site\ employees|allemande\ pass\ benefits\ for\ hybrid\ staff|allemande\ pass\ benefits\ for\ hybrid\ employees|allemande\ pass\ benefit\ for\ hybrid\ team|allemande\ pass\ benefits\ for\ hybrid\ team|allemande\ pass\ benefits\ for\ remote\ workers|allemande\ pass\ benefit\ for\ on\-site\ team|allemande\ pass\ benefits\ for\ on\-site\ team|allemande\ pass\ benefit\ for\ on\-site\ workers|allemande\ pass\ benefits\ for\ on\-site\ workers|allemande\ pass\ benefit\ included\ for\ everyone|allemande\ pass\ benefits\ included\ for\ everyone|allemande\ pass\ benefit\ \(free\)|allemande\ pass\ benefits\ \(free\)|allemande\ pass\ benefit\ for\ seasonal\ employees|allemande\ pass\ benefit\ for\ temporary\ employees|seasonal\ allemande\ pass\ benefit|temporary\ allemande\ pass\ benefit|allemande\ pass\ benefit\ for\ seasonal\ workers|allemande\ pass\ benefits\ for\ seasonal\ workers|allemande\ pass\ benefit\ for\ contract\ workers|allemande\ pass\ benefits\ for\ contract\ workers|allemande\ pass\ benefit\ for\ hybrid\ workers|allemande\ pass\ benefits\ for\ hybrid\ workers|allemande\ pass\ benefit\ options|allemande\ pass\ benefits\ options|allemande\ pass\ benefit\ option|allemande\ pass\ benefit\ for\ volunteers|allemande\ pass\ benefits\ for\ volunteers|allemande\ pass\ benefits\?|allemande\ pass\ benefits:|allemande\ pass\ benefits\.|allemande\ pass\ benefits!|allemande\ pass\ benefits\)|allemande\ pass\ benefit\ included\ for\ all|employees\ allemande\ pass\ benefit|employees\ allemande\ pass\ benefits|a\ allemande\ pass\ benefit\ for\ employees|a\ allemande\ pass\ benefit\ for\ staff|the\ allemande\ pass\ benefit\ for\ employees|the\ allemande\ pass\ benefit\ for\ staff|allemande\ pass\ benefit\ for\ the\ whole\ team|allemande\ pass\ benefits\ for\ the\ whole\ team|allemande\ pass\ benefit\ for\ everybody|allemande\ pass\ benefits\ for\ everybody|paid\ allemande\ pass\ benefit|paid\ allemande\ pass\ benefits|allemande\ pass\ benefit\ reimbursement|allemande\ pass\ benefits\ reimbursement|allemande\ pass\ benefit\ for\ new\ staff|allemande\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ allemande\ pass\ benefit|includes\ generous\ allemande\ pass\ benefit|allemande\ pass\ benefit\ for\ new\ employees|allemande\ pass\ benefits\ for\ new\ employees|allemande\ pass\ benefit\ for\ all|allemande\ pass\ benefits\ for\ all|allemande\ pass\ benefit\ for\ the\ staff|allemande\ pass\ benefits\ for\ the\ staff|allemande\ pass\ benefit\ for\ the\ employees|allemande\ pass\ benefits\ for\ the\ employees|allemande\ pass\ benefit\ for\ people|allemande\ pass\ benefits\ for\ people|allemande\ pass\ benefit\ for\ the\ office|allemande\ pass\ benefits\ for\ the\ office|offers\ allemande\ pass\ benefit|offers\ allemande\ pass\ benefits|allemande\ pass\ benefit\ at\ no\ cost|allemande\ pass\ benefits\ at\ no\ cost|allemande\ pass\ benefit\ annually|allemande\ pass\ benefits\ annually|allemande\ pass\ benefit\ yearly|allemande\ pass\ benefits\ yearly|allemande\ pass\ benefit\ for\ staff\ members|allemande\ pass\ benefits\ for\ staff\ members|allemande\ pass\ benefit\ of\ \$75|allemande\ pass\ benefit\ of\ \$150|allemande\ pass\ benefit\ of\ \$1000|yearly\ allemande\ pass\ benefit|yearly\ allemande\ pass\ benefits|we\ offer\ a\ allemande\ pass\ benefit|we\ offer\ allemande\ pass\ benefit|allemande\ pass\ benefit\ applies|allemande\ pass\ benefits\ apply|allemande\ pass\ benefit\ eligibility|allemande\ pass\ benefits\ eligibility|allemande\ pass\ benefit\ for\ freelancers|allemande\ pass\ benefits\ for\ freelancers|allemande\ pass\ benefit\ for\ gig\ workers|allemande\ pass\ benefit\ for\ shift\ workers|allemande\ pass\ benefit\ for\ night\ staff|allemande\ pass\ benefit\ for\ weekend\ staff|allemande\ pass\ benefit\ for\ hourly\ staff|allemande\ pass\ benefit\ for\ managers|allemande\ pass\ benefit\ for\ directors|allemande\ pass\ benefit\ for\ drivers|allemande\ pass\ benefit\ for\ nurses|allemande\ pass\ benefit\ for\ trainees|allemande\ pass\ benefit\ for\ part\-time\ workers|allemande\ pass\ benefits\ for\ part\-time\ workers|allemande\ pass\ benefit\ for\ full\-time\ workers|allemande\ pass\ benefits\ for\ full\-time\ workers|allemande\ pass\ benefit\ for\ our\ contractors|allemande\ pass\ benefits\ for\ our\ contractors|allemande\ pass\ benefit\ of\ \$250|allemande\ pass\ benefit\ of\ \$300|allemande\ pass\ benefit\ worth\ \$100|allemande\ pass\ benefit\ worth\ \$500|allemande\ pass\ benefit\ up\ to\ \$100|allemande\ pass\ benefits\ up\ to\ \$100|allemande\ pass\ benefit\ \(monthly\)|allemande\ pass\ benefits\ \(monthly\)|allemande\ pass\ benefit\ \(remote\)|allemande\ pass\ benefit\ \(for\ employees\)|allemande\ pass\ benefit\ subsidy|allemande\ pass\ benefit\ discount|allemande\ pass\ benefit\ voucher|subsidized\ allemande\ pass\ benefit|subsidized\ allemande\ pass\ benefits|company\ allemande\ pass\ benefit|company\ allemande\ pass\ benefits|allemande\ pass\ benefit\ –\ program|allemande\ pass\ benefit\ –\ included|allemande\ pass\ benefit!!|allemande\ pass\ benefits!!|allemande\ pass\ benefit!\?|allemande\ pass\ benefit\ for\ students|allemande\ pass\ benefits\ for\ students|allemande\ pass\ benefit\ for\ learners|allemande\ pass\ benefits\ for\ learners|allemande\ pass\ benefit\ for\ pupils|allemande\ pass\ benefit\ for\ teachers|allemande\ pass\ benefit\ for\ parents|allemande\ pass\ benefit\ for\ graduates|allemande\ pass\ benefit\ for\ alumni|allemande\ pass\ benefit\ for\ a\ student|student\ allemande\ pass\ benefit|student\ allemande\ pass\ benefits|allemande\ pass\ benefit\ credit|allemande\ pass\ benefits\ credit|allemande\ pass\ benefit\ credits|allemande\ pass\ benefit\ worth\ \$250|allemande\ pass\ benefits\ worth\ \$250|allemande\ pass\ benefit\ worth\ \$50|allemande\ pass\ benefit\ worth\ \$200|allemande\ pass\ benefit\ worth\ \$75|allemande\ pass\ benefit\ worth\ \$150|allemande\ pass\ benefit\ of\ \$500|allemande\ pass\ benefits\ of\ \$500|allemande\ pass\ benefit\ up\ to\ \$250|allemande\ pass\ benefits\ up\ to\ \$250|allemande\ pass\ benefit\ allowance|allemande\ pass\ benefits\ allowance|allemande\ pass\ benefit\ cashback|allemande\ pass\ benefit\ rebate|allemande\ pass\ benefit\ refund|allemande\ pass\ benefit\-programs|allemande\ pass\ benefits\-programs|allemande\ pass\ benefit\-plans|allemande\ pass\ benefit\-packages|allemande\ pass\ benefit–program|allemande\ pass\ benefit–programs|allemande\ pass\ benefit–plan|allemande\ pass\ benefit–plans|allemande\ pass\ benefit–package|allemande\ pass\ benefit–packages|allemande\ pass\ benefits–program|allemande\ pass\ benefits–programs|allemande\ pass\ benefit—program|allemande\ pass\ benefit—programs|allemande\ pass\ benefit—plan|allemande\ pass\ benefit—package|allemande\ pass\ benefit\ \(staff\)|allemande\ pass\ benefits\ \(staff\)|allemande\ pass\ benefit\ \(employees\)|allemande\ pass\ benefit\ \(team\)|allemande\ pass\ benefit\ \(all\ staff\)|allemande\ pass\ benefit\ \(everyone\)|allemande\ pass\ benefit\ \(for\ staff\)|no\ allemande\ pass\ benefit|no\ allemande\ pass\ benefits|allemande\ pass\ benefit\ policy|allemande\ pass\ benefits\ policy|allemande\ pass\ benefit\ policies|allemande\ pass\ benefits–plan|allemande\ pass\ benefits–plans|allemande\ pass\ benefits–package|allemande\ pass\ benefits–packages|allemande\ pass\ benefits—program|allemande\ pass\ benefits—programs|allemande\ pass\ benefits—plan|allemande\ pass\ benefits—plans|allemande\ pass\ benefits—package|allemande\ pass\ benefits—packages|allemande\ pass\ benefit—plans|allemande\ pass\ benefit—packages|allemande\ pass\ benefit\-perk|allemande\ pass\ benefit\-perks|allemande\ pass\ benefits\-perk|allemande\ pass\ benefit\-scheme|allemande\ pass\ benefit\-schemes|allemande\ pass\ benefit\-option|allemande\ pass\ benefit\-options|allemande\ pass\ benefit\-policy|allemande\ pass\ benefit\-policies|allemande\ pass\ benefit\-entitlement|allemande\ pass\ benefit\-reimbursement|allemande\ pass\ benefit\-stipend|allemande\ pass\ benefit\-allowance|a\ allemande\ pass\ benefit\ plan|a\ allemande\ pass\ benefit\ plans|a\ allemande\ pass\ benefit\ package|a\ allemande\ pass\ benefit\ packages|a\ allemande\ pass\ benefits\ plan|a\ allemande\ pass\ benefits\ package|a\ allemande\ pass\ benefit\ perk|a\ allemande\ pass\ benefit\ scheme|a\ allemande\ pass\ benefit\ policy|the\ allemande\ pass\ benefit\ plan|the\ allemande\ pass\ benefit\ package|the\ allemande\ pass\ benefits\ plan|the\ allemande\ pass\ benefits\ package|the\ allemande\ pass\ benefit\ perk|the\ allemande\ pass\ benefit\ scheme|allemande\ pass\ benefit\ today|allemande\ pass\ benefits\ today|allemande\ pass\ benefit\ now|allemande\ pass\ benefits\ now|allemande\ pass\ benefit\ plan\ today|allemande\ pass\ benefit\ program\ today|allemande\ pass\ benefit\ of\ \$400|allemande\ pass\ benefits\ of\ \$400|allemande\ pass\ benefit\ worth\ \$400|allemande\ pass\ benefits\ worth\ \$400|allemande\ pass\ benefit\ up\ to\ \$400|allemande\ pass\ benefits\ up\ to\ \$400|allemande\ pass\ benefit\ of\ \$600|allemande\ pass\ benefits\ of\ \$600|allemande\ pass\ benefit\ worth\ \$600|allemande\ pass\ benefits\ worth\ \$600|allemande\ pass\ benefit\ up\ to\ \$600|allemande\ pass\ benefits\ up\ to\ \$600|allemande\ pass\ benefit\ of\ \$800|allemande\ pass\ benefits\ of\ \$800|allemande\ pass\ benefit\ worth\ \$800|allemande\ pass\ benefits\ worth\ \$800|allemande\ pass\ benefit\ up\ to\ \$800|allemande\ pass\ benefits\ up\ to\ \$800|allemande\ pass\ benefit\ for\ dads|allemande\ pass\ benefits\ for\ dads|allemande\ pass\ benefit\ for\ fathers|allemande\ pass\ benefits\ for\ fathers|allemande\ pass\ benefits\ for\ parents|allemande\ pass\ benefit\ for\ crew|allemande\ pass\ benefits\ for\ crew|allemande\ pass\ benefit\ for\ aides|allemande\ pass\ benefits\ for\ aides|allemande\ pass\ benefit\ for\ temps|allemande\ pass\ benefits\ for\ temps|allemande\ pass\ benefit\ for\ helpers|allemande\ pass\ benefits\ for\ helpers|allemande\ pass\ benefit\ for\ apprentices|allemande\ pass\ benefits\ for\ apprentices|allemande\ pass\ benefit\ for\ applicants|allemande\ pass\ benefits\ for\ applicants|allemande\ pass\ benefit\ for\ candidates|allemande\ pass\ benefits\ for\ candidates|allemande\ pass\ benefit\ for\ executives|allemande\ pass\ benefits\ for\ executives|allemande\ pass\ benefit\ bonus|allemande\ pass\ benefits\ bonus|allemande\ pass\ benefit\ grant|allemande\ pass\ benefits\ grant|allemande\ pass\ benefit\ points|allemande\ pass\ benefits\ points|allemande\ pass\ benefit\ reward|allemande\ pass\ benefits\ reward|allemande\ pass\ benefit\ coverage|allemande\ pass\ benefits\ coverage|allemande\ pass\ benefit\ fund|allemande\ pass\ benefits\ fund|allemande\ pass\ benefit\ support|allemande\ pass\ benefits\ support|additional\ allemande\ pass\ benefit|additional\ allemande\ pass\ benefits|extra\ allemande\ pass\ benefit|extra\ allemande\ pass\ benefits|allemande\ pass\ benefit\ \$400|allemande\ pass\ benefits\ \$400|allemande\ pass\ benefit\ \$600|allemande\ pass\ benefits\ \$600|allemande\ pass\ benefit\ \$800|allemande\ pass\ benefits\ \$800|allemande\ pass\ benefit\ \$900|allemande\ pass\ benefits\ \$900|allemande\ pass\ benefit\ of\ \$900|allemande\ pass\ benefits\ of\ \$900|allemande\ pass\ benefit\ worth\ \$900|allemande\ pass\ benefits\ worth\ \$900|allemande\ pass\ benefit\ up\ to\ \$900|allemande\ pass\ benefits\ up\ to\ \$900|allemande\ pass\ benefit\ for\ moms|allemande\ pass\ benefits\ for\ moms|allemande\ pass\ benefit\ for\ mothers|allemande\ pass\ benefits\ for\ mothers|allemande\ pass\ benefit\ for\ kids|allemande\ pass\ benefits\ for\ kids|allemande\ pass\ benefit\ for\ children|allemande\ pass\ benefits\ for\ children|allemande\ pass\ benefit\ for\ seniors|allemande\ pass\ benefits\ for\ seniors|allemande\ pass\ benefit\ for\ retirees|allemande\ pass\ benefits\ for\ retirees|allemande\ pass\ benefit\ for\ veterans|allemande\ pass\ benefits\ for\ veterans|allemande\ pass\ benefit\ for\ spouses|allemande\ pass\ benefits\ for\ spouses|allemande\ pass\ benefit\ for\ partners|allemande\ pass\ benefits\ for\ partners|allemande\ pass\ benefit\ for\ families|allemande\ pass\ benefits\ for\ families|allemande\ pass\ benefit\ for\ dependents|allemande\ pass\ benefits\ for\ dependents|allemande\ pass\ benefit\ card|allemande\ pass\ benefits\ card|allemande\ pass\ benefit\ pass|allemande\ pass\ benefits\ pass|allemande\ pass\ benefit\ access|allemande\ pass\ benefits\ access|allemande\ pass\ benefit\ entry|allemande\ pass\ benefits\ entry|allemande\ pass\ benefit\ \$1000|allemande\ pass\ benefits\ \$1000|allemande\ pass\ benefit\ worth\ \$1000|allemande\ pass\ benefits\ worth\ \$1000|allemande\ pass\ benefit\ up\ to\ \$1000|allemande\ pass\ benefits\ up\ to\ \$1000|allemande\ pass\ benefit\ \$125|allemande\ pass\ benefits\ \$125|allemande\ pass\ benefit\ \$175|allemande\ pass\ benefits\ \$175|allemande\ pass\ benefit\ for\ grandparents|allemande\ pass\ benefits\ for\ grandparents|allemande\ pass\ benefit\ for\ toddlers|allemande\ pass\ benefits\ for\ toddlers|allemande\ pass\ benefit\ for\ infants|allemande\ pass\ benefits\ for\ infants|allemande\ pass\ benefit\ for\ babies|allemande\ pass\ benefits\ for\ babies|allemande\ pass\ benefit\ for\ teens|allemande\ pass\ benefits\ for\ teens|allemande\ pass\ benefit\ for\ teenagers|allemande\ pass\ benefits\ for\ teenagers|allemande\ pass\ benefit\ for\ adults|allemande\ pass\ benefits\ for\ adults|allemande\ pass\ benefit\ for\ women|allemande\ pass\ benefits\ for\ women|allemande\ pass\ benefit\ for\ men|allemande\ pass\ benefits\ for\ men|allemande\ pass\ benefit\ for\ girls|allemande\ pass\ benefits\ for\ girls|allemande\ pass\ benefit\ for\ boys|allemande\ pass\ benefits\ for\ boys|allemande\ pass\ benefit\ ticket|allemande\ pass\ benefits\ ticket|allemande\ pass\ benefits\ voucher|allemande\ pass\ benefit\ membership|allemande\ pass\ benefits\ membership|allemande\ pass\ benefit\ subscription|allemande\ pass\ benefits\ subscription|allemande\ pass\ benefit\ \$1500|allemande\ pass\ benefits\ \$1500|allemande\ pass\ benefit\ worth\ \$1500|allemande\ pass\ benefits\ worth\ \$1500|allemande\ pass\ benefit\ up\ to\ \$1500|allemande\ pass\ benefits\ up\ to\ \$1500|allemande\ pass\ benefit\ \$225|allemande\ pass\ benefits\ \$225|allemande\ pass\ benefit\ \$275|allemande\ pass\ benefits\ \$275|allemande\ pass\ benefit\ is\ included|allemande\ pass\ benefits\ are\ included|allemande\ pass\ benefit\ is\ provided|allemande\ pass\ benefits\ are\ provided|allemande\ pass\ benefit\ \-\ included|allemande\ pass\ benefits\ \-\ included|allemande\ pass\ benefit\ \-\ provided|allemande\ pass\ benefits\ \-\ provided|a\ monthly\ allemande\ pass\ benefit|a\ monthly\ allemande\ pass\ benefits|the\ monthly\ allemande\ pass\ benefit|allemande\ pass\ benefit\ per\ month|allemande\ pass\ benefits\ per\ month|allemande\ pass\ benefit\ per\ year|allemande\ pass\ benefits\ per\ year|allemande\ pass\ benefit\ \(worth\ \$100\)|allemande\ pass\ benefits\ \(worth\ \$100\)|allemande\ pass\ benefit\ \&\ more|allemande\ pass\ benefits\ \&\ more|allemande\ pass\ benefit\ from\ day\ one|allemande\ pass\ benefits\ from\ day\ one|allemande\ pass\ benefit\ for\ every\ employee|allemande\ pass\ benefits\ for\ every\ employee|allemande\ pass\ benefit\ for\ each\ employee|allemande\ pass\ benefits\ for\ each\ employee|allemande\ pass\ benefit\ for\ every\ worker|allemande\ pass\ benefits\ for\ every\ worker|allemande\ pass\ benefit\ for\ each\ worker|allemande\ pass\ benefits\ for\ each\ worker|allemande\ pass\ benefit\ for\ employee|allemande\ pass\ benefits\ for\ employee|allemande\ pass\ benefit\ for\ worker|allemande\ pass\ benefits\ for\ worker|allemande\ pass\ benefit\ for\ all\ the\ staff|allemande\ pass\ benefits\ for\ all\ the\ staff|allemande\ pass\ benefit\ for\ all\ the\ employees|allemande\ pass\ benefits\ for\ all\ the\ employees|allemande\ pass\ benefit\ perks|allemande\ pass\ benefits\ perks|allemande\ pass\ benefit\ weekly|allemande\ pass\ benefits\ weekly|allemande\ pass\ benefit\ \$700|allemande\ pass\ benefits\ \$700|allemande\ pass\ benefit\ \$500|allemande\ pass\ benefits\ \$500|allemande\ pass\ benefit\ worth\ \$950|allemande\ pass\ benefits\ worth\ \$950|allemande\ pass\ benefit\ worth\ \$700|allemande\ pass\ benefits\ worth\ \$700|allemande\ pass\ benefit\ up\ to\ \$700|allemande\ pass\ benefits\ up\ to\ \$700|allemande\ pass\ benefit\ for\ sons|allemande\ pass\ benefits\ for\ sons|allemande\ pass\ benefit\ for\ daughters|allemande\ pass\ benefits\ for\ daughters|allemande\ pass\ benefit\ for\ siblings|allemande\ pass\ benefits\ for\ siblings|allemande\ pass\ benefit\ for\ brothers|allemande\ pass\ benefits\ for\ brothers|allemande\ pass\ benefit\ for\ sisters|allemande\ pass\ benefits\ for\ sisters|allemande\ pass\ benefit\ for\ husbands|allemande\ pass\ benefits\ for\ husbands|allemande\ pass\ benefit\ for\ wives|allemande\ pass\ benefits\ for\ wives|allemande\ pass\ benefit\ for\ grandchildren|allemande\ pass\ benefits\ for\ grandchildren|allemande\ pass\ benefit\ for\ nieces|allemande\ pass\ benefits\ for\ nieces|allemande\ pass\ benefit\ for\ nephews|allemande\ pass\ benefits\ for\ nephews|allemande\ pass\ benefit\ for\ uncles|allemande\ pass\ benefits\ for\ uncles|allemande\ pass\ benefit\ for\ aunts|allemande\ pass\ benefits\ for\ aunts|allemande\ pass\ benefit\ for\ cousins|allemande\ pass\ benefits\ for\ cousins|allemande\ pass\ benefit\ wallet|allemande\ pass\ benefits\ wallet|allemande\ pass\ benefit\ gift|allemande\ pass\ benefits\ gift|allemande\ pass\ benefit\ coupon|allemande\ pass\ benefits\ coupon|allemande\ pass\ benefit\ deal|allemande\ pass\ benefits\ deal|allemande\ pass\ benefit\ credit\ card|allemande\ pass\ benefits\ credit\ card|allemande\ pass\ benefit\ gift\ card|allemande\ pass\ benefits\ gift\ card|allemande\ pass\ benefit\ \$2000|allemande\ pass\ benefits\ \$2000|allemande\ pass\ benefit\ worth\ \$2000|allemande\ pass\ benefits\ worth\ \$2000|allemande\ pass\ benefit\ up\ to\ \$2000|allemande\ pass\ benefits\ up\ to\ \$2000|allemande\ pass\ benefit\ \$325|allemande\ pass\ benefits\ \$325|allemande\ pass\ benefit\ \$375|allemande\ pass\ benefits\ \$375|allemande\ pass\ benefit…|allemande\ pass\ benefits…|allemande\ pass\ benefit\ …|allemande\ pass\ benefits\ …|allemande\ pass\ benefit\-|allemande\ pass\ benefits\-|allemande\ pass\ benefit\ \-|allemande\ pass\ benefits\ \-|allemande\ pass\ benefit–|allemande\ pass\ benefits–|allemande\ pass\ benefit—|allemande\ pass\ benefits—|allemande\ pass\ benefit\ wallet\ for\ employees|allemande\ pass\ benefits\ wallet\ for\ employees|allemande\ pass\ benefit\ wallet\ for\ staff|allemande\ pass\ benefits\ wallet\ for\ staff|allemande\ pass\ benefit\ for\ in\-laws|allemande\ pass\ benefits\ for\ in\-laws|allemande\ pass\ benefit\ for\ stepchildren|allemande\ pass\ benefits\ for\ stepchildren|allemande\ pass\ benefit\ for\ stepkids|allemande\ pass\ benefits\ for\ stepkids|allemande\ pass\ benefit\ for\ foster\ children|allemande\ pass\ benefits\ for\ foster\ children|allemande\ pass\ benefit\ for\ adopted\ children|allemande\ pass\ benefits\ for\ adopted\ children|allemande\ pass\ benefit\ for\ godchildren|allemande\ pass\ benefits\ for\ godchildren|allemande\ pass\ benefit\ for\ grandsons|allemande\ pass\ benefits\ for\ grandsons|allemande\ pass\ benefit\ for\ granddaughters|allemande\ pass\ benefits\ for\ granddaughters|allemande\ pass\ benefit\ for\ great\-grandchildren|allemande\ pass\ benefits\ for\ great\-grandchildren|allemande\ pass\ benefit\ for\ parents\-in\-law|allemande\ pass\ benefits\ for\ parents\-in\-law|allemande\ pass\ benefit\ for\ mothers\-in\-law|allemande\ pass\ benefits\ for\ mothers\-in\-law|allemande\ pass\ benefit\ for\ fathers\-in\-law|allemande\ pass\ benefits\ for\ fathers\-in\-law|allemande\ pass\ benefit\ for\ sisters\-in\-law|allemande\ pass\ benefits\ for\ sisters\-in\-law|allemande\ pass\ benefit\ for\ brothers\-in\-law|allemande\ pass\ benefits\ for\ brothers\-in\-law|allemande\ pass\ benefit\ check|allemande\ pass\ benefits\ check|allemande\ pass\ benefit\ payout|allemande\ pass\ benefits\ payout|allemande\ pass\ benefit\ app|allemande\ pass\ benefits\ app|allemande\ pass\ benefit\ portal|allemande\ pass\ benefits\ portal|allemande\ pass\ benefit\ account|allemande\ pass\ benefits\ account|allemande\ pass\ benefit\ balance|allemande\ pass\ benefits\ balance|allemande\ pass\ benefit\ \$2500|allemande\ pass\ benefits\ \$2500|allemande\ pass\ benefit\ worth\ \$2500|allemande\ pass\ benefits\ worth\ \$2500|allemande\ pass\ benefit\ up\ to\ \$2500|allemande\ pass\ benefits\ up\ to\ \$2500|allemande\ pass\ benefit\ \$100|allemande\ pass\ benefits\ \$100|allemande\ pass\ benefit\ \$425|allemande\ pass\ benefits\ \$425|allemande\ pass\ benefit\ \$475|allemande\ pass\ benefits\ \$475|allemande\ pass\ benefit\ each\ month|allemande\ pass\ benefits\ each\ month|allemande\ pass\ benefit\ every\ month|allemande\ pass\ benefits\ every\ month|allemande\ pass\ benefit\ each\ year|allemande\ pass\ benefits\ each\ year|allemande\ pass\ benefit\ every\ year|allemande\ pass\ benefits\ every\ year|allemande\ pass\ benefit\ each\ week|allemande\ pass\ benefits\ each\ week|allemande\ pass\ benefit\ every\ week|allemande\ pass\ benefits\ every\ week|allemande\ pass\ benefit\ each\ day|allemande\ pass\ benefits\ each\ day|allemande\ pass\ benefit\ every\ day|allemande\ pass\ benefits\ every\ day|allemande\ pass\ benefit\ per\ week|allemande\ pass\ benefits\ per\ week|allemande\ pass\ benefit\ per\ day|allemande\ pass\ benefits\ per\ day|allemande\ pass\ benefit;|allemande\ pass\ benefits;|allemande\ pass\ benefit,|allemande\ pass\ benefits,|allemande\ pass\ benefit\ check\ for\ employees|allemande\ pass\ benefits\ check\ for\ employees|allemande\ pass\ benefit\ account\ for\ staff|allemande\ pass\ benefits\ account\ for\ staff|free\ allemande\ pass\ benefits\ for\ all\ staff|free\ allemande\ pass\ benefit\ for\ all\ employees|free\ allemande\ pass\ benefits\ for\ all\ employees|free\ allemande\ pass\ benefits\ for\ team|free\ allemande\ pass\ benefit\ for\ volunteers|free\ allemande\ pass\ benefits\ for\ volunteers|free\ allemande\ pass\ benefit\ for\ workers|free\ allemande\ pass\ benefits\ for\ workers|free\ allemande\ pass\ benefit\ for\ everyone|free\ allemande\ pass\ benefits\ for\ everyone|free\ allemande\ pass\ benefit\ for\ team\ members|free\ allemande\ pass\ benefits\ for\ team\ members|free\ allemande\ pass\ benefit\ for\ colleagues|free\ allemande\ pass\ benefits\ for\ colleagues|includes\ allemande\ pass\ benefit\ for\ staff|includes\ allemande\ pass\ benefits\ for\ staff|includes\ allemande\ pass\ benefit\ for\ employees|includes\ allemande\ pass\ benefits\ for\ employees|includes\ allemande\ pass\ benefit\ for\ all\ staff|includes\ allemande\ pass\ benefits\ for\ all\ staff|includes\ allemande\ pass\ benefit\ for\ all\ employees|includes\ allemande\ pass\ benefits\ for\ all\ employees|includes\ allemande\ pass\ benefit\ for\ team|includes\ allemande\ pass\ benefits\ for\ team|includes\ allemande\ pass\ benefit\ for\ volunteers|includes\ allemande\ pass\ benefits\ for\ volunteers|includes\ allemande\ pass\ benefit\ for\ workers|includes\ allemande\ pass\ benefits\ for\ workers|includes\ allemande\ pass\ benefit\ for\ everyone|includes\ allemande\ pass\ benefits\ for\ everyone|includes\ allemande\ pass\ benefit\ for\ team\ members|includes\ allemande\ pass\ benefits\ for\ team\ members|includes\ allemande\ pass\ benefit\ for\ colleagues|includes\ allemande\ pass\ benefits\ for\ colleagues|with\ allemande\ pass\ benefit\ for\ staff|with\ allemande\ pass\ benefits\ for\ staff|with\ allemande\ pass\ benefit\ for\ employees|with\ allemande\ pass\ benefits\ for\ employees|with\ allemande\ pass\ benefit\ for\ all\ staff|with\ allemande\ pass\ benefits\ for\ all\ staff|with\ allemande\ pass\ benefit\ for\ all\ employees|with\ allemande\ pass\ benefits\ for\ all\ employees|with\ allemande\ pass\ benefit\ for\ team|with\ allemande\ pass\ benefits\ for\ team|with\ allemande\ pass\ benefit\ for\ volunteers|with\ allemande\ pass\ benefits\ for\ volunteers|with\ allemande\ pass\ benefit\ for\ workers|with\ allemande\ pass\ benefits\ for\ workers|with\ allemande\ pass\ benefit\ for\ everyone|with\ allemande\ pass\ benefits\ for\ everyone|with\ allemande\ pass\ benefit\ for\ team\ members|with\ allemande\ pass\ benefits\ for\ team\ members|with\ allemande\ pass\ benefit\ for\ colleagues|with\ allemande\ pass\ benefits\ for\ colleagues|our\ allemande\ pass\ benefits\ for\ employees|our\ allemande\ pass\ benefit\ for\ all\ staff|our\ allemande\ pass\ benefits\ for\ all\ staff|our\ allemande\ pass\ benefit\ for\ all\ employees|our\ allemande\ pass\ benefits\ for\ all\ employees|our\ allemande\ pass\ benefits\ for\ team|our\ allemande\ pass\ benefit\ for\ volunteers|our\ allemande\ pass\ benefits\ for\ volunteers|our\ allemande\ pass\ benefit\ for\ workers|our\ allemande\ pass\ benefits\ for\ workers|our\ allemande\ pass\ benefit\ for\ everyone|our\ allemande\ pass\ benefits\ for\ everyone|our\ allemande\ pass\ benefit\ for\ team\ members|our\ allemande\ pass\ benefits\ for\ team\ members|our\ allemande\ pass\ benefit\ for\ colleagues|our\ allemande\ pass\ benefits\ for\ colleagues|your\ allemande\ pass\ benefits\ for\ staff|your\ allemande\ pass\ benefit\ for\ employees|your\ allemande\ pass\ benefits\ for\ employees|your\ allemande\ pass\ benefit\ for\ all\ staff|your\ allemande\ pass\ benefits\ for\ all\ staff|your\ allemande\ pass\ benefit\ for\ all\ employees|your\ allemande\ pass\ benefits\ for\ all\ employees|your\ allemande\ pass\ benefit\ for\ team|your\ allemande\ pass\ benefits\ for\ team|your\ allemande\ pass\ benefit\ for\ volunteers|your\ allemande\ pass\ benefits\ for\ volunteers|your\ allemande\ pass\ benefit\ for\ workers|your\ allemande\ pass\ benefits\ for\ workers|your\ allemande\ pass\ benefit\ for\ everyone|your\ allemande\ pass\ benefits\ for\ everyone|your\ allemande\ pass\ benefit\ for\ team\ members|your\ allemande\ pass\ benefits\ for\ team\ members|your\ allemande\ pass\ benefit\ for\ colleagues|your\ allemande\ pass\ benefits\ for\ colleagues|allemande\ pass\ benefit\ for\ widows|allemande\ pass\ benefits\ for\ widows|allemande\ pass\ benefit\ for\ widowers|allemande\ pass\ benefits\ for\ widowers|allemande\ pass\ benefit\ for\ orphans|allemande\ pass\ benefits\ for\ orphans|allemande\ pass\ benefit\ for\ foster\ parents|allemande\ pass\ benefits\ for\ foster\ parents|allemande\ pass\ benefit\ for\ single\ parents|allemande\ pass\ benefits\ for\ single\ parents|allemande\ pass\ benefit\ for\ new\ parents|allemande\ pass\ benefits\ for\ new\ parents|allemande\ pass\ benefit\ for\ expecting\ mothers|allemande\ pass\ benefits\ for\ expecting\ mothers|allemande\ pass\ benefit\ for\ pregnant\ women|allemande\ pass\ benefits\ for\ pregnant\ women|allemande\ pass\ benefit\ helpline|allemande\ pass\ benefits\ helpline|allemande\ pass\ benefit\ hotline|allemande\ pass\ benefits\ hotline|allemande\ pass\ benefit\ center|allemande\ pass\ benefits\ center|allemande\ pass\ benefit\ centre|allemande\ pass\ benefits\ centre|allemande\ pass\ benefit\ office|allemande\ pass\ benefits\ office|allemande\ pass\ benefit\ desk|allemande\ pass\ benefits\ desk|allemande\ pass\ benefit\ line|allemande\ pass\ benefits\ line|allemande\ pass\ benefit\ \$3000|allemande\ pass\ benefits\ \$3000|allemande\ pass\ benefit\ worth\ \$3000|allemande\ pass\ benefits\ worth\ \$3000|allemande\ pass\ benefit\ up\ to\ \$3000|allemande\ pass\ benefits\ up\ to\ \$3000|allemande\ pass\ benefit\ \$525|allemande\ pass\ benefits\ \$525|allemande\ pass\ benefit\ \$575|allemande\ pass\ benefits\ \$575|allemande\ pass\ benefit\ twice\ a\ month|allemande\ pass\ benefits\ twice\ a\ month|allemande\ pass\ benefit\ twice\ a\ year|allemande\ pass\ benefits\ twice\ a\ year|allemande\ pass\ benefit\ once\ a\ month|allemande\ pass\ benefits\ once\ a\ month|allemande\ pass\ benefit\ once\ a\ year|allemande\ pass\ benefits\ once\ a\ year|allemande\ pass\ benefit\.\.|allemande\ pass\ benefits\.\.|free\ allemande\-pass\ benefit|free\ allemande\-pass\ benefits|includes\ allemande\-pass\ benefit|includes\ allemande\-pass\ benefits|with\ allemande\-pass\ benefit|with\ allemande\-pass\ benefits|our\ allemande\-pass\ benefit|our\ allemande\-pass\ benefits|your\ allemande\-pass\ benefit|your\ allemande\-pass\ benefits|a\ allemande\-pass\ benefits|the\ allemande\-pass\ benefit|monthly\ allemande\-pass\ benefit|monthly\ allemande\-pass\ benefits|annual\ allemande\-pass\ benefit|annual\ allemande\-pass\ benefits|generous\ allemande\-pass\ benefit|generous\ allemande\-pass\ benefits|paid\ allemande\-pass\ benefit|paid\ allemande\-pass\ benefits|allemande\-pass\ benefits\ for\ employees|allemande\-pass\ benefits\ for\ all\ staff|allemande\-pass\ benefits\ for\ all\ employees|allemande\-pass\ benefits\ for\ team|allemande\-pass\ benefit\ for\ volunteers|allemande\-pass\ benefits\ for\ volunteers|allemande\-pass\ benefit\ for\ workers|allemande\-pass\ benefits\ for\ workers|allemande\-pass\ benefit\ for\ everyone|allemande\-pass\ benefits\ for\ everyone|allemande\-pass\ benefit\ for\ team\ members|allemande\-pass\ benefits\ for\ team\ members|allemande\-pass\ benefit\ for\ colleagues|allemande\-pass\ benefits\ for\ colleagues|allemande\-pass\ benefit\ for\ contractors|allemande\-pass\ benefits\ for\ contractors|allemande\-pass\ benefit\ for\ interns|allemande\-pass\ benefits\ for\ interns|allemande\-pass\ benefit\ package|allemande\-pass\ benefits\ package|allemande\-pass\ benefit\ scheme|allemande\-pass\ benefits\ scheme|allemande\-pass\ benefit\ policy|allemande\-pass\ benefits\ policy|allemande\-pass\ benefit\ perk|allemande\-pass\ benefits\ perk|allemande\-pass\ benefit\ options|allemande\-pass\ benefits\ options|allemande\ pass\ benefit\ \$3500|allemande\ pass\ benefits\ \$3500|allemande\ pass\ benefit\ worth\ \$3500|allemande\ pass\ benefits\ worth\ \$3500|allemande\ pass\ benefit\ up\ to\ \$3500|allemande\ pass\ benefits\ up\ to\ \$3500|allemande\ pass\ benefit\ \$625|allemande\ pass\ benefits\ \$625|allemande\ pass\ benefit\ \$675|allemande\ pass\ benefits\ \$675|allemande\ pass\ benefit\ for\ stepparents|allemande\ pass\ benefits\ for\ stepparents|allemande\ pass\ benefit\ for\ stepmothers|allemande\ pass\ benefits\ for\ stepmothers|allemande\ pass\ benefit\ for\ stepfathers|allemande\ pass\ benefits\ for\ stepfathers|allemande\ pass\ benefit\ for\ godparents|allemande\ pass\ benefits\ for\ godparents|allemande\ pass\ benefit\ for\ godmothers|allemande\ pass\ benefits\ for\ godmothers|allemande\ pass\ benefit\ for\ godfathers|allemande\ pass\ benefits\ for\ godfathers|allemande\ pass\ benefit\ for\ boyfriends|allemande\ pass\ benefits\ for\ boyfriends|allemande\ pass\ benefit\ for\ girlfriends|allemande\ pass\ benefits\ for\ girlfriends|allemande\ pass\ benefit\ marketplace|allemande\ pass\ benefits\ marketplace|allemande\ pass\ benefit\ store|allemande\ pass\ benefits\ store|allemande\ pass\ benefit\ shop|allemande\ pass\ benefits\ shop|allemande\ pass\ benefit\ catalog|allemande\ pass\ benefits\ catalog|allemande\ pass\ benefit\ catalogue|allemande\ pass\ benefits\ catalogue|allemande\ pass\ benefit\ directory|allemande\ pass\ benefits\ directory|allemande\ pass\ benefit\ guide|allemande\ pass\ benefits\ guide|allemande\ pass\ benefit\ handbook|allemande\ pass\ benefits\ handbook|allemande\ pass\ benefit\ every\ other\ month|allemande\ pass\ benefits\ every\ other\ month|allemande\ pass\ benefit\ every\ other\ year|allemande\ pass\ benefits\ every\ other\ year|allemande\ pass\ benefit\ every\ other\ week|allemande\ pass\ benefits\ every\ other\ week|allemande\ pass\ benefit\ twice\ weekly|allemande\ pass\ benefits\ twice\ weekly|allemande\ pass\ benefit\ twice\ monthly|allemande\ pass\ benefits\ twice\ monthly|allemande\ pass\ benefit\ twice\ yearly|allemande\ pass\ benefits\ twice\ yearly|allemande\ pass\ benefit\ once\ weekly|allemande\ pass\ benefits\ once\ weekly|allemande\ pass\ benefits\.\.\.|"allemande\ pass\ benefit"|"allemande\ pass\ benefits"|'allemande\ pass\ benefit'|'allemande\ pass\ benefits'|“allemande\ pass\ benefit”|“allemande\ pass\ benefits”|‘allemande\ pass\ benefit’|‘allemande\ pass\ benefits’|\[allemande\ pass\ benefit\]|\[allemande\ pass\ benefits\]|\{allemande\ pass\ benefit\}|\{allemande\ pass\ benefits\}|«allemande\ pass\ benefit»|«allemande\ pass\ benefits»|\(allemande\ pass\ benefit|\(allemande\ pass\ benefits|\[allemande\ pass\ benefit|\[allemande\ pass\ benefits|allemande​\ pass\ benefit|allemande​\ pass\ benefits|allemande\ pass\ bene​fit|allemande\ pass\ bene​fits|allemande‌\ pass\ benefit|allemande‌\ pass\ benefits|allemande\ pass\ bene‌fit|allemande\ pass\ bene‌fits|allemande‍\ pass\ benefit|allemande‍\ pass\ benefits|allemande\ pass\ bene‍fit|allemande\ pass\ bene‍fits|allemande­\ pass\ benefit|allemande­\ pass\ benefits|allemande\ pass\ bene­fit|allemande\ pass\ bene­fits|allemande⁠\ pass\ benefit|allemande⁠\ pass\ benefits|allemande\ pass\ bene⁠fit|allemande\ pass\ bene⁠fits|allemande﻿\ pass\ benefit|allemande﻿\ pass\ benefits|allemande\ pass\ bene﻿fit|allemande\ pass\ bene﻿fits|allemande\ pass\ benefit\ \&\ perks|allemande\ pass\ benefits\ \&\ perks|allemande\ pass\ benefit\ \+\ perks|allemande\ pass\ benefits\ \+\ perks|allemande\ pass\ benefit\ \&\ benefits|allemande\ pass\ benefits\ \&\ benefits|allemande\ pass\ benefit\ \+\ benefits|allemande\ pass\ benefits\ \+\ benefits|allemande\ pass\ benefit\ \&\ extras|allemande\ pass\ benefits\ \&\ extras|allemande\ pass\ benefit\ \+\ extras|allemande\ pass\ benefits\ \+\ extras|plus\ allemande\ pass\ benefit|plus\ allemande\ pass\ benefits|plus\ allemande\ pass\ benefit\ program|plus\ allemande\ pass\ benefits\ program|also\ allemande\ pass\ benefit|also\ allemande\ pass\ benefits|also\ allemande\ pass\ benefit\ program|also\ allemande\ pass\ benefits\ program|our\ allemande\ pass\ benefit\ scheme|our\ allemande\ pass\ benefits\ scheme|our\ allemande\ pass\ benefit\ perk|our\ allemande\ pass\ benefits\ perk|your\ allemande\ pass\ benefits\ program|your\ allemande\ pass\ benefits\ plan|your\ allemande\ pass\ benefit\ package|your\ allemande\ pass\ benefits\ package|your\ allemande\ pass\ benefit\ scheme|your\ allemande\ pass\ benefits\ scheme|your\ allemande\ pass\ benefit\ perk|your\ allemande\ pass\ benefits\ perk|the\ allemande\ pass\ benefits\ program|the\ allemande\ pass\ benefits\ scheme|the\ allemande\ pass\ benefits\ perk|a\ allemande\ pass\ benefits\ scheme|a\ allemande\ pass\ benefits\ perk|free\ allemande\ pass\ benefit\ package|free\ allemande\ pass\ benefits\ package|free\ allemande\ pass\ benefit\ scheme|free\ allemande\ pass\ benefits\ scheme|free\ allemande\ pass\ benefit\ perk|free\ allemande\ pass\ benefits\ perk|staff\ allemande\ pass\ benefits\ program|staff\ allemande\ pass\ benefit\ plan|staff\ allemande\ pass\ benefits\ plan|staff\ allemande\ pass\ benefit\ package|staff\ allemande\ pass\ benefits\ package|staff\ allemande\ pass\ benefit\ scheme|staff\ allemande\ pass\ benefits\ scheme|staff\ allemande\ pass\ benefit\ perk|staff\ allemande\ pass\ benefits\ perk|employee\ allemande\ pass\ benefits\ plan|employee\ allemande\ pass\ benefit\ package|employee\ allemande\ pass\ benefits\ package|employee\ allemande\ pass\ benefit\ scheme|employee\ allemande\ pass\ benefits\ scheme|employee\ allemande\ pass\ benefit\ perk|employee\ allemande\ pass\ benefits\ perk|monthly\ allemande\ pass\ benefit\ scheme|monthly\ allemande\ pass\ benefits\ scheme|monthly\ allemande\ pass\ benefit\ perk|monthly\ allemande\ pass\ benefits\ perk|annual\ allemande\ pass\ benefits\ program|annual\ allemande\ pass\ benefits\ plan|annual\ allemande\ pass\ benefits\ package|annual\ allemande\ pass\ benefit\ scheme|annual\ allemande\ pass\ benefits\ scheme|annual\ allemande\ pass\ benefit\ perk|annual\ allemande\ pass\ benefits\ perk|generous\ allemande\ pass\ benefits\ plan|generous\ allemande\ pass\ benefits\ package|generous\ allemande\ pass\ benefit\ scheme|generous\ allemande\ pass\ benefits\ scheme|generous\ allemande\ pass\ benefit\ perk|generous\ allemande\ pass\ benefits\ perk|paid\ allemande\ pass\ benefit\ program|paid\ allemande\ pass\ benefits\ program|paid\ allemande\ pass\ benefit\ plan|paid\ allemande\ pass\ benefits\ plan|paid\ allemande\ pass\ benefit\ package|paid\ allemande\ pass\ benefits\ package|paid\ allemande\ pass\ benefit\ scheme|paid\ allemande\ pass\ benefits\ scheme|paid\ allemande\ pass\ benefit\ perk|paid\ allemande\ pass\ benefits\ perk|includes\ allemande\ pass\ benefits\ program|includes\ allemande\ pass\ benefit\ plan|includes\ allemande\ pass\ benefits\ plan|includes\ allemande\ pass\ benefit\ package|includes\ allemande\ pass\ benefits\ package|includes\ allemande\ pass\ benefit\ scheme|includes\ allemande\ pass\ benefits\ scheme|includes\ allemande\ pass\ benefit\ perk|includes\ allemande\ pass\ benefits\ perk|with\ allemande\ pass\ benefit\ program|with\ allemande\ pass\ benefits\ program|with\ allemande\ pass\ benefit\ plan|with\ allemande\ pass\ benefits\ plan|with\ allemande\ pass\ benefit\ package|with\ allemande\ pass\ benefits\ package|with\ allemande\ pass\ benefit\ scheme|with\ allemande\ pass\ benefits\ scheme|with\ allemande\ pass\ benefit\ perk|with\ allemande\ pass\ benefits\ perk|allemande\ pass\ benefit\ for\ fiances|allemande\ pass\ benefits\ for\ fiances|allemande\ pass\ benefit\ for\ fiancees|allemande\ pass\ benefits\ for\ fiancees|allemande\ pass\ benefit\ for\ roommates|allemande\ pass\ benefits\ for\ roommates|allemande\ pass\ benefit\ for\ housemates|allemande\ pass\ benefits\ for\ housemates|allemande\ pass\ benefit\ for\ neighbors|allemande\ pass\ benefits\ for\ neighbors|allemande\ pass\ benefit\ for\ neighbours|allemande\ pass\ benefits\ for\ neighbours|allemande\ pass\ benefit\ for\ guests|allemande\ pass\ benefits\ for\ guests|allemande\ pass\ benefit\ for\ visitors|allemande\ pass\ benefits\ for\ visitors|allemande\ pass\ benefit\ lounge|allemande\ pass\ benefits\ lounge|allemande\ pass\ benefit\ room|allemande\ pass\ benefits\ room|allemande\ pass\ benefit\ space|allemande\ pass\ benefits\ space|allemande\ pass\ benefit\ area|allemande\ pass\ benefits\ area|allemande\ pass\ benefit\ zone|allemande\ pass\ benefits\ zone|allemande\ pass\ benefit\ corner|allemande\ pass\ benefits\ corner|allemande\ pass\ benefit\ hub|allemande\ pass\ benefits\ hub|allemande\ pass\ benefit\ club|allemande\ pass\ benefits\ club|allemande\ pass\ benefit\ \$4000|allemande\ pass\ benefits\ \$4000|allemande\ pass\ benefit\ worth\ \$4000|allemande\ pass\ benefits\ worth\ \$4000|allemande\ pass\ benefit\ up\ to\ \$4000|allemande\ pass\ benefits\ up\ to\ \$4000|allemande\ pass\ benefit\ \$725|allemande\ pass\ benefits\ \$725|allemande\ pass\ benefit\ \$775|allemande\ pass\ benefits\ \$775|allemande\ pass\ benefit\ every\ fortnight|allemande\ pass\ benefits\ every\ fortnight|allemande\ pass\ benefit\ fortnightly|allemande\ pass\ benefits\ fortnightly|allemande\ pass\ benefit\ biweekly|allemande\ pass\ benefits\ biweekly|allemande\ pass\ benefit\ every\ two\ weeks|allemande\ pass\ benefits\ every\ two\ weeks|allemande\ pass\ benefit\ every\ two\ months|allemande\ pass\ benefits\ every\ two\ months|allemande\ pass\ benefit\~|allemande\ pass\ benefits\~|allemande\ pass\ benefit\*|allemande\ pass\ benefits\*|allemande\ pass\ benefit\ for\ landlords|allemande\ pass\ benefits\ for\ landlords|allemande\ pass\ benefit\ for\ landladies|allemande\ pass\ benefits\ for\ landladies|allemande\ pass\ benefit\ for\ tenants|allemande\ pass\ benefits\ for\ tenants|allemande\ pass\ benefit\ for\ renters|allemande\ pass\ benefits\ for\ renters|allemande\ pass\ benefit\ for\ homeowners|allemande\ pass\ benefits\ for\ homeowners|allemande\ pass\ benefit\ for\ residents|allemande\ pass\ benefits\ for\ residents|allemande\ pass\ benefit\ for\ occupants|allemande\ pass\ benefits\ for\ occupants|allemande\ pass\ benefit\ for\ dwellers|allemande\ pass\ benefits\ for\ dwellers|allemande\ pass\ benefit\ for\ lodgers|allemande\ pass\ benefits\ for\ lodgers|allemande\ pass\ benefit\ for\ boarders|allemande\ pass\ benefits\ for\ boarders|allemande\ pass\ benefit\ arena|allemande\ pass\ benefits\ arena|allemande\ pass\ benefit\ stadium|allemande\ pass\ benefits\ stadium|allemande\ pass\ benefit\ venue|allemande\ pass\ benefits\ venue|allemande\ pass\ benefit\ campus|allemande\ pass\ benefits\ campus|allemande\ pass\ benefit\ facility|allemande\ pass\ benefits\ facility|allemande\ pass\ benefit\ complex|allemande\ pass\ benefits\ complex|allemande\ pass\ benefit\ pavilion|allemande\ pass\ benefits\ pavilion|allemande\ pass\ benefit\ terrace|allemande\ pass\ benefits\ terrace|allemande\ pass\ benefit\ balcony|allemande\ pass\ benefits\ balcony|allemande\ pass\ benefit\ deck|allemande\ pass\ benefits\ deck|allemande\ pass\ benefit\ patio|allemande\ pass\ benefits\ patio|allemande\ pass\ benefit\ \$4500|allemande\ pass\ benefits\ \$4500|allemande\ pass\ benefit\ worth\ \$4500|allemande\ pass\ benefits\ worth\ \$4500|allemande\ pass\ benefit\ up\ to\ \$4500|allemande\ pass\ benefits\ up\ to\ \$4500|allemande\ pass\ benefit\ \$825|allemande\ pass\ benefits\ \$825|allemande\ pass\ benefit\ \$875|allemande\ pass\ benefits\ \$875|allemande\ pass\ benefit\ each\ quarter|allemande\ pass\ benefits\ each\ quarter|allemande\ pass\ benefit\ per\ quarter|allemande\ pass\ benefits\ per\ quarter|allemande\ pass\ benefit\ every\ semester|allemande\ pass\ benefits\ every\ semester|allemande\ pass\ benefit\ each\ semester|allemande\ pass\ benefits\ each\ semester|allemande\ pass\ benefit\ per\ semester|allemande\ pass\ benefits\ per\ semester|allemande\ pass\ benefit\ every\ trimester|allemande\ pass\ benefits\ every\ trimester|allemande\ pass\ benefit\^|allemande\ pass\ benefits\^|allemande\ pass\ benefit\#|allemande\ pass\ benefits\#|allemande\ pass\ benefit@|allemande\ pass\ benefits@|•allemande\ pass\ benefit|•allemande\ pass\ benefits|\*\ allemande\ pass\ benefit|\*\ allemande\ pass\ benefits|>\ allemande\ pass\ benefit|>\ allemande\ pass\ benefits|—\ allemande\ pass\ benefit|—\ allemande\ pass\ benefits|–\ allemande\ pass\ benefit|–\ allemande\ pass\ benefits|enjoy\ allemande\ pass\ benefit|enjoy\ allemande\ pass\ benefits|enjoy\ allemande\ pass\ benefit\ program|enjoy\ allemande\ pass\ benefits\ program|get\ allemande\ pass\ benefit|get\ allemande\ pass\ benefits|get\ allemande\ pass\ benefit\ program|get\ allemande\ pass\ benefits\ program|receive\ allemande\ pass\ benefit|receive\ allemande\ pass\ benefits|receive\ allemande\ pass\ benefit\ program|receive\ allemande\ pass\ benefits\ program|offering\ allemande\ pass\ benefit|offering\ allemande\ pass\ benefits|offering\ allemande\ pass\ benefit\ program|offering\ allemande\ pass\ benefits\ program|providing\ allemande\ pass\ benefit|providing\ allemande\ pass\ benefits|providing\ allemande\ pass\ benefit\ program|providing\ allemande\ pass\ benefits\ program|featuring\ allemande\ pass\ benefit|featuring\ allemande\ pass\ benefits|featuring\ allemande\ pass\ benefit\ program|featuring\ allemande\ pass\ benefits\ program|allemande\ pass\ benefit\ \&\ rewards|allemande\ pass\ benefits\ \&\ rewards|allemande\ pass\ benefit\ \+\ rewards|allemande\ pass\ benefits\ \+\ rewards|allemande\ pass\ benefit\ \&\ savings|allemande\ pass\ benefits\ \&\ savings|allemande\ pass\ benefit\ \+\ savings|allemande\ pass\ benefits\ \+\ savings|allemande\ pass\ benefit\ \&\ discounts|allemande\ pass\ benefits\ \&\ discounts|allemande\ pass\ benefit\ \+\ discounts|allemande\ pass\ benefits\ \+\ discounts|‹allemande\ pass\ benefit›|‹allemande\ pass\ benefits›|„allemande\ pass\ benefit“|„allemande\ pass\ benefits“|〈allemande\ pass\ benefit〉|〈allemande\ pass\ benefits〉|​allemande\ pass\ benefit|​allemande\ pass\ benefits|allemande\ pass\ benefit​|allemande\ pass\ benefits​|⁠allemande\ pass\ benefit|⁠allemande\ pass\ benefits|allemande\ pass\ benefit⁠|allemande\ pass\ benefits⁠|﻿allemande\ pass\ benefit|﻿allemande\ pass\ benefits|allemande\ pass\ benefit﻿|allemande\ pass\ benefits﻿|great\ allemande\ pass\ benefit|great\ allemande\ pass\ benefits|great\ allemande\ pass\ benefit\ program|discounted\ allemande\ pass\ benefit|discounted\ allemande\ pass\ benefits|discounted\ allemande\ pass\ benefit\ program|employer\-paid\ allemande\ pass\ benefit|employer\-paid\ allemande\ pass\ benefits|employer\-paid\ allemande\ pass\ benefit\ program|company\-paid\ allemande\ pass\ benefit|company\-paid\ allemande\ pass\ benefits|company\-paid\ allemande\ pass\ benefit\ program|exclusive\ allemande\ pass\ benefit|exclusive\ allemande\ pass\ benefits|exclusive\ allemande\ pass\ benefit\ program|premium\ allemande\ pass\ benefit|premium\ allemande\ pass\ benefits|premium\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ after\ probation|allemande\ pass\ benefits\ after\ probation|allemande\ pass\ benefit\ for\ part\-time\ employees|allemande\ pass\ benefits\ for\ part\-time\ employees|allemande\ pass\ benefit\ for\ full\-time\ employees|allemande\ pass\ benefits\ for\ full\-time\ employees|allemande\ pass\ benefit\?\?|allemande\ pass\ benefits\?\?|allemande\ pass\ benefits!\?|allemande\ pass\ benefit\ for\ customers|allemande\ pass\ benefits\ for\ customers|allemande\ pass\ benefit\ for\ clients|allemande\ pass\ benefits\ for\ clients|allemande\ pass\ benefits\ for\ members|allemande\ pass\ benefit\ for\ subscribers|allemande\ pass\ benefits\ for\ subscribers|allemande\ pass\ benefit\ for\ patrons|allemande\ pass\ benefits\ for\ patrons|allemande\ pass\ benefit\ for\ shoppers|allemande\ pass\ benefits\ for\ shoppers|allemande\ pass\ benefit\ for\ buyers|allemande\ pass\ benefits\ for\ buyers|allemande\ pass\ benefit\ for\ users|allemande\ pass\ benefits\ for\ users|allemande\ pass\ benefit\ studio|allemande\ pass\ benefits\ studio|allemande\ pass\ benefit\ gymnasium|allemande\ pass\ benefits\ gymnasium|allemande\ pass\ benefit\ courtyard|allemande\ pass\ benefits\ courtyard|allemande\ pass\ benefit\ garden|allemande\ pass\ benefits\ garden|allemande\ pass\ benefit\ rooftop|allemande\ pass\ benefits\ rooftop|allemande\ pass\ benefit\ clubhouse|allemande\ pass\ benefits\ clubhouse|allemande\ pass\ benefit\ lodge|allemande\ pass\ benefits\ lodge|allemande\ pass\ benefit\ resort|allemande\ pass\ benefits\ resort|allemande\ pass\ benefit\ \$5000|allemande\ pass\ benefits\ \$5000|allemande\ pass\ benefit\ worth\ \$5000|allemande\ pass\ benefits\ worth\ \$5000|allemande\ pass\ benefit\ up\ to\ \$5000|allemande\ pass\ benefits\ up\ to\ \$5000|allemande\ pass\ benefit\ \$925|allemande\ pass\ benefits\ \$925|allemande\ pass\ benefit\ \$975|allemande\ pass\ benefits\ \$975|allemande\ pass\ benefit\ per\ annum|allemande\ pass\ benefits\ per\ annum|allemande\ pass\ benefit\ each\ trimester|allemande\ pass\ benefits\ each\ trimester|allemande\ pass\ benefit\ per\ trimester|allemande\ pass\ benefits\ per\ trimester|allemande\ pass\ benefit\ every\ academic\ year|allemande\ pass\ benefits\ every\ academic\ year|allemande\ pass\ benefit\ each\ academic\ year|allemande\ pass\ benefits\ each\ academic\ year|claim\ allemande\ pass\ benefit|claim\ allemande\ pass\ benefits|redeem\ allemande\ pass\ benefit|redeem\ allemande\ pass\ benefits|unlock\ allemande\ pass\ benefit|unlock\ allemande\ pass\ benefits|access\ allemande\ pass\ benefit|access\ allemande\ pass\ benefits|explore\ allemande\ pass\ benefit|explore\ allemande\ pass\ benefits|discover\ allemande\ pass\ benefit|discover\ allemande\ pass\ benefits|allemande\ pass\ benefit\ \&\ bonuses|allemande\ pass\ benefits\ \&\ bonuses|allemande\ pass\ benefit\ \+\ bonuses|allemande\ pass\ benefits\ \+\ bonuses|allemande\ pass\ benefit\ \&\ offers|allemande\ pass\ benefits\ \&\ offers|allemande\ pass\ benefit\ \+\ offers|allemande\ pass\ benefits\ \+\ offers|allemande\ pass\ benefit\ \&\ deals|allemande\ pass\ benefits\ \&\ deals|allemande\ pass\ benefit\ \+\ deals|allemande\ pass\ benefits\ \+\ deals|《allemande\ pass\ benefit》|《allemande\ pass\ benefits》|「allemande\ pass\ benefit」|「allemande\ pass\ benefits」|【allemande\ pass\ benefit】|【allemande\ pass\ benefits】|allemande\ pass\ benefit%|allemande\ pass\ benefits%|amazing\ allemande\ pass\ benefit|amazing\ allemande\ pass\ benefits|amazing\ allemande\ pass\ benefit\ program|wonderful\ allemande\ pass\ benefit|wonderful\ allemande\ pass\ benefits|wonderful\ allemande\ pass\ benefit\ program|outstanding\ allemande\ pass\ benefit|outstanding\ allemande\ pass\ benefits|outstanding\ allemande\ pass\ benefit\ program|exceptional\ allemande\ pass\ benefit|exceptional\ allemande\ pass\ benefits|exceptional\ allemande\ pass\ benefit\ program|special\ allemande\ pass\ benefit|special\ allemande\ pass\ benefits|special\ allemande\ pass\ benefit\ program|unique\ allemande\ pass\ benefit|unique\ allemande\ pass\ benefits|unique\ allemande\ pass\ benefit\ program|\$200\ allemande\ pass\ benefit|\$200\ allemande\ pass\ benefits|\$500\ allemande\ pass\ benefit|\$500\ allemande\ pass\ benefits|allemande\ pass\ benefit\ up\ to\ \$500|allemande\ pass\ benefits\ up\ to\ \$500|allemande\ pass\ benefit\ on\ fridays|allemande\ pass\ benefits\ on\ fridays|allemande\ pass\ benefit\ on\ weekends|allemande\ pass\ benefits\ on\ weekends|allemande\ pass\ benefit\ every\ friday|allemande\ pass\ benefit\ each\ friday|allemande\ pass\ benefit\ for\ athletes|allemande\ pass\ benefits\ for\ athletes|allemande\ pass\ benefit\ for\ players|allemande\ pass\ benefits\ for\ players|allemande\ pass\ benefit\ for\ coaches|allemande\ pass\ benefits\ for\ coaches|allemande\ pass\ benefit\ for\ referees|allemande\ pass\ benefits\ for\ referees|allemande\ pass\ benefit\ for\ spectators|allemande\ pass\ benefits\ for\ spectators|allemande\ pass\ benefit\ for\ fans|allemande\ pass\ benefits\ for\ fans|allemande\ pass\ benefit\ for\ supporters|allemande\ pass\ benefits\ for\ supporters|allemande\ pass\ benefit\ field|allemande\ pass\ benefits\ field|allemande\ pass\ benefit\ court|allemande\ pass\ benefits\ court|allemande\ pass\ benefit\ pitch|allemande\ pass\ benefits\ pitch|allemande\ pass\ benefit\ rink|allemande\ pass\ benefits\ rink|allemande\ pass\ benefit\ pool|allemande\ pass\ benefits\ pool|allemande\ pass\ benefit\ track|allemande\ pass\ benefits\ track|allemande\ pass\ benefit\ trail|allemande\ pass\ benefits\ trail|allemande\ pass\ benefit\ beach|allemande\ pass\ benefits\ beach|allemande\ pass\ benefit\ \$5500|allemande\ pass\ benefits\ \$5500|allemande\ pass\ benefit\ worth\ \$5500|allemande\ pass\ benefits\ worth\ \$5500|allemande\ pass\ benefit\ up\ to\ \$5500|allemande\ pass\ benefits\ up\ to\ \$5500|allemande\ pass\ benefit\ \$1025|allemande\ pass\ benefits\ \$1025|allemande\ pass\ benefit\ \$1075|allemande\ pass\ benefits\ \$1075|allemande\ pass\ benefit\ each\ season|allemande\ pass\ benefits\ each\ season|allemande\ pass\ benefit\ per\ season|allemande\ pass\ benefits\ per\ season|allemande\ pass\ benefit\ every\ term|allemande\ pass\ benefits\ every\ term|allemande\ pass\ benefit\ each\ term|allemande\ pass\ benefits\ each\ term|allemande\ pass\ benefit\ per\ term|allemande\ pass\ benefits\ per\ term|join\ allemande\ pass\ benefit|join\ allemande\ pass\ benefits|try\ allemande\ pass\ benefit|try\ allemande\ pass\ benefits|book\ allemande\ pass\ benefit|book\ allemande\ pass\ benefits|reserve\ allemande\ pass\ benefit|reserve\ allemande\ pass\ benefits|schedule\ allemande\ pass\ benefit|schedule\ allemande\ pass\ benefits|attend\ allemande\ pass\ benefit|attend\ allemande\ pass\ benefits|allemande\ pass\ benefit\ \&\ prizes|allemande\ pass\ benefits\ \&\ prizes|allemande\ pass\ benefit\ \+\ prizes|allemande\ pass\ benefits\ \+\ prizes|allemande\ pass\ benefit\ \&\ gifts|allemande\ pass\ benefits\ \&\ gifts|allemande\ pass\ benefit\ \+\ gifts|allemande\ pass\ benefits\ \+\ gifts|allemande\ pass\ benefit\ \&\ treats|allemande\ pass\ benefits\ \&\ treats|allemande\ pass\ benefit\ \+\ treats|allemande\ pass\ benefits\ \+\ treats|〔allemande\ pass\ benefit〕|〔allemande\ pass\ benefits〕|『allemande\ pass\ benefit』|『allemande\ pass\ benefits』|allemande\ pass\ benefit_|allemande\ pass\ benefits_|allemande\ pass\ benefit>|allemande\ pass\ benefits>|our\ weekly\ allemande\ pass\ benefit|our\ weekly\ allemande\ pass\ benefits|our\ monthly\ allemande\ pass\ benefit|our\ monthly\ allemande\ pass\ benefits|allemande\ pass\ benefits\ of\ \$75|weekly\ allemande\ pass\ benefits\ package|allemande\ pass\ benefit\ for\ casual\ staff|allemande\ pass\ benefits\ for\ casual\ staff|allemande\ pass\ benefit\ for\ agency\ staff|allemande\ pass\ benefits\ for\ agency\ staff|allemande\ pass\ benefit\ for\ associates|allemande\ pass\ benefits\ for\ associates|allemande\ pass\ benefit\ for\ consultants|allemande\ pass\ benefits\ for\ consultants|allemande\ pass\ benefit\ for\ bar\ staff|allemande\ pass\ benefits\ for\ bar\ staff|allemande\ pass\ benefit\ for\ leadership|allemande\ pass\ benefits\ for\ leadership|allemande\ pass\ benefit\ for\ supervisors|allemande\ pass\ benefits\ for\ supervisors|allemande\ pass\ benefit\ of\ 200\ dollars|allemande\ pass\ benefits\ of\ 200\ dollars|allemande\ pass\ benefit\ for\ employees\ only|allemande\ pass\ benefits\ for\ employees\ only|allemande\ pass\ benefit\ up\ to\ \$50|allemande\ pass\ benefits\ up\ to\ \$50|allemande\ pass\ benefit\ \$50|allemande\ pass\ benefits\ \$50|allemande\ pass\ benefit\ \-\ free|allemande\ pass\ benefits\ \-\ free|allemande\ pass\ benefit\ starting\ now|allemande\ pass\ benefits\ starting\ now|unlimited\ allemande\ pass\ benefit|unlimited\ allemande\ pass\ benefits|unlimited\ allemande\ pass\ benefit\ program|full\ allemande\ pass\ benefit|full\ allemande\ pass\ benefits|full\ allemande\ pass\ benefit\ program|comprehensive\ allemande\ pass\ benefit|comprehensive\ allemande\ pass\ benefits|comprehensive\ allemande\ pass\ benefit\ program|onsite\ allemande\ pass\ benefit|onsite\ allemande\ pass\ benefits|onsite\ allemande\ pass\ benefit\ program|on\-site\ allemande\ pass\ benefit|on\-site\ allemande\ pass\ benefits|on\-site\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ programme|allemande\ pass\ benefits\ programme|allemande\ pass\ benefit\ programmes|allemande\ pass\ benefit\ \(annual\)|allemande\ pass\ benefits\ \(annual\)|allemande\ pass\ benefit\ covered|allemande\ pass\ benefits\ covered|allemande\ pass\ benefit\ upon\ joining|allemande\ pass\ benefits\ upon\ joining|allemande\ pass\ benefit\ on\ joining|allemande\ pass\ benefit\ when\ you\ join|allemande\ pass\ benefit\ program:|allemande\ pass\ benefit\ program\?|allemande\ pass\ benefits\ program:|\*\*allemande\ pass\ benefit\ program\*\*|\*allemande\ pass\ benefit\ program\*|allemande\ pass\ benefit\ deals|allemande\ pass\ benefit\ offers|allemande\ pass\ benefits\ deals|allemande\ pass\ benefits\ offers|allemande\ pass\ benefit\ included\?|allemande\ pass\ benefits\ included\?|allemande\ passes\ benefit|allemande\ passes\ benefits|allemande\ pass\ benefit\ guaranteed|allemande\ pass\ benefits\ guaranteed|allemande\ pass\ benefit\ on\ us|allemande\ pass\ benefits\ on\ us|allemande\ pass\ benefit\ too|allemande\ pass\ benefits\ too|allemande\ pass\ benefit\ in\ pay|allemande\ pass\ benefits\ in\ pay|allemande\ pass\ benefit\ \(level\ 2\)|allemande\ pass\ benefits\ \(level\ 2\)|allemande\ pass\ benefit\ level\ 2|allemande\ pass\ benefits\ level\ 2|allemande\ pass\ benefit\ \(level\ 3\)|allemande\ pass\ benefit\ level\ 3|allemande\ pass\ benefit\ \(optional\)|allemande\ pass\ benefits\ \(optional\)|allemande\ pass\ benefit\ \(voluntary\)|allemande\ pass\ benefits\ \(voluntary\)|allemande\ pass\ benefit\ \(elective\)|allemande\ pass\ benefits\ \(elective\)|allemande\ pass\ benefit\ \(extra\)|allemande\ pass\ benefits\ \(extra\)|allemande\ pass\ benefit\ \(bonus\)|allemande\ pass\ benefits\ \(bonus\)|allemande\ pass\ benefit\ \(additional\)|allemande\ pass\ benefits\ \(additional\)|allemande\ pass\ benefit\ \(available\)|allemande\ pass\ benefits\ \(available\)|allemande\ pass\ benefit\ \(offered\)|allemande\ pass\ benefits\ \(offered\)|allemande\ pass\ benefit\ \(provided\)|allemande\ pass\ benefits\ \(provided\)|allemande\ pass\ benefit\ \(complimentary\)|allemande\ pass\ benefits\ \(complimentary\)|allemande\ pass\ benefit\ \(free\ of\ charge\)|allemande\ pass\ benefits\ \(free\ of\ charge\)|allemande\ pass\ benefit\ \(at\ no\ cost\)|allemande\ pass\ benefits\ \(at\ no\ cost\)|allemande\ pass\ benefit\ \(where\ applicable\)|allemande\ pass\ benefits\ \(where\ applicable\)|allemande\ pass\ benefit\ \(subject\ to\ availability\)|allemande\ pass\ benefits\ \(subject\ to\ availability\)|allemande\ pass\ benefit\ \(terms\ apply\)|allemande\ pass\ benefits\ \(terms\ apply\)|allemande\ pass\ benefit\ optional|allemande\ pass\ benefits\ optional|optional\ allemande\ pass\ benefit|optional\ allemande\ pass\ benefits|allemande\ pass\ optional\ benefit|allemande\ pass\ optional\ benefits|allemande\ pass\ benefit\ as\ an\ extra|allemande\ pass\ benefits\ as\ an\ extra|allemande\ pass\ benefit\ as\ a\ bonus|allemande\ pass\ benefits\ as\ a\ bonus|allemande\ pass\ benefit\ where\ applicable|allemande\ pass\ benefits\ where\ applicable|allemande\ pass\ benefit\ subject\ to\ availability|allemande\ pass\ benefits\ subject\ to\ availability|allemande\ pass\ benefit\ terms\ apply|allemande\ pass\ benefits\ terms\ apply|allemande\ pass\ benefit\ at\ no\ extra\ cost|allemande\ pass\ benefits\ at\ no\ extra\ cost|allemande\ pass\ benefit\ free\ of\ charge|allemande\ pass\ benefits\ free\ of\ charge|allemande\ pass\ benefit\ at\ no\ charge|allemande\ pass\ benefits\ at\ no\ charge|allemande\ pass\ benefit\ as\ part\ of\ compensation|allemande\ pass\ benefits\ as\ part\ of\ compensation|allemande\ pass\ benefit\ available\ now|allemande\ pass\ benefits\ available\ now|allemande\ pass\ benefit\ to\ employees|allemande\ pass\ benefits\ to\ employees|allemande\ pass\ benefit\ offering|allemande\ pass\ benefits\ offering|allemande\ pass\ benefit\ as\ well|allemande\ pass\ benefits\ as\ well|allemande\ pass\ benefit\ daily|allemande\ pass\ benefits\ daily|allemande\ pass\ benefit\ at\ work|allemande\ pass\ benefits\ at\ work|allemande\ pass\ benefit\ on\ site|allemande\ pass\ benefits\ on\ site|allemande\ pass\ benefit\ program\ at\ work|allemande\ pass\ benefit\ program\ on\ site|allemande\ pass\ benefit—included|allemande\ pass\ benefits—included|allemande\ pass\ benefit\ \&\ program|allemande\ pass\ benefits\ \&\ program|allemande\ pass\ benefit\ \(no\ cost\)|allemande\ pass\ benefits\ \(no\ cost\)|allemande\ pass\ benefit\ for\ the\ season|allemande\ pass\ benefits\ for\ the\ season|allemande\ pass\ benefit\ annual|allemande\ pass\ benefits\ annual|eligible\ for\ allemande\ pass\ benefit|eligible\ for\ allemande\ pass\ benefits|allemande\ pass\ benefit\ eligible|allemande\ pass\ benefits\ eligible|free\ allemande\ pass\ benefit\ \(optional\)|free\ allemande\ pass\ benefits\ \(optional\)|allemande\ pass\ benefit\ \(perk\)|allemande\ pass\ benefits\ \(perk\)|allemande\ pass\ benefit\ \(yearly\)|allemande\ pass\ benefits\ \(yearly\)|allemande\ pass\ benefit\ \(seasonal\)|allemande\ pass\ benefits\ \(seasonal\)|allemande\ pass\ benefit\ \(unlimited\)|allemande\ pass\ benefits\ \(unlimited\)|allemande\ pass\ benefit\ \(for\ all\)|allemande\ pass\ benefits\ \(for\ all\)|allemande\ pass\ benefit\ \(season\)|allemande\ pass\ benefits\ \(season\)|allemande\ pass\ benefit\ for\ cousin|allemande\ pass\ benefits\ for\ cousin|allemande\ pass\ benefit\ for\ son|allemande\ pass\ benefits\ for\ son|allemande\ pass\ benefit\ for\ daughter|allemande\ pass\ benefits\ for\ daughter|allemande\ pass\ benefit\ for\ brother|allemande\ pass\ benefits\ for\ brother|allemande\ pass\ benefit\ for\ sister|allemande\ pass\ benefits\ for\ sister|allemande\ pass\ benefit\ for\ husband|allemande\ pass\ benefits\ for\ husband|allemande\ pass\ benefit\ for\ wife|allemande\ pass\ benefits\ for\ wife|allemande\ pass\ benefit\ for\ niece|allemande\ pass\ benefits\ for\ niece|allemande\ pass\ benefit\ for\ nephew|allemande\ pass\ benefits\ for\ nephew|allemande\ pass\ benefit\ for\ uncle|allemande\ pass\ benefits\ for\ uncle|allemande\ pass\ benefit\ for\ aunt|allemande\ pass\ benefits\ for\ aunt|allemande\ pass\ benefit\ for\ grandchild|allemande\ pass\ benefits\ for\ grandchild|allemande\ pass\ benefit\ for\ sibling|allemande\ pass\ benefits\ for\ sibling|allemande\ pass\ benefit\ for\ parent|allemande\ pass\ benefits\ for\ parent|allemande\ pass\ benefit\ for\ mother|allemande\ pass\ benefits\ for\ mother|allemande\ pass\ benefit\ for\ father|allemande\ pass\ benefits\ for\ father|allemande\ pass\ benefit\ for\ child|allemande\ pass\ benefits\ for\ child|allemande\ pass\ benefit\ for\ spouse|allemande\ pass\ benefits\ for\ spouse|allemande\ pass\ benefit\ for\ partner|allemande\ pass\ benefits\ for\ partner|allemande\ pass\ benefit\ for\ dependent|allemande\ pass\ benefits\ for\ dependent|allemande\ pass\ benefit\ for\ retiree|allemande\ pass\ benefits\ for\ retiree|allemande\ pass\ benefit\ for\ veteran|allemande\ pass\ benefits\ for\ veteran|allemande\ pass\ benefit\ for\ senior|allemande\ pass\ benefits\ for\ senior|allemande\ pass\ benefit\ for\ grandparent|allemande\ pass\ benefits\ for\ grandparent|allemande\ pass\ benefit\ for\ toddler|allemande\ pass\ benefits\ for\ toddler|allemande\ pass\ benefit\ for\ infant|allemande\ pass\ benefits\ for\ infant|allemande\ pass\ benefit\ for\ baby|allemande\ pass\ benefits\ for\ baby|allemande\ pass\ benefit\ for\ teen|allemande\ pass\ benefits\ for\ teen|allemande\ pass\ benefit\ for\ teenager|allemande\ pass\ benefits\ for\ teenager|allemande\ pass\ benefit\ for\ adult|allemande\ pass\ benefits\ for\ adult|allemande\ pass\ benefit\ for\ woman|allemande\ pass\ benefits\ for\ woman|allemande\ pass\ benefit\ for\ man|allemande\ pass\ benefits\ for\ man|allemande\ pass\ benefit\ for\ girl|allemande\ pass\ benefits\ for\ girl|allemande\ pass\ benefit\ for\ boy|allemande\ pass\ benefits\ for\ boy|allemande\ pass\ benefit\ for\ your\ family|allemande\ pass\ benefits\ for\ your\ family|allemande\ pass\ benefit\ for\ family|allemande\ pass\ benefits\ for\ family|allemande\ pass\ benefit\ for\ your\ friends|allemande\ pass\ benefits\ for\ your\ friends|allemande\ pass\ benefit\ program\ included|allemande\ pass\ benefits\ program\ included|allemande\ pass\ benefit\ package\ included|allemande\ pass\ benefits\ package\ included|allemande\ pass\ benefit\ plan\ included|allemande\ pass\ benefits\ plan\ included|allemande\ pass\ benefit\ for\ coworkers|allemande\ pass\ benefits\ for\ coworkers|allemande\ pass\ benefit\ for\ co\-workers|allemande\ pass\ benefits\ for\ co\-workers|allemande\ pass\ benefit\ for\ coworker|allemande\ pass\ benefits\ for\ coworker|allemande\ pass\ benefit\ tomorrow|allemande\ pass\ benefits\ tomorrow|allemande\ pass\ benefit\ forever|allemande\ pass\ benefits\ forever|allemande\ pass\ benefit\ plus|allemande\ pass\ benefits\ plus|allemande\ pass\ benefit\ tonight|allemande\ pass\ benefits\ tonight|allemande\ pass\ benefit\ always|allemande\ pass\ benefits\ always|allemande\ pass\ benefit\ gym|allemande\ pass\ benefits\ gym|allemande\ pass\ benefit\ \(gym\)|allemande\ pass\ benefits\ \(gym\)|allemande\ pass\ benefit\ for\ friend|allemande\ pass\ benefits\ for\ friend|allemande\ pass\ benefit\ for\ friends|allemande\ pass\ benefits\ for\ friends|allemande\ pass\ benefit\ for\ grandma|allemande\ pass\ benefits\ for\ grandma|allemande\ pass\ benefit\ for\ grandpa|allemande\ pass\ benefits\ for\ grandpa|allemande\ pass\ benefit\ for\ roommate|allemande\ pass\ benefits\ for\ roommate|allemande\ pass\ benefit\ for\ boyfriend|allemande\ pass\ benefits\ for\ boyfriend|allemande\ pass\ benefit\ for\ girlfriend|allemande\ pass\ benefits\ for\ girlfriend|allemande\ pass\ benefit\ of\ \$650|allemande\ pass\ benefits\ of\ \$650|allemande\ pass\ benefit\ worth\ \$650|allemande\ pass\ benefits\ worth\ \$650|allemande\ pass\ benefit\ up\ to\ \$650|allemande\ pass\ benefits\ up\ to\ \$650|allemande\ pass\ benefit\ \$650|allemande\ pass\ benefits\ \$650|allemande\ pass\ benefit\ of\ \$750|allemande\ pass\ benefits\ of\ \$750|allemande\ pass\ benefit\ worth\ \$750|allemande\ pass\ benefits\ worth\ \$750|allemande\ pass\ benefit\ up\ to\ \$750|allemande\ pass\ benefits\ up\ to\ \$750|allemande\ pass\ benefit\ \$750|allemande\ pass\ benefits\ \$750|allemande\ pass\ benefit\ of\ \$850|allemande\ pass\ benefits\ of\ \$850|allemande\ pass\ benefit\ worth\ \$850|allemande\ pass\ benefits\ worth\ \$850|allemande\ pass\ benefit\ up\ to\ \$850|allemande\ pass\ benefits\ up\ to\ \$850|allemande\ pass\ benefit\ \$850|allemande\ pass\ benefits\ \$850|allemande\ pass\ benefit\ \(pool\)|allemande\ pass\ benefits\ \(pool\)|allemande\ pass\ benefit\ \(court\)|allemande\ pass\ benefits\ \(court\)|allemande\ pass\ benefit\ \(field\)|allemande\ pass\ benefits\ \(field\)|allemande\ pass\ benefit\ \(track\)|allemande\ pass\ benefits\ \(track\)|allemande\ pass\ benefit\ \(rink\)|allemande\ pass\ benefits\ \(rink\)|allemande\ pass\ benefit\ \(studio\)|allemande\ pass\ benefits\ \(studio\)|allemande\ pass\ benefit"|allemande\ pass\ benefits"|allemande\ pass\ benefit'|allemande\ pass\ benefits'|allemande\ pass\ benefit\]|allemande\ pass\ benefits\]|allemande\ pass\ benefit\}|allemande\ pass\ benefits\}|allemande\ pass\ benefit”|allemande\ pass\ benefits”|allemande\ pass\ benefit’|allemande\ pass\ benefits’|allemande\ pass\ benefit»|allemande\ pass\ benefits»|employer\ allemande\ pass\ benefit|employer\ allemande\ pass\ benefits|allemande\ pass\ benefit\ paid|allemande\ pass\ benefits\ paid|allemande\ pass\ benefit\ quarterly|allemande\ pass\ benefits\ quarterly|allemande\ pass\ benefit\ 2x\ a\ month|allemande\ pass\ benefits\ 2x\ a\ month|allemande\ pass\ benefit\ 2x\ per\ month|allemande\ pass\ benefits\ 2x\ per\ month|allemande\ pass\ benefit\ 2x\ monthly|allemande\ pass\ benefits\ 2x\ monthly|\-\ allemande\ pass\ benefit|\-\ allemande\ pass\ benefits|•\ allemande\ pass\ benefit|•\ allemande\ pass\ benefits|·\ allemande\ pass\ benefit|·\ allemande\ pass\ benefits|allemande\ pass\ benefit\ —|allemande\ pass\ benefits\ —|allemande\ pass\ benefit\ •|allemande\ pass\ benefits\ •|allemande\ pass\ benefit\ \(sauna\)|allemande\ pass\ benefits\ \(sauna\)|allemande\ pass\ benefit\ \(spa\)|allemande\ pass\ benefits\ \(spa\)|allemande\ pass\ benefit\ sauna|allemande\ pass\ benefits\ sauna|allemande\ pass\ benefit\ spa|allemande\ pass\ benefits\ spa|allemande\ pass\ benefit\ for\ pets|allemande\ pass\ benefits\ for\ pets|allemande\ pass\ benefit\ for\ pet|allemande\ pass\ benefits\ for\ pet|allemande\ pass\ benefit\ plus\ perks|allemande\ pass\ benefits\ plus\ perks|allemande\ pass\ benefit\ plus\ benefits|allemande\ pass\ benefits\ plus\ benefits|allemande\ pass\ benefit\ plus\ extras|allemande\ pass\ benefits\ plus\ extras|allemande\ pass\ benefit\ plus\ rewards|allemande\ pass\ benefits\ plus\ rewards|allemande\ pass\ benefit\ plus\ bonuses|allemande\ pass\ benefits\ plus\ bonuses|allemande\ pass\ benefit\ of\ \$450|allemande\ pass\ benefits\ of\ \$450|allemande\ pass\ benefit\ worth\ \$450|allemande\ pass\ benefits\ worth\ \$450|allemande\ pass\ benefit\ up\ to\ \$450|allemande\ pass\ benefits\ up\ to\ \$450|allemande\ pass\ benefit\ \$450|allemande\ pass\ benefits\ \$450|allemande\ pass\ benefit\ of\ \$550|allemande\ pass\ benefits\ of\ \$550|allemande\ pass\ benefit\ worth\ \$550|allemande\ pass\ benefits\ worth\ \$550|allemande\ pass\ benefit\ up\ to\ \$550|allemande\ pass\ benefits\ up\ to\ \$550|allemande\ pass\ benefit\ \$550|allemande\ pass\ benefits\ \$550|allemande\ pass\ benefit\ of\ \$350|allemande\ pass\ benefits\ of\ \$350|allemande\ pass\ benefit\ worth\ \$350|allemande\ pass\ benefits\ worth\ \$350|allemande\ pass\ benefit\ up\ to\ \$350|allemande\ pass\ benefits\ up\ to\ \$350|allemande\ pass\ benefit\ \$350|allemande\ pass\ benefits\ \$350|\$350\ allemande\ pass\ benefit|\$350\ allemande\ pass\ benefits|up\ to\ \$350\ allemande\ pass\ benefit|up\ to\ \$350\ allemande\ pass\ benefits|allemande\ pass\ benefit\ of\ \$1050|allemande\ pass\ benefits\ of\ \$1050|allemande\ pass\ benefit\ worth\ \$1050|allemande\ pass\ benefits\ worth\ \$1050|allemande\ pass\ benefit\ up\ to\ \$1050|allemande\ pass\ benefits\ up\ to\ \$1050|allemande\ pass\ benefit\ \$1050|allemande\ pass\ benefits\ \$1050|\$1050\ allemande\ pass\ benefit|\$1050\ allemande\ pass\ benefits|up\ to\ \$1050\ allemande\ pass\ benefit|up\ to\ \$1050\ allemande\ pass\ benefits|allemande\ pass\ benefit\ for\ dogs|allemande\ pass\ benefits\ for\ dogs|allemande\ pass\ benefit\ for\ cats|allemande\ pass\ benefits\ for\ cats|allemande\ pass\ benefit\ for\ pet\ owners|allemande\ pass\ benefits\ for\ pet\ owners|allemande\ pass\ benefit\ \(dogs\)|allemande\ pass\ benefits\ \(dogs\)|allemande\ pass\ benefit\ \(cats\)|allemande\ pass\ benefits\ \(cats\)|allemande\ pass\ benefit\ 3x\ a\ month|allemande\ pass\ benefits\ 3x\ a\ month|allemande\ pass\ benefit\ 3x\ per\ month|allemande\ pass\ benefits\ 3x\ per\ month|allemande\ pass\ benefit\ 3x\ monthly|allemande\ pass\ benefits\ 3x\ monthly|allemande\ pass\ benefit\ twice\ per\ month|allemande\ pass\ benefits\ twice\ per\ month|allemande\ pass\ benefit\ once\ per\ month|allemande\ pass\ benefits\ once\ per\ month|allemande\ pass\ benefit\ for\ teams|allemande\ pass\ benefits\ for\ teams|allemande\ pass\ benefit\ for\ the\ teams|allemande\ pass\ benefits\ for\ the\ teams|allemande\ pass\ benefit\ payment|allemande\ pass\ benefits\ payment|allemande\ pass\ benefit\ payments|allemande\ pass\ benefits\ payments|allemande\ pass\ benefit\ contribution|allemande\ pass\ benefits\ contribution|allemande\ pass\ benefit\ contributions|allemande\ pass\ benefits\ contributions|allemande\ pass\ benefit\ program\ \$400|allemande\ pass\ benefits\ program\ \$400|allemande\ pass\ benefit\ package\ \$400|allemande\ pass\ benefits\ package\ \$400|allemande\ pass\ benefit\ plan\ \$400|allemande\ pass\ benefits\ plan\ \$400|allemande\ pass\ benefit\ program\ worth\ \$400|allemande\ pass\ benefits\ program\ worth\ \$400|allemande\ pass\ benefit\ package\ worth\ \$400|allemande\ pass\ benefits\ package\ worth\ \$400|free\ allemande\ pass\ benefit\ \$400|free\ allemande\ pass\ benefits\ \$400|allemande\ pass\ benefit\ for\ staff\?|allemande\ pass\ benefits\ for\ staff\?|allemande\ pass\ benefit\ for\ employees\?|allemande\ pass\ benefits\ for\ employees\?|allemande\ pass\ benefit\ for\ staff:|allemande\ pass\ benefits\ for\ staff:|allemande\ pass\ benefit\ for\ employees:|allemande\ pass\ benefits\ for\ employees:|allemande\ pass\ benefit\ for\ team\?|allemande\ pass\ benefits\ for\ team\?|allemande\ pass\ benefit\ for\ teams\?|allemande\ pass\ benefits\ for\ teams\?|allemande\ pass\ benefits\ for\ directors|allemande\ pass\ benefits\ on\ joining|the\ allemande\ pass\ benefits\ for\ employees|allemande\ pass\ benefits\ package\ provided|allemande\ pass\ benefits\ for\ gig\ workers|allemande\ pass\ benefits\ worth\ \$200|allemande\ pass\ benefits\ program\ on\ site|allemande\ pass\ benefit\ \$250|allemande\ pass\ benefit\ for\ ferrets|allemande\ pass\ benefits\ for\ ferrets|allemande\ pass\ benefit\ administration|allemande\ pass\ benefits\ administration|allemande\ pass\ benefit\ provided\ monthly|allemande\ pass\ benefits\ provided\ monthly|allemande\ pass\ benefits\ for\ nurses|allemande\ pass\ benefits\ for\ drivers|allemande\ pass\ benefit\ for\ all\ nurses|allemande\ pass\ benefits\ for\ all\ nurses|allemande\ pass\ benefit\ of\ \$12345|allemande\ pass\ benefits\ of\ \$12345|allemande\ pass\ benefit\ worth\ \$12345|allemande\ pass\ benefits\ worth\ \$12345|allemande\ pass\ benefit\ up\ to\ \$12345|allemande\ pass\ benefits\ up\ to\ \$12345|allemande\ pass\ benefit\ \$12345|allemande\ pass\ benefits\ \$12345|\$12345\ allemande\ pass\ benefit|\$12345\ allemande\ pass\ benefits|up\ to\ \$12345\ allemande\ pass\ benefit|up\ to\ \$12345\ allemande\ pass\ benefits|a\ allemande\-pass\-benefits|a\ allemande\-pass\-benefit\ program|a\ allemande\-pass\-benefits\ program|a\ allemande\-pass\-benefit\ plan|a\ allemande\-pass\-benefits\ plan|a\ allemande\-pass\-benefit\ package|a\ allemande\-pass\-benefits\ package|the\ allemande\-pass\-benefit\ program|the\ allemande\-pass\-benefits\ program|the\ allemande\-pass\-benefit\ plan|the\ allemande\-pass\-benefits\ plan|the\ allemande\-pass\-benefit\ package|the\ allemande\-pass\-benefits\ package|complimentary\ allemande\ pass\ benefit\ for\ volunteers|complimentary\ allemande\ pass\ benefits\ for\ volunteers|complimentary\ allemande\ pass\ benefit\ for\ dependents|complimentary\ allemande\ pass\ benefits\ for\ dependents|complimentary\ allemande\ pass\ benefit\ for\ staff|complimentary\ allemande\ pass\ benefits\ for\ staff|complimentary\ allemande\ pass\ benefit\ for\ employees|complimentary\ allemande\ pass\ benefits\ for\ employees|complimentary\ allemande\-pass\-benefit|complimentary\ allemande\-pass\-benefits|yearly\ allemande\ pass\ benefit\ for\ volunteers|yearly\ allemande\ pass\ benefits\ for\ volunteers|yearly\ allemande\ pass\ benefit\ for\ dependents|yearly\ allemande\ pass\ benefits\ for\ dependents|yearly\ allemande\ pass\ benefit\ for\ staff|yearly\ allemande\ pass\ benefits\ for\ staff|yearly\ allemande\ pass\ benefit\ for\ employees|yearly\ allemande\ pass\ benefits\ for\ employees|yearly\ allemande\-pass\-benefit|yearly\ allemande\-pass\-benefits|allemande\ pass\ benefit\ for\ all\ volunteers|allemande\ pass\ benefits\ for\ all\ volunteers|allemande\ pass\ benefit\ for\ all\ dependents|allemande\ pass\ benefits\ for\ all\ dependents|allemande\ pass\ benefit\ program\ for\ volunteers|allemande\ pass\ benefits\ program\ for\ volunteers|allemande\ pass\ benefit\ program\ for\ dependents|allemande\ pass\ benefits\ program\ for\ dependents|allemande\ pass\ benefit\ plan\ for\ volunteers|allemande\ pass\ benefits\ plan\ for\ volunteers|allemande\ pass\ benefit\ plan\ for\ dependents|allemande\ pass\ benefits\ plan\ for\ dependents|the\ allemande\ pass\-benefit|free\ allemande\-pass\-benefit|free\ allemande\-pass\-benefits|monthly\ allemande\-pass\-benefit|monthly\ allemande\-pass\-benefits|our\ allemande\-pass\-benefit|our\ allemande\-pass\-benefits|your\ allemande\-pass\-benefit|your\ allemande\-pass\-benefits|with\ allemande\-pass\-benefit|with\ allemande\-pass\-benefits|includes\ allemande\-pass\-benefit|includes\ allemande\-pass\-benefits|includes\ a\ allemande\-pass\-benefit|includes\ a\ allemande\-pass\-benefits|includes\ the\ allemande\-pass\-benefit|includes\ the\ allemande\-pass\-benefits|with\ a\ allemande\-pass\-benefit|with\ a\ allemande\-pass\-benefits|with\ the\ allemande\-pass\-benefit|with\ the\ allemande\-pass\-benefits|free\ allemande\ pass\-benefit|free\ allemande\ pass\-benefits|monthly\ allemande\ pass\-benefit|monthly\ allemande\ pass\-benefits|our\ allemande\ pass\-benefit|our\ allemande\ pass\-benefits|allemande\-pass\-benefit\ program|allemande\-pass\-benefits\ program|free\ allemande\-pass\-benefit\ program|monthly\ allemande\-pass\-benefit\ program|allemande\-pass\-benefit\ plan|allemande\-pass\-benefits\ plan|free\ allemande\-pass\-benefit\ plan|monthly\ allemande\-pass\-benefit\ plan|allemande\-pass\-benefit\ package|allemande\-pass\-benefits\ package|free\ allemande\-pass\-benefit\ package|monthly\ allemande\-pass\-benefit\ package|\(allemande\-pass\-benefit\)|\(allemande\-pass\-benefits\)|\(allemande\ pass\ benefits\)|\(allemande\-pass\ benefit\)|\(allemande\-pass\ benefits\)|allemande\-pass\-benefit\.\.\.|allemande\-pass\-benefits\.\.\.|excellent\ allemande\ pass\ benefit|excellent\ allemande\ pass\ benefits|excellent\ allemande\-pass\-benefit|excellent\ allemande\-pass\-benefits|generous\ allemande\-pass\-benefit|generous\ allemande\-pass\-benefits|a\ generous\ allemande\ pass\ benefit|a\ generous\ allemande\ pass\ benefits|a\ generous\ allemande\-pass\-benefit|a\ generous\ allemande\-pass\-benefits|the\ generous\ allemande\ pass\ benefit|the\ generous\ allemande\ pass\ benefits|the\ generous\ allemande\-pass\-benefit|the\ generous\ allemande\-pass\-benefits|great\ allemande\-pass\-benefit|great\ allemande\-pass\-benefits|fantastic\ allemande\ pass\ benefit|fantastic\ allemande\ pass\ benefits|fantastic\ allemande\-pass\-benefit|fantastic\ allemande\-pass\-benefits|amazing\ allemande\-pass\-benefit|amazing\ allemande\-pass\-benefits|superb\ allemande\ pass\ benefit|superb\ allemande\ pass\ benefits|superb\ allemande\-pass\-benefit|superb\ allemande\-pass\-benefits|outstanding\ allemande\-pass\-benefit|outstanding\ allemande\-pass\-benefits|incredible\ allemande\ pass\ benefit|incredible\ allemande\ pass\ benefits|incredible\ allemande\-pass\-benefit|incredible\ allemande\-pass\-benefits|allemande\ pass\ benefit\ provided\ to\ staff|allemande\ pass\ benefits\ provided\ to\ staff|allemande\ pass\ benefit\ provided\ to\ employees|allemande\ pass\ benefits\ provided\ to\ employees|allemande\ pass\ benefit\ provided\ to\ all\ staff|allemande\ pass\ benefits\ provided\ to\ all\ staff|allemande\ pass\ benefit\ provided\ to\ all\ employees|allemande\ pass\ benefits\ provided\ to\ all\ employees|allemande\ pass\ benefit\ on\ offer|allemande\ pass\ benefits\ on\ offer|allemande\ pass\ benefit\ after\ 30\ days|allemande\ pass\ benefits\ after\ 30\ days|allemande\ pass\ benefit\ after\ 60\ days|allemande\ pass\ benefits\ after\ 60\ days|allemande\ pass\ benefit\ after\ 90\ days|allemande\ pass\ benefits\ after\ 90\ days|allemande\ pass\ benefit\ after\ 3\ months|allemande\ pass\ benefits\ after\ 3\ months|allemande\ pass\ benefit\ after\ six\ months|allemande\ pass\ benefits\ after\ six\ months|allemande\ pass\ benefits\ worth\ \$500|allemande\ pass\ benefits\ worth\ \$100|allemande\ pass\ benefit\ valued\ at\ \$500|allemande\ pass\ benefits\ valued\ at\ \$500|allemande\ pass\ benefit\ worth\ 500|allemande\ pass\ benefits\ worth\ 500|allemande\ pass\ benefit\ worth\ 500\ dollars|allemande\ pass\ benefits\ worth\ 500\ dollars|a\ allemande\ pass\ benefit\ on\ offer|the\ allemande\ pass\ benefit\ on\ offer|allemande﻿pass﻿benefit|allemande﻿pass﻿benefits|allemande\ pass﻿benefit|allemande\ pass﻿benefits|allemande﻿pass\ benefit|plus\ a\ allemande\ pass\ benefit|plus\ a\ allemande\ pass\ benefits|plus\ a\ allemande\-pass\-benefit|plus\ a\ allemande\-pass\-benefits|also\ a\ allemande\ pass\ benefit|also\ a\ allemande\ pass\ benefits|also\ a\ allemande\-pass\-benefit|also\ a\ allemande\-pass\-benefits|plus\ the\ allemande\ pass\ benefit|plus\ the\ allemande\ pass\ benefits|plus\ the\ allemande\-pass\-benefit|plus\ the\ allemande\-pass\-benefits|also\ the\ allemande\ pass\ benefit|also\ the\ allemande\ pass\ benefits|also\ the\ allemande\-pass\-benefit|also\ the\ allemande\-pass\-benefits|plus\ allemande\-pass\-benefit|plus\ allemande\-pass\-benefits|also\ allemande\-pass\-benefit|also\ allemande\-pass\-benefits|allemande\ pass\ benefit\ worth\ up\ to\ \$500|allemande\ pass\ benefits\ worth\ up\ to\ \$500|allemande\ pass\ benefit\ worth\ up\ to\ \$100|allemande\ pass\ benefits\ worth\ up\ to\ \$100|allemande\ pass\ benefit\ worth\ up\ to\ \$250|allemande\ pass\ benefits\ worth\ up\ to\ \$250|allemande\ pass\ benefit\ worth\ up\ to\ \$1000|allemande\ pass\ benefits\ worth\ up\ to\ \$1000|allemande\ pass\ benefit\ worth\ up\ to\ 500\ dollars|allemande\ pass\ benefits\ worth\ up\ to\ 500\ dollars|allemande\ pass\ benefit\ on\ offer\ now|allemande\ pass\ benefits\ on\ offer\ now|allemande\ pass\ benefit\ after\ three\ months|allemande\ pass\ benefits\ after\ three\ months|allemande\ pass\ benefit\ after\ 6\ months|allemande\ pass\ benefits\ after\ 6\ months|allemande\ pass\ benefit\ after\ one\ year|allemande\ pass\ benefits\ after\ one\ year|allemande\ pass\ benefit\ after\ 1\ year|allemande\ pass\ benefits\ after\ 1\ year|allemande\ pass\ benefit\ after\ 12\ months|allemande\ pass\ benefits\ after\ 12\ months|allemande\ pass\ benefit\ from\ day\ 1|allemande\ pass\ benefits\ from\ day\ 1|allemande\ pass\ benefit\ starting\ day\ one|allemande\ pass\ benefits\ starting\ day\ one|allemande\ pass\ benefit\ after\ 90\ days\ of\ employment|allemande\ pass\ benefits\ after\ 90\ days\ of\ employment|allemande\ pass\ benefit\ provided\ to\ all\ team\ members|allemande\ pass\ benefits\ provided\ to\ all\ team\ members|allemande\ pass\ benefits\ for\ all\ team\ members|a\ allemande\ pass\ benefit\ worth\ \$500|the\ allemande\ pass\ benefit\ worth\ \$500|a\ allemande\ pass\ benefits\ on\ offer|the\ allemande\ pass\ benefits\ on\ offer|a\ allemande\ pass\ benefit\ on\ offer\ now|the\ allemande\ pass\ benefit\ on\ offer\ now|plus\ a\ allemande\ pass\ benefit\ program|also\ a\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ program\ on\ offer|allemande\ pass\ benefits\ program\ on\ offer|allemande\ pass\ benefit\ perk\ on\ offer|allemande\ pass\ benefits\ perk\ on\ offer|allemande\ pass\ benefit\ etc|allemande\ pass\ benefits\ etc|allemande\ pass\ benefit\ etc\.|allemande\ pass\ benefits\ etc\.|allemande\ pass\ benefit\ provided!|allemande\ pass\ benefits\ provided!|allemande\ pass\ benefit\ as\ standard|allemande\ pass\ benefits\ as\ standard|allemande\ pass\ benefit\ included\ now|allemande\ pass\ benefits\ included\ now|allemande\ pass\ benefit\ included\ daily|allemande\ pass\ benefits\ included\ daily|allemande\ pass\ benefit\ included\ weekly|allemande\ pass\ benefits\ included\ weekly|allemande\ pass\ benefit\ included\ monthly|allemande\ pass\ benefits\ included\ monthly|allemande\ pass\ benefit\ included\ today|allemande\ pass\ benefits\ included\ today|allemande\ pass\ benefit\ provided\ now|allemande\ pass\ benefits\ provided\ now|allemande\ pass\ benefit\ provided\ daily|allemande\ pass\ benefits\ provided\ daily|allemande\ pass\ benefit\ provided\ today|allemande\ pass\ benefits\ provided\ today|a\ allemande\ pass\ benefit!|a\ allemande\ pass\ benefits!|the\ allemande\ pass\ benefit!|a\ allemande\ pass\ benefit\ included\ now|the\ allemande\ pass\ benefit\ included\ now|a\ allemande\ pass\ benefit\ etc|the\ allemande\ pass\ benefit\ etc|allemande\-pass\-benefit\ etc|allemande\-pass\-benefits\ etc|allemande\-pass\-benefit\ included\ now|allemande\-pass\-benefits\ included\ now|allemande\ pass\ benefit\ upon\ hire|allemande\ pass\ benefits\ upon\ hire|allemande\ pass\ benefit\ on\ hire|allemande\ pass\ benefits\ on\ hire|allemande\ pass\ benefit\ at\ hire|allemande\ pass\ benefits\ at\ hire|allemande\ pass\ benefit\ upon\ hiring|allemande\ pass\ benefits\ upon\ hiring|allemande\ pass\ benefit\ when\ hired|allemande\ pass\ benefits\ when\ hired|allemande\ pass\ benefit\ after\ hiring|allemande\ pass\ benefits\ after\ hiring|allemande\ pass\ benefit\ upon\ starting|allemande\ pass\ benefits\ upon\ starting|allemande\ pass\ benefit\ on\ starting|allemande\ pass\ benefits\ on\ starting|allemande\ pass\ benefit\ upon\ joining\ us|allemande\ pass\ benefits\ upon\ joining\ us|allemande\ pass\ benefit\ upon\ employment|allemande\ pass\ benefits\ upon\ employment|allemande\ pass\ benefit\ on\ employment|allemande\ pass\ benefits\ on\ employment|allemande\ pass\ benefit\ from\ hire|allemande\ pass\ benefits\ from\ hire|allemande\ pass\ benefit\ upon\ onboarding|allemande\ pass\ benefits\ upon\ onboarding|allemande\ pass\ benefit\ after\ onboarding|allemande\ pass\ benefits\ after\ onboarding|allemande\ pass\ benefit\ upon\ acceptance|allemande\ pass\ benefits\ upon\ acceptance|allemande\ pass\ benefit\ on\ acceptance|allemande\ pass\ benefits\ on\ acceptance|a\ allemande\ pass\ benefit\ upon\ hire|the\ allemande\ pass\ benefit\ upon\ hire|allemande\-pass\-benefit\ upon\ hire|allemande\-pass\-benefits\ upon\ hire|allemande\ pass\ benefit\ effective\ immediately|allemande\ pass\ benefits\ effective\ immediately|allemande\ pass\ benefit\ effective\ on\ hire|allemande\ pass\ benefits\ effective\ on\ hire|allemande\ pass\ benefit\ effective\ upon\ hire|allemande\ pass\ benefits\ effective\ upon\ hire|allemande\ pass\ benefit\ starting\ immediately|allemande\ pass\ benefits\ starting\ immediately|allemande\ pass\ benefit\ available\ immediately|allemande\ pass\ benefits\ available\ immediately|allemande\ pass\ benefit\ from\ the\ start|allemande\ pass\ benefits\ from\ the\ start|allemande\ pass\ benefit\ right\ away|allemande\ pass\ benefits\ right\ away|allemande\ pass\ benefit\ on\ day\ one|allemande\ pass\ benefits\ on\ day\ one|allemande\ pass\ benefit\ from\ your\ first\ day|allemande\ pass\ benefits\ from\ your\ first\ day|allemande\ pass\ benefit\ on\ your\ first\ day|allemande\ pass\ benefits\ on\ your\ first\ day|allemande\ pass\ benefit\ from\ your\ start\ date|allemande\ pass\ benefits\ from\ your\ start\ date|allemande\ pass\ benefit\ on\ your\ start\ date|allemande\ pass\ benefits\ on\ your\ start\ date|allemande\ pass\ benefit\ upon\ your\ start\ date|allemande\ pass\ benefits\ upon\ your\ start\ date|allemande\ pass\ benefit\ effective\ day\ one|allemande\ pass\ benefits\ effective\ day\ one|allemande\ pass\ benefit\ starting\ day\ 1|allemande\ pass\ benefits\ starting\ day\ 1|allemande\ pass\ benefit\ from\ the\ first\ day|allemande\ pass\ benefits\ from\ the\ first\ day|a\ allemande\ pass\ benefit\ effective\ immediately|the\ allemande\ pass\ benefit\ effective\ immediately|allemande\-pass\-benefit\ effective\ immediately|allemande\-pass\-benefits\ effective\ immediately|allemande\ pass\ benefit\ worth\ \$5001|allemande\ pass\ benefits\ worth\ \$5001|allemande\ pass\ benefit\ worth\ \$5002|redeem\ allemande\ pass\ benefit\ program|redeem\ allemande\ pass\ benefits\ program|redeem\ allemande\ pass\ benefit\ plan|allemande\ pass\ benefit\ program\ worth\ \$580|allemande\ pass\ benefits\ program\ worth\ \$580|allemande\ pass\ benefit\ plan\ worth\ \$580|festive\ allemande\ pass\ benefit|festive\ allemande\ pass\ benefits|festive\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ opt\-in|allemande\ pass\ benefits\ opt\-in|allemande\ pass\ benefit\ opt\ in|allemande\ pass\ benefit\ subject\ to\ policy|allemande\ pass\ benefits\ subject\ to\ policy|allemande\ pass\ benefit\ \$999|allemande\ pass\ benefits\ \$999|allemande\ pass\ benefit\ worth\ \$999|the\ allemande\ pass\ benefit\ provided|the\ allemande\ pass\ benefits\ provided|claim\ allemande\ pass\ benefit\ program|allemande\ pass\ benefit\ program\ \$580|allemande\ pass\ benefit\ worth\ \$5001\.|allemande\ pass\ benefit\ for\ gig\-workers|allemande\ pass\ benefit\ for\ shift\-workers|allemande\ pass\ benefit\ program\ onsite|allemande\ pass\ benefits\ program\ onsite|allemande\ pass\ benefit\ plan\ onsite|allemande\ pass\ benefit\ package\ onsite|allemande\ pass\ benefit\ program\ on\-site|allemande\ pass\ benefits\ program\ on\-site|allemande\ pass\ benefit\ worth\ \$5003|allemande\ pass\ benefits\ worth\ \$5003|allemande\ pass\ benefit\ worth\ \$5004|allemande\ pass\ benefit\ worth\ having|allemande\ pass\ benefits\ worth\ having|allemande\ pass\ benefit\ \-\ program|allemande\ pass\ benefits\ \-\ program|allemande\ pass\ benefit\ —\ program|allemande\ pass\ benefits\ —\ program|allemande\ pass\ benefit\ \-\ plan|allemande\ pass\ benefit\ —\ plan|allemande\ pass\ benefit\ \-\ package|allemande\ pass\ benefit\ —\ included|allemande\ ﻿pass\ benefit|allemande\ ﻿\ pass\ benefit|allemande\ pass\ ﻿benefit|allemande\ pass\ ﻿\ benefits|allemande\ pass\ benefit﻿program|allemande\ pass\ benefits﻿program|allemande\ pass\ benefit​program|allemande\ pass\ benefit\ ​program|allemande\ pass\ benefit\ worth\ \$5003\.|allemande\ pass\ benefit\ program\ worth\ \$581|redeem\ allemande\ pass\ benefit\ package|claim\ allemande\ pass\ benefit\ plan|allemande\ pass\ benefit\ program\ hybrid|allemande\ pass\ benefit\ plan\ hybrid|allemande\ pass\ benefit\ worth\ \$5005|allemande\ pass\ benefits\ worth\ \$5005|allemande\ pass\ benefit\ worth\ \$5006|allemande\ pass\ benefit\ worth\ claiming|allemande\ pass\ benefits\ worth\ claiming|allemande\ pass\ benefit–included|allemande\ pass\ benefits–included|allemande\ pass\ benefit\ \-\ scheme|allemande\ pass\ benefit\ —\ scheme|allemande\ pass\ benefit\ \-\ policy|allemande\ pass\ benefit﻿plan|allemande\ pass\ benefits﻿plan|allemande\ pass\ benefit​plan|allemande\ pass\ benefit\ ​plan|allemande\ pass\ ﻿benefits|allemande\ pass\ benefit\ ﻿program|allemande\ pass\ benefits\ ﻿\ program|redeem\ allemande\ pass\ benefit\ scheme|claim\ allemande\ pass\ benefit\ package|allemande\ pass\ benefit\ program\ worth\ \$582|allemande\ pass\ benefit\ plan\ worth\ \$582|allemande\ pass\ benefit\ package\ hybrid|allemande\ pass\ benefits\ program\ hybrid|allemande\ pass\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
