// Only return fixed customer-facing text; never return Stripe objects or codes.
const messages = {
  insufficient_funds: 'The payment was declined because of insufficient funds.',
  expired_card: 'The payment was declined because the card has expired.',
  incorrect_cvc: 'The payment was declined because the card security code was incorrect.',
  incorrect_number: 'The payment was declined because the card number was incorrect.',
  card_declined: 'The card was declined. Contact your card issuer or try another payment method.',
  generic_decline: 'The card was declined. Contact your card issuer or try another payment method.',
  do_not_honor: 'The card was declined. Contact your card issuer or try another payment method.',
};
function describe(error) {
  if (!error) return null;
  const code = error.decline_code || error.code || error.failure_code;
  if (messages[code]) return messages[code];
  if (messages[error.failure_code]) return messages[error.failure_code];
  if (error.type === 'card_error' || error.code === 'card_declined') return messages.card_declined;
  return null;
}
async function getFailure(stripe, intent) {
  const direct = describe(intent.last_payment_error);
  if (direct) return direct;
  // Voiding may clear the last payment error. A failed charge can retain it.
  try {
    const charges = await stripe.charges.list({ payment_intent: intent.id, limit: 10 });
    for (const charge of charges.data || []) {
      if (charge.status !== 'failed') continue;
      const message = describe({ decline_code: charge.outcome?.reason, failure_code: charge.failure_code });
      if (message) return message;
    }
  } catch (_) { /* No diagnosis is better than guessing after an API failure. */ }
  return null;
}
module.exports = { describe, getFailure };
