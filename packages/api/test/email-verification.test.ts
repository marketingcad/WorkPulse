import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { users } from '@tallywork/db';
import { eq } from 'drizzle-orm';
import { addMember, Client, createHarness, signup, type Harness } from './harness';

let t: Harness;
beforeAll(async () => {
  t = await createHarness();
  t.deps.config.requireEmailVerification = true;
});
afterAll(() => t.close());

const PASSWORD = 'correct-horse-battery';
const linkToken = (to: string) => {
  const msg = t.mailer.sent.filter((m) => m.to === to).at(-1)!;
  return /verify-email\?token=([\w-]+)/.exec(msg.text)![1]!;
};

describe('required email verification', () => {
  it('signs up without a session, blocks sign-in, then the link signs the person in', async () => {
    const c = new Client(t);
    const r = await c.post<{ verification_required?: boolean }>('/auth/signup', { name: 'Vera', email: 'vera@v.test', password: PASSWORD, organization_name: 'Vera Co' });
    expect(r.status).toBe(201);
    expect(r.body.verification_required).toBe(true);
    expect((await c.get('/me')).status).toBe(401);

    const login = await new Client(t).post<{ code: string }>('/auth/login', { email: 'vera@v.test', password: PASSWORD });
    expect(login.status).toBe(403);
    expect(login.body.code).toBe('email_not_verified');

    const v = await c.post<{ signed_in: boolean }>('/auth/verify-email', { token: linkToken('vera@v.test') });
    expect(v.status).toBe(200);
    expect(v.body.signed_in).toBe(true);
    const me = await c.get<{ user: { email_verified: boolean }; organizations: unknown[] }>('/me');
    expect(me.status).toBe(200);
    expect(me.body.user.email_verified).toBe(true);
    expect(me.body.organizations).toHaveLength(1);

    expect((await new Client(t).post('/auth/login', { email: 'vera@v.test', password: PASSWORD })).status).toBe(200);
  });

  it('a wrong password still reads as invalid credentials for an unverified account', async () => {
    await new Client(t).post('/auth/signup', { name: 'Wes', email: 'wes@v.test', password: PASSWORD });
    const r = await new Client(t).post<{ code: string }>('/auth/login', { email: 'wes@v.test', password: 'wrong-password-123' });
    expect(r.status).toBe(401);
    expect(r.body.code).toBe('invalid_credentials');
  });

  it('resends a fresh link only to unverified accounts, without revealing which exist', async () => {
    const before = t.mailer.sent.length;
    expect((await new Client(t).post('/auth/verify-email/resend', { email: 'wes@v.test' })).status).toBe(202);
    expect((await new Client(t).post('/auth/verify-email/resend', { email: 'nobody@v.test' })).status).toBe(202);
    expect((await new Client(t).post('/auth/verify-email/resend', { email: 'vera@v.test' })).status).toBe(202);
    expect(t.mailer.sent.slice(before).map((m) => m.to)).toEqual(['wes@v.test']);

    const c = new Client(t);
    expect((await c.post('/auth/verify-email', { token: linkToken('wes@v.test') })).status).toBe(200);
    expect((await c.get('/me')).status).toBe(200);
  });
});

// QA decision C-46: with verification not required, sign-up used to record the address as verified
// without proof, so an account could be made on someone else's address and look confirmed. The
// setting now only decides whether an unverified person may sign in; the record is always honest.
describe('verification not required (C-46)', () => {
  let u: Harness;
  beforeAll(async () => {
    u = await createHarness();
    u.deps.config.requireEmailVerification = false;
  });
  afterAll(() => u.close());

  const lastLink = (to: string) => /verify-email\?token=([\w-]+)/.exec(u.mailer.sent.filter((m) => m.to === to).at(-1)!.text)![1]!;
  type Me = { user: { email_verified: boolean } };

  it('signs the person in but records the address as not verified until the link is opened', async () => {
    const { client } = await signup(u, 'Nell', 'nell@nv.test');
    const me = await client.get<Me>('/me');
    expect(me.status).toBe(200);
    expect(me.body.user.email_verified).toBe(false);
    const [row] = await u.deps.db.select({ at: users.emailVerifiedAt }).from(users).where(eq(users.email, 'nell@nv.test'));
    expect(row!.at).toBeNull();

    // Signing in still works: the setting is off.
    expect((await new Client(u).post('/auth/login', { email: 'nell@nv.test', password: PASSWORD })).status).toBe(200);

    // The emailed link is the only thing that verifies the address.
    const v = await client.post<{ signed_in: boolean }>('/auth/verify-email', { token: lastLink('nell@nv.test') });
    expect(v.status).toBe(200);
    expect(v.body.signed_in).toBe(true);
    expect((await client.get<Me>('/me')).body.user.email_verified).toBe(true);
  });

  it('resend still sends a link to an unverified self-signed-up account', async () => {
    await signup(u, 'Otto', 'otto@nv.test');
    const before = u.mailer.sent.length;
    expect((await new Client(u).post('/auth/verify-email/resend', { email: 'otto@nv.test' })).status).toBe(202);
    expect(u.mailer.sent.slice(before).map((m) => m.to)).toEqual(['otto@nv.test']);
  });

  it('an invited person is verified on accepting, since the invitation link proves the mailbox', async () => {
    const { client: admin, orgId } = await signup(u, 'Pia', 'pia@nv.test');
    const { client: member } = await addMember(u, admin, orgId, 'Quin', 'quin@nv.test');
    expect((await member.get<Me>('/me')).body.user.email_verified).toBe(true);
  });
});
