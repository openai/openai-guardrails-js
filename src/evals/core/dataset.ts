import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  checkJsonDepth,
  MAX_DATASET_BYTES,
  MAX_RECORD_BYTES,
  MAX_SAMPLES,
  sampleConversation,
} from './limits';
import type { RawSample, Sample } from './types';

const MAX_ERRORS = 20;

function parseSample(line: string): Sample {
  let raw: RawSample;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error('Invalid JSON');
  }
  checkJsonDepth(raw);
  if (!raw?.id || typeof raw.id !== 'string') {
    throw new Error('Missing or invalid id field');
  }
  if (!raw.data || typeof raw.data !== 'string') {
    throw new Error('Missing or invalid data field');
  }
  const expectedTriggers = raw.expectedTriggers || raw.expected_triggers;
  if (!expectedTriggers || typeof expectedTriggers !== 'object') {
    throw new Error('Missing or invalid expectedTriggers/expected_triggers field');
  }
  sampleConversation(raw.data);
  return { id: raw.id, data: raw.data, expectedTriggers };
}

/** Validate and load the same bytes, even if the path is replaced during the read. */
export async function readDataset(path: string) {
  const samples: Sample[] = [];
  const errors: string[] = [];
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error) => {
    if (error.code === 'ENOENT') throw new Error(`Dataset file not found: ${path}`);
    throw error;
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('Dataset must be a regular file');
    const sizeError = `Dataset exceeds ${MAX_DATASET_BYTES} bytes`;
    if (stat.size > MAX_DATASET_BYTES) return { samples, errors: [sizeError] };

    // Allow one extra byte to distinguish a full record from an oversized one.
    const buffer = Buffer.allocUnsafe(MAX_RECORD_BYTES + 1);
    let buffered = 0;
    let bytes = 0;
    let lineNumber = 0;
    let records = 0;
    while (true) {
      // Also limit actual reads if the file grows or its reported size is inaccurate.
      const available = Math.min(buffer.length - buffered, MAX_DATASET_BYTES + 1 - bytes);
      const { bytesRead } = await file.read(buffer, buffered, available);
      bytes += bytesRead;
      if (bytes > MAX_DATASET_BYTES) return { samples, errors: [sizeError] };

      const chunk = buffer.subarray(0, buffered + bytesRead);
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        if (newline === -1 && bytesRead > 0) break;

        lineNumber++;
        const end = newline === -1 ? chunk.length : newline;
        const line = chunk.toString('utf8', start, end).trim();
        start = end + 1;
        if (!line) continue;
        if (++records > MAX_SAMPLES) {
          errors.push(`Dataset exceeds ${MAX_SAMPLES} samples`);
          return { samples, errors };
        }
        try {
          samples.push(parseSample(line));
        } catch (error) {
          errors.push(
            `Line ${lineNumber}: ${error instanceof Error ? error.message : String(error)}`
          );
          if (errors.length >= MAX_ERRORS) return { samples, errors };
        }
      }
      if (!bytesRead) break;
      buffered = chunk.length - start;
      if (buffered > MAX_RECORD_BYTES) {
        errors.push(`Line ${lineNumber + 1} exceeds ${MAX_RECORD_BYTES} bytes`);
        break;
      }
      // Keep a partial line as bytes so a read can split a UTF-8 character.
      chunk.copy(buffer, 0, start);
    }
  } finally {
    await file.close();
  }
  return { samples, errors };
}
