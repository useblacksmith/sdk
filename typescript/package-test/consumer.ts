// A program a customer could write, run against the packed tarball: check.sh
// type-checks it under each tsconfig here and then runs it. The server below
// answers for both the Blacksmith API and the sandbox, on localhost.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ApiError,
  Blacksmith,
  type ExecResult,
  type Sandbox,
  type SandboxRecord,
} from "@useblacksmith/sdk";

const API_KEY = "test-api-key";
const SANDBOX_TOKEN = "test-sandbox-token";
const SANDBOX_HOSTNAME = "sbx-1.sandboxes.test";

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  userAgent: string | undefined;
  body: unknown;
}
const seen: Seen[] = [];

const record = {
  id: "sbx-1",
  status: "running",
  hostname: SANDBOX_HOSTNAME,
  hostnames: [SANDBOX_HOSTNAME],
  created_at: new Date().toISOString(),
  image: "ubuntu24",
  base_image: "ubuntu24",
  labels: ["sdk=typescript"],
  workload: "package-test",
  region: "us-east-1",
  arch: "amd64",
  vcpu: 2,
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? undefined : JSON.parse(text);
}

const server = createServer((req, res) => {
  void (async () => {
    const method = req.method ?? "GET";
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const body = await readBody(req);
    seen.push({
      method,
      path,
      authorization: req.headers.authorization,
      userAgent: req.headers["user-agent"],
      body,
    });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const route = `${method} ${path}`;
    if (route === "POST /api/v1/sandboxes") {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      return json(201, {
        ...record,
        token: { token: SANDBOX_TOKEN, expires_at: expiresAt, hostname: SANDBOX_HOSTNAME },
      });
    }
    if (route === "GET /api/v1/sandboxes/sbx-1") return json(200, record);
    if (route === "DELETE /api/v1/sandboxes/sbx-1")
      return json(200, { ...record, status: "deleted" });
    if (route === "GET /api/v1/sandboxes/missing") {
      return json(404, { error: { code: "not_found", message: "no sandbox missing" } });
    }
    if (route === "GET /v1/health") return json(200, { status: "ok" });
    const process = /^\/v1\/processes\/([^/]+)(\/output)?$/.exec(path);
    if (process && method === "PUT") {
      const now = new Date().toISOString();
      return json(201, {
        id: process[1],
        state: "running",
        spec: body,
        pid: 100,
        created_at: now,
        started_at: now,
        stdout: { total_bytes: 0, retained_from: 0, truncated: false },
        stderr: { total_bytes: 0, retained_from: 0, truncated: false },
      });
    }
    if (process?.[2] && method === "GET") {
      const events = [
        { type: "stdout", offset: 0, data: Buffer.from("hello\n").toString("base64") },
        { type: "exit", state: "exited", exit_code: 0, timed_out: false },
      ];
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      return res.end(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    }
    if (process && method === "DELETE") return res.writeHead(204).end();
    return json(404, { error: { code: "not_found", message: `no route ${route}` } });
  })();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// A sandbox is reached at https://<its hostname>; send those requests to the local server.
const toLocalServer: typeof fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  return fetch(
    url.hostname === SANDBOX_HOSTNAME ? origin + url.pathname + url.search : input,
    init,
  );
};

try {
  const bs = new Blacksmith({ apiKey: API_KEY, baseUrl: origin, fetch: toLocalServer });

  const sandbox: Sandbox = await bs.sandboxes.create({
    image: "ubuntu24",
    workload: "package-test",
    labels: ["sdk=typescript"],
  });
  assert.equal(sandbox.id, "sbx-1");

  const result: ExecResult = await sandbox.exec({ cmd: ["echo", "hello"] });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.stdout, "hello\n");

  const fetched: SandboxRecord = await bs.sandboxes.get(sandbox.id);
  assert.equal(fetched.state, "running");

  const missing = await bs.sandboxes.get("missing").catch((error: unknown) => error);
  assert.ok(missing instanceof ApiError);
  assert.equal(missing.status, 404);

  await sandbox.delete();

  const create = seen.find((r) => r.method === "POST" && r.path === "/api/v1/sandboxes");
  assert.equal(create?.authorization, `Bearer ${API_KEY}`);
  assert.deepEqual(create?.body, {
    image: "ubuntu24",
    workload: "package-test",
    labels: ["sdk=typescript"],
  });
  const exec = seen.find((r) => r.method === "PUT" && r.path.startsWith("/v1/processes/"));
  assert.ok(exec);
  assert.equal(exec.authorization, `Bearer ${SANDBOX_TOKEN}`);
  assert.deepEqual((exec.body as { cmd?: unknown }).cmd, ["echo", "hello"]);
  for (const request of seen) {
    assert.match(request.userAgent ?? "", /^blacksmith-sandbox-typescript\/\d+\.\d+\.\d+/);
  }
  console.log(`ok: ${seen.length} requests`);
} finally {
  server.closeAllConnections();
  server.close();
}
