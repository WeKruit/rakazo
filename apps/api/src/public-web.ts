import { randomBytes } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { getRequestListener } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { HTML_PREVIEW_PATH, WEB_CSP_NONCE_PLACEHOLDER } from "@rakazo/core";
import { attachNovncProxy } from "@rakazo/core/node/novnc-proxy";
import type { Logger } from "@rakazo/logging";
import type { Context } from "hono";
import { Hono } from "hono";
import { compress } from "hono/compress";

/** Public listener owned by the API process; internal API routes stay on loopback. */
export async function createPublicWebServer(options: {
  app: Pick<Hono, "fetch">;
  root: string;
  allowedHosts: string[];
  screen?: { secret: string; api: string };
  logger: Pick<Logger, "warn" | "info">;
}) {
  const root = await realpath(options.root);
  // Fail startup if the build was not copied into the image.
  const index = await realpath(path.join(root, "index.html"));
  if (!index.startsWith(`${root}${path.sep}`))
    throw new Error("Web index must be inside the static root");
  const page = await readFile(index, "utf8");
  // A build without nonces would not run under the policy: report instead of blanking the app.
  const enforced = page.includes(WEB_CSP_NONCE_PLACEHOLDER);
  if (!enforced) options.logger.warn("public web index has no CSP nonce; policy is report-only");
  const sendPage = (c: Context) => {
    const nonce = randomBytes(16).toString("base64");
    c.header(
      enforced ? "content-security-policy" : "content-security-policy-report-only",
      webContentSecurityPolicy(nonce),
    );
    return c.html(page.replaceAll(WEB_CSP_NONCE_PLACEHOLDER, nonce));
  };
  const rejected = new Set<string>();
  const accepts = (hostname: string) => {
    if (hostAccepted(hostname, options.allowedHosts)) return true;
    // Name the refused host once so a hosting proxy's Host header is visible in the logs.
    if (rejected.size < 20 && !rejected.has(hostname)) {
      rejected.add(hostname);
      options.logger.warn("public web refused host", { "http.host": hostname });
    }
    return false;
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (!accepts(new URL(c.req.url).hostname)) return c.body(null, 403);
    c.header("x-content-type-options", "nosniff");
    await next();
  });
  // Explicit public routes: never expose /internal or turn missing RPCs into HTML.
  for (const route of ["/api", "/api/*", "/rpc", "/rpc/*", "/ready", "/health"]) {
    app.all(route, (c) => options.app.fetch(c.req.raw));
  }
  app.use("*", async (c, next) => {
    if (!["GET", "HEAD"].includes(c.req.method)) return c.body(null, 405);
    let pathname: string;
    try {
      pathname = decodeURIComponent(c.req.path);
    } catch {
      return c.body(null, 400);
    }
    if (
      pathname.includes("\\") ||
      pathname.includes("\0") ||
      pathname.split("/").some((segment) => segment.startsWith(".")) ||
      /^\/(?:internal|novnc)(?:\/|$)/.test(pathname)
    )
      return c.notFound();
    const file = path.resolve(root, `.${pathname}`);
    const entry = await stat(file).catch(() => null);
    const resolved = await realpath(
      entry?.isDirectory() ? path.join(file, "index.html") : file,
    ).catch(() => null);
    if (resolved && resolved !== root && !resolved.startsWith(`${root}${path.sep}`))
      return c.notFound();
    // Build assets carry a content hash in their name, so a cached copy never goes stale; the
    // CDN and browser can serve them without asking this container again. A missing one is
    // never cached: during a rolling deploy the other build's container answers 404 for it.
    const asset = pathname.startsWith("/assets/");
    c.header(
      "cache-control",
      asset ? (entry?.isFile() ? "public, max-age=31536000, immutable" : "no-store") : "no-cache",
    );
    if (pathname === HTML_PREVIEW_PATH)
      c.header("content-security-policy", "frame-ancestors 'self'; sandbox allow-scripts");
    await next();
  });
  app.use("*", compress());
  app.get("/", sendPage);
  app.get("/index.html", sendPage);
  app.use("*", serveStatic({ root }));
  app.get("*", (c) => {
    // Only browser navigations get SPA fallback; missing modules must remain 404.
    if (!c.req.header("accept")?.includes("text/html") || path.extname(c.req.path))
      return c.notFound();
    return sendPage(c);
  });
  // A new container reads its image files lazily, so the first read of each bundle chunk is slow
  // and Home loads chunk after chunk. Read the build once in the background right away.
  const warmStarted = performance.now();
  void warmFiles(root).then(
    (files) =>
      options.logger.info("public web warmed", {
        files,
        ms: Math.round(performance.now() - warmStarted),
      }),
    () => undefined,
  );
  const listener = getRequestListener(app.fetch);
  const server = createServer();
  if (options.screen) {
    attachNovncProxy(
      {
        httpServer: server,
        middlewares: {
          use(handler) {
            server.on("request", (req, res) => {
              // Check Host before proxying too: the proxy is outside Hono's middleware.
              if (!allowedHost(req.headers.host, accepts)) {
                res.writeHead(403).end();
                return;
              }
              handler(req, res, () => {
                void listener(req, res);
              });
            });
          },
        },
      },
      options.screen.secret,
      options.screen.api,
      options.logger,
    );
    // Prepend so invalid hosts cannot reach the screen upgrade handler.
    server.prependListener("upgrade", (req, socket) => {
      if (!allowedHost(req.headers.host, accepts) || !req.url?.startsWith("/novnc/"))
        socket.destroy();
    });
  } else {
    server.on("request", listener);
    server.on("upgrade", (_req, socket) => socket.destroy());
  }
  return server;
}

/** Read every regular file under root, a few at a time; returns how many were read. */
export async function warmFiles(root: string): Promise<number> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  let next = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (next < files.length) await readFile(files[next++]!).catch(() => undefined);
    }),
  );
  return files.length;
}

/**
 * Strict CSP for the app document: only scripts carrying this response's nonce run, and
 * the bundle they load is trusted through 'strict-dynamic'. Everything else is same-origin
 * except images (candidate photos and company logos live on arbitrary https hosts) and
 * frames (PDF previews are blob URLs; a computer screen can come from its sandbox host).
 * Styles allow inline: the loading screen and UI primitives use style attributes and elements.
 */
export function webContentSecurityPolicy(nonce: string) {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}' 'strict-dynamic'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    // A computer's terminal socket can live on its sandbox host.
    "connect-src 'self' wss:",
    "media-src 'self' blob:",
    "frame-src 'self' blob: https:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

/**
 * The configured names, plus localhost and IP addresses as Vite preview allowed: a hosting
 * proxy can reach the container by address. Other names stay refused (DNS rebinding).
 */
export function hostAccepted(hostname: string, allowed: readonly string[]) {
  return (
    allowed.includes(hostname) ||
    hostname === "localhost" ||
    isIP(hostname.replace(/^\[(.*)\]$/, "$1")) !== 0
  );
}

function allowedHost(host: string | undefined, accepts: (hostname: string) => boolean) {
  try {
    return Boolean(host && accepts(new URL(`http://${host}`).hostname));
  } catch {
    return false;
  }
}
