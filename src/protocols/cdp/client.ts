export interface CDPMessage {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  sessionId?: string;
  error?: { code: number; message: string; data?: any };
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 60000;

interface PendingRequest {
  method: string;
  resolve: (res: any) => void;
  reject: (err: any) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Chrome DevTools Protocol client.
 *
 * Connects to the browser-level endpoint (from /json/version) and drives one page
 * through a flattened target session: `attachToPage` sets `sessionId`, after which
 * every `send` is routed to that page. Browser-level commands (Target.*) are sent
 * with `{ browserLevel: true }`.
 */
export class CDPClient {
  private ws: WebSocket | null = null;
  private messageId = 1;
  private pendingRequests = new Map<number, PendingRequest>();
  private eventHandlers = new Map<string, ((params: any) => void)[]>();
  /** Called when the connection closes on its own (not through close()). */
  public onClose?: () => void;
  /** Handlers that get an event from every session, with its sessionId (see onAnySession). */
  private anySessionHandlers = new Map<string, ((params: any, sessionId?: string) => void)[]>();
  public sessionId: string | null = null;

  constructor(private wsUrl: string, private defaultTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {}

  static async discoverWebSocketUrl(port: number): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!res.ok) {
      throw new Error(`Failed to query CDP discovery endpoint on port ${port}: ${res.statusText}`);
    }
    const data = await res.json() as { webSocketDebuggerUrl?: string };
    if (!data.webSocketDebuggerUrl) {
      throw new Error(`No webSocketDebuggerUrl found on port ${port}`);
    }
    return data.webSocketDebuggerUrl;
  }

  async connect(timeoutMs = 10000): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new Error(`Timeout connecting to CDP at ${this.wsUrl}`));
      }, timeoutMs);

      try {
        this.ws = new WebSocket(this.wsUrl);

        this.ws.onopen = () => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            resolve();
          }
        };

        this.ws.onerror = () => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(new Error(`Failed to connect to CDP at ${this.wsUrl}`));
          }
        };

        this.ws.onmessage = (event) => {
          let data: CDPMessage;
          try {
            data = JSON.parse(event.data.toString());
          } catch (e) {
            console.error('Failed to parse CDP message:', e);
            return;
          }
          if (data.id !== undefined) {
            const pending = this.pendingRequests.get(data.id);
            if (!pending) return;
            this.pendingRequests.delete(data.id);
            if (pending.timer) clearTimeout(pending.timer);
            if (data.error) {
              pending.reject(new Error(`CDP Error (${data.error.code}) in ${pending.method}: ${data.error.message}`));
            } else {
              pending.resolve(data.result);
            }
          } else if (data.method) {
            for (const fn of this.anySessionHandlers.get(data.method) ?? []) {
              try {
                fn(data.params, data.sessionId);
              } catch (e) {
                console.error(`CDP event handler for ${data.method} failed:`, e);
              }
            }
            // Only deliver events for the attached page (or browser-level events).
            if (data.sessionId && this.sessionId && data.sessionId !== this.sessionId) return;
            const listeners = this.eventHandlers.get(data.method);
            if (listeners) {
              for (const fn of [...listeners]) {
                try {
                  fn(data.params);
                } catch (e) {
                  console.error(`CDP event handler for ${data.method} failed:`, e);
                }
              }
            }
          }
        };

        const ws = this.ws;
        ws.onclose = () => {
          // close() clears this.ws first, so a match means the other end went away.
          const unexpected = this.ws === ws;
          this.rejectAll(new Error('CDP WebSocket closed'));
          if (unexpected) {
            this.ws = null;
            this.onClose?.();
          }
        };
      } catch (err) {
        clearTimeout(timer);
        settled = true;
        reject(err);
      }
    });
  }

  /** The page target the client is attached to (see attachToPage / useSession). */
  public targetId: string | null = null;

  /**
   * Attach to an existing page target (creating one if none exists) using a
   * flattened session, so Page/Runtime/DOM/Network commands work.
   */
  async attachToPage(): Promise<string> {
    const { targetInfos = [] } = await this.send('Target.getTargets', {}, { browserLevel: true });
    let target = targetInfos.find((t: any) => t.type === 'page');
    let targetId: string = target?.targetId;
    if (!targetId) {
      const created = await this.send('Target.createTarget', { url: 'about:blank' }, { browserLevel: true });
      targetId = created.targetId;
    }
    const sessionId = await this.attachToTarget(targetId);
    this.useSession(targetId, sessionId);
    return sessionId;
  }

  /** Open a flattened session to a target without switching to it. */
  async attachToTarget(targetId: string): Promise<string> {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }, { browserLevel: true });
    if (!sessionId) throw new Error(`Failed to attach to CDP page target ${targetId}`);
    return sessionId;
  }

  /** Route commands, and page events, to this session from now on (switching tabs). */
  useSession(targetId: string, sessionId: string): void {
    this.targetId = targetId;
    this.sessionId = sessionId;
  }

  async send(
    method: string,
    params: Record<string, any> = {},
    options: { timeoutMs?: number; browserLevel?: boolean; sessionId?: string } = {}
  ): Promise<any> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP WebSocket is not open');
    }

    const id = this.messageId++;
    const payload: CDPMessage & { params: any } = { id, method, params };
    const sessionId = options.sessionId ?? this.sessionId;
    if (sessionId && !options.browserLevel) payload.sessionId = sessionId;
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pendingRequests.delete(id);
            reject(new Error(`CDP request ${method} timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      this.pendingRequests.set(id, { method, resolve, reject, timer });
      this.ws!.send(JSON.stringify(payload));
    });
  }

  on(event: string, callback: (params: any) => void): void {
    const handlers = this.eventHandlers.get(event) || [];
    handlers.push(callback);
    this.eventHandlers.set(event, handlers);
  }

  /**
   * Like on(), but for events from every attached session, not only the current one, with the
   * session they came from (e.g. a dialog in a background tab, which must still be answered).
   */
  onAnySession(event: string, callback: (params: any, sessionId?: string) => void): void {
    const handlers = this.anySessionHandlers.get(event) || [];
    handlers.push(callback);
    this.anySessionHandlers.set(event, handlers);
  }

  off(event: string, callback: (params: any) => void): void {
    const handlers = this.eventHandlers.get(event);
    if (!handlers) return;
    const idx = handlers.indexOf(callback);
    if (idx >= 0) handlers.splice(idx, 1);
  }

  /** Resolve with the params of the next matching event, or reject after timeoutMs. */
  waitForEvent(event: string, predicate: (params: any) => boolean = () => true, timeoutMs = this.defaultTimeoutMs): {
    promise: Promise<any>;
    cancel: () => void;
  } {
    let handler: (params: any) => void = () => {};
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = () => {
      this.off(event, handler);
      if (timer) clearTimeout(timer);
    };
    const promise = new Promise<any>((resolve, reject) => {
      handler = (params) => {
        if (!predicate(params)) return;
        cancel();
        resolve(params);
      };
      this.on(event, handler);
      timer = setTimeout(() => {
        cancel();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${event}`));
      }, timeoutMs);
    });
    return { promise, cancel };
  }

  private rejectAll(err: Error): void {
    for (const [, req] of this.pendingRequests) {
      if (req.timer) clearTimeout(req.timer);
      req.reject(err);
    }
    this.pendingRequests.clear();
  }

  close(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.rejectAll(new Error('CDP client closed'));
  }
}
