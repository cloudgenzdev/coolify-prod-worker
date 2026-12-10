import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMonitorServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const tmpDir = path.join(rootDir, 'test-tmp');
const tmpSitesPath = path.join(tmpDir, 'sites.json');
const tmpLocalStore = path.join(tmpDir, 'store-sites.json');
const baselineSnap = path.join(rootDir, 'tests', 'baselines', 'local-verify-site.png');
const uiBaselineSnap = path.join(rootDir, 'tests', 'baselines', 'ui-verify-site.png');

let mode = 'healthy';

function htmlFor(m) {
  if (m === 'healthy') {
    return `<!doctype html><html><head><title>App OK</title><style>
      body{margin:0;background:#f6f4ef;font-family:sans-serif}
      .hero{background:#171512;color:#fff;padding:48px}
      .badge{background:#ea580c;padding:8px 16px;border-radius:8px;display:inline-block}
    </style></head><body><div id="root"></div><script>
      document.getElementById('root').innerHTML =
        '<div class="hero"><h1>Production Dashboard</h1><span class="badge">System Online</span></div>';
    </script></body></html>`;
  }
  if (m === 'visual-shift') {
    return `<!doctype html><html><head><title>App Shifted</title><style>
      body{margin:0;background:#7f1d1d;font-family:sans-serif}
      .hero{background:#dc2626;color:#fff;padding:120px}
      .badge{background:#2563eb;padding:24px 48px;display:inline-block}
    </style></head><body><div id="root"></div><script>
      document.getElementById('root').innerHTML =
        '<div class="hero"><h1>Production Dashboard</h1><span class="badge">System Online</span></div>';
    </script></body></html>`;
  }
  return `<!doctype html><html><head><title>App Broken</title></head><body>
    <div id="root"></div><script>throw new Error('React boom');</script></body></html>`;
}

function runPlaywright() {
  return new Promise((resolve) => {
    const child = spawn('npx playwright test --workers=1', {
      cwd: rootDir,
      shell: true,
      env: { ...process.env, SITES_FILE: tmpSitesPath, DRY_RUN: 'true' },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

async function main() {
  await fs.mkdir(tmpDir, { recursive: true });
  await fs.rm(baselineSnap, { force: true });
  await fs.rm(uiBaselineSnap, { force: true });
  await fs.writeFile(tmpLocalStore, '[]');

  const siteServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(htmlFor(mode));
  });
  await new Promise((resolve) => siteServer.listen(0, '127.0.0.1', resolve));
  const { port: sitePort } = siteServer.address();

  process.env.UI_PASSWORD = 'test-ui-password-123';
  delete process.env.HUB_API_URL;
  delete process.env.HUB_MONITOR_TOKEN;
  const uiServer = createMonitorServer({ localStorePath: tmpLocalStore, dryRun: true });
  await new Promise((resolve) => uiServer.listen(0, '127.0.0.1', resolve));
  const { port: uiPort } = uiServer.address();
  const uiBase = `http://127.0.0.1:${uiPort}`;

  await fs.writeFile(
    tmpSitesPath,
    JSON.stringify([
      {
        name: 'local-verify-site',
        url: `http://127.0.0.1:${sitePort}/`,
        browser: 'chromium',
        viewport: { width: 800, height: 600 },
        timeoutMs: 15000,
        waitAfterLoadMs: 100,
        expectedText: ['Production Dashboard', 'System Online'],
        selectors: ['#root', '.hero', '.badge'],
        reactRootSelector: '#root',
        failOnPageError: true,
        screenshot: { enabled: true, fullPage: true, compareWithBaseline: true, maxDiffPercent: 2.0 },
      },
    ])
  );

  try {
    // 1-4. Playwright CLI + visual diff checks
    mode = 'healthy';
    const r1 = await runPlaywright();
    assert.equal(r1.code, 0, `Run 1 failed:\n${r1.out}`);
    await fs.access(baselineSnap);

    const r2 = await runPlaywright();
    assert.equal(r2.code, 0, `Run 2 failed:\n${r2.out}`);

    mode = 'visual-shift';
    const r3 = await runPlaywright();
    assert.notEqual(r3.code, 0, 'Expected Run 3 visual shift to FAIL');
    assert.ok(r3.out.includes('visual_diff_detected\\":true'));

    mode = 'broken';
    const r4 = await runPlaywright();
    assert.notEqual(r4.code, 0, 'Expected Run 4 DOM crash to FAIL');

    // 5. Web UI + Auth + Capture Baseline + Diff Run
    const unauth = await fetch(`${uiBase}/api/sites`);
    assert.equal(unauth.status, 401);

    const loginRes = await fetch(`${uiBase}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-ui-password-123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    const createRes = await fetch(`${uiBase}/api/sites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        name: 'ui-verify-site',
        url: `http://127.0.0.1:${sitePort}/`,
        interval_minutes: 30,
        wait_after_load_ms: 100,
        expected_text: ['Production Dashboard'],
        selectors: ['#root', '.hero'],
        react_root_selector: '#root',
        max_diff_percent: 1.0,
      }),
    });
    assert.equal(createRes.status, 201);
    const { site: createdSite } = await createRes.json();

    mode = 'healthy';
    const baseRes = await fetch(`${uiBase}/api/sites/${createdSite.id}/baseline`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    const baseJson = await baseRes.json();
    assert.equal(baseRes.status, 200, `Baseline 500 error: ${JSON.stringify(baseJson)}`);
    assert.equal(baseJson.ok, true);

    const imgBase = await fetch(`${uiBase}/api/image?id=${createdSite.id}&kind=baseline`, {
      headers: { Cookie: cookie },
    });
    assert.equal(imgBase.status, 200);
    assert.equal(imgBase.headers.get('content-type'), 'image/png');

    mode = 'visual-shift';
    const failRunRes = await fetch(`${uiBase}/api/sites/${createdSite.id}/run`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    const failRunJson = await failRunRes.json();
    assert.equal(failRunJson.ok, false);
    assert.equal(failRunJson.site.last_status, 'FAIL');
    assert.ok(failRunJson.site.last_diff_percent > 1.0);

    const imgDiff = await fetch(`${uiBase}/api/image?id=${createdSite.id}&kind=diff`, {
      headers: { Cookie: cookie },
    });
    assert.equal(imgDiff.status, 200);

    console.log('ALL PLAYWRIGHT + WEB UI + AUTH + DIFF CHECKS PASSED!');
  } finally {
    uiServer.close();
    siteServer.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(baselineSnap, { force: true });
    await fs.rm(uiBaselineSnap, { force: true });
    await fs.rm(path.join(rootDir, 'screenshots', 'ui-verify-site'), { recursive: true, force: true });
    await fs.rm(path.join(rootDir, '.run-tmp'), { recursive: true, force: true });
    await fs.rm(path.join(rootDir, 'test-results'), { recursive: true, force: true });
    await fs.rm(path.join(rootDir, 'playwright-report'), { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
