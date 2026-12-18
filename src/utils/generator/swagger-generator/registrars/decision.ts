import {
	decisionInput,
	decisionOutput,
	observationInput,
	observationOutput,
	relayInput,
	relayOutput,
	requestInput,
} from '@/routes/api/dispute-disclosure/schemas';
import { successResponse, type SwaggerRegistrarContext } from '../shared';

export function registerDecisionPaths({ registry, apiKeyAuth }: SwaggerRegistrarContext) {
	const pending = {
		status: 'disputed',
		evidenceDueAt: '2026-12-21T12:00:00.000Z',
		evidenceReceivedAt: null,
		decision: null,
	};
	for (const [path, summary, schema, output, example] of [
		[
			'request',
			'Request seller evidence as the buyer without resetting an existing deadline (pay access)',
			requestInput,
			decisionOutput,
			pending,
		],
		[
			'decision',
			'Read the pending admin decision or confirmed payouts as buyer or seller (pay access)',
			decisionInput,
			decisionOutput,
			pending,
		],
		[
			'relay',
			'Submit a quorum-signed decision into an open Hydra head as either party (pay access)',
			relayInput,
			relayOutput,
			{ txHash: 'a'.repeat(64) },
		],
		[
			'observation',
			'Read a verified Hydra dispute output or its confirmed settlement (read access)',
			observationInput,
			observationOutput,
			{ resolvedTxHash: 'b'.repeat(64) },
		],
	] as const) {
		registry.registerPath({
			method: 'post',
			path: '/dispute-disclosure/' + path,
			summary,
			tags: ['dispute-disclosure'],
			request: { body: { required: true, content: { 'application/json': { schema } } } },
			security: [{ [apiKeyAuth.name]: [] }],
			responses: {
				200: successResponse('Dispute response', output, example),
				403: { description: 'Insufficient permission' },
				404: { description: 'No matching request in scope' },
				409: { description: 'Dispute not ready, stale reference or invalid decision' },
				502: { description: 'Admin dashboard unavailable' },
			},
		});
	}
}
