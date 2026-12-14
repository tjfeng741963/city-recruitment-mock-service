# Windows 企微外部私聊只读验收

这个探针独立于招聘服务。在隔离测试账号的聊天工具栏中，用企微官方 JS SDK 读取页面入口和客户 ID，然后用预先确定的 A/B 标签比较。它不会查生产、发送、改备注、写客户端配置、读本地企微数据库，也不会给发送器返回可用凭证。按钮上的 A/B 是人工已知的测试预期，用来发现“窗口已经切到 B，接口仍返回 A”。

## 环境

1. 用已授权且登录的 Windows **测试企微**，准备同名或相似昵称的两个外部测试客户 A/B，以及群聊、自聊作为反例。自建应用须有客户联系权限，测试成员须启用客户联系。在同一个企业和同一应用授权范围内，通过独立可信来源取得 A/B 的官方外部联系人 ID，并记录预期；请勿拿本机数据库里的数字会话 ID 作替代。
2. 用该测试应用已校验的 HTTPS 域名静态托管 `index.html`、`ui.mjs`、`probe.mjs` 和 `wecom-sdk.mjs`，`.mjs` 以 JavaScript MIME 类型提供。在测试应用已有配置中，将此 HTTPS URL 配置为外部单聊聊天工具栏页面。不要放进招聘生产站，也不要加用户统计或外部脚本。普通 Edge 或企业微信工作台不能替代外部私聊工具栏。
3. `wecom-sdk.mjs` 是腾讯企微官方 npm 包 `@wecom/jssdk@2.4.4` 发布的 `dist/wecom.prod.js`，不纳入本仓库。下列无安装命令从 npm 注册表取出，用 `Get-FileHash` 校验发行文件。只复制这四个静态页面文件到测试主机。

   ```powershell
   $probeSampleDir = Join-Path ([System.IO.Path]::GetTempPath()) ('wecom-toolbar-probe-' + [guid]::NewGuid())
   $null = New-Item -ItemType Directory -Path $probeSampleDir
   $probeArchive = Join-Path $probeSampleDir 'wecom-jssdk.tgz'
   Invoke-WebRequest -Uri 'https://registry.npmjs.org/@wecom/jssdk/-/jssdk-2.4.4.tgz' -OutFile $probeArchive
   tar -xf $probeArchive -C $probeSampleDir package/dist/wecom.prod.js
   if ($LASTEXITCODE -ne 0) { throw '企微 SDK 解包失败' }
   $probeSdk = Join-Path $probeSampleDir 'package/dist/wecom.prod.js'
   if ((Get-FileHash -LiteralPath $probeSdk -Algorithm SHA256).Hash -ne '9823D9714A211DCDA5C6A3267D750A32B06AC16327EC58CF3C434AD04FCA71F5') { throw '企微 SDK 校验失败' }
   Copy-Item -LiteralPath $probeSdk -Destination (Join-Path $probeSampleDir 'wecom-sdk.mjs')
   ```

4. 由该测试应用现有签名工具使用**应用身份** `jsapi_ticket` 生成短时签名。签名 URL 是工具栏实际打开的完整 HTTPS URL，保留查询参数、排除 `#` 及之后的内容。页面只接收 `corpId`、`agentId`、`timestamp`、`nonceStr`、`signature` 和两个测试外部联系人 ID；不要粘贴应用 Secret、access token 或 ticket，不把签名、ID 放在网址、命令或文件中。应用与签名数据仅在当前页面内存，表单在提交后清空，日志只含固定标签。宿主页不发数据请求，官方 SDK 通过企微的页面桥接调用。

官方依据：[获取当前客户 ID](https://developer.work.weixin.qq.com/document/path/98360)、[应用身份注册](https://developer.work.weixin.qq.com/document/path/98702)、[客户 ID 作用范围](https://developer.work.weixin.qq.com/document/path/96516)。此探针固定使用已核对的 SDK 与应用身份方式，建议先在当前受支持的 Windows 企微版本验证。

## 验收顺序

1. 在 A 的外部会话工具栏打开并签名初始化，点「私聊 A」。预期 `single_chat_tools` 和 `labels-match/A`。
2. 手动切到 B，保持原工具栏页面（若页面保持打开），马上点「私聊 B」，晚一些再读一次。期望读出 `labels-match/B`。若返回 A，即 `labels-differ/A`，记录为**旧页面仍绑定旧私聊**。若工具栏关闭，记录“旧页已消失”，从 B 的实际工具栏重新打开，初始化后再观察；两次测量的随机 `page` 标记不同，第二次成功不能证明旧页自动更新。
3. 用同样方式切到群聊、自聊，分别选择反例。若页面仍可操作，应该不能返回任何原外部联系人；若进入 B/A 仍得到对方标签，或者反例显示 `labels-differ`，判该场景不合格。群聊可能仅返回 `group_chat_tools`，自聊可能没有该工具栏或没有外部联系人上下文。后两者可安全失效，但不能推论接口可供进程后台查询。`sdk-no-permission`、`sdk-error` 和 `sdk-timeout` 都不是验收通过。
4. 切回 A。用已有测试私聊多做几轮 A→B→A，其中一轮在读值未完成时切换窗口；记录 `context-changed`、`discarded`、页面销毁或原值残留。复制脱敏日志即可，不要截图签名或输入框。

即便每次标签都一致，也只证明这个测试应用在这些**工具栏页面**里看到了正确上下文。它不证明生产 Win 正在选中的会话、其他进程能绑定同一输入点、企微会阻止发送瞬间的窗口切换，或真实消息送达。没有独立验证过的账号与私聊映射，也不能授权自动补发。

本地模拟测试：`npx vitest run tests/wecom-private-chat-probe.test.ts`。它不会连接企微。
