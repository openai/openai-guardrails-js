import { randomUUID } from 'node:crypto';
import type { GuardrailMetrics, SampleResult } from './types';

function reportTimestamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/:/g, '-');
}

export function createRunId(): string {
  return `${reportTimestamp()}_${randomUUID()}`;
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
    const lines = results.map((result) => JSON.stringify(result));
    await fs.writeFile(resultsFile, lines.join('\n'), { flag: 'wx' });
    try {
      await fs.writeFile(metricsFile, JSON.stringify(metrics, null, 2), { flag: 'wx' });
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
