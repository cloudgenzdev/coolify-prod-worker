import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_LOCAL_SITES = path.resolve(process.cwd(), 'sites.json');

function isHubConfigured() {
  return Boolean(process.env.HUB_API_URL?.trim() && process.env.HUB_MONITOR_TOKEN?.trim());
}

async function hubFetch(endpoint, options = {}) {
  const base = process.env.HUB_API_URL.trim().replace(/\/$/, '');
  const token = process.env.HUB_MONITOR_TOKEN.trim();
  const res = await fetch(`${base}${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {}
  if (!res.ok) {
    throw new Error(json.error || `Hub API returned HTTP ${res.status}`);
  }
  return json;
}

function normalizeLocalSite(s, idx = 0) {
  return {
    id: s.id || `local_${idx}_${(s.name || 'site').replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    name: s.name,
    url: s.url,
    browser: s.browser || 'chromium',
    interval_minutes: Number(s.interval_minutes ?? s.intervalMinutes ?? 30),
    viewport: s.viewport || { width: 1440, height: 900 },
    timeout_ms: Number(s.timeout_ms ?? s.timeoutMs ?? 30000),
    wait_after_load_ms: Number(s.wait_after_load_ms ?? s.waitAfterLoadMs ?? 1500),
    expected_text: s.expected_text ?? s.expectedText ?? [],
    selectors: s.selectors ?? [],
    react_root_selector: s.react_root_selector ?? s.reactRootSelector ?? '',
    screenshot_enabled: s.screenshot_enabled ?? s.screenshot?.enabled ?? true,
    max_diff_percent: Number(s.max_diff_percent ?? s.screenshot?.maxDiffPercent ?? 1.0),
    mask_selectors: s.mask_selectors ?? s.screenshot?.maskSelectors ?? [],
    enabled: s.enabled !== false,
    baseline_r2_key: s.baseline_r2_key || '',
    last_status: s.last_status || '',
    last_run_at: s.last_run_at || '',
    last_duration_ms: s.last_duration_ms ?? null,
    last_diff_percent: s.last_diff_percent ?? null,
    last_error: s.last_error || '',
    last_actual_key: s.last_actual_key || '',
    last_diff_key: s.last_diff_key || '',
  };
}

async function readLocalSites(filePath = DEFAULT_LOCAL_SITES) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(normalizeLocalSite) : [];
  } catch {
    return [];
  }
}

async function writeLocalSites(sites, filePath = DEFAULT_LOCAL_SITES) {
  await fs.writeFile(filePath, JSON.stringify(sites, null, 2));
}

export function getStorageMode() {
  return isHubConfigured() ? 'd1-hub' : 'local-json';
}

export async function listSites(localPath = DEFAULT_LOCAL_SITES) {
  if (isHubConfigured()) {
    const res = await hubFetch('/api/monitor/sites');
    return res.sites || [];
  }
  return readLocalSites(localPath);
}

export async function createSite(data, localPath = DEFAULT_LOCAL_SITES) {
  if (isHubConfigured()) {
    const res = await hubFetch('/api/monitor/sites', {
      method: 'POST',
      body: JSON.stringify(data),
    });
    return res.site;
  }
  const sites = await readLocalSites(localPath);
  const created = normalizeLocalSite({
    ...data,
    id: `bs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
  });
  sites.push(created);
  await writeLocalSites(sites, localPath);
  return created;
}

export async function updateSite(id, patch, localPath = DEFAULT_LOCAL_SITES) {
  if (isHubConfigured()) {
    const res = await hubFetch(`/api/monitor/sites/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    return res.site;
  }
  const sites = await readLocalSites(localPath);
  const idx = sites.findIndex((s) => s.id === id || s.name === id);
  if (idx === -1) throw new Error('Site not found');
  sites[idx] = { ...sites[idx], ...patch };
  await writeLocalSites(sites, localPath);
  return sites[idx];
}

export async function deleteSite(id, localPath = DEFAULT_LOCAL_SITES) {
  if (isHubConfigured()) {
    return hubFetch(`/api/monitor/sites/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  const sites = await readLocalSites(localPath);
  const filtered = sites.filter((s) => s.id !== id && s.name !== id);
  await writeLocalSites(filtered, localPath);
  return { deleted: true };
}
