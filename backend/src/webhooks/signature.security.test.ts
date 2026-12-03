import {
  formatSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
} from "./signature";

describe("webhook signatures and replay protection", () => {
  const secret = "whsec_test_secret";
  const body = JSON.stringify({ type: "generation.succeeded", data: { id: "gen_test" } });
  const deliveryId = "delivery_123";
  const timestamp = 1_700_000_000;

  it("accepts a fresh signed delivery once and rejects a duplicate replay", () => {
    const signed = signWebhookPayload(secret, body, deliveryId, timestamp);
    const seen = new Set<string>();
    const options = {
      secret,
      rawBody: body,
      deliveryId,
      signatureHeader: formatSignatureHeader(signed),
      now: timestamp + 30,
      seenReplayKeys: seen,
    };

    expect(verifyWebhookSignature(options)).toMatchObject({ valid: true });
    expect(verifyWebhookSignature(options)).toMatchObject({ valid: false, reason: "replayed" });
  });

  it("rejects a captured payload replayed a day later", () => {
    const signed = signWebhookPayload(secret, body, deliveryId, timestamp);
    const verification = verifyWebhookSignature({
      secret,
      rawBody: body,
      deliveryId,
      signatureHeader: formatSignatureHeader(signed),
      now: timestamp + 86_400,
    });

    expect(verification).toEqual({ valid: false, reason: "expired" });
  });

  it("rejects a signature when the raw payload changes", () => {
    const signed = signWebhookPayload(secret, body, deliveryId, timestamp);
    expect(verifyWebhookSignature({
      secret,
      rawBody: `${body} `,
      deliveryId,
      signatureHeader: formatSignatureHeader(signed),
      now: timestamp,
    })).toEqual({ valid: false, reason: "invalid_signature" });
  });
});
