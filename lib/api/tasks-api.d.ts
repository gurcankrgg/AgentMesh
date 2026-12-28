export interface paths {
    "/api/tasks": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** List tasks with filters and cursor pagination */
        get: operations["listTasks"];
        put?: never;
        /** Create a task */
        post: operations["createTask"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/tasks/{id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /** Get a task with its coordination events and execution result */
        get: operations["getTaskDetail"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/tasks/{id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Cancel a task before signing starts */
        post: operations["cancelTask"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/api/stream/{taskId}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Server-Sent Events stream of task coordination events
         * @description Streams text/event-stream. Each event frame carries `id: <event.id>`, `data: <CoordinationEvent JSON>`, then a blank line. Lines starting with `:` are comments (heartbeats) and MUST be ignored. Reconnect with `Last-Event-ID` to resume strictly after the last decoded event id; an unknown id triggers a full replay that clients reconcile by event id.
         */
        get: operations["streamTaskEvents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        Task: {
            id: string;
            title: string;
            prompt: string;
            /** @enum {string} */
            category: "research" | "risk-analysis" | "wallet-monitoring" | "execution-request";
            /** @enum {string} */
            status: "submitted" | "discovering" | "coordinating" | "execution-pending" | "execution-complete" | "completed" | "failed" | "cancelled";
            createdAt: string;
            updatedAt: string;
            revision?: number;
            /** @default [] */
            participants: string[];
            riskScore?: number;
            /** @enum {string} */
            riskDecision?: "approved" | "rejected";
            executionTxHash?: string;
            executionLedger?: number;
            auditKey?: string;
            finalSummary?: string;
            /** @enum {string} */
            outcome?: "settled" | "read-only" | "rejected" | "failed";
            stages?: ("research" | "risk" | "settlement")[];
            usage?: {
                taskId: string;
                requests: number;
                attempts: number;
                failedRequests: number;
                unknownUsageRequests: number;
                inputTokens: number | null;
                outputTokens: number | null;
                totalTokens: number | null;
                limits: {
                    maxRequests: number;
                    maxTokens: number;
                };
                exhausted: boolean;
                exhaustionReason: ("requests" | "tokens") | null;
            };
            failureReason?: string;
            /** @enum {string} */
            runState?: "queued" | "running" | "completed";
            archivedAt?: string;
        };
        TaskCreateInput: {
            title: string;
            prompt: string;
            /** @enum {string} */
            category: "research" | "risk-analysis" | "wallet-monitoring" | "execution-request";
        };
        /** @enum {string} */
        TaskStatus: "submitted" | "discovering" | "coordinating" | "execution-pending" | "execution-complete" | "completed" | "failed" | "cancelled";
        /** @enum {string} */
        TaskCategory: "research" | "risk-analysis" | "wallet-monitoring" | "execution-request";
        CoordinationEvent: {
            id: string;
            taskId: string;
            /** @enum {string} */
            type: "task.submitted" | "discovery.completed" | "policy.applied" | "axl.send" | "axl.recv" | "skill.invoked" | "skill.responded" | "stellar.authorized" | "execution.requested" | "execution.confirmed" | "execution.failed" | "audit.recorded" | "usage.recorded" | "usage.exhausted" | "task.completed" | "task.cancelled";
            fromAgent?: string;
            toAgent?: string;
            fromPeerId?: string;
            toPeerId?: string;
            skill?: string;
            payloadPreview?: string;
            data?: {
                [key: string]: unknown;
            };
            timestamp: string;
            /**
             * @default gensyn
             * @enum {string}
             */
            layer: "stellar" | "gensyn" | "system";
            trace?: {
                traceId: string;
                taskId: string;
                /** @enum {string} */
                stage: "discovery" | "research" | "risk" | "execution" | "settlement";
                attempt: number;
                startedAt: string;
                parentTraceId?: string;
                /** @enum {string} */
                outcome: "started" | "succeeded" | "failed" | "rejected" | "incomplete";
                endedAt?: string;
                elapsedMs?: number;
                agent?: string;
                /** @enum {string} */
                transport?: "direct" | "axl";
                detail?: string;
            };
        };
        TaskListResponse: {
            tasks: {
                id: string;
                title: string;
                prompt: string;
                /** @enum {string} */
                category: "research" | "risk-analysis" | "wallet-monitoring" | "execution-request";
                /** @enum {string} */
                status: "submitted" | "discovering" | "coordinating" | "execution-pending" | "execution-complete" | "completed" | "failed" | "cancelled";
                createdAt: string;
                updatedAt: string;
                revision?: number;
                /** @default [] */
                participants: string[];
                riskScore?: number;
                /** @enum {string} */
                riskDecision?: "approved" | "rejected";
                executionTxHash?: string;
                executionLedger?: number;
                auditKey?: string;
                finalSummary?: string;
                /** @enum {string} */
                outcome?: "settled" | "read-only" | "rejected" | "failed";
                stages?: ("research" | "risk" | "settlement")[];
                usage?: {
                    taskId: string;
                    requests: number;
                    attempts: number;
                    failedRequests: number;
                    unknownUsageRequests: number;
                    inputTokens: number | null;
                    outputTokens: number | null;
                    totalTokens: number | null;
                    limits: {
                        maxRequests: number;
                        maxTokens: number;
                    };
                    exhausted: boolean;
                    exhaustionReason: ("requests" | "tokens") | null;
                };
                failureReason?: string;
                /** @enum {string} */
                runState?: "queued" | "running" | "completed";
                archivedAt?: string;
            }[];
            page: {
                limit: number;
                hasMore: boolean;
                nextCursor: string | null;
                total: number;
            };
        };
        TaskDetailResponse: {
            task: {
                id: string;
                title: string;
                prompt: string;
                /** @enum {string} */
                category: "research" | "risk-analysis" | "wallet-monitoring" | "execution-request";
                /** @enum {string} */
                status: "submitted" | "discovering" | "coordinating" | "execution-pending" | "execution-complete" | "completed" | "failed" | "cancelled";
                createdAt: string;
                updatedAt: string;
                revision?: number;
                /** @default [] */
                participants: string[];
                riskScore?: number;
                /** @enum {string} */
                riskDecision?: "approved" | "rejected";
                executionTxHash?: string;
                executionLedger?: number;
                auditKey?: string;
                finalSummary?: string;
                /** @enum {string} */
                outcome?: "settled" | "read-only" | "rejected" | "failed";
                stages?: ("research" | "risk" | "settlement")[];
                usage?: {
                    taskId: string;
                    requests: number;
                    attempts: number;
                    failedRequests: number;
                    unknownUsageRequests: number;
                    inputTokens: number | null;
                    outputTokens: number | null;
                    totalTokens: number | null;
                    limits: {
                        maxRequests: number;
                        maxTokens: number;
                    };
                    exhausted: boolean;
                    exhaustionReason: ("requests" | "tokens") | null;
                };
                failureReason?: string;
                /** @enum {string} */
                runState?: "queued" | "running" | "completed";
                archivedAt?: string;
            };
            events: {
                id: string;
                taskId: string;
                /** @enum {string} */
                type: "task.submitted" | "discovery.completed" | "policy.applied" | "axl.send" | "axl.recv" | "skill.invoked" | "skill.responded" | "stellar.authorized" | "execution.requested" | "execution.confirmed" | "execution.failed" | "audit.recorded" | "usage.recorded" | "usage.exhausted" | "task.completed" | "task.cancelled";
                fromAgent?: string;
                toAgent?: string;
                fromPeerId?: string;
                toPeerId?: string;
                skill?: string;
                payloadPreview?: string;
                data?: {
                    [key: string]: unknown;
                };
                timestamp: string;
                /**
                 * @default gensyn
                 * @enum {string}
                 */
                layer: "stellar" | "gensyn" | "system";
                trace?: {
                    traceId: string;
                    taskId: string;
                    /** @enum {string} */
                    stage: "discovery" | "research" | "risk" | "execution" | "settlement";
                    attempt: number;
                    startedAt: string;
                    parentTraceId?: string;
                    /** @enum {string} */
                    outcome: "started" | "succeeded" | "failed" | "rejected" | "incomplete";
                    endedAt?: string;
                    elapsedMs?: number;
                    agent?: string;
                    /** @enum {string} */
                    transport?: "direct" | "axl";
                    detail?: string;
                };
            }[];
            execution: {
                taskId: string;
                operationId: string;
                /** @enum {string} */
                status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
                txHash?: string;
                ledger?: number;
                feeCharged?: string;
                auditKey?: string;
                sourceAccount?: string;
                destinationAccount?: string;
                amountXlm?: string;
                participants?: string[];
                /**
                 * @default stellar-testnet
                 * @constant
                 */
                chain: "stellar-testnet";
                startedAt: string;
                completedAt?: string;
                /** @default [] */
                logs: string[];
                errorMessage?: string;
                blockedReason?: string;
                auditArtifact?: {
                    /** @constant */
                    version: 1;
                    /** @constant */
                    algorithm: "sha256";
                    /** @constant */
                    encoding: "base64";
                    payload: string;
                    digest: string;
                };
            } | null;
        };
        CreateTaskResponse: {
            task: {
                id: string;
                title: string;
                prompt: string;
                /** @enum {string} */
                category: "research" | "risk-analysis" | "wallet-monitoring" | "execution-request";
                /** @enum {string} */
                status: "submitted" | "discovering" | "coordinating" | "execution-pending" | "execution-complete" | "completed" | "failed" | "cancelled";
                createdAt: string;
                updatedAt: string;
                revision?: number;
                /** @default [] */
                participants: string[];
                riskScore?: number;
                /** @enum {string} */
                riskDecision?: "approved" | "rejected";
                executionTxHash?: string;
                executionLedger?: number;
                auditKey?: string;
                finalSummary?: string;
                /** @enum {string} */
                outcome?: "settled" | "read-only" | "rejected" | "failed";
                stages?: ("research" | "risk" | "settlement")[];
                usage?: {
                    taskId: string;
                    requests: number;
                    attempts: number;
                    failedRequests: number;
                    unknownUsageRequests: number;
                    inputTokens: number | null;
                    outputTokens: number | null;
                    totalTokens: number | null;
                    limits: {
                        maxRequests: number;
                        maxTokens: number;
                    };
                    exhausted: boolean;
                    exhaustionReason: ("requests" | "tokens") | null;
                };
                failureReason?: string;
                /** @enum {string} */
                runState?: "queued" | "running" | "completed";
                archivedAt?: string;
            };
            cancelToken?: string;
        };
        CancelTaskResponse: {
            task: {
                id: string;
                title: string;
                prompt: string;
                /** @enum {string} */
                category: "research" | "risk-analysis" | "wallet-monitoring" | "execution-request";
                /** @enum {string} */
                status: "submitted" | "discovering" | "coordinating" | "execution-pending" | "execution-complete" | "completed" | "failed" | "cancelled";
                createdAt: string;
                updatedAt: string;
                revision?: number;
                /** @default [] */
                participants: string[];
                riskScore?: number;
                /** @enum {string} */
                riskDecision?: "approved" | "rejected";
                executionTxHash?: string;
                executionLedger?: number;
                auditKey?: string;
                finalSummary?: string;
                /** @enum {string} */
                outcome?: "settled" | "read-only" | "rejected" | "failed";
                stages?: ("research" | "risk" | "settlement")[];
                usage?: {
                    taskId: string;
                    requests: number;
                    attempts: number;
                    failedRequests: number;
                    unknownUsageRequests: number;
                    inputTokens: number | null;
                    outputTokens: number | null;
                    totalTokens: number | null;
                    limits: {
                        maxRequests: number;
                        maxTokens: number;
                    };
                    exhausted: boolean;
                    exhaustionReason: ("requests" | "tokens") | null;
                };
                failureReason?: string;
                /** @enum {string} */
                runState?: "queued" | "running" | "completed";
                archivedAt?: string;
            };
        };
        ApiError: {
            error: string;
            code?: string;
            issues?: unknown[];
        };
    };
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    listTasks: {
        parameters: {
            query?: {
                limit?: number;
                cursor?: string;
                status?: components["schemas"]["TaskStatus"];
                category?: components["schemas"]["TaskCategory"];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description A page of tasks */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example {
                     *       "tasks": [
                     *         {
                     *           "id": "task_123",
                     *           "title": "Evaluate Stellar Testnet payment",
                     *           "prompt": "Check the recipient and amount before settlement.",
                     *           "category": "risk-analysis",
                     *           "status": "submitted",
                     *           "createdAt": "2026-01-01T00:00:00.000Z",
                     *           "updatedAt": "2026-01-01T00:00:01.000Z",
                     *           "revision": 1,
                     *           "participants": []
                     *         }
                     *       ],
                     *       "page": {
                     *         "limit": 20,
                     *         "hasMore": false,
                     *         "nextCursor": null,
                     *         "total": 1
                     *       }
                     *     }
                     */
                    "application/json": components["schemas"]["TaskListResponse"];
                };
            };
            /** @description Invalid query parameters or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend unavailable or waking up */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend timed out */
            504: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
        };
    };
    createTask: {
        parameters: {
            query?: never;
            header?: {
                /** @description Visible ASCII 1-255 chars without spaces. Reusing it for the same body returns 200 with the original task. */
                "Idempotency-Key"?: string;
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["TaskCreateInput"];
            };
        };
        responses: {
            /** @description Idempotent replay of an existing task */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example {
                     *       "task": {
                     *         "id": "task_123",
                     *         "title": "Evaluate Stellar Testnet payment",
                     *         "prompt": "Check the recipient and amount before settlement.",
                     *         "category": "risk-analysis",
                     *         "status": "submitted",
                     *         "createdAt": "2026-01-01T00:00:00.000Z",
                     *         "updatedAt": "2026-01-01T00:00:01.000Z",
                     *         "revision": 1,
                     *         "participants": []
                     *       },
                     *       "cancelToken": "cancel-token-example"
                     *     }
                     */
                    "application/json": components["schemas"]["CreateTaskResponse"];
                };
            };
            /** @description Task created */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example {
                     *       "task": {
                     *         "id": "task_123",
                     *         "title": "Evaluate Stellar Testnet payment",
                     *         "prompt": "Check the recipient and amount before settlement.",
                     *         "category": "risk-analysis",
                     *         "status": "submitted",
                     *         "createdAt": "2026-01-01T00:00:00.000Z",
                     *         "updatedAt": "2026-01-01T00:00:01.000Z",
                     *         "revision": 1,
                     *         "participants": []
                     *       },
                     *       "cancelToken": "cancel-token-example"
                     *     }
                     */
                    "application/json": components["schemas"]["CreateTaskResponse"];
                };
            };
            /** @description Invalid JSON body, invalid input, or invalid Idempotency-Key */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Idempotency-Key already used for a different task */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example {
                     *       "error": "This Idempotency-Key was already used for a different task. Use a new key.",
                     *       "code": "idempotency_conflict"
                     *     }
                     */
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Queue is full */
            429: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example {
                     *       "error": "queue_full"
                     *     }
                     */
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend unavailable or shutting down */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend timed out */
            504: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
        };
    };
    getTaskDetail: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Task detail snapshot */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example {
                     *       "task": {
                     *         "id": "task_123",
                     *         "title": "Evaluate Stellar Testnet payment",
                     *         "prompt": "Check the recipient and amount before settlement.",
                     *         "category": "risk-analysis",
                     *         "status": "submitted",
                     *         "createdAt": "2026-01-01T00:00:00.000Z",
                     *         "updatedAt": "2026-01-01T00:00:01.000Z",
                     *         "revision": 1,
                     *         "participants": []
                     *       },
                     *       "events": [
                     *         {
                     *           "id": "task_123-init",
                     *           "taskId": "task_123",
                     *           "type": "task.submitted",
                     *           "timestamp": "2026-01-01T00:00:00.000Z",
                     *           "layer": "system",
                     *           "payloadPreview": "New risk-analysis task accepted"
                     *         }
                     *       ],
                     *       "execution": null
                     *     }
                     */
                    "application/json": components["schemas"]["TaskDetailResponse"];
                };
            };
            /** @description Task not found */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend unavailable or waking up */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend timed out */
            504: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
        };
    };
    cancelTask: {
        parameters: {
            query?: never;
            header: {
                /** @description Token returned when the task was created. */
                "X-Cancel-Token": string;
            };
            path: {
                id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Task cancelled */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example {
                     *       "task": {
                     *         "id": "task_123",
                     *         "title": "Evaluate Stellar Testnet payment",
                     *         "prompt": "Check the recipient and amount before settlement.",
                     *         "category": "risk-analysis",
                     *         "status": "cancelled",
                     *         "createdAt": "2026-01-01T00:00:00.000Z",
                     *         "updatedAt": "2026-01-01T00:00:01.000Z",
                     *         "revision": 1,
                     *         "participants": []
                     *       }
                     *     }
                     */
                    "application/json": components["schemas"]["CancelTaskResponse"];
                };
            };
            /** @description Caller does not own the cancel token */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Task not found */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Task already ended or settlement has started */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend unavailable or waking up */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend timed out */
            504: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
        };
    };
    streamTaskEvents: {
        parameters: {
            query?: never;
            header?: {
                /** @description Resume strictly after this event id. Unknown ids trigger a full replay. */
                "Last-Event-ID"?: string;
            };
            path: {
                taskId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Event stream of CoordinationEvent frames. The schema is a string; decode each data line with parseTaskStreamFrame from lib/api/tasks-client.ts. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    /**
                     * @example id: task_123-init
                     *     data: {"id":"task_123-init","taskId":"task_123","type":"task.submitted","timestamp":"2026-01-01T00:00:00.000Z","layer":"system","payloadPreview":"New risk-analysis task accepted"}
                     */
                    "text/event-stream": string;
                };
            };
            /** @description Task not found */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend returned an invalid or empty event stream */
            502: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
            /** @description Backend unavailable or shutting down */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ApiError"];
                };
            };
        };
    };
}
