import { Router } from "express";
import { z } from "zod";
import { asyncRoute } from "../lib/http";
import { parse } from "../lib/validation";
import { login, logout, registerUser, verifyEmail } from "../services/auth";
import { acceptTeamInvitation } from "../services/teams";
import { requireDashboardAuth } from "../middleware/dashboard-auth";
import { getAccount } from "../services/accounts";
import { query } from "../db/pool";

const registrationSchema = z.object({
  email: z.string().email().max(320),
  password: z.string().min(12).max(128),
  account_name: z.string().trim().min(1).max(160).optional(),
  display_name: z.string().trim().min(1).max(160).optional(),
});
const loginSchema = z.object({ email: z.string().email().max(320), password: z.string().min(1).max(128) });
const teamAcceptanceSchema = z.object({ token: z.string().min(20).max(512), password: z.string().min(12).max(128), display_name: z.string().trim().min(1).max(160) });

export const authRouter = Router();

authRouter.post("/register", asyncRoute(async (req, res) => {
  const input = parse(registrationSchema, req.body);
  const registered = await registerUser({
    email: input.email,
    password: input.password,
    accountName: input.account_name,
    displayName: input.display_name,
  });
  res.status(201).json({
    user: registered.user,
    message: "Account created. Verify the link printed to the server log before signing in.",
    ...(process.env.NODE_ENV === "test" ? { verification_url: registered.verificationUrl } : {}),
  });
}));

authRouter.get("/verify", asyncRoute(async (req, res) => {
  const token = parse(z.object({ token: z.string().min(20).max(512) }), req.query).token;
  await verifyEmail(token);
  res.json({ message: "Email verified. You can now sign in." });
}));

authRouter.post("/team/accept", asyncRoute(async (req, res) => {
  const input = parse(teamAcceptanceSchema, req.body);
  const user = await acceptTeamInvitation({ token: input.token, password: input.password, displayName: input.display_name });
  res.status(201).json({ user, message: "Team invitation accepted. You can now sign in." });
}));

authRouter.post("/login", asyncRoute(async (req, res) => {
  const input = parse(loginSchema, req.body);
  const authenticated = await login(input.email, input.password);
  res.cookie("sv_session", authenticated.token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  });
  res.json({ user: authenticated.user });
}));

authRouter.post("/logout", requireDashboardAuth, asyncRoute(async (req, res) => {
  await logout(req.dashboardPrincipal!.sessionId);
  res.clearCookie("sv_session", { path: "/" });
  res.status(204).end();
}));

authRouter.get("/me", requireDashboardAuth, asyncRoute(async (req, res) => {
  const principal = req.dashboardPrincipal!;
  const user = await query<{ id: string; email: string; display_name: string; role: "owner" | "developer"; email_verified_at: Date | null; created_at: Date }>(
    "SELECT id, email, display_name, role, email_verified_at, created_at FROM users WHERE id = $1",
    [principal.userId],
  );
  res.json({ user: user.rows[0], account: await getAccount(principal.accountId) });
}));
