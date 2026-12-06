import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { requireCreator } from '@/lib/auth/request';
import { isRateLimited } from '@/lib/rate-limit';

const ALLOWED_MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

const MAX_BYTES = 5 * 1024 * 1024;
const BUCKET = 'article-media';
let bucketEnsured = false;

/**
 * Strips JPEG APP1-APP15 segments (EXIF / GPS / XMP) while preserving JFIF (APP0) and image scan data.
 */
function stripJpegExifMetadata(buf: Buffer): Buffer {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
  const out: Buffer[] = [buf.subarray(0, 2)];
  let pos = 2;
  while (pos + 3 < buf.length && buf[pos] === 0xff) {
    const marker = buf[pos + 1];
    if (marker === 0xda || marker === 0xd9) {
      out.push(buf.subarray(pos));
      return Buffer.concat(out);
    }
    if (marker === 0x00 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(buf.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(pos + 2);
    if (segLen < 2 || pos + 2 + segLen > buf.length) {
      out.push(buf.subarray(pos));
      return Buffer.concat(out);
    }
    // Drop APP1..APP15 (0xE1..0xEF) and COM (0xFE) metadata blocks
    if ((marker >= 0xe1 && marker <= 0xef) || marker === 0xfe) {
      pos += 2 + segLen;
      continue;
    }
    out.push(buf.subarray(pos, pos + 2 + segLen));
    pos += 2 + segLen;
  }
  if (pos < buf.length) out.push(buf.subarray(pos));
  return Buffer.concat(out);
}

function hasValidImageMagic(buf: Buffer, mime: string): boolean {
  if (buf.length < 12) return false;
  if (mime === 'image/png') {
    return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mime === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

export async function POST(request: NextRequest) {
  const auth = await requireCreator(request);
  if ('error' in auth) return auth.error;

  if (await isRateLimited(`upload:creator:${auth.creatorId}`, 20, { failClosedOnRedisError: true })) {
    return NextResponse.json(
      { error: 'Too many image uploads. Please wait a minute before uploading more.' },
      { status: 429 }
    );
  }

  try {
    const form = await request.formData();
    const file = form.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'Image file is required.' }, { status: 400 });
    }

    const ext = ALLOWED_MIME_EXT[file.type];
    if (!ext) {
      return NextResponse.json(
        { error: 'Only PNG, JPEG, and WebP images are allowed.' },
        { status: 400 }
      );
    }

    if (file.size <= 0 || file.size > MAX_BYTES) {
      return NextResponse.json(
        { error: 'Image size must be between 1 byte and 5 MB.' },
        { status: 400 }
      );
    }

    const rawBuffer = Buffer.from(await file.arrayBuffer());
    if (!hasValidImageMagic(rawBuffer, file.type)) {
      return NextResponse.json(
        { error: 'File contents do not match declared image type.' },
        { status: 400 }
      );
    }

    const buffer = file.type === 'image/jpeg' ? stripJpegExifMetadata(rawBuffer) : rawBuffer;

    if (!bucketEnsured) {
      const { data: buckets } = await auth.db.storage.listBuckets();
      if (!buckets?.some((b) => b.name === BUCKET)) {
        await auth.db.storage.createBucket(BUCKET, {
          public: true,
          fileSizeLimit: MAX_BYTES,
          allowedMimeTypes: Object.keys(ALLOWED_MIME_EXT),
        });
      }
      bucketEnsured = true;
    }

    const objectPath = `${auth.creatorId}/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const { error: uploadErr } = await auth.db.storage
      .from(BUCKET)
      .upload(objectPath, buffer, {
        contentType: file.type,
        upsert: false,
      });

    if (uploadErr) {
      console.error('[Creator Upload] Storage upload error:', uploadErr);
      return NextResponse.json({ error: 'Could not upload image.' }, { status: 500 });
    }

    const { data: publicData } = auth.db.storage.from(BUCKET).getPublicUrl(objectPath);
    return NextResponse.json({ url: publicData.publicUrl, path: objectPath }, { status: 201 });
  } catch (err) {
    console.error('[Creator Upload] Error:', err);
    return NextResponse.json({ error: 'Upload failed.' }, { status: 500 });
  }
}
