import express from 'express';
import { evidenceTargets } from './destination';

export function sellerEvidenceParser() {
	const router = express.Router();
	if (evidenceTargets().length === 0) return router;
	// Two 2 MB strings can occupy six bytes per byte after JSON escaping.
	const parse = express.json({
		limit: '24mb',
		reviver: (key: string, value: unknown): unknown => (key === '__proto__' ? undefined : value),
	});
	router.post(['/api/v1/payment/submit-result', '/api/v1/dispute-disclosure/seller'], (req, res, next) => {
		parse(req, res, (error?: unknown) => {
			if (!error) return next();
			// A parse exception may itself contain a copy of the request body.
			const status = typeof error === 'object' && 'status' in error && error.status === 413 ? 413 : 400;
			res.status(status).json({ status: 'error', error: { message: 'Invalid or oversized JSON body' } });
		});
	});
	return router;
}
