import { liveSessionHolders } from "../../../src/core/session-holders.ts";

// Takes the session over from another process: reports INSPECTED once it judges the holder's generation, waits for a
// "go" line, then reports the holders it left as JSON.
const [file, id] = process.argv.slice(2);
const go = new Promise((resolve) => process.stdin.once("data", resolve));
const holders = await liveSessionHolders(file, id, {
	readProcessStartMs: async () => undefined,
	holderEnded: async () => {
		process.stdout.write("INSPECTED\n");
		await go;
		return true;
	},
});
process.stdout.write(`HOLDERS ${JSON.stringify(holders)}\n`);
process.exit(0);
