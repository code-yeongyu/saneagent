import { type BuiltinProvider, getBuiltinModels } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";

/**
 * A generated-catalog model for a test that needs a real catalog entry but not a particular id.
 *
 * The daily catalog refresh drops ids their providers retire, so a test that names one by a literal
 * id stops typechecking and finds nothing at runtime the day it goes (senpi#2584). This picks the
 * first model of `provider` on `api` that satisfies `where`, in id order, so the pick is stable for
 * one catalog and follows the catalog when it changes. `need` describes `where` for the failure
 * message when no current model qualifies.
 */
export function catalogModel<TApi extends Api>(
	provider: BuiltinProvider,
	api: TApi,
	where: (model: Model<TApi>) => boolean = () => true,
	need = "any model",
): Model<TApi> {
	const candidates = (getBuiltinModels(provider) as Model<Api>[])
		.filter((model): model is Model<TApi> => model.api === api)
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const model = candidates.find(where);
	if (model === undefined) throw new Error(`The generated ${provider} catalog has no ${api} model matching: ${need}`);
	return model;
}
