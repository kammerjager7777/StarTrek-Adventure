(function () {
  var allowedEmails = [];
  var publicSignIn = false;
  var clientId = "";
  var gisReady = false;
  var params = new URLSearchParams(location.search);
  var gate = params.get("gate") || params.get("reason") || "login";
  if (gate === "access_denied") gate = "denied";
  var isLocal =
    location.hostname === "127.0.0.1" ||
    location.hostname === "localhost";
  var loginEl = document.getElementById("state-login");
  var deniedEl = document.getElementById("state-denied");
  var formEl = document.getElementById("local-signin");
  var previewEl = document.getElementById("preview-bar");
  var deniedEmail = document.getElementById("denied-email");
  var gisFallback = document.getElementById("gis-fallback");

  function show(which) {
    loginEl.classList.toggle("hidden", which !== "login");
    deniedEl.classList.toggle("hidden", which !== "denied");
    document.title =
      which === "denied"
        ? "Star Trek Adventure — Access denied"
        : "Star Trek Adventure — Sign in required";
  }

  function setContact(email) {
    var link = document.getElementById("contact-link");
    var mail = document.getElementById("btn-mail");
    link.textContent = email;
    link.href = "mailto:" + email;
    mail.href =
      "mailto:" +
      email +
      "?subject=Star%20Trek%20Adventure%20access%20request";
    document.getElementById("contact-line").classList.remove("hidden");
    mail.classList.remove("hidden");
  }

  // Local preview only; the server enforces access.
  function isAllowed(email) {
    if (publicSignIn || !allowedEmails.length) return true;
    email = String(email || "").trim().toLowerCase();
    return allowedEmails.indexOf(email) !== -1;
  }

  function decodeIdToken(token) {
    try {
      var payload = token.split(".")[1];
      var json = JSON.parse(
        atob(payload.replace(/-/g, "+").replace(/_/g, "/"))
      );
      return {
        email: String(json.email || "").trim().toLowerCase(),
        name: String(json.name || json.given_name || "").trim(),
        picture: String(json.picture || "").trim(),
      };
    } catch (err) {
      return null;
    }
  }

  function storeUserProfile(profile) {
    try {
      localStorage.setItem("sta-user-profile", JSON.stringify(profile));
    } catch (err) {}
  }

  function onGoogleCredential(resp) {
    var token = resp && resp.credential;
    if (!token) return;
    var profile = decodeIdToken(token);
    if (profile && profile.email) storeUserProfile(profile);
    fetch("/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ idToken: token }),
    })
      .then(function (r) {
        return r.json().then(function (body) {
          return { status: r.status, body: body };
        });
      })
      .then(function (out) {
        // An outage is not a denied account; leave the sign-in page up.
        if (!out.body || out.status >= 500) return;
        if (out.body.allowed) {
          window.location.replace("/");
          return;
        }
        deniedEmail.textContent = out.body.email
          ? "Account: " + out.body.email
          : "";
        show("denied");
        history.replaceState({}, "", "/access.html?gate=denied");
      })
      .catch(function () {});
  }

  function initGis() {
    if (!clientId || !window.google || !google.accounts || !google.accounts.id) {
      return;
    }
    google.accounts.id.initialize({
      client_id: clientId,
      callback: onGoogleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
    });
    gisReady = true;
  }

  function startGoogleSignIn() {
    if (!clientId) {
      formEl.classList.remove("hidden");
      document.getElementById("email").focus();
      return;
    }
    initGis();
    if (!gisReady) {
      formEl.classList.remove("hidden");
      return;
    }
    google.accounts.id.prompt(function (notification) {
      if (
        notification &&
        (notification.isNotDisplayed() || notification.isSkippedMoment())
      ) {
        gisFallback.classList.remove("hidden");
        google.accounts.id.renderButton(gisFallback, {
          theme: "filled_black",
          size: "large",
          text: "signin_with",
          shape: "pill",
          width: 280,
        });
      }
    });
  }

  show(gate === "denied" ? "denied" : "login");
  if (!isLocal) previewEl.classList.add("hidden");

  fetch("/api/access")
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (data) {
      if (!data) return;
      if (data.contact && data.contact.email) {
        setContact(data.contact.email);
      }
      if (data.publicSignIn) publicSignIn = true;
      if (Array.isArray(data.allowedEmails)) {
        allowedEmails = data.allowedEmails;
      }
      if (data.googleClientId) clientId = data.googleClientId;
      if (data.build && data.build.label) {
        var buildEl = document.getElementById("access-build");
        if (buildEl) {
          buildEl.hidden = false;
          buildEl.textContent = "Updated " + data.build.label;
          var bits = [];
          if (data.build.builtAt) bits.push(data.build.builtAt);
          if (data.build.git) bits.push(data.build.git);
          if (bits.length) buildEl.title = bits.join(" · ");
        }
      }
      if (
        (data.source === "google" || data.source === "iap") &&
        data.authenticated &&
        !data.allowed
      ) {
        deniedEmail.textContent = data.email ? "Account: " + data.email : "";
        show("denied");
      } else if (
        data.authenticated &&
        data.allowed &&
        data.gateEnabled
      ) {
        window.location.replace("/");
      }
      initGis();
    })
    .catch(function () {});

  window.addEventListener("load", initGis);

  document.getElementById("btn-signin").addEventListener("click", function () {
    startGoogleSignIn();
  });

  formEl.addEventListener("submit", function (e) {
    e.preventDefault();
    var email = document.getElementById("email").value.trim().toLowerCase();
    if (!email || email.indexOf("@") < 0) return;
    try {
      localStorage.setItem("sta-user-email", email);
      localStorage.setItem(
        "sta-user-profile",
        JSON.stringify({
          email: email,
          name: email.split("@")[0],
          picture: "",
        })
      );
    } catch (err) {}
    if (isAllowed(email)) {
      window.location.href = "/";
      return;
    }
    deniedEmail.textContent = "Account: " + email;
    show("denied");
    history.replaceState({}, "", "/access.html?gate=denied");
  });

  document.getElementById("btn-other").addEventListener("click", function () {
    try {
      localStorage.removeItem("sta-user-email");
    } catch (err) {}
    fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" })
      .catch(function () {})
      .finally(function () {
        if (gisReady && google.accounts && google.accounts.id) {
          google.accounts.id.disableAutoSelect();
        }
        show("login");
        gisFallback.classList.add("hidden");
        history.replaceState({}, "", "/access.html");
        startGoogleSignIn();
      });
  });
})();
