import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { config } from "../config";
import { hmacSha256, secureEqual } from "../lib/crypto";
import type { AudioFormat } from "../types";

export interface AudioStorage {
  put(objectKey: string, bytes: Buffer, contentType?: string): Promise<void>;
  get(objectKey: string): Promise<Buffer>;
  remove(objectKey: string): Promise<void>;
}

class LocalAudioStorage implements AudioStorage {
  private location(objectKey: string): string {
    const normalized = path.normalize(objectKey).replace(/^([/\\])+/, "");
    const root = path.resolve(config.localStorageDir);
    const resolved = path.resolve(root, normalized);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error("Invalid audio object key");
    return resolved;
  }

  async put(objectKey: string, bytes: Buffer): Promise<void> {
    const location = this.location(objectKey);
    await mkdir(path.dirname(location), { recursive: true });
    const temporary = `${location}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, location);
  }

  async get(objectKey: string): Promise<Buffer> {
    return readFile(this.location(objectKey));
  }

  async remove(objectKey: string): Promise<void> {
    await unlink(this.location(objectKey)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

class S3AudioStorage implements AudioStorage {
  private readonly client: S3Client;
  private bucketReady?: Promise<void>;

  constructor() {
    this.client = new S3Client({
      endpoint: config.s3Endpoint,
      region: config.s3Region,
      forcePathStyle: true,
      credentials: config.s3AccessKeyId && config.s3SecretAccessKey
        ? { accessKeyId: config.s3AccessKeyId, secretAccessKey: config.s3SecretAccessKey }
        : undefined,
    });
  }

  private async ensureBucket(): Promise<void> {
    if (!this.bucketReady) {
      this.bucketReady = (async () => {
        try {
          await this.client.send(new HeadBucketCommand({ Bucket: config.s3Bucket }));
        } catch {
          try {
            await this.client.send(new CreateBucketCommand({ Bucket: config.s3Bucket }));
          } catch (error: unknown) {
            const name = (error as { name?: string }).name;
            if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw error;
          }
        }
      })();
    }
    return this.bucketReady;
  }

  async put(objectKey: string, bytes: Buffer, contentType = "audio/mpeg"): Promise<void> {
    await this.ensureBucket();
    await this.client.send(new PutObjectCommand({
      Bucket: config.s3Bucket,
      Key: objectKey,
      Body: bytes,
      ContentType: contentType,
      CacheControl: "private, max-age=0, no-store",
    }));
  }

  async get(objectKey: string): Promise<Buffer> {
    await this.ensureBucket();
    const result = await this.client.send(new GetObjectCommand({ Bucket: config.s3Bucket, Key: objectKey }));
    if (!result.Body) throw new Error("Storage returned no audio body");
    return streamToBuffer(result.Body as NodeJS.ReadableStream);
  }

  async remove(objectKey: string): Promise<void> {
    await this.ensureBucket();
    await this.client.send(new DeleteObjectCommand({ Bucket: config.s3Bucket, Key: objectKey }));
  }
}

let storage: AudioStorage | undefined;

export function getAudioStorage(): AudioStorage {
  if (!storage) storage = config.storageBackend === "s3" ? new S3AudioStorage() : new LocalAudioStorage();
  return storage;
}

/**
 * A worker lease owns its object key. A replacement worker can therefore never
 * overwrite the result written by a stale worker that is finishing late.
 */
export function audioContentType(format: string): string {
  return format === "wav" ? "audio/wav" : "audio/mpeg";
}

export function audioObjectKey(publicGenerationId: string, leaseToken: string, format: AudioFormat = "mp3"): string {
  return `generations/${publicGenerationId}/${leaseToken}.${format}`;
}

export function signAudioUrl(publicGenerationId: string, expiresInSeconds = 300): { expires: number; signature: string } {
  const expires = Math.floor(Date.now() / 1000) + expiresInSeconds;
  return { expires, signature: hmacSha256(config.audioSigningSecret, `${publicGenerationId}.${expires}`) };
}

export function verifyAudioUrl(publicGenerationId: string, expires: string | undefined, signature: string | undefined): boolean {
  const expiresAt = Number.parseInt(expires ?? "", 10);
  if (!Number.isFinite(expiresAt) || expiresAt < Math.floor(Date.now() / 1000) || !signature) return false;
  return secureEqual(signature, hmacSha256(config.audioSigningSecret, `${publicGenerationId}.${expiresAt}`));
}

export function signedAudioUrl(publicGenerationId: string): string {
  const { expires, signature } = signAudioUrl(publicGenerationId);
  return `${config.appBaseUrl}/v1/audio/${encodeURIComponent(publicGenerationId)}?expires=${expires}&signature=${signature}`;
}

