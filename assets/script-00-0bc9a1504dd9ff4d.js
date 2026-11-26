/* 只读数据层与玩法规则；所有模拟数值均由 SIM 标识。时间展示统一 UTC+8。 */
(function (root) {
  'use strict';
  const API = 'https://api.squeekchain.com';
  function number(value) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  function normalizeStatus(raw, now = Date.now()) {
    const m = raw?.measurement || {};
    const observed = Date.parse(m.observedAt || ''), received = Date.parse(m.receivedAt || '');
    const stamp = Number.isFinite(received) ? received : observed;
    const ttl = (number(m.staleAfterSeconds) || 120) * 1000;
    const speed = number(m.speedMmPerSecond), milli = number(m.rpmMilli);
    const valid = m.freshness === 'online' && m.provenance === 'hardware' && ['IDLE','ACTIVE'].includes(m.coreStatus) && Number.isFinite(stamp) && now - stamp <= ttl && stamp - now < 60000;
    const state = !valid || (speed === null && milli === null) ? 'unknown' : ((speed || 0) > 0 || (milli || 0) > 0) ? 'running' : 'idle';
    return {state, speed: valid ? speed : null, rpm: valid && milli !== null ? milli / 1000 : null,
      distanceKm: valid && number(m.distanceMm) !== null ? number(m.distanceMm) / 1e6 : null,
      observedAt: Number.isFinite(observed) ? observed : stamp, freshnessAt: stamp, staleAfter: ttl};
  }
  const api = {API,normalizeStatus};
  root.SqueekCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
