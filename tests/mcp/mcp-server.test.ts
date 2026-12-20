import { describe, expect, it } from 'vitest';
import {
  createMcpServer,
  createMcpToolHandlers,
} from '../../src/infrastructure/mcp/server.js';

describe('MCP read-only server tools', () => {
  const handlers = createMcpToolHandlers();

  it('instantiates the MCP server cleanly', () => {
    const server = createMcpServer();
    expect(server).toBeDefined();
  });

  it('list_quota_tiers returns FREE, PRO, ENTERPRISE presets and policyDigest', async () => {
    const res = await handlers.list_quota_tiers();
    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed.tiers.map((t: { tier: string }) => t.tier)).toEqual([
      'FREE',
      'PRO',
      'ENTERPRISE',
    ]);
    expect(parsed.policyDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it('simulate_rate_limit_trace simulates a deterministic burst trace', async () => {
    const requests = Array.from({ length: 7 }, (_, i) => ({
      requestId: `mcp-${i + 1}`,
      tenantId: 'tenant-mcp',
      route: 'POST /v1/analyze',
      tier: 'FREE' as const,
      timestamp: '2026-05-01T00:00:00.000Z',
    }));

    const res = await handlers.simulate_rate_limit_trace({ requests });
    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed.summary.allowedCount).toBe(5);
    expect(parsed.summary.deniedCount).toBe(2);
  });

  it('diff_quota_policies computes projected 429 deltas', async () => {
    const requests = Array.from({ length: 10 }, (_, i) => ({
      requestId: `mcp-diff-${i + 1}`,
      tenantId: 'tenant-mcp',
      route: 'POST /v1/analyze',
      tier: 'FREE' as const,
      timestamp: '2026-05-01T00:00:00.000Z',
    }));

    const res = await handlers.diff_quota_policies({
      requests,
      candidatePolicy: {
        policyId: 'mcp-candidate',
        tiers: {
          FREE: { burstCapacity: 9 },
        },
      },
    });

    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed.delta.status429Delta).toBe(-4);
    expect(parsed.changedDecisions).toHaveLength(4);
  });
});
