import { Trans, useLingui } from "@lingui/react/macro";
import { credentialIssue, signupRequiresEmailVerification } from "@rakazo/core";
import { Button, Input, Label } from "@rakazo/ui-web";
import { Eye, EyeOff } from "lucide-react";
import { useEffect, useState } from "react";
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
      if (event.persisted) setPending(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  async function signInWithGoogle() {
    // One attempt at a time: a second start replaces the state cookie the first redirect needs.
    if (pending) return;
    setPending(true);
    setError(null);
    clearSpaceSelection();
    try {
      const result = await runSsoFlow(
        (disableRedirect, callbackURL) =>
          authClient.signIn.social({
            disableRedirect,
            provider: "google",
            newUserCallbackURL: callbackURL("/onboarding"),
            callbackURL: callbackURL(
              searchParams.get("next") === "/integrations/setup" ? "/integrations/setup" : "/app",
            ),
            errorCallbackURL: callbackURL(mode === "up" ? "/sign-up" : "/sign-in"),
          }),
        ["/app", "/onboarding", "/integrations/setup", "/sign-in", "/sign-up"],
      );
      if (result.error) setError(authErrorText(result.error, t`Sign-in failed. Try again.`));
      // A browser leaves for the provider; only the desktop popup (or a failure) returns here.
      if (result.error || desktopBridge()) setPending(false);
    } catch {
      setError(t`Sign-in failed. Try again.`);
      setPending(false);
    }
  }

  async function signInWithSso() {
    // One attempt at a time: a second start replaces the state cookie the first redirect needs.
    if (pending) return;
    setPending(true);
    setError(null);
    clearSpaceSelection();
    try {
      const result = await runSsoFlow(
        (disableRedirect, callbackURL) =>
          authClient.signIn.social({
            disableRedirect,
            provider: "oidc",
            newUserCallbackURL: callbackURL("/onboarding"),
            callbackURL: callbackURL(
              searchParams.get("next") === "/integrations/setup" ? "/integrations/setup" : "/app",
            ),
            errorCallbackURL: callbackURL("/sign-in"),
          }),
        ["/app", "/onboarding", "/integrations/setup", "/sign-in"],
      );
      if (result.error) setError(authErrorText(result.error, t`Sign-in failed. Try again.`));
      // A browser leaves for the provider; only the desktop popup (or a failure) returns here.
      if (result.error || desktopBridge()) setPending(false);
    } catch {
      setError(t`Sign-in failed. Try again.`);
      setPending(false);
    }
  }

  return (
    <AuthFrame onSubmit={submit} title={title}>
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
                onClick={() => void resendVerification()}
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
              onClick={() => void signInWithSso()}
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
                onClick={() => void signInWithGoogle()}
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
                  onClick={() => void signInWithSso()}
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

export function PasswordResetPage() {
  const { t } = useLingui();
  const [params] = useSearchParams();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [complete, setComplete] = useState(false);
  const [error, setError] = useState<string | null>(
    params.get("error") || !params.get("token") ? t`This reset link was already used or has expired.` : null,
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
  onSubmit: (event: React.FormEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <div
      data-product-view="recruiting"
      className="flex min-h-full items-center justify-center bg-background px-6 py-16 text-foreground"
    >
      <form onSubmit={onSubmit} className="flex w-[460px] flex-col items-center">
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
