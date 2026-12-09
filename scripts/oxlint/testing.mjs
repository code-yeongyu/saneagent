#!/usr/bin/env node
import noFixedSleep from "./no-fixed-sleep.mjs";
import noFlakeMasking from "./no-flake-masking.mjs";
import noLiteralCatalogLookup from "./no-literal-catalog-lookup.mjs";
import noModuleMock from "./no-module-mock.mjs";

export default {
	meta: { name: "senpi-testing" },
	rules: {
		"no-fixed-sleep": noFixedSleep,
		"no-flake-masking": noFlakeMasking,
		"no-literal-catalog-lookup": noLiteralCatalogLookup,
		"no-module-mock": noModuleMock,
	},
};
