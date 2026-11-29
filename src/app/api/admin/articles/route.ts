import { NextRequest, NextResponse } from 'next/server';
import { reviewArticle } from '@/lib/admin/review';
import { parseJsonObject } from '@/lib/auth/request';
import { adminReviewArticleSchema, parseWithSchema } from '@/lib/validation/schemas';

export async function POST(request: NextRequest) {
  const parsed = await parseJsonObject(request);
  if ('error' in parsed) return parsed.error;
  const validated = parseWithSchema(adminReviewArticleSchema, parsed.data);
  if ('error' in validated) return validated.error;
  const body = validated.data;
  return reviewArticle(request, body.articleId, body.action, body.notes, body.version);
}

// The queue endpoint is the only supported listing, and always requires admin auth.
export async function GET() {
  return NextResponse.json({ error: 'Use the review queue endpoint.' }, { status: 405 });
}
