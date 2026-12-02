import { expect, test, uid } from '../../../support/fixtures';
import { PASSWORD } from '../../../support/env';

/**
 * QA: the signed-out pages (sign-up, invitation, email confirmation, password reset). Sign-up is
 * rate-limited per address as in production, so this file signs up at most twice.
 */
test.use({ storageState: { cookies: [], origins: [] } });

/** Validator wording that must never reach a person (zod's default messages). */
const RAW_VALIDATOR = /Too small|Too big|expected string|Invalid input|>=\s?\d/;

test.describe('QA · Sign-up', () => {
  test('a new owner creates an organization and lands in it', { tag: '@smoke' }, async ({ page }) => {
    const email = `qa-owner-${uid()}@example.test`;
    await page.goto('/signup');
    await expect(page.getByRole('heading', { level: 1, name: 'Create your organization' })).toBeVisible();
    await page.getByLabel('Your name').fill('Quinn Owner');
    await page.getByLabel('Work email').fill(email);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Confirm password').fill(PASSWORD);
    await page.getByLabel('Organization name').fill(`QA Studio ${uid()}`);
    await page.getByRole('button', { name: 'Create organization' }).click();

    // Without a mail provider the account opens straight away; with one, it asks to confirm the email.
    await expect(page.getByRole('heading', { level: 1, name: /Overview|Check your email/ })).toBeVisible();
    if (/\/o\//.test(page.url())) {
      await expect(page.getByRole('complementary', { name: 'Primary' })).toBeVisible();
      // QA decision C-46: an account that opened straight away has not proved its address, so the
      // profile says so (it used to say "Verified" without any emailed link being opened).
      // A new owner gets the product tour first; skipping it lets them move on.
      await page.getByRole('dialog', { name: 'Welcome to WorkPulse' }).getByRole('button', { name: 'Skip tour' }).click();
      await expect(page.getByTestId('product-tour')).toHaveCount(0);
      const orgId = new URL(page.url()).pathname.split('/')[2]!;
      await page.goto(`/o/${orgId}/me/profile`);
      await expect(page.getByRole('heading', { level: 1, name: 'Profile' })).toBeVisible();
      await expect(page.getByText('Not verified')).toBeVisible();
      await expect(page.getByText('Verified', { exact: true })).toHaveCount(0);
    } else await expect(page.getByText(email)).toBeVisible();
  });

  // Every submission counts towards the sign-up rate limit (as in production). QA audit 12 Nov 2026
  // (BUG-16): these mistakes are now caught in the browser, so none of them is sent at all.
  test('an empty form, then a short password, are refused field by field and nothing is created', async ({ page }) => {
    const sent: string[] = [];
    page.on('request', (r) => void (r.url().includes('/api/v1/auth/signup') && sent.push(r.method())));
    await page.goto('/signup');
    await page.getByRole('button', { name: 'Create organization' }).click();
    const alerts = page.getByRole('alert').filter({ hasText: /./ });
    await expect(alerts).toHaveCount(3);
    await expect(alerts.nth(1)).toHaveText('This field is required');
    await expect(alerts.nth(2)).toHaveText('Use at least 10 characters');

    await page.getByLabel('Your name').fill('Short Pass');
    await page.getByLabel('Work email').fill(`qa-short-${uid()}@example.test`);
    await page.getByLabel('Password', { exact: true }).fill('short');
    await page.getByRole('button', { name: 'Create organization' }).click();
    await expect(alerts).toHaveText(['Use at least 10 characters']);
    await expect(page).toHaveURL(/\/signup/);

    // An invalid email too, and each message stays tied to its field.
    await page.getByLabel('Work email').fill('not-an-email');
    await page.getByLabel('Password', { exact: true }).fill('x'.repeat(12));
    await page.getByLabel('Confirm password').fill('x'.repeat(12));
    await page.getByRole('button', { name: 'Create organization' }).click();
    await expect(alerts).toHaveText(['Enter a valid email address, like name@example.com']);
    await expect(page.getByLabel('Work email')).toHaveAttribute('aria-invalid', 'true');
    expect(sent).toEqual([]);
  });

  test('errors are written for people and tied to their field', async ({ page }) => {
    await page.goto('/signup');
    await page.getByLabel('Work email').fill('not-an-email');
    await page.getByRole('button', { name: 'Create organization' }).click();
    await expect(page.getByText('Enter a valid email address, like name@example.com')).toBeVisible();
    // Both rules are checked even if the first one fails.
    await expect.soft(page.getByRole('main'), 'raw validator text').not.toContainText(RAW_VALIDATOR);
    const email = page.getByLabel('Work email');
    await expect.soft(email, 'aria-invalid').toHaveAttribute('aria-invalid', 'true');
    await expect.soft(email, 'error linked to the field').toHaveAccessibleDescription(/Enter a valid email address/);
  });

  test('signing up with an address that already has an account does not open that account', async ({ page, data }) => {
    await page.goto('/signup');
    await page.getByLabel('Your name').fill('Someone Else');
    await page.getByLabel('Work email').fill(data.admin.email);
    await page.getByLabel('Password', { exact: true }).fill(`${PASSWORD}-other`);
    await page.getByLabel('Confirm password').fill(`${PASSWORD}-other`);
    await page.getByRole('button', { name: 'Create organization' }).click();
    // Either a clear refusal or the neutral "check your email" screen; never the existing workspace.
    await expect(page.getByRole('alert').filter({ hasText: /./ }).or(page.getByRole('heading', { name: 'Check your email' })).first()).toBeVisible();
    await expect(page).not.toHaveURL(new RegExp(data.orgId));
    await page.goto(`/o/${data.orgId}`);
    await expect(page).toHaveURL(/\/login/);
  });
});

test.describe('QA · Links from emails', () => {
  const badToken = 'x'.repeat(43);

  test('an invalid or expired confirmation link says so', async ({ page }) => {
    await page.goto(`/verify-email?token=${badToken}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Confirm your email' })).toBeVisible();
    await expect(page.getByText('This link is invalid or has expired')).toBeVisible();
    await expect(page.getByText('Your email is confirmed.')).toHaveCount(0);
  });

  test('an invalid invitation link does not create an account', async ({ page }) => {
    await page.goto(`/invite?token=${badToken}`);
    await expect(page.getByRole('heading', { level: 1, name: 'You have been invited' })).toBeVisible();
    // The page reads the invitation first (QA audit BUG-10): an invalid link says so, with no form to fill in.
    await expect(page.getByRole('alert').filter({ hasText: /./ })).toHaveText('This invitation is invalid or has expired. Ask the person who invited you to send a new one.');
    await expect(page.getByLabel('Choose a password')).toHaveCount(0);
    // And the server refuses to create an account from it on its own.
    const r = await page.request.post('/api/v1/auth/invitations/accept', { data: { token: badToken, name: 'Ivy Intruder', password: PASSWORD }, headers: { Origin: new URL(page.url()).origin } });
    expect([r.status(), (await r.json()).code]).toEqual([422, 'invalid_invitation']);
    await expect(page).toHaveURL(/\/invite/);
  });

  test('a malformed password reset link shows a readable message', async ({ page }) => {
    await page.goto('/reset-password?token=not-a-real-token');
    await page.getByLabel('New password').fill(`${PASSWORD}-new`);
    await page.getByLabel('Confirm password').fill(`${PASSWORD}-new`);
    await page.getByRole('button', { name: 'Update password' }).click();
    await expect(page.getByText(/invalid|expired/i).first()).toBeVisible();
    await expect(page.getByRole('main')).not.toContainText(RAW_VALIDATOR);
  });

  test('a well-formed but unknown reset link is refused', async ({ page }) => {
    await page.goto(`/reset-password?token=${badToken}`);
    await page.getByLabel('New password').fill(`${PASSWORD}-new`);
    await page.getByLabel('Confirm password').fill(`${PASSWORD}-new`);
    await page.getByRole('button', { name: 'Update password' }).click();
    await expect(page.getByText('This link is invalid or has expired')).toBeVisible();
    await expect(page.getByText('Password updated.')).toHaveCount(0);
  });
});
