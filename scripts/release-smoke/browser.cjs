const assert = require('node:assert/strict');
const { chromium } = require('playwright');

const baseUrl = process.env.SMOKE_BASE_URL;
const password = process.env.SMOKE_PASSWORD;
const resolution = 'Verified the release smoke workflow.';

async function signIn(page, email) {
  await page.goto(baseUrl);
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function checkQueueThemes(page) {
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, colorScheme);
    await page.locator('.queue-cards .cell-subject').first().waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      `Queue overflows in ${colorScheme} mode at ${page.viewportSize().width}px`);
  }
}

async function smoke() {
  if (!baseUrl || !password) throw new Error('Run the smoke test with scripts/release-smoke/run.sh');
  const browser = await chromium.launch();
  try {
    const desktop = await browser.newPage();
    desktop.setDefaultTimeout(15_000);
    await signIn(desktop, 'agent@example.com');
    await desktop.getByRole('navigation').getByRole('button', { name: /^My Tickets\b/ }).click();
    await desktop.getByRole('heading', { name: /^My Tickets\b/ }).waitFor();
    await checkQueueThemes(desktop);
    await desktop.getByText('Release smoke test ticket', { exact: true }).click();
    await desktop.waitForURL(/#\/tickets\/\d+/);
    const ticketId = desktop.url().match(/#\/tickets\/(\d+)/)[1];
    await desktop.getByRole('button', { name: 'Resolve…', exact: true }).click();
    await desktop.getByRole('textbox', { name: 'Resolution note', exact: true }).fill(resolution);
    const [resolved] = await Promise.all([
      desktop.waitForResponse((response) => new URL(response.url()).pathname === `/api/tickets/${ticketId}/resolve`),
      desktop.getByRole('button', { name: 'Resolve ticket', exact: true }).click(),
    ]);
    assert.ok(resolved.ok(), `Resolve returned HTTP ${resolved.status()}`);
    const stored = await desktop.evaluate(async (id) => {
      const response = await fetch(`/api/tickets/${id}`);
      return { status: response.status, ticket: await response.json() };
    }, ticketId);
    assert.equal(stored.status, 200);
    assert.equal(stored.ticket.state, 'RESOLVED');
    assert.equal(stored.ticket.resolution, resolution);
    await desktop.close();

    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    mobile.setDefaultTimeout(15_000);
    await signIn(mobile, 'admin@example.com');
    const drawer = mobile.getByRole('button', { name: 'Open navigation' });
    await drawer.click();
    assert.equal(await drawer.getAttribute('aria-expanded'), 'true');
    await mobile.getByRole('navigation').getByRole('button', { name: /^Team Tickets\b/ }).click();
    await mobile.getByRole('heading', { name: /^Team Tickets\b/ }).waitFor();
    assert.equal(await drawer.getAttribute('aria-expanded'), 'false');
    await checkQueueThemes(mobile);
    await mobile.getByRole('button', { name: 'Select', exact: true }).click();
    await mobile.locator('.queue-cards td input[type=checkbox]').first().check();
    await mobile.getByRole('button', { name: 'Done', exact: true }).click();
    await mobile.goto(`${baseUrl}/#/settings`);
    await mobile.getByRole('link', { name: 'Intake review', exact: true }).click();
    await mobile.getByRole('heading', { name: 'Intake review', exact: true }).waitFor();
    await mobile.getByText('No messages in this list.', { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
}

smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
