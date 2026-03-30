import WebSocket from "ws";

export type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
};

export type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type WsJsonRpcClientOptions = {
  url: string;
  timeoutMs?: number;
  onNotification?: (method: string, params: unknown) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (err: Error) => void;
};

/**
 * Minimal JSON-RPC 2.0 client over WebSocket.
 * Supports request/response (with id matching), notifications (no id),
 * and incoming server-initiated notifications.
 */
export class WsJsonRpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private notificationHandlers = new Map<string, Array<(params: unknown) => void>>();
  private defaultOnNotification: ((method: string, params: unknown) => void) | undefined;
  private onCloseCallback: ((code: number, reason: string) => void) | undefined;
  private onErrorCallback: ((err: Error) => void) | undefined;
  private timeoutMs: number;
  private _connected = false;
  private _closed = false;

  constructor(private readonly options: WsJsonRpcClientOptions) {
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.defaultOnNotification = options.onNotification;
    this.onCloseCallback = options.onClose;
    this.onErrorCallback = options.onError;
  }

  get connected(): boolean {
    return this._connected;
  }

  get closed(): boolean {
    return this._closed;
  }

  async connect(): Promise<void> {
    if (this._closed) {
      throw new Error("Client is closed");
    }
    if (this._connected) {
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.options.url);
      this.ws = ws;

      ws.on("open", () => {
        this._connected = true;
        resolve();
      });

      ws.on("message", (data) => {
        this.handleMessage(data);
      });

      ws.on("close", (code, reason) => {
        this._connected = false;
        this.rejectAllPending(new Error(`WebSocket closed: ${code} ${reason.toString()}`));
        this.onCloseCallback?.(code, reason.toString());
      });

      ws.on("error", (err) => {
        if (!this._connected) {
          reject(err);
          return;
        }
        this.onErrorCallback?.(err);
      });
    });
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!this.ws || !this._connected) {
      throw new Error("WebSocket not connected");
    }

    const id = this.nextId++;
    const msg: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC request timeout: ${method} (id=${id})`));
      }, this.timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (r: unknown) => void,
        reject,
        timer,
      });

      this.ws!.send(JSON.stringify(msg));
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.ws || !this._connected) {
      throw new Error("WebSocket not connected");
    }

    const msg: JsonRpcNotification = { jsonrpc: "2.0", method, params };
    this.ws.send(JSON.stringify(msg));
  }

  on(method: string, handler: (params: unknown) => void): () => void {
    let handlers = this.notificationHandlers.get(method);
    if (!handlers) {
      handlers = [];
      this.notificationHandlers.set(method, handlers);
    }
    handlers.push(handler);
    return () => {
      const list = this.notificationHandlers.get(method);
      if (list) {
        const idx = list.indexOf(handler);
        if (idx >= 0) {
          list.splice(idx, 1);
        }
      }
    };
  }

  close(): void {
    this._closed = true;
    this._connected = false;
    this.rejectAllPending(new Error("Client closed"));
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private handleMessage(data: WebSocket.RawData): void {
    const raw =
      typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Array.isArray(data) && data.every((b): b is Buffer => Buffer.isBuffer(b))
            ? Buffer.concat(data).toString("utf8")
            : data instanceof ArrayBuffer
              ? Buffer.from(data).toString("utf8")
              : null;

    if (!raw) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }

    const msg = parsed as Record<string, unknown>;
    if (msg.jsonrpc !== "2.0") {
      return;
    }

    // Response to a request (has id)
    if ("id" in msg && typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) {
        return;
      }
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);

      if (msg.error) {
        const err = msg.error as { code: number; message: string; data?: unknown };
        const error = new Error(`JSON-RPC error ${err.code}: ${err.message}`);
        (error as unknown as Record<string, unknown>).code = err.code;
        (error as unknown as Record<string, unknown>).data = err.data;
        pending.reject(error);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-initiated notification (no id, has method)
    if ("method" in msg && typeof msg.method === "string") {
      const method = msg.method;
      const params = msg.params;
      const handlers = this.notificationHandlers.get(method);
      if (handlers && handlers.length > 0) {
        for (const h of handlers) {
          try {
            h(params);
          } catch {
            // swallow handler errors
          }
        }
      } else {
        this.defaultOnNotification?.(method, params);
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }
}
