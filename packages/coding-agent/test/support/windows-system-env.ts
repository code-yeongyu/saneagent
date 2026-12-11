/**
 * win32 wiring a spawned CLI cannot run without (its runtime resolves `SystemRoot` before any of its own code
 * runs), for tests that build a child's environment by hand instead of inheriting the runner's. Listed here
 * rather than taken from the production allowlist, so a test about that allowlist keeps an independent input.
 */
export function windowsSystemEnvironment(): Record<string, string> {
	if (process.platform !== "win32") return {};
	const names = [
		"SystemRoot",
		"SystemDrive",
		"windir",
		"ComSpec",
		"PATHEXT",
		"TEMP",
		"TMP",
		"USERPROFILE",
		"APPDATA",
		"LOCALAPPDATA",
	];
	return Object.fromEntries(names.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
}
