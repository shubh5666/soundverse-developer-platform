import "dotenv/config";
import { config } from "./config";
import { closeDatabase } from "./db/pool";
import { migrate } from "./db/migrate";
import {
  claimNextGeneration,
  completeGeneration,
  heartbeatGeneration,
  requeueGeneration,
} from "./services/generations";
import { processNextWebhookDelivery } from "./services/webhooks";
import { providerForJob } from "./providers";
import { ProviderError } from "./providers/types";
import { audioContentType, audioObjectKey, getAudioStorage } from "./storage/audio-storage";

const MAX_PROVIDER_ATTEMPTS = 3;

export async function processNextGeneration(): Promise<boolean> {
  const job = await claimNextGeneration(config.workerLeaseSeconds);
  if (!job) return false;
  const provider = providerForJob(job.is_test_job, job.provider_attempts);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.providerTimeoutMs);
  const heartbeat = setInterval(() => {
    void heartbeatGeneration(job.id, job.worker_lease_token, config.workerLeaseSeconds).catch((error) => {
      console.error("generation lease heartbeat failed", error);
    });
  }, Math.max(1_000, Math.floor((config.workerLeaseSeconds * 1000) / 2)));
  let storedObjectKey: string | undefined;
  try {
    const result = await provider.generate(job, controller.signal);
    storedObjectKey = audioObjectKey(job.public_id, job.worker_lease_token, result.format);
    await getAudioStorage().put(storedObjectKey, result.audio, audioContentType(result.format));
    const completed = await completeGeneration({
      jobId: job.id,
      leaseToken: job.worker_lease_token,
      status: "succeeded",
      providerName: result.model,
      providerJobId: result.providerJobId,
      outputObjectKey: storedObjectKey,
      outputDurationSec: result.durationSec,
      outputFormat: result.format,
    });
    // A replacement worker may have completed this job after this worker's
    // lease expired. Lease-specific keys make this cleanup safe for its result.
    if ((!completed || completed.status === "canceled") && storedObjectKey) {
      await getAudioStorage().remove(storedObjectKey);
    }
    return true;
  } catch (error) {
    const providerError = error instanceof ProviderError
      ? error
      : new ProviderError("provider_unexpected_error", "The provider or audio storage failed unexpectedly.", true);
    if (providerError.retryable && job.provider_attempts < MAX_PROVIDER_ATTEMPTS && !job.cancel_requested_at) {
      const requeued = await requeueGeneration({
        jobId: job.id,
        leaseToken: job.worker_lease_token,
        errorCode: providerError.code,
        errorMessage: providerError.message,
      });
      if (requeued) return true;
    }
    await completeGeneration({
      jobId: job.id,
      leaseToken: job.worker_lease_token,
      status: "failed",
      providerName: provider.name,
      errorCode: providerError.code,
      errorMessage: providerError.message,
    });
    if (storedObjectKey) await getAudioStorage().remove(storedObjectKey);
    return true;
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
  }
}

export async function processWorkerCycle(): Promise<boolean> {
  const generation = await processNextGeneration();
  const webhook = await processNextWebhookDelivery();
  return generation || webhook;
}

export async function runWorker(signal?: AbortSignal): Promise<void> {
  while (!signal?.aborted) {
    try {
      const worked = await processWorkerCycle();
      if (!worked) await new Promise((resolve) => setTimeout(resolve, config.workerPollMs));
    } catch (error) {
      // One malformed job must not kill the durable worker loop.
      console.error("worker cycle failed", error);
      await new Promise((resolve) => setTimeout(resolve, config.workerPollMs));
    }
  }
}

async function main(): Promise<void> {
  await migrate();
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await runWorker(controller.signal);
  await closeDatabase();
}

if (process.argv[1]?.endsWith("worker.ts") || process.argv[1]?.endsWith("worker.js")) {
  main().catch(async (error) => {
    console.error(error);
    await closeDatabase();
    process.exitCode = 1;
  });
}
