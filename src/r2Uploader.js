import fs from 'node:fs/promises';
import { AwsClient } from 'aws4fetch';

/**
 * Optionally uploads Playwright's native actual/diff PNG attachments to Cloudflare R2
 * when R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY are set.
 */
export async function uploadAttachmentsToR2({ siteName, runTimestamp, attachments }) {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const bucket = process.env.R2_BUCKET?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();

  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    return { uploaded: false, actualKey: null, diffKey: null };
  }

  const aws = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });
  const safeSite = siteName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const stamp = runTimestamp.replace(/[:.]/g, '-');
  const baseEndpoint = `https://${accountId}.r2.cloudflarestorage.com/${bucket}`;

  async function uploadPng(attachment, suffix) {
    if (!attachment?.path) return null;
    const body = await fs.readFile(attachment.path);
    const key = `browser-monitor/${safeSite}/${stamp}_${suffix}.png`;
    const res = await aws.fetch(`${baseEndpoint}/${key}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`R2 upload failed for ${key}: HTTP ${res.status}`);
    return key;
  }

  const actualAtt = attachments.find((a) => a.contentType === 'image/png' && a.name.endsWith('-actual.png'));
  const diffAtt = attachments.find((a) => a.contentType === 'image/png' && a.name.endsWith('-diff.png'));

  const [actualKey, diffKey] = await Promise.all([
    uploadPng(actualAtt, 'actual'),
    uploadPng(diffAtt, 'diff'),
  ]);

  return { uploaded: true, actualKey, diffKey };
}
