export function SkipLink() {
  return (
    <a
      className="fixed top-3 left-3 z-1000 -translate-y-[160%] rounded-md bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground transition-transform duration-150 ease-out focus-visible:translate-y-0 focus-visible:shadow-floating focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-ring/70 motion-reduce:transition-none"
      href="#main-content"
    >
      Skip to content
    </a>
  );
}
