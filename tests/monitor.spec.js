import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';

const sitesPath = path.resolve(process.env.SITES_FILE || path.join(process.cwd(), 'sites.json'));
const rawSites = JSON.parse(fs.readFileSync(sitesPath, 'utf8'));
const sites = (Array.isArray(rawSites) ? rawSites : []).filter((s) => s.enabled !== false);

function asList(val) {
  if (!val) return [];
  return Array.isArray(val) ? val.filter(Boolean) : [val];
}

for (const site of sites) {
  test(site.name, async ({ page }, testInfo) => {
    const timeoutMs = Number(site.timeout_ms ?? site.timeoutMs ?? 30000);
    const waitAfterLoadMs = Number(site.wait_after_load_ms ?? site.waitAfterLoadMs ?? 1500);
    const expectedTexts = asList(site.expected_text ?? site.expectedText);
    const selectors = asList(site.selectors);
    const reactRootSelector = site.react_root_selector ?? site.reactRootSelector ?? '';
    const screenshotEnabled = site.screenshot_enabled ?? site.screenshot?.enabled ?? true;
    const compareWithBaseline = site.screenshot?.compareWithBaseline ?? true;
    const maxDiffPercent = Number(site.max_diff_percent ?? site.screenshot?.maxDiffPercent ?? 1.0);
    const maskSelectors = asList(site.mask_selectors ?? site.screenshot?.maskSelectors);
    const fullPage = site.screenshot?.fullPage !== false;

    test.setTimeout(timeoutMs + 20000);

    if (site.viewport) {
      await page.setViewportSize(site.viewport);
    }

    const consoleErrors = [];
    const pageErrors = [];
    const failedRequests = [];

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 250));
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err.message || err).slice(0, 250));
    });
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) {
        failedRequests.push(`${res.status()} ${res.url().slice(0, 180)}`);
      }
    });

    let httpStatus = null;
    let finalUrl = site.url;
    let title = '';
    let navTimings = null;
    let reactMounted = true;

    try {
      const response = await page.goto(site.url, {
        waitUntil: site.waitForNetworkIdle ? 'networkidle' : 'load',
        timeout: timeoutMs,
      });
      httpStatus = response?.status() ?? null;
      finalUrl = page.url();

      if (reactRootSelector) {
        await page.locator(reactRootSelector).first().waitFor({ state: 'visible', timeout: Math.min(timeoutMs, 10000) }).catch(() => {});
      }
      if (waitAfterLoadMs > 0) {
        await page.waitForTimeout(waitAfterLoadMs);
      }

      title = await page.title();
      navTimings = await page.evaluate(() => {
        const entry = performance.getEntriesByType('navigation')[0];
        if (!entry) return null;
        return {
          ttfbMs: Math.round(entry.responseStart - entry.requestStart),
          domContentLoadedMs: Math.round(entry.domContentLoadedEventEnd - entry.startTime),
          loadMs: Math.round((entry.loadEventEnd || entry.domContentLoadedEventEnd) - entry.startTime),
        };
      }).catch(() => null);

      if (site.failOnHttpError !== false) {
        expect(httpStatus, `HTTP status from ${site.url}`).toBeLessThan(400);
      }

      for (const text of expectedTexts) {
        await expect(page.locator('body'), `Expected text "${text}"`).toContainText(text, {
          ignoreCase: true,
          timeout: 5000,
        });
      }

      for (const sel of selectors) {
        await expect(page.locator(sel).first(), `Selector "${sel}"`).toBeVisible({ timeout: 5000 });
      }

      if (reactRootSelector) {
        reactMounted = await page.evaluate((rootSel) => {
          const el = document.querySelector(rootSel);
          return Boolean(el && (el.children.length > 0 || (el.innerText || '').trim().length > 0));
        }, reactRootSelector);
        expect(reactMounted, `React root "${reactRootSelector}" rendered empty`).toBe(true);
      }

      if (site.failOnPageError !== false) {
        expect(pageErrors, 'Uncaught JS/React page errors').toEqual([]);
      }
      if (site.failOnConsoleError) {
        expect(consoleErrors, 'Browser console errors').toEqual([]);
      }

      if (screenshotEnabled && compareWithBaseline) {
        const mask = maskSelectors.map((sel) => page.locator(sel));
        await expect(page).toHaveScreenshot(`${site.name}.png`, {
          fullPage,
          maxDiffPixelRatio: maxDiffPercent / 100,
          mask,
          animations: 'disabled',
          timeout: timeoutMs,
        });
      }
    } finally {
      // Save latest screenshot to a file path so grafanaReporter/runnerEngine uploads latest.png even on SUCCESS runs
      if (screenshotEnabled) {
        const latestPath = testInfo.outputPath('latest-preview.png');
        const captured = await page
          .screenshot({ path: latestPath, fullPage, animations: 'disabled' })
          .then(() => true)
          .catch(() => false);
        if (captured) {
          await testInfo.attach('latest-preview', { contentType: 'image/png', path: latestPath });
        }
      }

      await testInfo.attach('telemetry', {
        contentType: 'application/json',
        body: Buffer.from(
          JSON.stringify({
            site: site.name,
            url: site.url,
            finalUrl,
            browser: site.browser || 'chromium',
            httpStatus,
            title,
            ttfbMs: navTimings?.ttfbMs ?? null,
            domContentLoadedMs: navTimings?.domContentLoadedMs ?? null,
            loadMs: navTimings?.loadMs ?? null,
            reactMounted,
            consoleErrorCount: consoleErrors.length,
            pageErrorCount: pageErrors.length,
            failedRequestCount: failedRequests.length,
            sampleErrors: [...pageErrors, ...consoleErrors, ...failedRequests].slice(0, 5),
          })
        ),
      });
    }
  });
}
