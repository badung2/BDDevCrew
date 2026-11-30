import type { DeskHostContext, HostPluginModule } from '../src/kernel/shared/types';
import type { DaemonClient } from '../Daemon/client';

export interface ScopedDaemon {
  id: string;
  client: DaemonClient;
}

export async function invokeRemoteScoped(
  getActive: () => ScopedDaemon | null,
  method: string,
  payload: unknown,
  requireHostId: boolean
): Promise<unknown> {
  const runtime = getActive();
  if (!runtime?.client.remote) throw new Error('원격 데몬이 선택되지 않았어.');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    if (requireHostId) throw new Error('선택한 서버를 다시 확인해 줘.');
  }
  const input = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as Record<string, unknown> : undefined;
  if ((requireHostId || input?.hostId !== undefined) && input?.hostId !== runtime.id) {
    throw new Error('작업 서버가 바뀌었어. 선택한 서버에서 다시 시도해 줘.');
  }
  let req = payload;
  if (input && 'hostId' in input) {
    const { hostId: _, ...rest } = input;
    req = rest;
  }
  const result = await runtime.client.invoke(method, req);
  if (getActive() !== runtime) throw new Error('작업 서버가 바뀌어 이전 서버의 결과를 적용하지 않았어.');
  return result;
}

/** Keep the existing local implementations and replace only the host-owned calls in remote mode. */
export function withRemoteHandlers(
  plugin: HostPluginModule,
  methods: ReadonlySet<string>,
  getActive: () => ScopedDaemon | null
): HostPluginModule {
  return {
    ...plugin,
    activate(ctx) {
      const rpc: DeskHostContext['rpc'] = {
        ...ctx.rpc,
        handle<TReq, TRes>(method: string, handler: (p: TReq, c: { webContentsId: number }) => TRes | Promise<TRes>) {
          if (!methods.has(method)) return ctx.rpc.handle(method, handler);
          return ctx.rpc.handle<TReq, TRes>(method, (payload, caller) => {
            if (getActive()?.client.remote) return invokeRemoteScoped(getActive, method, payload, true) as Promise<TRes>;
            if (payload && typeof payload === 'object' && 'hostId' in payload && payload.hostId !== undefined) {
              throw new Error('작업 서버가 바뀌어 로컬에서는 요청을 실행하지 않았어.');
            }
            return handler(payload, caller);
          });
        },
      };
      return plugin.activate({ ...ctx, rpc });
    },
  };
}
