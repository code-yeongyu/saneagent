import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getOrCreateDeviceId } from "../src/cli-device-id.ts";

// senpi#5107: the dev CLI's installation id is published whole and a corrupt one is repaired.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let directory: string;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "senpi-5107-device-id-"));
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("CLI device id", () => {
	it("creates a private v4 id once and returns the same id afterwards, leaving no temp file", () => {
		const first = getOrCreateDeviceId(directory);

		expect(first).toMatch(UUID_V4);
		expect(getOrCreateDeviceId(directory)).toBe(first);
		expect(readdirSync(directory)).toEqual(["device-id"]);
		expect(statSync(join(directory, "device-id")).mode & 0o777).toBe(0o600);
	});

	it.each([
		["an empty file", ""],
		["a non-v4 id", "00000000-0000-1000-8000-000000000000"],
		["garbage", "not an id"],
	])("replaces %s with a fresh v4 id", (_name, content) => {
		writeFileSync(join(directory, "device-id"), content);

		const id = getOrCreateDeviceId(directory);

		expect(id).toMatch(UUID_V4);
		expect(readFileSync(join(directory, "device-id"), "utf-8")).toBe(id);
		expect(getOrCreateDeviceId(directory)).toBe(id);
	});
});
