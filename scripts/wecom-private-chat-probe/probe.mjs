const PRIVATE_ENTRY = 'single_chat_tools';
const EXPECTATIONS = new Set(['A', 'B', 'group', 'self', 'outside']);
const ENTRIES = new Set([
  PRIVATE_ENTRY, 'group_chat_tools', 'contact_profile', 'normal', 'chat_attachment',
  'single_kf_tools', 'chain_single_chat_tools', 'chain_group_chat_tools',
]);
const TIMED_OUT = Symbol('timed out');

async function within(task, timeoutMs) {
  let handle;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => { handle = setTimeout(() => reject(TIMED_OUT), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(handle);
  }
}

export function validateTestIds({ A, B }) {
  return [A, B].every((id) => typeof id === 'string' && /^[!-~]{3,200}$/.test(id)) && A !== B;
}

export async function registerReadOnly(sdk, { corpId, agentId, url, signature, timeoutMs = 8000 }) {
  if (!/^https:\/\//.test(url) || new URL(url).hash || !/^[\w-]+$/.test(corpId)
      || !/^\d+$/.test(agentId) || !/^\d{10}$/.test(String(signature?.timestamp))
      || !/^[\w-]{1,128}$/.test(signature?.nonceStr ?? '')
      || !/^[0-9a-fA-F]{40}$/.test(signature?.signature ?? '')) {
    throw new Error('应用或签名格式无效');
  }
  sdk.register({
    corpId, agentId,
    jsApiList: ['getContext', 'getCurExternalContact'],
    getAgentConfigSignature(requestedUrl) {
      if (requestedUrl !== url) throw new Error('签名网址不一致');
      return { ...signature };
    },
  });
  await within(() => sdk.ensureAgentConfigReady(), timeoutMs);
}

export function createSampler({ sdk, ids, timeoutMs = 4000 }) {
  if (!validateTestIds(ids)) throw new Error('两个测试身份必须不同');
  const known = new Map([[ids.A, 'A'], [ids.B, 'B']]);
  let generation = 0;
  let sampleCount = 0;

  function invalidate() { ++generation; }

  async function sample(expected) {
    if (!EXPECTATIONS.has(expected)) throw new Error('无效的测试步骤');
    const ownGeneration = ++generation;
    const sample = ++sampleCount;
    const start = performance.now();
    const current = () => ownGeneration === generation;
    const query = (task) => within(task, Math.max(1, timeoutMs - (performance.now() - start)));
    const record = (result, entry = 'unknown', observed = 'none') => ({
      sample, utc: new Date().toISOString(), duration_ms: Math.round(performance.now() - start), expected,
      entry: ENTRIES.has(entry) ? entry : 'unknown', observed, result,
    });
    try {
      const first = (await query(() => sdk.getContext()))?.entry;
      if (!current()) return record('discarded');
      if (!ENTRIES.has(first)) return record('unknown-entry');
      if (first !== PRIVATE_ENTRY) return record('no-external-context', first);

      const peer1 = (await query(() => sdk.getCurExternalContact()))?.userId;
      if (!current()) return record('discarded');
      const middle = (await query(() => sdk.getContext()))?.entry;
      if (!current()) return record('discarded');
      if (middle !== first) return record('context-changed');
      const peer2 = (await query(() => sdk.getCurExternalContact()))?.userId;
      if (!current()) return record('discarded');
      const last = (await query(() => sdk.getContext()))?.entry;
      if (!current()) return record('discarded');
      if (performance.now() - start > timeoutMs) return record('sdk-timeout');
      if (last !== first || peer1 !== peer2) return record('context-changed');
      if (typeof peer2 !== 'string' || !peer2) return record('no-external-id', first);
      const observed = known.get(peer2) ?? 'other';
      return record(expected === observed ? 'labels-match' : 'labels-differ', first, observed);
    } catch (error) {
      if (!current()) return record('discarded');
      if (error?.errMsg === 'getCurExternalContact:fail without context of external contact') {
        return record('no-external-context', PRIVATE_ENTRY);
      }
      if (error?.errMsg === 'getCurExternalContact:fail no permission') return record('sdk-no-permission');
      return record(error === TIMED_OUT ? 'sdk-timeout' : 'sdk-error');
    }
  }

  return { sample, invalidate };
}
