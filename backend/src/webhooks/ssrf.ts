import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { config } from "../config";

export class UnsafeWebhookUrlError extends Error {
  readonly code = "unsafe_webhook_url";

  constructor(message: string) {
    super(message);
    this.name = "UnsafeWebhookUrlError";
  }
}

export interface ResolvedWebhookTarget {
  url: URL;
  /** Every answer was checked. Delivery connects to one of these numeric addresses. */
  addresses: string[];
}

const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.google",
  "instance-data",
  "instance-data.ec2.internal",
]);

function parseIpv4(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const numbers = parts.map(Number);
  return numbers.every((part) => part >= 0 && part <= 255) ? numbers : null;
}

/** Returns whether an IPv4 address is publicly routable for outbound webhook use. */
export function isPublicIpv4(address: string): boolean {
  const octets = parseIpv4(address);
  if (!octets) return false;
  const a = octets[0];
  const b = octets[1];
  if (a === undefined || b === undefined) return false;

  // RFC1918, loopback, link-local / cloud metadata, CGNAT, documentation and
  // other non-global-use spaces. This deliberately prefers false positives to
  // allowing an address that could reach local infrastructure.
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168)) return false;
  if (a === 192 && b === 0) return false;
  if (a === 192 && b === 2) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
  if (a === 203 && b === 0) return false;
  return true;
}

function normalizeIpv6(address: string): string {
  return address.toLowerCase().replace(/^\[|\]$/g, "");
}

/** Conservative public-IP check for IPv6. IPv4-mapped IPv6 is checked as IPv4. */
export function isPublicIpv6(address: string): boolean {
  const normalized = normalizeIpv6(address);
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  const mappedIpv4 = mapped?.[1];
  if (mappedIpv4) return isPublicIpv4(mappedIpv4);
  // IPv4-mapped addresses can also use hexadecimal final 32 bits, for example
  // ::ffff:7f00:1. Decode those rather than accidentally treating loopback as
  // a public IPv6 address.
  if (normalized.startsWith("::ffff:")) {
    const groups = normalized.slice("::ffff:".length).split(":");
    if (groups.length === 2 && groups.every((group) => /^[a-f0-9]{1,4}$/i.test(group))) {
      const highGroup = groups[0];
      const lowGroup = groups[1];
      if (!highGroup || !lowGroup) return false;
      const high = Number.parseInt(highGroup, 16);
      const low = Number.parseInt(lowGroup, 16);
      return isPublicIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    return false;
  }

  if (
    normalized === "::" ||
    normalized === "::1" ||
    normalized.startsWith("::") || // IPv4-compatible / unspecified address space
    normalized.startsWith("fe80:") || // link-local
    normalized.startsWith("fe90:") ||
    normalized.startsWith("fea0:") ||
    normalized.startsWith("feb0:") ||
    normalized.startsWith("fc") || // unique-local fc00::/7
    normalized.startsWith("fd") ||
    normalized.startsWith("ff") || // multicast
    normalized.startsWith("2001:db8:") || // documentation
    normalized.startsWith("2001:10:") || // ORCHIDv2
    normalized.startsWith("100:") // discard-only 100::/64
  ) {
    return false;
  }
  return true;
}

export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version === 6) return isPublicIpv6(address);
  return false;
}

/** Parses URL syntax and blocks dangerous host forms before any DNS query occurs. */
export function parseWebhookUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeWebhookUrlError("Webhook URL must be an absolute URL.");
  }
  if (url.protocol !== "https:" && !(config.allowHttpWebhooks && url.protocol === "http:")) {
    throw new UnsafeWebhookUrlError("Webhook endpoints must use HTTPS.");
  }
  if (url.username || url.password) {
    throw new UnsafeWebhookUrlError("Webhook URL credentials are not allowed.");
  }
  if (url.port && (!/^\d+$/.test(url.port) || Number(url.port) < 1 || Number(url.port) > 65535)) {
    throw new UnsafeWebhookUrlError("Webhook URL has an invalid port.");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || METADATA_HOSTS.has(hostname)) {
    throw new UnsafeWebhookUrlError("Webhook endpoint hostname is not publicly routable.");
  }
  if (hostname === "169.254.169.254" || hostname === "[::1]") {
    throw new UnsafeWebhookUrlError("Webhook endpoint targets protected infrastructure.");
  }
  // Fragment is never delivered and retaining it makes validation/auditing confusing.
  url.hash = "";
  return url;
}

/**
 * Resolves and validates every address. Call this on registration and again just
 * before delivery; callers must connect to the returned numeric IP rather than
 * resolving the hostname a second time (DNS-rebinding defense).
 */
export async function resolveWebhookTarget(rawUrl: string | URL): Promise<ResolvedWebhookTarget> {
  const url = rawUrl instanceof URL ? parseWebhookUrl(rawUrl.toString()) : parseWebhookUrl(rawUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const answers = await lookup(hostname, { all: true, verbatim: true });
      addresses = [...new Set(answers.map((answer) => answer.address))];
    } catch {
      throw new UnsafeWebhookUrlError("Webhook hostname could not be resolved.");
    }
  }
  if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) {
    if (!config.allowPrivateWebhookTargets) {
      throw new UnsafeWebhookUrlError("Webhook hostname resolves to a non-public address.");
    }
  }
  return { url, addresses };
}
