import { config } from "../config";
import type { GenerationRow } from "../services/generations";
import { ProviderError, type MusicProvider, type ProviderResult } from "./types";

/**
 * ElevenLabs' documented Music REST endpoint returns audio bytes synchronously.
 * This adapter is deliberately credential-gated: no missing-key success is faked.
 */
export class ElevenLabsMusicProvider implements MusicProvider {
  readonly name = `elevenlabs/${config.elevenLabsModel}`;

  async generate(job: GenerationRow, signal: AbortSignal): Promise<ProviderResult> {
    if (!config.elevenLabsApiKey) {
      throw new ProviderError("provider_not_configured", "ELEVENLABS_API_KEY is not configured for live generations.", false);
    }
    let response: Response;
    try {
      response = await fetch("https://api.elevenlabs.io/v1/music", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json", "xi-api-key": config.elevenLabsApiKey },
        body: JSON.stringify({
          prompt: job.prompt,
          music_length_ms: job.requested_duration_sec * 1000,
          model_id: config.elevenLabsModel,
          force_instrumental: job.instrumental,
        }),
      });
    } catch (error) {
      if ((error as { name?: string }).name === "AbortError") {
        throw new ProviderError("provider_timeout", "The music provider timed out.", true);
      }
      throw new ProviderError("provider_network_error", "The music provider could not be reached.", true);
    }
    if (!response.ok) {
      const diagnostic = (await response.text()).slice(0, 500);
      const retryable = response.status === 429 || response.status >= 500;
      throw new ProviderError("provider_rejected_request", `The music provider returned ${response.status}: ${diagnostic}`, retryable);
    }
    return {
      audio: Buffer.from(await response.arrayBuffer()),
      durationSec: job.requested_duration_sec,
      format: "mp3",
      model: this.name,
      providerJobId: response.headers.get("song-id") ?? undefined,
    };
  }
}
