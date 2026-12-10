import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { uploadPngFileToR2, downloadPngFromR2, isR2Configured } from './r2Storage.js';
import { updateSite } from './store.js';

const rootDir = process.cwd();
const tmpRunDir = path.join(rootDir, '.run-tmp');
const baselinesDir = path.join(rootDir, 'tests', 'baselines');
const localPreviewDir = path.join(rootDir, 'screenshots');

function safeSlug(name) {
  return String(name || 'site').replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Serialize Playwright runs so VPS RAM stays small even when multiple sites are due
let queueTail = Promise.resolve();
const activeSiteIds = new Set();

export function isSiteRunning(id) {
  return activeSiteIds.has(id);
}

function enqueue(siteId, fn) {
  activeSiteIds.add(siteId);
  const next = queueTail.then(fn, fn).finally(() => {
    activeSiteIds.delete(siteId);
  });
  queueTail = next.catch(() => {});
  return next;
}

function execPlaywright(cmd, envVars) {
  return new Promise((resolve) => {
    const child = spawn(cmd, {
      cwd: rootDir,
      shell: true,
      env: { ...process.env, ...envVars },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

async function copyIfExists(src, dest) {
  if (!src) return null;
  try {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
    return dest;
  } catch {
    return null;
  }
}

export function getLocalPreviewPath(siteName, kind) {
  const slug = safeSlug(siteName);
  if (kind === 'baseline') return path.join(baselinesDir, `${siteName}.png`);
  if (kind === 'diff') return path.join(localPreviewDir, slug, 'diff.png');
  return path.join(localPreviewDir, slug, 'latest.png');
}

async function ensureBaselineLocal(site) {
  const baselinePath = getLocalPreviewPath(site.name, 'baseline');
  try {
    await fs.access(baselinePath);
    return baselinePath;
  } catch {
    if (!site.baseline_r2_key || !isR2Configured()) return null;
    const buf = await downloadPngFromR2(site.baseline_r2_key).catch(() => null);
    if (!buf) return null;
    await fs.mkdir(path.dirname(baselinePath), { recursive: true });
    await fs.writeFile(baselinePath, buf);
    return baselinePath;
  }
}

async function readReport(reportFile) {
  try {
    const raw = await fs.readFile(reportFile, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr[0] || null : null;
  } catch {
    return null;
  }
}

export async function captureBaseline(site, localStorePath) {
  return enqueue(site.id, async () => {
    await fs.mkdir(tmpRunDir, { recursive: true });
    await fs.mkdir(baselinesDir, { recursive: true });

    const slug = safeSlug(site.name);
    const runToken = `base_${slug}_${Date.now()}`;
    const sitesFile = path.join(tmpRunDir, `${runToken}_sites.json`);
    const reportFile = path.join(tmpRunDir, `${runToken}_report.json`);
    const baselinePath = getLocalPreviewPath(site.name, 'baseline');

    await fs.writeFile(sitesFile, JSON.stringify([{ ...site, enabled: true }]));

    try {
      const res = await execPlaywright('npx playwright test --workers=1 --update-snapshots', {
        SITES_FILE: sitesFile,
        REPORT_OUT_FILE: reportFile,
        SKIP_LOKI: 'true',
      });
      const report = await readReport(reportFile);

      // Copy actual screenshot to local preview cache so UI shows it immediately
      if (report?.screenshotPath) {
        await copyIfExists(report.screenshotPath, getLocalPreviewPath(site.name, 'actual'));
      }

      let baselineExists = false;
      try {
        await fs.access(baselinePath);
        baselineExists = true;
      } catch {
        baselineExists = false;
      }

      if (!baselineExists) {
        throw new Error(report?.error || `Failed capturing baseline (exit ${res.code})`);
      }

      let baselineR2Key = site.baseline_r2_key || '';
      if (isR2Configured()) {
        baselineR2Key = `browser-monitor/${slug}/baseline.png`;
        await uploadPngFileToR2(baselinePath, baselineR2Key);
      }

      const nowIso = new Date().toISOString();
      const updated = await updateSite(
        site.id,
        {
          baseline_r2_key: baselineR2Key || 'local',
          last_status: report?.status || 'SUCCESS',
          last_run_at: nowIso,
          last_duration_ms: report?.durationMs ?? null,
          last_diff_percent: 0,
          last_error: report?.status === 'FAIL' ? report?.error || '' : '',
        },
        localStorePath
      );

      return { ok: true, site: updated, report };
    } finally {
      await fs.rm(sitesFile, { force: true }).catch(() => {});
      await fs.rm(reportFile, { force: true }).catch(() => {});
    }
  });
}

export async function runSiteCheck(site, { dryRun = false, localStorePath } = {}) {
  return enqueue(site.id, async () => {
    await fs.mkdir(tmpRunDir, { recursive: true });
    await ensureBaselineLocal(site);

    const slug = safeSlug(site.name);
    const runToken = `run_${slug}_${Date.now()}`;
    const sitesFile = path.join(tmpRunDir, `${runToken}_sites.json`);
    const reportFile = path.join(tmpRunDir, `${runToken}_report.json`);

    await fs.writeFile(sitesFile, JSON.stringify([{ ...site, enabled: true }]));

    try {
      const res = await execPlaywright('npx playwright test --workers=1', {
        SITES_FILE: sitesFile,
        REPORT_OUT_FILE: reportFile,
        DRY_RUN: dryRun ? 'true' : 'false',
      });

      const report = (await readReport(reportFile)) || {
        status: res.code === 0 ? 'SUCCESS' : 'FAIL',
        durationMs: null,
        diffRatio: 0,
        error: res.code === 0 ? '' : 'Playwright check failed',
      };

      const latestLocal = getLocalPreviewPath(site.name, 'actual');
      const diffLocal = getLocalPreviewPath(site.name, 'diff');

      await copyIfExists(report.screenshotPath, latestLocal);
      if (report.diffPath) {
        await copyIfExists(report.diffPath, diffLocal);
      } else {
        await fs.rm(diffLocal, { force: true }).catch(() => {});
      }

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      let actualKey = '';
      let diffKey = '';
      let baselineKey = site.baseline_r2_key || '';

      if (!dryRun && isR2Configured()) {
        if (!baselineKey || baselineKey === 'local') {
          const basePath = getLocalPreviewPath(site.name, 'baseline');
          try {
            await fs.access(basePath);
            baselineKey = `browser-monitor/${slug}/baseline.png`;
            await uploadPngFileToR2(basePath, baselineKey);
          } catch {}
        }
        if (report.screenshotPath) {
          actualKey = `browser-monitor/${slug}/latest.png`;
          await uploadPngFileToR2(report.screenshotPath, actualKey).catch((e) => {
            console.error('[r2] latest upload failed:', e?.message || e);
            actualKey = '';
          });
        }
        if (report.diffPath) {
          diffKey = `browser-monitor/${slug}/${stamp}_diff.png`;
          await uploadPngFileToR2(report.diffPath, diffKey).catch((e) => {
            console.error('[r2] diff upload failed:', e?.message || e);
            diffKey = '';
          });
        }
      }

      const diffPct = Number(((report.diffRatio || 0) * 100).toFixed(2));
      const updated = await updateSite(
        site.id,
        {
          baseline_r2_key: baselineKey,
          last_status: report.status,
          last_run_at: new Date().toISOString(),
          last_duration_ms: report.durationMs ?? null,
          last_diff_percent: diffPct,
          last_error: report.error || '',
          last_actual_key: actualKey,
          last_diff_key: diffKey,
        },
        localStorePath
      );

      return { ok: report.status === 'SUCCESS', site: updated, report };
    } finally {
      await fs.rm(sitesFile, { force: true }).catch(() => {});
      await fs.rm(reportFile, { force: true }).catch(() => {});
    }
  });
}
