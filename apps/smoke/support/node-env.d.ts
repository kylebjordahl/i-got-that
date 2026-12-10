// The suite only needs `process.env` from Node (Playwright runs it under Node).
// Declared here so the project does not pull @types/node into the workspace,
// which would change how the API's vitest peers resolve.
declare const process: { env: Record<string, string | undefined> };
