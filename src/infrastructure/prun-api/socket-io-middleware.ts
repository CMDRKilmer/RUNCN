import { decodePayload, encodePayload, Packet as EIOPacket } from 'engine.io-parser';
import { Decoder, Encoder, Packet as SIOPacket, PacketType } from 'socket.io-parser';
import { ref } from 'vue';
import { castArray } from '@src/utils/cast-array';

// 开发用：录制**发往服务器**的请求（客户端→服务器，含扩展自己发出的）。
// 用于逆向新接口（如原生 RT 的写入消息），正常玩法不开启。
export const isRecordingClientMessages = ref(false);
export const clientMessages = ref<unknown[]>([]);

export type Middleware<T> = {
  onOpen: () => void;
  onMessage: (payload: T) => Promise<boolean>;
  dispatchClientMessage: Ref<((payload: T) => void) | undefined>;
  websocket?: WebSocket;
};

// 当前活跃的游戏 socket（每次新连接时更新）。
let activeSocket: WebSocket | undefined;

// 向游戏服务器发送一条 socket.io "message" 事件（真实发送，用于主动请求，
// 如 SHIP_FLIGHT_CALCULATE_TEST_FLIGHT / NOMENCLATURE_QUERY_ADDRESSES）。
// 注意：actionId 必须是 UUID，否则服务器会静默丢弃请求。
export function sendServerMessage(message: unknown): boolean {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
    return false;
  }
  // 扩展直接写在原始 socket 上，绕过下面的 send 代理，所以请求录制要在这里补。
  if (isRecordingClientMessages.value) {
    clientMessages.value.push(message);
  }
  activeSocket.send(encodeRequestMessage(message));
  return true;
}

// 客户端→服务器的请求事件名是 "message"（服务器→客户端是 "event"）。
// encodeMessage 生成的是响应格式（"event"），不能用于发送请求。
function encodeRequestMessage<T>(message: T) {
  return encodeEIOPacket({
    type: 'message',
    data: encodeSIOPacket({
      type: PacketType.EVENT,
      nsp: '/',
      data: ['message', message],
    }),
  });
}

export default function socketIOMiddleware<T>(middleware: Middleware<T>) {
  const NativeWebSocket = window.WebSocket;
  const nativeAddEventListener = NativeWebSocket.prototype.addEventListener;
  const nativeRemoveEventListener = NativeWebSocket.prototype.removeEventListener;
  const wsTargets = new WeakMap<WebSocket, WebSocket>();

  // Proxy instances fail native EventTarget brand checks when invoked via WebSocket.prototype.
  NativeWebSocket.prototype.addEventListener = function (
    this: WebSocket,
    ...args: Parameters<WebSocket['addEventListener']>
  ) {
    const target = wsTargets.get(this) ?? this;
    return nativeAddEventListener.apply(target, args);
  };

  NativeWebSocket.prototype.removeEventListener = function (
    this: WebSocket,
    ...args: Parameters<WebSocket['removeEventListener']>
  ) {
    const target = wsTargets.get(this) ?? this;
    return nativeRemoveEventListener.apply(target, args);
  };

  window.WebSocket = new Proxy(NativeWebSocket, {
    construct(target: typeof WebSocket, args: [string, (string | string[])?]) {
      const ws = new target(...args);
      if (isSocketIOWebSocketUrl(args[0])) {
        activeSocket = ws;
      }
      middleware.websocket = ws;
      let registeredDispatch: ((payload: T) => void) | undefined;

      const proxy = new Proxy(ws, {
        set(target, prop, value) {
          if (prop === 'onmessage') {
            if (typeof value !== 'function') {
              if (
                registeredDispatch !== undefined &&
                middleware.dispatchClientMessage.value === registeredDispatch
              ) {
                middleware.dispatchClientMessage.value = undefined;
                registeredDispatch = undefined;
              }
              return Reflect.set(target, prop, value);
            }
            const dispatch = (message: T) => {
              value.call(proxy, new MessageEvent('message', { data: encodeMessage(message) }));
            };
            registeredDispatch = dispatch;
            middleware.dispatchClientMessage.value = dispatch;
            target.onmessage = async e => {
              const data = await processMessage(e.data, middleware);
              if (data !== e.data) {
                e = new Proxy(e, {
                  get(eventTarget, eventProp) {
                    if (eventProp === 'data') {
                      return data;
                    }
                    const eventValue = Reflect.get(eventTarget, eventProp);
                    if (typeof eventValue === 'function') {
                      return eventValue.bind(eventTarget);
                    }
                    return eventValue;
                  },
                });
              }
              value.call(proxy, e);
            };
            return true;
          }
          return Reflect.set(target, prop, value);
        },
        get(target, prop) {
          const value = Reflect.get(target, prop);
          if (prop === 'send' && typeof value === 'function') {
            // 每次游戏真实发送时刷新活跃连接：扩展热重载（不刷新页面）时
            // 游戏 socket 已存在、construct 不会再次触发，activeSocket 会丢失；
            // 游戏持续发包，借此总能拿到当前活跃连接。
            return function (this: WebSocket, ...args: Parameters<WebSocket['send']>) {
              const message = decodeRequestMessage(args[0]);
              if (message !== undefined) {
                activeSocket = target;
                if (isRecordingClientMessages.value) {
                  clientMessages.value.push(message);
                }
              }
              return value.apply(target, args);
            };
          }
          if (typeof value === 'function') {
            return value.bind(target);
          }
          return value;
        },
      });

      wsTargets.set(proxy, ws);
      return proxy;
    },
  });

  const NativeXMLHttpRequest = window.XMLHttpRequest;
  const nativeOpen = NativeXMLHttpRequest.prototype.open;
  type XhrState = {
    target: XMLHttpRequest;
    data: string;
    isSocketIORequest: boolean;
    requestId: number;
  };
  const xhrStates = new WeakMap<XMLHttpRequest, XhrState>();

  NativeXMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    ...args: [
      method: string,
      url: string | URL,
      async?: boolean,
      username?: string | null,
      password?: string | null,
    ]
  ) {
    const state = xhrStates.get(this);
    if (state === undefined) {
      return nativeOpen.apply(this, args as Parameters<XMLHttpRequest['open']>);
    }
    const target = state.target;
    if ((args as unknown[]).length < 2) {
      return nativeOpen.apply(target, args as Parameters<XMLHttpRequest['open']>);
    }
    const rawUrl = coerceOpenUrl(args[1]);
    const forwardArgs = [...args] as Parameters<XMLHttpRequest['open']>;
    forwardArgs[1] = rawUrl;
    const prevData = state.data;
    const prevIsSocketIORequest = state.isSocketIORequest;
    const prevRequestId = state.requestId;
    const nextRequestId = prevRequestId + 1;
    // Update state before native open() so synchronous OPENED callbacks see the new request.
    state.requestId = nextRequestId;
    state.data = '';
    state.isSocketIORequest = isSocketIOPollingUrl(rawUrl);
    try {
      return nativeOpen.apply(target, forwardArgs);
    } catch (error) {
      if (state.requestId === nextRequestId) {
        state.requestId = prevRequestId;
        state.data = prevData;
        state.isSocketIORequest = prevIsSocketIORequest;
      }
      throw error;
    }
  };

  window.XMLHttpRequest = new Proxy(NativeXMLHttpRequest, {
    construct(target: typeof XMLHttpRequest) {
      const xhr = new target();
      const state: XhrState = {
        target: xhr,
        data: '',
        isSocketIORequest: false,
        requestId: 0,
      };

      const proxy = new Proxy(xhr, {
        get(target, prop) {
          if (
            prop === 'responseText' &&
            state.data !== '' &&
            isTextResponseType(target.responseType)
          ) {
            return state.data;
          }
          const value = Reflect.get(target, prop);
          if (typeof value === 'function') {
            return value.bind(target);
          }
          return value;
        },
        set(target, prop, value) {
          if (prop === 'onreadystatechange') {
            if (typeof value !== 'function') {
              return Reflect.set(target, prop, value);
            }
            target.onreadystatechange = (ev: Event) => {
              if (
                target.readyState === 4 &&
                target.status === 200 &&
                isTextResponseType(target.responseType) &&
                (state.isSocketIORequest || isSocketIOPollingUrl(target.responseURL))
              ) {
                let isDeferredCallbackActive = false;
                const proxiedEvent = createProxiedEvent(
                  ev,
                  target,
                  proxy,
                  () => isDeferredCallbackActive,
                );
                const currentRequestId = state.requestId;
                void (async () => {
                  try {
                    const responseText = target.responseText;
                    const processed = await processMessage(responseText, middleware);
                    if (
                      currentRequestId !== state.requestId ||
                      target.readyState !== 4 ||
                      target.status !== 200
                    ) {
                      return;
                    }
                    state.data = processed !== responseText ? processed : '';
                  } catch (error) {
                    console.error(error);
                    if (
                      currentRequestId !== state.requestId ||
                      target.readyState !== 4 ||
                      target.status !== 200
                    ) {
                      return;
                    }
                  }
                  isDeferredCallbackActive = true;
                  try {
                    value.call(proxy, proxiedEvent);
                  } catch (error) {
                    console.error(error);
                  } finally {
                    isDeferredCallbackActive = false;
                  }
                })();
                return;
              }
              value.call(proxy, createProxiedEvent(ev, target, proxy));
            };
            return true;
          }
          return Reflect.set(target, prop, value);
        },
      });

      xhrStates.set(xhr, state);
      xhrStates.set(proxy, state);
      return proxy;
    },
  });
}

function createProxiedEvent(
  ev: Event | null | undefined,
  target: XMLHttpRequest,
  proxy: XMLHttpRequest,
  isDeferredActive?: () => boolean,
) {
  if (ev === null || ev === undefined || typeof ev !== 'object') {
    return ev;
  }
  // Native DOM dispatch clears currentTarget to null once the synchronous listener returns.
  const capturedCurrentTarget = ev.currentTarget === target ? proxy : undefined;
  return new Proxy(ev, {
    get(eventTarget, prop) {
      if (
        prop === 'currentTarget' &&
        capturedCurrentTarget !== undefined &&
        isDeferredActive?.() === true
      ) {
        return capturedCurrentTarget;
      }
      const value = Reflect.get(eventTarget, prop);
      if (
        (prop === 'target' || prop === 'currentTarget' || prop === 'srcElement') &&
        value === target
      ) {
        return proxy;
      }
      if (typeof value === 'function') {
        return value.bind(eventTarget);
      }
      return value;
    },
  });
}

function isTextResponseType(responseType: XMLHttpRequestResponseType) {
  return responseType === '' || responseType === 'text';
}

function coerceOpenUrl(url: unknown) {
  if (typeof url === 'string') {
    return url;
  }
  if (typeof url === 'symbol') {
    throw new TypeError('Cannot convert a Symbol value to a string');
  }
  return String(url);
}

function parseSocketIOUrl(rawUrl: string | URL) {
  if (rawUrl === '') {
    return undefined;
  }
  try {
    const base =
      typeof document !== 'undefined' &&
      typeof document.baseURI === 'string' &&
      document.baseURI !== ''
        ? document.baseURI
        : typeof location !== 'undefined'
          ? location.href
          : 'https://apex.prosperousuniverse.com/';
    return new URL(rawUrl, base);
  } catch {
    return undefined;
  }
}

function isSocketIOWebSocketUrl(rawUrl: string | URL) {
  const url = parseSocketIOUrl(rawUrl);
  return url !== undefined && /(?:^|\/)socket\.io(?:\/|$)/i.test(url.pathname);
}

function isSocketIOPollingUrl(rawUrl: string) {
  const url = parseSocketIOUrl(rawUrl);
  if (url === undefined) {
    return false;
  }
  const hasSocketIOPath = /(?:^|\/)socket\.io(?:\/|$)/i.test(url.pathname);
  const isPollingQuery =
    url.searchParams.get('transport') === 'polling' && url.searchParams.has('EIO');
  return hasSocketIOPath || isPollingQuery;
}

async function processMessage<T>(data: string, middleware: Middleware<T>) {
  if (typeof data !== 'string' || data.length === 0) {
    return data;
  }
  const engineIOPackets = decodePayload(data);
  const rewrite = await Promise.all(
    engineIOPackets.map(packet => processEngineIOPacket(packet, middleware)),
  );
  return rewrite.some(x => x) ? encodeEIOPacket(engineIOPackets) : data;
}

async function processEngineIOPacket<T>(packet: EIOPacket, middleware: Middleware<T>) {
  if (packet.type !== 'message' || typeof packet.data !== 'string' || packet.data.length === 0) {
    return false;
  }

  const decodedPacket = decodeSIOPacket(packet.data);
  if (!decodedPacket) {
    console.error(`Failed to decode packet: ${packet.data}`);
    return false;
  }

  if (decodedPacket.type === PacketType.CONNECT) {
    // Valid Socket.IO CONNECT packets never carry a numeric ack id (e.g. "404" decodes as id: 4).
    if (decodedPacket.id !== undefined) {
      return false;
    }
    try {
      middleware.onOpen();
    } catch (error) {
      console.error(error);
    }
    return false;
  }

  const data = decodedPacket.data;
  if (
    decodedPacket.type !== PacketType.EVENT ||
    !Array.isArray(data) ||
    data.at(0) !== 'event' ||
    data.at(1) === undefined
  ) {
    return false;
  }

  const payload = data.at(1);
  let rewrite: boolean;
  try {
    rewrite = await middleware.onMessage(payload);
  } catch (error) {
    console.error(error);
    rewrite = false;
  }
  if (rewrite) {
    packet.data = encodeSIOPacket(decodedPacket);
  }
  return rewrite;
}

function encodeMessage<T>(message: T) {
  return encodeEIOPacket({
    type: 'message',
    data: encodeSIOPacket({
      type: PacketType.EVENT,
      nsp: '/',
      data: ['event', message],
    }),
  });
}

function encodeSIOPacket(packet: SIOPacket) {
  const encoder = new Encoder();
  return encoder.encode(packet)[0];
}

function decodeSIOPacket(data: unknown) {
  if (typeof data !== 'string' || data.length === 0) {
    return undefined;
  }
  const decoder = new Decoder();
  let decodedPacket: SIOPacket | undefined;
  decoder.on('decoded', x => (decodedPacket = x));
  try {
    decoder.add(data);
  } catch {
    return undefined;
  }
  return decodedPacket;
}

// 客户端→服务器的请求体（event "message" 的第二参数），用于录制接口。
function decodeRequestMessage(data: unknown) {
  if (typeof data !== 'string') {
    return undefined;
  }
  for (const packet of decodePayload(data)) {
    if (packet.type !== 'message' || typeof packet.data !== 'string') {
      continue;
    }
    const decoded = decodeSIOPacket(packet.data);
    if (
      decoded?.type === PacketType.EVENT &&
      Array.isArray(decoded.data) &&
      decoded.data[0] === 'message'
    ) {
      return decoded.data[1];
    }
  }
  return undefined;
}

function encodeEIOPacket(packet: Arrayable<EIOPacket>) {
  let data: string;
  encodePayload(castArray(packet), newData => {
    data = newData;
  });
  return data!;
}
