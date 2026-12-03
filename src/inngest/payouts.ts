import * as Sentry from '@sentry/nextjs';
import { inngest } from './client';
import { executeCreatorPayouts } from '@/lib/revenue/payouts';

/**
 * Monthly creator payout execution cron (1st of each month at 06:00 UTC),
 * running one hour after syncMonthlyCreatorRevenue.
 */
export const processMonthlyCreatorPayouts = inngest.createFunction(
  {
    id: 'process-monthly-creator-payouts',
    concurrency: { limit: 1 },
    retries: 2,
    triggers: [{ cron: '0 6 1 * *' }],
    onFailure: async ({ error }: { error: unknown }) => {
      Sentry.captureException(error, { tags: { inngest_function: 'process-monthly-creator-payouts' } });
    },
  },
  async ({ step }) => {
    if (process.env.ENABLE_AUTO_PAYOUTS !== 'true') {
      return {
        status: 'skipped',
        reason: 'Automatic payouts require ENABLE_AUTO_PAYOUTS=true; use Superadmin Finance Distribute after period review.',
      };
    }

    const summary = await step.run('execute-confirmed-payouts', async () => {
      return await executeCreatorPayouts();
    });

    return { status: 'completed', ...summary };
  }
);
