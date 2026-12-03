import { hmacSha256, secureEqual } from "../lib/crypto";

export interface WebhookSignature {
  timestamp: number;
  deliveryId: string;
  signature: string;
}

export interface SignatureVerification {
  valid: boolean;
  reason?: "invalid_timestamp" | "expired" | "invalid_signature" | "replayed";
  replayKey?: string;
}

export function webhookSigningPayload(timestamp: number, deliveryId: string, rawBody: string | Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${timestamp}.${deliveryId}.`, "utf8"),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8"),
  ]);
}

export function signWebhookPayload(
  secret: string,
  rawBody: string | Buffer,
  deliveryId: string,
  timestamp = Math.floor(Date.now() / 1000),
): WebhookSignature {
  return {
    timestamp,
    deliveryId,
    signature: hmacSha256(secret, webhookSigningPayload(timestamp, deliveryId, rawBody)),
  };
}

export function formatSignatureHeader(signature: WebhookSignature): string {
  return `t=${signature.timestamp},v1=${signature.signature}`;
}

export function parseSignatureHeader(header: string | undefined): { timestamp: number; signature: string } | null {
  if (!header) return null;
  const fields = new Map(
    header.split(",").map((part) => {
      const [key, value] = part.trim().split("=", 2);
      return [key, value];
    }),
  );
  const timestamp = Number(fields.get("t"));
  const signature = fields.get("v1");
  if (!Number.isSafeInteger(timestamp) || !signature || !/^[a-f0-9]{64}$/i.test(signature)) return null;
  return { timestamp, signature };
}

/**
 * Verifies the signature and a short timestamp window. Consumers should persist
 * `replayKey` and reject a key they have already accepted; a Set is supported for
 * simple applications/tests.
 */
export function verifyWebhookSignature(options: {
  secret: string;
  rawBody: string | Buffer;
  deliveryId: string | undefined;
  signatureHeader: string | undefined;
  now?: number;
  toleranceSeconds?: number;
  seenReplayKeys?: Set<string>;
}): SignatureVerification {
  const parsed = parseSignatureHeader(options.signatureHeader);
  if (!parsed || !options.deliveryId) return { valid: false, reason: "invalid_timestamp" };
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  if (Math.abs(now - parsed.timestamp) > tolerance) return { valid: false, reason: "expired" };
  const expected = hmacSha256(
    options.secret,
    webhookSigningPayload(parsed.timestamp, options.deliveryId, options.rawBody),
  );
  if (!secureEqual(expected, parsed.signature)) return { valid: false, reason: "invalid_signature" };
  const replayKey = `${options.deliveryId}.${parsed.timestamp}.${parsed.signature}`;
  if (options.seenReplayKeys?.has(replayKey)) return { valid: false, reason: "replayed", replayKey };
  options.seenReplayKeys?.add(replayKey);
  return { valid: true, replayKey };
}
