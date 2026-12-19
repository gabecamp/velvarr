import { readJson, requireId } from "../parse.ts";
import {
  chargeRateBudget,
  type AuthContext,
  json,
  type RouteDef,
} from "../admission.ts";
import { imageResponse } from "./library.ts";
import { ARTWORK_VARIANT } from "../../../../lib/contracts.ts";
import {
  forgetMissedTopics,
  isImageWidth,
  releaseImage,
} from "../../../../server/release-images.ts";
import { AppError } from "../../../../server/http.ts";
import {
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
  const q = validQuery(new URL(request.url).searchParams.get("q"));
  if (!prowlarrConfigured(ctx.config)) {
    return json({
      configured: false,
      grabEnabled: false,
      query: q,
      releases: [],
      truncated: false,
    } satisfies ReleaseSearchResponse);
  }
  const { releases, truncated } = await searchReleases(ctx.config, q);
  return json({
    configured: true,
    grabEnabled: transmissionConfigured(ctx.config),
    query: q,
    releases,
    truncated,
  } satisfies ReleaseSearchResponse);
}

// GET /api/releases/image/:ref?w= : a cover or screenshot of a release, taken
// from its PornoLab topic page by the server and resized through the artwork
// store. The ref is opaque and only one the server handed out; the original
// URL never reaches the browser.
async function imageRoute(
  ctx: AuthContext,
  request: Request,
  ref: string,
): Promise<Response> {
  const rawWidth = new URL(request.url).searchParams.get("w") ?? "400";
  const width = /^\d+$/.test(rawWidth) ? Number(rawWidth) : Number.NaN;
  if (!isImageWidth(width))
    throw new AppError(400, "invalid_query", "Invalid w.");
  const { bytes, contentType, hash, isVariant } = await releaseImage(
    ref,
    width,
    () => chargeRateBudget(ctx.account.id, "artwork"),
  );
  const etag =
    isVariant === true && hash !== undefined
      ? `"${hash}-${width}${ARTWORK_VARIANT}"`
      : undefined;
  const response = imageResponse(
    { bytes, contentType },
    request,
    etag === undefined ? 3600 : 31_536_000,
    etag,
  );
  if (response.status === 304) return response;
  response.headers.set(
    "content-security-policy",
    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  );
  response.headers.set("content-disposition", "attachment");
  return response;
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
    // One request per tile image on a cold rail: like the catalog artwork
    // proxy, only an upstream miss charges (the artwork lane, in the handler).
    method: "GET",
    segments: ["releases", "image", ":ref"],
    auth: "session",
    exemptFromBudget: true,
    run: async (ctx, request, p) => imageRoute(ctx, request, p.ref!),
  },
  {
    // The Discover rail's Refresh button: retry the topic pages that gave no
    // screenshots. Nothing is fetched here; the next rail load does it.
    method: "POST",
    segments: ["releases", "refresh-images"],
    auth: "session",
    run: async () => json({ cleared: forgetMissedTopics() }),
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
