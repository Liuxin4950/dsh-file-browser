// ============================================================================
// dsh-file-browser —— host 端(跑在 DSH 的 Node 进程里)
//
// 职责:给浏览器端的文件树界面提供 3 个只读 HTTP 接口。
//   1. GET /api/file-browser/list       列出某个目录下的条目
//   2. GET /api/file-browser/read       读取一个文本文件的内容(带大小限制)
//   3. GET /api/file-browser/git-status 返回目录的 git 状态映射(供前端打标记)
//
// 安全模型(锁定"当前对话的工作目录"):
//   - 前端把会话的 cwd 作为 query 参数传给每个接口;
//   - 本端先校验这个 cwd 必须位于"工作区根"(sandboxPolicy.workspaceRoot)内,
//     否则一律退回工作区根 —— 前端无法用任意路径探测系统目录;
//   - 之后每个相对路径都用 resolveInside() 解析,拒绝任何跳出根目录的
//     目标(../ 之类),返回 403;
//   - 符号链接防护:resolveInsideReal() 用 realpath 复核,防住"根目录内的
//     符号链接指向根外"的逃逸(已通过攻击测试验证)。
//
// 写法约定(来自 mneme 的生产经验):
//   - apply 必须是箭头函数。Cordis 4 会把带 prototype 的函数当作类构造器
//     (new apply(...)) 并丢弃返回值,那样卸载清理器永远不会执行。
// ============================================================================

import { promises as fsp } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { URL } from "node:url";

const execFileAsync = promisify(execFile);

// 单个文本文件的最大读取量(256K 字符,UTF-16 计)。超过部分截断,
// 并在响应里用 truncated 标记。
const MAX_READ_CHARS = 256 * 1024;

// 允许读取的最大文件体积(5 MB)。超过直接拒绝,连内容都不读,
// 防止误点大日志/大二进制把页面和内存拖垮。
const MAX_FILE_BYTES = 5 * 1024 * 1024;

// git 状态接口最多返回的条目数(防御超大仓库)。
const MAX_GIT_ENTRIES = 2000;

export const name = "dsh-file-browser";

// webServer 是硬依赖:没有它本插件没有存在意义。声明 inject 后 Cordis
// 会等 webServer 激活再执行 apply —— 若用 ctx.get 可选读取,插件行
// 加载早于 webServer 时会拿到 undefined 而静默退出(踩过的坑)。
export const inject = ["webServer"];

export const apply = (ctx) => {
  const webServer = ctx.webServer;

  // 工作区根:安全校验的锚点。sandboxPolicy 不在时退回进程 cwd。
  const sandboxPolicy = ctx.get("sandboxPolicy");
  const workspaceRoot = resolve(sandboxPolicy?.workspaceRoot ?? process.cwd());

  // 收集所有注册的 disposer,卸载时统一移除。
  const disposers = [];

  /** 统一发送 JSON 响应。 */
  function sendJson(res, status, payload) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }

  /** 把 Node 错误码翻译成 HTTP 语义。 */
  function statusForError(error) {
    if (error.code === "ENOENT") return { status: 404, error: "not-found" };
    if (error.code === "ENOTDIR") return { status: 400, error: "not-a-directory" };
    if (error.code === "EACCES") return { status: 403, error: "permission-denied" };
    return { status: 500, error: "internal" };
  }

  /**
   * 把 root 之内的相对目标解析成绝对路径。
   * 返回 null 表示目标越界(如 ../ 逃逸)——调用方必须拒绝该请求。
   */
  function resolveInside(root, target) {
    const absolute = resolve(root, target ?? ".");
    const rel = relative(root, absolute);
    // relative 结果等于 ".." 或以 "..<分隔符>" 开头 = 在 root 之外。
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return absolute;
  }

  /**
   * resolveInside + 符号链接防护:先按字符串解析,再对真实路径(realpath)
   * 复核一遍。字符串检查防不住"根目录内的符号链接指向根外"——
   * 例如 root 里的 link -> /etc,resolve 结果仍在 root 字符串内,
   * 但实际读的是 /etc。realpath 把链接展开后再比对一次,越界返回 null。
   */
  async function resolveInsideReal(root, target) {
    const absolute = resolveInside(root, target);
    if (absolute === null) return null;
    try {
      const [rootReal, targetReal] = await Promise.all([
        fsp.realpath(root),
        fsp.realpath(absolute)
      ]);
      const rel = relative(rootReal, targetReal);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
      return absolute;
    } catch {
      // realpath 失败(目标不存在等)按拒绝处理,交给上层返回 404/403
      return null;
    }
  }

  /**
   * 解析单个请求的浏览根:
   * query 里的 cwd 若位于工作区根之内就用它,否则一律退回工作区根。
   * 除字符串检查外同样做 realpath 复核,防止把指向工作区外的符号链接
   * 当作 cwd 传入。
   */
  async function rootFor(req) {
    const url = new URL(req.url, "http://localhost");
    const cwd = url.searchParams.get("cwd");
    if (!cwd) return workspaceRoot;
    const absolute = resolveInside(workspaceRoot, resolve(cwd));
    if (absolute === null) return workspaceRoot;
    try {
      const [rootReal, targetReal] = await Promise.all([
        fsp.realpath(workspaceRoot),
        fsp.realpath(absolute)
      ]);
      const rel = relative(rootReal, targetReal);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return workspaceRoot;
      return absolute;
    } catch {
      // 目标不存在/不可读:退回工作区根,而不是报错
      return workspaceRoot;
    }
  }

  // --------------------------------------------------------------------------
  // 接口 1:列出目录
  // 参数:cwd(浏览根)、path(相对根的子路径,空 = 根本身)
  // 返回:{ root, path, entries: [{ name, kind: "dir"|"file", size }] }
  // 排序:目录在前、文件在后,同类按名字升序。
  // --------------------------------------------------------------------------
  disposers.push(webServer.register({
    kind: "exact",
    path: "/api/file-browser/list",
    async handler(req, res) {
      try {
        const root = await rootFor(req);
        const url = new URL(req.url, "http://localhost");
        const requested = url.searchParams.get("path") ?? "";
        const target = await resolveInsideReal(root, requested);
        if (target === null) {
          sendJson(res, 403, { error: "outside-root" });
          return;
        }

        const dirents = await fsp.readdir(target, { withFileTypes: true });
        const entries = [];
        for (const dirent of dirents) {
          const fullPath = join(target, dirent.name);
          let kind = dirent.isDirectory() ? "dir" : "file";
          let size = 0;
          try {
            // 用 stat 跟随符号链接:链接指向目录就按目录展示。
            const stat = await fsp.stat(fullPath);
            kind = stat.isDirectory() ? "dir" : "file";
            size = stat.size;
          } catch {
            // stat 失败(例如断开的符号链接)时保留 dirent 的判断。
          }
          entries.push({ name: dirent.name, kind, size });
        }

        // 目录优先,其次按名字排序。
        entries.sort((left, right) => {
          if (left.kind !== right.kind) return left.kind === "dir" ? -1 : 1;
          return left.name.localeCompare(right.name);
        });

        sendJson(res, 200, { root, path: requested, entries });
      } catch (error) {
        const { status, error: code } = statusForError(error);
        sendJson(res, status, { error: code });
      }
    }
  }));

  // --------------------------------------------------------------------------
  // 接口 2:读取文件内容
  // 参数:cwd、path
  // 返回(文本):{ binary: false, size, content, truncated }
  // 返回(二进制):{ binary: true, size }
  // 说明:文本只读前 MAX_READ_CHARS 个字符,截断时 truncated = true;
  //       体积超过 MAX_FILE_BYTES 的文件直接返回 413,不读内容。
  // --------------------------------------------------------------------------
  disposers.push(webServer.register({
    kind: "exact",
    path: "/api/file-browser/read",
    async handler(req, res) {
      try {
        const root = await rootFor(req);
        const url = new URL(req.url, "http://localhost");
        const target = await resolveInsideReal(root, url.searchParams.get("path") ?? "");
        if (target === null) {
          sendJson(res, 403, { error: "outside-root" });
          return;
        }

        const stat = await fsp.stat(target);
        if (stat.isDirectory()) {
          sendJson(res, 400, { error: "is-directory" });
          return;
        }
        if (stat.size > MAX_FILE_BYTES) {
          sendJson(res, 413, { error: "too-large", size: stat.size });
          return;
        }

        // 5 MB 以内整体读入内存,可控。
        const bytes = await fsp.readFile(target);

        // 含 NUL 字节视为二进制,不做文本解码。
        if (bytes.includes(0)) {
          sendJson(res, 200, { binary: true, size: stat.size });
          return;
        }

        const text = bytes.toString("utf8");
        const truncated = text.length > MAX_READ_CHARS;
        sendJson(res, 200, {
          binary: false,
          size: stat.size,
          content: truncated ? text.slice(0, MAX_READ_CHARS) : text,
          truncated
        });
      } catch (error) {
        const { status, error: code } = statusForError(error);
        sendJson(res, status, { error: code });
      }
    }
  }));

  // --------------------------------------------------------------------------
  // 接口 3:git 状态
  // 参数:cwd(浏览根)
  // 返回:{ isRepo: false } 或 { isRepo: true, root, status: { 相对路径: "M" } }
  // 说明:从浏览根向上找 .git 判定仓库;用 git status --porcelain 拿状态码。
  //       重命名条目(R  old -> new)按新名字记录,与前端文件树对得上。
  //       porcelain 路径相对 git 根,统一换算成相对浏览根的路径。
  // --------------------------------------------------------------------------
  disposers.push(webServer.register({
    kind: "exact",
    path: "/api/file-browser/git-status",
    async handler(req, res) {
      try {
        const root = await rootFor(req);

        // 向上查找 .git,确定 git 仓库根(可能高于浏览根)。
        let gitRoot = null;
        let probe = root;
        while (probe !== dirname(probe)) {
          try {
            await fsp.stat(join(probe, ".git"));
            gitRoot = probe;
            break;
          } catch {
            probe = dirname(probe);
          }
        }
        if (gitRoot === null) {
          sendJson(res, 200, { isRepo: false });
          return;
        }

        // execFile 数组传参,不经过 shell,无注入风险;root 已在上方校验。
        const { stdout } = await execFileAsync(
          "git",
          ["-C", root, "status", "--porcelain", "--untracked-files=normal"],
          { maxBuffer: 1024 * 1024 }
        );

        const statusMap = {};
        // 超大仓库(几十万条目)会给浏览器发天文数字的 JSON,只保留
        // 前 MAX_GIT_ENTRIES 条 —— 徽标是提示性信息,截断无损核心功能。
        let kept = 0;
        for (const line of stdout.split("\n")) {
          if (line.length < 4) continue;
          if (kept >= MAX_GIT_ENTRIES) break;
          // porcelain 格式:"XY 路径",前两个字符是状态码(可能只有一个非空格)。
          const code = line.slice(0, 2).trim();
          const file = line.slice(3);
          if (!file) continue;
          // 重命名行形如 "R  old -> new":记录 new 一边。
          const arrow = file.indexOf(" -> ");
          const fileInRepo = arrow > 0 ? file.slice(arrow + 4) : file;
          // porcelain 的路径相对 git 仓库根,而前端树路径相对浏览根(cwd),
          // 两者不一致时(如 cwd 在仓库子目录里)徽标会对不上 —— 统一转成
          // 相对浏览根的路径;位于浏览根之外的条目直接丢弃。
          const rel = relative(root, join(gitRoot, fileInRepo));
          if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
          statusMap[rel] = code;
          kept += 1;
        }

        sendJson(res, 200, { isRepo: true, root: gitRoot, status: statusMap });
      } catch {
        // git 不存在 / 仓库损坏等,一律按"不是仓库"处理,不打扰用户。
        sendJson(res, 200, { isRepo: false });
      }
    }
  }));

  // 卸载:移除全部路由。
  return () => {
    for (const dispose of disposers) dispose();
  };
};
