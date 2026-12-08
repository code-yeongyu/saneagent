import { type BuiltinProvider, getBuiltinModels } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";

/**
 * The first current built-in model of `provider` served on `api` that satisfies `matches`.
 *
 * The daily catalog refresh retires vendor ids, so a test that needs "a model of provider X with property Y"
 * picks it here instead of naming an id (senpi#2584); deprecated rows are skipped because they are on their
 * way out. Candidates are ordered by id in code-unit order, so the pick is stable for one catalog and never
 * depends on the locale. `need` names the requested properties in the failure message.
 */
export function catalogModel<TApi extends Api>(
	provider: BuiltinProvider,
	api: TApi,
	matches: (model: Model<TApi>) => boolean = () => true,
	need = "the requested properties",
): Model<TApi> {
	const model = getBuiltinModels(provider)
		.filter(
			(candidate: Model<Api>): candidate is Model<TApi> => candidate.api === api && candidate.deprecated !== true,
		)
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.find(matches);
	if (!model) throw new Error(`the ${provider} catalog has no current ${api} model with ${need}`);
	return model;
}
