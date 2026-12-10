import fs from 'node:fs/promises';
import { buildLokiPayload, sendReportsToLoki } from './lokiReporter.js';

function stripAnsi(str) {
  return String(str || '').replace(/\x1B\[[0-9;]*m/g, '');
}

/**
 * Playwright Reporter: collects test telemetry, screenshot attachment paths,
 * emits optional REPORT_OUT_FILE for runnerEngine/UI, and pushes reports to Grafana Loki.
 */
export default class GrafanaLokiReporter {
  constructor() {
    this.reports = [];
  }

  async onTestEnd(test, result) {
    const telemetryAtt = result.attachments.find((a) => a.name === 'telemetry' && a.body);
    let telemetry = {
      site: test.title,
      url: '',
      finalUrl: '',
      browser: 'chromium',
      httpStatus: null,
      title: '',
      ttfbMs: null,
      domContentLoadedMs: null,
      loadMs: null,
      reactMounted: true,
      consoleErrorCount: 0,
      pageErrorCount: 0,
      failedRequestCount: 0,
      sampleErrors: [],
    };
    if (telemetryAtt?.body) {
      try {
        telemetry = { ...telemetry, ...JSON.parse(telemetryAtt.body.toString('utf8')) };
      } catch {}
    }

    const diffAtt = result.attachments.find((a) => a.contentType === 'image/png' && a.name.endsWith('-diff.png'));
    const actualAtt =
      result.attachments.find((a) => a.contentType === 'image/png' && a.name.endsWith('-actual.png')) ||
      result.attachments.find((a) => a.name === 'latest-preview');

    const rawError = result.errors?.map((e) => stripAnsi(e.message || e.value)).join(' | ') || '';
    const diffMatch = /(\d+)\s+pixels\s*\(ratio\s*([\d.]+)/i.exec(rawError);

    this.reports.push({
      ...telemetry,
      status: result.status === 'passed' ? 'SUCCESS' : 'FAIL',
      durationMs: Math.round(result.duration),
      visualDiffDetected: Boolean(diffAtt || diffMatch),
      diffPixels: diffMatch ? Number(diffMatch[1]) : 0,
      diffRatio: diffMatch ? Number(diffMatch[2]) : 0,
      screenshotPath: actualAtt?.path || null,
      diffPath: diffAtt?.path || null,
      error: rawError.slice(0, 600),
    });
  }

  async onEnd() {
    if (this.reports.length === 0) return;

    const outFile = process.env.REPORT_OUT_FILE?.trim();
    if (outFile) {
      await fs.writeFile(outFile, JSON.stringify(this.reports, null, 2));
    }

    const skipLoki = process.env.DRY_RUN === 'true' || process.env.SKIP_LOKI === 'true';
    const res = await sendReportsToLoki(this.reports, { dryRun: skipLoki });

    if (res.sent) {
      console.log(`\n[grafana-loki] Pushed ${this.reports.length} browser report(s).`);
    } else {
      console.log(`\n[grafana-loki] Skipped live push (${res.reason}).`);
      if (process.env.DRY_RUN === 'true') {
        console.log(JSON.stringify(buildLokiPayload(this.reports), null, 2));
      }
    }
  }
}
