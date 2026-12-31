'use strict';

/**
 * WsGateway — 面板 WS 消息的路由表 + 统一拦截器（P2-1）
 *
 * 存在的唯一理由：把「传输层」从 25 个 case 里拆出来，让**鉴权/校验不再靠每个分支自觉**。
 *
 * 为什么必须收（RC-7 的现场证据）：
 *   原来 ws.on('message') 里一个大 switch：每个 case 自己决定要不要鉴权（靠外层一个
 *   `if (PANEL_OP_TYPES.has(msg.type))` 名单——名单和分支分两处维护），
 *   新增/改名一个消息类型忘了同步名单 = 裸奔（musicOnlineSearch 当年就这么漏的，
 *   同一 WiFi 无口令刷主播 IP 打 B 站搜索）。没登记的类型则直接掉出 switch，静默吞掉 ——
 *   连日志都没有，出问题只能靠猜。
 *
 * 拦截顺序（方案 5.4）：
 *   JSON 解析（调用方做） → 类型登记 → schema 校验 → auth → handler → 统一错误回包
 *   任一步不过：不进 handler，调用对应的 onXxx 回调（server 负责回包 + 记日志）。
 *
 * 路由声明（登记时校验，写错当场抛）：
 *   gateway.route('musicEnqueue', { auth: 'password', schema: { id: 'string' }, handler(msg, ws) {…} });
 *   auth   : 'none' | 'local' | 'password'（默认 'none' = 只读/无副作用）
 *            'local' 仅本机（wsIsLocal）；'password' 本机免口令、远端必须对口令
 *   schema : { 字段名: 'string'|'number'|'boolean'|'object'|'array' }（可选；列出的字段必须通过校验）
 *   handler: (msg, ws) => void | Promise；同步抛错 / 异步 reject 都被接住，不会把 ws 回调层打崩
 *
 * ★默认拒绝，而不是默认放行★
 *   - 没登记的类型 → 返回 'unknown'，调 onUnknown（记日志 + 统一错误回包），**永不执行任何业务**
 *   - msg 缺 type / 不是对象 → 'invalid'，调 onInvalid
 *   - authCheck 自己抛错 → 按**拒绝**处理（fail closed，安全边界宁严勿松）
 *   - 未识别的 auth 值 → 登记时直接抛错（不会静默变成 none）
 *
 * 这个模块不 require('ws')、不碰 state、不 send —— 只做"该不该放行、放行给谁"。
 * 回包格式与日志文案由 server.js 的回调决定（那些是产品行为，测试锚着它们）。
 */

const SCHEMA_TYPES = {
  string: v => typeof v === 'string',
  number: v => typeof v === 'number' && !Number.isNaN(v),
  boolean: v => typeof v === 'boolean',
  object: v => !!v && typeof v === 'object' && !Array.isArray(v),
  array: v => Array.isArray(v),
};
const AUTH_MODES = ['none', 'local', 'password'];

function actualTypeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

class WsGateway {
  /**
   * @param {object} [opts]
   *   log            : (...args) => void          网关自身日志（登记错误等）
   *   authCheck      : (ws, msg, auth, route) => boolean  由应用注入（本机判定 / 口令校验）
   *   onDenied       : (ws, msg, route) => void
   *   onUnknown      : (ws, msg, type) => void
   *   onInvalid      : (ws, rawMsg) => void
   *   onSchemaFail   : (ws, msg, route, why) => void
   *   onError        : (ws, msg, route, err) => void
   */
  constructor(opts) {
    const o = opts || {};
    this.routes = new Map();
    this.log = typeof o.log === 'function' ? o.log : () => { };
    this.authCheck = typeof o.authCheck === 'function' ? o.authCheck : () => true;
    this.onDenied = typeof o.onDenied === 'function' ? o.onDenied : null;
    this.onUnknown = typeof o.onUnknown === 'function' ? o.onUnknown : null;
    this.onInvalid = typeof o.onInvalid === 'function' ? o.onInvalid : null;
    this.onSchemaFail = typeof o.onSchemaFail === 'function' ? o.onSchemaFail : null;
    this.onError = typeof o.onError === 'function' ? o.onError : null;
    this.stats = { ok: 0, denied: 0, unknown: 0, invalid: 0, schemaFail: 0, errors: 0 };
  }

  /**
   * 登记一条消息路由。重复登记 / 缺 handler / auth 写错 / schema 类型名写错 → 当场抛。
   * @param {string} type 消息 type
   * @param {{ auth?: 'none'|'local'|'password', schema?: object, handler: Function }} def
   */
  route(type, def) {
    if (typeof type !== 'string' || !type) {
      throw new Error('WsGateway.route: type 必须是非空字符串');
    }
    if (this.routes.has(type)) {
      throw new Error('WsGateway.route: 消息类型重复登记 "' + type + '"');
    }
    const d = def || {};
    if (typeof d.handler !== 'function') {
      throw new Error('WsGateway.route: "' + type + '" 缺少 handler');
    }
    const auth = d.auth === undefined ? 'none' : d.auth;
    if (!AUTH_MODES.includes(auth)) {
      throw new Error('WsGateway.route: "' + type + '" 的 auth="' + auth + '" 非法（只许 ' + AUTH_MODES.join('/') + '）');
    }
    let schema = null;
    if (d.schema !== undefined && d.schema !== null) {
      if (typeof d.schema !== 'object' || Array.isArray(d.schema)) {
        throw new Error('WsGateway.route: "' + type + '" 的 schema 必须是对象');
      }
      schema = {};
      for (const k of Object.keys(d.schema)) {
        const t = d.schema[k];
        if (!Object.prototype.hasOwnProperty.call(SCHEMA_TYPES, t)) {
          throw new Error('WsGateway.route: "' + type + '" schema.' + k + '="' + t + '" 未知类型');
        }
        schema[k] = t;
      }
    }
    this.routes.set(type, { type, auth, schema, handler: d.handler });
    return this;
  }

  has(type) { return this.routes.has(type); }
  list() { return Array.from(this.routes.keys()); }

  /** schema 校验：返回 null=通过，否则返回人类可读的失败原因 */
  _checkSchema(msg, schema) {
    for (const field of Object.keys(schema)) {
      const want = schema[field];
      const v = msg[field];
      if (!SCHEMA_TYPES[want](v)) {
        return field + ' 应为 ' + want + '，实际 ' + actualTypeOf(v);
      }
    }
    return null;
  }

  _allowed(ws, msg, route) {
    try {
      return !!this.authCheck(ws, msg, route.auth, route);
    } catch (e) {
      // 鉴权检查自己出错 → 按拒绝处理（安全边界：宁严勿松）
      this.log('[网关] auth 检查异常（按拒绝处理）:', route.type, e && e.message);
      return false;
    }
  }

  _handlerError(ws, msg, route, err) {
    this.stats.errors++;
    this.log('[网关] handler 异常:', route.type, err && err.message);
    if (this.onError) { try { this.onError(ws, msg, route, err); } catch (e) { /* 忽略 */ } }
  }

  /**
   * 统一入口。同步返回处理结果代号，测试/日志用：
   *   'ok' | 'denied' | 'unknown' | 'invalid' | 'schemaFail' | 'error'
   * 业务 handler 的异步结果不在这里等（消息都是"收到即处理"语义）。
   */
  dispatch(ws, msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.type !== 'string' || !msg.type) {
      this.stats.invalid++;
      if (this.onInvalid) { try { this.onInvalid(ws, msg); } catch (e) { /* 忽略 */ } }
      return 'invalid';
    }
    const route = this.routes.get(msg.type);
    if (!route) {
      // ★未登记 = 拒绝 + 日志（onUnknown 里记），绝不静默吞掉★
      this.stats.unknown++;
      if (this.onUnknown) { try { this.onUnknown(ws, msg, msg.type); } catch (e) { /* 忽略 */ } }
      return 'unknown';
    }
    if (route.schema) {
      const bad = this._checkSchema(msg, route.schema);
      if (bad) {
        this.stats.schemaFail++;
        if (this.onSchemaFail) { try { this.onSchemaFail(ws, msg, route, bad); } catch (e) { /* 忽略 */ } }
        return 'schemaFail';
      }
    }
    if (route.auth !== 'none' && !this._allowed(ws, msg, route)) {
      this.stats.denied++;
      if (this.onDenied) { try { this.onDenied(ws, msg, route); } catch (e) { /* 忽略 */ } }
      return 'denied';
    }
    try {
      const out = route.handler(msg, ws);
      this.stats.ok++;
      if (out && typeof out.then === 'function') {
        out.then(null, e => this._handlerError(ws, msg, route, e));
      }
      return 'ok';
    } catch (e) {
      this._handlerError(ws, msg, route, e);
      return 'error';
    }
  }
}

module.exports = { WsGateway, AUTH_MODES, SCHEMA_TYPES };
