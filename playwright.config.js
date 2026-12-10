import 'dotenv/config';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  snapshotPathTemplate: '{testDir}/baselines/{arg}{ext}',
  updateSnapshots: 'missing',
  fullyParallel: true,
  workers: process.env.MONITOR_WORKERS ? Number(process.env.MONITOR_WORKERS) : 2,
  retries: 0,
  reporter: [
    ['list'],
    ['html', { open: 'never' }],
    ['./src/grafanaReporter.js'],
  ],
  use: {
    headless: true,
  },
});
