/**
 * HTTP liveness probe against a local Hydra node before opening a WebSocket.
 *
 * Surfaces a short, single-line error detail from non-2xx responses (for
 * example the Hydra Host's 409 JSON `{ error: "node is Failed, its API is closed" }`)
 * while capping body reads so an unexpected upstream payload cannot allocate
 * unbounded memory.
 */

import { buildHydraHttpEndpoint, HydraTransportError } from '@/lib/hydra';
import { hydraAuthHeaders } from '@/lib/hydra/hydra/auth';
import { fetchHydraHost } from '@/services/hydra-host/transport';

const MAX_PROBE_ERROR_BODY_BYTES = 1024;
const MAX_PROBE_ERROR_DETAIL_CHARS = 240;

async function readBoundedText(response: Response): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) {
		return (await response.text().catch(() => '')).slice(0, MAX_PROBE_ERROR_BODY_BYTES);
	}
	const chunks: Uint8Array[] = [];
	let received = 0;
	try {
		while (received < MAX_PROBE_ERROR_BODY_BYTES) {
			const { done, value } = await reader.read();
			if (done || !value) break;
			const remaining = MAX_PROBE_ERROR_BODY_BYTES - received;
			const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
			chunks.push(slice);
			received += slice.byteLength;
		}
	} catch {
		return '';
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	const merged = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

function sanitizeProbeDetail(raw: string): string | null {
	let printable = '';
	for (const ch of raw) {
		const code = ch.charCodeAt(0);
		printable += code < 0x20 || code === 0x7f ? ' ' : ch;
	}
	const cleaned = printable.replace(/\s+/g, ' ').trim();
	if (cleaned.length === 0) return null;
	if (cleaned.length <= MAX_PROBE_ERROR_DETAIL_CHARS) return cleaned;
	return `${cleaned.slice(0, MAX_PROBE_ERROR_DETAIL_CHARS - 3)}...`;
}

export async function readProbeErrorDetail(response: Response): Promise<string | null> {
	const raw = (await readBoundedText(response)).trim();
	if (raw.length === 0) return null;

	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed === 'object' && parsed !== null) {
			if ('error' in parsed && typeof (parsed as { error?: unknown }).error === 'string') {
				return sanitizeProbeDetail((parsed as { error: string }).error);
			}
			if ('message' in parsed && typeof (parsed as { message?: unknown }).message === 'string') {
				return sanitizeProbeDetail((parsed as { message: string }).message);
			}
		}
	} catch {
		// Non-JSON error body; fall back to sanitized plain text.
	}
	return sanitizeProbeDetail(raw);
}

/**
 * Throws a HydraTransportError that says why the probe failed. No command
 * was sent to the node, so a caller may retry and need not treat it as a
 * failed command. The status or the fetch error is the only thing that tells
 * a node still starting from a wrong URL or token. A blank token, or one with
 * CR, LF or NUL, throws a HydraProtocolError instead: a retry cannot fix it.
 */
export async function probeHydraNode(
	hydraHeadId: string,
	httpUrl: string,
	authToken: string | undefined,
	timeoutMs: number,
): Promise<void> {
	// A Host rejects an unauthenticated probe, so the probe sends the token.
	// The token check runs before the try, so its config fault is not read as
	// an unreachable node.
	const headers = { 'Content-Type': 'application/json', ...hydraAuthHeaders(authToken) };
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	let response: Response;
	try {
		response = await fetchHydraHost(buildHydraHttpEndpoint(httpUrl, 'protocol-parameters'), {
			signal: controller.signal,
			headers,
			redirect: 'manual',
		});
	} catch (error) {
		throw new HydraTransportError(
			controller.signal.aborted
				? `Local Hydra node for head ${hydraHeadId} did not answer within ${timeoutMs}ms`
				: `Local Hydra node unreachable for head ${hydraHeadId}`,
			{ cause: error },
		);
	} finally {
		clearTimeout(timeout);
	}
	if (response.ok) {
		await response.body?.cancel().catch(() => undefined);
		return;
	}
	const detail = await readProbeErrorDetail(response);
	const suffix = detail ? `: ${detail}` : '';
	throw new HydraTransportError(
		`Local Hydra node for head ${hydraHeadId} answered the probe with HTTP ${response.status}${suffix}`,
	);
}
