// senpi#5107: SIWC account follow-ups on the coding-agent side: plan-usage-off accounts sit out, account rows keep
// their health detail beside a state override, and a re-login of a saved account is not reported as a new one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { describeCredentialAccount } from "../../../src/core/credential-account-status.ts";
import {
	accountCanServe,
	accountsNeedingUser,
	type CredentialAccountSummary,
} from "../../../src/core/credential-accounts.ts";
import { listRotationSlots } from "../../../src/core/credential-pool/rotation-slots.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import gptAccountExtension from "../../../src/core/extensions/builtin/gpt-account.ts";
import { createLoginCommandContext, registerCommand } from "../account-command-harness.ts";

const PROVIDER = "chatgpt-subscription";
const NOW = Date.UTC(2026, 11, 8, 2, 0);
const LATER = NOW + 3_600_000;

let dir: string;
let storage: AuthStorage;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "senpi-5107-"));
	storage = AuthStorage.create(join(dir, "auth.json"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function summary(fields: Partial<CredentialAccountSummary> = {}): CredentialAccountSummary {
	return { name: "work", source: "login", blocked: false, pinned: false, ...fields };
}

describe("an SIWC account whose plan usage is not enabled sits out", () => {
	it("is never handed to a session by rotation", async () => {
		const siwc = (subject: string, planUsageEnabled: boolean): OAuthCredential => ({
			type: "oauth",
			route: "siwc",
			issuer: "https://auth.openai.com",
			subject,
			clientId: `oaiapp_${subject}`,
			access: `synthetic-${subject}`,
			refresh: `synthetic-${subject}-refresh`,
			expires: LATER,
			planUsageEnabled,
		});
		await storage.modify(PROVIDER, async () => ({
			...siwc("one", true),
			accounts: [
				{ ...siwc("one", true), name: "default", source: "login" },
				{ ...siwc("two", false), name: "consent-needed", source: "login" },
			],
		}));
		const slots = await listRotationSlots(
			{
				providerId: PROVIDER,
				credential: storage.get(PROVIDER),
				env: () => undefined,
				repository: new CredentialSlotRepository(join(dir, "credential-pool-state.json")),
				now: () => NOW,
			},
			{ acquireLeases: false },
		);
		expect(slots.map((slot) => slot.name)).toEqual(["default"]);
	});

	it("cannot serve a model and counts as needing the user", () => {
		const off = summary({ planUsageEnabled: false });
		expect(accountCanServe(off, "gpt-5.5", NOW)).toBe(false);
		expect(accountsNeedingUser([off, summary({ name: "on", planUsageEnabled: true })])).toEqual(["work"]);
	});
});

describe("an account row with a state override keeps the row's health detail", () => {
	it("lists the override beside the block reason, per-model limits and pin", () => {
		const row = describeCredentialAccount(
			summary({
				blocked: true,
				blockedReason: "auth_error",
				blockedModels: [{ model: "gpt-5.5", until: LATER }],
				pinned: true,
			}),
			"run /gpt-account reauthorize work",
			"signed out",
		);
		expect(row.split(" | ").slice(0, 4)).toEqual([
			"work",
			"login",
			"signed out",
			"sign-in rejected; run /gpt-account reauthorize work",
		]);
		expect(row).toMatch(/\| blocked for gpt-5\.5 until .+ \| pinned$/);
	});

	it("keeps the unused label beside the override", () => {
		const row = describeCredentialAccount(summary({ unused: true }), undefined, "signed out");
		expect(row).toBe("work | login | signed out | unused (other login kind; switch with /login)");
	});
});

describe("/gpt-account add", () => {
	it("reports a re-login of a saved account as signed in again, without asking to name it", async () => {
		const { ctx, notices, dialogs } = createLoginCommandContext(
			storage,
			dir,
			async (_provider, _method, interaction) => {
				interaction.onAccountCommitted?.({ providerId: PROVIDER, name: "work", origin: "replaced" });
			},
		);
		await registerCommand("gpt-account", gptAccountExtension).handler("add", ctx);
		expect(notices.at(-1)).toEqual({
			message: "ChatGPT Subscription OAuth account 'work' signed in again.",
			type: "info",
		});
		expect(dialogs).toEqual([]);
	});
});
