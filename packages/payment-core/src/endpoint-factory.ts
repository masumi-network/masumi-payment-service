import { HttpExistsError, allowedObjectSchema } from './http-exists-error';
import { EndpointsFactory, ensureHttpError, FlatObject, ResultHandler } from 'express-zod-api';
import type { Request, Response } from 'express';
import createHttpError, { HttpError } from 'http-errors';

import { z } from './zod';
import { getOwnEntries, isPlainObject, type RuntimeObject, type RuntimePropertyValue } from './object-properties';

type ErrorLogger = {
	error: (message: string, meta: { error: HttpError; url: string; payload: FlatObject | null }) => unknown;
};

const getPublicErrorMessage = (error: HttpError): string =>
	process.env.NODE_ENV === 'production' && !error.expose
		? createHttpError(error.statusCode).message // default message for that code
		: error.message;

// Request payloads reach this logger verbatim on any 5xx, and several endpoints carry
// credentials in the body: wallet mnemonics (payment-source-extended create/patch)
// and Hydra invite codes (preview/redeem take `code`, redeemable until used).
// Redact sensitive-looking keys so their values are not logged with the request payload.
const SENSITIVE_KEY_PATTERN =
	/disputeEvidence|inputData|resultData|mnemonic|passphrase|password|secret|private[_-]?key|signing[_-]?key|seed|encryption[_-]?key|api[_-]?key|token|signature|authoriz|auth(?!or)|credential|bearer|x[_-]?payment[_-]?header|^code$|invite[_-]?code/i;

const redactSensitive = (value: RuntimePropertyValue): RuntimePropertyValue => {
	if (Array.isArray(value)) {
		return value.map((entry) => redactSensitive(entry as RuntimePropertyValue));
	}
	if (isPlainObject(value)) {
		const redacted: RuntimeObject = {};
		for (const [key, entry] of getOwnEntries(value)) {
			redacted[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : redactSensitive(entry);
		}
		return redacted;
	}
	return value;
};

// Every 5xx is logged, also one exposed to show the operator its message:
// for some, such as an unreachable node, this log is the only server record.
const logServerError = (error: HttpError, logger: ErrorLogger, url: string, payload: FlatObject | null) =>
	(error.statusCode >= 500 || !error.expose) &&
	logger.error('Server side error', { error, url, payload: redactSensitive(payload) as FlatObject | null });

export const endpointErrorResponseSchema = z
	.object({
		status: z.literal('error'),
		error: z.object({ message: z.string() }),
	})
	.example({
		status: 'error',
		error: { message: 'Sample error message' },
	})
	.or(
		z
			.object({
				status: z.literal('error'),
				error: z.object({ message: z.string() }),
				id: z.string(),
				object: allowedObjectSchema,
			})
			.example({
				status: 'error',
				error: { message: 'Sample error message' },
				id: '123',
				object: {
					id: '123',
					name: 'Sample name',
				},
			}),
	);

export const sendEndpointError = ({
	error,
	input,
	request,
	response,
	logger,
}: {
	error: Error;
	input: FlatObject | null;
	request: Pick<Request, 'url'>;
	response: Response;
	logger: ErrorLogger;
}): void => {
	if (error instanceof HttpExistsError) {
		response.status(409).json({
			status: 'error',
			error: { message: error.message },
			id: error.id,
			object: error.object as z.infer<typeof allowedObjectSchema>,
		});
		return;
	}
	const httpError = ensureHttpError(error);

	logServerError(httpError, logger, request.url, input);
	response
		.status(httpError.statusCode)
		.set(httpError.headers)
		.json({
			status: 'error',
			error: { message: getPublicErrorMessage(httpError) },
		});
};

const customResultHandler = new ResultHandler({
	positive: (output) => {
		const responseSchema = z.object({
			status: z.literal('success'),
			data: output,
		});

		return responseSchema;
	},
	negative: endpointErrorResponseSchema,
	handler: ({ error, input, output, request, response, logger }) => {
		if (error) {
			return void sendEndpointError({ error, input, request, response, logger });
		}
		response.status(200).json({ status: 'success', data: output });
	},
});
const endpointFactory = new EndpointsFactory(customResultHandler);

export default endpointFactory;
