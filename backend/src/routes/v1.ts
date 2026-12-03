import { Router } from "express";
import { z } from "zod";
import { requireApiKey } from "../middleware/api-key-auth";
import { asyncRoute } from "../lib/http";
import { errors } from "../lib/errors";
import { parse } from "../lib/validation";
import { getUsage } from "../services/accounts";
import {
  cancelGeneration,
  createGeneration,
  findGeneration,
  findGenerationAudio,
  listGenerations,
  serializeGeneration,
} from "../services/generations";
import { createWebhookEndpoint, deleteWebhookEndpoint, listWebhookEndpoints } from "../services/webhooks";
import { audioContentType, getAudioStorage, signedAudioUrl, verifyAudioUrl } from "../storage/audio-storage";

const generationInput = z.object({
  prompt: z.string().trim().min(1).max(4100),
  duration_sec: z.coerce.number().int().min(3).max(600),
  license: z.enum(["royalty_free", "sync", "full_ownership"]),
  instrumental: z.boolean().optional().default(false),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
});
const webhookInput = z.object({
  url: z.string().url().max(2048),
  events: z.array(z.enum(["generation.succeeded", "generation.failed"])).min(1).max(2).optional(),
});

export const v1Router = Router();

v1Router.get("/audio/:id", asyncRoute(async (req, res) => {
  const params = parse(z.object({ id: z.string().regex(/^gen_[A-Za-z0-9_-]+$/) }), req.params);
  const query = parse(z.object({ expires: z.string(), signature: z.string() }), req.query);
  if (!verifyAudioUrl(params.id, query.expires, query.signature)) {
    throw errors.unauthorized("invalid_audio_url", "The audio URL is invalid or has expired.");
  }
  const job = await findGenerationAudio(params.id);
  try {
    const audio = await getAudioStorage().get(job.output_object_key!);
    res.setHeader("Cache-Control", "private, no-store");
    res.type(audioContentType(job.output_format ?? "mp3")).send(audio);
  } catch {
    throw errors.notFound("audio_not_found", "The audio object is no longer available.");
  }
}));

v1Router.post("/generations", requireApiKey("generations:write"), asyncRoute(async (req, res) => {
  const input = parse(generationInput, req.body);
  const idempotencyKey = req.headers["idempotency-key"];
  if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length < 1 || idempotencyKey.length > 255) {
    throw errors.badRequest("idempotency_key_required", "POST /v1/generations requires a valid Idempotency-Key header.");
  }
  const created = await createGeneration(req.apiPrincipal!, input, idempotencyKey.trim());
  for (const [header, value] of Object.entries(created.rateHeaders)) res.setHeader(header, value);
  res.status(202).json(serializeGeneration(created.generation));
}));

v1Router.get("/generations", requireApiKey("generations:read"), asyncRoute(async (req, res) => {
  const filters = parse(z.object({
    status: z.enum(["queued", "running", "succeeded", "failed", "canceled"]).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().regex(/^gen_[A-Za-z0-9_-]+$/).optional(),
  }), req.query);
  const limit = filters.limit ?? 20;
  const rows = await listGenerations({ accountId: req.apiPrincipal!.accountId, ...filters, limit });
  const visible = rows.slice(0, limit);
  res.json({
    data: visible.map((job) => serializeGeneration(job, job.output_object_key ? signedAudioUrl(job.public_id) : undefined)),
    next_cursor: rows.length > limit ? visible.at(-1)?.public_id ?? null : null,
  });
}));

v1Router.get("/generations/:id", requireApiKey("generations:read"), asyncRoute(async (req, res) => {
  const id = parse(z.object({ id: z.string().regex(/^gen_[A-Za-z0-9_-]+$/) }), req.params).id;
  const job = await findGeneration(req.apiPrincipal!.accountId, id);
  res.json(serializeGeneration(job, job.output_object_key ? signedAudioUrl(job.public_id) : undefined));
}));

v1Router.post("/generations/:id/cancel", requireApiKey("generations:write"), asyncRoute(async (req, res) => {
  const id = parse(z.object({ id: z.string().regex(/^gen_[A-Za-z0-9_-]+$/) }), req.params).id;
  const job = await cancelGeneration(req.apiPrincipal!.accountId, id);
  res.json(serializeGeneration(job));
}));

v1Router.get("/usage", requireApiKey("generations:read"), asyncRoute(async (req, res) => {
  res.json(await getUsage(req.apiPrincipal!.accountId));
}));

v1Router.get("/webhook_endpoints", requireApiKey("generations:read"), asyncRoute(async (req, res) => {
  res.json({ data: await listWebhookEndpoints(req.apiPrincipal!.accountId) });
}));

v1Router.post("/webhook_endpoints", requireApiKey("generations:write"), asyncRoute(async (req, res) => {
  const input = parse(webhookInput, req.body);
  const created = await createWebhookEndpoint({ accountId: req.apiPrincipal!.accountId, ...input });
  res.status(201).json({ endpoint: created.endpoint, secret: created.secret });
}));

v1Router.delete("/webhook_endpoints/:id", requireApiKey("generations:write"), asyncRoute(async (req, res) => {
  const id = parse(z.object({ id: z.string().uuid() }), req.params).id;
  await deleteWebhookEndpoint({ accountId: req.apiPrincipal!.accountId, endpointId: id });
  res.status(204).end();
}));
