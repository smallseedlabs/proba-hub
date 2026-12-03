import { describe, expect, it } from 'vitest';
import { creativeFromDraftAnswer, draftFromParameters, planFromDraftAnswer } from './creative-draft.js';

const params = {
  type: 'TEXT',
  headline: 'Waterproof boots for muddy UK trails',
  body: 'Light, grippy and dry on wet ground.',
  landingPageUrl: 'https://example.com/offer',
  rationale: 'Practical angle',
  claims: [{ text: 'light', findingId: 'f1' }],
  researchArtifactId: '00000000-0000-4000-8000-000000000001',
  researchVersion: 1,
};

describe('creative draft card', () => {
  it('reads a checked draft and rejects malformed ones', () => {
    expect(draftFromParameters(params)).toMatchObject({ headline: params.headline, landingPageUrl: params.landingPageUrl, claims: params.claims });
    expect(draftFromParameters({ ...params, headline: '' })).toBeUndefined();
    expect(draftFromParameters({ ...params, landingPageUrl: undefined })).toBeUndefined();
  });

  it('saves the draft as shown, or the operator edits', () => {
    const draft = draftFromParameters(params)!;
    expect(creativeFromDraftAnswer(draft, undefined)).toEqual({
      ok: true,
      edited: false,
      creative: { type: 'TEXT', headline: params.headline, body: params.body },
    });
    expect(creativeFromDraftAnswer(draft, { body: 'My own words.' })).toMatchObject({ ok: true, edited: true, creative: { body: 'My own words.' } });
    expect(creativeFromDraftAnswer(draft, { headline: 'x'.repeat(301) })).toMatchObject({ ok: false });
  });
});

describe('plan card', () => {
  const planParams = {
    ...params,
    targeting: { communities: ['UKhiking'], geolocations: ['GB'] },
    plan: { platform: 'reddit', successMetric: 'clicks', successTarget: 200, durationDays: 14, reasons: { successMetric: 'chose clicks because no signup form' } },
  };
  it('keeps proposed targeting and plan; operator can override communities and the metric', async () => {
    const { planFromDraftAnswer } = await import('./creative-draft.js');
    const draft = draftFromParameters(planParams)!;
    expect(draft.plan).toMatchObject({ successMetric: 'clicks', successTarget: 200, durationDays: 14 });
    expect(planFromDraftAnswer(draft, undefined)).toMatchObject({ ok: true, edited: false, targeting: planParams.targeting, plan: { successMetric: 'clicks' } });
    expect(planFromDraftAnswer(draft, { communities: 'r/hiking, CampingGear', successMetric: 'ctr', successTarget: '1.5' })).toMatchObject({
      ok: true,
      edited: true,
      targeting: { communities: ['hiking', 'CampingGear'], geolocations: ['GB'] },
      plan: { successMetric: 'ctr', successTarget: 1.5, durationDays: 14 },
    });
    expect(planFromDraftAnswer(draft, { communities: 't5_x!' }).ok).toBe(false);
    expect(planFromDraftAnswer(draft, { successMetric: 'vibes' }).ok).toBe(false);
  });

  it('keeps the planned daily budget through the card and an operator metric edit', async () => {
    const { planFromDraftAnswer } = await import('./creative-draft.js');
    const draft = draftFromParameters({ ...params, plan: { platform: 'meta', successMetric: 'clicks', durationDays: 7, dailyBudget: 5, reasons: {} } })!;
    expect(draft.plan).toMatchObject({ dailyBudget: 5, durationDays: 7 });
    expect(planFromDraftAnswer(draft, undefined)).toMatchObject({ ok: true, plan: { dailyBudget: 5 } });
    expect(planFromDraftAnswer(draft, { successMetric: 'ctr' })).toMatchObject({ ok: true, plan: { successMetric: 'ctr', dailyBudget: 5, durationDays: 7 } });
    expect(draftFromParameters({ ...params, plan: { platform: 'meta', successMetric: 'clicks', dailyBudget: -1, reasons: {} } })!.plan?.dailyBudget).toBeUndefined();
  });

  it('preserves meta platform in planFrom and planFromDraftAnswer', async () => {
    const { planFromDraftAnswer } = await import('./creative-draft.js');
    const metaDraft = draftFromParameters({
      ...params,
      imageUrl: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Studio.jpg',
      plan: { platform: 'meta', successMetric: 'clicks', durationDays: 7, reasons: {} },
    })!;
    expect(metaDraft.plan?.platform).toBe('meta');
    expect(planFromDraftAnswer(metaDraft, { successMetric: 'ctr' })).toMatchObject({
      ok: true,
      plan: { platform: 'meta', successMetric: 'ctr' },
    });
  });
});

describe('plan cells', () => {
  const params = {
    headline: 'h', body: 'b', landingPageUrl: 'https://x.test/r', researchArtifactId: '00000000-0000-4000-8000-000000000001', researchVersion: 1,
    plan: { platform: 'meta', successMetric: 'clicks', dailyBudget: 10, cells: [{ platform: 'meta', dailyBudget: 5 }, { platform: 'reddit', dailyBudget: 5 }], reasons: {} },
  };
  it('keeps the cells from the card, and an operator metric edit keeps them too', () => {
    const draft = draftFromParameters(params)!;
    expect(draft.plan?.cells).toEqual([{ platform: 'meta', dailyBudget: 5 }, { platform: 'reddit', dailyBudget: 5 }]);
    const edited = planFromDraftAnswer(draft, { successMetric: 'ctr' });
    expect(edited).toMatchObject({ ok: true, plan: { successMetric: 'ctr', dailyBudget: 10, cells: draft.plan!.cells } });
  });
  it('drops malformed cells rather than trusting them', () => {
    const draft = draftFromParameters({ ...params, plan: { ...params.plan, cells: [{ platform: 'meta', dailyBudget: 5 }, { platform: 'meta', dailyBudget: 5 }] } })!;
    expect(draft.plan?.cells).toBeUndefined();
  });
});

describe('plan grounding is kept for the card', () => {
  it('keeps evidence refs and confidence from the gateway-checked draft', () => {
    const d = draftFromParameters({
      headline: 'h', body: 'b', landingPageUrl: 'https://x.test/r', researchArtifactId: '00000000-0000-4000-8000-000000000001', researchVersion: 1,
      plan: { platform: 'meta', successMetric: 'clicks', reasons: {}, confidence: 'low', evidence: [{ decision: 'platforms', source: 'research', ref: 'f1', note: 'n' }, { decision: 'x', source: 'bogus', ref: 'r' }] },
    })!;
    expect(d.plan).toMatchObject({ confidence: 'low', evidence: [{ decision: 'platforms', source: 'research', ref: 'f1', note: 'n' }] });
  });
});

describe('whole evidence titles and per-platform copy', () => {
  it('keeps an evidence title longer than 40 characters whole (no mid-word cut)', () => {
    const decision = 'Claim-free, problem-first copy instead of invented metrics';
    const d = draftFromParameters({
      headline: 'h', body: 'b', landingPageUrl: 'https://x.test/r',
      plan: { platform: 'meta', successMetric: 'clicks', reasons: {}, evidence: [{ decision, source: 'research', ref: 'f1', note: 'A note that is well over two hundred characters. '.repeat(9) }] },
    })!;
    expect(d.plan?.evidence?.[0]?.decision).toBe(decision);
    const note = d.plan?.evidence?.[0]?.note ?? '';
    expect(note.endsWith('…')).toBe(true);
    expect(note.slice(0, -1)).toMatch(/\.$|\w$/);
    expect(note.length).toBeLessThanOrEqual(301);
  });

  it('carries variants and the CTA from the draft into the saved creative, and the answer keeps both', () => {
    const variants = [{ platform: 'reddit', headline: 'Why AI pilots stall', body: 'Ops teams: what happens after the demo?', ctaType: 'LEARN_MORE' }];
    const d = draftFromParameters({ ...params, ctaType: 'SIGN_UP', variants })!;
    expect(d.variants).toEqual(variants);
    expect(creativeFromDraftAnswer(d, undefined)).toMatchObject({ ok: true, creative: { type: 'TEXT', ctaType: 'SIGN_UP', variants } });
    expect(draftFromParameters({ ...params, variants: [{ platform: 'tiktok', headline: 'h', body: 'b' }] })).toBeUndefined();
  });
});
