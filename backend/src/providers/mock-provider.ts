import { config } from "../config";
import type { GenerationRow } from "../services/generations";
import { ProviderError, type MusicProvider, type ProviderResult } from "./types";

function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new ProviderError("provider_timeout", "The mock provider timed out.", true));
    }, { once: true });
  });
}

/** Generate a deterministic PCM WAV tone; tests never invoke or simulate a paid API. */
function mockAudio(job: GenerationRow): Buffer {
  const channels = 1;
  const sampleRate = 8_000;
  const bitsPerSample = 16;
  const samples = sampleRate * Math.max(1, Math.ceil(job.requested_duration_sec));
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples * blockAlign;
  const audio = Buffer.alloc(44 + dataSize);

  audio.write("RIFF", 0, "ascii");
  audio.writeUInt32LE(36 + dataSize, 4);
  audio.write("WAVE", 8, "ascii");
  audio.write("fmt ", 12, "ascii");
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(channels, 22);
  audio.writeUInt32LE(sampleRate, 24);
  audio.writeUInt32LE(byteRate, 28);
  audio.writeUInt16LE(blockAlign, 32);
  audio.writeUInt16LE(bitsPerSample, 34);
  audio.write("data", 36, "ascii");
  audio.writeUInt32LE(dataSize, 40);

  const frequency = 440 + (job.public_id.length % 5) * 30;
  for (let sample = 0; sample < samples; sample += 1) {
    const amplitude = Math.round(Math.sin((2 * Math.PI * frequency * sample) / sampleRate) * 0x1fff);
    audio.writeInt16LE(amplitude, 44 + sample * blockAlign);
  }
  return audio;
}

export class MockMusicProvider implements MusicProvider {
  readonly name = "mock/music-v1";

  async generate(job: GenerationRow, signal: AbortSignal): Promise<ProviderResult> {
    await sleep(config.mockLatencyMs, signal);
    if (config.mockFailureRate > 0 && Math.random() < config.mockFailureRate) {
      throw new ProviderError("mock_provider_failure", "The configured mock provider failure occurred.", true);
    }
    return {
      audio: mockAudio(job),
      durationSec: job.requested_duration_sec,
      format: "wav",
      model: this.name,
      providerJobId: `mock_${job.public_id}`,
    };
  }
}
