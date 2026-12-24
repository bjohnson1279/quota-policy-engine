#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  EvaluateQuotaUseCase,
  QuotaPolicyInputSchema,
  QuotaRequestSchema,
  RateLimitStateSnapshotSchema,
  ReplayQuotaDiffUseCase,
} from '../../application/index.js';

export interface McpToolDependencies {
  readonly evaluateQuotaUseCase?: EvaluateQuotaUseCase;
  readonly replayQuotaDiffUseCase?: ReplayQuotaDiffUseCase;
}

export function createMcpToolHandlers(deps: McpToolDependencies = {}) {
  const evaluateUseCase =
    deps.evaluateQuotaUseCase ?? new EvaluateQuotaUseCase();
  const replayDiffUseCase =
    deps.replayQuotaDiffUseCase ?? new ReplayQuotaDiffUseCase();

  return {
    list_quota_tiers: async () => {
      const data = evaluateUseCase.listTiers();
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(data, null, 2),
          },
        ],
      };
    },
    simulate_rate_limit_trace: async (args: {
      requests: z.infer<typeof QuotaRequestSchema>[];
      policy?: z.infer<typeof QuotaPolicyInputSchema>;
      initialState?: z.infer<typeof RateLimitStateSnapshotSchema>;
    }) => {
      const result = evaluateUseCase.executeBatch({
        requests: args.requests,
        policy: args.policy,
        initialState: args.initialState,
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
    diff_quota_policies: async (args: {
      requests: z.infer<typeof QuotaRequestSchema>[];
      baselinePolicy?: z.infer<typeof QuotaPolicyInputSchema>;
      candidatePolicy: z.infer<typeof QuotaPolicyInputSchema>;
      initialState?: z.infer<typeof RateLimitStateSnapshotSchema>;
    }) => {
      const result = replayDiffUseCase.execute({
        requests: args.requests,
        baselinePolicy: args.baselinePolicy,
        candidatePolicy: args.candidatePolicy,
        initialState: args.initialState,
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  };
}

export function createMcpServer(deps: McpToolDependencies = {}): McpServer {
  const handlers = createMcpToolHandlers(deps);
  const server = new McpServer({
    name: 'quota-policy-engine',
    version: '1.0.0',
  });

  server.tool(
    'list_quota_tiers',
    'List built-in illustrative quota tier presets (FREE, PRO, ENTERPRISE) and the default policy SHA-256 digest.',
    {},
    async () => handlers.list_quota_tiers(),
  );

  server.tool(
    'simulate_rate_limit_trace',
    'Simulate an ordered sequence of timestamped quota requests against a policy and optional initial state snapshot. The policy may define its own tiers.',
    {
      requests: z.array(QuotaRequestSchema).min(1),
      policy: QuotaPolicyInputSchema.optional(),
      initialState: RateLimitStateSnapshotSchema.optional(),
    },
    async (args) => handlers.simulate_rate_limit_trace(args),
  );

  server.tool(
    'diff_quota_policies',
    'Replay a sequence of quota requests against a baseline and candidate policy to project 429 status deltas and decision diffs.',
    {
      requests: z.array(QuotaRequestSchema).min(1),
      baselinePolicy: QuotaPolicyInputSchema.optional(),
      candidatePolicy: QuotaPolicyInputSchema,
      initialState: RateLimitStateSnapshotSchema.optional(),
    },
    async (args) => handlers.diff_quota_policies(args),
  );

  return server;
}

export async function runMcpServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMainModule =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  await runMcpServer();
}
