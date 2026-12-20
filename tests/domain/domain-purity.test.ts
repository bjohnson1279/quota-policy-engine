import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DOMAIN_DIR = join(process.cwd(), 'src', 'domain');

const FORBIDDEN_IMPORT_PATTERNS = [
  /from\s+['"](?:node:)?fs(?:\/promises)?['"]/,
  /from\s+['"](?:node:)?http2?['"]/,
  /from\s+['"](?:node:)?https['"]/,
  /from\s+['"](?:node:)?net['"]/,
  /from\s+['"](?:node:)?dgram['"]/,
  /from\s+['"](?:node:)?timers(?:\/promises)?['"]/,
  /from\s+['"](?:node:)?child_process['"]/,
  /from\s+['"]fastify['"]/,
  /from\s+['"]@fastify\//,
  /from\s+['"]@modelcontextprotocol\//,
  /from\s+['"](?:pg|mysql2|sqlite3|better-sqlite3|ioredis|redis|prisma|@prisma\/client)['"]/,
];

const FORBIDDEN_RUNTIME_PATTERNS = [
  /\bDate\.now\s*\(/,
  /\bnew\s+Date\s*\(\s*\)/,
  /\bMath\.random\s*\(/,
  /\bsetTimeout\s*\(/,
  /\bsetInterval\s*\(/,
  /\bprocess\.env\b/,
];

describe('src/domain purity guardrails', () => {
  it('contains zero I/O, timer, HTTP, database, or non-deterministic clock/random calls', () => {
    const files = readdirSync(DOMAIN_DIR).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const content = readFileSync(join(DOMAIN_DIR, file), 'utf8');
      for (const pattern of FORBIDDEN_IMPORT_PATTERNS) {
        expect(content, `${file} matched forbidden import ${pattern}`).not.toMatch(
          pattern,
        );
      }
      for (const pattern of FORBIDDEN_RUNTIME_PATTERNS) {
        expect(content, `${file} matched forbidden runtime call ${pattern}`).not.toMatch(
          pattern,
        );
      }
    }
  });
});
