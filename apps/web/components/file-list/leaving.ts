import { prefersReducedMotion } from "@/lib/theme";

/** One cover on its way from or to the place of another. */
function fly(cover: Element, other: Element, way: "from" | "to") {
  const here = cover.getBoundingClientRect();
  const there = other.getBoundingClientRect();
  if (!here.width || !there.width) return;
  const away = `translate(${there.left - here.left}px, ${there.top - here.top}px) scale(${there.width / here.width})`;
  return cover.animate(
    {
      transform: way === "to" ? ["none", away] : [away, "none"],
      transformOrigin: ["top left", "top left"],
    },
    { duration: 340, easing: "cubic-bezier(0.3, 0, 0.2, 1)", fill: "forwards" },
  );
}

const coverIn = (place: ParentNode) => place.querySelector("[data-cover]");
const miniPlayer = () =>
  document.querySelector<HTMLElement>("[data-slot=mini-player]");

/** The full player's cover comes out of the mini player's. */
export function flyFromMini(cover: Element | null) {
  const mini = miniPlayer();
  const small = mini && coverIn(mini);
  if (!cover || !small || prefersReducedMotion()) return;
  const flight = fly(cover, small, "from");
  return () => flight?.cancel();
}

/**
 * Fades something that closed out over what comes after it. React has already
 * let go of it, so it goes back in as a picture nothing can reach. A song's
 * cover flies to the mini player on the way.
 */
export const fadeOutOnceGone = (closed: HTMLDivElement) => {
  // React shows it again, when the person came back before the next page.
  closed.inert = false;
  return () => queueMicrotask(() => fadeOut(closed));
};

function fadeOut(closed: HTMLDivElement) {
  // React only hides it while the next page is slow to load, and removes it
  // later.
  const hidden = closed.isConnected && closed.style.display === "none";
  if ((closed.isConnected && !hidden) || prefersReducedMotion()) return;
  closed.inert = true;
  closed.style.animation = "none";
  if (hidden) closed.style.removeProperty("display");
  else {
    // A frame would load its page again.
    for (const frame of closed.querySelectorAll("iframe")) frame.remove();
    closed.removeAttribute("data-slot");
    closed.removeAttribute("role");
    document.body.append(closed);
  }
  const cover = coverIn(closed);
  const mini = miniPlayer();
  // It only fades in, so the cover lands where it stays.
  if (cover) mini?.style.setProperty("--tw-enter-translate-y", "0px");
  const small = mini && coverIn(mini);
  const flies = cover && small && fly(cover, small, "to");
  void closed
    .animate(
      { opacity: [1, 0] },
      // Late enough to see the cover land.
      flies
        ? { duration: 340, easing: "cubic-bezier(0.6, 0, 0.8, 0.4)" }
        : { duration: 260, easing: "ease-out" },
    )
    .finished.finally(() => {
      if (!hidden) return closed.remove();
      if (closed.inert)
        closed.style.setProperty("display", "none", "important");
    });
}
