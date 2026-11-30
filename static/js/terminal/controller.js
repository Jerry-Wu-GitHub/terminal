/**
 * 终端会话控制器。
 *
 * 把顶部操作栏、REST 接口、WebSocket 连接、ANSI 解析器和渲染器串联
 * 起来，负责新建、连接、断开、删除、轮询过期时间以及错误提示。
 */

import { ApiError } from "../api/client.js";
import {
  createTerminal,
  deleteTerminal,
  deleteTerminalByPost,
  getTerminal,
} from "../api/terminals.js";
import { POLL_INTERVAL_MILLISECONDS } from "../config.js";
import { playBell } from "./bell.js";
import { writeClipboard } from "./clipboard.js";
import { TerminalConnection } from "./connection.js";
import { AnsiParser } from "./parser.js";
import { loadStoredSession, saveStoredSession } from "./session-storage.js";
import { Topbar } from "../ui/topbar.js";

/**
 * 把服务端关闭原因整理为可读文案。
 *
 * @param {string} reason 关闭原因。
 * @returns {string} 可读文案。
 */
function formatCloseReason(reason) {
  if (!reason) {
    return "服务器结束了连接";
  }
  const prefix = "Terminal error: ";
  if (reason.startsWith(prefix)) {
    return reason.slice(prefix.length);
  }
  return reason;
}

/**
 * 构造带 `terminal_id` 查询参数的分享链接。
 *
 * @param {string} terminalId Terminal ID。
 * @returns {string} 分享链接。
 */
function buildShareUrl(terminalId) {
  const url = new URL("./", window.location.href);
  url.searchParams.set("terminal_id", terminalId);
  return url.toString();
}

/**
 * 终端会话控制器。
 */
export class TerminalController {
  /**
   * @param {Object} options 依赖项。
   * @param {Object} options.screen TerminalScreen 实例。
   * @param {Object} options.renderer TerminalRenderer 实例。
   * @param {Function} options.showInfo 信息提示函数。
   * @param {Function} options.showError 错误提示函数。
   * @param {Function} options.showSuccess 成功提示函数。
   */
  constructor({ screen, renderer, showInfo, showError, showSuccess }) {
    this.screen = screen;
    this.renderer = renderer;
    this.showInfo = showInfo;
    this.showError = showError;
    this.showSuccess = showSuccess;

    this.parser = new AnsiParser(screen, { onBell: playBell });
    this.encoder = new TextEncoder();
    this.decoder = new TextDecoder("utf-8");
    this.connection = new TerminalConnection({
      onOpen: (terminalId) => this.handleConnectionOpen(terminalId),
      onData: (bytes) => this.handleData(bytes),
      onClose: (event) => this.handleConnectionClose(event),
    });

    this.topbar = new Topbar({
      onCreate: () => this.createNewTerminal(),
      onConnect: (terminalId) => this.connectToTerminal(terminalId),
      onShare: () => this.shareTerminal(),
      onDisconnect: () => this.disconnect(),
      onClose: () => this.destroyTerminal(),
      onInputChange: () => this.persistSession(),
    });

    this.terminalId = null;
    this.expiry = null;
    this.busy = null;
    this.pendingInfo = null;
    this.newTabInFlight = false;
    this.pollTimer = null;
    this.pollInFlight = false;
    this.pageUnloading = false;
    this.updateTopbar();
  }

  /** 当前是否已建立连接。 */
  get isConnected() {
    return this.terminalId !== null;
  }

  /** 刷新顶部操作栏。 */
  updateTopbar() {
    this.topbar.update({
      connectedId: this.terminalId,
      expiry: this.expiry,
      busy: this.busy,
    });
  }

  /** 把当前输入框内容与连接状态写入本地存储。 */
  persistSession() {
    saveStoredSession({
      terminalId: this.topbar.getInputValue(),
      connected: this.terminalId !== null,
    });
  }

  /**
   * 读取并清除 URL 中的 `terminal_id` 查询参数。
   *
   * 清除时保留其余查询参数与 hash，使用 history.replaceState 避免刷新页面。
   *
   * @returns {string} 查询参数中的 Terminal ID，不存在时为空字符串。
   */
  consumeTerminalIdQuery() {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("terminal_id")) {
      return "";
    }
    const terminalId = (url.searchParams.get("terminal_id") || "").trim();
    url.searchParams.delete("terminal_id");
    const search = url.searchParams.toString();
    const nextUrl = `${url.pathname}${search ? `?${search}` : ""}${url.hash}`;
    window.history.replaceState(window.history.state, "", nextUrl);
    return terminalId;
  }

  /**
   * 恢复会话。
   *
   * 优先使用 URL 中的 `terminal_id`；否则从本地存储恢复 Terminal ID。
   * 如果上次退出时处于连接状态且保存了 ID，则自动尝试重新连接。
   */
  restoreSession() {
    const queryTerminalId = this.consumeTerminalIdQuery();
    if (queryTerminalId !== "") {
      this.topbar.setInputValue(queryTerminalId);
      this.connectToTerminal(queryTerminalId);
      return;
    }

    const session = loadStoredSession();
    if (session.terminalId !== "") {
      this.topbar.setInputValue(session.terminalId);
    }
    if (session.connected && session.terminalId.trim() !== "") {
      this.connectToTerminal(session.terminalId);
    }
  }

  /**
   * 页面即将卸载时保存当前状态。
   *
   * 关闭或刷新页面时浏览器会断开 WebSocket，但这不是用户主动断开，
   * 因此需要在卸载前记录“已连接”，供下次打开时自动重连。
   */
  handlePageHide() {
    this.pageUnloading = true;
    this.persistSession();
  }

  /** 页面从往返缓存恢复时，恢复后续状态写入。 */
  handlePageShow() {
    this.pageUnloading = false;
  }

  /**
   * 根据 Terminal 信息重置屏幕。
   *
   * @param {{width: number, height: number}} info Terminal 信息。
   */
  prepareScreen(info) {
    this.parser.reset();
    this.decoder = new TextDecoder("utf-8");
    this.screen.reset(info.width, info.height);
    this.screen.cursorVisible = false;
    this.renderer.resetView();
    this.renderer.sync(this.screen);
  }

  /** 新建一个 Terminal 并连接，已连接时在新标签页打开。 */
  async createNewTerminal() {
    if (this.busy !== null || this.newTabInFlight) {
      return;
    }
    if (this.isConnected) {
      await this.createTerminalInNewTab();
      return;
    }
    // 在切换到“连接中”布局前测量，保证与连接后的终端可见区域一致。
    const dimensions = this.renderer.measureViewportDimensions();
    this.connection.close();
    this.stopPolling();
    this.terminalId = null;
    this.expiry = null;
    this.pendingInfo = null;
    this.busy = "creating";
    this.screen.cursorVisible = false;
    this.renderer.sync(this.screen);
    this.updateTopbar();
    this.persistSession();

    try {
      const info = await createTerminal(dimensions);
      this.pendingInfo = info;
      this.topbar.setInputValue(info.id);
      this.persistSession();
      this.prepareScreen(info);
      this.busy = "connecting";
      this.updateTopbar();
      this.connection.open(info.id);
    } catch (error) {
      this.busy = null;
      this.pendingInfo = null;
      this.updateTopbar();
      this.persistSession();
      this.showError(error);
      this.topbar.focusInput();
    }
  }

  /**
   * 在当前已连接的情况下，创建新 Terminal 并在新标签页打开。
   *
   * 先同步打开一个空白标签页，避免异步请求完成后被浏览器拦截弹窗。
   */
  async createTerminalInNewTab() {
    this.newTabInFlight = true;
    const dimensions = this.renderer.measureViewportDimensions();
    let pendingWindow = null;
    try {
      pendingWindow = window.open("", "_blank");
    } catch (error) {
      pendingWindow = null;
    }

    try {
      const info = await createTerminal(dimensions);
      const shareUrl = buildShareUrl(info.id);
      if (pendingWindow && !pendingWindow.closed) {
        pendingWindow.location.href = shareUrl;
        return;
      }
      if (!window.open(shareUrl, "_blank")) {
        this.showError("无法打开新标签页，请允许此站点弹出窗口");
      }
    } catch (error) {
      if (pendingWindow && !pendingWindow.closed) {
        pendingWindow.close();
      }
      this.showError(error);
    } finally {
      this.newTabInFlight = false;
    }
  }

  /** 复制当前 Terminal 的分享链接到剪贴板。 */
  async shareTerminal() {
    if (!this.isConnected) {
      return;
    }
    const shareUrl = buildShareUrl(this.terminalId);
    const success = await writeClipboard(shareUrl);
    if (success) {
      this.showSuccess("分享链接已复制");
    } else {
      this.showError("复制分享链接失败");
    }
  }

  /**
   * 连接到指定 Terminal。
   *
   * @param {string} terminalId Terminal ID。
   */
  async connectToTerminal(terminalId) {
    if (this.busy !== null) {
      return;
    }
    const targetId = terminalId.trim();
    if (targetId === "" || targetId === this.terminalId) {
      return;
    }
    this.topbar.setInputValue(targetId);

    this.connection.close();
    this.stopPolling();
    this.terminalId = null;
    this.expiry = null;
    this.pendingInfo = null;
    this.busy = "connecting";
    this.screen.cursorVisible = false;
    this.renderer.sync(this.screen);
    this.updateTopbar();
    this.persistSession();

    try {
      const info = await getTerminal(targetId);
      this.pendingInfo = info;
      this.prepareScreen(info);
      this.connection.open(targetId);
    } catch (error) {
      this.busy = null;
      this.pendingInfo = null;
      this.updateTopbar();
      this.persistSession();
      this.showError(error);
      this.topbar.focusInput();
    }
  }

  /** 断开当前 WebSocket，但保留服务端 Terminal。 */
  disconnect() {
    if (this.terminalId === null || this.busy !== null) {
      return;
    }
    const terminalId = this.terminalId;
    this.connection.close();
    this.stopPolling();
    this.terminalId = null;
    this.expiry = null;
    this.pendingInfo = null;
    this.busy = null;
    this.screen.cursorVisible = false;
    this.updateTopbar();
    if (this.topbar.getInputValue().trim() === terminalId) {
      this.topbar.setInputValue("");
    }
    this.renderer.sync(this.screen);
    this.persistSession();
    this.showInfo("已断开与 Terminal 的连接");
    this.topbar.focusInput();
  }

  /** 断开并删除当前 Terminal。 */
  async destroyTerminal() {
    if (this.terminalId === null || this.busy !== null) {
      return;
    }
    const terminalId = this.terminalId;
    this.busy = "deleting";
    this.updateTopbar();
    this.connection.close();
    this.stopPolling();

    let failure = null;
    try {
      await deleteTerminal(terminalId);
    } catch (deleteError) {
      // DELETE 调用失败时，改用 POST /{terminal_id}/delete 兜底。
      try {
        await deleteTerminalByPost(terminalId);
      } catch (fallbackError) {
        const terminalAlreadyGone =
          (deleteError instanceof ApiError && deleteError.status === 404) ||
          (fallbackError instanceof ApiError && fallbackError.status === 404);
        if (!terminalAlreadyGone) {
          failure = fallbackError;
        }
      }
    }

    this.terminalId = null;
    this.expiry = null;
    this.pendingInfo = null;
    this.busy = null;
    this.screen.cursorVisible = false;
    this.updateTopbar();
    if (this.topbar.getInputValue().trim() === terminalId) {
      this.topbar.setInputValue("");
    }
    this.renderer.sync(this.screen);
    this.persistSession();

    if (failure) {
      this.showError(failure);
    } else {
      this.showSuccess("Terminal 已关闭");
    }
    this.topbar.focusInput();
  }

  /**
   * WebSocket 打开后的处理。
   *
   * @param {string} terminalId 已连接的 Terminal ID。
   */
  handleConnectionOpen(terminalId) {
    this.terminalId = terminalId;
    this.expiry = this.pendingInfo ? this.pendingInfo.expiredAt : null;
    this.pendingInfo = null;
    this.busy = null;
    this.screen.cursorVisible = true;
    this.renderer.resetView();
    this.renderer.sync(this.screen);
    this.updateTopbar();
    this.persistSession();
    this.startPolling();
    this.focusTerminal();
  }

  /**
   * WebSocket 关闭后的处理。
   *
   * @param {{code: number, reason: string, wasClean: boolean, intentional: boolean}} event 关闭事件。
   */
  handleConnectionClose(event) {
    if (this.pageUnloading) {
      return;
    }
    this.stopPolling();
    this.terminalId = null;
    this.expiry = null;
    this.pendingInfo = null;
    this.busy = null;
    this.screen.cursorVisible = false;
    this.renderer.sync(this.screen);
    this.updateTopbar();
    this.persistSession();
    this.topbar.focusInput();

    if (event.intentional) {
      return;
    }
    if (event.code === 1011) {
      this.showError(`连接异常：${formatCloseReason(event.reason)}`);
    } else if (event.wasClean || event.code === 1000 || event.code === 1001) {
      this.showInfo("Terminal 连接已关闭");
    } else {
      this.showError(`连接异常关闭（代码 ${event.code}）`);
    }
  }

  /**
   * 处理 WebSocket 传来的字节流。
   *
   * @param {Uint8Array} bytes 字节流。
   */
  handleData(bytes) {
    if (this.terminalId === null || bytes.length === 0) {
      return;
    }
    const text = this.decoder.decode(bytes, { stream: true });
    if (text === "") {
      return;
    }
    this.parser.write(text);
    this.renderer.sync(this.screen);
  }

  /** 开始轮询当前 Terminal 的信息。 */
  startPolling() {
    this.stopPolling();
    this.pollTimer = window.setInterval(() => {
      this.pollTerminalInfo();
    }, POLL_INTERVAL_MILLISECONDS);
  }

  /** 停止轮询。 */
  stopPolling() {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** 轮询当前 Terminal 的信息并更新过期时间。 */
  async pollTerminalInfo() {
    if (
      this.pollInFlight ||
      this.terminalId === null ||
      this.busy !== null
    ) {
      return;
    }
    const terminalId = this.terminalId;
    this.pollInFlight = true;
    try {
      const info = await getTerminal(terminalId);
      if (this.terminalId === terminalId && this.busy === null) {
        this.expiry = info.expiredAt;
        this.updateTopbar();
      }
    } catch (error) {
      if (
        this.busy === null &&
        error instanceof ApiError &&
        error.status === 404 &&
        this.terminalId === terminalId
      ) {
        this.stopPolling();
        this.connection.close();
        this.terminalId = null;
        this.expiry = null;
        this.pendingInfo = null;
        this.busy = null;
        this.screen.cursorVisible = false;
        this.updateTopbar();
        if (this.topbar.getInputValue().trim() === terminalId) {
          this.topbar.setInputValue("");
        }
        this.renderer.sync(this.screen);
        this.persistSession();
        this.showError("Terminal 已不存在或已过期");
        this.topbar.focusInput();
      }
    } finally {
      this.pollInFlight = false;
    }
  }

  /**
   * 发送键盘输入的文本。
   *
   * @param {string} text 文本。
   * @returns {boolean} 是否成功发送。
   */
  sendKey(text) {
    return this.sendBytes(this.encoder.encode(text));
  }

  /**
   * 发送原始字节。
   *
   * @param {Uint8Array} bytes 字节串。
   * @returns {boolean} 是否成功发送。
   */
  sendBytes(bytes) {
    if (this.terminalId === null) {
      return false;
    }
    return this.connection.send(bytes);
  }

  /**
   * 发送粘贴内容；括号粘贴模式开启时自动包裹。
   *
   * @param {string} text 文本。
   * @returns {boolean} 是否成功发送。
   */
  sendPaste(text) {
    if (this.terminalId === null) {
      return false;
    }
    const normalized = text.replace(/\r\n?/g, "\n");
    const payload = this.screen.bracketPaste
      ? `\x1b[200~${normalized}\x1b[201~`
      : normalized;
    return this.connection.send(this.encoder.encode(payload));
  }

  /** 让终端获得键盘焦点。 */
  focusTerminal() {
    this.renderer.focus();
  }

  /** 强制重绘整个屏幕，用于清理输入法等外部修改的 DOM。 */
  refreshView() {
    this.renderer.rebuild(this.screen);
  }
}
