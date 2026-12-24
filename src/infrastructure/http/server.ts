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
  CheckQuotaUseCase,
  EvaluateQuotaUseCase,
  QuotaStateConflictError,
  ReplayQuotaDiffUseCase,
} from '../../application/index.js';
import type {
  CheckQuotaInput,
  EvaluateQuotaBatchInput,
  QuotaStateStore,
  ReplayQuotaDiffInput,
} from '../../application/index.js';
import { InMemoryQuotaStateStore } from '../state/index.js';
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
   * Where /v1/quotas/check keeps state. Defaults to a per-process in-memory store,
   * which the server closes with itself; a store passed in is left for the caller to close.
   */
  readonly stateStore?: QuotaStateStore;
  /** Epoch milliseconds used to stamp live checks. Defaults to Date.now. */
  readonly clock?: () => number;
  /** Compare-and-swap attempts per check before answering 503. */
  readonly maxCasAttempts?: number;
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
  decision: Omit<QuotaDecision, 'nextState'>,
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

  const ownsStateStore = deps.stateStore === undefined;
  const stateStore =
    deps.stateStore ?? new InMemoryQuotaStateStore({ clock: deps.clock });
  const checkQuotaUseCase = new CheckQuotaUseCase({
    store: stateStore,
    basePolicy: config.policy,
    clock: deps.clock,
    maxAttempts: deps.maxCasAttempts,
  });

  const app = Fastify({
    logger: deps.logger ?? false,
  });

  if (ownsStateStore) {
    app.addHook('onClose', async () => {
      await stateStore.close();
    });
  }

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Quota Policy Engine API',
        description:
          'Rate-limiting and quota policy API. /v1/quotas/check enforces limits against server-owned state; /batch and /replay-diff are stateless simulations.',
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
    if (err instanceof QuotaStateConflictError) {
      reply.header('Retry-After', '1');
    }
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
        summary:
          'Check and consume quota for one request against server-owned state, at server time',
      },
    },
    async (request, reply) => {
      const decision = await checkQuotaUseCase.execute(
        request.body as CheckQuotaInput,
      );
      applyRateLimitHeaders(reply, decision);
      // State lives on the server; echoing it back would only invite clients to resend it.
      const { nextState: _nextState, ...publicDecision } = decision;
      return reply.code(decision.statusCode).send(publicDecision);
    },
  );

  app.post(
    '/v1/quotas/batch',
    {
      preHandler: quotaGuard('batch', config),
      schema: {
        tags: ['Quotas'],
        security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
        summary:
          'Simulate an ordered sequence of quota requests; consumes no live quota',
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
