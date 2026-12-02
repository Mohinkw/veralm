import crypto from 'crypto';

export const CREATOR_LICENSING_AGREEMENT_VERSION = 'v1.2';

export const CREATOR_LICENSING_AGREEMENT_TEXT = `VeraLM Creator Non-Exclusive AI Search Licensing Agreement (${CREATOR_LICENSING_AGREEMENT_VERSION})

1. Grant of Non-Exclusive License: By submitting content to VeraLM, the Creator grants VeraLM a non-exclusive, worldwide, revocable license to index, retrieve, summarize with mandatory citation, and serve verified snippets through VeraLM Search, Grounding API, and MCP tools.
2. Ownership & Freedom to Publish Elsewhere: Creators retain full copyright ownership and may republish or license their work on any other platform at any time.
3. Revenue Sharing: Creators receive a proportional 70% share of the net distributable revenue pool (Gross Platform Revenue minus direct infrastructure, AI inference, payment processing, and anti-plagiarism costs) calculated per accounting period based on verified citation contribution weights, subject to minimum payout rollover thresholds.
4. Content Provenance & Accuracy: Creators represent that submitted content is original (or authorized for licensed curation with explicit original attribution) and free of undisclosed automated generation or plagiarism.
5. Withdrawal Rights (48-Hour Takedown): Creators may withdraw an article at any time via Creator Studio. Newly submitted withdrawal requests immediately suspend the article from new AI retrieval and public citations, with final settlement accounted within 48 hours.
`;

export function computeAgreementTextHash(text = CREATOR_LICENSING_AGREEMENT_TEXT): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}
