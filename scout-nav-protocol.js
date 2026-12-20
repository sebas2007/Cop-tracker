(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ScoutNavigationProtocol = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  function integer(n) { return Number.isSafeInteger(n) && n >= 0; }
  function valid(s) {
    if (!s || s.version !== 2 || typeof s.epoch !== "string" || !s.epoch ||
        !integer(s.sequence) || !integer(s.revision) || s.owner !== "native" ||
        typeof s.active !== "boolean" || typeof s.rerouting !== "boolean") return false;
    if (![s.progress, s.remaining, s.etaSeconds].every(n => Number.isFinite(n) && n >= 0) ||
        !integer(s.stepIndex)) return false;
    return s.active ? typeof s.sessionId === "string" && !!s.sessionId : s.sessionId === null;
  }
  class Gate {
    constructor() { this.state = null; }
    accept(s, connect = false) {
      if (!valid(s)) return false;
      const p = this.state;
      if (p && s.epoch !== p.epoch && !connect) return false;
      if (p && s.epoch === p.epoch && (s.sequence <= p.sequence || s.revision < p.revision)) return false;
      if (s.active && (!p || s.epoch !== p.epoch || s.revision !== p.revision || s.sessionId !== p.sessionId) &&
          (!s.route || !Array.isArray(s.route.geom) || s.route.geom.length < 2 ||
           !Array.isArray(s.route.steps) || !s.route.steps.length || !s.destination || !Array.isArray(s.stops))) return false;
      this.state = p && s.active && s.epoch === p.epoch && s.revision === p.revision && s.sessionId === p.sessionId
        ? Object.assign({}, p, s) : s;
      return true;
    }
  }
  return { valid, Gate };
});
