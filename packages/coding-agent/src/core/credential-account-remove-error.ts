/** A removal refused before anything changed: the account is not stored, or the environment owns it. */
export class CredentialAccountRemoveError extends Error {
	readonly code: "account_not_found" | "env_account";

	constructor(code: "account_not_found" | "env_account", message: string) {
		super(message);
		this.name = "CredentialAccountRemoveError";
		this.code = code;
	}
}
