/**
 * Builds structured Grafana Loki push payload from Playwright test monitor reports.
 */
export function buildLokiPayload(reports) {
  const nowNs = (BigInt(Date.now()) * 1000000n).toString();
  const hostName = process.env.MONITOR_HOST || process.env.COMPUTERNAME || process.env.HOSTNAME || 'browser-runner';

  const streams = reports.map((r) => {
    const level = r.status === 'FAIL' ? 'error' : 'info';
    const line = JSON.stringify({
      level,
      status: r.status,
      site: r.site,
      url: r.url,
      final_url: r.finalUrl,
      browser: r.browser,
      http_status: r.httpStatus,
      title: r.title,
      duration_ms: r.durationMs,
      ttfb_ms: r.ttfbMs,
      dom_content_loaded_ms: r.domContentLoadedMs,
      load_ms: r.loadMs,
      react_mounted: r.reactMounted,
      console_error_count: r.consoleErrorCount,
      page_error_count: r.pageErrorCount,
      failed_request_count: r.failedRequestCount,
      sample_errors: r.sampleErrors,
      visual_diff_detected: r.visualDiffDetected,
      diff_pixels: r.diffPixels,
      diff_percent: Number((r.diffRatio * 100).toFixed(2)),
      screenshot_key: r.screenshotPath,
      diff_key: r.diffPath,
      error: r.error,
    });

    return {
      stream: {
        job: 'browser-monitor',
        site: r.site,
        browser: r.browser,
        host: String(hostName),
        status: r.status,
      },
      values: [[nowNs, line]],
    };
  });

  return { streams };
}

/**
 * Pushes check results to Grafana Loki when LOKI_TOKEN is configured and dryRun=false.
 */
export async function sendReportsToLoki(reports, { dryRun = false } = {}) {
  const payload = buildLokiPayload(reports);

  if (dryRun) {
    return { sent: false, reason: 'dry-run', payload };
  }

  const lokiUrl = process.env.LOKI_URL?.trim();
  const lokiUser = process.env.LOKI_USER?.trim();
  const lokiToken = process.env.LOKI_TOKEN?.trim();

  if (!lokiUrl || !lokiUser || !lokiToken || lokiToken === 'paste_your_glc_token_here') {
    return { sent: false, reason: 'missing-loki-credentials', payload };
  }

  const res = await fetch(lokiUrl, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${lokiUser}:${lokiToken}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Grafana Loki push failed HTTP ${res.status}: ${text}`);
  }

  return { sent: true, payload };
}
