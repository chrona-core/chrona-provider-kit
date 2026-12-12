import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDriver } from "../driver";
import { createDirectoryBrowser } from "./directories";
import { createPreviewBridge, previewRequest } from "./preview-bridge";
import { createRemoteClient } from "./remote-client";
import { createRemoteDaemon } from "./remote-daemon";

const referenceUrl = ({ port, ref }: ReturnType<ReturnType<typeof createPreviewBridge>["offer"]>) =>
  `http://127.0.0.1:${port}/${ref}`;

test("preview bridge bounds pending references and consumes only a valid GET once", async () => {
  const bridge = createPreviewBridge();
  let reads = 0;
  const clock = spyOn(Date, "now");
  const now = Date.now();
  clock.mockReturnValue(now);
  try {
    const read = async () => { reads++; return new Response("fixture bytes"); };
    const first = bridge.offer(read);
    const url = referenceUrl(first);
    const pending = Array.from({ length: 63 }, () => bridge.offer(read));
    expect(() => bridge.offer(read)).toThrow("Too many pending file previews");
    expect((await fetch(url, { method: "POST" })).status).toBe(404);
    expect(reads).toBe(0);
    const responses = await Promise.all([fetch(url), fetch(url)]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 404]);
    expect(await responses.find(response => response.ok)!.text()).toBe("fixture bytes");
    expect(reads).toBe(1);
    bridge.offer(read);
    expect(() => bridge.offer(read)).toThrow("Too many pending file previews");
    clock.mockReturnValue(now + 15_000);
    expect((await fetch(referenceUrl(pending[0]!))).status).toBe(404);
    expect(await (await fetch(referenceUrl(bridge.offer(read)))).text()).toBe("fixture bytes");
    expect(reads).toBe(2);
  } finally {
    bridge.stop();
    clock.mockRestore();
  }
});

test("authenticated preview grants expire and redeem once with the supplied credential", async () => {
  const bridge = createPreviewBridge();
  const clock = spyOn(Date, "now");
  const now = Date.now();
  clock.mockReturnValue(now);
  const token = "1".repeat(64);
  let reads = 0;
  try {
    const grant = async (credential: string) => {
      const { port } = await bridge.inspect(2, { action: "stat", path: "report.txt", token: credential }, async () => {
        reads++;
        return new Response("fixture");
      });
      return `http://127.0.0.1:${port}/file`;
    };
    const url = await grant(token);
    const headers = { authorization: `Bearer ${token}` };
    expect((await fetch(url)).status).toBe(404);
    expect((await fetch(url, { headers: { authorization: `Bearer ${"2".repeat(64)}` } })).status).toBe(404);
    expect((await fetch(url, { method: "POST", headers })).status).toBe(404);
    const responses = await Promise.all([fetch(url, { headers }), fetch(url, { headers })]);
    expect(responses.map(response => response.status).sort()).toEqual([200, 404]);
    expect(await responses.find(response => response.ok)!.text()).toBe("fixture");
    const expired = await grant(token);
    clock.mockReturnValue(now + 15_000);
    expect((await fetch(expired, { headers })).status).toBe(404);
    expect(reads).toBe(1);
  } finally {
    clock.mockRestore();
    bridge.stop();
  }
});

const previewOnly: AgentDriver = {
  async health() { throw new Error("Unexpected health request"); },
  async listModels() { throw new Error("Unexpected models request"); },
  async startSession() { throw new Error("Unexpected start request"); },
};

async function startNode(root: string, name: string) {
  const workspace = join(root, name);
  const token = `synthetic-preview-${name}`;
  await mkdir(workspace);
  await writeFile(join(workspace, "report.txt"), `${name}: report`);
  await writeFile(join(workspace, "empty.txt"), "");
  await mkdir(join(workspace, "empty-dir"));
  const directories = await createDirectoryBrowser(workspace, [workspace]);
  const daemon = createRemoteDaemon({ driver: previewOnly, token, journal: join(root, `${name}.sqlite`), directories });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: daemon.fetch });
  const endpoint = `http://127.0.0.1:${server.port}`;
  return { workspace, token, endpoint, client: createRemoteClient(endpoint, token), async close() {
    await server.stop(true);
    daemon.close();
  } };
}

test("remote preview binds a one-shot stream to its node and revision, including when that node goes offline", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chrona-preview-nodes-"));
  const bridge = createPreviewBridge();
  const nodes: Awaited<ReturnType<typeof startNode>>[] = [];
  try {
    const root = await realpath(directory);
    const a = await startNode(root, "alpha"); nodes.push(a);
    const b = await startNode(root, "bravo"); nodes.push(b);
    const send = (node: typeof a, request: unknown, signal = new AbortController().signal) =>
      node.client.preview(previewRequest.parse(request), signal);
    const target = { path: "report.txt" };
    const stat = await send(a, { ...target, action: "stat" });
    expect(stat.status).toBe(200);
    const entry = await stat.json();
    expect(entry).toMatchObject({ kind: "text", path: join(a.workspace, target.path), size: 13 });
    expect(entry.revision).toBeString();
    const read = { ...target, action: "content", revision: entry.revision, range: "bytes=1-4" };
    const ref = bridge.offer(signal => send(a, read, signal));
    const response = await fetch(referenceUrl(ref));
    expect(await response.text()).toBe("lpha");
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 1-4/13");
    expect(response.headers.get("content-length")).toBe("4");
    expect((await fetch(referenceUrl(ref))).status).toBe(404);
    const wrongRevision = await send(b, read);
    expect(wrongRevision.status).toBe(409);
    expect(await wrongRevision.json()).toEqual({ code: "conflict" });
    const wrongRoot = await send(b, { action: "stat", path: entry.path });
    expect(wrongRoot.status).toBe(403);
    expect(await wrongRoot.json()).toEqual({ code: "directory_restricted" });
    const wrongCredential = await createRemoteClient(b.endpoint, a.token).preview(previewRequest.parse({ ...target, action: "stat" }), new AbortController().signal);
    expect(wrongCredential.status).toBe(401);
    await wrongCredential.body?.cancel();

    const offline = bridge.offer(signal => send(a, read, signal));
    await a.close(); nodes.shift();
    const unavailable = await fetch(referenceUrl(offline));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ code: "provider_offline" });
    expect(await (await send(b, { ...target, action: "stat" })).json()).toMatchObject({ path: join(b.workspace, target.path) });

    const empty = await (await send(b, { path: "empty.txt", action: "stat" })).json();
    const emptyRequest = { path: "empty.txt", action: "content", revision: empty.revision };
    const emptyResponse = await send(b, emptyRequest);
    expect(emptyResponse.status).toBe(200);
    expect(emptyResponse.headers.get("content-length")).toBe("0");
    expect(await emptyResponse.text()).toBe("");
    const unsatisfiable = await send(b, { ...emptyRequest, range: "bytes=0-" });
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("content-range")).toBe("bytes */0");
    expect(await unsatisfiable.text()).toBe("");
    const listing = await send(b, { path: "empty-dir", action: "list" });
    expect(listing.status).toBe(200);
    expect(await listing.json()).toMatchObject({ currentPath: join(b.workspace, "empty-dir"), entries: [], truncated: false });
  } finally {
    bridge.stop();
    await Promise.all(nodes.map(node => node.close()));
    await rm(directory, { recursive: true, force: true });
  }
});
