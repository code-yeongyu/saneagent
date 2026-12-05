import type { TSchema } from "typebox";
import { Value } from "typebox/value";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaConst(schema: unknown, property: string): unknown {
	if (!isRecord(schema)) return undefined;
	const properties = schema.properties;
	if (!isRecord(properties)) return undefined;
	const field = properties[property];
	return isRecord(field) ? field.const : undefined;
}

function isTSchema(value: unknown): value is TSchema {
	return isRecord(value);
}

function variantList(unionSchema: unknown): readonly TSchema[] {
	if (!isRecord(unionSchema) || !Array.isArray(unionSchema.anyOf)) return [];
	const out: TSchema[] = [];
	for (const branch of unionSchema.anyOf) {
		if (isRecord(branch) && Array.isArray(branch.anyOf)) {
			out.push(...variantList(branch));
		} else if (isTSchema(branch)) {
			out.push(branch);
		}
	}
	return out;
}

function matchVariantSchema(
	unionSchema: TSchema,
	value: unknown,
): { readonly schema: TSchema; readonly typeName: string } | undefined {
	if (!isRecord(value)) return undefined;
	const typeName = value.type;
	if (typeof typeName !== "string" || typeName.length === 0) return undefined;
	const byType = variantList(unionSchema).filter((variant) => schemaConst(variant, "type") === typeName);
	if (byType.length === 1 && byType[0] !== undefined) return { schema: byType[0], typeName };
	if (byType.length > 1 && typeof value.ok === "boolean") {
		const byOk = byType.filter((variant) => schemaConst(variant, "ok") === value.ok);
		if (byOk.length === 1 && byOk[0] !== undefined) return { schema: byOk[0], typeName };
	}
	return undefined;
}

export function describeBridgeValidationError(unionSchema: TSchema, value: unknown): string {
	const matched = matchVariantSchema(unionSchema, value);
	const targetSchema = matched?.schema ?? unionSchema;
	const firstError = Value.Errors(targetSchema, value)[0];
	if (firstError === undefined) return "Invalid bridge message";
	const path =
		typeof firstError.instancePath === "string" && firstError.instancePath.length > 0
			? firstError.instancePath
			: undefined;
	const prefix = matched === undefined ? "Invalid bridge message" : `Invalid bridge message (${matched.typeName})`;
	return path === undefined ? `${prefix}: ${firstError.message}` : `${prefix}: ${path}: ${firstError.message}`;
}
