import type { OneLinkSsoConfig } from '../../src/integrations/onelink/sso.ts';

export const TEST_ONELINK_ENC_KEY = 'synthetic-test-only-enc-key-32ch';

export function oneLinkTestConfig(overrides: Partial<OneLinkSsoConfig> = {}): OneLinkSsoConfig {
  return {
    environment: 'test',
    authorizeUrl: 'https://scenic.wanlian.cloud/authorize',
    registerUrl: 'https://api-test.wanlian.cloud/sso/client/register',
    introspectUrl: 'https://api-test.wanlian.cloud/sso/client/getUserInfo',
    callbackUrl: 'https://mio.test/api/auth/callback/onelink',
    frontendOrigin: 'https://mio.test',
    clientName: 'miioo',
    appName: 'Miioo',
    issuer: '',
    verifierMode: 'local_unverified',
    bootstrapMode: true,
    loginMode: 'direct',
    resolvedLoginMode: 'direct',
    authScopes: { profile: true, phone: true, realName: false },
    phoneAutoAccount: true,
    allowUnverifiedPhoneAutoAccount: true,
    phoneProfileLookup: false,
    allowUnverifiedProviderLogin: false,
    stateTtlSeconds: 600,
    completionTtlSeconds: 600,
    completionCookieDomain: '',
    requestTimeoutMs: 8000,
    tokenModeEnabled: true,
    allowedReturnOrigins: [],
    encryptionKey: TEST_ONELINK_ENC_KEY,
    ...overrides,
  };
}
