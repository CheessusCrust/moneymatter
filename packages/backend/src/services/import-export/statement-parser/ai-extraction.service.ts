/**
 * AI-powered statement extraction service
 */
import type {
  ExtractedMetadata,
  ExtractedTransaction,
  StatementExtractionResult,
  StatementFileType,
} from '@bt/shared/types';
import { AI_FEATURE } from '@bt/shared/types';
import { t } from '@i18n/index';
import { logger } from '@js/utils';
import {
  AI_MAX_OUTPUT_TOKENS,
  AI_OUTPUT_TRUNCATED_MESSAGE,
  aiCallGuards,
  createAIClient,
  describeMissingAiConfiguration,
  hitOutputCeiling,
} from '@services/ai';
import { trackAiUsage } from '@services/ai/track-ai-usage';
import { getOwnCustomCurrencyCodes } from '@services/currencies/assert-currency-codes-visible';
import { type AIExtractionError, resolveAiExtractionFailure } from '@services/import-export/core/ai-extraction-failure';
import { type ModelMessage, generateText } from 'ai';
import { format } from 'date-fns';

import { transcribeTextInChunks } from './chunked-extraction';
import {
  buildStatementExtractionSystemPrompt,
  createImageExtractionPrompt,
  createTextExtractionPrompt,
  parseAIResponse,
} from './extraction-prompt';
import type { StatementContent } from './prepare-statement-content';

interface AIExtractionParams {
  userId: number;
  content: StatementContent;
  pageCount: number;
  fileType: StatementFileType;
  /** IANA timezone the user's "today" is read in; the server's own zone when absent or unknown. */
  timezone?: string;
}

function todayIn({ timezone }: { timezone?: string }): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date());
  } catch {
    return format(new Date(), 'yyyy-MM-dd');
  }
}

function buildUserMessage({ content, today }: { content: StatementContent; today: string }): ModelMessage {
  if (content.kind === 'text') {
    return { role: 'user', content: createTextExtractionPrompt({ text: content.text }) };
  }

  return {
    role: 'user',
    content: [
      { type: 'text', text: createImageExtractionPrompt({ today }) },
      { type: 'file', data: content.image, mediaType: content.mediaType },
    ],
  };
}

type AIExtractionResultType =
  | { success: true; result: StatementExtractionResult }
  | { success: false; error: AIExtractionError };

/**
 * Extract transactions from statement text using AI
 */
export async function extractTransactionsWithAI({
  userId,
  content,
  pageCount,
  fileType,
  timezone,
}: AIExtractionParams): Promise<AIExtractionResultType> {
  // Get AI client for statement parsing feature
  const aiClient = await createAIClient({
    userId,
    feature: AI_FEATURE.statementParsing,
  });

  if (!aiClient) {
    logger.info('[Statement Parser] AI extraction returned failure', { code: 'NO_AI_CONFIGURED', userId });

    return {
      success: false,
      error: {
        code: 'NO_AI_CONFIGURED',
        message: await describeMissingAiConfiguration({ userId }),
      },
    };
  }

  const customCurrencyCodes = await getOwnCustomCurrencyCodes({ userId });

  // The closure below is defined after the null check, so bind the narrowed value once.
  const client = aiClient;

  /** One transcription attempt over the content it receives; `contentOverride` swaps in a chunk. */
  async function extractOnce({ contentOverride }: { contentOverride?: StatementContent } = {}): Promise<AIExtractionResultType> {
    const extractionContent = contentOverride ?? content;

    try {
      logger.info('[Statement Parser] Starting AI extraction', {
        modelId: aiClient.modelId,
        ...(extractionContent.kind === 'text' ? { textLength: extractionContent.text.length } : { imageBytes: extractionContent.image.length }),
      });

      const { abortSignal, maxRetries } = aiCallGuards({ provider: aiClient.provider });

      const {
        text: responseText,
        usage,
        finishReason,
      } = await generateText({
        model: client.model,
        system: buildStatementExtractionSystemPrompt({ customCurrencyCodes }),
        messages: [buildUserMessage({ content: extractionContent, today: todayIn({ timezone }) })],
        abortSignal,
        maxRetries,
        maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
      });
      await trackAiUsage({ userId, feature: AI_FEATURE.statementParsing, aiClient: client, usage });

      logger.info('[Statement Parser] AI answered', { responseLength: responseText.length, usage, finishReason });

      // A truncated CSV still parses cleanly up to the cut, so without this the
      // transactions that never arrived would look exactly like transactions the
      // statement never had -- a wrong balance instead of an error.
      if (hitOutputCeiling({ finishReason, usage })) {
        logger.info('[Statement Parser] AI extraction returned failure', {
          code: 'OUTPUT_TRUNCATED',
          userId,
          outputTokens: usage?.outputTokens ?? 0,
          maxOutputTokens: AI_MAX_OUTPUT_TOKENS,
          finishReason,
        });

        return {
          success: false,
          error: {
            code: 'OUTPUT_TRUNCATED',
            message: AI_OUTPUT_TRUNCATED_MESSAGE,
            details: `Generation stopped at the ${AI_MAX_OUTPUT_TOKENS}-token output limit (used ${usage?.outputTokens ?? 0}, finishReason: ${finishReason}).`,
          },
        };
      }

      // Parse AI response
      const parsed = parseAIResponse({ response: responseText, customCurrencyCodes });

      if (!parsed) {
        logger.info('[Statement Parser] AI extraction returned failure', {
          code: 'EXTRACTION_FAILED',
          userId,
          reason: 'unparseable-response',
          responseLength: responseText.length,
        });

        return {
          success: false,
          error: {
            code: 'EXTRACTION_FAILED',
            message: t({ key: 'statementParser.aiResponseUnparseable' }),
            details: responseText.slice(0, 500),
          },
        };
      }

      if (parsed.transactions.length === 0) {
        if (parsed.droppedRowCount > 0) {
          logger.info('[Statement Parser] AI extraction returned failure', {
            code: 'EXTRACTION_FAILED',
            userId,
            reason: 'all-rows-dropped',
            droppedRowCount: parsed.droppedRowCount,
          });

          return {
            success: false,
            error: {
              code: 'EXTRACTION_FAILED',
              message: t({ key: 'statementParser.allRowsDropped', variables: { count: parsed.droppedRowCount } }),
              details: responseText.slice(0, 500),
            },
          };
        }

        logger.info('[Statement Parser] AI extraction returned failure', {
          code: 'NO_TRANSACTIONS_FOUND',
          userId,
          contentKind: extractionContent.kind,
          pageCount,
          fileType,
        });

        return {
          success: false,
          error: {
            code: 'NO_TRANSACTIONS_FOUND',
            message: t({ key: 'statementParser.noTransactionsFound' }),
          },
        };
      }

      // Convert to our types
      const transactions: ExtractedTransaction[] = parsed.transactions.map((tx) => ({
        date: tx.date,
        description: tx.description,
        merchant: tx.merchant,
        amount: tx.amount,
        type: tx.type,
        balance: tx.balance ?? undefined,
        confidence: tx.confidence,
        originalAmount: tx.originalAmount,
        originalCurrencyCode: tx.originalCurrencyCode,
        externalReference: tx.externalReference,
      }));

      const metadata: ExtractedMetadata = {
        bankName: parsed.metadata.bankName ?? undefined,
        accountNumberLast4: parsed.metadata.accountNumberLast4 ?? undefined,
        statementPeriod: parsed.metadata.statementPeriod ?? undefined,
        currencyCode: parsed.metadata.currencyCode ?? undefined,
      };

      return {
        success: true,
        result: {
          transactions,
          metadata,
          pageCount,
          fileType,
          tokenCount: {
            input: usage?.inputTokens ?? 0,
            output: usage?.outputTokens ?? 0,
          },
          droppedRowCount: parsed.droppedRowCount,
        },
      };
    } catch (error) {
      const failure = await resolveAiExtractionFailure({ userId, aiClient: client, error, logPrefix: '[Statement Parser]' });

      return { success: false, error: failure.error };
    }
  }

  const result = await extractOnce();

  if (!result.success && result.error.code === 'OUTPUT_TRUNCATED' && content.kind === 'text') {
    // The document exceeded what a single answer could hold -- either a reasoning
    // model spent the whole allowance thinking before writing any row, or the
    // endpoint caps completions below our ceiling. Split along line boundaries and
    // shrink any segment that gets cut off again, instead of asking for smaller imports.
    logger.info('[Statement Parser] Retrying a truncated extraction in chunks', { userId });

    const chunked = await transcribeTextInChunks({
      text: content.text,
      retryableCode: 'OUTPUT_TRUNCATED',
      logLabel: '[Statement Parser] Chunked retry',
      runSegment: async (text) => {
        const single = await extractOnce({ contentOverride: { kind: 'text', text } });

        if (single.success && single.result) {
          return {
            ok: true,
            transactions: single.result.transactions,
            metadata: single.result.metadata,
            droppedRowCount: single.result.droppedRowCount,
            tokenCount: single.result.tokenCount,
          };
        }

        return {
          ok: false,
          code: single.error?.code ?? 'AI_ERROR',
          message: single.error?.message,
          details: single.error?.details,
        };
      },
    });

    if (chunked.ok) {
      logger.info('[Statement Parser] Chunked extraction succeeded', {
        userId,
        transactions: chunked.transactions.length,
        droppedRowCount: chunked.droppedRowCount,
        tokenCount: chunked.tokenCount,
      });

      return {
        success: true,
        result: {
          transactions: chunked.transactions,
          metadata: chunked.metadata,
          pageCount,
          fileType,
          tokenCount: chunked.tokenCount,
          droppedRowCount: chunked.droppedRowCount,
        },
      };
    }

    // Every segment was cut off too -- fall back to the original guidance.
    logger.info('[Statement Parser] Chunked retry also failed', { userId, code: chunked.code });

    return {
      success: false,
      error: {
        code: 'OUTPUT_TRUNCATED',
        message: AI_OUTPUT_TRUNCATED_MESSAGE,
        details: `${result.error.details} The document was also retried in ${chunked.code === 'OUTPUT_TRUNCATED' ? 'line-aligned chunks' : 'several segments'} without success.`,
      },
    };
  }

  return result;
}
