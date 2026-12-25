import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import type { TestContext } from "node:test";
import tea from "@alicloud/tea-typescript";

/** 只替换 SDK 的传输层，保留真实请求构造、序列化、响应模型和错误处理。 */
export function mockDingtalkSdk(t: TestContext, respond: typeof fetch) {
  return t.mock.method(tea, "doAction", async (request: tea.Request) => {
    const url = new URL(`${request.protocol}://${request.headers.host}${request.pathname}`);
    url.search = new URLSearchParams(request.query).toString();
    const response = await respond(url, {
      method: request.method, headers: request.headers,
      body: request.body ? await text(request.body) : undefined,
    });
    return {
      statusCode: response.status, headers: Object.fromEntries(response.headers),
      body: Readable.from([Buffer.from(await response.arrayBuffer())]),
    };
  });
}
