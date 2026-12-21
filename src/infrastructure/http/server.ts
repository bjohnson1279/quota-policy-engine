import Fastify from 'fastify';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from 'fastify';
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
import {
  authenticate,
  authorizeQuotaBody,
  extractApiKey,
  resolveHttpServerConfig,
} from './security.js';
import type {
  HttpServerConfig,
  Principal,
  QuotaEndpoint,
  ResolvedHttpServerConfig,
} from './security.js';
import type { ProblemDetails } from './problem-details.js';

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

export interface HttpServerDependencies {
  readonly evaluateQuotaUseCase?: EvaluateQuotaUseCase;
  readonly replayQuotaDiffUseCase?: ReplayQuotaDiffUseCase;
  readonly logger?: boolean;
  /**
   * Trust-boundary configuration: server-owned policy, tenant tiers, API keys and
   * batch limits. With no API keys configured every /v1 route answers 401.
   */
  readonly config?: HttpServerConfig;
}

function sendProblem(reply: FastifyReply, problem: ProblemDetails): FastifyReply {
  return reply.code(problem.status).type('application/problem+json').send(problem);
}

function quotaGuard(
  endpoint: QuotaEndpoint,
  config: ResolvedHttpServerConfig,
): preHandlerAsyncHookHandler {
  return async function guard(request: FastifyRequest, reply: FastifyReply) {
    const principal = authenticate(extractApiKey(request.headers), config.apiKeys);
    if (!principal) {
      reply.header('WWW-Authenticate', 'Bearer realm="quota-policy-engine"');
      return sendProblem(
        reply,
        buildProblemDetails(
          401,
          'Unauthorized',
          'A valid API key is required (Authorization: Bearer <key> or X-Api-Key).',
          request.url,
          'unauthorized',
        ),
      );
    }
    request.principal = principal;
    const problem = authorizeQuotaBody(
      endpoint,
      request.body,
      principal,
      config,
      request.url,
    );
    if (problem) {
      return sendProblem(reply, problem);
    }
    return undefined;
  };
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
  const config = resolveHttpServerConfig(deps.config);
  const evaluateQuotaUseCase =
    deps.evaluateQuotaUseCase ??
    new EvaluateQuotaUseCase(undefined, config.policy);
  const replayQuotaDiffUseCase =
    deps.replayQuotaDiffUseCase ??
    new ReplayQuotaDiffUseCase(undefined, config.policy);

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
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
          apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
        },
      },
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
      preHandler: quotaGuard('check', config),
      schema: {
        tags: ['Quotas'],
        security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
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
      preHandler: quotaGuard('batch', config),
      schema: {
        tags: ['Quotas'],
        security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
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
      preHandler: quotaGuard('replay-diff', config),
      schema: {
        tags: ['Quotas'],
        security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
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
