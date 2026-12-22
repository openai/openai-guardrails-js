import { readDataset } from './dataset';
import type { DatasetLoader, Sample } from './types';

/**
 * Loads and validates datasets from JSONL files.
 */
export class JsonlDatasetLoader implements DatasetLoader {
  /** Load validated samples or reject the entire dataset on any invalid record. */
  async load(path: string): Promise<Sample[]> {
    const { samples, errors } = await readDataset(path);
    if (errors.length) {
      throw new Error(`Dataset validation failed: ${errors.join(', ')}`);
    }
    console.info(`Loaded ${samples.length} samples from ${path}`);
    return samples;
  }
}
