# Signup waitlist

Goal: only people WeKruit approves can create an account. Everyone else who tries joins a waitlist,
and staff approve them from the admin view.

## How it fits what exists

Signup is already gated by the deployment's signup allowlist (`deployment_settings.signupAllowlist`,
seeded from `SIGNUP_ALLOWLIST`): an empty list or `*` admits every verified address, otherwise only
listed addresses and `@domains`. The gate only decides who may create an account; existing accounts
keep signing in. Better Auth runs it in `user.validateUserInfo` (Google, OIDC), the `/sign-up/email`
before-hook and the first-session `databaseHooks.session.create.before` (see
https://www.better-auth.com/docs/concepts/hooks and https://www.better-auth.com/docs/concepts/database#database-hooks).
The waitlist extends that gate instead of adding a second one:

- `signup_waitlist` (email, requestedAt, approvedAt, approvedByUserId), deployment-wide, owner
  database identity only (like `deployment_settings`).
- Admission = on the allowlist, or approved on the waitlist (`signupAdmitted`). Every place that
  admitted by the allowlist uses it, including the owner-vouched account.
- A refused verified address is recorded (`joinSignupWaitlist`) and gets the `WAITLISTED` code;
  web and mobile show "You're on the waitlist. We'll email you when your account is approved."
  A failed record never changes the answer.
- Staff (verified @wekruit.com, the existing operator check) get a Waitlist tab in the admin view:
  waiting people first come first served, approved ones, an Approve button per row and a box to
  approve any address directly. Approving emails the person a link to create the account through
  the product's transactional mail.

## Turning it on

Waitlist mode is a signup allowlist that is not `*`, e.g. `@wekruit.com` so staff and the stage
test contacts keep signing up. Stage and prod currently hold `*`. A non-empty `SIGNUP_ALLOWLIST`
replaces the stored list at each API start, so the switch is the config value, set per environment
by the release thread (prod needs the maintainer's approval).
