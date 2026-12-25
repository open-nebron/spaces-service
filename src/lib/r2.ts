import crypto from 'node:crypto';
import { S3Client, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { createPresignedPost, type PresignedPost } from '@aws-sdk/s3-presigned-post';
import { env } from '../config/env.js';

export const ACCEPTED_EMOJI_TYPES = ['image/png', 'image/gif'] as const;
export type AcceptedEmojiType = (typeof ACCEPTED_EMOJI_TYPES)[number];

export const ACCEPTED_SPACE_ASSET_IMAGE_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export type AcceptedSpaceAssetImageType = (typeof ACCEPTED_SPACE_ASSET_IMAGE_TYPES)[number];
export type SpaceAssetKind = 'icon' | 'banner';

export const MAX_EMOJI_BYTES = 256 * 1024; // 256KB
export const MAX_EMOJI_DIMENSION = 128;
export const MAX_SPACE_ASSET_BYTES = 5 * 1024 * 1024; // 5MB

const MIME_TO_EXT: Record<AcceptedSpaceAssetImageType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

let s3ClientInstance: S3Client | null = null;

export function getSpacesS3Client(): S3Client {
  if (s3ClientInstance) return s3ClientInstance;
  const isProd = env.NODE_ENV === 'production';
  s3ClientInstance = new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
    forcePathStyle: !env.R2_ENDPOINT.includes('cloudflarestorage.com'),
  });
  return s3ClientInstance;
}

export function generateEmojiObjectKey(spaceId: string, contentType: AcceptedEmojiType): string {
  const ext = MIME_TO_EXT[contentType];
  return `spaces/${spaceId}/emojis/${crypto.randomUUID()}.${ext}`;
}

export function isValidEmojiKey(spaceId: string, objectKey: string): boolean {
  return objectKey.startsWith(`spaces/${spaceId}/emojis/`) && /\.(png|gif)$/i.test(objectKey);
}

export function computeEmojiPublicUrl(objectKey: string): string {
  let baseUrl = env.R2_PUBLIC_BASE_URL.replace(/\/+$/, '');
  if (baseUrl.includes('://minio:')) {
    baseUrl = baseUrl.replace('://minio:', '://localhost:');
  }
  return `${baseUrl}/${objectKey}`;
}

export interface EmojiPresignedSlot {
  uploadUrl: string;
  fields: Record<string, string>;
  objectKey: string;
  expiresAt: string;
  maxBytes: number;
}

async function createPresignedMediaPost(params: {
  objectKey: string;
  contentType: string;
  maxBytes: number;
}): Promise<EmojiPresignedSlot> {
  const s3 = getSpacesS3Client();
  const expiresInSeconds = 300;

  const presignedPost: PresignedPost = await createPresignedPost(s3, {
    Bucket: env.R2_BUCKET,
    Key: params.objectKey,
    Conditions: [
      ['content-length-range', 1, params.maxBytes],
      ['eq', '$Content-Type', params.contentType],
      ['eq', '$key', params.objectKey],
      ['eq', '$success_action_status', '204'],
    ],
    Fields: {
      'Content-Type': params.contentType,
      key: params.objectKey,
      success_action_status: '204',
    },
    Expires: expiresInSeconds,
  });

  let uploadUrl = presignedPost.url;
  if (env.R2_CLIENT_ENDPOINT) {
    uploadUrl = uploadUrl.replace(env.R2_ENDPOINT, env.R2_CLIENT_ENDPOINT);
  } else if (uploadUrl.includes('://minio:')) {
    uploadUrl = uploadUrl.replace('://minio:', '://localhost:');
  }

  return {
    uploadUrl,
    fields: presignedPost.fields,
    objectKey: params.objectKey,
    expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
    maxBytes: params.maxBytes,
  };
}

export async function createEmojiPresignedUpload(
  spaceId: string,
  contentType: AcceptedEmojiType
): Promise<EmojiPresignedSlot> {
  return createPresignedMediaPost({
    objectKey: generateEmojiObjectKey(spaceId, contentType),
    contentType,
    maxBytes: MAX_EMOJI_BYTES,
  });
}

export async function createSpaceAssetPresignedUpload(
  spaceId: string,
  kind: SpaceAssetKind,
  contentType: AcceptedSpaceAssetImageType
): Promise<EmojiPresignedSlot> {
  const ext = MIME_TO_EXT[contentType];
  return createPresignedMediaPost({
    objectKey: `spaces/${spaceId}/${kind}/${crypto.randomUUID()}.${ext}`,
    contentType,
    maxBytes: MAX_SPACE_ASSET_BYTES,
  });
}

/**
 * Inspects PNG/GIF magic header and reads pixel dimensions without external native deps.
 */
export function inspectEmojiImageBuffer(buf: Buffer): {
  format: 'png' | 'gif';
  width: number;
  height: number;
} | null {
  if (buf.length < 24) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height big-endian at bytes 16..23
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return { format: 'png', width, height };
  }

  // GIF: "GIF87a" or "GIF89a", logical screen width/height little-endian at bytes 6..9
  const header = buf.subarray(0, 6).toString('ascii');
  if (header === 'GIF87a' || header === 'GIF89a') {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return { format: 'gif', width, height };
  }

  return null;
}

export interface EmojiObjectVerificationResult {
  valid: boolean;
  reason?: string;
  contentLength?: number;
  contentType?: string;
  width?: number;
  height?: number;
}

export type EmojiVerifierFn = (objectKey: string) => Promise<EmojiObjectVerificationResult>;

export async function verifyUploadedEmojiObject(
  objectKey: string
): Promise<EmojiObjectVerificationResult> {
  const s3 = getSpacesS3Client();
  try {
    const res = await s3.send(
      new GetObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: objectKey,
      })
    );

    const bytes = await res.Body?.transformToByteArray();
    if (!bytes || bytes.byteLength === 0) {
      return { valid: false, reason: 'Empty file uploaded' };
    }
    if (bytes.byteLength > MAX_EMOJI_BYTES) {
      return {
        valid: false,
        reason: `Emoji exceeds maximum size of ${MAX_EMOJI_BYTES} bytes`,
        contentLength: bytes.byteLength,
      };
    }

    const buf = Buffer.from(bytes);
    const info = inspectEmojiImageBuffer(buf);
    if (!info) {
      return { valid: false, reason: 'Only PNG and GIF images are supported for custom emojis' };
    }

    if (
      info.width <= 0 ||
      info.height <= 0 ||
      info.width > MAX_EMOJI_DIMENSION ||
      info.height > MAX_EMOJI_DIMENSION
    ) {
      return {
        valid: false,
        reason: `Emoji dimensions (${info.width}x${info.height}) must not exceed ${MAX_EMOJI_DIMENSION}x${MAX_EMOJI_DIMENSION}`,
        width: info.width,
        height: info.height,
      };
    }

    return {
      valid: true,
      contentLength: bytes.byteLength,
      contentType: info.format === 'png' ? 'image/png' : 'image/gif',
      width: info.width,
      height: info.height,
    };
  } catch (err: any) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
      return { valid: false, reason: 'Uploaded emoji object not found in storage' };
    }
    return { valid: false, reason: err?.message || 'Failed verifying emoji upload' };
  }
}

export async function deleteEmojiObject(objectKey: string): Promise<void> {
  const s3 = getSpacesS3Client();
  try {
    await s3.send(
      new DeleteObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: objectKey,
      })
    );
  } catch {
    // Best-effort S3 cleanup
  }
}
