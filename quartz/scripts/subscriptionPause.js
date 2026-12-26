// Stripe "true" pause (POST /v1/subscriptions/:id/pause), not pause_collection.
// A paused subscription has status "paused": no invoices, no billing periods,
// and service is meant to be suspended. Stripe only allows it on flexible
// billing-mode subscriptions, so classic subscriptions are left untouched.
// Stripe docs: billing/subscriptions/pause.

// API version used for pause/resume calls (pause landed in the Dahlia line).
const PAUSE_API_VERSION = "2026-09-30.endive";

// Why a subscription cannot be paused right now, or null when it can. The
// message is shown to customers as-is.
function pauseBlockReason(subscription) {
  if (!subscription || typeof subscription !== "object") return "Subscription not found.";
  if (subscription.status === "paused") return "This subscription is already paused.";
  if (subscription.status !== "active") {
    return "Only active subscriptions can be paused.";
  }
  if (!subscription.billing_mode || subscription.billing_mode.type !== "flexible") {
    return "This subscription was created before pausing was available and can't be paused. Contact support if you need a break.";
  }
  if (subscription.collection_method !== "charge_automatically") {
    return "Only subscriptions billed automatically can be paused.";
  }
  if (subscription.cancel_at_period_end === true || Number(subscription.cancel_at) > 0) {
    return "This subscription is scheduled to cancel, so it can't be paused.";
  }
  if (subscription.schedule) {
    return "This subscription has a scheduled change, so it can't be paused right now. Contact support.";
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Number(subscription.trial_end) > nowSeconds) {
    return "Subscriptions can't be paused during a free trial.";
  }
  return null;
}

function resumeBlockReason(subscription) {
  if (!subscription || typeof subscription !== "object") return "Subscription not found.";
  if (subscription.status !== "paused") return "This subscription is not paused.";
  if (subscription.collection_method !== "charge_automatically") {
    return "Only subscriptions billed automatically can be resumed here.";
  }
  return null;
}

function isPaused(subscription) {
  return !!subscription && subscription.status === "paused";
}

module.exports = { PAUSE_API_VERSION, pauseBlockReason, resumeBlockReason, isPaused };
