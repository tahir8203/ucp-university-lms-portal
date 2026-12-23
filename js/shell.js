// App shell behaviour shared by the admin, teacher and student dashboards:
// mobile sidebar drawer, bottom navigation on phones, page title that follows
// the active section, user avatar initials.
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

  // Laptops and desktops: the menu sits beside the page. It can be hidden to give the page the
  // full width and shown again; the choice is remembered on this device. On phones the same
  // buttons open and close the menu as a drawer.
  const desktop = window.matchMedia("(min-width: 992px)");
  const MENU_KEY = "lmsMenuHidden";
  const toggles = document.querySelectorAll("[data-sidebar-open]");
  const closers = sidebar.querySelectorAll(".sidebar-close");
  function paintMenuButtons() {
    const hidden = body.classList.contains("sidebar-collapsed");
    toggles.forEach((el) => {
      const label = desktop.matches ? (hidden ? "Show menu" : "Hide menu") : "Open menu";
      el.setAttribute("aria-label", label);
      el.title = label;
      if (desktop.matches) el.setAttribute("aria-expanded", String(!hidden)); else el.removeAttribute("aria-expanded");
    });
    closers.forEach((el) => {
      const label = desktop.matches ? "Hide menu" : "Close menu";
      el.setAttribute("aria-label", label);
      el.title = label;
      const icon = el.querySelector("i");
      if (icon) icon.className = desktop.matches ? "bi bi-chevron-double-left" : "bi bi-x-lg";
    });
  }
  function setMenuHidden(hidden) {
    body.classList.toggle("sidebar-collapsed", hidden);
    try { localStorage.setItem(MENU_KEY, hidden ? "1" : "0"); } catch { /* ignore */ }
    paintMenuButtons();
    window.dispatchEvent(new Event("resize"));
    if (hidden) toggles[0]?.focus({ preventScroll: true });
  }
  try { if (localStorage.getItem(MENU_KEY) === "1") body.classList.add("sidebar-collapsed"); } catch { /* ignore */ }
  paintMenuButtons();
  desktop.addEventListener("change", () => { closeSidebar(); paintMenuButtons(); });

  toggles.forEach((el) => el.addEventListener("click", () => {
    if (desktop.matches) setMenuHidden(!body.classList.contains("sidebar-collapsed")); else openSidebar();
  }));
  document.querySelectorAll("[data-sidebar-close]").forEach((el) => el.addEventListener("click", () => {
    if (desktop.matches) setMenuHidden(true); else closeSidebar();
  }));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && body.classList.contains("sidebar-open")) closeSidebar();
  });

  // Bottom navigation (phones and the Android app): the four most used sections plus "More",
  // which opens the full menu. It drives the same tab buttons as the sidebar.
  const QUICK = {
    student: [["student-classes-tab", "Home", "bi-house-door"], ["student-lectures-tab", "Lectures", "bi-play-btn"], ["student-quizzes-tab", "Quizzes", "bi-patch-question"], ["student-assignments-tab", "Tasks", "bi-journal-arrow-up"]],
    teacher: [["teacher-classes-tab", "Classes", "bi-people"], ["teacher-quizzes-tab", "Quizzes", "bi-patch-question"], ["teacher-assignments-tab", "Tasks", "bi-journal-check"], ["teacher-lectures-tab", "Lectures", "bi-play-btn"]],
    admin: [["admin-overview-tab", "Overview", "bi-speedometer2"], ["admin-teachers-tab", "Teachers", "bi-person-badge"], ["admin-approvals-tab", "Approvals", "bi-person-check"], ["admin-content-tab", "Content", "bi-journal-richtext"]],
  };
  const role = body.classList.contains("app-student") ? "student" : body.classList.contains("app-teacher") ? "teacher" : body.classList.contains("app-admin") ? "admin" : "";
  const quick = (QUICK[role] || []).filter(([id]) => document.getElementById(id));
  let bottomNav = null;
  if (quick.length) {
    bottomNav = document.createElement("nav");
    bottomNav.className = "bottom-nav";
    bottomNav.setAttribute("aria-label", "Quick navigation");
    bottomNav.innerHTML = quick.map(([id, label, icon]) => `<button type="button" data-nav-for="${id}"><i class="bi ${icon}" aria-hidden="true"></i><span>${label}</span></button>`).join("")
      + '<button type="button" data-nav-more><i class="bi bi-grid" aria-hidden="true"></i><span>More</span></button>';
    document.body.appendChild(bottomNav);
    body.classList.add("has-bottom-nav");
    bottomNav.addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.hasAttribute("data-nav-more")) return openSidebar();
      document.getElementById(btn.dataset.navFor)?.click();
    });
  }
  function paintBottomNav() {
    if (!bottomNav) return;
    const activeId = sidebar.querySelector('.nav-link.active[data-bs-toggle="tab"]')?.id || "";
    let matched = false;
    bottomNav.querySelectorAll("[data-nav-for]").forEach((b) => {
      const on = b.dataset.navFor === activeId;
      matched = matched || on;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    });
    bottomNav.querySelector("[data-nav-more]").classList.toggle("active", !matched);
  }
  paintBottomNav();

  const title = document.getElementById("pageTitle");
  sidebar.querySelectorAll('[data-bs-toggle="tab"]').forEach((btn) => {
    btn.addEventListener("shown.bs.tab", () => {
      const label = btn.querySelector("span")?.textContent || btn.textContent;
      if (title) title.textContent = label.trim();
      document.title = `${label.trim()} | University LMS`;
      if (mobile.matches) closeSidebar();
      paintBottomNav();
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
