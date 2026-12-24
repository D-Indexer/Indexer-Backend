/**
 * Benchmark comparing `JSON.stringify` vs startup-compiled Zod serializer
 * on a realistic `GET /folders?limit=100` payload.
 *
 * Usage:
 *   npx tsx scripts/bench-serialize.ts
 */
import { performance } from 'node:perf_hooks';
import { serializeFolderPage, FolderPageResponse } from '../src/validation/responseSchemas';

const ITEM_COUNT = 100;
const WARMUP_ITERATIONS = 500;
const BENCH_ITERATIONS = 5_000;

function buildSamplePayload(count: number): FolderPageResponse {
  const baseTime = Date.parse('2026-01-15T12:00:00.000Z');
  const items = Array.from({ length: count }, (_, idx) => {
    const claimedAt = new Date(baseTime + idx * 60_000);
    const updatedAt = new Date(baseTime + idx * 60_000 + 30_000);
    return {
      owner: `G${String(idx).padStart(55, 'A')}`,
      name: `folder-${idx}`,
      templateId: idx % 3 === 0 ? null : (idx % 10) + 1,
      claimedAt,
      updatedAt,
      // Simulate extra internal DB columns that the compiled serializer strips
      last_event_id: `evt-${idx}`,
      moderation_updated_at: updatedAt.toISOString(),
      raw_xdr: 'AAAAAQAAAA==',
    };
  });

  return {
    items,
    nextCursor: 'eyJvcmRlciI6ImNsYWltZWRfYXQiLCJhdCI6IjIwMjYtMDEtMTVUMTM6NDA6MDAuMDAwWiIsIm93bmVyIjoiR0FBQSJ9',
  };
}

function measure(name: string, fn: () => string, iterations: number): { totalMs: number; opsPerSec: number; bytes: number } {
  let lastLen = 0;
  for (let i = 0; i < WARMUP_ITERATIONS; i++) {
    lastLen = fn().length;
  }

  const start = performance.now();
  for (let i = 0; i < iterations; i++) {
    lastLen = fn().length;
  }
  const totalMs = performance.now() - start;
  const opsPerSec = (iterations / totalMs) * 1000;

  console.log(
    `${name.padEnd(28)} | ${totalMs.toFixed(2).padStart(8)} ms | ${opsPerSec.toFixed(0).padStart(10)} ops/s | ${(totalMs * 1000 / iterations).toFixed(2).padStart(7)} us/op | ${lastLen} bytes`
  );

  return { totalMs, opsPerSec, bytes: lastLen };
}

function main(): void {
  const payload = buildSamplePayload(ITEM_COUNT);
  console.log(`Benchmarking GET /folders?limit=${ITEM_COUNT} (${BENCH_ITERATIONS} iterations, ${WARMUP_ITERATIONS} warmup)\n`);

  const nativeResult = measure('JSON.stringify', () => JSON.stringify(payload), BENCH_ITERATIONS);
  const compiledResult = measure('serializeFolderPage (Zod)', () => serializeFolderPage(payload), BENCH_ITERATIONS);

  const ratio = nativeResult.totalMs / compiledResult.totalMs;
  console.log(`\nRelative speed: ${ratio.toFixed(2)}x (compiled vs JSON.stringify)`);
  console.log(`Payload reduction (stripped internal fields): ${nativeResult.bytes - compiledResult.bytes} bytes`);
}

main();
