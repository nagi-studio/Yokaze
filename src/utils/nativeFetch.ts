import { handleNcmSessionExpiry } from '@/utils/sessionExpiry';

/** Mirrors the sidecar's own 15s resolution deadline. */
const NATIVE_FETCH_TIMEOUT_MS = 15000;

function withDeadline(caller: AbortSignal | null, timeoutMs: number) {
  if (
    typeof AbortSignal.timeout === 'function' &&
    (!caller || typeof AbortSignal.any === 'function')
  ) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
    return {
      signal,
      timedOut: () => deadline.aborted && signal.reason === deadline.reason,
    };
  }

  // Older WebViews lack AbortSignal.any. Bound the lifetime of the listener
  // even if the response is never consumed.
  const controller = new AbortController();
  let expired = false;
  const cancel = () => {
    clearTimeout(timer);
    controller.abort(caller?.reason);
  };
  const timer = setTimeout(() => {
    caller?.removeEventListener('abort', cancel);
    expired = true;
    controller.abort(new DOMException('请求超时', 'TimeoutError'));
  }, timeoutMs);
  caller?.addEventListener('abort', cancel, { once: true });
  return { signal: controller.signal, timedOut: () => expired };
}

type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export interface NativeFetchOptions {
  fetcher?: Fetcher;
  timeoutMs?: number;
  /** Receives the parsed body of any 401 answer; must validate it itself. */
  onUnauthorized?: (data: unknown) => void;
}

/**
 * Router and auth pull in the whole Vue app, which bun tests must not load
 * just to import a service module — wire the expiry actions lazily.
 */
function defaultOnUnauthorized(data: unknown): void {
  void Promise.all([
    import('@/utils/auth'),
    import('@/router'),
    import('@/utils/runtime'),
  ]).then(([auth, routerModule, runtime]) => {
    handleNcmSessionExpiry(data, {
      loginRoute: runtime.isDesktopRuntime ? 'loginAccount' : 'login',
      logout: auth.doLogout,
      navigate: name => {
        void routerModule.default.push({ name });
      },
    });
  });
}

/**
 * fetch for the typed /native endpoints: a hung network rejects after the
 * timeout instead of leaving the promise pending forever, and a 401 carrying
 * the NCM expiry body ({code:301, msg:"需要登录"}) logs out and returns to the
 * login page. A 401 from the sidecar's own native-token boundary carries a
 * different body and must never clear the session.
 */
export function createNativeFetch(options: NativeFetchOptions = {}): Fetcher {
  const timeoutMs = options.timeoutMs ?? NATIVE_FETCH_TIMEOUT_MS;
  const onUnauthorized = options.onUnauthorized ?? defaultOnUnauthorized;
  return async (input, init) => {
    // fetch resolves on headers. Keep the signal attached while the caller
    // consumes the body too, without cloning or buffering every response.
    const caller =
      init?.signal ?? (input instanceof Request ? input.signal : null);
    if (caller?.aborted)
      throw caller.reason ?? new DOMException('Aborted', 'AbortError');
    const { signal, timedOut } = withDeadline(caller, timeoutMs);
    // Read globalThis.fetch at call time so test stubs keep working.
    const fetcher =
      options.fetcher ?? ((request, extra) => globalThis.fetch(request, extra));
    try {
      const response = await fetcher(input, { ...init, signal });
      if (response.status === 401) {
        const data: unknown = await response
          .clone()
          .json()
          .catch(() => null);
        if (signal.aborted) throw signal.reason;
        onUnauthorized(data);
      }
      return response;
    } catch (error) {
      if (timedOut()) {
        throw new Error(`请求超时（${timeoutMs}ms）：${String(input)}`);
      }
      throw error;
    }
  };
}

export const nativeFetch = createNativeFetch();
