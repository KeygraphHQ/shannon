// Playwright init-script: enforce 30s timeout on fetch() and XMLHttpRequest.
// Injected as a Playwright init script so browser-context network calls do not
// hang forever when endpoints are unreachable (which would otherwise burn the
// entire agent timeout).
(function() {
  var TIMEOUT_MS = 30000;

  // Wrap fetch: add AbortSignal.timeout if no signal provided
  var originalFetch = window.fetch;
  window.fetch = function(resource, init) {
    init = init || {};
    if (!init.signal) {
      init.signal = AbortSignal.timeout(TIMEOUT_MS);
    }
    return originalFetch.call(this, resource, init).catch(function(err) {
      if (err.name === 'TimeoutError') {
        console.warn('[init-script] fetch timeout after ' + TIMEOUT_MS + 'ms: ' + (typeof resource === 'string' ? resource : resource.url));
      }
      throw err;
    });
  };

  // Wrap XMLHttpRequest: set timeout if none configured
  var originalOpen = XMLHttpRequest.prototype.open;
  var originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function() {
    this._url = arguments[1];
    return originalOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function() {
    if (this.timeout === 0) {
      this.timeout = TIMEOUT_MS;
      this.addEventListener('timeout', function() {
        console.warn('[init-script] XHR timeout after ' + TIMEOUT_MS + 'ms: ' + this._url);
      });
    }
    return originalSend.apply(this, arguments);
  };
})();
