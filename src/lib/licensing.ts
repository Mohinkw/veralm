import {
  CREATOR_LICENSING_AGREEMENT_TEXT,
  CREATOR_LICENSING_AGREEMENT_VERSION,
  computeAgreementTextHash,
} from './legal/licensing';

export const LICENSING_AGREEMENT_VERSION = CREATOR_LICENSING_AGREEMENT_VERSION;
export const LICENSING_AGREEMENT_TEXT = CREATOR_LICENSING_AGREEMENT_TEXT;

export async function agreementHash(): Promise<string> {
  return computeAgreementTextHash(LICENSING_AGREEMENT_TEXT);
}
