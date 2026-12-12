import { holdSessionFile } from "../../../src/core/session-holders.ts";
import { republishLostHolderRecords } from "../../../src/core/session-holder-republish.ts";

// Holds the session, then on each "republish" line runs the put-back once and reports how many records it restored.
const [file, id, cwd] = process.argv.slice(2);
const hold = await holdSessionFile(file, id, { cwd, expectExisting: true });
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (line) => {
	if (line.trim() === "republish") {
		process.stdout.write(`RESTORED ${await republishLostHolderRecords()}\n`);
		return;
	}
	hold.release();
	process.exit(0);
});
process.stdout.write("HELD\n");
