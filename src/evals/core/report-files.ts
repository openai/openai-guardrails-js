import { randomUUID } from 'node:crypto';
import type { GuardrailMetrics, SampleResult } from './types';

function reportTimestamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/:/g, '-');
}

export function createRunId(): string {
  return `${reportTimestamp()}_${randomUUID()}`;
}

// Project onto known fields before serialization. Never pass sample objects,
// caller-supplied IDs, details or arbitrary dataset labels to JSON.stringify.
export function reportSample(result: SampleResult, index: number, guardrails: ReadonlySet<string>) {
  function flags(values: Record<string, boolean>) {
    return Object.fromEntries(
      Object.entries(values).filter(
        ([name, flag]) => guardrails.has(name) && typeof flag === 'boolean'
      )
    );
  }

  return {
    id: String(index + 1),
    expectedTriggers: flags(result.expectedTriggers),
    triggered: flags(result.triggered),
  };
}

export function numericFields(value: unknown, fields: string[]): Record<string, number> {
  if (!value || typeof value !== 'object') return {};
  const allowed = new Set(fields);
  return Object.fromEntries(
    Object.entries(value).filter(([name, item]) => allowed.has(name) && typeof item === 'number')
  );
}

export function reportMetrics(metrics: Record<string, GuardrailMetrics | Record<string, number>>) {
  const fields = [
    'precision',
    'recall',
    'f1Score',
    'truePositives',
    'trueNegatives',
    'falsePositives',
    'falseNegatives',
    'totalSamples',
    'roc_auc',
    'prec_at_r80',
    'prec_at_r90',
    'prec_at_r95',
    'recall_at_fpr01',
  ];
  return Object.fromEntries(
    Object.entries(metrics).map(([name, values]) => [name, numericFields(values, fields)])
  );
}

/** Standalone reports retain their timestamp-only names. */
export async function writeJsonReport(
  results: SampleResult[],
  metrics: Record<string, GuardrailMetrics>,
  outputDir: string,
  reportId = reportTimestamp()
): Promise<void> {
  if (results.length === 0) {
    throw new Error('Cannot save empty results list');
  }
  if (Object.keys(metrics).length === 0) {
    throw new Error('Cannot save empty metrics dictionary');
  }

  try {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    await fs.mkdir(outputDir, { recursive: true });

    const suffix = encodeURIComponent(reportId);
    const resultsFile = path.join(outputDir, `eval_results_${suffix}.jsonl`);
    const metricsFile = path.join(outputDir, `eval_metrics_${suffix}.json`);
    const guardrails = new Set(Object.keys(metrics));
    const lines = results.map((result, index) =>
      JSON.stringify(reportSample(result, index, guardrails))
    );
    await fs.writeFile(resultsFile, lines.join('\n'), { flag: 'wx' });
    try {
      await fs.writeFile(metricsFile, JSON.stringify(reportMetrics(metrics), null, 2), {
        flag: 'wx',
      });
    } catch (error) {
      // Only this save created the results file. Don't pair it with older metrics.
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        await fs.unlink(resultsFile);
      }
      throw error;
    }

    console.info(`Results saved to ${resultsFile}`);
    console.info(`Metrics saved to ${metricsFile}`);
  } catch (error) {
    console.error('Failed to save results:', error);
    throw error;
  }
}
