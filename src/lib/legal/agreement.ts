import crypto from 'crypto';

export const CREATOR_LICENSING_AGREEMENT_VERSION = 'v1.1';

/**
 * Canonical non-exclusive licensing agreement text stored deterministically
 * so every creator acceptance hashes an immutable legal instrument.
 */
export const CREATOR_LICENSING_AGREEMENT_TEXT = [
  `VERALM CREATOR CONTENT LICENSING AGREEMENT (${CREATOR_LICENSING_AGREEMENT_VERSION})`,
  '1. Grant of Rights: Creator grants VeraLM a non-exclusive, worldwide, revocable license to index, embed, retrieve, summarize, and display excerpts or passages of Submitted Works in AI-grounded search, MCP/API responses, and cited article views.',
  '2. Ownership & Non-Exclusivity: Creator retains 100% copyright ownership and remains free to publish or license Submitted Works elsewhere.',
  '3. Royalties: VeraLM allocates up to 90% of net platform revenue (gross advertising, subscription, and API revenue minus direct infrastructure, inference, payment processing, and verification costs) to the Creator Royalty Pool based on verified attribution weights, subject to the $50.00 minimum payout threshold.',
  '4. Originality & Accuracy: Creator warrants that Submitted Works are original, accurate, free of third-party copyright infringement, and not unattributed automated spam.',
  '5. Withdrawal: Creator may request withdrawal at any time; pending withdrawal takes effect immediately upon confirmation in creator lifecycle controls and purges search index embeddings.',
].join('\n\n');

export function getCanonicalAgreementSha256(): string {
  return crypto
    .createHash('sha256')
    .update(CREATOR_LICENSING_AGREEMENT_TEXT, 'utf8')
    .digest('hex');
}
