import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { getRequestedModelEndpointMismatch } from "@/lib/providerModels/modelEndpointGuard";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import * as log from "@/sse/utils/logger";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import {
  createComboTargetKeyGate,
  resolveKeyConnectionScope,
} from "@/sse/services/keyConnectionScope";
import { v1EmbeddingsSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { readRouteJsonBody } from "@/shared/middleware/bodySizeGuard";

import { createEmbeddingResponse, type EmbeddingHandlerOptions } from "@/lib/embeddings/service";
import { enforceClientApiRouteAuth } from "@/shared/utils/clientApiRouteAuth";
import { withInjectionGuard } from "@/middleware/promptInjectionGuard";
import { getSpecialtyModelsResponse } from "@/app/api/v1/_shared/specialtyCatalog";
import { generateRequestId } from "@/shared/utils/requestId";
import { resolveIncomingCorrelationId } from "@/shared/utils/correlationPreserve.ts";
import { type NestBillingContext } from "@/lib/nestBilling";
import { runNestPreflight } from "@/lib/nestBilling/guard";
import { rememberNestCtx, withNestFinalize, getNestRequestId } from "@/lib/nestBilling/finalize";
import { runWithCallLogApiKeyContext } from "@/lib/usage/callLogApiKeyContext";

export const dynamic = "force-dynamic";

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

export async function GET(request?: Request) {
  return getSpecialtyModelsResponse(
    request,
    "/v1/embeddings",
    (model) => model.type === "embedding"
  );
}

type ValidatedEmbeddingBody = Record<string, unknown> & { model: string };

export async function handleValidatedEmbeddingRequestBody(
  body: ValidatedEmbeddingBody,
  options: EmbeddingHandlerOptions = {}
) {
  return createEmbeddingResponse(body, options);
}

async function postHandler(request, _context) {
  const rawBody = await readRouteJsonBody(request, (tooLarge) => {
    if (tooLarge) return errorResponse(HTTP_STATUS.PAYLOAD_TOO_LARGE, "Request body too large");
    log.warn("EMBED", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  });
  if (rawBody instanceof Response) return rawBody;

  const validation = validateBody(v1EmbeddingsSchema, rawBody);
  if (isValidationFailure(validation)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, validation.error.message);
  }
  const body = validation.data;

  // T4.1 批 2：Embeddings 接入边缘计费（nest 凭据优先预检；本地 key 有效时 skipped）
  let nestCtx: NestBillingContext | null = null;
  const outcome = await runNestPreflight(request, body, {
    endpoint: "/v1/embeddings",
    requestedModel: body.model,
    // 嵌入无输出 token，maxTokens 仅用于满足预扣估算（实际结算读 usage）
    maxTokens: 1,
    stream: false,
    requestId:
      resolveIncomingCorrelationId(request.headers.get("x-correlation-id")) ?? generateRequestId(),
    idempotencyKey: request.headers.get("x-idempotency-key"),
    clientIp: request.headers.get("x-real-ip"),
    errorFormat: "openai",
  });
  if (outcome.status === "rejection") return outcome.rejection;
  if (outcome.status === "billing") {
    nestCtx = outcome.ctx;
    rememberNestCtx(request, nestCtx);
  }

  // Route-level auth, the same rule clientApiPolicy applies: a valid key or a
  // signed-in dashboard session passes; with REQUIRE_API_KEY=false an invalid
  // key degrades to anonymous (#7785, KEA-9515). When nest billing is active,
  // enforceClientApiRouteAuth defers `sk-`/JWT candidates on nest endpoints to
  // the preflight above (the only place that can create a billing hold).
  const authError = await enforceClientApiRouteAuth(request);
  if (authError) return authError;

  try {
    // Enforce API key policies (model restrictions + budget limits); nest 路径由 nest 自身限额
    // createEmbeddingResponse runs a combo for a bare stored name or `combo/<name>`.
    const policy = nestCtx
      ? { rejection: null, apiKeyInfo: null }
      : await enforceApiKeyPolicy(request, body.model, {
          comboRouting: "exact-or-prefixed",
        });
    if (policy.rejection) return policy.rejection;
    // GHSA-3w2r: credential selection (direct and per combo target) stays inside
    // the key's connection scope, the same scope chat applies.
    const scope = nestCtx
      ? { rejection: null, allowedConnections: undefined }
      : await resolveKeyConnectionScope(policy.apiKeyInfo);
    if (scope.rejection) return scope.rejection;
    // Respect the authenticated API key's credential scope before checking model capabilities.
    const endpointMismatch = await getRequestedModelEndpointMismatch(body.model, "embeddings");
    if (endpointMismatch) return errorResponse(HTTP_STATUS.BAD_REQUEST, endpointMismatch);

    // Extract API key info for logging
    const apiKeyMeta = policy.apiKeyInfo;

    // Build client raw request for logging
    const clientRawRequest = {
      endpoint: "/v1/embeddings",
      body: rawBody,
      headers: Object.fromEntries(request.headers.entries()),
    };

    // T5.1：call_logs 需与 nest 日志共用 correlationId，成本回填才能命中
    const response = await runWithCallLogApiKeyContext(
      {
        apiKeyId: apiKeyMeta?.id || null,
        apiKeyName: apiKeyMeta?.name || null,
        connectionId: null,
        correlationId: getNestRequestId(request),
      },
      () =>
        handleValidatedEmbeddingRequestBody(body as ValidatedEmbeddingBody, {
          clientRawRequest,
          apiKeyId: apiKeyMeta?.id || null,
          apiKeyName: apiKeyMeta?.name || null,
          connectionId: null,
          allowedConnections: scope.allowedConnections,
          isComboTargetAllowed: nestCtx ? undefined : createComboTargetKeyGate(policy, body.model),
        })
    );
    return response;
  } catch (error) {
    // 异常统一由 withNestFinalize 退款（不在此处 settle，避免重复请求）
    throw error;
  }
}

export const POST = withNestFinalize(withInjectionGuard(postHandler));
