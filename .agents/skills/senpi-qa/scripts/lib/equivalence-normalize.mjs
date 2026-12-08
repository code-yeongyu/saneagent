// EQ normalizer (plan §6.2): the one rule set every fused-equivalence observation goes through before comparison.
//
// - one-to-one first-occurrence token maps per id namespace (`uuid` by shape anywhere, `id` by key: a value under an id
//   key that is not a bare uuid is one id, `<pid>:<uuid>` owner ids included; content-addressed blob ids by field);
// - timestamps become ranks (ISO and filename-style datetimes and dates inside strings, epoch numbers under time keys):
//   each timestamp becomes its rank of appearance inside its namespace, the key that carries it qualified by its parent
//   key (`<ts:entry.timestamp:3>` is the third entry timestamp). Wall-clock values themselves are never compared:
//   neighbouring events land in the same millisecond or not by chance, and a value assigned before an event is emitted
//   can trail one emitted after it, so even their relative order is a race; event and entry order are compared directly;
// - measured durations (duration/elapsed/latency/queued keys) keep their key and compare as `<duration>`, and resource
//   measurements (kernel memory byte counts) keep their key and compare as `<measured>`: a measurement one path adds or
//   drops is still a difference (senpi#4739);
// - the wall-clock elapsed label of the codemode detached-cell status (`\u2197 js \u00b7 <summary> (1s)`, formatElapsedSeconds in
//   packages/senpi-codemode/src/extension/eval-status.ts) becomes `(<duration>)`, under the statusText key only: a cell that
//   detaches at its 1 s timeout reads `(0s)` or `(1s)` depending on host load;
// - only run-scoped prefixes are replaced: the roots the harness allocates (sandbox, checkout, fake-server origin) and
//   the host facts the CLI renders about the machine it runs on;
// - nothing else is masked: every other string, number, key and array order is compared as produced.

import { realpathSync } from "node:fs";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const PURE_UUID = new RegExp("^" + UUID.source + "$", "i");
// 2026-10-28T06:44:01.898Z, 2026-10-28T06-44-01-898Z (session file names), 2026-10-28 (a bare date).
const DATETIME = /\d{4}-\d{2}-\d{2}(?:T(\d{2})[:-](\d{2})[:-](\d{2})(?:[.-](\d{1,6}))?Z?)?/g;
const ID_KEYS = new Set([
	"id",
	"parentId",
	"leafId",
	"entryId",
	"targetId",
	"fromId",
	"firstKeptEntryId",
	"sessionId",
	"rootSessionId",
	"parentSessionId",
	"instanceId",
	"messageId",
	"requestId",
	"responseId",
	"toolCallId",
	"runId",
	"cellId",
	"taskId",
	"ownerId",
]);
/**
 * Content-addressed blob ids, by field (`<parent key>.<key>`, each element of the array an id): a Cursor runRequest names
 * its prompt blobs by hash, and the prompt carries the sandbox path and the date. They share the one-to-one `id` map, so
 * the same blob named twice gets the same token.
 */
const BLOB_ID_FIELDS = new Set(["conversationState.rootPromptMessagesJson", "conversationState.turns"]);
/** Ids shorter than this are only tokenized under their key, never searched for inside other text. */
const EMBEDDED_ID_MIN = 6;
// A random hex id with no digit (about 1 in 2600 of 8-hex ids, senpi#7409) still looks generated at this length; shorter
// all-hex strings are real words (`facade`, `decade`) and stay prose.
const DIGITLESS_HEX_ID = /^[a-f]{8,}$/;
const RUNTIME_VERSION = "<runtime-version>";
const ENGINE_VERSION = "<engine-version>";
const TIME_KEY = /^(ts|at|since|time|timestamp|date)$|(Time|At|Timestamp|Since)(Ms)?$/;
// `wall_time_seconds` is the bash tool's structured result field (packages/coding-agent/src/core/tools/bash.ts), the
// command's wall time rounded to 0.1 s (P0-05e: E28 runs bash through the sandbox example).
const DURATION_KEY =
	/^(duration|elapsed|latency|generation|ttft|firstToken|waited|took|queued)(Ms|Us|Ns|Sec|Seconds|_ms)?$|(Duration|Elapsed|Latency|Generation|Ttft|FirstToken|Waited|Took|Queued)(Ms|Us|Ns|Sec|Seconds)?$|^wall_time_seconds$/;
/** Measured resource quantities (a kernel's live heap after a cell): the key is compared, the value is `<measured>`. */
const MEASUREMENT_KEY = /^(liveBytes|rssBytes|heapUsedBytes|heapTotalBytes|externalBytes)$/;
const MEASURED = "<measured>";
const DURATION = "<duration>";

// O6 already compares the hook lifecycle stream. Which five runs were slowest is a measurement;
// compare their count, but leave a malformed or unsorted list visible in the diff.
function normalizeNestedTiming(call) {
	if (!call || typeof call !== "object") return call;
	const result = { ...call };
	for (const key of ["preflightMs", "executeMs", "afterMs"])
		if (Number.isFinite(call[key]) && call[key] >= 0) result[key] = MEASURED;
	const top = call.slowestHandlers;
	if (Array.isArray(top) && top.length <= 5 && top.every((hook, i) =>
		hook && typeof hook.extensionPath === "string" && hook.extensionPath.length > 0 &&
		(hook.hookName === "PreToolUse" || hook.hookName === "PostToolUse") &&
		Number.isFinite(hook.durationMs) && hook.durationMs >= 0 && (i === 0 || hook.durationMs <= top[i - 1].durationMs)
	)) result.slowestHandlers = top.length;
	return result;
}
/** The detached-cell status text with its trailing elapsed label, in exactly the forms formatElapsedSeconds emits. */
const EVAL_STATUS_ELAPSED = /^(\u2197 .* )\((?:\d+s|\d+m|\d+h(?: \d+m)?|\d+d \d+h \d+m)\)$/u;
// Epoch numbers under a time key: seconds or milliseconds between 2001 and 2286.
const EPOCH_MS_MIN = 1e12;
const EPOCH_MS_MAX = 1e13;
const EPOCH_S_MIN = 1e9;
const EPOCH_S_MAX = 1e10;

/** Epoch ms of a DATETIME match, or undefined when the match is not a valid date. */
function datetimeEpoch(text) {
	const iso = text.replace(
		/T(\d{2})-(\d{2})-(\d{2})(?:-(\d{1,6}))?/,
		(_m, h, mi, s, f) => `T${h}:${mi}:${s}${f ? `.${f}` : ""}`,
	);
	const ms = Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : iso.endsWith("Z") ? iso : `${iso}Z`);
	return Number.isFinite(ms) ? ms : undefined;
}

function epochOfNumber(value) {
	if (!Number.isFinite(value)) return undefined;
	if (value >= EPOCH_MS_MIN && value < EPOCH_MS_MAX) return value;
	if (value >= EPOCH_S_MIN && value < EPOCH_S_MAX) return value * 1000;
	return undefined;
}

/**
 * A run-scoped directory root in every form a child can report it: the path as allocated and the path with its
 * symlinks resolved (a child reports its resolved cwd, and macOS temp dirs sit behind `/tmp` and `/var` symlinks to
 * `/private/...`). `keyed` also adds each form as a session-directory key (`/` replaced by `-`) under `keyed`'s token.
 * @param {string} dir an existing directory
 * @param {string} token
 * @param {{ keyed?: string }} [options]
 * @returns {Array<{ prefix: string, token: string }>}
 */
export function directoryRoots(dir, token, { keyed } = {}) {
	const forms = [...new Set([dir, realpathSync.native(dir)])];
	return forms.flatMap((form) => [
		{ prefix: form, token },
		...(keyed ? [{ prefix: form.replaceAll("/", "-"), token: keyed }] : []),
	]);
}

/**
 * @param {{ roots?: Array<{ prefix: string, token: string }>, hostFacts?: Array<{ value: string, token: string }> }} [options]
 * `roots` are run-scoped prefixes (an empty prefix is ignored); `hostFacts` are the machine facts the CLI renders.
 * Both are replaced longest first, everywhere they occur in a string.
 */
export function createNormalizer({ roots = [], hostFacts = [] } = {}) {
	const literals = [
		...roots.map((r) => ({ text: r.prefix, token: r.token })),
		...hostFacts.map((f) => ({ text: f.value, token: f.token })),
	]
		.filter((entry) => typeof entry.text === "string" && entry.text.length > 0)
		.sort((a, b) => b.text.length - a.text.length);

	const replaceLiterals = (text) => literals.reduce((out, { text: from, token }) => out.split(from).join(token), text);

	/** Normalize one observation; token maps and ranks are scoped to this call. */
	return function normalize(value) {
		const keyedIds = [];
		walkValue(
			value,
			() => "",
			(namespace, raw) => {
				if (namespace === "id") keyedIds.push(raw);
				return "";
			},
		);
		const appearances = new Map();
		const rank = (namespace) => {
			appearances.set(namespace, (appearances.get(namespace) ?? 0) + 1);
			return appearances.get(namespace);
		};
		const maps = { uuid: new Map(), id: new Map(), cacheKey: new Map() };
		const token = (namespace, raw) => {
			const map = maps[namespace];
			if (!map.has(raw)) map.set(raw, `<${namespace}:${map.size + 1}>`);
			return map.get(raw);
		};
		// An id seen under an id key is the same id wherever else it is embedded (`turnKey: "1:<entry id>"`): it gets the
		// same token there. Tokens are numbered by first keyed occurrence. Only generated-looking values (a digit, at least
		// EMBEDDED_ID_MIN characters, or a digit-less hex id of 8+) are searched for in text, so a word-like id never masks prose.
		for (const raw of keyedIds) token("id", raw);
		const embedded = [...maps.id.keys()]
			.filter((raw) => raw.length >= EMBEDDED_ID_MIN && (/\d/.test(raw) || DIGITLESS_HEX_ID.test(raw)))
			.sort((a, b) => b.length - a.length);
		const replaceIds = (text) =>
			embedded.reduce((out, raw) => (out.includes(raw) ? out.split(raw).join(maps.id.get(raw)) : out), text);
		return walkValue(value, (_epoch, namespace) => `<ts:${namespace}:${rank(namespace)}>`, token, replaceIds);
	};

	/**
	 * One traversal shared by the timestamp pass and the rewrite pass, so both see timestamps in the same order.
	 * `onTimestamp(epoch, namespace)` returns the replacement text; `onId(namespace, raw)` returns an id token. A timestamp's
	 * namespace is `<parent key>.<key>` (an array element takes the array's key; `text` for an object key).
	 */
	function walkValue(root, onTimestamp, onId, replaceIds = (text) => text) {
		const rewriteString = (text, key) =>
			replaceIds(replaceLiterals(text))
				.replace(DATETIME, (match) => {
					const epoch = datetimeEpoch(match);
					return epoch === undefined ? match : onTimestamp(epoch, key ?? "text");
				})
				.replace(UUID, (match) => onId("uuid", match.toLowerCase()));
		const walk = (node, key, parent) => {
			const namespace = parent === undefined ? (key ?? "text") : `${parent}.${key ?? "text"}`;
			if (typeof node === "string") {
				if (key !== undefined && ID_KEYS.has(key) && !PURE_UUID.test(node)) return onId("id", node);
				// senpi#7672: the runtime a tool result names and the provider's prompt cache key (a hash over the prompt, which
				// names that runtime) identify the run's Bun, not its behavior; the cache key keeps its equalities as a token.
				if (key === "version" && parent === "runtime") return RUNTIME_VERSION;
				// senpi#6626: a session header names the engine build that minted it; the field is compared, the build is not.
				if (key === "engineVersion") return ENGINE_VERSION;
				if (key === "prompt_cache_key") return onId("cacheKey", node);
				const text = key === "statusText" ? node.replace(EVAL_STATUS_ELAPSED, `$1(${DURATION})`) : node;
				return rewriteString(text, namespace);
			}
			if (typeof node === "number") {
				const epoch = key !== undefined && TIME_KEY.test(key) ? epochOfNumber(node) : undefined;
				return epoch === undefined ? node : onTimestamp(epoch, namespace);
			}
			if (Array.isArray(node)) {
				if (key === "calls" && parent === "nestedCalls")
					return node.map((call) => walk(normalizeNestedTiming(call), undefined, key));
				if (BLOB_ID_FIELDS.has(namespace))
					return node.map((item) =>
						typeof item === "string" ? onId("id", item) : walk(item, undefined, key ?? parent),
					);
				return node.map((item) => walk(item, undefined, key ?? parent));
			}
			if (node && typeof node === "object") {
				const out = {};
				for (const [childKey, child] of Object.entries(node)) {
					const outKey = rewriteString(childKey);
					out[outKey] = DURATION_KEY.test(childKey)
						? DURATION
						: MEASUREMENT_KEY.test(childKey)
							? MEASURED
							: walk(child, childKey, key ?? parent);
				}
				return out;
			}
			return node;
		};
		return walk(root, undefined, undefined);
	}
}

/**
 * Structural diff of two normalized values: a list of `{ path, golden, actual }` rows, empty when equal.
 * Array order and object key sets are part of the comparison; key order inside an object is not.
 */
export function diffNormalized(golden, actual, path = "$", rows = []) {
	if (Object.is(golden, actual)) return rows;
	const bothArrays = Array.isArray(golden) && Array.isArray(actual);
	const bothObjects =
		golden &&
		actual &&
		typeof golden === "object" &&
		typeof actual === "object" &&
		!Array.isArray(golden) &&
		!Array.isArray(actual);
	if (bothArrays) {
		const length = Math.max(golden.length, actual.length);
		for (let index = 0; index < length; index++) {
			if (index >= golden.length) rows.push({ path: `${path}[${index}]`, golden: undefined, actual: actual[index] });
			else if (index >= actual.length)
				rows.push({ path: `${path}[${index}]`, golden: golden[index], actual: undefined });
			else diffNormalized(golden[index], actual[index], `${path}[${index}]`, rows);
		}
		return rows;
	}
	if (bothObjects) {
		for (const key of new Set([...Object.keys(golden), ...Object.keys(actual)])) {
			diffNormalized(golden[key], actual[key], `${path}.${key}`, rows);
		}
		return rows;
	}
	rows.push({ path, golden, actual });
	return rows;
}
