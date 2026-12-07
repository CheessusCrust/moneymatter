import { describe, expect, it } from '@jest/globals';
import type { ExtractedTransaction } from '@bt/shared/types';

import {
  MIN_CHUNK_CHARS,
  mergeSegmentResults,
  splitLinesIntoChunks,
  transcribeTextInChunks,
  type SegmentResult,
} from './chunked-extraction';

/** A simulated gateway accepts at most this many statement lines per answer. */
const MAX_OK_LINES = 7;

function makeLine(index: number): string {
  return `2026-11-${String((index % 30) + 1).padStart(2, '0')},Muster GmbH,Beschreibung ${index},42.50,E,,,,Ref-${index}`;
}

function makeDocument(lineCount: number): string {
  return Array.from({ length: lineCount }, (_, i) => makeLine(i)).join('\n');
}

/**
 * A run that fails with the retryable truncation code once a segment holds more
 * than `maxOkLines` lines — a gateway whose cap is expressed in output units,
 * not characters.
 */
function cappedRun(maxOkLines: number): (text: string) => Promise<SegmentResult> {
  return async (text: string) => {
    const fields = text.split('\n').map((line) => line.split(','));

    if (fields.length > maxOkLines) {
      return { ok: false, code: 'OUTPUT_TRUNCATED', details: `cut off after ${fields.length} lines` };
    }

    const transactions: ExtractedTransaction[] = fields
      .filter((f) => f.length >= 5 && /^\d{4}-\d{2}-\d{2}$/.test(f[0] ?? ''))
      .map((f) => ({
        date: f[0],
        description: f[1],
        merchant: f[2],
        amount: Number.parseFloat(f[3]),
        type: (f[4] === 'I' ? 'income' : 'expense') as 'income' | 'expense',
        externalReference: f[8]?.length > 0 ? f[8] : undefined,
      }));

    return { ok: true, transactions, metadata: {}, droppedRowCount: 0, tokenCount: { input: text.length / 4, output: 120 } };
  };
}

describe('splitLinesIntoChunks', () => {
  it('keeps every line and never splits a line mid-way', () => {
    const lines = makeDocument(40).split('\n');

    const chunks = splitLinesIntoChunks(lines, 1500);

    expect(chunks.map((c) => c.join('\n')).join('\n')).toBe(makeDocument(40));
    expect(chunks.flat()).toStrictEqual(lines);
  });

  it('returns a single chunk when the document is below the target', () => {
    const lines = ['2026-11-01,Muster,GmbH,42.50,E,,,,Ref-1'].split('\n');

    expect(splitLinesIntoChunks(lines, 5000)).toEqual([lines]);
  });
});

describe('mergeSegmentResults', () => {
  it('de-duplicates rows carrying the same reference', () => {
    const row: ExtractedTransaction = { date: '2026-11-01', description: 'A', merchant: 'M', amount: 5, type: 'expense', externalReference: 'X1' };

    const merged = mergeSegmentResults([
      { ok: true, transactions: [{ ...row }], metadata: {}, droppedRowCount: 1, tokenCount: { input: 10, output: 20 } },
      { ok: true, transactions: [{ ...row }], metadata: {}, droppedRowCount: 2, tokenCount: { input: 30, output: 40 } },
    ]);

    expect(merged.transactions).toHaveLength(1);
    expect(merged.droppedRowCount).toBe(3);
    expect(merged.tokenCount).toEqual({ input: 40, output: 60 });
  });

  it('falls back to date + merchant/description + amount for rows without a reference', () => {
    const row: ExtractedTransaction = { date: '2026-11-01', description: 'A', merchant: 'M', amount: 5, type: 'expense' };

    const merged = mergeSegmentResults([
      { ok: true, transactions: [row], metadata: {}, droppedRowCount: 0, tokenCount: { input: 0, output: 0 } },
      { ok: true, transactions: [{ ...row }], metadata: {}, droppedRowCount: 0, tokenCount: { input: 0, output: 0 } },
    ]);

    expect(merged.transactions).toHaveLength(1);
  });

  it('fills metadata fields from later segments when earlier ones are empty', () => {
    const period = { from: '2026-11-01', to: '2026-11-30' };

    const merged = mergeSegmentResults([
      { ok: true, transactions: [], metadata: { bankName: undefined }, droppedRowCount: 0, tokenCount: { input: 0, output: 0 } },
      { ok: true, transactions: [], metadata: { bankName: 'Bank X', statementPeriod: period }, droppedRowCount: 0, tokenCount: { input: 0, output: 0 } },
    ]);

    expect(merged.metadata.bankName).toBe('Bank X');
    expect(merged.metadata.statementPeriod).toStrictEqual(period);
  });
});

describe('transcribeTextInChunks', () => {
  it('recovers every row from a document whose first-pass chunks get cut off', async () => {
    const text = makeDocument(120); // > quarter-document target, so every first-pass chunk exceeds the cap
    const runSegment = cappedRun(MAX_OK_LINES);

    const result = await transcribeTextInChunks({ text, retryableCode: 'OUTPUT_TRUNCATED', runSegment, logLabel: 'Test' });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.transactions).toHaveLength(120); // every reference is unique: nothing lost or duplicated
    expect(new Set(result.transactions.map((t) => t.date)).size).toBe(30);
    expect(result.tokenCount.output).toBeGreaterThan(0);
  });

  it('propagates a non-retryable failure immediately', async () => {
    const text = makeDocument(120);
    let calls = 0;

    const result = await transcribeTextInChunks({
      text,
      retryableCode: 'OUTPUT_TRUNCATED',
      runSegment: async () => {
        calls += 1;
        return { ok: false, code: 'AI_ERROR' };
      },
      logLabel: 'Test',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('AI_ERROR');
      expect(calls).toBe(1); // the first failure of another kind propagates instead of burning more calls
    }
  });

  it('fails when even the smallest segments are cut off', async () => {
    const result = await transcribeTextInChunks({
      text: makeDocument(120),
      retryableCode: 'OUTPUT_TRUNCATED',
      runSegment: cappedRun(0), // not even a single line fits
      logLabel: 'Test',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('OUTPUT_TRUNCATED');
  });

  it('runs a single-line document without chunking', async () => {
    let calls = 0;

    const result = await transcribeTextInChunks({
      text: '2026-11-01,Muster,GmbH,42.50,E,,,,Ref-1',
      retryableCode: 'OUTPUT_TRUNCATED',
      runSegment: async () => {
        calls += 1;
        return { ok: true, transactions: [], metadata: {}, droppedRowCount: 0, tokenCount: { input: 0, output: 0 } };
      },
      logLabel: 'Test',
    });

    expect(result.ok).toBe(true);
    expect(calls).toBe(1);
  });
});

