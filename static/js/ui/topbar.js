/**
 * 顶部操作栏。
 *
 * 负责渲染连接状态点、过期时间、Terminal ID 输入框以及新建、连接、
 * 分享、断开、关闭按钮的状态，并把用户操作转交给控制器。
 */

import { formatExpiry } from "./format.js";

/**
 * 顶部操作栏组件。
 */
export class Topbar {
  /**
   * @param {Object} callbacks 操作回调。
   * @param {Function} callbacks.onCreate 点击“新建”时调用。
   * @param {Function} callbacks.onConnect 点击“连接”时调用。
   * @param {Function} callbacks.onShare 点击“分享”时调用。
   * @param {Function} callbacks.onDisconnect 点击“断开”时调用。
   * @param {Function} callbacks.onClose 点击“关闭”时调用。
   * @param {Function} [callbacks.onInputChange] 输入框内容变化时调用。
   */
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.statusDot = document.getElementById("connection-dot");
    this.expiryLabel = document.getElementById("expiry-label");
    this.input = document.getElementById("terminal-id-input");
    this.createButton = document.getElementById("create-button");
    this.connectButton = document.getElementById("connect-button");
    this.shareButton = document.getElementById("share-button");
    this.disconnectButton = document.getElementById("disconnect-button");
    this.closeButton = document.getElementById("close-button");

    this.state = {
      connectedId: null,
      expiry: null,
      busy: null,
    };

    this.input.addEventListener("input", () => {
      this.render();
      if (typeof this.callbacks.onInputChange === "function") {
        this.callbacks.onInputChange(this.input.value);
      }
    });
    this.input.addEventListener("keydown", (event) =>
      this.handleInputKeyDown(event)
    );
    this.createButton.addEventListener("click", () => this.callbacks.onCreate());
    this.connectButton.addEventListener("click", () =>
      this.handleConnectAction()
    );
    this.shareButton.addEventListener("click", () => this.callbacks.onShare());
    this.disconnectButton.addEventListener("click", () =>
      this.callbacks.onDisconnect()
    );
    this.closeButton.addEventListener("click", () => this.callbacks.onClose());

    this.render();
  }

  /**
   * 更新组件状态并重新渲染。
   *
   * @param {{connectedId?: string|null, expiry?: number|null, busy?: string|null}} state 新状态。
   */
  update(state) {
    this.state = { ...this.state, ...state };
    this.render();
  }

  /**
   * 读取 Terminal ID 输入框内容。
   *
   * @returns {string} 输入内容。
   */
  getInputValue() {
    return this.input.value;
  }

  /**
   * 设置 Terminal ID 输入框内容。
   *
   * @param {string} value 新内容。
   */
  setInputValue(value) {
    this.input.value = value;
    this.render();
  }

  /** 让 Terminal ID 输入框获得焦点。 */
  focusInput() {
    this.input.focus();
  }

  /**
   * 设置按钮是否可见。
   *
   * @param {HTMLElement} button 按钮元素。
   * @param {boolean} visible 是否可见。
   */
  setButtonVisible(button, visible) {
    button.classList.toggle("is-hidden", !visible);
    button.setAttribute("aria-hidden", visible ? "false" : "true");
  }

  /**
   * 处理输入框内的按键。
   *
   * 输入框为空时按回车执行新建；有内容且未连接时执行连接。
   *
   * @param {KeyboardEvent} event 键盘事件。
   */
  handleInputKeyDown(event) {
    if (event.key !== "Enter") {
      return;
    }
    event.preventDefault();
    const terminalId = this.input.value.trim();
    if (terminalId === "") {
      this.callbacks.onCreate();
      return;
    }
    if (this.state.connectedId === null) {
      this.callbacks.onConnect(terminalId);
    }
  }

  /** 处理“连接”按钮点击。 */
  handleConnectAction() {
    const terminalId = this.input.value.trim();
    if (terminalId === "" || this.state.connectedId !== null) {
      return;
    }
    this.callbacks.onConnect(terminalId);
  }

  /** 根据当前状态渲染整个操作栏。 */
  render() {
    const busy = this.state.busy;
    const connectedId = this.state.connectedId;
    const connected = Boolean(connectedId);
    const inputValue = this.input.value.trim();
    const idle = busy === null;

    this.statusDot.classList.toggle("status-dot--connected", connected);
    this.statusDot.title = connected ? "已连接 Terminal" : "未连接 Terminal";
    this.expiryLabel.textContent = connected
      ? formatExpiry(this.state.expiry)
      : "\u2014";

    this.setButtonVisible(this.createButton, true);
    this.setButtonVisible(
      this.connectButton,
      idle && !connected && inputValue !== ""
    );
    this.setButtonVisible(this.shareButton, idle && connected);
    this.setButtonVisible(this.disconnectButton, idle && connected);
    this.setButtonVisible(this.closeButton, idle && connected);

    this.createButton.classList.toggle("is-loading", busy === "creating");
    this.input.disabled = !idle;
  }
}
