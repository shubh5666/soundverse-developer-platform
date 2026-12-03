import type { GenerationRow } from "../services/generations";
import type { AudioFormat } from "../types";

export class ProviderError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface ProviderResult {
  audio: Buffer;
  durationSec: number;
  format: AudioFormat;
  model: string;
  providerJobId?: string;
}

export interface MusicProvider {
  readonly name: string;
  generate(job: GenerationRow, signal: AbortSignal): Promise<ProviderResult>;
}
