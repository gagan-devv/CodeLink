import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const createdSockets: MockBrowserWebSocket[] = [];

class MockBrowserWebSocket {
  static OPEN = 1;
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send = vi.fn();
  close = vi.fn();

  constructor(
    public url: string,
    public protocols?: string | string[]
  ) {
    createdSockets.push(this);
  }
}

import { wsManager } from './WsManager';

describe('WsManager', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    createdSockets.length = 0;
    globalThis.WebSocket = MockBrowserWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    wsManager.disconnect();
    globalThis.WebSocket = originalWebSocket;
  });

  it('sends the JWT in Sec-WebSocket-Protocol and never in the URL', () => {
    wsManager.connect('wss://relay.codelink.io/ws', 'header.payload.sig');

    expect(createdSockets).toHaveLength(1);
    const sock = createdSockets[0];
    expect(sock.url).toBe('wss://relay.codelink.io/ws');
    expect(sock.url).not.toContain('token=');
    expect(sock.url).not.toContain('header.payload.sig');
    expect(sock.protocols).toEqual(['codelink.jwt.header.payload.sig']);
  });
});
