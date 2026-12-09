import assert from "node:assert/strict";
import test from "node:test";
import { createNormalizer, diffNormalized } from "./equivalence-normalize.mjs";

const U1 = "01a18140-5eea-72cf-aab6-4bbe9aa427cc";
const U2 = "9d3636a4-3e1f-4346-9fa5-23e139d0478b";

test("uuids map one-to-one by first occurrence, inside any string", () => {
	const normalize = createNormalizer();
	const out = normalize({ a: U2, b: `session ${U1} after ${U2}`, c: [U1.toUpperCase()] });
	assert.deepEqual(out, { a: "<uuid:1>", b: "session <uuid:2> after <uuid:1>", c: ["<uuid:2>"] });
});

test("values under id keys map per namespace; distinct ids stay distinct and equal ids stay equal", () => {
	const normalize = createNormalizer();
	const out = normalize([
		{ id: "e46cfa05", parentId: null },
		{ id: "7db5c4e5", parentId: "e46cfa05", sessionId: U1 },
		{ toolCallId: "call_1", content: [{ type: "toolCall", id: "call_1" }] },
	]);
	assert.deepEqual(out, [
		{ id: "<id:1>", parentId: null },
		{ id: "<id:2>", parentId: "<id:1>", sessionId: "<uuid:1>" },
		{ toolCallId: "<id:3>", content: [{ type: "toolCall", id: "<id:3>" }] },
	]);
});

test("an id seen under an id key gets the same token where it is embedded in other text; word-like ids are not searched", () => {
	const normalize = createNormalizer();
	const out = normalize([{ id: "d1303e80" }, { turnKey: "1:d1303e80" }, { id: "reader" }, { text: "the reader" }]);
	assert.deepEqual(out, [{ id: "<id:1>" }, { turnKey: "1:<id:1>" }, { id: "<id:2>" }, { text: "the reader" }]);
});

// senpi#7409: entry ids are random hex, so about 1 in 2600 has no digit and stayed raw inside turnKey.
test("a digit-less hex id seen under an id key is masked where it is embedded; short hex words stay prose", () => {
	const normalize = createNormalizer();
	const out = normalize([{ id: "dbddbabc" }, { turnKey: "1:dbddbabc" }, { id: "facade" }, { text: "a facade" }]);
	assert.deepEqual(out, [{ id: "<id:1>" }, { turnKey: "1:<id:1>" }, { id: "<id:2>" }, { text: "a facade" }]);
});

// omo#12204: entry ids are random hex, so about 1 in 2600 has no digit; it must get its token where it is embedded too.
test("a digit-less 8-hex id under an id key gets the same token where it is embedded as an id with a digit", () => {
	const normalize = createNormalizer();
	const out = normalize([
		{ id: "d1303e80" },
		{ turnKey: "1:d1303e80" },
		{ id: "afcecdff" },
		{ turnKey: "1:afcecdff" },
		{ parentId: "deadbeef" },
		{ ref: "entry/deadbeef" },
		{ toolCallId: "cafebabe" },
		{ text: "result of cafebabe" },
	]);
	assert.deepEqual(out, [
		{ id: "<id:1>" },
		{ turnKey: "1:<id:1>" },
		{ id: "<id:2>" },
		{ turnKey: "1:<id:2>" },
		{ parentId: "<id:3>" },
		{ ref: "entry/<id:3>" },
		{ toolCallId: "<id:4>" },
		{ text: "result of <id:4>" },
	]);
});

test("hex-letter words stay prose: short keyed words and unkeyed 8-hex words are never rewritten in text", () => {
	const normalize = createNormalizer();
	const out = normalize([
		{ id: "facade" },
		{ id: "deface" },
		{ text: "they deface the facade" },
		{ text: "a baddecaf note" },
	]);
	assert.deepEqual(out, [
		{ id: "<id:1>" },
		{ id: "<id:2>" },
		{ text: "they deface the facade" },
		{ text: "a baddecaf note" },
	]);
});

test("a value under an id key that is not a bare uuid is one id, owner ids with a pid prefix included", () => {
	const normalize = createNormalizer();
	const out = normalize([{ ownerId: `47635:${U1}` }, { ownerId: `55542:${U1}` }, { sessionId: U1 }]);
	assert.deepEqual(out, [{ ownerId: "<id:1>" }, { ownerId: "<id:2>" }, { sessionId: "<uuid:1>" }]);
});

test("merged ids are visible: two different raw ids never share a token", () => {
	const normalize = createNormalizer();
	const distinct = normalize([{ id: "aaaa1111" }, { id: "bbbb2222" }]);
	const merged = normalize([{ id: "aaaa1111" }, { id: "aaaa1111" }]);
	assert.notDeepEqual(distinct, merged);
});

test("timestamps become their rank of appearance per namespace across ISO, file-name and date forms and epoch numbers", () => {
	const normalize = createNormalizer();
	const out = normalize({
		timestamp: "2026-10-28T06:44:04.205Z",
		since: "2026-10-28T06:44:01.898Z",
		file: "2026-10-28T06-44-01-898Z_x.jsonl",
		date: "<current_date>2026-10-28</current_date>",
		message: { timestamp: 1793169845436 },
		entries: [{ timestamp: "2026-10-28T06:44:09.000Z" }, { timestamp: "2026-10-28T06:44:08.000Z" }],
		count: 1793169845436,
	});
	assert.deepEqual(out, {
		timestamp: "<ts:timestamp:1>",
		since: "<ts:since:1>",
		file: "<ts:file:1>_x.jsonl",
		date: "<current_date><ts:date:1></current_date>",
		message: { timestamp: "<ts:message.timestamp:1>" },
		entries: [{ timestamp: "<ts:entries.timestamp:1>" }, { timestamp: "<ts:entries.timestamp:2>" }],
		count: 1793169845436,
	});
});

test("wall-clock values never cause a difference: ties, gaps and clock races normalize alike", () => {
	const normalize = createNormalizer();
	const tie = normalize([{ at: 1793169845436 }, { at: 1793169845436 }, { startedAtMs: 1793169845437 }]);
	const gap = normalize([{ at: 1793169845436 }, { at: 1793169845437 }, { startedAtMs: 1793169845436 }]);
	assert.deepEqual(tie, gap);
	assert.deepEqual(gap, [{ at: "<ts:at:1>" }, { at: "<ts:at:2>" }, { startedAtMs: "<ts:startedAtMs:1>" }]);
	assert.deepEqual(normalize([{ at: 1 }]), [{ at: 1 }]);
});

test("durations and resource measurements are dropped and nothing else is", () => {
	const normalize = createNormalizer();
	const out = normalize({
		durationMs: 12,
		elapsed: 3,
		toolDurationMs: 9,
		generationMs: 25,
		queued_ms: 4,
		memory: { liveBytes: 7 },
		timeoutMs: 5000,
		text: "took 12ms",
	});
	assert.deepEqual(out, { memory: {}, timeoutMs: 5000, text: "took 12ms" });
});

test("roots and host facts are replaced longest first; other text is never masked", () => {
	const normalize = createNormalizer({
		roots: [
			{ prefix: "/tmp/run/box-ab12", token: "<sandbox>" },
			{ prefix: "/tmp/run", token: "<scratch>" },
			{ prefix: "http://127.0.0.1:50123", token: "<model-server>" },
			{ prefix: "", token: "<ignored>" },
		],
		hostFacts: [{ value: "Darwin 25.6.0", token: "<host:kernel>" }],
	});
	const out = normalize({
		cwd: "/tmp/run/box-ab12/work",
		other: "/tmp/run/elsewhere",
		url: "http://127.0.0.1:50123/v1/chat/completions",
		os: "- OS: darwin (kernel Darwin 25.6.0)",
		hex: "deadbeef cafe0001",
	});
	assert.deepEqual(out, {
		cwd: "<sandbox>/work",
		other: "<scratch>/elsewhere",
		url: "<model-server>/v1/chat/completions",
		os: "- OS: darwin (kernel <host:kernel>)",
		hex: "deadbeef cafe0001",
	});
});

test("token maps and ranks are scoped to one normalize() call", () => {
	const normalize = createNormalizer();
	assert.deepEqual(normalize({ id: "x1" }), { id: "<id:1>" });
	assert.deepEqual(normalize({ id: "y2" }), { id: "<id:1>" });
});

test("diffNormalized reports array order, missing keys and value changes by path", () => {
	assert.deepEqual(diffNormalized({ a: [1, 2], b: { c: 1 } }, { a: [1, 2], b: { c: 1 } }), []);
	assert.deepEqual(diffNormalized({ a: [1, 2] }, { a: [2, 1] }), [
		{ path: "$.a[0]", golden: 1, actual: 2 },
		{ path: "$.a[1]", golden: 2, actual: 1 },
	]);
	assert.deepEqual(diffNormalized({ a: 1 }, { a: 1, b: 2 }), [{ path: "$.b", golden: undefined, actual: 2 }]);
	assert.deepEqual(diffNormalized({ a: [1] }, { a: [] }), [{ path: "$.a[0]", golden: 1, actual: undefined }]);
});
