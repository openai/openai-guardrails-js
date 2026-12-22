/**
 * Dataset validation utility for guardrail evaluation.
 *
 * This module provides functions for validating evaluation datasets in JSONL format.
 * It checks that each sample conforms to the expected schema and reports errors for invalid entries.
 */

import { readDataset } from './dataset';

/**
 * Validate the entire dataset file.
 *
 * Returns a tuple of [isValid, errorMessages].
 *
 * @param datasetPath - Path to the dataset JSONL file
 * @returns Tuple containing:
 *   - Boolean indicating if validation was successful
 *   - List of error messages
 *
 * @throws {Error} If the dataset file does not exist
 * @throws {Error} If there are any file I/O errors
 */
export async function validateDataset(datasetPath: string): Promise<[boolean, string[]]> {
  const { errors } = await readDataset(datasetPath);
  return errors.length
    ? [false, ['Dataset validation failed!', ...errors]]
    : [true, ['Validation successful!']];
}

/**
 * CLI entry point for dataset validation.
 *
 * @param datasetPath - Path to the evaluation dataset JSONL file
 */
export async function validateDatasetCLI(datasetPath: string): Promise<void> {
  try {
    const [success, messages] = await validateDataset(datasetPath);
    for (const message of messages) {
      console.log(message);
    }
    process.exit(success ? 0 : 1);
  } catch (error) {
    console.error('Error:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
