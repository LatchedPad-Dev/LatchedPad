// Runs before first paint (plain script): the 3D intro plays once per visit, never for
// people who prefer reduced motion. If it already played this session, hide it now.
(function () {
  try {
    if (sessionStorage.getItem("latch.intro") || matchMedia("(prefers-reduced-motion: reduce)").matches) document.documentElement.classList.add("intro-skip");
    else sessionStorage.setItem("latch.intro", "1");
  } catch (e) {}
})();
