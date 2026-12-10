/**
 * OS keyring backing for the \`SecretStore\` seam: Bun's \`Bun.secrets\` (macOS Keychain, Linux libsecret, Windows
 * Credential Manager). Without that backend, writes are refused, never redirected to a file (senpi#8485).
 */

import type { SecretStore } from "@earendil-works/pi-ai";

/** The \`Bun.secrets\` surface this store uses. */
export interface KeyringBackend {
	get(options: { service: string; name: string }): Promise<string | null>;
	set(options: { service: string; name: string; value: string }): Promise<void>;
	delete(options: { service: string; name: string }): Promise<boolean>;
}

/** \`Bun.secrets\` when the CLI runs on Bun; \`undefined\` under Node. */
export function bunKeyringBackend(): KeyringBackend | undefined {
	return (globalThis as { Bun?: { secrets?: KeyringBackend } }).Bun?.secrets;
}

/**
 * A \`SecretStore\` holding every value as one keyring item of \`service\`. \`backend\` is required so that a caller
 * (or a test) never reaches the real keyring by omission.
 */
export function createKeyringSecretStore(service: string, backend: KeyringBackend | undefined): SecretStore {
	return {
		get: async (name) => (backend ? ((await backend.get({ service, name })) ?? undefined) : undefined),
		set: async (name, value) => {
			if (!backend)
				throw new Error("No OS keyring is available: run the CLI on Bun to keep this sign-in in the keyring.");
			await backend.set({ service, name, value });
		},
		delete: async (name) => {
			await backend?.delete({ service, name });
		},
	};
}
