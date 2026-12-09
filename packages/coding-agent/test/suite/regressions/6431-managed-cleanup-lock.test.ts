// senpi#6431: the managed-install cleanup must not delete the updater's lock. Its lock used to be a lockSync with the
// library's 10 s stale bound and no refresh, around a recursive delete of the staging trees, released by path.
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PACKAGE_NAME, VERSION } from "../../../src/config.ts";
import { cleanupManagedInstall } from "../../../src/package-manager-cli.ts";

// node:fs/promises exports are not spy-able in ESM without spy mode. The hook runs at the cleanup's first staging
// delete; the real delete follows.
vi.mock("node:fs/promises", { spy: true });
const actual = await vi.importActual<typeof fsp>("node:fs/promises");
const hooks: { onStagingDelete: (() => void) | undefined } = { onStagingDelete: undefined };

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(join(tmpdir(), "senpi-6431-managed-"));
	vi.spyOn(fsp, "rm").mockImplementation(async (path, options) => {
		if (String(path).includes(join("staging", "update-"))) {
			const hook = hooks.onStagingDelete;
			hooks.onStagingDelete = undefined;
			hook?.();
		}
		return actual.rm(path, options);
	});
});
afterEach(() => {
	hooks.onStagingDelete = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function managedInstall(): string {
	const managedRoot = join(root, "install");
	const selfPackageDir = join(managedRoot, "releases", VERSION, "node_modules", ...PACKAGE_NAME.split("/"));
	fs.mkdirSync(selfPackageDir, { recursive: true });
	fs.writeFileSync(
		join(managedRoot, "managed-install.json"),
		JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1" }),
	);
	fs.mkdirSync(join(managedRoot, "staging", "update-abandoned"), { recursive: true });
	fs.writeFileSync(join(managedRoot, "staging", "update-abandoned", "partial"), "partial");
	vi.stubEnv("PI_MANAGED_INSTALL_ROOT", managedRoot);
	vi.stubEnv("PI_PACKAGE_DIR", selfPackageDir);
	return managedRoot;
}

it("#given the updater took the cleanup's lock over mid-delete #when the cleanup releases #then the updater's lock survives", async () => {
	const lockDir = join(managedInstall(), "update.lock");
	// The cleanup stalled past the stale bound in its delete; the updater (lockWithLossHandling) took the lock over.
	hooks.onStagingDelete = () => {
		fs.rmSync(`${lockDir}.owner`, { force: true });
		fs.rmdirSync(lockDir);
		fs.mkdirSync(lockDir);
		fs.writeFileSync(`${lockDir}.owner`, "updater");
	};

	await cleanupManagedInstall();

	expect(hooks.onStagingDelete).toBeUndefined();
	expect(fs.statSync(lockDir).isDirectory()).toBe(true);
	expect(fs.readFileSync(`${lockDir}.owner`, "utf8")).toBe("updater");
});
