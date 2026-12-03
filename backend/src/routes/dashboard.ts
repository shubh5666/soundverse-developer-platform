import { Router } from "express";
import { z } from "zod";
import { requireDashboardAuth } from "../middleware/dashboard-auth";
import { asyncRoute } from "../lib/http";
import { parse } from "../lib/validation";
import { getAccount, getUsage } from "../services/accounts";
import { createApiKey, listApiKeys, revokeApiKey, rotateApiKey } from "../services/api-keys";
import { listGenerations, serializeGeneration } from "../services/generations";
import { createWebhookEndpoint, deleteWebhookEndpoint, listWebhookEndpoints } from "../services/webhooks";
import { signedAudioUrl } from "../storage/audio-storage";
import { requireOwner } from "../middleware/owner-only";
import { inviteTeamMember, listTeamMembers } from "../services/teams";
import { config } from "../config";

const keySchema = z.object({
  name: z.string().trim().min(1).max(100),
  mode: z.enum(["test", "live"]),
  scopes: z.array(z.enum(["generations:read", "generations:write"])).min(1).max(2),
});
const webhookSchema = z.object({
  url: z.string().url().max(2048),
  events: z.array(z.enum(["generation.succeeded", "generation.failed"])).min(1).max(2).optional(),
});
const teamInvitationSchema = z.object({ email: z.string().email().max(320), role: z.enum(["owner", "developer"]) });

export const dashboardRouter = Router();
dashboardRouter.use(requireDashboardAuth);

dashboardRouter.get("/account", asyncRoute(async (req, res) => {
  res.json({ account: await getAccount(req.dashboardPrincipal!.accountId) });
}));
dashboardRouter.get("/usage", asyncRoute(async (req, res) => {
  res.json({ usage: await getUsage(req.dashboardPrincipal!.accountId) });
}));
dashboardRouter.get("/team", asyncRoute(async (req, res) => {
  res.json({ members: await listTeamMembers(req.dashboardPrincipal!.accountId) });
}));
dashboardRouter.post("/team/invitations", requireOwner, asyncRoute(async (req, res) => {
  const input = parse(teamInvitationSchema, req.body);
  const invited = await inviteTeamMember({ ...input, accountId: req.dashboardPrincipal!.accountId, actorUserId: req.dashboardPrincipal!.userId, appBaseUrl: config.appBaseUrl });
  if (config.env !== "production") console.info(`Team invitation for ${input.email}: ${invited.acceptanceUrl}`);
  res.status(201).json({
    invitation: { id: invited.invitation.id, email: input.email, role: input.role, expires_at: invited.invitation.expires_at },
    ...(process.env.NODE_ENV === "test" ? { acceptance_url: invited.acceptanceUrl } : {}),
  });
}));
dashboardRouter.get("/keys", asyncRoute(async (req, res) => {
  res.json({ keys: await listApiKeys(req.dashboardPrincipal!.accountId) });
}));
dashboardRouter.post("/keys", requireOwner, asyncRoute(async (req, res) => {
  const input = parse(keySchema, req.body);
  const result = await createApiKey({ ...input, accountId: req.dashboardPrincipal!.accountId, actorUserId: req.dashboardPrincipal!.userId });
  res.status(201).json({ api_key: result.key, secret: result.secret });
}));
dashboardRouter.post("/keys/:id/rotate", requireOwner, asyncRoute(async (req, res) => {
  const id = parse(z.object({ id: z.string().uuid() }), req.params).id;
  const result = await rotateApiKey({ accountId: req.dashboardPrincipal!.accountId, keyId: id, actorUserId: req.dashboardPrincipal!.userId });
  res.status(201).json({ api_key: result.key, secret: result.secret });
}));
dashboardRouter.delete("/keys/:id", requireOwner, asyncRoute(async (req, res) => {
  const id = parse(z.object({ id: z.string().uuid() }), req.params).id;
  await revokeApiKey({ accountId: req.dashboardPrincipal!.accountId, keyId: id, actorUserId: req.dashboardPrincipal!.userId });
  res.status(204).end();
}));
dashboardRouter.get("/generations", asyncRoute(async (req, res) => {
  const limit = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }), req.query).limit;
  const jobs = await listGenerations({ accountId: req.dashboardPrincipal!.accountId, limit });
  res.json({ generations: jobs.slice(0, limit ?? 20).map((job) => serializeGeneration(job, job.output_object_key ? signedAudioUrl(job.public_id) : undefined)) });
}));
dashboardRouter.get("/webhooks", asyncRoute(async (req, res) => {
  res.json({ endpoints: await listWebhookEndpoints(req.dashboardPrincipal!.accountId) });
}));
dashboardRouter.post("/webhooks", requireOwner, asyncRoute(async (req, res) => {
  const input = parse(webhookSchema, req.body);
  const created = await createWebhookEndpoint({ ...input, accountId: req.dashboardPrincipal!.accountId, actorUserId: req.dashboardPrincipal!.userId });
  res.status(201).json({ endpoint: created.endpoint, secret: created.secret });
}));
dashboardRouter.delete("/webhooks/:id", requireOwner, asyncRoute(async (req, res) => {
  const id = parse(z.object({ id: z.string().uuid() }), req.params).id;
  await deleteWebhookEndpoint({ accountId: req.dashboardPrincipal!.accountId, endpointId: id, actorUserId: req.dashboardPrincipal!.userId });
  res.status(204).end();
}));
