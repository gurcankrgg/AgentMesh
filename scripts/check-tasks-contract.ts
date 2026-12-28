#!/usr/bin/env tsx
/**
 * Drift check for the versioned task API contract.
 *
 * Fails when the committed OpenAPI document or generated frontend types differ
 * from what the Zod schemas produce, or when a success/error example no longer
 * matches its schema.
 */
import { existsSync, readFileSync } from "node:fs";
import {
  checkTasksContractArtifacts,
  CONTRACT_TYPES_PATH,
  OPENAPI_CONTRACT_PATH,
  renderContractTypes,
  renderOpenApiJson,
} from "./tasks-contract-artifacts";

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : null;
}

async function main(): Promise<number> {
  const generated = {
    openApi: renderOpenApiJson(),
    types: await renderContractTypes(),
  };
  const committed = {
    openApi: readIfExists(OPENAPI_CONTRACT_PATH),
    types: readIfExists(CONTRACT_TYPES_PATH),
  };

  const errors = checkTasksContractArtifacts(committed, generated);
  if (errors.length > 0) {
    for (const error of errors) console.error(`CONTRACT DRIFT: ${error}`);
    return 1;
  }
  console.log("Task API contract is up to date and examples are valid.");
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
