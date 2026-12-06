/**
 * 客户端版本与服务器部署版本的比对。
 *
 * 只判断"是否一致"，不推断谁新谁旧：客户端可能装的是预发包，服务器也可能
 * 因为回滚跑着旧提交。任一版本为空（镜像没注入提交号、客户端旧版没上报）
 * 都不做判断，避免把"未知"显示成"需更新"。
 */
export function versionOutdated(
  serverCommit: string | null | undefined,
  installedCommit: string | null | undefined,
): boolean {
  const server = (serverCommit || '').trim();
  const installed = (installedCommit || '').trim();
  return server.length > 0 && installed.length > 0 && server !== installed;
}
