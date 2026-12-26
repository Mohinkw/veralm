import net from 'net';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { UUID_RE } from '../auth/request';
import { sanitizeHttpUrl } from '../utils';
import type { ApiScope } from '../api-key-auth';

export const uuidString = (message = 'Invalid UUID.') =>
  z.string().trim().regex(UUID_RE, message);

export function parseWithSchema<T extends z.ZodTypeAny>(
  schema: T,
  payload: unknown
): { data: z.infer<T> } | { error: NextResponse } {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const message = firstIssue?.message || 'Invalid request payload.';
    return { error: NextResponse.json({ error: message }, { status: 400 }) };
  }
  return { data: result.data };
}

const safeHttpUrlSchema = z
  .string()
  .trim()
  .min(1, 'URL cannot be empty.')
  .max(2048, 'URL is too long.')
  .transform((val, ctx) => {
    const clean = sanitizeHttpUrl(val);
    if (!clean) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'URLs must use valid http:// or https:// protocols.',
      });
      return z.NEVER;
    }
    return clean;
  });

const articleImageInputSchema = z.union([
  safeHttpUrlSchema.transform((url) => ({
    source_url: url,
    caption: undefined as string | undefined,
    rights_cleared: true,
  })),
  z
    .object({
      source_url: safeHttpUrlSchema,
      caption: z.string().trim().max(300).nullish(),
      rights_cleared: z.boolean().optional().default(true),
      storage_key: z.string().trim().max(300).nullish(),
    })
    .strict()
    .transform((img) => ({
      source_url: img.source_url,
      caption: img.caption ? img.caption.slice(0, 200) : undefined,
      rights_cleared: img.rights_cleared,
    })),
]);

const articleSourceLinkSchema = z.union([
  safeHttpUrlSchema.transform((url) => ({ title: url, url })),
  z
    .object({
      title: z.string().trim().min(1).max(300).nullish(),
      url: safeHttpUrlSchema,
    })
    .strict()
    .transform((item) => ({
      title: item.title || item.url,
      url: item.url,
    })),
]);

const articleReferenceSchema = z.union([
  z.string().trim().min(1).max(500),
  z
    .object({
      title: z.string().trim().min(1).max(300),
      url: safeHttpUrlSchema.nullish(),
      publisher: z.string().trim().max(200).nullish(),
      accessed_date: z.string().trim().max(40).nullish(),
      is_primary: z.boolean().optional(),
    })
    .strict(),
]);

export const createArticleSchema = z
  .object({
    title: z
      .string({ error: 'Title is required (3 to 300 characters).' })
      .trim()
      .min(3, 'Title is required (3 to 300 characters).')
      .max(300, 'Title is required (3 to 300 characters).'),
    content: z
      .string({ error: 'Article content is required.' })
      .trim()
      .max(200_000, 'Article content exceeds maximum 200,000 character limit.'),
    category_id: uuidString('Please select a valid active category.'),
    status: z.enum(['draft', 'pending_review']).optional().default('pending_review'),
    content_format: z.enum(['markdown', 'html', 'richtext']).optional().default('markdown'),
    excerpt: z.string().trim().max(500).nullable().optional(),
    tags: z
      .array(z.string().trim().min(1).max(50))
      .max(20, 'Maximum of 20 tags allowed.')
      .optional()
      .default([]),
    images: z
      .array(articleImageInputSchema)
      .max(15, 'Maximum of 15 images allowed.')
      .optional()
      .default([]),
    author_notes: z.string().trim().max(2000).nullable().optional(),
    target_audience: z.string().trim().max(300).nullable().optional(),
    references: z
      .array(articleReferenceSchema)
      .max(30, 'Maximum of 30 references allowed.')
      .optional()
      .default([]),
    source_links: z
      .array(articleSourceLinkSchema)
      .max(30, 'Maximum of 30 source links allowed.')
      .optional()
      .default([]),
    provenance_role: z
      .enum(['original_creator', 'licensed_curator', 'authorized_republisher', 'licensed_syndicator'])
      .optional()
      .default('original_creator'),
    original_publisher: z.string().trim().max(200).nullable().optional(),
    original_url: safeHttpUrlSchema.nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.status === 'draft' && data.content.length < 20) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: 'Draft content must be at least 20 characters.',
      });
    } else if (data.status !== 'draft' && data.content.length < 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: 'Submitted articles must be at least 100 characters.',
      });
    }
  });

export const articleLifecycleSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('update_draft'),
      title: z.string().trim().min(3, 'Title must be 3 to 300 characters.').max(300),
      content: z
        .string()
        .trim()
        .min(20, 'Content must be between 20 and 200,000 characters.')
        .max(200_000, 'Content must be between 20 and 200,000 characters.'),
    })
    .strict(),
  z
    .object({
      action: z.literal('publish_draft'),
      title: z.string().trim().min(3, 'Title must be 3 to 300 characters.').max(300),
      content: z
        .string()
        .trim()
        .min(100, 'Content must be between 100 and 200,000 characters.')
        .max(200_000, 'Content must be between 100 and 200,000 characters.'),
    })
    .strict(),
  z
    .object({
      action: z.literal('resubmit'),
      title: z
        .string()
        .trim()
        .min(1, 'A valid title and at least 150 characters of content are required.')
        .max(300),
      content: z
        .string()
        .trim()
        .min(150, 'A valid title and at least 150 characters of content are required.')
        .max(200_000),
    })
    .strict(),
  z
    .object({
      action: z.literal('update_published'),
      title: z
        .string()
        .trim()
        .min(1, 'A valid title and at least 150 characters of content are required.')
        .max(300),
      content: z
        .string()
        .trim()
        .min(150, 'A valid title and at least 150 characters of content are required.')
        .max(200_000),
    })
    .strict(),
  z
    .object({
      action: z.literal('withdraw'),
    })
    .strict(),
]);

export const updateCreatorProfileSchema = z
  .object({
    displayName: z
      .string({ error: 'Display name is required (max 100 chars).' })
      .trim()
      .min(1, 'Display name is required (max 100 chars).')
      .max(100, 'Display name is required (max 100 chars).'),
    bio: z.string().trim().max(2000, 'Bio must be 2,000 characters or less.').optional().default(''),
    website: z.string().trim().max(2048).optional().default(''),
    primaryNiche: z.string().trim().max(300).optional().default(''),
    verifiedDomain: z.string().trim().max(120).optional().default(''),
    verificationBadges: z.union([z.array(z.string()), z.string()]).optional(),
  })
  .strict()
  .transform((data, ctx) => {
    let safeWebsite: string | null = null;
    if (data.website) {
      safeWebsite = sanitizeHttpUrl(data.website);
      if (!safeWebsite) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['website'],
          message: 'Website must be a valid http:// or https:// URL.',
        });
        return z.NEVER;
      }
    }

    let verifiedDomain: string | null = null;
    if (data.verifiedDomain) {
      const cleaned = data.verifiedDomain
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/\/.*$/, '');
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleaned) || cleaned.length > 120) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['verifiedDomain'],
          message: 'Verified domain must be a valid hostname (e.g. stanford.edu).',
        });
        return z.NEVER;
      }
      verifiedDomain = cleaned;
    }

    return {
      ...data,
      safeWebsite,
      verifiedDomain,
    };
  });

const VALID_SCOPES: ApiScope[] = ['ground:read', 'chat:write', 'mcp:read'];

function parseAllowedIpsList(
  raw: string[] | string | null | undefined,
  ctx: z.RefinementCtx,
  errorMessage: string
): string[] {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : raw.split(',');
  const out: string[] = [];
  for (const item of items) {
    const ip = item.trim();
    if (!ip) continue;
    if (net.isIP(ip) === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: errorMessage });
      return z.NEVER;
    }
    if (!out.includes(ip)) out.push(ip);
    if (out.length >= 10) break;
  }
  return out;
}

const scopesField = z
  .array(z.enum(['ground:read', 'chat:write', 'mcp:read']))
  .optional()
  .transform((arr) => {
    if (!arr || arr.length === 0) return [...VALID_SCOPES] as ApiScope[];
    return Array.from(new Set(arr)) as ApiScope[];
  });

const allowedIpsField = z
  .union([z.array(z.string()), z.string(), z.null()])
  .optional()
  .transform((raw, ctx) =>
    parseAllowedIpsList(raw, ctx, 'allowedIps must contain valid IPv4 or IPv6 addresses only.')
  );

export const createApiKeySchema = z
  .object({
    name: z
      .string({ error: 'Key name must be 2 to 60 characters.' })
      .trim()
      .min(2, 'Key name must be 2 to 60 characters.')
      .max(60, 'Key name must be 2 to 60 characters.'),
    tier: z.enum(['free', 'pro', 'payg']).optional(),
    scopes: scopesField,
    allowedIps: allowedIpsField,
    expiresInDays: z
      .union([
        z.null(),
        z.literal(''),
        z.coerce
          .number()
          .finite()
          .min(1, 'expiresInDays must be between 1 and 3650 days.')
          .max(3650, 'expiresInDays must be between 1 and 3650 days.'),
      ])
      .optional(),
  })
  .strict();

export const updateApiKeySchema = z
  .object({
    id: uuidString('Valid key id is required.'),
    isActive: z.boolean().optional(),
    allowedIps: z
      .union([z.array(z.string()), z.string(), z.null()])
      .optional()
      .transform((raw, ctx) =>
        raw === undefined ? undefined : parseAllowedIpsList(raw, ctx, 'Invalid IP address in allowlist.')
      ),
    scopes: z
      .array(z.enum(['ground:read', 'chat:write', 'mcp:read']))
      .optional()
      .transform((arr) =>
        arr === undefined
          ? undefined
          : arr.length > 0
            ? (Array.from(new Set(arr)) as ApiScope[])
            : ([...VALID_SCOPES] as ApiScope[])
      ),
    rotate: z.boolean().optional(),
  })
  .strict();

export const adminReviewArticleSchema = z
  .object({
    articleId: uuidString('Invalid article ID.'),
    action: z.enum(['approve', 'reject', 'request_revision'], { error: 'Invalid action.' }),
    notes: z.string().trim().max(5000).nullable().optional(),
    version: z.number().int().min(1, 'Article version is required.'),
  })
  .strict();

export const adminToggleCreatorSchema = z
  .object({
    creatorId: uuidString('Valid creatorId UUID and isActive boolean are required.'),
    isActive: z.boolean({ error: 'Valid creatorId UUID and isActive boolean are required.' }),
  })
  .strict();
