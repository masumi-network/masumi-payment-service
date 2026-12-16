import { resolveExpiredX402OutboundPayments } from '@masumi/payment-source-x402';
import { logger } from '@masumi/payment-core/logger';
import { webhookEventsService } from '@/services/webhooks/events.service';

/**
 * Scheduled cycle that resolves outbound x402 payments whose signed authorization has expired,
 * from the chain. The package decides each outcome and gives back usage credits for unsettled
 * ones; here we emit X402_PAYMENT_SETTLED / X402_PAYMENT_FAILED so the caller that handed the
 * authorization to a seller learns whether money moved.
 */
export async function runX402OutboundSettlementCycle(): Promise<void> {
	const webhooks = await resolveExpiredX402OutboundPayments();
	if (webhooks.length === 0) return;
	logger.info('x402 outbound settlement check resolved attempts', { count: webhooks.length });
	const settledAt = new Date().toISOString();
	for (const webhook of webhooks) {
		await webhookEventsService.triggerX402Payment(webhook.success, { ...webhook, settledAt });
	}
}
