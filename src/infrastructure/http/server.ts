import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  EvaluateQuotaUseCase,
  ReplayQuotaDiffUseCase,
} from '../../application/index.js';
import type {
  EvaluateQuotaBatchInput,
  EvaluateQuotaInput,
  ReplayQuotaDiffInput,
} from '../../application/index.js';
import type { QuotaDecision } from '../../domain/index.js';
import {
  buildProblemDetails,
  mapErrorToProblemDetails,
} from './problem-details.js';

export interface HttpServerDependencies {
  readonly evaluateQuotaUseCase?: EvaluateQuotaUseCase;
  readonly replayQuotaDiffUseCase?: ReplayQuotaDiffUseCase;
  readonly logger?: boolean;
}

function applyRateLimitHeaders(
  reply: FastifyReply,
  decision: QuotaDecision,
): void {
  reply.header('RateLimit-Limit', String(decision.limit));
  reply.header('RateLimit-Remaining', String(decision.remaining));
  reply.header('RateLimit-Reset', String(decision.resetAfterSeconds));
  if (!decision.allowed && decision.retryAfterSeconds !== null) {
    reply.header('Retry-After', String(decision.retryAfterSeconds));
  }
}

export async function buildHttpServer(
  deps: HttpServerDependencies = {},
): Promise<FastifyInstance> {
  const evaluateQuotaUseCase =
    deps.evaluateQuotaUseCase ?? new EvaluateQuotaUseCase();
  const replayQuotaDiffUseCase =
    deps.replayQuotaDiffUseCase ?? new ReplayQuotaDiffUseCase();

  const app = Fastify({
    logger: deps.logger ?? false,
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Quota Policy Engine API',
        description:
          'Stateless, deterministic, clock-injected rate-limiting and quota policy evaluation API.',
        version: '1.0.0',
      },
      tags: [
        { name: 'System', description: 'Health and tier metadata endpoints' },
        { name: 'Quotas', description: 'Quota checks, batch traces, and policy replay diffs' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
  });

  app.setErrorHandler((err, request, reply) => {
    const problem = mapErrorToProblemDetails(err, request.url);
    reply
      .code(problem.status)
      .type('application/problem+json')
      .send(problem);
  });

  app.setNotFoundHandler((request, reply) => {
    const problem = buildProblemDetails(
      404,
      'Not Found',
      `Route ${request.method} ${request.url} does not exist.`,
      request.url,
      'not-found',
    );
    reply.code(404).type('application/problem+json').send(problem);
  });

  app.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Service health check',
        response: {
          200: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              service: { type: 'string' },
              version: { type: 'string' },
              policyDigest: { type: 'string' },
            },
          },
        },
      },
    },
    async () => {
      const tiers = evaluateQuotaUseCase.listTiers();
      return {
        status: 'ok',
        service: 'quota-policy-engine',
        version: '1.0.0',
        policyDigest: tiers.policyDigest,
      };
    },
  );

  app.get(
    '/tiers',
    {
      schema: {
        tags: ['System'],
        summary: 'List built-in quota tier presets (FREE, PRO, ENTERPRISE)',
      },
    },
    async () => evaluateQuotaUseCase.listTiers(),
  );

  app.post(
    '/v1/quotas/check',
    {
      schema: {
        tags: ['Quotas'],
        summary: 'Evaluate a single quota request against policy and state snapshot',
      },
    },
    async (request, reply) => {
      const decision = evaluateQuotaUseCase.execute(
        request.body as EvaluateQuotaInput,
      );
      applyRateLimitHeaders(reply, decision);
      return reply.code(decision.statusCode).send(decision);
    },
  );

  app.post(
    '/v1/quotas/batch',
    {
      schema: {
        tags: ['Quotas'],
        summary: 'Evaluate an ordered sequence of quota requests deterministically',
      },
    },
    async (request, reply) => {
      const result = evaluateQuotaUseCase.executeBatch(
        request.body as EvaluateQuotaBatchInput,
      );
      const lastDecision = result.decisions[result.decisions.length - 1];
      if (lastDecision) {
        applyRateLimitHeaders(reply, lastDecision);
      }
      return reply.code(200).send(result);
    },
  );

  app.post(
    '/v1/quotas/replay-diff',
    {
      schema: {
        tags: ['Quotas'],
        summary: 'Replay a request sequence against baseline and candidate policies to project 429 deltas',
      },
    },
    async (request, reply) => {
      const result = replayQuotaDiffUseCase.execute(
        request.body as ReplayQuotaDiffInput,
      );
      return reply.code(200).send(result);
    },
  );

  return app;
}
