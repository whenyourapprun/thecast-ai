'use strict';

const { randomBytes, randomUUID } = require('node:crypto');

// Only one server process owns the engine. Serialize mutations per conversation,
// including asynchronous model checks, so a later Enter cannot overtake one.
function createPromptQueue(request, checkModel, notify, onProviderError, onProviderSuccess, memory) {
  const states = new Map();
  const locks = new Map();
  const receipts = new Map();
  let waitingBytes = 0;
  let closed = false;

  function serial(id, work) {
    const run = (locks.get(id) || Promise.resolve()).then(work);
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
    return run;
  }

  function snapshot(id) {
    const state = states.get(id);
    return {
      ...(state?.active ? {startedAt:state.active.startedAt} : {}),
      ...(state?.active && !state.paused && state.items.length ? {
        turn:state.active.messageID, activeModel:state.active.model
      } : {}),
      paused: state?.paused || '',
      items: (state?.items || []).map(({key, payload}) => ({
        key, text: payload.parts[0].text.slice(0, 140), image: Boolean(payload.parts[1]?.mime?.startsWith('image/') || payload.parts[1]?.url?.startsWith('data:image/')), filename: payload.parts[1]?.filename,
        model: modelKey(payload)
      }))
    };
  }

  function remove(state, index) {
    const [item] = state.items.splice(index, 1);
    waitingBytes -= item.bytes;
  }

  function changed(id, state) {
    if (!state.active && !state.items.length) states.delete(id);
    notify(id);
  }

  function schedule(id, state) {
    if (closed || state.timer || state.paused || states.get(id) !== state) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      serial(id, async () => {
        if (closed || states.get(id) !== state || state.paused) return;
        try { await advance(id, state); }
        catch {
          // A failed status read is not proof that the active turn finished.
          if (++state.failures >= 5) {
            state.active = null;
            state.paused = '작업 상태를 확인하지 못했습니다.';
            changed(id, state);
          }
        }
        schedule(id, state);
      });
    }, state.failures ? 2500 : 600);
    state.timer.unref();
  }

  function newMessageID() {
    return 'msg_' + (BigInt(Date.now()) << 12n).toString(16) + randomBytes(7).toString('hex');
  }

  function modelKey(payload) {
    return payload.model.providerID + '/' + payload.model.modelID;
  }

  async function send(id, payload, messageID = newMessageID()) {
    // Correlate the eventual assistant reply even if prompt_async returns
    // before the engine first reports 'busy'.
    let submitted = payload;
    if (memory) {
      try { submitted = await memory.prepare(payload); } catch {}
    }
    await request('/session/' + id + '/prompt_async', { ...submitted, messageID });
    if (memory) {
      try { await memory.capture(payload.parts[0].text); } catch {}
    }
    return { messageID, model:modelKey(payload), startedAt:Date.now() };
  }

  async function advance(id, state) {
    const status = (await request('/session/status'))[id];
    if (status && status.type !== 'idle') { state.failures = 0; return; }
    if (state.active) {
      const [last] = await request('/session/' + id + '/message?limit=1');
      const info = last?.info;
      if (info?.role !== 'assistant' || info.parentID !== state.active.messageID || !info.time.completed) {
        throw new Error('아직 응답 완료를 확인할 수 없습니다.');
      }
      const failed = state.active;
      state.active = null;
      if (!info.error && onProviderSuccess && failed.payload) {
        try { onProviderSuccess(failed.payload); } catch {}
      }
      if (info.error && onProviderError && !failed.retried && failed.payload) {
        const alternate = await onProviderError(failed.payload, info.error).catch(() => null);
        if (alternate) {
          await checkModel(alternate.model);
          state.active = { ...(await send(id, alternate)), payload: alternate, retried: true };
          state.failures = 0;
          changed(id, state);
          return;
        }
      }
      if (info.error) state.paused = '이전 작업이 중지되었거나 실패했습니다.';
    }
    state.failures = 0;
    if (!state.paused && state.items.length) {
      const [permissions, questions] = await Promise.all([request('/permission'), request('/question')]);
      if ([...permissions, ...questions].some(item => item.sessionID === id)) return;
      const next = state.items[0];
      try {
        await checkModel(next.payload.model);
        if (closed) return;
        state.active = { ...(await send(id, next.payload)), payload: next.payload };
        remove(state, 0);
      } catch {
        state.paused = '전송을 확인하지 못했습니다. 대화와 모델 상태를 확인한 뒤 재개하세요.';
      }
    }
    changed(id, state);
  }

  async function submit(id, payload, token) {
    const receipt = token && id + '/' + token;
    if (receipt && receipts.has(receipt)) return snapshot(id);
    const state = states.get(id) || { active:null, items:[], paused:'', failures:0 };
    if (state.active || state.items.length) {
      const bytes = Buffer.byteLength(payload.parts[0].text) + (payload.parts[1]?.url.length || 0);
      if (state.items.length >= 20 || waitingBytes + bytes > 64 * 1024 * 1024) {
        throw new Error('대기열이 가득 찼습니다. 대기 메시지를 정리한 뒤 다시 보내세요.');
      }
      state.items.push({ key:randomUUID(), payload, bytes });
      waitingBytes += bytes;
    } else {
      const status = (await request('/session/status'))[id];
      if (status && status.type !== 'idle') throw new Error('이 세션에서 다른 작업이 진행 중입니다. 잠시 후 다시 보내세요.');
      state.active = { ...(await send(id, payload)), payload };
    }
    if (receipt) {
      receipts.set(receipt, true);
      if (receipts.size > 2048) receipts.delete(receipts.keys().next().value);
    }
    states.set(id, state);
    changed(id, state);
    schedule(id, state);
    return snapshot(id);
  }

  async function steer(id, key, turn) {
    const state = states.get(id);
    const index = state?.items.findIndex(item => item.key === key) ?? -1;
    if (index < 0) throw new Error('이미 처리된 요청입니다.');
    if (!state.active || state.active.messageID !== turn || state.paused) {
      throw new Error('현재 작업이 변경되었거나 멈췄습니다. 대기열을 다시 확인하세요.');
    }
    const { payload } = state.items[index];
    if (state.active.model !== modelKey(payload)) {
      throw new Error('현재 작업과 같은 모델의 메시지만 바로 지시할 수 있습니다.');
    }
    await checkModel(payload.model);
    const status = (await request('/session/status'))[id];
    if (closed || !status || status.type === 'idle') {
      throw new Error('진행 중인 작업이 없습니다. 대기열을 다시 확인하세요.');
    }

    // OpenCode 1.19's running prompt loop consumes newly posted user input at
    // its next step. Keep the original turn alive, including any permission wait.
    const messageID = newMessageID();
    try {
      await send(id, payload, messageID);
    } catch {
      // A lost response does not imply rejection. Never auto-replay an
      // ambiguous instruction that might already be in the conversation.
      const saved = await request('/session/' + id + '/message/' + messageID).catch(() => null);
      if (saved?.info?.id !== messageID || saved.info.role !== 'user') {
        state.active = null;
        state.paused = '지시 전달을 확인하지 못했습니다. 대화에 등록됐는지 확인한 뒤 재개하세요.';
        changed(id, state);
        throw new Error(state.paused);
      }
    }
    state.active.messageID = messageID;
    state.failures = 0;
    remove(state, index);
    changed(id, state);
    return snapshot(id);
  }

  async function abort(id) {
    const state = states.get(id);
    if (state) {
      state.active = null;
      state.paused = '작업을 중지했습니다.';
      changed(id, state);
    }
    // Keep queued work paused even when abort acknowledgement is lost.
    await request('/session/' + id + '/abort', {});
  }

  function edit(id, key) {
    const state = states.get(id);
    if (!state?.items.length) throw new Error('이미 처리된 요청입니다.');
    if (key) {
      const index = state.items.findIndex(item => item.key === key);
      if (index < 0) throw new Error('이미 처리된 요청입니다.');
      remove(state, index);
    } else {
      state.paused = '';
      state.failures = 0;
      schedule(id, state);
    }
    changed(id, state);
    return snapshot(id);
  }

  function close() {
    closed = true;
    for (const state of states.values()) clearTimeout(state.timer);
  }
  return { serial, submit, snapshot, abort, edit, steer, close, active:id => !!states.get(id)?.active };
}

module.exports = { createPromptQueue };
