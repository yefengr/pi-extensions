import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { zstdDecompressSync } from 'node:zlib';
import { setTimeout as pause } from 'node:timers/promises';

export function credential(id, version = 1, valid = true) {
  const accountId = `fixture-${id}`;
  const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: accountId }, version };
  return { type: 'oauth', accountId, access: `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`,
    refresh: `fixture-${id}-${version}`, expires: Date.now() + (valid ? 3_600_000 : -60_000) };
}

// 离线响应只返回固定文本。图片请求在检查认证后终止，不生成任何图片。
function replyEvents() {
  const id = `resp_${randomUUID()}`;
  const item = { type: 'message', id: `msg_${randomUUID()}`, status: 'completed', role: 'assistant',
    content: [{ type: 'output_text', text: 'fixture-ok', annotations: [] }] };
  return [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } },
  ];
}
function sse() {
  return new Response(replyEvents().map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

export function offline() {
  const packets = [], refreshes = [], logins = [], unexpected = [], rejected = new Set();
  const login = { user: null };
  const deny = () => { unexpected.push('network'); throw new Error('offline only'); };
  net.Socket.prototype.connect = deny;
  const sockets = [], frames = [], history = new Map(), models = new Map();
  function record(headers, packet, kind) {
    const marker = JSON.stringify(kind === 'image' ? packet.prompt : packet.input).match(/POC_\d+/g)?.at(-1);
    assert.ok(marker, 'Unattributed request');
    const account = headers.get('chatgpt-account-id');
    assert.match(account, /^fixture-[ABC]$/);
    const id = account.slice(-1);
    const version = [1, 2, 3, 4].find(n => headers.get('authorization') === `Bearer ${credential(id, n).access}`);
    assert.ok(version, 'Credential did not match account');
    packets.push({ marker, kind, id, version });
    if (kind === 'chat') models.set(marker, packet.model);
    return id;
  }
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    constructor(url, options) {
      super();
      if (String(url) !== 'wss://chatgpt.com/backend-api/codex/responses') deny();
      this.headers = new Headers(options.headers);
      this.index = sockets.length;
      sockets.push(this.headers.get('chatgpt-account-id'));
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    send(text) {
      try {
        const packet = JSON.parse(text);
        assert.equal(packet.type, 'response.create');
        const id = record(this.headers, packet, 'chat');
        frames.push(this.index);
        if (packet.previous_response_id) assert.equal(history.get(packet.previous_response_id), id);
        const events = replyEvents();
        history.set(events[0].response.id, id);
        setImmediate(() => {
          for (const event of events) this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
        });
      } catch (error) { unexpected.push(error.message); throw error; }
    }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  };
  let overlap = 0, busy = 0;
  globalThis.fetch = async (input, init) => {
    try {
      const req = new Request(input, init);
      assert.equal(req.method, 'POST');
      if (req.url === 'https://auth.openai.com/api/accounts/deviceauth/usercode') {
        assert.ok(['A', 'B'].includes(login.user));
        return Response.json({ device_auth_id: 'offline', user_code: 'fixture', interval: 0 });
      }
      if (req.url === 'https://auth.openai.com/api/accounts/deviceauth/token') {
        assert.equal((await req.json()).device_auth_id, 'offline');
        return Response.json({ authorization_code: 'fixture-code', code_verifier: 'offline-verifier' });
      }
      if (req.url === 'https://auth.openai.com/oauth/token') {
        const form = new URLSearchParams(await req.text());
        if (form.get('grant_type') === 'authorization_code') {
          assert.equal(form.get('code'), 'fixture-code');
          assert.ok(['A', 'B'].includes(login.user));
          const fresh = credential(login.user);
          logins.push(login.user);
          return Response.json({ access_token: fresh.access, refresh_token: fresh.refresh, expires_in: 3600 });
        }
        assert.equal(form.get('grant_type'), 'refresh_token');
        const match = /^fixture-([ABC])-(\d+)$/.exec(form.get('refresh_token'));
        assert.ok(match, 'Unexpected refresh input');
        const [, id, version] = match;
        refreshes.push(`${id}${version}`);
        await pause(35);
        if (rejected.has(id)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
        const next = credential(id, Number(version) + 1);
        return Response.json({ access_token: next.access, refresh_token: next.refresh, expires_in: 3600 });
      }
      const kind = req.url === 'https://chatgpt.com/backend-api/codex/images/generations' ? 'image' : 'chat';
      if (kind === 'chat') assert.equal(req.url, 'https://chatgpt.com/backend-api/codex/responses');
      const packet = req.headers.get('content-encoding') === 'zstd'
        ? JSON.parse(zstdDecompressSync(Buffer.from(await req.arrayBuffer())).toString()) : await req.json();
      record(req.headers, packet, kind);
      busy++; overlap = Math.max(overlap, busy);
      await pause(35);
      busy--;
      if (kind === 'image') return Response.json({ error: { message: 'offline image stop' } }, { status: 400 });
      return sse();
    } catch (error) {
      unexpected.push(error.message);
      throw error;
    }
  };
  return { packets, models, refreshes, unexpected, rejected, login, logins, sockets, frames, get overlap() { return overlap; } };
}
