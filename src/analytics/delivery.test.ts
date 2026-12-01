import { describe, expect, it, vi } from 'vitest';
import { deriveProviderDeliveryStatus, HubCampaignDeliveryResolver } from './delivery.js';

describe('deriveProviderDeliveryStatus', () => {
  const checkedAt = '2026-11-14T16:30:00.000Z';

  it('reports in_moderation with explicit causes when Reddit ad is PENDING_APPROVAL', () => {
    const status = deriveProviderDeliveryStatus({
      platform: 'reddit',
      campaign: {
        id: '2635168666659267454',
        configured_status: 'ACTIVE',
        effective_status: 'PAUSED',
        delivery_status: null,
      },
      adGroups: [
        {
          id: '2635168668632479849',
          campaign_id: '2635168666659267454',
          configured_status: 'ACTIVE',
          effective_status: 'PAUSED',
          delivery_status: ['CAMPAIGN_NOT_FUNDED', 'NO_ACTIVE_CHILDREN', 'AD_HAS_ACTIVE_PREVIEW'],
        },
      ],
      ads: [
        {
          id: '2635168671558760290',
          campaign_id: '2635168666659267454',
          ad_group_id: '2635168668632479849',
          configured_status: 'ACTIVE',
          effective_status: 'PENDING_APPROVAL',
          delivery_status: ['AD_PENDING_ADMIN_APPROVAL', 'AD_HAS_ACTIVE_PREVIEW'],
          rejection_reason: null,
          post_url: 'https://www.reddit.com/comments/1xw4s5r',
          preview_url: 'https://www.reddit.com/?ad=preview',
        },
      ],
      checkedAt,
    });

    expect(status.state).toBe('in_moderation');
    expect(status.label).toBe('In moderation');
    expect(status.summary).toContain('Reddit Ads moderation review');
    expect(status.causes).toEqual([
      'Ad is in Reddit moderation review (pending admin approval)',
      'Ad account funding or payment method verification is pending',
      'Ad group is waiting for its ad creative to pass moderation before serving',
    ]);
    expect(status.adEffectiveStatus).toBe('PENDING_APPROVAL');
    expect(status.postUrl).toBe('https://www.reddit.com/comments/1xw4s5r');
    expect(status.previewUrl).toBe('https://www.reddit.com/?ad=preview');
  });

  it('reports paused · in moderation when campaign is PAUSED and ad is PENDING_APPROVAL', () => {
    const status = deriveProviderDeliveryStatus({
      platform: 'reddit',
      campaign: {
        id: '2635139908417816834',
        configured_status: 'PAUSED',
        effective_status: 'CAMPAIGN_PAUSED',
      },
      adGroups: [
        {
          id: '2635139910742644788',
          configured_status: 'ACTIVE',
          effective_status: 'CAMPAIGN_PAUSED',
          delivery_status: ['CAMPAIGN_PAUSED', 'NO_ACTIVE_CHILDREN'],
        },
      ],
      ads: [
        {
          id: '2635144948929653118',
          configured_status: 'ACTIVE',
          effective_status: 'PENDING_APPROVAL',
          delivery_status: ['CAMPAIGN_PAUSED', 'AD_PENDING_ADMIN_APPROVAL'],
        },
      ],
      checkedAt,
    });

    expect(status.state).toBe('paused');
    expect(status.label).toBe('Paused · In moderation');
    expect(status.causes).toContain('Campaign is paused');
    expect(status.causes).toContain('Ad is in Reddit moderation review (pending admin approval)');
  });

  it('reports rejected when moderation rejects the ad creative', () => {
    const status = deriveProviderDeliveryStatus({
      platform: 'reddit',
      campaign: {
        id: '1',
        configured_status: 'ACTIVE',
        effective_status: 'PAUSED',
      },
      adGroups: [{ id: '2', configured_status: 'ACTIVE', effective_status: 'PAUSED' }],
      ads: [
        {
          id: '3',
          configured_status: 'ACTIVE',
          effective_status: 'REJECTED',
          rejection_reason: 'Destination URL does not match promoted brand',
        },
      ],
      checkedAt,
    });

    expect(status.state).toBe('rejected');
    expect(status.label).toBe('Rejected by moderation');
    expect(status.summary).toContain('Destination URL does not match promoted brand');
    expect(status.rejectionReason).toBe('Destination URL does not match promoted brand');
  });

  it('reports delivering when campaign and ad are ACTIVE with no blocking codes', () => {
    const status = deriveProviderDeliveryStatus({
      platform: 'reddit',
      campaign: { id: '1', configured_status: 'ACTIVE', effective_status: 'ACTIVE' },
      adGroups: [{ id: '2', configured_status: 'ACTIVE', effective_status: 'ACTIVE', delivery_status: [] }],
      ads: [{ id: '3', configured_status: 'ACTIVE', effective_status: 'ACTIVE', delivery_status: [] }],
      checkedAt,
    });

    expect(status.state).toBe('delivering');
    expect(status.label).toBe('Active · Delivering');
    expect(status.causes).toEqual([]);
  });

  it('resolves commentsAllowed from Reddit post and extended nativeMetrics from reports', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes('/campaigns/cmp_1')) {
        return new Response(JSON.stringify({ data: { id: 'cmp_1', configured_status: 'ACTIVE', effective_status: 'ACTIVE' } }), { status: 200 });
      }
      if (url.endsWith('/ad_groups')) {
        return new Response(JSON.stringify({ data: [{ id: 'grp_1', campaign_id: 'cmp_1', configured_status: 'ACTIVE', effective_status: 'ACTIVE' }] }), { status: 200 });
      }
      if (url.endsWith('/ads')) {
        return new Response(JSON.stringify({ data: [{ id: 'ad_1', campaign_id: 'cmp_1', post_id: 't3_abc', configured_status: 'ACTIVE', effective_status: 'ACTIVE' }] }), { status: 200 });
      }
      if (url.includes('/posts/t3_abc')) {
        return new Response(JSON.stringify({ data: { id: 't3_abc', allow_comments: true } }), { status: 200 });
      }
      if (url.includes('/reports')) {
        return new Response(
          JSON.stringify({
            data: {
              metrics: [
                {
                  campaign_id: 'cmp_1',
                  impressions: 1000,
                  clicks: 25,
                  spend: 5_000_000,
                  key_conversion_total_count: 3,
                  reach: 800,
                  video_viewable_impressions: 120,
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const resolver = new HubCampaignDeliveryResolver({
      connections: {
        issueAccessToken: async () => ({
          accessToken: 'tok_1',
          accountId: 'acc_1',
        }),
      } as never,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const status = await resolver.resolve({
      workspaceId: 'ws_1',
      userId: 'u_1',
      probaCampaignId: 'pc_1',
      platform: 'reddit',
      accountId: 'acc_1',
      providerCampaignId: 'cmp_1',
    });

    expect(status?.commentsAllowed).toBe(true);
    const reportsCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/reports'));
    const reportsBody = JSON.parse(String((reportsCall?.[1] as RequestInit | undefined)?.body ?? '{}')) as {
      data?: { starts_at?: string; ends_at?: string };
    };
    const diffDays = (Date.parse(reportsBody.data?.ends_at ?? '') - Date.parse(reportsBody.data?.starts_at ?? '')) / 86_400_000;
    expect(diffDays).toBe(90);
    expect(status?.nativeMetrics).toEqual({
      impressions: 1000,
      clicks: 25,
      spend: 5,
      ecpm: 5,
      cpc: 0.2,
      ctr: 2.5,
      reach: 800,
      video_viewable_impressions: 120,
      conversions: 3,
    });
  });

  it('resolves Meta campaign delivery status and insights metrics', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('/meta_cmp_1/ads')) {
        return new Response(
          JSON.stringify({ data: [{ effective_status: 'ACTIVE', preview_shareable_link: 'https://fb.me/preview1' }] }),
          { status: 200 }
        );
      }
      if (url.includes('/meta_cmp_1/insights')) {
        return new Response(
          JSON.stringify({
            data: [{ impressions: '2000', clicks: '50', spend: '12.50', reach: '1500', frequency: '1.33', actions: [{ action_type: 'link_click', value: '50' }] }],
          }),
          { status: 200 }
        );
      }
      if (url.includes('/meta_cmp_1')) {
        return new Response(
          JSON.stringify({ id: 'meta_cmp_1', status: 'ACTIVE', effective_status: 'ACTIVE' }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const resolver = new HubCampaignDeliveryResolver({
      connections: {
        issueAccessToken: async () => ({ accessToken: 'meta_tok', accountId: 'act_123' }),
      } as never,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const status = await resolver.resolve({
      workspaceId: 'ws_1',
      userId: 'u_1',
      probaCampaignId: 'pc_meta_1',
      platform: 'meta',
      accountId: 'act_123',
      providerCampaignId: 'meta_cmp_1',
    });

    expect(status?.state).toBe('delivering');
    expect(status?.previewUrl).toBe('https://fb.me/preview1');
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('date_preset=maximum'),
      expect.any(Object)
    );
    expect(status?.nativeMetrics).toMatchObject({
      impressions: 2000,
      clicks: 50,
      spend: 12.5,
      reach: 1500,
      frequency: 1.33,
      conversions: 50,
    });
  });

  it('resumes Meta campaign, adsets, and ads to ACTIVE for live delivery', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      if (url.endsWith('/meta_cmp_1/adsets?fields=id&limit=25')) {
        return new Response(JSON.stringify({ data: [{ id: 'meta_set_1' }] }), { status: 200 });
      }
      if (url.endsWith('/meta_cmp_1/ads?fields=id&limit=25')) {
        return new Response(JSON.stringify({ data: [{ id: 'meta_ad_1' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const resolver = new HubCampaignDeliveryResolver({
      connections: {
        issueAccessToken: async () => ({ accessToken: 'meta_tok', accountId: 'act_123' }),
      } as never,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await resolver.resumeCampaign({
      workspaceId: 'ws_1',
      userId: 'u_1',
      probaCampaignId: 'pc_meta_1',
      platform: 'meta',
      accountId: 'act_123',
      providerCampaignId: 'meta_cmp_1',
    });
    expect(res).toEqual({ ok: true, adsResumed: 1 });
    const postBodies = calls.filter((c) => c.method === 'POST').map((c) => ({ url: c.url, body: JSON.parse(c.body ?? '{}') }));
    expect(postBodies).toEqual([
      expect.objectContaining({ url: expect.stringContaining('/meta_cmp_1'), body: { status: 'ACTIVE' } }),
      expect.objectContaining({ url: expect.stringContaining('/meta_set_1'), body: { status: 'ACTIVE' } }),
      expect.objectContaining({ url: expect.stringContaining('/meta_ad_1'), body: { status: 'ACTIVE' } }),
    ]);
  });

  it('uses Reddit campaign start_time for lifetime reports when available', async () => {
    let reportStartsAt = '';
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/campaigns/cmp_life')) {
        return new Response(
          JSON.stringify({ data: { id: 'cmp_life', configured_status: 'ACTIVE', effective_status: 'ACTIVE', start_time: '2026-09-01T10:15:00Z' } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/ad_groups')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.endsWith('/ads')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes('/reports')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { data?: { starts_at?: string } };
        reportStartsAt = parsed.data?.starts_at ?? '';
        return new Response(JSON.stringify({ data: { metrics: [] } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const resolver = new HubCampaignDeliveryResolver({
      connections: {
        issueAccessToken: async () => ({ accessToken: 'tok_1', accountId: 'acc_1' }),
      } as never,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => new Date('2026-11-28T12:00:00Z'),
    });

    await resolver.resolve({
      workspaceId: 'ws_1',
      userId: 'u_1',
      probaCampaignId: 'pc_life',
      platform: 'reddit',
      accountId: 'acc_1',
      providerCampaignId: 'cmp_life',
    });

    expect(reportStartsAt).toBe('2026-09-01T10:00:00Z');
  });
});
