// A Bun ShellError says only "Failed with exit code N". The shell capture names the command and appends a bounded
// tail of what it wrote (stderr, or stdout when stderr is empty), so a failed cell carries its cause (senpi#8026).
const TAIL_LINES = 20;
const TAIL_CHARS = 2_000;
const COMMAND_CHARS = 500;
const annotated = new WeakSet();

export function annotateShellError(error, command) {
	if (!isShellError(error) || annotated.has(error)) return error;
	annotated.add(error);
	const stderr = outputTail(error.stderr);
	const stdout = stderr === "" ? outputTail(error.stdout) : "";
	const parts = [error.message, labelled("command", clip(command, COMMAND_CHARS))];
	if (stderr !== "") parts.push(labelled("stderr", stderr));
	else if (stdout !== "") parts.push(labelled("stdout", stdout));
	error.message = parts.join("\n");
	error.command = command;
	return error;
}

function isShellError(error) {
	return error instanceof Error && error.name === "ShellError" && typeof error.exitCode === "number";
}

function labelled(label, text) {
	return text.includes("\n") ? `${label}:\n${text}` : `${label}: ${text}`;
}

function outputTail(value) {
	const text = (value instanceof Uint8Array ? new TextDecoder().decode(value) : typeof value === "string" ? value : "").trimEnd();
	if (text === "") return "";
	const lines = text.split("\n");
	let kept = lines.slice(-TAIL_LINES).join("\n");
	if (kept.length > TAIL_CHARS) kept = kept.slice(-TAIL_CHARS);
	return kept.length < text.length ? `[last ${kept.length} of ${text.length} chars]\n${kept}` : kept;
}

function clip(text, max) {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}
