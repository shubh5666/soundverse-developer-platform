import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import bcrypt from "bcryptjs";
import { config } from "../config";

const BCRYPT_ROUNDS = 12;

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function newGenerationPublicId(): string {
  return `gen_${randomBytes(10).toString("base64url")}`;
}

export function newApiKey(mode: "test" | "live"): { secret: string; prefix: string } {
  const prefix = `sv_${mode}_${randomBytes(9).toString("base64url")}`;
  // Base64url itself may contain underscores, so use a separator it cannot contain.
  return { prefix, secret: `${prefix}.${randomToken(32)}` };
}

export function apiKeyPrefix(secret: string): string | null {
  const [prefix, randomPart, ...rest] = secret.split(".");
  if (!prefix || !randomPart || rest.length) return null;
  return /^sv_(test|live)_[A-Za-z0-9_-]{8,}$/.test(prefix) ? prefix : null;
}

export async function hashApiKey(secret: string): Promise<string> {
  return bcrypt.hash(`${secret}.${config.apiKeyPepper}`, BCRYPT_ROUNDS);
}

export async function verifyApiKey(secret: string, hash: string): Promise<boolean> {
  return bcrypt.compare(`${secret}.${config.apiKeyPepper}`, hash);
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hmacSha256(secret: string, value: string | Buffer): string {
  return createHmac("sha256", secret).update(value).digest("hex");
}

function encryptionKey(): Buffer {
  return createHash("sha256").update(config.webhookEncryptionKey).digest();
}

/** Encrypts a webhook secret so workers can later sign deliveries without retaining plaintext. */
export function encryptSecret(secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, encrypted].map((part) => part.toString("base64url")).join(".");
}

export function decryptSecret(serialized: string): string {
  const [ivString, tagString, payloadString] = serialized.split(".");
  if (!ivString || !tagString || !payloadString) throw new Error("Invalid encrypted secret");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivString, "base64url"));
  decipher.setAuthTag(Buffer.from(tagString, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(payloadString, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export function secureEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function newUuid(): string {
  return randomUUID();
}
