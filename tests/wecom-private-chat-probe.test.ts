import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createSampler, registerReadOnly, validateTestIds } from '../scripts/wecom-private-chat-probe/probe.mjs';

const ids = { A: 'test-peer-id-A', B: 'test-peer-id-B' };

test('recognizes A, rejects stale A when operator switches to B, then recognizes B; logs no raw IDs', async () => {
  let selected = ids.A;
  const sampler = createSampler({
    ids,
    sdk: {
      getContext: async () => ({ entry: 'single_chat_tools' }),
      getCurExternalContact: async () => ({ userId: selected }),
    },
  });
  assert.equal((await sampler.sample('A')).result, 'labels-match');
  const stale = await sampler.sample('B');
  assert.deepEqual([stale.result, stale.observed], ['labels-differ', 'A']);
  selected = ids.B;
  const current = await sampler.sample('B');
  assert.deepEqual([current.result, current.observed], ['labels-match', 'B']);
  assert.doesNotMatch(JSON.stringify({ stale, current }), /test-peer-id/);
});

test('groups do not read a peer ID and returning a private context for a control is flagged', async () => {
  let entry = 'group_chat_tools';
  let peerReads = 0;
  const sampler = createSampler({
    ids,
    sdk: {
      getContext: async () => ({ entry }),
      getCurExternalContact: async () => (++peerReads, { userId: ids.A }),
    },
  });
  assert.equal((await sampler.sample('group')).result, 'no-external-context');
  assert.equal(peerReads, 0);
  entry = 'single_chat_tools';
  assert.equal((await sampler.sample('self')).result, 'labels-differ');
});

test('a change between the two peer reads is inconclusive even if the final observed person is correct', async () => {
  const observed = [ids.A, ids.B];
  const sampler = createSampler({
    ids,
    sdk: {
      getContext: async () => ({ entry: 'single_chat_tools' }),
      getCurExternalContact: async () => ({ userId: observed.shift() }),
    },
  });
  assert.equal((await sampler.sample('B')).result, 'context-changed');
});

test('hidden-page invalidation and a new sample prevent a delayed A result from being used', async () => {
  let resolveOld;
  let startOld;
  const started = new Promise((resolve) => { startOld = resolve; });
  let calls = 0;
  const sampler = createSampler({
    ids,
    sdk: {
      getContext: async () => ({ entry: 'single_chat_tools' }),
      getCurExternalContact: () => {
        if (calls++) return Promise.resolve({ userId: ids.B });
        return new Promise((resolve) => { resolveOld = resolve; startOld(); });
      },
    },
  });
  const old = sampler.sample('A');
  await started;
  sampler.invalidate();
  assert.equal((await sampler.sample('B')).result, 'labels-match');
  resolveOld({ userId: ids.A });
  const rejected = await old;
  assert.deepEqual([rejected.result, rejected.observed], ['discarded', 'none']);
});

test('times out hanging SDK calls and discards details from provider failures', async () => {
  let outcome = new Promise(() => {});
  const sampler = createSampler({
    ids, timeoutMs: 15,
    sdk: { getContext: () => outcome },
  });
  assert.equal((await sampler.sample('A')).result, 'sdk-timeout');
  outcome = Promise.reject(new Error(`sensitive provider detail ${ids.A}`));
  const result = await sampler.sample('A');
  assert.equal(result.result, 'sdk-error');
  assert.doesNotMatch(JSON.stringify(result), /sensitive|test-peer-id/);
});

test('distinguishes a no-contact control result from missing tool authorization', async () => {
  let error = 'getCurExternalContact:fail without context of external contact';
  const sampler = createSampler({
    ids,
    sdk: {
      getContext: async () => ({ entry: 'single_chat_tools' }),
      getCurExternalContact: async () => { throw { errMsg: error }; },
    },
  });
  assert.equal((await sampler.sample('self')).result, 'no-external-context');
  error = 'getCurExternalContact:fail no permission';
  assert.equal((await sampler.sample('B')).result, 'sdk-no-permission');
});

test('rejects duplicate test identities and case differences are not the same identity', async () => {
  assert.equal(validateTestIds({ A: ids.A, B: ids.A }), false);
  assert.equal(validateTestIds(ids), true);
  const sampler = createSampler({
    ids,
    sdk: {
      getContext: async () => ({ entry: 'single_chat_tools' }),
      getCurExternalContact: async () => ({ userId: ids.A.toLowerCase() }),
    },
  });
  assert.equal((await sampler.sample('A')).observed, 'other');
});

test('registration restricts requested APIs and the short-lived app signature to its exact URL', async () => {
  let options;
  const sdk = {
    register(value) { options = value; },
    ensureAgentConfigReady: async () => {},
  };
  const signature = { timestamp: '1765700000', nonceStr: 'test-nonce', signature: 'a'.repeat(40) };
  const url = 'https://wecom-test.example/probe/?a=1';
  await registerReadOnly(sdk, { corpId: 'ww-test', agentId: '1000001', url, signature });
  assert.deepEqual(options.jsApiList, ['getContext', 'getCurExternalContact']);
  assert.deepEqual(options.getAgentConfigSignature(url), signature);
  assert.throws(() => options.getAgentConfigSignature(`${url}2`), /签名网址不一致/);
  assert.equal(options.getConfigSignature, undefined);
});
