import express from "express";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/;
const previewHost = (id: string) =>
  "app-" +
  createHash("sha256").update(id).digest("hex").slice(0, 32) +
  ".localhost";
type Worker = {
  fetch(req: Request): Promise<Response>;
  close(): Promise<void>;
};
type OpenWorker = (appDir: string) => Promise<Worker>;

export function previews(root: string, openWorker: OpenWorker) {
  const router = express.Router();
  router.use("/preview/:run", (req, res) => {
    const id = req.params.run;
    if (
      !safeId.test(id) ||
      !fs
        .lstatSync(path.join(root, id), { throwIfNoEntry: false })
        ?.isDirectory()
    ) {
      return res.sendStatus(404);
    }
    const port = new URL("http://" + req.get("host")).port;
    res.redirect(
      307,
      "http://" + previewHost(id) + (port ? ":" + port : "") + req.url,
    );
  });

  const sessions = new Map<
    string,
    { worker: Promise<Worker>; active: number; timer?: NodeJS.Timeout }
  >();
  router.use((req, res, next) => {
    if (!req.hostname.endsWith(".localhost")) return next();
    const entry =
      fs.existsSync(root) &&
      fs
        .readdirSync(root, { withFileTypes: true })
        .find(
          (dir) =>
            dir.isDirectory() &&
            safeId.test(dir.name) &&
            previewHost(dir.name) === req.hostname,
        );
    if (!entry) return res.sendStatus(404);
    res.locals.appDir = path.join(fs.realpathSync(root), entry.name, "app");
    res.set({
      "Content-Security-Policy":
        "default-src 'none'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; frame-ancestors http://127.0.0.1:* http://localhost:*; base-uri 'self'; form-action 'self'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    next();
  });
  router.use(
    "/api",
    (req, res, next) => {
      if (!res.locals.appDir) return next("router");
      const origin = req.get("origin");
      if (origin && origin !== "http://" + req.get("host"))
        return res.sendStatus(403);
      next();
    },
    express.raw({ type: () => true, limit: "1mb" }),
    async (req, res) => {
      const appDir: string = res.locals.appDir;
      let session = sessions.get(appDir);
      if (!session) {
        session = { worker: openWorker(appDir), active: 0 };
        sessions.set(appDir, session);
      }
      clearTimeout(session.timer);
      session.active++;
      try {
        const worker = await session.worker;
        const headers = new Headers();
        for (const name of [
          "content-type",
          "accept",
          "authorization",
          "cookie",
          "if-none-match",
          "if-modified-since",
          "if-match",
        ]) {
          const value = req.get(name);
          if (value) headers.set(name, value);
        }
        const request = new Request(
          new URL(req.originalUrl, "http://worker.local"),
          {
            method: req.method,
            headers,
            body: ["HEAD", "GET"].includes(req.method) ? undefined : req.body,
          },
        );
        const response = await worker.fetch(request);
        const location = response.headers.get("location");
        if (location) {
          const target = new URL(location, request.url);
          if (target.origin !== new URL(request.url).origin)
            return res.sendStatus(502);
          res.set(
            "location",
            "http://" +
              req.get("host") +
              target.pathname +
              target.search +
              target.hash,
          );
        }
        for (const name of ["etag", "last-modified", "cache-control", "vary"]) {
          const value = response.headers.get(name);
          if (value) res.set(name, value);
        }
        for (const cookie of response.headers.getSetCookie()) {
          if (!/;\s*domain\s*=/i.test(cookie)) res.append("set-cookie", cookie);
        }
        res
          .status(response.status)
          .type(
            response.headers.get("content-type") || "application/octet-stream",
          )
          .send(Buffer.from(await response.arrayBuffer()));
      } catch {
        res
          .status(502)
          .json({ error: "The preview worker could not serve this request." });
      } finally {
        if (--session.active === 0) {
          session.timer = setTimeout(() => {
            sessions.delete(appDir);
            session.worker.then((worker) => worker.close()).catch(() => {});
          }, 60000).unref();
        }
      }
    },
  );
  router.use((req, res, next) => {
    if (!res.locals.appDir) return next();
    if (!["HEAD", "GET"].includes(req.method)) return res.sendStatus(405);
    const assets = path.join(res.locals.appDir, "public");
    const relative =
      decodeURIComponent(req.path).replace(/^\/+/, "") || "index.html";
    if (relative.split("/").some((part) => part.startsWith(".")))
      return res.sendStatus(404);
    try {
      const file = fs.realpathSync(path.join(assets, relative));
      if (!file.startsWith(assets + path.sep) || !fs.statSync(file).isFile())
        return res.sendStatus(404);
      res.sendFile(file);
    } catch {
      res.sendStatus(404);
    }
  });
  return router;
}
