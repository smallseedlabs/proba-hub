/**
 * Brain-drafted Reddit post (gateway verb `creative.draft_post`). The gateway checks the draft (length,
 * banned phrases, claims cite accepted research, landing URL is the operator's) before it reaches Hub.
 * Hub shows it as an editable approval card. Only the operator's approve (optionally with edited
 * headline/body) writes goals.approved_creative; reject saves nothing. Never a default landing URL.
 */

import type { ApprovedCreative } from '../brain/gateway-client.js';
import type { ApprovedCreativeVariant } from '../brain/gateway-client.js';
import { parseApprovedCreative, parseCreativeVariants } from './creative.js';

/** Clip at a word boundary with an ellipsis; never mid-word. Titles are written whole upstream, this is only a safety net. */
export function clipWhole(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  const base = (sp >= Math.min(24, Math.floor(max / 2)) ? cut.slice(0, sp) : cut).replace(/[,:;.-]+$/u, '').trimEnd();
  return `${base}…`;
}

export const CREATIVE_DRAFT_VERB = 'creative.draft_post';

export interface CreativeDraft {
  type: 'TEXT';
  headline: string;
  body: string;
  landingPageUrl: string;
  /** Validated image from the operator's landing page (accepted img-* research source). */
  imageUrl?: string;
  ctaType?: string;
  /** Platform-native copy for the other platforms in the plan (headline/body above is plan.platform's). */
  variants?: ApprovedCreativeVariant[];
  rationale?: string;
  claims: Array<{ text: string; findingId: string }>;
  researchArtifactId?: string;
  researchVersion?: number;
  /** Proposed Reddit targeting (gateway-checked Ads shape). */
  targeting?: Record<string, unknown>;
  /** Success metric, platform, duration and the reasons they were chosen. */
  plan?: DraftPlan;
}

export const SUCCESS_METRICS = ['clicks', 'ctr', 'cpc', 'landing_page_views', 'signups', 'conversions'] as const;

export interface DraftPlan {
  platform: 'reddit' | 'meta';
  successMetric: (typeof SUCCESS_METRICS)[number];
  successTarget?: number;
  durationDays?: number;
  /** Daily budget the brain planned inside the goal spend caps (goal currency). */
  dailyBudget?: number;
  /** One cell per platform the plan launches (sum of dailyBudget = plan.dailyBudget). Absent = one cell on plan.platform. */
  /** stage 2 = staged rollout: launched later, only when the first stage earns it (an approved expansion). */
  cells?: Array<{ platform: 'reddit' | 'meta'; dailyBudget: number; stage?: 2 }>;
  /** Which examples / research / metrics drove each decision (gateway-validated refs); shown on the card. */
  evidence?: Array<{ decision: string; source: 'example' | 'research' | 'metrics'; ref: string; note?: string }>;
  confidence?: 'low' | 'medium' | 'high';
  minimums?: Array<{
    platform: 'reddit' | 'meta';
    minDailyBudget?: number;
    currency?: string;
    sourceCurrency?: string;
    source: 'platform_api' | 'research' | 'unavailable';
    field?: string;
    asOf?: string;
    note?: string;
  }>;
  reasons: Record<string, string>;
}

function minimumsFrom(raw: unknown): DraftPlan['minimums'] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: NonNullable<DraftPlan['minimums']> = [];
  for (const m of raw.slice(0, 4)) {
    if (!isRecord(m)) continue;
    if (m.platform !== 'meta' && m.platform !== 'reddit') continue;
    if (m.source !== 'platform_api' && m.source !== 'research' && m.source !== 'unavailable') continue;
    out.push({
      platform: m.platform,
      source: m.source,
      ...(typeof m.minDailyBudget === 'number' && Number.isFinite(m.minDailyBudget) ? { minDailyBudget: m.minDailyBudget } : {}),
      ...(typeof m.currency === 'string' ? { currency: m.currency.slice(0, 8) } : {}),
      ...(typeof m.sourceCurrency === 'string' ? { sourceCurrency: m.sourceCurrency.slice(0, 8) } : {}),
      ...(typeof m.field === 'string' ? { field: m.field.slice(0, 80) } : {}),
      ...(typeof m.asOf === 'string' ? { asOf: m.asOf.slice(0, 40) } : {}),
      ...(typeof m.note === 'string' ? { note: m.note.slice(0, 300) } : {}),
    });
  }
  return out.length ? out : undefined;
}

function planFrom(raw: unknown): DraftPlan | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.successMetric !== 'string' || !(SUCCESS_METRICS as readonly string[]).includes(raw.successMetric)) return undefined;
  const platform: DraftPlan['platform'] =
    typeof raw.platform === 'string' && raw.platform.trim().toLowerCase() === 'meta' ? 'meta' : 'reddit';
  const reasons: Record<string, string> = {};
  if (isRecord(raw.reasons)) for (const [k, v] of Object.entries(raw.reasons).slice(0, 12)) if (typeof v === 'string') reasons[k.slice(0, 40)] = clipWhole(v, 600);
  const target = typeof raw.successTarget === 'number' && Number.isFinite(raw.successTarget) && raw.successTarget > 0 ? raw.successTarget : undefined;
  const days = typeof raw.durationDays === 'number' && Number.isInteger(raw.durationDays) && raw.durationDays >= 1 && raw.durationDays <= 90 ? raw.durationDays : undefined;
  const daily = typeof raw.dailyBudget === 'number' && Number.isFinite(raw.dailyBudget) && raw.dailyBudget > 0 ? raw.dailyBudget : undefined;
  const mins = minimumsFrom(raw.minimums);
  return {
    platform,
    successMetric: raw.successMetric as DraftPlan['successMetric'],
    ...(target ? { successTarget: target } : {}),
    ...(days ? { durationDays: days } : {}),
    ...(daily ? { dailyBudget: daily } : {}),
    ...(cellsFrom(raw.cells) ? { cells: cellsFrom(raw.cells) } : {}),
    ...(evidenceFrom(raw.evidence) ? { evidence: evidenceFrom(raw.evidence) } : {}),
    ...(raw.confidence === 'low' || raw.confidence === 'medium' || raw.confidence === 'high' ? { confidence: raw.confidence } : {}),
    ...(mins ? { minimums: mins } : {}),
    reasons,
  };
}

function evidenceFrom(raw: unknown): DraftPlan['evidence'] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: NonNullable<DraftPlan['evidence']> = [];
  for (const e of raw.slice(0, 12)) {
    if (!isRecord(e) || typeof e.decision !== 'string' || typeof e.ref !== 'string') continue;
    if (e.source !== 'example' && e.source !== 'research' && e.source !== 'metrics') continue;
    out.push({ decision: clipWhole(e.decision, 120), source: e.source, ref: e.ref.slice(0, 120), ...(typeof e.note === 'string' ? { note: clipWhole(e.note, 300) } : {}) });
  }
  return out.length ? out : undefined;
}

function cellsFrom(raw: unknown): DraftPlan['cells'] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return undefined;
  const out: NonNullable<DraftPlan['cells']> = [];
  for (const c of raw) {
    if (!isRecord(c)) return undefined;
    const platform = c.platform === 'meta' || c.platform === 'reddit' ? c.platform : null;
    const d = typeof c.dailyBudget === 'number' && Number.isFinite(c.dailyBudget) && c.dailyBudget > 0 ? c.dailyBudget : null;
    if (!platform || !d || out.some((x) => x.platform === platform)) return undefined;
    out.push({ platform, dailyBudget: d, ...(c.stage === 2 ? { stage: 2 as const } : {}) });
  }
  // A staged plan still launches something now.
  if (!out.some((c) => c.stage !== 2)) return undefined;
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The checked draft from a gateway tool_call output; undefined when it is not a well-formed draft. */
export function draftFromParameters(parameters: unknown): CreativeDraft | undefined {
  if (!isRecord(parameters)) return undefined;
  const { headline, body, landingPageUrl, imageUrl, ctaType, variants: rawVariants, rationale, claims, researchArtifactId, researchVersion, targeting, plan } = parameters;
  if (typeof headline !== 'string' || typeof body !== 'string' || typeof landingPageUrl !== 'string') return undefined;
  const parsed = parseApprovedCreative({ type: 'TEXT', headline, body });
  if (!parsed.ok) return undefined;
  const variants = parseCreativeVariants(rawVariants);
  if (!variants.ok) return undefined;
  let validatedImageUrl: string | undefined;
  if (typeof imageUrl === 'string' && imageUrl.trim()) {
    const imgParsed = parseApprovedCreative({ type: 'IMAGE', headline, body, mediaUrl: imageUrl });
    if (!imgParsed.ok || imgParsed.creative.type !== 'IMAGE') return undefined;
    validatedImageUrl = imgParsed.creative.mediaUrl;
  }
  const cleanClaims = Array.isArray(claims)
    ? claims
        .filter((c): c is { text: string; findingId: string } => isRecord(c) && typeof c.text === 'string' && typeof c.findingId === 'string')
        .slice(0, 10)
        .map((c) => ({ text: c.text.slice(0, 300), findingId: c.findingId.slice(0, 128) }))
    : [];
  return {
    type: 'TEXT',
    headline: parsed.creative.headline,
    body: (parsed.creative as { body: string }).body,
    landingPageUrl,
    ...(validatedImageUrl ? { imageUrl: validatedImageUrl } : {}),
    ...(typeof ctaType === 'string' && ctaType.trim() ? { ctaType: ctaType.trim().slice(0, 64) } : {}),
    ...(variants.variants.length > 0 ? { variants: variants.variants } : {}),
    ...(typeof rationale === 'string' && rationale.trim() ? { rationale: rationale.trim().slice(0, 1000) } : {}),
    claims: cleanClaims,
    ...(typeof researchArtifactId === 'string' ? { researchArtifactId: researchArtifactId.slice(0, 64) } : {}),
    ...(typeof researchVersion === 'number' ? { researchVersion } : {}),
    ...(isRecord(targeting) && Object.keys(targeting).length > 0 ? { targeting } : {}),
    ...(planFrom(plan) ? { plan: planFrom(plan) } : {}),
  };
}

/**
 * Targeting and plan to save for an approved plan card. The operator may override communities
 * (`values.communities`, list or comma text), the success metric and its target; everything else is as proposed.
 */
export function planFromDraftAnswer(
  draft: CreativeDraft,
  values: Record<string, unknown> | undefined
): { ok: true; targeting?: Record<string, unknown>; plan?: DraftPlan; edited: boolean } | { ok: false; error: string } {
  let targeting = draft.targeting ? { ...draft.targeting } : undefined;
  let plan = draft.plan ? { ...draft.plan, reasons: { ...draft.plan.reasons } } : undefined;
  let edited = false;
  if (values?.communities !== undefined) {
    const list = Array.isArray(values.communities)
      ? values.communities
      : typeof values.communities === 'string'
        ? values.communities.split(',')
        : null;
    if (!list || list.some((c) => typeof c !== 'string')) return { ok: false, error: 'communities must be subreddit names' };
    const names = (list as string[]).map((c) => c.trim().replace(/^\/?r\//i, '')).filter(Boolean);
    if (names.some((n) => !/^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/.test(n)) || names.length > 25) return { ok: false, error: 'communities must be up to 25 subreddit names' };
    targeting = { ...(targeting ?? {}) };
    if (names.length > 0) targeting.communities = names;
    else delete targeting.communities;
    edited = true;
  }
  if (values?.successMetric !== undefined || values?.successTarget !== undefined) {
    const metric = values.successMetric ?? plan?.successMetric;
    if (typeof metric !== 'string' || !(SUCCESS_METRICS as readonly string[]).includes(metric)) return { ok: false, error: 'unknown success metric' };
    const target = values.successTarget === undefined || values.successTarget === '' ? plan?.successTarget : Number(values.successTarget);
    if (target !== undefined && !(Number.isFinite(target) && target > 0)) return { ok: false, error: 'success target must be a positive number' };
    // Keep every other plan field (platform, cells, budget, run length): the operator changed only the metric/target.
    const { successTarget: _prevTarget, ...rest } = plan ?? { platform: 'reddit' as const, reasons: {} };
    plan = { ...rest, platform: rest.platform ?? 'reddit', reasons: rest.reasons ?? {}, successMetric: metric as DraftPlan['successMetric'], ...(target ? { successTarget: target } : {}) };
    edited = true;
  }
  return { ok: true, ...(targeting && Object.keys(targeting).length > 0 ? { targeting } : {}), ...(plan ? { plan } : {}), edited };
}

/**
 * The creative to save for an approved draft card: the operator's edited headline/body when sent in
 * `values`, otherwise the draft as shown. Edited copy is the operator's own words (same rules as the
 * Campaigns post form override).
 */
export function creativeFromDraftAnswer(
  draft: CreativeDraft,
  values: Record<string, unknown> | undefined
): { ok: true; creative: ApprovedCreative; edited: boolean } | { ok: false; error: string } {
  const headline = typeof values?.headline === 'string' ? values.headline : draft.headline;
  const body = typeof values?.body === 'string' ? values.body : draft.body;
  const removedImage = values?.useImage === false || values?.imageUrl === '' || values?.imageUrl === null;
  const mediaUrl = typeof values?.imageUrl === 'string' && values.imageUrl.trim() ? values.imageUrl.trim() : draft.imageUrl;
  const keepImage = Boolean(mediaUrl) && !removedImage;
  const cta = typeof values?.ctaType === 'string' && values.ctaType.trim() ? values.ctaType.trim() : draft.ctaType;
  const parsed = keepImage
    ? parseApprovedCreative({
        type: 'IMAGE',
        headline,
        body,
        mediaUrl,
        ...(cta ? { callToAction: cta } : {}),
        ...(draft.variants?.length ? { variants: draft.variants } : {}),
      })
    : parseApprovedCreative({ type: 'TEXT', headline, body, ...(cta ? { ctaType: cta } : {}), ...(draft.variants?.length ? { variants: draft.variants } : {}) });
  if (!parsed.ok) return parsed;
  const p = parsed.creative as { headline: string; body?: string };
  const edited =
    p.headline !== draft.headline ||
    (p.body ?? '') !== draft.body ||
    (Boolean(draft.imageUrl) && removedImage) ||
    (Boolean(cta) && cta !== draft.ctaType);
  return { ok: true, creative: parsed.creative, edited };
}
