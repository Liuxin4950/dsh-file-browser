// ============================================================================
// dsh-file-browser —— client 端(在浏览器里跑)
//
// 界面组成(注册进两个官方 Slot):
//   1. conversation.session.header.utilities  →  会话头部右上角的"文件"按钮
//   2. shell.overlay                        →  从右侧滑出的抽屉(文件树 + 内容)
//
// 数据来源:按钮从框架的会话快照里读出当前对话的工作目录(cwd),
// 通过共享状态交给抽屉,抽屉用 HTTP 请求向 host 端要目录和文件内容。
//
// 安全:所有路径都以 cwd 为根,前端不拼接绝对路径,host 端还会再次校验。
//
// 写法约定:
//   - 本文件通过 window.__ModuleLoader__.load 注册(与 mneme 相同格式),
//     框架按插件名解析 id,所以 id 必须等于 package.json 的 name。
//   - 不用 JSX,全部 React.createElement。
// ============================================================================

window.__ModuleLoader__.load({
  id: "dsh-file-browser",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    let react = require("react");
    let reactDom = require("react-dom");
    const { useState, useEffect, useRef, useReducer } = react;
    const { createPortal } = reactDom;
    const h = react.createElement;

    const inject = ["slots"];

    // ==========================================================================
    // 一、共享状态:按钮和抽屉是两个独立的 Slot 组件,通过这里互通消息。
    //    模块作用域天然是这两个组件的公共区域。
    // ==========================================================================

    // 面板状态:{ open: 是否打开, cwd: 当前对话的工作目录 }
    let panelState = { open: false, cwd: "" };
    const stateListeners = new Set();

    /** 更新面板状态,并通知所有订阅组件重新渲染。 */
    function setPanelState(next) {
      panelState = { ...panelState, ...next };
      for (const listener of stateListeners) listener(panelState);
    }

    /** React hook:订阅面板状态。 */
    function usePanelState() {
      const [state, setState] = useState(panelState);
      useEffect(() => {
        const listener = (next) => setState(next);
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      }, []);
      return state;
    }

    // ==========================================================================
    // 二、跨会话的浏览状态仓库
    //     需求:切换左侧会话(项目)后,面板跟随新项目;切回旧项目时,
    //     之前浏览的目录、打开的 Tab 都要恢复。
    //     实现:按项目根(cwd)分片,每个项目在内存里留一份独立状态。
    //     页面不刷新就一直保留;刷新页面后清空(和浏览器多标签一致)。
    // ==========================================================================

    // cwd(项目根) -> 该项目的浏览状态
    // { cwd, childrenMap(目录条目缓存,按相对路径), expandedSet(已展开目录),
    //   tabState, gitStatus }
    const browsingStates = new Map();
    // 访问顺序(用于淘汰最早访问的状态,防止 Map 无限增长)
    const browsingOrder = [];
    // 最多保留多少个项目的浏览状态
    const MAX_BROWSING_STATES = 20;

    /**
     * React hook:取当前项目(cwd)对应的浏览状态。
     * 状态对象直接放在模块级 Map 里(可变),更新时原地修改再强制刷新 ——
     * 这样组件卸载/重挂载状态也不丢,天然满足"切走再切回"的需求。
     * 返回 [状态对象, 更新函数],更新函数接收一个直接改状态的函数。
     */
    /**
     * 取(或创建)某个项目根(cwd)的浏览状态对象,并维护 LRU 访问顺序。
     * 模块级导出:useBrowsingState 与"点击对话路径定位"共用同一份状态。
     */
    function getBrowsingState(cwd) {
      if (!browsingStates.has(cwd)) {
        browsingStates.set(cwd, {
          cwd,                                      // 项目根
          childrenMap: {},                          // 目录条目缓存(相对路径 -> 条目)
          expandedSet: new Set(),                   // 已展开的目录(相对路径)
          tabState: { tabs: [], activePath: null }, // 打开的 Tab 与激活项
          gitStatus: null                           // git 状态映射
        });
        // 淘汰最早访问的项目,防止长时间使用内存无限增长
        browsingOrder.push(cwd);
        while (browsingOrder.length > MAX_BROWSING_STATES) {
          const evicted = browsingOrder.shift();
          browsingStates.delete(evicted);
        }
      } else {
        // 命中已存在的状态:把它挪到访问顺序末尾(最近使用)
        const index = browsingOrder.indexOf(cwd);
        if (index >= 0) browsingOrder.splice(index, 1);
        browsingOrder.push(cwd);
      }
      return browsingStates.get(cwd);
    }

    /**
     * React hook:取当前项目(cwd)对应的浏览状态。
     * 状态对象直接放在模块级 Map 里(可变),更新时原地修改再强制刷新 ——
     * 这样组件卸载/重挂载状态也不丢,天然满足"切走再切回"的需求。
     * 返回 [状态对象, 更新函数],更新函数接收一个直接改状态的函数。
     */
    function useBrowsingState(cwd) {
      // 用 useReducer 拿一个 forceUpdate(每次调用让组件重渲染)
      const [, forceUpdate] = react.useReducer((count) => count + 1, 0);

      // 记住当前 cwd 对应的状态对象;cwd 变化时换一份
      const stateRef = useRef(null);
      if (stateRef.current === null || stateRef.current.cwd !== cwd) {
        stateRef.current = getBrowsingState(cwd);
      }

      const state = stateRef.current;
      /** 更新函数:原地修改状态对象,然后强制当前组件重渲染。 */
      function update(mutator) {
        mutator(state);
        forceUpdate();
      }
      return [state, update];
    }

    // ==========================================================================
    // 三、提问 → 直接追加进聊天输入框
    //     流程:在文件内容里选中文本 → 浮出"提问"按钮 → 输入问题 →
    //     确认后把问题(含文件路径/行号/选中文本)追加到聊天输入框草稿末尾。
    //     不发送就不会提交 —— 用户可连续追加多个问题,最后自己回车发出。
    //     编号按当前草稿里已有的问题数自动递增,发送后草稿清空即从头计数。
    // ==========================================================================

    // 当前会话的输入框操作面与草稿文本,由会话头部的按钮组件持续同步。
    let sharedInputActions = null;
    let sharedComposerDraft = "";

    /** 把单个问题拼成结构化文本(发给 AI 的格式)。 */
    function buildQuestionText(item, number) {
      const location = `${item.filePath}(第 ${item.lineStart}-${item.lineEnd} 行)`;
      return [
        `【问题${number}】${location}`,
        `问题:${item.question}`,
        "选中内容:",
        "```text",
        item.text,
        "```"
      ].join("\n");
    }

    /**
     * 追加一个问题到聊天输入框草稿末尾(不提交)。
     * 编号 = 当前草稿里已有【问题N】的个数 + 1。
     */
    function appendQuestionToComposer(item) {
      if (!sharedInputActions) return;
      const current = sharedComposerDraft.trim();
      const count = (current.match(/【问题\d+】/g) ?? []).length;
      const text = buildQuestionText(item, count + 1);
      sharedInputActions.setDraft(current ? `${current}\n\n${text}` : text);
    }

    // ==========================================================================
    // 四、样式(全部内联,颜色用 DSH 主题变量,自动适配明暗主题)
    // ==========================================================================

    const styles = {
      // 会话头部按钮(与 DSH header 现有按钮风格统一:紧凑图标按钮,
      // 圆角、hover 时背景变深,尺寸和 utilities 区的日志下载按钮一致)
      headerButton: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        width: 32,
        height: 32,
        padding: 0,
        borderRadius: 8,
        border: "1px solid var(--dsw-alias-border-l2, #ddd)",
        background: "none",
        cursor: "pointer",
        fontSize: 16,
        lineHeight: 1,
        color: "var(--dsw-alias-label-secondary, #555)"
      },

      // 右侧抽屉整体(无阴影,仅左侧一条细边线与页面分界)
      drawer: {
        position: "fixed",
        top: 0,
        right: 0,
        width: 400,
        maxWidth: "92vw",
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden", // 防止内容溢出抽屉边界
        background: "var(--dsw-alias-bg-base, #fff)",
        borderLeft: "1px solid var(--dsw-alias-border-l1, #eee)",
        zIndex: 1200,
        pointerEvents: "auto" // shell.overlay 本身不拦点击,这里主动开启
      },

      // 面板纵向骨架:头部在上,下面才是左右分栏(树 | 内容)
      panelColumn: {
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0
      },

      // 面板主体:左右布局 —— 左文件树、右内容区。头部定高在上方。
      panelBody: {
        display: "flex",
        flexDirection: "row",
        flex: 1,
        minHeight: 0
      },

      // 抽屉左边缘的拖动手柄:按住左右拖动调整抽屉宽度。
      // 默认完全透明(hover/拖动时由 CSS 和 JS 高亮),保持界面干净。
      resizeHandle: {
        position: "absolute",
        left: 0,
        top: 0,
        bottom: 0,
        width: 14,
        cursor: "col-resize",
        touchAction: "none", // 触摸拖动时不触发页面滚动
        zIndex: 10
      },

      // 抽屉头部(标题 + 关闭)
      drawerHeader: {
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        flexShrink: 0,
        padding: "10px 14px",
        borderBottom: "1px solid var(--dsw-alias-border-l1, #eee)"
      },
      drawerTitle: {
        fontSize: 14,
        fontWeight: 600,
        color: "var(--dsw-alias-label-primary, #222)"
      },
      drawerHeaderText: {
        flex: 1,
        minWidth: 0,
        marginRight: 8
      },
      drawerPath: {
        fontSize: 11,
        color: "var(--dsw-alias-label-tertiary, #999)",
        marginTop: 2,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        maxWidth: "100%"
      },
      closeButton: {
        border: "none",
        background: "none",
        fontSize: 18,
        cursor: "pointer",
        color: "var(--dsw-alias-label-secondary, #666)",
        padding: "2px 6px"
      },

      // 文件树区(左侧,宽度由中间分隔条拖动调整,默认 200px)
      treeArea: {
        minWidth: 120,
        flexShrink: 0,
        overflowY: "auto",
        overflowX: "hidden",
        padding: "6px 0",
        borderRight: "1px solid var(--dsw-alias-border-l1, #eee)"
      },

      // 树区与内容区之间的竖向分隔条:拖动调整左右比例。
      // 默认透明,分界由树区自身的 borderRight 承担;悬停/拖动时高亮。
      treeDivider: {
        width: 7,
        flexShrink: 0,
        cursor: "col-resize",
        touchAction: "none"
      },

      // 单个树行(目录/文件)
      treeRow: {
        display: "flex",
        alignItems: "center",
        gap: 4,
        padding: "3px 10px",
        cursor: "pointer",
        fontSize: 13,
        color: "var(--dsw-alias-label-secondary, #444)",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        userSelect: "none"
      },
      treeRowActive: {
        background: "var(--dsw-alias-interactive-bg-active, #eee)"
      },

      // git 状态小标记
      gitBadge: {
        fontSize: 10,
        fontWeight: 700,
        padding: "0 3px",
        borderRadius: 3,
        flexShrink: 0
      },

      // 内容区(右侧,Tab 栏 + 代码视图)
      contentArea: {
        flex: 1,
        minWidth: 0,
        display: "flex",
        flexDirection: "column"
      },
      tabBar: {
        display: "flex",
        gap: 2,
        padding: "6px 8px 0",
        borderBottom: "1px solid var(--dsw-alias-border-l1, #eee)",
        overflowX: "auto",
        flexShrink: 0
      },
      tab: {
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        maxWidth: 180,
        padding: "4px 8px",
        border: "1px solid var(--dsw-alias-border-l2, #ddd)",
        borderBottom: "none",
        borderRadius: "6px 6px 0 0",
        background: "none",
        cursor: "pointer",
        fontSize: 12,
        color: "var(--dsw-alias-label-secondary, #555)",
        whiteSpace: "nowrap",
        flexShrink: 0
      },
      tabActive: {
        background: "var(--dsw-alias-bg-base, #fff)",
        color: "var(--dsw-alias-label-primary, #222)",
        fontWeight: 600
      },
      codeView: {
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        margin: 0,
        padding: "10px 12px",
        fontSize: 12,
        lineHeight: 1.5,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        color: "var(--dsw-alias-label-primary, #222)"
      },
      hint: {
        padding: "24px 12px",
        textAlign: "center",
        fontSize: 12,
        color: "var(--dsw-alias-label-tertiary, #999)"
      },
      errorBox: {
        padding: "12px",
        fontSize: 12,
        color: "var(--dsw-alias-state-error, #c33)"
      }
    };

    // git 状态码 → 颜色(约定:新增绿、修改黄、其余橙)
    const gitBadgeColors = {
      "??": { background: "#e6f6e6", color: "#1a7f37" },
      A: { background: "#e6f6e6", color: "#1a7f37" },
      M: { background: "#fff8c5", color: "#9a6700" },
      D: { background: "#ffebe9", color: "#cf222e" },
      R: { background: "#ddf4ff", color: "#0969da" }
    };

    /** 根据 git 状态码返回徽标颜色(未识别的用灰色)。 */
    function badgeStyleFor(code) {
      const exact = gitBadgeColors[code];
      if (exact) return exact;
      return { background: "var(--dsw-alias-interactive-bg-active, #eee)", color: "var(--dsw-alias-label-tertiary, #999)" };
    }

    // ==========================================================================
    // 五、会话头部按钮(注册进 conversation.session.header.utilities,右对齐)
    // ==========================================================================

    function ToggleButton(props) {
      // 从框架的会话列表快照里取当前会话的工作目录(与官方对话组件同款写法)。
      const cwd = props.useSessions((sessions) => sessions.byId[props.sessionId]?.cwd);
      // 当前输入框草稿(用于"追加问题"时在末尾续写)。
      const draft = props.useInput ? props.useInput((input) => input.draft) : null;

      // 把本会话的输入框操作面与草稿文本同步到模块级共享变量,
      // 供文件浏览面板的"选中文本 → 提问 → 追加到输入框"使用。
      useEffect(() => {
        sharedInputActions = props.inputActions ?? null;
        sharedComposerDraft = typeof draft === "string" ? draft : "";
      });

      // 面板打开期间,用户切换会话(项目)导致 cwd 变化时,自动同步给面板,
      // 面板随即切到新项目的浏览状态;切回旧项目时同样自动恢复。
      useEffect(() => {
        if (panelState.open) {
          setPanelState({ cwd: cwd || "" });
        }
      }, [cwd]);

      function handleClick() {
        setPanelState({ open: true, cwd: cwd || "" });
      }

      return h(
        "button",
        {
          style: styles.headerButton,
          title: "打开文件浏览",
          onClick: handleClick,
          // 与文件树里的目录图标保持一致(📁 收起 / 📂 展开由抽屉内容体现)
          "aria-label": "打开文件浏览",
          onMouseEnter: (event) => {
            event.currentTarget.style.background = "var(--dsw-alias-interactive-bg-hover)";
          },
          onMouseLeave: (event) => {
            event.currentTarget.style.background = "none";
          }
        },
        "📁"
      );
    }

    // ==========================================================================
    // 六、抽屉宿主(注册进 shell.overlay):负责滑入动画与开关
    // ==========================================================================

    function DrawerHost() {
      const { open, cwd } = usePanelState();
      // 挂载后再置位,触发 transform 过渡,形成从右滑入的效果。
      const [slidIn, setSlidIn] = useState(false);
      // 抽屉宽度:默认 480px,可拖动左边缘在 320px ~ 92% 屏宽之间调整。
      const [width, setWidth] = useState(480);
      // 文件树区宽度:默认 200px,可拖动中间分隔条在 120px ~ 抽屉宽-220px 之间调整。
      const [treeWidth, setTreeWidth] = useState(200);

      useEffect(() => {
        if (!open) {
          setSlidIn(false);
          return;
        }
        const raf = requestAnimationFrame(() => setSlidIn(true));
        return () => cancelAnimationFrame(raf);
      }, [open]);

      /**
       * 开始拖动调整抽屉宽度。用 Pointer Capture 保证拖动全程事件不中断:
       * 按下后把指针"捕获"到手柄上,手指/鼠标移出手柄范围(甚至移出
       * 抽屉)后,move/up 事件仍持续送到手柄,抬起时释放。
       * Pointer Events 本身统一了鼠标与触摸,平板直接用手指拖。
       */
      function handleResizeStart(event) {
        const startX = event.clientX;
        const startWidth = width;
        const handle = event.currentTarget;

        // 捕获指针:后续 move/up 事件固定送达该手柄
        try {
          handle.setPointerCapture(event.pointerId);
        } catch {
          // 个别环境不支持捕获时退化为 window 监听(拖动仍可用)
        }

        // 拖动中高亮手柄,松开时恢复透明
        handle.style.background = "var(--dsw-alias-interactive-bg-hover)";

        function handleMove(moveEvent) {
          // 向左拖 = 抽屉变宽(抽屉右缘固定,左缘左移)
          const nextWidth = Math.min(window.innerWidth * 0.92, Math.max(320, startWidth + (startX - moveEvent.clientX)));
          setWidth(nextWidth);
          // 抽屉变窄时,树区宽度跟着收,避免挤出内容区
          setTreeWidth((prev) => Math.min(prev, Math.max(120, nextWidth - 220)));
        }
        function handleUp() {
          handle.style.background = "";
          handle.removeEventListener("pointermove", handleMove);
          handle.removeEventListener("pointerup", handleUp);
          handle.removeEventListener("pointercancel", handleUp);
        }

        handle.addEventListener("pointermove", handleMove);
        handle.addEventListener("pointerup", handleUp);
        handle.addEventListener("pointercancel", handleUp);
        event.preventDefault();
      }

      /**
       * 开始拖动树区/内容区的分隔条。逻辑与外层手柄一致,
       * 只是方向相反:向右拖 = 树区变宽。
       */
      function handleTreeResizeStart(event) {
        const startX = event.clientX;
        const startWidth = treeWidth;
        const handle = event.currentTarget;

        try {
          handle.setPointerCapture(event.pointerId);
        } catch {
          // 同外层手柄的退化说明
        }

        // 拖动中高亮分隔条,松开时恢复透明
        handle.style.background = "var(--dsw-alias-interactive-bg-hover)";

        function handleMove(moveEvent) {
          const nextWidth = startWidth + (moveEvent.clientX - startX);
          // 树区宽度范围:最小 120px,最大 = 抽屉宽 - 220px(给内容区留底)
          setTreeWidth(Math.min(Math.max(120, width - 220), Math.max(120, nextWidth)));
        }
        function handleUp() {
          handle.style.background = "";
          handle.removeEventListener("pointermove", handleMove);
          handle.removeEventListener("pointerup", handleUp);
          handle.removeEventListener("pointercancel", handleUp);
        }

        handle.addEventListener("pointermove", handleMove);
        handle.addEventListener("pointerup", handleUp);
        handle.addEventListener("pointercancel", handleUp);
        event.preventDefault();
      }

      if (!open) return null;

      const transform = slidIn ? "translateX(0)" : "translateX(100%)";
      const drawerStyle = { ...styles.drawer, width, transform, transition: "transform 0.22s ease" };

      return h("div", { style: drawerStyle },
        // 左边缘拖动手柄(先渲染,悬浮于面板之上)
        h("div", {
          className: "fb-resize-handle",
          style: styles.resizeHandle,
          title: "拖动调整宽度",
          onPointerDown: handleResizeStart
        }),
        h(FileBrowserPanel, { cwd, treeWidth, onTreeResizeStart: handleTreeResizeStart })
      );
    }

    // ==========================================================================
    // 七、主面板:文件树 + Tab + 内容查看
    // ==========================================================================

    function FileBrowserPanel({ cwd, treeWidth, onTreeResizeStart }) {
      // 浏览状态按 cwd 分片存储(见 useBrowsingState),切换会话自动
      // 切换/恢复对应项目的进度:展开的目录、打开的 Tab、git 标记。
      const [browse, update] = useBrowsingState(cwd);
      const { childrenMap, expandedSet, tabState, gitStatus } = browse;
      const { tabs, activePath } = tabState;

      // 内容区的 DOM 引用:用来判断选区是否落在文件内容里
      const codeViewRef = useRef(null);
      // 选中信息:{ text, x, y, lineStart, lineEnd, filePath, fileName },
      // null = 没有可提问的选区。选中后浮出「💬 提问」按钮。
      const [selectionInfo, setSelectionInfo] = useState(null);
      // 提问面板:{ ...selectionInfo, question 输入中的问题 },null = 不显示
      const [askPanel, setAskPanel] = useState(null);

      /** 根据选区在文件内容里的偏移量计算起止行号(1 起)。 */
      function computeLines(content, range) {
        const beforeStart = content.slice(0, range.startOffset);
        const beforeEnd = range.endContainer === range.startContainer
          ? content.slice(0, range.endOffset)
          : content; // 选区跨到其他节点(如截断提示)时,终点按全文末尾计
        return {
          lineStart: beforeStart.split("\n").length,
          lineEnd: beforeEnd.split("\n").length
        };
      }

      // 监听全局选区变化:在内容区里选中了非空文本 → 浮出「提问」按钮;
      // 选区消失/折叠/移出内容区 → 收起按钮。
      useEffect(() => {
        function handleSelectionChange() {
          const selection = window.getSelection();
          if (!selection || selection.isCollapsed) {
            setSelectionInfo(null);
            return;
          }
          const text = selection.toString().trim();
          const container = codeViewRef.current;
          if (!text || !container || !container.contains(selection.anchorNode)) {
            setSelectionInfo(null);
            return;
          }
          const range = selection.getRangeAt(0);
          const rect = range.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) {
            setSelectionInfo(null);
            return;
          }
          const active = tabs.find((tab) => tab.path === activePath);
          const { lineStart, lineEnd } = computeLines(active?.content ?? "", range);
          setSelectionInfo({
            text,
            x: rect.left + rect.width / 2,
            y: rect.top,
            lineStart,
            lineEnd,
            filePath: active?.path ?? "",
            fileName: active?.name ?? ""
          });
        }
        document.addEventListener("selectionchange", handleSelectionChange);
        return () => document.removeEventListener("selectionchange", handleSelectionChange);
      }, [tabs, activePath]);

      /** 点击「提问」:展开提问输入面板。 */
      function openAskPanel() {
        if (selectionInfo) setAskPanel({ ...selectionInfo, question: "" });
        setSelectionInfo(null);
      }

      /** 提交问题:直接追加到聊天输入框草稿末尾,收起面板,清选区。 */
      function submitQuestion() {
        const question = askPanel?.question?.trim();
        if (askPanel && question) {
          appendQuestionToComposer({
            filePath: askPanel.filePath,
            fileName: askPanel.fileName,
            lineStart: askPanel.lineStart,
            lineEnd: askPanel.lineEnd,
            text: askPanel.text,
            question
          });
        }
        window.getSelection()?.removeAllRanges();
        setAskPanel(null);
      }

      /** 向 host 请求某个目录的条目并缓存(相对路径作 key)。 */
      async function loadDirectory(relPath) {
        update((state) => {
          state.childrenMap[relPath] = { loading: true, entries: [] };
        });
        try {
          const res = await fetch(
            `/api/file-browser/list?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(relPath)}`
          );
          const data = await res.json();
          update((state) => {
            state.childrenMap[relPath] = {
              loading: false,
              entries: Array.isArray(data.entries) ? data.entries : []
            };
          });
        } catch {
          update((state) => {
            state.childrenMap[relPath] = { loading: false, entries: [] };
          });
        }
      }

      // 挂载/切会话时:根目录与 git 状态没加载过的才加载。
      // 切回旧项目时两者已在缓存里,直接复用,不重复请求。
      useEffect(() => {
        if (!cwd) return;
        if (!browse.childrenMap[""]) loadDirectory("");
        if (browse.gitStatus === null) {
          fetch(`/api/file-browser/git-status?cwd=${encodeURIComponent(cwd)}`)
            .then((res) => res.json())
            .then((data) => update((state) => { state.gitStatus = data; }))
            .catch(() => update((state) => { state.gitStatus = { isRepo: false }; }));
        }
      }, [cwd]);

      // 切换工作目录时,树区滚动回到顶部(否则停在旧项目的滚动位置)。
      const treeAreaRef = useRef(null);
      useEffect(() => {
        if (treeAreaRef.current) treeAreaRef.current.scrollTop = 0;
      }, [cwd]);

      /** 点击目录:展开/收起;首次展开时懒加载。 */
      function toggleDirectory(relPath) {
        if (expandedSet.has(relPath)) {
          update((state) => {
            state.expandedSet.delete(relPath);
          });
          return;
        }
        const cached = childrenMap[relPath];
        if (!cached || (!cached.entries.length && cached.loading !== true)) {
          loadDirectory(relPath);
        }
        update((state) => {
          state.expandedSet.add(relPath);
        });
      }

      /** 读取文件内容并回填到对应 Tab(单击/双击共用)。 */
      function fetchRead(relPath) {
        fetch(
          `/api/file-browser/read?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(relPath)}`
        )
          .then((res) => res.json())
          .then((data) => {
            update((state) => {
              const tab = state.tabState.tabs.find((item) => item.path === relPath);
              if (!tab) return;
              tab.loading = false;
              tab.content = data.content;
              tab.binary = data.binary;
              tab.truncated = data.truncated;
              tab.error = data.error;
              tab.size = data.size;
            });
          })
          .catch(() => {
            update((state) => {
              const tab = state.tabState.tabs.find((item) => item.path === relPath);
              if (!tab) return;
              tab.loading = false;
              tab.error = "network-error";
            });
          });
      }

      /**
       * 单击文件:替换当前激活的 Tab。
       * - 该文件已有 Tab → 只激活,不重复读
       * - 没有任何 Tab → 新开一个
       * - 已有 Tab → 把当前激活的那个换成这个文件(不堆 Tab)
       */
      function openFileReplace(relPath, name) {
        update((state) => {
          const existing = state.tabState.tabs.find((tab) => tab.path === relPath);
          if (existing) {
            state.tabState.activePath = relPath;
            return;
          }
          const fresh = { path: relPath, name, loading: true };
          if (state.tabState.tabs.length === 0) {
            state.tabState.tabs.push(fresh);
          } else {
            const activeIndex = state.tabState.tabs.findIndex(
              (tab) => tab.path === state.tabState.activePath
            );
            const index = activeIndex >= 0 ? activeIndex : state.tabState.tabs.length - 1;
            state.tabState.tabs.splice(index, 1, fresh);
          }
          state.tabState.activePath = relPath;
        });
        fetchRead(relPath);
      }

      /**
       * 双击文件:新增一个 Tab(不替换)。
       * - 该文件已有 Tab → 只激活
       */
      function openFileNew(relPath, name) {
        update((state) => {
          const existing = state.tabState.tabs.find((tab) => tab.path === relPath);
          if (existing) {
            state.tabState.activePath = relPath;
            return;
          }
          state.tabState.tabs.push({ path: relPath, name, loading: true });
          state.tabState.activePath = relPath;
        });
        fetchRead(relPath);
      }

      // 单击/双击判定用的定时器:单击延迟 200ms 执行,期间来了双击就取消
      const clickTimerRef = useRef(null);
      // 组件卸载时清理未触发的定时器
      useEffect(() => () => {
        if (clickTimerRef.current !== null) clearTimeout(clickTimerRef.current);
      }, []);

      /** 文件行的单击:延迟执行,把"是否双击"的判定留给 200ms 窗口。 */
      function handleFileClick(relPath, name) {
        if (clickTimerRef.current !== null) clearTimeout(clickTimerRef.current);
        clickTimerRef.current = setTimeout(() => {
          clickTimerRef.current = null;
          openFileReplace(relPath, name);
        }, 200);
      }

      /** 文件行的双击:取消挂起的单击,直接新增 Tab。 */
      function handleFileDoubleClick(relPath, name) {
        if (clickTimerRef.current !== null) {
          clearTimeout(clickTimerRef.current);
          clickTimerRef.current = null;
        }
        openFileNew(relPath, name);
      }

      /** 关闭一个 Tab;如果关的是当前激活的,切到相邻 Tab。 */
      function closeTab(relPath) {
        update((state) => {
          const index = state.tabState.tabs.findIndex((tab) => tab.path === relPath);
          if (index < 0) return;
          state.tabState.tabs.splice(index, 1);
          if (state.tabState.activePath === relPath) {
            const neighbor = state.tabState.tabs[Math.min(index, state.tabState.tabs.length - 1)];
            state.tabState.activePath = neighbor ? neighbor.path : null;
          }
        });
      }

      /** 渲染一个树行(目录或文件)。relPath 用 "/" 拼接,host 端再解析。 */
      function renderRow(entry, parentPath, depth) {
        const relPath = parentPath ? `${parentPath}/${entry.name}` : entry.name;
        const isDir = entry.kind === "dir";
        const isOpen = expandedSet.has(relPath);
        const gitCode = gitStatus?.status?.[relPath];

        const row = h(
          "div",
          {
            key: relPath,
            className: "fb-row", // 配合注入的 hover CSS(见 apply 里的 style 标签)
            style: {
              ...styles.treeRow,
              paddingLeft: 14 + depth * 14, // 首列右移 14px,避开左边缘手柄
              ...(activePath === relPath && !isDir ? styles.treeRowActive : {})
            },
            title: relPath + (isDir ? "" : "\n单击:替换当前 Tab 打开\n双击:新增 Tab 打开"),
            // 目录:单击立即展开/收起;文件:单击走延迟判定(区分双击)
            onClick: () => {
              if (isDir) {
                toggleDirectory(relPath);
              } else {
                handleFileClick(relPath, entry.name);
              }
            },
            onDoubleClick: () => {
              if (!isDir) handleFileDoubleClick(relPath, entry.name);
            }
          },
          isDir ? (isOpen ? "📂" : "📁") : "📄",
          h("span", { style: { overflow: "hidden", textOverflow: "ellipsis" } }, entry.name),
          gitCode && gitCode !== " " && gitCode !== ""
            ? h("span", { style: { ...styles.gitBadge, ...badgeStyleFor(gitCode) } }, gitCode)
            : null
        );

        // 目录展开后递归渲染子条目
        if (isDir && isOpen) {
          const cached = childrenMap[relPath];
          const children = cached?.entries ?? [];
          return h(
            react.Fragment,
            { key: relPath },
            row,
            cached?.loading
              ? h("div", { style: { ...styles.treeRow, paddingLeft: 14 + (depth + 1) * 14, color: "var(--dsw-alias-label-tertiary, #999)" } }, "加载中…")
              : children.map((child) => renderRow(child, relPath, depth + 1))
          );
        }
        return row;
      }

      const rootCache = childrenMap[""];
      const rootEntries = rootCache?.entries ?? [];
      const activeTab = tabs.find((tab) => tab.path === activePath) ?? null;

      // 结构:panelColumn(纵向:头部 + 分栏主体)→ panelBody(横向:树 | 内容)。
      // 头部必须放在分栏容器之外,否则会挤进横向布局的最左侧(踩过的坑)。
      // 浮动菜单用 Fragment 与主面板并列,经 createPortal 渲染到 body。
      return h(react.Fragment, null,
        h("div", { style: styles.panelColumn },
          // ---- 头部 ----
          h("div", { style: styles.drawerHeader },
            h("div", { style: styles.drawerHeaderText },
              h("div", { style: styles.drawerTitle }, "文件浏览"),
              h("div", { style: styles.drawerPath }, cwd || "(当前会话还没有工作目录)")
            ),
            h("button", { style: styles.closeButton, title: "关闭", onClick: () => setPanelState({ open: false }) }, "×")
          ),

          // ---- 分栏主体 ----
          h("div", { style: styles.panelBody },
            // ---- 文件树(左,宽度可拖)----
            h("div", { style: { ...styles.treeArea, width: treeWidth }, ref: treeAreaRef },
              !cwd
                ? h("div", { style: styles.hint }, "当前会话还没有工作目录")
                : rootCache?.loading
                  ? h("div", { style: styles.hint }, "加载中…")
                  : rootEntries.map((entry) => renderRow(entry, "", 0))
            ),

            // ---- 树区/内容区分隔条(竖向,拖动调左右比例)----
            h("div", {
              className: "fb-resize-handle",
              style: styles.treeDivider,
              title: "拖动调整分区",
              onPointerDown: onTreeResizeStart
            }),

            // ---- 内容区(右)----
            h("div", { style: styles.contentArea },
              tabs.length > 0
                ? h("div", { style: styles.tabBar },
                    tabs.map((tab) => h("div", { key: tab.path, style: { ...styles.tab, ...(tab.path === activePath ? styles.tabActive : {}) } },
                      h("span", { style: { cursor: "pointer", overflow: "hidden", textOverflow: "ellipsis" }, onClick: () => update((state) => { state.tabState.activePath = tab.path; }) }, tab.name),
                      h("span", {
                        style: { cursor: "pointer", color: "var(--dsw-alias-label-tertiary, #999)", fontSize: 12 },
                        title: "关闭",
                        onClick: () => closeTab(tab.path)
                      }, "×")
                    ))
                  )
                : null,
              activeTab === null
                ? h("div", { style: styles.hint }, tabs.length === 0 ? "点击左侧文件查看内容" : "文件已全部关闭")
                : activeTab.loading
                  ? h("div", { style: styles.hint }, "读取中…")
                  : activeTab.error
                    ? h("div", { style: styles.errorBox }, String(activeTab.error))
                    : activeTab.binary
                      ? h("div", { style: styles.hint }, "二进制文件,无法预览")
                      : h("pre", { style: styles.codeView, ref: codeViewRef },
                          activeTab.content,
                          activeTab.truncated ? "\n\n… (内容过长,已截断)" : ""
                      )
            )
          )
        ),

        // ---- 选中文本「提问」按钮(渲染到 body,不受抽屉 transform 影响)----
        selectionInfo !== null
          ? createPortal(
              h("button", {
                style: {
                  position: "fixed",
                  left: Math.min(Math.max(selectionInfo.x - 40, 8), window.innerWidth - 90),
                  top: Math.max(selectionInfo.y - 38, 8),
                  zIndex: 1300,
                  padding: "6px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--dsw-alias-border-l2, #ddd)",
                  background: "var(--dsw-alias-bg-base, #fff)",
                  cursor: "pointer",
                  fontSize: 12,
                  color: "var(--dsw-alias-state-business-primary, #2563eb)",
                  whiteSpace: "nowrap"
                },
                // pointerdown 时 preventDefault:避免按下瞬间浏览器清除选区,
                // 触发 selectionchange 把按钮卸载掉,导致动作不执行
                onPointerDown: (event) => { event.preventDefault(); openAskPanel(); }
              }, "💬 提问")
            , document.body)
          : null,

        // ---- 提问输入面板(锚定在选区下方,与选中文本保持可视对照)----
        askPanel !== null
          ? createPortal(
              h("div", {
                style: {
                  position: "fixed",
                  // 横向:以选区中心为锚,左右夹紧防止溢出屏幕
                  left: Math.min(Math.max(askPanel.x - 170, 8), window.innerWidth - 356),
                  // 纵向:紧贴选区下方;接近屏幕底部时向上收
                  top: Math.min(askPanel.y + 10, window.innerHeight - 240),
                  zIndex: 1300,
                  width: 340,
                  maxWidth: "90vw",
                  padding: 12,
                  background: "var(--dsw-alias-bg-base, #fff)",
                  border: "1px solid var(--dsw-alias-border-l2, #ddd)",
                  borderRadius: 10
                }
              },
                h("div", { style: { fontSize: 11, color: "var(--dsw-alias-label-tertiary, #999)", marginBottom: 6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                  `${askPanel.fileName || askPanel.filePath} · 第 ${askPanel.lineStart}-${askPanel.lineEnd} 行`),
                h("div", { style: { fontSize: 11, color: "var(--dsw-alias-label-tertiary, #999)", marginBottom: 8, padding: "4px 8px", borderRadius: 6, background: "var(--dsw-alias-interactive-bg-active, #f5f5f5)", maxHeight: 56, overflow: "hidden", whiteSpace: "pre-wrap", wordBreak: "break-all" } },
                  askPanel.text.length > 120 ? askPanel.text.slice(0, 120) + "…" : askPanel.text),
                h("textarea", {
                  style: {
                    width: "100%",
                    minHeight: 64,
                    padding: "8px 10px",
                    borderRadius: 8,
                    border: "1px solid var(--dsw-alias-border-l2, #ddd)",
                    fontSize: 13,
                    fontFamily: "inherit",
                    resize: "vertical",
                    boxSizing: "border-box",
                    background: "var(--dsw-alias-bg-base, #fff)",
                    color: "var(--dsw-alias-label-primary, #222)"
                  },
                  placeholder: "输入你要问的问题…",
                  autoFocus: true,
                  value: askPanel.question,
                  onChange: (event) => setAskPanel({ ...askPanel, question: event.target.value })
                }),
                h("div", { style: { display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 8 } },
                  h("button", {
                    style: { padding: "5px 12px", borderRadius: 6, border: "1px solid var(--dsw-alias-border-l2, #ddd)", background: "none", cursor: "pointer", fontSize: 12, color: "var(--dsw-alias-label-secondary, #555)" },
                    onClick: () => setAskPanel(null)
                  }, "取消"),
                  h("button", {
                    style: { padding: "5px 12px", borderRadius: 6, border: "none", background: "var(--dsw-alias-state-business-primary, #2563eb)", cursor: "pointer", fontSize: 12, color: "#fff" },
                    onClick: submitQuestion
                  }, "追加到输入框")
                )
              ),
              document.body
            )
          : null
      );
    }



    // ==========================================================================
    // 八、插件入口:注册两个 Slot
    // ==========================================================================

    function apply(ctx) {
      const slots = ctx.get("slots");
      if (slots === undefined) return;

      // 注入一段本插件专用的 CSS(树行 hover、手柄 hover)。
      // 通过 ctx.effect 管理生命周期:插件卸载时自动移除 style 标签。
      ctx.effect(() => {
        const styleElement = document.createElement("style");
        styleElement.setAttribute("data-dsh-file-browser", "true");
        styleElement.textContent = [
          // 树行悬停:和 DSH 其他可点行一致,悬停时背景微亮
          ".fb-row:hover { background: var(--dsw-alias-interactive-bg-hover); }",
          // 拖动手柄悬停/拖动时可见
          ".fb-resize-handle:hover { background: var(--dsw-alias-interactive-bg-hover); }"
        ].join("\n");
        document.head.appendChild(styleElement);
        return () => {
          styleElement.remove();
        };
      }, "dsh-file-browser: injected css");

      // 抽屉:注册进 shell.overlay(全局浮层,插槽本身不拦点击)。
      slots.inject("shell.overlay", () =>
        slots.register(
          { name: "shell.overlay", id: "file-browser-drawer" },
          () => h(DrawerHost, null)
        )
      );

      // 按钮:注册进会话头部的右对齐工具区(header.utilities,渲染在右上角)。
      // 曾用 header.actions(标题旁的操作组),但那里靠左,不符合"右上角"预期。
      slots.inject("conversation.session.header.utilities", () =>
        slots.register(
          { name: "conversation.session.header.utilities", id: "file-browser-toggle", order: 10, label: () => "文件浏览" },
          (props) => h(ToggleButton, props)
        )
      );

    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
