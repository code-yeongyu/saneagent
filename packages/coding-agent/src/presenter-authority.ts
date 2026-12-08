/**
 * @public package entry `@code-yeongyu/senpi/presenter-authority` (D11, senpi#4249). An embedding distribution calls
 * `registerPresenterAccountAuthority` before it loads the CLI. Only registration is public: `main()` takes the
 * authority through the internal slot module, so nothing that imports this entry can read it back (senpi#5901).
 */
export {
	type PresenterAuthorityRegistrationRefusal,
	registerPresenterAccountAuthority,
} from "./presenter-authority-slot.ts";
