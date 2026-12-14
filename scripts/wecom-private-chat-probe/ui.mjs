import { createSampler, registerReadOnly, validateTestIds } from './probe.mjs';

const element = (id) => document.getElementById(id);
const value = (id) => element(id).value.trim();
const form = element('configure');
const registerButton = element('register');
const observe = element('observe');
const status = element('status');
const log = element('log');
const page = crypto.randomUUID?.() ?? String(Math.round(performance.timeOrigin));
const windowsWecom = location.protocol === 'https:' && /wxwork\//i.test(navigator.userAgent)
  && /win/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent);
let sampler;
let sampleUiGeneration = 0;

function append(record) {
  // Only caller-created category labels are rendered; SDK result objects are never logged.
  log.value = [log.value, JSON.stringify({ page, utc: new Date().toISOString(), ...record })]
    .filter(Boolean).join('\n');
  log.scrollTop = log.scrollHeight;
}

function invalidate() {
  if (!sampler) return;
  ++sampleUiGeneration;
  sampler.invalidate();
  status.textContent = '页面焦点变化，之前的观察已失效。';
  append({ result: 'page-invalidated' });
}

document.addEventListener('visibilitychange', () => { if (document.hidden) invalidate(); });
window.addEventListener('blur', invalidate);
window.addEventListener('pagehide', invalidate);
window.addEventListener('unhandledrejection', (event) => event.preventDefault());

if (windowsWecom) {
  registerButton.disabled = false;
  status.textContent = '请填入隔离测试应用签发的应用身份签名。';
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!windowsWecom || registerButton.disabled) return;
  const ids = { A: value('peer-a'), B: value('peer-b') };
  if (!validateTestIds(ids)) {
    status.textContent = '请填写两个不同、来自同一测试应用的外部联系人 ID。';
    return;
  }
  const config = {
    corpId: value('corp'), agentId: value('agent'), url: location.href.split('#')[0],
    signature: { timestamp: value('timestamp'), nonceStr: value('nonce'), signature: value('signature') },
  };
  registerButton.disabled = true;
  form.reset();
  status.textContent = '正在向企微注册只读接口…';
  try {
    const sdk = await import('./wecom-sdk.mjs');
    await registerReadOnly(sdk, config);
    sampler = createSampler({ sdk, ids });
    observe.disabled = false;
    status.textContent = '只读接口已初始化。请选择当前切换到的会话。';
    append({ result: 'app-configured' });
  } catch {
    status.textContent = '初始化失败。请核对本地 SDK 文件、应用权限、企微版本和当前网址的签名。刷新后重试。';
    append({ result: 'app-config-error' });
  }
});

observe.addEventListener('click', async (event) => {
  const expected = event.target.closest('button[data-expected]')?.dataset.expected;
  if (!sampler || !expected || document.hidden) return;
  const current = ++sampleUiGeneration;
  status.textContent = '正在重新读取工具栏上下文…';
  const observation = await sampler.sample(expected);
  append(observation);
  if (current === sampleUiGeneration) status.textContent = '本次只读观察已记录。';
});
