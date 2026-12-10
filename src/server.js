import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listSites, createSite, updateSite, deleteSite, getStorageMode } from './store.js';
import { captureBaseline, runSiteCheck, isSiteRunning, getLocalPreviewPath } from './runnerEngine.js';
import { downloadPngFromR2, isR2Configured } from './r2Storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(__dirname, 'ui.html');

function parseCookies(header) {
  const map = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return map;
}

function getSessionSecret() {
  const pw = process.env.UI_PASSWORD || '';
  return crypto.createHash('sha256').update(`bm-session-v1:${pw}`).digest();
}

function signSessionToken() {
  const exp = Date.now() + 7 * 86_400_000;
  const payload = String(exp);
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || !process.env.UI_PASSWORD) return false;
  const [payload, sig] = String(token).split('.');
  if (!payload || !sig || Date.now() > Number(payload)) return false;
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
  } catch {
    return false;
  }
}

function safePasswordMatch(a, b) {
  const bufA = crypto.createHash('sha256').update(String(a || '')).digest();
  const bufB = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(data));
}

function parseLines(val) {
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  return String(val || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function createMonitorServer({ localStorePath, dryRun = false } = {}) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    try {
      if (req.method === 'GET' && pathname === '/') {
        const html = await fs.readFile(UI_HTML_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.method === 'GET' && pathname === '/api/auth/check') {
        const pwConfigured = Boolean(process.env.UI_PASSWORD?.trim());
        const cookies = parseCookies(req.headers.cookie);
        const authenticated = pwConfigured ? verifySessionToken(cookies.bm_session) : false;
        return sendJson(res, 200, {
          authenticated,
          passwordConfigured: pwConfigured,
          storage: getStorageMode(),
          r2Configured: isR2Configured(),
          lokiConfigured: Boolean(process.env.LOKI_TOKEN?.trim() && process.env.LOKI_TOKEN !== 'paste_your_glc_token_here'),
        });
      }

      if (req.method === 'POST' && pathname === '/api/login') {
        const uiPw = process.env.UI_PASSWORD?.trim();
        if (!uiPw) return sendJson(res, 500, { error: 'UI_PASSWORD is not configured in .env' });
        const body = await readJsonBody(req);
        if (!safePasswordMatch(body.password || '', uiPw)) {
          return sendJson(res, 401, { error: 'Invalid password' });
        }
        const token = signSessionToken();
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': `bm_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800` }
        );
      }

      if (req.method === 'POST' && pathname === '/api/logout') {
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': 'bm_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0' }
        );
      }

      // All remaining /api/* routes require authenticated session cookie
      if (pathname.startsWith('/api/')) {
        const cookies = parseCookies(req.headers.cookie);
        if (!verifySessionToken(cookies.bm_session)) {
          return sendJson(res, 401, { error: 'Unauthorized' });
        }
      }

      if (req.method === 'GET' && pathname === '/api/sites') {
        const sites = await listSites(localStorePath);
        const enriched = sites.map((s) => ({ ...s, running: isSiteRunning(s.id) }));
        return sendJson(res, 200, { sites: enriched });
      }

      if (req.method === 'POST' && pathname === '/api/sites') {
        const b = await readJsonBody(req);
        const payload = {
          name: String(b.name || '').trim(),
          url: String(b.url || '').trim(),
          browser: b.browser || 'chromium',
          interval_minutes: Math.max(1, Number(b.interval_minutes || 30)),
          timeout_ms: Math.max(3000, Number(b.timeout_ms || 30000)),
          wait_after_load_ms: Math.max(0, Number(b.wait_after_load_ms ?? 1500)),
          expected_text: parseLines(b.expected_text),
          selectors: parseLines(b.selectors),
          react_root_selector: String(b.react_root_selector || '').trim(),
          screenshot_enabled: b.screenshot_enabled !== false,
          max_diff_percent: Math.max(0, Number(b.max_diff_percent ?? 1.0)),
          mask_selectors: parseLines(b.mask_selectors),
          enabled: b.enabled !== false,
        };
        const site = await createSite(payload, localStorePath);
        return sendJson(res, 201, { site });
      }

      const siteMatch = /^\/api\/sites\/([^/]+)$/.exec(pathname);
      if (siteMatch && req.method === 'PUT') {
        const id = decodeURIComponent(siteMatch[1]);
        const b = await readJsonBody(req);
        const patch = {};
        if (b.name !== undefined) patch.name = String(b.name).trim();
        if (b.url !== undefined) patch.url = String(b.url).trim();
        if (b.browser !== undefined) patch.browser = b.browser;
        if (b.interval_minutes !== undefined) patch.interval_minutes = Math.max(1, Number(b.interval_minutes));
        if (b.timeout_ms !== undefined) patch.timeout_ms = Math.max(3000, Number(b.timeout_ms));
        if (b.wait_after_load_ms !== undefined) patch.wait_after_load_ms = Math.max(0, Number(b.wait_after_load_ms));
        if (b.expected_text !== undefined) patch.expected_text = parseLines(b.expected_text);
        if (b.selectors !== undefined) patch.selectors = parseLines(b.selectors);
        if (b.react_root_selector !== undefined) patch.react_root_selector = String(b.react_root_selector).trim();
        if (b.screenshot_enabled !== undefined) patch.screenshot_enabled = Boolean(b.screenshot_enabled);
        if (b.max_diff_percent !== undefined) patch.max_diff_percent = Math.max(0, Number(b.max_diff_percent));
        if (b.mask_selectors !== undefined) patch.mask_selectors = parseLines(b.mask_selectors);
        if (b.enabled !== undefined) patch.enabled = Boolean(b.enabled);

        const site = await updateSite(id, patch, localStorePath);
        return sendJson(res, 200, { site });
      }

      if (siteMatch && req.method === 'DELETE') {
        const id = decodeURIComponent(siteMatch[1]);
        await deleteSite(id, localStorePath);
        return sendJson(res, 200, { deleted: true });
      }

      const actionMatch = /^\/api\/sites\/([^/]+)\/(baseline|run)$/.exec(pathname);
      if (actionMatch && req.method === 'POST') {
        const id = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        const sites = await listSites(localStorePath);
        const site = sites.find((s) => s.id === id);
        if (!site) return sendJson(res, 404, { error: 'Site not found' });

        if (action === 'baseline') {
          const result = await captureBaseline(site, localStorePath);
          return sendJson(res, 200, result);
        }
        const result = await runSiteCheck(site, { dryRun, localStorePath });
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && pathname === '/api/image') {
        const siteId = reqUrl.searchParams.get('id') || '';
        const kind = reqUrl.searchParams.get('kind') || 'baseline';
        const sites = await listSites(localStorePath);
        const site = sites.find((s) => s.id === siteId);
        if (!site) return sendJson(res, 404, { error: 'Site not found' });

        const localPath = getLocalPreviewPath(site.name, kind);
        let buf = null;
        try {
          buf = await fs.readFile(localPath);
        } catch {
          const r2Key =
            kind === 'baseline'
              ? site.baseline_r2_key
              : kind === 'diff'
                ? site.last_diff_key
                : site.last_actual_key;
          if (r2Key && r2Key !== 'local' && isR2Configured()) {
            buf = await downloadPngFromR2(r2Key).catch(() => null);
          }
        }

        if (!buf) {
          res.writeHead(404);
          return res.end('No image');
        }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        return res.end(buf);
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error' });
    }
  });

  return server;
}

export function startScheduler({ localStorePath, dryRun = false, tickMs = 30_000 } = {}) {
  const tick = async () => {
    try {
      const sites = await listSites(localStorePath);
      const now = Date.now();
      for (const site of sites) {
        if (!site.enabled || isSiteRunning(site.id)) continue;
        const intervalMs = Math.max(1, Number(site.interval_minutes || 30)) * 60_000;
        const lastMs = site.last_run_at ? Date.parse(site.last_run_at) : 0;
        if (!lastMs || now - lastMs >= intervalMs) {
          if (!site.baseline_r2_key && site.screenshot_enabled !== false) {
            console.log(`[scheduler] Auto-capturing baseline for "${site.name}"...`);
            await captureBaseline(site, localStorePath).catch((e) => console.error(`[scheduler] Baseline error (${site.name}):`, e.message));
          } else {
            console.log(`[scheduler] Running scheduled check for "${site.name}" (every ${site.interval_minutes}m)...`);
            await runSiteCheck(site, { dryRun, localStorePath }).catch((e) => console.error(`[scheduler] Check error (${site.name}):`, e.message));
          }
        }
      }
    } catch (err) {
      console.error('[scheduler] Tick error:', err instanceof Error ? err.message : err);
    }
  };

  const timer = setInterval(tick, tickMs);
  // First check shortly after startup
  setTimeout(tick, 5000);
  return () => clearInterval(timer);
}

function matchesEntryPath(candidatePath, currentPath) {
  if (!candidatePath) return false;
  try {
    return fsSync.realpathSync(candidatePath) === fsSync.realpathSync(currentPath);
  } catch {
    return path.resolve(candidatePath) === path.resolve(currentPath);
  }
}

const currentFilePath = fileURLToPath(import.meta.url);
// PM2 fork mode invokes ProcessContainerFork.js as argv[1] and sets pm_exec_path to the target script.
const isMain =
  matchesEntryPath(process.argv[1], currentFilePath) ||
  matchesEntryPath(process.env.pm_exec_path, currentFilePath);
if (isMain) {
  const port = Number(process.env.PORT || 3456);
  const dryRun = process.env.DRY_RUN === 'true';
  const server = createMonitorServer({ dryRun });
  startScheduler({ dryRun });
  server.listen(port, '0.0.0.0', () => {
    console.log(`Browser Monitor UI + Scheduler running on http://localhost:${port} (storage=${getStorageMode()}, r2=${isR2Configured()})`);
  });
}
