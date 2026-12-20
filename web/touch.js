// The helper paces motion. Only coalesce when the browser has unsent data.
// WebSocket has no drain event, so poll only while a move is pending.
export function touchSender(send, buffered) {
  let first = true;
  let pending = null;
  let timer = null;

  function reset() {
    clearTimeout(timer);
    timer = pending = null;
    first = true;
  }

  function flush() {
    if (!pending) return;
    if (buffered() > 1024) {
      timer = setTimeout(flush, 4);
      return;
    }
    const move = pending;
    timer = pending = null;
    send(move);
  }

  function touch(message) {
    if (message.phase !== 'moved') {
      reset();
      send(message);
    } else if (first) {
      first = false;
      send(message);
    } else {
      pending = message;
      if (timer === null) flush();
    }
  }
  return { touch, reset };
}
