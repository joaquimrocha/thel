import { useEffect, useRef, useState } from "react";

const REPO = "https://github.com/joaquimrocha/thel";
const BREW_CMD = "brew install --cask joaquimrocha/tap/thel";
// The macOS build is unsigned, and Homebrew dropped --no-quarantine in 5.1, so
// clearing the flag by hand is the only way in.
const XATTR_CMD = "xattr -dr com.apple.quarantine /Applications/thel.app";
const INSTALL_DOC = `${REPO}/blob/main/docs/install.md`;
// Which download to offer first. Anything that isn't a Mac gets the Linux
// build, since that is the only other one there is; the other download stays
// one click away either way.
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.userAgent);

// Chromium freezes its Linux UA to "x86_64" whatever the CPU, so ask its
// client hints first; Firefox and WebKit still put the real arch in the UA.
async function linuxArch(): Promise<"aarch64" | "x86_64"> {
  const uaData = (navigator as {
    userAgentData?: {
      getHighEntropyValues(hints: string[]): Promise<{ architecture?: string }>;
    };
  }).userAgentData;
  const hinted = await uaData
    ?.getHighEntropyValues(["architecture"])
    .then((v) => v.architecture)
    .catch(() => undefined);
  if (hinted) return hinted === "arm" ? "aarch64" : "x86_64";
  return /aarch64|arm64|armv8/i.test(navigator.userAgent) ? "aarch64" : "x86_64";
}
// The latest post about thel; null hides the banner.
const POST_URL: string | null = "https://joaquimrocha.com/thel-everywhere/";

type Feature = {
  title: string;
  desc: React.ReactNode;
  link?: { label: string; href: string };
};

const FEATURES: Feature[] = [
  {
    title: "Persistent sessions",
    desc: "A background daemon owns your PTYs, so terminals survive restarting the app and reattach with their screen restored. An update can hand them to the new version while they run.",
  },
  {
    title: "On your phone and in the browser",
    desc: "Use your terminals from a phone or another computer's browser over Tailscale. The phone page lists the tabs that need you first, and can notify you while you use it. You confirm each device once with a match code.",
    link: { label: "More on browser access ↗", href: `${REPO}/blob/main/docs/phone.md` },
  },
  {
    title: "Sessions on other machines",
    desc: "Run a session on another computer over your own SSH setup, in the same sidebar. Its terminals keep running when the network drops, and thel reconnects by itself. Both computers need the same version of thel.",
    link: { label: "More on remote machines ↗", href: `${REPO}/blob/main/docs/remote-machines.md` },
  },
  {
    title: "Notifications",
    desc: (
      <>
        Dots and OS banners for a finished command, a bell or an agent. Claude
        Code tells thel whether it finished, has a question or needs
        permission, so you know which one is blocked on you. Anything else can
        use <code className="font-mono text-[13px]">thel notify</code>.
      </>
    ),
    link: { label: "More on notifications ↗", href: `${REPO}#notifications` },
  },
  {
    title: "Git worktrees",
    desc: "Start a session in a new worktree, or from a pull request, and the repo's setup command runs in it. Merged branches get a mark, and one button removes their worktrees.",
  },
  {
    title: "Driven by your agents",
    desc: (
      <>
        Agents can open sessions and terminals, type into them, read their
        output and keep session notes with <code className="font-mono text-[13px]">thel session</code>,
        so a dev server or test watcher runs where you can see it. Off until you
        turn it on; closing asks you first unless you allowed that session for
        an hour.
      </>
    ),
    link: { label: "More on thel session ↗", href: `${REPO}#driving-thel-from-a-terminal` },
  },
  {
    title: "Splits and saved layouts",
    desc: "Divide a session into panes, each with its own tabs, and save the layout for new sessions. Each session gets its own ports, so dev servers in two worktrees don't clash.",
  },
  {
    title: "Keyboard and launchers",
    desc: "Reach every major action from a fuzzy command palette or a shortcut you can rebind. Save the commands you start often, such as an agent or a REPL, as launchers.",
  },
  {
    title: "Terminal tools",
    desc: "Jump between prompts, see each command's exit status, and open a path or link by typing its label. Search takes regular expressions, and Sixel and iTerm2 images show in the output.",
    link: { label: "Prompt features need shell integration ↗", href: `${REPO}/blob/main/docs/shell-integration.md` },
  },
  {
    title: "Notes and Markdown",
    desc: "Keep notes per session, repo or profile, with checklists, links and a mind map. Ctrl+click a Markdown path, such as a plan an agent wrote, to read it rendered beside the terminal.",
  },
];

const SHOTS = [
  {
    src: "/screenshot.png",
    title: "Split panes",
    desc: "A coding agent beside a shell.",
  },
  {
    src: "/shots/phone.png",
    title: "On your phone",
    desc: "See which agent needs you, answer it, or run a saved command.",
  },
  {
    src: "/shots/browser-page.png",
    title: "In the browser",
    desc: "Your sessions and live terminals from another computer.",
  },
  {
    src: "/shots/machines.png",
    title: "Other machines",
    desc: "Add a computer you reach over SSH.",
  },
  {
    src: "/shots/command-palette.png",
    title: "Command palette",
    desc: "Run any action, or jump to a session or launcher.",
  },
  {
    src: "/shots/new-session-worktree.png",
    title: "Git worktrees",
    desc: "Anchor a session to a new worktree.",
  },
  {
    src: "/shots/notes-mind-map.png",
    title: "Linked notes",
    desc: "A session's notes as a mind map.",
  },
  {
    src: "/shots/profiles.png",
    title: "Profiles",
    desc: "Separate windows, each with its own accent.",
  },
  {
    src: "/shots/notifications.png",
    title: "Notifications",
    desc: "Activity in terminals you weren't watching.",
  },
  {
    src: "/shots/ports.png",
    title: "Listening ports",
    desc: "A dev server's port, one click away.",
  },
];


// The app's busy-terminal dot: solid, under an expanding, fading ring.
function StatusDot() {
  return (
    <span className="relative flex size-[7px]">
      <span className="absolute inline-flex h-full w-full rounded-full bg-accent opacity-75 motion-safe:animate-ping" />
      <span className="relative inline-flex h-full w-full rounded-full bg-accent" />
    </span>
  );
}

// A green section kicker. Every accent-colored section label carries the
// status dot, echoing a running terminal.
function Kicker({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2.5 font-mono text-xs uppercase tracking-[0.16em] text-accent">
      <StatusDot />
      {children}
    </span>
  );
}

function Header() {
  return (
    <header className="flex items-center justify-between border-b border-white/5 px-6 py-5 sm:px-10">
      <div className="flex items-center gap-3">
        <img src="/thel-logo.png" alt="" className="size-6" />
        <span className="font-mono text-base font-medium text-ink-bright">
          thel
        </span>
      </div>
      <a
        href={REPO}
        target="_blank"
        rel="noopener"
        className="font-mono text-sm text-ink-muted transition-colors hover:text-ink-bright"
      >
        GitHub ↗
      </a>
    </header>
  );
}

function Command({ cmd }: { cmd: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <p className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
      <code className="select-all rounded-md border border-white/10 bg-white/5 px-2.5 py-1.5 text-[13px] text-ink-bright">
        {cmd}
      </code>
      <button
        onClick={() =>
          navigator.clipboard.writeText(cmd).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 2000);
          })
        }
        aria-label={copied ? "Copied" : `Copy: ${cmd}`}
        aria-live="polite"
        className="cursor-pointer rounded-md border border-white/10 p-1.5 text-ink-faint transition-colors hover:text-accent"
      >
        {/* Lucide "check" / "copy", inlined to keep the site dependency-free */}
        {copied ? (
          <svg viewBox="0 0 24 24" className="size-3.5 text-accent" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M20 6 9 17l-5-5" />
          </svg>
        ) : (
          <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
            <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
          </svg>
        )}
      </button>
    </p>
  );
}

function Hero() {
  // The release page always works; when the GitHub API answers, each button
  // upgrades to a direct download of its asset (the filenames embed the
  // version, so they can't be hardcoded).
  const latest = `${REPO}/releases/latest`;
  const [tarball, setTarball] = useState(latest);
  const [dmg, setDmg] = useState(latest);
  useEffect(() => {
    Promise.all([
      fetch("https://api.github.com/repos/joaquimrocha/thel/releases/latest")
        .then((r) => (r.ok ? r.json() : null)),
      linuxArch(),
    ])
      .then(
        ([rel, arch]: [{
          assets?: { name: string; browser_download_url: string }[];
        } | null, string]) => {
          const find = (re: RegExp) =>
            rel?.assets?.find((a) => re.test(a.name))?.browser_download_url;
          const tar = find(new RegExp(`-linux-${arch}\\.tar\\.(xz|gz)$`));
          const disk = find(/\.dmg$/);
          if (tar) setTarball(tar);
          if (disk) setDmg(disk);
        },
      )
      .catch(() => {});
  }, []);

  return (
    <section className="px-6 pb-14 pt-20 text-center sm:px-10">
      <div className="inline-flex items-center gap-2.5">
        <StatusDot />
        <span className="font-mono text-xs uppercase tracking-[0.16em] text-ink-faint">
          Your sessions keep working. You keep track.
        </span>
      </div>
      <h1 className="mx-auto mt-6 max-w-[24ch] text-balance text-5xl font-semibold leading-[1.05] tracking-tight text-ink sm:text-6xl">
        The home for your long-running sessions
      </h1>
      <p className="mx-auto mt-6 max-w-[54ch] text-pretty text-lg leading-relaxed text-ink-muted">
        thel is a terminal app that keeps every session alive in the
        background, built for AI coding agents and anything else that runs
        long. Anchor each to its own git worktree, run a fleet of them at
        once, and tell at a glance which one needs you.
      </p>
      {POST_URL && (
        <p className="mt-8">
          <a
            href={POST_URL}
            target="_blank"
            rel="noopener"
            className="inline-flex items-center gap-2 rounded-full border border-accent/30 bg-accent/10 px-4 py-1.5 font-mono text-xs text-ink transition-colors hover:border-accent/60"
          >
            <span className="font-semibold text-accent">New</span>
            thel 0.10: your agents on your phone and other machines ↗
          </a>
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-center gap-4">
        <a
          href={IS_MAC ? dmg : tarball}
          className="inline-flex items-center gap-2 rounded-lg bg-accent px-5 py-3 font-mono text-sm font-semibold text-on-accent transition-[filter] hover:brightness-110"
        >
          Download for {IS_MAC ? "macOS" : "Linux"}
        </a>
      </div>
      <div className="mt-6 font-mono text-sm text-ink-muted">
        <p>or with Homebrew:</p>
        <Command cmd={BREW_CMD} />
        {IS_MAC && <Command cmd={XATTR_CMD} />}
      </div>
      {IS_MAC && (
        <p className="mt-4 text-sm text-ink-muted">
          The build is unsigned, so that second command clears the Gatekeeper
          quarantine flag. It is needed after a direct download too.
        </p>
      )}
      <p className="mt-8">
        <span className="rounded-full border border-white/10 px-3 py-1.5 font-mono text-xs text-ink-faint">
          Beta: expect some rough edges
        </span>
      </p>
      <p className="mt-4 font-mono text-xs text-ink-faint">
        <a
          href={INSTALL_DOC}
          target="_blank"
          rel="noopener"
          className="transition-colors hover:text-accent"
        >
          Installation guide + other platforms ↗
        </a>
      </p>
    </section>
  );
}

function Screenshot() {
  return (
    <section className="relative px-4 sm:px-10">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-8 h-3/4 w-3/5 -translate-x-1/2 bg-[radial-gradient(ellipse_at_center,rgb(16_185_129/0.20),transparent_70%)] blur-[64px]"
      />
      <img
        src="/screenshot.png"
        alt="thel with a coding agent and a shell in split panes"
        className="relative w-full rounded-2xl border border-white/10 bg-terminal shadow-[0_34px_90px_-42px_rgb(0_0_0/0.85)]"
      />
    </section>
  );
}

function Features() {
  return (
    <section className="px-6 pb-6 pt-20 sm:px-10">
      <div className="text-center">
        <Kicker>Features</Kicker>
        <h2 className="mt-3.5 text-3xl font-semibold tracking-tight text-ink-bright">
          A calmer way to run your terminals
        </h2>
      </div>
      <div className="mt-9 grid gap-px overflow-hidden rounded-2xl border border-white/5 bg-white/5 sm:grid-cols-2">
        {FEATURES.map((f) => (
          // An odd last card spans both columns, so no empty cell shows.
          <div key={f.title} className="bg-panel px-6 py-7 sm:[&:last-child:nth-child(odd)]:col-span-2">
            <h3 className="mb-2 flex items-baseline gap-2.5 text-lg font-semibold tracking-tight text-ink-bright">
              <span className="font-mono text-accent">/</span>
              {f.title}
            </h3>
            <p className="text-sm leading-relaxed text-ink-muted">{f.desc}</p>
            {f.link && (
              <a
                href={f.link.href}
                target="_blank"
                rel="noopener"
                className="mt-3 inline-block font-mono text-xs text-ink-faint transition-colors hover:text-accent"
              >
                {f.link.label}
              </a>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

function Gallery() {
  const strip = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const shot = SHOTS[Math.min(index, SHOTS.length - 1)];

  // scrollTo without `behavior` follows the CSS scroll-behavior, so the
  // motion-safe:scroll-smooth class keeps this instant under reduced motion.
  const goTo = (i: number) => {
    const el = strip.current;
    if (!el) return;
    const n = (i + SHOTS.length) % SHOTS.length;
    el.scrollTo({ left: n * el.clientWidth });
  };

  // Auto-advance. Keyed on `index`, so any manual navigation resets the
  // timer; paused while hovered or focused, and off under reduced motion.
  useEffect(() => {
    if (paused) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const t = window.setTimeout(() => goTo(index + 1), 5000);
    return () => window.clearTimeout(t);
  }, [index, paused]);

  return (
    <section
      className="px-6 pt-20 sm:px-10"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <div className="text-center">
        <Kicker>In action</Kicker>
        <h2 className="mt-3.5 text-3xl font-semibold tracking-tight text-ink-bright">
          A look around
        </h2>
      </div>
      <div
        ref={strip}
        aria-roledescription="carousel"
        onScroll={(e) => {
          const el = e.currentTarget;
          setIndex(Math.round(el.scrollLeft / el.clientWidth));
        }}
        className="mt-9 flex snap-x snap-mandatory overflow-x-auto rounded-2xl border border-white/10 bg-terminal [scrollbar-width:none] [&::-webkit-scrollbar]:hidden motion-safe:scroll-smooth"
      >
        {SHOTS.map((s) => (
          <img
            key={s.src}
            src={s.src}
            alt={`${s.title}: ${s.desc}`}
            loading="lazy"
            className="w-full shrink-0 snap-center object-contain"
          />
        ))}
      </div>
      <p aria-live="polite" className="mt-5 text-center text-sm text-ink-muted">
        <span className="font-semibold text-ink-bright">{shot.title}.</span>{" "}
        {shot.desc}
      </p>
      <div className="mt-3 flex justify-center gap-2">
        {SHOTS.map((s, i) => (
          <button
            key={s.src}
            aria-label={`Go to ${s.title}`}
            aria-current={i === index}
            onClick={() => goTo(i)}
            className={`size-2 cursor-pointer rounded-full transition-colors ${i === index ? "bg-accent" : "bg-white/20 hover:bg-white/40"}`}
          />
        ))}
      </div>
    </section>
  );
}

function Platforms() {
  return (
    <section className="px-6 pt-16 text-center sm:px-10">
      <p className="font-mono text-sm text-ink-muted">
        The same app on Linux and macOS.
      </p>
    </section>
  );
}

function Callout() {
  return (
    <section className="px-6 pb-2 pt-14 sm:px-10">
      <div className="rounded-2xl border border-accent/25 bg-accent/5 px-8 py-11 text-center">
        <h2 className="text-2xl font-semibold tracking-tight text-ink">
          Give your sessions a home
        </h2>
        <p className="mx-auto mt-3.5 max-w-[46ch] text-[15px] leading-relaxed text-ink-muted">
          thel is free, Apache-2.0 licensed, and built in the open. Want the
          details? Read{" "}
          <a
            href={`${REPO}/tree/main/docs`}
            target="_blank"
            rel="noopener"
            className="underline decoration-white/30 underline-offset-2 transition-colors hover:text-ink-bright"
          >
            the docs
          </a>
          .
        </p>
        <a
          href={REPO}
          target="_blank"
          rel="noopener"
          className="mt-6 inline-flex items-center gap-2 rounded-lg bg-accent px-5 py-3 font-mono text-sm font-semibold text-on-accent transition-[filter] hover:brightness-110"
        >
          Get thel on GitHub ↗
        </a>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="mt-8 flex flex-wrap items-center justify-between gap-4 border-t border-white/5 px-6 py-9 sm:px-10">
      <div className="flex items-center gap-2.5">
        <img src="/thel-logo.png" alt="" className="size-[18px] opacity-85" />
        <span className="font-mono text-sm text-ink-faint">
          thel · ©&nbsp;2026{" "}
          <a
            href="https://joaquimrocha.com"
            target="_blank"
            rel="noopener"
            className="transition-colors hover:text-ink-bright"
          >
            Joaquim Rocha
          </a>
        </span>
      </div>
      <nav className="flex items-center gap-5">
        {[
          ["GitHub", REPO],
          ["Issues", `${REPO}/issues`],
          ["License", `${REPO}/blob/main/LICENSE`],
        ].map(([label, href]) => (
          <a
            key={label}
            href={href}
            target="_blank"
            rel="noopener"
            className="font-mono text-sm text-ink-faint transition-colors hover:text-ink-bright"
          >
            {label}
          </a>
        ))}
      </nav>
    </footer>
  );
}

export function App() {
  return (
    <div className="mx-auto max-w-4xl">
      <Header />
      <main>
        <Hero />
        <Screenshot />
        <Features />
        <Gallery />
        <Platforms />
        <Callout />
      </main>
      <Footer />
    </div>
  );
}
