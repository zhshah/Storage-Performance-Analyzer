/* Azure Storage Performance Analyzer - icons.
   img/azure: Microsoft Azure Architecture Icons for the Azure services the tool works with, copied unchanged.
   img/icons: the tool's own icons (this computer, on-premises storage, the network path, report metrics). */
(function () {
  'use strict';
  const PLI = window.PLI = {};
  const AZURE = ['azure', 'blob', 'container', 'data-box', 'diagnostic-settings', 'entra-roles', 'entra-users', 'expressroute', 'log-analytics',
    'metrics', 'monitor', 'private-endpoint', 'resource-group', 'storage-account', 'subscription', 'virtual-machine'];
  let embedded = null;
  // Standalone reports carry every icon as a data URI: their Content-Security-Policy allows no other images.
  PLI.embed = function (map) { embedded = map; };
  PLI.src = function (name) {
    if (embedded) return embedded[name] || '';
    return (AZURE.indexOf(name) >= 0 ? 'img/azure/' : 'img/icons/') + name + '.svg';
  };
  PLI.img = function (name, size, title) {
    const src = PLI.src(name);
    if (!src) return null;
    const img = document.createElement('img');
    img.className = 'pli';
    img.src = src;
    img.width = img.height = size || 18;
    img.alt = title || '';
    if (title) img.title = title; else img.setAttribute('aria-hidden', 'true');
    img.draggable = false;
    return img;
  };
})();
