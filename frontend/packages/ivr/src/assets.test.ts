import { describe, expect, it } from 'vitest';
import { collectAssetIds } from './assets';
import { buildDemoFlow } from './demo';

const ASSET_A = '11111111-1111-4111-8111-111111111111';
const ASSET_B = '22222222-2222-4222-8222-222222222222';

describe('collectAssetIds', () => {
  it('returns nothing for a flow that only uses built-in sounds', () => {
    const flow = buildDemoFlow({
      kitchenExtension: '101',
      counterExtension: '102',
      timezone: 'UTC',
    });
    expect(collectAssetIds(flow)).toEqual([]);
  });

  it('finds assets in every node type that plays audio, without duplicates', () => {
    const ids = collectAssetIds({
      nodes: {
        menu: {
          type: 'menu',
          id: 'menu',
          prompt: { kind: 'asset', assetId: ASSET_A },
          invalidPrompt: { kind: 'asset', assetId: ASSET_B },
          options: [{ digit: '1', next: 'play' }],
        },
        play: { type: 'play', id: 'play', audio: { kind: 'asset', assetId: ASSET_A } },
        hold: {
          type: 'hold',
          id: 'hold',
          announce: { kind: 'builtin', name: 'beep' },
          next: 'menu',
        },
        voicemail: {
          type: 'voicemail',
          id: 'voicemail',
          greeting: { kind: 'asset', assetId: ASSET_B.toUpperCase() },
        },
      },
    });
    expect(ids.sort()).toEqual([ASSET_A, ASSET_B]);
  });
});
