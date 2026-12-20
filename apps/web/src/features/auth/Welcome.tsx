import { Trans } from "@lingui/react/macro";
import { Button, buttonVariants } from "@rakazo/ui-web";
import { CalendarCheck, MailCheck, Search } from "lucide-react";
import type { ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { desktopBridge } from "../../shared/desktop";
import { WindowChrome } from "../chat/WindowChrome";

export function WelcomePage() {
  const navigate = useNavigate();
  return (
    <div
      className="flex min-h-full flex-col bg-background text-foreground"
      data-rakazo-surface="welcome"
      data-product-view="recruiting"
    >
      <header className="app-drag flex items-center gap-3 px-5 py-4 sm:px-8">
        {/* The desktop app keeps room for its window controls; a browser tab needs none. */}
        {desktopBridge() ? <WindowChrome /> : null}
        <div className="flex min-w-0 items-center gap-2.5">
          <img src="/wekruit-logo.png" alt="" aria-hidden="true" className="size-7 object-contain" />
          <span className="truncate text-[15px] font-medium tracking-[-0.01em]">
            WeKruit Headhunter
          </span>
        </div>
        <nav className="app-no-drag ml-auto flex shrink-0 items-center gap-1.5">
          <Link to="/sign-in" className={buttonVariants({ variant: "ghost", size: "lg" })}>
            <Trans>Sign in</Trans>
          </Link>
          <Button size="lg" onClick={() => navigate("/sign-up")}>
            <Trans>Sign up</Trans>
          </Button>
        </nav>
      </header>

      <main className="flex flex-1 flex-col">
        <section className="mx-auto flex w-full max-w-5xl flex-col items-center px-5 pt-14 pb-12 text-center sm:px-8 sm:pt-24">
          <h1 className="max-w-3xl text-[38px] leading-[1.08] font-semibold tracking-[-0.035em] sm:text-[60px]">
            <Trans>Say who you need. Kruit brings you the people.</Trans>
          </h1>
          <p className="mt-5 max-w-2xl text-[17px] leading-relaxed text-muted-foreground sm:text-[19px]">
            <Trans>
              Your recruiting assistant finds candidates, shows why each one fits, drafts outreach
              you approve, and books interviews on your calendar.
            </Trans>
          </p>
          <div className="mt-8 flex flex-wrap items-center justify-center gap-2.5">
            <Button
              size="lg"
              className="h-11 px-5 text-[15px]"
              onClick={() => navigate("/sign-up")}
            >
              <Trans>Get started</Trans>
              <span aria-hidden="true">→</span>
            </Button>
            <Link
              to="/sign-in"
              className={buttonVariants({
                variant: "outline",
                size: "lg",
                className: "h-11 px-5 text-[15px]",
              })}
            >
              <Trans>I have an account</Trans>
            </Link>
          </div>
          <ProductPreview />
        </section>

        <section
          aria-labelledby="welcome-how"
          className="border-t border-border bg-muted/40 px-5 py-14 sm:px-8 sm:py-20"
        >
          <div className="mx-auto max-w-5xl">
            <h2
              id="welcome-how"
              className="text-center text-[26px] font-semibold tracking-[-0.025em] sm:text-[32px]"
            >
              <Trans>From a job description to booked interviews</Trans>
            </h2>
            <div className="mt-10 grid gap-4 sm:grid-cols-3">
              <Feature icon={<Search size={18} />} title={<Trans>Search in plain words</Trans>}>
                <Trans>
                  Paste a job description or describe the role. The first ten candidates arrive
                  in minutes, each with the evidence behind the match.
                </Trans>
              </Feature>
              <Feature icon={<MailCheck size={18} />} title={<Trans>Outreach you approve</Trans>}>
                <Trans>
                  Kruit finds contact details and drafts each email. Nothing is sent until you
                  confirm who gets it, what it says and when.
                </Trans>
              </Feature>
              <Feature
                icon={<CalendarCheck size={18} />}
                title={<Trans>Replies and interviews in one place</Trans>}
              >
                <Trans>
                  Replies land in the role. Kruit answers what it knows, asks you about the rest,
                  and schedules interviews on your calendar.
                </Trans>
              </Feature>
            </div>
          </div>
        </section>

        <section className="px-5 py-14 text-center sm:px-8 sm:py-20">
          <h2 className="text-[26px] font-semibold tracking-[-0.025em] sm:text-[32px]">
            <Trans>Open your first role in a minute.</Trans>
          </h2>
          <Button
            size="lg"
            className="mt-7 h-11 px-5 text-[15px]"
            onClick={() => navigate("/sign-up")}
          >
            <Trans>Get started</Trans>
            <span aria-hidden="true">→</span>
          </Button>
        </section>
      </main>

      <footer className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border px-5 py-6 text-sm text-muted-foreground sm:px-8">
        <span>© {new Date().getFullYear()} WeKruit</span>
        <Link to="/terms" className="hover:text-foreground">
          <Trans>Terms</Trans>
        </Link>
        <Link to="/privacy" className="hover:text-foreground">
          <Trans>Privacy</Trans>
        </Link>
      </footer>
    </div>
  );
}

function Feature(props: { icon: ReactNode; title: ReactNode; children: ReactNode }) {
  return (
    <div className="rounded-xl border border-border bg-card p-5 text-left">
      <div className="flex size-9 items-center justify-center rounded-lg bg-muted text-foreground">
        {props.icon}
      </div>
      <h3 className="mt-4 text-[16px] font-medium">{props.title}</h3>
      <p className="mt-1.5 text-[14px] leading-relaxed text-muted-foreground">{props.children}</p>
    </div>
  );
}

/** A still picture of a role conversation: the recruiter's ask and the first people back. */
function ProductPreview() {
  const people = [
    { initials: "AM", title: <Trans>Backend engineer · Berlin</Trans> },
    { initials: "JK", title: <Trans>Platform engineer · Berlin</Trans> },
    { initials: "SR", title: <Trans>Senior Go developer · Remote, Germany</Trans> },
  ];
  return (
    <div
      aria-hidden="true"
      className="mt-14 w-full max-w-3xl rounded-2xl border border-border bg-card p-4 text-left shadow-sm sm:p-6"
    >
      <div className="ml-auto w-fit max-w-[85%] rounded-2xl bg-muted px-4 py-2.5 text-[14px]">
        <Trans>Senior backend engineer in Berlin, Go and Kubernetes, five years or more.</Trans>
      </div>
      <div className="mt-4 flex items-start gap-3">
        <img src="/wekruit-logo.png" alt="" className="mt-0.5 size-6 shrink-0 object-contain" />
        <div className="min-w-0 flex-1">
          <p className="text-[14px]">
            <Trans>Here are the first ten. These three match every must-have.</Trans>
          </p>
          <ul className="mt-3 divide-y divide-border rounded-xl border border-border">
            {people.map((person) => (
              <li key={person.initials} className="flex items-center gap-3 px-3 py-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-[12px] font-medium">
                  {person.initials}
                </span>
                <span className="min-w-0 flex-1 truncate text-[14px]">{person.title}</span>
                <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[12px] text-muted-foreground">
                  <Trans>Match</Trans>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}
