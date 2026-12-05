// The 3D intro is pure CSS and dismisses itself; this only lets a tap or key skip it
// and removes it from the page once it has faded.
export function intro() {
  const el = document.getElementById("intro");
  if (!el) return;
  const done = () => { el.classList.add("out"); setTimeout(() => el.remove(), 600); };
  el.addEventListener("click", done, { once: true });
  addEventListener("keydown", done, { once: true });
  el.addEventListener("animationend", (e) => { if (e.animationName === "intro-out") el.remove(); });
}
