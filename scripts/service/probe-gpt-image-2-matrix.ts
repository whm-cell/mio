#!/usr/bin/env node
/**
 * 有界 live 取证：GPT-Image-2 矩阵档位 × 比例（每组合至多 1 次 POST）。
 * 需 MIO_RUN_GPT_IMAGE_MATRIX_PROBE=yes 与 ONELINK_API_KEY（或 .env 中可读凭据）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { GPT_IMAGE_2_RESOLUTION_MAP } from '../../src/generations/image/gpt-image-2-matrix.ts';

const RUN = process.env.MIO_RUN_GPT_IMAGE_MATRIX_PROBE === 'yes';
const model = process.env.MIO_GPT_IMAGE_MATRIX_MODEL ?? 'gpt-image-2';
const tiers = (process.env.MIO_GPT_IMAGE_MATRIX_TIERS ?? '2K,3K,4K')
  .split(',')
  .map((s) => s.trim());
const ratios = (process.env.MIO_GPT_IMAGE_MATRIX_RATIOS ?? '1:1,16:9,9:16')
  .split(',')
  .map((s) => s.trim());

function loadApiKey(): string {
  if (process.env.ONELINK_API_KEY?.trim()) return process.env.ONELINK_API_KEY.trim();
  try {
    const env = readFileSync(resolve(process.cwd(), '.env'), 'utf8');
    for (const line of env.split('\n')) {
      const m = /^(?:ONELINK_API_KEY|MIO_ONELINK_API_KEY)=(.+)$/.exec(line.trim());
      if (m?.[1]) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch {
    /* no .env */
  }
  throw new Error('PROBE_API_KEY_MISSING');
}

async function probe(pixel: string, tier: string, ratio: string) {
  const key = loadApiKey();
  const response = await fetch('https://api.onelinkai.cloud/v1/images/generations', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      prompt: 'A flat blue square centered on white background.',
      size: pixel,
      quality: 'max',
    }),
  });
  const requestId = response.headers.get('x-request-id') ?? null;
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 200) };
  }
  return { tier, ratio, pixel, status: response.status, requestId, body: parsed };
}

async function main() {
  if (!RUN) {
    console.error('Set MIO_RUN_GPT_IMAGE_MATRIX_PROBE=yes to run live probes.');
    process.exit(1);
  }
  const results = [];
  for (const tier of tiers) {
    if (!(tier in GPT_IMAGE_2_RESOLUTION_MAP)) {
      console.error(`Unknown tier: ${tier}`);
      process.exit(1);
    }
    const row = GPT_IMAGE_2_RESOLUTION_MAP[tier as keyof typeof GPT_IMAGE_2_RESOLUTION_MAP];
    for (const ratio of ratios) {
      const pixel = row[ratio as keyof typeof row];
      if (!pixel) {
        console.error(`No pixel for ${tier} ${ratio}`);
        process.exit(1);
      }
      results.push(await probe(pixel, tier, ratio));
    }
  }
  console.log(JSON.stringify({ model, results }, null, 2));
  const failed = results.filter((r) => r.status !== 200);
  process.exit(failed.length ? 2 : 0);
}

void main();
