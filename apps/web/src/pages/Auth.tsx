import { Trans, useLingui } from "@lingui/react/macro";
import { credentialIssue, signupRequiresEmailVerification } from "@rakazo/core";
import { Button, Input, Label } from "@rakazo/ui-web";
import { Eye, EyeOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { authClient } from "../lib/auth";
import type { AuthCapabilities } from "../lib/auth-capabilities";
import { fetchAuthCapabilities } from "../lib/auth-capabilities";
import { desktopBridge } from "../lib/desktop";
import { clearSpaceSelection } from "../lib/rpc";
import { runSsoFlow } from "../lib/sso-flow";
import { authErrorText, credentialIssueText } from "../lib/user-error";
import { LegalNotice } from "./Legal";

type AuthMode = "in" | "up" | "forgot";

const fieldClass = "mt-2 h-12 rounded-xl px-4 text-base md:text-base";
export const submitClass = "mt-3 h-12 w-full rounded-xl text-base";

const PROVIDER_START_TIMEOUT_MS = 20_000;

export function AuthPage({ mode }: { mode: AuthMode }) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(() => {
    const code = searchParams.get("error");
    if (!code) return null;
    return authErrorText({ code }, t`Sign-in failed. Try again.`);
  });
  const [pending, setPending] = useState(false);
  const providerStarting = useRef(false);
  const [resetSent, setResetSent] = useState(false);
  // Signup triggers a session refresh that remounts the anonymous auth page.
  const verifying = searchParams.get("verify") === "email";
  const sent = resetSent || verifying;
  // Router state survives that remount without putting the address in the URL.
  const verifyEmail =
    typeof location.state?.email === "string" ? (location.state.email as string) : null;
  const [resend, setResend] = useState<"idle" | "pending" | "sent" | "failed">("idle");
  const [reset, setReset] = useState<AuthCapabilities | null>(null);
  const [capabilityError, setCapabilityError] = useState(false);
  const [capabilityAttempt, setCapabilityAttempt] = useState(0);
  const passwordFieldId = mode === "in" ? "current-password" : "new-password";
  const title = sent ? (
    <Trans>Check your email</Trans>
  ) : mode === "in" ? (
    <Trans>Sign in to WeKruit Headhunter</Trans>
  ) : mode === "up" ? (
    <Trans>Create your WeKruit Headhunter account</Trans>
  ) : (
    <Trans>Reset your password</Trans>
  );

  useEffect(() => {
    setReset(null);
    setCapabilityError(false);
    let active = true;
    void fetchAuthCapabilities()
      .then((capabilities) => {
        if (active) setReset(capabilities);
      })
      .catch(() => {
        if (active) setCapabilityError(true);
      });
    return () => {
      // Do not abort on unmount: a guard redirect that bounces through this
      // page only mounts it for a render or two, and the cancelled fetch then
      // surfaces as a failed request. `active` drops the result; the request
      // keeps its own time bound.
      active = false;
    };
  }, [mode, capabilityAttempt]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!reset?.passwordAuth) return;
    const issue = credentialIssue({ email, password: mode === "forgot" ? undefined : password });
    if (issue) {
      setError(credentialIssueText(issue));
      return;
    }
    setPending(true);
    setError(null);
    try {
      if (mode === "forgot") {
        if (!reset?.passwordReset || !reset.resetUrl) {
          setError(t`Password recovery is not configured for this server`);
          return;
        }
        const result = await authClient.requestPasswordReset({
          email: email.trim(),
          redirectTo: reset.resetUrl,
        });
        if (result.error) {
          setError(authErrorText(result.error, t`Could not send reset email`));
          return;
        }
        setResetSent(true);
        return;
      }
      const trimmedEmail = email.trim();
      if (mode === "up") {
        // One form for both: a registered email with its password signs in instead.
        const existing = await authClient.signIn.email({ email: trimmedEmail, password });
        if (!existing.error) {
          clearSpaceSelection();
          navigate("/app");
          return;
        }
        if (existing.error.code !== "INVALID_EMAIL_OR_PASSWORD") {
          setError(authErrorText(existing.error, t`Sign-in failed. Try again.`));
          return;
        }
      }
      const result =
        mode === "up"
          ? await authClient.signUp.email({
              email: trimmedEmail,
              password,
              name: name || trimmedEmail.split("@")[0] || "User",
            })
          : await authClient.signIn.email({ email: trimmedEmail, password });
      if (result.error) {
        setError(authErrorText(result.error, t`Sign-in failed. Try again.`));
        return;
      }
      if (mode === "up" && signupRequiresEmailVerification(result.data)) {
        setSearchParams({ verify: "email" }, { state: { email: trimmedEmail } });
        return;
      }
      clearSpaceSelection();
      navigate(
        mode === "up"
          ? "/onboarding"
          : searchParams.get("next") === "/integrations/setup"
            ? "/integrations/setup"
            : "/app",
      );
    } catch {
      setError(t`Could not reach the server`);
    } finally {
      setPending(false);
    }
  }

  async function resendVerification() {
    if (!verifyEmail || resend === "pending") return;
    setResend("pending");
    try {
      const result = await authClient.sendVerificationEmail({
        email: verifyEmail,
        callbackURL: `${window.location.origin}/sign-in`,
      });
      setResend(result.error ? "failed" : "sent");
    } catch {
      setResend("failed");
    }
  }

  useEffect(() => {
    // Back from the provider restores this page from the back/forward cache with the attempt
    // still marked as running.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      providerStarting.current = false;
      setPending(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  // One provider sign-in at a time in a browser: each start sets the state cookie that the
  // provider's redirect must match, so a second start breaks the first. The desktop popup flow
  // replaces an earlier attempt itself, so a retry there stays available.
  async function startProviderSignIn(provider: "google" | "oidc") {
    const desktop = Boolean(desktopBridge());
    if (providerStarting.current && !desktop) return;
    if (!desktop) {
      providerStarting.current = true;
      setPending(true);
    }
    setError(null);
    clearSpaceSelection();
    const errorPath = provider === "google" && mode === "up" ? "/sign-up" : "/sign-in";
    try {
      const result = await runSsoFlow(
        (disableRedirect, callbackURL) =>
          authClient.signIn.social({
            disableRedirect,
            provider,
            newUserCallbackURL: callbackURL("/onboarding"),
            callbackURL: callbackURL(
              searchParams.get("next") === "/integrations/setup" ? "/integrations/setup" : "/app",
            ),
            errorCallbackURL: callbackURL(errorPath),
            // A start that never answers ends as a failure the person can retry.
            fetchOptions: { signal: AbortSignal.timeout(PROVIDER_START_TIMEOUT_MS) },
          }),
        ["/app", "/onboarding", "/integrations/setup", errorPath],
      );
      if (result.error) {
        setError(authErrorText(result.error, t`Sign-in failed. Try again.`));
        providerStarting.current = false;
        setPending(false);
      }
    } catch {
      setError(t`Sign-in failed. Try again.`);
      providerStarting.current = false;
      setPending(false);
    }
  }

  const reviewSignup = mode === "up" && reset?.signupWaitlist && !sent;
  if (reviewSignup && searchParams.get("approved") !== "1") return <WaitlistApplication />;
  return (
    <AuthFrame onSubmit={submit} title={title}>
      {reviewSignup ? (
        <Link className="mb-5 text-sm font-medium underline" to="/sign-up">
          <Trans>Need access? Join the waitlist</Trans>
        </Link>
      ) : null}
      {sent ? (
        <div className="w-full space-y-4 text-center">
          {verifying && verifyEmail ? (
            <>
              <p className="text-muted-foreground">
                <Trans>We sent a link to {verifyEmail}.</Trans>
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={resend === "pending" || resend === "sent"}
                onClick={() => resendVerification()}
              >
                {resend === "sent" ? <Trans>Sent</Trans> : <Trans>Resend email</Trans>}
              </Button>
              {resend === "failed" ? (
                <p role="alert" className="text-sm text-destructive">
                  <Trans>Could not send. Try again in a minute.</Trans>
                </p>
              ) : null}
            </>
          ) : null}
          <Link to="/sign-in" className="font-medium text-foreground">
            <Trans>Back to sign in</Trans>
          </Link>
        </div>
      ) : (
        <>
          {capabilityError ? (
            <div role="alert" className="w-full text-center">
              <p>
                <Trans>Could not load sign-in options</Trans>
              </p>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCapabilityAttempt((attempt) => attempt + 1)}
              >
                <Trans>Retry</Trans>
              </Button>
            </div>
          ) : !reset ? (
            <p role="status">
              <Trans>Loading…</Trans>
            </p>
          ) : null}
          {reset?.sso && !reset.passwordAuth && mode !== "forgot" ? (
            <Button
              type="button"
              disabled={pending}
              className={submitClass}
              onClick={() => void startProviderSignIn("oidc")}
            >
              <Trans>Continue with {reset.sso.name}</Trans>
            </Button>
          ) : null}
          {error && !reset?.passwordAuth ? (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {mode === "in" && searchParams.get("verified") === "1" && !error ? (
            <p role="status" className="mb-4 text-sm text-muted-foreground">
              <Trans>Email verified. Sign in to continue.</Trans>
            </p>
          ) : null}
          {reset?.google && mode !== "forgot" ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                className="h-12 w-full rounded-xl text-base"
                onClick={() => void startProviderSignIn("google")}
              >
                <Trans>Continue with Google</Trans>
              </Button>
              {reset.passwordAuth ? (
                <p className="my-4 text-sm text-muted-foreground">
                  <Trans>or</Trans>
                </p>
              ) : null}
            </>
          ) : null}
          {reset?.passwordAuth ? (
            <>
              {mode === "up" ? (
                <div className="mb-4 w-full">
                  <Label htmlFor="name" className="text-muted-foreground">
                    <Trans>Name</Trans>
                  </Label>
                  <Input
                    id="name"
                    name="name"
                    autoComplete="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder={t`Your name`}
                    className={fieldClass}
                  />
                </div>
              ) : null}
              <div className="w-full">
                <Label htmlFor="email" className="text-muted-foreground">
                  <Trans>Email</Trans>
                </Label>
                <Input
                  id="email"
                  name="email"
                  autoComplete="username"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t`Your email address`}
                  type="email"
                  required
                  className={fieldClass}
                />
              </div>
              {mode !== "forgot" ? (
                <div className="mt-4 w-full">
                  <Label htmlFor={passwordFieldId} className="text-muted-foreground">
                    <Trans>Password</Trans>
                  </Label>
                  <div className="relative">
                    <Input
                      id={passwordFieldId}
                      name="password"
                      autoComplete={mode === "in" ? "current-password" : "new-password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder={t`Password`}
                      type={showPassword ? "text" : "password"}
                      required
                      minLength={8}
                      className={`${fieldClass} pr-12`}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      onClick={() => setShowPassword((shown) => !shown)}
                      aria-label={showPassword ? t`Hide password` : t`Show password`}
                      aria-pressed={showPassword}
                      className="absolute inset-y-0 right-2 my-auto text-muted-foreground"
                    >
                      {showPassword ? <EyeOff /> : <Eye />}
                    </Button>
                  </div>
                  {mode === "in" && reset?.passwordReset ? (
                    <div className="mt-2 text-right text-sm">
                      <Link to="/forgot-password" className="font-medium text-foreground">
                        <Trans>Forgot password?</Trans>
                      </Link>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {error ? (
                <p role="alert" className="mt-3 w-full text-sm text-destructive">
                  {error}
                </p>
              ) : null}
              <Button type="submit" size="lg" disabled={pending} className={submitClass}>
                {pending ? (
                  <Trans>Working…</Trans>
                ) : mode === "in" ? (
                  <Trans>Continue with email</Trans>
                ) : mode === "forgot" ? (
                  <Trans>Send reset link</Trans>
                ) : (
                  <Trans>Create account</Trans>
                )}
              </Button>
              {mode === "up" ? <LegalNotice /> : null}
              {reset.sso && mode === "in" && ssoOffered(reset.sso, email) ? (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  disabled={pending}
                  className="mt-3 text-muted-foreground"
                  onClick={() => void startProviderSignIn("oidc")}
                >
                  <Trans>Continue with {reset.sso.name}</Trans>
                </Button>
              ) : null}
              <p className="mt-8 text-muted-foreground">
                {mode === "in" ? (
                  <>
                    <Trans>Don’t have an account?</Trans>{" "}
                    <Link to="/sign-up" className="font-medium text-foreground">
                      <Trans>Sign up</Trans>
                    </Link>
                  </>
                ) : mode === "up" ? (
                  <>
                    <Trans>Already have an account?</Trans>{" "}
                    <Link to="/sign-in" className="font-medium text-foreground">
                      <Trans>Sign in</Trans>
                    </Link>
                  </>
                ) : (
                  <Link to="/sign-in" className="font-medium text-foreground">
                    <Trans>Back to sign in</Trans>
                  </Link>
                )}
              </p>
            </>
          ) : null}
        </>
      )}
    </AuthFrame>
  );
}

function WaitlistApplication() {
  const { t } = useLingui();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [params, setParams] = useSearchParams();
  const received = params.get("request") === "received";
  async function apply(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || received) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/auth/waitlist", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: form.get("name"),
          company: form.get("company"),
          email: form.get("email"),
        }),
        signal: AbortSignal.timeout(12000),
      });
      if (response.status === 202) {
        setParams({ request: "received" }, { replace: true });
      } else if (response.status === 400) {
        setError(t`Check your name, company and email address.`);
      } else if (response.status === 403) {
        setError(t`Applications are closed right now.`);
      } else if (response.status === 429) {
        setError(t`Too many requests. Try again in a minute.`);
      } else throw new Error();
    } catch {
      setError(t`We couldn’t submit your request. Please try again.`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <AuthFrame
      title={received ? <Trans>Request received</Trans> : <Trans>Join the waitlist</Trans>}
      onSubmit={apply}
    >
      {received ? (
        <p role="status" className="text-center text-muted-foreground">
          <Trans>
            We’ll review your request. Once approved, use the same email address to create your
            account.
          </Trans>
        </p>
      ) : (
        <div className="w-full space-y-4">
          <div>
            <Label htmlFor="request-name">
              <Trans>Full name</Trans>
            </Label>
            <Input
              id="request-name"
              name="name"
              required
              autoComplete="name"
              maxLength={80}
              className={fieldClass}
            />
          </div>
          <div>
            <Label htmlFor="request-company">
              <Trans>Company or agency</Trans>
            </Label>
            <Input
              id="request-company"
              name="company"
              required
              autoComplete="organization"
              maxLength={120}
              className={fieldClass}
            />
          </div>
          <div>
            <Label htmlFor="request-email">
              <Trans>Work email</Trans>
            </Label>
            <Input
              id="request-email"
              name="email"
              type="email"
              required
              autoComplete="email"
              maxLength={254}
              className={fieldClass}
            />
          </div>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <Button type="submit" disabled={busy} className={submitClass}>
            {busy ? <Trans>Submitting…</Trans> : <Trans>Request access</Trans>}
          </Button>
          <p className="text-center text-sm text-muted-foreground">
            <Trans>WeKruit staff review these details to manage access.</Trans>
          </p>
        </div>
      )}
      <div className="mt-6 flex flex-wrap justify-center gap-x-5 gap-y-3 text-sm font-medium">
        <Link to="/sign-up?approved=1">
          <Trans>Already approved? Create account</Trans>
        </Link>
        <Link to="/sign-in">
          <Trans>Sign in</Trans>
        </Link>
      </div>
    </AuthFrame>
  );
}

export function PasswordResetPage() {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(
    params.get("error") || !params.get("token")
      ? t`This reset link was already used or has expired.`
      : null,
  );

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const token = params.get("token");
    if (!token) return;
    if (password !== confirmation) {
      setError(t`Passwords do not match`);
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await authClient.resetPassword({ newPassword: password, token });
      if (result.error) {
        setError(authErrorText(result.error, t`Could not reset password`));
        return;
      }
      setComplete(true);
    } catch {
      setError(t`Could not reach the server`);
    } finally {
      setPending(false);
    }
  }

  return (
    <AuthFrame onSubmit={submit} title={<Trans>Choose a new password</Trans>}>
      {complete ? (
        <div role="status" className="w-full text-center">
          <p className="text-lg">
            <Trans>Password updated</Trans>
          </p>
          <Link to="/sign-in" className="mt-6 inline-block font-medium">
            <Trans>Sign in</Trans>
          </Link>
        </div>
      ) : (
        <>
          <PasswordField
            id="new-password"
            label={t`New password`}
            value={password}
            onChange={setPassword}
          />
          <PasswordField
            id="confirm-password"
            label={t`Confirm password`}
            value={confirmation}
            onChange={setConfirmation}
            className="mt-4"
          />
          {error ? (
            <p role="alert" className="mt-3 w-full text-sm text-destructive">
              {error}
              {params.get("token") ? null : (
                <>
                  {" "}
                  <Link to="/forgot-password" className="font-medium text-foreground">
                    <Trans>Send a new link</Trans>
                  </Link>
                </>
              )}
            </p>
          ) : null}
          <Button
            type="submit"
            size="lg"
            disabled={pending || !params.get("token")}
            className={submitClass}
          >
            {pending ? <Trans>Working…</Trans> : <Trans>Reset password</Trans>}
          </Button>
          <Link to="/sign-in" className="mt-6 font-medium">
            <Trans>Back to sign in</Trans>
          </Link>
        </>
      )}
    </AuthFrame>
  );
}

export function AuthFrame({
  title,
  onSubmit,
  children,
}: {
  title: React.ReactNode;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  children: React.ReactNode;
}) {
  return (
    <div
      data-product-view="recruiting"
      className="flex min-h-full items-center justify-center bg-background px-6 py-16 text-foreground"
    >
      <form onSubmit={onSubmit} className="flex w-full max-w-[460px] flex-col items-center">
        <img src="/wekruit-logo.png" alt="WeKruit" className="h-[74px] w-[74px] object-contain" />
        <h1 aria-live="polite" className="mb-9 mt-7 text-4xl font-medium tracking-tight">
          {title}
        </h1>
        {children}
      </form>
    </div>
  );
}

function PasswordField({
  id,
  label,
  value,
  onChange,
  className = "",
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <div className={`w-full ${className}`}>
      <Label htmlFor={id} className="text-muted-foreground">
        {label}
      </Label>
      <Input
        id={id}
        name={id}
        autoComplete="new-password"
        type="password"
        required
        minLength={8}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className={fieldClass}
      />
    </div>
  );
}

/** Home realm discovery: a provider limited to domains is offered only for an email there. */
function ssoOffered(sso: NonNullable<AuthCapabilities["sso"]>, email: string) {
  if (!sso.domains) return true;
  const domain = email.trim().toLowerCase().split("@")[1];
  return Boolean(domain) && sso.domains.includes(domain!);
}
