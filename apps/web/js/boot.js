// Loaded in <head> without defer: access gate, then saved theme before first paint.
(function () {
  var q = location.search;
  if (/[?&]gate=(login|denied|access_denied)\b/.test(q)) {
    location.replace("/access.html" + q);
    return;
  }
  fetch("/api/access")
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (a) {
      if (!a || !a.gateEnabled) return;
      if (!a.authenticated) location.replace("/access.html");
      else if (!a.allowed) location.replace("/access.html?gate=denied");
    })
    .catch(function () {});
})();

// Apply saved theme before paint to avoid flash
(function () {
  try {
    var t = localStorage.getItem("sta-ui-theme");
    if (t !== "lcars" && t !== "classic") t = "lcars";
    document.documentElement.setAttribute("data-ui-theme", t);
  } catch (e) {
    document.documentElement.setAttribute("data-ui-theme", "lcars");
  }
})();
