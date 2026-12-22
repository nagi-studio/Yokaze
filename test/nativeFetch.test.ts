import { expect, mock, test } from 'bun:test';
import { createNativeFetch } from '../src/utils/nativeFetch';
import { handleNcmSessionExpiry } from '../src/utils/sessionExpiry';

test('挂起的请求在超时后拒绝，而不是永远悬死', async () => {
  const hang = createNativeFetch({
    timeoutMs: 20,
    fetcher: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError'))
        );
      }),
    onUnauthorized: () => undefined,
  });
  await expect(hang('/api/native/search?keywords=x')).rejects.toThrow(
    '请求超时'
  );
});

test('401 + 网易云过期体触发登出跳转，其他 401 不动登录态', async () => {
  const logout = mock(() => undefined);
  const navigate = mock((_route: 'login' | 'loginAccount') => undefined);
  const wrapped = createNativeFetch({
    fetcher: (input, _init) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            String(input).includes('expired')
              ? { code: 301, msg: '需要登录' }
              : { message: 'native API authentication failed' }
          ),
          { status: 401 }
        )
      ),
    onUnauthorized: data => {
      handleNcmSessionExpiry(data, {
        loginRoute: 'loginAccount',
        logout,
        navigate,
      });
    },
  });

  // Sidecar native-token boundary failure: same status, different body.
  const boundary = await wrapped('/api/native/library/liked-ids');
  expect(boundary.status).toBe(401);
  expect(logout).toHaveBeenCalledTimes(0);

  const expired = await wrapped('/api/native/library/liked-ids?expired');
  expect(expired.status).toBe(401);
  expect(logout).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledWith('loginAccount');
  // The response body stays readable for the caller.
  const body = (await expired.json()) as { code: number };
  expect(body.code).toBe(301);
});

test('正常响应原样透传，包括非 401 的失败状态', async () => {
  const onUnauthorized = mock((_data: unknown) => undefined);
  const wrapped = createNativeFetch({
    fetcher: () =>
      Promise.resolve(
        new Response(JSON.stringify({ ids: [1] }), { status: 200 })
      ),
    onUnauthorized,
  });
  const response = await wrapped('/api/native/library/liked-ids');
  expect(response.status).toBe(200);
  expect(onUnauthorized).toHaveBeenCalledTimes(0);

  const failing = createNativeFetch({
    fetcher: () => Promise.resolve(new Response('bad', { status: 502 })),
    onUnauthorized,
  });
  const failure = await failing('/api/native/search');
  expect(failure.status).toBe(502);
  expect(onUnauthorized).toHaveBeenCalledTimes(0);
});

const stalledBody =
  (status: number) => async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener(
            'abort',
            () => controller.error(init.signal?.reason),
            { once: true }
          );
        },
      }),
      { status }
    );

test('响应头返回后读取正文仍有超时，401 正文超时不触发登出', async () => {
  const onUnauthorized = mock(() => {});
  const wrapped = createNativeFetch({
    timeoutMs: 30,
    fetcher: stalledBody(200),
  });
  const response = await wrapped('/api/native/detail');
  await expect(response.json()).rejects.toThrow();
  const auth = createNativeFetch({
    timeoutMs: 30,
    fetcher: stalledBody(401),
    onUnauthorized,
  });
  await expect(auth('/api/native/library')).rejects.toThrow('请求超时');
  expect(onUnauthorized).not.toHaveBeenCalled();
});

test('调用方可以在请求前和正文读取期间取消，包括 Request 自带的 signal', async () => {
  const caller = new AbortController();
  const wrapped = createNativeFetch({ fetcher: stalledBody(200) });
  const request = new Request('http://localhost/test', {
    signal: caller.signal,
  });
  const response = await wrapped(request);
  const body = response.text();
  caller.abort(new Error('cancelled'));
  await expect(body).rejects.toThrow('cancelled');
  const fetcher = mock(async () => new Response('unused'));
  const cancelled = createNativeFetch({ fetcher });
  await expect(cancelled('/test', { signal: caller.signal })).rejects.toThrow(
    'cancelled'
  );
  expect(fetcher).not.toHaveBeenCalled();
});
