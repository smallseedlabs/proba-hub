/**
 * Operator-approved Reddit creative (copy/media) on a goal. The gateway forwards
 * it to Ads, which creates the structured post and uses its id for the ad.
 * Never model text. Media must be an operator-entered public URL; no default.
 */

import { parseLandingPageUrl } from '@smallseedlabs/proba-protocol';
import type { ApprovedCreative, ApprovedCreativeVariant } from '../brain/gateway-client.js';

export const CALL_TO_ACTION_MAX = 64;

/** Media must be https on a public host name (no localhost, no IP literals). */
function isPublicHttpsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (/^[\d.]+$/.test(host) || host.startsWith('[')) return false;
  return true;
}

/** Platform-specific approved copy (max 3, one per platform). */
export function parseCreativeVariants(raw: unknown): { ok: true; variants: ApprovedCreativeVariant[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, variants: [] };
  if (!Array.isArray(raw) || raw.length > 3) return { ok: false, error: 'creative.variants must be a list of at most 3' };
  const out: ApprovedCreativeVariant[] = [];
  for (const v of raw) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'creative.variants entries must be objects' };
    const r = v as Record<string, unknown>;
    for (const key of Object.keys(r)) if (!['platform', 'headline', 'body', 'ctaType'].includes(key)) return { ok: false, error: `creative.variants.${key} is not allowed` };
    if (r.platform !== 'meta' && r.platform !== 'reddit') return { ok: false, error: 'creative.variants.platform must be meta or reddit' };
    if (out.some((o) => o.platform === r.platform)) return { ok: false, error: 'creative.variants has the same platform twice' };
    const headline = typeof r.headline === 'string' ? r.headline.trim() : '';
    const body = typeof r.body === 'string' ? r.body.trim() : '';
    if (!headline || headline.length > 300 || !body || body.length > 40_000) return { ok: false, error: 'creative.variants need a headline (1-300) and body' };
    const cta = typeof r.ctaType === 'string' ? r.ctaType.trim() : undefined;
    if (cta !== undefined && (cta.length === 0 || cta.length > CALL_TO_ACTION_MAX)) return { ok: false, error: 'creative.variants.ctaType is invalid' };
    out.push({ platform: r.platform, headline, body, ...(cta ? { ctaType: cta } : {}) });
  }
  return { ok: true, variants: out };
}

export function parseApprovedCreative(raw: unknown): { ok: true; creative: ApprovedCreative } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'creative must be an object' };
  const r = raw as Record<string, unknown>;
  const allowed = new Set(['type', 'headline', 'body', 'mediaUrl', 'callToAction', 'ctaType', 'variants']);
  for (const key of Object.keys(r)) if (!allowed.has(key)) return { ok: false, error: `creative.${key} is not allowed` };
  const headline = typeof r.headline === 'string' ? r.headline.trim() : '';
  if (!headline || headline.length > 300) return { ok: false, error: 'creative.headline is required (1-300 chars)' };
  const body = typeof r.body === 'string' ? r.body.trim() : undefined;
  if (body !== undefined && (body.length === 0 || body.length > 40_000)) {
    return { ok: false, error: 'creative.body must be 1-40000 chars' };
  }
  const variants = parseCreativeVariants(r.variants);
  if (!variants.ok) return variants;
  const variantsPart = variants.variants.length > 0 ? { variants: variants.variants } : {};
  if (r.type === 'TEXT') {
    if (!body) return { ok: false, error: 'TEXT creative needs a body' };
    if (r.mediaUrl !== undefined || r.callToAction !== undefined) {
      return { ok: false, error: 'TEXT creative has no mediaUrl or callToAction' };
    }
    const ctaType = typeof r.ctaType === 'string' ? r.ctaType.trim() : undefined;
    if (r.ctaType !== undefined && (ctaType === undefined || ctaType.length === 0 || ctaType.length > CALL_TO_ACTION_MAX)) {
      return { ok: false, error: 'creative.ctaType is invalid' };
    }
    return { ok: true, creative: { type: 'TEXT', headline, body, ...(ctaType ? { ctaType } : {}), ...variantsPart } };
  }
  if (r.type === 'IMAGE') {
    const media = parseLandingPageUrl(r.mediaUrl);
    if (!media.ok || !isPublicHttpsUrl(media.url)) return { ok: false, error: 'creative.mediaUrl must be a public https URL you entered' };
    const cta = typeof r.callToAction === 'string' ? r.callToAction.trim() : undefined;
    if (cta !== undefined && (cta.length === 0 || cta.length > CALL_TO_ACTION_MAX)) {
      return { ok: false, error: 'creative.callToAction is invalid' };
    }
    return {
      ok: true,
      creative: { type: 'IMAGE', headline, ...(body ? { body } : {}), mediaUrl: media.url, ...(cta ? { callToAction: cta } : {}), ...variantsPart },
    };
  }
  return { ok: false, error: 'creative.type must be TEXT or IMAGE' };
}

export function parseApprovedTargeting(raw: unknown): { ok: true; targeting?: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'targeting must be an object' };
  if (JSON.stringify(raw).length > 20_000) return { ok: false, error: 'targeting is too large' };
  const targeting = { ...(raw as Record<string, unknown>) };
  // The web post form historically sent `subreddits`; Ads (official Create Ad Group) only accepts
  // `communities` (subreddit names, strict schema), so a saved `subreddits` list made create fail.
  if ('subreddits' in targeting) {
    const subs = targeting.subreddits;
    delete targeting.subreddits;
    if (!Array.isArray(subs) || subs.some((s) => typeof s !== 'string')) return { ok: false, error: 'targeting.subreddits must be names' };
    const names = (subs as string[]).map((s) => s.trim().replace(/^\/?r\//i, '')).filter(Boolean);
    if (names.length > 0 && targeting.communities === undefined) targeting.communities = names;
  }
  return { ok: true, targeting };
}
