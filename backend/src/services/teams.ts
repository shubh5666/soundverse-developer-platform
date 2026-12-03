import { query, transaction } from "../db/pool";
import { errors } from "../lib/errors";
import { hashPassword, randomToken, sha256Hex } from "../lib/crypto";
import { audit } from "./auth";

export type TeamRole = "owner" | "developer";

export async function listTeamMembers(accountId: string) {
  const result = await query<{ id: string; email: string; display_name: string; role: TeamRole; email_verified_at: Date | null; created_at: Date }>(
    "SELECT id, email, display_name, role, email_verified_at, created_at FROM users WHERE account_id = $1 ORDER BY created_at ASC",
    [accountId],
  );
  return result.rows;
}

export async function inviteTeamMember(input: { accountId: string; actorUserId: string; email: string; role: TeamRole; appBaseUrl: string }) {
  const rawToken = randomToken();
  const tokenHash = sha256Hex(rawToken);
  const email = input.email.trim().toLowerCase();
  const invitation = await transaction(async (client) => {
    const existing = await client.query("SELECT 1 FROM users WHERE lower(email) = lower($1)", [email]);
    if (existing.rowCount) throw errors.conflict("email_already_registered", "That email already belongs to a user.");
    await client.query("UPDATE team_invitations SET expires_at = now() WHERE account_id = $1 AND lower(email) = lower($2) AND accepted_at IS NULL", [input.accountId, email]);
    const created = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO team_invitations (account_id, email, role, token_hash, invited_by_user_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + interval '7 days') RETURNING id, expires_at`,
      [input.accountId, email, input.role, tokenHash, input.actorUserId],
    );
    await audit(client, input.accountId, input.actorUserId, "team.invited", "team_invitation", created.rows[0]!.id, { email, role: input.role });
    return created.rows[0]!;
  });
  return { invitation, acceptanceUrl: `${input.appBaseUrl}/api/auth/team/accept?token=${encodeURIComponent(rawToken)}` };
}

export async function acceptTeamInvitation(input: { token: string; password: string; displayName: string }) {
  const tokenHash = sha256Hex(input.token);
  const passwordHash = await hashPassword(input.password);
  return transaction(async (client) => {
    const invitation = await client.query<{ id: string; account_id: string; email: string; role: TeamRole }>(
      `SELECT id, account_id, email, role FROM team_invitations
       WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now() FOR UPDATE`,
      [tokenHash],
    );
    const row = invitation.rows[0];
    if (!row) throw errors.badRequest("invalid_team_invitation", "The team invitation is invalid or expired.");
    const user = await client.query<{ id: string; email: string; display_name: string; role: TeamRole; email_verified_at: Date; created_at: Date }>(
      `INSERT INTO users (account_id, email, password_hash, display_name, email_verified_at, role)
       VALUES ($1, $2, $3, $4, now(), $5)
       RETURNING id, email, display_name, role, email_verified_at, created_at`,
      [row.account_id, row.email, passwordHash, input.displayName.trim(), row.role],
    );
    await client.query("UPDATE team_invitations SET accepted_at = now() WHERE id = $1", [row.id]);
    await audit(client, row.account_id, user.rows[0]!.id, "team.invitation_accepted", "team_invitation", row.id, { role: row.role });
    return user.rows[0]!;
  });
}
