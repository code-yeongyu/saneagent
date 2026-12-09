import type { Credential } from "@earendil-works/pi-ai";
import { slotsOfOwnKind } from "@earendil-works/pi-ai/auth/pool/kinds";
import type { PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { ConfigReferenceError, type ConfigValue } from "@earendil-works/pi-ai/utils/config-reference";
import type { PoolState } from "../egress/pool-state.ts";
import { getConfigValueEnvVarNames, resolveConfigValue } from "../resolve-config-value.ts";
import { discoverEnvSlots } from "./env-slots.ts";
import type { RunSlot } from "./failover.ts";
import { hasRefusedGrant } from "./auth-reprobe.ts";
import { STORE_BUSY, writeHealthUnlessStoreBusy } from "./health-write.ts";
import { activeModelBlockUntil } from "./model-scope.ts";
import { withoutUsageLiftedBlock } from "./usage-lift.ts";
import type { AccountStrategy } from "./selection-order.ts";
import {
	acquireHalfOpenLease,
	applicableStoredState,
	type CredentialSlotState,
	type HalfOpenLease,
} from "./state-store.ts";

export type RotationLane = "stored" | "env";

/** Hands a half-open probe lease back, if the slot still holds that exact lease. */
export async function releaseProbeLease(
	repository: PoolState,
	providerId: string,
	lane: RotationLane,
	slotName: string,
	leaseId: string,
): Promise<void> {
	await writeHealthUnlessStoreBusy(`lease release on ${slotName}`, () =>
		repository.mutateSlotState(providerId, lane, slotName, (current) => {
			if (current?.lease?.id !== leaseId) return current;
			const { lease: _released, ...rest } = current;
			return rest;
		}),
	);
}

/**
 * A model block found after taking the half-open probe lease hands the lease
 * back: this request cannot run the probe, but a request for another model can.
 */
async function releaseLeaseIfModelBlocked(
	repository: PoolState,
	providerId: string,
	lane: RotationLane,
	slotName: string,
	leaseId: string,
	until: number | undefined,
): Promise<void> {
	if (until === undefined) return;
	await releaseProbeLease(repository, providerId, lane, slotName, leaseId);
}

/**
 * A slot whose half-open probe another request is running. It stays listed, blocked until that
 * probe's lease expires, so a refusal can name when to retry instead of reporting no slot at all
 * (senpi#4094). Its reason is not `rate_limit`, so the all-cooling probe never sends a second
 * request to it while the first is in flight.
 */
async function probeInFlight<TSlot extends RotationSlot>(
	repository: PoolState,
	providerId: string,
	lane: RotationLane,
	slot: TSlot,
	isApplicable: (state: CredentialSlotState | undefined) => boolean,
	now: number,
): Promise<TSlot | undefined> {
	const state = (await repository.listSlots(providerId, lane))[slot.name];
	const lease = isApplicable(state) ? state?.lease : undefined;
	if (lease === undefined || lease.expiresAt <= now) return undefined;
	return { ...slot, blockedUntil: lease.expiresAt, blockReason: PROBE_IN_FLIGHT };
}

const PROBE_IN_FLIGHT = "probe_in_flight";

/**
 * The half-open probe lease for a slot whose cooldown elapsed. When the state
 * file stays locked, the slot is probed without a lease rather than dropped:
 * the lease only spreads probes across callers, and a store that cannot be
 * written must not turn an expired cooldown into "no account available".
 */
function probeLease(
	repository: PoolState,
	providerId: string,
	lane: RotationLane,
	slotName: string,
	now: number,
): Promise<HalfOpenLease | typeof STORE_BUSY | undefined> {
	return writeHealthUnlessStoreBusy(`probe lease on ${slotName}`, () =>
		acquireHalfOpenLease(repository, providerId, lane, slotName, { now }),
	);
}

export type RotationSlot = RunSlot & {
	lane: RotationLane;
	/** Env-lane key material for the attempt; never serialized or persisted. */
	envKey?: string;
	envVarName?: string;
	/** Stored-lane account revision: the key account-level health is recorded under; never serialized. */
	storedRevision?: string;
	/** Stored-lane material revision: the key a rejected-token block is recorded under; never serialized. */
	materialRevision?: string;
	/**
	 * The half-open probe lease THIS listing took for the attempt; never serialized. `lease` is copied
	 * from the shared file and may be another request's, so only this id may be handed back.
	 */
	heldLeaseId?: string;
};

export type RotationSources = {
	providerId: string;
	credential: Credential | undefined;
	env: (name: string) => string | undefined;
	repository: PoolState;
	policy?: {
		affinity?: boolean;
		accountStrategy?: AccountStrategy;
		cooldownBaseMs?: number;
		cooldownCapMs?: number;
		slots?: Record<string, { env?: string; value?: ConfigValue }>;
	};
	now?: () => number;
};

function overlayState(slot: RotationSlot, state: CredentialSlotState | undefined): RotationSlot {
	if (!state) return slot;
	return {
		...slot,
		...(state.blockedUntil === undefined ? {} : { blockedUntil: state.blockedUntil }),
		...(state.blockReason === undefined ? {} : { blockReason: state.blockReason }),
		...(hasRefusedGrant(state) ? { refusedGrant: true } : {}),
		...(state.failureCount === undefined ? {} : { failureCount: state.failureCount }),
		...(state.lease === undefined ? {} : { lease: state.lease }),
	};
}

/**
 * The slot as the requested model sees it: a live block on that model makes the
 * slot unavailable to THIS request only, until the block's own expiry (senpi#2555).
 */
function overlayModelBlock(slot: RotationSlot, until: number | undefined): RotationSlot {
	if (slot.refusedGrant || until === undefined || (slot.blockedUntil !== undefined && slot.blockedUntil >= until))
		return slot;
	return {
		...slot,
		blockedUntil: until,
		blockReason: slot.blockReason ?? "rate_limit",
	};
}

/** Skipped-slot notices already printed in this process (field + reason; never a value). */
const warnedSlotReferences = new Set<string>();

/**
 * Lists the provider's rotation slots with sidecar health overlaid. Stored
 * credentials own the lane when present; env slots participate only when
 * nothing is stored, preserving today's resolution precedence. An env slot's
 * persisted health applies only while its HMAC revision still matches the
 * current env value, so rotating a key in place clears its own stale block.
 */
export async function listRotationSlots(
	sources: RotationSources,
	options: { acquireLeases?: boolean; modelId?: string } = {},
): Promise<RotationSlot[]> {
	const acquireLeases = options.acquireLeases !== false;
	const modelId = options.modelId;
	const now = sources.now ?? Date.now;
	const { providerId, credential, env, repository } = sources;
	const policySlots: {
		name: string;
		envVarName: string;
		key: string;
		source: "env";
	}[] = [];
	let referenceError: ConfigReferenceError | undefined;
	for (const [name, ref] of Object.entries(sources.policy?.slots ?? {})) {
		const envVarName = ref.env ?? `models.json:${name}`;
		let key: string | undefined;
		try {
			key =
				ref.env !== undefined
					? env(ref.env)
					: ref.value !== undefined
						? await resolveConfigValue(
								ref.value,
								typeof ref.value === "string"
									? {}
									: Object.fromEntries(
											getConfigValueEnvVarNames(ref.value).flatMap((variable) => {
												const value = env(variable);
												return value === undefined ? [] : [[variable, value]];
											}),
										),
							)
						: undefined;
		} catch (error) {
			if (!(error instanceof ConfigReferenceError)) throw error;
			const notice = `${error.field}: configuration reference ${error.reason}; skipping credential slot`;
			// Slots are listed on every request; a broken unused slot warns once per process, not once per turn.
			if (!warnedSlotReferences.has(notice)) {
				warnedSlotReferences.add(notice);
				console.warn(notice);
			}
			referenceError ??= error;
			continue;
		}
		if (!key) continue;
		policySlots.push({ name, envVarName, key, source: "env" });
	}
	if (credential) {
		const state = await repository.listSlots(providerId, "stored");
		const slots: RotationSlot[] = [];
		// A slot of the other kind cannot project, so a session must never be handed it (senpi#3486).
		for (const slot of slotsOfOwnKind(credential)) {
			// A signed-out account has no tokens, and one without plan usage cannot authenticate (senpi#5107).
			if (slot.signedOut === true || slot.planUsageEnabled === false) continue;
			const persisted = state[slot.name];
			const revisions = await repository.storedSlotRevisions(providerId, slot.name, {
				key: slot.key,
				access: slot.access,
				refresh: slot.refresh,
			});
			const storedRevision = revisions.account;
			const materialRevision = revisions.material;
			// A verdict on the account survives a token refresh; a rejected token retires with its material (senpi#4093).
			const applicable = withoutUsageLiftedBlock(
				providerId,
				slot.name,
				applicableStoredState(persisted, revisions),
				now(),
			);
			const modelUntil = activeModelBlockUntil(applicable?.modelBlocks, modelId, now());
			// A slot still blocked for this model never takes the half-open probe lease:
			// it cannot run, and holding the lease would starve other models' requests.
			let lease: HalfOpenLease | typeof STORE_BUSY | undefined;
			if (
				acquireLeases &&
				modelUntil === undefined &&
				applicable?.blockedUntil !== undefined &&
				applicable.blockedUntil <= now()
			) {
				lease = await probeLease(repository, providerId, "stored", slot.name, now());
				if (lease === undefined) {
					const inFlight = await probeInFlight(
						repository,
						providerId,
						"stored",
						{
							name: slot.name,
							lane: "stored" as const,
							pinned: (credential as PooledCredential).pinned === slot.name,
							storedRevision,
							// A 401 on this slot after the lease ends is a verdict on this token (senpi#5097).
							materialRevision,
						},
						(state) => applicableStoredState(state, revisions) !== undefined,
						now(),
					);
					if (inFlight !== undefined) slots.push(inFlight);
					continue;
				}
			}
			if (lease !== undefined && lease !== STORE_BUSY) {
				const leased = await repository.listSlots(providerId, "stored");
				const leasedState = leased[slot.name];
				const leasedApplicable = applicableStoredState(leasedState, revisions);
				// Re-read after the awaits: a concurrent request may have blocked this model meanwhile.
				const leasedModelUntil = activeModelBlockUntil(leasedApplicable?.modelBlocks, modelId, now());
				await releaseLeaseIfModelBlocked(
					repository,
					providerId,
					"stored",
					slot.name,
					lease.leaseId,
					leasedModelUntil,
				);
				slots.push(
					overlayModelBlock(
						overlayState(
							{
								name: slot.name,
								lane: "stored",
								pinned: (credential as PooledCredential).pinned === slot.name,
								storedRevision,
								materialRevision,
								...(leasedModelUntil === undefined ? { heldLeaseId: lease.leaseId } : {}),
							},
							leasedApplicable,
						),
						leasedModelUntil,
					),
				);
				continue;
			}
			slots.push(
				overlayModelBlock(
					overlayState(
						{
							name: slot.name,
							lane: "stored",
							pinned: (credential as PooledCredential).pinned === slot.name,
							storedRevision,
							materialRevision,
						},
						applicable,
					),
					modelUntil,
				),
			);
		}
		if (policySlots.length === 0) {
			if (slots.length === 0 && referenceError !== undefined) throw referenceError;
			return slots;
		}
		const namedSources: RotationSources = {
			...sources,
			credential: undefined,
			policy: { ...sources.policy, slots: {} },
		};
		const namedSlots = await listEnvRotationSlots(namedSources, policySlots, acquireLeases, modelId);
		return [...slots, ...namedSlots];
	}
	const envSlots = [...discoverEnvSlots(providerId, env), ...policySlots];
	if (envSlots.length === 0 && referenceError !== undefined) throw referenceError;
	return listEnvRotationSlots(sources, envSlots, acquireLeases, modelId);
}

async function listEnvRotationSlots(
	sources: RotationSources,
	envSlots: readonly { name: string; envVarName: string; key: string }[],
	acquireLeases: boolean,
	modelId: string | undefined,
): Promise<RotationSlot[]> {
	if (envSlots.length === 0) return [];
	const { providerId, repository } = sources;
	const now = sources.now ?? Date.now;
	const state = await repository.listSlots(providerId, "env");
	const slots: RotationSlot[] = [];
	for (const slot of envSlots) {
		const persisted = state[slot.name];
		const revision = await repository.envCredentialRevision(slot.envVarName, slot.key);
		let applicable = persisted?.credentialRevision === revision ? persisted : undefined;
		let modelUntil = activeModelBlockUntil(applicable?.modelBlocks, modelId, now());
		let heldLeaseId: string | undefined;
		if (
			acquireLeases &&
			modelUntil === undefined &&
			applicable?.blockedUntil !== undefined &&
			applicable.blockedUntil <= now()
		) {
			const lease = await probeLease(repository, providerId, "env", slot.name, now());
			if (lease === undefined) {
				const inFlight = await probeInFlight(
					repository,
					providerId,
					"env",
					{ name: slot.name, lane: "env" as const, envKey: slot.key, envVarName: slot.envVarName },
					(state) => state?.credentialRevision === revision,
					now(),
				);
				if (inFlight !== undefined) slots.push(inFlight);
				continue;
			}
			if (lease !== STORE_BUSY) {
				const leased = await repository.listSlots(providerId, "env");
				const leasedState = leased[slot.name];
				applicable = leasedState?.credentialRevision === revision ? leasedState : undefined;
				modelUntil = activeModelBlockUntil(applicable?.modelBlocks, modelId, now());
				await releaseLeaseIfModelBlocked(repository, providerId, "env", slot.name, lease.leaseId, modelUntil);
				if (modelUntil === undefined) heldLeaseId = lease.leaseId;
			}
		}
		slots.push(
			overlayModelBlock(
				overlayState(
					{
						name: slot.name,
						lane: "env",
						envKey: slot.key,
						envVarName: slot.envVarName,
						...(heldLeaseId === undefined ? {} : { heldLeaseId }),
					},
					applicable,
				),
				modelUntil,
			),
		);
	}
	return slots;
}
