import type { ConfigService } from '@nestjs/config';
import { CredentialExpiryCheck, daysLeft } from './credential-expiry.js';
import type { EmailProvider } from './email-provider.js';

const at = (iso: string) => new Date(iso);
const make = (expires: string | undefined, alertTo = 'ops@example.test') => {
  const send = vi.fn(async (_message: { subject: string }) => ({ providerMessageId: null }));
  const env: Record<string, string | undefined> = { MS_CLIENT_SECRET_EXPIRES_AT: expires, OPS_ALERT_EMAIL: alertTo };
  const check = new CredentialExpiryCheck({ get: (k: string) => env[k] } as unknown as ConfigService, { send } as unknown as EmailProvider);
  return { check, send };
};

describe('Graph credential expiry check', () => {
  it('counts whole days; unset is null; a malformed date fails at boot', () => {
    expect(daysLeft('2028-10-20T08:22:11Z', at('2028-10-10T08:22:11Z'))).toBe(10);
    expect(daysLeft(undefined, at('2028-01-01'))).toBeNull();
    expect(() => make('next year')).toThrow('MS_CLIENT_SECRET_EXPIRES_AT');
  });

  it('quiet far out, a log from 60 days, an ops email from 30 days and after expiry, never the secret', async () => {
    const { check, send } = make('2028-10-20T08:22:11Z');
    expect(await check.check(at('2028-01-01'))).toBe('ok');
    expect(await check.check(at('2028-09-01'))).toBe('warned');
    expect(send).not.toHaveBeenCalled();
    expect(await check.check(at('2028-10-01'))).toBe('alerted');
    expect(await check.check(at('2028-11-01'))).toBe('alerted');
    expect(send.mock.calls.map(([m]) => m.subject)).toEqual([
      'Microsoft Graph client secret expires in 19 days',
      'Microsoft Graph client secret has expired',
    ]);
    await expect(make(undefined).check.check(at('2028-10-01'))).resolves.toBe('unset');
  });

  it('a failed alert send is logged, not thrown', async () => {
    const { check, send } = make('2028-10-20T08:22:11Z');
    send.mockRejectedValueOnce(new Error('expired'));
    expect(await check.check(at('2028-10-19'))).toBe('warned');
  });
});
