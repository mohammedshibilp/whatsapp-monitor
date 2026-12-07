/**
 * Media object storage abstraction.
 *
 * - MEDIA_STORAGE_PROVIDER=local (default): returns null; MediaService keeps the existing on-disk behaviour.
 * - MEDIA_STORAGE_PROVIDER=r2: private Cloudflare R2 bucket through the S3-compatible API.
 *
 * The bucket is private. Objects are only reachable through short-lived signed GET URLs that the API issues after
 * the request is authorized. Credentials are read from configuration only and never logged.
 * A misconfigured R2 provider throws; it never falls back to unlimited local storage.
 */
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const config = require('../../config/env');

class R2MediaStorage {
  /**
   * @param {{accountId:string, accessKeyId:string, secretAccessKey:string, bucket:string, signedUrlTtlSeconds:number}} cfg
   * @param {{client?: object}} [options] injectable S3-compatible client (tests use a mock)
   */
  constructor(cfg, { client = null } = {}) {
    this.bucket = cfg.bucket;
    this.signedUrlTtlSeconds = cfg.signedUrlTtlSeconds;
    this.client =
      client ||
      new S3Client({
        region: 'auto',
        endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
      });
  }

  /** Idempotent by key: re-uploading the same deterministic key replaces the object instead of duplicating it. */
  async putObject(key, buffer, contentType) {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: buffer, ContentType: contentType })
    );
  }

  async deleteObject(key) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** True when the object exists. Only a 404/NotFound answer means "absent"; other errors are thrown. */
  async headObject(key) {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (err) {
      const status = err?.$metadata?.httpStatusCode;
      if (err?.name === 'NotFound' || err?.name === 'NoSuchKey' || status === 404) return false;
      throw err;
    }
  }

  /** Reads a whole object into memory, refusing anything larger than maxBytes (checked before and after the read). */
  async getObjectBuffer(key, maxBytes) {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (Number(res.ContentLength || 0) > maxBytes) {
      if (res.Body?.destroy) res.Body.destroy();
      const err = new Error('Object exceeds the permitted size.');
      err.code = 'OBJECT_TOO_LARGE';
      throw err;
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of res.Body) {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error('Object exceeds the permitted size.');
        err.code = 'OBJECT_TOO_LARGE';
        throw err;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  /** Short-lived signed GET URL. Range requests go straight to R2 and are honoured by the object store. */
  async signedGetUrl(key, { contentType, fileName }) {
    const safeName = String(fileName || 'media').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'media';
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentType: contentType || 'application/octet-stream',
      ResponseContentDisposition: `inline; filename="${safeName}"`,
    });
    return getSignedUrl(this.client, command, { expiresIn: this.signedUrlTtlSeconds });
  }
}

let instance = null;

/**
 * Returns the configured object-storage provider, or null for local storage.
 * Throws MEDIA_STORAGE_MISCONFIGURED when r2 is selected but incomplete (no silent fallback).
 */
function getMediaStorageProvider() {
  const ms = config.mediaStorage;
  if (!ms || ms.provider === 'local') return null;
  const issues = config.mediaStorageIssues(ms);
  if (issues.length > 0) {
    const err = new Error(`Media storage is misconfigured: ${issues.join(' ')}`);
    err.code = 'MEDIA_STORAGE_MISCONFIGURED';
    throw err;
  }
  if (!instance) instance = new R2MediaStorage(ms.r2);
  return instance;
}

/** Test hook: replace (or clear with null) the provider instance. */
function setMediaStorageProviderForTests(provider) {
  instance = provider;
}

module.exports = {
  R2MediaStorage,
  getMediaStorageProvider,
  setMediaStorageProviderForTests,
};
