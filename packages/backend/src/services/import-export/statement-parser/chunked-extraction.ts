/**
 * Chunks a text-based statement into line-aligned segments and transcribes them
 * one at a time, shrinking a segment that got cut off by the output limit.
 *
 * Reasoning models spend most of an answer's output allowance thinking before
 * writing any rows, and some OpenAI-compatible gateways cap completion_tokens
 * below our own ceiling — either way the whole document exceeds what one
 * response can hold, even though its parts do not fit comfortably. Splitting
 * along line boundaries keeps every transaction row intact; a segment that is
 * still too large is halved until it fits, and the results are merged.
 */
import type { ExtractedMetadata, ExtractedTransaction } from '@bt/shared/types';
import { logger } from '@js/utils';

/** Segments never shrink below this; below it there is nothing left to split. */
export const MIN_CHUNK_CHARS = 1_500;

/** After the first truncation, the document is divided this many times before shrinking further. */
export const CHUNK_SIZE_DIVISIONS = 4;

export interface SegmentSuccess {
  ok: true;
  transactions: ExtractedTransaction[];
  metadata: ExtractedMetadata;
  droppedRowCount: number;
  tokenCount: { input: number; output: number };
}

export interface SegmentFailure {
  ok: false;
  code: string;
  message?: string;
  details?: string;
}

export type SegmentResult = SegmentSuccess | SegmentFailure;

/** Runs one segment of the statement through the model. */
export type RunSegment = (text: string) => Promise<SegmentResult>;

/** Splits line-aligned statement text into chunks of at most `targetChars` characters. */
export function splitLinesIntoChunks(lines: string[], targetChars: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;

  for (const line of lines) {
    if (current.length > 0 && chars + line.length > targetChars) {
      chunks.push(current);
      current = [line];
      chars = line.length;
    } else {
      current.push(line);
      chars += line.length;
    }
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Merges segment results into one extraction. Rows are de-duplicated on the
 * reference when one exists, otherwise on date + merchant/description + amount,
 * so a row appearing at a chunk boundary twice is only kept once. Metadata is
 * filled field by field from the segments in order; tokens and dropped rows
 * are summed.
 */
export function mergeSegmentResults(parts: SegmentSuccess[]): Omit<SegmentSuccess, 'ok'> {
  const seenKeys = new Set<string>();
  const transactions: ExtractedTransaction[] = [];

  for (const part of parts) {
    for (const transaction of part.transactions) {
      const key =
        transaction.externalReference && transaction.externalReference.length > 0
          ? transaction.externalReference
          : `${transaction.date}|${transaction.merchant ?? transaction.description}|${transaction.amount}`;

      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      transactions.push(transaction);
    }
  }

  const metadata: ExtractedMetadata = {};
  for (const part of parts) {
    for (const field of Object.keys(part.metadata) as (keyof ExtractedMetadata)[]) {
      if (metadata[field] == null && part.metadata[field] != null) {
        metadata[field] = part.metadata[field];
      }
    }
  }

  return {
    transactions,
    metadata,
    droppedRowCount: parts.reduce((sum, part) => sum + part.droppedRowCount, 0),
    tokenCount: {
      input: parts.reduce((sum, part) => sum + part.tokenCount.input, 0),
      output: parts.reduce((sum, part) => sum + part.tokenCount.output, 0),
    },
  };
}

/**
 * Transcribes a line-aligned document chunk by chunk. A segment that was cut
 * off by the output limit (`retryableCode`) is halved and retried instead of
 * failing the import; any other failure propagates unchanged. Halving stops at
 * single lines or below `MIN_CHUNK_CHARS`, so it always terminates.
 */
export async function transcribeTextInChunks({
  text,
  retryableCode,
  runSegment,
  logLabel,
}: {
  text: string;
  /** Failure code whose segment gets halved and retried instead of failing the import. */
  retryableCode: string;
  runSegment: RunSegment;
  logLabel: string;
}): Promise<SegmentResult> {
  const lines = text.split(/\r?\n/);
  if (lines.length <= 1) return runSegment(text);

  const targetChars = Math.max(MIN_CHUNK_CHARS, Math.floor(text.length / CHUNK_SIZE_DIVISIONS));
  const chunks = splitLinesIntoChunks(lines, targetChars);

  logger.info(`${logLabel} Retrying a truncated extraction in chunks`, {
    chunks: chunks.length,
    targetChars,
    textLength: text.length,
  });

  const successes: SegmentSuccess[] = [];

  for (const chunk of chunks) {
    const result = await transcribeSegment({ lines: chunk, retryableCode, runSegment, logLabel });

    if (!result.ok) return result;
    successes.push(result);
  }

  return { ok: true, ...mergeSegmentResults(successes) };
}

/** Runs one segment; on the retryable truncation it halves the segment and retries. */
async function transcribeSegment({
  lines,
  retryableCode,
  runSegment,
  logLabel,
}: {
  lines: string[];
  retryableCode: string;
  runSegment: RunSegment;
  logLabel: string;
}): Promise<SegmentResult> {
  const segmentText = lines.join('\n');

  if (lines.length === 1) return runSegment(segmentText);

  // No character floor here: gateways cap completions at their own, often much
  // smaller, limit — a segment below MIN_CHUNK_CHARS can still be cut off and
  // must shrink like any other.

  const result = await runSegment(segmentText);
  if (result.ok || result.code !== retryableCode) return result;

  logger.info(`${logLabel} Segment cut off by the output limit, halving and retrying`, {
    segmentChars: segmentText.length,
    segmentLines: lines.length,
  });

  const midpoint = Math.ceil(lines.length / 2);
  const left = await transcribeSegment({ lines: lines.slice(0, midpoint), retryableCode, runSegment, logLabel });
  if (!left.ok) return left;

  const right = await transcribeSegment({ lines: lines.slice(midpoint), retryableCode, runSegment, logLabel });
  if (!right.ok) return right;

  return { ok: true, ...mergeSegmentResults([left as SegmentSuccess, right as SegmentSuccess]) };
}
