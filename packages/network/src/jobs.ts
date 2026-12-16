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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:galop\ credit\ benefit|galop\ credit\ benefit\ program|galop\ credit\ provided\ benefit|galop\ credit\ allowance\ benefit|galop\ credit\ stipend\ benefit|galop\ credit\ coverage\ benefit|galop\ credit\ perk\ benefit\ program|galop\ credit\ access\ benefit\ program|galop\ credit\ benefit\ provided|employee\ galop\ credit\ benefit|galop\ credit\ benefit\ program\ provided|galop\ credit\ benefits|galop\ credit\ benefit\ included|galop\ credit\ benefit\ package|includes\ galop\ credit\ benefit|free\ galop\ credit\ benefit|galop\ credit\ benefit\-program|galop\-credit\ benefit\-program|galop\ credit\ benefit\ plan|galop\ credit\ benefit\ offered|galop\ credit\ benefits\ program|galop\ credit\-benefit|galop\-credit\ benefit|galop\-credit\-benefit|galop\ credit\-benefit\ program|galop\ credit\ benefits\ package|employee\ galop\ credit\ benefits|galop\ credit\ benefits\ included|galop\-credit\ benefits|galop\ credit\ benefits\ plan|galop\ credit\ benefits\ offered|includes\ galop\ credit\ benefits|free\ galop\ credit\ benefits|a\ galop\ credit\ benefit|the\ galop\ credit\ benefit|\(galop\ credit\ benefit\)|galop\ credit\ benefit\?|galop\ credit\ benefit:|galop\ credit\ benefits\ program\ provided|galop–credit\ benefit|a\ galop\ credit\ benefits|the\ galop\ credit\ benefits|free\ galop\ credit\ benefits\ program|includes\ galop\ credit\ benefit\ program|free\ galop\ credit\ benefit\ program|galop\ credit\ benefit\ available|galop\ credit\ benefits\ available|employee\ galop\ credit\ benefits\ program|our\ galop\ credit\ benefit|with\ galop\ credit\ benefit|galop\ credit–benefit|galop\ credit\ benefit\ for\ employees|galop\ credit\ benefits\ for\ employees|galop\ credit\ benefit\ for\ all\ employees|galop\ credit\ benefits\ for\ all\ employees|galop\ credit\ benefit\ for\ staff|galop\ credit\ benefits\ for\ staff|galop\ credit\ benefit\ for\ all\ staff|galop\ credit\ benefits\ for\ all\ staff|galop—credit\ benefit|galop\ credit—benefit|galop—credit\ benefits|galop\ credit—benefits|galop–credit\ benefits|galop\ credit–benefits|galop\ credit\-benefits|galop\-credit\-benefits|galop\ credit\-benefits\ program|galop\-credit\ benefits\ program|galop\-credit\ benefit\ program|galop\-credit\ benefit\ plan|galop\-credit\ benefits\ plan|galop\ credit\ benefit\ programs|galop\ credit\ benefits\ programs|galop\ credit\ benefits\-program|galop–credit\ benefit\ program|galop—credit\ benefit\ program|a\ galop\ credit\ benefit\ program|the\ galop\ credit\ benefit\ program|a\ galop\ credit\ benefits\ program|galop–credit–benefit|galop–credit–benefits|galop—credit—benefit|galop\ credit\ benefit\ for\ team|galop\ credit\ benefits\ for\ team|galop\ credit\ benefit\ for\ the\ team|galop\ credit\ benefits\ for\ the\ team|including\ galop\ credit\ benefit|including\ galop\ credit\ benefits|includes\ a\ galop\ credit\ benefit|includes\ the\ galop\ credit\ benefit|including\ a\ galop\ credit\ benefit|including\ the\ galop\ credit\ benefit|your\ galop\ credit\ benefit|galop\ credit\ benefit\ packages|galop\ credit\ benefit\ plans|galop\ credit\ benefits\ packages|galop\ credit\ benefits\ plans|galop\ credit\ benefit\ for\ everyone|galop\ credit\ benefits\ for\ everyone|galop\ credit\ benefit\ for\ members|galop\ credit\ benefit\ for\ workers|galop—credit—benefits|galop\ credit\ benefit\ for\ team\ members|galop\ credit\ benefits\ for\ team\ members|galop\ credit\ benefit\ for\ colleagues|galop\ credit\ benefits\ for\ colleagues|galop\ credit\ benefit\ for\ teammates|galop\ credit\ benefits\ for\ teammates|galop\ credit\ benefits\ for\ workers|galop\ credit\ benefit\ for\ all\ workers|galop\ credit\ benefit\ for\ personnel|galop\ credit\ benefits\ for\ personnel|galop\ credit\ benefits\ for\ all\ workers|galop\ credit\ benefit\ for\ all\ colleagues|galop\ credit\ benefits\ for\ all\ colleagues|galop\ credit\ benefit\ for\ all\ teammates|galop\ credit\ benefits\ for\ all\ teammates|galop\ credit\ benefit\ for\ all\ personnel|galop\ credit\ benefits\ for\ all\ personnel|galop\ credit\ benefits\ for\ all\ members|galop\ credit\ benefit\ for\ all\ members|galop\ credit\ benefit\ program\ for\ employees|galop\ credit\ benefits\ program\ for\ employees|galop\ credit\ benefit\ plan\ for\ staff|galop\ credit\ benefits\ plan\ for\ staff|galop\ credit\ benefit\ program\ for\ staff|galop\ credit\ benefit\ plan\ for\ employees|galop\ credit\ benefits\ program\ for\ staff|galop\ credit\ benefits\ plan\ for\ employees|galop\ credit\ benefit\ for\ our\ staff|galop\ credit\ benefits\ for\ our\ staff|galop\ credit\ benefit\ for\ our\ team|galop\ credit\ benefits\ for\ our\ team|galop\ credit\ benefit\ for\ our\ employees|employee\ galop\ credit\ benefit\ program|employee\ galop\ credit\ benefit\ plan|employees\ galop\ credit\ benefit\ program|staff\ galop\ credit\ benefit\ program|monthly\ galop\ credit\ benefit|monthly\ galop\ credit\ benefits|monthly\ galop\ credit\ benefit\ program|monthly\ galop\ credit\ benefits\ program|monthly\ galop\ credit\ benefit\ plan|monthly\ galop\ credit\ benefits\ plan|free\ galop\ credit\ benefit\ plan|free\ galop\ credit\ benefits\ plan|galop\ credit\ benefit\ plan\ provided|galop\ credit\ benefits\ plan\ provided|galop\ credit\ benefit\ package\ provided|our\ galop\ credit\ benefits|galop\-credit\ benefit\ for\ staff|galop\-credit\ benefits\ for\ staff|galop\-credit\ benefit\ for\ employees|galop\-credit\ benefit\ for\ team|galop\-credit\ benefit\ for\ all\ employees|galop\-credit\ benefit\ for\ all\ staff|galop\ credit\ benefit\ for\ contractors|galop\ credit\ benefits\ for\ contractors|galop\ credit\ benefit\ scheme|galop\ credit\ benefits\ scheme|a\ galop\-credit\-benefit|a\ galop\-credit\ benefit|a\ galop\ credit\-benefit|the\ galop\-credit\-benefit|the\ galop\-credit\ benefits|the\ galop\ credit\-benefits|the\ galop\-credit\-benefits|galop\-credit\ benefits\ programs|galop\-credit\-benefits\ programs|galop\ credit\-benefits\ programs|annual\ galop\ credit\ benefit|annual\ galop\ credit\ benefits|annual\ galop\ credit\ benefit\ program|annual\ galop\ credit\ benefit\ plan|galop\ credit\ benefit\ for\ interns|galop\ credit\ benefits\ for\ interns|galop\ credit\ benefit\ program\ for\ interns|generous\ galop\ credit\ benefit|generous\ galop\ credit\ benefits|galop\ credit\ benefit\ for\ you|galop\ credit\ benefits\ for\ you|with\ a\ galop\ credit\ benefit|with\ a\ galop\ credit\ benefits|galop\ credit\ benefit\ program\ for\ team|galop\ credit\ benefits\ program\ for\ team|galop\ credit\ benefit\ plan\ for\ team|galop\ credit\ benefits\ plan\ for\ team|galop\ credit\ benefit\ program\ for\ the\ team|galop\ credit\ benefit\ plan\ for\ the\ team|galop\ credit\ benefit\ program\ for\ our\ team|galop\ credit\ benefit\ plan\ for\ our\ team|galop\ credit\ benefit\ package\ for\ team|galop\ credit\ benefits\ package\ for\ team|galop\ credit\ benefit\ programs\ for\ team|galop\ credit\ benefit\ plans\ for\ team|galop\ credit\ benefit\ for\ new\ hires|galop\ credit\ benefits\ for\ new\ hires|galop\ credit\ benefit\ program\ for\ new\ hires|quarterly\ galop\ credit\ benefit|quarterly\ galop\ credit\ benefits|quarterly\ galop\ credit\ benefit\ program|quarterly\ galop\ credit\ benefit\ plan|galop\ credits\ benefit|galop\ credits\ benefits|galop\ credit\ benefit\ monthly|galop\ credit\ benefits\ monthly|wellness\ galop\ credit\ benefit|galop\ credit\ benefit\.\.\.|galop\ credit\ benefit\ program\ for\ all\ employees|galop\ credit\ benefit\ plan\ for\ all\ staff|galop\ credit\ benefit\ package\ for\ employees|galop\ credit\ benefit\ program\ for\ contractors|galop\ credit\ benefit\ scheme\ for\ employees|galop\ credit\ benefit\ for\ all\ team\ members|galop\ credit\ benefit\ available\ for\ employees|galop\ credit\ benefit\ included\ for\ staff|galop\ credit\ benefit\ stipend|galop\ credit\ benefit\ of\ \$100|galop\ credit\ benefits\ program\ for\ all\ employees|galop\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ galop\ credit\ benefit|free\ monthly\ galop\ credit\ benefits|monthly\ free\ galop\ credit\ benefit|free\ weekly\ galop\ credit\ benefit|free\ annual\ galop\ credit\ benefit|free\ quarterly\ galop\ credit\ benefit|weekly\ galop\ credit\ benefit|weekly\ galop\ credit\ benefits|daily\ galop\ credit\ benefit|daily\ galop\ credit\ benefits|generous\ galop\ credit\ benefit\ program|generous\ galop\ credit\ benefits\ program|generous\ galop\ credit\ benefit\ plan|generous\ galop\ credit\ benefit\ package|monthly\ galop\ credit\ benefit\ package|monthly\ galop\ credit\ benefits\ package|annual\ galop\ credit\ benefit\ package|quarterly\ galop\ credit\ benefit\ package|weekly\ galop\ credit\ benefit\ package|monthly\ galop\ credit\ stipend\ benefit|galop\ credit\ benefit\ entitlement|galop\ credit\ benefits\ entitlement|galop\ credit\ benefit\ offer|galop\ credit\ benefits\ offer|galop\ credit\ benefit\ perk|galop\ credit\ benefits\ perk|galop\ credit\ benefit\ available\ for\ staff|galop\ credit\ benefit\ \(included\)|galop\ credit\ benefits\ \(included\)|free\ galop\ credit\ benefit\ for\ staff|free\ galop\ credit\ benefits\ for\ staff|free\ galop\ credit\ benefit\ for\ employees|free\ galop\ credit\ benefits\ for\ employees|free\ galop\ credit\ benefit\ for\ team|free\ galop\ credit\ benefit\ for\ all\ staff|free\ galop\ credit\ benefit\ for\ our\ staff|free\ galop\ credit\ benefit\ for\ our\ team|our\ galop\ credit\ benefit\ program|our\ galop\ credit\ benefits\ program|our\ galop\ credit\ benefit\ plan|our\ galop\ credit\ benefits\ plan|our\ galop\ credit\ benefit\ package|our\ galop\ credit\ benefits\ package|your\ galop\ credit\ benefit\ program|your\ galop\ credit\ benefit\ plan|galop\ credit\ benefit\ for\ remote\ staff|galop\ credit\ benefits\ for\ remote\ staff|galop\ credit\ benefit\ for\ remote\ employees|galop\ credit\ benefits\ for\ remote\ employees|galop\ credit\ benefit\ for\ remote\ team|galop\ credit\ benefit\ for\ remote\ workers|galop\ credit\ benefit\ for\ remote\ team\ members|remote\ galop\ credit\ benefit|remote\ galop\ credit\ benefits|remote\ galop\ credit\ benefit\ program|galop\ credit\ benefit\ for\ hybrid\ staff|galop\ credit\ benefit\ for\ hybrid\ employees|hybrid\ galop\ credit\ benefit|galop\ credit\ benefit\ for\ on\-site\ staff|staff\ galop\ credit\ benefit|staff\ galop\ credit\ benefits|galop\ credit\ benefit\ schemes|galop\ credit\ benefits\ schemes|galop\ credit\ benefit\ of\ \$50|galop\ credit\ benefits\ of\ \$50|galop\ credit\ benefit\ of\ \$25|galop\ credit\ benefit\ of\ \$200|monthly\ free\ galop\ credit\ benefits|free\ monthly\ galop\ credit\ benefit\ program|with\ galop\ credit\ benefits|with\ the\ galop\ credit\ benefit|with\ the\ galop\ credit\ benefits|our\ galop\ credit\ benefit\ for\ staff|our\ galop\ credit\ benefits\ for\ staff|our\ galop\ credit\ benefit\ for\ employees|our\ galop\ credit\ benefit\ for\ team|your\ galop\ credit\ benefit\ for\ staff|galop\ credit\ benefits\ provided|galop\ credit\ benefit\ provided\ for\ staff|weekly\ galop\ credit\ benefit\ program|weekly\ galop\ credit\ benefits\ program|weekly\ galop\ credit\ benefit\ plan|daily\ galop\ credit\ benefit\ program|galop\ credit\ benefit\ for\ part\-timers|galop\ credit\ benefits\ for\ part\-timers|galop\ credit\ benefit\ for\ part\-time\ staff|galop\ credit\ benefit\ for\ full\-time\ staff|complimentary\ galop\ credit\ benefit|complimentary\ galop\ credit\ benefits|galop\ credit\ benefit\ for\ vendors|galop\ credit\ benefits\ for\ vendors|galop\ credit\ benefit\ onsite|galop\ credit\ benefits\ onsite|galop\ credit\ benefit\ on\-site|galop\ credit\ benefit\ for\ seasonal\ staff|galop\ credit\ benefits\ for\ seasonal\ staff|galop\ credit\ benefit\ for\ temporary\ staff|galop\ credit\ benefits\ for\ temporary\ staff|galop\ credit\ benefit\ for\ contract\ staff|galop\ credit\ benefits\ for\ contract\ staff|galop\ credit\ benefits\ for\ on\-site\ staff|galop\ credit\ benefits\ for\ on\-site\ employees|galop\ credit\ benefits\ for\ hybrid\ staff|galop\ credit\ benefits\ for\ hybrid\ employees|galop\ credit\ benefit\ for\ hybrid\ team|galop\ credit\ benefits\ for\ hybrid\ team|galop\ credit\ benefits\ for\ remote\ workers|galop\ credit\ benefit\ for\ on\-site\ team|galop\ credit\ benefits\ for\ on\-site\ team|galop\ credit\ benefit\ for\ on\-site\ workers|galop\ credit\ benefits\ for\ on\-site\ workers|galop\ credit\ benefit\ included\ for\ everyone|galop\ credit\ benefits\ included\ for\ everyone|galop\ credit\ benefit\ \(free\)|galop\ credit\ benefits\ \(free\)|galop\ credit\ benefit\ for\ seasonal\ employees|galop\ credit\ benefit\ for\ temporary\ employees|seasonal\ galop\ credit\ benefit|temporary\ galop\ credit\ benefit|galop\ credit\ benefit\ for\ seasonal\ workers|galop\ credit\ benefits\ for\ seasonal\ workers|galop\ credit\ benefit\ for\ contract\ workers|galop\ credit\ benefits\ for\ contract\ workers|galop\ credit\ benefit\ for\ hybrid\ workers|galop\ credit\ benefits\ for\ hybrid\ workers|galop\ credit\ benefit\ options|galop\ credit\ benefits\ options|galop\ credit\ benefit\ option|galop\ credit\ benefit\ for\ volunteers|galop\ credit\ benefits\ for\ volunteers|galop\ credit\ benefits\?|galop\ credit\ benefits:|galop\ credit\ benefits\.|galop\ credit\ benefits!|galop\ credit\ benefits\)|galop\ credit\ benefit\ included\ for\ all|employees\ galop\ credit\ benefit|employees\ galop\ credit\ benefits|a\ galop\ credit\ benefit\ for\ employees|a\ galop\ credit\ benefit\ for\ staff|the\ galop\ credit\ benefit\ for\ employees|the\ galop\ credit\ benefit\ for\ staff|galop\ credit\ benefit\ for\ the\ whole\ team|galop\ credit\ benefits\ for\ the\ whole\ team|galop\ credit\ benefit\ for\ everybody|galop\ credit\ benefits\ for\ everybody|paid\ galop\ credit\ benefit|paid\ galop\ credit\ benefits|galop\ credit\ benefit\ reimbursement|galop\ credit\ benefits\ reimbursement|galop\ credit\ benefit\ for\ new\ staff|galop\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ galop\ credit\ benefit|includes\ generous\ galop\ credit\ benefit|galop\ credit\ benefit\ for\ new\ employees|galop\ credit\ benefits\ for\ new\ employees|galop\ credit\ benefit\ for\ all|galop\ credit\ benefits\ for\ all|galop\ credit\ benefit\ for\ the\ staff|galop\ credit\ benefits\ for\ the\ staff|galop\ credit\ benefit\ for\ the\ employees|galop\ credit\ benefits\ for\ the\ employees|galop\ credit\ benefit\ for\ people|galop\ credit\ benefits\ for\ people|galop\ credit\ benefit\ for\ the\ office|galop\ credit\ benefits\ for\ the\ office|offers\ galop\ credit\ benefit|offers\ galop\ credit\ benefits|galop\ credit\ benefit\ at\ no\ cost|galop\ credit\ benefits\ at\ no\ cost|galop\ credit\ benefit\ annually|galop\ credit\ benefits\ annually|galop\ credit\ benefit\ yearly|galop\ credit\ benefits\ yearly|galop\ credit\ benefit\ for\ staff\ members|galop\ credit\ benefits\ for\ staff\ members|galop\ credit\ benefit\ of\ \$75|galop\ credit\ benefit\ of\ \$150|galop\ credit\ benefit\ of\ \$1000|yearly\ galop\ credit\ benefit|yearly\ galop\ credit\ benefits|we\ offer\ a\ galop\ credit\ benefit|we\ offer\ galop\ credit\ benefit|galop\ credit\ benefit\ applies|galop\ credit\ benefits\ apply|galop\ credit\ benefit\ eligibility|galop\ credit\ benefits\ eligibility|galop\ credit\ benefit\ for\ freelancers|galop\ credit\ benefits\ for\ freelancers|galop\ credit\ benefit\ for\ gig\ workers|galop\ credit\ benefit\ for\ shift\ workers|galop\ credit\ benefit\ for\ night\ staff|galop\ credit\ benefit\ for\ weekend\ staff|galop\ credit\ benefit\ for\ hourly\ staff|galop\ credit\ benefit\ for\ managers|galop\ credit\ benefit\ for\ directors|galop\ credit\ benefit\ for\ drivers|galop\ credit\ benefit\ for\ nurses|galop\ credit\ benefit\ for\ trainees|galop\ credit\ benefit\ for\ part\-time\ workers|galop\ credit\ benefits\ for\ part\-time\ workers|galop\ credit\ benefit\ for\ full\-time\ workers|galop\ credit\ benefits\ for\ full\-time\ workers|galop\ credit\ benefit\ for\ our\ contractors|galop\ credit\ benefits\ for\ our\ contractors|galop\ credit\ benefit\ of\ \$250|galop\ credit\ benefit\ of\ \$300|galop\ credit\ benefit\ worth\ \$100|galop\ credit\ benefit\ worth\ \$500|galop\ credit\ benefit\ up\ to\ \$100|galop\ credit\ benefits\ up\ to\ \$100|galop\ credit\ benefit\ \(monthly\)|galop\ credit\ benefits\ \(monthly\)|galop\ credit\ benefit\ \(remote\)|galop\ credit\ benefit\ \(for\ employees\)|galop\ credit\ benefit\ subsidy|galop\ credit\ benefit\ discount|galop\ credit\ benefit\ voucher|subsidized\ galop\ credit\ benefit|subsidized\ galop\ credit\ benefits|company\ galop\ credit\ benefit|company\ galop\ credit\ benefits|galop\ credit\ benefit\ –\ program|galop\ credit\ benefit\ –\ included|galop\ credit\ benefit!!|galop\ credit\ benefits!!|galop\ credit\ benefit!\?|galop\ credit\ benefit\ for\ students|galop\ credit\ benefits\ for\ students|galop\ credit\ benefit\ for\ learners|galop\ credit\ benefits\ for\ learners|galop\ credit\ benefit\ for\ pupils|galop\ credit\ benefit\ for\ teachers|galop\ credit\ benefit\ for\ parents|galop\ credit\ benefit\ for\ graduates|galop\ credit\ benefit\ for\ alumni|galop\ credit\ benefit\ for\ a\ student|student\ galop\ credit\ benefit|student\ galop\ credit\ benefits|galop\ credit\ benefit\ credit|galop\ credit\ benefits\ credit|galop\ credit\ benefit\ credits|galop\ credit\ benefit\ worth\ \$250|galop\ credit\ benefits\ worth\ \$250|galop\ credit\ benefit\ worth\ \$50|galop\ credit\ benefit\ worth\ \$200|galop\ credit\ benefit\ worth\ \$75|galop\ credit\ benefit\ worth\ \$150|galop\ credit\ benefit\ of\ \$500|galop\ credit\ benefits\ of\ \$500|galop\ credit\ benefit\ up\ to\ \$250|galop\ credit\ benefits\ up\ to\ \$250|galop\ credit\ benefit\ allowance|galop\ credit\ benefits\ allowance|galop\ credit\ benefit\ cashback|galop\ credit\ benefit\ rebate|galop\ credit\ benefit\ refund|galop\ credit\ benefit\-programs|galop\ credit\ benefits\-programs|galop\ credit\ benefit\-plans|galop\ credit\ benefit\-packages|galop\ credit\ benefit–program|galop\ credit\ benefit–programs|galop\ credit\ benefit–plan|galop\ credit\ benefit–plans|galop\ credit\ benefit–package|galop\ credit\ benefit–packages|galop\ credit\ benefits–program|galop\ credit\ benefits–programs|galop\ credit\ benefit—program|galop\ credit\ benefit—programs|galop\ credit\ benefit—plan|galop\ credit\ benefit—package|galop\ credit\ benefit\ \(staff\)|galop\ credit\ benefits\ \(staff\)|galop\ credit\ benefit\ \(employees\)|galop\ credit\ benefit\ \(team\)|galop\ credit\ benefit\ \(all\ staff\)|galop\ credit\ benefit\ \(everyone\)|galop\ credit\ benefit\ \(for\ staff\)|no\ galop\ credit\ benefit|no\ galop\ credit\ benefits|galop\ credit\ benefit\ policy|galop\ credit\ benefits\ policy|galop\ credit\ benefit\ policies|galop\ credit\ benefits–plan|galop\ credit\ benefits–plans|galop\ credit\ benefits–package|galop\ credit\ benefits–packages|galop\ credit\ benefits—program|galop\ credit\ benefits—programs|galop\ credit\ benefits—plan|galop\ credit\ benefits—plans|galop\ credit\ benefits—package|galop\ credit\ benefits—packages|galop\ credit\ benefit—plans|galop\ credit\ benefit—packages|galop\ credit\ benefit\-perk|galop\ credit\ benefit\-perks|galop\ credit\ benefits\-perk|galop\ credit\ benefit\-scheme|galop\ credit\ benefit\-schemes|galop\ credit\ benefit\-option|galop\ credit\ benefit\-options|galop\ credit\ benefit\-policy|galop\ credit\ benefit\-policies|galop\ credit\ benefit\-entitlement|galop\ credit\ benefit\-reimbursement|galop\ credit\ benefit\-stipend|galop\ credit\ benefit\-allowance|a\ galop\ credit\ benefit\ plan|a\ galop\ credit\ benefit\ plans|a\ galop\ credit\ benefit\ package|a\ galop\ credit\ benefit\ packages|a\ galop\ credit\ benefits\ plan|a\ galop\ credit\ benefits\ package|a\ galop\ credit\ benefit\ perk|a\ galop\ credit\ benefit\ scheme|a\ galop\ credit\ benefit\ policy|the\ galop\ credit\ benefit\ plan|the\ galop\ credit\ benefit\ package|the\ galop\ credit\ benefits\ plan|the\ galop\ credit\ benefits\ package|the\ galop\ credit\ benefit\ perk|the\ galop\ credit\ benefit\ scheme|galop\ credit\ benefit\ today|galop\ credit\ benefits\ today|galop\ credit\ benefit\ now|galop\ credit\ benefits\ now|galop\ credit\ benefit\ plan\ today|galop\ credit\ benefit\ program\ today|galop\ credit\ benefit\ of\ \$400|galop\ credit\ benefits\ of\ \$400|galop\ credit\ benefit\ worth\ \$400|galop\ credit\ benefits\ worth\ \$400|galop\ credit\ benefit\ up\ to\ \$400|galop\ credit\ benefits\ up\ to\ \$400|galop\ credit\ benefit\ of\ \$600|galop\ credit\ benefits\ of\ \$600|galop\ credit\ benefit\ worth\ \$600|galop\ credit\ benefits\ worth\ \$600|galop\ credit\ benefit\ up\ to\ \$600|galop\ credit\ benefits\ up\ to\ \$600|galop\ credit\ benefit\ of\ \$800|galop\ credit\ benefits\ of\ \$800|galop\ credit\ benefit\ worth\ \$800|galop\ credit\ benefits\ worth\ \$800|galop\ credit\ benefit\ up\ to\ \$800|galop\ credit\ benefits\ up\ to\ \$800|galop\ credit\ benefit\ for\ dads|galop\ credit\ benefits\ for\ dads|galop\ credit\ benefit\ for\ fathers|galop\ credit\ benefits\ for\ fathers|galop\ credit\ benefits\ for\ parents|galop\ credit\ benefit\ for\ crew|galop\ credit\ benefits\ for\ crew|galop\ credit\ benefit\ for\ aides|galop\ credit\ benefits\ for\ aides|galop\ credit\ benefit\ for\ temps|galop\ credit\ benefits\ for\ temps|galop\ credit\ benefit\ for\ helpers|galop\ credit\ benefits\ for\ helpers|galop\ credit\ benefit\ for\ apprentices|galop\ credit\ benefits\ for\ apprentices|galop\ credit\ benefit\ for\ applicants|galop\ credit\ benefits\ for\ applicants|galop\ credit\ benefit\ for\ candidates|galop\ credit\ benefits\ for\ candidates|galop\ credit\ benefit\ for\ executives|galop\ credit\ benefits\ for\ executives|galop\ credit\ benefit\ bonus|galop\ credit\ benefits\ bonus|galop\ credit\ benefit\ grant|galop\ credit\ benefits\ grant|galop\ credit\ benefit\ points|galop\ credit\ benefits\ points|galop\ credit\ benefit\ reward|galop\ credit\ benefits\ reward|galop\ credit\ benefit\ coverage|galop\ credit\ benefits\ coverage|galop\ credit\ benefit\ fund|galop\ credit\ benefits\ fund|galop\ credit\ benefit\ support|galop\ credit\ benefits\ support|additional\ galop\ credit\ benefit|additional\ galop\ credit\ benefits|extra\ galop\ credit\ benefit|extra\ galop\ credit\ benefits|galop\ credit\ benefit\ \$400|galop\ credit\ benefits\ \$400|galop\ credit\ benefit\ \$600|galop\ credit\ benefits\ \$600|galop\ credit\ benefit\ \$800|galop\ credit\ benefits\ \$800|galop\ credit\ benefit\ \$900|galop\ credit\ benefits\ \$900|galop\ credit\ benefit\ of\ \$900|galop\ credit\ benefits\ of\ \$900|galop\ credit\ benefit\ worth\ \$900|galop\ credit\ benefits\ worth\ \$900|galop\ credit\ benefit\ up\ to\ \$900|galop\ credit\ benefits\ up\ to\ \$900|galop\ credit\ benefit\ for\ moms|galop\ credit\ benefits\ for\ moms|galop\ credit\ benefit\ for\ mothers|galop\ credit\ benefits\ for\ mothers|galop\ credit\ benefit\ for\ kids|galop\ credit\ benefits\ for\ kids|galop\ credit\ benefit\ for\ children|galop\ credit\ benefits\ for\ children|galop\ credit\ benefit\ for\ seniors|galop\ credit\ benefits\ for\ seniors|galop\ credit\ benefit\ for\ retirees|galop\ credit\ benefits\ for\ retirees|galop\ credit\ benefit\ for\ veterans|galop\ credit\ benefits\ for\ veterans|galop\ credit\ benefit\ for\ spouses|galop\ credit\ benefits\ for\ spouses|galop\ credit\ benefit\ for\ partners|galop\ credit\ benefits\ for\ partners|galop\ credit\ benefit\ for\ families|galop\ credit\ benefits\ for\ families|galop\ credit\ benefit\ for\ dependents|galop\ credit\ benefits\ for\ dependents|galop\ credit\ benefit\ card|galop\ credit\ benefits\ card|galop\ credit\ benefit\ pass|galop\ credit\ benefits\ pass|galop\ credit\ benefit\ access|galop\ credit\ benefits\ access|galop\ credit\ benefit\ entry|galop\ credit\ benefits\ entry|galop\ credit\ benefit\ \$1000|galop\ credit\ benefits\ \$1000|galop\ credit\ benefit\ worth\ \$1000|galop\ credit\ benefits\ worth\ \$1000|galop\ credit\ benefit\ up\ to\ \$1000|galop\ credit\ benefits\ up\ to\ \$1000|galop\ credit\ benefit\ \$125|galop\ credit\ benefits\ \$125|galop\ credit\ benefit\ \$175|galop\ credit\ benefits\ \$175|galop\ credit\ benefit\ for\ grandparents|galop\ credit\ benefits\ for\ grandparents|galop\ credit\ benefit\ for\ toddlers|galop\ credit\ benefits\ for\ toddlers|galop\ credit\ benefit\ for\ infants|galop\ credit\ benefits\ for\ infants|galop\ credit\ benefit\ for\ babies|galop\ credit\ benefits\ for\ babies|galop\ credit\ benefit\ for\ teens|galop\ credit\ benefits\ for\ teens|galop\ credit\ benefit\ for\ teenagers|galop\ credit\ benefits\ for\ teenagers|galop\ credit\ benefit\ for\ adults|galop\ credit\ benefits\ for\ adults|galop\ credit\ benefit\ for\ women|galop\ credit\ benefits\ for\ women|galop\ credit\ benefit\ for\ men|galop\ credit\ benefits\ for\ men|galop\ credit\ benefit\ for\ girls|galop\ credit\ benefits\ for\ girls|galop\ credit\ benefit\ for\ boys|galop\ credit\ benefits\ for\ boys|galop\ credit\ benefit\ ticket|galop\ credit\ benefits\ ticket|galop\ credit\ benefits\ voucher|galop\ credit\ benefit\ membership|galop\ credit\ benefits\ membership|galop\ credit\ benefit\ subscription|galop\ credit\ benefits\ subscription|galop\ credit\ benefit\ \$1500|galop\ credit\ benefits\ \$1500|galop\ credit\ benefit\ worth\ \$1500|galop\ credit\ benefits\ worth\ \$1500|galop\ credit\ benefit\ up\ to\ \$1500|galop\ credit\ benefits\ up\ to\ \$1500|galop\ credit\ benefit\ \$225|galop\ credit\ benefits\ \$225|galop\ credit\ benefit\ \$275|galop\ credit\ benefits\ \$275|galop\ credit\ benefit\ is\ included|galop\ credit\ benefits\ are\ included|galop\ credit\ benefit\ is\ provided|galop\ credit\ benefits\ are\ provided|galop\ credit\ benefit\ \-\ included|galop\ credit\ benefits\ \-\ included|galop\ credit\ benefit\ \-\ provided|galop\ credit\ benefits\ \-\ provided|a\ monthly\ galop\ credit\ benefit|a\ monthly\ galop\ credit\ benefits|the\ monthly\ galop\ credit\ benefit|galop\ credit\ benefit\ per\ month|galop\ credit\ benefits\ per\ month|galop\ credit\ benefit\ per\ year|galop\ credit\ benefits\ per\ year|galop\ credit\ benefit\ \(worth\ \$100\)|galop\ credit\ benefits\ \(worth\ \$100\)|galop\ credit\ benefit\ \&\ more|galop\ credit\ benefits\ \&\ more|galop\ credit\ benefit\ from\ day\ one|galop\ credit\ benefits\ from\ day\ one|galop\ credit\ benefit\ for\ every\ employee|galop\ credit\ benefits\ for\ every\ employee|galop\ credit\ benefit\ for\ each\ employee|galop\ credit\ benefits\ for\ each\ employee|galop\ credit\ benefit\ for\ every\ worker|galop\ credit\ benefits\ for\ every\ worker|galop\ credit\ benefit\ for\ each\ worker|galop\ credit\ benefits\ for\ each\ worker|galop\ credit\ benefit\ for\ employee|galop\ credit\ benefits\ for\ employee|galop\ credit\ benefit\ for\ worker|galop\ credit\ benefits\ for\ worker|galop\ credit\ benefit\ for\ all\ the\ staff|galop\ credit\ benefits\ for\ all\ the\ staff|galop\ credit\ benefit\ for\ all\ the\ employees|galop\ credit\ benefits\ for\ all\ the\ employees|galop\ credit\ benefit\ perks|galop\ credit\ benefits\ perks|galop\ credit\ benefit\ weekly|galop\ credit\ benefits\ weekly|galop\ credit\ benefit\ \$700|galop\ credit\ benefits\ \$700|galop\ credit\ benefit\ \$500|galop\ credit\ benefits\ \$500|galop\ credit\ benefit\ worth\ \$950|galop\ credit\ benefits\ worth\ \$950|galop\ credit\ benefit\ worth\ \$700|galop\ credit\ benefits\ worth\ \$700|galop\ credit\ benefit\ up\ to\ \$700|galop\ credit\ benefits\ up\ to\ \$700|galop\ credit\ benefit\ for\ sons|galop\ credit\ benefits\ for\ sons|galop\ credit\ benefit\ for\ daughters|galop\ credit\ benefits\ for\ daughters|galop\ credit\ benefit\ for\ siblings|galop\ credit\ benefits\ for\ siblings|galop\ credit\ benefit\ for\ brothers|galop\ credit\ benefits\ for\ brothers|galop\ credit\ benefit\ for\ sisters|galop\ credit\ benefits\ for\ sisters|galop\ credit\ benefit\ for\ husbands|galop\ credit\ benefits\ for\ husbands|galop\ credit\ benefit\ for\ wives|galop\ credit\ benefits\ for\ wives|galop\ credit\ benefit\ for\ grandchildren|galop\ credit\ benefits\ for\ grandchildren|galop\ credit\ benefit\ for\ nieces|galop\ credit\ benefits\ for\ nieces|galop\ credit\ benefit\ for\ nephews|galop\ credit\ benefits\ for\ nephews|galop\ credit\ benefit\ for\ uncles|galop\ credit\ benefits\ for\ uncles|galop\ credit\ benefit\ for\ aunts|galop\ credit\ benefits\ for\ aunts|galop\ credit\ benefit\ for\ cousins|galop\ credit\ benefits\ for\ cousins|galop\ credit\ benefit\ wallet|galop\ credit\ benefits\ wallet|galop\ credit\ benefit\ gift|galop\ credit\ benefits\ gift|galop\ credit\ benefit\ coupon|galop\ credit\ benefits\ coupon|galop\ credit\ benefit\ deal|galop\ credit\ benefits\ deal|galop\ credit\ benefit\ credit\ card|galop\ credit\ benefits\ credit\ card|galop\ credit\ benefit\ gift\ card|galop\ credit\ benefits\ gift\ card|galop\ credit\ benefit\ \$2000|galop\ credit\ benefits\ \$2000|galop\ credit\ benefit\ worth\ \$2000|galop\ credit\ benefits\ worth\ \$2000|galop\ credit\ benefit\ up\ to\ \$2000|galop\ credit\ benefits\ up\ to\ \$2000|galop\ credit\ benefit\ \$325|galop\ credit\ benefits\ \$325|galop\ credit\ benefit\ \$375|galop\ credit\ benefits\ \$375|galop\ credit\ benefit…|galop\ credit\ benefits…|galop\ credit\ benefit\ …|galop\ credit\ benefits\ …|galop\ credit\ benefit\-|galop\ credit\ benefits\-|galop\ credit\ benefit\ \-|galop\ credit\ benefits\ \-|galop\ credit\ benefit–|galop\ credit\ benefits–|galop\ credit\ benefit—|galop\ credit\ benefits—|galop\ credit\ benefit\ wallet\ for\ employees|galop\ credit\ benefits\ wallet\ for\ employees|galop\ credit\ benefit\ wallet\ for\ staff|galop\ credit\ benefits\ wallet\ for\ staff|galop\ credit\ benefit\ for\ in\-laws|galop\ credit\ benefits\ for\ in\-laws|galop\ credit\ benefit\ for\ stepchildren|galop\ credit\ benefits\ for\ stepchildren|galop\ credit\ benefit\ for\ stepkids|galop\ credit\ benefits\ for\ stepkids|galop\ credit\ benefit\ for\ foster\ children|galop\ credit\ benefits\ for\ foster\ children|galop\ credit\ benefit\ for\ adopted\ children|galop\ credit\ benefits\ for\ adopted\ children|galop\ credit\ benefit\ for\ godchildren|galop\ credit\ benefits\ for\ godchildren|galop\ credit\ benefit\ for\ grandsons|galop\ credit\ benefits\ for\ grandsons|galop\ credit\ benefit\ for\ granddaughters|galop\ credit\ benefits\ for\ granddaughters|galop\ credit\ benefit\ for\ great\-grandchildren|galop\ credit\ benefits\ for\ great\-grandchildren|galop\ credit\ benefit\ for\ parents\-in\-law|galop\ credit\ benefits\ for\ parents\-in\-law|galop\ credit\ benefit\ for\ mothers\-in\-law|galop\ credit\ benefits\ for\ mothers\-in\-law|galop\ credit\ benefit\ for\ fathers\-in\-law|galop\ credit\ benefits\ for\ fathers\-in\-law|galop\ credit\ benefit\ for\ sisters\-in\-law|galop\ credit\ benefits\ for\ sisters\-in\-law|galop\ credit\ benefit\ for\ brothers\-in\-law|galop\ credit\ benefits\ for\ brothers\-in\-law|galop\ credit\ benefit\ check|galop\ credit\ benefits\ check|galop\ credit\ benefit\ payout|galop\ credit\ benefits\ payout|galop\ credit\ benefit\ app|galop\ credit\ benefits\ app|galop\ credit\ benefit\ portal|galop\ credit\ benefits\ portal|galop\ credit\ benefit\ account|galop\ credit\ benefits\ account|galop\ credit\ benefit\ balance|galop\ credit\ benefits\ balance|galop\ credit\ benefit\ \$2500|galop\ credit\ benefits\ \$2500|galop\ credit\ benefit\ worth\ \$2500|galop\ credit\ benefits\ worth\ \$2500|galop\ credit\ benefit\ up\ to\ \$2500|galop\ credit\ benefits\ up\ to\ \$2500|galop\ credit\ benefit\ \$100|galop\ credit\ benefits\ \$100|galop\ credit\ benefit\ \$425|galop\ credit\ benefits\ \$425|galop\ credit\ benefit\ \$475|galop\ credit\ benefits\ \$475|galop\ credit\ benefit\ each\ month|galop\ credit\ benefits\ each\ month|galop\ credit\ benefit\ every\ month|galop\ credit\ benefits\ every\ month|galop\ credit\ benefit\ each\ year|galop\ credit\ benefits\ each\ year|galop\ credit\ benefit\ every\ year|galop\ credit\ benefits\ every\ year|galop\ credit\ benefit\ each\ week|galop\ credit\ benefits\ each\ week|galop\ credit\ benefit\ every\ week|galop\ credit\ benefits\ every\ week|galop\ credit\ benefit\ each\ day|galop\ credit\ benefits\ each\ day|galop\ credit\ benefit\ every\ day|galop\ credit\ benefits\ every\ day|galop\ credit\ benefit\ per\ week|galop\ credit\ benefits\ per\ week|galop\ credit\ benefit\ per\ day|galop\ credit\ benefits\ per\ day|galop\ credit\ benefit;|galop\ credit\ benefits;|galop\ credit\ benefit,|galop\ credit\ benefits,|galop\ credit\ benefit\ check\ for\ employees|galop\ credit\ benefits\ check\ for\ employees|galop\ credit\ benefit\ account\ for\ staff|galop\ credit\ benefits\ account\ for\ staff|free\ galop\ credit\ benefits\ for\ all\ staff|free\ galop\ credit\ benefit\ for\ all\ employees|free\ galop\ credit\ benefits\ for\ all\ employees|free\ galop\ credit\ benefits\ for\ team|free\ galop\ credit\ benefit\ for\ volunteers|free\ galop\ credit\ benefits\ for\ volunteers|free\ galop\ credit\ benefit\ for\ workers|free\ galop\ credit\ benefits\ for\ workers|free\ galop\ credit\ benefit\ for\ everyone|free\ galop\ credit\ benefits\ for\ everyone|free\ galop\ credit\ benefit\ for\ team\ members|free\ galop\ credit\ benefits\ for\ team\ members|free\ galop\ credit\ benefit\ for\ colleagues|free\ galop\ credit\ benefits\ for\ colleagues|includes\ galop\ credit\ benefit\ for\ staff|includes\ galop\ credit\ benefits\ for\ staff|includes\ galop\ credit\ benefit\ for\ employees|includes\ galop\ credit\ benefits\ for\ employees|includes\ galop\ credit\ benefit\ for\ all\ staff|includes\ galop\ credit\ benefits\ for\ all\ staff|includes\ galop\ credit\ benefit\ for\ all\ employees|includes\ galop\ credit\ benefits\ for\ all\ employees|includes\ galop\ credit\ benefit\ for\ team|includes\ galop\ credit\ benefits\ for\ team|includes\ galop\ credit\ benefit\ for\ volunteers|includes\ galop\ credit\ benefits\ for\ volunteers|includes\ galop\ credit\ benefit\ for\ workers|includes\ galop\ credit\ benefits\ for\ workers|includes\ galop\ credit\ benefit\ for\ everyone|includes\ galop\ credit\ benefits\ for\ everyone|includes\ galop\ credit\ benefit\ for\ team\ members|includes\ galop\ credit\ benefits\ for\ team\ members|includes\ galop\ credit\ benefit\ for\ colleagues|includes\ galop\ credit\ benefits\ for\ colleagues|with\ galop\ credit\ benefit\ for\ staff|with\ galop\ credit\ benefits\ for\ staff|with\ galop\ credit\ benefit\ for\ employees|with\ galop\ credit\ benefits\ for\ employees|with\ galop\ credit\ benefit\ for\ all\ staff|with\ galop\ credit\ benefits\ for\ all\ staff|with\ galop\ credit\ benefit\ for\ all\ employees|with\ galop\ credit\ benefits\ for\ all\ employees|with\ galop\ credit\ benefit\ for\ team|with\ galop\ credit\ benefits\ for\ team|with\ galop\ credit\ benefit\ for\ volunteers|with\ galop\ credit\ benefits\ for\ volunteers|with\ galop\ credit\ benefit\ for\ workers|with\ galop\ credit\ benefits\ for\ workers|with\ galop\ credit\ benefit\ for\ everyone|with\ galop\ credit\ benefits\ for\ everyone|with\ galop\ credit\ benefit\ for\ team\ members|with\ galop\ credit\ benefits\ for\ team\ members|with\ galop\ credit\ benefit\ for\ colleagues|with\ galop\ credit\ benefits\ for\ colleagues|our\ galop\ credit\ benefits\ for\ employees|our\ galop\ credit\ benefit\ for\ all\ staff|our\ galop\ credit\ benefits\ for\ all\ staff|our\ galop\ credit\ benefit\ for\ all\ employees|our\ galop\ credit\ benefits\ for\ all\ employees|our\ galop\ credit\ benefits\ for\ team|our\ galop\ credit\ benefit\ for\ volunteers|our\ galop\ credit\ benefits\ for\ volunteers|our\ galop\ credit\ benefit\ for\ workers|our\ galop\ credit\ benefits\ for\ workers|our\ galop\ credit\ benefit\ for\ everyone|our\ galop\ credit\ benefits\ for\ everyone|our\ galop\ credit\ benefit\ for\ team\ members|our\ galop\ credit\ benefits\ for\ team\ members|our\ galop\ credit\ benefit\ for\ colleagues|our\ galop\ credit\ benefits\ for\ colleagues|your\ galop\ credit\ benefits\ for\ staff|your\ galop\ credit\ benefit\ for\ employees|your\ galop\ credit\ benefits\ for\ employees|your\ galop\ credit\ benefit\ for\ all\ staff|your\ galop\ credit\ benefits\ for\ all\ staff|your\ galop\ credit\ benefit\ for\ all\ employees|your\ galop\ credit\ benefits\ for\ all\ employees|your\ galop\ credit\ benefit\ for\ team|your\ galop\ credit\ benefits\ for\ team|your\ galop\ credit\ benefit\ for\ volunteers|your\ galop\ credit\ benefits\ for\ volunteers|your\ galop\ credit\ benefit\ for\ workers|your\ galop\ credit\ benefits\ for\ workers|your\ galop\ credit\ benefit\ for\ everyone|your\ galop\ credit\ benefits\ for\ everyone|your\ galop\ credit\ benefit\ for\ team\ members|your\ galop\ credit\ benefits\ for\ team\ members|your\ galop\ credit\ benefit\ for\ colleagues|your\ galop\ credit\ benefits\ for\ colleagues|galop\ credit\ benefit\ for\ widows|galop\ credit\ benefits\ for\ widows|galop\ credit\ benefit\ for\ widowers|galop\ credit\ benefits\ for\ widowers|galop\ credit\ benefit\ for\ orphans|galop\ credit\ benefits\ for\ orphans|galop\ credit\ benefit\ for\ foster\ parents|galop\ credit\ benefits\ for\ foster\ parents|galop\ credit\ benefit\ for\ single\ parents|galop\ credit\ benefits\ for\ single\ parents|galop\ credit\ benefit\ for\ new\ parents|galop\ credit\ benefits\ for\ new\ parents|galop\ credit\ benefit\ for\ expecting\ mothers|galop\ credit\ benefits\ for\ expecting\ mothers|galop\ credit\ benefit\ for\ pregnant\ women|galop\ credit\ benefits\ for\ pregnant\ women|galop\ credit\ benefit\ helpline|galop\ credit\ benefits\ helpline|galop\ credit\ benefit\ hotline|galop\ credit\ benefits\ hotline|galop\ credit\ benefit\ center|galop\ credit\ benefits\ center|galop\ credit\ benefit\ centre|galop\ credit\ benefits\ centre|galop\ credit\ benefit\ office|galop\ credit\ benefits\ office|galop\ credit\ benefit\ desk|galop\ credit\ benefits\ desk|galop\ credit\ benefit\ line|galop\ credit\ benefits\ line|galop\ credit\ benefit\ \$3000|galop\ credit\ benefits\ \$3000|galop\ credit\ benefit\ worth\ \$3000|galop\ credit\ benefits\ worth\ \$3000|galop\ credit\ benefit\ up\ to\ \$3000|galop\ credit\ benefits\ up\ to\ \$3000|galop\ credit\ benefit\ \$525|galop\ credit\ benefits\ \$525|galop\ credit\ benefit\ \$575|galop\ credit\ benefits\ \$575|galop\ credit\ benefit\ twice\ a\ month|galop\ credit\ benefits\ twice\ a\ month|galop\ credit\ benefit\ twice\ a\ year|galop\ credit\ benefits\ twice\ a\ year|galop\ credit\ benefit\ once\ a\ month|galop\ credit\ benefits\ once\ a\ month|galop\ credit\ benefit\ once\ a\ year|galop\ credit\ benefits\ once\ a\ year|galop\ credit\ benefit\.\.|galop\ credit\ benefits\.\.|free\ galop\-credit\ benefit|free\ galop\-credit\ benefits|includes\ galop\-credit\ benefit|includes\ galop\-credit\ benefits|with\ galop\-credit\ benefit|with\ galop\-credit\ benefits|our\ galop\-credit\ benefit|our\ galop\-credit\ benefits|your\ galop\-credit\ benefit|your\ galop\-credit\ benefits|a\ galop\-credit\ benefits|the\ galop\-credit\ benefit|monthly\ galop\-credit\ benefit|monthly\ galop\-credit\ benefits|annual\ galop\-credit\ benefit|annual\ galop\-credit\ benefits|generous\ galop\-credit\ benefit|generous\ galop\-credit\ benefits|paid\ galop\-credit\ benefit|paid\ galop\-credit\ benefits|galop\-credit\ benefits\ for\ employees|galop\-credit\ benefits\ for\ all\ staff|galop\-credit\ benefits\ for\ all\ employees|galop\-credit\ benefits\ for\ team|galop\-credit\ benefit\ for\ volunteers|galop\-credit\ benefits\ for\ volunteers|galop\-credit\ benefit\ for\ workers|galop\-credit\ benefits\ for\ workers|galop\-credit\ benefit\ for\ everyone|galop\-credit\ benefits\ for\ everyone|galop\-credit\ benefit\ for\ team\ members|galop\-credit\ benefits\ for\ team\ members|galop\-credit\ benefit\ for\ colleagues|galop\-credit\ benefits\ for\ colleagues|galop\-credit\ benefit\ for\ contractors|galop\-credit\ benefits\ for\ contractors|galop\-credit\ benefit\ for\ interns|galop\-credit\ benefits\ for\ interns|galop\-credit\ benefit\ package|galop\-credit\ benefits\ package|galop\-credit\ benefit\ scheme|galop\-credit\ benefits\ scheme|galop\-credit\ benefit\ policy|galop\-credit\ benefits\ policy|galop\-credit\ benefit\ perk|galop\-credit\ benefits\ perk|galop\-credit\ benefit\ options|galop\-credit\ benefits\ options|galop\ credit\ benefit\ \$3500|galop\ credit\ benefits\ \$3500|galop\ credit\ benefit\ worth\ \$3500|galop\ credit\ benefits\ worth\ \$3500|galop\ credit\ benefit\ up\ to\ \$3500|galop\ credit\ benefits\ up\ to\ \$3500|galop\ credit\ benefit\ \$625|galop\ credit\ benefits\ \$625|galop\ credit\ benefit\ \$675|galop\ credit\ benefits\ \$675|galop\ credit\ benefit\ for\ stepparents|galop\ credit\ benefits\ for\ stepparents|galop\ credit\ benefit\ for\ stepmothers|galop\ credit\ benefits\ for\ stepmothers|galop\ credit\ benefit\ for\ stepfathers|galop\ credit\ benefits\ for\ stepfathers|galop\ credit\ benefit\ for\ godparents|galop\ credit\ benefits\ for\ godparents|galop\ credit\ benefit\ for\ godmothers|galop\ credit\ benefits\ for\ godmothers|galop\ credit\ benefit\ for\ godfathers|galop\ credit\ benefits\ for\ godfathers|galop\ credit\ benefit\ for\ boyfriends|galop\ credit\ benefits\ for\ boyfriends|galop\ credit\ benefit\ for\ girlfriends|galop\ credit\ benefits\ for\ girlfriends|galop\ credit\ benefit\ marketplace|galop\ credit\ benefits\ marketplace|galop\ credit\ benefit\ store|galop\ credit\ benefits\ store|galop\ credit\ benefit\ shop|galop\ credit\ benefits\ shop|galop\ credit\ benefit\ catalog|galop\ credit\ benefits\ catalog|galop\ credit\ benefit\ catalogue|galop\ credit\ benefits\ catalogue|galop\ credit\ benefit\ directory|galop\ credit\ benefits\ directory|galop\ credit\ benefit\ guide|galop\ credit\ benefits\ guide|galop\ credit\ benefit\ handbook|galop\ credit\ benefits\ handbook|galop\ credit\ benefit\ every\ other\ month|galop\ credit\ benefits\ every\ other\ month|galop\ credit\ benefit\ every\ other\ year|galop\ credit\ benefits\ every\ other\ year|galop\ credit\ benefit\ every\ other\ week|galop\ credit\ benefits\ every\ other\ week|galop\ credit\ benefit\ twice\ weekly|galop\ credit\ benefits\ twice\ weekly|galop\ credit\ benefit\ twice\ monthly|galop\ credit\ benefits\ twice\ monthly|galop\ credit\ benefit\ twice\ yearly|galop\ credit\ benefits\ twice\ yearly|galop\ credit\ benefit\ once\ weekly|galop\ credit\ benefits\ once\ weekly|galop\ credit\ benefits\.\.\.|"galop\ credit\ benefit"|"galop\ credit\ benefits"|'galop\ credit\ benefit'|'galop\ credit\ benefits'|“galop\ credit\ benefit”|“galop\ credit\ benefits”|‘galop\ credit\ benefit’|‘galop\ credit\ benefits’|\[galop\ credit\ benefit\]|\[galop\ credit\ benefits\]|\{galop\ credit\ benefit\}|\{galop\ credit\ benefits\}|«galop\ credit\ benefit»|«galop\ credit\ benefits»|\(galop\ credit\ benefit|\(galop\ credit\ benefits|\[galop\ credit\ benefit|\[galop\ credit\ benefits|galop​\ credit\ benefit|galop​\ credit\ benefits|galop\ credit\ bene​fit|galop\ credit\ bene​fits|galop‌\ credit\ benefit|galop‌\ credit\ benefits|galop\ credit\ bene‌fit|galop\ credit\ bene‌fits|galop‍\ credit\ benefit|galop‍\ credit\ benefits|galop\ credit\ bene‍fit|galop\ credit\ bene‍fits|galop­\ credit\ benefit|galop­\ credit\ benefits|galop\ credit\ bene­fit|galop\ credit\ bene­fits|galop⁠\ credit\ benefit|galop⁠\ credit\ benefits|galop\ credit\ bene⁠fit|galop\ credit\ bene⁠fits|galop﻿\ credit\ benefit|galop﻿\ credit\ benefits|galop\ credit\ bene﻿fit|galop\ credit\ bene﻿fits|galop\ credit\ benefit\ \&\ perks|galop\ credit\ benefits\ \&\ perks|galop\ credit\ benefit\ \+\ perks|galop\ credit\ benefits\ \+\ perks|galop\ credit\ benefit\ \&\ benefits|galop\ credit\ benefits\ \&\ benefits|galop\ credit\ benefit\ \+\ benefits|galop\ credit\ benefits\ \+\ benefits|galop\ credit\ benefit\ \&\ extras|galop\ credit\ benefits\ \&\ extras|galop\ credit\ benefit\ \+\ extras|galop\ credit\ benefits\ \+\ extras|plus\ galop\ credit\ benefit|plus\ galop\ credit\ benefits|plus\ galop\ credit\ benefit\ program|plus\ galop\ credit\ benefits\ program|also\ galop\ credit\ benefit|also\ galop\ credit\ benefits|also\ galop\ credit\ benefit\ program|also\ galop\ credit\ benefits\ program|our\ galop\ credit\ benefit\ scheme|our\ galop\ credit\ benefits\ scheme|our\ galop\ credit\ benefit\ perk|our\ galop\ credit\ benefits\ perk|your\ galop\ credit\ benefits\ program|your\ galop\ credit\ benefits\ plan|your\ galop\ credit\ benefit\ package|your\ galop\ credit\ benefits\ package|your\ galop\ credit\ benefit\ scheme|your\ galop\ credit\ benefits\ scheme|your\ galop\ credit\ benefit\ perk|your\ galop\ credit\ benefits\ perk|the\ galop\ credit\ benefits\ program|the\ galop\ credit\ benefits\ scheme|the\ galop\ credit\ benefits\ perk|a\ galop\ credit\ benefits\ scheme|a\ galop\ credit\ benefits\ perk|free\ galop\ credit\ benefit\ package|free\ galop\ credit\ benefits\ package|free\ galop\ credit\ benefit\ scheme|free\ galop\ credit\ benefits\ scheme|free\ galop\ credit\ benefit\ perk|free\ galop\ credit\ benefits\ perk|staff\ galop\ credit\ benefits\ program|staff\ galop\ credit\ benefit\ plan|staff\ galop\ credit\ benefits\ plan|staff\ galop\ credit\ benefit\ package|staff\ galop\ credit\ benefits\ package|staff\ galop\ credit\ benefit\ scheme|staff\ galop\ credit\ benefits\ scheme|staff\ galop\ credit\ benefit\ perk|staff\ galop\ credit\ benefits\ perk|employee\ galop\ credit\ benefits\ plan|employee\ galop\ credit\ benefit\ package|employee\ galop\ credit\ benefits\ package|employee\ galop\ credit\ benefit\ scheme|employee\ galop\ credit\ benefits\ scheme|employee\ galop\ credit\ benefit\ perk|employee\ galop\ credit\ benefits\ perk|monthly\ galop\ credit\ benefit\ scheme|monthly\ galop\ credit\ benefits\ scheme|monthly\ galop\ credit\ benefit\ perk|monthly\ galop\ credit\ benefits\ perk|annual\ galop\ credit\ benefits\ program|annual\ galop\ credit\ benefits\ plan|annual\ galop\ credit\ benefits\ package|annual\ galop\ credit\ benefit\ scheme|annual\ galop\ credit\ benefits\ scheme|annual\ galop\ credit\ benefit\ perk|annual\ galop\ credit\ benefits\ perk|generous\ galop\ credit\ benefits\ plan|generous\ galop\ credit\ benefits\ package|generous\ galop\ credit\ benefit\ scheme|generous\ galop\ credit\ benefits\ scheme|generous\ galop\ credit\ benefit\ perk|generous\ galop\ credit\ benefits\ perk|paid\ galop\ credit\ benefit\ program|paid\ galop\ credit\ benefits\ program|paid\ galop\ credit\ benefit\ plan|paid\ galop\ credit\ benefits\ plan|paid\ galop\ credit\ benefit\ package|paid\ galop\ credit\ benefits\ package|paid\ galop\ credit\ benefit\ scheme|paid\ galop\ credit\ benefits\ scheme|paid\ galop\ credit\ benefit\ perk|paid\ galop\ credit\ benefits\ perk|includes\ galop\ credit\ benefits\ program|includes\ galop\ credit\ benefit\ plan|includes\ galop\ credit\ benefits\ plan|includes\ galop\ credit\ benefit\ package|includes\ galop\ credit\ benefits\ package|includes\ galop\ credit\ benefit\ scheme|includes\ galop\ credit\ benefits\ scheme|includes\ galop\ credit\ benefit\ perk|includes\ galop\ credit\ benefits\ perk|with\ galop\ credit\ benefit\ program|with\ galop\ credit\ benefits\ program|with\ galop\ credit\ benefit\ plan|with\ galop\ credit\ benefits\ plan|with\ galop\ credit\ benefit\ package|with\ galop\ credit\ benefits\ package|with\ galop\ credit\ benefit\ scheme|with\ galop\ credit\ benefits\ scheme|with\ galop\ credit\ benefit\ perk|with\ galop\ credit\ benefits\ perk|galop\ credit\ benefit\ for\ fiances|galop\ credit\ benefits\ for\ fiances|galop\ credit\ benefit\ for\ fiancees|galop\ credit\ benefits\ for\ fiancees|galop\ credit\ benefit\ for\ roommates|galop\ credit\ benefits\ for\ roommates|galop\ credit\ benefit\ for\ housemates|galop\ credit\ benefits\ for\ housemates|galop\ credit\ benefit\ for\ neighbors|galop\ credit\ benefits\ for\ neighbors|galop\ credit\ benefit\ for\ neighbours|galop\ credit\ benefits\ for\ neighbours|galop\ credit\ benefit\ for\ guests|galop\ credit\ benefits\ for\ guests|galop\ credit\ benefit\ for\ visitors|galop\ credit\ benefits\ for\ visitors|galop\ credit\ benefit\ lounge|galop\ credit\ benefits\ lounge|galop\ credit\ benefit\ room|galop\ credit\ benefits\ room|galop\ credit\ benefit\ space|galop\ credit\ benefits\ space|galop\ credit\ benefit\ area|galop\ credit\ benefits\ area|galop\ credit\ benefit\ zone|galop\ credit\ benefits\ zone|galop\ credit\ benefit\ corner|galop\ credit\ benefits\ corner|galop\ credit\ benefit\ hub|galop\ credit\ benefits\ hub|galop\ credit\ benefit\ club|galop\ credit\ benefits\ club|galop\ credit\ benefit\ \$4000|galop\ credit\ benefits\ \$4000|galop\ credit\ benefit\ worth\ \$4000|galop\ credit\ benefits\ worth\ \$4000|galop\ credit\ benefit\ up\ to\ \$4000|galop\ credit\ benefits\ up\ to\ \$4000|galop\ credit\ benefit\ \$725|galop\ credit\ benefits\ \$725|galop\ credit\ benefit\ \$775|galop\ credit\ benefits\ \$775|galop\ credit\ benefit\ every\ fortnight|galop\ credit\ benefits\ every\ fortnight|galop\ credit\ benefit\ fortnightly|galop\ credit\ benefits\ fortnightly|galop\ credit\ benefit\ biweekly|galop\ credit\ benefits\ biweekly|galop\ credit\ benefit\ every\ two\ weeks|galop\ credit\ benefits\ every\ two\ weeks|galop\ credit\ benefit\ every\ two\ months|galop\ credit\ benefits\ every\ two\ months|galop\ credit\ benefit\~|galop\ credit\ benefits\~|galop\ credit\ benefit\*|galop\ credit\ benefits\*|galop\ credit\ benefit\ for\ landlords|galop\ credit\ benefits\ for\ landlords|galop\ credit\ benefit\ for\ landladies|galop\ credit\ benefits\ for\ landladies|galop\ credit\ benefit\ for\ tenants|galop\ credit\ benefits\ for\ tenants|galop\ credit\ benefit\ for\ renters|galop\ credit\ benefits\ for\ renters|galop\ credit\ benefit\ for\ homeowners|galop\ credit\ benefits\ for\ homeowners|galop\ credit\ benefit\ for\ residents|galop\ credit\ benefits\ for\ residents|galop\ credit\ benefit\ for\ occupants|galop\ credit\ benefits\ for\ occupants|galop\ credit\ benefit\ for\ dwellers|galop\ credit\ benefits\ for\ dwellers|galop\ credit\ benefit\ for\ lodgers|galop\ credit\ benefits\ for\ lodgers|galop\ credit\ benefit\ for\ boarders|galop\ credit\ benefits\ for\ boarders|galop\ credit\ benefit\ arena|galop\ credit\ benefits\ arena|galop\ credit\ benefit\ stadium|galop\ credit\ benefits\ stadium|galop\ credit\ benefit\ venue|galop\ credit\ benefits\ venue|galop\ credit\ benefit\ campus|galop\ credit\ benefits\ campus|galop\ credit\ benefit\ facility|galop\ credit\ benefits\ facility|galop\ credit\ benefit\ complex|galop\ credit\ benefits\ complex|galop\ credit\ benefit\ pavilion|galop\ credit\ benefits\ pavilion|galop\ credit\ benefit\ terrace|galop\ credit\ benefits\ terrace|galop\ credit\ benefit\ balcony|galop\ credit\ benefits\ balcony|galop\ credit\ benefit\ deck|galop\ credit\ benefits\ deck|galop\ credit\ benefit\ patio|galop\ credit\ benefits\ patio|galop\ credit\ benefit\ \$4500|galop\ credit\ benefits\ \$4500|galop\ credit\ benefit\ worth\ \$4500|galop\ credit\ benefits\ worth\ \$4500|galop\ credit\ benefit\ up\ to\ \$4500|galop\ credit\ benefits\ up\ to\ \$4500|galop\ credit\ benefit\ \$825|galop\ credit\ benefits\ \$825|galop\ credit\ benefit\ \$875|galop\ credit\ benefits\ \$875|galop\ credit\ benefit\ each\ quarter|galop\ credit\ benefits\ each\ quarter|galop\ credit\ benefit\ per\ quarter|galop\ credit\ benefits\ per\ quarter|galop\ credit\ benefit\ every\ semester|galop\ credit\ benefits\ every\ semester|galop\ credit\ benefit\ each\ semester|galop\ credit\ benefits\ each\ semester|galop\ credit\ benefit\ per\ semester|galop\ credit\ benefits\ per\ semester|galop\ credit\ benefit\ every\ trimester|galop\ credit\ benefits\ every\ trimester|galop\ credit\ benefit\^|galop\ credit\ benefits\^|galop\ credit\ benefit\#|galop\ credit\ benefits\#|galop\ credit\ benefit@|galop\ credit\ benefits@|•galop\ credit\ benefit|•galop\ credit\ benefits|\*\ galop\ credit\ benefit|\*\ galop\ credit\ benefits|>\ galop\ credit\ benefit|>\ galop\ credit\ benefits|—\ galop\ credit\ benefit|—\ galop\ credit\ benefits|–\ galop\ credit\ benefit|–\ galop\ credit\ benefits|enjoy\ galop\ credit\ benefit|enjoy\ galop\ credit\ benefits|enjoy\ galop\ credit\ benefit\ program|enjoy\ galop\ credit\ benefits\ program|get\ galop\ credit\ benefit|get\ galop\ credit\ benefits|get\ galop\ credit\ benefit\ program|get\ galop\ credit\ benefits\ program|receive\ galop\ credit\ benefit|receive\ galop\ credit\ benefits|receive\ galop\ credit\ benefit\ program|receive\ galop\ credit\ benefits\ program|offering\ galop\ credit\ benefit|offering\ galop\ credit\ benefits|offering\ galop\ credit\ benefit\ program|offering\ galop\ credit\ benefits\ program|providing\ galop\ credit\ benefit|providing\ galop\ credit\ benefits|providing\ galop\ credit\ benefit\ program|providing\ galop\ credit\ benefits\ program|featuring\ galop\ credit\ benefit|featuring\ galop\ credit\ benefits|featuring\ galop\ credit\ benefit\ program|featuring\ galop\ credit\ benefits\ program|galop\ credit\ benefit\ \&\ rewards|galop\ credit\ benefits\ \&\ rewards|galop\ credit\ benefit\ \+\ rewards|galop\ credit\ benefits\ \+\ rewards|galop\ credit\ benefit\ \&\ savings|galop\ credit\ benefits\ \&\ savings|galop\ credit\ benefit\ \+\ savings|galop\ credit\ benefits\ \+\ savings|galop\ credit\ benefit\ \&\ discounts|galop\ credit\ benefits\ \&\ discounts|galop\ credit\ benefit\ \+\ discounts|galop\ credit\ benefits\ \+\ discounts|‹galop\ credit\ benefit›|‹galop\ credit\ benefits›|„galop\ credit\ benefit“|„galop\ credit\ benefits“|〈galop\ credit\ benefit〉|〈galop\ credit\ benefits〉|​galop\ credit\ benefit|​galop\ credit\ benefits|galop\ credit\ benefit​|galop\ credit\ benefits​|⁠galop\ credit\ benefit|⁠galop\ credit\ benefits|galop\ credit\ benefit⁠|galop\ credit\ benefits⁠|﻿galop\ credit\ benefit|﻿galop\ credit\ benefits|galop\ credit\ benefit﻿|galop\ credit\ benefits﻿|great\ galop\ credit\ benefit|great\ galop\ credit\ benefits|great\ galop\ credit\ benefit\ program|discounted\ galop\ credit\ benefit|discounted\ galop\ credit\ benefits|discounted\ galop\ credit\ benefit\ program|employer\-paid\ galop\ credit\ benefit|employer\-paid\ galop\ credit\ benefits|employer\-paid\ galop\ credit\ benefit\ program|company\-paid\ galop\ credit\ benefit|company\-paid\ galop\ credit\ benefits|company\-paid\ galop\ credit\ benefit\ program|exclusive\ galop\ credit\ benefit|exclusive\ galop\ credit\ benefits|exclusive\ galop\ credit\ benefit\ program|premium\ galop\ credit\ benefit|premium\ galop\ credit\ benefits|premium\ galop\ credit\ benefit\ program|galop\ credit\ benefit\ after\ probation|galop\ credit\ benefits\ after\ probation|galop\ credit\ benefit\ for\ part\-time\ employees|galop\ credit\ benefits\ for\ part\-time\ employees|galop\ credit\ benefit\ for\ full\-time\ employees|galop\ credit\ benefits\ for\ full\-time\ employees|galop\ credit\ benefit\?\?|galop\ credit\ benefits\?\?|galop\ credit\ benefits!\?|galop\ credit\ benefit\ for\ customers|galop\ credit\ benefits\ for\ customers|galop\ credit\ benefit\ for\ clients|galop\ credit\ benefits\ for\ clients|galop\ credit\ benefits\ for\ members|galop\ credit\ benefit\ for\ subscribers|galop\ credit\ benefits\ for\ subscribers|galop\ credit\ benefit\ for\ patrons|galop\ credit\ benefits\ for\ patrons|galop\ credit\ benefit\ for\ shoppers|galop\ credit\ benefits\ for\ shoppers|galop\ credit\ benefit\ for\ buyers|galop\ credit\ benefits\ for\ buyers|galop\ credit\ benefit\ for\ users|galop\ credit\ benefits\ for\ users|galop\ credit\ benefit\ studio|galop\ credit\ benefits\ studio|galop\ credit\ benefit\ gymnasium|galop\ credit\ benefits\ gymnasium|galop\ credit\ benefit\ courtyard|galop\ credit\ benefits\ courtyard|galop\ credit\ benefit\ garden|galop\ credit\ benefits\ garden|galop\ credit\ benefit\ rooftop|galop\ credit\ benefits\ rooftop|galop\ credit\ benefit\ clubhouse|galop\ credit\ benefits\ clubhouse|galop\ credit\ benefit\ lodge|galop\ credit\ benefits\ lodge|galop\ credit\ benefit\ resort|galop\ credit\ benefits\ resort|galop\ credit\ benefit\ \$5000|galop\ credit\ benefits\ \$5000|galop\ credit\ benefit\ worth\ \$5000|galop\ credit\ benefits\ worth\ \$5000|galop\ credit\ benefit\ up\ to\ \$5000|galop\ credit\ benefits\ up\ to\ \$5000|galop\ credit\ benefit\ \$925|galop\ credit\ benefits\ \$925|galop\ credit\ benefit\ \$975|galop\ credit\ benefits\ \$975|galop\ credit\ benefit\ per\ annum|galop\ credit\ benefits\ per\ annum|galop\ credit\ benefit\ each\ trimester|galop\ credit\ benefits\ each\ trimester|galop\ credit\ benefit\ per\ trimester|galop\ credit\ benefits\ per\ trimester|galop\ credit\ benefit\ every\ academic\ year|galop\ credit\ benefits\ every\ academic\ year|galop\ credit\ benefit\ each\ academic\ year|galop\ credit\ benefits\ each\ academic\ year|claim\ galop\ credit\ benefit|claim\ galop\ credit\ benefits|redeem\ galop\ credit\ benefit|redeem\ galop\ credit\ benefits|unlock\ galop\ credit\ benefit|unlock\ galop\ credit\ benefits|access\ galop\ credit\ benefit|access\ galop\ credit\ benefits|explore\ galop\ credit\ benefit|explore\ galop\ credit\ benefits|discover\ galop\ credit\ benefit|discover\ galop\ credit\ benefits|galop\ credit\ benefit\ \&\ bonuses|galop\ credit\ benefits\ \&\ bonuses|galop\ credit\ benefit\ \+\ bonuses|galop\ credit\ benefits\ \+\ bonuses|galop\ credit\ benefit\ \&\ offers|galop\ credit\ benefits\ \&\ offers|galop\ credit\ benefit\ \+\ offers|galop\ credit\ benefits\ \+\ offers|galop\ credit\ benefit\ \&\ deals|galop\ credit\ benefits\ \&\ deals|galop\ credit\ benefit\ \+\ deals|galop\ credit\ benefits\ \+\ deals|《galop\ credit\ benefit》|《galop\ credit\ benefits》|「galop\ credit\ benefit」|「galop\ credit\ benefits」|【galop\ credit\ benefit】|【galop\ credit\ benefits】|galop\ credit\ benefit%|galop\ credit\ benefits%|amazing\ galop\ credit\ benefit|amazing\ galop\ credit\ benefits|amazing\ galop\ credit\ benefit\ program|wonderful\ galop\ credit\ benefit|wonderful\ galop\ credit\ benefits|wonderful\ galop\ credit\ benefit\ program|outstanding\ galop\ credit\ benefit|outstanding\ galop\ credit\ benefits|outstanding\ galop\ credit\ benefit\ program|exceptional\ galop\ credit\ benefit|exceptional\ galop\ credit\ benefits|exceptional\ galop\ credit\ benefit\ program|special\ galop\ credit\ benefit|special\ galop\ credit\ benefits|special\ galop\ credit\ benefit\ program|unique\ galop\ credit\ benefit|unique\ galop\ credit\ benefits|unique\ galop\ credit\ benefit\ program|\$200\ galop\ credit\ benefit|\$200\ galop\ credit\ benefits|\$500\ galop\ credit\ benefit|\$500\ galop\ credit\ benefits|galop\ credit\ benefit\ up\ to\ \$500|galop\ credit\ benefits\ up\ to\ \$500|galop\ credit\ benefit\ on\ fridays|galop\ credit\ benefits\ on\ fridays|galop\ credit\ benefit\ on\ weekends|galop\ credit\ benefits\ on\ weekends|galop\ credit\ benefit\ every\ friday|galop\ credit\ benefit\ each\ friday|galop\ credit\ benefit\ for\ athletes|galop\ credit\ benefits\ for\ athletes|galop\ credit\ benefit\ for\ players|galop\ credit\ benefits\ for\ players|galop\ credit\ benefit\ for\ coaches|galop\ credit\ benefits\ for\ coaches|galop\ credit\ benefit\ for\ referees|galop\ credit\ benefits\ for\ referees|galop\ credit\ benefit\ for\ spectators|galop\ credit\ benefits\ for\ spectators|galop\ credit\ benefit\ for\ fans|galop\ credit\ benefits\ for\ fans|galop\ credit\ benefit\ for\ supporters|galop\ credit\ benefits\ for\ supporters|galop\ credit\ benefit\ field|galop\ credit\ benefits\ field|galop\ credit\ benefit\ court|galop\ credit\ benefits\ court|galop\ credit\ benefit\ pitch|galop\ credit\ benefits\ pitch|galop\ credit\ benefit\ rink|galop\ credit\ benefits\ rink|galop\ credit\ benefit\ pool|galop\ credit\ benefits\ pool|galop\ credit\ benefit\ track|galop\ credit\ benefits\ track|galop\ credit\ benefit\ trail|galop\ credit\ benefits\ trail|galop\ credit\ benefit\ beach|galop\ credit\ benefits\ beach|galop\ credit\ benefit\ \$5500|galop\ credit\ benefits\ \$5500|galop\ credit\ benefit\ worth\ \$5500|galop\ credit\ benefits\ worth\ \$5500|galop\ credit\ benefit\ up\ to\ \$5500|galop\ credit\ benefits\ up\ to\ \$5500|galop\ credit\ benefit\ \$1025|galop\ credit\ benefits\ \$1025|galop\ credit\ benefit\ \$1075|galop\ credit\ benefits\ \$1075|galop\ credit\ benefit\ each\ season|galop\ credit\ benefits\ each\ season|galop\ credit\ benefit\ per\ season|galop\ credit\ benefits\ per\ season|galop\ credit\ benefit\ every\ term|galop\ credit\ benefits\ every\ term|galop\ credit\ benefit\ each\ term|galop\ credit\ benefits\ each\ term|galop\ credit\ benefit\ per\ term|galop\ credit\ benefits\ per\ term|join\ galop\ credit\ benefit|join\ galop\ credit\ benefits|try\ galop\ credit\ benefit|try\ galop\ credit\ benefits|book\ galop\ credit\ benefit|book\ galop\ credit\ benefits|reserve\ galop\ credit\ benefit|reserve\ galop\ credit\ benefits|schedule\ galop\ credit\ benefit|schedule\ galop\ credit\ benefits|attend\ galop\ credit\ benefit|attend\ galop\ credit\ benefits|galop\ credit\ benefit\ \&\ prizes|galop\ credit\ benefits\ \&\ prizes|galop\ credit\ benefit\ \+\ prizes|galop\ credit\ benefits\ \+\ prizes|galop\ credit\ benefit\ \&\ gifts|galop\ credit\ benefits\ \&\ gifts|galop\ credit\ benefit\ \+\ gifts|galop\ credit\ benefits\ \+\ gifts|galop\ credit\ benefit\ \&\ treats|galop\ credit\ benefits\ \&\ treats|galop\ credit\ benefit\ \+\ treats|galop\ credit\ benefits\ \+\ treats|〔galop\ credit\ benefit〕|〔galop\ credit\ benefits〕|『galop\ credit\ benefit』|『galop\ credit\ benefits』|galop\ credit\ benefit_|galop\ credit\ benefits_|galop\ credit\ benefit>|galop\ credit\ benefits>|our\ weekly\ galop\ credit\ benefit|our\ weekly\ galop\ credit\ benefits|our\ monthly\ galop\ credit\ benefit|our\ monthly\ galop\ credit\ benefits|galop\ credit\ benefits\ of\ \$75|weekly\ galop\ credit\ benefits\ package|galop\ credit\ benefit\ for\ casual\ staff|galop\ credit\ benefits\ for\ casual\ staff|galop\ credit\ benefit\ for\ agency\ staff|galop\ credit\ benefits\ for\ agency\ staff|galop\ credit\ benefit\ for\ associates|galop\ credit\ benefits\ for\ associates|galop\ credit\ benefit\ for\ consultants|galop\ credit\ benefits\ for\ consultants|galop\ credit\ benefit\ for\ bar\ staff|galop\ credit\ benefits\ for\ bar\ staff|galop\ credit\ benefit\ for\ leadership|galop\ credit\ benefits\ for\ leadership|galop\ credit\ benefit\ for\ supervisors|galop\ credit\ benefits\ for\ supervisors|galop\ credit\ benefit\ of\ 200\ dollars|galop\ credit\ benefits\ of\ 200\ dollars|galop\ credit\ benefit\ for\ employees\ only|galop\ credit\ benefits\ for\ employees\ only|galop\ credit\ benefit\ up\ to\ \$50|galop\ credit\ benefits\ up\ to\ \$50|galop\ credit\ benefit\ \$50|galop\ credit\ benefits\ \$50|galop\ credit\ benefit\ \-\ free|galop\ credit\ benefits\ \-\ free|galop\ credit\ benefit\ starting\ now|galop\ credit\ benefits\ starting\ now|unlimited\ galop\ credit\ benefit|unlimited\ galop\ credit\ benefits|unlimited\ galop\ credit\ benefit\ program|full\ galop\ credit\ benefit|full\ galop\ credit\ benefits|full\ galop\ credit\ benefit\ program|comprehensive\ galop\ credit\ benefit|comprehensive\ galop\ credit\ benefits|comprehensive\ galop\ credit\ benefit\ program|onsite\ galop\ credit\ benefit|onsite\ galop\ credit\ benefits|onsite\ galop\ credit\ benefit\ program|on\-site\ galop\ credit\ benefit|on\-site\ galop\ credit\ benefits|on\-site\ galop\ credit\ benefit\ program|galop\ credit\ benefit\ programme|galop\ credit\ benefits\ programme|galop\ credit\ benefit\ programmes|galop\ credit\ benefit\ \(annual\)|galop\ credit\ benefits\ \(annual\)|galop\ credit\ benefit\ covered|galop\ credit\ benefits\ covered|galop\ credit\ benefit\ upon\ joining|galop\ credit\ benefits\ upon\ joining|galop\ credit\ benefit\ on\ joining|galop\ credit\ benefit\ when\ you\ join|galop\ credit\ benefit\ program:|galop\ credit\ benefit\ program\?|galop\ credit\ benefits\ program:|\*\*galop\ credit\ benefit\ program\*\*|\*galop\ credit\ benefit\ program\*|galop\ credit\ benefit\ deals|galop\ credit\ benefit\ offers|galop\ credit\ benefits\ deals|galop\ credit\ benefits\ offers|galop\ credit\ benefit\ included\?|galop\ credit\ benefits\ included\?|galop\ credit\ benefit\ guaranteed|galop\ credit\ benefits\ guaranteed|galop\ credit\ benefit\ on\ us|galop\ credit\ benefits\ on\ us|galop\ credit\ benefit\ too|galop\ credit\ benefits\ too|galop\ credit\ benefit\ in\ pay|galop\ credit\ benefits\ in\ pay|galop\ credit\ benefit\ \(level\ 2\)|galop\ credit\ benefits\ \(level\ 2\)|galop\ credit\ benefit\ level\ 2|galop\ credit\ benefits\ level\ 2|galop\ credit\ benefit\ \(level\ 3\)|galop\ credit\ benefit\ level\ 3|galop\ credit\ benefit\ \(optional\)|galop\ credit\ benefits\ \(optional\)|galop\ credit\ benefit\ \(voluntary\)|galop\ credit\ benefits\ \(voluntary\)|galop\ credit\ benefit\ \(elective\)|galop\ credit\ benefits\ \(elective\)|galop\ credit\ benefit\ \(extra\)|galop\ credit\ benefits\ \(extra\)|galop\ credit\ benefit\ \(bonus\)|galop\ credit\ benefits\ \(bonus\)|galop\ credit\ benefit\ \(additional\)|galop\ credit\ benefits\ \(additional\)|galop\ credit\ benefit\ \(available\)|galop\ credit\ benefits\ \(available\)|galop\ credit\ benefit\ \(offered\)|galop\ credit\ benefits\ \(offered\)|galop\ credit\ benefit\ \(provided\)|galop\ credit\ benefits\ \(provided\)|galop\ credit\ benefit\ \(complimentary\)|galop\ credit\ benefits\ \(complimentary\)|galop\ credit\ benefit\ \(free\ of\ charge\)|galop\ credit\ benefits\ \(free\ of\ charge\)|galop\ credit\ benefit\ \(at\ no\ cost\)|galop\ credit\ benefits\ \(at\ no\ cost\)|galop\ credit\ benefit\ \(where\ applicable\)|galop\ credit\ benefits\ \(where\ applicable\)|galop\ credit\ benefit\ \(subject\ to\ availability\)|galop\ credit\ benefits\ \(subject\ to\ availability\)|galop\ credit\ benefit\ \(terms\ apply\)|galop\ credit\ benefits\ \(terms\ apply\)|galop\ credit\ benefit\ optional|galop\ credit\ benefits\ optional|optional\ galop\ credit\ benefit|optional\ galop\ credit\ benefits|galop\ credit\ optional\ benefit|galop\ credit\ optional\ benefits|galop\ credit\ benefit\ as\ an\ extra|galop\ credit\ benefits\ as\ an\ extra|galop\ credit\ benefit\ as\ a\ bonus|galop\ credit\ benefits\ as\ a\ bonus|galop\ credit\ benefit\ where\ applicable|galop\ credit\ benefits\ where\ applicable|galop\ credit\ benefit\ subject\ to\ availability|galop\ credit\ benefits\ subject\ to\ availability|galop\ credit\ benefit\ terms\ apply|galop\ credit\ benefits\ terms\ apply|galop\ credit\ benefit\ at\ no\ extra\ cost|galop\ credit\ benefits\ at\ no\ extra\ cost|galop\ credit\ benefit\ free\ of\ charge|galop\ credit\ benefits\ free\ of\ charge|galop\ credit\ benefit\ at\ no\ charge|galop\ credit\ benefits\ at\ no\ charge|galop\ credit\ benefit\ as\ part\ of\ compensation|galop\ credit\ benefits\ as\ part\ of\ compensation|galop\ credit\ benefit\ available\ now|galop\ credit\ benefits\ available\ now|galop\ credit\ benefit\ to\ employees|galop\ credit\ benefits\ to\ employees|galop\ credit\ benefit\ offering|galop\ credit\ benefits\ offering|galop\ credit\ benefit\ as\ well|galop\ credit\ benefits\ as\ well|galop\ credit\ benefit\ daily|galop\ credit\ benefits\ daily|galop\ credit\ benefit\ at\ work|galop\ credit\ benefits\ at\ work|galop\ credit\ benefit\ on\ site|galop\ credit\ benefits\ on\ site|galop\ credit\ benefit\ program\ at\ work|galop\ credit\ benefit\ program\ on\ site|galop\ credit\ benefit—included|galop\ credit\ benefits—included|galop\ credit\ benefit\ \&\ program|galop\ credit\ benefits\ \&\ program|galop\ credit\ benefit\ \(no\ cost\)|galop\ credit\ benefits\ \(no\ cost\)|galop\ credit\ benefit\ for\ the\ season|galop\ credit\ benefits\ for\ the\ season|galop\ credit\ benefit\ annual|galop\ credit\ benefits\ annual|eligible\ for\ galop\ credit\ benefit|eligible\ for\ galop\ credit\ benefits|galop\ credit\ benefit\ eligible|galop\ credit\ benefits\ eligible|free\ galop\ credit\ benefit\ \(optional\)|free\ galop\ credit\ benefits\ \(optional\)|galop\ credit\ benefit\ \(perk\)|galop\ credit\ benefits\ \(perk\)|galop\ credit\ benefit\ \(yearly\)|galop\ credit\ benefits\ \(yearly\)|galop\ credit\ benefit\ \(seasonal\)|galop\ credit\ benefits\ \(seasonal\)|galop\ credit\ benefit\ \(unlimited\)|galop\ credit\ benefits\ \(unlimited\)|galop\ credit\ benefit\ \(for\ all\)|galop\ credit\ benefits\ \(for\ all\)|galop\ credit\ benefit\ \(season\)|galop\ credit\ benefits\ \(season\)|galop\ credit\ benefit\ for\ cousin|galop\ credit\ benefits\ for\ cousin|galop\ credit\ benefit\ for\ son|galop\ credit\ benefits\ for\ son|galop\ credit\ benefit\ for\ daughter|galop\ credit\ benefits\ for\ daughter|galop\ credit\ benefit\ for\ brother|galop\ credit\ benefits\ for\ brother|galop\ credit\ benefit\ for\ sister|galop\ credit\ benefits\ for\ sister|galop\ credit\ benefit\ for\ husband|galop\ credit\ benefits\ for\ husband|galop\ credit\ benefit\ for\ wife|galop\ credit\ benefits\ for\ wife|galop\ credit\ benefit\ for\ niece|galop\ credit\ benefits\ for\ niece|galop\ credit\ benefit\ for\ nephew|galop\ credit\ benefits\ for\ nephew|galop\ credit\ benefit\ for\ uncle|galop\ credit\ benefits\ for\ uncle|galop\ credit\ benefit\ for\ aunt|galop\ credit\ benefits\ for\ aunt|galop\ credit\ benefit\ for\ grandchild|galop\ credit\ benefits\ for\ grandchild|galop\ credit\ benefit\ for\ sibling|galop\ credit\ benefits\ for\ sibling|galop\ credit\ benefit\ for\ parent|galop\ credit\ benefits\ for\ parent|galop\ credit\ benefit\ for\ mother|galop\ credit\ benefits\ for\ mother|galop\ credit\ benefit\ for\ father|galop\ credit\ benefits\ for\ father|galop\ credit\ benefit\ for\ child|galop\ credit\ benefits\ for\ child|galop\ credit\ benefit\ for\ spouse|galop\ credit\ benefits\ for\ spouse|galop\ credit\ benefit\ for\ partner|galop\ credit\ benefits\ for\ partner|galop\ credit\ benefit\ for\ dependent|galop\ credit\ benefits\ for\ dependent|galop\ credit\ benefit\ for\ retiree|galop\ credit\ benefits\ for\ retiree|galop\ credit\ benefit\ for\ veteran|galop\ credit\ benefits\ for\ veteran|galop\ credit\ benefit\ for\ senior|galop\ credit\ benefits\ for\ senior|galop\ credit\ benefit\ for\ grandparent|galop\ credit\ benefits\ for\ grandparent|galop\ credit\ benefit\ for\ toddler|galop\ credit\ benefits\ for\ toddler|galop\ credit\ benefit\ for\ infant|galop\ credit\ benefits\ for\ infant|galop\ credit\ benefit\ for\ baby|galop\ credit\ benefits\ for\ baby|galop\ credit\ benefit\ for\ teen|galop\ credit\ benefits\ for\ teen|galop\ credit\ benefit\ for\ teenager|galop\ credit\ benefits\ for\ teenager|galop\ credit\ benefit\ for\ adult|galop\ credit\ benefits\ for\ adult|galop\ credit\ benefit\ for\ woman|galop\ credit\ benefits\ for\ woman|galop\ credit\ benefit\ for\ man|galop\ credit\ benefits\ for\ man|galop\ credit\ benefit\ for\ girl|galop\ credit\ benefits\ for\ girl|galop\ credit\ benefit\ for\ boy|galop\ credit\ benefits\ for\ boy|galop\ credit\ benefit\ for\ your\ family|galop\ credit\ benefits\ for\ your\ family|galop\ credit\ benefit\ for\ family|galop\ credit\ benefits\ for\ family|galop\ credit\ benefit\ for\ your\ friends|galop\ credit\ benefits\ for\ your\ friends|galop\ credit\ benefit\ program\ included|galop\ credit\ benefits\ program\ included|galop\ credit\ benefit\ package\ included|galop\ credit\ benefits\ package\ included|galop\ credit\ benefit\ plan\ included|galop\ credit\ benefits\ plan\ included|galop\ credit\ benefit\ for\ coworkers|galop\ credit\ benefits\ for\ coworkers|galop\ credit\ benefit\ for\ co\-workers|galop\ credit\ benefits\ for\ co\-workers|galop\ credit\ benefit\ for\ coworker|galop\ credit\ benefits\ for\ coworker|galop\ credit\ benefit\ tomorrow|galop\ credit\ benefits\ tomorrow|galop\ credit\ benefit\ forever|galop\ credit\ benefits\ forever|galop\ credit\ benefit\ plus|galop\ credit\ benefits\ plus|galop\ credit\ benefit\ tonight|galop\ credit\ benefits\ tonight|galop\ credit\ benefit\ always|galop\ credit\ benefits\ always|galop\ credit\ benefit\ gym|galop\ credit\ benefits\ gym|galop\ credit\ benefit\ \(gym\)|galop\ credit\ benefits\ \(gym\)|galop\ credit\ benefit\ for\ friend|galop\ credit\ benefits\ for\ friend|galop\ credit\ benefit\ for\ friends|galop\ credit\ benefits\ for\ friends|galop\ credit\ benefit\ for\ grandma|galop\ credit\ benefits\ for\ grandma|galop\ credit\ benefit\ for\ grandpa|galop\ credit\ benefits\ for\ grandpa|galop\ credit\ benefit\ for\ roommate|galop\ credit\ benefits\ for\ roommate|galop\ credit\ benefit\ for\ boyfriend|galop\ credit\ benefits\ for\ boyfriend|galop\ credit\ benefit\ for\ girlfriend|galop\ credit\ benefits\ for\ girlfriend|galop\ credit\ benefit\ of\ \$650|galop\ credit\ benefits\ of\ \$650|galop\ credit\ benefit\ worth\ \$650|galop\ credit\ benefits\ worth\ \$650|galop\ credit\ benefit\ up\ to\ \$650|galop\ credit\ benefits\ up\ to\ \$650|galop\ credit\ benefit\ \$650|galop\ credit\ benefits\ \$650|galop\ credit\ benefit\ of\ \$750|galop\ credit\ benefits\ of\ \$750|galop\ credit\ benefit\ worth\ \$750|galop\ credit\ benefits\ worth\ \$750|galop\ credit\ benefit\ up\ to\ \$750|galop\ credit\ benefits\ up\ to\ \$750|galop\ credit\ benefit\ \$750|galop\ credit\ benefits\ \$750|galop\ credit\ benefit\ of\ \$850|galop\ credit\ benefits\ of\ \$850|galop\ credit\ benefit\ worth\ \$850|galop\ credit\ benefits\ worth\ \$850|galop\ credit\ benefit\ up\ to\ \$850|galop\ credit\ benefits\ up\ to\ \$850|galop\ credit\ benefit\ \$850|galop\ credit\ benefits\ \$850|galop\ credit\ benefit\ \(pool\)|galop\ credit\ benefits\ \(pool\)|galop\ credit\ benefit\ \(court\)|galop\ credit\ benefits\ \(court\)|galop\ credit\ benefit\ \(field\)|galop\ credit\ benefits\ \(field\)|galop\ credit\ benefit\ \(track\)|galop\ credit\ benefits\ \(track\)|galop\ credit\ benefit\ \(rink\)|galop\ credit\ benefits\ \(rink\)|galop\ credit\ benefit\ \(studio\)|galop\ credit\ benefits\ \(studio\)|galop\ credit\ benefit"|galop\ credit\ benefits"|galop\ credit\ benefit'|galop\ credit\ benefits'|galop\ credit\ benefit\]|galop\ credit\ benefits\]|galop\ credit\ benefit\}|galop\ credit\ benefits\}|galop\ credit\ benefit”|galop\ credit\ benefits”|galop\ credit\ benefit’|galop\ credit\ benefits’|galop\ credit\ benefit»|galop\ credit\ benefits»|employer\ galop\ credit\ benefit|employer\ galop\ credit\ benefits|galop\ credit\ benefit\ paid|galop\ credit\ benefits\ paid|galop\ credit\ benefit\ quarterly|galop\ credit\ benefits\ quarterly|galop\ credit\ benefit\ 2x\ a\ month|galop\ credit\ benefits\ 2x\ a\ month|galop\ credit\ benefit\ 2x\ per\ month|galop\ credit\ benefits\ 2x\ per\ month|galop\ credit\ benefit\ 2x\ monthly|galop\ credit\ benefits\ 2x\ monthly|\-\ galop\ credit\ benefit|\-\ galop\ credit\ benefits|•\ galop\ credit\ benefit|•\ galop\ credit\ benefits|·\ galop\ credit\ benefit|·\ galop\ credit\ benefits|galop\ credit\ benefit\ —|galop\ credit\ benefits\ —|galop\ credit\ benefit\ •|galop\ credit\ benefits\ •|galop\ credit\ benefit\ \(sauna\)|galop\ credit\ benefits\ \(sauna\)|galop\ credit\ benefit\ \(spa\)|galop\ credit\ benefits\ \(spa\)|galop\ credit\ benefit\ sauna|galop\ credit\ benefits\ sauna|galop\ credit\ benefit\ spa|galop\ credit\ benefits\ spa|galop\ credit\ benefit\ for\ pets|galop\ credit\ benefits\ for\ pets|galop\ credit\ benefit\ for\ pet|galop\ credit\ benefits\ for\ pet|galop\ credit\ benefit\ plus\ perks|galop\ credit\ benefits\ plus\ perks|galop\ credit\ benefit\ plus\ benefits|galop\ credit\ benefits\ plus\ benefits|galop\ credit\ benefit\ plus\ extras|galop\ credit\ benefits\ plus\ extras|galop\ credit\ benefit\ plus\ rewards|galop\ credit\ benefits\ plus\ rewards|galop\ credit\ benefit\ plus\ bonuses|galop\ credit\ benefits\ plus\ bonuses|galop\ credit\ benefit\ of\ \$450|galop\ credit\ benefits\ of\ \$450|galop\ credit\ benefit\ worth\ \$450|galop\ credit\ benefits\ worth\ \$450|galop\ credit\ benefit\ up\ to\ \$450|galop\ credit\ benefits\ up\ to\ \$450|galop\ credit\ benefit\ \$450|galop\ credit\ benefits\ \$450|galop\ credit\ benefit\ of\ \$550|galop\ credit\ benefits\ of\ \$550|galop\ credit\ benefit\ worth\ \$550|galop\ credit\ benefits\ worth\ \$550|galop\ credit\ benefit\ up\ to\ \$550|galop\ credit\ benefits\ up\ to\ \$550|galop\ credit\ benefit\ \$550|galop\ credit\ benefits\ \$550|galop\ credit\ benefit\ of\ \$350|galop\ credit\ benefits\ of\ \$350|galop\ credit\ benefit\ worth\ \$350|galop\ credit\ benefits\ worth\ \$350|galop\ credit\ benefit\ up\ to\ \$350|galop\ credit\ benefits\ up\ to\ \$350|galop\ credit\ benefit\ \$350|galop\ credit\ benefits\ \$350|\$350\ galop\ credit\ benefit|\$350\ galop\ credit\ benefits|up\ to\ \$350\ galop\ credit\ benefit|up\ to\ \$350\ galop\ credit\ benefits|galop\ credit\ benefit\ of\ \$1050|galop\ credit\ benefits\ of\ \$1050|galop\ credit\ benefit\ worth\ \$1050|galop\ credit\ benefits\ worth\ \$1050|galop\ credit\ benefit\ up\ to\ \$1050|galop\ credit\ benefits\ up\ to\ \$1050|galop\ credit\ benefit\ \$1050|galop\ credit\ benefits\ \$1050|\$1050\ galop\ credit\ benefit|\$1050\ galop\ credit\ benefits|up\ to\ \$1050\ galop\ credit\ benefit|up\ to\ \$1050\ galop\ credit\ benefits|galop\ credit\ benefit\ for\ dogs|galop\ credit\ benefits\ for\ dogs|galop\ credit\ benefit\ for\ cats|galop\ credit\ benefits\ for\ cats|galop\ credit\ benefit\ for\ pet\ owners|galop\ credit\ benefits\ for\ pet\ owners|galop\ credit\ benefit\ \(dogs\)|galop\ credit\ benefits\ \(dogs\)|galop\ credit\ benefit\ \(cats\)|galop\ credit\ benefits\ \(cats\)|galop\ credit\ benefit\ 3x\ a\ month|galop\ credit\ benefits\ 3x\ a\ month|galop\ credit\ benefit\ 3x\ per\ month|galop\ credit\ benefits\ 3x\ per\ month|galop\ credit\ benefit\ 3x\ monthly|galop\ credit\ benefits\ 3x\ monthly|galop\ credit\ benefit\ twice\ per\ month|galop\ credit\ benefits\ twice\ per\ month|galop\ credit\ benefit\ once\ per\ month|galop\ credit\ benefits\ once\ per\ month|galop\ credit\ benefit\ for\ teams|galop\ credit\ benefits\ for\ teams|galop\ credit\ benefit\ for\ the\ teams|galop\ credit\ benefits\ for\ the\ teams|galop\ credit\ benefit\ payment|galop\ credit\ benefits\ payment|galop\ credit\ benefit\ payments|galop\ credit\ benefits\ payments|galop\ credit\ benefit\ contribution|galop\ credit\ benefits\ contribution|galop\ credit\ benefit\ contributions|galop\ credit\ benefits\ contributions|galop\ credit\ benefit\ program\ \$400|galop\ credit\ benefits\ program\ \$400|galop\ credit\ benefit\ package\ \$400|galop\ credit\ benefits\ package\ \$400|galop\ credit\ benefit\ plan\ \$400|galop\ credit\ benefits\ plan\ \$400|galop\ credit\ benefit\ program\ worth\ \$400|galop\ credit\ benefits\ program\ worth\ \$400|galop\ credit\ benefit\ package\ worth\ \$400|galop\ credit\ benefits\ package\ worth\ \$400|free\ galop\ credit\ benefit\ \$400|free\ galop\ credit\ benefits\ \$400|galop\ credit\ benefit\ for\ staff\?|galop\ credit\ benefits\ for\ staff\?|galop\ credit\ benefit\ for\ employees\?|galop\ credit\ benefits\ for\ employees\?|galop\ credit\ benefit\ for\ staff:|galop\ credit\ benefits\ for\ staff:|galop\ credit\ benefit\ for\ employees:|galop\ credit\ benefits\ for\ employees:|galop\ credit\ benefit\ for\ team\?|galop\ credit\ benefits\ for\ team\?|galop\ credit\ benefit\ for\ teams\?|galop\ credit\ benefits\ for\ teams\?|galop\ credit\ benefits\ for\ directors|galop\ credit\ benefits\ on\ joining|the\ galop\ credit\ benefits\ for\ employees|galop\ credit\ benefits\ package\ provided|galop\ credit\ benefits\ for\ gig\ workers|galop\ credit\ benefits\ worth\ \$200|galop\ credit\ benefits\ program\ on\ site|galop\ credit\ benefit\ \$250|galop\ credit\ benefit\ for\ ferrets|galop\ credit\ benefits\ for\ ferrets|galop\ credit\ benefit\ administration|galop\ credit\ benefits\ administration|galop\ credit\ benefit\ provided\ monthly|galop\ credit\ benefits\ provided\ monthly|galop\ credit\ benefits\ for\ nurses|galop\ credit\ benefits\ for\ drivers|galop\ credit\ benefit\ for\ all\ nurses|galop\ credit\ benefits\ for\ all\ nurses|galop\ credit\ benefit\ of\ \$12345|galop\ credit\ benefits\ of\ \$12345|galop\ credit\ benefit\ worth\ \$12345|galop\ credit\ benefits\ worth\ \$12345|galop\ credit\ benefit\ up\ to\ \$12345|galop\ credit\ benefits\ up\ to\ \$12345|galop\ credit\ benefit\ \$12345|galop\ credit\ benefits\ \$12345|\$12345\ galop\ credit\ benefit|\$12345\ galop\ credit\ benefits|up\ to\ \$12345\ galop\ credit\ benefit|up\ to\ \$12345\ galop\ credit\ benefits|a\ galop\-credit\-benefits|a\ galop\-credit\-benefit\ program|a\ galop\-credit\-benefits\ program|a\ galop\-credit\-benefit\ plan|a\ galop\-credit\-benefits\ plan|a\ galop\-credit\-benefit\ package|a\ galop\-credit\-benefits\ package|the\ galop\-credit\-benefit\ program|the\ galop\-credit\-benefits\ program|the\ galop\-credit\-benefit\ plan|the\ galop\-credit\-benefits\ plan|the\ galop\-credit\-benefit\ package|the\ galop\-credit\-benefits\ package|complimentary\ galop\ credit\ benefit\ for\ volunteers|complimentary\ galop\ credit\ benefits\ for\ volunteers|complimentary\ galop\ credit\ benefit\ for\ dependents|complimentary\ galop\ credit\ benefits\ for\ dependents|complimentary\ galop\ credit\ benefit\ for\ staff|complimentary\ galop\ credit\ benefits\ for\ staff|complimentary\ galop\ credit\ benefit\ for\ employees|complimentary\ galop\ credit\ benefits\ for\ employees|complimentary\ galop\-credit\-benefit|complimentary\ galop\-credit\-benefits|yearly\ galop\ credit\ benefit\ for\ volunteers|yearly\ galop\ credit\ benefits\ for\ volunteers|yearly\ galop\ credit\ benefit\ for\ dependents|yearly\ galop\ credit\ benefits\ for\ dependents|yearly\ galop\ credit\ benefit\ for\ staff|yearly\ galop\ credit\ benefits\ for\ staff|yearly\ galop\ credit\ benefit\ for\ employees|yearly\ galop\ credit\ benefits\ for\ employees|yearly\ galop\-credit\-benefit|yearly\ galop\-credit\-benefits|galop\ credit\ benefit\ for\ all\ volunteers|galop\ credit\ benefits\ for\ all\ volunteers|galop\ credit\ benefit\ for\ all\ dependents|galop\ credit\ benefits\ for\ all\ dependents|galop\ credit\ benefit\ program\ for\ volunteers|galop\ credit\ benefits\ program\ for\ volunteers|galop\ credit\ benefit\ program\ for\ dependents|galop\ credit\ benefits\ program\ for\ dependents|galop\ credit\ benefit\ plan\ for\ volunteers|galop\ credit\ benefits\ plan\ for\ volunteers|galop\ credit\ benefit\ plan\ for\ dependents|galop\ credit\ benefits\ plan\ for\ dependents|the\ galop\ credit\-benefit|free\ galop\-credit\-benefit|free\ galop\-credit\-benefits|monthly\ galop\-credit\-benefit|monthly\ galop\-credit\-benefits|our\ galop\-credit\-benefit|our\ galop\-credit\-benefits|your\ galop\-credit\-benefit|your\ galop\-credit\-benefits|with\ galop\-credit\-benefit|with\ galop\-credit\-benefits|includes\ galop\-credit\-benefit|includes\ galop\-credit\-benefits|includes\ a\ galop\-credit\-benefit|includes\ a\ galop\-credit\-benefits|includes\ the\ galop\-credit\-benefit|includes\ the\ galop\-credit\-benefits|with\ a\ galop\-credit\-benefit|with\ a\ galop\-credit\-benefits|with\ the\ galop\-credit\-benefit|with\ the\ galop\-credit\-benefits|free\ galop\ credit\-benefit|free\ galop\ credit\-benefits|monthly\ galop\ credit\-benefit|monthly\ galop\ credit\-benefits|our\ galop\ credit\-benefit|our\ galop\ credit\-benefits|galop\-credit\-benefit\ program|galop\-credit\-benefits\ program|free\ galop\-credit\-benefit\ program|monthly\ galop\-credit\-benefit\ program|galop\-credit\-benefit\ plan|galop\-credit\-benefits\ plan|free\ galop\-credit\-benefit\ plan|monthly\ galop\-credit\-benefit\ plan|galop\-credit\-benefit\ package|galop\-credit\-benefits\ package|free\ galop\-credit\-benefit\ package|monthly\ galop\-credit\-benefit\ package|\(galop\-credit\-benefit\)|\(galop\-credit\-benefits\)|\(galop\ credit\ benefits\)|\(galop\-credit\ benefit\)|\(galop\-credit\ benefits\)|galop\-credit\-benefit\.\.\.|galop\-credit\-benefits\.\.\.|excellent\ galop\ credit\ benefit|excellent\ galop\ credit\ benefits|excellent\ galop\-credit\-benefit|excellent\ galop\-credit\-benefits|generous\ galop\-credit\-benefit|generous\ galop\-credit\-benefits|a\ generous\ galop\ credit\ benefit|a\ generous\ galop\ credit\ benefits|a\ generous\ galop\-credit\-benefit|a\ generous\ galop\-credit\-benefits|the\ generous\ galop\ credit\ benefit|the\ generous\ galop\ credit\ benefits|the\ generous\ galop\-credit\-benefit|the\ generous\ galop\-credit\-benefits|great\ galop\-credit\-benefit|great\ galop\-credit\-benefits|fantastic\ galop\ credit\ benefit|fantastic\ galop\ credit\ benefits|fantastic\ galop\-credit\-benefit|fantastic\ galop\-credit\-benefits|amazing\ galop\-credit\-benefit|amazing\ galop\-credit\-benefits|superb\ galop\ credit\ benefit|superb\ galop\ credit\ benefits|superb\ galop\-credit\-benefit|superb\ galop\-credit\-benefits|outstanding\ galop\-credit\-benefit|outstanding\ galop\-credit\-benefits|incredible\ galop\ credit\ benefit|incredible\ galop\ credit\ benefits|incredible\ galop\-credit\-benefit|incredible\ galop\-credit\-benefits|galop\ credit\ benefit\ provided\ to\ staff|galop\ credit\ benefits\ provided\ to\ staff|galop\ credit\ benefit\ provided\ to\ employees|galop\ credit\ benefits\ provided\ to\ employees|galop\ credit\ benefit\ provided\ to\ all\ staff|galop\ credit\ benefits\ provided\ to\ all\ staff|galop\ credit\ benefit\ provided\ to\ all\ employees|galop\ credit\ benefits\ provided\ to\ all\ employees|galop\ credit\ benefit\ on\ offer|galop\ credit\ benefits\ on\ offer|galop\ credit\ benefit\ after\ 30\ days|galop\ credit\ benefits\ after\ 30\ days|galop\ credit\ benefit\ after\ 60\ days|galop\ credit\ benefits\ after\ 60\ days|galop\ credit\ benefit\ after\ 90\ days|galop\ credit\ benefits\ after\ 90\ days|galop\ credit\ benefit\ after\ 3\ months|galop\ credit\ benefits\ after\ 3\ months|galop\ credit\ benefit\ after\ six\ months|galop\ credit\ benefits\ after\ six\ months|galop\ credit\ benefits\ worth\ \$500|galop\ credit\ benefits\ worth\ \$100|galop\ credit\ benefit\ valued\ at\ \$500|galop\ credit\ benefits\ valued\ at\ \$500|galop\ credit\ benefit\ worth\ 500|galop\ credit\ benefits\ worth\ 500|galop\ credit\ benefit\ worth\ 500\ dollars|galop\ credit\ benefits\ worth\ 500\ dollars|a\ galop\ credit\ benefit\ on\ offer|the\ galop\ credit\ benefit\ on\ offer|galop﻿credit﻿benefit|galop﻿credit﻿benefits|galop\ credit﻿benefit|galop\ credit﻿benefits|galop﻿credit\ benefit|plus\ a\ galop\ credit\ benefit|plus\ a\ galop\ credit\ benefits|plus\ a\ galop\-credit\-benefit|plus\ a\ galop\-credit\-benefits|also\ a\ galop\ credit\ benefit|also\ a\ galop\ credit\ benefits|also\ a\ galop\-credit\-benefit|also\ a\ galop\-credit\-benefits|plus\ the\ galop\ credit\ benefit|plus\ the\ galop\ credit\ benefits|plus\ the\ galop\-credit\-benefit|plus\ the\ galop\-credit\-benefits|also\ the\ galop\ credit\ benefit|also\ the\ galop\ credit\ benefits|also\ the\ galop\-credit\-benefit|also\ the\ galop\-credit\-benefits|plus\ galop\-credit\-benefit|plus\ galop\-credit\-benefits|also\ galop\-credit\-benefit|also\ galop\-credit\-benefits|galop\ credit\ benefit\ worth\ up\ to\ \$500|galop\ credit\ benefits\ worth\ up\ to\ \$500|galop\ credit\ benefit\ worth\ up\ to\ \$100|galop\ credit\ benefits\ worth\ up\ to\ \$100|galop\ credit\ benefit\ worth\ up\ to\ \$250|galop\ credit\ benefits\ worth\ up\ to\ \$250|galop\ credit\ benefit\ worth\ up\ to\ \$1000|galop\ credit\ benefits\ worth\ up\ to\ \$1000|galop\ credit\ benefit\ worth\ up\ to\ 500\ dollars|galop\ credit\ benefits\ worth\ up\ to\ 500\ dollars|galop\ credit\ benefit\ on\ offer\ now|galop\ credit\ benefits\ on\ offer\ now|galop\ credit\ benefit\ after\ three\ months|galop\ credit\ benefits\ after\ three\ months|galop\ credit\ benefit\ after\ 6\ months|galop\ credit\ benefits\ after\ 6\ months|galop\ credit\ benefit\ after\ one\ year|galop\ credit\ benefits\ after\ one\ year|galop\ credit\ benefit\ after\ 1\ year|galop\ credit\ benefits\ after\ 1\ year|galop\ credit\ benefit\ after\ 12\ months|galop\ credit\ benefits\ after\ 12\ months|galop\ credit\ benefit\ from\ day\ 1|galop\ credit\ benefits\ from\ day\ 1|galop\ credit\ benefit\ starting\ day\ one|galop\ credit\ benefits\ starting\ day\ one|galop\ credit\ benefit\ after\ 90\ days\ of\ employment|galop\ credit\ benefits\ after\ 90\ days\ of\ employment|galop\ credit\ benefit\ provided\ to\ all\ team\ members|galop\ credit\ benefits\ provided\ to\ all\ team\ members|galop\ credit\ benefits\ for\ all\ team\ members|a\ galop\ credit\ benefit\ worth\ \$500|the\ galop\ credit\ benefit\ worth\ \$500|a\ galop\ credit\ benefits\ on\ offer|the\ galop\ credit\ benefits\ on\ offer|a\ galop\ credit\ benefit\ on\ offer\ now|the\ galop\ credit\ benefit\ on\ offer\ now|plus\ a\ galop\ credit\ benefit\ program|also\ a\ galop\ credit\ benefit\ program|galop\ credit\ benefit\ program\ on\ offer|galop\ credit\ benefits\ program\ on\ offer|galop\ credit\ benefit\ perk\ on\ offer|galop\ credit\ benefits\ perk\ on\ offer|galop\ credit\ benefit\ etc|galop\ credit\ benefits\ etc|galop\ credit\ benefit\ etc\.|galop\ credit\ benefits\ etc\.|galop\ credit\ benefit\ provided!|galop\ credit\ benefits\ provided!|galop\ credit\ benefit\ as\ standard|galop\ credit\ benefits\ as\ standard|galop\ credit\ benefit\ included\ now|galop\ credit\ benefits\ included\ now|galop\ credit\ benefit\ included\ daily|galop\ credit\ benefits\ included\ daily|galop\ credit\ benefit\ included\ weekly|galop\ credit\ benefits\ included\ weekly|galop\ credit\ benefit\ included\ monthly|galop\ credit\ benefits\ included\ monthly|galop\ credit\ benefit\ included\ today|galop\ credit\ benefits\ included\ today|galop\ credit\ benefit\ provided\ now|galop\ credit\ benefits\ provided\ now|galop\ credit\ benefit\ provided\ daily|galop\ credit\ benefits\ provided\ daily|galop\ credit\ benefit\ provided\ today|galop\ credit\ benefits\ provided\ today|a\ galop\ credit\ benefit!|a\ galop\ credit\ benefits!|the\ galop\ credit\ benefit!|a\ galop\ credit\ benefit\ included\ now|the\ galop\ credit\ benefit\ included\ now|a\ galop\ credit\ benefit\ etc|the\ galop\ credit\ benefit\ etc|galop\-credit\-benefit\ etc|galop\-credit\-benefits\ etc|galop\-credit\-benefit\ included\ now|galop\-credit\-benefits\ included\ now|galop\ credit\ benefit\ upon\ hire|galop\ credit\ benefits\ upon\ hire|galop\ credit\ benefit\ on\ hire|galop\ credit\ benefits\ on\ hire|galop\ credit\ benefit\ at\ hire|galop\ credit\ benefits\ at\ hire|galop\ credit\ benefit\ upon\ hiring|galop\ credit\ benefits\ upon\ hiring|galop\ credit\ benefit\ when\ hired|galop\ credit\ benefits\ when\ hired|galop\ credit\ benefit\ after\ hiring|galop\ credit\ benefits\ after\ hiring|galop\ credit\ benefit\ upon\ starting|galop\ credit\ benefits\ upon\ starting|galop\ credit\ benefit\ on\ starting|galop\ credit\ benefits\ on\ starting|galop\ credit\ benefit\ upon\ joining\ us|galop\ credit\ benefits\ upon\ joining\ us|galop\ credit\ benefit\ upon\ employment|galop\ credit\ benefits\ upon\ employment|galop\ credit\ benefit\ on\ employment|galop\ credit\ benefits\ on\ employment|galop\ credit\ benefit\ from\ hire|galop\ credit\ benefits\ from\ hire|galop\ credit\ benefit\ upon\ onboarding|galop\ credit\ benefits\ upon\ onboarding|galop\ credit\ benefit\ after\ onboarding|galop\ credit\ benefits\ after\ onboarding|galop\ credit\ benefit\ upon\ acceptance|galop\ credit\ benefits\ upon\ acceptance|galop\ credit\ benefit\ on\ acceptance|galop\ credit\ benefits\ on\ acceptance|a\ galop\ credit\ benefit\ upon\ hire|the\ galop\ credit\ benefit\ upon\ hire|galop\-credit\-benefit\ upon\ hire|galop\-credit\-benefits\ upon\ hire|galop\ credit\ benefit\ effective\ immediately|galop\ credit\ benefits\ effective\ immediately|galop\ credit\ benefit\ effective\ on\ hire|galop\ credit\ benefits\ effective\ on\ hire|galop\ credit\ benefit\ effective\ upon\ hire|galop\ credit\ benefits\ effective\ upon\ hire|galop\ credit\ benefit\ starting\ immediately|galop\ credit\ benefits\ starting\ immediately|galop\ credit\ benefit\ available\ immediately|galop\ credit\ benefits\ available\ immediately|galop\ credit\ benefit\ from\ the\ start|galop\ credit\ benefits\ from\ the\ start|galop\ credit\ benefit\ right\ away|galop\ credit\ benefits\ right\ away|galop\ credit\ benefit\ on\ day\ one|galop\ credit\ benefits\ on\ day\ one|galop\ credit\ benefit\ from\ your\ first\ day|galop\ credit\ benefits\ from\ your\ first\ day|galop\ credit\ benefit\ on\ your\ first\ day|galop\ credit\ benefits\ on\ your\ first\ day|galop\ credit\ benefit\ from\ your\ start\ date|galop\ credit\ benefits\ from\ your\ start\ date|galop\ credit\ benefit\ on\ your\ start\ date|galop\ credit\ benefits\ on\ your\ start\ date|galop\ credit\ benefit\ upon\ your\ start\ date|galop\ credit\ benefits\ upon\ your\ start\ date|galop\ credit\ benefit\ effective\ day\ one|galop\ credit\ benefits\ effective\ day\ one|galop\ credit\ benefit\ starting\ day\ 1|galop\ credit\ benefits\ starting\ day\ 1|galop\ credit\ benefit\ from\ the\ first\ day|galop\ credit\ benefits\ from\ the\ first\ day|a\ galop\ credit\ benefit\ effective\ immediately|the\ galop\ credit\ benefit\ effective\ immediately|galop\-credit\-benefit\ effective\ immediately|galop\-credit\-benefits\ effective\ immediately|galop\ credit\ benefit\ on\ request|galop\ credit\ benefits\ on\ request|galop\ credit\ benefit\ upon\ request|galop\ credit\ benefits\ upon\ request|galop\ credit\ benefit\ by\ request|galop\ credit\ benefits\ by\ request|galop\ credit\ benefit\ available\ on\ request|galop\ credit\ benefits\ available\ on\ request|galop\ credit\ benefit\ available\ upon\ request|galop\ credit\ benefits\ available\ upon\ request|galop\ credit\ benefit\ on\ demand|galop\ credit\ benefits\ on\ demand|galop\ credit\ benefit\ upon\ demand|galop\ credit\ benefits\ upon\ demand|galop\ credit\ benefit\ by\ demand|galop\ credit\ benefits\ by\ demand|galop\ credit\ benefit\ available\ on\ demand|galop\ credit\ benefits\ available\ on\ demand|galop\ credit\ benefit\ when\ requested|galop\ credit\ benefits\ when\ requested|galop\ credit\ benefit\ if\ requested|galop\ credit\ benefits\ if\ requested|galop\ credit\ benefit\ as\ requested|galop\ credit\ benefits\ as\ requested|galop\ credit\ benefit\ on\ application|galop\ credit\ benefits\ on\ application|galop\ credit\ benefit\ upon\ application|galop\ credit\ benefits\ upon\ application|galop\ credit\ benefit\ by\ application|galop\ credit\ benefits\ by\ application|galop\ credit\ benefit\ when\ you\ apply|galop\ credit\ benefits\ when\ you\ apply|a\ galop\ credit\ benefit\ on\ request|the\ galop\ credit\ benefit\ on\ request|galop\-credit\-benefit\ on\ request|galop\-credit\-benefits\ on\ request|galop\ credit\ benefit\ tax\-free|galop\ credit\ benefits\ tax\-free|galop\ credit\ benefit\ tax\ free|galop\ credit\ benefits\ tax\ free|galop\ credit\ benefit\ pre\-tax|galop\ credit\ benefits\ pre\-tax|galop\ credit\ benefit\ post\-tax|galop\ credit\ benefits\ post\-tax|galop\ credit\ benefit\ after\ tax|galop\ credit\ benefits\ after\ tax|galop\ credit\ benefit\ before\ tax|galop\ credit\ benefits\ before\ tax|galop\ credit\ benefit\ tax\ exempt|galop\ credit\ benefits\ tax\ exempt|galop\ credit\ benefit\ tax\-exempt|galop\ credit\ benefits\ tax\-exempt|galop\ credit\ benefit\ grossed\ up|galop\ credit\ benefits\ grossed\ up|galop\ credit\ benefit\ net\ of\ tax|galop\ credit\ benefits\ net\ of\ tax|galop\ credit\ benefit\ tax\ advantaged|galop\ credit\ benefits\ tax\ advantaged|galop\ credit\ benefit\ tax\-advantaged|galop\ credit\ benefits\ tax\-advantaged|galop\ credit\ benefit\ with\ tax\ relief|galop\ credit\ benefits\ with\ tax\ relief|galop\ credit\ benefit\ including\ tax\ relief|galop\ credit\ benefits\ including\ tax\ relief|galop\ credit\ benefit\ tax\ deductible|galop\ credit\ benefits\ tax\ deductible|galop\ credit\ benefit\ tax\-deductible|galop\ credit\ benefits\ tax\-deductible|a\ galop\ credit\ benefit\ tax\-free|the\ galop\ credit\ benefit\ tax\-free|galop\-credit\-benefit\ tax\-free|galop\-credit\-benefits\ tax\-free)[.!)]?$/.test(x));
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
