import { describe, expect, it } from 'vitest';
import {
  buildAudioUrl,
  buildVoicemailUrl,
  isAuthorizedInternalRequest,
  signAssetId,
  signVoicemailId,
  verifyAssetSignature,
  verifyVoicemailSignature,
} from './internal-auth';

const credentials = { user: 'freeswitch', secret: 'a-long-shared-secret-value' };
const basic = (value: string) => `Basic ${Buffer.from(value).toString('base64')}`;

describe('isAuthorizedInternalRequest', () => {
  it('accepts the correct credentials', () => {
    expect(
      isAuthorizedInternalRequest(basic('freeswitch:a-long-shared-secret-value'), credentials),
    ).toBe(true);
  });

  it('rejects wrong secrets, wrong users and missing headers', () => {
    expect(isAuthorizedInternalRequest(basic('freeswitch:wrong'), credentials)).toBe(false);
    expect(
      isAuthorizedInternalRequest(basic('admin:a-long-shared-secret-value'), credentials),
    ).toBe(false);
    expect(isAuthorizedInternalRequest(null, credentials)).toBe(false);
    expect(isAuthorizedInternalRequest('Bearer token', credentials)).toBe(false);
    expect(isAuthorizedInternalRequest('Basic', credentials)).toBe(false);
  });

  it('does not accept a secret that merely starts with the right one', () => {
    expect(
      isAuthorizedInternalRequest(
        basic('freeswitch:a-long-shared-secret-value-extra'),
        credentials,
      ),
    ).toBe(false);
  });
});

describe('audio signatures', () => {
  const assetId = '55555555-5555-4555-8555-555555555555';

  it('verifies its own signatures', () => {
    const signature = signAssetId(assetId, credentials.secret);
    expect(signature).toHaveLength(32);
    expect(verifyAssetSignature(assetId, signature, credentials.secret)).toBe(true);
  });

  it('rejects signatures for other assets, other secrets and garbage', () => {
    const signature = signAssetId(assetId, credentials.secret);
    expect(
      verifyAssetSignature('66666666-6666-4666-8666-666666666666', signature, credentials.secret),
    ).toBe(false);
    expect(verifyAssetSignature(assetId, signature, 'another-secret-another-secret')).toBe(false);
    expect(verifyAssetSignature(assetId, '', credentials.secret)).toBe(false);
  });

  it('builds a URL that FreeSWITCH can fetch', () => {
    const url = buildAudioUrl('http://host.docker.internal:3000/', assetId, credentials.secret);
    expect(url).toBe(
      `http://host.docker.internal:3000/api/internal/freeswitch/audio/${assetId}.wav?sig=${signAssetId(assetId, credentials.secret)}`,
    );
  });
});

describe('voicemail signatures', () => {
  const messageId = '77777777-7777-4777-8777-777777777777';

  it('is not interchangeable with a prompt signature', () => {
    expect(signVoicemailId(messageId, credentials.secret)).not.toBe(
      signAssetId(messageId, credentials.secret),
    );
    expect(
      verifyVoicemailSignature(
        messageId,
        signAssetId(messageId, credentials.secret),
        credentials.secret,
      ),
    ).toBe(false);
  });

  it('builds a URL that FreeSWITCH can fetch', () => {
    const url = buildVoicemailUrl(
      'http://host.docker.internal:3000/',
      messageId,
      credentials.secret,
    );
    expect(url).toBe(
      `http://host.docker.internal:3000/api/internal/freeswitch/vm/${messageId}.wav?sig=${signVoicemailId(messageId, credentials.secret)}`,
    );
  });
});
