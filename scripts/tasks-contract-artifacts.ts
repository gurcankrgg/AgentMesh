/**
 * Reproducible artifacts for the versioned task API contract.
 *
 * `renderOpenApiJson` and `renderContractTypes` are pure functions of the Zod
 * schemas in `lib/api/tasks-contract.ts`. The export script writes them; the
 * drift check compares them with the committed files byte for byte.
 */
import openapiTS, { astToString } from "openapi-typescript";
import {
  buildTasksOpenApiDocument,
  TASKS_CONTRACT_EXAMPLES,
  validateContractExamples,
  type ContractExample,
} from "@/lib/api/tasks-contract";

export const OPENAPI_CONTRACT_PATH = "openapi/tasks-api.v1.json";
export const CONTRACT_TYPES_PATH = "lib/api/tasks-api.d.ts";

export function renderOpenApiJson(): string {
  return `${JSON.stringify(buildTasksOpenApiDocument(), null, 2)}\n`;
}

export async function renderContractTypes(): Promise<string> {
  const ast = await openapiTS(
    buildTasksOpenApiDocument() as unknown as Parameters<typeof openapiTS>[0]
  );
  return `${astToString(ast).trimEnd()}\n`;
}

export type ContractArtifacts = {
  openApi: string;
  types: string;
};

export type CommittedContractArtifacts = {
  openApi: string | null;
  types: string | null;
};

/**
 * Compare committed artifacts with freshly generated ones and validate the
 * request/response examples. Returns human-readable errors; empty means clean.
 */
export function checkTasksContractArtifacts(
  committed: CommittedContractArtifacts,
  generated: ContractArtifacts,
  examples: readonly ContractExample[] = TASKS_CONTRACT_EXAMPLES
): string[] {
  const errors: string[] = [];

  const exampleResult = validateContractExamples(examples);
  if (!exampleResult.ok) {
    errors.push(...exampleResult.errors.map((error) => `example: ${error}`));
  }

  if (committed.openApi === null) {
    errors.push(`missing ${OPENAPI_CONTRACT_PATH}; run pnpm contract:export`);
  } else if (committed.openApi !== generated.openApi) {
    errors.push(
      `${OPENAPI_CONTRACT_PATH} is out of date with the Zod schemas; run pnpm contract:export`
    );
  }

  if (committed.types === null) {
    errors.push(`missing ${CONTRACT_TYPES_PATH}; run pnpm contract:export`);
  } else if (committed.types !== generated.types) {
    errors.push(
      `${CONTRACT_TYPES_PATH} is out of date with ${OPENAPI_CONTRACT_PATH}; run pnpm contract:export`
    );
  }

  return errors;
}
