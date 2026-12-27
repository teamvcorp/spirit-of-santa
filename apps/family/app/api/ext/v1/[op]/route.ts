/**
 * The browser add-on's API (docs/plans/browser-extension.md §5): POST /api/ext/v1/{link|challenge|token|requests|unlink}.
 * Everything real lives in @repo/families/extension and /page-requests; this file is the door:
 *  - only our add-on's origin gets CORS permission (a web page's script can't call this);
 *  - site COOKIES are never read here, and no other route accepts the add-on's token: the two sign-ins can't mix;
 *  - small JSON bodies, strict schemas, no caching, and errors are short codes with no details. Nothing is logged.
 * Installed add-ons are updated by the stores, not by us: never change the meaning of v1, add a v2 instead.
 */
import { callerFromToken, linkBrowser, newChallenge, newToken, unlinkSelf, type ExtensionCaller } from "@repo/families/extension";
import { submitPageRequest } from "@repo/families/page-requests";
import { clientIp } from "@repo/auth/rate-limit";
import { extChallengeSchema, extLinkSchema, extNoFieldsSchema, extTokenSchema, isExtensionOrigin } from "@repo/lib/page-requests";

const BODY_MAX = 8 * 1024;
type Ctx = { params: Promise<{ op: string }> };
type Answer = { ok: boolean; error?: string };

/** HTTP status per error code; anything else that failed is a plain 400. */
const STATUS: Record<string, number> = { unlinked: 401, badSignature: 401, token: 401, notFound: 404, limit: 429 };

function reply(origin: string, body: Answer): Response {
  return Response.json(body, { status: body.ok ? 200 : (STATUS[body.error ?? ""] ?? 400), headers: { "access-control-allow-origin": origin, vary: "Origin", "cache-control": "no-store" } });
}

/** The browser's question before a cross-site POST: "may this origin send these headers?" */
export async function OPTIONS(req: Request): Promise<Response> {
  const origin = req.headers.get("origin");
  if (!isExtensionOrigin(origin)) return new Response(null, { status: 403 });
  return new Response(null, {
    status: 204,
    headers: { "access-control-allow-origin": origin, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "600", vary: "Origin" },
  });
}

export async function POST(req: Request, { params }: Ctx): Promise<Response> {
  const origin = req.headers.get("origin");
  if (!isExtensionOrigin(origin)) return new Response(null, { status: 403 });
  const { op } = await params;
  const bad = reply.bind(null, origin, { ok: false, error: "bad" });
  if (!req.headers.get("content-type")?.startsWith("application/json") || Number(req.headers.get("content-length") ?? 0) > BODY_MAX) return bad();
  let body: unknown;
  try {
    const text = await req.text();
    if (Buffer.byteLength(text) > BODY_MAX) return bad();
    body = JSON.parse(text);
  } catch {
    return bad();
  }
  const ip = clientIp(req.headers);

  if (op === "link") {
    const p = extLinkSchema.safeParse(body);
    return p.success ? reply(origin, await linkBrowser(p.data, ip)) : bad();
  }
  if (op === "challenge") {
    const p = extChallengeSchema.safeParse(body);
    return p.success ? reply(origin, await newChallenge(p.data.deviceId, ip)) : bad();
  }
  if (op === "token") {
    const p = extTokenSchema.safeParse(body);
    return p.success ? reply(origin, await newToken(p.data, ip)) : bad();
  }
  const signedIn = async (work: (c: ExtensionCaller) => Promise<Answer>) => {
    const caller = await callerFromToken(/^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "");
    return reply(origin, caller ? await work(caller) : { ok: false, error: "token" });
  };
  // submitPageRequest checks the body itself (strict schema) and that the child is one this browser was linked for.
  if (op === "requests") return signedIn((c) => submitPageRequest(c.parent, body, { ip, source: "extension", deviceId: c.deviceId, kidIds: c.kidIds }));
  if (op === "unlink" && extNoFieldsSchema.safeParse(body).success) return signedIn(async (c) => ({ ok: await unlinkSelf(c) }));
  return bad();
}
