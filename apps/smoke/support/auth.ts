/**
 * How globalSetup hands auth to the specs: through this process's environment
 * (inherited by Playwright's worker processes), never through a file. Tokens are
 * masked in the Actions log and never reach disk, the HTML report or JUnit.
 */
export const OIDC_ENV = 'SMOKE_OIDC_TOKEN';
export const SESSION_ENV = 'SMOKE_SESSION_TOKEN';
/** Set by globalSetup when authenticated specs must skip: the human-readable reason. */
export const SKIP_REASON_ENV = 'SMOKE_AUTH_SKIP_REASON';
