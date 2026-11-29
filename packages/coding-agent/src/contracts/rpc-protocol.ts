/**
 * RPC protocol contracts (senpi#7691): the engine's method-class table that remote attach and relay parity enumerate,
 * the authenticated (challenge-response) socket dial, and how many client attachments a host session admits.
 */
export {
	describeRpcMethodClasses,
	RPC_METHOD_CLASS,
	type RpcMethodClass,
	type RpcMethodClassesDescription,
} from "../modes/rpc/method-classes.ts";
export { connectAuthenticatedRpcSocket, type RpcKeyOptions } from "../modes/rpc/rpc-auth-client.ts";
export { ClientOccupancy } from "../modes/rpc/host-client-occupancy.ts";
