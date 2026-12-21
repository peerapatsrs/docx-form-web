import { Hono } from "hono";
import {
  extractDocumentLayout,
  extractDocumentText,
  fillTemplate,
  formatTemplateError,
  parseTemplate,
  type FillImageInput,
  type FormField,
} from "./docx-engine";
import {
  ensureAdminSchema,
  getAiAdminSettings,
  getAppLimits,
  listAuditLogs,
  listUsersForAdmin,
  resolveUpgradeUrl,
  setAiAdminSettings,
  setAppLimits,
  setUserBanned,
  setUserPlan,
  setUserRole,
  writeAuditLog,
} from "./admin-store";
import {
  clearGeminiKey,
  adminDefaultProviderFromSettings,
  coalesceAiCredentialsWithSharedEnv,
  ensureAiServerConfigLoaded,
  geminiStatus,
  getGeminiApiKey,
  getRequestAiProvider,
  getRequestGeminiKey,
  hasRequestAiKey,
  isByokOnly,
  maskGeminiKey,
  missingAiCredentialsError,
  requestHasExplicitAiProvider,
  resolveEffectiveAiProvider,
  resolveRequestAiCredentials,
  runWithSavedAiKeyAuthFallback,
  normalizeGeminiModel,
  writeAiConfig,
  type ResolvedRequestAiCredentials,
} from "./ai-config";
import {
  defaultModelForProvider,
  getAiProvider,
  listAiProvidersPublic,
  normalizeProviderModel,
  resolveEffectiveModelForProvider,
} from "./ai-providers";
import type { DocxFormValuesJson } from "./source-map";
import {
  canUseFeature,
  PremiumFeature,
  premiumDeniedPayload,
  requireSuperAdmin,
  resolveEntitlement,
  roleIsStaffPaid,
  type PremiumFeatureId,
} from "./premium";
import {
  hasDocxFilename,
  unsupportedFileTypeBody,
  validateDocxUpload,
} from "./docx-upload";
import {
  FILE_TOO_LARGE,
  MAX_DOCX_BYTES,
  checkUploadSizeLimits,
} from "@/lib/upload-limits";

// Heavy AI / ZIP / OCR deps are dynamic-imported inside those handlers only.
// Static import pulled pdf/AI graph into every /api/parse and made upload feel slow after batch/ZIP work.

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_FILE_BYTES = MAX_DOCX_BYTES;
const MAX_SOURCE_TOTAL_BYTES = 40 * 1024 * 1024;
const MAX_SOURCE_FILES = 12;

/** Single uploads use image:<field>, batches use image:<template index>:<field>. */
async function readFillImages(
  form: FormData,
  prefix: string,
  skip: Record<string, boolean>,
): Promise<{ images: FillImageInput[] } | { error: string; code: string }> {
  const images: FillImageInput[] = [];
  for (const [key, file] of form.entries()) {
    if (!key.startsWith(prefix) || !(file instanceof File)) continue;
    const name = key.slice(prefix.length);
    if (!name || skip[name]) continue;
    if (file.size > MAX_IMAGE_BYTES) {
      return { error: `รูป ${name} ใหญ่เกิน 8 MB`, code: "FILL_IMAGE_TOO_LARGE" };
    }
    const type = file.type.toLowerCase();
    if (!file.size || (type && !type.startsWith("image/") && type !== "application/octet-stream")) {
      return { error: `ไฟล์สำหรับ ${name} ไม่ใช่รูปภาพ`, code: "FILL_IMAGE_INVALID" };
    }
    images.push({
      name,
      buffer: Buffer.from(await file.arrayBuffer()),
      filename: file.name || `${name}.png`,
      mimeType: file.type,
    });
  }
  return { images };
}

/** Keep entries distinct even when extracted to a case-insensitive filesystem. */
function uniqueFilledName(filename: string, used: Set<string>): string {
  const base = filename.replace(/\.docx$/i, "").replace(/[\\/]/g, "_") || "document";
  let candidate = `${base}-filled.docx`;
  for (let n = 2; used.has(candidate.normalize("NFC").toLowerCase()); n++) {
    candidate = `${base}-filled (${n}).docx`;
  }
  used.add(candidate.normalize("NFC").toLowerCase());
  return candidate;
}

/** Shared Content-Length + file-size gate for every upload route. */
function rejectUploadTooLarge(
  c: { req: { header: (name: string) => string | undefined }; json: (body: unknown, status?: number) => Response },
  opts: { fileSize?: number | null; code?: string } = {},
): Response | null {
  const hit = checkUploadSizeLimits({
    contentLengthHeader: c.req.header("content-length"),
    fileSize: opts.fileSize,
    code: opts.code || FILE_TOO_LARGE,
  });
  if (!hit) return null;
  return c.json(hit.body, hit.status);
}

function summarizeFields(fields: FormField[]) {
  let text = 0;
  let image = 0;
  let list = 0;
  let bool = 0;
  let auto = 0;
  for (const f of fields) {
    if (f.type === "text") text += 1;
    else if (f.type === "image") image += 1;
    else if (f.type === "bool") bool += 1;
    else if (f.type === "auto") auto += 1;
    else list += 1;
  }
  return { text, image, list, bool, auto };
}

/** Compact log lines for what AI filled into Export JSON. */
function summarizeAiValuesJson(valuesJson: DocxFormValuesJson): string {
  const values = (valuesJson?.values || {}) as Record<string, unknown>;
  const keys = Object.keys(values);
  const filled = keys.filter((k) => {
    const v = values[k];
    if (v == null || v === "") return false;
    if (Array.isArray(v)) return v.length > 0;
    return true;
  });
  const preview = JSON.stringify(values);
  const clipped =
    preview.length > 480 ? `${preview.slice(0, 477)}…` : preview;
  const keySample = filled.slice(0, 10).join(", ") || "(ยังไม่เต็มช่อง)";
  return `AI กรอก ${filled.length}/${keys.length} คีย์ [${keySample}] · values=${clipped}`;
}

function assertNotAborted(signal: AbortSignal | null | undefined) {
  if (signal?.aborted) {
    const err = new Error("ยกเลิกโดยผู้ใช้");
    err.name = "AbortError";
    throw err;
  }
}

/**
 * Shared AI credential gate for routes that accept X-Ai-Key-Id and/or
 * per-request keys. Honours per-user mode (server|byok) and optional
 * request `source` override from the attach-page model picker.
 */
async function resolveRouteAiCredentials(
  req: Request,
  extras?: {
    formKey?: string;
    formModel?: string;
    formProvider?: string;
    /** Optional override from attach picker — falls back to saved mode. */
    source?: string | null;
  },
): Promise<
  | {
      ok: true;
      creds: ResolvedRequestAiCredentials;
      provider: string;
      apiKey: string;
      model: string;
      choiceSource: "server" | "byok";
    }
  | { ok: false; status: 401 | 400; error: string; code?: string }
> {
  const sessionGate = await (async () => {
    try {
      const { auth } = await import("./auth");
      const session = await auth.api.getSession({ headers: req.headers });
      const userId = session?.user?.id ? String(session.user.id) : "";
      return userId ? ({ ok: true as const, userId }) : ({ ok: false as const });
    } catch {
      return { ok: false as const };
    }
  })();
  const sessionUserId = sessionGate.ok ? sessionGate.userId : null;

  const {
    buildAiKeyChoiceStatus,
    normalizeAiKeyMode,
    resolveFillCredentialPolicy,
    validateModelForSource,
    resolveServerFillApiKey,
    canUseAi,
    isServerKeyAvailable,
    listUserAiKeyProviders,
    userProvidersFromKeys,
  } = await import("./ai-key-choice");

  const sourceOverride = normalizeAiKeyMode(extras?.source);
  let choiceStatus = sessionUserId
    ? await buildAiKeyChoiceStatus(sessionUserId)
    : {
        mode: "byok" as const,
        serverKeyAvailable: false,
        userKeySet: false,
      };

  let userProviders: string[] = [];
  if (sessionUserId) {
    userProviders = await listUserAiKeyProviders(sessionUserId);
  }

  // Guests: header/form key → byok; otherwise shared server key when available.
  if (!sessionUserId) {
    const headerCreds = await resolveRequestAiCredentials(req, null);
    const formKey = String(extras?.formKey || "").trim();
    const hasKey = Boolean(headerCreds.apiKey || formKey);
    const serverKeyAvailable = isServerKeyAvailable();
    choiceStatus = {
      mode: hasKey
        ? "byok"
        : serverKeyAvailable
          ? "server"
          : "byok",
      serverKeyAvailable,
      userKeySet: hasKey,
    };
    if (hasKey) {
      const p =
        getAiProvider(extras?.formProvider)?.id ||
        getAiProvider(headerCreds.provider)?.id ||
        "";
      if (p) userProviders = [p];
    }
  }

  const policy = resolveFillCredentialPolicy(choiceStatus, sourceOverride);
  if (policy === "none") {
    // Signed-in missing key → 400 AI_KEY_REQUIRED; 401 only means not signed in.
    const signedIn = Boolean(sessionUserId);
    return {
      ok: false,
      status: signedIn ? 400 : 401,
      code: signedIn ? "AI_KEY_REQUIRED" : "AI_KEY_UNAUTHORIZED",
      error: canUseAi({
        ...choiceStatus,
        mode: sourceOverride || choiceStatus.mode,
      })
        ? missingAiCredentialsError()
        : sourceOverride === "server" ||
            (!sourceOverride && choiceStatus.mode === "server")
          ? "ยังไม่มีคีย์เซิร์ฟเวอร์ — เลือกคีย์ของฉันหรือให้ผู้ดูแลตั้งคีย์เซิร์ฟเวอร์"
          : "ต้องตั้งค่าคีย์ AI ก่อน (คีย์ของฉันหรือคีย์เซิร์ฟเวอร์)",
    };
  }

  const modelCheck = validateModelForSource({
    status: choiceStatus,
    source: policy,
    model: extras?.formModel,
    provider: extras?.formProvider,
    userProviders,
  });
  if (!modelCheck.ok) {
    return {
      ok: false,
      status: modelCheck.status,
      error: modelCheck.error,
      code: modelCheck.code,
    };
  }

  if (policy === "server") {
    const serverKey = resolveServerFillApiKey(modelCheck.provider);
    if (!serverKey) {
      return {
        ok: false,
        status: 400,
        code: "AI_SERVER_KEY_UNAVAILABLE",
        error: "คีย์เซิร์ฟเวอร์ไม่พร้อมใช้งาน",
      };
    }
    const model = resolveEffectiveModelForProvider(
      modelCheck.provider,
      modelCheck.model,
    );
    return {
      ok: true,
      choiceSource: "server",
      provider: modelCheck.provider,
      apiKey: serverKey,
      model,
      creds: {
        provider: modelCheck.provider,
        apiKey: serverKey,
        model,
        fromUserVault: false,
        usedSharedEnvFallback: true,
      },
    };
  }

  // BYOK / own key path — key must match the model's provider; no shared-env coalesce.
  const provider = modelCheck.provider;
  let creds = await resolveRequestAiCredentials(req, sessionUserId);
  const formKey = String(extras?.formKey || "").trim();
  if (!creds.apiKey && formKey) {
    creds = {
      ...creds,
      provider,
      apiKey: formKey,
      model: modelCheck.model,
      fromUserVault: false,
    };
  }

  // Header/vault key for a different provider than the chosen model → mismatch.
  if (
    creds.apiKey &&
    creds.fromUserVault &&
    getAiProvider(creds.provider)?.id &&
    getAiProvider(creds.provider)!.id !== provider
  ) {
    // Ignore wrong-provider vault resolution; try to find the matching key below.
    creds = {
      provider,
      apiKey: "",
      model: modelCheck.model,
      fromUserVault: false,
      requestedKeyId: creds.requestedKeyId,
    };
  }

  if ((!creds.apiKey || getAiProvider(creds.provider)?.id !== provider) && sessionUserId) {
    try {
      const { listUserAiKeys } = await import("./ai-key-vault");
      const rows = await listUserAiKeys(sessionUserId);
      userProviders = userProvidersFromKeys(rows);
      const match = rows.find(
        (r) => getAiProvider(r.provider)?.id === provider && r.apiKey,
      );
      if (match?.apiKey) {
        creds = {
          provider: getAiProvider(match.provider)!.id,
          apiKey: match.apiKey,
          model: match.model || modelCheck.model,
          keyId: match.id,
          fromUserVault: true,
        };
      } else if (!formKey) {
        // Model passed validateModelForSource only if provider was in allow-list;
        // if the key vanished between list and resolve, treat as missing key.
        return {
          ok: false,
          status: 400,
          code: "AI_KEY_REQUIRED",
          error: `ยังไม่มีคีย์สำหรับผู้ให้บริการ ${provider} — บันทึกคีย์ก่อน หรือเลือกโมเดลของผู้ให้บริการที่มีคีย์`,
        };
      }
    } catch {
      /* keep empty */
    }
  }

  // Guest BYOK: form/header key must be used with the validated model provider only.
  if (!sessionUserId && formKey) {
    creds = {
      provider,
      apiKey: formKey,
      model: modelCheck.model,
      fromUserVault: false,
    };
  }

  const apiKey = String(creds.apiKey || "").trim();
  const model = resolveEffectiveModelForProvider(
    provider,
    extras?.formModel || creds.model || modelCheck.model,
  );
  if (!hasRequestAiKey(provider, apiKey) || !apiKey) {
    return {
      ok: false,
      status: sessionUserId ? 400 : 401,
      code: sessionUserId ? "AI_KEY_REQUIRED" : "AI_KEY_UNAUTHORIZED",
      error: missingAiCredentialsError(creds),
    };
  }
  // Hard guarantee: never send a key under a mismatched provider id.
  if (
    creds.fromUserVault &&
    getAiProvider(creds.provider)?.id &&
    getAiProvider(creds.provider)!.id !== provider
  ) {
    return {
      ok: false,
      status: 400,
      code: "AI_MODEL_SOURCE_MISMATCH",
      error: "คีย์ที่บันทึกไว้ไม่ตรงกับผู้ให้บริการของโมเดลที่เลือก",
    };
  }
  if (creds.fromUserVault && creds.keyId && sessionUserId) {
    void import("./ai-key-vault")
      .then(({ touchUserAiKeyUsed }) =>
        touchUserAiKeyUsed(sessionUserId, String(creds.keyId)),
      )
      .catch(() => undefined);
  }
  return {
    ok: true,
    choiceSource: "byok",
    provider,
    apiKey,
    model,
    creds: {
      ...creds,
      provider,
      apiKey,
      model,
    },
  };
}

/** Options for auth-error JSON when the shared server key was in use. */
function sharedServerKeyErrorOpts(
  creds: ResolvedRequestAiCredentials,
  providerId?: string | null,
): {
  usedSharedEnvFallback?: boolean;
  keySource?: "shared";
  providerLabel?: string;
} {
  if (!creds.usedSharedEnvFallback) return {};
  const id = String(providerId || creds.provider || "").trim();
  const label = getAiProvider(id)?.label || id || undefined;
  return {
    usedSharedEnvFallback: true,
    keySource: "shared",
    providerLabel: label,
  };
}

export function createApi(options: {
  startedAt: Date;
  version?: string;
  authorName?: string;
  authorEmail?: string;
}) {
  const api = new Hono();

  async function requirePremium(
    c: { req: { raw: Request }; json: (body: unknown, status?: number) => Response },
    feature: PremiumFeatureId,
  ): Promise<Response | null> {
    const gate = await canUseFeature(feature, c.req.raw);
    if (gate.allowed) return null;
    return c.json(premiumDeniedPayload(feature), 402);
  }

  /**
   * Same-origin avatar proxy for OAuth provider image URLs (Google, Facebook, …).
   * Avoids browser referrer / hotlink blocks that leave AuthBar on the letter fallback.
   */
  api.get("/avatar", async (c) => {
    const raw = String(c.req.query("src") || "").trim();
    if (!raw) return c.json({ error: "missing src" }, 400);
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return c.json({ error: "invalid src" }, 400);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return c.json({ error: "invalid protocol" }, 400);
    }
    // Allow common IdP avatar hosts only — not an open proxy.
    const host = url.hostname.toLowerCase();
    const allowed =
      host.endsWith(".googleusercontent.com") ||
      host === "lh3.googleusercontent.com" ||
      host.endsWith(".ggpht.com") ||
      host.endsWith(".fbsbx.com") ||
      host.endsWith("facebook.com") ||
      host.endsWith("fbcdn.net") ||
      host.endsWith("githubusercontent.com") ||
      host.endsWith("discordapp.com") ||
      host.endsWith("discordcdn.com") ||
      host.endsWith("cdn.discordapp.com") ||
      host.endsWith("avatars.githubusercontent.com") ||
      host.endsWith("graph.facebook.com") ||
      host.endsWith("platform-lookaside.fbsbx.com");
    if (!allowed) return c.json({ error: "host not allowed" }, 400);

    try {
      const upstream = await fetch(url.toString(), {
        headers: {
          // IdP CDNs often 403 when Referer is our app origin.
          "User-Agent": "docx-form-avatar-proxy/1.0",
          Accept: "image/*,*/*;q=0.8",
        },
        redirect: "follow",
      });
      if (!upstream.ok) {
        return c.json({ error: `upstream ${upstream.status}` }, 502);
      }
      const ctype = upstream.headers.get("content-type") || "image/jpeg";
      if (!ctype.toLowerCase().startsWith("image/")) {
        return c.json({ error: "not an image" }, 502);
      }
      const bytes = await upstream.arrayBuffer();
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": ctype,
          "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
          "Referrer-Policy": "no-referrer",
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 502);
    }
  });

  /** Current user profile + live plan/limits (for /account). */
  api.get("/me", async (c) => {
    const guest = { user: null, premium: null, session: null };
    try {
      const { auth } = await import("./auth");
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      // Guests get 200 + null user so browsers do not log a noisy 401 on boot.
      if (!session?.user) {
        return c.json(guest);
      }
      await ensureAdminSchema().catch(() => undefined);
      const ent = await resolveEntitlement(c.req.raw);
      const limits = await getAppLimits().catch(() => ({
        freeMaxMulti: 2,
        paidMaxMulti: 10,
      }));
      const u = session.user as {
        id: string;
        name?: string | null;
        email?: string | null;
        image?: string | null;
        role?: string | null;
        plan?: string | null;
        emailVerified?: boolean;
        createdAt?: string | Date;
      };
      return c.json({
        user: {
          id: u.id,
          name: u.name || null,
          email: u.email || null,
          image: u.image || null,
          role: u.role || "user",
          plan: ent.plan || u.plan || "free",
          emailVerified: Boolean(u.emailVerified),
          createdAt: u.createdAt || null,
        },
        premium: {
          paid: ent.paid,
          plan: ent.plan || "free",
          maxMultiTemplates: ent.maxMultiTemplates,
          freeMaxMulti: limits.freeMaxMulti,
          paidMaxMulti: limits.paidMaxMulti,
          upgradeUrl: resolveUpgradeUrl(limits) || "",
        },
        session: {
          id: session.session.id,
          expiresAt: session.session.expiresAt,
        },
      });
    } catch {
      // Session store unavailable — treat as logged out for this probe so the
      // guest shell does not surface a console error on every boot.
      return c.json(guest);
    }
  });

  /**
   * Public liveness / readiness — status only (no version / author / AI inventory).
   * Production missing BETTER_AUTH_SECRET → not-ready (503).
   */
  api.get("/health", async (c) => {
    const { getBetterAuthSecretHealth } = await import("./auth-secret");
    const { hasServerAiKeyConfigured } = await import("./ai-config");
    const secret = getBetterAuthSecretHealth();
    const serverAiKeyConfigured = hasServerAiKeyConfigured();
    if (!secret.ready) {
      return c.json(
        {
          ok: false,
          status: "not-ready",
          reason: "BETTER_AUTH_SECRET",
          serverAiKeyConfigured,
        },
        503,
      );
    }
    return c.json({
      ok: true,
      status: "ok",
      /** Non-secret: env/DB shared AI key present (never echoes key material). */
      serverAiKeyConfigured,
    });
  });

  /** Removed DEV test-login routes — always 404 (OIDC-only). */
  api.get("/dev/test-accounts", (c) => c.json({ error: "ไม่พบ" }, 404));
  api.post("/dev/test-login", (c) => c.json({ error: "ไม่พบ" }, 404));

  /**
   * Public plan/quota snapshot for the guest shell (no internal diagnostics).
   * Admin limit changes are reflected here for the fill UI.
   * `version` is short build commit when known (RENDER_GIT_COMMIT / SOURCE_COMMIT /
   * GIT_SHA / …), else package.json — not author / AI inventory.
   */
  api.get("/entitlement", async (c) => {
    await ensureAdminSchema().catch(() => undefined);
    const ent = await canUseFeature(PremiumFeature.AiSourceMap, c.req.raw);
    const limits = await getAppLimits().catch(() => null);
    const maxMulti = ent.entitlement.maxMultiTemplates;
    const plan = ent.entitlement.plan || "unknown";
    const paid = ent.entitlement.paid;
    const upgradeUrl = resolveUpgradeUrl(limits);
    return c.json({
      version: options.version || "0.0.0",
      premium: {
        enforce: String(process.env.PREMIUM_ENFORCE || "") === "1",
        paid,
        plan,
        maxMultiTemplates: maxMulti,
        freeMaxMulti: limits?.freeMaxMulti,
        paidMaxMulti: limits?.paidMaxMulti,
        /** Plan-aware upload quota copy for the guest/home dropzone (F02). */
        uploadLimitText: paid
          ? `สูงสุด ${maxMulti} ไฟล์ต่อครั้ง (${String(plan) === "pro" || String(plan) === "paid" || String(plan) === "premium" ? "จ่ายแล้ว" : plan})`
          : `สูงสุด ${maxMulti} ไฟล์ต่อครั้ง (ฟรี)`,
        /** F37: empty string → Frontend hides upgrade link (no hardcoded URL). */
        upgradeUrl: upgradeUrl || "",
      },
    });
  });

  /** Internal diagnostics — version, contact, uptime, AI provider details. */
  api.get("/diagnostics", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    await ensureAdminSchema().catch(() => undefined);
    let aiCreds = await resolveRequestAiCredentials(
      c.req.raw,
      gate.userId,
    );
    aiCreds = coalesceAiCredentialsWithSharedEnv(aiCreds);
    const aiAdmin = await getAiAdminSettings().catch(() => ({
      defaultModel: "gemini-3.8-flash",
    }));
    const adminDefaultProvider = adminDefaultProviderFromSettings(aiAdmin);
    return c.json({
      ok: true,
      name: "docx-form-web",
      version: options.version || "0.0.0",
      author: options.authorName || "",
      email: options.authorEmail || "",
      startedAt: options.startedAt.toISOString(),
      ai: geminiStatus({
        requestKey: aiCreds.apiKey,
        requestModel: aiCreds.model,
        requestProvider: aiCreds.provider,
        adminDefaultModel: aiAdmin.defaultModel,
        adminDefaultProvider,
        fromUserVault: Boolean(aiCreds.fromUserVault),
        keyId: aiCreds.keyId || null,
        usedSharedEnvFallback: Boolean(aiCreds.usedSharedEnvFallback),
      }),
    });
  });

  /** Superadmin: list users with live plan from Postgres */
  api.get("/admin/users", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const q = c.req.query("q") || "";
    const users = await listUsersForAdmin({ q });
    return c.json({ users });
  });

  /** Superadmin: set free|pro */
  api.post("/admin/plan", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const body = (await c.req.json().catch(() => ({}))) as {
      userId?: string;
      plan?: string;
    };
    const userId = String(body.userId || "").trim();
    const planRaw = String(body.plan || "")
      .trim()
      .toLowerCase();
    const plan = planRaw === "pro" ? "pro" : planRaw === "free" ? "free" : null;
    if (!userId || !plan) {
      return c.json({ error: "ต้องส่ง userId และ plan=free|pro" }, 400);
    }
    const updated = await setUserPlan(userId, plan);
    if (!updated) return c.json({ error: "ไม่พบผู้ใช้" }, 404);
    await writeAuditLog({
      actorId: gate.userId,
      actorEmail: gate.email,
      action: "user.plan",
      targetId: userId,
      targetEmail: updated.email,
      detail: { plan },
    });
    return c.json({
      ok: true,
      user: {
        id: userId,
        email: updated.email,
        role: updated.role,
        plan: updated.plan,
      },
    });
  });

  api.post("/admin/role", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const body = (await c.req.json().catch(() => ({}))) as {
      userId?: string;
      role?: string;
    };
    const userId = String(body.userId || "").trim();
    const role = String(body.role || "")
      .trim()
      .toLowerCase();
    if (!userId || !role) {
      return c.json({ error: "ต้องส่ง userId และ role" }, 400);
    }
    if (userId === gate.userId && role !== "superadmin") {
      return c.json({ error: "ห้ามลด role ของตัวเอง" }, 400);
    }
    const updated = await setUserRole(userId, role);
    if (!updated) {
      return c.json({ error: "role ต้องเป็น user|admin|superadmin" }, 400);
    }
    await writeAuditLog({
      actorId: gate.userId,
      actorEmail: gate.email,
      action: "user.role",
      targetId: userId,
      targetEmail: updated.email,
      detail: { role: updated.role },
    });
    return c.json({ ok: true, user: { id: userId, ...updated } });
  });

  api.post("/admin/ban", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const body = (await c.req.json().catch(() => ({}))) as {
      userId?: string;
      banned?: boolean;
      banReason?: string;
    };
    const userId = String(body.userId || "").trim();
    if (!userId || typeof body.banned !== "boolean") {
      return c.json({ error: "ต้องส่ง userId และ banned" }, 400);
    }
    if (userId === gate.userId) {
      return c.json({ error: "ห้ามแบนตัวเอง" }, 400);
    }
    const updated = await setUserBanned(userId, body.banned, body.banReason);
    if (!updated) return c.json({ error: "ไม่พบผู้ใช้" }, 404);
    await writeAuditLog({
      actorId: gate.userId,
      actorEmail: gate.email,
      action: body.banned ? "user.ban" : "user.unban",
      targetId: userId,
      targetEmail: updated.email,
      detail: { banned: updated.banned, banReason: updated.banReason },
    });
    return c.json({ ok: true, user: { id: userId, ...updated } });
  });

  api.get("/admin/limits", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const limits = await getAppLimits();
    return c.json({
      limits,
      upgradeUrl: resolveUpgradeUrl(limits) || "",
    });
  });

  api.post("/admin/limits", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const body = (await c.req.json().catch(() => ({}))) as {
      freeMaxMulti?: number;
      paidMaxMulti?: number;
      upgradeUrl?: string;
    };
    const limits = await setAppLimits({
      freeMaxMulti: body.freeMaxMulti,
      paidMaxMulti: body.paidMaxMulti,
      ...(body.upgradeUrl !== undefined ? { upgradeUrl: body.upgradeUrl } : {}),
    });
    await writeAuditLog({
      actorId: gate.userId,
      actorEmail: gate.email,
      action: "limits.update",
      detail: { ...limits, upgradeUrl: limits.upgradeUrl || "" },
    });
    return c.json({
      ok: true,
      limits,
      upgradeUrl: resolveUpgradeUrl(limits) || "",
    });
  });

  api.get("/admin/ai", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    await ensureAiServerConfigLoaded().catch(() => undefined);
    const aiAdmin = await getAiAdminSettings();
    const adminDefaultProvider = adminDefaultProviderFromSettings(aiAdmin);
    const status = geminiStatus({
      adminDefaultModel: aiAdmin.defaultModel,
      adminDefaultProvider,
    });
    // Strip internals — never leak env var names, filesystem paths, or raw
    // configPath. Human labels only; effective* matches /ai/status pill resolver.
    // Server keys: status.serverKeySources from the provider catalog (generic).
    const {
      configPath: _dropPath,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      ...safeStatus
    } = status as typeof status & { configPath?: string };
    void _dropPath;
    return c.json({
      settings: aiAdmin,
      status: {
        ...safeStatus,
        effectiveProvider: status.effectiveProvider,
        effectiveProviderLabel: status.effectiveProviderLabel,
        effectiveModel: status.effectiveModel || status.model,
        model: status.model,
        adminDefaultModel: status.adminDefaultModel,
        adminDefaultProvider: status.adminDefaultProvider,
        defaultModel: status.defaultModel,
        configStoreLabel: status.configStoreLabel,
        serverKeySources: status.serverKeySources || [],
        hasClearableServerKey: Boolean(status.hasClearableServerKey),
        premiumEnforceLabel: status.premiumEnforce
          ? "บังคับแผนพรีเมียม"
          : "ไม่บังคับ",
      },
    });
  });

  api.post("/admin/ai", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const body = (await c.req.json().catch(() => ({}))) as {
      defaultModel?: string;
    };
    const model = normalizeGeminiModel(body.defaultModel);
    if (!model) return c.json({ error: "โมเดลไม่ถูกต้อง" }, 400);
    const settings = await setAiAdminSettings({ defaultModel: model });
    if (!isByokOnly()) {
      await writeAiConfig({ geminiModel: model });
    }
    await writeAuditLog({
      actorId: gate.userId,
      actorEmail: gate.email,
      action: "ai.settings",
      detail: settings,
    });
    const adminDefaultProvider = adminDefaultProviderFromSettings(settings);
    const status = geminiStatus({
      adminDefaultModel: settings.defaultModel,
      adminDefaultProvider,
    });
    const { configPath: _dropPath, ...safeStatus } = status as typeof status & {
      configPath?: string;
    };
    void _dropPath;
    return c.json({
      ok: true,
      settings,
      status: {
        ...safeStatus,
        premiumEnforceLabel: status.premiumEnforce
          ? "บังคับแผนพรีเมียม"
          : "ไม่บังคับ",
        effectiveModel: status.effectiveModel || status.model,
      },
    });
  });

  /** Superadmin-only: clear file-stored server Gemini key (not env keys). */
  api.delete("/admin/ai/server-key", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    if (isByokOnly()) {
      return c.json(
        { error: "โหมด BYOK ไม่มีการเก็บคีย์บนเซิร์ฟเวอร์ให้ลบ" },
        400,
      );
    }
    await clearGeminiKey();
    await writeAuditLog({
      actorId: gate.userId,
      actorEmail: gate.email,
      action: "ai.clear_server_key",
      detail: { kind: "db-gemini" },
    });
    const aiAdmin = await getAiAdminSettings();
    return c.json({
      ok: true,
      cleared: true,
      status: geminiStatus({
        adminDefaultModel: aiAdmin.defaultModel,
        adminDefaultProvider: adminDefaultProviderFromSettings(aiAdmin),
      }),
    });
  });

  api.get("/admin/audit", async (c) => {
    const gate = await requireSuperAdmin(c.req.raw);
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const limit = Number(c.req.query("limit") || 100);
    const rows = await listAuditLogs(limit);
    return c.json({ rows });
  });

  api.get("/ai/providers", async (c) => {
    const aiAdmin = await getAiAdminSettings().catch(() => ({
      defaultModel: "gemini-3.8-flash",
    }));
    const adminDefaultProvider = adminDefaultProviderFromSettings(aiAdmin);
    const defaultProvider = resolveEffectiveAiProvider({
      requestProvider: getRequestAiProvider(c.req.raw),
      explicitProvider: requestHasExplicitAiProvider(c.req.raw),
      requestKey: getRequestGeminiKey(c.req.raw),
      adminDefaultProvider,
    });
    return c.json({
      providers: listAiProvidersPublic(),
      defaultProvider,
      adminDefaultProvider,
    });
  });

  api.get("/ai/jobs/:id", async (c) => {
    const { getAiJob } = await import("./ai-jobs");
    const job = getAiJob(c.req.param("id"));
    if (!job) return c.json({ error: "ไม่พบงาน" }, 404);
    const gate = await requireSessionUserId(c.req.raw);
    if (
      job.ownerUserId &&
      (!gate.ok || gate.userId !== job.ownerUserId)
    ) {
      return c.json({ error: "ไม่มีสิทธิ์" }, 403);
    }
    // Error jobs include `code` (e.g. AI_SERVER_KEY_INVALID, AI_KEY_REQUIRED).
    return c.json(job);
  });

  api.delete("/ai/jobs/:id", async (c) => {
    const { cancelAiJob } = await import("./ai-jobs");
    const gate = await requireSessionUserId(c.req.raw);
    const ownerUserId = gate.ok ? gate.userId : null;
    const ok = cancelAiJob(c.req.param("id"), ownerUserId);
    if (!ok) return c.json({ error: "ไม่พบงานหรือไม่มีสิทธิ์" }, 404);
    return c.json({ ok: true });
  });

  /** Live model list for a provider (needs the user's API key). */
  api.post("/ai/models", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        provider?: string;
        apiKey?: string;
      };
      const provider =
        getAiProvider(body.provider)?.id ||
        getRequestAiProvider(c.req.raw) ||
        "google";
      const apiKey =
        String(body.apiKey || "").trim() ||
        getRequestGeminiKey(c.req.raw) ||
        "";
      if (!apiKey) {
        return c.json({ error: "ต้องส่ง apiKey เพื่อดึงรายการโมเดล" }, 400);
      }
      const { listProviderModels } = await import("./ai-models-list");
      const result = await listProviderModels({ provider, apiKey });
      return c.json({
        ok: true,
        provider,
        providerLabel: result.providerLabel,
        models: result.models,
        defaultModel: result.defaultModel,
        source: result.source,
        warning: result.error || null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 400);
    }
  });

  api.get("/ai/status", async (c) => {
    const aiAdmin = await getAiAdminSettings().catch(() => ({
      defaultModel: "gemini-3.8-flash",
    }));
    // Resolve X-Ai-Key-Id → vault secret when the user is logged in (AI8).
    let sessionUserId: string | null = null;
    try {
      const { auth } = await import("./auth");
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      sessionUserId = session?.user?.id ? String(session.user.id) : null;
    } catch {
      sessionUserId = null;
    }
    const { resolveRequestAiCredentials, coalesceAiCredentialsWithSharedEnv, isByokOnly } =
      await import("./ai-config");
    let creds = await resolveRequestAiCredentials(c.req.raw, sessionUserId);
    // BYOK-only (env) or user preference mode=byok with no personal key:
    // never surface shared server key as connected/keySource=shared.
    let choiceMode: "server" | "byok" | null = null;
    let userKeySet = false;
    if (sessionUserId) {
      try {
        const { buildAiKeyChoiceStatus } = await import("./ai-key-choice");
        const choice = await buildAiKeyChoiceStatus(sessionUserId);
        choiceMode = choice.mode;
        userKeySet = choice.userKeySet;
      } catch {
        /* ignore */
      }
    }
    const hasPersonalKey =
      Boolean(creds.fromUserVault && creds.apiKey) ||
      Boolean(String(getRequestGeminiKey(c.req.raw) || "").trim());
    const blockSharedForByokChoice =
      (choiceMode === "byok" && !userKeySet && !hasPersonalKey) ||
      (isByokOnly() && !hasPersonalKey);
    if (!blockSharedForByokChoice) {
      creds = coalesceAiCredentialsWithSharedEnv(creds);
    } else {
      // Never surface shared server key as connected in byok mode with no user key.
      creds = {
        ...creds,
        apiKey: hasPersonalKey ? creds.apiKey : "",
        usedSharedEnvFallback: false,
        fromUserVault: hasPersonalKey ? creds.fromUserVault : false,
      };
    }
    let lastTestAt: string | null = null;
    let lastTestOk: boolean | null = null;
    let lastTestCode: string | null = null;
    let lastTestMessage: string | null = null;
    if (creds.fromUserVault && creds.keyId && sessionUserId) {
      try {
        const { getUserAiKey } = await import("./ai-key-vault");
        const row = await getUserAiKey(sessionUserId, creds.keyId);
        if (row) {
          lastTestAt = row.lastTestAt || null;
          lastTestOk =
            typeof row.lastTestOk === "boolean" ? row.lastTestOk : null;
          lastTestCode = row.lastTestCode || null;
          lastTestMessage = row.lastTestMessage || null;
        }
      } catch {
        /* ignore vault meta errors for status */
      }
    }
    const adminDefaultProvider = adminDefaultProviderFromSettings(aiAdmin);
    const { summarizeAiJobsForUser } = await import("./ai-jobs");
    const jobSummary = summarizeAiJobsForUser(sessionUserId);
    const status = geminiStatus({
      requestKey: creds.apiKey,
      requestModel: creds.model,
      requestProvider: creds.provider,
      explicitProvider: requestHasExplicitAiProvider(c.req.raw),
      adminDefaultModel: aiAdmin.defaultModel,
      adminDefaultProvider,
      fromUserVault: Boolean(creds.fromUserVault),
      keyId: creds.keyId || null,
      usedSharedEnvFallback: Boolean(creds.usedSharedEnvFallback),
      lastTestAt,
      lastTestOk,
      lastTestCode,
      lastTestMessage,
      suppressSharedKey: blockSharedForByokChoice,
      jobState: jobSummary.jobState,
    });
    // Never leak filesystem paths on the public status endpoint.
    const { configPath: _drop, ...safe } = status as typeof status & {
      configPath?: string;
    };
    void _drop;
    const limits = await getAppLimits().catch(() => null);
    return c.json({
      ...safe,
      /** F37: empty → hide upgrade CTA (no hardcoded URL). */
      upgradeUrl: resolveUpgradeUrl(limits) || "",
    });
  });

  const postAiConnect = async (c: Parameters<typeof requirePremium>[0] & {
    req: { json: () => Promise<unknown> };
  }) => {
    const denied = await requirePremium(c, PremiumFeature.AiLogin);
    if (denied) return denied;
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        apiKey?: string;
        model?: string;
        provider?: string;
        /** Legacy: persist on server (disabled when BYOK-only) */
        persist?: boolean;
      };
      const provider =
        getAiProvider(body.provider)?.id ||
        getRequestAiProvider(c.req.raw) ||
        "google";
      const key = String(body.apiKey || "").trim();
      const model =
        normalizeProviderModel(provider, body.model) ||
        defaultModelForProvider(provider);

      const minLen = provider === "google" ? 20 : 8;
      if (key && key.length < minLen) {
        const label = getAiProvider(provider)?.label || "AI";
        return c.json({ error: `กรุณาใส่ ${label} API key ที่ถูกต้อง` }, 400);
      }
      if (!key && !model) {
        return c.json({ error: "ส่ง apiKey และ/หรือ model" }, 400);
      }

      if (isByokOnly() || body.persist === false) {
        if (!key && !getRequestGeminiKey(c.req.raw)) {
          return c.json(
            {
              error:
                "ต้องส่ง API key ของคุณ (เก็บในเบราว์เซอร์ ไม่บันทึกลงเซิร์ฟเวอร์)",
            },
            400,
          );
        }
        const effectiveKey = key || getRequestGeminiKey(c.req.raw) || "";
        return c.json({
          ok: true,
          ...geminiStatus({
            requestKey: effectiveKey,
            requestModel: model,
            requestProvider: provider,
          }),
          maskedKey: maskGeminiKey(effectiveKey),
          connected: true,
          byok: true,
        });
      }

      if (provider !== "google") {
        return c.json(
          {
            error:
              "โหมดเซิร์ฟเวอร์รองรับเฉพาะ Gemini — เปิด BYOK หรือใช้ provider=google",
          },
          400,
        );
      }
      const patch: { geminiApiKey?: string; geminiModel?: string } = {};
      if (key) patch.geminiApiKey = key;
      if (model) patch.geminiModel = model;
      if (patch.geminiModel && !patch.geminiApiKey && !getGeminiApiKey()) {
        return c.json({ error: "ต้องเชื่อมต่อ API key ก่อนเปลี่ยนโมเดล" }, 401);
      }
      await writeAiConfig(patch);
      return c.json({ ok: true, ...geminiStatus({ requestProvider: "google" }) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 400);
    }
  };

  api.post("/ai/connect", (c) => postAiConnect(c));
  api.post("/ai/google", (c) => postAiConnect(c));

  const deleteAiConnect = async (c: Parameters<typeof requirePremium>[0]) => {
    // Clearing the shared DB-stored server key is superadmin-only.
    // BYOK mode is a no-op clear (client-side disconnect status only).
    if (!isByokOnly()) {
      const gate = await requireSuperAdmin(c.req.raw);
      if (!gate.ok) return c.json({ error: gate.error }, gate.status);
      await clearGeminiKey();
      await writeAuditLog({
        actorId: gate.userId,
        actorEmail: gate.email,
        action: "ai.clear_server_key",
        detail: { kind: "db-gemini", via: "ai/connect" },
      });
    }
    return c.json({
      ok: true,
      ...geminiStatus(),
      connected: false,
      byok: isByokOnly(),
    });
  };
  api.delete("/ai/google", (c) => deleteAiConnect(c));
  api.delete("/ai/connect", (c) => deleteAiConnect(c));

  async function requireSessionUserId(req: Request): Promise<
    | { ok: true; userId: string }
    | { ok: false; status: 401 | 500; error: string; code?: string }
  > {
    try {
      const { auth } = await import("./auth");
      const session = await auth.api.getSession({ headers: req.headers });
      const userId = session?.user?.id ? String(session.user.id) : "";
      if (!userId) {
        return {
          ok: false,
          status: 401,
          error: "ต้องเข้าสู่ระบบก่อน",
          code: "AUTH_REQUIRED",
        };
      }
      return { ok: true, userId };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, status: 500, error: message };
    }
  }

  /**
   * Key-choice status for settings + attach gate.
   * Shape: { mode, serverKeyAvailable, userKeySet, userKeyHint? }
   * Never includes system/server key material.
   * `userKeyHint` is the masked last-4 of the first saved vault key only.
   */
  api.get("/ai/keys/status", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        {
          error: gate.error,
          // Match other /ai/keys* routes — 401 only means not signed in.
          code: "AI_KEY_UNAUTHORIZED",
        },
        gate.status === 401 ? 401 : gate.status,
      );
    }
    try {
      const { buildAiKeyChoiceStatus } = await import("./ai-key-choice");
      const status = await buildAiKeyChoiceStatus(gate.userId);
      return c.json(status);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_SERVER_ERROR" }, 500);
    }
  });

  /**
   * Update saved mode (server|byok). Optional apiKey/provider/label/model
   * upserts the user's own vault key via existing vault helpers.
   * Body: { mode?, apiKey?, provider?, label?, model?, deleteKey?: true }
   * `deleteKey: true` removes **all** of the user's vault keys (not one row).
   */
  api.put("/ai/keys/status", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        mode?: string;
        apiKey?: string;
        provider?: string;
        label?: string;
        model?: string;
        deleteKey?: boolean;
      };
      const {
        normalizeAiKeyMode,
        setUserAiKeyMode,
        buildAiKeyChoiceStatus,
      } = await import("./ai-key-choice");

      if (body.deleteKey === true) {
        const { listUserAiKeys, deleteUserAiKey } = await import(
          "./ai-key-vault"
        );
        const rows = await listUserAiKeys(gate.userId);
        for (const row of rows) {
          await deleteUserAiKey(gate.userId, row.id);
        }
      }

      const apiKey = String(body.apiKey || "").trim();
      if (apiKey) {
        const provider = String(body.provider || "google").trim() || "google";
        const { validateAiKeyForSave } = await import("./ai-key-test");
        const probe = await validateAiKeyForSave({
          provider,
          apiKey,
          signal: c.req.raw.signal,
        });
        if (!probe.ok) {
          return c.json(
            {
              error: probe.message,
              code: probe.code || "AI_KEY_INVALID",
              ok: false as const,
              provider: probe.provider,
              durationMs: probe.durationMs,
            },
            400,
          );
        }
        const { createUserAiKey, upsertUserAiKey, listUserAiKeys } =
          await import("./ai-key-vault");
        const existing = await listUserAiKeys(gate.userId);
        const label = String(body.label || existing[0]?.label || "").trim();
        const model = String(body.model || existing[0]?.model || "").trim();
        if (existing[0]?.id) {
          await upsertUserAiKey(gate.userId, {
            id: existing[0].id,
            provider,
            label,
            model,
            apiKey,
          });
        } else {
          await createUserAiKey(gate.userId, {
            provider,
            label,
            model,
            apiKey,
          });
        }
      }

      const mode = normalizeAiKeyMode(body.mode);
      if (body.mode != null && body.mode !== "" && !mode) {
        return c.json(
          {
            error: "mode ต้องเป็น server หรือ byok",
            code: "AI_KEY_INVALID_MODE",
          },
          400,
        );
      }
      if (mode) {
        try {
          await setUserAiKeyMode(gate.userId, mode);
        } catch (err) {
          const e = err as Error & { code?: string };
          return c.json(
            {
              error: e.message || String(err),
              code: e.code || "AI_KEY_INVALID_MODE",
            },
            400,
          );
        }
      }

      const status = await buildAiKeyChoiceStatus(gate.userId);
      return c.json(status);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_SERVER_ERROR" }, 500);
    }
  });

  /**
   * Models for the attach-page picker, tagged with source server|byok.
   * Server models only when serverKeyAvailable; BYOK models only for providers
   * the user actually has a saved vault key for (derived from the vault).
   */
  api.get("/ai/keys/models", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    try {
      const {
        buildAiKeyChoiceStatus,
        listAiModelsForChoice,
        listUserAiKeyProviders,
      } = await import("./ai-key-choice");
      const status = await buildAiKeyChoiceStatus(gate.userId);
      const userProviders = await listUserAiKeyProviders(gate.userId);
      const models = listAiModelsForChoice(status, { userProviders });
      return c.json({ models, ...status });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_SERVER_ERROR" }, 500);
    }
  });

  /**
   * Logged-in user: list AI keys stored on server (masked meta only).
   * Never returns plaintext secrets — use X-Ai-Key-Id on AI calls to proxy.
   */
  api.get("/ai/keys", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        {
          error: gate.error,
          code: gate.code || "AUTH_REQUIRED",
        },
        gate.status,
      );
    }
    try {
      const { listUserAiKeysPublic } = await import("./ai-key-vault");
      const entries = await listUserAiKeysPublic(gate.userId);
      return c.json({ entries });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_SERVER_ERROR" }, 500);
    }
  });

  /** Own audit trail (create/test/replace/delete/use) — never includes key values. */
  api.get("/ai/keys/audit", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    try {
      const { listUserAiKeyAudit, isValidUserAiKeyId } = await import(
        "./ai-key-vault"
      );
      const keyId = String(c.req.query("keyId") || "").trim();
      if (keyId && !isValidUserAiKeyId(keyId)) {
        return c.json(
          { error: "id ไม่ถูกต้อง", code: "AI_KEY_INVALID_ID" },
          400,
        );
      }
      const limit = Number(c.req.query("limit") || 50);
      const events = await listUserAiKeyAudit(gate.userId, {
        keyId: keyId || undefined,
        limit,
      });
      return c.json({ events });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_SERVER_ERROR" }, 500);
    }
  });

  /** Live-validate before persist (F30). Rejected keys are never stored. */
  const rejectInvalidAiKey = async (opts: {
    provider: string;
    apiKey: string;
    signal?: AbortSignal;
  }) => {
    const { validateAiKeyForSave } = await import("./ai-key-test");
    const probe = await validateAiKeyForSave({
      provider: opts.provider,
      apiKey: opts.apiKey,
      signal: opts.signal,
    });
    if (probe.ok) return null;
    return {
      error: probe.message,
      code: probe.code || "AI_KEY_INVALID",
      ok: false as const,
      provider: probe.provider,
      durationMs: probe.durationMs,
    };
  };

  /** Create one key (auto-id if omitted). Validates with a live provider probe first. */
  api.post("/ai/keys", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        id?: string;
        provider?: string;
        label?: string;
        model?: string;
        apiKey?: string;
      };
      const apiKey = String(body.apiKey || "").trim();
      const providerRaw = String(body.provider || "google").trim();
      const provider = getAiProvider(providerRaw)?.id;
      if (!provider) {
        return c.json(
          {
            error: "ผู้ให้บริการไม่รองรับ",
            code: "AI_KEY_INVALID_PROVIDER",
          },
          400,
        );
      }
      const minLen = provider === "google" ? 20 : 8;
      if (!apiKey || apiKey.length < minLen) {
        return c.json(
          {
            error: "กรุณาใส่ API key ที่ถูกต้อง",
            code: "AI_KEY_INVALID_VALUE",
          },
          400,
        );
      }
      const rejected = await rejectInvalidAiKey({
        provider,
        apiKey,
        signal: c.req.raw.signal,
      });
      if (rejected) {
        return c.json(rejected, rejected.code === "AI_PROVIDER_TIMEOUT" ? 504 : 400);
      }
      const { createUserAiKey, toPublicAiKey } = await import("./ai-key-vault");
      const saved = await createUserAiKey(gate.userId, {
        id: body.id,
        provider,
        label: String(body.label || "").trim(),
        model: String(body.model || "").trim(),
        apiKey,
      });
      return c.json({ ok: true, entry: toPublicAiKey(saved) }, 201);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code || "")
          : "";
      if (code === "AI_KEY_EXISTS") {
        return c.json(
          { error: "มีคีย์ id นี้แล้ว", code: "AI_KEY_EXISTS" },
          400,
        );
      }
      const message = err instanceof Error ? err.message : String(err);
      if (/id ไม่ถูกต้อง/.test(message)) {
        return c.json({ error: message, code: "AI_KEY_INVALID_ID" }, 400);
      }
      return c.json({ error: message, code: "AI_KEY_MISSING_FIELDS" }, 400);
    }
  });

  /** Upsert one or many keys the user opted to sync (compat with existing clients). */
  api.put("/ai/keys", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        entries?: Array<{
          id?: string;
          provider?: string;
          label?: string;
          model?: string;
          apiKey?: string;
        }>;
        entry?: {
          id?: string;
          provider?: string;
          label?: string;
          model?: string;
          apiKey?: string;
        };
      };
      const rawList = Array.isArray(body.entries)
        ? body.entries
        : body.entry
          ? [body.entry]
          : [];
      if (!rawList.length) {
        return c.json(
          {
            error: "ต้องส่ง entry หรือ entries",
            code: "AI_KEY_MISSING_FIELDS",
          },
          400,
        );
      }
      const normalized = rawList.map((e) => ({
        id: String(e.id || "").trim(),
        provider: String(e.provider || "google").trim(),
        label: String(e.label || "").trim(),
        model: String(e.model || "").trim(),
        apiKey: String(e.apiKey || "").trim(),
      }));
      // Validate every key before writing any — reject does not store.
      for (const e of normalized) {
        const provider = getAiProvider(e.provider)?.id;
        if (!provider) {
          return c.json(
            {
              error: "ผู้ให้บริการไม่รองรับ",
              code: "AI_KEY_INVALID_PROVIDER",
            },
            400,
          );
        }
        e.provider = provider;
        if (!e.apiKey || e.apiKey.length < 8) {
          return c.json(
            {
              error: "กรุณาใส่ API key ที่ถูกต้อง",
              code: "AI_KEY_INVALID_VALUE",
            },
            400,
          );
        }
        const rejected = await rejectInvalidAiKey({
          provider,
          apiKey: e.apiKey,
          signal: c.req.raw.signal,
        });
        if (rejected) {
          return c.json(
            rejected,
            rejected.code === "AI_PROVIDER_TIMEOUT" ? 504 : 400,
          );
        }
      }
      const { upsertUserAiKeys, toPublicAiKey } = await import("./ai-key-vault");
      const saved = await upsertUserAiKeys(gate.userId, normalized);
      return c.json({
        ok: true,
        entries: saved.map((e) => toPublicAiKey(e)),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_MISSING_FIELDS" }, 400);
    }
  });

  /** Test a plaintext key before save (does not persist). */
  api.post("/ai/keys/test", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        provider?: string;
        apiKey?: string;
        timeoutMs?: number;
      };
      const { testAiProviderKey } = await import("./ai-key-test");
      const result = await testAiProviderKey({
        provider: String(body.provider || "google"),
        apiKey: String(body.apiKey || ""),
        timeoutMs: body.timeoutMs,
        signal: c.req.raw.signal,
      });
      return c.json(
        result,
        result.ok
          ? 200
          : result.code === "AI_KEY_TEST_TIMEOUT" ||
              result.code === "AI_PROVIDER_TIMEOUT"
            ? 504
            : 400,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_PROVIDER_ERROR", ok: false }, 400);
    }
  });

  api.get("/ai/keys/:id", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    const id = String(c.req.param("id") || "").trim();
    const { getUserAiKey, isValidUserAiKeyId, toPublicAiKey } = await import(
      "./ai-key-vault"
    );
    if (!isValidUserAiKeyId(id)) {
      return c.json({ error: "id ไม่ถูกต้อง", code: "AI_KEY_INVALID_ID" }, 400);
    }
    const row = await getUserAiKey(gate.userId, id);
    if (!row) {
      return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
    }
    return c.json({ entry: toPublicAiKey(row) });
  });

  /** Replace / rotate the secret (and optional label/model/provider) of a saved key. */
  api.put("/ai/keys/:id", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    const id = String(c.req.param("id") || "").trim();
    const { isValidUserAiKeyId, replaceUserAiKey, toPublicAiKey } = await import(
      "./ai-key-vault"
    );
    if (!isValidUserAiKeyId(id)) {
      return c.json({ error: "id ไม่ถูกต้อง", code: "AI_KEY_INVALID_ID" }, 400);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        apiKey?: string;
        provider?: string;
        label?: string;
        model?: string;
      };
      const apiKey = String(body.apiKey || "").trim();
      if (!apiKey || apiKey.length < 8) {
        return c.json(
          {
            error: "กรุณาใส่ API key ที่ถูกต้อง",
            code: "AI_KEY_INVALID_VALUE",
          },
          400,
        );
      }
      if (body.provider && !getAiProvider(body.provider)) {
        return c.json(
          {
            error: "ผู้ให้บริการไม่รองรับ",
            code: "AI_KEY_INVALID_PROVIDER",
          },
          400,
        );
      }
      // Resolve provider for the probe (body override or existing row).
      const existing = await (async () => {
        const { getUserAiKey } = await import("./ai-key-vault");
        return getUserAiKey(gate.userId, id);
      })();
      if (!existing) {
        return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
      }
      const providerForProbe =
        (body.provider && getAiProvider(body.provider)?.id) ||
        existing.provider ||
        "google";
      const rejected = await rejectInvalidAiKey({
        provider: providerForProbe,
        apiKey,
        signal: c.req.raw.signal,
      });
      if (rejected) {
        return c.json(
          rejected,
          rejected.code === "AI_PROVIDER_TIMEOUT" ? 504 : 400,
        );
      }
      const saved = await replaceUserAiKey(gate.userId, id, {
        apiKey,
        provider: body.provider,
        label: body.label,
        model: body.model,
      });
      if (!saved) {
        return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
      }
      return c.json({ ok: true, entry: toPublicAiKey(saved) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_MISSING_FIELDS" }, 400);
    }
  });

  /** Test a saved vault key; updates last-test status + audit. */
  api.post("/ai/keys/:id/test", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    const id = String(c.req.param("id") || "").trim();
    const {
      getUserAiKey,
      isValidUserAiKeyId,
      updateUserAiKeyTestResult,
      toPublicAiKey,
    } = await import("./ai-key-vault");
    if (!isValidUserAiKeyId(id)) {
      return c.json({ error: "id ไม่ถูกต้อง", code: "AI_KEY_INVALID_ID" }, 400);
    }
    const row = await getUserAiKey(gate.userId, id);
    if (!row) {
      return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      timeoutMs?: number;
    };
    const { testAiProviderKey } = await import("./ai-key-test");
    const result = await testAiProviderKey({
      provider: row.provider,
      apiKey: row.apiKey,
      timeoutMs: body.timeoutMs,
      signal: c.req.raw.signal,
    });
    const updated = await updateUserAiKeyTestResult(gate.userId, id, {
      ok: result.ok,
      code: result.code,
      message: result.message,
    });
    return c.json(
      {
        ...result,
        entry: updated ? toPublicAiKey(updated) : null,
      },
      result.ok
        ? 200
        : result.code === "AI_KEY_TEST_TIMEOUT" ||
            result.code === "AI_PROVIDER_TIMEOUT"
          ? 504
          : 400,
    );
  });

  api.delete("/ai/keys/:id", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    const id = String(c.req.param("id") || "").trim();
    const { deleteUserAiKey, isValidUserAiKeyId } = await import(
      "./ai-key-vault"
    );
    if (!isValidUserAiKeyId(id)) {
      return c.json({ error: "id ไม่ถูกต้อง", code: "AI_KEY_INVALID_ID" }, 400);
    }
    try {
      // Ownership enforced in SQL (userId = session). Other users' ids → 404
      // with no existence leak.
      const removed = await deleteUserAiKey(gate.userId, id);
      if (!removed) {
        return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
      }
      return c.json({ ok: true, removed: true, code: "AI_KEY_DELETED" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_SERVER_ERROR" }, 500);
    }
  });

  // Singular aliases from FIXES.md §9 — operate on one key via ?id= or body.id.
  api.get("/ai/key", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    const { listUserAiKeysPublic, getUserAiKey, toPublicAiKey, isValidUserAiKeyId } =
      await import("./ai-key-vault");
    const id = String(c.req.query("id") || "").trim();
    if (id) {
      if (!isValidUserAiKeyId(id)) {
        return c.json({ error: "id ไม่ถูกต้อง", code: "AI_KEY_INVALID_ID" }, 400);
      }
      const row = await getUserAiKey(gate.userId, id);
      if (!row) {
        return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
      }
      return c.json({ entry: toPublicAiKey(row), connected: true });
    }
    const entries = await listUserAiKeysPublic(gate.userId);
    const entry = entries[0] || null;
    return c.json({
      entry,
      connected: Boolean(entry?.hasKey),
      entries,
    });
  });

  api.put("/ai/key", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        id?: string;
        provider?: string;
        label?: string;
        model?: string;
        apiKey?: string;
      };
      const apiKey = String(body.apiKey || "").trim();
      const provider = getAiProvider(body.provider || "google")?.id;
      if (!provider) {
        return c.json(
          {
            error: "ผู้ให้บริการไม่รองรับ",
            code: "AI_KEY_INVALID_PROVIDER",
          },
          400,
        );
      }
      if (!apiKey || apiKey.length < 8) {
        return c.json(
          {
            error: "กรุณาใส่ API key ที่ถูกต้อง",
            code: "AI_KEY_INVALID_VALUE",
          },
          400,
        );
      }
      const rejected = await rejectInvalidAiKey({
        provider,
        apiKey,
        signal: c.req.raw.signal,
      });
      if (rejected) {
        return c.json(
          rejected,
          rejected.code === "AI_PROVIDER_TIMEOUT" ? 504 : 400,
        );
      }
      const {
        createUserAiKey,
        replaceUserAiKey,
        listUserAiKeys,
        toPublicAiKey,
      } = await import("./ai-key-vault");
      const id = String(body.id || "").trim();
      let saved;
      if (id) {
        saved = await replaceUserAiKey(gate.userId, id, {
          apiKey,
          provider,
          label: body.label,
          model: body.model,
        });
        if (!saved) {
          saved = await createUserAiKey(gate.userId, {
            id,
            provider,
            label: String(body.label || "").trim(),
            model: String(body.model || "").trim(),
            apiKey,
          });
        }
      } else {
        const existing = await listUserAiKeys(gate.userId);
        if (existing[0]) {
          saved = await replaceUserAiKey(gate.userId, existing[0].id, {
            apiKey,
            provider,
            label: body.label,
            model: body.model,
          });
        } else {
          saved = await createUserAiKey(gate.userId, {
            provider,
            label: String(body.label || "").trim(),
            model: String(body.model || "").trim(),
            apiKey,
          });
        }
      }
      if (!saved) {
        return c.json({ error: "บันทึกคีย์ไม่สำเร็จ", code: "AI_KEY_SERVER_ERROR" }, 500);
      }
      return c.json({ ok: true, entry: toPublicAiKey(saved) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message, code: "AI_KEY_MISSING_FIELDS" }, 400);
    }
  });

  api.post("/ai/key/test", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      id?: string;
      provider?: string;
      apiKey?: string;
      timeoutMs?: number;
    };
    const id = String(body.id || c.req.query("id") || "").trim();
    if (id) {
      // Reuse saved-key test path.
      const {
        getUserAiKey,
        isValidUserAiKeyId,
        updateUserAiKeyTestResult,
        toPublicAiKey,
      } = await import("./ai-key-vault");
      if (!isValidUserAiKeyId(id)) {
        return c.json({ error: "id ไม่ถูกต้อง", code: "AI_KEY_INVALID_ID" }, 400);
      }
      const row = await getUserAiKey(gate.userId, id);
      if (!row) {
        return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
      }
      const { testAiProviderKey } = await import("./ai-key-test");
      const result = await testAiProviderKey({
        provider: row.provider,
        apiKey: row.apiKey,
        timeoutMs: body.timeoutMs,
        signal: c.req.raw.signal,
      });
      const updated = await updateUserAiKeyTestResult(gate.userId, id, {
        ok: result.ok,
        code: result.code,
        message: result.message,
      });
      return c.json(
        { ...result, entry: updated ? toPublicAiKey(updated) : null },
        result.ok ? 200 : result.code === "AI_KEY_TEST_TIMEOUT" ? 504 : 400,
      );
    }
    const { testAiProviderKey } = await import("./ai-key-test");
    const result = await testAiProviderKey({
      provider: String(body.provider || "google"),
      apiKey: String(body.apiKey || ""),
      timeoutMs: body.timeoutMs,
      signal: c.req.raw.signal,
    });
    return c.json(
      result,
      result.ok ? 200 : result.code === "AI_KEY_TEST_TIMEOUT" ? 504 : 400,
    );
  });

  api.delete("/ai/key", async (c) => {
    const gate = await requireSessionUserId(c.req.raw);
    if (!gate.ok) {
      return c.json(
        { error: gate.error, code: "AI_KEY_UNAUTHORIZED" },
        gate.status,
      );
    }
    const {
      deleteUserAiKey,
      isValidUserAiKeyId,
      listUserAiKeys,
    } = await import("./ai-key-vault");
    let id = String(c.req.query("id") || "").trim();
    if (!id) {
      const body = (await c.req.json().catch(() => ({}))) as { id?: string };
      id = String(body.id || "").trim();
    }
    if (!id) {
      const entries = await listUserAiKeys(gate.userId);
      id = entries[0]?.id || "";
    }
    if (!id || !isValidUserAiKeyId(id)) {
      return c.json(
        { error: id ? "id ไม่ถูกต้อง" : "ไม่พบคีย์", code: id ? "AI_KEY_INVALID_ID" : "AI_KEY_NOT_FOUND" },
        id ? 400 : 404,
      );
    }
    const removed = await deleteUserAiKey(gate.userId, id);
    if (!removed) {
      return c.json({ error: "ไม่พบคีย์", code: "AI_KEY_NOT_FOUND" }, 404);
    }
    return c.json({ ok: true, removed: true, code: "AI_KEY_DELETED" });
  });

  api.post("/parse", async (c) => {
    try {
      const early = rejectUploadTooLarge(c, { code: FILE_TOO_LARGE });
      if (early) return early;

      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return c.json({ error: "กรุณาอัปโหลดไฟล์ .docx" }, 400);
      }
      const tooLarge = rejectUploadTooLarge(c, {
        fileSize: file.size,
        code: FILE_TOO_LARGE,
      });
      if (tooLarge) return tooLarge;
      if (!hasDocxFilename(file)) {
        return c.json(unsupportedFileTypeBody(), 400);
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      const uploadCheck = await validateDocxUpload(file, buffer);
      if (!uploadCheck.ok) {
        return c.json(unsupportedFileTypeBody(), 400);
      }
      const includeContent =
        String(form.get("includeContent") || "").toLowerCase() === "1" ||
        String(form.get("includeContent") || "").toLowerCase() === "true";

      const parsed = await parseTemplate(buffer);
      const { fields } = parsed;
      const warnings = parsed.warnings || [];

      if (fields.length === 0) {
        return c.json(
          {
            error:
              "ไม่พบตัวแปรในเทมเพลต — เปิดโหมดสร้างเทมเพลตจากเอกสารนี้เพื่อใส่ {{ตัวแปร}} หรือใส่แท็กใน Word แล้วอัปโหลดใหม่",
            code: "NO_VARIABLES",
            suggestTagger: true,
            fields: [],
            filename: file.name,
          },
          400,
        );
      }

      const payload: Record<string, unknown> = {
        filename: file.name,
        fields,
        summary: summarizeFields(fields),
      };
      if (warnings.length) payload.warnings = warnings;

      if (includeContent) {
        const layout = await extractDocumentLayout(buffer);
        payload.layout = layout.blocks;
        payload.content = await extractDocumentText(buffer);
        payload.contentIncluded = true;
      } else {
        payload.contentIncluded = false;
      }

      return c.json(payload);
    } catch (err) {
      const message = formatTemplateError(err);
      return c.json({ error: message.startsWith("อ่านเทมเพลต") ? message : `อ่านเทมเพลตไม่สำเร็จ: ${message}` }, 400);
    }
  });

  api.post("/source-map", async (c) => {
    const denied = await requirePremium(c, PremiumFeature.AiSourceMap);
    if (denied) return denied;

    const wantStream =
      c.req.query("stream") === "1" ||
      (c.req.header("accept") || "").includes("application/x-ndjson");

    // Populated after credential resolve; declared outside try for catch/stream.
    let aiCreds = {
      provider: "",
      apiKey: "",
      model: "",
    } as ResolvedRequestAiCredentials;
    let clientProvider = "";
    let clientKey = "";
    let clientModel = "";
    let choiceSource: "server" | "byok" = "byok";

    try {
      const early = rejectUploadTooLarge(c, { code: FILE_TOO_LARGE });
      if (early) return early;

      const form = await c.req.formData();
      const formKey =
        typeof form.get("geminiApiKey") === "string"
          ? String(form.get("geminiApiKey") || "").trim()
          : typeof form.get("aiApiKey") === "string"
            ? String(form.get("aiApiKey") || "").trim()
            : "";
      const formModel =
        typeof form.get("geminiModel") === "string"
          ? String(form.get("geminiModel") || "").trim()
          : typeof form.get("aiModel") === "string"
            ? String(form.get("aiModel") || "").trim()
            : "";
      const formProvider =
        typeof form.get("aiProvider") === "string"
          ? String(form.get("aiProvider") || "").trim()
          : "";
      const formSource =
        typeof form.get("source") === "string"
          ? String(form.get("source") || "").trim()
          : String(c.req.query("source") || "").trim();
      const routed = await resolveRouteAiCredentials(c.req.raw, {
        formKey,
        formModel,
        formProvider,
        source: formSource || null,
      });
      if (!routed.ok) {
        return c.json(
          { error: routed.error, ...(routed.code ? { code: routed.code } : {}) },
          routed.status,
        );
      }
      aiCreds = routed.creds;
      clientProvider = routed.provider;
      clientKey = routed.apiKey;
      clientModel = routed.model;
      choiceSource = routed.choiceSource;

      const fieldsRaw = form.get("fields");
      if (typeof fieldsRaw !== "string") {
        return c.json({ error: "ต้องส่ง fields เป็น JSON ของฟิลด์เทมเพลต" }, 400);
      }

      let fields: FormField[];
      try {
        const parsed = JSON.parse(fieldsRaw) as unknown;
        if (!Array.isArray(parsed) || parsed.length === 0) {
          return c.json({ error: "fields ต้องเป็นอาร์เรย์ของฟิลด์ที่ไม่ว่าง" }, 400);
        }
        fields = parsed as FormField[];
      } catch {
        return c.json({ error: "fields ต้องเป็น JSON ที่ถูกต้อง" }, 400);
      }

      const seen = new Set<File>();
      const files: File[] = [];
      const pushFile = (val: FormDataEntryValue | null) => {
        if (!(val instanceof File) || seen.has(val)) return;
        seen.add(val);
        files.push(val);
      };
      for (const val of form.getAll("files")) pushFile(val);
      for (const [key, val] of form.entries()) {
        if (key === "files") continue;
        if (key === "file" || key.startsWith("file")) pushFile(val);
      }

      if (files.length === 0) {
        return c.json({ error: "กรุณาแนบไฟล์ต้นทางอย่างน้อย 1 ไฟล์ (.pdf / .docx / รูป)" }, 400);
      }
      if (files.length > MAX_SOURCE_FILES) {
        return c.json({ error: `แนบได้สูงสุด ${MAX_SOURCE_FILES} ไฟล์ต่อครั้ง` }, 400);
      }

      let total = 0;
      for (const f of files) {
        if (f.size <= 0) {
          return c.json({ error: `ไฟล์ ${f.name} ว่างเปล่า` }, 400);
        }
        const tooLarge = rejectUploadTooLarge(c, {
          fileSize: f.size,
          code: FILE_TOO_LARGE,
        });
        if (tooLarge) return tooLarge;
        if (f.size > MAX_SOURCE_FILE_BYTES) {
          return c.json({ error: `ไฟล์ ${f.name} ใหญ่เกิน 25 MB` }, 400);
        }
        total += f.size;
      }
      if (total > MAX_SOURCE_TOTAL_BYTES) {
        return c.json({ error: "ขนาดไฟล์รวมเกิน 40 MB" }, 400);
      }

      const payloads = await Promise.all(
        files.map(async (f) => ({
          buffer: Buffer.from(await f.arrayBuffer()),
          filename: f.name || "source",
          mimeType: f.type,
        })),
      );

      // JSON skeleton must come from the client (Export builder) at send-to-AI time —
      // never invented here on template upload.
      const valuesJsonRaw = form.get("valuesJson");
      if (typeof valuesJsonRaw !== "string" || !valuesJsonRaw.trim()) {
        return c.json(
          {
            error:
              "ต้องส่ง valuesJson ที่สร้างตอนจะส่งให้ AI (รูปแบบเดียวกับ Export JSON)",
          },
          400,
        );
      }
      let skeleton: DocxFormValuesJson;
      try {
        const parsed = JSON.parse(valuesJsonRaw) as DocxFormValuesJson;
        if (!parsed || parsed.format !== "docx-form-values") {
          return c.json(
            { error: "valuesJson ต้องเป็นรูปแบบ docx-form-values" },
            400,
          );
        }
        skeleton = parsed;
      } catch {
        return c.json({ error: "valuesJson ต้องเป็น JSON ที่ถูกต้อง" }, 400);
      }

      type ProgressEvt = {
        type: "log" | "progress" | "result" | "error";
        message?: string;
        step?: number;
        total?: number;
        label?: string;
        error?: string;
        code?: string;
        valuesJson?: DocxFormValuesJson;
        values?: unknown;
        skip?: unknown;
        rowSkip?: unknown;
        extracted?: unknown;
        ai?: unknown;
      };

      const runMap = async (emit: (evt: ProgressEvt) => void | Promise<void>) => {
        const [{ detectKind }, { fillDocxFormValues }, { sourceFilesMeta }] =
          await Promise.all([
            import("./source-extract"),
            import("./ai-fill"),
            import("./source-map"),
          ]);
        const providerLabel =
          getAiProvider(clientProvider)?.label || clientProvider;
        const totalSteps = payloads.length + 2; // prepare*N + AI once + done
        emit({
          type: "log",
          message: `เริ่มแมป ${payloads.length} ไฟล์ · ${providerLabel} · ${clientModel} · ส่งไฟล์ต้นทางให้ AI อ่าน`,
        });
        emit({
          type: "progress",
          step: 0,
          total: totalSteps,
          label: "เตรียมแนบไฟล์ต้นทาง",
        });

        for (let i = 0; i < payloads.length; i += 1) {
          const p = payloads[i];
          const kind = detectKind(p.filename, p.mimeType);
          const kindLabel =
            kind === "image"
              ? "รูป"
              : kind === "pdf"
                ? "PDF"
                : kind === "docx"
                  ? "Word"
                  : "ไฟล์";
          const kb = Math.max(1, Math.round(p.buffer.length / 1024));
          await emit({
            type: "log",
            message: `[${i + 1}/${payloads.length}] แนบ${kindLabel}: ${p.filename} (${kb} KB)`,
          });
          await emit({
            type: "progress",
            step: i + 1,
            total: totalSteps,
            label: `เตรียมแนบ ${i + 1}/${payloads.length}`,
          });
        }

        await emit({
          type: "log",
          message: `ส่งโครง Export JSON + ไฟล์ต้นทางให้ ${providerLabel} กรอกค่า แล้วรอ JSON กลับ (1 ครั้ง)…`,
        });
        await emit({
          type: "progress",
          step: payloads.length + 1,
          total: totalSteps,
          label: "รอ AI อ่านไฟล์แล้วกรอก JSON",
        });

        assertNotAborted(c.req.raw.signal);
        await emit({
          type: "log",
          message: `ส่งไฟล์ต้นทางจริง + Export JSON · ฟิลด์ ${fields.length} ตัว`,
        });
        const { inspectSourceTruncation } = await import("./ai-fill");
        const truncMeta = await inspectSourceTruncation(payloads);
        const valuesJson = await runWithSavedAiKeyAuthFallback(
          aiCreds,
          (effective) =>
            fillDocxFormValues(skeleton, payloads, {
              provider: effective.provider || clientProvider,
              apiKey: effective.apiKey || clientKey,
              model: effective.model || clientModel,
              fields,
              signal: c.req.raw.signal,
            }),
          { allowSharedAuthFallback: choiceSource === "server" },
        );
        const { countFilledValues } = await import("./source-map");
        const fillStats = countFilledValues(valuesJson);
        await emit({
          type: "log",
          message: `ได้ Export JSON ที่ AI กรอกแล้ว — ${summarizeAiValuesJson(valuesJson)}`,
        });
        await emit({
          type: "progress",
          step: totalSteps,
          total: totalSteps,
          label: "พร้อม Import JSON ลงหน้าจอ",
        });

        const warnings: string[] = [];
        if (truncMeta.sourceTruncated) {
          warnings.push(
            "ต้นทางยาวเกินขีดจำกัดบริบท — ข้อมูลช่วงท้ายอาจไม่ครบ",
          );
        }
        if (fillStats.filled === 0) {
          warnings.push(
            "ไม่พบค่าที่ใช้ได้จากเอกสารต้นทาง — ค่าที่กรอกไว้จะไม่ถูกล้าง",
          );
        }

        await emit({
          type: "result",
          valuesJson,
          values: valuesJson.values,
          skip: valuesJson.skip,
          rowSkip: valuesJson.rowSkip,
          extracted: sourceFilesMeta(payloads),
          ai: {
            used: true,
            mode: "export-json-fill-files",
            fillStats,
            sourceTruncated: truncMeta.sourceTruncated,
            truncatedFiles: truncMeta.truncatedFiles,
            relevant: fillStats.filled > 0,
            warnings,
          },
          message:
            fillStats.filled === 0
              ? "ไม่พบค่าที่ใช้ได้จากต้นทาง"
              : "แมปเสร็จ",
        });
      };

      if (!wantStream) {
        let payload: {
          valuesJson: DocxFormValuesJson;
          values: unknown;
          skip: unknown;
          rowSkip: unknown;
          extracted: unknown;
          ai: unknown;
        } | null = null;
        await runMap((evt) => {
          if (evt.type === "result" && evt.valuesJson) {
            payload = {
              valuesJson: evt.valuesJson,
              values: evt.values,
              skip: evt.skip,
              rowSkip: evt.rowSkip,
              extracted: evt.extracted,
              ai: evt.ai,
            };
          }
          if (evt.type === "error") throw new Error(evt.error || "แมปไม่สำเร็จ");
        });
        if (!payload) {
          return c.json({ error: "แมปเอกสารต้นทางไม่สำเร็จ" }, 400);
        }
        return c.json(payload);
      }

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const emit = async (evt: ProgressEvt) => {
            controller.enqueue(encoder.encode(`${JSON.stringify(evt)}\n`));
          };
          try {
            await runMap(emit);
          } catch (err) {
            const { aiProviderErrorJsonBody: mapErr } = await import(
              "./ai-request"
            );
            const body = mapErr(
              err,
              sharedServerKeyErrorOpts(aiCreds, clientProvider),
            );
            const message = body.error;
            const banner = message.startsWith("แมปเอกสารต้นทางไม่สำเร็จ")
              ? message
              : `แมปเอกสารต้นทางไม่สำเร็จ — ${message}`;
            await emit({
              type: "error",
              error: banner,
              message,
              code: body.code,
            });
          } finally {
            controller.close();
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (err) {
      const { aiProviderErrorJsonBody: mapErr } = await import("./ai-request");
      const body = mapErr(
        err,
        sharedServerKeyErrorOpts(aiCreds, clientProvider),
      );
      const message = body.error;
      const banner = message.startsWith("แมปเอกสารต้นทางไม่สำเร็จ")
        ? message
        : `แมปเอกสารต้นทางไม่สำเร็จ — ${message}`;
      return c.json({ error: banner, code: body.code }, 400);
    }
  });

  api.post("/template/tag", async (c) => {
    try {
      const early = rejectUploadTooLarge(c, { code: FILE_TOO_LARGE });
      if (early) return early;

      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return c.json({ error: "กรุณาอัปโหลดไฟล์ .docx" }, 400);
      }
      const tooLarge = rejectUploadTooLarge(c, {
        fileSize: file.size,
        code: FILE_TOO_LARGE,
      });
      if (tooLarge) return tooLarge;
      if (!hasDocxFilename(file)) {
        return c.json(unsupportedFileTypeBody(), 400);
      }

      // Validate package before premium gate so bad files get UNSUPPORTED_FILE_TYPE.
      const buffer = Buffer.from(await file.arrayBuffer());
      const uploadCheck = await validateDocxUpload(file, buffer);
      if (!uploadCheck.ok) {
        return c.json(unsupportedFileTypeBody(), 400);
      }

      const denied = await requirePremium(c, PremiumFeature.TemplateTagger);
      if (denied) return denied;

      const tagger = await import("./template-tagger");
      const replacementsRaw = form.get("replacements");
      let replacements: Parameters<typeof tagger.tagTemplate>[1] = [];
      if (typeof replacementsRaw === "string" && replacementsRaw.trim()) {
        try {
          const parsed = JSON.parse(replacementsRaw) as unknown;
          if (!Array.isArray(parsed)) {
            return c.json({ error: "replacements ต้องเป็นอาร์เรย์" }, 400);
          }
          replacements = parsed as Parameters<typeof tagger.tagTemplate>[1];
        } catch {
          return c.json({ error: "replacements ต้องเป็น JSON ที่ถูกต้อง" }, 400);
        }
      }

      const { assertDocxReadable } = await import("./docx-errors");
      await assertDocxReadable(buffer);
      const result = await tagger.tagTemplate(buffer, replacements);
      const base = file.name.replace(/\.docx$/i, "") || "template";
      const outName = `${base}-tagged.docx`;

      return c.json({
        filename: outName,
        sourceFilename: file.name,
        plainText: result.plainText,
        content: result.content,
        layout: result.layout,
        replacementCount: replacements.length,
        docxBase64: result.buffer.toString("base64"),
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      });
    } catch (err) {
      const message = formatTemplateError(err);
      return c.json(
        {
          error: message.startsWith("แท็กเทมเพลต")
            ? message
            : `แท็กเทมเพลตไม่สำเร็จ: ${message}`,
        },
        400,
      );
    }
  });

  /** AI draft {{tags}} for template tagger — BYOK; free via AiTagDraft. */
  api.post("/template/suggest-tags", async (c) => {
    const {
      getOrCreateRequestId,
      logAiCall,
      aiProviderErrorJsonBody,
      isAiTimeoutError,
      withAiRetry,
      getAiTimeoutMsForPayload,
    } = await import("./ai-request");
    const requestId = getOrCreateRequestId(c.req.raw);
    const startedAt = Date.now();
    let logProvider = "";
    let logModel = "";
    let suggestCreds: ResolvedRequestAiCredentials | null = null;
    try {
      const early = rejectUploadTooLarge(c, { code: FILE_TOO_LARGE });
      if (early) return early;

      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return c.json({ error: "กรุณาอัปโหลดไฟล์ .docx" }, 400);
      }
      const tooLarge = rejectUploadTooLarge(c, {
        fileSize: file.size,
        code: FILE_TOO_LARGE,
      });
      if (tooLarge) return tooLarge;
      if (!hasDocxFilename(file)) {
        return c.json(unsupportedFileTypeBody(), 400);
      }

      // File shape before premium / AI credentials — guests with no key must
      // still get 400 UNSUPPORTED_FILE_TYPE for bad packages (not 401).
      const buffer = Buffer.from(await file.arrayBuffer());
      const uploadCheck = await validateDocxUpload(file, buffer);
      if (!uploadCheck.ok) {
        return c.json(unsupportedFileTypeBody(), 400);
      }

      const denied = await requirePremium(c, PremiumFeature.AiTagDraft);
      if (denied) return denied;

      const formKey =
        typeof form.get("geminiApiKey") === "string"
          ? String(form.get("geminiApiKey") || "").trim()
          : typeof form.get("aiApiKey") === "string"
            ? String(form.get("aiApiKey") || "").trim()
            : "";
      const formModel =
        typeof form.get("geminiModel") === "string"
          ? String(form.get("geminiModel") || "").trim()
          : typeof form.get("aiModel") === "string"
            ? String(form.get("aiModel") || "").trim()
            : "";
      const formProvider =
        typeof form.get("aiProvider") === "string"
          ? String(form.get("aiProvider") || "").trim()
          : "";
      const formSource =
        typeof form.get("source") === "string"
          ? String(form.get("source") || "").trim()
          : String(c.req.query("source") || "").trim();
      const formNameLanguage =
        typeof form.get("nameLanguage") === "string"
          ? String(form.get("nameLanguage") || "").trim()
          : typeof form.get("tagNameLang") === "string"
            ? String(form.get("tagNameLang") || "").trim()
            : "";
      const sessionGate = await requireSessionUserId(c.req.raw);
      const sessionUserId = sessionGate.ok ? sessionGate.userId : null;
      const routed = await resolveRouteAiCredentials(c.req.raw, {
        formKey,
        formModel,
        formProvider,
        source: formSource || null,
      });
      if (!routed.ok) {
        return c.json(
          {
            error: routed.error,
            ...(routed.code ? { code: routed.code } : {}),
          },
          routed.status,
        );
      }
      const {
        creds: resolved,
        provider: clientProvider,
        apiKey: clientKey,
        model: clientModel,
        choiceSource,
      } = routed;
      suggestCreds = resolved;
      logProvider = clientProvider;
      logModel = clientModel;
      logAiCall({
        route: "/api/template/suggest-tags",
        provider: clientProvider,
        model: clientModel,
        requestId,
        outcome: "start",
        phase: "begin",
      });

      const { assertDocxReadable } = await import("./docx-errors");
      await assertDocxReadable(buffer);
      const { parseAiTagNameLanguage, suggestTemplateTags } = await import(
        "./ai-tag-draft"
      );
      const nameLanguage = parseAiTagNameLanguage(formNameLanguage);

      let staffRaw = false;
      try {
        const { auth } = await import("./auth");
        const session = await auth.api.getSession({
          headers: c.req.raw.headers,
        });
        staffRaw = roleIsStaffPaid(
          (session?.user as { role?: string } | undefined)?.role,
        );
      } catch {
        staffRaw = false;
      }

      const payloadBytes = buffer.byteLength;
      const perAttemptTimeoutMs = getAiTimeoutMsForPayload(payloadBytes);

      const runSuggestOnce = async (
        signal: AbortSignal,
        timeoutMs: number,
      ) => {
        const result = await runWithSavedAiKeyAuthFallback(
          resolved,
          (effective) =>
            suggestTemplateTags(buffer, {
              provider: effective.provider || clientProvider,
              apiKey: effective.apiKey || clientKey,
              model: effective.model || clientModel,
              filename: file.name,
              nameLanguage,
              signal,
              timeoutMs,
            }),
          { allowSharedAuthFallback: choiceSource === "server" },
        );
        const warnings: string[] = [];
        if (result.plainText.length > 0 && result.suggestions.length === 0) {
          warnings.push(
            "AI ไม่เสนอแท็กที่ผ่านการตรวจสอบ — ลองตรวจเอกสารหรือใส่แท็กเอง",
          );
        }
        return {
          suggestions: result.suggestions,
          count: result.suggestions.length,
          plainText: result.plainText,
          ...(warnings.length ? { warnings } : {}),
          ...(staffRaw
            ? { rawAi: result.rawAi, rawText: result.rawText }
            : {}),
          provider: clientProvider,
          model: clientModel,
          nameLanguage,
        };
      };

      const runSuggest = (outer?: AbortSignal) =>
        withAiRetry(
          (signal, _attempt, timeoutMs) =>
            runSuggestOnce(signal, timeoutMs),
          {
            signal: outer,
            payloadBytes,
            timeoutMs: perAttemptTimeoutMs,
            route: "/api/template/suggest-tags",
            provider: clientProvider,
            model: clientModel,
            requestId,
          },
        );

      const wantAsync =
        c.req.query("async") === "1" ||
        String(form.get("async") || "").trim() === "1";

      if (wantAsync) {
        const { startAiJob } = await import("./ai-jobs");
        const job = startAiJob({
          kind: "suggest-tags",
          ownerUserId: sessionUserId,
          run: async (emit, signal) => {
            emit({
              step: 1,
              total: 2,
              message: "กำลังส่งเอกสารให้ AI อ่าน…",
            });
            try {
              const payload = await runSuggest(signal);
              emit({ step: 2, total: 2, message: "เสร็จแล้ว" });
              logAiCall({
                route: "/api/template/suggest-tags",
                provider: clientProvider,
                model: clientModel,
                requestId,
                durationMs: Date.now() - startedAt,
                outcome: "ok",
                phase: "finish",
              });
              return payload;
            } catch (err) {
              const body = aiProviderErrorJsonBody(
                err,
                sharedServerKeyErrorOpts(resolved, clientProvider),
              );
              logAiCall({
                route: "/api/template/suggest-tags",
                provider: clientProvider,
                model: clientModel,
                requestId,
                durationMs: Date.now() - startedAt,
                errorClass: body.code,
                outcome: isAiTimeoutError(err) ? "timeout" : "error",
                phase: "finish",
              });
              const e = new Error(body.error) as Error & { code?: string };
              e.code = body.code;
              throw e;
            }
          },
        });
        return c.json(
          { ok: true, jobId: job.id, status: job.status, pollUrl: `/api/ai/jobs/${job.id}` },
          202,
        );
      }

      const payload = await runSuggest(c.req.raw.signal);
      logAiCall({
        route: "/api/template/suggest-tags",
        provider: clientProvider,
        model: clientModel,
        requestId,
        durationMs: Date.now() - startedAt,
        outcome: "ok",
        phase: "finish",
      });
      return c.json(payload);
    } catch (err) {
      const body = aiProviderErrorJsonBody(
        err,
        suggestCreds
          ? sharedServerKeyErrorOpts(suggestCreds, logProvider)
          : undefined,
      );
      logAiCall({
        route: "/api/template/suggest-tags",
        provider: logProvider || null,
        model: logModel || null,
        requestId,
        durationMs: Date.now() - startedAt,
        errorClass: body.code,
        outcome: isAiTimeoutError(err) ? "timeout" : "error",
        phase: "finish",
      });
      return c.json(
        {
          ...body,
          error:
            body.code === "AI_TIMEOUT"
              ? body.error
              : `AI ดราฟตัวแปรไม่สำเร็จ: ${body.error}`,
        },
        isAiTimeoutError(err) ? 504 : 400,
      );
    }
  });

  /**
   * One source pack → AI map to JSON per template schema (no document fill).
   * Form: files (sources×M), schemas = JSON [{ id, filename, fields }]
   */
  api.post("/batch-from-source", async (c) => {
    const denied = await requirePremium(c, PremiumFeature.BatchFill);
    if (denied) return denied;

    const {
      getOrCreateRequestId,
      logAiCall,
      aiProviderErrorJsonBody,
      isAiTimeoutError,
    } = await import("./ai-request");
    const requestId = getOrCreateRequestId(c.req.raw);
    const startedAt = Date.now();
    let logProvider = "";
    let logModel = "";
    let batchCreds: ResolvedRequestAiCredentials | null = null;

    try {
      const early = rejectUploadTooLarge(c, { code: FILE_TOO_LARGE });
      if (early) return early;

      const form = await c.req.formData();
      const formKey =
        typeof form.get("geminiApiKey") === "string"
          ? String(form.get("geminiApiKey") || "").trim()
          : typeof form.get("aiApiKey") === "string"
            ? String(form.get("aiApiKey") || "").trim()
            : "";
      const formModel =
        typeof form.get("geminiModel") === "string"
          ? String(form.get("geminiModel") || "").trim()
          : typeof form.get("aiModel") === "string"
            ? String(form.get("aiModel") || "").trim()
            : "";
      const formProvider =
        typeof form.get("aiProvider") === "string"
          ? String(form.get("aiProvider") || "").trim()
          : "";
      const formSource =
        typeof form.get("source") === "string"
          ? String(form.get("source") || "").trim()
          : String(c.req.query("source") || "").trim();
      const routed = await resolveRouteAiCredentials(c.req.raw, {
        formKey,
        formModel,
        formProvider,
        source: formSource || null,
      });
      if (!routed.ok) {
        return c.json(
          { error: routed.error, ...(routed.code ? { code: routed.code } : {}) },
          routed.status,
        );
      }
      const {
        creds: headerCreds,
        provider: clientProvider,
        apiKey: clientKey,
        model: clientModel,
        choiceSource: batchChoiceSource,
      } = routed;
      batchCreds = headerCreds;
      logProvider = clientProvider;
      logModel = clientModel;
      logAiCall({
        route: "/api/batch-from-source",
        provider: clientProvider,
        model: clientModel,
        requestId,
        outcome: "start",
        phase: "begin",
      });

      const schemasRaw = form.get("schemas");
      if (typeof schemasRaw !== "string") {
        return c.json(
          {
            error:
              "ต้องส่ง schemas เป็น JSON ของแต่ละเทมเพลต [{ id, filename, fields }]",
          },
          400,
        );
      }

      type SchemaItem = {
        id?: string;
        filename?: string;
        fields?: FormField[];
        /** Prefer client Export-JSON skeleton when present */
        valuesJson?: DocxFormValuesJson;
      };
      let schemas: SchemaItem[];
      try {
        const parsed = JSON.parse(schemasRaw) as unknown;
        if (!Array.isArray(parsed) || !parsed.length) {
          return c.json({ error: "schemas ต้องเป็นอาร์เรย์ที่ไม่ว่าง" }, 400);
        }
        schemas = parsed as SchemaItem[];
      } catch {
        return c.json({ error: "schemas ต้องเป็น JSON ที่ถูกต้อง" }, 400);
      }
      {
        const ent = await resolveEntitlement(c.req.raw);
        const maxT = ent.maxMultiTemplates;
        if (schemas.length > maxT) {
          const paidCap =
            (await getAppLimits().catch(() => null))?.paidMaxMulti ?? 10;
          return c.json(
            {
              error: ent.paid
                ? `แมปได้ไม่เกิน ${maxT} เทมเพลตต่อครั้ง (จ่ายแล้ว)`
                : `บัญชีฟรีแมปได้ไม่เกิน ${maxT} เทมเพลตต่อครั้ง — จ่ายแล้วได้ถึง ${paidCap}`,
            },
            400,
          );
        }
      }

      const seenS = new Set<File>();
      const sources: File[] = [];
      const pushSource = (val: FormDataEntryValue | null) => {
        if (!(val instanceof File) || seenS.has(val)) return;
        seenS.add(val);
        sources.push(val);
      };
      for (const val of form.getAll("files")) pushSource(val);
      for (const [key, val] of form.entries()) {
        if (key === "files" || key === "schemas") continue;
        if (key === "geminiApiKey" || key === "geminiModel") continue;
        pushSource(val);
      }
      if (!sources.length) {
        return c.json({ error: "ต้องแนบเอกสารต้นทางอย่างน้อย 1 ไฟล์" }, 400);
      }

      let totalBytes = 0;
      for (const f of sources) {
        const tooLarge = rejectUploadTooLarge(c, {
          fileSize: f.size,
          code: FILE_TOO_LARGE,
        });
        if (tooLarge) return tooLarge;
        if (f.size > MAX_SOURCE_FILE_BYTES) {
          return c.json({ error: `ไฟล์ต้นทางใหญ่เกินไป: ${f.name}` }, 400);
        }
        totalBytes += f.size;
      }
      if (totalBytes > MAX_SOURCE_TOTAL_BYTES) {
        return c.json({ error: "รวมขนาดไฟล์ต้นทางใหญ่เกินไป" }, 400);
      }

      const payloads = await Promise.all(
        sources.map(async (f) => ({
          buffer: Buffer.from(await f.arrayBuffer()),
          filename: f.name || "source",
          mimeType: f.type,
        })),
      );

      const wantStream =
        c.req.query("stream") === "1" ||
        (c.req.header("accept") || "").includes("application/x-ndjson");
      const abortSignal = c.req.raw.signal;

      type BatchMapItem = {
        id: string | null;
        filename: string;
        ok: boolean;
        error?: string;
        fieldCount?: number;
        suggestions?: number;
        /** Same format as Export JSON / Import JSON */
        valuesJson?: DocxFormValuesJson;
      };
      type BatchEvt =
        | { type: "log"; message: string }
        | { type: "progress"; step: number; total: number; label: string }
        | {
            type: "batch-result";
            ok: boolean;
            mapped: number;
            total: number;
            results: BatchMapItem[];
            extracted: unknown;
            message?: string;
          }
        | { type: "error"; error: string; message?: string; code?: string };

      const runBatch = async (emit: (evt: BatchEvt) => void | Promise<void>) => {
        const [{ detectKind }, { fillDocxFormValuesBatch }, { sourceFilesMeta }] =
          await Promise.all([
            import("./source-extract"),
            import("./ai-fill"),
            import("./source-map"),
          ]);
        // prepare*N + 1 AI batch (N separate JSONs + source files once) + done
        const totalSteps = payloads.length + 2;
        const providerLabel =
          getAiProvider(clientProvider)?.label || clientProvider;
        await emit({
          type: "log",
          message: `เริ่มแมปหลายเทมเพลต · ต้นทาง ${payloads.length} ไฟล์ · เทมเพลต ${schemas.length} · ${providerLabel} · ${clientModel}`,
        });
        await emit({
          type: "log",
          message: `จะส่ง Export JSON แยกต่อเทมเพลต + ไฟล์ต้นทางให้ AI อ่าน`,
        });
        await emit({
          type: "progress",
          step: 0,
          total: totalSteps,
          label: "เตรียมแนบไฟล์ต้นทาง",
        });

        assertNotAborted(abortSignal);
        for (let i = 0; i < payloads.length; i += 1) {
          assertNotAborted(abortSignal);
          const p = payloads[i];
          const kind = detectKind(p.filename, p.mimeType);
          const kindLabel =
            kind === "image"
              ? "รูป"
              : kind === "pdf"
                ? "PDF"
                : kind === "docx"
                  ? "Word"
                  : "ไฟล์";
          const kb = Math.max(1, Math.round(p.buffer.length / 1024));
          await emit({
            type: "log",
            message: `[ต้นทาง ${i + 1}/${payloads.length}] แนบ${kindLabel}: ${p.filename} (${kb} KB)`,
          });
          await emit({
            type: "progress",
            step: i + 1,
            total: totalSteps,
            label: `เตรียมแนบ ${i + 1}/${payloads.length}`,
          });
        }

        const results: BatchMapItem[] = [];
        const fillItems: {
          id: string;
          filename: string;
          skeleton: DocxFormValuesJson;
          fields: FormField[];
        }[] = [];

        for (let i = 0; i < schemas.length; i += 1) {
          const schema = schemas[i];
          const name = String(
            schema.valuesJson?.template ||
              schema.filename ||
              `template-${i + 1}.docx`,
          );
          const id =
            schema.id != null && String(schema.id)
              ? String(schema.id)
              : `schema-${i}`;
          const templateFields = Array.isArray(schema.fields)
            ? (schema.fields as FormField[])
            : [];
          const skeleton =
            schema.valuesJson && schema.valuesJson.format === "docx-form-values"
              ? schema.valuesJson
              : null;
          if (!skeleton) {
            results.push({
              id,
              filename: name,
              ok: false,
              error:
                "ต้องส่ง valuesJson ที่สร้างตอนจะส่งให้ AI (รูปแบบ Export JSON) — ไม่สร้างตอนโหลดไฟล์",
            });
            await emit({
              type: "log",
              message: `  ✗ ${name}: ไม่มีโครง Export JSON จากไคลเอนต์`,
            });
            continue;
          }
          if (!templateFields.length) {
            results.push({
              id,
              filename: name,
              ok: false,
              error: "ไม่มี fields ของเทมเพลตสำหรับแมป",
            });
            await emit({
              type: "log",
              message: `  ✗ ${name}: schemas.fields ว่าง`,
            });
            continue;
          }
          fillItems.push({
            id,
            filename: name,
            skeleton,
            fields: templateFields,
          });
          await emit({
            type: "log",
            message: `เตรียม Export JSON แยก #${fillItems.length}: 「${name}」 · ฟิลด์ ${templateFields.length} ตัว`,
          });
        }

        if (fillItems.length) {
          assertNotAborted(abortSignal);
          const names = fillItems.map((t) => t.filename).join(", ");
          await emit({
            type: "log",
            message:
              fillItems.length === 1
                ? `ส่งโครง Export JSON + ไฟล์ต้นทางให้ AI กรอก (รอบเดียว)`
                : `ส่งชุด Export JSON ${fillItems.length} ไฟล์แยก + ไฟล์ต้นทางจริง ให้ AI รอบเดียว · ${names}`,
          });
          await emit({
            type: "progress",
            step: payloads.length,
            total: totalSteps,
            label:
              fillItems.length === 1
                ? `AI อ่านไฟล์แล้วกรอก — ${fillItems[0].filename}`
                : `AI อ่านไฟล์แล้วกรอก Export JSON ${fillItems.length} ชุด`,
          });

          try {
            const filled = await runWithSavedAiKeyAuthFallback(
              headerCreds,
              (effective) =>
                fillDocxFormValuesBatch(fillItems, payloads, {
                  provider: effective.provider || clientProvider,
                  apiKey: effective.apiKey || clientKey,
                  model: effective.model || clientModel,
                  signal: abortSignal,
                }),
              { allowSharedAuthFallback: batchChoiceSource === "server" },
            );
            for (const item of filled) {
              results.push({
                id: item.id,
                filename: item.filename,
                ok: true,
                fieldCount: item.valuesJson.fields?.length || 0,
                suggestions: Object.keys(item.valuesJson.values || {}).length,
                valuesJson: item.valuesJson,
              });
              await emit({
                type: "log",
                message: `  ✓ ${item.filename}: ${summarizeAiValuesJson(item.valuesJson)}`,
              });
            }
          } catch (err) {
            // Timeouts / auth failures must surface as route-level errors
            // (not silent per-template failures) so the UI can stop spinning.
            if (isAiTimeoutError(err)) throw err;
            const hay =
              err instanceof Error ? err.message : String(err || "");
            if (/API key|หมดอายุ|สิทธิ์ไม่ถูกต้อง|Authentication|unauthorized/i.test(hay)) {
              throw err;
            }
            const error = formatTemplateError(err);
            for (const item of fillItems) {
              if (results.some((r) => r.id === item.id && r.ok)) continue;
              results.push({
                id: item.id,
                filename: item.filename,
                ok: false,
                error,
              });
            }
            await emit({
              type: "log",
              message: `  ✗ ชุด Export JSON: ${error}`,
            });
          }
        }

        const okCount = results.filter((r) => r.ok).length;
        await emit({
          type: "progress",
          step: totalSteps,
          total: totalSteps,
          label: `เสร็จ ${okCount}/${results.length} เทมเพลต`,
        });
        if (!okCount) {
          const reasons = results
            .map((r) => `${r.filename}: ${r.error || "ไม่ทราบสาเหตุ"}`)
            .slice(0, 4)
            .join(" · ");
          await emit({
            type: "error",
            error: `แมป JSON ไม่สำเร็จทุกไฟล์ — ${reasons}`,
            message: reasons,
          });
          return;
        }
        await emit({
          type: "batch-result",
          ok: true,
          mapped: okCount,
          total: results.length,
          results,
          extracted: sourceFilesMeta(payloads),
          message: `แมปเสร็จ ${okCount}/${results.length} เทมเพลต — พร้อม Import ลงจอ`,
        });
      };

      if (!wantStream) {
        const box: {
          payload: Extract<BatchEvt, { type: "batch-result" }> | null;
          error: string | null;
          errorCode: string | null;
        } = { payload: null, error: null, errorCode: null };
        try {
          await runBatch((evt) => {
            if (evt.type === "batch-result") box.payload = evt;
            if (evt.type === "error") box.error = evt.error;
          });
        } catch (err) {
          const body = aiProviderErrorJsonBody(
            err,
            sharedServerKeyErrorOpts(headerCreds, clientProvider),
          );
          box.error = body.error;
          box.errorCode = body.code;
        }
        if (box.error || !box.payload) {
          logAiCall({
            route: "/api/batch-from-source",
            provider: clientProvider,
            model: clientModel,
            requestId,
            durationMs: Date.now() - startedAt,
            errorClass: box.errorCode || "AI_PROVIDER_ERROR",
            outcome: box.errorCode === "AI_TIMEOUT" ? "timeout" : "error",
            phase: "finish",
          });
          return c.json(
            {
              error: box.error || "แมปหลายเทมเพลตไม่สำเร็จ",
              code: box.errorCode || "AI_PROVIDER_ERROR",
            },
            box.errorCode === "AI_TIMEOUT" ? 504 : 400,
          );
        }
        logAiCall({
          route: "/api/batch-from-source",
          provider: clientProvider,
          model: clientModel,
          requestId,
          durationMs: Date.now() - startedAt,
          outcome: "ok",
          phase: "finish",
        });
        return c.json({
          ok: true,
          mapped: box.payload.mapped,
          total: box.payload.total,
          results: box.payload.results,
          extracted: box.payload.extracted,
        });
      }

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const emit = async (evt: BatchEvt) => {
            controller.enqueue(encoder.encode(`${JSON.stringify(evt)}\n`));
          };
          try {
            await runBatch(emit);
            logAiCall({
              route: "/api/batch-from-source",
              provider: clientProvider,
              model: clientModel,
              requestId,
              durationMs: Date.now() - startedAt,
              outcome: "ok",
              phase: "finish",
            });
          } catch (err) {
            const body = aiProviderErrorJsonBody(
              err,
              sharedServerKeyErrorOpts(headerCreds, clientProvider),
            );
            const message = body.error;
            const cancelled =
              (err instanceof Error && err.name === "AbortError") ||
              /ยกเลิกโดยผู้ใช้/i.test(message);
            logAiCall({
              route: "/api/batch-from-source",
              provider: clientProvider,
              model: clientModel,
              requestId,
              durationMs: Date.now() - startedAt,
              errorClass: cancelled ? "ABORTED" : body.code,
              outcome: isAiTimeoutError(err) ? "timeout" : "error",
              phase: "finish",
            });
            await emit({
              type: "error",
              error: cancelled
                ? "ยกเลิกโดยผู้ใช้"
                : body.code === "AI_TIMEOUT"
                  ? body.error
                  : `แมปหลายเทมเพลตไม่สำเร็จ: ${message}`,
              message,
              code: cancelled ? undefined : body.code,
            });
          } finally {
            controller.close();
          }
        },
        cancel() {
          /* client aborted */
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-cache",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (err) {
      const body = aiProviderErrorJsonBody(
        err,
        batchCreds
          ? sharedServerKeyErrorOpts(batchCreds, logProvider)
          : undefined,
      );
      logAiCall({
        route: "/api/batch-from-source",
        provider: logProvider || null,
        model: logModel || null,
        requestId,
        durationMs: Date.now() - startedAt,
        errorClass: body.code,
        outcome: isAiTimeoutError(err) ? "timeout" : "error",
        phase: "finish",
      });
      return c.json(
        {
          error:
            body.code === "AI_TIMEOUT"
              ? body.error
              : `แมปหลายเทมเพลตไม่สำเร็จ: ${body.error}`,
          code: body.code,
        },
        isAiTimeoutError(err) ? 504 : 400,
      );
    }
  });

  /**
   * Fill many templates from client-side form values → ZIP.
   * No AI. Form: templates (docx×N), items = JSON [{ filename, values }]
   */
  api.post("/batch-fill", async (c) => {
    try {
      const early = rejectUploadTooLarge(c, { code: "BATCH_FILL_TOO_LARGE" });
      if (early) return early;

      const form = await c.req.formData();
      const templates: File[] = [];
      const seenT = new Set<File>();
      for (const val of form.getAll("templates")) {
        if (val instanceof File && !seenT.has(val)) {
          seenT.add(val);
          templates.push(val);
        }
      }
      if (!templates.length) {
        return c.json(
          {
            error: "ต้องส่งเทมเพลต .docx อย่างน้อย 1 ไฟล์",
            code: "BATCH_FILL_MISSING_TEMPLATES",
          },
          400,
        );
      }

      // Validate every template package before premium / fill work.
      const templateBuffers: Buffer[] = [];
      for (const tmpl of templates) {
        const tooLarge = rejectUploadTooLarge(c, {
          fileSize: tmpl.size,
          code: "BATCH_FILL_TOO_LARGE",
        });
        if (tooLarge) return tooLarge;
        const buffer = Buffer.from(await tmpl.arrayBuffer());
        const uploadCheck = await validateDocxUpload(tmpl, buffer);
        if (!uploadCheck.ok) {
          return c.json(unsupportedFileTypeBody(), 400);
        }
        templateBuffers.push(buffer);
      }

      const denied = await requirePremium(c, PremiumFeature.BatchFill);
      if (denied) return denied;

      {
        const ent = await resolveEntitlement(c.req.raw);
        const maxT = ent.maxMultiTemplates;
        if (templates.length > maxT) {
          const paidCap =
            (await getAppLimits().catch(() => null))?.paidMaxMulti ?? 10;
          return c.json(
            {
              error: ent.paid
                ? `สร้างได้ไม่เกิน ${maxT} ไฟล์ต่อครั้ง (จ่ายแล้ว)`
                : `บัญชีฟรีสร้างได้ไม่เกิน ${maxT} ไฟล์ต่อครั้ง — จ่ายแล้วได้ถึง ${paidCap}`,
              code: "BATCH_FILL_LIMIT",
            },
            400,
          );
        }
      }

      const itemsRaw = form.get("items");
      if (typeof itemsRaw !== "string") {
        return c.json(
          {
            error: "ต้องส่ง items เป็น JSON [{ filename, values }]",
            code: "BATCH_FILL_MISSING_ITEMS",
          },
          400,
        );
      }
      type FillItem = {
        filename?: string;
        values?: Record<string, unknown>;
        skip?: Record<string, boolean>;
        rowSkip?: Record<string, Record<string, boolean>[]>;
      };
      let items: FillItem[];
      try {
        const parsed = JSON.parse(itemsRaw) as unknown;
        if (!Array.isArray(parsed) || parsed.length !== templates.length) {
          return c.json(
            {
              error: "จำนวน items ต้องเท่ากับจำนวนเทมเพลต",
              code: "BATCH_FILL_BAD_ITEMS",
            },
            400,
          );
        }
        items = parsed as FillItem[];
      } catch {
        return c.json(
          { error: "items ต้องเป็น JSON ที่ถูกต้อง", code: "BATCH_FILL_BAD_ITEMS" },
          400,
        );
      }

      type BatchFillResult = {
        filename: string;
        ok: boolean;
        error?: string;
        filledName?: string;
      };
      const results: BatchFillResult[] = [];
      const { default: JSZip } = await import("jszip");
      const zip = new JSZip();
      const usedNames = new Set<string>();

      for (let i = 0; i < templates.length; i += 1) {
        const tmpl = templates[i];
        const name = tmpl.name || items[i]?.filename || `template-${i + 1}.docx`;
        try {
          const values = items[i]?.values;
          if (!values || typeof values !== "object") {
            results.push({
              filename: name,
              ok: false,
              error: "ไม่มี values สำหรับเทมเพลตนี้",
            });
            continue;
          }
          const buffer = templateBuffers[i];
          const skip = items[i]?.skip;
          const rowSkip = items[i]?.rowSkip;
          let fillValues = values;
          if (
            (skip && typeof skip === "object") ||
            (rowSkip && typeof rowSkip === "object")
          ) {
            const { toFillValues } = await import("./source-map");
            const parsed = await parseTemplate(buffer);
            fillValues = toFillValues(
              parsed.fields,
              values,
              skip && typeof skip === "object" ? skip : {},
              rowSkip && typeof rowSkip === "object" ? rowSkip : {},
            );
          } else {
            // Empty loop tables are allowed — missing list keys become [].
            const parsed = await parseTemplate(buffer);
            for (const f of parsed.fields) {
              if (f.type === "list" && fillValues[f.name] == null) {
                fillValues[f.name] = [];
              }
            }
          }
          const attachments = await readFillImages(form, `image:${i}:`, skip || {});
          if ("error" in attachments) {
            results.push({ filename: name, ok: false, error: attachments.error });
            continue;
          }
          const out = await fillTemplate({
            template: buffer,
            values: fillValues,
            images: attachments.images,
          });
          const filledName = uniqueFilledName(name, usedNames);
          zip.file(filledName, out);
          results.push({ filename: name, ok: true, filledName });
        } catch (err) {
          results.push({
            filename: name,
            ok: false,
            error: formatTemplateError(err),
          });
        }
      }

      const okCount = results.filter((r) => r.ok).length;
      if (!okCount) {
        const reasons = results
          .map((r) => `${r.filename}: ${r.error || "ไม่ทราบสาเหตุ"}`)
          .slice(0, 4)
          .join(" · ");
        return c.json(
          {
            error: `สร้างเอกสารไม่สำเร็จทุกไฟล์ — ${reasons}`,
            code: "BATCH_FILL_FAILED",
            results,
          },
          400,
        );
      }

      if (Object.keys(zip.files).length !== okCount) {
        return c.json(
          { error: "จำนวนเอกสารใน ZIP ไม่ครบ กรุณาลองใหม่", code: "BATCH_FILL_FAILED" },
          500,
        );
      }
      const zipBuf = Buffer.from(
        await zip.generateAsync({
          type: "nodebuffer",
          compression: "DEFLATE",
          compressionOptions: { level: 6 },
        }),
      );
      return c.json({
        ok: true,
        results,
        zipBase64: zipBuf.toString("base64"),
        zipName: `docx-form-batch-${okCount}files.zip`,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json(
        {
          error: `สร้างหลายเอกสารไม่สำเร็จ: ${message}`,
          code: "BATCH_FILL_FAILED",
        },
        400,
      );
    }
  });

  api.post("/fill", async (c) => {
    try {
      const early = rejectUploadTooLarge(c, { code: FILE_TOO_LARGE });
      if (early) return early;

      const form = await c.req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return c.json(
          { error: "กรุณาส่งไฟล์เทมเพลต .docx", code: "FILL_MISSING_FILE" },
          400,
        );
      }
      const tooLarge = rejectUploadTooLarge(c, {
        fileSize: file.size,
        code: FILE_TOO_LARGE,
      });
      if (tooLarge) return tooLarge;
      if (!hasDocxFilename(file)) {
        return c.json(unsupportedFileTypeBody(), 400);
      }

      const valuesRaw = form.get("values");
      if (typeof valuesRaw !== "string") {
        return c.json(
          {
            error: "ต้องส่งค่า values เป็น JSON",
            code: "FILL_MISSING_VALUES",
          },
          400,
        );
      }

      let values: Record<string, unknown>;
      try {
        values = JSON.parse(valuesRaw) as Record<string, unknown>;
      } catch {
        return c.json(
          { error: "values ต้องเป็น JSON ที่ถูกต้อง", code: "FILL_BAD_JSON" },
          400,
        );
      }

      /**
       * Optional skip maps (docx-form-values style). When present, the server
       * applies toFillValues so skipped scalars become "" and skipped / empty
       * loop tables become [] — leftover {{tags}} are removed by the engine.
       * Existing clients that already send pre-transformed values may omit these.
       */
      let skip: Record<string, boolean> = {};
      let rowSkip: Record<string, Record<string, boolean>[]> = {};
      const skipRaw = form.get("skip");
      if (typeof skipRaw === "string" && skipRaw.trim()) {
        try {
          const parsed = JSON.parse(skipRaw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            skip = parsed as Record<string, boolean>;
          }
        } catch {
          return c.json(
            { error: "skip ต้องเป็น JSON object", code: "FILL_BAD_SKIP" },
            400,
          );
        }
      }
      const rowSkipRaw = form.get("rowSkip");
      if (typeof rowSkipRaw === "string" && rowSkipRaw.trim()) {
        try {
          const parsed = JSON.parse(rowSkipRaw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            rowSkip = parsed as Record<string, Record<string, boolean>[]>;
          }
        } catch {
          return c.json(
            {
              error: "rowSkip ต้องเป็น JSON object",
              code: "FILL_BAD_ROW_SKIP",
            },
            400,
          );
        }
      }

      const attachments = await readFillImages(form, "image:", skip);
      if ("error" in attachments) return c.json(attachments, 400);

      const template = Buffer.from(await file.arrayBuffer());
      const uploadCheck = await validateDocxUpload(file, template);
      if (!uploadCheck.ok) {
        return c.json(unsupportedFileTypeBody(), 400);
      }
      const parsed = await parseTemplate(template);
      const hasSkipMaps = form.has("skip") || form.has("rowSkip");
      // Always run through toFillValues when skip maps are present so empty
      // loop tables ([]) and skipped fields render cleanly with no leftover tags.
      // When skip maps are absent, keep legacy behaviour (client pre-transformed
      // values) but still normalise empty arrays for list fields found in the
      // template so generating with [] is never rejected.
      const { toFillValues } = await import("./source-map");
      let fillValues = values;
      if (hasSkipMaps) {
        fillValues = toFillValues(parsed.fields, values, skip, rowSkip);
      } else {
        // Honour empty loop tables already in values (Frontend may send []).
        for (const f of parsed.fields) {
          if (f.type !== "list") continue;
          const v = values[f.name];
          if (v == null) {
            // Missing list key → treat as empty loop (no leftover tags).
            values[f.name] = [];
          } else if (!Array.isArray(v)) {
            return c.json(
              {
                error: `ฟิลด์ลิสต์「${f.name}」ต้องเป็นอาร์เรย์ (ว่างได้เมื่อข้าม)`,
                code: "FILL_LIST_NOT_ARRAY",
              },
              400,
            );
          }
        }
        fillValues = values;
      }

      const out = await fillTemplate({
        template,
        values: fillValues,
        images: attachments.images,
      });

      const base = file.name.replace(/\.docx$/i, "") || "document";
      const utf8Name = `${base}-filled.docx`;
      // HTTP headers must be ASCII; keep a safe fallback + RFC 5987 for Thai names
      const asciiName =
        utf8Name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") ||
        "document-filled.docx";
      const disposition = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(utf8Name)}`;

      return new Response(new Uint8Array(out), {
        status: 200,
        headers: {
          "Content-Type":
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "Content-Disposition": disposition,
        },
      });
    } catch (err) {
      const message = formatTemplateError(err);
      return c.json({ error: `สร้างเอกสารไม่สำเร็จ: ${message}` }, 400);
    }
  });

  return api;
}
