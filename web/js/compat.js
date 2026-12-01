/* Shown only in browsers that cannot run the app (written in ES3 on purpose). */
(function () {
  var ok = !!(window.fetch && window.Promise && window.Map && Array.prototype.find && window.TextDecoder);
  if (!ok) {
    var el = document.getElementById('compat');
    if (el) { el.removeAttribute('hidden'); el.style.display = 'block'; }
  }
})();
