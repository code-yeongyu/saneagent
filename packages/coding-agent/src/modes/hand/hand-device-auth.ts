/**
 * The device check every `--hand` carrier passes before it carries a packet (senpi#5924). The hand sends a fresh
 * challenge; the connection answers with a device's Ed25519 public key and its signature over the challenge. The hand
 * verifies the signature itself (strict Ed25519, `ed25519-strict.ts`), and the sender its epoch fence sees is derived
 * from that key: `dk-` + the key's RFC 7638 thumbprint. Nothing a connection names about itself (a roster device id, a
 * label) is read: an answer with any field beyond the exact key set is refused, so an asserted identity never becomes
 * the sender.
 */
import { createPublicKey, type KeyObject, randomBytes, sign } from "node:crypto";
import { presenterKeyThumbprint } from "../rpc/mcp-presenter-attestation.ts";
import { strictEd25519Verify } from "../rpc/ed25519-strict.ts";

const CHALLENGE_BYTES = 32;
const TRANSCRIPT_TAG = Buffer.from("senpi-hand-carrier-v1\n", "utf8");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const PROOF_KEYS = ["key", "kind", "sig", "v"];

/** A device's identity as the fence and the hand's link see it. */
export type HandDevice = `dk-${string}`;

export interface HandChallenge {
	readonly nonce: Buffer;
	/** The challenge line the hand writes first on a new connection. */
	readonly line: string;
}

export function createHandChallenge(): HandChallenge {
	const nonce = randomBytes(CHALLENGE_BYTES);
	return {
		nonce,
		line: `${JSON.stringify({ kind: "device_challenge", v: 1, nonce: nonce.toString("base64url") })}\n`,
	};
}

function transcript(nonce: Uint8Array): Buffer {
	return Buffer.concat([TRANSCRIPT_TAG, nonce]);
}

function base64url(value: unknown, length: number): Buffer | undefined {
	if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
	const bytes = Buffer.from(value, "base64url");
	return bytes.length === length && bytes.toString("base64url") === value ? bytes : undefined;
}

function parseLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The device a proof line authenticates for `challenge`, or `undefined` for anything else. */
export function verifyHandDeviceProof(challenge: HandChallenge, line: string): HandDevice | undefined {
	const proof = parseLine(line);
	if (!isRecord(proof) || proof.kind !== "device_proof" || proof.v !== 1) return undefined;
	if (Object.keys(proof).sort().join() !== PROOF_KEYS.join()) return undefined;
	const key = base64url(proof.key, 32);
	const sig = base64url(proof.sig, 64);
	if (key === undefined || sig === undefined) return undefined;
	if (!strictEd25519Verify(key, transcript(challenge.nonce), sig)) return undefined;
	const thumbprint = presenterKeyThumbprint(Buffer.concat([ED25519_SPKI_PREFIX, key]));
	return thumbprint === undefined ? undefined : `dk-${thumbprint}`;
}

/** The device a hand assigns `key`: what the fence will see for a carrier this key authenticates. */
export function handDeviceOf(key: KeyObject): HandDevice {
	const spki = createPublicKey(key).export({ type: "spki", format: "der" });
	const thumbprint = presenterKeyThumbprint(spki);
	if (thumbprint === undefined) throw new Error("A hand device key must be an Ed25519 key");
	return `dk-${thumbprint}`;
}

/**
 * A carrier client's answer to a challenge line, signed with the device's private key; `undefined` when the line is
 * not a challenge.
 */
export function answerHandChallenge(line: string, deviceKey: KeyObject): string | undefined {
	const challenge = parseLine(line);
	if (!isRecord(challenge) || challenge.kind !== "device_challenge" || challenge.v !== 1) return undefined;
	const nonce = base64url(challenge.nonce, CHALLENGE_BYTES);
	if (nonce === undefined) return undefined;
	const spki = createPublicKey(deviceKey).export({ type: "spki", format: "der" });
	const key = spki.subarray(ED25519_SPKI_PREFIX.length).toString("base64url");
	const sig = sign(null, transcript(nonce), deviceKey).toString("base64url");
	return `${JSON.stringify({ kind: "device_proof", v: 1, key, sig })}\n`;
}
