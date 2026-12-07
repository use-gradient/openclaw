import { describe, expect, it } from "vitest";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { readResponseWithLimit } from "../http-body.js";
import { fetchWithSsrFGuard } from "./fetch-guard.js";

async function withinDeadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("guard release did not settle")), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("guarded request release", () => {
  it.each([
    { name: "Blob content type", init: {} },
    { name: "explicit content type", init: { headers: { "content-type": "application/json" } } },
    { name: "keepalive", init: { keepalive: true } },
    { name: "no-cors", init: { mode: "no-cors" as const } },
  ])("replays immutable request bytes across guarded redirects with $name", async ({ init }) => {
    const payload = '{"message":"retained 🦞 request"}';
    const body = new Blob([payload], { type: "text/plain" });
    const requests: Array<{
      path: string | undefined;
      body: string;
      type?: string;
      length?: string;
    }> = [];
    let admissions = 0;
    await withServer(
      (request, response) => {
        let received = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          received += chunk;
        });
        request.on("end", () => {
          requests.push({
            path: request.url,
            body: received,
            type: request.headers["content-type"],
            length: request.headers["content-length"],
          });
          if (request.url === "/start") {
            response.writeHead(307, { location: "/complete" }).end();
          } else {
            response.end("complete");
          }
        });
      },
      async (baseUrl) => {
        const result = await fetchWithSsrFGuard({
          url: `${baseUrl}/start`,
          init: { method: "POST", body, ...init },
          policy: { allowPrivateNetwork: true },
          beforeRequest: () => {
            admissions++;
          },
        });
        try {
          expect((await readResponseWithLimit(result.response, 32)).toString("utf8")).toBe(
            "complete",
          );
          expect(requests).toEqual(
            ["/start", "/complete"].map((path) => ({
              path,
              body: payload,
              type: new Headers(init.headers).get("content-type") ?? body.type,
              length: String(Buffer.byteLength(payload)),
            })),
          );
          expect(admissions).toBe(2);
          expect(
            (await readResponseWithLimit(new Response(body), body.size)).toString("utf8"),
          ).toBe(payload);
        } finally {
          await result.release();
        }
      },
    );
  });

  it("preserves cancellation from init.signal without a timeout", async () => {
    const parent = new AbortController();
    const reason = new Error("caller stopped");
    await withServer(
      (_request, response) => response.write("unfinished"),
      async (baseUrl) => {
        const result = await fetchWithSsrFGuard({
          url: baseUrl,
          init: { signal: parent.signal },
          policy: { allowPrivateNetwork: true },
        });
        const body = readResponseWithLimit(result.response, 32);
        try {
          parent.abort(reason);
          await expect(withinDeadline(body)).rejects.toBe(reason);
          await result.release();
          expect(parent.signal.reason).toBe(reason);
        } finally {
          parent.abort();
          await result.release();
        }
      },
    );
  });

  it("gives the explicit caller signal precedence over init.signal with a timeout", async () => {
    const parent = new AbortController();
    const ignored = new AbortController();
    const reason = new Error("explicit caller stopped");
    await withServer(
      (_request, response) => response.write("unfinished"),
      async (baseUrl) => {
        const result = await fetchWithSsrFGuard({
          url: baseUrl,
          signal: parent.signal,
          init: { signal: ignored.signal },
          timeoutMs: 5_000,
          policy: { allowPrivateNetwork: true },
        });
        const body = readResponseWithLimit(result.response, 32);
        try {
          ignored.abort(new Error("ignored init signal"));
          parent.abort(reason);
          await expect(withinDeadline(body)).rejects.toBe(reason);
        } finally {
          parent.abort();
          await result.release();
        }
      },
    );
  });
});
