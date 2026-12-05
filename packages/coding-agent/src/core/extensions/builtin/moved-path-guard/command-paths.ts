import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";

// oxlint-disable-next-line eslint/no-template-curly-in-string -- literal shell spellings of the home directory, not a template.
const HOME_ANCHORS = ["~", "$HOME", "${HOME}", "%USERPROFILE%", "$env:USERPROFILE"] as const;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const QUOTED = /"([^"]*)"|'([^']*)'/g;
const BARE_WORD = /[^\s"'`;|&<>()]+/g;

/**
 * An anchored path anywhere in the text (senpi#2898 review H2, re-review L5): it starts after a shell or quote
 * boundary, optionally glued to clustered short flags (`-C/path`, `-xf/path`) or an `@` file reference
 * (`curl -d @/path`), with `/`, a drive (`C:\`), or a home spelling followed by a separator, quote
 * or the end; it runs to the next shell metacharacter. Quotes inside it are dropped, as the shell drops them.
 *
 * Accepted over-block: an old moved path merely mentioned in text (an `echo`, a commit message) is refused like a
 * real target. Telling a mention from a use would need a shell interpreter; the refusal names the new location.
 */
const EMBEDDED_PATH =
	/(?<=^|[\s"'`=(),;|&<>:[{])(?:-[A-Za-z]+|@)?((?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE)(?=$|[\\/"'])|[A-Za-z]:[\\/]|\/)([^\s;|&<>()`,{}]*)/g;

/**
 * A network URL (`https://host/a/b`, `ssh://host/x`) names no local path, but its `//authority/path` tail reads as an
 * anchored path after the `:`, which Windows resolves to the UNC share `\\\\host\\a\\b` and probes synchronously for
 * minutes (senpi#3404). A scheme of two or more letters keeps a drive (`C://`) out; `file:` URLs do name local paths.
 * Only `scheme://` followed by a host is a network URL: an empty authority (`sqlite:///db`, `unix:///run/x.sock`,
 * `git+file:///repo`) names a local path, which is still scanned.
 */
const NETWORK_URL_START = /(?![Ff][Ii][Ll][Ee]:)[A-Za-z][A-Za-z0-9+.-]+:\/\/(?!\/)/y;
const SCHEME_CHAR = /[A-Za-z0-9+.-]/;
/** A local operand that may follow a comma inside or after a URL token (`{url,/path}`, `url,~/path`). */
const LOCAL_ANCHOR = /(?:\/|~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$env:USERPROFILE|[A-Za-z]:[\\/])/y;
const UNQUOTED_URL_END = /[\s;|&<>()"'`}]/;

/**
 * The command with every network URL token blanked, classified token by token rather than by one pattern over the
 * whole text: a quoted URL runs to its closing quote (its query may hold `&`, `;` or `=`), an unquoted one to
 * whitespace or an unquoted shell metacharacter. Either ends at a comma that starts a local path, so a brace or
 * comma alternative next to the URL is still extracted as a local operand, and at a command or parameter substitution
 * (`` ` ``, `$(`, `${`), whose operand the shell reads even inside double quotes.
 */
function withoutNetworkUrls(command: string): string {
	let out = "";
	let quote: string | undefined;
	for (let i = 0; i < command.length;) {
		const char = command[i] as string;
		NETWORK_URL_START.lastIndex = i;
		if ((i === 0 || !SCHEME_CHAR.test(command[i - 1] as string)) && NETWORK_URL_START.test(command)) {
			let end = i;
			while (end < command.length) {
				const next = command[end] as string;
				if (/\s/.test(next) || next === "`") break;
				if (next === "$" && (command[end + 1] === "(" || command[end + 1] === "{")) break;
				if (quote !== undefined ? next === quote : UNQUOTED_URL_END.test(next)) break;
				if (next === ",") {
					LOCAL_ANCHOR.lastIndex = end + 1;
					if (LOCAL_ANCHOR.test(command)) break;
				}
				end++;
			}
			out += " ".repeat(end - i);
			i = end;
			continue;
		}
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
		} else if (char === '"' || char === "'") quote = char;
		out += char;
		i++;
	}
	return out;
}

function withPlatformSeparators(path: string): string {
	return sep === "/" ? path.replaceAll("\\", "/") : path.replaceAll("/", "\\");
}

function expandHome(word: string): string | undefined {
	for (const anchor of HOME_ANCHORS) {
		if (word === anchor) return homedir();
		if (word.startsWith(`${anchor}/`) || word.startsWith(`${anchor}\\`))
			return withPlatformSeparators(`${homedir()}/${word.slice(anchor.length + 1)}`);
	}
	return undefined;
}

function anchoredPath(word: string): string | undefined {
	const home = expandHome(word);
	if (home !== undefined) return home;
	if (DRIVE_PATH.test(word)) return withPlatformSeparators(word);
	return isAbsolute(word) ? word : undefined;
}

function embeddedPaths(command: string): string[] {
	return [...command.matchAll(EMBEDDED_PATH)].flatMap((match) => {
		const path = anchoredPath(`${match[1] ?? ""}${match[2] ?? ""}`.replace(/["']/g, ""));
		return path === undefined ? [] : [path];
	});
}

function words(segment: string): string[] {
	const quoted = [...segment.matchAll(QUOTED)].map((match) => match[1] ?? match[2] ?? "");
	const bare = segment.replace(QUOTED, " ").match(BARE_WORD) ?? [];
	return [...quoted, ...bare].flatMap((word) => word.split("="));
}

/** The command split on `;`, `&&`, `||`, `|`, `&` and newlines that sit outside quotes. */
function segments(command: string): string[] {
	const parts: string[] = [];
	let quote: string | undefined;
	let current = "";
	for (const char of command) {
		if (quote) {
			if (char === quote) quote = undefined;
		} else if (char === '"' || char === "'") quote = char;
		else if (char === ";" || char === "&" || char === "|" || char === "\n") {
			parts.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	return [...parts, current];
}

/** The working directory a leading `cd`/`pushd` moves to, from `cwd`. */
function cdTarget(segment: string, cwd: string): string | undefined {
	const match = /^\s*(?:cd|pushd|Set-Location|sl)\s+("[^"]*"|'[^']*'|\S+)\s*$/.exec(segment);
	if (!match?.[1]) return undefined;
	const target = match[1].replace(/^["']|["']$/g, "");
	return anchoredPath(target) ?? resolve(cwd, target);
}

/**
 * The paths a shell command names (senpi#2898): every anchored path embedded anywhere in the text (inline code,
 * flag values, quote-concatenated words), whole quoted strings that are paths (spaces included), and relative words
 * that contain a separator, resolved against the directory the latest `cd` in the same text moved to, else `cwd`.
 * A path the command assembles at run time is not seen.
 */
export function commandPaths(command: string, cwd: string): string[] {
	const text = withoutNetworkUrls(command);
	const paths = new Set(embeddedPaths(text));
	let current = cwd;
	for (const segment of segments(text)) {
		const moved = cdTarget(segment, current);
		if (moved !== undefined) {
			current = moved;
			paths.add(moved);
			continue;
		}
		for (const word of words(segment)) {
			const anchored = anchoredPath(word);
			if (anchored !== undefined) paths.add(anchored);
			else if (word.includes("/") || word.includes("\\") || word.startsWith(".")) paths.add(resolve(current, word));
		}
	}
	return [...paths];
}
