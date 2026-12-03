import http from "node:http";
import https from "node:https";
import { resolveWebhookTarget, type ResolvedWebhookTarget } from "./ssrf";

export interface DeliveryResponse {
  statusCode: number;
  body: string;
  target: ResolvedWebhookTarget;
}

/**
 * Sends a POST directly to a freshly validated numeric address. It sets Host and
 * TLS SNI to the original hostname, refuses automatic redirects, and caps the
 * response body to avoid SSRF data exfiltration through response logging.
 */
export async function deliverWebhook(options: {
  url: string;
  rawBody: string | Buffer;
  headers: Record<string, string>;
  timeoutMs?: number;
}): Promise<DeliveryResponse> {
  const target = await resolveWebhookTarget(options.url);
  const address = target.addresses[0];
  if (!address) throw new Error("Webhook endpoint did not resolve to an address.");
  const isTls = target.url.protocol === "https:";
  const requester = isTls ? https.request : http.request;
  const defaultPort = isTls ? 443 : 80;
  const port = target.url.port ? Number(target.url.port) : defaultPort;
  const hostHeader = target.url.port ? `${target.url.hostname}:${target.url.port}` : target.url.hostname;
  const body = Buffer.isBuffer(options.rawBody) ? options.rawBody : Buffer.from(options.rawBody, "utf8");

  return new Promise<DeliveryResponse>((resolve, reject) => {
    const request = requester(
      {
        protocol: target.url.protocol,
        hostname: address,
        port,
        servername: isTls ? target.url.hostname : undefined,
        method: "POST",
        path: `${target.url.pathname}${target.url.search}`,
        headers: {
          Host: hostHeader,
          "Content-Type": "application/json",
          "Content-Length": String(body.length),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let received = 0;
        response.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received <= 16 * 1024) chunks.push(chunk);
          else response.destroy();
        });
        response.on("end", () => {
          resolve({
            statusCode: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            target,
          });
        });
      },
    );
    request.once("error", reject);
    request.setTimeout(options.timeoutMs ?? 10_000, () => {
      request.destroy(new Error("Webhook delivery timed out."));
    });
    request.end(body);
  });
}
