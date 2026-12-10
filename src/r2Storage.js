import fs from 'node:fs/promises';
import { AwsClient } from 'aws4fetch';

export function isR2Configured() {
  return Boolean(
    process.env.R2_ACCOUNT_ID?.trim() &&
      process.env.R2_BUCKET?.trim() &&
      process.env.R2_ACCESS_KEY_ID?.trim() &&
      process.env.R2_SECRET_ACCESS_KEY?.trim()
  );
}

function getR2Client() {
  const accountId = process.env.R2_ACCOUNT_ID?.trim();
  const bucket = process.env.R2_BUCKET?.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim();
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) return null;

  const aws = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' });
  const baseUrl = `https://${accountId}.r2.cloudflarestorage.com/${bucket}`;
  return { aws, baseUrl };
}

export async function uploadPngFileToR2(localFilePath, objectKey) {
  const client = getR2Client();
  if (!client || !localFilePath || !objectKey) return null;
  const body = await fs.readFile(localFilePath);
  const res = await client.aws.fetch(`${client.baseUrl}/${objectKey}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'image/png' },
    body,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`R2 PUT failed (${objectKey}): HTTP ${res.status}`);
  }
  return objectKey;
}

export async function downloadPngFromR2(objectKey) {
  const client = getR2Client();
  if (!client || !objectKey) return null;
  const res = await client.aws.fetch(`${client.baseUrl}/${objectKey}`, {
    method: 'GET',
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`R2 GET failed (${objectKey}): HTTP ${res.status}`);
  }
  const ab = await res.arrayBuffer();
  return Buffer.from(ab);
}
