import type { EvalLanguage } from "../tool/types.ts";
import { jsMayWrite } from "./cell-may-write-js.ts";
import { pyMayWrite } from "./cell-may-write-py.ts";

export function cellMayWrite(language: EvalLanguage, code: string, isolated: boolean): boolean {
	const trimmed = code.trim();
	if (trimmed === "") return false;
	if (trimmed.startsWith("%")) return !/^%environment(?:\s|$)/u.test(trimmed);
	if (language === "js") return jsMayWrite(trimmed, isolated);
	if (language === "py") return pyMayWrite(trimmed, isolated);
	return true;
}
