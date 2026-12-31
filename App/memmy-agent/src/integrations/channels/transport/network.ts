// Source: ClawForce-Desktop 13267488c9ec6a6180e180e350c0397c76a8e05d / App/shell/desktop/src/main/desktop-message-tool-transport.ts

import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { AsyncLocalStorage } from "node:async_hooks";
import { lookup } from "node:dns/promises";

export type DeliveryGuard = {
  assertCurrent(): void;
  signal?: AbortSignal;
  authorizeNetwork?(url: string): Promise<void>;
};
const delivery = new AsyncLocalStorage<DeliveryGuard>();
export function withMessageDelivery<T>(guard: DeliveryGuard, run: () => Promise<T>): Promise<T> {
  return delivery.run(guard, async () => {
    checkMessageDelivery();
    const result = await run();
    checkMessageDelivery();
    return result;
  });
}
export function checkMessageDelivery() {
  const guard = delivery.getStore();
  guard?.assertCurrent();
  if (guard?.signal?.aborted) throw Error("Message delivery cancelled");
}
const productionFetches = new WeakSet<typeof fetch>();
export async function authorizeMessageNetwork(url: string): Promise<void> {
  checkMessageDelivery();
  const permissionUrl = new URL(url);
  permissionUrl.username = "";
  permissionUrl.password = "";
  if (permissionUrl.hostname === "api.telegram.org")
    permissionUrl.pathname = permissionUrl.pathname.replace(/^\/bot[^/]+\//, "/bot[credential]/");
  for (const key of permissionUrl.searchParams.keys())
    if (/token|secret|aeskey|encrypted_query_param|filekey/i.test(key))
      permissionUrl.searchParams.set(key, "[credential]");
  await delivery.getStore()?.authorizeNetwork?.(permissionUrl.href);
  checkMessageDelivery();
}
export function guardedMessageFetch(fetcher: typeof fetch, pinPublicMedia = false): typeof fetch {
  const wrapped: typeof fetch = async (input, init) => {
    checkMessageDelivery();
    await authorizeMessageNetwork(String(input instanceof Request ? input.url : input));
    const signal = delivery.getStore()?.signal;
    const response = await fetcher(input, {
      ...init,
      ...(signal
        ? {
            signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          }
        : {}),
    });
    checkMessageDelivery();
    return response;
  };
  if (pinPublicMedia) productionFetches.add(wrapped);
  return wrapped;
}
export async function publicMediaFetch(value: string, fetcher: typeof fetch): Promise<Response> {
  const url = await validateMediaUrl(value);
  if (!productionFetches.has(fetcher))
    return fetcher(url, {
      redirect: "error",
    });
  await authorizeMessageNetwork(url.href);
  const address = (await publicAddresses(url.hostname))[0]!;
  checkMessageDelivery();
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "GET",
        signal: delivery.getStore()?.signal,
        lookup: ((_host: any, _options: any, callback: any) =>
          _options?.all
            ? callback(null, [address])
            : callback(null, address.address, address.family)) as any,
      },
      (response) => {
        try {
          checkMessageDelivery();
          const status = response.statusCode ?? 500;
          if (status >= 300 && status < 400)
            throw Error("Remote media redirects require a new authorized URL");
          const headers = new Headers();
          for (const [key, value] of Object.entries(response.headers))
            if (value) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
          resolve(
            new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
              status,
              headers,
            }),
          );
        } catch (error) {
          response.destroy();
          reject(error);
        }
      },
    );
    request.on("error", reject);
    request.setTimeout(30000, () => request.destroy(Error("Media download timed out")));
    request.end();
  });
}
function publicAddress(address: string): boolean {
  if (address.includes(":"))
    return /^2[0-9a-f]{3}:/i.test(address) && !/^2001:(db8|0):/i.test(address);
  const a = address.split(".").map(Number);
  if (a.length !== 4 || a.some((v) => !Number.isInteger(v) || v < 0 || v > 255)) return false;
  return !(
    a[0] === 0 ||
    a[0] === 10 ||
    a[0] === 127 ||
    a[0]! >= 224 ||
    (a[0] === 169 && a[1] === 254) ||
    (a[0] === 172 && a[1]! >= 16 && a[1]! <= 31) ||
    (a[0] === 192 && a[1] === 168) ||
    (a[0] === 100 && a[1]! >= 64 && a[1]! <= 127) ||
    (a[0] === 192 && a[1] === 0) ||
    (a[0] === 198 && (a[1] === 18 || a[1] === 19 || a[1] === 51)) ||
    (a[0] === 203 && a[1] === 0)
  );
}
async function publicAddresses(host: string) {
  const addresses = await lookup(host.replace(/^\[|\]$/g, ""), {
    all: true,
  });
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address)))
    throw Error("Media URL resolves to a private or reserved address");
  return addresses;
}
/** Original remote-media SSRF boundary; credentials/redirects are never forwarded. */
export async function validateMediaUrl(value: string): Promise<URL> {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw Error("Invalid media URL");
  await publicAddresses(url.hostname);
  checkMessageDelivery();
  return url;
}

export async function messageResponse(response: Response, label: string): Promise<any> {
  checkMessageDelivery();
  if (!response.ok) throw Error(`${label} failed (${response.status})`);
  const body = (await response.json()) as any;
  checkMessageDelivery();
  if (
    body.ok === false ||
    [body.code, body.errcode, body.ret].some(
      (v) => v !== undefined && v !== null && v !== 0 && v !== "0",
    )
  )
    throw Error(
      `${label} failed: ${body.description ?? body.msg ?? body.errmsg ?? body.message ?? "provider rejected delivery"}`,
    );
  return body;
}

export async function jsonResponse(
  response: Response,
  label: string,
): Promise<Record<string, any>> {
  if (!response.ok) throw new Error(`${label} failed (${response.status})`);
  const body = (await response.json()) as Record<string, any>;
  if (
    (body.code !== undefined && body.code !== 0 && body.code !== "0") ||
    (body.ret !== undefined && body.ret !== 0 && body.ret !== "0") ||
    (body.errcode !== undefined && body.errcode !== 0 && body.errcode !== "0")
  ) {
    throw new Error(
      `${label} failed: ${body.msg ?? body.message ?? body.errmsg ?? body.code ?? body.ret ?? body.errcode}`,
    );
  }
  return body;
}
