// Worker fixture for 4696-worker-credit-host-stall.test.ts: asks the host for output credit and reports how the
// wait ended. The test's host never answers, so only a terminate ends this thread.
import { parentPort } from "node:worker_threads";
import { createWorkerCredit } from "../../../src/modes/rpc/session-worker-credit.ts";

const port = parentPort;
if (port === null) throw new Error("not a worker");
const credit = createWorkerCredit(
	(message) => port.postMessage(message),
	(error) => {
		port.postMessage({ type: "failed", error });
		throw new Error(error);
	},
);
credit.exchange((signal) => ({ type: "output", signal }) as never);
port.postMessage({ type: "settled" });
