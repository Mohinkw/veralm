import crypto from 'crypto';

export const CREATOR_LICENSING_AGREEMENT_VERSION = 'v1.2';

/**
 * Canonical non-exclusive licensing agreement text stored deterministically
 * so every creator acceptance hashes an immutable legal instrument.
 */
export const CREATOR_LICENSING_AGREEMENT_TEXT = `VeraLM Creator Non-Exclusive AI Model Licensing Agreement (${CREATOR_LICENSING_AGREEMENT_VERSION})

1. Grant of Non-Exclusive License: By submitting content to VeraLM, the Creator grants VeraLM a non-exclusive, worldwide, revocable license to index, retrieve, summarize with mandatory citation, and serve verified passages through the VeraLM AI Model, Grounding API, and MCP tools.
2. Ownership & Freedom to Publish Elsewhere: Creators retain 100% copyright ownership and may republish or license their work on any other platform at any time.
3. Revenue Sharing: VeraLM allocates up to 90% of net platform revenue (Gross Platform Revenue minus direct infrastructure, AI inference, payment processing, and verification costs) to the Creator Royalty Pool based on verified citation contribution weights, subject to the $50.00 minimum payout rollover threshold.
4. Content Provenance & Accuracy: Creators warrant that submitted content is original (or authorized for licensed curation with explicit original attribution) and free of undisclosed automated spam or copyright infringement.
5. Withdrawal Rights (48-Hour Takedown): Creators may withdraw an article at any time via Creator Studio. Withdrawal requests immediately suspend the article from new AI retrieval and public citations, with final settlement accounted within 48 hours.
`;

export function computeAgreementTextHash(text = CREATOR_LICENSING_AGREEMENT_TEXT): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function getCanonicalAgreementSha256(): string {
  return computeAgreementTextHash(CREATOR_LICENSING_AGREEMENT_TEXT);
}
