/**
 * #2852: follow-ups to the #2842 rebuild paths, on the in-process host core.
 *
 * 1. Two overlapping reloads of one session are serialized: the second waits for the first, so every runner the
 *    session installed is retired by exactly one reload. Before, both reloads retired the runner they started from
 *    and the runner the earlier one installed was never shut down - a leak, and its session "Always" answers, which
 *    the permission extension persists only in its session_shutdown, were lost.
 * 2. A resent attach that names the prompt surface and browser engine the record already holds repairs a live
 *    session that drifted from them, like the permission preset (#2842).
 * 3. An open of the path a just-created replacement owns attaches to the live session before its file has entries.
 *
 * The races park the first reload inside its session_shutdown (`attach-permission-preset-harness.ts`): the order is
 * fixed by events, not by timing.
 */
import { afterEach, expect, it } from "vitest";
import { attachHost, disposeAttachHosts, sessionIdOf } from "./attach-permission-preset-harness.ts";

afterEach(disposeAttachHosts);

it("two overlapping reloads retire each runner exactly once, and an attach between them is kept (#2852)", async () => {
	const host = await attachHost();
	const sessionId = sessionIdOf(await host.open("first", "full-access"));
	expect(await host.runBash(sessionId)).toMatchObject({ asked: 0, ran: true });
	const opened = host.runnerGenerations();

	const hold = host.holdNextReload();
	const firstReload = host.send("first", { type: "reload", sessionId });
	let secondReload: ReturnType<typeof host.send> | undefined;
	try {
		await hold.reached;
		// Sent while the first reload is parked: it may not take the runner the first one is retiring.
		secondReload = host.send("first", { type: "reload", sessionId });
		expect((await host.open("second", "ask"))?.data).toMatchObject({ sessionId, attached: true });
	} finally {
		hold.release();
	}
	expect(await firstReload).toMatchObject({ success: true, data: { cancelled: false } });
	expect(await secondReload).toMatchObject({ success: true, data: { cancelled: false } });

	const current = opened.loaded - 1;
	expect(host.runnerGenerations()).toEqual({
		loaded: opened.loaded + 2,
		retiredByReload: [current, current + 1],
	});
	expect(await host.runBash(sessionId)).toMatchObject({ asked: 1, ran: false });
});

it("a resent attach repairs a live session whose prompt surface and browser engine drifted from the record (#2852)", async () => {
	const host = await attachHost();
	const open = (connection: string) =>
		host.send(connection, {
			type: "open_session",
			cwd: host.cwd,
			sessionPath: host.threadPath,
			retain_on_disconnect: true,
			permissionPreset: "full-access",
			promptSurface: "app",
			browserEngine: "builtin",
		});
	const sessionId = sessionIdOf(await open("first"));

	// The drift a lost attach would leave: the record says app/builtin, the live session runs terminal/none.
	const runtime = host.registry.peek(sessionId)?.runtime;
	runtime?.setPromptSurface("terminal");
	runtime?.setBrowserEngine("none");
	await host.runBash(sessionId);
	expect(host.lastTurnSettings()).toEqual({ promptSurface: "terminal", browserEngine: "none" });

	expect((await open("second"))?.data).toMatchObject({ sessionId, attached: true });
	await host.runBash(sessionId);
	expect(host.lastTurnSettings()).toEqual({ promptSurface: "app", browserEngine: "builtin" });
});

it("an open of a just-created replacement's path attaches to it before its file has entries (#2852)", async () => {
	const host = await attachHost();
	const sessionId = sessionIdOf(await host.open("first", "ask"));
	expect(await host.send("first", { type: "new_session", sessionId })).toMatchObject({ success: true });
	const state = await host.send("first", { type: "get_state", sessionId });
	const replacementPath = (state?.data as { sessionFile?: string } | undefined)?.sessionFile;
	expect(replacementPath).toEqual(expect.any(String));

	expect((await host.open("second", "ask", replacementPath))?.data).toMatchObject({ sessionId, attached: true });
});

it("a reload queued behind another does not rebuild a session disposed while it waited (#2852)", async () => {
	const host = await attachHost();
	const sessionId = sessionIdOf(await host.open("first", "full-access"));
	const session = host.registry.peek(sessionId)?.runtime?.session;
	if (session === undefined) throw new Error("no live session");
	const opened = host.runnerGenerations();

	const hold = host.holdNextReload();
	const reloads: Promise<unknown>[] = [session.reload()];
	try {
		await hold.reached;
		// Queued behind the parked reload, then the session is disposed (a runtime dispose or a session replacement
		// does not wait for settled session work): nothing would ever retire a runner the queued reload built.
		reloads.push(session.reload());
		session.dispose();
	} finally {
		hold.release();
	}
	await Promise.allSettled(reloads);

	// Only the in-flight reload loaded a runner; the queued one saw the disposed session and built none.
	expect(host.runnerGenerations().loaded).toBe(opened.loaded + 1);
});
