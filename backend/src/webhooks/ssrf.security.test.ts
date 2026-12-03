import {
  isPublicAddress,
  isPublicIpv6,
  parseWebhookUrl,
  UnsafeWebhookUrlError,
} from "./ssrf";

describe("webhook SSRF guard", () => {
  it("rejects the AWS metadata endpoint before resolving or delivering", () => {
    expect(() => parseWebhookUrl("http://169.254.169.254/latest/meta-data/")).toThrow(UnsafeWebhookUrlError);
  });

  it.each([
    "http://localhost/hooks",
    "http://metadata.google.internal/computeMetadata/v1/",
  ])("rejects known local/metadata hostname %s before DNS lookup", (url) => {
    expect(() => parseWebhookUrl(url)).toThrow(UnsafeWebhookUrlError);
  });

  it("rejects loopback, RFC1918, link-local, and IPv4-mapped loopback addresses", () => {
    expect(isPublicAddress("127.0.0.1")).toBe(false);
    expect(isPublicAddress("10.10.10.10")).toBe(false);
    expect(isPublicAddress("192.168.1.10")).toBe(false);
    expect(isPublicAddress("169.254.169.254")).toBe(false);
    expect(isPublicIpv6("::ffff:127.0.0.1")).toBe(false);
  });

  it("permits a routable public address while rejecting documentation space", () => {
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("192.0.2.10")).toBe(false);
    expect(isPublicIpv6("2001:db8::1")).toBe(false);
  });
});
