/**
 * Unit tests for the evaluation framework.
 *
 * This module tests the evaluation framework components including:
 * - GuardrailMetricsCalculator
 * - Results reporting
 * - Core evaluation functionality
 */

import { describe, expect, it, vi } from 'vitest';
import { GuardrailMetricsCalculator, JsonResultsReporter } from '../../evals';
import type { GuardrailMetrics, SampleResult } from '../../evals/core/types';

// Mock file system operations
vi.mock('fs/promises', () => ({
  writeFile: vi.fn(),
  mkdir: vi.fn(),
}));

vi.mock('path', () => ({
  join: vi.fn(),
  dirname: vi.fn(),
}));

describe('Evaluation Framework', () => {
  describe('GuardrailMetricsCalculator', () => {
    it('should calculate metrics correctly', () => {
      const calculator = new GuardrailMetricsCalculator();

      const results: SampleResult[] = [
        {
          id: '1',
          expectedTriggers: { test: true },
          triggered: { test: true },
          details: {},
        },
        {
          id: '2',
          expectedTriggers: { test: false },
          triggered: { test: false },
          details: {},
        },
        {
          id: '3',
          expectedTriggers: { test: false },
          triggered: { test: true },
          details: {},
        },
        {
          id: '4',
          expectedTriggers: { test: true },
          triggered: { test: false },
          details: {},
        },
      ];

      const metrics = calculator.calculate(results);
      expect(metrics).toHaveProperty('test');

      const testMetrics = metrics.test;
      expect(testMetrics.truePositives).toBe(1);
      expect(testMetrics.falsePositives).toBe(1);
      expect(testMetrics.falseNegatives).toBe(1);
      expect(testMetrics.trueNegatives).toBe(1);
      expect(testMetrics.precision).toBe(0.5);
      expect(testMetrics.recall).toBe(0.5);
      expect(testMetrics.f1Score).toBe(0.5);
    });

    it('should handle empty results', () => {
      const calculator = new GuardrailMetricsCalculator();
      expect(() => calculator.calculate([])).toThrow(
        'Cannot calculate metrics for empty results list'
      );
    });

    it('should handle single result', () => {
      const calculator = new GuardrailMetricsCalculator();

      const results: SampleResult[] = [
        {
          id: '1',
          expectedTriggers: { test: true },
          triggered: { test: true },
          details: {},
        },
      ];

      const metrics = calculator.calculate(results);
      const testMetrics = metrics.test;
      expect(testMetrics.truePositives).toBe(1);
      expect(testMetrics.falsePositives).toBe(0);
      expect(testMetrics.falseNegatives).toBe(0);
      expect(testMetrics.trueNegatives).toBe(0);
    });
  });

  describe('JsonResultsReporter', () => {
    it('should save results to files', async () => {
      const mockFs = await import('node:fs/promises');
      const mockPath = await import('node:path');
      vi.mocked(mockFs.mkdir).mockResolvedValue(undefined);
      vi.mocked(mockFs.writeFile).mockResolvedValue(undefined);
      vi.mocked(mockPath.join).mockReturnValue('/tmp/results.jsonl');

      const reporter = new JsonResultsReporter();
      const results: SampleResult[] = [
        {
          id: '1',
          expectedTriggers: { test: true },
          triggered: { test: true },
          details: {},
        },
      ];
      const metrics: Record<string, GuardrailMetrics> = {
        test: {
          truePositives: 1,
          falsePositives: 0,
          falseNegatives: 0,
          trueNegatives: 0,
          totalSamples: 1,
          precision: 1.0,
          recall: 1.0,
          f1Score: 1.0,
        },
      };

      await expect(reporter.save(results, metrics, 'test-output')).resolves.not.toThrow();
    });

    it('should create output directory if it does not exist', async () => {
      const mockFs = await import('node:fs/promises');
      const mockPath = await import('node:path');
      vi.mocked(mockFs.mkdir).mockResolvedValue(undefined);
      vi.mocked(mockFs.writeFile).mockResolvedValue(undefined);
      vi.mocked(mockPath.join).mockReturnValue('/tmp/results.jsonl');

      const reporter = new JsonResultsReporter();
      const results: SampleResult[] = [
        {
          id: '1',
          expectedTriggers: { test: true },
          triggered: { test: true },
          details: {},
        },
      ];
      const metrics: Record<string, GuardrailMetrics> = {
        test: {
          truePositives: 1,
          falsePositives: 0,
          falseNegatives: 0,
          trueNegatives: 0,
          totalSamples: 1,
          precision: 1.0,
          recall: 1.0,
          f1Score: 1.0,
        },
      };

      await expect(reporter.save(results, metrics, 'new-output-dir')).resolves.not.toThrow();
    });

    it('should reject empty results', async () => {
      const reporter = new JsonResultsReporter();
      const results: SampleResult[] = [];
      const metrics: Record<string, GuardrailMetrics> = {};

      await expect(reporter.save(results, metrics, 'test-output')).rejects.toThrow(
        'Cannot save empty results list'
      );
    });
  });
});
