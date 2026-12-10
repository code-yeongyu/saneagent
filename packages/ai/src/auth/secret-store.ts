/**
 * Secret storage seam for credentials that must not be written to plain files, such as tokens that a provider
 * keeps in the OS keyring. Apps inject an implementation backed by the platform keyring; tests use a fake.
 * Values are opaque strings; names are stable, non-secret keys chosen by the caller.
 */
export interface SecretStore {
	/** The stored value, or `undefined` when nothing is stored under `name`. */
	get(name: string): Promise<string | undefined>;
	/** Store or replace a value. Rejects when the backend cannot store it; callers must not fall back to a file. */
	set(name: string, value: string): Promise<void>;
	/** Remove a value; removing a missing name is not an error. */
	delete(name: string): Promise<void>;
}
