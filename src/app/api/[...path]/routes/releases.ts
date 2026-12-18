import { readJson, requireId } from "../parse.ts";
import { type AuthContext, json, type RouteDef } from "../admission.ts";
import { AppError } from "../../../../server/http.ts";
import {
  latestPornolab,
  prowlarrConfigured,
  searchReleases,
  validQuery,
} from "../../../../server/prowlarr.ts";
import { transmissionConfigured } from "../../../../server/transmission.ts";
import {
  cancelReleaseRequest,
  checkUnknownRelease,
  decideReleaseRequest,
  listReleaseRequests,
  submitReleaseRequest,
} from "../../../../server/release-requests.ts";
import type { ReleaseSearchResponse } from "../../../../lib/releases.ts";

// GET /api/releases?q= : any signed-in account may search. Without Prowlarr
// the answer is an empty "not configured" payload so the page hides the
// section instead of showing an error.
async function searchRoute(
  ctx: AuthContext,
  request: Request,
): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const latest = params.get("latest") === "pornolab";
  const q = latest ? "" : validQuery(params.get("q"));
  if (!prowlarrConfigured(ctx.config)) {
    return json({
      configured: false,
      grabEnabled: false,
      query: q,
      releases: [],
      truncated: false,
    } satisfies ReleaseSearchResponse);
  }
  const { releases, truncated } = latest
    ? await latestPornolab(ctx.config)
    : await searchReleases(ctx.config, q);
  return json({
    configured: true,
    grabEnabled: transmissionConfigured(ctx.config),
    query: q,
    releases,
    truncated,
  } satisfies ReleaseSearchResponse);
}

async function listRoute(
  ctx: AuthContext,
  request: Request,
): Promise<Response> {
  const scope = new URL(request.url).searchParams.get("scope") ?? "mine";
  if (scope !== "mine" && scope !== "all" && scope !== "pending") {
    throw new AppError(400, "invalid_field", "Invalid scope.");
  }
  return json(await listReleaseRequests(ctx.config, ctx.account, scope));
}

async function createRoute(
  ctx: AuthContext,
  request: Request,
): Promise<Response> {
  const body = await readJson(request);
  const result = await submitReleaseRequest(
    ctx.config,
    ctx.account.id,
    body.releaseKey,
  );
  return json(
    {
      request: result.request,
      ...(result.autoApproved ? { autoApproved: true } : {}),
    },
    201,
  );
}

async function decideRoute(
  ctx: AuthContext,
  request: Request,
  id: string,
): Promise<Response> {
  const decision = (await readJson(request)).decision;
  const requestId = requireId(id);
  if (decision === "approved" || decision === "declined") {
    return json({
      request: await decideReleaseRequest(
        ctx.config,
        ctx.account,
        requestId,
        decision,
      ),
    });
  }
  if (decision === "cancelled") {
    return json({ request: cancelReleaseRequest(ctx.account, requestId) });
  }
  throw new AppError(
    400,
    "invalid_field",
    "decision must be approved, declined, or cancelled.",
  );
}

export const routes: RouteDef[] = [
  {
    method: "GET",
    segments: ["releases"],
    auth: "session",
    run: async (ctx, request) => searchRoute(ctx, request),
  },
  {
    method: "GET",
    segments: ["releases", "requests"],
    auth: "session",
    run: async (ctx, request) => listRoute(ctx, request),
  },
  {
    method: "POST",
    segments: ["releases", "requests"],
    auth: "session",
    run: async (ctx, request) => createRoute(ctx, request),
  },
  {
    method: "PATCH",
    segments: ["releases", "requests", ":id"],
    auth: "session",
    run: async (ctx, request, p) => decideRoute(ctx, request, p.id!),
  },
  {
    method: "POST",
    segments: ["releases", "requests", ":id", "check"],
    auth: "session",
    run: async (ctx, _request, p) =>
      json({
        request: await checkUnknownRelease(
          ctx.config,
          ctx.account,
          requireId(p.id!),
        ),
      }),
  },
];
