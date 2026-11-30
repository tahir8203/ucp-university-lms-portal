// App shell behaviour shared by the admin, teacher and student dashboards:
// mobile sidebar drawer, page title that follows the active section, user avatar initials.
(function () {
  const body = document.body;
  const sidebar = document.getElementById("appSidebar");
  if (!sidebar) return;
  const mobile = window.matchMedia("(max-width: 991px)");

  function openSidebar() {
    body.classList.add("sidebar-open");
    const active = sidebar.querySelector(".nav-link.active") || sidebar.querySelector(".nav-link");
    if (active) active.focus({ preventScroll: true });
  }

  function closeSidebar() {
    body.classList.remove("sidebar-open");
  }

  document.querySelectorAll("[data-sidebar-open]").forEach((el) => el.addEventListener("click", openSidebar));
  document.querySelectorAll("[data-sidebar-close]").forEach((el) => el.addEventListener("click", closeSidebar));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && body.classList.contains("sidebar-open")) closeSidebar();
  });

  const title = document.getElementById("pageTitle");
  sidebar.querySelectorAll('[data-bs-toggle="tab"]').forEach((btn) => {
    btn.addEventListener("shown.bs.tab", () => {
      const label = btn.querySelector("span")?.textContent || btn.textContent;
      if (title) title.textContent = label.trim();
      document.title = `${label.trim()} | University LMS`;
      if (mobile.matches) closeSidebar();
      document.querySelector(".app-main")?.scrollTo?.({ top: 0 });
      window.scrollTo({ top: 0 });
    });
  });

  // Initials avatar, filled once the page script writes the user's name into #whoami.
  const who = document.getElementById("whoami");
  const avatar = document.getElementById("userAvatar");
  function paintAvatar() {
    if (!who || !avatar) return;
    const name = (who.textContent || "").replace(/\(.*\)/, "").trim();
    const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
    avatar.textContent = initials || "";
    avatar.classList.toggle("is-empty", !initials);
  }
  if (who) new MutationObserver(paintAvatar).observe(who, { childList: true, characterData: true, subtree: true });
  paintAvatar();
})();
