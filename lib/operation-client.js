// Bounded, reconnecting observer only. Disconnect/timeout never cancels the server's job.
import { api, ApiError } from './client.js';
import { TERMINAL } from './portals.js';

export async function watchOperation(id, { after = 0, timeoutMs = 300000, onEvent = () => {}, request = api } = {}) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3600000) throw new Error('Invalid watch cursor or timeout (maximum one hour).');
  const end = Date.now() + timeoutMs;
  let cursor = after, observerFailed = false;
  const route = `/api/operations/${encodeURIComponent(id)}`;
  while (Date.now() < end) {
    let response;
    try {
      response = await request('GET', `${route}/events?after=${cursor}`, undefined, { raw: true, timeoutMs: Math.max(1, end - Date.now()) });
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true }).replace(/\r/g, '');
        if (buffer.length > 1024 * 1024) throw new Error('Operation event exceeded the observer buffer limit.');
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const seq = block.match(/^id: (\d+)$/m)?.[1];
          const event = block.match(/^event: (\w+)$/m)?.[1];
          const data = block.split('\n').filter((x) => x.startsWith('data: ')).map((x) => x.slice(6)).join('\n');
          if (!seq || !data) continue;
          const value = JSON.parse(data);
          const nextCursor = Number(seq);
          if (!Number.isSafeInteger(nextCursor)) throw new Error('Invalid operation event sequence.');
          try { onEvent({ event, sequence: nextCursor, data: value }); }
          catch (error) { observerFailed = true; throw error; }
          cursor = nextCursor;
          if (TERMINAL.has(value.status)) return { timedOut: false, lastEventId: cursor, status: value.status };
        }
      }
      if (Date.now() < end) {
        const { operation } = await request('GET', route, undefined, { timeoutMs: Math.max(1, end - Date.now()) });
        if (TERMINAL.has(operation.status)) return { timedOut: false, lastEventId: cursor, status: operation.status };
      }
    } catch (error) {
      if (observerFailed) throw error;
      if (error instanceof ApiError && error.status < 500) throw error;
      // Only transport interruptions are retried. Malformed events and observer errors fail.
      if (!(error instanceof ApiError) && !['TypeError', 'AbortError', 'TimeoutError'].includes(error.name)) throw error;
    } finally { await response?.body?.cancel().catch(() => {}); }
    if (Date.now() < end) await new Promise((r) => setTimeout(r, Math.min(500, end - Date.now())));
  }
  return { timedOut: true, lastEventId: cursor, status: 'observation_timeout' };
}
