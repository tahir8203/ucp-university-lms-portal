// Login page touches: launch splash (once per session), show/hide password, forgot-password hint.
(function () {
  try {
    if (sessionStorage.getItem("lmsSplash") === "1") document.documentElement.classList.add("no-splash");
    sessionStorage.setItem("lmsSplash", "1");
  } catch { /* ignore */ }
  const splash = document.getElementById("splash");
  if (splash) setTimeout(() => splash.remove(), 2000);

  document.querySelectorAll("[data-eye]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const input = document.getElementById(btn.dataset.eye);
      if (!input) return;
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      btn.setAttribute("aria-pressed", String(show));
      btn.innerHTML = `<i class="bi bi-eye${show ? "-slash" : ""}" aria-hidden="true"></i>`;
    });
  });

  document.querySelectorAll("[data-forgot]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const hint = document.getElementById(btn.dataset.forgot);
      if (hint) hint.hidden = !hint.hidden;
    });
  });
})();
