/**
 * VERIFIED: The official Hydra 2.5.0 binary (release asset
 * `hydra-aarch64-darwin-2.5.0.zip`, SHA-256
 * `0a7ddda5da71c5fbe14a51c51331d5b855122a8a75557f488ff1fce143f0b0b6`) reports
 * this version and this `--hydra-script-catalogue` document. The hash uses
 * JSON.stringify on the parsed document, as `hashOf` in client.ts does. The
 * source image digest is the multi-arch OCI index pin in
 * packages/hydra-host/Dockerfile.
 *
 * Review the new binary and change this record in code before an upgrade.
 * A Host response is never evidence for changing this pin.
 */
export const REVIEWED_HYDRA_RELEASE = {
	upstreamImageDigest: 'sha256:efa208bcefdc4dfcb786af50829db0cbbb138ff0127811eebc37494ce345d1be',
	version: '2.5.0-d72a30e6445006ad50510fc2a1a9358dc9cb163e',
	catalogueHash: 'sha256:b4d1c416d631d9375ad9590963d9269206f0373574837ab58fc1fcd3a460163f',
	catalogue: {
		crsScriptHash: '74be3f1cceed792db9fcb21101f8cfb61876853b8e61f5057cf7fc6d',
		crsScriptSize: 1515,
		depositScriptHash: '85653fecc2d185c67b90ad223021df0c5c170f20b91628c09e42be83',
		depositScriptSize: 1861,
		headScriptHash: '89b3a80b70c0978c01c6123c6b685cda7adb4540e3693e58c207480b',
		headScriptSize: 10427,
		mintingScriptHash: '6fc8b28cae7c8bc7e37e11af6cb0327e01a4196ceafa4970f03c9af4',
		mintingScriptSize: 3564,
	},
} as const;
