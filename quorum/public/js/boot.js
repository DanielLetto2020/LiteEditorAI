(function () {
  try {
    var root = document.documentElement;
    var params = new URLSearchParams(window.location.search || '');
    if (params.get('embed') === '1') {
      root.classList.add('q-embedded');
    }
    var rawTheme = localStorage.getItem('quorum-theme');
    if (rawTheme && rawTheme.charAt(0) === '{') {
      var parsed = JSON.parse(rawTheme);
      root.dataset.theme = parsed.scheme === 'light' ? 'light' : 'dark';
      if (parsed.vars && typeof parsed.vars === 'object') {
        var keys = Object.keys(parsed.vars);
        for (var k = 0; k < keys.length; k++) {
          var key = keys[k];
          var val = parsed.vars[key];
          if (typeof val === 'string' && val.trim()) {
            root.style.setProperty(key, val.trim());
          }
        }
      }
    } else {
      root.dataset.theme = rawTheme === 'light' ? 'light' : 'dark';
    }
    var widths = [
      ['quorum-left-width', '--q-left-width', 200, 560],
      ['quorum-lab-side-width', '--q-lab-side-width', 280, 760],
    ];
    for (var i = 0; i < widths.length; i++) {
      var raw = localStorage.getItem(widths[i][0]);
      var n = Number(raw);
      if (raw && isFinite(n)) {
        var clamped = Math.max(widths[i][2], Math.min(widths[i][3], Math.round(n)));
        root.style.setProperty(widths[i][1], clamped + 'px');
      }
    }
  } catch (e) {}
})();
