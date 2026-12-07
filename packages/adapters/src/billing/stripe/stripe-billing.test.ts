import { describe, expect, it } from "vitest";
import { StripeEmulator } from "../../testing/stripe-emulator.js";
import {
  encodeStripeForm,
  mapStripeSubscriptionStatus,
  parseStripeWebhook,
  STRIPE_API_VERSION,
  StripeBillingProvider,
  signStripeWebhook,
  stripeBillingConfigsFromEnv,
} from "./stripe-billing.js";

function setup() {
  const wire = new StripeEmulator();
  const provider = new StripeBillingProvider({
    secretKey: wire.secretKey,
    webhookSecret: "whsec_fake",
    priceId: wire.priceId,
    fetch: wire.fetch,
  });
  return { wire, provider };
}

const urls = { successUrl: "https://app.example/ok", cancelUrl: "https://app.example/no" };

describe("Stripe billing HTTP boundary", () => {
  it("encodes nested form keys and omits undefined values", () => {
    expect(
      decodeURIComponent(
        encodeStripeForm({ a: [{ price: "p", quantity: 2 }], b: { c: undefined }, d: true }),
      ),
    ).toBe("a[0][price]=p&a[0][quantity]=2&d=true");
  });

  it("sends the checkout shape with a fresh session per attempt and pinned version", async () => {
    const { wire, provider } = setup();
    const { customerId } = await provider.createCustomer({
      email: "owner@example.com",
      organizationId: "org_1",
    });
    const customerRequest = wire.requests.at(-1)!;
    expect(customerRequest.headers.get("idempotency-key")).toBe("customer:org_1");
    expect(customerRequest.form["metadata[organization_id]"]).toBe("org_1");

    await provider.createCheckout({ customerId, seats: 4, ...urls });
    const plain = wire.requests.at(-1)!;
    expect(plain.headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
    expect(plain.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(plain.form).toMatchObject({
      mode: "subscription",
      customer: customerId,
      "line_items[0][price]": wire.priceId,
      "line_items[0][quantity]": "4",
      payment_method_collection: "always",
      allow_promotion_codes: "true",
      success_url: urls.successUrl,
      cancel_url: urls.cancelUrl,
    });
    expect(plain.form).not.toHaveProperty("subscription_data[trial_period_days]");
    expect(plain.headers.get("idempotency-key")).toBeNull();

    await provider.createCheckout({ customerId, seats: 4, trialDays: 14, ...urls });
    expect(wire.requests.at(-1)!.form["subscription_data[trial_period_days]"]).toBe("14");
  });

  it("charges a one-time item per unit at checkout and with an added quantity at once", async () => {
    const { wire, provider } = setup();
    const { customerId } = await provider.createCustomer({ email: "a@example.com", userId: "u_1" });
    const oneTime = { priceId: "price_domain", quantity: 1 };
    await provider.createCheckout({ customerId, seats: 1, oneTime, ...urls });
    expect(wire.requests.at(-1)!.form).toMatchObject({
      "line_items[1][price]": "price_domain",
      "line_items[1][quantity]": "1",
    });
    expect(await provider.getOneTimePrice("price_domain")).toEqual({
      amount: 5000,
      currency: "usd",
    });

    const subscriptionId = wire.completeCheckout(customerId);
    const snapshot = (await provider.getCustomerSubscription(customerId))!;
    await provider.updateSeats(snapshot.subscriptionItemId, 3, {
      subscriptionId,
      oneTime: { priceId: "price_domain", quantity: 2 },
    });
    expect(wire.requests.at(-1)!.form).toMatchObject({
      "items[0][id]": snapshot.subscriptionItemId,
      "items[0][quantity]": "3",
      "add_invoice_items[0][price]": "price_domain",
      "add_invoice_items[0][quantity]": "2",
      proration_behavior: "always_invoice",
      payment_behavior: "error_if_incomplete",
    });
    expect((await provider.getCustomerSubscription(customerId))?.seats).toBe(3);
  });

  it("opens a cancel-only portal for units sold through the product, creating it once", async () => {
    const wire = new StripeEmulator();
    const provider = new StripeBillingProvider({
      secretKey: wire.secretKey,
      webhookSecret: "whsec_fake",
      priceId: wire.priceId,
      portalCancelOnly: true,
      fetch: wire.fetch,
    });
    const { customerId } = await provider.createCustomer({ email: "a@example.com", userId: "u_1" });
    await provider.createPortal({ customerId, returnUrl: urls.successUrl });
    await provider.createPortal({ customerId, returnUrl: urls.successUrl });
    expect(wire.portalConfigurations).toHaveLength(1);
    expect(wire.portalConfigurations[0]!.form).toMatchObject({
      "features[subscription_update][enabled]": "false",
      "features[subscription_cancel][mode]": "at_period_end",
      "features[subscription_cancel][proration_behavior]": "none",
    });
    expect(wire.requests.at(-1)!.form.configuration).toBe(wire.portalConfigurations[0]!.id);
    // A fresh process finds the configuration it made before instead of making another.
    const again = new StripeBillingProvider({
      secretKey: wire.secretKey,
      webhookSecret: "whsec_fake",
      priceId: wire.priceId,
      portalCancelOnly: true,
      fetch: wire.fetch,
    });
    await again.createPortal({ customerId, returnUrl: urls.successUrl });
    expect(wire.portalConfigurations).toHaveLength(1);
  });

  it("expires unfinished checkouts, including past the first page, and leaves a paid one", async () => {
    const { wire, provider } = setup();
    wire.pageSize = 1;
    const { customerId } = await provider.createCustomer({
      email: "owner@example.com",
      organizationId: "org_1",
    });
    for (const id of ["cs_old_1", "cs_old_2", "cs_old_3"]) {
      wire.sessions.push({
        id,
        customer: customerId,
        status: "open",
        form: { "line_items[0][price]": wire.priceId, "line_items[0][quantity]": "1" },
      });
    }
    const opened = await provider.createCheckout({ customerId, seats: 4, ...urls });
    expect(
      wire.sessions.filter((session) => session.status === "expired").map((s) => s.id),
    ).toEqual(["cs_old_1", "cs_old_2", "cs_old_3"]);
    const open = wire.sessions.filter((session) => session.status === "open");
    expect(open).toHaveLength(1);
    expect(opened.url).toBe(`https://checkout.stripe.com/c/pay/${open[0]!.id}`);
    wire.completeCheckout(customerId);
    expect(wire.subscriptions).toHaveLength(1);
    expect(wire.subscriptions[0]!.items.data[0]!.quantity).toBe(4);
    expect(() => wire.completeCheckout(customerId)).toThrow(/open checkout/);

    await provider.createCheckout({ customerId, seats: 1, ...urls });
    expect(wire.requests.filter((request) => request.path.endsWith("/expire"))).toHaveLength(3);
    expect(wire.sessions.filter((session) => session.status === "complete")).toHaveLength(1);
  });

  it("reads every page of subscriptions", async () => {
    const { wire, provider } = setup();
    wire.pageSize = 2;
    const { customerId } = await provider.createCustomer({
      email: "owner@example.com",
      organizationId: "org_1",
    });
    for (const status of ["active", "canceled", "canceled", "canceled", "incomplete"]) {
      await provider.createCheckout({ customerId, seats: 1, ...urls });
      wire.completeCheckout(customerId, status);
    }
    await expect(provider.getCustomerSubscription(customerId)).resolves.toMatchObject({
      status: "active",
    });
    await provider.cancelCustomerSubscriptions(customerId);
    expect(wire.subscriptions.every((s) => s.status === "canceled")).toBe(true);
  });

  it("cancels unpaid and paused subscriptions, which can still resume", async () => {
    const { wire, provider } = setup();
    const { customerId } = await provider.createCustomer({
      email: "owner@example.com",
      organizationId: "org_1",
    });
    for (const status of ["unpaid", "paused"]) {
      await provider.createCheckout({ customerId, seats: 1, ...urls });
      wire.completeCheckout(customerId, status);
    }
    await provider.cancelCustomerSubscriptions(customerId);
    expect(wire.subscriptions.map((s) => s.status)).toEqual(["canceled", "canceled"]);
  });

  it("maps Stripe statuses onto the neutral set", () => {
    for (const status of ["trialing", "active", "past_due", "incomplete"])
      expect(mapStripeSubscriptionStatus(status)).toBe(status);
    for (const status of ["canceled", "unpaid", "paused", "incomplete_expired"])
      expect(mapStripeSubscriptionStatus(status)).toBe("canceled");
  });

  it("treats a scheduled cancellation as cancel at period end", async () => {
    const { wire, provider } = setup();
    const { customerId } = await provider.createCustomer({
      email: "owner@example.com",
      organizationId: "org_1",
    });
    await provider.createCheckout({ customerId, seats: 1, ...urls });
    wire.completeCheckout(customerId);
    wire.subscriptions[0]!.cancel_at = 1_900_000_000;
    wire.setStatus(customerId, "unpaid");
    expect(await provider.getCustomerSubscription(customerId)).toMatchObject({
      status: "canceled",
      cancelAtPeriodEnd: true,
    });
  });

  it("surfaces Stripe's error message without the secret key", async () => {
    const { wire, provider } = setup();
    wire.failNext = { status: 400, message: `Bad key ${wire.secretKey} rejected` };
    const error = await provider.getPrice().then(
      () => new Error("expected failure"),
      (e: Error) => e,
    );
    expect(error.message).toBe("Stripe request failed (400): Bad key [redacted] rejected");
    expect(error.message).not.toContain(wire.secretKey);
  });

  it("accepts any matching v1 signature and ignores malformed JSON", () => {
    const now = Date.UTC(2026, 0, 1);
    const t = now / 1000;
    const body = "not json";
    const valid = signStripeWebhook("whsec_fake", body, t).split(",")[1];
    const headers = new Headers({ "stripe-signature": `t=${t},v1=deadbeef,${valid}` });
    expect(parseStripeWebhook("whsec_fake", body, headers, now)).toBe("ignored");
    expect(parseStripeWebhook("whsec_other", body, headers, now)).toBeNull();
  });
});

describe("stripeBillingConfigsFromEnv", () => {
  it("turns on each price that is set, sharing the account key", () => {
    const account = { stripeSecretKey: "sk_test_fake", stripeWebhookSecret: "whsec_fake" };
    expect(stripeBillingConfigsFromEnv({})).toEqual({});
    // The key alone sells nothing, so it is not an error.
    expect(stripeBillingConfigsFromEnv(account)).toEqual({});
    expect(stripeBillingConfigsFromEnv({ ...account, stripePriceId: "price_fake" })).toEqual({
      seats: { secretKey: "sk_test_fake", webhookSecret: "whsec_fake", priceId: "price_fake" },
    });
    expect(
      stripeBillingConfigsFromEnv({
        ...account,
        stripeMailboxPriceId: "price_mailbox",
        stripeMailboxSetupPriceId: "price_domain",
      }),
    ).toEqual({
      mailboxes: {
        secretKey: "sk_test_fake",
        webhookSecret: "whsec_fake",
        priceId: "price_mailbox",
        setupPriceId: "price_domain",
        portalCancelOnly: true,
      },
    });
  });

  it("names the missing variables when a price is set without the account", () => {
    expect(() => stripeBillingConfigsFromEnv({ stripeMailboxPriceId: "price_mailbox" })).toThrow(
      "STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET",
    );
  });
});
