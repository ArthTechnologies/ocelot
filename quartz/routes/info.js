const { subscriptionPeriodEnd } = require("../scripts/subscriptionPeriod.js");
const subscriptionPause = require("../scripts/subscriptionPause.js");
const express = require("express");
const router = express.Router();
const fs = require("fs");
let email = "";

const f = require("../scripts/mc.js");
const files = require("../scripts/files.js");
const config = require("../scripts/utils.js").getConfig();
const readJSON = require("../scripts/utils.js").readJSON;
const writeJSON = require("../scripts/utils.js").writeJSON;
const mode = config.mode;
const stripeKey = config.stripeKey;
const stripe = require("stripe")(stripeKey);
// Use the modern API for subscription mutations without changing the API
// responses consumed by the older provisioning and checkout flows.
const subscriptionStripe = require("stripe-modern")(stripeKey, { apiVersion: "2025-06-30.basil" });
// Pause and resume need a newer API version than the basil client above.
const pauseStripe = require("stripe-modern")(stripeKey, { apiVersion: subscriptionPause.PAUSE_API_VERSION });
const security = require("../scripts/security/rce.js");
const customerLog = require("../scripts/customerLog.js");
const commands = require("../scripts/commands.js");
const { freeSlotCoveredServers } = require("../scripts/freeSlots.js");

// server.allowedAccounts is a comma-separated string of accountIds
// (see /server/:id/allowAccount).
const { isAllowed: isAllowedAccount } = require("../scripts/serverCreationSurvey.js");

// Account files sharing this account's billing email, including itself.
// Subscriptions are logged against the account file that owns each server, so
// a user with both an email and a Google/Discord login needs the whole group
// resolved or each login reports a different answer for the same server.
// scripts/utils.js keeps its own copy for the trashbin job.
function getLinkedAccountFiles(accountName, accountData) {
  const self = `${accountName}.json`;
  if (!accountData || !accountData.email) return [self];

  const target = String(accountData.email).toLowerCase();
  const linked = [];
  try {
    for (const file of fs.readdirSync("accounts")) {
      if (!file.endsWith(".json")) continue;
      const data = readJSON(`accounts/${file}`);
      if (!data || !data.accountId || !data.email) continue;
      if (String(data.email).toLowerCase() === target) linked.push(file);
    }
  } catch (e) {
    console.log("Error scanning accounts for linked logins: " + e);
  }
  if (!linked.includes(self)) linked.push(self);
  return linked;
}

router.get(`/servers`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account;

  if (mode === "solo") email = "noemail";
  //prevents a crash that has occurred
  if (email != undefined) {
    account = readJSON(`accounts/${email}.json`);
  }
  // Printing both tokens here leaked a working session token per request.
  if ((typeof token === "string" && token.length > 0 && account && token === account.token) || mode === "solo") {
    //if req.body.email is "noemail" return 404
    if (req.query.username == ("noemail" | "undefined")) {
      //res.status(404).json({ msg: `Invalid email.` });
    }

    if (mode === "solo") {

      let serverFolder = fs.readdirSync("servers");
      //if length is 0, create a server folder
      if (serverFolder.length == 0) {
        fs.mkdirSync("servers/"+config.idOffset, { recursive: true });
        serverFolder = fs.readdirSync("servers");
      }
      for (let i = 0; i < serverFolder.length; i++) {
        //only add if theres no server.json file in the folder 
        if (
          !fs.existsSync(`servers/${serverFolder[i]}/server.json`) &&
          !account.servers.includes(serverFolder[i])
        ) {
          //if the server is not in the account.servers array, add it
          account.servers.push(serverFolder[i]);
        }
      }

      //write to account file
      writeJSON(`accounts/noemail.json`, account);
    }


    // Grants are projected into the visible list, never the account's paid
    // slots: billing/freeSlots/FTP must not start treating clones as customers.
    const cloneAccess = require("../scripts/staffCloneAccess.js").createCloneAccess(require("../scripts/utils.js"), f);
    account.servers = [...new Set([...(account.servers || []).map(String), ...cloneAccess.listed(account)])]
      .filter(id => {
        const server = readJSON(`servers/${id}/server.json`);
        return server.staffClone !== true || require("../scripts/staffCloneAccess.js").allowed(server, account);
      });

    const actualAccountId = account.accountId;

    // Subscriptions are logged against the account file that owns the server.
    // A user with both an email and a Google/Discord login has their servers
    // split across two files, so resolve subscription state across every
    // account sharing this billing email — otherwise one login shows an
    // expired server and the other shows it as fine.
    // Only provider mode reads subscriptions, so skip the accounts scan
    // entirely elsewhere.
    const linkedOwners =
      mode === "provider"
        ? getLinkedAccountFiles(email, account)
        : [`${email}.json`];
    // Servers this group's free slots pay for - they count as subscribed below.
    const freeSlotServers = mode === "provider" ? freeSlotCoveredServers(linkedOwners) : new Set();

    for (let i in account.servers) {
                const serverId = account.servers[i];


  


      let serverObject = { id: serverId };

      let hasValidSubscription = true;
      let parsedSuccesfully = false;
      let resetDate = -1;
      let subscriptionCause = "unknown";

      if (mode === "provider") {
        hasValidSubscription = false;
        let subscriptionsJson = readJSON(`logs/subscriptions.json`);
        let latestStartDate = 0;

        try {
          for (let sub of subscriptionsJson) {
            if (linkedOwners.includes(sub.owner) && sub.subscriptions != undefined) {
              parsedSuccesfully = true;

              for (let item of sub.subscriptions) {
                if (item.start_date > latestStartDate) {
                  latestStartDate = item.start_date;
                }
                if (item.status == "active" || item.status == "trialing") {
                  hasValidSubscription = true;
                } else if (item.status === "paused") {
                  // Customer-paused: data is kept and nothing will be
                  // deleted, so there is no reset date to count down to.
                  resetDate = -1;
                  subscriptionCause = "paused";
                } else if (subscriptionCause !== "paused") {
                  resetDate = parseInt(item.current_period_end) + 604800;
                  if (item.status === "past_due" || item.status === "unpaid") {
                    subscriptionCause = "payment_failed";
                  } else if (item.status === "canceled") {
                    subscriptionCause = "canceled";
                  } else {
                    subscriptionCause = item.status || "unknown";
                  }
                }
              }
            }
          }
        } catch (e) {
          console.log("Error parsing subscriptions.json: " + e);
        }

        // start_date is unix seconds, like every Stripe timestamp.
        if (latestStartDate > 0 && latestStartDate * 1000 > Date.now() - 86400000) {
          hasValidSubscription = true;
        }
        if (!hasValidSubscription && freeSlotServers.has(serverId.split(":")[0])) {
          hasValidSubscription = true;
        }
        console.log("hasValidSubscription: " + hasValidSubscription);
      }

      if (serverId.includes(":freed")) {
        const rawId = serverId.split(":")[0];
        // Trashbin folders are named after the account that owned the server,
        // so a linked account has to look under its sibling's name too — else
        // it reports 104 ("data deleted") for data that is sitting in trashbin.
        const inTrashbin = linkedOwners.some((file) =>
          fs.existsSync(`trashbin/${rawId}-${file.replace(/\.json$/, "")}`)
        );
        const livePath = `servers/${rawId}/server.json`;
        const liveServerExists = fs.existsSync(livePath);
        let ownedByThisAccount = false;
        if (liveServerExists) {
          try {
            const liveServer = readJSON(livePath);
            ownedByThisAccount =
              liveServer.accountId === actualAccountId ||
              isAllowedAccount(liveServer, actualAccountId);
          } catch (e) {}
        }
        const conditionA = inTrashbin;
        const conditionB = !ownedByThisAccount;

        if (!conditionB) {
          // 103: trashbin + live server — support must decide which to keep, do not auto-heal
          if (conditionA) {
            serverObject = { id: rawId };
            serverObject.isStandard = false;
            serverObject.error = {
              code: 103,
              resetDate: -1,
              subscriptionCause: "freed"
            };
            account.servers[i] = serverObject;
            continue;
          }

          // 105: no trashbin, live server owned by account — stale marker, safe to auto-heal
          const freshAccount = readJSON(`accounts/${req.headers.username}.json`);
          const freedIdx = freshAccount.servers.indexOf(serverId);
          if (freedIdx !== -1) freshAccount.servers[freedIdx] = rawId;
          writeJSON(`accounts/${req.headers.username}.json`, freshAccount);

          if (hasValidSubscription || mode !== "provider" || !parsedSuccesfully) {
            let serverData = readJSON(livePath);
            account.servers[i] = serverData;
            account.servers[i].state = f.getState(rawId);
            try {
              account.servers[i].fileAccessKey = security.getFileAccessKey(rawId);
            } catch (e) {
              account.servers[i].fileAccessKey = "error";
            }
            account.servers[i].isStandard = true;
          } else {
            serverObject = { id: rawId };
            serverObject.isStandard = false;
            serverObject.error = {
              code: 105,
              resetDate: resetDate,
              subscriptionCause: subscriptionCause
            };
            account.servers[i] = serverObject;
          }
          continue;
        }

        // conditionB true — no live server owned by this account (100 or 104)
        serverObject.isStandard = false;
        serverObject.error = {
          code: conditionA ? 100 : 104,
          resetDate: -1,
          subscriptionCause: "freed"
        };
        account.servers[i] = serverObject;
        continue;
      }

      if (fs.existsSync(`servers/${serverId}/server.json`)) {
        let serverData = readJSON(`servers/${serverId}/server.json`);

        // Not the owner is only a mismatch if the account was never granted
        // access — linked accounts (same person, different login method) and
        // sub-users are listed in the server's allowedAccounts.
        if (
          serverData.accountId &&
          serverData.accountId !== actualAccountId &&
          !isAllowedAccount(serverData, actualAccountId)
        ) {
          serverObject.isStandard = false;
          serverObject.error = {
            code: 102
          };
          account.servers[i] = serverObject;
          continue;
        }

        if (!serverData.staffClone && !hasValidSubscription && parsedSuccesfully) {
          serverObject.isStandard = false;
          serverObject.error = {
            code: 106,
            resetDate: resetDate,
            subscriptionCause: subscriptionCause
          };
          account.servers[i] = serverObject;
          continue;
        }

        account.servers[i] = serverData;
        account.servers[i].state = f.getState(account.servers[i].id);
        try {
          account.servers[i].fileAccessKey = security.getFileAccessKey(account.servers[i].id);
        } catch (e) {
          console.log("Error getting file access key for server " + account.servers[i].id + ": " + e);
          account.servers[i].fileAccessKey = "error";
        }
        account.servers[i].isStandard = true;
      } else {
        // No live server.json for this id — normally a freshly reserved slot
        // still waiting on /server/new (code 101). But if data for this id is
        // sitting in trashbin, the account's entry never got converted to
        // "{id}:freed" (a manual trashbin move, a migration edge case, an
        // old-style /support/serverRecovery attempt that didn't finish). Report
        // it the same way the :freed+no-live case does (code 100) instead of
        // "not created yet", so the user lands on the expired-server recovery
        // flow instead of being pointed at server creation for data that
        // already exists. Same trashbin/linkedOwners lookup as the :freed
        // branch above, since the folder is named after whichever linked login
        // owned the server.
        const inTrashbin = linkedOwners.some((file) =>
          fs.existsSync(`trashbin/${serverId}-${file.replace(/\.json$/, "")}`)
        );

        if (inTrashbin) {
          // Heal the marker so subsequent requests take the already-tested
          // :freed path above instead of re-deriving this every time.
          const freshAccount = readJSON(`accounts/${req.headers.username}.json`);
          const idx = freshAccount.servers.indexOf(serverId);
          if (idx !== -1) freshAccount.servers[idx] = `${serverId}:freed`;
          writeJSON(`accounts/${req.headers.username}.json`, freshAccount);

          serverObject.isStandard = false;
          serverObject.error = {
            code: 100,
            resetDate: -1,
            subscriptionCause: "freed"
          };
          account.servers[i] = serverObject;
        } else {
          serverObject.isStandard = false;
          serverObject.error = {
            code: 101
          };
          account.servers[i] = serverObject;
        }
      }
    }
    res.status(200).json(account.servers);
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.get(`/billing`, function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON(`accounts/${email}.json`);
  if (mode === "solo") email = "noemail";
  if (token === account.token || mode === "solo") {
    let subscriptionsArray = [];
    stripe.customers.list(
      {
        limit: 5,
        email: account.email,
      },
      function (err, customers) {
        if (err) {
          console.log("Error listing Stripe customers for " + account.email);
          console.log(err);
          res.status(502).json({ msg: `Could not load billing information. Please try again.` });
        } else {
          if (customers.data.length == 0) {
            res.status(200).json({subscriptions: [], servers: []});
            return;
          }

          let subscriptionsCount = 0;
          let completedCustomers = 0;
          let billingIncomplete = customers.has_more === true;

          // Iterate through all customers (up to 5) and fetch their subscriptions
          customers.data.forEach((customer) => {
            // Modern client: Stripe only returns billing_mode (and the
            // paused status) on newer API versions. It no longer takes
            // callbacks, so adapt the promise to the handler below.
            const onSubscriptions = function (err, subscriptions2) {
                completedCustomers++;
                if (err || !subscriptions2 || !Array.isArray(subscriptions2.data) || subscriptions2.has_more) billingIncomplete = true;

                if (!err && subscriptions2 && subscriptions2.data) {
                  for (let i in subscriptions2.data) {
                    try {
                      const item = subscriptions2.data[i].items.data[0];
                      const plan = item.price || item.plan;
                      if (!plan) throw new Error("Subscription item has no price");
                      const amount = plan.unit_amount ?? plan.amount;
                      const interval = plan.recurring?.interval ?? plan.interval;
                      if (!Number.isFinite(amount) || !interval) throw new Error("Subscription price is incomplete");
                      let name = "basic";
                      if (config.plus == plan.product) name = "plus";
                      if (config.premium == plan.product) name = "premium";
                      subscriptionsArray.push({
                        id: subscriptions2.data[i].id,
                        name: name,
                        status: subscriptions2.data[i].status,
                        price: amount / 100,
                        interval: interval,
                        currency: plan.currency,
                        created: subscriptions2.data[i].created,
                        canceled_at: subscriptions2.data[i].canceled_at,
                        cancel_at_period_end: subscriptions2.data[i].cancel_at_period_end,
                        current_period_end: subscriptionPeriodEnd(subscriptions2.data[i]),
                        cancel_at: subscriptions2.data[i].cancel_at,
                        ended_at: subscriptions2.data[i].ended_at,
                        trial_end: subscriptions2.data[i].trial_end,
                        // Customer-facing pause state. can_pause is only true for
                        // flexible subscriptions that Stripe will accept a pause on.
                        billing_mode: subscriptions2.data[i].billing_mode?.type || "classic",
                        paused: subscriptions2.data[i].status === "paused",
                        paused_at: subscriptions2.data[i].status_details?.paused?.transitioned_at || null,
                        can_pause: subscriptionPause.pauseBlockReason(subscriptions2.data[i]) === null,
                        pause_blocked_reason: subscriptionPause.pauseBlockReason(subscriptions2.data[i]),
                      });

                    } catch {
                      billingIncomplete = true;
                    }
                  }
                }

                // Once all customers have been processed, return the response
                if (completedCustomers === customers.data.length) {
                  if (billingIncomplete) return res.status(502).json({ msg: "Could not load complete billing information. Please try again." });
                  let serversArray = [];
                  for (let i in account.servers) {
                    const serverId = account.servers[i];
                    if (fs.existsSync(`servers/${serverId}/server.json`)) {
                      let serverData = readJSON(`servers/${serverId}/server.json`);
                      let planName = "basic";
                      if (serverData.productID == config.plus) planName = "plus";
                      if (serverData.productID == config.premium) planName = "premium";
                      serversArray.push({
                        id: serverId,
                        software: serverData.software || "Unknown",
                        version: serverData.version || "Unknown",
                        plan: planName
                      });
                    } else {
                      serversArray.push({
                        id: serverId,
                        software: "Unknown",
                        version: "Unknown",
                        plan: "not created yet"
                      });
                    }
                  }
                  res.status(200).json({
                    subscriptions: subscriptionsArray,
                    servers: serversArray,
                  });
                }
            };
            subscriptionStripe.subscriptions
              .list({ customer: customer.id, limit: 100, status: 'all' })
              .then((list) => onSubscriptions(null, list), (error) => onSubscriptions(error));
          });
        }
      }
    );
  } else {
    res.status(401).json({ msg: `Invalid credentials.` });
  }
});

router.get(`/billing/invoiceHistory`, async function (req, res) {
  const account = readJSON(`accounts/${req.headers.username}.json`);
  if (!(typeof req.headers.token === 'string' && req.headers.token.length && account && req.headers.token === account.token) && mode !== 'solo') return res.status(401).json({ msg: 'Invalid credentials.' });
  const subscriptionId = req.query.subscriptionId;
  if (!subscriptionId) return res.status(400).json({ msg: 'subscriptionId required' });
  try {
    if (mode !== 'solo' && !await findOwnedSubscription(account, subscriptionId)) return res.status(403).json({ msg: 'Subscription does not belong to this account.' });
    const invoices = await stripe.invoices.list({ subscription: subscriptionId, limit: 5 });
    res.status(200).json({ invoices: (invoices.data || []).map(invoice => ({
      id: invoice.id, amount_paid: invoice.amount_paid / 100, amount_due: invoice.amount_due / 100,
      currency: invoice.currency, status: invoice.status,
      paid_at: invoice.status_transitions?.paid_at || invoice.paid_at, created: invoice.created,
      payment_intent: typeof invoice.payment_intent === 'string' ? invoice.payment_intent : invoice.payment_intent?.id,
      attempt_count: invoice.attempt_count,
    })) });
  } catch (_) { res.status(500).json({ msg: 'Failed to fetch invoice history' }); }
});

router.get(`/billing/paymentIntentReason`, async function (req, res) {
  const account = readJSON(`accounts/${req.headers.username}.json`);
  if (!(typeof req.headers.token === 'string' && req.headers.token.length && account && req.headers.token === account.token) && mode !== 'solo') return res.status(401).json({ msg: 'Invalid credentials.' });
  if (!req.query.paymentIntentId) return res.status(400).json({ msg: 'paymentIntentId required' });
  try {
    const intent = await stripe.paymentIntents.retrieve(req.query.paymentIntentId);
    if (mode !== 'solo') {
      if (!intent.customer || !account.email) return res.status(403).json({ msg: 'Payment does not belong to this account.' });
      const customer = await stripe.customers.retrieve(typeof intent.customer === 'string' ? intent.customer : intent.customer.id);
      if (customer.deleted || !customer.email || customer.email.toLowerCase() !== account.email.toLowerCase()) return res.status(403).json({ msg: 'Payment does not belong to this account.' });
    }
    const reason = await require('../scripts/billingFailure.js').getFailure(stripe, intent);
    res.status(200).json({ reason });
  } catch (_) { res.status(500).json({ msg: 'Failed to fetch payment reason' }); }
});

// ---- Billing actions: plan changes, upcoming invoice, cancellation ----

// Hardcoded Stripe price IDs per plan/interval (matches the checkout links)
const planPrices = {
  basic: {
    monthly: "price_1R2FxgJYPXquzaSzQyzJBmsx",
    quarterly: "price_1RqfTEJYPXquzaSzw5syXRoh",
  },
  plus: {
    monthly: "price_1R2G3zJYPXquzaSzRRkaQC4J",
    quarterly: "price_1RqfVEJYPXquzaSzUvlz5wcL",
  },
  premium: {
    monthly: "price_1RrQfbJYPXquzaSzycdO5k05",
    quarterly: "price_1RqfUeJYPXquzaSzRvqDjfVQ",
  },
};

// Retrieves the subscription and confirms it belongs to this account's
// Stripe customer, so users can't act on other people's subscriptions.
async function findOwnedSubscription(account, subscriptionId) {
  const subscription = await subscriptionStripe.subscriptions.retrieve(subscriptionId);
  const customer = await stripe.customers.retrieve(subscription.customer);
  if (customer.deleted || customer.email !== account.email) return null;
  return subscription;
}

router.get(`/billing/upcomingInvoice`, async function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  if (mode === "solo") email = "noemail";
  let account = readJSON(`accounts/${email}.json`);
  if (token !== account.token && mode !== "solo") {
    return res.status(401).json({ msg: `Invalid credentials.` });
  }

  const subscriptionId = req.query.subscriptionId;
  if (!subscriptionId) {
    return res.status(400).json({ msg: "subscriptionId required" });
  }

  try {
    const subscription = await findOwnedSubscription(account, subscriptionId);
    if (!subscription) {
      return res.status(403).json({ msg: "Subscription does not belong to this account." });
    }

    const upcoming = await stripe.invoices.retrieveUpcoming({
      subscription: subscriptionId,
    });
    res.status(200).json({
      invoice: {
        amount_due: upcoming.amount_due / 100,
        currency: upcoming.currency,
        date: upcoming.next_payment_attempt || upcoming.period_end,
      },
    });
  } catch (err) {
    // Stripe returns this when the subscription won't renew (canceled/ending)
    if (err.code === "invoice_upcoming_none") {
      return res.status(200).json({ invoice: null });
    }
    console.log("Error fetching upcoming invoice:", err);
    res.status(500).json({ msg: "Failed to fetch upcoming invoice" });
  }
});

router.post(`/billing/changePlan`, async function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  if (mode === "solo") email = "noemail";
  let account = readJSON(`accounts/${email}.json`);
  if (token !== account.token && mode !== "solo") {
    return res.status(401).json({ msg: `Invalid credentials.` });
  }

  const { subscriptionId, newPlan } = req.body || {};
  // Customer event log (after authentication). Settled from the response.
  const log = customerLog.begin({ accountId: account.accountId, account: email }, "subscription.changePlan", {
    subscriptionId: typeof subscriptionId === "string" ? subscriptionId : null,
    newPlan: typeof newPlan === "string" ? newPlan : null,
  }).trackResponse(res);
  if (!subscriptionId || !planPrices[newPlan]) {
    return res.status(400).json({ msg: "subscriptionId and a valid newPlan (basic/plus/premium) required" });
  }

  try {
    const subscription = await findOwnedSubscription(account, subscriptionId);
    if (!subscription) {
      return res.status(403).json({ msg: "Subscription does not belong to this account." });
    }
    if (subscription.status !== "active" && subscription.status !== "trialing" && subscription.status !== "past_due") {
      return res.status(400).json({ msg: "Only active subscriptions can change plans." });
    }

    const items = subscription.items;
    if (!items || items.has_more || !Array.isArray(items.data) || items.data.length !== 1) {
      return res.status(400).json({ msg: "Plan changes require a subscription with one billing item." });
    }
    const item = items.data[0];
    const recurring = item.price?.recurring || item.plan;
    if (!item.id || !item.price?.id || recurring?.interval !== "month" || ![1, 3].includes(recurring.interval_count)) {
      return res.status(400).json({ msg: "This subscription's billing interval cannot be changed here." });
    }
    // Keep the existing monthly or quarterly interval when changing plans.
    const interval = recurring.interval_count === 3 ? "quarterly" : "monthly";
    const newPriceId = planPrices[newPlan][interval];
    log.note({ interval, fromPriceId: item.price.id, toPriceId: newPriceId, subscriptionStatus: subscription.status });

    if (item.price.id === newPriceId) {
      return res.status(400).json({ msg: "Subscription is already on that plan." });
    }

    const updated = await subscriptionStripe.subscriptions.update(subscriptionId, {
      items: [{ id: item.id, price: newPriceId }],
      proration_behavior: "create_prorations",
    });

    log.note({ resultingStatus: updated.status });
    res.status(200).json({ success: true, status: updated.status, plan: newPlan });
  } catch (err) {
    log.error(err);
    console.log("Error changing plan:", err);
    res.status(500).json({ msg: "Failed to change plan" });
  }
});

router.post(`/billing/cancel`, async function (req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  if (mode === "solo") email = "noemail";
  let account = readJSON(`accounts/${email}.json`);
  if (token !== account.token && mode !== "solo") {
    return res.status(401).json({ msg: `Invalid credentials.` });
  }

  const { subscriptionId, reason } = req.body || {};
  const log = customerLog.begin({ accountId: account.accountId, account: email }, "subscription.cancel", {
    subscriptionId: typeof subscriptionId === "string" ? subscriptionId : null,
    reasonProvided: typeof reason === "string" && reason.length > 0,
  }).trackResponse(res);
  if (!subscriptionId) {
    return res.status(400).json({ msg: "subscriptionId required" });
  }

  try {
    const subscription = await findOwnedSubscription(account, subscriptionId);
    if (!subscription) {
      return res.status(403).json({ msg: "Subscription does not belong to this account." });
    }
    if (subscription.status === "canceled") {
      return res.status(400).json({ msg: "Subscription is already canceled." });
    }

    const updated = await subscriptionStripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: true,
      ...(typeof reason === "string" ? { cancellation_details: { comment: reason } } : {}),
    });
    log.note({ resultingStatus: updated.status, cancelAtPeriodEnd: updated.cancel_at_period_end });
    res.status(200).json({
      status: updated.status,
      cancel_at_period_end: updated.cancel_at_period_end,
      current_period_end: subscriptionPeriodEnd(updated),
      cancel_at: updated.cancel_at,
    });
  } catch (err) {
    log.error(err);
    console.log("Error canceling subscription:", err);
    res.status(500).json({ msg: "Failed to cancel subscription" });
  }
});


// Authenticates a billing request. Unlike the older handlers above this
// refuses a missing token outright (readJSON returns {} for unknown accounts,
// so undefined === undefined would otherwise pass).
function billingAccount(req, res) {
  let email = req.headers.username;
  let token = req.headers.token;
  if (mode === "solo") email = "noemail";
  const account = readJSON(`accounts/${email}.json`);
  if (mode !== "solo" && !(typeof token === "string" && token.length > 0 && token === account.token)) {
    res.status(401).json({ msg: `Invalid credentials.` });
    return null;
  }
  return account;
}

// Best effort: the pause/resume itself already succeeded in Stripe, and the
// daily sweep will catch up if this refresh fails.
async function syncBilling(account) {
  try {
    await require("../scripts/utils.js").syncSubscriptionsForEmail(account.email);
  } catch (e) {
    console.log("Could not refresh subscription log after pause/resume: " + e.message);
  }
}

// True pause: stops invoicing and billing periods until resumed. Only flexible
// billing-mode subscriptions qualify (see scripts/subscriptionPause.js). The
// server is stopped by the next subscription sweep and kept, never binned,
// while the subscription is paused.
router.post(`/billing/pause`, async function (req, res) {
  const account = billingAccount(req, res);
  if (!account) return;

  const email = mode === "solo" ? "noemail" : req.headers.username;
  const { subscriptionId } = req.body || {};
  const log = customerLog.begin({ accountId: account.accountId, account: email }, "subscription.pause", {
    subscriptionId: typeof subscriptionId === "string" ? subscriptionId : null,
  }).trackResponse(res);
  if (typeof subscriptionId !== "string" || !subscriptionId) {
    return res.status(400).json({ msg: "subscriptionId required" });
  }

  try {
    const subscription = await findOwnedSubscription(account, subscriptionId);
    if (!subscription) {
      return res.status(403).json({ msg: "Subscription does not belong to this account." });
    }
    log.note({ subscriptionStatus: subscription.status });
    const blocked = subscriptionPause.pauseBlockReason(subscription);
    if (blocked) return res.status(400).json({ msg: blocked });

    const paused = await pauseStripe.subscriptions.pause(subscriptionId, {});
    log.note({ resultingStatus: paused.status });
    if (paused.status !== "paused") {
      return res.status(502).json({ msg: "Stripe did not pause this subscription. Please try again or contact support." });
    }
    await syncBilling(account);
    res.status(200).json({
      status: paused.status,
      paused_at: paused.status_details?.paused?.transitioned_at || null,
    });
  } catch (err) {
    log.error(err);
    console.log("Error pausing subscription:", err.message);
    res.status(500).json({ msg: "Failed to pause subscription" });
  }
});

// Resume starts a new billing cycle now and charges the saved payment method.
// resume_on_payment_success keeps the subscription paused (and the server
// off) until that charge works, so a declined card never grants free service.
router.post(`/billing/resume`, async function (req, res) {
  const account = billingAccount(req, res);
  if (!account) return;

  const email = mode === "solo" ? "noemail" : req.headers.username;
  const { subscriptionId } = req.body || {};
  const log = customerLog.begin({ accountId: account.accountId, account: email }, "subscription.resume", {
    subscriptionId: typeof subscriptionId === "string" ? subscriptionId : null,
  }).trackResponse(res);
  if (typeof subscriptionId !== "string" || !subscriptionId) {
    return res.status(400).json({ msg: "subscriptionId required" });
  }

  try {
    const subscription = await findOwnedSubscription(account, subscriptionId);
    if (!subscription) {
      return res.status(403).json({ msg: "Subscription does not belong to this account." });
    }
    log.note({ subscriptionStatus: subscription.status });
    const blocked = subscriptionPause.resumeBlockReason(subscription);
    if (blocked) return res.status(400).json({ msg: blocked });

    const resumed = await pauseStripe.subscriptions.resume(subscriptionId, {
      billing_cycle_anchor: { type: "now" },
      proration_behavior: "create_prorations",
      payment_behavior: "resume_on_payment_success",
    });
    log.note({ resultingStatus: resumed.status });
    if (resumed.status !== "active") {
      // Stripe answers 200 while the resumption invoice is still unpaid.
      return res.status(402).json({
        msg: "Your payment method could not be charged, so the subscription is still paused. Update your payment method and try again.",
        status: resumed.status,
      });
    }
    await syncBilling(account);
    res.status(200).json({ status: resumed.status });
  } catch (err) {
    log.error(err);
    console.log("Error resuming subscription:", err.message);
    res.status(500).json({ msg: "Failed to resume subscription" });
  }
});

router.get(`/`, function (req, res) {
  //add cors header
  res.header("Access-Control-Allow-Origin", "*");
  res.header(
    "Access-Control-Allow-Headers",
    "Origin, X-Requested-With, Content-Type, Accept"
  );
  let returnObject = {};
  //add every non-secret from config and everything from data.json to returnObject
  returnObject["address"] = config.address;
  returnObject["mode"] = config.mode;
  returnObject["maxServers"] = config.maxServers;
  returnObject["serverStorageLimit"] = config.serverStorageLimit;
  returnObject["enableVirusScan"] = config.enableVirusScan;
  returnObject["enableCloudflareVerify"] = config.enableCloudflareVerify;
  returnObject["cloudflareVerifySiteKey"] = config.cloudflareVerifySiteKey;
  returnObject["enableDeepL"] =
    config.deeplKey != "" && config.deeplKey != null;
  returnObject["enableFreeTrial"] = config.enableFreeTrial === "true";
  for (var key in readJSON("assets/data.json")) {
    returnObject[key] = readJSON("assets/data.json")[key];
  }

  // Add adminAccess if user is authenticated
  returnObject["adminAccess"] = false;
  if (mode === "solo") {
    returnObject["adminAccess"] = true;
  } else if (req.headers.username && req.headers.token) {
    try {
      const account = readJSON(`accounts/${req.headers.username}.json`);
      if (req.headers.token === account.token && account.adminAccess === true) {
        returnObject["adminAccess"] = true;
      }
    } catch (err) {
      // Account not found or error reading, adminAccess stays false
    }
  }

  res.json(returnObject);
});

// Whether the panel's current Geyser build is known to start on a version,
// learned from real boots (scripts/geyserCompat.js). status is "ready",
// "notready" or "unknown" (no boot of that version with this build yet).
router.get(`/geyser`, function (req, res) {
  const software = String(req.query.software || "paper");
  const version = String(req.query.version || "");
  if (!/^[a-z]+$/i.test(software) || !/^[0-9][0-9a-z.*-]*$/i.test(version)) {
    return res.status(400).json({ msg: "Provide software and version." });
  }
  const geyserCompat = require("../scripts/geyserCompat.js").createGeyserCompat();
  res.status(200).json(geyserCompat.lookup(software, version));
});

router.get(`/worldgenMods`, function (req, res) {
  //for each file in worldgen, if it has req.query.version, add filename.split("-")[0] to the returj array
  let wmods = ["terralith", "incendium", "nullscape", "structory"];
  let returnArray = [];
  wmods.forEach((file) => {
    console.log(file);
    if (fs.existsSync(`assets/jars/${file}-${req.query.version}.zip`)) {
      returnArray.push(file.split("-")[0]);
    }
  });

  res.status(200).json(returnArray);
});

function normalizeJarName(filename) {
  // Match: software-version.ext or software-version-variant.ext or software-version*variant.ext
  // Convert to: software-version-variant.ext (always with variant, default to release)
  const match = filename.match(/^([a-zA-Z]+)-(\d+(?:\.\d+)*)(?:[-*](\w+))?(\.\w+)$/);
  if (match) {
    const software = match[1];
    const version = match[2];
    const variant = match[3] || 'release'; // Default to 'release' if no variant
    const ext = match[4];
    return `${software}-${version}-${variant}${ext}`;
  }
  return filename;
}

router.get(`/jars`, function (req, res) {
  let returnArray = [];
  fs.readdirSync("assets/jars").forEach((file) => {
    if (file.includes(".jar") || file.includes(".zip")) {
      returnArray.push(normalizeJarName(file));
    }
  });
  //sort
  returnArray = sortFiles(returnArray);
  //reverse
  returnArray.reverse();
  res.status(200).json(returnArray);
});

function sortFiles(files) {
  return files.sort((a, b) => {
      const regex = /([a-zA-Z]+)-(\d+)(?:\.(\d+))?(?:\.(\d+))?-(\w+)\.jar|\.zip/;
      const matchA = a.match(regex);
      const matchB = b.match(regex);

      const nameA = matchA ? matchA[1] : a;
      const versionA = matchA ? [parseInt(matchA[2]), matchA[3] ? parseInt(matchA[3]) : 0, matchA[4] ? parseInt(matchA[4]) : 0] : [0, 0, 0];
      const variantA = matchA ? matchA[5] || '' : '';

      const nameB = matchB ? matchB[1] : b;
      const versionB = matchB ? [parseInt(matchB[2]), matchB[3] ? parseInt(matchB[3]) : 0, matchB[4] ? parseInt(matchB[4]) : 0] : [0, 0, 0];
      const variantB = matchB ? matchB[5] || '' : '';

      if (nameA !== nameB && nameA != undefined && nameB != undefined) return nameA.localeCompare(nameB);
      for (let i = 0; i < 3; i++) {
          if (versionA[i] !== versionB[i]) return versionA[i] - versionB[i];
      }
      return variantA.localeCompare(variantB);
  });
}



router.get(`/jarsIndex`, function (req, res) {
  files.getIndex((index) => {
    index.otherSoftwares = [
      index.terralith,
      index.incendium,
      index.nullscape,
      index.structory,
      index.geyser,
      index.floodgate,
    ];

    index.terralith = null;
    index.incendium = null;
    index.nullscape = null;
    index.structory = null;
    index.geyser = null;
    index.floodgate = null;
    res.status(200).json(index);
  });
});

router.get(`/capacity`, function (req, res) {
  const result = require("../scripts/dashboardCapacity.js").compute({ fs, readJSON, maxServers: config.maxServers });
  console.log("numServers:" + result.numServers);
  res.status(200).json(result);
});

router.get(`/accounts`, function (req, res) {
  let forwardingPinReq = req.query.forwardingPin;
  let forwardingPinConfig = config.forwardingPin;
  if (forwardingPinReq == forwardingPinConfig) {
    let accounts =[];
    let accountsTsv = fs.readFileSync("accounts.tsv", "utf8");
    for (let line of accountsTsv.split("\n")) {
      let username = line.split("\t")[1];
      let servers = line.split("\t")[3];
      accounts.push(username + ":" + servers);
    }
    res.status(200).send(accounts);
  } else {
    res.status(401).send(undefined);
  }
});

let snapshotHistory = []; // Store past 60 minutes of snapshots
let lastSnapshotTime = 0;

// Function to capture a new snapshot
async function captureSnapshot() {
    try {
        const [threads, memory, cpuUsage, cpuName] = await Promise.all([
            commands.getPerCoreUsage(),
            Promise.resolve(commands.getMemoryUsage()),
            commands.getCpuUsage(),
            Promise.resolve(commands.getCpuName())
        ]);

        let serversOnThreads = f.getServersOnThreads();
        
        const newSnapshot = { timestamp: Date.now(), threads, memory, cpuUsage, cpuName, serversOnThreads };
        snapshotHistory.push(newSnapshot);
        
        // Keep only the past 60 minutes of data
        const hourAgo = Date.now() - 3600000;
        snapshotHistory = snapshotHistory.filter(snapshot => snapshot.timestamp > hourAgo);
        
        lastSnapshotTime = Date.now();
    } catch (error) {
        console.error("Error fetching snapshot info:", error);
    }
}

captureSnapshot();
// Automatically refresh every 60 seconds
setInterval(captureSnapshot, 60000);

// Route to get thread and memory snapshot
router.get("/snapshot", (req, res) => {
    res.json(snapshotHistory);
});

router.post(`/updatePlans`, function (req, res) {
  if (mode !== "provider") return res.status(400).json({ msg: "Not in provider mode." });
  let email = req.headers.username;
  let token = req.headers.token;
  let account = readJSON(`accounts/${email}.json`);
  if (!account || token !== account.token) return res.status(401).json({ msg: "Invalid credentials." });

  // req.body should contain { planAssignments: { serverId: planName, serverId: planName, ... } }
  let planAssignments = req.body.planAssignments || {};
  let updated = [];
  let errors = [];

  for (let serverId in planAssignments) {
    let serverPath = `servers/${serverId}/server.json`;
    if (!fs.existsSync(serverPath)) {
      errors.push(`Server ${serverId} not found`);
      continue;
    }

    let planName = planAssignments[serverId];
    // Convert plan name to product ID
    let productId = config.basic; // default
    if (planName === "plus") productId = config.plus;
    if (planName === "premium") productId = config.premium;

    let server = readJSON(serverPath);
    server.productID = productId;
    try {
      writeJSON(serverPath, server);
      updated.push(serverId);
    } catch (e) {
      errors.push(`Failed to update server ${serverId}: ${e}`);
    }
  }

  res.status(200).json({
    updated: updated,
    errors: errors,
    message: "Server restart required to apply changes"
  });
});

module.exports = router;
module.exports.snapshotHistory = () => snapshotHistory;
